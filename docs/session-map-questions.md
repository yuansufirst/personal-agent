# 会话入口、地图预览与 Harness 内部问答

## 设置中的会话入口

设置新增「选择会话」。粘贴一个 Session ID 后点击切换，沿用当前服务器配置，载入该会话的历史。输入错误或连接未能验证时保留当前会话，合法空会话也可接入。当前回复或历史载入期间禁用切换；侧边栏和聊天顶栏不增加会话列表。

## 地图预览

聊天卡片不再使用固定的 SVG 抽象路线。预览复用 `InteractiveMapCard` 的高德道路底图、坐标转换、起终点与途经点，按坐标缩放视野。Agent 提供真实 polyline 时绘制该路线，否则仅用虚线连接已知位置，不能当作实际导航路线。保留简短距离/时长和两行简介；点开居中详情仍可缩放、导航、换路线或查询周边。底图加载失败显示提示，不用虚构街道替代。

## 为什么内部选择卡片会等待

`ask_user_question` 等内部提问会等待客户端的结构化答复。普通 `session/follow` 只提供会话记录和回复增量，向 `session/prompt` 再发一句「选 A」不等同于完成这个等待。此前 App 没有消费 Gateway 问答通道。

本轮按 Harness 当前公开协议接入：

- 在 `/api/remote.mux` 打开 `$events`，取得当前连接的 `clientId`。
- 接收 `user-questions/request` waterfall，仅处理当前会话 `agentId` 的问题；其他会话、未知事件和无法渲染的请求返回 `next`，交给其他客户端。
- 显示可重新打开的待回答卡片，提供单选、多选、自由文本、计划审阅和提问形式的审批。没有默认勾选，也不自动批准。审批只接受原有选项。
- 提交到 `$events/result`，带 `clientId`、`eventId` 和 `{ kind: 'result', value: { answers: [{ id, selected, custom? }] } }`；保留问题 id 和原始选项标签，不伪造普通聊天消息。
- 取消提问使用 `UserQuestionError / ASK_CANCELLED`；关闭详情只收起面板，不替用户回答。
- 限时问题通过 `userQuestions/attachWait` 取得剩余时间。未操作超时返回 `ASK_TIMED_OUT`；人开始编辑时持有等待。连接断开时清除旧事件，恢复连接后接收重放，禁止旧 HTTP 请求影响新连接的卡片。
- `session/control` 的 `userQuestions` 与 `inbox` 投影恢复 `continued` 问题；补答使用 `userQuestions/answer`，已排队或已结束的问题不重复显示。
- 新会话提交 prompt 前短暂等待问答通道就绪。服务器不支持 `$events` 时保留普通对话，并提示到云端页面处理，不能声称已解决该服务器上的内部等待。

协议依据：[Gateway 帧定义](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/api/gateway/src/stream-protocol.ts)、[问题类型](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/interaction/user-questions/src/types.ts)、[官方问题客户端](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-user-questions/src/client/index.ts)。实现对应这些公开接口；用户云服务器的具体版本与插件挂载需在手机连接实测中确认。此次未登录或修改用户云服务器。

## 验证

`npm run test:questions` 覆盖实时问题、回传、取消、不同会话隔离、限时等待、投影恢复、重复提交抑制、真实断线重连和旧连接迟到结果；`npm run test:sessions` 覆盖空会话和无效 ID。

使用真实 App React 组件、内存示例数据及模拟 Harness 网关，在 390×844 下验证了：真实地图瓦片可见、地图详情仍可导航、错误 ID 不切换、有效 ID 切换成功、选项没有预选、空回答不能提交、选择后回传原始 id/标签。没有将测试问题发送到真实 Agent，也没有读取用户手机权限或个人数据。
