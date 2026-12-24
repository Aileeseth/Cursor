// 压测脚本：模拟大量用户同时发弹幕，并连一块大屏统计实际下发量。
// 只能对 MOCK_LOGIN=1 启动的服务使用。
//
//   node scripts/loadtest.js --users 2000 --duration 20
import { parseArgs } from 'node:util';
import WebSocket from 'ws';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    users: { type: 'string', default: '1000' },
    duration: { type: 'string', default: '15' },
    room: { type: 'string', default: 'loadtest' },
    token: { type: 'string', default: 'dev-screen-token' },
  },
});

const baseUrl = values.url.replace(/\/+$/, '');
const userCount = Number(values.users);
const durationMs = Number(values.duration) * 1000;
const room = values.room;
const LOGIN_CONCURRENCY = 100;

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))];
}

async function login(index) {
  const res = await fetch(`${baseUrl}/auth/mock/login?name=${encodeURIComponent(`压测${index}`)}`, {
    redirect: 'manual',
  });
  if (res.status === 404) {
    throw new Error('服务没有开启 MOCK_LOGIN=1，不能压测');
  }
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .find((c) => c.startsWith('dm_session='));
  if (!cookie) throw new Error(`登录失败：HTTP ${res.status}`);
  return cookie;
}

async function main() {
  const boot = await (await fetch(`${baseUrl}/api/bootstrap`)).json();
  const intervalMs = boot.intervalMs;
  console.log(`目标 ${baseUrl}，${userCount} 个用户，持续 ${durationMs / 1000}s，每人间隔 ${intervalMs}ms`);

  let received = 0;
  const screen = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}/ws/screen`);
  await new Promise((resolve, reject) => {
    screen.on('open', () => screen.send(JSON.stringify({ type: 'auth', token: values.token, room })));
    screen.on('message', (data) => {
      const msg = JSON.parse(data.toString('utf8'));
      if (msg.type === 'ready') resolve();
      if (msg.type === 'danmaku') received += msg.items.length;
    });
    screen.on('close', (code) => reject(new Error(`大屏连接被关闭（${code}），检查 --token`)));
    screen.on('error', reject);
  });

  const cookies = [];
  for (let i = 0; i < userCount; i += LOGIN_CONCURRENCY) {
    const batch = Array.from({ length: Math.min(LOGIN_CONCURRENCY, userCount - i) }, (_, j) => login(i + j));
    cookies.push(...(await Promise.all(batch)));
  }
  console.log(`已登录 ${cookies.length} 个用户，开始发送…`);

  const stats = { ok: 0, limited: 0, failed: 0 };
  const latencies = [];
  const deadline = Date.now() + durationMs;

  async function runUser(cookie, index) {
    // 错开起始时间，避免所有人同一毫秒发出。
    await new Promise((r) => setTimeout(r, Math.random() * Math.max(intervalMs, 1000)));
    let seq = 0;
    while (Date.now() < deadline) {
      const started = performance.now();
      try {
        const res = await fetch(`${baseUrl}/api/danmaku`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ room, text: `压测 ${index}-${seq++}` }),
        });
        await res.arrayBuffer();
        latencies.push(performance.now() - started);
        if (res.status === 200) stats.ok += 1;
        else if (res.status === 429) stats.limited += 1;
        else stats.failed += 1;
      } catch {
        stats.failed += 1;
      }
      await new Promise((r) => setTimeout(r, intervalMs + 50 + Math.random() * 200));
    }
  }

  const started = Date.now();
  await Promise.all(cookies.map(runUser));
  const elapsed = (Date.now() - started) / 1000;
  await new Promise((r) => setTimeout(r, 1000));
  screen.terminate();

  latencies.sort((a, b) => a - b);
  console.log('');
  console.log(`发送成功   ${stats.ok}（约 ${(stats.ok / elapsed).toFixed(0)} 条/秒）`);
  console.log(`被限流     ${stats.limited}`);
  console.log(`失败       ${stats.failed}`);
  console.log(
    `接口耗时   p50 ${percentile(latencies, 50).toFixed(1)}ms  p95 ${percentile(latencies, 95).toFixed(1)}ms  p99 ${percentile(latencies, 99).toFixed(1)}ms`,
  );
  console.log(`大屏收到   ${received}（约 ${(received / elapsed).toFixed(1)} 条/秒，其余按设计被排队上限丢弃）`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
