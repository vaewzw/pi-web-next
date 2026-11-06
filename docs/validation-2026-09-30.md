# 2026-09-30 验证记录

> 这是方向选择前、协议基础实现阶段的历史记录。后续已确认 A+D、完成正式应用并通过原生 RPC 和浏览器检查；当前结果以 [交付验证](delivery-validation.md) 为准。

## 范围与结果

- `npm run typecheck`：通过。
- `npm run build:server`：通过；只编译协议基础模块，不是完整应用构建。
- `npm test`：35 项通过（12 项 RPC 子进程、17 项状态投影、6 项事件补发）。
- `npm install --package-lock-only --ignore-scripts --offline --audit=false --fund=false`：通过。
- 原版 pi SDK 目录逐文件比较：无差异。
- HTML：四个方向、四个选择按钮、三组拨盘/输出；独立 CSS 和最新手机布局已合并。内联 JavaScript 语法检查通过。

测试覆盖 UTF-8 跨块与 Unicode 行分隔符、乱序响应关联、原生失败、快照与后续增量顺序、短查询超时不停止任务、长任务不设应用超时、扩展 UI 回答、退出清理；以及思考/正文/工具参数增量、累计工具输出替换、真正 settled 状态、扩展对话恢复、长历史结构共享、游标失效回退和缓存字节上限。

## 实际环境阻塞

| 检查 | 证据 | 结论 |
| --- | --- | --- |
| qiaomu 预览服务 | `listen EPERM: operation not permitted 127.0.0.1` | 无服务 URL；交付自包含 HTML 文件 |
| 获取浏览器依赖 | npm 网络请求 `connect EPERM` | 不能下载安装缺失的浏览器 |
| 浏览器/DOM | 未发现可执行 Chromium 或可用 jsdom/happy-dom/linkedom | missing evidence：真实截图、布局和交互 |
| 原生 RPC 管道 | `scripts/check-native-rpc.ts` 返回 1，`The pi process exited (0).` | 实时通道未通过 |
| 同一 CLI，文件标准流 | `get_state`、`get_commands` 成功，exit 0，无 stderr | CLI 安装健康，不能替代实时通道验证 |

所有原生探测使用临时隔离 cwd/agentDir，离线运行，没有发送 prompt、没有读取真实配置凭据，没有消费模型额度。

## 已修正的预览问题

- 数字快捷键忽略 Ctrl/Meta/Alt 和输入法组合，避免拦截浏览器快捷键。
- 网络失败提供中文重试与在对话发送选择的路径。
- 1100px 及以下使用重新布局的单列样机，避免中等宽度将双栏桌面样机缩成过小文字。
- 手机正文与输入信息提高到 14px 起，辅助文字 11px 起；工具命令允许换行。
- 流式状态更新改为复制发生变化的消息/工具，保持已完成历史的引用。

这部分是源码与测试证据，不是视觉验收报告。没有生成 `selection.json`，没有把推荐方向当作用户选择。

## 下一阶段验收

方向确定后完成正式 UI、会话进程注册表、鉴权及 WebSocket 接入，再在可运行环境验证：桌面/手机、键盘和中文输入法、流式选区保护、后台会话、断线恢复、模型与推理切换、停止/介入/排队、原生历史与分支、扩展交互和真实供应商。
