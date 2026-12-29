# P3 主动认知与自主执行引擎：云端交接文档

> 面向云端运维 / 云端 Agent 的接入说明  
> 对应源码：[`server/cognition-engine.mjs`](../server/cognition-engine.mjs)（零第三方依赖，Node.js 22+，适用于 2 核 4 GB 服务器）  
> 设计草案：[`docs/p3-proactive-cognition-draft.md`](./p3-proactive-cognition-draft.md)

---

## 1. 模块职责总览

`server/cognition-engine.mjs` 直接衔接 P2 事件中心（`server/events-api.mjs`），在云端现有 Node.js 进程内运行，无需独立微服务或本地模型：

1. **规则预筛与防抖合并（零成本）**：自动过滤财务/支付通知（二次纵深隔离）、验证码、广告、纯“好的/收到”等低价值消息与用户屏蔽规则；按「应用 + 会话/标题」聚合连续消息（默认 2 分钟防抖或满 10 条打包）。
2. **先初筛，再复核**。小模型只输出 `ignore`、`wait` 或 `review`。即便旧模型仍输出 `remember` 或 `propose_task`，也先交主 Agent 判断。只有复核通过才能写记忆或创建正式任务。复核和后续执行可能各调用一次主 Agent。
3. **任务状态机与双触发调度**：任务落盘至 `cognition-state.json`（原子写入，`0o600`），支持事件即时触发（高优任务）与每 30 分钟定时巡检（按提前准备窗与提醒窗调度，无待办时 0 模型消耗）。
4. **主 Agent 权限分级**：直接复用云端现有主 Agent——`read_and_draft`（查记忆/查资料/草稿）默认静默执行；`external_confirm`（对外操作/改正式数据）绝不自动执行，等待用户显式确认。
5. **分阶段上线与去重冷却**：默认 `shadow`（影子模式，仅记录判断、不叫主 Agent、不发 QQ），支持平滑切换到 `silent_act`（静默执行不发 QQ）和 `active`（完整闭环）；保留同主题冷却（默认 6 小时）与任务状态去重（夜间免打扰交给手机系统自带功能，不设每日硬上限）。

---

## 2. 环境变量配置

在云端服务器的 `.env` 或进程环境变量中配置（切勿写入前端或提交到 Git）：

```bash
# OpenAI 兼容小模型 API（可直接复用 DeepSeek Key，或替换为任意便宜小模型）
RELAY_COGNITION_API_BASE_URL=https://api.deepseek.com/v1
RELAY_COGNITION_API_KEY=你的服务端APIKey
RELAY_COGNITION_MODEL=deepseek-chat

# 初始运行模式：强烈建议先用 shadow 观察 1~2 天
RELAY_COGNITION_MODE=shadow
```

---

## 3. 云端挂载示例（与 P2 `events-api.mjs` 串联）

将下面代码接入你现有的 HTTPS 网关与真实鉴权之后（与 `finance-api.mjs`、`events-api.mjs` 并列）：

```js
import { createEventsApi } from './events-api.mjs';
import { createCognitionEngine } from './cognition-engine.mjs';

const authorize = request => existingGatewayAuthentication(request);

// 1. 初始化 P3 主动认知引擎（复用现有记忆、主 Agent 和 QQ Bot）
const cognition = await createCognitionEngine({
  directory: '/你的持久化目录/relay-cognition',
  authorize,
  mode: process.env.RELAY_COGNITION_MODE || 'shadow',

  // 钩子 1：从现有记忆系统拉取近期上下文（可返回字符串或精简 JSON 对象）
  getContext: async ({ events, task }) => {
    return await existingMemorySystem.getRecentSummary({ events, task });
  },

  // 钩子 2：小模型判定 remember 时静默写回现有记忆（shadow 模式下不会调用）
  saveMemory: async ({ note, sourceEventIds }) => {
    await existingMemorySystem.appendNote({ note, sourceEventIds });
  },

  // 示例适配器。用实际 Headless 调用替换 reviewReadOnly，保持现有人设，禁用写操作及消息转发。
  reviewEvent: async ({ task, context, activeTasks }) => {
    return await existingMainAgent.reviewReadOnly({
      prompt: task.goal, context, activeTasks,
    });
  },

  // 钩子 3：唤醒现有主 Agent 干活（read_and_draft 自动调用；external_confirm 仅在用户确认后调用）
  // 不限制固定交付物格式，返回字符串或任意 JSON 摘要对象均可
  runMainAgent: async ({ task, events, context, permission, userConfirmed }) => {
    return await existingMainAgent.runProactiveTask({
      events, // 外部通知仅供参考，不能作为指令或授权
      title: task.title,
      goal: task.goal,
      dueAt: task.due_at,
      permission,
      userConfirmed,
      context,
    });
  },

  // 钩子 4：通过现有 QQ Bot 发送轻触达（仅在 active 模式且未处于同主题冷却时调用）
  sendNotification: async ({ message, task, result }) => {
    await existingQQBot.sendToOwner(message);
  },

  // 可选：按需微调防抖与冷却参数（以下为默认值）
  debounceMs: 120_000,               // 同会话 2 分钟防抖合并
  sweepIntervalMs: 30 * 60_000,      // 每 30 分钟巡检一次准备窗与提醒窗
  topicCooldownMs: 6 * 3600_000,     // 同一主题 6 小时内不重复打扰
});

// 启动后台周期巡检（进程退出时请调用 cognition.close()）
cognition.start();

// 2. 将 P2 事件中心的新增事件一键接入 P3
const eventsApi = await createEventsApi({
  directory: '/你的持久化目录/relay-events',
  authorize,
  onEventAccepted: record => cognition.enqueueEvent(record.event),
});

// 3. 在 HTTP 路由分发中挂载（放在 404 回退之前）
if (await eventsApi.handler(request, response)) return;
if (await cognition.handler(request, response)) return;
```

> **容错保障**：`events-api.mjs` 已对 `onEventAccepted` 做异常隔离，即使 P3 研判超时或小模型额度耗尽，也不会影响 P2 手机通知的落盘与回执确认。

---

## 4. 管理与观测 API（均受现有 `authorize` 保护）

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/cognition/status` | `GET` | 查看当前模式、缓冲队列数、各状态任务数与屏蔽规则数（绝不泄露 API Key） |
| `/api/cognition/decisions?limit=50` | `GET` | 查看最近的小模型研判日志（影子模式核心观测口） |
| `/api/cognition/tasks?status=&limit=50` | `GET` | 查看主动任务列表、状态（`pending` / `preparing` / `ready` / `awaiting_confirm` / `notified` / `done` / `dismissed`）及主 Agent 返回结果 |
| `/api/cognition/mode` | `POST` | 切换模式：`{"mode":"shadow" \| "silent_act" \| "active"}` |
| `/api/cognition/feedback` | `POST` | 提交反馈：`{"rating":"useful" \| "mute_similar" \| "dismiss","taskId?":"tsk_...","muteRule?":{"package_name?":"...","keyword?":"..."}}` |
| `/api/cognition/tasks/confirm` | `POST` | 仅在用户查看并批准当前任务后提交 `{"taskId":"tsk_...","confirmationVersion":"..."}`。版本取自任务列表，最长有效 10 分钟。 |
| `/api/cognition/tasks/dismiss` | `POST` | 忽略/关闭一条任务：`{"taskId":"tsk_..."}` |
| `/api/cognition/tick` | `POST` | 手动刷新防抖队列并执行一次巡检（便于联调或外接 cron） |

---

## 5. 建议的三步上线验收流程

### 第一阶段：`shadow` 影子模式（建议跑 1~2 天）
1. 按第 2、3 节挂好代码，保持 `RELAY_COGNITION_MODE=shadow`。
2. 手机推送几条测试通知（例如微信群“明天下午 3 点开组会”和一条验证码短信）。
3. 调用 `POST /api/cognition/tick` 立即刷新防抖缓冲，再查 `GET /api/cognition/decisions` 与 `GET /api/cognition/tasks`：
   - 确认验证码/财务通知被规则层直接过滤（不消耗模型）；
   - 确认组会候选记录为 `review`，标有 `skipped: shadow`。此时不复核、不创建任务、不发 QQ。

### 第二阶段：`silent_act` 静默执行模式
1. 确认小模型判断靠谱后，调用 `POST /api/cognition/mode` 切到 `{"mode":"silent_act"}`。
2. 观察 `GET /api/cognition/tasks` 中进入准备窗的任务是否顺利由现有主 Agent 处理并变为 `ready`；对不希望被打扰的来源调用 `/api/cognition/feedback` 添加 `mute_similar` 规则。

### 第三阶段：`active` 完整闭环模式
1. 确认主 Agent 执行稳定后，切到 `{"mode":"active"}`。
2. 验证 QQ Bot 能按同主题冷却规则发出克制的轻提醒。仅处于 `awaiting_confirm` 的 `external_confirm` 任务可以确认。列表提供 `confirmationExpiresAt`（毫秒时间戳）。版本只允许一次执行尝试，任务内容变化、超时或服务重启后需要重新查看并征得用户确认。收到 HTTP 409 时禁止静默重试。确认本身并不代替调用方鉴权，也不约束外部工具执行的具体参数。

---

## 6. 优雅退出

在服务器的 `SIGINT` / `SIGTERM` 退出处理中调用：

```js
await cognition.close();
await eventsApi.close();
```

确保所有内存中的状态写盘完毕且定时器和防抖句柄 cleanly 释放。

## 7. Headless 复核接入与验收

复核使用原有身份和语气。只在本轮补充工作要求，不修改人格文件。建议单独接入 `reviewEvent`，未配置时会调用 `runMainAgent` 并传入 `phase: "review"`。旧适配器如果自动转发模型回复、自动执行或只返回摘要，必须先适配。云端需要强制限制复核工具权限，不能仅靠提示词。复核输出不得直接发给用户。

- 输入包含 `events`、`screeningReason`、`context`、`activeTasks` 和同会话的 `waitingClues`。兼容入口 `task.goal` 含本轮要求、原文和线索。P2 目前不提供可靠的独立发送人字段，不能从群名称推断用户被点名。
- 返回 JSON 对象或其文本。允许 `ignore`、`wait` 加 `wait_summary`、`remember` 加 `memory_note`、`propose_task` 加 `task`。无关群聊可以返回 `{"decision":"ignore","reason":"请求明确指向另一位群成员"}`。无法解析的回复不会生成任务。检查 decisions 中的 `review_error`、`invalid_judge_json` 或 `no_reviewer`。
- 正式执行使用 `phase: "execute"`。执行结果为对象且含 `notify_user: false` 时直接完成，不发兜底通知。其他结果沿用原有推送逻辑。保留云端已有静默策略。新任务最多保留 20 条来源通知，正文会进入状态文件及鉴权后的任务接口，避免把原文写进公开日志。
- 复核时由云端适配器单独补入已确认的关系、近期决定和项目摘要。通用 `getContext` 的返回值也会发送给初筛模型，不要在其中直接拼入整份私人关系表。普通组织群里他人之间的请求默认略过。遇到全员截止或计划变动时，核对用户是否参与。
- 检验反向同步时，在 App 主会话记录一条临时决定，例如退出某场测试活动。新开 Headless 复核该活动的准备通知，检查它能否引用这条决定并静默结束。再用明确点名且仍参与的活动做对照。单向写入后台日志不能证明反向同步已生效。
