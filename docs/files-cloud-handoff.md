# 云端 Agent 发送文件与图片到手机：接入说明

## 手机端已修复的能力

1. **直接展示与一键保存**：聊天中收到云端图片（Markdown `![说明](...)`、A2UI `Image`、原生附件、`relay-card` `type: "file"`）会直接内嵌渲染，点击「保存」通过 Android 原生 MediaStore 写入 `Pictures/Relay` 或 `Downloads/Relay`（无需再配置所谓“授权手机文件夹”）。
2. **修复 Android WebView 下载与 SPA 假成功问题**：
   - Android 原生 OkHttp 下载通道已增加 `text/html` 误判拦截，不再把网关回退的网页当成损坏图片/PDF；
   - DSH `workspaceFiles/readBytes` / `workspaceFiles/read` 回退链路已改走原生 OkHttp（自带同源 `Origin`，绕过 WebView 跨站拦截），并透传当前 `sessionId`；
   - 文件卡片下载优先拉取云端真实文件，不再被 `previewText` 摘要覆盖。
3. **支持三种云端发送方式**：
   - **方式 A（推荐，支持任意图片/PDF/Office/压缩包/音视频，最大 24MB）**：挂载仓库中的 [files-api.mjs](../server/files-api.mjs)，云端 Agent 生成文件后调用 `POST /api/relay/files`（或直接调用 `publishFile(path)`）得到 `/api/relay/files/<id>`，在回复中输出 Markdown `![图表](/api/relay/files/<id>)`、`[周报.pdf](/api/relay/files/<id>)` 或 `relay-card` `type: "file"`。
   - **方式 B（按工作区白名单路径直拉）**：配置 `allowedRoots` 后，Agent 直接在 Markdown 或 `type: "file"` 卡片写工作区路径（如 `/root/workspace/plot.png`），手机端会自动请求 `/api/relay/files/by-path?path=...` 并回退到 DSH `workspaceFiles/readBytes`。
   - **方式 C（零服务端改动，适合小图）**：Agent 直接输出 `![图](data:image/png;base64,...)` 或在 `type: "file"` 中传 `dataUrl` / `base64Data`。

## 服务端挂载示例

Node.js 22+，在现有网关认证后、404/SPA 回退前挂载（和 `finance-api.mjs`、`events-api.mjs` 一致）：

```js
import { createFilesApi } from './files-api.mjs';

const filesApi = await createFilesApi({
  directory: '/你的持久化目录/relay-files',
  // 接入现有、真正的用户认证
  authorize: request => existingGatewayAuthentication(request),
  // 允许 Agent 直接按路径下发的白名单目录（防越权读取系统敏感文件）
  allowedRoots: ['/root/workspace', '/tmp/relay-outbox'],
  maxBytes: 24 * 1024 * 1024,
});

// 放在 SPA / 404 回退之前；仅匹配 /api/relay/files*
if (await filesApi.handler(request, response)) return;
```

## 云端 Agent 发送文件示例

通过本地 HTTP（或工具函数 `filesApi.publishFile('/tmp/relay-outbox/report.pdf')`）发布后：

```bash
curl -s -X POST http://127.0.0.1:<端口>/api/relay/files \
  -H 'Content-Type: application/json' \
  -d '{"path":"/tmp/relay-outbox/chart.png"}'
# 返回：{"ok":true,"id":"rf_xxx","name":"chart.png","downloadUrl":"/api/relay/files/rf_xxx"}
```

然后 Agent 在聊天回复里写：

```markdown
图表已生成：

![训练曲线](/api/relay/files/rf_xxx)
```

或发送任意文件卡片：

````markdown
```relay-card
{
  "type": "file",
  "data": {
    "id": "file-001",
    "name": "weekly_report.pdf",
    "size": "420 KB",
    "mimeType": "application/pdf",
    "sourceNode": "cloud",
    "targetNode": "android",
    "downloadUrl": "/api/relay/files/rf_xxx",
    "updatedAt": "刚刚",
    "status": "ready"
  }
}
```
````
