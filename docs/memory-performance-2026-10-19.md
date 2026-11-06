# 高内存模式扩容（2026-10-19）

本机已经启用 `PI_WEB_PERFORMANCE_MODE=high-memory`。本次扩大这档配置，让离开较久的常用会话继续保留进程，并降低轮流打开多个历史会话时的缓存淘汰。

| 项目 | 修改前 high-memory | 当前 high-memory |
| --- | ---: | ---: |
| 未被浏览器连接的空闲会话 TTL | 45 分钟 | 120 分钟 |
| 常用空闲会话数量上限 | 6 | 12 |
| 空闲会话与未领取预热进程合计 RSS 预算 | 1 GiB | 2 GiB |
| 项目预热池容量 | 4 | 4 |
| 预热进程闲置 TTL（浏览器请求续期） | 10 分钟 | 30 分钟 |
| 历史解析缓存估算预算／数量上限 | 128 MiB／16 | 512 MiB／64 |
| 历史解析缓存 TTL | 写入后固定 20 分钟 | 最后命中后 60 分钟 |

`balanced` 的人数、内存和时间预算保持原值；两档历史缓存都在有效命中时续期，balanced 为最后命中后 20 分钟。历史缓存 TTL 由统一策略传入注册表；直接实例化注册表仍采用原来的默认预算。

桌面浏览器缓存、单会话与全局回放缓存沿用已部署的预算，本次没有增加手机页面的内存需求。缓存仍只留在内存，不扩大模型上下文，不改模型和供应商请求。

每次历史缓存命中仍检查设备、inode、大小、纳秒 mtime 和 ctime。追加、同大小改写、替换或删除都会使旧投影失效；解析期间发生变化的文件不会入缓存。命中续期只对文件指纹一致的条目生效。

可用内存低于 1 GiB 时沿用现有压力回收：释放可重建缓存、淘汰无活动且未被浏览器连接的进程、停止新增预热；生成、工具、排队和扩展交互中的任务不参与预算淘汰。2 GiB 是后台空闲进程的合计 RSS 预算，512 MiB 是历史缓存的保守文本估算预算，两者都不是服务实际总内存的硬上限。

## 诊断

已鉴权的 `GET /pinext/api/performance` 新增以下指标，不包含会话名称、路径或正文：

- `transcriptCache.maxEntries`、`ttlMs`：历史缓存数量与续期时间。
- `missReasons.absent/changed/expired`：读取时未保留、文件变化、仍在缓存但已过期的次数。
- `skipped.oversized/changedDuringRead/disabled`：超出单条预算、解析中变化或缓存关闭而未入缓存的次数。
- `evictions.budget/expired`：维护或插入时按预算／时间淘汰的次数。
- `processes.idleTimeoutMs/prewarmLimit/prewarmTtlMs`：实际进程生命周期策略。

若条目已被定期过期回收，下次读取计入 absent，其过期原因通过 evictions.expired 观察。计数在进程重启时归零。

实施前线上快照为历史缓存 0 命中、14 未命中、0 个留存条目，未出现内存压力。原接口没有未命中原因，因此不能把此前全部未命中归因于容量或 TTL。本次增加诊断，用于之后按实际使用判断预算是否合适。

## 对照实测

使用 `artifacts/memory-performance-2026-10-19/before/dist` 保存的构建与当前源码顺序对照；不打开生产会话、不发送 prompt，模型请求数为 0。

| 场景 | 修改前 | 修改后 |
| --- | ---: | ---: |
| 24 份合成历史预先读取后留存条目数 | 16 | 24 |
| 再次轮流读取 24 份历史的命中数 | 0／24 | 24／24 |
| 上述重复查询中位数 | 66.69 ms | 0.015 ms |
| GC 后缓存保留堆增量 | 约 50.6 MiB | 约 75.7 MiB |
| 原生 Pi 模拟 70 分钟无浏览器活动后，读取 metadata 中位数（3 次） | 2339.21 ms | 2.68 ms |
| 上述模拟后是否保留同一进程 | 否（3／3 次重启） | 是（3／3 次保留） |

合成历史每份 300 条消息，共 24 份。重复查询仅测原生投影读取，不含浏览器绘制和网络；首次填充不包含在重复查询计时内。原生实验采用隔离的空会话、配置与凭据，比较保活避免重新启动的局部开销。测试时机器另有检查任务，因此这些数值不是生产端到端 P95，也不能当作模型回答速度提升倍数。

原始数据：`artifacts/memory-performance-2026-10-19/retention-benchmark.json`。

## 验证与生效

类型检查、339 项测试、生产构建、隔离启动和原生 RPC 检查均通过。测试包括命中续期／闲置过期、文件变化失效、预算淘汰、70 分钟会话保活／两小时到期、30 分钟预热到期和内存压力下活跃任务保护。浏览器检查通过桌面会话切换、草稿保留、回放淘汰后的无重复历史恢复，以及 390px 手机页面。结果记录在同目录的验证日志和 JSON 中。

```sh
npm run typecheck
npm test
npm run build
PI_WEB_ARTIFACTS=artifacts/memory-performance-2026-10-19 \
  node scripts/check-performance-startup.mjs
PI_WEB_ARTIFACTS=artifacts/memory-performance-2026-10-19 \
  node --import tsx scripts/check-memory-performance.mjs
node --expose-gc --import tsx scripts/benchmark-memory-retention.mjs
npm run test:native
```

构建后通过现有 helper 请求安全重启，服务等待所有活动任务结束并保存记录后生效；不直接停止或重启服务。构建和部署状态记录在 `artifacts/memory-performance-2026-10-19/deployment.json`。

需要降低内存时，可将 `deploy/hub.env` 档位改为 `balanced` 并请求安全重启。若需恢复本次修改前的 high-memory 配置，`before/` 保留了源码、说明与生产构建；恢复对应文件、重新构建并使用同一 helper 请求重启即可。
