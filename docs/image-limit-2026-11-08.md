# gpt-6-astra 图片超过 1 MiB 导致 HTTP 400

用户提供的上游错误：`model "gpt-6-astra" rejects images larger than 1048576 bytes (got 3493499 bytes)`。
当前运行的 Web 服务位于 `/root/vibecoding/pi-web-next`，使用 Pi 0.84.3；对应配置为供应商
`f26060bf64e80e975aeb90b65cda434b`、模型 `gpt-6-astra`、`openai-responses`，已声明图片输入。
Pi 的通用图片处理默认预算为 4.5 MiB（base64），不足以满足该网关的 1 MiB 限制。

修复由已有 `scripts/pi-tool-guard.ts` 加载 `scripts/pi-image-limit.ts`，使用公开 `context`
事件和 `resizeImage` API。仅对上述供应商与模型生效，不修改原生包或供应商配置。
每次请求检查上下文中的图片，因此同时覆盖上传、旧历史、工具读图、排队消息及恢复会话。

- 解码字节数超过 1 MiB 才处理，小图原样发送。
- 压缩结果的 base64 本身也限制为 1 MiB，兼容按编码/解码大小计数的接口。
- 仅修改 Pi 提供的上下文副本，存档和原文件保留原图；尺寸变化附坐标映射说明。
- 每个会话实例最多缓存 8 个压缩结果，键为原图散列，不保留额外的原图副本。
- 压缩失败时，本次请求用明确的“图片无法读取”文字代替超限块，同时向用户通知；不把
  超限图片再次送上游，不缓存失败结果。此时模型无法查看该图，需提供较小图片或裁剪。
- 使用有损压缩或缩小尺寸可能损失细节；需要精细读字时可读取原图的局部裁剪。

验证：

```sh
npm run typecheck
node --import tsx --test test/image-limit.test.ts
node --import tsx scripts/check-image-limit.mjs
npm test
npm run build
```

类型检查、5 项新增测试、构建通过。原生 Pi RPC → 回环 Responses 模拟网关（严格拒绝
超过 1 MiB 的图片）端到端通过：

| 场景 | 会话中的图片字节数 | 上游收到的图片字节数 |
| --- | ---: | ---: |
| 上传附件 | 3,602,163 | 777,660 |
| 原生 read 工具结果 | 3,514,896 | 673,780 |
| 关闭并恢复同一会话后继续 | 两张原图仍在 | 777,660 / 673,780 |

测试使用合成图片和临时配置，无真实供应商请求。检查了存档原图逐字节一致，且无扩展错误。
全量 370 项：369 通过，1 失败。失败为既有 `skills.test.ts` 的技能列表断言：当前环境
额外发现全局 `impeccable` 技能。该文件单独执行也复现同一失败，不依赖新增图片测试。
日志和改动前 guard 备份位于 `.verify/image-limit-fix/`。

已有 RPC 进程需重新加载扩展；通过 `PI_WEB_RESTART_HELPER` 请求延迟安全重启，等活跃
会话结束且记录保存后加载。重启后可在原会话继续，无需重新上传仍在上下文中的图片。
