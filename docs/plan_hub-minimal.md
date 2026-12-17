# hub 最小核心重构 —— 目标 spec（P0 / 一次性大版本）

> 状态：🟡 部分实现（P1–P5 已在主线落地；P6 文档收缩随本分支交付，P7 全量验证待做）。基线：`public/main@9753478`。
> 口径：按用户 2026-12-15 最终拍板；旧版 goal 中「9 工具 / 删 hub_pause / 删 hub_forward / 保留单卡恒 1 / 删 aging」均被最终口径覆盖。
> 原则：历史数据全量迁移、一次性大版本、不留兼容层；本文所有「现状」均可对到当前代码符号（行号允许漂移）。

## A. 目标任务模型

### A.1 Task 字段（`server/hub/task-fold.ts` 的 `TaskView` / `Task`）

| 类别 | 目标 | 现状对照 |
|---|---|---|
| 保留身份 | `id/title/goal/agent/sessionId/parent/depth/delivery/stage/planId/stepId/workspaceId/worktreeId/isolation` | 同名字段保留；`isolation` 保留 |
| 公开状态 | `status: 'queued'\|'running'\|'waiting'\|'reported'\|'done'\|'failed'\|'cancelled'`（7 个） | `TASK_SITUATIONS` 12 个 |
| 内部标记 | `closing: boolean`（收尾流水线中）、`interrupted: boolean`（重启待续跑） | 现为公开情形 `closing` / `interrupted` |
| 等待语义 | `waitingFor: { by: 'main'\|'user'\|'system'\|'worker'; action: string; reason?: string; ref?: string } \| null` | 现为 `waitingOn.kind/owner/ref/since` |
| 计时/用量 | `activeMs/turnStartedAt/timerAttached/timerTracked/startedAt/endedAt/usage` | 保留；删 `pausedMs/pausedAt/pauseRequestedAt/pauseReason` 与 `timer.ts` 的 `pausedMsOf` |
| 结果/交互 | `result/rejects/inboxedAt/nudgedAt/error/staleAt/history/events/why` | 保留 |
| 删除 | `debt` / `exec` / `outcome` 三元组、`budget` / `budgetFlags`、`waitingOn`、pause 五字段、`closing: TaskClosing` 游标改为布尔标记 | `TASK_SITUATION_SHAPE`、`ALLOWED`、`CLOSED_ALLOWED` 整表删除，改为 7 状态事件迁移表 |

### A.2 7 状态与允许迁移（事件驱动；`task-store.ts` 的 `transition` 翻译意图，`task-fold.ts` 校验）

| 当前 → 目标 | 触发事件 | 说明 |
|---|---|---|
| `created` → `queued` | `created` | 建任务，等系统起会话 |
| `queued` → `running` | `started` | 起会话成功 |
| `queued` → `failed`/`cancelled` | `closed` | 起会话失败 / 取消 |
| `running` → `waiting` | `waiting` | `hub_pause`、`hub_ask`、阻塞、审批等待、外部依赖；必带 `waitingFor` |
| `running` → `reported` | `reported` | `hub_report`（outcome=done/partial） |
| `running` → `failed` | `closed(outcome=failed)` | report outcome=failed / 收尾失败 |
| `running` → `done` | `closing`→`closed(outcome=done)` | 仅 `hub_accept` 通过的收尾流水线 |
| `waiting` → `running` | `resumed`（带 `ref`） | `hub_send`（`action=send`）、答案到达（`action=answer`）、重启续跑（`interrupted`） |
| `waiting` → `cancelled` | `closed(outcome=cancelled)` | `hub_cancel` / 级联 |
| `waiting` → `failed` | `closed(outcome=failed)` | 外部失败 |
| `reported` → `running` | `started` | `hub_accept decision=reject` 打回 |
| `reported` → `running(closing)` → `done` | `closing` → `closed(done)` | accept 收尾流水线（`closing` 事件置内部标记） |
| `reported` → `cancelled` | `closed(cancelled)` | 取消 |
| 任意非终态 → 终态 | `closed` | 终态 `done/failed/cancelled` 不可迁出；迟到 `reported` 只落结果不改状态 |

### A.3 事件种类表（旧 18 种 → 新 11 种；append-only 不变）

存储仍是 `runtime/hub/tasks/<taskId>.jsonl`（`paths.ts` 的 `TASKS_DIR`；`task-store.ts` 的 `appendTaskEvents` 先 `foldTask` 再落盘）。

| 新事件 kind | 旧事件 kind | 载荷要点 |
|---|---|---|
| `created` | `created` | 身份字段（含 `planId/stepId`、`parent`、`sessionId`）；初始 `queued` |
| `started` | `started` | `queued→running` / 打回 `reported→running`；可带 `sessionId` |
| `waiting` | `froze` / `asked` / `blocked` / `budget_exhausted` | `waitingFor{by,action,reason,ref?}` + 可选 `requestId`、`evidence` |
| `resumed` | `thawed` / `answered` / `unblocked` / `budget_granted` / 旧 `resumed` | `waiting→running`；`ref` 记恢复来源；保留 `lostMs`（重启丢段） |
| `reported` | `reported` | `outcome/did/how/pitfalls/tools/evidence/cost/lessons/late/warning`（`lessons` 只是候选，落账在 accept→done / failed，见 §D.2） |
| `closing` | `closing` | 内部标记 `closing=true`（公开仍 `running`）；带 `stage/step` |
| `closed` | `closed` | `outcome: done\|failed\|cancelled`；终态 |
| `session_lost` | `session_lost` | 内部标记 `interrupted=true`；对外 `waiting`（`waitingFor.by=system, action=resume`） |
| `usage` | `usage` | 事实事件（不变） |
| `turn` | `turn` | `phase: start\|end`（不变） |
| `patched` | `patched` | 非语义字段白名单（删 `budget/budgetFlags/pause*/waitingOn`；加 `waitingFor`、`closing` 布尔仅由 `closing` 事件写） |

删 `budget_exhausted` / `budget_granted` 语义（迁移期只读翻译，不再产生）。

### A.4 `waitingFor` 语义与内部标记

- `waitingFor.by`：谁该动手——`main`（主脑 `hub_send`/`hub_answer`/`hub_forward`）、`user`（用户决策）、`worker`（等子任务/外部执行者）、`system`（续跑/收尾/对账）。
- `action`：`send`（暂停恢复）、`answer`（决策）、`decide`（外部依赖/阻塞）、`fix`（校验不过）、`resume`（重启续跑）、`merge`/`cleanup`（收尾）。
- 暂停 = `waitingFor{by:'main', action:'send', reason}`；重启打断 = `waitingFor{by:'system', action:'resume'}` + `interrupted=true`；收尾 = 公开 `running` + `closing=true`。
- `hub_pause`：立即 `chat.abort()` 当前轮（保留会话与上下文，结算本轮 usage/计时），写 `waiting` 事件；**删** `pausedAt/pausedMs/pauseRequestedAt/pauseReason/` 三态回执 / `PauseStatus` / `PauseResult` / `settlePause` / 120s 超时（`PI_HUB_PAUSE_TIMEOUT_MS`）/ turn-boundary / paused 跨重启特例。
- 暂停级联：暂停根任务时 abort 其 `running`/`queued` 后代并全部转 `waiting`（`ref` 记 `pausedBy=<根任务 id>`）；已是 `waiting` 的后代不动。恢复不自动级联（父任务自己 `hub_status` 后决定 `send/accept/cancel`）。
- 串行写槽只由 `running` 持有：`spawn.ts` 的 `holdsSerialSlot` 改为 `status==='running'`（不再看 `debt/exec`）；`serialWriter` 删除旧 `paused/blocked` 特例。
- 并发：**删 `spawn.ts` 的 `PER_CARD_CAP=1` 与卡忙 `E_LIMIT_AGENT-BUSY` 路径**；并发额度只保留全局 `HUB_LIMITS.maxLive`（`task-store.ts`）+ `withWorkspaceGate`/`pumpSerialWorkspace` 的 workspace 串行写锁（任务层 `maxDepth`/`maxChildren` 保留，见下）。**删 CARD 的 `maxActive` 字段**：卡启停只由现有 `status`（`active` / `inactive`）决定，不再有「`maxActive=0` 不可激活」这条旁路。
- 预算/暂停清理：删 `server/hub/budget.ts`（`budgetEnforceEnabled`/`exhaustTask`/`ensureExhaustedDecision`/`budgetTask`/`budgetOverrun`/`BUDGET_OPTIONS`/`grantedBudget`）、`PI_HUB_BUDGET_ENFORCE`、`taskMaxMs`/`taskMaxTokens`、预算决策卡、`sweepHubTimeouts` 的预算分支。保留 `usage.ts`/`metrics.ts` 统计 + 一条软提醒：全局 `PI_HUB_WARN_TOKENS` 默认 **1,000,000 tokens**（按统一 `usage` 的累计值判定），达到时向父会话收件箱写一条 `system` 提醒（每任务一次，去重键 `msg-warn-tokens-<taskId>`；不改状态、不建卡、不加时）。
- `HUB_LIMITS`：保留任务层 `maxDepth` / `maxChildren`（防无限派活）与 `maxLive`、`maxAgents`（岗位总数上限）、`maxRejects`（验收门）、叫醒限频（`minWakeInterval/wakeWindowMs/maxWakesPerHour`）；只删 `maxEphemeral`、`taskMaxMs`、`taskMaxTokens`、`sayMinInterval`、`nowQuota`。

## B. 工具表（15 → 11）

`server/hub-tools.ts` 的 `HUB_TOOL_META` 顺序与集合改为下表；`server/tools.ts` 的 `applyToolFacts` 同步（删 `requiresMemory`/`hub_memory` 注入、`hub_say` 注入）。

| # | 工具 | 参数（目标） | 返回 | 权限 | 删掉的旧参数/语义 |
|---|---|---|---|---|---|
| 1 | `hub_spawn` | `goal,title?,agent?,fork?{from?,name,domain,description,prompt},worktree?,intoWorktree?,workspaceId?,delivery?,stage?,planId?,stepId?,allowShared?` | `{taskId,sessionId,agent,status,delivery,stage,planId,stepId,worktreeId,isolation}` | `can(principal, spawn, plan/step)`：main 允许；worker 允许在自己拥有（`plan.ownerTaskId` 属自己会话任务）的计划或自己当前执行的 step 下派活 | 删 `budget{}`、`queue`（卡忙路径删除；workspace 串行自动排队）、`fork` 的临时卡语义；缺 `planId+stepId` 自动建简单计划（§C） |
| 2 | `hub_status` | `task?,roster?:boolean,query?` | 文本（任务/单任务详情；`roster:true` 返回岗位表） | 任意会话 | 并入 `hub_roster`：`query` 过滤 id/domain/description；删 `orphanNote`/`notes` |
| 3 | `hub_send` | `task,text,mode?:'prompt'\|'steer'\|'followUp'` | `{taskId,status,mode}` | `can(worker, send, task)` | 删 `waiting-for-answer` 续跑：该 `waiting` 直接拒绝 `E_STATE`，提示 `hub_answer`/`hub_forward`；仅 `waitingFor.action=send` 等暂停/外部依赖可恢复 |
| 4 | `hub_cancel` | `task` | 任务 + `cascade:{tasks,plans,skipped}` | `can(worker, cancel, task)` | 删 `orphanOf` 判定；倾斜级联见 §C/§F |
| 5 | `hub_pause` | `task,reason?` | `{taskId,status:'waiting',waitingFor,cascade?}` | `can(worker, pause, task)` | 删三态回执 `PauseStatus/PauseResult`；立即 abort 转 `waiting`，级联暂停后代（§A.4） |
| 6 | `hub_report` | `outcome,did,how,pitfalls?,tools?,evidence?,lessons?` | `{taskId,status,late?}` | 仅任务自己的班次（`sessionId===task.sessionId`） | `outcome` 保留 4 值：`done/partial→reported`，`blocked→waiting(by=main,action=decide)`，`failed→failed`；`lessons[]` 由服务端单写者只在 accept→done 或 failed 终态落账（§D.2） |
| 7 | `hub_accept` | `task,decision:'accept'\|'reject',note?` | 任务 | `can(principal, accept, task)`：普通任务只允许直接派发会话（main 或领任务的 worker，`caller.sessionId === task.parent.sessionId`） | 不变；accept 前置加：子计划已关、无未答子决策、无非终态子任务；verify 取 `plan.step.verify`；无归属 / 跨会话 / 跨级 / 自己验自己拒绝；internal 任务不走 hub_accept（系统自动收尾） |
| 8 | `hub_plan` | `op:'create'\|'read'\|'update'\|'done'\|'reopen'\|'cancel'\|'close'`, `plan?,goal?,delivery?,steps?,step?,outcome?,reason?,note?,verify?,dependsOn?,owner?,abnormal?` | plan 视图/文本 | `can(worker, plan, plan)`：main 全允许；否则 `plan.ownerTaskId` 属自己会话的任务 | 删 `acceptance/waived/criteria/rev/dryRun/resourcesWaived/parentPlan/parentStep/status/planStatus/taskId/evidence/addStep/dropStep`；`op` 改为显式 `done/reopen/cancel/close` 语义 |
| 9 | `hub_ask` | `to?,questions[],evidence?,defaultOptionId?` | `{batchId,ids,to}` | 任务班次或 main；worker `to` 只能 `parent`，main 可 `user` | 删 `expiresAt`（不自动答）；`defaultOptionId` 保留为推荐建议（校验 option id 存在，不自动生效） |
| 10 | `hub_answer` | `ids,optionIds?,text?` | `{ids,batches}` | 被问到的会话（`assertCanAnswer` 收敛到 `can`） | 删 `defer`；`text` 覆盖 `optionIds`（不变） |
| 11 | `hub_forward` | `ids,to?,note?,defaultOptionId?` | `{ids,to}` | worker 只能 forward 给 parent；main 可 `to:user` | 保留 `note`（参考答案）与 `defaultOptionId`（推荐默认项，校验必须是原问题已有 option id，只作推荐、不自动生效）；删 `optionIds` 收窄 |

**旧工具 → 新工具调用映射（删除项在 §H）**：`hub_roster` → `hub_status roster:true`；`hub_budget` → 无（超限由用户取消/重派，或软提醒后自行处理）；`hub_memory` → 无（工作记忆只读注入；经验经 `hub_report.lessons[]`）；`hub_say` → 无（进度不进收件箱；要结论走 `hub_report`，要授权走 `hub_ask`）；`hub_pause` 保留但语义重写；决策只留 `ask/answer/forward`（打回用 `hub_accept decision=reject`）。

## C. 计划模型（显式清单）

### C.1 `plan.json` 目标结构（`runtime/hub/plans/<planId>/plan.json`，删除 `judgments.jsonl`）

```json
{
  "id": "p-...", "goal": "...", "ownerTaskId": null, "delivery": "git|shared",
  "steps": [{ "id": "develop", "title": "开发", "owner": "worker", "verify": "cmd", "dependsOn": [], "note": "", "doneAt": null, "cancelledAt": null }],
  "closed": null, "supersedesPlanId": null, "createdAt": 0, "updatedAt": 0
}
```

- `ownerTaskId`：main 建的为 `null`；worker（执行者）建/自动建的是自己的 `task.id`。**删** `parentPlanId/parentStepId/rootPlanId/maxDepth/maxFanout` 与 `createdBy.taskId` 所有权守卫（K14）；子计划关系由 `ownerTaskId → 任务所属 (planId, stepId)` 推导；保留父子关闭/取消级联。
- 步骤显式字段：`id/title/owner/verify/dependsOn/note/doneAt/cancelledAt`。**删** `kind`（`STEP_KINDS`/`STEP_STAGE_ALLOWED` 整表删）、`criteria`、`removed`、派生步骤状态（`plan-derive.ts`/`plan-progress.ts` 的 `deriveStepStatus`/`stepProgress`）；状态只看 `doneAt`/`cancelledAt` 是否为空。
- **删** `judgments.jsonl`（`plan-store.ts` 的 `judgmentsPath`）、`rev` 乐观锁（服务端单写者串行队列 `enqueueWrite` 即可）、`waived`/`acceptance` 枚举、`close` 资源账（`plan-resources.ts` 的 `loadPlanResourceLedger`/`cleanupPlanResources`/`applyCleanup` 与 `dryRun`/`resourcesWaived`）、计划树存储与 `GET /api/hub/tree`（`plan-tree.ts` 的 `assemblePlanTree`/`readPlanTree`）、`plan-hints.ts` 旧 blocked 提示。
- 与任务绑定：只由任务侧 `task.planId` + `task.stepId` 表达；`hub_spawn` 必须带 `planId+stepId`；缺失时自动建一个 `ownerTaskId=caller.taskId`（main 为 `null`）的最简计划并绑定（B）。内部委派（`delegateClosingWorker`）继承父任务同一对。
- `verify` 取用：`acceptTask` 收尾时只读 `plan.steps[find(stepId)].verify`（跑在 worktree/base；非 0 拒绝收尾并转 `waiting{by:'worker',action:'fix'}`）；**删掉 `PI_HUB_VERIFY_CMD` 兜底**，步骤没写 `verify` 就不验证。

### C.2 操作语义（`hub_plan`）

| 操作 | 语义 / 拒绝条件 |
|---|---|
| `create` / `update` | 显式写 `steps`（`id,title,owner,verify?,dependsOn?,note?`）与 `goal/ownerTaskId`；无 `rev`、无判断追加 |
| `done plan=… step=…` | 写 `step.doneAt=now`；若有活跃子任务（该 step 上非终态任务）或活跃子计划（`ownerTaskId` 为这些任务的未关闭计划）→ 拒绝并列出 |
| `reopen plan=… step=…` | 清 `doneAt`（与 `cancelledAt`）；用于打回/重做；不自动改任务；被拒/返工由 `hub_accept decision=reject` + `hub_send` 驱动 |
| `cancel plan=… step=…` | 写 `cancelledAt`；取消该 step 上所有未终态任务（每个各自走 `cascadeCancel` 级联）；递归关闭子计划为 `cancelled`；step 保留 |
| `hub_cancel(task)` | 取消该任务及其后代；递归关闭后代任务名下的活跃计划为 `cancelled`；step 保留不动 |
| `close plan=… outcome=done\|blocked\|cancelled reason=… abnormal?=backup\|discard` | 写 `closed={outcome,reason,at,by}`，并按**动态收集**（任务侧 planId/stepId、worktree 注册表 planId/taskId/sessionId、注入的会话事实，旧记录用 task.worktreeId/planId 反查；不落静态资源账本）做资源闭环：`done` 要求所有 step 已终结（`doneAt` 或 `cancelledAt` 有值；**不新增 skippedAt / skip 操作，`cancelledAt` 等同 skipped**）且无活跃（含后代）子计划，然后处理本计划+已关闭后代计划的残留资源；`cancelled` 先级联取消未终态任务/子计划，再做同样的资源收口后关闭；`blocked` 维持只记录语义（不清理），返回与读取里明确说明未清理资源；已关闭只读。资源清理口径见下 |
| 父子级联 | 父计划 step 被关闭/取消时子计划同步关闭；任务拥有计划（`ownerTaskId=task.id`）时 `accept` 前必须已 close，否则拒绝并列出 |
| 关闭资源闭环 | ① 先校验：任何未终态任务或 busy/活跃会话都拒绝关闭（列出），即使 `abnormal=backup/discard` 也不删不归档；② 会话：归档所有未归档且非 busy 的终态会话（任务会话 + worktree cwd 下残留会话），主脑/父派发/别计划会话不碰，归档幂等；③ worktree：逐个现查 git 状态（不能只信注册表），干净且分支已并入 workspace HEAD → 非 force 删树标 removed + 删已合并的本地 `pi/` 分支（`branch -d`，公共/main 分支绝不删）；目录缺失且无分支/分支已合并 → 安全标 removed；④ 异常（脏/未跟踪、未合并独有提交、分支不匹配、删除/备份/归档失败等）默认不删不丢，报 `E_PLAN_RESIDUE` 逐项列父计划/worktree/路径/分支/原因/关联任务且不写 closed；正常树可先清。`abnormal=backup` 先把异常树完整备份并校验（`git bundle` 含分支全部提交 + tracked staged/unstaged 二进制 patch + 未跟踪文件按相对路径 + manifest/sha256；忽略文件不打包；写到 `hub/plans/<planId>/cleanup-backup/<batch>/`）再 force 删树/分支；`abnormal=discard` 无备份强删；失败不写 closed，重试幂等；⑤ 关闭/清理结果与 `plans/<planId>/cleanup.json` 侧车（`PlanView.cleanup`，不写进 `plan.json` 最小 schema）给出归档数/删除保留树数/备份路径/异常明细；⑥ close 与 update/done/reopen/cancel 共享计划写锁：清理期间步骤操作、`rawClosePlanCancelled`、在关闭计划下新建子计划都被拒/忽略（`E_PLAN_CLOSING`/false），最终锁内复查步骤仍全终结/无未关闭后代/无活跃任务后才提交 closed 与 closed:true 审计（复核失败不改审计为 closed；plan.json 写失败回滚审计 closed 标记；杜绝 reopened 与 closed 并存）；⑦ 旧数据共享树仍被其他计划任务/未归属未终态任务/活跃会话引用时不删（即使 backup/discard），按冲突保留并报 `E_PLAN_RESIDUE`；⑧ 级联取消失败/被禁用时在清理前校验后代全关且无未终态任务，否则不清理危险资源、不写 closed；⑨ detached HEAD 的 HEAD 提交用临时 ref 打入 bundle 并校验可还原；⑩ 审计 cleanup.json 写失败阻止写 closed |

## D. 卡片与记忆

### D.1 CARD 字段增删（`server/agent/types.ts` 的 `AgentCard`、`server/agent/cards.ts` 的 `parseCard/serializeCard`）

- **删**：`forkOf`、`ephemeral`、`forkTaskId`、`mergedInto`、`mergedAt`、`mergedFrom`、`mergedPartial`、`retired`、`pendingConfigMerge`、`memoryDocFrom`、`memoryDocHash`、`maxActive`；`contracts.ts` 的 `HubCard` 同删。`CardMetaPatch` / `patchCardMeta` / `configChanges` / `trashCard` / `deliverIncomingMemory` / `reconcileForkCards` / `startupCardReconcile` / `STARTUP_RECONCILE_LIMIT` 全部删除。
- **保留**：`id/kind/domain/parent/tools/skills/mcp/sections/sectionTexts/model/thinking/status/prompt/description`；卡启停只看 `status`（`active` / `inactive`）。
- **fork 语义**：`forkAgent` / `HubDeps.forkCard(from,name,domain,description,prompt)` 做**一次性配置复制** + **父卡 `MEMORY.md` 快照（若父卡有）**，生成普通新卡（新 id；无临时生命周期、无自动合并/退役、无深度 1、无存活上限 5、无 `.trash`、无 `incoming/`、无启动对账、无配置差异合并 `mergeDiff/mergeApply`）。**不复制 `experience.jsonl`**，不记 `memoryDocFrom`/`memoryDocHash` 等指纹/来源字段，不做同步/合并；子卡 experience 从空开始。

### D.2 记忆存储与注入（唯一真相 = `runtime/agents/<card>/memory/`，`paths.ts` 的 `AGENTS_DIR`）

- `MEMORY.md`：策展工作记忆，每次会话开始**全文注入**；硬上限 `MEMORY_DOC_MAX=4096`、禁密钥（`SECRET_RE`，`readMemoryDoc`/`writeMemoryDoc` 校验）。
- `experience.jsonl`：只追加完整账本。条目 `{v:1, taskId, agent, at, outcome, index, text}`（保留 `taskId/agent/at/outcome`；不加 `principal`，多用户上线再加）；幂等键 `(taskId,index)`；只由服务端单写者写。**删 `journal.jsonl`**（`memory.ts` 的 `memoryFile`/`appendMemoryEntry` 迁移后改名为 `experience.jsonl`；旧条目原样迁入）。
- 运行期只读快照：worker 不写卡记忆；`engine/wire.ts` 的 `memoryDigest` 注入（`server/engine/session.ts` 的 `memoryDigestProvider`）改为「`MEMORY.md` 全文 + 水位线 `compactedThrough` 之后未压缩的 experience 尾部」；`readMemoryDigest`/`readMemoryBrief` 按此口径重写。
- `hub_report.lessons[]`：只在 **accept 通过（任务 → `done`）** 或 **任务以 `failed` 终态结束** 时，由服务端单写者追加 `experience.jsonl`（校验密钥/长度、按 `(taskId,index)` 去重）；`reported` 被 `reject` 打回、`cancelled` 均不写。worker 无写记忆工具（删 `hub_memory`、`writeMemoryDoc`/`clearMemoryDoc`/`rollbackMemoryDoc` 的模型入口）。
- **删**：`server/memory-history.ts`（`recordMemoryVersion`/`listMemoryVersions`/`latestMemoryVersionId` 版本树）、`memory-history` 相关 HTTP 路由（`/api/agents/<id>/memory/history`、`/rollback`、`clear`）、`.bak`、`memory/history/index.jsonl`、`server/hub/memory-integration.ts`（`runMemoryIntegrationScan`/`createMemoryIntegrationJob`/`INCOMING_DONE_DIR`）与整合会话。

### D.3 定时压缩（scheduler job，默认开启、阈值可调）

- job 按卡扫描 `experience.jsonl` 未压缩条数/最老时间：`未压缩≥20` 或 `最老>24h`，且 `距上次压缩>6h`；触发后在目标卡上派一个 **internal hub 班次**（`spawnTask`，不是独立模型调用）。
- internal 任务规则：`system` 身份；默认 `hub_status` 不列；`report` 后 `system` 自动 `accept`；不写 `lessons`（防递归）；不参与压缩扫描；不占 `maxLive`。
- 压缩任务读 `MEMORY.md` + 未压缩 experience，重写 `MEMORY.md`（≤4096 字符）；校验只改了 `memory/MEMORY.md`（其它文件 hash 不变）；成功推进水位线 `compactedThrough`（存 `memory/state.json`，服务端单写者），失败保留旧 `MEMORY.md`、不推进、下轮重试。job 注册在 `server/index.ts` 的 `registerJob`（替换 `createMemoryIntegrationJob`），阈值用配置/环境变量可调。

## E. 决策 / 收件箱

- 收件箱 `runtime/hub/inbox/<sessionId>.jsonl`（`inbox.ts` 的 `InboxEntry`）：只留结果/通知类消息——`kind: 'ask'|'report'|'system'`，删 `say` 与 `merged` 字段（`upsertInboxEntry` 去重合并仅保留系统提醒用途）。形状 `{v:2,id,kind,seq,at,taskId?,agent?,outcome?,text,evidence?}`。
- 决策文件：`runtime/hub/decisions/<req-id>.json`（`decisions.ts` 的 `DecisionRequest`）；保留 `id/batchId/from/to/toSessionId/question/details/options/multi/defaultOptionId/status/answer/answeredBy/path/evidence/createdAt/updatedAt/nudgedAt/cleared`；**删** `expiresAt`、`defer`、`optionIds` 收窄、`retract` 脚本语义；`DecisionTo` 只留 `'parent'|'user'`；`DecisionStatus` 只留 `'pending'|'answered'|'cleared'`（删 `deferred/expired/stale`）。
- 流程：worker `hub_ask` 只能 `to=parent`（不能直接 `to=user`）；main 可 `to=user` 或 `hub_forward` 给用户；worker `hub_forward` 只能上浮给 parent。`defaultOptionId` 仅作推荐/默认建议（`askBatch` 校验选项 id 存在，不自动生效）；`hub_forward` 也接受 `defaultOptionId`，与 `hub_ask` 用同一套校验（必须是原问题已有 option id，只作推荐、不自动生效）；`note` 保留。
- 父任务必须处理子决策：`hub_send` 遇到`waiting`且 `waitingFor.action=answer` 的任务直接拒绝 `E_STATE`（提示 `hub_answer`/`hub_forward`）；父任务有未答子决策时不能 `hub_report` / 被 `hub_accept`（报错列出待答项）；父任务取消/`close cancelled` 时级联取消子任务并清 pending 决策。
- 记忆落账与决策解耦：`lessons` 只在 accept→done 或 failed 终态写；被 reject 打回的报告、cancelled 任务都不写（§D.2）。
- 生命周期：仅当请求方任务仍在 `waiting` 等答案时算 pending；请求方任务终态/取消/会话丢失时由 ticker（`expireDecisions` 改名/收敛为 `clearDecisions`）与启动对账自动 clear（写 `cleared.cause/reason`）；`GET /api/hub` 与 `GET /api/hub/decisions` 决策 tab 只返回活着的 pending；旧三条 `req-mxid1vqu-d7e1`、`req-mxhejh6g-f021`、`req-mxiks5jl-ff16` 由迁移/首次对账自动 clear。
- 保留 30 分钟 aging 提醒（`DECISION_AGING_MS` / `ageDecisions`）：每批一次、只落父收件箱 `system` 消息（`msg-aging-<batchId>`，`nudgedAt` 幂等），不叫醒。
- 删 `hub_say` / `sayToTask` / `SAY_GUIDELINES` / `sayMinInterval` / `nowQuota` / `hub-retract-decisions.mjs` / `expireDue` 的默认自动答（无默认值不自动答，无 `expiresAt` 则永不过期，靠父处理或取消清）。

## F. 权限：一个 `can(principal, action, resource)`

- 新模块（如 `server/hub/can.ts`）：`principal = { kind: 'main'|'worker'|'system', sessionId, taskId?, agent? }`；`resource` 为任务/计划/决策；纯函数零 IO。
- 允许矩阵：`main` 除普通任务的 `accept` 外全部允许；`worker` 仅允许——自己会话派生的任务（`task.parent.sessionId === principal.sessionId`）、`plan.ownerTaskId` 属于自己会话任务（或自己 task）的计划、自己当前正在执行的任务（`task.sessionId === principal.sessionId`，如 `report/ask/answer/forward`）；`system` 仅用于 internal 任务与自动清理。
- 验收收窄（`accept`，即 `hub_accept` 的通过与打回）：在 `main` 通配之前判定，普通任务只认可信 caller 的 `caller.sessionId === task.parent.sessionId`（main 或领任务的 worker 直接派发会话）；拒绝无归属（parent.sessionId 缺失/为空）、跨会话（含另一主脑/同卡不同会话）、跨级（主脑验孙任务）、自己验自己（`task.sessionId === caller.sessionId`）。internal 任务仍由平台系统自动收尾专用通路处理，`accept` 判定拒绝普通 caller 冒充；收尾事实层按 caller 身份归因 `main` / `worker`。
- 动作表：`spawn / status / send / cancel / pause / report / accept / plan / ask / answer / forward / decide / internal`。
- 旧守卫 → `can()` 对照：`spawn.ts` 的 `sendToTask`（`task.parent.sessionId`）、`pauseTask`、`cancelTask` + `orphanOf`（`ORCHESTRATOR_AGENT`/`PARENT_STOPPED`/`parentStopped`/`orphanNote`）、`accept.ts` 的 `assertParent`、`plan-store.ts` 的 `closePlan`/`updatePlan` 所有权校验（`parentPlanId` + `parentSessionId` + `createdBy.taskId`）；`hub-tools.ts` 不再有独立的 orchestrator 入口判断，`spawn`/`plan` 与其余工具统一走 `can()`。级联取消/完成门规覆盖原孤儿清理，删 `orphanOf` 特例与散落的 `parent.sessionId` 比较。

## G. 历史数据迁移（一次性大版本）

### G.1 旧任务状态 → 新状态

| 旧情形/状态 | 新状态 | 迁移记录（`by:'migrated'`） |
|---|---|---|
| `queued` | `queued` | 原样 |
| `running` | `running` | 原样 |
| `paused` | `waiting` | `waitingFor{by:'main',action:'send',reason:旧 pauseReason}`；`froze/thawed` 翻译为 `waiting/resumed` |
| `blocked` | `waiting` | `waitingFor{by:旧 owedBy 或 'user', action:'decide', reason:旧 blocked.reason}` |
| `exhausted` | `waiting` | `waitingFor{by:'main',action:'decide',reason:'legacy-exhausted'}` |
| `waiting` | `waiting` | `waitingFor{by:旧 owner, action:'answer', ref:requestId}` |
| `reported` | `reported` | 原样 |
| `closing` | `running` + `closing=true` | `closing` 事件保留为内部标记 |
| `interrupted` | `waiting` + `interrupted=true` | `waitingFor{by:'system',action:'resume'}` + `session_lost` |
| `done`/`failed`/`cancelled` | 同 | `closed(outcome)` |

### G.2 计划 `judgments.jsonl` → 步骤字段 / note / closed

| 旧记录 | 新 `plan.json` |
|---|---|
| `acceptance value=accepted`（最后一条） | `step.doneAt = judgment.at`；`note` 追加 `[judgment] accepted: reason` |
| `acceptance value=waived` | `step.cancelledAt = judgment.at`；`note` 追加 `waived: reason` |
| `acceptance value=rejected` | 不置 done/cancel；`note` 追加 `rejected: reason` |
| `structure op=add/drop` | 合并进 `steps`（drop 的步保留 `cancelledAt` + note 记移除理由） |
| `close outcome/reason/evidence` | `plan.closed={outcome,reason,at,by}`；`cleanup` 记录并入 `note` |
| 旧字段 `parentPlanId/parentStepId/rootPlanId/createdBy` | 丢弃；`ownerTaskId` 由任务/旧绑定推导（worker 子计划=`createdBy.taskId`，否则 `null`） |
| `rev` / `judgments` / `acceptance` / `waived` | 丢弃 |

> 关闭资源闭环（§C.2）**不改 `plan.json` 最小 schema**：`closed` 仍只有 `{outcome,reason,at,by}`；清理摘要/备份路径落在侧车 `plans/<planId>/cleanup.json`（`PlanView.cleanup`，旧 plan.json 没有该文件即不附带），资源本身每次从现有任务/worktree/会话记录动态收集，不新增迁移字段；迁移后的旧计划同样按现算归属清理。

### G.3 卡片 fork 字段与记忆

- 旧卡 CARD：删除 `ephemeral/forkOf/forkTaskId/mergedInto/mergedAt/mergedFrom/mergedPartial/retired/pendingConfigMerge/memoryDocFrom/memoryDocHash/maxActive`；旧 `maxActive=0` 卡不再被拦截，启停只看 `status`（`active`/`inactive`）；旧 `ephemeral` 卡删除后按普通新卡保留（不退役/不合并）；`incoming/<sub>/` 与 `.trash/` 内容迁入目标卡 `experience.jsonl`/人工归档后清理。
- `journal.jsonl` → `experience.jsonl`：逐行映射 `{v:1,taskId,agent,at:ts,outcome,index,text:<did+how+pitfalls 摘要>}`；原样保留无法识别的行到 `experience.unmigrated.jsonl`。
- 记忆版本 `memory/history/` 与 `.bak`、`index.jsonl` 永久删除并备份；三条旧决策 clear（§E）。
- 迁移脚本命名：`scripts/migrate-hub-minimal-tasks.mjs`（复用 `migrate-hub-tasks.mjs` 的 dry-run/备份/幂等约定与 `scripts/lib/task-migrate-core.mjs`）、`migrate-hub-minimal-plans.mjs`、`migrate-hub-minimal-memory.mjs`、`migrate-hub-minimal-cards.mjs`、`migrate-hub-minimal-decisions.mjs`；统一 `--dry-run`（默认）/`--yes`/`--runtime`/`--backup`，写前备份、可重跑、失败停。
- 离线升级预检：`scripts/preflight-hub-minimal-upgrade.mjs --runtime <停写快照>`（只读、不加载 task-store/收尾/派工，不写盘）。显式 `--runtime` 必须是指向停写快照根目录的已存在目录且含 `hub/tasks`、至少有一份可识别的 `t-*.jsonl`；根路径不存在/非目录、层级指错、缺 `hub/tasks` 或没有可识别任务日志一律非零并说明原因，绝不打印“预检通过”造成假绿。它同时认旧格式与 `created.v=2` 任务日志；父任务已进入收尾（旧 `closing` / 新 `closing=true`）时，只把父日志明确指名的那个子任务算已绑定（旧 `waitingOn(kind=worker,ref=子)` / 新 `waitingFor(by=worker,action=decide,ref=子)` / 完整 `closingPending.delegation.childTaskId=子`），同一棵 worktree 上同父其余未终态子任务（活跃 / 待验收）仍属未绑定，连同无等待无可靠委托的现场一起非零退出并点名父任务、子任务与 worktree，阻断在迁移和启动自动接管之前——不许认领、重派、自动合并或删树。waiting 与完整 delegation 同时存在却指向不同子任务（矛盾证据）同样非零阻断并点名父任务、两端子任务与 worktree，不得用并集放过；合法单一明确绑定等待、完整 delegation 两者同指一子或仅一路指名、已终结任务、普通无关任务不报。
- 切换步骤：**停写快照先检查再迁移**（预检 exit 0 才允许继续 dry-run/`--yes`；非零即停，不迁移也不切代码）；**在途不明确则保树核对**（预检点名的父子/树保留现场，人工核对后再处理，禁止自动推进）；**已绑定但尚无会话的子任务**（例如委托关联已落盘、子任务仍 `queued` 无 session）由直接派发会话用 `hub_send` **仅续原任务 ID**，不新派同树子任务、不换树；这类完整绑定不在预检阻断范围内。
- 当前实现归属偏差：`server/hub/decision-clear.ts` 仍是独立零依赖纯函数模块（`decisionClearCause` / `decisionClearSummary` / `decisionClearReason`），由 `server/hub/decisions-flow.ts` import，并未并入 `decisions.ts`；`package.json` 只登记总检查 `npm run check:hub-minimal-migrations`，五个迁移脚本与升级预检没有各自的 npm 入口（按下面 node 命令逐个执行）。
- 验收命令（对**未迁移 runtime 的隔离副本**执行；`node scripts/migrate-hub-minimal-*.mjs` 这种通配符会把多份脚本当参数塞给同一个 node，不能一次跑五份）：
  0. 先对待迁移快照跑只读预检（非零必须阻断，不得进入迁移/切新代码；源文件字节不变）：
     `node scripts/preflight-hub-minimal-upgrade.mjs --runtime <停写快照>`
  1. 五份迁移逐个 dry-run（每份报告 0 error；默认 dry-run 不写盘、不建备份）：
     `node scripts/migrate-hub-minimal-tasks.mjs --runtime <未迁移快照> --dry-run`
     `node scripts/migrate-hub-minimal-plans.mjs --runtime <未迁移快照> --dry-run`
     `node scripts/migrate-hub-minimal-memory.mjs --runtime <未迁移快照> --dry-run`
     `node scripts/migrate-hub-minimal-cards.mjs --runtime <未迁移快照> --dry-run`
     `node scripts/migrate-hub-minimal-decisions.mjs --runtime <未迁移快照> --dry-run`
  2. 全过后逐个 `--yes`（每份写前整批备份，建议 `--backup=<各自独立目录>`，如 `runtime/.migration-backup-<ts>-<kind>/`）；再把上面五条改成 `--yes` 重跑一遍，应逐份 0 变更、不建新备份；异常即停、保留现场。
  3. 类型检查：`npm run typecheck`（没有 `check:typecheck` 这个 npm 脚本）。
  4. 回放必须指向**未迁移快照**与旧实现 checkout，并给独立空 `--work` 沙箱（不能与 `--runtime` / `--old-tree` / 代码树重叠；回放内部复制到沙箱再迁移，不写源快照）：
     `node scripts/hub-task-fold-replay.mjs --runtime <未迁移快照> --old-tree <旧模型 checkout> --work <独立空沙箱>`
     `node scripts/hub-plan-fold-replay.mjs --runtime <未迁移快照> --old-tree <旧模型 checkout> --work <独立空沙箱>`
  5. 总检查与备份：`npm run check:hub-minimal-migrations`（`package.json` 已有的迁移检查入口，覆盖 memory/cards/decisions 与两回放器夹具）；备份清单 / 自定义 `--backup` 目录可回滚。

## H. 删除 / 合并 / 保留清单

| 类别 | 删除 | 合并/改写 | 保留 |
|---|---|---|---|
| `server/hub/*.ts` | `budget.ts`、`fork-merge.ts`、`memory-integration.ts`、`plan-tree.ts`、`plan-resources.ts`、`plan-hints.ts`、`plan-derive.ts`、`plan-progress.ts`、`server/memory-history.ts` | `task-fold.ts`（7 状态+11 事件）、`task-store.ts`（删 debt/exec/outcome 与预算）、`spawn.ts`（pause/cancel/send/report/权限收敛）、`closing.ts`（步骤表保留 freeze/verify/evidence/merge/remove/memory/archive，memory 写 experience.jsonl；删 `PI_HUB_VERIFY_CMD` 兜底）、`accept.ts`、`cascade.ts`、`decisions.ts`+`decisions-flow.ts`（`decision-clear.ts` 仍保留为独立零依赖纯函数模块，由 `decisions-flow.ts` import，未并入 `decisions.ts`）、`inbox.ts`、`plan-store.ts`+`plan-format.ts`+`plan-fold.ts`（清单化）、`memory.ts`、`prompts.ts`、`contracts.ts` | `usage.ts`、`metrics.ts`、`timer.ts`（删 paused 部分）、`auto-sync.ts`、`accept.ts` 验收门、`closing.ts`、`cascade.ts`、`decision-clear.ts`（独立纯函数规则）、`store-io.ts`、`util.ts`、`task-format.ts`、`task-view.ts`、`reconcile.ts`、`handoff.ts`、`deliver.ts` |
| 入口/路由 | `server/hub-tools.ts`：`hub_say/hub_roster/hub_budget/hub_memory` 元数据与 execute、`SAY/BUDGET/MEMORY/ROSTER_GUIDELINES`、独立 orchestrator 入口判断旧实现；`server/index.ts`：`GET /api/hub/tree`、`/memory/history`、`/memory/rollback`、`/api/agents/memory` 的写清空/版本部分、`startupCardReconcile`、`createMemoryIntegrationJob`、`expireDecisions` 自动答；`server/tools.ts`：`hub_memory`/`hub_say` facts | `hub-tools.ts` 11 工具与会话映射；`index.ts` 决策清理/压缩 job 注册、`/api/hub` decisions 只回 live pending；`server/agent/cards.ts` 删 fork 生命周期函数；`server/agent/types.ts` 删字段 | `server/tools.ts` 工具装配（保留 `requiresTask` 的 `hub_report`、`hub_ask/answer/forward`）；`server/index.ts` 其余路由；`server/scheduler.ts`；`server/chat/archive-guard.ts`（按新 7 状态/`waitingFor` 重写判据） |
| `web` | `web/src/components/agents/MemoryHistoryTree.tsx`、`web/src/lib/memory-history.ts`；`AgentsView.tsx` 的 history/rollback 入口；`HubView.tsx` 的 budget/roster 独立块与 `hub-debt` 三元组展示 | `HubView.tsx` 7 状态+`waitingFor`、11 工具文案、决策批量文案；`web/src/lib/hub-status.ts`/`hub-debt.ts`/`hub-tone.ts` 改 7 状态口径；`api.ts` 删版本/树接口 | `HubView.tsx` 任务/计划/团队/决策/收件箱 tab、`AgentsView.tsx` 记忆编辑（MEMORY.md + experience 视图）、`JobsView.tsx` |
| `scripts/check-*.mjs` | `check-hub-budget*`（3）、`check-hub-exhausted`、`check-hub-fork-merge`、`check-hub-card-lifecycle`、`check-hub-memory-history`、`check-hub-memory-integration`、`check-hub-plan-tree`、`check-hub-plan-rev-required`、`check-hub-plan-judgments`、`check-hub-plan-ownership`、`check-hub-plan-status`、`check-hub-plan-structure`、`check-web-memory-history` | `check-hub`、`check-hub-task-fold`、`check-hub-state-truth`、`check-hub-accept`、`check-hub-decisions`、`check-hub-decision-clear`、`check-hub-inbox`、`check-hub-pause`（新语义）、`check-hub-aging`（保留）、`check-hub-ticker`、`check-hub-usage`、`check-hub-metrics`、`check-hub-plan`、`check-hub-plan-close`、`check-hub-plan-resources`（新：关闭资源闭环）、`check-hub-plan-fold`、`check-hub-memory-merge`（按 §D.1 的 fork 记忆快照改写或删除）、`check-web-hub-debt`、`check-web-hub-ui`、`check-tools`、`check-assembly`、`check-agent-spec`、`check-session-archive-guard`、`check-closing-driver`、`check-hub-cancel-cascade`、`check-hub-gate-messages` 按新模型改 | `check-docs-index`、`check-markdown`、`check-architecture`、`check-server*`、`check-tools`（装配接入不变）、`check-hub-clean`、`check-hub-auto-sync`、`check-gate*` |
| `scripts/gate.mjs` REGISTRY | 删除上列被删脚本的登记；新增 `check-hub-memory-compaction`（若新增）、`check-hub-permissions` 等 | 更新 SUITES（hub/plan 自动按前缀）与各 note | 未删脚本登记 |
| `package.json` | 删除对应 `check:*` 脚本（budget/exhausted/fork-merge/card-lifecycle/memory-history/memory-integration/plan-tree/plan-rev/plan-resources/plan-judgments/plan-ownership/plan-status/plan-structure/web-memory-history） | 新增 `check:hub-memory-compaction` / `check:hub-minimal-migrations`（迁移总检查）；五项迁移脚本只有 `node scripts/migrate-hub-minimal-*.mjs` 文件入口、没有各自 npm 脚本；`check:hub-pause`/`check:hub-aging` 保留并按新语义改写 | 既有 `start/dev/build/typecheck/check:web/check:hub` 等 |
| `docs` | 旧计划稿被本文取代后移入 roadmap 归档并删：`plan_hub-card-fork-merge.md`、`plan_hub-card-teardown.md`、`plan_hub-card-autofork.md`、`plan_hub-card-memory-merge.md`；`known-issues.md` 的旧 12 情形/三元组/计划树/预算小节改写 | `known-issues.md`、`roadmap.md` 同步新 7 状态/11 工具/权限/记忆；`docs/README.md` 登记本文并更新状态 | `README.md` 索引、其余非 hub 计划文档 |

## I. 风险与回滚

- 停机点：P1–P6 的开发在分支上完成；上线为一次性大版本，先停服务形成停写快照、全量备份 `runtime/`（`runtime/hub/{tasks,plans,inbox,decisions}`、`runtime/agents/*/memory`、`runtime/hub/jobs`）、打回滚 tag（如 `pre-hub-minimal`），**先跑 `scripts/preflight-hub-minimal-upgrade.mjs --runtime <停写快照>`**（非零即阻断：保留 worktree 人工核对在途父子任务，不迁移不切新代码），通过后再跑迁移脚本 `--dry-run` → `--yes`，最后切新代码。
- 最坏情况：迁移脚本中途失败 → 停写、按 `runtime/.migration-backup-<ts>/` 还原目录与旧二进制/tag 回滚；旧 `.jsonl` 原文件只保留备份不覆盖。
- 历史数据风险：① 旧 12 状态里 `paused/blocked/exhausted/closing/interrupted` 全部有确定映射（§G.1），迁移后 `hub_status`/计划/归档保护口径统一按 7 状态；② 旧 `judgments.jsonl` 的 `rejected` 无法 1:1 表达为字段，按 §G.2 写 `note` 并保留备份；③ `.bak`/版本树/journal 已迁 `experience.jsonl`，`memory/history` 删除前备份；④ web 端历史数据/接口缓存需在 P5 同步替换，旧 `/api/hub/tree`、`/memory/history` 返回 404 前先在 UI 隐藏入口；⑤ `runtime/agents/.trash` 与 `incoming/` 迁移后清理，避免新代码再次读写。
- 回滚后新版本已产生的数据（7 状态事件、experience.jsonl）不保证旧版本可读：一次性大版本不回滚数据格式，只回滚代码时必须同时恢复备份。

## J. 阶段计划（每阶段可机检验收）

| 阶段 | 内容 | 可机检验收命令 |
|---|---|---|
| P1 任务模型 | `task-fold.ts` 7 状态/11 事件/`waitingFor`/`closing`/`interrupted`；删 debt/exec/outcome、预算/暂停字段、`PER_CARD_CAP`；`task-store.ts`/`task-format.ts`/`timer.ts`/`usage.ts` 更新；`HUB_LIMITS` 收敛（保留 `maxDepth`/`maxChildren`/`maxLive`/`maxAgents`/`maxRejects`） | `npm run check:hub-task-fold`、`npm run check:hub-state-truth`、`npm run check:hub-active-ms`、`npm run check:hub-usage`、`npm run check:hub-metrics`、`npm run typecheck` |
| P2 工具+权限 | 11 工具（删 say/roster/budget/memory、pause 重写、status roster、plan ops、decision 约束）；`can()` 全量替换旧守卫与 `orphanOf`；收件箱形状 | `npm run check:tools`、`npm run check:assembly`、`npm run check:hub`、`npm run check:hub-decisions`、`npm run check:hub-decision-clear`、`npm run check:hub-inbox`、`npm run check:hub-gate-messages`、`npm run check:hub-cancel-cascade` |
| P3 计划 | `plan.json` 清单化、`ownerTaskId`、删 judgments/rev/树/资源账；done/reopen/cancel/close 与级联；spawn 自动建计划（B）、verify 取用、accept 权限门 | `npm run check:hub-plan`、`npm run check:hub-plan-close`、`npm run check:hub-plan-fold`、`npm run check:hub-plan-binding`、`npm run check:hub-accept`、`npm run check:closing-driver` |
| P4 卡片/记忆 | 删 CARD fork 生命周期与 `fork-merge`/`memory-history`/`memory-integration`；`experience.jsonl` + 水位线 + 压缩 job + internal 任务；`hub_report.lessons[]` 单写者 | `npm run check:agent-card`、`npm run check:agent-card-templates`、`npm run check:agent-spec`、`npm run check:hub-memory-compaction`（新增）、`npm run check:tools` |
| P5 Web | `HubView` 7 状态/`waitingFor`/11 工具/决策 live pending；删 `MemoryHistoryTree` 与版本入口；`hub-status/hub-debt/hub-tone` 改口径；`build:web` | `npm run check:web`、`npm run check:web-hub-ui`、`npm run check:web-hub-debt`、`npm run check:session-archive-guard` |
| P6 提示词/文档 | `prompts.ts`/`PLAN_GUIDELINES`/`REPORT_GUIDELINES`/`SAY/BUDGET/MEMORY/ROSTER` 清理；`docs/known-issues.md`、`docs/roadmap.md`、`docs/README.md`、本 spec 状态更新；删除旧 `plan_hub-*.md` 并归档 | `npm run check:markdown`、`npm run check:docs-index`、`npm run check:reference`、`npm run check:agent-card-templates` |
| P7 全量验证 | 停写快照升级预检、迁移脚本 dry-run/重跑/回放；门禁 REGISTRY 与 `package.json` 清理；全量门禁与端到端回归 | `node scripts/gate.mjs --all`、`npm run typecheck`、按 §G.3 逐条执行 `node scripts/preflight-hub-minimal-upgrade.mjs --runtime <停写快照>`（0 歧义 / 0 错误）与五份 `node scripts/migrate-hub-minimal-<kind>.mjs --runtime <未迁移快照> --dry-run`（kind = tasks / plans / memory / cards / decisions，逐条执行）（0 error）与 `--yes` 重跑 0 变更、`node scripts/hub-task-fold-replay.mjs --runtime <未迁移快照> --old-tree <旧模型 checkout> --work <独立空沙箱>`、`node scripts/hub-plan-fold-replay.mjs --runtime <未迁移快照> --old-tree <旧模型 checkout> --work <独立空沙箱>`、`npm run check:hub-minimal-migrations`、`npm run check:docs-index` |


