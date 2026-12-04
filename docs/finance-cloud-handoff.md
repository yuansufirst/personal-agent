# 财务后台通道：交给云端 DeepSeek 的接入说明

## 已确定的行为

手机本地读取已授权的支付通知，按银行卡、微信支付、支付宝分组，只在金额及收支方向明确时入账。细分类全部为 `uncategorized`。**只有单笔支出大于等于 500 元**进入云端上传队列；收入和小额记录留在手机。手机首次开启此功能不回传旧通知缓存。

本功能不调用当前会话的 `session/prompt`，不插入用户消息，不通过聊天回复或 `relay-sync` 传财务数据。财务信息也从普通「应用通知」自动附带与主动分享文本中排除。财务页独立展示分析结果。

## 云端需要做的事情

将仓库中的 [finance-api.mjs](../server/finance-api.mjs) 接入现有 HTTPS 域名和认证之后。它提供真实的落盘去重、收据、后台分析重试和结果查询，不会自行接入 Harness 的聊天会话。手机已经实现这两个接口；在服务端挂载之前，手机会保留待发记录，不把 HTTP 成功或普通网页当作送达回执。

### POST /api/finance/events

请求头：`Content-Type: application/json`、`Idempotency-Key: <event.id>`。沿用现有网关认证；Android 会带与服务器地址相同的 `Origin`，**Origin 本身不是认证**。

```json
{
  "schemaVersion": 1,
  "event": {
    "id": "payment_<64位小写SHA256>",
    "channel": "wechat",
    "direction": "expense",
    "amountMinor": 50000,
    "currency": "CNY",
    "occurredAt": 1796432400000,
    "category": "uncategorized",
    "sourcePackage": "com.tencent.mm"
  }
}
```

`amountMinor` 是整数分，`occurredAt` 是 Unix 毫秒。`channel` 只有 `bank`、`wechat`、`alipay`。不上传通知全文、银行卡号、验证码、通知 key、会话 ID 或小额记录。手机的 id 由安装身份和通知/交易身份散列得出，同一条通知重放会使用相同 id。

先持久化事件，再返回：

```json
{"ok":true,"accepted":true,"eventId":"payment_<id>","receiptId":"payment_<id>","analysisStatus":"queued"}
```

`eventId` 与 `receiptId` 必须都等于请求的 `event.id`。首次接收返回 202；同 id、同事实重试返回 200，不重复生成分析。同 id、不同事实返回 409，不覆盖旧记录。收到 404、未匹配的收据或断网时，手机不会标记「已送达」。

### GET /api/finance/insights

经过同样的认证，返回最近完成的分析：

```json
{"ok":true,"items":[{"eventId":"payment_<id>","status":"completed","summary":"单笔支出500元，来自微信支付。通知未提供用途信息，暂不推测消费分类。","analyzedAt":"2026-12-05T01:00:00.000Z"}]}
```

手机只接收自己已成功上传事件的结果，分析保存在本地财务数据库，显示在「大额支出分析」中，不显示在聊天页。网页接口读取本身不会启动模型调用。

## 挂载示例

Node.js 22+。接入现有 HTTP 服务器时创建一次实例，不要每个请求都创建：

```js
import { createFinanceApi } from './finance-api.mjs';

const finance = await createFinanceApi({
  directory: '/你的持久化目录/relay-finance',
  // 接入现有、真正的用户认证；不要用 Origin 检查替代认证。
  authorize: request => existingGatewayAuthentication(request),
  // 使用单独的后台分析运行环境。只读事实、不做支付、不向当前聊天写消息。
  analyze: async (event, { signal }) => {
    return await analyzeFinanceInBackground(event, { signal });
    // 返回 { summary: '简短中文分析' }
  },
});

// 放在现有路由的 404 回退之前；仅匹配 /api/finance/* 两个接口。
if (await finance.handler(request, response)) return;
// ...原有路由...
```

`existingGatewayAuthentication` 和 `analyzeFinanceInBackground` 是现有云端服务的接入点，**不是仓库已经实现的 Harness 函数**。云端 DeepSeek 需要完成这两处绑定以及路由挂载。需要使用 Harness 时，为财务分析选择不向手机客户端订阅的隔离分析环境；不能简单对用户当前 Session 发一条隐藏 prompt。

如果希望先用一次无会话状态的 DeepSeek API 调用完成分析，模块附有可直接使用的可选适配器：

```js
import { createDeepSeekFinanceAnalyzer } from './finance-api.mjs';
const analyze = createDeepSeekFinanceAnalyzer({
  apiKey: process.env.FINANCE_MODEL_API_KEY,
  model: process.env.FINANCE_MODEL_NAME,
  // 默认 https://api.deepseek.com；模型名由服务器配置，不下发手机。
});
// 把 analyze 传给上面的 createFinanceApi。
```

适配器按 [DeepSeek 官方接口](https://api-docs.deepseek.com/api/create-chat-completion/)发起独立模型请求，不创建 Harness 会话。事实只有金额、时间、渠道，模型应承认用途信息不足，不自动猜细分类或杜撰预算。模型凭据仅在服务器内存中使用。

## 手机端与范围

- Library → 财务：本月总览、渠道占比、每日收支、未分类及大额分析；没有「最近交易」列表或银行卡卡面。
- 财务设置可暂停本地记账、暂停大额同步、打开系统通知读取设置、重试同步。默认阈值按本次要求固定为 500 元。
- Android `NotificationListenerService` 在后台识别，SQLite 保存完整独立账本和上传状态，不依赖 WebView，也不受原有 50 条通知缓存的淘汰影响。`JobScheduler` 在有网络时执行上传，失败退避，系统调度可能延迟。
- 服务器更换后，不把已绑定到旧服务器的待发记录自动发送到另一个域名。暂停同步时不发送待发数据；重新开启后继续当前域名队列。
- 通知并不等于完整账单；隐藏金额、失败、待支付、广告、验证码、外币、内部充值提现及不能确定的金额会跳过。不同应用对同一笔付款各发一次通知时，不能仅凭相同金额就证明它们是同一交易；当前不做金额相同即合并的猜测。
- 没有连接或修改实际云服务器。部署上述接收/分析路由并在手机上授予通知读取权限后，才能完成端到端后台分析。

## 检验

`npm run test:finance`：本地金额汇总、渠道统计、通知不进入聊天、500 元门槛、收据先落盘、并发去重、鉴权、重启恢复、后台分析失败重试及独立模型请求。Android CI 同时运行 `FinanceNotificationParserTest`，覆盖真实金额格式、余额排除、收入/退款、无效通知和阈值边界。

后台服务依据：[Android 通知监听](https://developer.android.com/reference/android/service/notification/NotificationListenerService)、[JobService](https://developer.android.com/reference/android/app/job/JobService)。
