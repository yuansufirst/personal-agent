# 实时流式语音转文字（豆包 / 阿里云百炼）云端接入说明

## 为什么走云端 WebSocket 中转

火山引擎豆包（`wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async`）和阿里云百炼（`wss://dashscope.aliyuncs.com/api-ws/v1/inference`）在 WebSocket 握手阶段都要求携带自定义鉴权请求头（`X-Api-App-Key` / `X-Api-Access-Key` / `Authorization`），手机 WebView 无法直接设置自定义 WS Header，同时把 API Key 留在云端也更安全。

本仓库提供零第三方依赖的 [asr-stream-api.mjs](../server/asr-stream-api.mjs)：
- **优先接豆包**：双向流式边说边出字、动态纠错、自动标点，免费额度用完后只需改环境变量就能无缝切到阿里云百炼，**无需重新打包 APK**。
- **自动回退**：如果云端还没挂载 `/api/asr/stream`，手机端会自动回退到原来的轻量 AAC + `/api/transcribe`，不会影响正常使用。

---

## 第一步：配置环境变量（先用豆包）

在云端网关环境变量中填入火山引擎豆包语音控制台获取的凭证：

```bash
# auto：有豆包配置就优先走豆包，否则自动走阿里云百炼；也可显式设为 doubao 或 dashscope
RELAY_ASR_PROVIDER=auto

# 方式 A：火山引擎语音控制台 App ID + Access Token（最常见）
RELAY_DOUBAO_APP_KEY=你的AppID
RELAY_DOUBAO_ACCESS_KEY=你的AccessToken

# 方式 B：如果你在火山引擎开通了新版单 API Key，直接填这一行即可
# RELAY_DOUBAO_API_KEY=你的ApiKey

# 资源 ID：大模型流式 1.0 用 volc.bigasr.sauc.duration；若开通了 Seed-ASR 2.0 可改为 volc.seedasr.sauc.duration
RELAY_DOUBAO_RESOURCE_ID=volc.bigasr.sauc.duration
```

以后豆包免费额度用完，切换阿里云百炼只需改为：

```bash
RELAY_ASR_PROVIDER=dashscope
RELAY_DASHSCOPE_API_KEY=sk-你的百炼ApiKey
RELAY_DASHSCOPE_ASR_MODEL=paraformer-realtime-v2
```

---

## 第二步：在云端网关挂载（2 行代码）

Node.js 22+，在现有 HTTP Server 上挂载（与 `files-api.mjs`、`events-api.mjs` 同级）：

```js
import { createAsrStreamApi } from './asr-stream-api.mjs';

const asrApi = createAsrStreamApi({
  // 复用现有网关认证（支持 Authorization Header 或 ?token=...）
  authorize: (req) => existingGatewayAuthentication(req),
});

// 1) 在现有 HTTP 请求处理中（放在 SPA/404 回退之前）：处理 GET /api/asr/status
if (await asrApi.handler(req, res)) return;

// 2) 在现有 httpServer 的 upgrade 事件中：处理 WS /api/asr/stream
httpServer.on('upgrade', (req, socket, head) => {
  void asrApi.handleUpgrade(req, socket, head).then((handled) => {
    if (!handled) {
      // 交回原有 WebSocket 路由（如 DSH WS）
    }
  });
});
```

---

## 第三步：验证

```bash
curl -s http://127.0.0.1:<端口>/api/asr/status
# 预期返回：
# {"ok":true,"streaming":true,"provider":"doubao","configuredProviders":["doubao"]}
```

手机端重新打包 APK 后，打开聊天页点麦克风说话即可看到实时流式出字，说完点「停止」转入输入框编辑，或直接点「发送」。
