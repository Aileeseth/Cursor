import { createHash, randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { WebSocketServer } from 'ws';

import { DanmakuHub } from './danmakuHub.js';
import { RateLimiter } from './rateLimiter.js';
import { parseCookies, safeEqual, signToken, verifyToken } from './session.js';
import { containsBlockedWord, loadBlockedWords, sanitizeText, textLength } from './text.js';
import { buildAuthorizeUrl, fetchUserByCode, normalizeNickname, WechatError } from './wechat.js';

const SESSION_COOKIE = 'dm_session';
const OAUTH_COOKIE = 'dm_oauth';
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const SCREEN_AUTH_TIMEOUT_MS = 5000;
const PING_INTERVAL_MS = 30000;
const SWEEP_INTERVAL_MS = 60000;
const DEFAULT_ROOM = 'default';
const ROOM_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

function parseRoom(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_ROOM;
  return typeof value === 'string' && ROOM_PATTERN.test(value) ? value : null;
}

function publicUser(session) {
  return { nickname: session.nickname, avatar: session.avatar };
}

export function createServer(config, { moderate } = {}) {
  const blockedWords = loadBlockedWords(config.blockedWordsFile);
  // moderate 返回 true 表示放行；接云厂商文本审核时替换这个函数即可。
  const isAllowed = moderate ?? (async (text) => !containsBlockedWord(text, blockedWords));

  const hub = new DanmakuHub({
    queueMax: config.queueMax,
    maxAgeMs: config.maxAgeMs,
    flushIntervalMs: config.flushIntervalMs,
    ratePerSec: config.screenRatePerSec,
  });
  const limiter = new RateLimiter(config.userIntervalMs);

  const cookieOptions = {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.secureCookies,
    path: '/',
  };

  function readSession(req) {
    const cookies = parseCookies(req.headers.cookie);
    const session = verifyToken(cookies[SESSION_COOKIE], config.sessionSecret);
    return session && session.openid ? session : null;
  }

  function startSession(res, user) {
    const token = signToken(user, config.sessionSecret, config.sessionTtlMs);
    res.cookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: config.sessionTtlMs });
  }

  function homeUrl(room, err) {
    const query = new URLSearchParams();
    if (room !== DEFAULT_ROOM) query.set('room', room);
    if (err) query.set('err', err);
    const qs = query.toString();
    return qs ? `/?${qs}` : '/';
  }

  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '2kb' }));

  app.get('/healthz', (req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/bootstrap', (req, res) => {
    const room = parseRoom(req.query.room);
    if (!room) return res.status(400).json({ error: 'bad_room' });

    const base = {
      room,
      mock: config.mockLogin,
      maxTextLength: config.maxTextLength,
      intervalMs: config.userIntervalMs,
    };

    const session = readSession(req);
    if (session) return res.json({ ...base, user: publicUser(session) });

    if (config.mockLogin) {
      const authUrl = `/auth/mock/login?room=${encodeURIComponent(room)}`;
      return res.json({ ...base, user: null, authUrl });
    }

    const state = randomBytes(16).toString('hex');
    const oauthToken = signToken({ state, room }, config.sessionSecret, OAUTH_STATE_TTL_MS);
    res.cookie(OAUTH_COOKIE, oauthToken, { ...cookieOptions, maxAge: OAUTH_STATE_TTL_MS });
    res.json({ ...base, user: null, authUrl: buildAuthorizeUrl(config, state) });
  });

  app.get('/auth/wechat/callback', async (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    const oauth = verifyToken(cookies[OAUTH_COOKIE], config.sessionSecret);
    res.clearCookie(OAUTH_COOKIE, cookieOptions);

    const room = parseRoom(oauth?.room) ?? DEFAULT_ROOM;
    const { code, state } = req.query;

    if (!oauth || typeof state !== 'string' || !safeEqual(state, oauth.state)) {
      return res.redirect(homeUrl(room, 'state_mismatch'));
    }
    if (typeof code !== 'string' || code === '') {
      return res.redirect(homeUrl(room, 'denied'));
    }

    try {
      const user = await fetchUserByCode(config, code);
      startSession(res, user);
      res.redirect(homeUrl(room));
    } catch (err) {
      if (!(err instanceof WechatError)) throw err;
      console.error(`[wechat] 授权失败 (${err.code}): ${err.message}`);
      res.redirect(homeUrl(room, err.code === 'snapshot_user' ? 'snapshot_user' : 'wechat_failed'));
    }
  });

  app.get('/auth/mock/login', (req, res) => {
    if (!config.mockLogin) return res.status(404).end();
    const room = parseRoom(req.query.room);
    if (!room) return res.status(400).json({ error: 'bad_room' });

    const suffix = randomBytes(4).toString('hex');
    const name = typeof req.query.name === 'string' ? req.query.name : '';
    startSession(res, {
      openid: `mock_${suffix}`,
      nickname: normalizeNickname(name || `测试用户${suffix.slice(0, 4)}`),
      avatar: '',
    });
    res.redirect(homeUrl(room));
  });

  app.post('/api/danmaku', async (req, res) => {
    const session = readSession(req);
    if (!session) return res.status(401).json({ error: 'unauthorized' });

    const room = parseRoom(req.body?.room);
    if (!room) return res.status(400).json({ error: 'bad_room' });

    const text = sanitizeText(req.body?.text);
    if (!text) return res.status(400).json({ error: 'empty' });
    if (textLength(text) > config.maxTextLength) {
      return res.status(400).json({ error: 'too_long', maxTextLength: config.maxTextLength });
    }

    const waitMs = limiter.tryAcquire(session.openid);
    if (waitMs > 0) {
      res.setHeader('Retry-After', Math.ceil(waitMs / 1000));
      return res.status(429).json({ error: 'too_fast', retryAfterMs: waitMs });
    }

    if (!(await isAllowed(text, session))) {
      return res.status(400).json({ error: 'blocked' });
    }

    hub.enqueue(room, {
      id: randomUUID(),
      uid: createHash('sha256').update(session.openid).digest('hex').slice(0, 16),
      nickname: session.nickname,
      avatar: session.avatar,
      text,
      ts: Date.now(),
    });
    res.json({ ok: true, intervalMs: config.userIntervalMs });
  });

  app.get('/api/stats', (req, res) => {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!safeEqual(token, config.screenToken)) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    res.json(hub.snapshot());
  });

  app.use(express.static(config.publicDir));

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
      return res.status(400).json({ error: 'bad_request' });
    }
    console.error('[http] 未处理的错误', err);
    res.status(500).json({ error: 'internal' });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });

  server.on('upgrade', (req, socket, head) => {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      pathname = '';
    }
    if (pathname !== '/ws/screen') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  });

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    let room = null;

    const authTimer = setTimeout(() => ws.close(4401, 'auth timeout'), SCREEN_AUTH_TIMEOUT_MS);

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    // 令牌放在首条消息里而不是 URL 里，避免出现在代理和访问日志中。
    ws.on('message', (data) => {
      if (room) return;
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        msg = null;
      }
      const requested = parseRoom(msg?.room);
      if (msg?.type !== 'auth' || !requested || !safeEqual(msg.token, config.screenToken)) {
        clearTimeout(authTimer);
        // 有些客户端库拿不到自定义关闭码，所以关闭前再发一条明确的错误消息。
        ws.send(JSON.stringify({ type: 'error', code: 'unauthorized' }));
        ws.close(4401, 'unauthorized');
        return;
      }
      clearTimeout(authTimer);
      room = requested;
      hub.addScreen(room, ws);
      ws.send(JSON.stringify({ type: 'ready', room }));
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      if (room) hub.removeScreen(room, ws);
    });
    ws.on('error', () => {});
  });

  const timers = [
    setInterval(() => hub.flush(), config.flushIntervalMs),
    setInterval(() => hub.heartbeat(), config.heartbeatIntervalMs),
    setInterval(() => limiter.sweep(), SWEEP_INTERVAL_MS),
    setInterval(() => {
      for (const ws of wss.clients) {
        if (!ws.isAlive) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        ws.ping();
      }
    }, PING_INTERVAL_MS),
  ];
  for (const timer of timers) timer.unref();

  function close() {
    for (const timer of timers) clearInterval(timer);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  return { app, server, hub, close };
}
