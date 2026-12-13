# P2 云端事件中心：接入说明

## 已确定的行为

手机本地捕获已勾选应用的普通通知（排除支付/财务通知，支付通知继续走独立财务通道），先脱敏并写入 SQLite 持久队列 `relay_events.db`，再通过独立 HTTPS 通道批量上传到云端事件中心：

- **先落盘后上传**：采集与网络传输完全解耦，不依赖聊天 WebSocket 长连接。
- **立即上传 + 后台补传**：新事件入队后立即尝试一次 HTTPS 批量上传；断网、超时或进程回收时，由 Android `JobScheduler`（持久化、网络恢复自动触发、指数退避）和前台保活心跳自动补传。
- **严格回执确认**：只有收到服务端逐条确认（`accepted: true` 且 `receipt_id === event_id`）后，本地才将状态改为 `acked` 并记录 `acked_at` 与 `server_received_at`。
- **四时间戳可靠性指标**：每条事件记录 `occurred_at`（系统发出）、`captured_at`（手机监听捕获）、`enqueued_at`（写入本地 SQLite）和 `received_at`（服务器接收落盘），方便在红米等机型上实测熄屏、划掉任务和断网恢复延迟。

## 服务端接口

将仓库中的 [`server/events-api.mjs`](../server/events-api.mjs) 挂载到现有 HTTPS 网关与真实鉴权之后（与 `server/finance-api.mjs` 风格一致，零第三方依赖，适用于 Node.js 22+ / 2 核 4 GB 服务器）。

### `POST /api/events/ingest`

支持单条（`event`）或批量（`events`，最多 50 条）提交：

```json
{
  "schemaVersion": 1,
  "events": [
    {
      "event_id": "evt_<64位小写SHA256>",
      "source": "android",
      "device_id": "phone_<16位标识>",
      "event_type": "notification",
      "timestamp": "2026-12-13T12:30:00.000Z",
      "occurred_at": 1797165000000,
      "captured_at": 1797165000180,
      "enqueued_at": 1797165000220,
      "payload": {
        "package_name": "com.tencent.mm",
        "app": "微信",
        "title": "课题组群",
        "content": "明天下午三点开组会"
      }
    }
  ]
}
```

服务端先落盘去重，再返回逐条回执：

```json
{
  "ok": true,
  "acceptedCount": 1,
  "duplicateCount": 0,
  "rejectedCount": 0,
  "results": [
    {
      "event_id": "evt_...",
      "accepted": true,
      "duplicate": false,
      "receipt_id": "evt_...",
      "received_at": 1797165001100,
      "status": "accepted"
    }
  ]
}
```

- 相同 `event_id` 且内容一致的重试会返回 `duplicate: true` 与原始 `received_at`，不会重复入库。
- 相同 `event_id` 但内容冲突会返回 `conflict: true` / HTTP `409`，不覆盖旧事件。

### `GET /api/events/recent` 与 `GET /api/events/stats`

- `GET /api/events/recent?limit=50&event_type=notification&since=<ms>`：按时间倒序读取最近落盘事件，供后续 P2 分类与 P3 认知调度消费。
- `GET /api/events/stats`：返回事件总数、各类型分布以及端到端 / 上传延迟（P50、P95、Max）。

## 挂载示例

```js
import { createEventsApi } from './events-api.mjs';

const eventsApi = await createEventsApi({
  directory: '/你的持久化目录/relay-events',
  // 接入现有真实认证；不要用 Origin 替代认证
  authorize: request => existingGatewayAuthentication(request),
});

// 放在现有 404 回退之前（可与 finance.handler 并列）
if (await eventsApi.handler(request, response)) return;
```
