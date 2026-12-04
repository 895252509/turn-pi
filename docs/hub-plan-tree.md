# 计划树（只读 API）

计划树把「父计划 → 步骤 → 子计划」拼成一棵能一眼看完的树，给 `GET /api/hub/tree` 与
`hub_plan read` 的读者用。**只读**：不写盘、不改任何状态。

> 2026-12 重写前，这份文档还写着 P1 的「记录值 + 派生值并排」「override 覆盖派生值」
> 「输入签名」「关闭时落 `derivedAtClose` 快照」——那些概念已经整层删除。现在树里每个状态
> 都只有一份来源：`server/hub/plan-fold.ts` 的 `foldPlan(structure, judgments, tasks)`。
> 存储布局与判断种类见 [`hub-plan-storage.md`](./hub-plan-storage.md)，状态规则见
> [`hub-plan-status-model.md`](./hub-plan-status-model.md)。

## 1. 父子关系

父子关系只看 `parentPlanId` / `parentStepId`（都在 `plan.json` 里）：

| 字段 | 含义 |
| --- | --- |
| `parentPlanId` / `parentStepId` | 子计划挂在父计划的哪个步骤下；顶层都是 `null` |
| `rootPlanId` | 树根 id，**创建时算好存下**（只用于树过滤）；父链查询走 `rootPlanIdFor` 现走一遍 |
| `createdBy` | `{ sessionId, taskId, agent }`；未知时 `null` |
| `context` | `{ workspaceId, delivery, baseRef, baseCommit, isolation, allowedAgents, depth, maxFanout, credentialScopes }`；未知时 `null` |
| `template` | 模板名（默认等于 delivery） |

`context.baseCommit` 是**快照**：创建时调用方给什么就存什么，没给就是 `null`。
读计划时**绝不 `git rev-parse HEAD`**——否则「这个计划基于哪个 commit」会随 base 漂移。

`server/worktrees.ts` 的 `Worktree` 带 `planId` / `stepId` / `taskId`：`createWorktree()` 可以带，
`bindWorktreeSession(id, sessionId, link)` 也可以补；派活落在 worktree 上时 `spawn.ts` 把三者写进注册表。

### 子计划

- 建子计划要同时给 `parentPlan` + `parentStep`；不需要审批，但受父计划 `context.maxDepth` /
  `maxFanout` 限制（`E_PLAN_DEPTH` / `E_PLAN_FANOUT`）；
- 子计划建好后给**父计划的主脑会话**发一条收件箱 `system` 消息（`msg-plan-child-<新计划 id>`）：
  谁建的、挂在哪个 step、goal 摘要、几步、父计划还有几个子计划。只汇总不阻塞，发不出去只写 stderr；
- **所有权**：带 `createdBy.taskId` 的班次只能在自己正在执行的步骤下开子计划（`E_PLAN_FORBIDDEN`）；
  主脑 / 人不受这条限制；
- 已关闭的计划不能再挂子计划（`E_PLAN_CLOSED`）；接替用 `supersedesPlanId`（只是历史链接，不是子节点）。

## 2. 树里的状态

树里的每个字段都来自 fold，没有第二份：

- `plan.status`：有 `close` 判断 → `close.outcome`；否则每步都 `done|skipped` → `done`；
  有 `blocked` 且没有 `running` → `blocked`；其余 `active`；
- `step.status`：判断 + 任务事实算出来的（规则见 `docs/hub-plan-status-model.md` §3）；
- `step.tasks`：这一步名下的任务（任务侧归属 `task.planId` + `task.stepId`，排好序），
  带 `tokens` / `worktreeId` / `activeMs`；
- `needsClose`：所有步终态但还没关（只提示，**绝不自动关**）；
- `closed`：有没有 `close` 判断。

`assemblePlanTree(plans, tasks, options)` 是纯函数（测试可直接喂夹具）；
IO 只在 `readPlanTree({ rootPlanId?, includeDone? })` 里发生：它 `listPlans` + `listTasks` 各读一次
（默认 500 计划 / 1000 任务，树是给人看的，不是分页接口）。默认不输出已关闭 / 派生 `done` 的计划，
`includeDone: true` 才给。

挂不回任何步骤的子计划（缺 `parentStepId`，或那一步已被 `dropStep` 软删）**不丢**：放在计划级
`node.plans` 里，读的人能看见「有个子计划在这儿，但它挂不上任何步骤」。

## 3. 检查

```bash
node scripts/check-hub-plan-tree.mjs
# 覆盖：deriveStepStatus 规则表 / derivePlanStatus / 结构缺可选字段的默认值 /
#       树组装（父子嵌套到步骤、orphan 不丢、includeDone、rootPlanId 过滤）/ read 只有一个状态口径。
```

相关：`docs/hub-plan-storage.md`（布局 / 判断 / 迁移）、`docs/hub-plan-status-model.md`（状态规则）、
`docs/hub.md`（任务状态机）。
