# Relay 回复接收回执与 QQ 补发对接

手机端已实现 `session/ack`。这是本项目约定的**自定义接口**，需要云端增加处理器，DeepSeek Harness 原版并不自带此接口。QQ 超时检查和发送逻辑由云端实现。

## 接收成功的含义

手机实际收到最后一条 `assistant/message`，又收到同一回合 `turn/end` 且 `data.reason.kind === "completed"`，并将完整消息保存到本地会话缓存之后，才发送回执。实时接收、前台恢复接收、历史补同步都使用同一规则。

回执表示“App 已完整接收并保存”，不代表用户已读，也不表示附件文件已下载。部分文字、只有思考内容、断线、超时、手动停止、失败或截断回合均不产生成功回执。当前原生后台监视器只查状态和发送通知预览；这条路径不产生完整会话接收回执，服务器仍可用 QQ 兜底。

## 请求

复用现有 unary 传输：`POST /api/session/ack`，若部署在 `/api/remote` 下则为 `POST /api/remote/session/ack`。Android App 使用现有原生 HTTP 通道。

```json
{
  "type": "client-request",
  "rpcId": "本次请求的随机 ID",
  "method": "session/ack",
  "payload": {
    "args": {
      "request": {
        "version": 1,
        "receiptId": "relay-ack-v1/session-example/120/121",
        "sessionId": "session-example",
        "turnId": 8,
        "messageSeq": 120,
        "turnEndSeq": 121,
        "status": "received",
        "receivedAt": "2026-11-30T02:00:00.000Z",
        "client": "relay-app"
      }
    }
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `sessionId` | 云端真实会话 ID，不是手机临时会话 ID |
| `turnId` | 已完成回合的 `data.turn` |
| `messageSeq` | 本回合最后一条已接收 `assistant/message` 的事件 `seq` |
| `turnEndSeq` | 成功 `turn/end` 的事件 `seq`，必须大于 `messageSeq` |
| `receiptId` | `relay-ack-v1/${encodeURIComponent(sessionId)}/${messageSeq}/${turnEndSeq}`；重试保持不变 |
| `receivedAt` | 手机首次将回复加入回执队列的时间，UTC ISO 8601；重试保持不变 |

`rpcId` 每次 HTTP 尝试可以改变，**不要用它去重**。同一段回复文字在不同回合中可能完全相同，必须按消息序号去重。

## 响应

服务器持久化回执后返回以下业务值，重复请求也返回相同值：

```json
{
  "accepted": true,
  "receiptId": "relay-ack-v1/session-example/120/121"
}
```

可直接返回上述 JSON，也可使用现有网关信封，例如：

```json
{
  "result": {
    "ok": true,
    "value": {
      "accepted": true,
      "receiptId": "relay-ack-v1/session-example/120/121"
    }
  }
}
```

手机要求 `accepted === true` 且 `receiptId` 与请求一致，才标记已确认。接口不存在、网络错误或返回其他内容时保留待发送记录，每条回执分别按 5 秒、10 秒、20 秒等间隔重试，上限 5 分钟；联网或回到前台时也会重试。旧回执失败不会阻塞新回执，最多并行发送 4 条。队列与去重记录按服务器地址分别持久化，App 重启后继续补发；旧版共享退避记录自动迁移为各条回执独立退避。

如果实时订阅已结束、最终消息已经展示，但缺少持久化 `turn/end` 的证据，App 会额外读取一次历史，补齐已完成消息后保存并生成回执。HTTP 补同步和 WebSocket 补同步都保留消息序号与结束序号；仅有流关闭或 `idle` 时仍然不假定成功。设置 → 消息接收回执可以查看服务器确认数量、待确认数量、最近确认回合以及失败原因，并执行「补查并重试」。此按钮只读取当前会话和补发既有接收回执，不给 Agent 发聊天指令。

## 云端处理要求

1. 在与 `session/cancel` 相同的网关层注册 `session/ack`，沿用现有会话访问控制。该处理器直接记录投递状态，**不得调用 `agent.followup`、`session/prompt`，不得写入用户聊天消息或产生下一条 Agent 回复**。
2. 根据 `sessionId` 查验 `messageSeq` 对应的助手消息以及 `turnEndSeq` 对应的成功结束事件，确认它们属于同一个 `turnId`。
3. 以 `receiptId`（或会话 ID + 消息序号 + 结束序号）为幂等键保存回执，更新这条消息的投递状态并返回确认。保存服务器自己的 `ackReceivedAt`；`receivedAt` 来自手机，仅作展示和排查，不能作为服务器超时计时依据。
4. 需要提醒的任务在云端完成并持久化最终消息后，启动超时检查，例如 60 秒。到期若该条最终回复仍无回执，标记为“未确认送达”，通过 QQ 补发一次简短提醒，并附可关联原回复的信息。
5. QQ 发送也要持久化去重，重启后恢复计时。迟到回执应停止后续补发；已发送的 QQ 消息保持原样。若回执先于超时任务登记到达，登记时须查询已有回执，不能随后再误发 QQ。

没有回执意味着“尚未确认送达”；回复可能已经收到但回执丢失。QQ 兜底允许这种保守的重复提醒。接收回执应只更新服务器状态，无需消耗模型调用。

## 联调场景

- App 前台完整收到回复：服务器收到匹配的 `session/ack`，不发 QQ。
- 锁屏后断线，App 未完整收到回复：无回执，超过云端时限通过 QQ 提醒。
- 已收到完整回复，但发送回执时断网：回执保存在本地，恢复联网后补发，ID 和首次接收时间不变。
- QQ 已补发后打开 App 补收历史：补发迟到回执，停止未来重复提醒。
- 只收到部分文字、手动停止、模型失败或只拿到后台通知预览：不发送完整回复接收回执。
- 多次重连或同步同一回复：同一个 `receiptId`，服务器幂等处理，不产生聊天气泡或新的 Agent 回合。
- 一条旧回执持续失败或超时，下一条新回复仍须及时独立发送 ACK；不能因一个旧错误使所有新回合都触发 QQ。
- 排查重复提醒时，按同一个 `sessionId + turnId + messageSeq + turnEndSeq` 对照手机确认记录、云端 `ackReceivedAt` 和 QQ 触发时间。未结束回合没有 ACK 是正常情况，不能把历史某段缺失或迟到概括为手机一直没有发送。
