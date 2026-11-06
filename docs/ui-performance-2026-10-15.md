# 流式界面性能优化（2026-10-15）

本轮保留已有 `high-memory` 部署策略，重点减少浏览器每次收到文字或工具事件后的重复工作。
服务器初查约有 2.8 GiB 可用内存，现有空闲进程保活和内存压力回收继续生效；未进一步扩大
原生 Pi 进程数量，也未改变模型、上下文、推理或生成参数。

## 改动

- Markdown 增加页面级共享 LRU：最多 2048 条、估算 8 MiB，复用已解析的段落行内 token。
  已完成段落在流式追加或切回会话时不必重复处理强调、链接和代码等语法。
  仍完整执行块级解析，保留未闭合列表、代码围栏和后置引用的原生语义。
  HTML、引用定义、特殊解析选项和超大单段回退到原解析器。缓存只驻留内存，
  不写入本地存储；字节数是估算而非 V8 实际堆上限。
- 复制行内 token 的顶层对象，防止 Marked 对宽松任务列表的渲染修改污染共享缓存。
  HTML 输出仍统一经过 DOMPurify 净化，DOM、选区和滚动保护保持原有行为。
- 每个回复保留上一版时间线，复用未变的历史过程段。思考/工具区块只比较自身依赖的
  内容、局部参数和工具执行状态，新正文不再触发所有历史过程的组件渲染。
  不缓存旧版本链；停止、错误、流式参数、工具状态及用户展开操作仍可更新。
- 静态资源支持 ETag/304，HTML 每次验证，Vite 带内容指纹的 JS/CSS 使用一年 immutable
  缓存；未带指纹的资源继续采用原有一小时缓存。文件变化会更换验证标记。

## 验证与测量

报告和实施前源码位于 `artifacts/performance-2026-10-15/`。使用合成数据、隔离 MockPi
和本地 Chromium，不调用真实模型，不修改生产会话。基准在同一机器比较本轮修改前后的
源码；机器同时存在其他负载，因此耗时存在波动，不作为实际设备或公网端到端保证。

Markdown 微基准每次核对输出与原解析器完全一致。最终数字见
`markdown-benchmark.json`；浏览器前后对比见 `frontend/report.json`。
浏览器计时覆盖同步 React 提交或 Markdown 解析/DOM 更新，不代表模型生成速度。

| 合成场景 | 修改前 | 修改后 |
| --- | ---: | ---: |
| 91,580 字符 Markdown 更新计算中位数（Node） | 14.13 ms | 3.00 ms |
| 100,000 字符 Markdown 解析/DOM 更新中位数（Chromium） | 25.9 ms | 8.6 ms |
| 含 120 段历史执行过程的回复，30 次追加触发的历史过程渲染 | 3600 次 | 0 次 |
| 上述长回复 React 提交中位数（Chromium） | 21.0 ms | 2.2 ms |

短文本与普通历史列表没有同等收益，部分样本受负载影响略慢；不把上述局部提升换算为
整体应用提速倍数。`npm run typecheck`、313 项单元/集成测试、生产构建通过。
流式浏览器检查覆盖 9 组场景，包括完整 Markdown/净化语义、正反选区、滚动锚点、
历史窗口和懒加载工具；详细执行过程与工具链检查另附独立报告。

验证入口：

```sh
npm run typecheck
npm test
npm run build
node --import tsx scripts/benchmark-ui-cache.mjs
PI_WEB_PERF_BEFORE=artifacts/performance-2026-10-15/before \
  PI_WEB_PERF_OUTPUT=artifacts/performance-2026-10-15/frontend \
  node scripts/check-streaming-performance.mjs
PI_WEB_ARTIFACTS=artifacts/performance-2026-10-15/reply-timeline \
  node --import tsx scripts/check-reply-timeline.mjs
PI_WEB_ARTIFACTS=artifacts/performance-2026-10-15/tool-chain \
  node --import tsx scripts/check-tool-chain.mjs
```

工具链验收修正了一处等待条件：原来等待新回复中也存在于旧回复的预览元素，可能在
WebSocket 动画帧提交前读取旧回复的展开状态。现在先确认预期消息的 key 到达，
再断言折叠状态；没有放宽功能断言。

## 加载与回退

本轮已提交安全重启并确认完成：服务为 active，首页返回 200 和新增 ETag，
重启状态恢复 idle。刷新浏览器即可加载新前端。

构建后通过现有 `/api/restart` 请求安全重启，服务等待运行任务结束、保存会话后加载后端。
浏览器刷新加载新前端。回退时恢复 `before/` 中的 `server/http.ts`、
`web/markdown-blocks.ts`、`web/reply-timeline.ts`、`web/components/Conversation.tsx`，
重新构建并请求安全重启；新增缓存模块可保留为未引用文件。
