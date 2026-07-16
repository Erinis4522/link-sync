'use strict';

const socket = io({ query: { role: 'admin' } });

const el = {
  form: document.getElementById('linkForm'),
  editId: document.getElementById('editId'),
  title: document.getElementById('title'),
  url: document.getElementById('url'),
  submitBtn: document.getElementById('submitBtn'),
  cancelBtn: document.getElementById('cancelBtn'),
  autoOpen: document.getElementById('autoOpen'),
  linkGrid: document.getElementById('linkGrid'),
  linkEmpty: document.getElementById('linkEmpty'),
  linkCount: document.getElementById('linkCount'),
  sessionList: document.getElementById('sessionList'),
  sessionEmpty: document.getElementById('sessionEmpty'),
  sessionCount: document.getElementById('sessionCount'),
  badgeArmed: document.getElementById('badgeArmed'),
  badgeTotal: document.getElementById('badgeTotal'),
  badgeServer: document.getElementById('badgeServer'),
  logoutBtn: document.getElementById('logoutBtn'),
  toasts: document.getElementById('toasts'),
};

let links = [];

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

function toast(message, kind) {
  const node = document.createElement('div');
  node.className = 'toast' + (kind ? ' ' + kind : '');
  node.textContent = message;
  el.toasts.appendChild(node);
  setTimeout(() => {
    node.style.transition = 'opacity .3s, transform .3s';
    node.style.opacity = '0';
    node.style.transform = 'translateY(6px)';
    setTimeout(() => node.remove(), 320);
  }, 2800);
}

function toLogin() {
  window.location.replace('/login.html');
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    toLogin();
    throw new Error('세션이 만료되었습니다. 다시 로그인해 주세요.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || '요청이 실패했습니다.');
  return data;
}

el.logoutBtn.addEventListener('click', async () => {
  try {
    await fetch('/api/logout', { method: 'POST' });
  } catch (err) {
    /* logging out locally is what matters */
  }
  toLogin();
});

// ---------------------------------------------------------------------------
// Link list
// ---------------------------------------------------------------------------

function renderLinks() {
  el.linkCount.textContent = String(links.length);
  el.linkEmpty.hidden = links.length > 0;
  el.linkGrid.innerHTML = '';

  for (const link of links) {
    const card = document.createElement('article');
    card.className = 'link-card';
    card.dataset.id = link.id;

    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = link.title;
    title.title = link.title;

    const url = document.createElement('div');
    url.className = 'url';
    url.textContent = link.url;
    url.title = link.url;

    const actions = document.createElement('div');
    actions.className = 'actions';

    const push = document.createElement('button');
    push.className = 'btn btn-push btn-sm';
    push.textContent = '푸시';
    push.addEventListener('click', () => pushLink(link));

    const edit = document.createElement('button');
    edit.className = 'btn btn-sm';
    edit.textContent = '수정';
    edit.addEventListener('click', () => startEdit(link));

    const remove = document.createElement('button');
    remove.className = 'btn btn-sm btn-danger';
    remove.textContent = '삭제';
    remove.addEventListener('click', () => removeLink(link));

    actions.append(push, edit, remove);
    card.append(title, url, actions);
    el.linkGrid.appendChild(card);
  }
}

function pushLink(link) {
  socket.emit('link:push', { id: link.id }, (res) => {
    if (!res || !res.ok) {
      toast((res && res.error) || '푸시에 실패했습니다.', 'err');
      return;
    }
    const card = el.linkGrid.querySelector(`[data-id="${CSS.escape(link.id)}"]`);
    if (card) {
      card.classList.remove('is-pushed');
      void card.offsetWidth;
      card.classList.add('is-pushed');
    }
    if (res.total === 0) {
      toast('접속 중인 클라이언트가 없습니다.', 'err');
    } else if (el.autoOpen.checked && res.activated === 0) {
      toast(`${res.total}명에게 전송했지만, 활성 세션이 0이라 모두 수동 클릭으로 열립니다.`, 'err');
    } else {
      toast(`푸시 완료 · ${res.total}명 수신 (자동 이동 ${res.activated}명)`, 'ok');
    }
  });
}

function startEdit(link) {
  el.editId.value = link.id;
  el.title.value = link.title;
  el.url.value = link.url;
  el.submitBtn.textContent = '수정 저장';
  el.cancelBtn.hidden = false;
  el.title.focus();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function resetForm() {
  el.form.reset();
  el.editId.value = '';
  el.submitBtn.textContent = '목록에 추가';
  el.cancelBtn.hidden = true;
}

async function removeLink(link) {
  if (!window.confirm(`"${link.title}" 링크를 삭제할까요?`)) return;
  try {
    await api('DELETE', '/api/links/' + encodeURIComponent(link.id));
    if (el.editId.value === link.id) resetForm();
    toast('삭제했습니다.', 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}

el.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const payload = { title: el.title.value, url: el.url.value };
  const id = el.editId.value;
  el.submitBtn.disabled = true;
  try {
    if (id) {
      await api('PUT', '/api/links/' + encodeURIComponent(id), payload);
      toast('수정했습니다.', 'ok');
    } else {
      await api('POST', '/api/links', payload);
      toast('링크를 추가했습니다.', 'ok');
    }
    resetForm();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    el.submitBtn.disabled = false;
  }
});

el.cancelBtn.addEventListener('click', resetForm);

el.autoOpen.addEventListener('change', () => {
  socket.emit('settings:update', { autoOpen: el.autoOpen.checked });
});

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

function setBadge(node, value, live) {
  node.querySelector('b').textContent = String(value);
  node.classList.toggle(live, value > 0);
}

function renderSessions(payload) {
  const list = payload.sessions || [];
  el.sessionCount.textContent = String(list.length);
  el.sessionEmpty.hidden = list.length > 0;
  el.sessionList.innerHTML = '';

  setBadge(el.badgeArmed, payload.activated || 0, 'is-armed');
  setBadge(el.badgeTotal, payload.total || 0, 'is-live');

  list.forEach((session, index) => {
    const row = document.createElement('div');
    row.className = 'session-row' + (session.activated ? ' is-armed' : '');

    const state = document.createElement('span');
    state.className = 'state';

    const who = document.createElement('div');
    who.className = 'who';

    const name = document.createElement('strong');
    name.textContent = `클라이언트 ${index + 1} · ${session.label}`;

    const meta = document.createElement('span');
    meta.textContent = session.lastOpened
      ? `${session.agent} · 마지막 열람: ${session.lastOpened.title}`
      : session.agent;

    who.append(name, meta);

    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = session.activated ? '활성 세션' : '활성화 대기';

    row.append(state, who, tag);
    el.sessionList.appendChild(row);
  });
}

// ---------------------------------------------------------------------------
// Socket wiring
// ---------------------------------------------------------------------------

function setServerBadge(text, cls) {
  el.badgeServer.className = 'badge ' + cls;
  el.badgeServer.querySelector('[data-text]').textContent = text;
}

socket.on('connect', () => setServerBadge('서버 연결됨', 'is-live'));
socket.on('disconnect', () => setServerBadge('연결 끊김', 'is-down'));
socket.io.on('reconnect_attempt', () => setServerBadge('재연결 중…', 'is-wait'));

// The server rejects an admin handshake without a valid host session.
socket.on('connect_error', (err) => {
  if (err && err.message === 'unauthorized') toLogin();
  else setServerBadge('연결 끊김', 'is-down');
});

socket.on('links:sync', (next) => {
  links = Array.isArray(next) ? next : [];
  renderLinks();
});

socket.on('settings:sync', (settings) => {
  el.autoOpen.checked = !!(settings && settings.autoOpen);
});

socket.on('sessions:sync', renderSessions);
