import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function int(value, fallback, { min = 0 } = {}) {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min) {
    throw new Error(`配置值无效：${value}（需要不小于 ${min} 的数字）`);
  }
  return n;
}

export function loadConfig(env = process.env) {
  const mockLogin = env.MOCK_LOGIN === '1';

  const config = {
    port: int(env.PORT, 3000),
    publicBaseUrl: (env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
    mockLogin,

    wechatAppId: env.WECHAT_APPID || '',
    wechatSecret: env.WECHAT_SECRET || '',
    wechatAuthorizeUrl:
      env.WECHAT_AUTHORIZE_URL || 'https://open.weixin.qq.com/connect/oauth2/authorize',
    wechatApiBase: (env.WECHAT_API_BASE || 'https://api.weixin.qq.com').replace(/\/+$/, ''),

    sessionSecret: env.SESSION_SECRET || '',
    sessionTtlMs: int(env.SESSION_TTL_HOURS, 12, { min: 1 }) * 3600 * 1000,
    screenToken: env.SCREEN_TOKEN || '',

    userIntervalMs: int(env.USER_INTERVAL_MS, 3000),
    maxTextLength: int(env.MAX_TEXT_LENGTH, 30, { min: 1 }),
    queueMax: int(env.QUEUE_MAX, 500, { min: 1 }),
    maxAgeMs: int(env.MAX_AGE_MS, 30000, { min: 1000 }),
    flushIntervalMs: int(env.FLUSH_INTERVAL_MS, 200, { min: 20 }),
    screenRatePerSec: int(env.SCREEN_RATE_PER_SEC, 20, { min: 1 }),
    heartbeatIntervalMs: int(env.HEARTBEAT_INTERVAL_MS, 5000, { min: 100 }),

    blockedWordsFile: env.BLOCKED_WORDS_FILE || path.join(serverRoot, 'blocked-words.txt'),
    publicDir: path.join(serverRoot, 'public'),
  };

  if (mockLogin) {
    config.sessionSecret ||= randomBytes(32).toString('hex');
    config.screenToken ||= 'dev-screen-token';
  } else {
    const missing = [];
    if (!config.wechatAppId) missing.push('WECHAT_APPID');
    if (!config.wechatSecret) missing.push('WECHAT_SECRET');
    if (!config.publicBaseUrl) missing.push('PUBLIC_BASE_URL');
    if (!config.sessionSecret) missing.push('SESSION_SECRET');
    if (!config.screenToken) missing.push('SCREEN_TOKEN');
    if (missing.length > 0) {
      throw new Error(
        `缺少配置：${missing.join('、')}。本地调试可设置 MOCK_LOGIN=1 跳过微信授权。`,
      );
    }
    if (config.sessionSecret.length < 32) {
      throw new Error('SESSION_SECRET 至少需要 32 个字符');
    }
    if (config.screenToken.length < 16) {
      throw new Error('SCREEN_TOKEN 至少需要 16 个字符');
    }
  }

  config.secureCookies = config.publicBaseUrl.startsWith('https://');
  return config;
}
