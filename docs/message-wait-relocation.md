# 每轮用时徽标移至回答底部

日期：2026-10-01。纯前端展示层调整，不涉及协议、服务端状态或等待时间的测量逻辑。

## 动机

每轮对话的「等待 X」用时原来展示在回答消息的右上方（`message-heading` 行内，紧跟时间戳）。用户阅读完一段回答后视线的自然落点在回答底部，右上方的小字容易被忽略，也不便与同排的复制按钮、token 数一起查看。

## 变更

- `web/components/Conversation.tsx` 的 `Message` 组件：
  - 从 `message-heading` 中移除 `message-wait` 徽标；
  - 移入消息底部 `message-actions` 操作行的末尾（复制按钮、token 数之后），仍然只对 assistant 消息显示；
  - 操作行的渲染条件放宽：流式输出期间一旦服务端测量到首输出延迟（`waitMs` 已记录），行即出现并显示用时，不再等到消息完成；完成后的复制按钮与 token 数维持原有条件。
- `web/style.css`：`.message-wait` 增加 `margin-left:auto`，在 flex 操作行内靠右对齐，成为该行最右侧元素。

不改变的部分：

- 用时数值仍来自服务端 journal 记录的 `web_turn_timing`（`state.wait`），重连/重载回放同一数值；
- 输入框区域的实时计数 `TurnWait`（`turn-wait`）不受影响；
- `Message` memo 比较器已包含 `waitMs`，无需调整。

## 验证

- `npm run typecheck` 通过；`npm run build:web` 生产构建通过。
- `node --import tsx scripts/check-wait.mjs` 7 项浏览器检查全部通过：测量、完成态显示、重连回放、重载保持、实时计数、思考/工具不计为答案、新提问重置。
- `npm test`：125 项单元测试全部通过。

## 上线

前端产物已重新构建至 `dist/web`，并通过重启助手请求服务重启后生效。
