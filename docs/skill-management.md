# 技能管理

日期：2026-10-01。新增全局技能的查看、启停与来源装配能力，覆盖服务端、API、前端面板与回归测试。同日第二批：接入 skills.sh 公共目录的搜索、安装与卸载。

## 功能

- 输入框工具栏的「技能」按钮（位于推理强度旁）打开技能管理面板：列出本服务 pi 安装下发现的所有技能（名称、描述、来源、启用状态），每个技能可一键启停。
- 面板底部「已装配的技能来源」列出 `settings.json` 中 `skills` 数组的普通路径项，可移除；通过路径输入框可装配新来源（单个 SKILL.md 目录、一个 .md 文件，或由多个技能目录组成的文件夹）。
- 变更对之后启动的会话生效；已打开的会话需关闭后重开（技能在 pi 进程启动时装载）。

## 发现、安装与卸载（skills.sh）

参照 cc-switch 的实现，接入 skills.sh 公共目录：

- 「发现技能」标签页：搜索框（350ms 防抖、至少 2 字符）展示结果（名称、来源仓库、安装量），未安装的技能可一键安装，已安装的显示徽标。
- 安装流程：解析 `owner/repo/skillId` → 尝试 main、master 分支下载 codeload tar.gz → 服务端解压（严格校验：拒绝路径穿越条目、拒绝符号链接/特殊文件、单文件 ≤20MB、总数 ≤2000、解压总量 ≤200MB）→ 以 SKILL.md 为锚点定位技能目录（明确子路径优先，同名递归查找兜底，仓库根兜底，对有无顶层目录的归档都健壮）→ 拷贝到 `~/.pi/agent/skills/<目录名>`（仅常规文件，总量 ≤40MB）→ 记录来源元数据。
- 卸载：仅能移除由本服务安装的技能（凭 `<dataDir>/skill-installs.json` 记录），手工放置的技能只提示手动删除；列表中只有安装的技能显示卸载按钮。
- 重复安装同一 id 原地更新；同名但不同来源的技能拒绝覆盖（409）。
- 网络走服务端代理调用；支持 `HTTPS_PROXY` 环境变量（undici `ProxyAgent`），回环地址不走代理。搜索 15s 超时，下载 120s 超时。
- 安全：安装的技能内容是指令文件，面板展示来源仓库与安装量，提示安装前确认可信；`parseDiscoverableId` 在任何网络访问前拒绝畸形标识（owner/repo/路径段严格校验）；安装目录名匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`。

新增 API：`GET /api/skills/discover?q=`、`POST /api/skills/install`（body `{id}`）、`DELETE /api/skills/installed?path=`（接受 SKILL.md 路径或目录名）。新增依赖：`tar@^7`（解包）、`undici@^8`（代理感知 fetch，原本是 pi 包的传递依赖，改为显式声明）。

## 与 pi 原生机制的关系

网页端不维护独立的开关状态，而是直接读写 pi 自己消费的配置，因此 CLI 与网页始终一致：

- 读取：`SettingsManager.getSkillPaths()` 与 `DefaultPackageManager.resolve()`（pi 包内公开导出）。`resolve()` 是启用状态的唯一权威，它按 pi 的模式语义计算：普通路径=包含、`!`=排除、`+`=强制包含、`-`=强制排除（优先级最高）。
- 写入：`SettingsManager.setSkillPaths()` / `setProjectSkillPaths()`，保存回 `~/.pi/agent/settings.json`（或项目 `.pi/settings.json`）。
- 解析 SKILL.md：`loadSkills()`，与 pi 会话启动时同一套加载器，命名冲突与校验警告原样透出到面板。

## 服务端

- `server/errors.ts`（新）：`HttpError` 移出 session-registry，避免 skill 模块循环依赖；session-registry 以 `export { HttpError } from './errors.js'` 保持原导出面不变。
- `server/skills.ts`（新）：`SkillStore`。
  - `list()`：`resolve()` 得到每个技能的启用状态，`loadSkills()` 解析 frontmatter；按 SKILL.md 路径对齐两者，输出名称、描述、来源标签（设置来源 / `pi 技能目录` / `~/.agents/skills` / 扩展包）、scope、`disable-model-invocation` 信息与加载器诊断。
  - `toggle(filePath, enabled)`：先校验目标在已发现列表中（拒绝任意路径写入）；删除本技能的既有精确 `+/-` 模式后写入 `-<目录>` 停用；随后用 `resolve()` 复核，若启用时仍被宽泛 `!` 模式排除则追加 `+<目录>` 强制包含；仍不一致则返回 409 并说明原因。每次翻转幂等且可逆。
  - `addSource(path)`：`realpath` 校验存在性，用 `loadSkills()` 探测确实含技能，去重后写入全局 `skills` 数组。
  - `removeSource(path)`：移除普通路径项与该目录下的精确 `+/-` 模式（手写的 `!` 排除模式不动）。
- `server/session-registry.ts`：构造函数创建 `readonly skills: SkillStore`，agentDir 与 pi 进程 spawn 使用同一个（显式配置或默认 `~/.pi/agent`）。
- `server/http.ts`：4 个路由，全部在既有认证门之后：`GET /api/skills`、`POST /api/skills/toggle`、`POST /api/skills/sources`、`DELETE /api/skills/sources?path=`。
- `shared/web-protocol.ts`：新增 `SkillEntry`、`SkillSource`、`SkillListing` 类型。

## 前端

- `web/components/Skills.tsx`（新）：技能面板。列表项含名称/描述/来源徽标与启停开关（`role="switch"`）；来源区支持装配与移除；显示加载器诊断与「新会话生效」提示。
- 输入框工具栏新增「技能」按钮，与模型选择、推理强度并列（`thinking-trigger` 同款样式，移动端自动收起为图标）；技能面板不依赖已打开的会话。
- `web/style.css`：面板与触发按钮样式。

## 验证

- `npm run typecheck` 通过；`npm test` 137 项全部通过，其中 `test/skills.test.ts` 5 项覆盖发现/启停/来源装配，`test/skill-install.test.ts` 7 项覆盖：
  1. 搜索解析、畸形条目过滤与已装标记；
  2. 安装提取、来源记录、启用状态与可卸载标记；
  3. 按名递归查找与 master 分支回退；
  4. 恶意归档（手写带 `../` 条目的 tar）被拒且不写出解压根之外；
  5. 同 id 原地更新、同名不同源冲突 409；
  6. 卸载只作用于本服务安装的技能；
  7. 无效 id 在任何网络访问前拒绝（含按 SKILL.md 路径卸载）。
- 真实环境端到端冒烟（临时 agentDir）：skills.sh 搜索命中 `anthropics/skills/frontend-design`，真实 GitHub 下载安装成功并启用、可卸载，搜索结果标记已安装，卸载后列表为空。
- 真实 agent 目录只读冒烟：`qiaomu-design` 被发现且启用，来源 `~/.cc-switch/skills`，无诊断。
- `npm run build` 生产构建通过；新资产 `index-DCU6r2XX.js` / `index-DuPevEf_.css`。

## 安全边界

- 翻转仅接受出现在发现列表中的 SKILL.md 路径；来源装配会做存在性与技能存在性校验。
- 所有路由位于 `/api/` 认证门之后，沿用现有 origin / DNS-rebinding 防护。
- 手写模式不被清除：移除来源只删除自身相关的精确模式，用户显式写的 `!` 排除规则保留。

## 后续可做

- 项目级（`.pi/settings.json`）来源装配 UI（当前支持项目级启停，装配入口仅全局）。
- 从 npm/git 包安装技能（复用 `pi install`）。
- 每会话临时附加 `--skill` 的选择器。
