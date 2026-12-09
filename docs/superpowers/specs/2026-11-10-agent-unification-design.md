# Agent 装配统一 · 设计（环境卡 + 工具三层 + 装配审计）

> **历史快照**：本文写于 2026-11-10，记录当时的方案；文中“待批准 / 未接线”等状态已被后续实现取代。当前状态看 `docs/agent-spec.md` 与 `docs/agent-templates.md`。
>
> 状态：**已落地**（原文头的「待批准，未动代码」是当时的现场，已过期；现状看 `docs/agent-spec.md`）。
> 范围：环境默认工具集并入 Agent 模块；工具注册表 / 解析器 / Catalog 三层统一；会话装配与打开留有审计记录；删除设置里的「模型与工具」tab。
> 不包含：dispatch / 多智能体派活、岗位记忆、lease、技能 `only` 语义、MCP 细粒度注解。

---

## 1. 目标

1. **默认会话也由一张卡定义**：没有选模板的会话解析到「环境工具集」卡，能力（工具 / 自定义工具 / MCP / 技能 / 提示词 / 模型 / 思考）与普通 CARD 同一套字段。
2. **工具只有一个入口**：一份注册表（什么存在）、一个解析器（这次装配拿到什么）、一个 Catalog（页面看到什么）。设置页的会话级工具开关删除。
3. **装配可审计**：每次创建 / 重开 / 运行中降级，都留下可查的记录；"卡里写了但实际没生效"必须有原因。
4. **不引入第二份可编辑状态**：磁盘上的 CARD 仍是定义；session 里只存指纹与审计，不存可改的配置副本。

### 非目标

- 不把会话事实（cwd、workspace、readonly、worktree、MCP 可用性、codemode 策略、凭据租约）写进 CARD。
- 不做 spec 快照（重开按最新卡装载，只告警）。
- 不改技能库的全局组合语义；本轮 CARD 技能仍是"叠加"。
- 不做审计查询面板（先提示 + 文件）。

### 反目标

- 出现第二份"当前生效工具"配置。
- 页面显示与实际装配不一致却能长期共存。
- 静默丢弃：卡里写了未注册 / 未连接的工具，不留痕迹。
- 审计记录里出现工具参数或凭据。

---

## 2. 约束（仓库既有不变量）

- **唯一真相是磁盘**：`runtime/agents/<id>/CARD.md`；不建 `state.json`，不在内存里缓存"当前值"。
- **装载配置只有一条组装路径**（`server/session-config.ts`）；预览必须来自真实 dry-run，不能前端重拼。
- **`cred_list / cred_use` 是产品固定出口**：卡关不掉。
- **只读工作区不能拿到可写工具**；MCP 目前在只读工作区整块不接（`server/workspaces.ts:498`、`server/chat.ts` 的 MCP 开关）。
- **中文 UI / 文档**；状态全文件、可 `git diff`。

---

## 3. 现状（调查结论）

| 事实 | 位置 |
|---|---|
| 设置「模型与工具」是**会话级**修改，不是环境配置 | `server/index.ts:1267`、`web/src/lib/store.ts:2156` |
| 首条消息前没有 Chat：工具列表为空、开关 404 被 `.catch` 吞掉 | `store.ts:1817`、`store.ts:2156` |
| 模型 / 思考已有输入框菜单；「域」只是标签 | `Composer.tsx`、README「已知限制」 |
| 默认会话 = `PI_TOOLS` + 固定自定义工具 + `PI_MODEL`，不可持久配置 | `server/chat.ts:57`、`chat.ts:1398` |
| CARD / 预览 / 注册表 / 设置是四条装配路径 | `chat.ts:init`、`agents.ts:previewAgent`、`agents.ts:toolRegistry`、`index.ts:1267` |
| `agent-spec.ts` 已写好但**未接线**；`docs/agent-spec.md` 引用缺失 | `server/agent-spec.ts:11` |
| 预览传 `skillPaths: []`、`customTools: []`，与真会话不一致 | `agents.ts:515`、`agents.ts:245` |
| 自定义工具定义在 `Chat.init` 闭包里，注册表 / 预览看不到 | `chat.ts:2138` |
| `PINNED_TOOLS` 与 `PINNED_CUSTOM_TOOLS` 两份同值常量 | `agents.ts:31`、`agent-spec.ts:18` |
| 扩展注册的工具今天被 allowlist 静默滤掉（MCP 例外） | SDK `agent-session.js:1151` `_isAllowedTool` / `_allowlistFiltersMcp` |
| 设置 tab 被 smoke 断言（5 个 tab、`#tools`、`#model`） | `web/scripts/smoke.mjs:1559`、`:1680` |

工具来源共 **5 类**（内置基础 / 内置扩展 / SDK customTools / 第三方扩展 / MCP），决定生效的开关散在 8 处（`PI_TOOLS`、`CARD.tools`、`excludeTools`、两份固定出口、`WRITE_TOOLS`、codemode、MCP 开关、设置页）。

---

## 4. 方案对比

| 方案 | 说明 | 结论 |
|---|---|---|
| A. 环境 CARD | 保留 id/kind，文件不存在时由环境默认值合成；默认会话解析到它；不可 fork / 合并 | **采用** |
| B. 环境工具集 = 当前会话设置代理 | UI 一致，但语义与 CARD 冲突、无预览、首条消息前为空 | 否决 |
| C. 只读展示 + 保留设置 tab | 不解决"两个地方一套配置" | 否决 |

选择 A 的决定性理由：它同时把"默认会话走卡"和"工具入口唯一"变成同一个改动，且合成卡保证未配置时与现状逐字节等价。

---

## 5. 设计

### 5.1 环境卡

- **id / kind**：`environment`。`kind` 新增 `environment`，与 `base`、`main` 同属保留 id。
- **文件**：`runtime/agents/environment/CARD.md`。**不存在时由代码合成**：`tools = PI_TOOLS + DEFAULT_CUSTOM_TOOLS`，`model / thinking / prompt / skills 为空 = 继承环境`。首次保存才落盘。
- **校验豁免**：`normalizeForWrite` 对空 model / thinking **不得**补默认值（现在会补 `PROVIDER/MODEL`、`high`）；`check:agent-card` 对 `environment` 允许空 model。
- **不可 fork / 不可合并**：`forkAgent`、`mergeDiff`、`mergeApply`、`normalizeForWrite` 四处拒绝；`parent` 恒为 `null`。UI 隐藏两个按钮。
- **不可作为普通模板选择**：选择器仍是「默认（环境工具集）」= `agentTemplateId: null`；`kind === 'environment'` 从可选项里过滤。
- **会话绑定**：默认会话**不写** `agent-template` entry（保持"没有 entry = 默认卡"），模板会话行为不变。
- **agentId**：保持现状（`web-<clientId>`），不改成卡 id；避免动会话统计口径与历史归档的匹配。
- **domain**：默认会话的 domain 取卡上的 `domain`（空则 `general`）；旧客户端的 `body.domain` 继续接受，但不再作为唯一来源。

### 5.2 Tool Registry（什么存在）

新增 `server/tools.ts`（名字暂定），导出单一 `ToolSpec`：

```ts
type ToolKind = 'builtin' | 'sdk' | 'extension' | 'mcp';
interface ToolSpec {
  name: string;                    // MCP 用命名空间形式 mcp__<server>__*
  label?: string;
  description?: string;
  parameters?: unknown;
  promptSnippet?: string;
  promptGuidelines?: string[];
  kind: ToolKind;
  exposure?: 'direct' | 'model-only' | 'codemode' | 'deferred' | 'hidden';
  tags: ('write' | 'network' | 'credential' | 'meta')[];
  pinned?: boolean;                // cred_list / cred_use
  defaultOn?: boolean;             // 默认卡合成时的初始值
  source?: string;                 // 扩展路径 / MCP server
  namespace?: { name: string; description?: string };  // SDK 原生分组，展示用
  status: 'available' | 'not-connected' | 'unknown';
}
```

- **静态段**：内置基础工具、SDK 自定义工具（从 `Chat.init` 抽出：schema 为纯数据，`execute` 由 host 注入）、固定出口。可离线枚举，`check` 可跑。
- **发现段**：第三方扩展工具与 MCP。枚举方式：dry-run 会话**不传 allowlist**（今天传 `[...TOOLS, ...PINNED_TOOLS]`，扩展工具会被滤掉），读 `getAllTools()` 的 `name/sourceInfo/exposure`；MCP 在 dry-run 里不启用，按 `mcp.json` 的服务器与最近一次连接结果生成命名空间条目。
- **发现段生命周期（S5，已修）**：曾经发现段只存在内存里，靠打开 Agent 页刷新；服务重启后到首次打开页面前，扩展工具会被当成 `unknown` 丢掉。现在：
  1. 落盘 `runtime/tools-cache.json`（原子写，带 `agentDir` / `at` / 版本），启动即加载；
  2. 启动后后台刷新一次（不阻塞 `listen`）；Agent 页的刷新降级为“强制更新鲜”，不再是唯一触发；
  3. 建会话时若发现段从未加载过（无缓存）→ 同步发现一次 + 超时兜底；已有缓存则直接用（过期只影响“新鲜度”标记，不影响正确性）；
  4. 发现失败/未加载时，`unknown` 的原因要区分 `discovery-unavailable` 并写审计，不能静默。
  验收：重启后不打开任何页面，直接建一个选中扩展工具的会话，工具必须生效；模型/凭据不可用时退回缓存并告警。
- **缓存**：registry 缓存（现状 60s）保留；`status` 标出 `not-connected` 而不是"不存在"。dry-run 枚举要加超时保护：扩展加载慢或抛错时退化为静态段 + `unknown` 状态，不能让 Agent 页挂住。
- **`knownTools` 来源改为 registry**，`PI_TOOLS` 降级为合成默认卡的种子值。

### 5.3 Resolver（这次装配拿到什么）

纯函数，输入 `spec × facts × registry`，输出 `{ declared, exclude, customTools, report }`。顺序固定，只写一次：

```
1. 起点：卡片 tools；空/缺省 = 默认集
2. 加回固定出口（cred_list / cred_use），永不参与排除
3. 减 spec.excludeTools（交给 SDK 的 excludeTools matcher，支持 mcp__github__*）
4. 按 facts 过滤：readonly 用 tags（不再硬编码 WRITE_TOOLS）；MCP 在只读工作区不接
5. deferred：不可启用 → 静态已知的名字进 excludeTools（脚本可调用，只移出 active 是假的）
6. codemode 依赖：范围内存在 exposure=codemode 的工具（MCP / 扩展）→ `codemode` 必须进 allowlist；
   会话策略 off 在建会话时被拒绝（见 5.5.1）
7. 未知 / 未连接名字 → report.omitted，不抛错（建会话时继续跑并告警）
```

- 输出直接映射 `createAgentSession({ tools, excludeTools, customTools })`；SDK 原生支持 glob 与 `excludeTools`，不再手工做名字减法。
- **`setActiveTools` 关不掉 `exposure: codemode | deferred` 的工具**：`_getCallableTools()` 始终包含它们。真正的“禁用”只有两种：不注册（allowlist / excludeTools）或 `exposure: hidden`。resolver 的“关掉”必须落成 excludeTools，否则只关上了一个看不见的开关。
- `tags` 是只读判定的唯一依据；来源未知标签的扩展工具按「未知能力」处理：只读工作区默认不装，并在 Catalog 标注原因。
- `report` 是预览 warnings、审计落盘、漂移对比的同一份对象；被强制调整的项进 `adjusted`（如 `codemode: off → auto`）。

### 5.4 Catalog 与 Agent 页

- 一个出口：`GET /api/tools`（或并入 `/api/agents` 的 tools 段），返回 `ToolSpec[]` + `pinnedTools` + MCP 服务器状态。
- Agent 页工具区按来源分组（内置 / SDK / 扩展 / MCP / 固定出口），每项显示：状态（可用 / 未连接 / 未发现）、token 成本、勾选态；"未勾选"只是没配，不是不可用。
- MCP 以**服务器**为一条：`mcp__<server>__*` + 连接状态 + 工具数 + 默认 exposure；卡里用独立字段（如 `mcp: [github]`）表达，内部翻译成 glob，不手写 `mcp__*`。
- **`deferred`**：展示但不可启用，开关 disabled，hover 说明“需要 tool_search，本版本未加载”；同时在 resolver 里排除（见 5.3）。MCP 侧在平台配置里直接拒绝 `deferred`（连接前无法按工具排除）；这条展示规则主要面向声明了 deferred 的扩展工具。
- **分组只在前端**：组来源优先用 SDK 的 `namespace`（扩展与 MCP 原生支持），内置家族（`cred_*`、`web_*`、`report_files`）用一张纯展示表；不进 CARD、不进 resolver、不进合并 diff。
  - 组勾选 = 把**当前全部成员**写进卡（快照）；成员增减不自动跟。
  - 部分选中 → 半选态；单个工具行始终可单开关。
  - `cred_*` 组 = 固定出口常开，组开关 disabled 并写明原因。
  - `check:web` 断言：组成员都在 registry、非固定工具最多归一组、未归组的落“其他”。
- Catalog 同时返回每个 agent 的 `requiresCodemode`（由 resolver 推导，不存卡）。
- 预览：未连接的 MCP 明示"未计入 token"，不编造数量。

### 5.5 会话创建 / 打开路径统一

- `POST /api/chat`：`agentId` 为空 → 解析默认卡（磁盘或合成）；有值 → `cardById`；然后**永远**把卡交给 `Chat.create`。
- `Chat.init`：装载入参由 `resolveAgentSpec(card) × ctx × facts` 产出（`specLoaderOptions` / `specSessionInputs`），删除 `card?.tools?.length` 等分支；`customTools` 从 registry 取实际定义对象。
- 打开已有会话：读 `agent-template`；无 → 默认卡（合成）；有 → 当前磁盘卡 + 漂移对比（见 5.6）。
- `readonly` 变化仍走 `refreshChatTools()`，但重算结果要进 report。

#### 5.5.1 codemode 依赖（不进 spec）

- **不改 spec、不加卡字段**：codemode 模式仍是会话事实（首条消息前在输入框选，落 `codemode-mode` custom entry）。
- **推导**：resolver 发现范围内有 `exposure: codemode` 的工具（选中的 MCP 服务器按 `mcp.json` 的 `exposure` / `toolExposure` 判定；扩展工具按 registry）→ `requiresCodemode = true`。
- **建会话时**：`requiresCodemode` 为真则 `off` 不可用，只能 `auto` / `on`；composer 的 off 选项 disabled + hover 说明“MCP 只能通过脚本调用”；若当前是 off → 自动切到 auto 并提示。
- **服务端不信任 UI**：`POST /api/chat` 收到 `off` 且需要 codemode → 强制 `auto`，在 report 里记 `adjusted: [{ name: 'codemode', from: 'off', to: 'auto', reason: 'mcp' }]`，并写审计。
- **allowlist 不变式**：需要 codemode 时，`codemode` 必须在 allowlist 里；卡片漏写就由 resolver 补并记 `added`，否则会出现“auto 但没有 codemode 工具”的空档。
- **重开**：沿用 session 里已记录的策略（会话事实不因卡变化而改）；若记录是 off 而当前卡需要 codemode → 工具仍注册但不可达，审计记 `blocked: codemode-off`，UI 提示冲突，不静默改成 auto。

### 5.6 Assembly Report 与审计

三个时刻，记录形状一致：

1. **create / reopen**：declared → effective（declared / active / callable 三层）→ omitted + 原因（`unknown` / `not-connected` / `excluded` / `blocked` / `sdk-filtered`）。
2. **reconcile**：MCP 在 `session_start` 异步注册，`init` 返回时名字还未知；在 `bindExtensions` / `mcp_servers_change` 之后再比一次并追加记录。
3. **runtime**：只记异常（未知工具、调用失败、MCP 断连、扩展报错），不记成功调用（已有 callStats）。只记名字、状态、耗时、错误消息；**不记参数**。

记录形状（讨论稿）：

```json
{
  "at": 0, "phase": "create|reopen|reconcile|runtime",
  "sessionId": "…", "chatId": "…", "cardId": "environment|…", "specHash": "…",
  "declared": ["read", "web_search", "mcp__github__*"],
  "effective": { "declared": [], "active": [], "callable": [] },
  "omitted": [{ "name": "mcp__github__*", "reason": "not-connected" }],
  "mcp": [{ "server": "github", "status": "error", "tools": 0, "exposure": "codemode" }],
  "drift": { "from": "…", "to": "…", "fields": ["tools"] },
  "warnings": []
}
```

- **存储两层**：全局 append-only `runtime/tool-audit.jsonl`（照 `credential-audit.jsonl` 的先例，按大小轮转、串行写）；会话内一条紧凑 assembly 记录作为 custom entry（`agent-assembly`，不进上下文，fork 继承）。
- **指纹**：`specHash` 只覆盖 resolve 后的 spec（tools / customTools / excludeTools / skills / prompt / model / thinking / extensions / sections），加上技能内容 sha；不含 description、appliesTo、status、会话事实。
- **漂移**：打开时 `specHash` 不等 → 记录 `drift.fields`，UI 一条可折叠提示："创建时与当前 CARD 不同，已按当前 CARD 装载"。不提供"恢复"（没有快照）。
- **脱敏**：不写参数；错误消息截断；凭据相关不落审计（已有 credential audit）。

### 5.7 技能语义（本轮）

- 保持**叠加**：CARD `skills` = 额外注入全文；技能库组合仍是全局来源。
- UI 文案从"启用/禁用"改为"钉住 / 额外注入"，避免"取消勾选 = 摘掉"的误解。
- `only`（按卡限制技能集合）作为后续独立改动，需先决定 loader 过滤与预览口径。
- **已修（S3）**：预览不再传 `skillPaths: []`，与真会话共用同一份技能库组合；缓存键纳入组合路径与信任状态。
- 已知问题登记、本轮不顺手修：`blocksForPinned` 不查 trust（`blocked` 也能注入）。

### 5.8 设置页移除与清理

- **已删（S4a）**：`SettingsDialog` 的 `runtime` tab（5 → 4 个 tab）及 `#model` / `#thinking` / `#domain` / `#tools` 面板；模型与思考继续走输入框菜单。
- **已删（S4a）**：`/api/session/settings` 的 `tools` 分支与 `Chat.setTools`；`setModel` / `setThinking` 保留（输入框仍用）。
- 前端清理 `toggleTool`、`toolCatalog`、`pinnedTools`、`setDomain`（及 `#settings-tab-runtime` 相关样式/断言）。
- 「域」不再有 UI；客户端 `domain` 字段保留兼容，服务端以卡为准。
- codemode 模式**不进**卡：继续由 composer 选择并写 `codemode-mode` entry；Agent 页只展示依赖（5.5.1）。

### 5.9 SSE（保持不变）

- `/api/events` 只认订阅键；`wire(chat)` 把事件 fanout 到 `chat.id`（clientId）与 `chat.sessionId`。
- 必须守住：`chat.id` 仍是 clientId；`wire()` 每实例一次；`/api/chat` 先建 Chat 再 202 返回 `{sessionId, agentId}`；错误 4xx/5xx + `{error}`。
- 审计提示走 `stats` 字段或新增的 SSE 事件，不走 `notice`（`notice` 目前未接入 `wire`，前端也未监听）。

---

## 6. 数据与文件

| 件 | 变化 |
|---|---|
| `runtime/agents/environment/CARD.md` | 新增（首次保存在页面操作时创建；也可手工放置） |
| `runtime/tool-audit.jsonl` | 新增，append-only + 轮转 |
| session custom entries | 新增 `agent-assembly`（指纹 + 紧凑报告）；`agent-template` 语义不变 |
| `server/tools.ts` | 新增：registry + resolver + report |
| `server/agent-spec.ts` | 接线；补 `systemPromptOverride` 透传（`SessionLoaderOptions` 目前缺） |
| `docs/agent-spec.md` | 要么补写（代码引用了它但文件不存在），要么删掉 `agent-spec.ts` 里的引用，改指本文 |
| `server/chat.ts` | 自定义工具定义外移；`init` 用 spec 入参；未知工具不再静默 |
| `server/agents.ts` | registry/preview 用同一 registry；env 卡校验与 fork/merge 拒绝 |
| `server/index.ts` | 默认卡解析；删除 session settings 的 tools 分支 |
| `web/src/components/AgentsView.tsx` | 环境卡入口、来源分组、状态与 token、隐藏 fork/merge |
| `web/src/components/MessageList.tsx` | 空态：选中需要 codemode 的 agent 时禁用 off、联动切 auto |
| `server/mcp.ts` | 配置校验拒绝 `deferred`（本轮口径，见 5.4） |
| `web/src/components/SettingsDialog.tsx` | 删除 runtime tab |
| `web/src/lib/store.ts` | 删除工具开关相关状态与动作 |
| `web/scripts/smoke.mjs` | 4 个 tab；新增环境卡断言 |
| `scripts/check-agent-card.mjs` | kind 白名单 + knownTools 来自 registry + env 卡 model 豁免 |
| `scripts/check-agent-spec.mjs` | 对照组从 `previewAgent` 换成真装配 |
| `scripts/check-tools.mjs`（新） | registry / resolver / report 断言 |
| `docs/agent-templates.md`、`docs/app-shell.md`、`README.md` | 同步（"没选模板 = 老行为"、5 个 tab、已知限制） |

---

## 7. 验收

1. `check:agent-card`：每个卡里的名字都能在 registry 或 MCP 命名空间解释；env 卡允许空 model。
2. `check:agent-spec`：spec 装配 == **真会话装配**（不再只对 preview）。
3. `check:tools`：registry 静态段完整；resolver 顺序固定；report 对未知 / 未连接 / 只读 / exclude 各有正确原因；固定出口永远在。
4. 逐字节等价：未创建 env 卡文件时，默认会话的 system prompt 与工具名与今天完全一致（合成卡 == 现状）。
5. `check:web`：tsc + build + smoke（4 tab、环境卡可见且无 fork/merge、设置页无工具开关、分组与半选态、deferred disabled）。
6. codemode 依赖：选中 codemode-exposure 的 MCP 服务器 → off 不可用；绕过 UI 直接调 `POST /api/chat { codemode: 'off' }` → 实际 auto + 审计有 `adjusted`；把 codemode 切 off 时联动取消/警告依赖服务器。
7. 手工：建一个默认会话 → 在 Agent 页关掉 `web_search` → 新会话里工具确实消失；重开旧会话 → 出现漂移提示；断掉一个 MCP server → 审计里有 `not-connected`。
8. 固定出口：`cred_*` 组无法关闭，组开关 disabled；单行永远是“固定”。

---

## 8. 迁移与回滚

- **迁移**：无。没有 env 卡的部署用合成卡，行为不变；旧会话没有 `agent-template` → 默认卡。
- **回滚**：按步骤（见 §9）回退；每一步都保持 `check` 全绿。spec 接线的回滚是改回旧装配入口，不删文件。
- **风险最高的两步**：自定义工具外移（cred 审批链路）与 allowlist 语义变化（扩展工具从"被滤掉"变成"可枚举"）。两者都要先加检查、再加行为。

---

## 9. 实施顺序（每步全绿再下一步）

> 进度（2026-11-10）：**S1 ✅、S2 ✅、S3 ✅、S4a ✅、S4b ✅、S5 ✅**。
> S1：`server/tool-types.ts`、`server/custom-tools.ts`、`server/tools.ts`（静态段）、`scripts/check-tools.mjs`。
> S2：发现段（不带 allowlist 的 dry-run）+ resolver + `excludeTools` + 未知名字告警；预览改用同一份自定义工具；`scripts/check-assembly.mjs` 用真会话钉住默认集 / 卡片子集 / exclude。
> S3：`Chat.init` 与预览都改走 `resolveAgentSpec / specLoaderOptions`；预览带上技能库组合（不再传 `skillPaths: []`），缓存键纳入组合与信任状态；思考级别从 spec 读。
> S4a：环境卡（合成 / 保存 / 禁 fork-merge）、默认会话与重开接入（不写 `agent-template` entry）、Agent 页环境入口、删除设置「模型与工具」tab 与 `/api/session/settings` 的 tools 分支。
> S4b：Catalog 字段（kind / exposure / tags / status / namespace）、前端分组与组勾选、deferred 展示但禁用、MCP 命名空间 + 卡 `mcp` 字段、codemode 联动（前端禁用 off + 服务端强制）、specHash 漂移提示、`runtime/tool-audit.jsonl`。顺带修掉「重开已有会话不套卡的工具集」的旧 bug（`options.card` → `chat.card`）。
> 补强（同日）：`check:assembly` 现在把**真会话的 system prompt**与 spec 装配逐字节对比（检查进程里关掉 MCP，避免 servers 段随异步连接抖动）；MCP 的 `toolExposure` 单工具覆盖成 `codemode` 也会计入 `requiresCodemode`，不再允许「服务器 direct + 某工具 codemode」时误选 off。
> S5：发现段落盘 `runtime/tools-cache.json`（原子写、按 agentDir 校验）；启动后台刷新且不阻塞 listen；建会话时若从没发现过则同步发现一次（3s 兜底），之后用缓存；MCP 命名空间每次现读 mcp.json；未知名字在静态段下审计记为 `discovery-unavailable`。验收：新进程不打开页面直接建"选扩展工具"的会话，工具生效。

1. **S1 Registry**：`server/tools.ts` + 自定义工具定义外移 + `check:tools`。不改运行时行为。
2. **S2 Resolver 接线**：`tools / customTools / excludeTools` 走 resolver；`check:agent-spec` 对照组换成真装配；未知名字出告警。
3. **S3 其余 spec 字段**：prompt / model / thinking / skills；预览与真会话共用同一份 ctx（修 `skillPaths: []`）。
4. **S4 环境卡 + 设置收口**：环境卡（合成 / 保存 / 禁止 fork-merge）、默认会话接入、删设置 tab 与 session settings、Catalog、漂移 + 审计。
5. **S5 发现段生命周期（P0）**：落盘缓存 + 启动后台刷新 + 建会话无缓存时同步发现；`unknown` 区分 `discovery-unavailable`（§5.2）。

---

## 10. 我替你做的决定（请在批准时扫一眼）

1. 第三方扩展工具：**可见、默认关闭、勾选即生效**；不做 manifest 权限层。未知能力标签在只读工作区默认不装并标注原因。
2. MCP：按服务器/命名空间管理；卡里用独立 `mcp` 字段；本轮只读工作区仍整块关闭 MCP。
3. 审计：只记异常；全局 `runtime/tool-audit.jsonl` + session 内紧凑 entry；不做查询面板。
4. 漂移告警：只提示，不阻止、不恢复；默认会话不写 `agent-template` entry。
5. 发现段刷新（S5 已实现）：页面打开只是“强制更新鲜”，不是唯一触发；落盘缓存 + 启动后台刷新 + 建会话无缓存时同步发现一次（3s 兜底）。
6. Catalog 显示扩展工具的 token 成本（勾选时就能看到代价）。
7. `knownTools` 从 `PI_TOOLS` 改为 registry；`PI_TOOLS` 只做默认卡种子。
8. `deferred`：展示、不可启用、hover 说明；本轮在平台 MCP 配置里直接拒绝 `deferred`（连接前无法按工具排除，拒绝比“展示却仍可被脚本调到”诚实）。
9. codemode 依赖：不进 spec，按 5.5.1 在选人时联动 + 服务端强制；重开沿用会话事实，冲突只告警不改写。
10. 工具分组：纯前端展示；来源 = SDK `namespace` + 内置家族展示表；组勾选写快照，不做“组引用”。

## 11. 未决

- MCP 的 `readOnlyHint` 将来能否替代"只读 = 整块关闭"（本轮不做）。
- 技能 `only` 语义（本轮不做，但 UI 文案要避免暗示）。
- 审计文件保留周期与轮转阈值（先沿用 credential audit 的经验值）。
- MCP 未连接时的预览 token 估算（可回放上次连接的工具数 / 估算值；当前只警告「未计入」）。
- `reconcile` 审计阶段（MCP 在 `session_start` 异步注册后复核）尚未落实现，目前只有 create / reopen / runtime。
- 审计查询面板（当前只有文件 + 漂移提示条）。
