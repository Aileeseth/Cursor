import { once } from 'node:events';
import http from 'node:http';
import WebSocket from 'ws';

import { createServer } from '../src/app.js';
import { loadConfig } from '../src/config.js';

export async function startServer(env = {}, deps) {
  const config = loadConfig({
    FLUSH_INTERVAL_MS: '20',
    HEARTBEAT_INTERVAL_MS: '100',
    SCREEN_RATE_PER_SEC: '1000',
    BLOCKED_WORDS_FILE: new URL('./fixtures/blocked-words.txt', import.meta.url).pathname,
    ...env,
  });
  const instance = createServer(config, deps);
  instance.server.listen(0, '127.0.0.1');
  await once(instance.server, 'listening');
  const { port } = instance.server.address();
  return {
    config,
    hub: instance.hub,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws/screen`,
    close: instance.close,
  };
}

/** 带 cookie 的简易客户端，每个实例相当于一个用户的浏览器。 */
export class Client {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookies = new Map();
  }

  async request(pathname, { method = 'GET', body, headers = {}, rawBody } = {}) {
    const finalHeaders = { ...headers };
    if (this.cookies.size > 0) {
      finalHeaders.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    let payload = rawBody;
    if (body !== undefined) {
      finalHeaders['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(this.baseUrl + pathname, {
      method,
      headers: finalHeaders,
      body: payload,
      redirect: 'manual',
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      const expired = attrs.some((a) => /^\s*expires=Thu, 01 Jan 1970/i.test(a));
      if (value === '' || expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, json, text };
  }

  async mockLogin(name, room) {
    const query = new URLSearchParams();
    if (name) query.set('name', name);
    if (room) query.set('room', room);
    return this.request(`/auth/mock/login?${query}`);
  }

  send(text, room) {
    return this.request('/api/danmaku', { method: 'POST', body: { text, room } });
  }
}

/** 模拟大屏端：连接、认证，并收集收到的消息。 */
export class Screen {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.messages = [];
    this.waiters = [];
    this.closed = new Promise((resolve) => {
      this.ws.on('close', (code) => resolve(code));
    });
    this.ws.on('error', () => {});
    this.ws.on('message', (data) => {
      this.messages.push(JSON.parse(data.toString('utf8')));
      for (const waiter of [...this.waiters]) waiter();
    });
  }

  async open() {
    if (this.ws.readyState !== WebSocket.OPEN) await once(this.ws, 'open');
    return this;
  }

  async auth(token, room) {
    await this.open();
    this.ws.send(JSON.stringify({ type: 'auth', token, room }));
    await this.waitFor(() => this.messages.some((m) => m.type === 'ready'));
    return this;
  }

  get items() {
    return this.messages.filter((m) => m.type === 'danmaku').flatMap((m) => m.items);
  }

  waitFor(predicate, timeoutMs = 2000) {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (!predicate()) return false;
        clearTimeout(timer);
        this.waiters = this.waiters.filter((w) => w !== check);
        resolve();
        return true;
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== check);
        reject(new Error('等待大屏消息超时'));
      }, timeoutMs);
      if (!check()) this.waiters.push(check);
    });
  }

  close() {
    this.ws.terminate();
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 假的微信接口，记录收到的请求并按 code 返回不同结果。 */
export async function startFakeWechat() {
  const calls = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const query = Object.fromEntries(url.searchParams);
    calls.push({ path: url.pathname, query });
    // 微信接口实际返回的 Content-Type 是 text/plain。
    res.setHeader('Content-Type', 'text/plain');

    if (url.pathname === '/sns/oauth2/access_token') {
      if (query.code === 'bad') {
        return res.end(JSON.stringify({ errcode: 40029, errmsg: 'invalid code' }));
      }
      if (query.code === 'snapshot') {
        return res.end(
          JSON.stringify({ access_token: 'AT', openid: 'o_snapshot', is_snapshotuser: 1 }),
        );
      }
      return res.end(
        JSON.stringify({
          access_token: `AT_${query.code}`,
          expires_in: 7200,
          refresh_token: 'RT',
          openid: `openid_${query.code}`,
          scope: 'snsapi_userinfo',
        }),
      );
    }
    if (url.pathname === '/sns/userinfo') {
      return res.end(
        JSON.stringify({
          openid: query.openid,
          nickname: '微信昵称😀',
          sex: 0,
          headimgurl: 'http://thirdwx.qlogo.cn/mmopen/abc/132',
          privilege: [],
        }),
      );
    }
    res.statusCode = 404;
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    calls,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
