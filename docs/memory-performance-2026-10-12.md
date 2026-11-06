# 有界高内存性能模式（2026-10-12）

以下为首次实施时的预算与实测。2026-10-19 已扩容并将历史缓存 TTL 改为命中续期，当前预算见 [高内存模式扩容](memory-performance-2026-10-19.md)。

本机部署在 `deploy/hub.env` 启用 `PI_WEB_PERFORMANCE_MODE=high-memory`。
未设置时为 `balanced`；非法值会在启动时报错。没有修改 Pi SDK、模型请求参数、推理档位或供应商配置。

## 预算与生命周期

| 项目 | balanced | high-memory |
| --- | ---: | ---: |
| 未被浏览器连接的空闲会话 TTL | 15 分钟 | 45 分钟 |
| 常用空闲会话上限 | 2 | 6 |
| 空闲会话与未领取预热进程的合计 RSS 预算 | 512 MiB | 1 GiB |
| 项目预热池容量 | 2 | 4 |
| 预热闲置 TTL | 10 分钟 | 10 分钟 |
| 历史解析缓存估算预算／条目数 | 16 MiB／4 | 128 MiB／16 |
| 历史解析缓存 TTL | 20 分钟 | 20 分钟 |
| 单会话回放缓存事件数／估算预算 | 2048／8 MiB | 8192／32 MiB |
| 全部会话回放缓存合计估算预算 | 32 MiB | 128 MiB |
| 桌面浏览器会话缓存估算预算／会话数／TTL | 24 MiB／8／5 分钟 | 64 MiB／16／20 分钟 |

`PI_WEB_SESSION_IDLE_TIMEOUT_MS` 和 `PI_WEB_PREWARM` 仍可覆盖对应设置；禁用 TTL
不禁用人数、RSS 或内存压力淘汰。这里的默认策略由服务入口传入注册表，直接实例化
`SessionRegistry` 的既有测试/嵌入调用仍保留原有生命周期缺省值。

人数和 RSS 取更严格者，因此不保证始终保留 6 个空闲会话再加 4 个预热进程。
维护每 30 秒运行，预热请求也会先做一次维护；打开后 5 秒内给予 WebSocket 接入宽限。
预算可能在两次维护之间或宽限内短暂超出，不是进程启动的硬性限额。

RSS 预算只约束**未被浏览器连接且没有工作**的会话进程和未领取预热进程。
正在生成、执行工具/Bash、重试、压缩、摘要、排队、等待扩展交互、恢复中的会话以及
仍有浏览器订阅的会话不参与预算淘汰。它不是整个服务或所有任务的内存上限。

内存压力以 Linux `MemAvailable` 为主，同时检查挂载可见的 cgroup-v2 当前/祖先限额；
可用量低于 1 GiB 时清除可重建缓存、回收符合条件的空闲进程并停止新增预热。
读不到 `/proc` 时使用跨平台可用内存及每个子进程 256 MiB 的保守 RSS 预留。
不会为了满足预算中断活跃任务；因此大量并发任务仍可能耗尽内存。

## 实现

- `server/performance-policy.ts`：统一两档配置，前后端缓存联动。
- `server/process-memory.ts`：RSS/可用内存探测，仅维护时读取，不进入每 token 路径。
- `server/session-registry.ts`：45 分钟保活、LRU/人数/RSS 淘汰、预热压力保护。
  淘汰优先丢弃预热进程，再处理最近最少使用的空闲会话。
- `server/transcript-cache.ts`：缓存原生 `SessionManager` 构建的上下文和当前分支模型投影。
  一次原生解析同时用于历史预览和恢复模型，不再单独读一遍 JSONL。
  每次命中都检查 dev/inode/size/mtimeNs/ctimeNs；追加、同大小改写、替换、分支切换、
  删除均无法复用旧投影。读取中变化的文件不会标记为缓存有效。消息在补充错误元数据前
  克隆，浏览器不能通过返回值修改缓存。删除和服务关闭清理相应缓存。
- `server/event-journal.ts`：有头游标的摊销队列替代 `shift()`；淘汰时立即释放 payload，
  定期整理数组。共享 LRU 回放预算只淘汰增量事件，保留权威状态；游标过期自动返回快照。
  退出、关闭、原生基线替换和服务关闭释放预算归属。
- `web/session-cache.ts`、`web/App.tsx`：鉴权后的 bootstrap 提供预算，浏览器采用该预算。
  粗指针/窄屏设备或可报告内存不超过 4 GiB 的设备使用原来的较小限制；旧服务器缺少
  策略时回退原设置。缓存只驻留页面内存，仍需服务端游标验证，不写入持久存储。
- `GET /api/performance`：沿用 API 鉴权/Origin 检查，返回档位、缓存命中与大小、进程数、
  RSS 预算及压力标记，不包含会话正文、名称、路径或凭据。

缓存字节采用保守 UTF-16 文本估算，事件另计条目开销，不是 V8 实际堆占用的硬上限。
原生 Pi 仍独立加载自己的模型历史；没有共享多个进程的 SDK 状态或扩大模型上下文。

## 验证与实测

最终 `npm run typecheck`、`npm test`（**292/292**）、`npm run build`、
`npm run test:native` 通过。隔离端口实际启动构建后的服务入口，验证 balanced/high-memory
配置、bootstrap 预算和诊断接口；非法档位被启动校验拒绝。

浏览器检查通过：

- 高内存模式 bootstrap、切回增量回放、草稿保留、回放淘汰后的无重复快照恢复。
- 390px 触摸页面可读取历史，无横向溢出。
- 既有近期历史首屏、加载历史时的并发事件、进程重启和分支重置。
- 503 自动恢复、401 不重试、切换取消、停止失败重试、停止后的排队草稿恢复。
- 8 项流式阅读回归：Markdown 正确性与净化、正反向选区、阅读锚点、工具懒加载等。

既有 `check-opening-stop-recovery.mjs` 的 fixture 原先用 `processes[2]` 猜测第三个会话
进程，预热池会使该索引指向预热进程。改为绑定实际会话进程后完整通过；这是测试夹具
修正，不改变生产停止逻辑。

### 历史解析缓存合成基准

600 条合成消息、约 6.58 MB JSONL，同一进程中预热 JIT 后比较：

| 指标 | 实测 |
| --- | ---: |
| 不使用缓存的完整投影解析中位数（5 次） | 26.76 ms |
| 缓存命中的投影查询中位数（30 次） | 0.009 ms |
| 第一次缓存读取（含估算/存储） | 53.50 ms |
| GC 后保留堆增量 | 约 6.61 MB |
| 该缓存条目的预算估算 | 约 13.13 MB |

追加后重新解析并正确得到第 601 条消息。第一次缓存填充有额外计量成本，收益来自后续
复用；这些数字**不是页面打开时间，也不代表模型加速**。

### 原生 Pi 冷启动与保活基准

真实 Pi 0.84.3，隔离配置、空会话、不加载生产凭据、不发送 prompt，模型请求数为 0：

| 指标 | 中位数 |
| --- | ---: |
| 关闭进程后重新恢复到 metadata 就绪（3 次） | 753.20 ms |
| 保留进程时读取 metadata（10 次） | 1.64 ms |

模拟 20 分钟无浏览器活动后，高内存模式保留相同进程。该测试不包括生产扩展、长历史、
公网 Hub 延迟和浏览器绘制；用于验证“保活避免启动工作”，不是整体响应提速倍数。

原始结果：`artifacts/memory-performance-2026-10-12/benchmark.json`、
`native-warm-benchmark.json`、`browser-report.json`、`startup-report.json`；桌面/移动端截图也在该目录。

复验命令（不消耗模型额度）：

```sh
npm run typecheck
npm test
npm run build
node --expose-gc --import tsx scripts/benchmark-memory-performance.mjs
node --import tsx scripts/benchmark-warm-sessions.mjs
node --import tsx scripts/check-memory-performance.mjs
node scripts/check-performance-startup.mjs
node --import tsx scripts/check-session-opening.mjs
node --import tsx scripts/check-opening-stop-recovery.mjs
node scripts/check-streaming-performance.mjs --regressions-only
npm run test:native
```

## 部署、观察与回退

当前服务的 EnvironmentFile 指向 `deploy/hub.env`。构建完成后仅通过
`node "$PI_WEB_RESTART_HELPER"` 请求安全重启，等待所有正在运行的会话/工具/排队任务
结束并保存记录。不直接重启、停止或杀死服务。

重启完成、浏览器刷新后，在已登录的同源环境访问 `/pinext/api/performance` 可检查
`mode: high-memory`、命中计数和预算。未在本轮等待重启或测量长期生产峰值内存；
生产负载下的 GC/事件循环延迟及实际用户端到端 P95 仍需后续观测。

希望降低内存时，把 `deploy/hub.env` 的档位改为 `balanced`，再通过同一 helper
请求安全重启；无需修改正文记录、会话索引或模型配置。
实施前源码备份：`.data/backups/performance-20261012-141209-source.tgz`。
