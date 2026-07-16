'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT) || 3000;
const DB_PATH = path.join(__dirname, 'links.json');
const AUTH_PATH = path.join(__dirname, 'auth.json');

const COOKIE_NAME = 'linksync_admin';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_FAILS = 10;
const LOCK_MS = 5 * 60 * 1000;

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json({ limit: '64kb' }));

// ---------------------------------------------------------------------------
// File-backed store
// ---------------------------------------------------------------------------

function loadDB() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    return {
      links: Array.isArray(parsed.links) ? parsed.links : [],
      settings: { autoOpen: parsed.settings ? parsed.settings.autoOpen !== false : true },
    };
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[db] 읽기 실패, 빈 목록으로 시작합니다:', err.message);
    return { links: [], settings: { autoOpen: true } };
  }
}

const db = loadDB();

let saveTimer = null;
function saveDB() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(DB_PATH, JSON.stringify(db, null, 2), 'utf8', (err) => {
      if (err) console.error('[db] 저장 실패:', err.message);
    });
  }, 50);
}

// ---------------------------------------------------------------------------
// Host password
//
// Jupyter-style: unless LINK_SYNC_PASSWORD is set we mint a random token on
// first run, keep it in auth.json, and print it at every startup. Only someone
// at the host console sees it, which is exactly who should be the host.
// ---------------------------------------------------------------------------

function loadPassword() {
  const fromEnv = String(process.env.LINK_SYNC_PASSWORD || '').trim();
  if (fromEnv) return { password: fromEnv, source: 'env' };

  try {
    const parsed = JSON.parse(fs.readFileSync(AUTH_PATH, 'utf8'));
    if (parsed && typeof parsed.password === 'string' && parsed.password) {
      return { password: parsed.password, source: 'file' };
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[auth] auth.json 읽기 실패:', err.message);
  }

  const generated = crypto.randomBytes(12).toString('base64url');
  try {
    fs.writeFileSync(AUTH_PATH, JSON.stringify({ password: generated }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch (err) {
    console.error('[auth] auth.json 저장 실패:', err.message);
  }
  return { password: generated, source: 'generated' };
}

const auth = loadPassword();

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a), 'utf8').digest();
  const hb = crypto.createHash('sha256').update(String(b), 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** sessionId -> expiresAt */
const adminSessions = new Map();

function createAdminSession() {
  const id = crypto.randomBytes(24).toString('base64url');
  adminSessions.set(id, Date.now() + SESSION_TTL_MS);
  return id;
}

function isValidSession(id) {
  if (!id) return false;
  const expiresAt = adminSessions.get(id);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    adminSessions.delete(id);
    return false;
  }
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, expiresAt] of adminSessions) if (expiresAt <= now) adminSessions.delete(id);
}, 60 * 1000).unref();

function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch (err) {
      return null;
    }
  }
  return null;
}

function isAdminRequest(req) {
  return isValidSession(readCookie(req.headers.cookie, COOKIE_NAME));
}

function requireAdmin(req, res, next) {
  if (isAdminRequest(req)) return next();
  if (req.method === 'GET' && req.accepts('html')) return res.redirect('/login.html');
  res.status(401).json({ error: '인증이 필요합니다. 다시 로그인해 주세요.' });
}

// ---- brute-force throttle -------------------------------------------------

const failures = new Map(); // ip -> { count, lockedUntil }

function isLocked(ip) {
  const rec = failures.get(ip);
  return !!(rec && rec.lockedUntil > Date.now());
}

function noteFailure(ip) {
  const rec = failures.get(ip) || { count: 0, lockedUntil: 0 };
  rec.count += 1;
  if (rec.count >= MAX_FAILS) {
    rec.lockedUntil = Date.now() + LOCK_MS;
    rec.count = 0;
  }
  failures.set(ip, rec);
}

app.post('/api/login', (req, res) => {
  const ip = req.ip;
  if (isLocked(ip)) {
    return res.status(429).json({ error: '시도가 너무 많습니다. 5분 후 다시 시도해 주세요.' });
  }

  const given = String((req.body && req.body.password) || '');
  if (!given || !safeEqual(given, auth.password)) {
    noteFailure(ip);
    return res.status(401).json({ error: '비밀번호가 올바르지 않습니다.' });
  }

  failures.delete(ip);
  res.cookie(COOKIE_NAME, createAdminSession(), {
    httpOnly: true,
    sameSite: 'strict',
    maxAge: SESSION_TTL_MS,
    path: '/',
  });
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  const id = readCookie(req.headers.cookie, COOKIE_NAME);
  if (id) {
    adminSessions.delete(id);
    // Drop any live admin socket riding that same session.
    for (const socket of io.of('/').sockets.values()) {
      if (socket.data.role === 'admin' && socket.data.sessionId === id) socket.disconnect(true);
    }
  }
  res.clearCookie(COOKIE_NAME, { path: '/' });
  res.json({ ok: true });
});

app.get('/api/session', (req, res) => {
  res.json({ admin: isAdminRequest(req) });
});

// ---------------------------------------------------------------------------
// Static — the admin surface is gated BEFORE express.static can serve it
// ---------------------------------------------------------------------------

app.get(['/admin.html', '/admin', '/admin.js'], requireAdmin);
app.get('/login.html', (req, res, next) => {
  if (isAdminRequest(req)) return res.redirect('/admin.html');
  next();
});
app.get('/admin', (req, res) => res.redirect('/admin.html'));

app.use(express.static(path.join(__dirname, 'public')));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeUrl(raw) {
  let value = String(raw == null ? '' : raw).trim();
  if (!value) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = 'https://' + value;
  let parsed;
  try {
    parsed = new URL(value);
  } catch (err) {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname) return null;
  return parsed.href;
}

function cleanTitle(raw, fallbackUrl) {
  const value = String(raw == null ? '' : raw).trim().slice(0, 120);
  if (value) return value;
  try {
    return new URL(fallbackUrl).hostname;
  } catch (err) {
    return '제목 없는 링크';
  }
}

function broadcastLinks() {
  io.emit('links:sync', db.links);
}

function broadcastSettings() {
  io.emit('settings:sync', db.settings);
}

function lanAddresses() {
  const out = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// REST API — link CRUD. Reads are open (clients see the list anyway); every
// mutation requires the host session.
// ---------------------------------------------------------------------------

app.get('/api/links', (req, res) => {
  res.json({ links: db.links, settings: db.settings });
});

app.post('/api/links', requireAdmin, (req, res) => {
  const url = normalizeUrl(req.body && req.body.url);
  if (!url) return res.status(400).json({ error: 'http 또는 https로 시작하는 올바른 URL이 필요합니다.' });

  const link = {
    id: crypto.randomUUID(),
    title: cleanTitle(req.body && req.body.title, url),
    url,
    createdAt: Date.now(),
  };
  db.links.unshift(link);
  saveDB();
  broadcastLinks();
  res.status(201).json(link);
});

app.put('/api/links/:id', requireAdmin, (req, res) => {
  const link = db.links.find((item) => item.id === req.params.id);
  if (!link) return res.status(404).json({ error: '링크를 찾을 수 없습니다.' });

  const url = normalizeUrl(req.body && req.body.url);
  if (!url) return res.status(400).json({ error: 'http 또는 https로 시작하는 올바른 URL이 필요합니다.' });

  link.title = cleanTitle(req.body && req.body.title, url);
  link.url = url;
  saveDB();
  broadcastLinks();
  res.json(link);
});

app.delete('/api/links/:id', requireAdmin, (req, res) => {
  const index = db.links.findIndex((item) => item.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: '링크를 찾을 수 없습니다.' });
  const [removed] = db.links.splice(index, 1);
  saveDB();
  broadcastLinks();
  res.json(removed);
});

app.put('/api/settings', requireAdmin, (req, res) => {
  db.settings.autoOpen = !!(req.body && req.body.autoOpen);
  saveDB();
  broadcastSettings();
  res.json(db.settings);
});

// ---------------------------------------------------------------------------
// Realtime — session registry + push
// ---------------------------------------------------------------------------

/**
 * A "session" here is one connected client tab. `activated` means that tab has
 * a live pre-opened target window it can navigate without a popup prompt, so
 * the host knows in advance who a push will actually land on.
 */
const sessions = new Map();

function shortUA(ua) {
  const s = String(ua || '');
  const browser =
    /Edg\//.test(s) ? 'Edge' :
    /OPR\//.test(s) ? 'Opera' :
    /Chrome\//.test(s) ? 'Chrome' :
    /Firefox\//.test(s) ? 'Firefox' :
    /Safari\//.test(s) ? 'Safari' : '브라우저';
  const platform =
    /Windows/.test(s) ? 'Windows' :
    /Mac OS X/.test(s) ? 'macOS' :
    /Android/.test(s) ? 'Android' :
    /iPhone|iPad/.test(s) ? 'iOS' :
    /Linux/.test(s) ? 'Linux' : '';
  return platform ? `${browser} · ${platform}` : browser;
}

function shortIp(addr) {
  const s = String(addr || '');
  if (s === '::1' || s === '127.0.0.1') return '이 컴퓨터';
  return s.replace(/^::ffff:/, '');
}

function sessionList() {
  return [...sessions.values()].sort((a, b) => a.connectedAt - b.connectedAt);
}

function broadcastSessions() {
  io.to('admins').emit('sessions:sync', {
    sessions: sessionList(),
    total: sessions.size,
    activated: [...sessions.values()].filter((s) => s.activated).length,
  });
}

// Anyone may connect as a client; only a valid host session may connect as admin.
io.use((socket, next) => {
  const role = socket.handshake.query.role === 'admin' ? 'admin' : 'client';
  if (role === 'admin') {
    const id = readCookie(socket.handshake.headers.cookie, COOKIE_NAME);
    if (!isValidSession(id)) return next(new Error('unauthorized'));
    socket.data.sessionId = id;
  }
  socket.data.role = role;
  next();
});

io.on('connection', (socket) => {
  socket.emit('links:sync', db.links);
  socket.emit('settings:sync', db.settings);

  if (socket.data.role === 'admin') {
    socket.join('admins');
    broadcastSessions();
  } else {
    socket.join('clients');
    sessions.set(socket.id, {
      id: socket.id,
      label: shortIp(socket.handshake.address),
      agent: shortUA(socket.handshake.headers['user-agent']),
      activated: false,
      connectedAt: Date.now(),
      lastOpened: null,
    });
    broadcastSessions();
  }

  // Client reports whether its pre-opened target window is alive.
  socket.on('session:activate', (payload) => {
    const session = sessions.get(socket.id);
    if (!session) return;
    const next = !!(payload && payload.activated);
    if (session.activated === next) return;
    session.activated = next;
    broadcastSessions();
  });

  // Client confirms it actually navigated the target window.
  socket.on('session:opened', (payload) => {
    const session = sessions.get(socket.id);
    if (!session) return;
    session.lastOpened = {
      title: String((payload && payload.title) || '').slice(0, 120),
      at: Date.now(),
    };
    broadcastSessions();
  });

  socket.on('link:push', (payload, ack) => {
    if (socket.data.role !== 'admin') return;
    const link = db.links.find((item) => item.id === (payload && payload.id));
    if (!link) {
      if (typeof ack === 'function') ack({ ok: false, error: '링크를 찾을 수 없습니다.' });
      return;
    }
    const event = { link, auto: db.settings.autoOpen, pushedAt: Date.now() };
    io.to('clients').emit('link:push', event);
    io.to('admins').emit('push:echo', event);
    if (typeof ack === 'function') {
      ack({
        ok: true,
        total: sessions.size,
        activated: [...sessions.values()].filter((s) => s.activated).length,
      });
    }
  });

  socket.on('settings:update', (payload) => {
    if (socket.data.role !== 'admin') return;
    db.settings.autoOpen = !!(payload && payload.autoOpen);
    saveDB();
    broadcastSettings();
  });

  socket.on('disconnect', () => {
    if (sessions.delete(socket.id)) broadcastSessions();
  });
});

server.listen(PORT, () => {
  const line = '─'.repeat(58);
  console.log('');
  console.log('  Link Sync 서버가 실행 중입니다.');
  console.log(`  클라이언트:      http://localhost:${PORT}/`);
  for (const ip of lanAddresses()) {
    console.log(`  같은 네트워크의 다른 PC → http://${ip}:${PORT}/`);
  }
  console.log('');
  console.log('  ' + line);
  console.log(`  호스트 콘솔:     http://localhost:${PORT}/admin.html`);
  if (auth.source === 'env') {
    console.log('  비밀번호:        LINK_SYNC_PASSWORD 환경변수로 설정됨');
  } else {
    console.log(`  비밀번호:        ${auth.password}`);
    console.log('  (auth.json에 저장됨 · 바꾸려면 파일을 지우거나 LINK_SYNC_PASSWORD 설정)');
  }
  console.log('  ' + line);
  console.log('');
});
