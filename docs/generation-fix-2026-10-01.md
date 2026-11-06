# GLM 输出截断与重试状态修复

2026-10-01 的 GLM-5.3 会话出现仅思考、没有正文的终止响应。已完成的一次响应使用
16,384 个输出 token，其中供应商报告推理占 16,367，`stopReason=length`。
连接中断与后续自动重试另行拉长了该轮等待。

## 配置

本机 `/root/.pi/agent/models.json` 中 `cline/cline-pass/glm-5.3` 原先省略了
`maxTokens`、`contextWindow`，实际落到 16,384 / 128,000 的缺省值。
现补为 `maxTokens: 131072`、`contextWindow: 1048576`。思考强度和重试策略未改。
原配置在同目录以 `models.json.before-glm-budget-*` 保存，权限 0600。

核验来源：

- Cline 公开目录 `https://api.cline.bot/api/v1/ai/cline/models` 的 `z-ai/glm-5.3`
  声明 1,048,576 上下文，目录的部分路由输出上限更高。
- `https://openrouter.ai/api/v1/models/z-ai/glm-5.3/endpoints` 的 Z.AI 端点
  声明输出 131,072，采用此较保守额度。
- 一次直接 Cline 请求确认 `cline-pass/glm-5.3` 接受
  `max_completion_tokens=131072`、`reasoning_effort=high`，HTTP 200，正常结束。
  固定短提示的正文约 2.8 秒出现，总用时约 3.0 秒；仅说明该次参数和连接正常，
  不代表复杂任务或长上下文的速度。

已有 pi 进程需安全重启或重新打开后读取新配置，正在执行的请求不被中断。

## 页面与停止操作

- `stopReason=length` 显示输出额度耗尽；区分无正文和部分正文。
- 正常结束却无正文时明确提示；不把工具调用、错误或手动停止误报为额度耗尽。
- 重试状态显示次数、退避间隔和正在重新请求的阶段。
- 停止按钮从重试期间的 `abort_retry` 改为 `abort`。前者仅取消退避等待，后者还会
  终止已发出的模型请求，避免重试状态持续期间按钮失效。
- 不修改 pi 包、思考强度或重试次数，不自动续写。

## 验证

`npm run typecheck`、`npm run build`、`npm test`（125 项通过）。
`scripts/check-model-budget.mjs` 使用隔离配置与本地 SSE 服务，验证原版 pi 实际发送
131,072 的输出预算、`reasoning_effort=high` 并流式返回正文。
`scripts/check-generation-status.mjs` 验证真实 HTTP/WebSocket 到浏览器的状态展示及停止命令。
