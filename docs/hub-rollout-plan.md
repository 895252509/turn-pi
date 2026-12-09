# 中枢决策 / 通信 · 落地计划

> 依据：`docs/hub-decisions.md`（v0.1 定稿）。
> 本文只做**工程切分**：哪个 PR、改哪个文件的哪一段、用什么断言验收、按什么顺序合。
> 范围与不做的部分沿用基线文档 §10。

## 0. 现状核对（文档假设 vs 代码事实）

落地前先对齐，避免做已经做过的事、或漏掉已经偏掉的现状。

| 项 | 基线文档假设 | 当前代码（HEAD `5ae616b`） | 处理 |
|---|---|---|---|
| `hub_spawn` 隔离 | 静默降级 | 已有 `E_WORKTREE` / `E_READONLY`，`worktreeId` 已回显（`hub.ts:658-708`）；**非 git 工作区仍是静默无 worktree** | P0 只补剩余三件 |
| 收尾语义 | `hub_report` → `reported` | `reportTask()` 直接 → `done`，并**当场写记忆**（`hub.ts:1244-1260`） | P4 改，需开关 |
| 兜底状态 | 迁移 `blocked → idle` | settle 兜底落 `blocked`（`hub.ts:741`） | P1/P4 一起迁 |
| 唤醒上限 | 终身计数（文档） | 确实是终身：`wakeCount`/`maxWakes=20`（`chat.ts:1463/2434`） | P1-4 |
| inbox | 按 task 去重、只留最后一条 | 属实（`hub.ts:1129-1140`） | P1-2 |
| 决策 | 无 | 无 `hub_ask/answer/forward/accept` | P2/P4 全新建 |
| 自动 merge | 无 | `worktrees.ts` 明写永不 merge | P4-4 需要新原语 |

结论：**P0 是四项小改（已有一半，见 P0 表）；P2 是唯一从零起的大块，其中 P2-9 的出口是提示词而不是代码。**

## 1. 批次与依赖

```
批次 A  通信可信     P0 ──▶ P1                  产出：R1、R3 复现通过
批次 B  交棒可用     P2 ──▶ P3                  产出：R2、R4、R5；依赖 P1 的 inbox 与唤醒
批次 C  闭环收尾     P4 ──▶ P5                  产出：R6、全绿；依赖 P0 隔离 + P2 决策
```

硬依赖只有三条：

1. P2 的答案投递、未读、aging 都建在 P1 的 `InboxEntry` v2 上 → **P1 不合并不进 P2**。
2. P4 merge 冲突要走决策 → **P2 的 `hub_forward` 路径先能用**。
3. P5 决策 tab 要 `POST /api/hub/decision` → 先有 P2 的 store 与 ACL。

P3（预算）与 P4（交卷）无互相依赖，可并行；但**不要同时改 `transition()` 的调用点**，两边都会碰 `hub.ts` 状态机。

## 2. 各阶段细则

每个阶段 = 1 个 PR，阶段内条目 = 1 个 commit，顺序即下表顺序。
统一 DoD（合并前必过）：`npm run check:hub` + 本阶段新增的 `check-hub-*.mjs` + `npm run typecheck` + 手动跑一次真实派活。

### P0 隔离自证（S，0.5–1d）· 已实现

> 状态：代码已落地（`server/hub.ts` 的 `isolation` / `launchTask` / `pumpSerialWorkspace`，`hub-tools.ts` 的返回值与 guidelines，`workspaces.ts` 的 `workspaceIsGit`），`scripts/check-hub.mjs` 扩了 8 项断言、共 40 项通过。

| # | 改动点 | 内容 |
|---|---|---|
| P0-1 | `hub.ts:700` 附近 + `SpawnResult` | 返回 `isolation: { mode: 'worktree' \| 'shared', reason }`，`worktreeId` 已在但要在 `hub_spawn` 文本里显式写出来。判定用 `gitRoot(cwd)` **实时查**，不读缓存的 `kind`——否则执行者刚建好仓库，下一轮还判成非 git |
| P0-2 | `hub.ts:668-672` | 非 git + 显式 `worktree:true` → `E_NO_WORKTREE`（带 workspace kind）；有写工具 + 非 git 仍允许，但 `isolation.mode='shared'`。文案说明「该工作区不是 git，无法隔离」，并提示主脑走 P2-9 的问答（先问用户，再派执行者初始化）；**平台代码不执行 `git init`** |
| P0-3 | `hub_spawn` 前置 + settle 钩子 | 同 workspace 无隔离时写并发锁 = 1：后来的写任务**排队**（`queued` + `isolation.blockedBy`），前一个结束自动续跑；显式 `allowShared:true` 才允许真并发（后果自负）。**不报错**——报错意味着主脑要自己重试，而用户看不到原因。队列是**兜底**，正常路径是主脑先走 P2-9 的 ask |
| P0-4 | `SpawnInput` / `SpawnResult` | 新增 `workspaceId?`（必须 git 且非只读），透传到 `registry.start({ workspaceId })` |

断言（扩 `scripts/check-hub.mjs`）：非 git 下第二个写任务进 `queued` 且带 `blockedBy`，第一个 settle 后自动转 `running`；返回值含 `isolation.mode`；`workspaceId` 非法时错误码正确；跑完整个用例后工作区里**没有多出 `.git`**（平台侧不建仓库）。

> 非 git 工作区的完整路径见 §6：主脑先问，再由**执行者任务**建仓库并 `hub_report`。P0 只做「如实报告 + 串行兜底」，不写任何 `git init` 代码。

### P1 inbox 消息化 + `hub_say`（M，2–3d）· 已实现

> 状态：代码已落地（inbox v2 / `peekInbox` / `inboxCounts` / `sayToTask` / 唤醒节流与窗口计数 / SSE `hub_message` / 任务行未读角标）。断言在 `scripts/check-hub-inbox.mjs`（10 项）与 `check-hub.mjs`（42 项）。

| # | 改动点 | 内容 |
|---|---|---|
| P1-1 | `hub.ts:1080` `InboxEntry` | v2：`id/kind/seq/at/readAt`；读旧行补 `legacy-<n>`、`kind='report'`（只在读时归一化，不重写旧文件） |
| P1-2 | `appendInbox/drainInbox/countInbox`（`hub.ts:1095-1145,1397`） | 去重键换 `id`；drain 全量 + 仅 `report` 按 task 合并；count 只数未读；新增 `peekInbox(sessionId, n)` |
| P1-3 | 新工具 `hub_say`（`hub-tools.ts`） | ≤500 字、`evidence ≤8`、1 条/2 分钟、同窗口合并保留最新 + 计数；不写记忆、不动状态 |
| P1-4 | `chat.ts:2428-2440` + `HUB_LIMITS` | `later` 不醒；`now` 前导节流 2min；`wakeCount` 改 30/h 滑动窗口；`nowQuota 5/task`；唤醒文案改 `peekInbox` 摘要 |
| P1-5 | SSE + `HubView.tsx` | `hub_message` 事件；任务行未读数角标（最小可用，不做收件箱 tab，那是 P5）；任务行显示「在等谁」（`waitingOn.owner`，见 `docs/hub-lead-model.md` 零号原则） |

断言（新 `scripts/check-hub-inbox.mjs`，沿用 `PI_RUNTIME_DIR` 沙箱手法）：连续 5 条 `say` 全可见；同 task 两条 `report` 合并且不互相覆盖 `say`；旧格式文件可读；窗口节流不吞最后一条。

兼容：~~`PI_HUB_WAKE_POLICY=legacy|v2`~~ —— P5 已删除，语义固定为 v2。

### P2 决策（L，4–6d，整条链路最重）· 已实现

> 状态：代码已落地（`server/hub-decisions.ts` 存储/状态机/校验；`hub_ask` / `hub_answer` / `hub_forward`；`waiting` 状态与 `waitingOn`；`awaitingDecision` 闸门；`deliver()`；过期扫描；最小决策页 + `POST /api/hub/decision`）。断言：`check-hub-decisions.mjs`（10 项）+ `check-hub.mjs`（49 项，含 7 项决策链路）。

| # | 改动点 | 内容 |
|---|---|---|
| P2-1 | 新 `server/hub-decisions.ts` | `runtime/hub/decisions/<id>.json`，串行原子写（复用 `hub.ts:282` 的写法）；状态机 `pending→answered/deferred/expired/stale`；校验 4 题/批、6 选项/题、`text ≤2000`、`SECRET_RE` |
| P2-2 | `hub_ask` | 建 `batchId` + 每题 request；任务 → `waiting`；会话置 `awaitingDecision` |
| P2-3 | `chat.ts` 工具闸门 | `awaitingDecision` 期间后续 tool call 一律拒（返回结构化"本轮已交棒"），新 prompt 清除 |
| P2-4 | `hub_answer/hub_forward/defer` | ACL 只认 `to`；`path` 追加；`textBy` 保留；forward 只可收窄选项；batch 全落定才算完 |
| P2-5 | `deliver()`（`chat.ts` 新方法，绕 `hubLocked`） | 忙 → steer，闲 → prompt；**同 batch 只 resume 一次** |
| P2-6 | 过期扫描（复用现有 ticker） | 有 `defaultOptionId` 自动答 `textBy:'auto'`，否则 `stale` |
| P2-7 | `hub.ts:723` settled 兜底 | `waiting` / 有未结决策时跳过"请立即 report" |
| P2-8 | 最小决策页 | 列表 + 按钮 + 输入框 + defer；先自用，不做美化（美化在 P5-2） |
| P2-9 | 主脑 guidelines / CARD | 写死四条工作流：① 派写任务前先看 `isolation.mode`，能 worktree 就 worktree；② `shared` → `hub_ask` 问用户是否建仓库（`defaultOptionId:'serial'`）；③ 同意 → 派执行者任务初始化（带 git 提示词），**自己不 `git init`**；④ 收到执行者 report 后再派活，拒绝/超时按串行。这段是流程的唯一出处，代码里没有 `repo_init` |

设计补充（建议写进代码注释）：**task 状态以 decisions 文件为真相**，`waiting` 由扫描派生重建，避免 task 与 decision 双写漂移；`task.decisionIds` 只做索引。

断言（新 `scripts/check-hub-decisions.mjs`）：4 题/批上限；无选项 + 无文字判无效；`defer` 后仍可答；forward 不能新增选项；重启后 pending 可答（重新 import 模块）。

### P3 预算（M，2d）· 已实现

> 状态：代码已落地（`server/hub/timer.ts` 的 `activeMs` 口径唯一入口、`spawn.ts` 的 `isTaskTimedOut` 读 `activeMs`、
> `server/hub/budget.ts`、`decisions-flow.ts` 的 aging 提醒 `msg-aging-<batchId>`）。
> 断言：`scripts/check-hub-active-ms.mjs`、`check-hub-budget.mjs` / `check-hub-budget-account.mjs` /
> `check-hub-budget-negotiate.mjs`、`check-hub-aging.mjs`、`check-hub-exhausted.mjs`（不是原文写的「扩 check-hub.mjs」）。

| # | 改动点 | 内容 |
|---|---|---|
| P3-1 | `Task` + settle 钩子 | `activeMs` 累计：turn 开始/结束记账；`waiting`/`exhausted` 不计 |
| P3-2 | `isTaskTimedOut`（`hub.ts:458`） | 改读 `activeMs`；超时 → `exhausted`（不再 `failed`），直接对用户建决策（加时/收尾/放弃） |
| P3-3 | `hub_answer` 分支 | 加时：增 `budget.maxMs` → `running`，次数不限 |
| P3-4 | 新 ticker 分支 | aging 30min → 派活者一条 `system` 消息 + 决策页排序权重 |
| P3-5 | `reconcileTasks`（`hub.ts:409`） | 保留 `activeMs`；pending 决策不重复创建 |

断言（扩 `check-hub.mjs`）：连续加时 3 次；重启后 `activeMs` 不丢、不重复计。

### P4 交卷 / 验收 / 收尾（L，3–4d）· 已实现

> 状态：代码已落地（`server/hub/accept.ts` 的 accept/reject + `rejects` 上限 `HUB_LIMITS.maxRejects`、
> `server/hub/closing.ts` 的收尾步骤表 `freezeStep → verifyStep → evidenceStep → mergeStep → removeStep → memoryStep → archiveStep`、
> `server/worktrees.ts` 的 `mergeWorktree()`）。
> 断言：`scripts/check-hub-accept.mjs`、`check-closing-driver.mjs`（**不是**原文写的 `check-hub-closing.mjs`，那个名字没落地）。

| # | 改动点 | 内容 |
|---|---|---|
| P4-1 | `reportTask`（`hub.ts:1244`） | → `reported`，可多次以最后一次为准；终态后 late report 标 `late` 不改状态 |
| P4-2 | 新 `hub_accept` | accept → `closing`；reject → `running` + 反馈 + `rejects++` |
| P4-3 | `closing` 流水线 | `freeze(commit 残余写) → verify → merge → remove → memory → archive`，每步记 `task.closing:{step,attempts,error}`，幂等可续。**默认全自动，无人工确认** |
| P4-4 | `worktrees.ts` 新原语 | `mergeWorktree()`：先把 `baseRef` 合进 worktree 再 ff 回主树（`worktreeStatus` 已有的 `ahead/behind/clean` 直接用）、冲突检测、**绝不 force**；成功后 `removeWorktree(id)` 并在需要时删本地分支 |
| P4-5 | 记忆写入点 | 从 `reportTask` 移到 accept；rejected 不写 |
| P4-6 | `reconcileTasks` | 覆盖 `interrupted` / `waiting` / `closing`；非终态任务补齐 `waitingOn`（缺失则按状态推断，别留空） |

开关：~~`PI_HUB_REPORT_MODE=terminal|review`~~ —— P5 已删除，语义固定为 review（`reported` + `hub_accept`）。

「无感」的验收口径（P4 的硬指标）：

- 用户侧零提示：`accept → merge → remove → done` 全程不开卡片、不要求确认，Hub 里只看到任务变 `done`。
- `done` 后不留痕：worktree 记录 `state='removed'`、目录不存在、worktree 本地分支已删、主树 `git status` 干净。
- 主树脏或 `baseRef` 被人动过 → 不 merge、不删，任务停 `closing` 并给**派活者**一条 `system` 消息；派活者解决不了才走决策。
- 冲突只在自动解不了时出现，且以决策卡呈现（附 `worktreeStatus` 的 diff stat）。

断言（新 `scripts/check-hub-closing.mjs`）：拒绝后重做；冲突进决策；中途重启续做 `closing` 不重复 merge；连续 3 个并行任务 accept 后全部合并、worktree 清零。

### P5 UI + 提示词（M，2–3d）· 已实现

> 状态：代码已落地（`web/src/components/HubView.tsx` 的分 tab 实际是**五个**：任务 / 计划 / 团队 / 决策 / 收件箱，
> 比原文的四个多了「计划」；`POST /api/hub/decision` 非模型通道在 `server/index.ts`；
> 主脑 `runtime/mainAgent/CARD.md` 已写进「目标要写验收」「非 git 先判断再问」「交卷不等于完成」「冲突不自己动手」）。
> 残留：P5-5 里的「决策 aging」只落在代码与 guidelines（`decisions-flow.ts`），CARD 正文没点名——要补见 `docs/hub-lead-model.md`。

| # | 内容 |
|---|---|
| P5-1 | `HubView.tsx` 分 tab：任务 / 团队 / 决策 / 收件箱 |
| P5-2 | 决策卡组件：batch、`2/3 已答`、逐题输入、defer、只读态、aging 标、出处分区（详情 vs hub 注入事实） |
| P5-3 | `POST /api/hub/decision`（非模型通道）+ SSE + 通知 |
| P5-4 | 任务详情：`closing` 进度、`rejects`、`activeMs`、`isolation`，以及零号原则那三问（停在哪 / 为什么 / 该谁动） |
| P5-5 | 主脑 CARD / guidelines：单写者、无隔离不并行、forward 判据、aging、验收职责 |
| P5-6 | README 与 `docs/hub.md` 同步 |

收尾：~~删 `PI_HUB_WAKE_POLICY`、`PI_HUB_REPORT_MODE`~~ 已删。

## 3. 横切不变量（每个 PR 自查）

- `hub.ts` / `hub-decisions.ts` **不得 import `chat.ts` / `agents.ts`**（离线检查要靠这条）。
- 新状态一律走 `transition()`，不在别处直接改 `status`。
- 所有对外文本过限长 + 剥控制字符；`question/details/options/text/evidence` 过 `SECRET_RE`。
- 决策与 inbox 的写都是串行原子写；id 来自 `randomBytes`，落进文件路径前必须校验。
- 每次状态变化都 `emit('hub_task')`，UI 不靠轮询。

## 4. 风险与回滚

| 风险 | 处置 |
|---|---|
| inbox schema 迁移写坏旧文件 | 只读时归一化，写只 append 新行；不批量重写 |
| 唤醒策略变更导致"又派又醒"风暴 | `PI_HUB_WAKE_POLICY=legacy` 一键回退；节流参数走 env |
| `report → reported` 改变现有工作流 | `PI_HUB_REPORT_MODE=terminal` 回退；先在 P2 决策页提供"直接 accept"一键收尾 |
| 自动 merge 是最危险的一步 | 默认合（合并是流水线的一步）；熔断 `PI_HUB_CLOSING_MERGE=off` 时只做 freeze+记账、不合并不删，现场留给人（已实现，`check:worktree-merge` 钉住） |
| task / decision 双写漂移 | 以 decisions 文件为真相，`waiting` 由扫描派生；断言里加"人工改 task 文件后重启仍自洽" |

## 5. 已定与待定

已定（不再问）：

- **非 git 工作区的流程**（详见 §6）：主脑优先 worktree；遇到非 git 就用 `hub_ask` 问用户，同意则**派执行者任务**建仓库并 `hub_report`，之后自动进入 worktree 并行；拒绝或超时走串行。平台代码不执行 `git init`，也不为它设 job 或状态机——流程只活在提示词（P2-9）和工具链里。
- P4 收尾**默认自动合并 + 自动清理 worktree**，「并行 worktree 对用户无感」按上文四条口径验收。

仍待定：

1. **交付节奏**：A/B/C 三批分别合，还是 P2 之前先发一版只含 P0+P1 的内部版给人用（能提前复现 R1/R3，回滚面最小）。

## 6. 非 git 工作区：先问、再派、后并行

不是平台 job，也不是平台的"禁止操作"——是**主脑 + 执行者 + 提示词**走完的一条流程。代码里不出现 `repo_init`。

### 6.1 主脑开工（提示词层，P2-9）

派写任务前先看目标工作区的隔离能力（`hub_spawn` 的 `isolation.mode`，或先探一次）：

- `worktree` → 正常并行派活。
- `shared`（工作区不是 git）→ **先不派写任务**，转到 6.2 去问；答案回来再决定并行还是串行。

`hub_ask` 本身就是交棒（§0 原则 1）：问完本轮结束，不用挂在那里等。

### 6.2 主脑问用户（`hub_ask`）

```
question: 「<workspace>」不是 git 仓库，worker 只能共享目录、一次一个写任务。
          要不要初始化 git 仓库，开启 worktree 并行？
details : 会写 .gitignore（覆盖 .env / node_modules / runtime 输出）并做一次初始 commit，
          不改现有文件内容。
options : [init 初始化并开启并行] [serial 保持串行]
defaultOptionId: serial      ← 超时 = 串行
expiresAt: +10min
```

- `to:'user'`（主脑没有父会话），一批一题。
- 同一 workspace **只问一次**；用户选了 `serial` 就不再追问，除非用户主动要并行。
- 超时走 `defaultOptionId` 自动答 `serial`（P2-6），**沉默不等于同意建仓库**。

### 6.3 同意 → 主脑派执行者任务

主脑 `hub_spawn` 一个带 git 提示词的执行者任务，`goal` 里写清：

- `git init -b main`，默认分支名显式指定；
- 补 `.gitignore`，至少覆盖 `.env`、`node_modules`、`runtime/`、构建输出；
- `git add -A` 前先看一遍 `git status`，发现疑似凭据就停下并在 report 里说，不要提交；
- 初始 commit message 用一句可读的话；
- **只做初始化**，不改文件内容，不提交历史之外的东西；
- 完成后 `hub_report`：分支名、commit、纳入文件数、被 ignore 的项、踩到的坑（嵌套仓库等）。

这个任务本身在有写工具的共享目录里跑，所以它天然排在串行队列里（P0-3），不会跟别的写任务撞。

### 6.4 执行者 report → 主脑继续

主脑收到 report 即知道仓库已就绪，**下一轮 `hub_spawn` 就是 `isolation.mode='worktree'`**（P0-1 实时判定，不需要刷新缓存或改配置）。此后全部并行，收尾走 P4-3 / P4-4 的自动 merge + 自动清理。

失败分支：执行者报告失败（目录里已有嵌套仓库、发现凭据、权限不足）→ 主脑把 report 内容作为 `details` **再 ask 一次**，或直接转串行；不要自己动手补救。

### 6.5 拒绝 / 超时 → 串行

- 主脑按串行派：一次一个写任务，后来的 `queued` + `isolation.blockedBy`（P0-3）。
- 平台不留 `serial` 之类的新状态——"已问过、用户选了串行"这件事记在**主脑自己的会话上下文**里（必要时写岗位记忆），不是平台状态机。
- 队列只是兜底：主脑忘了问、或者两个写任务几乎同时到，也不会真的并写同一棵树。
- 用户后来自己建了仓库（Git 面板或命令行）：下一轮 `hub_spawn` 实时判定为 git，自动切 worktree，不需要重新 ask，也不需要迁移任务。

### 6.6 为什么不做成 job

初始化这一步要"看清目录里有什么、判断要不要写 ignore、可能撞上嵌套仓库或凭据"——是判断题，不是固定流水线。交给执行者带提示词跑，判断力和审计（task + report）都现成；写成 job 等于把判断题硬编码成代码，还要平台替用户决定 ignore 规则和初始 commit。**平台的边界是隔离与编排，不是替用户决定这个目录该不该是仓库。**

