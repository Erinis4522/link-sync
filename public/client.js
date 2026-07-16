'use strict';

/**
 * Activation session
 * ------------------
 * Browsers only allow window.open() during a user gesture, so a server push can
 * never open a tab on its own. The workaround: when the user clicks "세션 활성화"
 * we open ONE blank tab during that gesture and keep the handle. Setting
 * `location` on a handle we already own is not a popup, so from then on every
 * push can steer that tab to any site with no gesture and no popup prompt.
 *
 * The handle survives cross-origin navigation — we can still write `location`
 * and read `closed` on it, just not read its URL back. That is all we need.
 */

const socket = io({ query: { role: 'client' } });
const TARGET_NAME = 'linksync_target';

const el = {
  stage: document.getElementById('stage'),
  title: document.getElementById('stageTitle'),
  text: document.getElementById('stageText'),
  url: document.getElementById('stageUrl'),
  note: document.getElementById('stageNote'),
  activateBtn: document.getElementById('activateBtn'),
  openBtn: document.getElementById('openBtn'),
  dismissBtn: document.getElementById('dismissBtn'),
  linkGrid: document.getElementById('linkGrid'),
  linkEmpty: document.getElementById('linkEmpty'),
  linkCount: document.getElementById('linkCount'),
  history: document.getElementById('history'),
  historyText: document.getElementById('historyText'),
  badgeSession: document.getElementById('badgeSession'),
  badgeServer: document.getElementById('badgeServer'),
};

let target = null;
let links = [];
let pending = null;
let reportedActive = null;
let everActivated = false;

const HOLD_PAGE = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8" />
<title>Link Sync · 대기 탭</title>
<style>
  html,body{height:100%;margin:0}
  body{display:grid;place-items:center;background:#05060f;color:#e8ecff;
    font-family:"Pretendard","Segoe UI","Malgun Gothic",system-ui,sans-serif;text-align:center;
    background-image:radial-gradient(40rem 30rem at 50% 0%,rgba(79,140,255,.25),transparent 60%),
      radial-gradient(36rem 26rem at 50% 100%,rgba(168,85,247,.2),transparent 60%)}
  .box{display:flex;flex-direction:column;align-items:center;gap:16px;padding:24px}
  .core{width:54px;height:54px;border-radius:50%;
    background:linear-gradient(135deg,#4f8cff,#a855f7);
    box-shadow:0 0 34px rgba(79,140,255,.8),0 0 80px rgba(168,85,247,.5);
    animation:float 3.4s cubic-bezier(.22,1,.36,1) infinite}
  h1{margin:0;font-size:22px;font-weight:800;letter-spacing:-.03em}
  p{margin:0;max-width:40ch;color:#8f97c4;font-size:14px;line-height:1.65}
  small{color:#5d648e;font-size:12px;border-top:1px solid rgba(120,140,255,.16);padding-top:14px}
  @keyframes float{0%,100%{transform:translateY(0)}50%{transform:translateY(-10px)}}
</style></head>
<body><div class="box">
  <div class="core"></div>
  <h1>대기 탭이 준비되었습니다</h1>
  <p>이 탭은 열어두세요. 호스트가 링크를 보내면 이 탭이 자동으로 해당 사이트로 이동합니다.</p>
  <small>이 탭을 닫으면 세션이 비활성화되고, 다시 활성화해야 합니다.</small>
</div></body></html>`;

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

function isTargetAlive() {
  try {
    return !!target && !target.closed;
  } catch (err) {
    return false;
  }
}

function reportSession() {
  const active = isTargetAlive();
  if (active === reportedActive) return;
  reportedActive = active;
  if (active) everActivated = true;
  socket.emit('session:activate', { activated: active });
  el.badgeSession.className = 'badge ' + (active ? 'is-armed' : '');
  el.badgeSession.querySelector('[data-text]').textContent = active ? '세션 활성' : '세션 비활성';
}

/** Must be called synchronously from a user gesture. */
function activate() {
  const win = window.open('', TARGET_NAME);
  if (!win) {
    setStage('blocked');
    return false;
  }
  target = win;
  try {
    win.document.open();
    win.document.write(HOLD_PAGE);
    win.document.close();
  } catch (err) {
    // Target already navigated to another origin — still usable, just not writable.
  }
  window.focus();
  reportSession();
  setStage('waiting');
  return true;
}

/** Steer the pre-opened tab. Returns false if the session is not usable. */
function sendToTarget(link) {
  if (!isTargetAlive()) return false;
  try {
    target.location.href = link.url;
    target.focus();
    window.focus();
    socket.emit('session:opened', { title: link.title });
    showHistory(link);
    return true;
  } catch (err) {
    return false;
  }
}

/** Open a link because the user clicked — a gesture, so window.open is allowed. */
function openByGesture(link) {
  if (sendToTarget(link)) return;
  const win = window.open(link.url, TARGET_NAME);
  if (!win) {
    setStage('blocked');
    return;
  }
  target = win;
  reportSession();
  socket.emit('session:opened', { title: link.title });
  showHistory(link);
  setStage('waiting');
}

function showHistory(link) {
  el.history.hidden = false;
  el.historyText.textContent = link.title;
}

// ---------------------------------------------------------------------------
// Stage rendering
// ---------------------------------------------------------------------------

const TITLES = {
  dropped: '⚠️ 재활성화 필요 · Link Sync',
  incoming: '🔔 새 링크 도착 · Link Sync',
};

function setStage(state) {
  el.stage.dataset.state = state;
  document.title = TITLES[state] || 'Link Sync · 클라이언트';
  el.url.hidden = true;
  el.note.hidden = true;
  el.activateBtn.hidden = true;
  el.openBtn.hidden = true;
  el.dismissBtn.hidden = true;
  el.activateBtn.textContent = '세션 활성화';

  if (state === 'idle') {
    el.title.textContent = '세션을 활성화해 주세요';
    el.text.textContent =
      '아래 버튼을 한 번 누르면 링크 전용 대기 탭이 열립니다. 이후 호스트가 링크를 보낼 때마다 그 탭이 자동으로 해당 사이트로 이동합니다 — 매번 클릭할 필요가 없습니다.';
    el.activateBtn.hidden = false;
    return;
  }

  // The user had a session and lost it — almost always because they closed the
  // waiting tab. Louder than idle: they think they are still covered.
  if (state === 'dropped') {
    el.title.textContent = '세션이 끊겼습니다';
    el.text.textContent =
      '대기 탭이 닫혔습니다. 다시 활성화하기 전까지는 호스트가 보내는 링크가 자동으로 열리지 않습니다.';
    el.activateBtn.textContent = '세션 다시 활성화';
    el.activateBtn.hidden = false;
    el.note.hidden = false;
    el.note.textContent = '대기 탭은 닫지 말고 열어두세요. 그 탭이 링크가 열리는 자리입니다.';
    return;
  }

  if (state === 'blocked') {
    el.title.textContent = '팝업이 차단되었습니다';
    el.text.textContent =
      '브라우저 주소창의 팝업 차단 아이콘을 눌러 이 사이트의 팝업을 허용한 다음, 다시 활성화해 주세요.';
    el.activateBtn.hidden = false;
    el.note.hidden = false;
    el.note.textContent =
      '허용하지 않아도 괜찮습니다 — 아래 링크 목록에서 직접 골라 여는 것은 언제든 가능합니다.';
    return;
  }

  if (state === 'waiting') {
    el.title.textContent = '호스트의 신호를 대기 중입니다';
    el.text.textContent =
      '세션이 활성화되었습니다. 호스트가 링크를 푸시하면 대기 탭이 즉시 그 사이트로 이동합니다. 대기 탭은 닫지 말고 열어두세요.';
    el.note.hidden = false;
    el.note.textContent = '아래 목록에서 원하는 사이트를 직접 골라 열 수도 있습니다.';
    return;
  }

  if (state === 'incoming' && pending) {
    el.title.innerHTML = '새 링크가 도착했습니다 · <span class="link-title"></span>';
    el.title.querySelector('.link-title').textContent = pending.title;
    el.text.textContent = '호스트가 보낸 링크입니다. 아래 버튼을 누르면 새 탭에서 열립니다.';
    el.url.hidden = false;
    el.url.textContent = pending.url;
    el.openBtn.hidden = false;
    el.dismissBtn.hidden = false;
    return;
  }

  if (state === 'sent' && pending) {
    el.title.innerHTML = '이동했습니다 · <span class="link-title"></span>';
    el.title.querySelector('.link-title').textContent = pending.title;
    el.text.textContent = '대기 탭이 해당 사이트로 이동했습니다. 다음 신호를 계속 대기합니다.';
    el.url.hidden = false;
    el.url.textContent = pending.url;
    return;
  }
}

function restStage() {
  if (isTargetAlive()) return setStage('waiting');
  setStage(everActivated ? 'dropped' : 'idle');
}

// ---------------------------------------------------------------------------
// Link grid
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

    const open = document.createElement('button');
    open.className = 'btn btn-primary btn-sm';
    open.textContent = '열기';
    open.addEventListener('click', () => openByGesture(link));

    actions.appendChild(open);
    card.append(title, url, actions);
    el.linkGrid.appendChild(card);
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

el.activateBtn.addEventListener('click', activate);

el.openBtn.addEventListener('click', () => {
  if (pending) openByGesture(pending);
});

el.dismissBtn.addEventListener('click', () => {
  pending = null;
  restStage();
});

socket.on('link:push', (event) => {
  if (!event || !event.link) return;
  pending = event.link;

  if (event.auto && sendToTarget(pending)) {
    setStage('sent');
    return;
  }
  setStage('incoming');
});

socket.on('links:sync', (next) => {
  links = Array.isArray(next) ? next : [];
  renderLinks();
});

function setServerBadge(text, cls) {
  el.badgeServer.className = 'badge ' + cls;
  el.badgeServer.querySelector('[data-text]').textContent = text;
}

socket.on('connect', () => {
  setServerBadge('서버 연결됨', 'is-live');
  reportedActive = null;
  reportSession();
});
socket.on('disconnect', () => setServerBadge('연결 끊김', 'is-down'));
socket.io.on('reconnect_attempt', () => setServerBadge('재연결 중…', 'is-wait'));

// The user can close the target tab at any time; notice and downgrade the session.
setInterval(() => {
  const wasActive = reportedActive;
  reportSession();
  if (wasActive && !reportedActive && el.stage.dataset.state !== 'incoming') setStage('dropped');
}, 1000);

// A pre-existing target tab is not recoverable across a reload — window.open()
// with a name would need a gesture, so always start from the idle stage.
setStage('idle');
