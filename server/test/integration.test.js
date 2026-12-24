import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { Client, Screen, sleep, startFakeWechat, startServer } from './helpers.js';

describe('调试模式下的完整链路', () => {
  let srv;
  const screens = [];

  async function screen(room, token = srv.config.screenToken) {
    const s = new Screen(srv.wsUrl);
    screens.push(s);
    return s.auth(token, room);
  }

  before(async () => {
    srv = await startServer({ MOCK_LOGIN: '1', USER_INTERVAL_MS: '300', MAX_TEXT_LENGTH: '10' });
  });

  after(async () => {
    for (const s of screens) s.close();
    await srv.close();
  });

  test('未登录时 bootstrap 返回登录地址，不能发弹幕', async () => {
    const client = new Client(srv.baseUrl);
    const boot = await client.request('/api/bootstrap');
    assert.equal(boot.status, 200);
    assert.equal(boot.json.user, null);
    assert.equal(boot.json.mock, true);
    assert.equal(boot.json.authUrl, '/auth/mock/login?room=default');
    assert.equal(boot.json.maxTextLength, 10);
    assert.equal(boot.headers.get('cache-control'), 'no-store');

    const sent = await client.send('你好');
    assert.equal(sent.status, 401);
  });

  test('登录后发弹幕，大屏收到带头像昵称的消息', async () => {
    const s = await screen();
    const client = new Client(srv.baseUrl);
    const login = await client.mockLogin('张三');
    assert.equal(login.status, 302);
    assert.equal(login.headers.get('location'), '/');

    const boot = await client.request('/api/bootstrap');
    assert.deepEqual(boot.json.user, { nickname: '张三', avatar: '' });

    const sent = await client.send('  新年\n快乐  ');
    assert.equal(sent.status, 200);
    assert.deepEqual(sent.json, { ok: true, intervalMs: 300 });

    await s.waitFor(() => s.items.length === 1);
    const [item] = s.items;
    assert.equal(item.nickname, '张三');
    assert.equal(item.text, '新年 快乐');
    assert.equal(item.avatar, '');
    assert.match(item.id, /^[0-9a-f-]{36}$/);
    assert.match(item.uid, /^[0-9a-f]{16}$/);
    assert.equal(typeof item.ts, 'number');
    assert.equal('openid' in item, false);
  });

  test('同一用户发太快会被限流，等待后恢复', async () => {
    const client = new Client(srv.baseUrl);
    await client.mockLogin('李四');
    assert.equal((await client.send('第一条')).status, 200);

    const second = await client.send('第二条');
    assert.equal(second.status, 429);
    assert.equal(second.json.error, 'too_fast');
    assert.ok(second.json.retryAfterMs > 0 && second.json.retryAfterMs <= 300);
    assert.equal(second.headers.get('retry-after'), '1');

    await sleep(second.json.retryAfterMs + 20);
    assert.equal((await client.send('第三条')).status, 200);
  });

  test('不同用户互不影响限流', async () => {
    const a = new Client(srv.baseUrl);
    const b = new Client(srv.baseUrl);
    await a.mockLogin('甲');
    await b.mockLogin('乙');
    assert.equal((await a.send('来自甲')).status, 200);
    assert.equal((await b.send('来自乙')).status, 200);
  });

  test('内容校验：空、超长、敏感词、错误的房间和请求体', async () => {
    const client = new Client(srv.baseUrl);
    await client.mockLogin('王五');

    assert.equal((await client.send('   ')).json.error, 'empty');
    assert.equal((await client.send(12345)).json.error, 'empty');
    const tooLong = await client.send('一二三四五六七八九十多');
    assert.equal(tooLong.status, 400);
    assert.equal(tooLong.json.error, 'too_long');
    assert.equal((await client.send('你好', 'bad room!')).json.error, 'bad_room');

    const badJson = await client.request('/api/danmaku', {
      method: 'POST',
      rawBody: '{oops',
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(badJson.status, 400);

    const huge = await client.request('/api/danmaku', {
      method: 'POST',
      body: { text: 'x'.repeat(5000) },
    });
    assert.equal(huge.status, 400);

    const blocked = await client.send('测试违禁词');
    assert.equal(blocked.status, 400);
    assert.equal(blocked.json.error, 'blocked');
  });

  test('刚好达到字数上限的弹幕可以发送，emoji 按一个字计', async () => {
    const s = await screen('len');
    const client = new Client(srv.baseUrl);
    await client.mockLogin('赵六');
    const text = '一二三四五六七八九😀';
    assert.equal((await client.send(text, 'len')).status, 200);
    await s.waitFor(() => s.items.length === 1);
    assert.equal(s.items[0].text, text);
  });

  test('房间之间互相隔离', async () => {
    const a = await screen('room-a');
    const b = await screen('room-b');
    const client = new Client(srv.baseUrl);
    await client.mockLogin('钱七');
    assert.equal((await client.send('只给 A', 'room-a')).status, 200);
    await a.waitFor(() => a.items.length === 1);
    await sleep(80);
    assert.equal(b.items.length, 0);
  });

  test('同一房间的多块大屏都能收到', async () => {
    const a = await screen('multi');
    const b = await screen('multi');
    const client = new Client(srv.baseUrl);
    await client.mockLogin('孙八');
    await client.send('大家好', 'multi');
    await Promise.all([a.waitFor(() => a.items.length === 1), b.waitFor(() => b.items.length === 1)]);
  });

  test('大屏令牌错误或首条消息不是认证会被断开', async () => {
    const wrong = new Screen(srv.wsUrl);
    screens.push(wrong);
    await wrong.open();
    wrong.ws.send(JSON.stringify({ type: 'auth', token: 'nope' }));
    assert.equal(await wrong.closed, 4401);
    assert.deepEqual(wrong.messages, [{ type: 'error', code: 'unauthorized' }]);

    const garbage = new Screen(srv.wsUrl);
    screens.push(garbage);
    await garbage.open();
    garbage.ws.send('not json');
    assert.equal(await garbage.closed, 4401);

    const badRoom = new Screen(srv.wsUrl);
    screens.push(badRoom);
    await badRoom.open();
    badRoom.ws.send(JSON.stringify({ type: 'auth', token: srv.config.screenToken, room: '../x' }));
    assert.equal(await badRoom.closed, 4401);
  });

  test('未认证的连接收不到弹幕', async () => {
    const lurker = new Screen(srv.wsUrl);
    screens.push(lurker);
    await lurker.open();
    const client = new Client(srv.baseUrl);
    await client.mockLogin('周九');
    await client.send('悄悄话');
    await sleep(100);
    assert.equal(lurker.messages.length, 0);
  });

  test('大屏会定期收到心跳', async () => {
    const s = await screen('hb');
    await s.waitFor(() => s.messages.some((m) => m.type === 'hb'));
  });

  test('其它路径的 WebSocket 升级被拒绝', async () => {
    const other = new Screen(srv.wsUrl.replace('/ws/screen', '/ws/other'));
    screens.push(other);
    await other.closed;
    assert.equal(other.messages.length, 0);
  });

  test('统计接口需要大屏令牌', async () => {
    const client = new Client(srv.baseUrl);
    assert.equal((await client.request('/api/stats')).status, 401);
    const ok = await client.request('/api/stats', {
      headers: { authorization: `Bearer ${srv.config.screenToken}` },
    });
    assert.equal(ok.status, 200);
    assert.ok(ok.json.accepted >= 1);
    assert.equal(typeof ok.json.rooms, 'object');
  });

  test('被篡改的会话 cookie 无效', async () => {
    const client = new Client(srv.baseUrl);
    await client.mockLogin('吴十');
    const token = client.cookies.get('dm_session');
    const forged = Buffer.from(JSON.stringify({ openid: 'x', nickname: '伪造', exp: Date.now() + 1e6 }));
    client.cookies.set('dm_session', `${forged.toString('base64url')}.${token.split('.')[1]}`);
    assert.equal((await client.send('伪造')).status, 401);
  });

  test('静态页面可访问', async () => {
    const client = new Client(srv.baseUrl);
    const home = await client.request('/');
    assert.equal(home.status, 200);
    assert.match(home.text, /发弹幕上大屏/);
    assert.equal((await client.request('/screen.html')).status, 200);
    assert.deepEqual((await client.request('/healthz')).json, { ok: true });
  });
});

describe('大屏下发速率', () => {
  test('大量用户同时发时按配置速率下发，超出队列上限的丢弃', async () => {
    const srv = await startServer({
      MOCK_LOGIN: '1',
      SCREEN_RATE_PER_SEC: '50',
      FLUSH_INTERVAL_MS: '100',
      QUEUE_MAX: '40',
    });
    const s = await new Screen(srv.wsUrl).auth(srv.config.screenToken);
    try {
      const clients = await Promise.all(
        Array.from({ length: 100 }, async (_, i) => {
          const c = new Client(srv.baseUrl);
          await c.mockLogin(`用户${i}`);
          return c;
        }),
      );
      const started = Date.now();
      const results = await Promise.all(clients.map((c, i) => c.send(`弹幕${i}`)));
      assert.ok(results.every((r) => r.status === 200));

      await sleep(450 - (Date.now() - started));
      // 50 条/秒，约 450ms 内不应超过 ~30 条（含一次取整余量）。
      assert.ok(s.items.length <= 35, `450ms 内收到 ${s.items.length} 条`);

      await sleep(1200);
      const stats = srv.hub.snapshot();
      assert.equal(stats.accepted, 100);
      assert.equal(stats.delivered + stats.droppedOverflow, 100);
      assert.ok(stats.droppedOverflow > 0);
      assert.equal(s.items.length, stats.delivered);
      assert.equal(new Set(s.items.map((i) => i.id)).size, s.items.length);
    } finally {
      s.close();
      await srv.close();
    }
  });
});

describe('微信网页授权流程（对接假的微信接口）', () => {
  let srv;
  let wechat;

  before(async () => {
    wechat = await startFakeWechat();
    srv = await startServer({
      WECHAT_APPID: 'wx_test_appid',
      WECHAT_SECRET: 'wx_test_secret',
      WECHAT_API_BASE: wechat.baseUrl,
      PUBLIC_BASE_URL: 'https://danmaku.example.com',
      SESSION_SECRET: 'k'.repeat(32),
      SCREEN_TOKEN: 't'.repeat(16),
    });
  });

  after(async () => {
    await srv.close();
    await wechat.close();
  });

  async function beginLogin(room) {
    const client = new Client(srv.baseUrl);
    const boot = await client.request(`/api/bootstrap${room ? `?room=${room}` : ''}`);
    const authUrl = new URL(boot.json.authUrl);
    return { client, boot, authUrl, state: authUrl.searchParams.get('state') };
  }

  test('bootstrap 给出符合微信要求的授权链接', async () => {
    const { boot, authUrl, state, client } = await beginLogin();
    assert.equal(boot.json.user, null);
    assert.equal(boot.json.mock, false);
    assert.equal(authUrl.origin + authUrl.pathname, 'https://open.weixin.qq.com/connect/oauth2/authorize');
    assert.equal(authUrl.searchParams.get('appid'), 'wx_test_appid');
    assert.equal(
      authUrl.searchParams.get('redirect_uri'),
      'https://danmaku.example.com/auth/wechat/callback',
    );
    assert.equal(authUrl.searchParams.get('response_type'), 'code');
    assert.equal(authUrl.searchParams.get('scope'), 'snsapi_userinfo');
    assert.match(state, /^[a-f0-9]{32}$/);
    assert.equal(authUrl.hash, '#wechat_redirect');
    assert.ok(client.cookies.has('dm_oauth'));
    assert.ok(!boot.json.authUrl.includes('wx_test_secret'));
  });

  test('回调成功后建立会话，拿到昵称和 https 头像', async () => {
    const { client, state } = await beginLogin('hall-1');
    wechat.calls.length = 0;

    const cb = await client.request(`/auth/wechat/callback?code=good1&state=${state}`);
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get('location'), '/?room=hall-1');
    assert.ok(client.cookies.has('dm_session'));
    assert.ok(!client.cookies.has('dm_oauth'));

    assert.deepEqual(wechat.calls[0], {
      path: '/sns/oauth2/access_token',
      query: {
        appid: 'wx_test_appid',
        secret: 'wx_test_secret',
        code: 'good1',
        grant_type: 'authorization_code',
      },
    });
    assert.deepEqual(wechat.calls[1], {
      path: '/sns/userinfo',
      query: { access_token: 'AT_good1', openid: 'openid_good1', lang: 'zh_CN' },
    });

    const boot = await client.request('/api/bootstrap?room=hall-1');
    assert.deepEqual(boot.json.user, {
      nickname: '微信昵称😀',
      avatar: 'https://thirdwx.qlogo.cn/mmopen/abc/132',
    });
    assert.equal(boot.json.authUrl, undefined);

    const s = await new Screen(srv.wsUrl).auth('t'.repeat(16), 'hall-1');
    try {
      assert.equal((await client.send('来自微信', 'hall-1')).status, 200);
      await s.waitFor(() => s.items.length === 1);
      assert.equal(s.items[0].nickname, '微信昵称😀');
      assert.equal(s.items[0].avatar, 'https://thirdwx.qlogo.cn/mmopen/abc/132');
    } finally {
      s.close();
    }
  });

  test('会话 cookie 是 HttpOnly、Secure、SameSite=Lax', async () => {
    const { client, state } = await beginLogin();
    const res = await fetch(`${srv.baseUrl}/auth/wechat/callback?code=good2&state=${state}`, {
      headers: { cookie: `dm_oauth=${client.cookies.get('dm_oauth')}` },
      redirect: 'manual',
    });
    const session = res.headers.getSetCookie().find((c) => c.startsWith('dm_session='));
    assert.match(session, /HttpOnly/i);
    assert.match(session, /Secure/i);
    assert.match(session, /SameSite=Lax/i);
  });

  test('state 不匹配或缺少 state cookie 时拒绝登录', async () => {
    const { client } = await beginLogin();
    wechat.calls.length = 0;
    const cb = await client.request('/auth/wechat/callback?code=good3&state=deadbeef');
    assert.equal(cb.headers.get('location'), '/?err=state_mismatch');
    assert.ok(!client.cookies.has('dm_session'));
    assert.equal(wechat.calls.length, 0);

    const fresh = new Client(srv.baseUrl);
    const noCookie = await fresh.request('/auth/wechat/callback?code=good3&state=abc');
    assert.equal(noCookie.headers.get('location'), '/?err=state_mismatch');
    assert.ok(!fresh.cookies.has('dm_session'));
  });

  test('用户未授权（没有 code）', async () => {
    const { client, state } = await beginLogin('hall-2');
    const cb = await client.request(`/auth/wechat/callback?state=${state}`);
    assert.equal(cb.headers.get('location'), '/?room=hall-2&err=denied');
    assert.ok(!client.cookies.has('dm_session'));
  });

  test('快照页模式的虚拟账号被拒绝', async () => {
    const { client, state } = await beginLogin();
    const cb = await client.request(`/auth/wechat/callback?code=snapshot&state=${state}`);
    assert.equal(cb.headers.get('location'), '/?err=snapshot_user');
    assert.ok(!client.cookies.has('dm_session'));
  });

  test('微信接口报错时提示重试', async () => {
    const { client, state } = await beginLogin();
    const cb = await client.request(`/auth/wechat/callback?code=bad&state=${state}`);
    assert.equal(cb.headers.get('location'), '/?err=wechat_failed');
    assert.ok(!client.cookies.has('dm_session'));
  });

  test('非调试模式下没有模拟登录入口', async () => {
    const client = new Client(srv.baseUrl);
    const res = await client.request('/auth/mock/login');
    assert.equal(res.status, 404);
    assert.ok(!client.cookies.has('dm_session'));
  });
});
