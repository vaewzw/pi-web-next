# 跨供应商输出预算修复

## 原因

2026-10-11 的两个已结束请求都报告 `output: 16384`、`stopReason: length`，
内容只有思考，没有正文。当前模型是通过 Anthropic 兼容接口提供的
`happycoding/deepseek-v4.1-flash`，配置省略了 `maxTokens`。

Pi 0.84.3 的 `provider-composer` 会把自定义模型缺失的输出上限设为 16,384，
即使其他供应商或内置目录已经知道同型号的上限，也不会继承。当前配置的 32 条模型中，
23 条缺少此字段，因此只修改一个供应商的配置不能解决后续切换模型的问题。

另外，`modelRegistry.refresh()` 更新目录，但当前会话持有另一份模型对象。
更新文件后，目录的新额度和实际请求使用的旧额度可能不同。

部分网关还会在响应中返回不同的模型名称。原生恢复逻辑会把最后一条回复的模型名称
当作选择依据；如果该名称不在配置中，就可能回退到另一个供应商。恢复时现在优先
使用当前转写分支中最近一次明确的模型选择，仅在该模型仍可用时恢复。

[OpenAI 官方推理文档](https://developers.openai.com/api/docs/guides/reasoning)
说明 `max_output_tokens` 包含推理和可见输出，可能在正文产生前达到上限；也需要给
剩余上下文保留空间。其他兼容接口的字段和思考预算规则由各自原生适配器处理。

## 修复规则

共享策略位于 `shared/model-budget.ts`，由 `scripts/pi-model-budget.mjs`
通过 Pi 公开的 `setModel` 接口应用到当前模型：

- 当前模型显式配置的 `maxTokens` / `modelOverrides` 最高优先，包括显式的小额度。
- 自定义模型缺失额度时，先查其他供应商同型号的显式额度，再查原生模型目录。
  允许路由命名空间不同；版本、大小写、别名和 `:batch` / `:free` 等变体保留。
  有多个匹配额度时取较小值，不通过相似版本猜测。
- 没有匹配元数据的思考模型默认请求 65,536 tokens。
  `PI_WEB_DEFAULT_REASONING_OUTPUT_TOKENS` 可设置正整数，或设为 `off` 禁用兜底。
  这是一项可配置的请求预算，不是供应商真实上限的声明；网关有更小限制时，
  应在该模型配置中显式设置其支持的值。
- 原生内置模型、扩展注册模型和普通模型的未知额度沿用原生规则。

不改写 `models.json`、凭据、模型名称、供应商路由或上下文窗口。
不修改 SDK、重写 HTTP payload、降低思考档位或增加自动续写。
Pi 仍根据上下文剩余空间收紧输出预算；压缩请求仍使用其独立预算。
原生 `get_state.model` 返回当前已应用的额度；目录和模型切换回执仍返回目录元数据。

配置读取兼容 BOM 和 JSON 注释；重复模型 ID 遵循原生“最后一条定义生效”。
临时损坏的文件不会取代最后成功的预算策略，删除配置则会清除相应策略。

## 已有会话与并发

`scripts/pi-models-watch.mjs` 在会话开始、切换模型、下一次请求前和运行结束时
同步模型配置。目录刷新与请求前检查串行执行；生成期间的改动在空闲后应用，
不修改已发出的请求。

原生 `setModel` 会等待认证检查，并重新应用默认思考设置。扩展用
`AsyncLocalStorage` 区分自身操作和其他 RPC 操作，结合公开的 `model_select`、
`thinking_level_select` 事件保留较新的用户选择。这样不会因较早的认证检查后完成
而切回旧模型，也不会因事件处理等待自身更新队列而死锁。关闭或替换会话会等待旧
更新退出，再加载新会话。
转写恢复也进入同一更新队列，保留明确模型选择及思考档位；新会话和已经移除的模型
继续遵循原生选择规则。

## 验证

- `npm run typecheck`、`npm run build`。
- `npm test`：241 项通过。
- `scripts/check-model-budget.mjs`：7 次隔离的真实 Pi RPC → 本地 SSE 请求，覆盖
  OpenAI Completions 的两个预算字段、Responses、Anthropic、Google。
  缺失额度实际补到 65,536，显式 131,072 保持，32,768 的上下文将请求额度限制到
  27,297；每案均保留 high、返回正文和思考流，无额外请求。
- `scripts/check-models-reload.ts`：9 次本地请求，覆盖已有会话的输出上限、上下文、
  端点热更新，生成期间更新、刷新防抖期间发送、切换供应商和创建新会话，保留 low。
  真实 Anthropic SSE 返回不同的 canonical 模型名后，关闭并重开同一转写仍保留
  明确选择的供应商、配置型号和额度，下一次 HTTP 请求继续使用原型号。
- `scripts/check-model-budget-races.mjs`：确定性的认证等待/用户选择竞态、重复切换、
  仅修改思考档位、坏配置写入与配置删除回归。
- `scripts/check-generation-status.mjs`：9 项浏览器验证通过，包含截断提示、工具完成、
  重试阶段、停止、390px 布局，未出现浏览器异常。

当前供应商的独立短请求也已返回 HTTP 200 和预期正文。其模型预算继承现有同型号配置的
384,000；262,144 的上下文使该请求实际发送 `max_tokens: 257602`，
`thinking.budget_tokens: 16384`，推理档位保持 high。该次只生成 8 个输出 token。
这证明当前路由接受修正后的参数，不代表所有供应商均已实测，也不保证长任务不会耗尽
真实上限。

本次执行环境的 `/tmp` 是已失效的私有挂载，因此验证使用
`TMPDIR=/var/tmp TSX_DISABLE_CACHE=1`；隔离 fixture 显式传递临时目录。
生产服务不需要修改临时目录或依赖。浏览器 fixture 禁用预热，以免把预热进程误计为
测试创建的会话。

修改前的文件保存在 `.data/backups/output-budget-2026-10-11/before/`。
本机验证摘要保存在 `.data/diagnostics/output-budget-*.json` 和
`.data/diagnostics/output-budget-tests.log`，不包含凭据和用户对话正文。
