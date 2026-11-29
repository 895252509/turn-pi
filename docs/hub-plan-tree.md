# 计划树（P1：schema + 派生状态 + 只读树 API；P1.5：计划终态化）

计划以前是一张扁平清单：一个计划、几步、主脑手写状态。P1 让它**能嵌套、能扇出、
能被一棵树看全**，并把步骤状态改成「记录值 + 派生值」两套并排。本阶段**只做
schema、派生规则、只读树 API、回填**；强制依赖（P2）和 `closePlan` 递归释放（P4）不在里面。

## 1. 数据结构

`server/hub/plan-store.ts`：

| 字段 | 含义 |
| --- | --- |
| `parentPlanId` / `parentStepId` | 子计划挂在父计划的哪个步骤下；顶层都是 `null` |
| `rootPlanId` | 树根 id，**创建时算好存下**（查询不递归）；旧计划加载时默认 = 自己 |
| `createdBy` | `{ sessionId, taskId, agent }`；旧计划读作 `null` |
| `context` | `{ workspaceId, delivery, baseRef, baseCommit, isolation, allowedAgents, depth, maxFanout, credentialScopes }`；旧计划读作 `null` |
| `template` | 模板名（默认等于 delivery） |
| `steps[].taskIds` | 这一步绑定的任务（可多个 = 扇出） |
| `steps[].taskId` | **读取兼容字段** = `taskIds[0]`；写盘只写 `taskIds` |
| `steps[].override` | `{ status, reason, basedOn, by, at }`，见 §3 |

`context.baseCommit` 是**快照**：创建时调用方给什么就存什么，没给就是 `null`。
读计划时**绝不去 `git rev-parse HEAD`**——否则「这个计划基于哪个 commit」会随 base 漂移。

`server/worktrees.ts` 的 `Worktree` 增加 `planId` / `stepId` / `taskId`：`createWorktree()`
可以带，`bindWorktreeSession(id, sessionId, link)` 也可以补。派活落在 worktree 上时，
`spawn.ts` 会把 `task.planId / task.stepId / task.id` 写进注册表。旧数据没有这些字段，读作 `undefined`。

### 子计划

子计划**不需要审批**，条件合适可以主动创建（主脑或 worker 都行），约束是：

- `parentPlanId` 与 `parentStepId` 必须成对出现，父计划、父步骤都得存在；
- `depth` = 父计划 `context.depth + 1`，超过父计划 `context.maxDepth`（缺省 `PI_HUB_PLAN_MAX_DEPTH=2`）→ `E_PLAN_DEPTH`；
- 同一父计划的子计划数超过 `maxFanout`（缺省 `PI_HUB_PLAN_MAX_FANOUT=4`）→ `E_PLAN_FANOUT`；
- 建成功后父计划的主脑会话收到**一条收件箱汇总**（`kind: 'system'`），不是决策卡：建子计划不是「等用户拍板」的事。

### 子计划的所有权与不可增长

- **谁能建**：主脑 / 人（`createdBy.taskId` 为空）既能建顶层计划，也能给任意**未关闭**的父计划挂子计划；
  班次（`createdBy.taskId` 有值，= 这是班次在开计划）只能在自己正在执行的步骤下建：
  `input.parentPlanId` / `input.parentStepId` 必须与任务的 `planId` / `stepId` 完全一致，否则 `E_PLAN_FORBIDDEN`；
  任务没有计划归属（少见：手工建的任务）也一律拒。工具层的 `hub_plan create` 目前只给主脑（`assertOrchestrator`），
  所以这条主要是给 store / 将来的班次入口兜底。
- **建在哪**：`parentPlanId` / `parentStepId` 成对、父计划存在且未关闭、深度与扇出不超限（见上面的拒码）。
- **能不能加 step**：加步骤是**结构增长**，P2 起有工具入口 `hub_plan update addStep={kind,title,...}+reason`
  （同时提供软删 `dropStep=<id>+reason`，见 §9.2.1；程序入口仍是 `updatePlan({ addStep / dropStep })`）；
  **退役前的** `adhoc: true` 计划（只读兼容，P0b 起不再产生新的）仍一律 `E_PLAN_ADHOC_LOCKED`——它是当年服务自动补的归属，
  要长大请新建正式计划（可用 `supersedes` 指向它）。普通计划加步时新步骤 id 不得与已有步骤（含已移除步）冲突，
  `dependsOn` 只能指向**已存在**的步骤，违规报 `E_PLAN_STRUCTURE`。
  老 adhoc 计划仍可正常 `close`，仍可写 `acceptance` / `evidence` / `verify` / `note`：那些是判断与证据，不是结构。
- **父计划关闭的前置**：`E_PLAN_ACCEPTANCE`（每步都下过判断）→ `E_PLAN_OPEN_TASKS`（没有 running / reported 的任务）
  → `E_PLAN_OPEN_CHILDREN`（没有未终态子计划），顺序就是检查顺序。
- **收件箱汇总**：`createPlan` 成功且 `parentPlanId` 存在时，给**父计划的主脑会话**（`parent.parentSessionId`）发一条
  `system` 消息（id `msg-plan-child-<新计划 id>`）：谁建的、挂在哪个 step、goal 摘要、几步、父计划还有几个子计划。
  只汇总不阻塞；发不出去只写 stderr 日志，不会让 `createPlan` 失败。

## 2. 派生状态

`server/hub/plan-derive.ts`，纯函数、不碰 IO。

步骤派生（`deriveStepStatus`），按优先级：

1. `taskIds` 为空 → `pending`；
2. 全部 `done` → `done`；
3. 任一 `reported` → `awaiting_accept`；
4. 任一在途（`queued` / `running` / `waiting` / `closing`）→ `running`；
5. 任一停住（`blocked` / `exhausted` / `interrupted`）→ `blocked`；
6. 任一 `cancelled` / `failed` → `blocked`（所以「全 cancelled」也是 `blocked`）；
7. 其余（任务找不到 / 状态不认识）→ `pending`。

**派生值永远不返回 `ready`**。`ready` 是主脑对「依赖满足了没有」的判断，任务状态推不出来；
硬造一个 ready 只会让「可以开工」变成假信号。

计划派生（`derivePlanStatus`）：全 `done`（含 `skipped`）→ `done`；任一 `blocked` 且没有 `running`
→ `blocked`；否则 `active`。空步骤列表 → `active`。

### 输入签名

override 的匹配、审计、复现都靠它，算法**写死**：

```
taskIds.map(id => id + ':' + status).sort().join(',')
```

找不到的任务记成 `missing`；空步骤签名是空串。

### 写入路径（P3 起）

`step.status` 从 P3 起**不能手写**：它由事实投影（任务 history → progress）+ 判断
（`step.acceptance`）算出来，`hub_plan update status` 直接报 `E_PLAN_DERIVED`，详见
[`hub-plan-status-model.md`](./hub-plan-status-model.md)。写盘时用最新任务事实刷一遍记录值，
读的时候再算一次派生值：`hub_plan read` 的输出里两者**并排显示**
（`记录 awaiting_accept / 派生 running`），不一致时说明盘上投影已经过期（见 `reconcile.ts` 的对账）。

## 3. override（覆盖派生值）

主脑和人都能覆盖**派生值**，但 `override` 必须带：

- `reason`：为什么盖（没有理由的 override 读取时直接丢弃）；
- `basedOn`：写 override 那一刻的输入签名；
- `status`：要生效的状态；`by` / `at` 记录谁、什么时候盖的。

**生效条件**：`override.basedOn === 当前输入签名`。命中就用 `override.status`。

**失效条件**：任务换了、任务状态变了、少了一个任务……签名一变就**自动失效**，回落到派生值。
失效时**不删除** override 记录，只在输出里标 `overrideStale: true`——删掉就没人知道
「谁什么时候盖过、为什么现在不生效了」。override 的写入通道不在 P1（P2 再做），
本阶段只保证 schema、判定与展示。

## 4. 新步骤 kind

`PlanStepKind` 扩到 `dispatch | develop | accept | merge | cleanup | review | investigate | verify | spike`。
模板仍是数据（`PLAN_TEMPLATES`），不要把 kind 写成类型分支。四种新 kind 的「什么算完成」：

| kind | 什么算完成 |
| --- | --- |
| `review` | 给出结论与依据（看了哪些文件/行、发现什么问题或没有），有意见时明确「改 / 不改」；不是「我读过了」 |
| `investigate` | 回答被问的问题，并写清证据（命令、日志、文件行）；查不出也要写「查了哪些、排除了什么」 |
| `verify` | 真跑了验证命令，贴退出码/关键输出；没跑就说没跑，不许用「应该没问题」代替 |
| `spike` | 探路有可丢弃的产出（脚本/分支/结论）并回答「值不值得做」；spike 的代码不要求合并 |

## 5. 暂停 = 安全点冻结（本阶段只记约定）

「暂停」不是随时打断：

- **停在哪**：当前工具调用返回之后、下一次模型调用之前；
- **怎么恢复**：新 turn + 断点摘要（做到哪、下一步、哪些状态已落盘）；
- 冻结**不实现**在 P1；P1 只把这个语义写下来，避免以后各自发明「暂停」。

## 6. 预算：共享、只记账

预算沿用现有 `PI_HUB_BUDGET_ENFORCE`（只记账、不硬停），子计划**不引入新的预算概念**。
树的统计归属靠 `rootPlanId`：一棵树的所有计划/任务算同一笔账，报表按 `rootPlanId` 聚合。

## 7. 只读树 API

`GET /api/hub/tree`（可选 `?rootPlanId=p-...`、`?includeDone=1`）：

```
{ plans: [ { id, goal, status, recordedStatus, parentPlanId, parentStepId, rootPlanId,
             createdBy, context, steps: [
               { id, title, kind, owner, status, recordedStatus, derivedStatus, overrideStale,
                 tasks: [ { id, agent, status, tokens, worktreeId, activeMs } ],
                 plans: [ …递归子计划… ] } ],
             plans: [ …挂不回步骤的子计划… ] } ] }
```

- 所有 `status` 都是派生值（`recordedStatus` 是手写值）；
- 默认不输出派生为 `done` 的计划，`includeDone=1` 才给；
- 只读：`readPlanTree()` 只调 `listPlans` / `listTasks`，不写盘、不改状态；
- 找不到任务时给一条 `status: 'missing'` 的占位，不悄悄丢。

组装是纯函数 `assemblePlanTree(plans, tasks, options)`（`server/hub/plan-tree.ts`），
测试直接喂假数据，不用起服务。

## 8. 回填（老数据）

```
node scripts/hub-plan-backfill.mjs                      # dry-run，逐条打印将发生的变更
node scripts/hub-plan-backfill.mjs --write              # 落盘；落盘前 cp 备份到 /runtime/archive/
node scripts/hub-plan-backfill.mjs --runtime /workspace/turn-pi/runtime
```

- 计划：补 `rootPlanId`（顶层 = 自己；有 `parentPlanId` 的顺着父链找根；父计划缺失时按根处理并警告）；
- worktree：用 `sessionId → 任务` 反查回填 `planId / stepId / taskId`，查不到就留空并列出来；
- 只改这几个字段，其它字节原样保留；默认 **dry-run**，`--write` 才写。

历史计划的**终态**用另一个脚本补（名单写死，见 `scripts/hub-plan-close-backfill.mjs`）：

```
node scripts/hub-plan-close-backfill.mjs               # dry-run（默认）
node scripts/hub-plan-close-backfill.mjs --write       # 写前备份到 /runtime/archive/
```

它给「PR 已合并、但 merge/develop 班次被重启打断后由主脑凭 refs 收口」的那批计划写 `close`：
`outcome: done`（主脑的判断）、`derivedAtClose`（当下派生值）、证据只从计划自己的步骤证据里取
（PR URL / merge commit），**取不到就不写，不编 hash**。

## 9. 计划终态化（P1.5）

**计划不是可生长的树**：原始目标完成 = 关闭；关闭后**不允许再挂 step / 任务 / 子计划**。
要接着干活 → **新计划 + `supersedesPlanId`**，不做「复活」。

活着（未关闭）的计划结构可变（P2，§9.2.1）：「可生长」= **加一步 / 软删一步，都要写 `reason` 并记结构日志**；
关闭之后同样一律只读。两件事不矛盾：§9 说的是**终态**，P2 说的是**终态之前**——加步到「各步都 done 但还没关闭」
的计划 = 重新打开范围（派生值从 `done` 回到 `active`）。

### 9.1 close：显式动作，绝不自动

```
hub_plan close plan=p-... outcome=done|blocked|cancelled reason=... evidence=[...]
```

- 谁关：主脑关**自己的**计划；人（`by: 'user'`）关任何计划；worker **只能关自己的子计划**（顶层 / 别人的 → `E_PLAN_FORBIDDEN`）。
- 落 `plan.close = { outcome, reason, evidence, derivedAtClose, cleanup, by, at }`：
  `outcome` 是**判断**（这件事算什么结果，主脑/人给），`derivedAtClose` 是关闭那一刻的**事实**
  （派生值），两者都留痕，谁也不能冒充谁。历史计划补录时会出现「`outcome: done` + `derivedAtClose: blocked`」——
  正是要留下「活儿干完了、但当时派生卡住了」这个事实。
- 展示：`closed:done` 之类，`PlanView.closed === true`；计划行前缀改成 `closed:<outcome>`，
  并附「关闭理由 / 关闭证据 / 关闭时派生 / 清理快照」。
- **P4 起 close 承担清理**：先派生计划名下的资源账（`server/hub/plan-resources.ts`，三条归属路径现算，
  不落第二份注册表），能删的删掉、删不掉的 `E_PLAN_RESOURCES` 拒绝关闭；`dryRun` 只报账，
  `resourcesWaived:{reason}` 落一条计划级判断（append-only，read 显示「主脑决定不清资源」）。
  三种 outcome 都要清账；老 cleanup 步在资源已空时自动 `skipped`。见 `docs/hub-clean.md`。
- **关闭后一律只读**：任何 `hub_plan update`（含 `note` / `acceptance` / `verify`）→ `E_PLAN_CLOSED`。
- 关闭不自动发生：全部步骤完成只在收件箱提醒一次（见 9.5）。

### 9.2 冻结拒码

| 码 | 什么时候 |
| --- | --- |
| `E_PLAN_CLOSED` | 向已关闭计划 `update`、建子计划、`hub_spawn` 带该 `planId`/`stepId`、再关一次 |
| `E_PLAN_OPEN_CHILDREN` | 子计划没全部终态时关父计划（报文列出还开着的子计划） |
| `E_PLAN_RESOURCES` | 计划名下还有资源（树 / 分支 / 会话），清理后仍有剩（未并入 / 脏树 / 缺凭据）；报文逐条列出 |
| `E_PLAN_WAIVED_REASON` | `resourcesWaived` 没写 reason（决定不清资源必须说为什么） |
| `E_PLAN_FORBIDDEN` | worker 关顶层（父）计划 / 关别人的子计划；班次在自己步骤之外建子计划 |
| `E_PLAN_ADHOC_LOCKED` | 给 `adhoc: true` 的计划加 step（结构增长；关闭 / 判断 / 证据不受影响） |
| `E_PLAN_CLOSE` | close 参数不合法（`outcome` 枚举、`reason` 必填） |
| `E_PLAN_SUPERSEDES` | `supersedesPlanId` 指向不存在、或**还没关闭**的计划 |
| `E_PLAN_STALE` | 带了 `rev` 但与磁盘不符（见 9.4） |
| `E_PLAN_STRUCTURE` | `addStep` / `dropStep` 结构不合法：`reason` 缺失、`kind` 不认识 / 与 delivery 不匹配、`title` 空、`id` 非法或与已有步（含已移除步）冲突、`dependsOn` 指向不存在的步、重复移除 |
| `E_PLAN_STEP_BUSY` | `dropStep` 的目标步还有**非终态任务**（`running` / `waiting` / `closing` / `reported` 等，终态只有 `done` / `failed` / `cancelled`）；报文列出还活着的任务 |
| `E_PLAN_STEP_DONE` | `dropStep` 的目标步**派生值已是 `done`**：做完的步不能删（删了就等于改写历史）；要表达「后面不做了」用 `acceptance=waived` |

结构变更（`addStep` / `dropStep`）与其它写一样受「已关闭 / adhoc / rev」三道闸门约束：
先查 `closed`（`E_PLAN_CLOSED`）、再拒 `adhoc`（`E_PLAN_ADHOC_LOCKED`）、再比 `rev`（`E_PLAN_STALE`）。

### 9.2.1 结构可变（P2）：`addStep` / `dropStep`

```
# 加一步：id 省略时按 kind 自动生成（verify / verify-2 / verify-3 …），结果里会告知新 id
hub_plan update plan=p-... addStep={kind:"develop", title:"并行开发 K14", dependsOn:["dispatch"], acceptance:["K14 已修并有回归"]} reason="并行 develop：K13/K14 合一个计划"

# 软删一步（保留判断与历史）
hub_plan update plan=p-... dropStep=verify-2 reason="已并入 develop"
```

- **`reason` 必填**：结构变更落 `plan.structureLog`（append-only）——
  `{ at, by, op: 'add'|'drop', step, reason, rev }`；`hub_plan read` 里显示成
  「结构变更：2026-11-28 + develop-6（并行 develop：K13/K14 合一个计划）」。
- **加步 = 重新打开范围**：加到「各步都 `done` / `skipped`」的计划，派生值从 `done` 回到 `active`，
  `[待关闭]` 提示消失；新步立即带验收义务（没有终态判断 → close 报 `E_PLAN_ACCEPTANCE`）。
  加步**不碰**已有步的 `judgments`（反向断言在 `scripts/check-hub-plan-structure.mjs` ③）。
- **`dropStep` 是软删，不是物理删**：步上写 `removed: { at, by, reason }`，`judgments` / `evidence` / 任务绑定
  全部保留（物理删掉判断记录违反「账本不可改」）；`read` 里显示成
  「- [已移除] verify-2 …」+「已移除（理由：已并入 develop · by main · …）」。
- 已移除的步**不参与**派生（生效值算 `skipped`），也**不参与** close 的「每步都有终态判断」检查：
  一个 `waived` 步被删掉后计划照旧能派生成 `done` 并正常关闭。
- 守卫（都是「先拒绝，不猜」）：
  - 目标步有活任务（非终态：`running` / `waiting` / `closing` / `reported` / `paused` …）→ `E_PLAN_STEP_BUSY`；
  - 目标步**派生值已是 `done`** → `E_PLAN_STEP_DONE`（做完的步不能删）；
  - `dependsOn` 指向不存在的步 / `kind` 不合法 / `title` 空 / `id` 冲突（含已移除步的 id）→ `E_PLAN_STRUCTURE`；
  - 已移除的步不再接任务：`hub_spawn` 带它的 `stepId` 报 `E_PLAN_STEP_STATE`。
- 回归：`node scripts/check-hub-plan-structure.mjs`（11 项：加步 / 自动 id / 重新打开 / 验收义务 /
  结构校验 / reason 必填 / busy / done / 软删 / waived 步被删 / rev 锁）。

### 9.3 supersedesPlanId

`hub_plan create` 支持 `supersedes`（落 `supersedesPlanId`）：只能指向**已关闭**的计划。
它**不是父子关系**——树里不当子节点，只在 read / tree 输出里作为 `history` 链接显示
（`PlanTreeNode.history`，read 里是「历史：接替已关闭的计划 p-...」）。

### 9.4 `owner=main` 步骤的派生 + rev 乐观锁

`dispatch` / `accept` 这类步骤没有 `taskIds`。以前它们恒为 `pending`，于是**任何 git 计划都派生不出 done**
（真实故障：五步全走完，派生仍是 active）。现在：`taskIds` 为空时，`evidence.length > 0` **且**
`status` 被显式写过（≠ `pending`）→ 派生 `done`；否则 `pending`。只有状态说 done、没有任何证据 → 仍然
`pending`：派生值不替主脑站台。

`HubPlan.rev` 每次写盘 +1。`hub_plan update` / `close` 可以带 `rev`：带了且与磁盘不符 → `E_PLAN_STALE`
（报文给出当前 rev，提示先 `read`）。不带 `rev` 保持旧行为（兼容老调用方）；`read` 输出里始终显示 `rev N`。
同一计划并发 `update` 互相覆盖（accept 的 done 被 cleanup 写回 pending）就是这么拦下来的。

### 9.5 待关闭提示（不硬拦）

- `hub_plan read` 与 `GET /api/hub/tree`：所有步骤**生效值**都是 `done` / `skipped` 但 `closed !== true`
  → 标 `[待关闭]`（`PlanTreeNode.needsClose`）。
- 服务启动时扫一次「已完成未关闭」的计划，在派活者收件箱留一条汇总；用 `plan.nudgeAt` 去重，**只提一次**
  （跟任务的 `nudgedAt` 一个写法）。**绝不自动关闭**：`outcome` 是判断，服务没有这个判断能力。

### 9.6 auto-sync：让服务自己跟上远端（`PI_HUB_AUTO_SYNC`）

以前每次合并都要一个班次去跑 `git merge --ff-only`，而 ff 会改 `server/**` → `node --watch` 重启
→ 执行它的班次当场死掉（现实里 4 次、3 次交付其实已经成功）。现在这件事由**中枢 ticker** 做
（ticker 不持有任何会话，重启就是重启）：

- 位置：`server/hub/auto-sync.ts`，注入 `startHubTicker` 的额外一跳（`createAutoSyncJob()`）；
- 守卫（**全部满足才动**）：`PI_HUB_AUTO_SYNC !== '0'`（默认开）、工作区不是只读、
  工作树完全干净（`git status --porcelain` 为空，没有白名单）、不在 merge / rebase / cherry-pick 中间态、
  HEAD 在分支上且有 upstream（`origin/<base>`）、HEAD 是 upstream 的祖先且确实落后；
- 动作：`git fetch` + `git merge --ff-only <upstream>`；
- 日志：成功 `[hub] auto-sync <ws> ok：…`，跳过 / 失败 `[hub] auto-sync <ws> 跳过|失败：…`；
- 间隔：`PI_HUB_AUTO_SYNC_MS`（默认 `60_000`，ticker 粒度是 60s，只能调稀）；
- 失败只记日志：不建决策卡、不改任务状态。ff 触发重启是**预期**的，重启后 ticker 继续。

## 10. ad-hoc 计划已退役（`adhoc` / `adhocReason` 只剩读兼容）

> **P0b（2026-11-28）起这条整段作废，留下的是读兼容说明。** 归属改成类型层必填
> （`spawnTask(binding, opts, caller)` 的 `SpawnBinding = {planId, stepId} | {direct:true}`），
> 运行期不再替谁自动建计划，也**不再默认绑第一个步骤**（推定已删）。

以前 `hub_spawn` 可以不带 `planId` 直接派活，服务就自动建一个 ad-hoc（即席）计划把任务挂进去
（单步 `id=task`、`kind` 跟 stage 对齐、`taskIds` 是第二笔写）。这条路**已经整条删掉**：
`createAdhocPlan` / `ADHOC_STEP_ID` / `ADHOC_REASON` / `createPlan({adhoc:true})` 都不在了。现在：

| 调用方给什么 | 结果 |
| --- | --- |
| `planId` + `stepId` | 正常派活（step kind 必须等于 task stage、计划 delivery 必须一致、计划必须 active 且未关闭） |
| 只给 `planId` | `E_PLAN_STEP_REQUIRED`，报文列该计划**所有未终态步骤**（id + kind + 派生状态）——哪怕只有一个候选也不替你选 |
| 什么都不给 | `E_PLAN_REQUIRED`，报文列**最近 3 个 active 计划**（id + goal 摘要） |
| 只有 `stepId` | `E_PLAN_STEP`（不知道是哪个计划） |
| 计划已关闭 | `E_PLAN_CLOSED`（跟 §9.2 一致，关闭后只读） |
| `{ direct: true }` | 显式声明「这次派活没有计划归属」（agent 模块直开对话那一支，任务 `planId/stepId` 留空） |

内部委派（收尾 `needs-worker` → `accept.ts` 的 `delegateClosingWorker`）**继承**父任务的
`planId` / `stepId`：解冲突是那个步骤下的活，不是新的一支。父任务是退役前派下的、没有归属时才退成 `direct`。

**读兼容**（现场的老计划文件里还带着这些字段，不批量改盘）：

```json
{
  "adhoc": true,
  "adhocReason": "hub_spawn 未指定 planId，自动建 adhoc 计划",
  "template": "adhoc",
  "steps": [{ "id": "task", "kind": "develop", "owner": "worker", "taskIds": ["t-..."] }]
}
```

- 读：`normalizePlan` 认出这两个字段，`plan.adhoc === true` 仍可判；`hub_plan read` 多一行
  `自动生成（adhoc，已退役写法）：<adhocReason>`。
- 写：`createPlan` 不再接受 `adhoc` / `adhocReason`（传了也不生效，新计划恒 `false` / `null`）。
- 加步骤：老 adhoc 计划仍一律 `E_PLAN_ADHOC_LOCKED`（结构增长与它无关）；判断 / 证据 / `note` / `close` 照旧。
- 回归：`node scripts/check-hub-plan-binding.mjs`（归属必填 / 缺参报错 / 委派继承 / 不再建计划 / 单卡闸门）+
  `node scripts/check-hub-adhoc.mjs`（读兼容与所有权守卫）。

## 11. 范围

- 不做：依赖强制（P2）、暂停冻结、关闭时的递归释放（P4；P1.5 只关自己，子计划必须各自终态）。
- 回归：`node scripts/check-hub-plan-tree.mjs`（派生 / override / 旧数据 / 树组装 / worktree 归属 / 路由注册）；
  `node scripts/check-hub-plan-close.mjs`（close / 冻结拒码 / supersedes / main 步骤派生 / rev 乐观锁 / 待关闭）；
  `node scripts/check-hub-adhoc.mjs`（adhoc 退役后的读兼容 + 计划所有权守卫）；
  `node scripts/check-hub-plan-binding.mjs`（`SpawnBinding` 必填 / `E_PLAN_REQUIRED` / `E_PLAN_STEP_REQUIRED` / 单卡恒 1）；
  `node scripts/check-hub-auto-sync.mjs`（auto-sync 守卫，不真跑 git）。
