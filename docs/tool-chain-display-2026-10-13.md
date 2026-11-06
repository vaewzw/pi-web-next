# 紧凑工具链展示 · 2026-10-13

## 修改目标与边界

连续工具调用不再默认逐条输出卡片，而在其原时间线位置汇总为一条工具链摘要。保持现有米白/墨绿设计，不修改原生 RPC、模型调用、工具执行、会话数据或历史读取逻辑。

- 摘要显示总数、工具名与重复次数、正在执行的路径/命令、运行状态和失败计数。
- 工具名在手机上让位于总数、路径/命令与状态；长内容省略后可展开查看完整参数。
- 只有相邻工具调用合并，可以跨模型消息，但不会跨思考、正文或未知内容块。
- 工具链默认收起；首次展开才挂载逐条记录，后续保留 DOM。逐条工具参数与结果仍按需展开，支持图片及结果详情。
- 组件 key 使用原始消息块位置，接收参数阶段的临时工具 ID 被真实 ID 替换时不重置展开状态。
- 失败计数与执行状态同时展示。任务停止后剩余调用显示“未完成”，不误报完成，也不继续显示执行中。

组件选择采用原生 `details/summary` 而非浮层或独立面板：附加记录可渐进披露，仍与正文保持空间关联。原生键盘操作、焦点环、44px 手机热区和减少动效降级保留。

## 文件

- `web/tool-chain.ts`：相邻调用分组、工具名称/预览、状态汇总。
- `web/components/Conversation.tsx`：工具链摘要与惰性列表，保留现有过程段和阅读保护。
- `web/style.css`：一行摘要、平面详情列表、窄屏与焦点样式。
- `test/tool-chain.test.ts`：分组边界、稳定 key、状态优先级、部分参数等。
- `scripts/check-tool-chain.mjs`：隔离浏览器验收。
- 既有浏览器脚本：适配工具链入口；原生链路脚本先聚焦外层过程段以避免快完成后的折叠竞态。
- `DESIGN.md`、`README.md`：记录当前设计和功能。

## 两轮检查

第一轮实现与浏览器检查后，处理了三个具体问题：

1. 工程/任务状态：失败与尚未完成调用并存时，停止后摘要不能只显示失败计数；第二轮同时保留“未完成”。
2. 自动化稳定性：停止可能更换 MockPi 进程，测试的下一次 prompt 必须跨实例观察，而非沿用旧实例的调用下标。
3. 阅读/流程：快速完成可能在浏览器点击前收起外层过程，原生链路测试先聚焦并打开外层摘要，再检查思考与工具，避免把折叠内容当作可见控件。

保留原色板、字号与布局；去掉逐条工具的重复卡片边框，不引入装饰、额外按钮或图片资产。

## 验证

```bash
npm run typecheck
npm test
npm run build
node --import tsx scripts/check-tool-chain.mjs
PI_WEB_ARTIFACTS=artifacts/tool-chain/timeline node --import tsx scripts/check-reply-timeline.mjs
PI_WEB_ARTIFACTS=artifacts/tool-chain/native node scripts/check-browser.mjs
node --import tsx scripts/check-generation-status.mjs
node scripts/check-streaming-performance.mjs --regressions-only
```

通过的检查：

- 类型检查、304 项单元测试、服务端与网页构建。
- 专项浏览器：8 次调用合成一条摘要；桌面摘要实际高度 **34px**。展开全部逐条记录并打开一条输出后高度 **498.375px**，仅说明折叠/展开差异，不当作旧版对比数据。
- 320/390px 无页面横向溢出，工具链及详情入口至少 44px，运行与失败并存仍保留路径预览。
- 跨消息追加、部分工具 ID 解析、选区、完成、真实 WebSocket 重连均保留工具链与已查看输出 DOM。
- 时间线专项：思考→正文→工具→思考→最终正文，正反选区、阅读位置、完成折叠、失败、思考-only 与停止均通过。
- 原版 Pi CLI + 本地 HTTP 模型 fixture：实际 `read` 工具、流式思考/正文、停止、错误、持久化恢复与手机布局通过。不是真实供应商结果，不使用用户凭据。
- 生成状态脚本 9 项与流式性能回归 8 项通过。

报告和截图：`artifacts/tool-chain/report.json`、`timeline/report.json`、`native/report.json`；生成状态和性能回归沿用各自 artifact 目录。

## 验证限制与独立遗留项

- 已通过 Chromium 真实运行、截图捕获、DOM 几何/可见性/焦点与交互检查；当前模型无法接收截图图像，因此**人工式截图视觉审稿缺少证据**，不声称已完成逐像素目视验收。
- `check-long-conversation.mjs` 的大输出、百万字思考、选区和历史加载检查通过；最后的“切换回长会话后挂载消息不超过 80 条”检查未通过。将过程渲染还原为修改前逐条 `Tool` 的独立对照构建，同一检查仍超时（`artifacts/tool-chain/baseline-long-conversation/report.json`）。这不是工具链分组新增的差异，本次未顺带修改历史窗口/会话切换行为。脚本旧的思考标签与单段正文定位已适配当前既有时间线，遗留检查保持失败，不放宽断言。
