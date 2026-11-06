# 图片附件被模型忽略：定位与修复

## 根因

浏览器通过原生 RPC `prompt.images` 上传的图片完整保存在用户消息的 `content` 数组中。
受影响会话两次上传均有 `image/jpeg` 块，base64 长度均为 357,336 字符。
因此不是 FileReader、HTTP、RPC 传输或会话存储丢图。

当时选择的自定义模型 `小鸡毛/gpt-6.1-sol` 在实际 Pi agent 目录的 `models.json`
中没有声明 `input`。Pi 0.84.3 的自定义模型默认 `input: ["text"]`；原生适配器
在构造请求时，把图片替换成 `(image omitted: model does not support images)`。
原始图片仍在转写中，没有被这个转换删除。

## 修复边界

1. 使用一张随机八位字符测试图片验证当前接口。仅发送合成图片和读图请求，不发送会话
   历史，不使用工具；接口 HTTP 200，回答与图片内字符完全一致。
2. 只为已验证的这个模型补上 `input: ["text", "image"]`。其他模型的能力不按名称猜测，
   不批量改成支持图片。配置改动前保留权限为 0600 的备份。
3. `shared/model-input.ts` 统一根据原生 `model.input` 判断能力。
4. 服务端对新提交的 `prompt`、`steer`、`follow_up` 图片附件查询当前原生 `get_state`，
   不信任浏览器缓存或模型目录。未声明图片输入时返回 HTTP 400，不派发用户消息、不启动
   生成或计时；等待检查期间发生停止操作，也不派发迟到的消息。
5. 浏览器保留被拒绝的草稿和图片，显示原因与模型选择入口；模型列表显示“支持图片”或
   “仅文本”。修复不修改原生 Pi 包、请求适配器或图片数据，不自动切换供应商。

检查针对本次提交的新附件。文本消息不会因为历史里有图片而被阻止；用户主动选择纯文本
模型时，Pi 仍会按原生规则降级历史图片。排队期间若之后再次改成纯文本模型，执行时仍由
原生 Pi 的最新模型选择决定图片处理方式；Web 的提交前检查不是跨后续模型切换的事务锁。
“支持图片”表示配置声明，不是对所有上游网关的独立能力认证。

现有模型配置 watcher 已验证能在空闲时把更新后的 `input` 应用到当前模型，保留会话；
正在生成的请求不被修改。更新 Web 后端需构建并通过安全重启流程加载。刷新页面加载
新前端。原先图片仍在当前原生历史里时，无须为了恢复字节再上传；压缩可能不保留旧图。

## 验证

```bash
npm run typecheck
npm test
npm run build
node --import tsx scripts/check-image-input.mjs
node scripts/check-browser-compat.mjs
```

- 单元/回归：317 项通过。覆盖缺省/显式纯文本能力、三个消息入口、不合法 images 数组、
  最新原生状态、原字节透传、停止与图片预检并发、纯文本不受影响。
- 真实 Chromium → Web HTTP/WebSocket → 未修改的原生 Pi → 本地模拟模型接口：
  - 不支持图片时明确拒绝，无上游请求；输入框文字和图片保留。
  - 直接 HTTP 调用三个入口同样拒绝。
  - 仅图片输入通过 Responses 的 `input_image` 原样送达。
  - 文本加图片通过 Chat Completions 的 `image_url` 原样送达。
  - 页面刷新后图片仍在原生消息记录中。
  - 390px 手机提示无横向溢出，移除附件后纯文本发送正常。
  - `models.json` 热更新后无需重启会话即可发送图片。
- 普通非安全 HTTP origin 的附件选择、移除、无 crypto 回退、复制功能回归通过。

浏览器脚本使用临时 agent 配置、假密钥和回环接口，不读取真实供应商密钥。报告与截图：
`artifacts/image-input/report.json`、`blocked-desktop.png`、`success-desktop.png`、
`blocked-mobile.png`。本次真实接口合成读图检查和测试日志保存在
`.verify/image-upload-2026-10-15/`；配置备份不放进网页可访问目录。
