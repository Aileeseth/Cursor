import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServer } from './app.js';
import { loadConfig } from './config.js';

const envFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`[config] ${err.message}`);
  process.exit(1);
}

const { server, close } = createServer(config);

server.listen(config.port, () => {
  console.log(`[server] 已启动，端口 ${config.port}`);
  if (config.mockLogin) {
    console.log('[server] MOCK_LOGIN=1：已跳过微信授权，仅用于本地调试，不要用于线上');
    console.log(`[server] H5 页面   http://localhost:${config.port}/`);
    console.log(
      `[server] 模拟大屏  http://localhost:${config.port}/screen.html#token=${config.screenToken}`,
    );
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await close();
    process.exit(0);
  });
}
