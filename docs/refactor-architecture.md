# 装配 / 会话 / 中枢 一次性重构 · 目标架构

> 状态：**S0–S6 全部完成**（2026-11-20）。barrel 已删除，见 §11。
> 基线提交：`cf4cbd9`（文中行号会随代码漂移，符号名稳定）
> 读法：§2 是**重构前**现状快照；§3.2 已按当前 `AssemblyInput` 校正；当前代码入口见 §11。
> 关系：本文不动 `docs/hub-decisions.md` 的语义，只重新划它的**代码边界**；P0/P1/P2 已落地，本文的窗口是 **P3 之前**。

---

## 0. 一句话

边界按**变化轴**划，不按当前重复划：把「能力装配」「任务生命周期」「中枢通信」「会话运行时」四件事各自收进一个 seam，让 P3/P4/P5 与后续的「项目 / 多用户」只加东西、不改形状。

重构是否成立，用三条标准验收（比“只剩一个调用点”更能证明行为没走样）：

> 1. 加一个只用到**现有事实**的工具（如 `hub_accept`），只改 `capabilities.ts` 一条规则 + 工具定义，不改 `engine/session.ts` / `agents.ts`；
> 2. 加一个生命周期状态（如 `exhausted`），只改迁移表 + 该操作的提交效果，不改 `reportTask` 的提交点语义；
> 3. 加一条非模型决策通道，复用 `deliverDecision()`，不重写答案流程。

**新增事实**（如未来的 `projectId`）必须改事实提供方（Chat / preview 各一处）——这是必要成本，不算破边界；破边界的是“同一事实在三个地方各算一遍”。

---

## 1. 判据：未来哪些东西会各自独立变化

| 变化轴 | 未来条目 | 重构前实现位置 | 目标唯一入口 |
|---|---|---|---|
| 工具面增长 | P4 `hub_accept`；后续验证/转发类工具 | `hub-tools.ts` 定义 + `tools.ts` facts + `chat.ts` facts×2 + `agents.ts` preview | `capabilities.ts` 规则表 |
| 任务生命周期 | P3 `exhausted`；P4 `reported`/`closing`/late report/reject | `hub.ts` 状态 union、`assertTransition`、`reportTask`、sweep、reconcile | `hub/task-store.ts` 迁移表 + 显式操作的提交效果（**不是状态钩子**，见 §3.3） |
| 收尾流水线 | P4 freeze→verify→merge→remove→memory→archive | 不存在；直觉做法是继续往 `hub.ts` 塞 | `hub/closing.ts` step 注册表 |
| 隔离原语 | P4 merge、冲突→决策 | `worktrees.ts` 只有 create/remove | `isolation` 模块（create/merge/remove/status） |
| 记忆写入点 | P4 从 report 移到 accept；之后可能按项目分 | `hub.ts` 内联 + tool + HTTP + chat 注入 | `hub/memory.ts` + 生命周期钩子 |
| 决策投递通道 | P5 `POST /api/hub/decision` 非模型通道 | `chat.deliver` 与 hub 答案流程各一半 | `deliverDecision()` 单一出口 |
| 身份与路由 | 项目概念、多用户、`to: project:<id>` | 每个工具各自拼 host 字段、各自判 ACL | `Principal` / `Scope` + `hub/principal.ts` |
| 装配与预览 | 段、技能、MCP 继续长 | live 两遍 + preview 一遍 | `agent-assembly.ts` |
| UI/SSE 面 | P5 tabs、closing 进度、决策卡 | `emit('hub_task', any)` 字符串 + any | `hub/events.ts` 类型化事件 |

---

## 2. 现状证据（只列会影响边界判断的）

> **这一节是重构前快照**：行号与“现状”描述对应基线 `cf4cbd9`，保留作设计依据，不代表当前代码；当前实现见 §11 与 `server/agent-assembly.ts`。

### 2.1 有效工具集算了三遍，facts 手写三份

| 位置 | 作用 | 结果去向 |
|---|---|---|
| `chat.ts:2056` `resolveToolSelection` | init 第一遍 | 写回 `desiredTools`、决定 `codemode` 联动 |
| `chat.ts:2097` `applyToolFacts` | init 第二遍 | **只喂审计**，不生效 |
| `chat.ts:2149` → `chat.ts:1730` `allowedToolNames` | 真正生效 | 又跑一遍 selection + facts |
| `agents.ts:936/942` | 预览 | 与 live 无共享代码 |

`facts` 字面量在 `chat.ts:1741-1748` 与 `chat.ts:2098-2105` 各写一份，`agents.ts:945` 是第三份。

### 2.2 预览与 live 的输入差异（已在四类卡上可复现）

| 输入 | live | preview | 证据 |
|---|---|---|---|
| `knownTools` | 真实注册表 | `[]` | `agents.ts:977` |
| `readonly` | `readonlyWorkspace()` | 固定 `false` | `agents.ts:945` |
| `cardKind` | 卡的 kind | 未传 | `agents.ts:945` |
| `memoryAgentId` | `memoryAgentId()` | 未传 | `agents.ts:945` |
| 段表 | `specSections + worktreeSections` | 只有 `specSections` | `chat.ts:2035` vs `agents.ts:970` |
| mcp 开关 | `MCP_ENABLED && !readonly` | 未传 | `chat.ts:2050` |
| customTools host | 9 个字段 | 5 个字段 | `chat.ts:2127` vs `agents.ts:867` |
| 预览缓存键 | — | 缺 `mcp`/`excludeTools`/facts | `agents.ts:910-929` |

结论：`hub_memory`（domain 卡）与 `hub_ask/answer/forward`（orchestrator 卡）在预览里被摘掉，只读工作区预览失真。**预览页显示的“生效工具集”不等于真实会话的。**

### 2.3 三个 `createAgentSession` 站点

| 位置 | 性质 | 是否属于「装配」 | 目标做法 |
|---|---|---|---|
| `chat.ts:2143` | 真会话（live） | 是 | 迁入 `agent-assembly.ts` |
| `previewAgent`（`server/agents.ts`） | 预览（dry-run） | 是 | 同上；dry-run 用 `SessionManager.inMemory()` |
| `agents.ts:489` | 工具发现（故意不带 allowlist，枚举全部注册工具） | **不是**，是注册表枚举 | **不再建会话**：`loader.getExtensions()` + `createCustomTools()` + 静态段 + MCP 段 |

结论：`createAgentSession` 只留一个调用点（`agent-assembly.ts`）。发现段不需要会话——`createSessionLoader(...).reload()` 之后 `loader.getExtensions()` 直接返回 `LoadExtensionsResult`（`extensions[].tools` 是 `Map<string, RegisteredTool>`，`definition` 含 name/label/description/parameters/exposure/namespace），`createCustomTools()` 本身返回的就是工具定义数组。两者拼上 `staticToolSpecs()` 与 `mcpServerSpecs()` 就是注册表，而且**不需要模型、不需要凭据、可以离线跑**。

两个已知代价，必须在 S2 里用脚本盯住：

1. **SDK 内置工具的真值**：会话会列出 SDK 的 base tools，静态段只是手抄。删掉会话发现后，SDK 增删 base tool 会静默漂移 → 保留一个只在 CI/脚本里跑的探针（见下）。
2. **晚注册的工具**：MCP/扩展在 `tool_call` 里补注册的工具，加载期枚举看不到。今天的会话发现同样看不到，所以不算回退，但要在注释里写清。

探针：`scripts/check-tool-registry.mjs`（可与 `check-tools.mjs` 合并）用一次 `createAgentSession` 对比「会话看到的工具」与「发现段产出的工具」，**只允许出现在 `scripts/`，不属于 `server/`**。

### 2.4 依赖环

- `agents.ts:19` → `import { AGENT_DIR, getRuntime, TOOLS } from './chat.ts'`
- `chat.ts` → `agents.ts` 三处动态 import（`1596`、`1601`、`2014`）
- 同一批常量还被 `providers.ts:12`、`quota.ts:11`、`skill-market.ts:15` 和 3 个脚本 import：它们只想拿 `ModelRuntime`，却拉进整个 chat 依赖链。

### 2.5 类型缺口

`chat.ts:84-101` 的 `AgentCardSpec` 不含 `sections` / `sectionTexts` / `domain` / `maxActive`；`agents.ts:54-83` 的 `AgentCard` 才有。live 能生效是因为调用方在运行时塞了完整 `AgentCard`；任何按 `AgentCardSpec` 构造的调用方会**静默丢段**。

### 2.6 记忆跨四个文件

| 环节 | 位置 |
|---|---|
| 结构 / 归一化 / journal / MEMORY.md / digest | `hub.ts:1227-1454` |
| 自动写入 | `reportTask`（`hub.ts:1839-1852`） |
| 工具读写 | `hub-tools.ts:617-630` |
| 注入 | `chat.ts:1971-1985` |
| HTTP | `index.ts:634-668` |

`reportTask` 一个函数里串了六个副作用：写记忆 → 写 inbox → `transition` → `setHubLocked(false)` → `pumpSerialWorkspace` → `wakeSession`（`hub.ts:1826-1900`）。

### 2.7 会话恢复缺卡静默降级

`chat.ts:1596-1603`：`cardById` 返回 `undefined` 不告警，会话退回环境默认工具集，`hub_memory`、技能、段表全部消失。

### 2.8 两个待实测的分叉（不在主重构里赌）

1. **`selection.excludeTools` 是死输出**：`tools.ts:209-214` 写入，全仓无人读；`chat.ts:2150` 只传卡里的 exclude。SDK 是否因此仍能激活未选中的 MCP 服务器工具，**需真实 MCP 环境实测**。
2. **mcp 开关算两次**：loader 用 `MCP_ENABLED && !readonly`（`chat.ts:2050`），facts 用 `MCP_ENABLED`（`chat.ts:1744`、`2102`）。只读工作区下 allowlist 可能保留实际未注册的 MCP 工具名。合并为单一 facts 构造器后自然消除。

---

## 3. 目标架构

```
L0  facts（纯叶子：无副作用、可离线检查）
    model-runtime.ts     getRuntime / listModels
    agent-defaults.ts    AGENT_DIR / TOOLS / PROVIDER / MODEL_ID / PINNED
    agent-types.ts       AgentCard / AgentCardSpec(Partial) / Principal / Scope
    agent-cards.ts       CARD 的读/写/发现（cardById、environmentCard、listCards）——不含预览与工具发现
    tool-types.ts        （已有）ToolMeta / ToolSpec / ToolTag
    paths.ts             RUNTIME_DIR / SESSION_DIR / AGENTS_DIR / HUB_DIR 的唯一计算点

L1  capability（“谁能拿到什么”的唯一 seam）
    capabilities.ts      声明式激活规则：{ tool, requires(facts) → ok | reason }
    agent-assembly.ts    collect → resolve → create（live / dry-run 同一路径）
    tool-discovery.ts    注册表发现：loader.getExtensions() + createCustomTools() + 静态段 + MCP 段（不建会话）

L2  session 面（server/chat/）
    chat.ts              生命周期、事件转发、prompt/steer/followUp、工具热刷新
    history.ts           historyFromEntries / pageHistory / trajectory / step context
    payload.ts           请求快照、调用统计、payload ring
    session-meta.ts      agent-template / hub-task / codemode / assembly hash 的持久化
    injection.ts         before_agent_start 三个钩子：引用 / 记忆 / inbox
    bridge.ts            wake / deliver / 节流 / 队列（hub 只认 HubChat 形状）

L3  hub 面（server/hub/）
    task-store.ts        Task、加载/保存、迁移表、active 判定
    lifecycle.ts         提交点执行器：beforeCommit / commit / afterCommit（见 §3.3）
    closing.ts           ClosingStep 注册表（本文只定接口，不实现步骤）
    inbox.ts             InboxEntry v2、append/upsert/peek/drain/render
    memory.ts            MemoryEntry、journal、MEMORY.md、digest/brief
    decisions.ts         现有 hub-decisions.ts 迁入
    principal.ts         Principal/Scope → 路由与 ACL；deliverDecision()
    spawn.ts serial.ts   派活与共享工作区串行
    events.ts            hub_task / hub_message / hub_decision / hub_closing 类型联合

L4  接口
    index.ts             只做 HTTP / SSE 适配
    tools/*              hub-tools、memory-tool 等只做「参数 → 领域调用」翻译
```

### 3.1 七条硬规则（用 `check-architecture.mjs` 钉死）

1. L0 不许 import L1–L4。
2. `hub/*` 不许 import `chat/*`、`agents/*`；只能依赖 `HubChat` / `HubDeps` 形状。
3. `chat/*` 不许 import `agents/*`（预览/发现层）；卡片读取只允许走 `agent-cards.ts`，类型来自 `agent-types.ts`。
4. `createAgentSession` 在 `server/` 里只允许出现在 `agent-assembly.ts`；`scripts/` 允许一个对比探针（工具注册表真值），且只能是脚本。
5. `applyToolFacts` / 事实规则只允许 `capabilities.ts` 定义一次；任何 `facts` 字面量只允许 `chat` 里的 `chatToolFacts()` 构造一次。
6. 路径只允许 `paths.ts` 计算：其他模块不得出现 `import.meta.dirname` + `..`（现有 8 处都要收编，否则移目录就会把 `runtime/` 指到 `server/runtime`）。
7. `chat/*` 不许 import `hub/*`（S7-3 后成立）：归属走 `setSessionClaim`，收件箱/记忆走 `setTurnContextProvider` 等钩子，唯一接线处是 `server/engine/wire.ts`。

### 3.2 接口草案

```ts
// capabilities.ts
/** `null` = 这个调用方不知道（preview 未选工作区），不是 false。 */
type Fact<T> = T | null;
interface CapabilityFacts {
  readonly: Fact<boolean>;
  codemode: 'auto' | 'on' | 'off';
  mcpEnabled: Fact<boolean>;
  taskId?: string;
  cardKind?: string;
  memoryAgentId?: string;
}
/**
 * grant  = 事实满足就“授予”，即使 CARD 没选（hub_report / hub_memory 就是这样）；
 * filter = 只在已选范围内“过滤”（readonly / mcp / codemode-off）。
type CapabilityRule =
  | { mode: 'grant'; tool: string; when(facts: CapabilityFacts): boolean; reason: OmittedReason }
  | { mode: 'filter'; tool: string; drop(facts: CapabilityFacts): boolean; reason: OmittedReason };

interface CapabilityResult {
  tools: string[];
  omitted: OmittedTool[];
  /** 因事实未知而“按假设”的条目：UI 分开显示，不当作已确认。 */
  assumed: OmittedTool[];
  requiresCodemode: boolean;
}

// 执行顺序（与现有 applyToolFacts 等价，不得调换）：
// selection（显式选择 → 显式排除 → pinned）
//   → grant（task / memory）
//   → filter（readonly → mcp-off → codemode-off）
//   → requiresCodemode
```

```ts
// agent-assembly.ts（实际接口，以代码为准；没有 mode 字段）
interface AssemblyInput {
  card?: AgentCardSpec;
  agentId: string;
  domain?: string;
  cwd: string;
  agentDir: string;
  modelRuntime; model;
  registry: ToolSpec[];
  desiredTools: string[];
  excludeTools?: string[];
  sectionTable?: Record<string, string>;
  skillEntries: { name: string; trust?: string; treeHash?: string; inPrompt?: boolean }[];
  skillPaths: string[];
  extraFactories?: any[];
  codemode: 'auto' | 'on' | 'off';
  facts: CapabilityFacts;
  mcpEnabled: boolean;
  customToolsHost: CustomToolHost;
  sessionManager;
}
interface AssemblyResult {
  input; spec; sectionTable; capability; specHash;
  session;
}
```

`dry-run` 与 `live` 共用 `resolveAssembly` / `createAssemblySession`；调用方差异是 `sessionManager`、`customToolsHost`、`extraFactories`（是否挂监听器）。预览没有工作区上下文，`cwd` 固定用服务端默认值（`process.cwd()`，有意为之），并显式 `mcpEnabled: false`、未知 facts（`readonly: null` / `mcpEnabled: null`）。

**facts 归属**：实际接口里 `facts` 由调用方直接求值后传入；`Session.init` 在热刷新时重算，`previewAgent` 在未选工作区时用 `null`。共享模块只负责**派生**，不负责**求值**。新增事实改两个 provider，不改装配层。

### 3.3 提交点：`onEnter` 不能承接 `reportTask` 的副作用

现状（`hub.ts:1826-1900`）的顺序是故意的：

```
校验 → 写 memory → 写 inbox → transition(终态) → 解锁 → emit → pump → wake
```

如果搬到 `onEnter('done')`，inbox 写失败时任务**已经是终态**，重试被 `E_TERMINAL` 拒绝，父会话永远收不到报告；而 `failed` 还可能来自 sweep（不是 worker 报告），不能只看目标状态就写岗位记忆。

所以拆分口径是“**操作 + 两阶段效果**”，不是“状态钩子”：

| 阶段 | 内容 | 失败时 |
|---|---|---|
| `beforeCommit` | 写 memory（仅 worker report；按 taskId+outcome 幂等）、写 inbox（按 message id 幂等） | 抛出，**不** transition，worker 可重试 |
| `commit` | `transition(status, patch)` | 抛出，内存与 inbox 已写，重试幂等 |
| `afterCommit` | `setHubLocked(false)`、`emit`、`pumpSerialWorkspace`、`wakeSession` | 只记日志，不阻塞返回 |

`reportTask` 保留为显式操作（P4 再加 `acceptTask` / `rejectTask`），共享的只是这三阶段的**执行器**。

验收（必测）：注入 inbox 写失败 → 状态未提交 → 重试成功且 memory 不重复；sweep 超时不得写岗位记忆。

---

---

## 4. 迁移策略

1. **barrel 过渡（已结束）**：迁移期 `server/hub.ts` 曾是 re-export barrel，让 `index.ts`、`hub-tools.ts` 与 `check-*.mjs` 一行不改地切到新模块；迁移完成后 **barrel 已删除**，调用方直接 import 窄模块（`server/hub/*.ts`）。
2. **纯搬家提交**：每个切片先「移动 + 改 import」，不夹带行为修改；行为修改单独提交。
3. **行为不变量**：S1–S5 期间，P0–P2 的回归场景（R1–R6）必须全绿；`fix` 类改动只允许出现在 S6。
4. **一次架构、分批验证**：分支上按顺序提交，合并时按切片 review；不对生产开 feature flag（因为不改行为）。

### 4.1 行为不变量（重构不能动的）

| 不变量 | 具体要求 | 怎么验 |
|---|---|---|
| 磁盘格式 | `runtime/hub/tasks/*.json`、`runtime/hub/inbox/*.jsonl`（v2）、`runtime/hub/decisions/*.json`、`agents/<id>/memory/{MEMORY.md,journal.jsonl}`（v1）的目录名、文件名、字段一律不变；不写迁移、不双写 | 用现有 `runtime/` 副本跑一遍，文件逐字节对比（除时间戳） |
| 环境变量 | `PI_RUNTIME_DIR` / `PI_SESSION_DIR` / `PI_AGENT_DIR` / `PI_AGENTS_DIR` / `PI_HUB_DIR` / `PI_TOOLS` / `PI_MCP` 的名字与语义不变 | `check-architecture` 扫 env 名白名单 |
| 路径计算 | **只有 `paths.ts` 可以用 `import.meta.dirname` + `..`**；其余模块一律从 `paths.ts` 取 | 硬规则 6 |
| 副作用顺序 | `reportTask` 六步、`before_agent_start` 三钩子、`thinking → bindExtensions → subscribe` 顺序不变 | golden 断言 + `check:hub` |
| 模块级单例 | `hubDeps`、任务 index、`journalQueue`、serial gate、`specCache`、`runtimePromise`、wake timer 各自只能存在一份 | grep + 同一进程重复读写断言 |
| 源扫描检查 | `check-skills.mjs` 按文件扫描 `server/chat.ts` 的字符串（`loadSkillComposition(this.card?.skills)` 等）；搬家后必须改成符号级断言，不得改路径让它假绿 | S2/S5 同步改脚本，review 里单独看 |

### 4.2 行为冻结基线（S0 必做）

在动第一行代码之前，用当前实现录一份 golden，之后每个切片都与它 diff：

```
固定六张卡 × 一次装配：
  environment / domain / orchestrator / readonly-workspace / task / preview
记录：
  activeTools[]、systemPrompt sha256、section 名列表、omitted[{name,reason}]、specHash、
  preview.activeTools[]、preview.system sha256
```

- live 的六项必须**逐项相等**；不相等就是行为变了，必须解释。
- preview 在 S2 会**故意**变（修分叉），所以 golden 里给 preview 单独一份 `expected-diff`，人工 review 后更新，不能默默覆盖。
- 不需要凭据/模型调用（只装配），所以**没有「跳过」这条路**（2026-12：旧 `catch → skipped` 已删，模型名写错按 `failed` 报）。
- 已实现：`scripts/check-refactor-golden.mjs`（`--record` / `--self-check`），固定 `/tmp/pi-golden/workspace` 以消除路径差异，并在录制前先验证两次装配结果一致。

**grant / filter 对偶用例已经录进 golden**（评审要求）：

- `task`：卡里**没有**选 `hub_report`，但有 `taskId` → 工具被**授予**（11 个工具）；
- `orchestrator`：卡里**选了** `hub_report` / `hub_say`，但没有 taskId → 工具被**过滤**（`omitted` 各一条）。

### 4.3 S2 的预期变化清单（已落地，golden 已按新 preview 重录）

| 卡 / 场景 | 现在（preview） | S2 之后 |
|---|---|---|
| domain 卡 | 无 `hub_memory` | 有（与 live 一致） |
| orchestrator 卡 | 无 `hub_ask/answer/forward` | 有 |
| 只读工作区 | 写工具照常显示 | 被摘掉，并在 `assumed`/`omitted` 里注明 |
| worktree 会话 | 无 worktree 段 | 有（与 live 一致） |
| 预览缓存 | 改 `mcp`/`excludeTools` 不失效 | 失效并重算 |

live 侧在 S2 **不应有**任何变化；`mcpEnabled` 合一与 `excludeTools` 接线都推到 S6，各自带 expected-diff。

---

## 5. 切片

| 切片 | 内容 | 行为变化 | 验收 |
|---|---|---|---|
| ✅ S0 | 本文 + 架构规则检查 + 行为冻结 golden | 无 | `check:architecture` 7 条规则（R7 于 S7-3 补）；golden 5 个用例 |
| ✅ S1 | `paths`/`model-runtime`/`agent-defaults`/`agent-types`/`agent-cards`/`tool-discovery`；解 chat⇄agents 环 | 无 | golden 逐项相等；`check:hub*` 全绿 |
| ✅ S2 | `capabilities`（grant/filter/assumed）+ `agent-assembly`（resolve/create 两段）；预览与 live 同一路径；发现段改 loader 枚举 | preview 有 4 处预期变化（§4.3），live 不变 | golden live 相等；`check:assembly` 加“预览=真会话”断言；`check:agent-spec` 64 项全绿 |
| ✅ S3 | `hub/{util,memory,inbox,decisions,task-store,lifecycle,contracts,spawn,decisions-flow}.ts`；过渡期 `hub.ts` 曾是 88 行 barrel（2378 → 88），**后已删除** | 无 | `check:hub*` 全绿（50/50）+ golden 不变 |
| ✅ S4 | `hub/lifecycle.ts` 提交点（beforeCommit / commit / afterCommit），`reportTask` 已改用；故障注入用例进 `check:hub` | 无（副作用顺序保持） | inbox 写失败 → 状态不提交 → 重试成功且记忆不重复（`check:hub` 50 项） |
| ✅ S5 | `chat/{session-meta,history,payload,injection,bridge}.ts`；`chat.ts` 3263 → 2192 行；`deliver()` 仍在 Chat（碰 `awaitingDecision`，属会话状态） | 无 | `check:assembly` / `check:hub*` / 唤醒与节流回归；`check:history` 29 项 |
| ✅ S6 | 缺卡告警；`taskPrompt` → `hub/prompts.ts`；`mcpEnabled` 与只读合一；`excludeTools` 接线 + MCP 命名空间与 SDK 清洗对齐（`host-exec` → `host_exec`） | 只读 + MCP allowlist 更准；带 `-` 的服务器从“勾了装不上”变成可用 | `check:tools` 新用例；真机：不勾 → 注册 0 个，勾选 → 注册 6 个（§4.5） |

依赖：S1 → S2；S2 与 S3 可并行；S3 → S4；S5 依赖 S2（装配）与 S3（hub 接口）；S4/S5/S6 不要同时改 `reportTask`。

---

## 6. 架构验收：未来条目改哪里

| 未来条目 | 今天 | 重构后 | 备注 |
|---|---|---|---|
| 加 `hub_accept` | `hub-tools.ts`（定义/meta/执行）+ `tools.ts` facts + CARD；预览默认漏 | `hub-tools.ts` + `capabilities.ts` 一条规则 + CARD；预览自动一致 | 预览漏不是假设：`memoryAgentId` / `cardKind` 已发生 |
| 加 `exhausted` 状态 | 状态 union、`assertTransition`、sweep、`taskView`、UI 类型、文档 | 迁移表 + `onEnter` 一条 | **前置**：先定“谁提供 turn 事件 / 谁持有 `activeMs` / 谁判定预算”（P3），否则表只能管“进入后做什么”，管不了“何时进入” |
| 记忆写入移到 accept | `reportTask` 内联 + accept（新）+ 迁移兼容 | `lifecycle.ts` 的 beforeCommit 换一个调用点 | P4-5 |
| 加收尾步骤 | 往 `hub.ts` 加一段 | `closing.ts` 注册一个 `ClosingStep` | P4-3 |
| 加 `POST /api/hub/decision` | 答案流程要重写一遍 | `principal.deliverDecision()` 复用 | P5-3 |
| 加 `project` 维度 | 每个工具 host / ACL / 路由 | `Scope` 加字段 + `principal.ts` 一处 | 未来 |
| 多用户 | 身份散在 host 字段 | `Principal` 已是参数，只加认证适配 | 未来 |

反向验收：**若重构后上述任一条仍要改 `engine/session.ts` 或 `agents.ts`，说明边界划错了。**

---

## 7. 明确不做、也没有占位文件的 seam

早期草案打算「先只定类型」，实测下来这些类型在没有真实调用方之前只会腐烂：
`closing.ts` / `principal.ts` / `events.ts` / `serial.ts` 和 `Scope` 类型**都没有落地**，
`server/` 里也没有它们。等 P4/P5 真的需要时再开，届时按 §3 的变化轴放置。

| seam | 今天的做法 | 什么时候再开 |
|---|---|---|
| 收尾流水线 | 不存在；`reportTask` 里串行 | P4 做 freeze→verify→merge 时 |
| 身份与路由 | 单用户；`to: parent \| user \| session:<id>` 已够用 | 引入项目/多用户时 |
| 事件类型 | `emit(event, payload)` 三个字符串 + `unknown` | P5 前端要 tabs/进度时 |
| 串行闸门 | `spawn.ts` 里的 `workspaceGates` | 出现第二种串行需求时 |
| 项目维度 | 无 | 明确要做项目时 |

## 8. 不做

- 不重写 `hub-decisions.ts` 的状态机与 schema（P2 刚落地，行为已验证）。
- 不改 inbox v2 语义、不改唤醒参数（前导节流 2min / 30 per hour / 5 per task 已定稿）。
- 不做「目录快照隔离」、不做自动 `git init`、不做 `--force` merge。
- 不为多用户提前写认证/权限模型；只保证 `Principal` 是显式参数。
- 不做通用 DI 容器、事件总线、插件系统。

---

### 4.3b P3–P5 的预期行为变化（2026-11-21 重录）

P3/P4/P5 是**产品变化**，不是重构漂移。golden 从 live 侧报了三处差异，逐条核对后重录：

| 差异 | 原因 | 结论 |
|---|---|---|
| `orchestrator.tools` 多 `hub_accept` | P4-2 新增验收工具，CARD 里也加了 | 有意 |
| `orchestrator.systemSha` | 主脑 CARD 补了三条验收/冲突职责（`hub_accept` 的判据、note 怎么写、冲突不自己动手） | 有意 |
| `task.systemSha` | `hub_report` 文案从「写的是记忆」改成「是交卷，不是完成；reject 会带反馈回到 running」 | 有意 |

重录流程按 ADR 0003：先人工比对 system prompt 逐行差异（只多出上面那几条），
再 `--record`，然后 `--self-check` 确认两次装配一致。

### 4.4 已知基线问题（不是本次重构引入）

| 检查 | 现象 | 归属 |
|---|---|---|
| `check-tools` | ~~环境卡 model/thinking 断言失败~~ → 已修：检查改用临时 `PI_RUNTIME_DIR`，不再读宿主机 runtime | S6 已修 |
| `check-workspace-tools` | ~~`chat.setTools is not a function`~~ → 已修：该 API 在 3acaf32 随「设置里的 session tools」一起删除；脚本删掉两步死测试（8/8），并补上 `resolveCapabilities` 的注册表默认值 | S6 已修 |
| `check-hub` | “P0 取消与新派活并发”偶发失败（FIFO 时序），重跑稳定通过 | 既有 flake，与重构无关 |

### 4.5 MCP 实测结论（2026-XX，host-exec 服务器）

| 场景 | 修复前 | 修复后 |
|---|---|---|
| 卡不勾 MCP | 6 个 `mcp__host_exec__*` 仍注册，codemode / tool_search 可调到 | 0 个（`excludeTools` 生效） |
| 卡勾 `host-exec` | 0 个（registry 用 `mcp__host-exec__*`，SDK 实际是 `mcp__host_exec__*`） | 6 个，可调 |

结论：`excludeTools` 必须接线，且 MCP 命名空间要跟 SDK 的 `[^A-Za-z0-9_] → _` 清洗一致；两处都在 `check:tools` 里有断言。

## 9. 风险与回退

| 风险 | 对策 |
|---|---|
| 一次重构 diff 过大 | barrel + 纯搬家提交；每切片独立绿；S1–S5 禁止顺手改行为 |
| 拆错边界又要合回 | 边界由变化轴决定；`Principal`/`Scope`/`ClosingStep` 是唯一“现在不用但确定会用”的类型，其余按需 |
| 移目录后路径漂移 | `paths.ts` 单一计算点 + 硬规则 6；S1 先把 8 处 `import.meta.dirname` 收编再动 `hub/`、`chat/` 子目录 |
| 模块级单例被复制（双写、双队列、双 timer） | 状态随模块一起搬；barrel 只 re-export，不得持有状态；S3 逐个 grep 单例名 |
| 搬家后**内部函数未导出**，被 `.catch(() => undefined)` 吞掉 | 实例：`refreshQueueHeads` 用 `saveTask`，搬家后 `saveTask` 未导出 → 错误被吞，队列 blockedBy 不刷新。对策：搬完先 `grep` 出所有被调用但未导入的符号，再靠行为测试兜底 |
| 源扫描型检查假绿/假红 | S2/S5 同步把 `check-skills.mjs` 的源码字符串断言改为符号级断言；review 时单独看 |
| 把 `onEnter` 当通用钩子用 | §3.3 的两阶段效果写进代码注释；S4 验收必含“inbox 写失败可重试”，不接受只测正常路径 |
| facts 读旧值（热刷新） | facts 由调用方实时求值后传入，不得缓存到 init；`check:workspace-tools` 覆盖“切成只读不重建会话” |
| P3 被拖住 | S1–S2 不碰状态机；P3 可在 S2 后与 S3 并行 |
| 预览 parity 断言本身不可靠 | 断言比较 `effectiveTools` + `specHash` + `sectionNames` 三项，且用同一 facts 输入；不比较自由文本 |
| 删掉会话发现后 SDK base tool 漂移 | 保留 `scripts/` 里的对比探针；`check-tool-registry` 失败即报错，不体现为静默缺工具 |
| 发现段与真实会话不一致（晚注册） | 注释写清边界；对比探针在真实扩展环境下跑一次 |
| `excludeTools` 类未验证问题 | 独立切片 S6，先实测再改，不进主重构 |

---

## 10. 与 `docs/hub-decisions.md` 的关系

- 语义与阶段划分仍以 `hub-decisions.md` 为准（P3/P4/P5、R1–R6）。
- 本文只改**代码形状**：P3/P4 的实现落点从 `hub.ts` 迁到 `hub/*`，P4-5 的记忆写入变成生命周期钩子，P5-3 的非模型通道复用 `deliverDecision()`。
- `docs/hub-decisions.md` §9「现有代码必须动的点」在 S3/S4 完成后需要改写为符号级引用，避免行号漂移。

---

## 11. 目录树（重构当时，2026-11-20）

> 现行 live 会话入口是 `server/engine/session.ts`；`server/chat/` 是它使用的渲染 / 注入 / 桥接模块，`server/chat.ts` 已不存在。以下树保留重构当时的形状。

没有 barrel：`server/hub.ts` 与 `server/hub-decisions.ts` 都已删除，
调用方按需 import 窄模块（`check-architecture` 的 R2 仍然约束 hub/* 的依赖方向）。

```
server/
  paths.ts               L0 路径唯一计算点
  model-runtime.ts       L0
  agent-defaults.ts      L0
  agent-types.ts         L0
  agent-cards.ts         L0 CARD 读写
  capabilities.ts        L1 能力规则（grant / filter / assumed）
  agent-assembly.ts      L1 装配（live / dry-run 同一路径）
  tool-discovery.ts      L1 注册表发现（不建会话）
  tools.ts
  hub/
    util.ts              叶子
    memory.ts            岗位记忆
    inbox.ts             收件箱 v2
    decisions.ts         决策存储与状态机
    task-store.ts        任务本体 / 迁移表
    lifecycle.ts         提交点执行器（before / commit / after）
    contracts.ts         HubDeps 契约 + 组合根
    spawn.ts             派活 / 串行 / 超时 / 收尾 / ticker
    prompts.ts           任务首条消息
    decisions-flow.ts    决策编排（ask / answer / forward / expire）
  chat/
    history.ts           历史渲染（纯函数，见 check:history）
    payload.ts           请求快照与调用统计
    session-meta.ts      custom entry 解析
    injection.ts         before_agent_start 三钩子
    bridge.ts            唤醒 / 投递 / 节流
scripts/
  check-architecture.mjs        R1–R6 静态边界
  check-refactor-golden.mjs     行为冻结基线
  check-history.mjs             历史渲染纯函数契约
  check-server-undefined.mjs    TS2304 + 类型错误棘轮
```

> 尚未落地的（§7）：`hub/closing.ts`、`hub/principal.ts`、`hub/events.ts`、`hub/serial.ts`、`Scope`。
