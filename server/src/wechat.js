import { sanitizeText, truncate } from './text.js';

const REQUEST_TIMEOUT_MS = 5000;
const MAX_NICKNAME_LENGTH = 32;
const DEFAULT_NICKNAME = '微信用户';

export class WechatError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WechatError';
    this.code = code;
  }
}

export function callbackUrl(config) {
  return `${config.publicBaseUrl}/auth/wechat/callback`;
}

export function buildAuthorizeUrl(config, state) {
  // 微信对参数顺序敏感，保持与官方文档一致：appid、redirect_uri、response_type、scope、state。
  const query = new URLSearchParams();
  query.set('appid', config.wechatAppId);
  query.set('redirect_uri', callbackUrl(config));
  query.set('response_type', 'code');
  query.set('scope', 'snsapi_userinfo');
  query.set('state', state);
  return `${config.wechatAuthorizeUrl}?${query.toString()}#wechat_redirect`;
}

async function getJson(url) {
  let text;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    text = await res.text();
  } catch (err) {
    throw new WechatError('network', `请求微信接口失败：${err.message}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new WechatError('bad_response', '微信接口返回了无法解析的内容');
  }
  if (data.errcode) {
    throw new WechatError('api_error', `微信接口报错 ${data.errcode}: ${data.errmsg}`);
  }
  return data;
}

export function normalizeNickname(raw) {
  const cleaned = truncate(sanitizeText(raw), MAX_NICKNAME_LENGTH);
  return cleaned || DEFAULT_NICKNAME;
}

export function normalizeAvatar(raw) {
  if (typeof raw !== 'string' || raw === '') return '';
  return raw.replace(/^http:\/\//i, 'https://');
}

export async function fetchUserByCode(config, code) {
  const tokenQuery = new URLSearchParams({
    appid: config.wechatAppId,
    secret: config.wechatSecret,
    code,
    grant_type: 'authorization_code',
  });
  const token = await getJson(`${config.wechatApiBase}/sns/oauth2/access_token?${tokenQuery}`);
  if (!token.access_token || !token.openid) {
    throw new WechatError('bad_response', '微信接口没有返回 access_token 或 openid');
  }
  // 快照页模式下拿到的是虚拟账号，没有真实头像昵称。
  if (Number(token.is_snapshotuser) === 1) {
    throw new WechatError('snapshot_user', '当前为快照页模式');
  }

  const infoQuery = new URLSearchParams({
    access_token: token.access_token,
    openid: token.openid,
    lang: 'zh_CN',
  });
  const info = await getJson(`${config.wechatApiBase}/sns/userinfo?${infoQuery}`);

  return {
    openid: token.openid,
    nickname: normalizeNickname(info.nickname),
    avatar: normalizeAvatar(info.headimgurl),
  };
}
