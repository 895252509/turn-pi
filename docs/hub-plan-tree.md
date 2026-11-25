# 计划树（P1：schema + 派生状态 + 只读树 API）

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
- 主脑收到的是**收件箱汇总**（`hub_say` / 收尾报告），不是一张决策卡：建子计划不是「等用户拍板」的事。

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

### 本阶段不改写入路径

`hub_plan update` 仍能手写 `step.status`（记录值）；派生值只读、不写盘。
`hub_plan read` / `update` 的输出里两者**并排显示**：`记录 awaiting_accept / 派生 running`，
计划级别同理；不一致时在计划行标「记录值≠派生值」。这是 P2（强制依赖）的观察窗口。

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

## 9. 范围

- 不做：`hub_spawn` 的强 planId 校验、依赖强制（P2）、`closePlan` 递归释放（P4）、暂停冻结。
- 回归：`node scripts/check-hub-plan-tree.mjs`（派生 / override / 旧数据 / 树组装 / worktree 归属 / 路由注册）。
