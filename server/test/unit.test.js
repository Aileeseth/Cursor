import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { DanmakuHub } from '../src/danmakuHub.js';
import { RateLimiter } from '../src/rateLimiter.js';
import { parseCookies, safeEqual, signToken, verifyToken } from '../src/session.js';
import { containsBlockedWord, sanitizeText, textLength, truncate } from '../src/text.js';
import { buildAuthorizeUrl, normalizeAvatar, normalizeNickname } from '../src/wechat.js';

function fakeSocket() {
  return {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    send(payload) {
      this.sent.push(JSON.parse(payload));
    },
  };
}

function danmakuItems(socket) {
  return socket.sent.filter((m) => m.type === 'danmaku').flatMap((m) => m.items);
}

test('session token: 往返、篡改、过期', () => {
  const secret = 's'.repeat(32);
  const token = signToken({ openid: 'o1', nickname: '张三' }, secret, 1000, 10_000);
  assert.deepEqual(verifyToken(token, secret, 10_500), {
    openid: 'o1',
    nickname: '张三',
    exp: 11_000,
  });
  assert.equal(verifyToken(token, secret, 11_000), null);
  assert.equal(verifyToken(token, 'x'.repeat(32), 10_500), null);

  const [body, sig] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ openid: 'admin', exp: 99_999_999 })).toString('base64url');
  assert.equal(verifyToken(`${forged}.${sig}`, secret, 10_500), null);
  assert.equal(verifyToken(body, secret, 10_500), null);
  assert.equal(verifyToken(undefined, secret), null);
  assert.equal(verifyToken('', secret), null);
});

test('safeEqual 和 parseCookies', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual(undefined, 'abc'), false);
  assert.deepEqual(parseCookies('a=1; b=x%20y; c=a.b=c'), { a: '1', b: 'x y', c: 'a.b=c' });
  assert.deepEqual(parseCookies(undefined), {});
});

test('sanitizeText: 去掉控制字符和零宽字符，保留组合 emoji', () => {
  assert.equal(sanitizeText('  你好\n\t世界  '), '你好 世界');
  assert.equal(sanitizeText('a\u200Bb\u202Ec\uFEFF'), 'abc');
  assert.equal(sanitizeText('\u0000\u0007'), '');
  assert.equal(sanitizeText(123), '');
  assert.equal(sanitizeText(null), '');
  const family = '👨\u200D👩\u200D👧';
  assert.equal(sanitizeText(family), family);
});

test('textLength 和 truncate 按字符而不是 UTF-16 单元计数', () => {
  assert.equal(textLength('你好😀'), 3);
  assert.equal(truncate('你好😀世界', 3), '你好😀');
  assert.equal(truncate('短', 3), '短');
});

test('containsBlockedWord: 忽略大小写、全半角和空白', () => {
  const words = ['badword', '违禁'];
  assert.equal(containsBlockedWord('this is BadWord!', words), true);
  assert.equal(containsBlockedWord('ｂａｄｗｏｒｄ', words), true);
  assert.equal(containsBlockedWord('违 禁 内容', words), true);
  assert.equal(containsBlockedWord('正常内容', words), false);
  assert.equal(containsBlockedWord('任何内容', []), false);
});

test('RateLimiter: 间隔内拒绝并返回剩余等待时间', () => {
  let now = 1000;
  const limiter = new RateLimiter(3000, () => now);
  assert.equal(limiter.tryAcquire('u1'), 0);
  now = 2000;
  assert.equal(limiter.tryAcquire('u1'), 2000);
  assert.equal(limiter.tryAcquire('u2'), 0);
  now = 4000;
  assert.equal(limiter.tryAcquire('u1'), 0);

  now = 10_000;
  limiter.sweep();
  assert.equal(limiter.last.size, 0);
});

test('RateLimiter: 间隔为 0 时不限流', () => {
  const limiter = new RateLimiter(0);
  assert.equal(limiter.tryAcquire('u1'), 0);
  assert.equal(limiter.tryAcquire('u1'), 0);
});

test('DanmakuHub: 按速率分批下发', () => {
  let now = 0;
  const hub = new DanmakuHub({
    queueMax: 100,
    maxAgeMs: 60_000,
    flushIntervalMs: 200,
    ratePerSec: 20,
    now: () => now,
  });
  const screen = fakeSocket();
  hub.addScreen('r', screen);
  for (let i = 0; i < 10; i++) hub.enqueue('r', { id: i, ts: now });

  hub.flush();
  assert.deepEqual(danmakuItems(screen).map((i) => i.id), [0, 1, 2, 3]);
  hub.flush();
  hub.flush();
  assert.deepEqual(danmakuItems(screen).map((i) => i.id), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(hub.snapshot().delivered, 10);
});

test('DanmakuHub: 速率与间隔不整除时长期速率仍然准确', () => {
  const hub = new DanmakuHub({
    queueMax: 1000,
    maxAgeMs: 60_000,
    flushIntervalMs: 100,
    ratePerSec: 25,
    now: () => 0,
  });
  const screen = fakeSocket();
  hub.addScreen('r', screen);
  for (let i = 0; i < 500; i++) hub.enqueue('r', { id: i, ts: 0 });
  for (let i = 0; i < 40; i++) hub.flush();
  assert.equal(danmakuItems(screen).length, 100);
});

test('DanmakuHub: 空闲后不会攒出突发', () => {
  const hub = new DanmakuHub({
    queueMax: 1000,
    maxAgeMs: 60_000,
    flushIntervalMs: 200,
    ratePerSec: 20,
    now: () => 0,
  });
  const screen = fakeSocket();
  hub.addScreen('r', screen);
  for (let i = 0; i < 50; i++) hub.flush();
  for (let i = 0; i < 100; i++) hub.enqueue('r', { id: i, ts: 0 });
  hub.flush();
  assert.ok(danmakuItems(screen).length <= 5);
});

test('DanmakuHub: 队列满时丢最旧的', () => {
  const hub = new DanmakuHub({
    queueMax: 3,
    maxAgeMs: 60_000,
    flushIntervalMs: 1000,
    ratePerSec: 100,
    now: () => 0,
  });
  const screen = fakeSocket();
  hub.addScreen('r', screen);
  for (let i = 0; i < 5; i++) hub.enqueue('r', { id: i, ts: 0 });
  hub.flush();
  assert.deepEqual(danmakuItems(screen).map((i) => i.id), [2, 3, 4]);
  assert.equal(hub.snapshot().droppedOverflow, 2);
});

test('DanmakuHub: 没有大屏时不下发，过期的丢弃', () => {
  let now = 0;
  const hub = new DanmakuHub({
    queueMax: 100,
    maxAgeMs: 30_000,
    flushIntervalMs: 200,
    ratePerSec: 20,
    now: () => now,
  });
  hub.enqueue('r', { id: 'old', ts: 0 });
  hub.flush();
  assert.equal(hub.snapshot().rooms.r.queued, 1);

  now = 20_000;
  hub.enqueue('r', { id: 'fresh', ts: now });
  now = 31_000;
  const screen = fakeSocket();
  hub.addScreen('r', screen);
  hub.flush();
  assert.deepEqual(danmakuItems(screen).map((i) => i.id), ['fresh']);
  assert.equal(hub.snapshot().droppedExpired, 1);
});

test('DanmakuHub: 房间隔离、跳过未就绪的连接、清理空房间', () => {
  const hub = new DanmakuHub({
    queueMax: 100,
    maxAgeMs: 60_000,
    flushIntervalMs: 1000,
    ratePerSec: 100,
    now: () => 0,
  });
  const a = fakeSocket();
  const b = fakeSocket();
  const closing = fakeSocket();
  closing.readyState = 2;
  hub.addScreen('a', a);
  hub.addScreen('a', closing);
  hub.addScreen('b', b);
  hub.enqueue('a', { id: 1, ts: 0 });
  hub.flush();
  assert.equal(danmakuItems(a).length, 1);
  assert.equal(danmakuItems(b).length, 0);
  assert.equal(closing.sent.length, 0);

  hub.heartbeat();
  assert.equal(a.sent.at(-1).type, 'hb');
  assert.equal(b.sent.at(-1).type, 'hb');

  hub.removeScreen('a', a);
  hub.removeScreen('a', closing);
  hub.flush();
  assert.equal('a' in hub.snapshot().rooms, false);
});

test('微信授权链接：参数顺序和回调地址', () => {
  const url = buildAuthorizeUrl(
    {
      wechatAppId: 'wx123',
      wechatAuthorizeUrl: 'https://open.weixin.qq.com/connect/oauth2/authorize',
      publicBaseUrl: 'https://danmaku.example.com',
    },
    'abc123',
  );
  assert.equal(
    url,
    'https://open.weixin.qq.com/connect/oauth2/authorize?appid=wx123' +
      '&redirect_uri=https%3A%2F%2Fdanmaku.example.com%2Fauth%2Fwechat%2Fcallback' +
      '&response_type=code&scope=snsapi_userinfo&state=abc123#wechat_redirect',
  );
});

test('昵称和头像归一化', () => {
  assert.equal(normalizeNickname('  张\n三 '), '张 三');
  assert.equal(normalizeNickname(''), '微信用户');
  assert.equal(normalizeNickname(undefined), '微信用户');
  assert.equal(textLength(normalizeNickname('字'.repeat(100))), 32);
  assert.equal(normalizeAvatar('http://thirdwx.qlogo.cn/a/132'), 'https://thirdwx.qlogo.cn/a/132');
  assert.equal(normalizeAvatar('https://thirdwx.qlogo.cn/a/132'), 'https://thirdwx.qlogo.cn/a/132');
  assert.equal(normalizeAvatar(''), '');
  assert.equal(normalizeAvatar(undefined), '');
});

test('loadConfig: 非调试模式下缺少配置会报错', () => {
  assert.throws(() => loadConfig({}), /WECHAT_APPID/);
  assert.throws(
    () =>
      loadConfig({
        WECHAT_APPID: 'wx',
        WECHAT_SECRET: 's',
        PUBLIC_BASE_URL: 'https://a.example.com',
        SESSION_SECRET: 'short',
        SCREEN_TOKEN: 't'.repeat(16),
      }),
    /SESSION_SECRET/,
  );
  assert.throws(() => loadConfig({ MOCK_LOGIN: '1', USER_INTERVAL_MS: 'abc' }), /配置值无效/);

  const config = loadConfig({
    WECHAT_APPID: 'wx',
    WECHAT_SECRET: 's',
    PUBLIC_BASE_URL: 'https://a.example.com/',
    SESSION_SECRET: 'k'.repeat(32),
    SCREEN_TOKEN: 't'.repeat(16),
  });
  assert.equal(config.publicBaseUrl, 'https://a.example.com');
  assert.equal(config.secureCookies, true);
  assert.equal(config.mockLogin, false);

  const mock = loadConfig({ MOCK_LOGIN: '1' });
  assert.equal(mock.mockLogin, true);
  assert.ok(mock.sessionSecret.length >= 32);
  assert.equal(mock.secureCookies, false);
});
