# 长会话加载优化（2026-10-18）

修复冷会话打开后重复传输完整历史，以及超长单轮回复突破首屏渲染窗口的问题。

## 原因与改动

HTTP 打开冷会话时先提供最近消息的磁盘预览，预览使用独立 epoch。原来的
WebSocket 订阅遇到不同 epoch 时回退为完整快照，使最近 30 条的 HTTP 窗口立即
失效；过期游标重连也存在相同问题。浏览器现在为订阅携带 `limit=30`，服务端在
深拷贝快照前复用已有的历史裁剪逻辑。有效游标继续增量回放；未传 limit 的
订阅者保留完整快照行为，完整历史 HTTP 接口也继续可用。limit 接受 1–200 的整数。

页面原先为保持一轮回复完整，会从窗口起点一直回退到用户提示。一轮包含数百条
助手消息时会一次挂载整轮。现在最多额外回退 30 条，默认 60 条窗口最多展示
90 条可见记录；普通短轮仍保留提示。超长轮的较早部分通过“加载更早消息”或
“加载全部”访问。主动扩展历史或保护选区时，页面可以保留更多已显示消息。

对话组件按 session ID 隔离生命周期。此前在 A 展开完整历史、切到 B、再切回 A，
可能沿用 A 的展开数量；现在切回时重新采用近期窗口，并清理旧组件的定时器和监听器。

## 测量

使用隔离 MockPi、生产 React 和本地 Chromium；没有模型调用，也不修改生产会话。
报告和原始源码位于 `artifacts/long-session-loading-2026-10-18/`。

| 合成场景 | 修改前 | 修改后 |
| --- | ---: | ---: |
| 1200 条记录，预览 epoch 切换后的快照 JSON | 5,593,644 B | 140,738 B |
| 上述快照消息数 | 1200 | 30 |
| 360 条助手消息的单轮回复，首屏 Markdown 块数 | 360 | 90 |
| 上述首屏挂载与同步布局耗时，3 次中位数 | 1172.5 ms | 235.4 ms |

浏览器还通过真实 HTTP handler 和 WebSocket 在临时端口验证了预览到运行进程的
epoch 切换，确认更新后的生产前端只收到 30 条快照消息。测试仅模拟 epoch 边界，
不计原生 Pi 冷启动耗时。挂载数据是合成场景的局部开销，受机器负载影响，
不能换算为实际设备或公网下整个应用的提速比例。

“加载更早消息”仍沿用现有完整历史获取协议，随后分批显示；“加载全部”会挂载
完整内容。单条特别大的正文、完整历史下载及原生 Pi 冷启动仍可能耗时。

## 验证

类型检查、333 项测试和生产构建通过。浏览器验证覆盖：冷预览切换、历史分批展开、
完整加载、并发实时事件合并、分支重置、历史读取失败、切回窗口重置、滚动锚点、
正反选区、工具结果懒加载、百万字符思考及手机宽度。

```sh
npm run typecheck
npm test
npm run build
node --import tsx scripts/check-long-session-loading.mjs
PI_WEB_ARTIFACTS=artifacts/long-session-loading-2026-10-18/long-conversation \
  node --import tsx scripts/check-long-conversation.mjs
node --import tsx scripts/check-session-opening.mjs
PI_WEB_PERF_OUTPUT=artifacts/long-session-loading-2026-10-18/streaming \
  node scripts/check-streaming-performance.mjs --regressions-only
```

## 生效与回退

后端需要通过现有 `/api/restart` 请求安全重启，等待运行任务结束并保存记录后加载。
重启完成后刷新网页加载新前端。`before/` 保留了本轮修改前的源码及相关测试；
恢复对应文件、重新构建并请求安全重启即可回退。
