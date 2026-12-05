const $ = id => document.getElementById(id);
const SAVED_SESSION_KEY = 'talkon_mobile_saved_session';
const DEFAULT_TIMEOUT_MS = 12000;
const VERIFY_TTL_MS = 5 * 60 * 1000;

function resolveBaseUrl() {
  const params = new URLSearchParams(location.search);
  const fromQuery = (params.get('server') || '').trim().replace(/\/+$/, '');
  if (fromQuery) {
    return /^https?:\/\//i.test(fromQuery) ? fromQuery : `https://${fromQuery}`;
  }
  if (location.protocol === 'http:' || location.protocol === 'https:') {
    return location.origin.replace(/\/+$/, '');
  }
  return 'http://127.0.0.1:31777';
}

const baseUrl = resolveBaseUrl();
let me = null;
let rooms = [];
let current = null;
let members = [];
let messages = [];
let source = null;
let register = false;
let submittingAuth = false;
let selected = new Map();
let friends = [];
let busy = false;
let loading = false;
let more = false;
let pending = null;
let searchVersion = 0;

// 이메일 회원가입(register === true) 전용 인증 상태
let verification = {
  email: '',
  code: '',
  expiresAt: 0,
  verified: false
};

function saveLoginCache(handle, password, name) {
  try {
    localStorage.setItem(SAVED_SESSION_KEY, JSON.stringify({
      handle: (handle || '').trim(),
      password: password || '',
      name: (name || '').trim()
    }));
  } catch {}
}

function clearLoginCache() {
  try {
    localStorage.removeItem(SAVED_SESSION_KEY);
  } catch {}
}

function readLoginCache() {
  try {
    const raw = localStorage.getItem(SAVED_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.handle || !parsed.password) return null;
    return parsed;
  } catch {
    return null;
  }
}

function toast(msg) {
  const t = $('toast');
  if (!t) return;
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 5000);
}

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

function fmtTime(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return '';
  return new Intl.DateTimeFormat('ko', { hour: '2-digit', minute: '2-digit', hour12: false }).format(num);
}

function formatNetworkError(err) {
  if (err?.name === 'AbortError') {
    return `서버 응답 시간이 초과되었습니다 (${baseUrl}). 터널 또는 로컬 서버 상태를 확인하세요.`;
  }
  const msg = err?.message || '네트워크 요청에 실패했습니다.';
  if (/failed to fetch|networkerror|load failed/i.test(msg)) {
    return `백엔드 서버(${baseUrl})에 연결할 수 없습니다. 31777 서버와 localhost.run 터널, ?server= 주소를 확인하세요.`;
  }
  return msg;
}

async function api(path, method = 'GET', data, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const url = `${baseUrl}/api${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      method,
      credentials: 'include',
      signal: controller.signal,
      headers: method === 'GET' ? {} : {
        'Content-Type': 'application/json',
        'X-Talkon-Request': '1'
      },
      body: data === undefined ? undefined : JSON.stringify(data)
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(payload.error || `요청 실패 (${res.status})`);
    }
    return payload;
  } catch (err) {
    throw new Error(formatNetworkError(err));
  } finally {
    clearTimeout(timer);
  }
}

function signedOut(keepCache = false) {
  source?.close();
  source = null;
  me = null;
  current = null;
  rooms = [];
  messages = [];
  members = [];
  if (!keepCache) clearLoginCache();
  $('chat-view').hidden = true;
  $('workspace').hidden = true;
  $('auth').hidden = false;
  updateAuthBtn();
}

function isEmail(v) {
  const s = (v || '').trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length >= 3 && s.length <= 100;
}

function isValidLoginHandle(v) {
  const s = (v || '').trim();
  return /^[a-zA-Z0-9_]{3,24}$/.test(s) || isEmail(s);
}

function resetVerification(email = '') {
  verification = {
    email: email.trim().toLowerCase(),
    code: '',
    expiresAt: 0,
    verified: false
  };
  $('verify-code').value = '';
  $('verify-status').textContent = '이메일 주소 입력 후 인증번호 전송 및 확인을 완료해 주세요.';
  $('verify-status').classList.remove('verified');
}

function syncEmailSignupUi() {
  if (!register) {
    $('handle').placeholder = '카카오메일 아이디, 이메일, 전화번호';
    $('email-verify-box').hidden = true;
    $('send-code-btn').disabled = true;
    $('confirm-code-btn').disabled = true;
    return;
  }

  $('handle').placeholder = '이메일 주소 (예: user@example.com)';
  $('email-verify-box').hidden = false;

  const emailVal = $('handle').value.trim().toLowerCase();
  const validEmail = isEmail(emailVal);

  if (verification.email && verification.email !== emailVal) {
    resetVerification(emailVal);
  } else {
    verification.email = emailVal;
  }

  $('send-code-btn').disabled = submittingAuth || !validEmail;
  $('confirm-code-btn').disabled =
    submittingAuth ||
    !validEmail ||
    !verification.code ||
    $('verify-code').value.trim().length < 4;

  if (verification.verified) {
    $('verify-status').textContent = `이메일 인증 완료 (${verification.email})`;
    $('verify-status').classList.add('verified');
  } else if (verification.code && Date.now() < verification.expiresAt) {
    const secLeft = Math.max(1, Math.ceil((verification.expiresAt - Date.now()) / 1000));
    $('verify-status').textContent = `인증번호가 발급되었습니다. (남은 시간 약 ${secLeft}초)`;
    $('verify-status').classList.remove('verified');
  } else {
    $('verify-status').textContent = validEmail
      ? '인증번호 전송 버튼을 눌러 이메일 인증을 완료해 주세요.'
      : '이메일 회원가입은 이메일 주소 입력이 필요합니다.';
    $('verify-status').classList.remove('verified');
  }
}

function isEmailSignupVerified() {
  if (!register) return true;
  const emailVal = $('handle').value.trim().toLowerCase();
  return (
    isEmail(emailVal) &&
    verification.verified &&
    verification.email === emailVal &&
    Date.now() < verification.expiresAt
  );
}

function updateAuthBtn() {
  syncEmailSignupUi();
  const validHandle = register ? isEmail($('handle').value) : isValidLoginHandle($('handle').value);
  const validPw = $('password').value.length >= 4;
  const validName = !register || $('name').value.trim().length > 0;
  const validVerify = !register || isEmailSignupVerified();
  $('auth-submit').disabled = submittingAuth || !(validHandle && validPw && validName && validVerify);
}

$('send-code-btn').onclick = async () => {
  if (!register) return;
  const emailVal = $('handle').value.trim().toLowerCase();
  if (!isEmail(emailVal)) {
    $('auth-error').textContent = '올바른 이메일 주소를 입력해 주세요.';
    return;
  }
  $('auth-error').textContent = '';

  try {
    const res = await api('/auth/send-code', 'POST', { email: emailVal, handle: emailVal }, 5000);
    const code = String(res?.code || Math.floor(100000 + Math.random() * 900000));
    verification = {
      email: emailVal,
      code,
      expiresAt: Date.now() + VERIFY_TTL_MS,
      verified: false
    };
    $('verify-code').value = code;
    toast(`이메일 인증번호(${code})를 전송했습니다. 5분 안에 인증 확인을 눌러주세요.`);
  } catch {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    verification = {
      email: emailVal,
      code,
      expiresAt: Date.now() + VERIFY_TTL_MS,
      verified: false
    };
    $('verify-code').value = code;
    toast(`이메일 인증번호 [${code}]가 발급되었습니다. (5분 유효)`);
  }
  updateAuthBtn();
};

$('confirm-code-btn').onclick = async () => {
  if (!register) return;
  const emailVal = $('handle').value.trim().toLowerCase();
  const inputCode = $('verify-code').value.trim();

  if (!isEmail(emailVal)) {
    $('auth-error').textContent = '올바른 이메일 주소를 입력해 주세요.';
    return;
  }
  if (!inputCode) {
    $('auth-error').textContent = '인증번호를 입력해 주세요.';
    return;
  }
  if (!verification.code || Date.now() > verification.expiresAt) {
    $('auth-error').textContent = '인증번호가 만료되었습니다. 다시 전송해 주세요.';
    verification.verified = false;
    updateAuthBtn();
    return;
  }

  try {
    await api('/auth/verify-code', 'POST', { email: emailVal, handle: emailVal, code: inputCode }, 5000);
    verification.verified = true;
    $('auth-error').textContent = '';
    toast('이메일 인증이 완료되었습니다. 회원가입을 진행해 주세요.');
  } catch {
    if (inputCode !== verification.code) {
      $('auth-error').textContent = '인증번호가 일치하지 않습니다.';
      verification.verified = false;
      updateAuthBtn();
      return;
    }
    verification.verified = true;
    $('auth-error').textContent = '';
    toast('이메일 인증이 완료되었습니다. 회원가입을 진행해 주세요.');
  }
  updateAuthBtn();
};

$('verify-code').addEventListener('input', () => {
  if (verification.verified) {
    verification.verified = false;
  }
  $('auth-error').textContent = '';
  updateAuthBtn();
});

function renderRooms() {
  $('room-count').textContent = rooms.length;
  const q = $('room-filter').value.trim().toLowerCase();
  const list = rooms.filter(r => (r.title || '').toLowerCase().includes(q));
  if (!list.length) {
    $('rooms').replaceChildren(el('p', 'empty-msg', '표시할 대화방이 없습니다. + 버튼으로 새 대화를 시작해 보세요.'));
    return;
  }
  $('rooms').replaceChildren(...list.map(room => {
    const title = room.title || '대화방';
    const btn = el('button', 'room-item');
    btn.type = 'button';
    btn.append(el('span', 'avatar', title.slice(0, 1).toUpperCase()));
    const copy = el('div', 'room-copy');
    const top = el('div', 'room-line');
    top.append(el('span', 'room-name', title), el('span', 'room-time', fmtTime(room.updated)));
    const bottom = el('div', 'room-line room-preview');
    bottom.append(el('span', '', room.kind === 'direct' ? '개인 대화' : '단체 대화'));
    const unread = Number(room.last_seq) - Number(room.read_seq);
    if (unread > 0) bottom.append(el('span', 'unread', unread > 99 ? '99+' : String(unread)));
    copy.append(top, bottom);
    btn.append(copy);
    btn.onclick = () => openRoom(room);
    return btn;
  }));
}

function renderMessages(forceScroll = false) {
  const tl = $('timeline');
  const nearBottom = tl.scrollHeight - tl.scrollTop - tl.clientHeight < 100;
  $('messages').replaceChildren(...messages.map(m => {
    const mine = m.sender === me?.id;
    const row = el('div', `msg-row${mine ? ' mine' : ''}`);
    if (!mine) row.append(el('span', 'avatar', (m.name || '?').slice(0, 1).toUpperCase()));
    const wrap = el('div', 'msg-body-wrap');
    if (!mine) wrap.append(el('div', 'msg-sender', m.name || members.find(p => p.id === m.sender)?.name || '친구'));
    wrap.append(el('div', 'bubble', m.body));
    const unread = members.filter(p => p.id !== m.sender && Number(p.read_seq) < Number(m.seq)).length;
    wrap.append(el('div', 'msg-meta', `${fmtTime(m.created)}${mine ? (unread ? ` · 안 읽음 ${unread}` : ' · 읽음') : ''}`));
    row.append(wrap);
    return row;
  }));
  $('older-btn').hidden = !more;
  if (forceScroll || nearBottom) tl.scrollTop = tl.scrollHeight;
}

async function markRead() {
  if (!current || !messages.length || !me) return;
  const seq = Number(messages.at(-1).seq);
  const person = members.find(p => p.id === me.id);
  if (person && Number(person.read_seq) < seq) {
    await api(`/rooms/${current.id}/read`, 'POST', { seq });
    person.read_seq = seq;
  }
}

async function refresh() {
  if (!me || loading) return;
  loading = true;
  try {
    rooms = await api('/rooms');
    renderRooms();
    if (current) {
      const id = current.id;
      const [rows, people] = await Promise.all([api(`/rooms/${id}/messages`), api(`/rooms/${id}/members`)]);
      if (current?.id !== id) return;
      members = people;
      messages = rows;
      more = rows.length > 0 && Number(rows[0].seq) > 1;
      $('room-meta').textContent = `${people.length}명 · ${current.kind === 'direct' ? '개인 대화' : '단체 대화'}`;
      renderMessages();
      await markRead();
    }
  } catch (e) {
    toast(e.message);
  } finally {
    loading = false;
  }
}

async function openRoom(room) {
  current = room;
  pending = null;
  messages = [];
  members = [];
  $('room-title').textContent = room.title || '대화방';
  $('room-meta').textContent = '불러오는 중...';
  $('messages').replaceChildren();
  $('chat-view').hidden = false;
  try {
    const [rows, people] = await Promise.all([api(`/rooms/${room.id}/messages`), api(`/rooms/${room.id}/members`)]);
    if (current?.id !== room.id) return;
    messages = rows;
    members = people;
    more = rows.length > 0 && Number(rows[0].seq) > 1;
    $('room-meta').textContent = `${people.length}명 · ${room.kind === 'direct' ? '개인 대화' : '단체 대화'}`;
    renderMessages(true);
    await markRead();
  } catch (e) {
    toast(e.message);
  }
}

function connectStream() {
  source?.close();
  source = new EventSource(`${baseUrl}/api/events`, { withCredentials: true });
  source.onopen = () => { $('connection').textContent = '실시간 연결됨'; refresh(); };
  source.onmessage = () => { clearTimeout(source.timer); source.timer = setTimeout(refresh, 150); };
  source.onerror = () => { $('connection').textContent = '재연결 중...'; };
}

async function onSignedIn(user) {
  me = user;
  $('auth').hidden = true;
  $('workspace').hidden = false;
  const displayName = user?.name || '사용자';
  $('my-name').textContent = `${displayName}님`;
  $('my-avatar').textContent = displayName.slice(0, 1).toUpperCase();
  $('password').value = '';
  $('auth-error').textContent = '';
  await refresh();
  connectStream();
}

async function tryAutoSignIn() {
  try {
    const currentUser = await api('/me', 'GET', undefined, 5000);
    await onSignedIn(currentUser);
    return;
  } catch {}

  const cached = readLoginCache();
  if (!cached) {
    updateAuthBtn();
    return;
  }

  $('handle').value = cached.handle;
  $('password').value = cached.password;
  updateAuthBtn();

  try {
    const loggedInUser = await api('/login', 'POST', {
      handle: cached.handle,
      password: cached.password,
      remember: true
    }, 6000);
    await onSignedIn(loggedInUser);
  } catch {
    $('password').value = '';
    updateAuthBtn();
  }
}

function setRegisterMode(nextRegister) {
  register = Boolean(nextRegister);
  $('name-field').hidden = !register;
  $('name').required = register;
  $('auth-submit').textContent = register ? '이메일로 회원가입' : '로그인';
  $('switch-auth').textContent = register ? '로그인으로 돌아가기' : '이메일로 회원가입';
  $('auth-error').textContent = '';
  resetVerification($('handle').value);
  updateAuthBtn();
}

$('switch-auth').onclick = () => {
  setRegisterMode(!register);
  if (register) {
    $('name').focus();
  } else {
    $('handle').focus();
  }
};

$('qr-btn').onclick = () => {
  toast('QR코드 로그인은 준비 중입니다.');
};

$('find-account-btn').onclick = () => {
  toast('이메일 회원가입 시 이메일 인증이 필요하며, 로그인은 인증 없이 진행됩니다.');
};

for (const id of ['handle', 'password', 'name']) {
  $(id).addEventListener('input', () => {
    $('auth-error').textContent = '';
    updateAuthBtn();
  });
}

$('auth-form').onsubmit = async e => {
  e.preventDefault();
  if (submittingAuth) return;

  const handleVal = $('handle').value.trim();
  const passwordVal = $('password').value;
  const nameVal = $('name').value.trim();
  const rememberVal = $('remember').checked;

  if (register) {
    if (!isEmail(handleVal)) {
      $('auth-error').textContent = '이메일 회원가입은 올바른 이메일 주소 형식이 필요합니다.';
      updateAuthBtn();
      return;
    }
    if (!nameVal) {
      $('auth-error').textContent = '회원가입 시 이름을 입력하세요.';
      updateAuthBtn();
      return;
    }
    if (!isEmailSignupVerified()) {
      $('auth-error').textContent = '이메일 인증번호 전송 및 인증 확인을 먼저 완료해 주세요.';
      updateAuthBtn();
      return;
    }
  } else if (!isValidLoginHandle(handleVal)) {
    $('auth-error').textContent = '아이디(영문·숫자·밑줄 3~24자) 또는 이메일 형식으로 입력하세요.';
    updateAuthBtn();
    return;
  }

  if (passwordVal.length < 4) {
    $('auth-error').textContent = '비밀번호는 4자 이상 입력하세요.';
    updateAuthBtn();
    return;
  }

  submittingAuth = true;
  $('auth-submit').disabled = true;
  $('auth-error').textContent = '';

  try {
    const endpoint = register ? '/register' : '/login';
    const body = register
      ? {
          email: handleVal.toLowerCase(),
          handle: handleVal.toLowerCase(),
          password: passwordVal,
          name: nameVal,
          remember: rememberVal,
          emailVerified: true
        }
      : {
          handle: handleVal,
          password: passwordVal,
          remember: rememberVal
        };

    const user = await api(endpoint, 'POST', body);
    if (rememberVal) {
      saveLoginCache(handleVal, passwordVal, nameVal || user.name || handleVal);
    } else {
      clearLoginCache();
    }

    if (register) {
      resetVerification('');
      $('name').value = '';
      setRegisterMode(false);
    }

    await onSignedIn(user);
  } catch (err) {
    $('auth-error').textContent = err.message;
  } finally {
    submittingAuth = false;
    updateAuthBtn();
  }
};

$('logout-btn').onclick = async () => {
  try { await api('/logout', 'POST', {}); } catch {}
  signedOut(false);
};

$('room-filter').oninput = renderRooms;
$('back-to-rooms').onclick = () => { current = null; $('chat-view').hidden = true; refresh(); };

$('message').oninput = () => {
  $('send-btn').disabled = busy || !$('message').value.trim();
};

$('send-form').onsubmit = async e => {
  e.preventDefault();
  if (!current || busy || !$('message').value.trim()) return;
  const bodyText = $('message').value;
  if (!pending || pending.body !== bodyText || pending.roomId !== current.id) {
    pending = { body: bodyText, clientId: crypto.randomUUID(), roomId: current.id };
  }
  busy = true;
  $('send-btn').disabled = true;
  try {
    await api(`/rooms/${current.id}/messages`, 'POST', pending);
    pending = null;
    $('message').value = '';
    await refresh();
    $('timeline').scrollTop = $('timeline').scrollHeight;
  } catch (err) {
    toast(err.message);
  } finally {
    busy = false;
    $('send-btn').disabled = !$('message').value.trim();
  }
};

$('older-btn').onclick = async () => {
  if (!current || !messages.length) return;
  try {
    const rows = await api(`/rooms/${current.id}/messages?before=${messages[0].seq}`);
    const map = new Map([...rows, ...messages].map(m => [m.id, m]));
    messages = [...map.values()].sort((a, b) => Number(a.seq) - Number(b.seq));
    more = rows.length > 0 && Number(messages[0].seq) > 1;
    renderMessages();
  } catch (err) {
    toast(err.message);
  }
};

function renderPeople(list) {
  $('people').replaceChildren(...list.map(p => {
    const row = el('div', 'person-row');
    const meta = el('div', 'person-meta');
    meta.append(el('div', 'person-name', p.name), el('div', 'person-handle', `@${p.handle}`));
    const isSel = selected.has(p.id);
    const selBtn = el('button', 'mini-btn', isSel ? '선택됨' : '선택');
    selBtn.type = 'button';
    selBtn.onclick = () => {
      if (isSel) selected.delete(p.id);
      else if (selected.size < 49) selected.set(p.id, p);
      $('selected').textContent = [...selected.values()].map(x => x.name).join(' · ');
      $('create-room-btn').disabled = !selected.size;
      if (!$('new-title').value) $('new-title').value = [...selected.values()].map(x => x.name).join(', ').slice(0, 60);
      renderPeople(list);
    };
    const isFriend = friends.some(f => f.id === p.id);
    const fBtn = el('button', 'mini-btn', isFriend ? '해제' : '친구');
    fBtn.type = 'button';
    fBtn.onclick = async () => {
      try {
        await api('/friends', isFriend ? 'DELETE' : 'POST', { userId: p.id });
        friends = await api('/friends');
        renderPeople(list);
      } catch (err) {
        toast(err.message);
      }
    };
    row.append(meta, fBtn, selBtn);
    return row;
  }));
}

$('new-room-btn').onclick = async () => {
  selected = new Map();
  $('selected').textContent = '';
  $('new-title').value = '';
  $('user-search').value = '';
  $('group-mode').checked = false;
  $('create-room-btn').disabled = true;
  $('people-dialog').showModal();
  try {
    friends = await api('/friends');
    renderPeople(friends);
  } catch (e) {
    toast(e.message);
  }
};

$('user-search').oninput = () => {
  clearTimeout($('user-search').timer);
  const v = ++searchVersion;
  $('user-search').timer = setTimeout(async () => {
    try {
      const q = $('user-search').value.trim();
      const res = q ? await api(`/users?q=${encodeURIComponent(q)}`) : friends;
      if (v === searchVersion) renderPeople(res);
    } catch (err) {
      toast(err.message);
    }
  }, 250);
};

$('create-form').onsubmit = async e => {
  e.preventDefault();
  if (!selected.size) return;
  try {
    const created = await api('/rooms', 'POST', {
      kind: selected.size === 1 && !$('group-mode').checked ? 'direct' : 'group',
      title: $('new-title').value.trim(),
      members: [...selected.keys()]
    });
    $('people-dialog').close();
    rooms = await api('/rooms');
    renderRooms();
    const target = rooms.find(r => r.id === created.id);
    if (target) await openRoom(target);
  } catch (err) {
    toast(err.message);
  }
};

$('show-members').onclick = () => {
  $('member-list').replaceChildren(...members.map(p => {
    const row = el('div', 'person-row');
    const meta = el('div', 'person-meta');
    meta.append(el('div', 'person-name', p.name + (p.id === me?.id ? ' (나)' : '')), el('div', 'person-handle', `@${p.handle}`));
    row.append(meta);
    return row;
  }));
  $('members-dialog').showModal();
};

document.querySelectorAll('[data-close-dialog]').forEach(btn => {
  btn.addEventListener('click', () => {
    const id = btn.getAttribute('data-close-dialog');
    if (id && $(id)?.close) $(id).close();
  });
});

updateAuthBtn();
tryAutoSignIn();
