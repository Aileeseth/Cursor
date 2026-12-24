# 微信 H5 弹幕上大屏

观众用微信扫码打开 H5 页面，授权头像和昵称后发弹幕；服务器限流、过滤、排队后，通过 WebSocket 批量推给 Unity 大屏滚动显示。

```
微信扫码 → H5 页面 → 点击授权 → 后端换取头像昵称 → 发弹幕 (HTTP POST)
                                                      ↓
                      Unity 大屏 ← WebSocket 批量推送 ← 后端（限流、过滤、排队）
```

## 目录

| 路径 | 内容 |
| --- | --- |
| `server/src/` | Node.js 后端：微信网页授权、会话、限流、敏感词、排队、WebSocket 推送 |
| `server/public/index.html` | 手机端 H5 页面 |
| `server/public/screen.html` | 浏览器版大屏，用来在没有 Unity 的情况下联调 |
| `server/scripts/loadtest.js` | 压测脚本 |
| `server/test/` | 自动化测试 |
| `unity/Assets/Danmaku/Scripts/` | Unity 端脚本：连接、头像缓存、弹幕滚动 |

## 本地体验（不需要微信）

需要 Node.js 20.12 或更高版本。

```bash
cd server
npm install
npm run dev
```

`npm run dev` 会以 `MOCK_LOGIN=1` 启动，跳过微信授权，用随机昵称模拟登录：

- 手机页面：<http://localhost:3000/>
- 模拟大屏：<http://localhost:3000/screen.html#token=dev-screen-token>

在手机页面点「模拟登录」后发一条弹幕，模拟大屏上会滚动出来。

## 正式部署

### 1. 服务号配置

- 必须是**已认证的服务号**，订阅号和未认证服务号没有网页授权权限。
- 在公众平台「设置与开发 - 账号设置 - 功能设置」里把你的域名填为**网页授权域名**。按页面提示下载的校验文件放到 `server/public/` 目录下，就能在域名根路径访问到。
- 域名需要备案并配置 HTTPS，对外不能带端口号。

### 2. 配置环境变量

```bash
cd server
cp .env.example .env
```

| 变量 | 说明 |
| --- | --- |
| `PUBLIC_BASE_URL` | 对外地址，例如 `https://danmaku.example.com`，要和网页授权域名一致 |
| `WECHAT_APPID` / `WECHAT_SECRET` | 服务号的 AppID 和 AppSecret，只放在服务器上 |
| `SESSION_SECRET` | 会话签名密钥，至少 32 个字符，可用 `openssl rand -hex 32` 生成 |
| `SCREEN_TOKEN` | 大屏连接令牌，至少 16 个字符，Unity 里要填同一个值 |

其它可选项（限流间隔、字数上限、下发速率等）见 `server/.env.example`。线上不要设置 `MOCK_LOGIN`。

### 3. 启动并配置反向代理

```bash
npm install --omit=dev
npm start
```

服务默认监听 3000 端口，前面用 Nginx 做 HTTPS 和 WebSocket 转发：

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name danmaku.example.com;
    # ssl_certificate / ssl_certificate_key 略

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 120s;
    }
}
```

### 4. 生成二维码

二维码内容就是 H5 地址：`https://danmaku.example.com/`。

同时有多场活动或多块大屏时，在地址后面加房间号：`https://danmaku.example.com/?room=hall-1`，Unity 端填同样的房间号。房间号只能包含字母、数字、`_` 和 `-`，最长 32 位。

## Unity 接入

脚本按 Unity 2021.3 的 API 编写，文字使用 uGUI 的 `Text`。留空字体时使用 Unity 内置字体；如果中文显示成方块，在 `DanmakuScreen` 的 **Font** 上指定一个中文字体。

1. 安装 NativeWebSocket 2.x：Package Manager → Add package from git URL → `https://github.com/endel/NativeWebSocket.git#upm-2`。
2. 把 `unity/Assets/Danmaku` 整个目录拷到你工程的 `Assets` 下。
3. 场景里建一个 Canvas（建议 Canvas Scaler 设为 Scale With Screen Size），在它下面建一个铺满屏幕的空物体（RectTransform 四边拉伸）。
4. 在这个物体上挂 `DanmakuClient` 和 `DanmakuScreen`。
5. 在 `DanmakuClient` 上填写：
   - **Server Url**：`wss://danmaku.example.com/ws/screen`（本地调试是 `ws://localhost:3000/ws/screen`）
   - **Room**：房间号，留空为 `default`
   - **Screen Token**：服务器的 `SCREEN_TOKEN`
6. 运行。不连服务器也可以先看效果：运行状态下，在 `DanmakuScreen` 组件的右键菜单里点「发一条测试弹幕」。

可调项都在 `DanmakuScreen` 的 Inspector 里：滚动速度、行高、行间距、同一行的最小间距、本地排队上限。想换样式，可以做一个带 `DanmakuItemView` 的预制体拖到 **Item Prefab** 上；子节点位置由脚本按文字宽度排布，不要再加自动布局组件。

## 消息协议

H5 发弹幕：

```
POST /api/danmaku
{ "text": "新年快乐", "room": "hall-1" }
```

成功返回 `{ "ok": true, "intervalMs": 3000 }`。失败时 `error` 字段为 `unauthorized`（401）、`too_fast`（429，带 `retryAfterMs`）、`empty`、`too_long`、`blocked`、`bad_room`（400）。

大屏连接 `/ws/screen` 后，第一条消息必须在 5 秒内发认证：

```json
{ "type": "auth", "token": "<SCREEN_TOKEN>", "room": "hall-1" }
```

之后服务器下发：

```json
{ "type": "ready", "room": "hall-1" }
{ "type": "danmaku", "items": [
  { "id": "…", "uid": "…", "nickname": "张三", "avatar": "https://…/132", "text": "新年快乐", "ts": 1798123456789 }
] }
{ "type": "hb", "ts": 1798123456789 }
```

- `danmaku` 每 200ms 最多一批，`uid` 是 openid 的哈希，可用来区分用户，`avatar` 可能为空字符串。
- `hb` 是心跳，默认每 5 秒一次。大屏端超过 15 秒收不到任何消息就应当重连。
- 令牌错误时服务器先发 `{ "type": "error", "code": "unauthorized" }`，再以 4401 关闭连接。

## 高并发下的行为

屏幕同时能显示的弹幕有限，所以服务器不会把所有弹幕都推给大屏：

- 每个用户默认 3 秒只能发一条（`USER_INTERVAL_MS`），最多 30 字（`MAX_TEXT_LENGTH`）。
- 每个房间按 `SCREEN_RATE_PER_SEC`（默认每秒 20 条）匀速下发。
- 排队上限 `QUEUE_MAX`（默认 100），满了丢最旧的；排队超过 `MAX_AGE_MS`（默认 15 秒）的也丢弃。高峰时一条弹幕从发出到上屏最多约 `QUEUE_MAX / SCREEN_RATE_PER_SEC` 秒。
- 没有大屏在线时不下发，大屏重连后不会刷出一堆过期弹幕。

查看实时统计：

```bash
curl -H "Authorization: Bearer <SCREEN_TOKEN>" https://danmaku.example.com/api/stats
```

## 内容审核

- `server/blocked-words.txt` 是敏感词表，每行一个词，修改后重启生效。
- 要接云厂商的文本审核，在 `server/src/index.js` 里给 `createServer` 传入自己的 `moderate` 函数：

```js
const { server, close } = createServer(config, {
  // 返回 true 放行，false 拒绝
  moderate: async (text, user) => callYourModerationApi(text),
});
```

## 测试与压测

```bash
cd server
npm test
```

压测（服务要以 `MOCK_LOGIN=1` 启动）：

```bash
npm run dev
node scripts/loadtest.js --users 2000 --duration 20
```

## 当前限制

- Unity 脚本通过了针对 Unity 2021.3 程序集的编译检查，连接逻辑也用 NativeWebSocket 和本服务做过联调，但还没有在 Unity 编辑器里实际运行过，首次接入时请留意显示效果。
- 限流和排队都在单个进程的内存里，只能单实例运行。需要多实例时，要把它们换成 Redis，并用发布订阅把弹幕转到大屏所在的实例。
- uGUI 的 `Text` 不支持彩色 emoji，昵称或弹幕里的 emoji 可能显示为空白。要显示 emoji 需要换成 TextMeshPro 并配置带 emoji 的字体。
- Unity 脚本没有针对 WebGL 打包做过验证；WebGL 下头像下载还会受浏览器跨域限制。
