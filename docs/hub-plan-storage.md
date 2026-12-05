# 计划存储：两个历史，只追加

2026-12 重写（基线 `461dafd`）：`server/hub/plan-store.ts` 从 2,075 行缩到 1,050 行的
「读结构 / 追加判断 / 原子写 / rev 乐观锁 / 列表分页」；状态推导整层搬到 `plan-fold.ts`（纯函数），
形状校验 / 文本格式搬到 `plan-format.ts`。

## 0. 地基：两个历史是唯一真相

```
plans/<planId>/plan.json       结构（步骤 / 依赖 / 判据 / removed）—— 会被编辑的文档
plans/<planId>/judgments.jsonl 判断（acceptance | structure | close | cleanup）—— 只追加
tasks/<taskId>.json            事实（status + history + planId / stepId）—— 状态机写的
```

原来三份计划历史合并成一个文件：步骤判断、`structureLog`、资源豁免都是 `judgments.jsonl` 里
`kind` 不同的行；`PlanClose` 原来是覆盖写的字段，现在是一条 `kind:'close'` 行。查「这步为什么被删了」
不用翻两个文件。

三条硬约束：

1. **只追加**：修改历史 = 违约。撤销 = 追加补偿条目（`waived` / 再判一次），旧条目永远留着。
2. **不落盘快照**：没有 `state.json` / `derivedAtClose` / `status` 缓存。快照是第二份真相，必然漂移；
   要提速只能进程内缓存（进程死即失效）。
3. **原子追加**：`judgments.jsonl` 是 `open('a') → write → fsync → close`，不「读整份 → 改 → 写回」
   （那样并发必丢更新，K19 的根源）。`plan.json` 是文档，`write tmp → fsync → rename` 整份换；
   两者在同一个串行写队列里，且写盘那一步与任务事件日志共用 `server/hub/store-io.ts` 的 `writeAndSync`。

> **任务侧同构已完成**（2026-12，`docs/hub-task-storage.md`）：`tasks/<taskId>.jsonl` 只追加事件，
> `status` / `debt` / `exec` / `outcome` 全部由 `task-fold.ts` 现算，盘上没有 `status` 字段。
> 计划侧读任务事实的方式没变（它读的就是 fold 出来的 `task.status`），所以本文里的
> 「任务状态」仍指那份**投影**，不是记录值。

## 1. 布局与写入

一次计划写入 = 追加若干判断行（先落：账本不可重建）+ 原子换 `plan.json`（`rev` +1）。
「读快照 → 改 → 落盘」整段串行，写队列里再核一次 `rev`（对不上 → `E_PLAN_STALE`，不静默覆盖）。
`plan.json` 只有结构字段：`id / goal / delivery / parentPlanId / parentStepId / supersedesPlanId /
createdAt / updatedAt / createdBy / context / template / rootPlanId / rev / nudgeAt / steps[]`；
`steps[]` = `id / kind / title / owner / dependsOn / criteria / verify / note / removed?`。
`status` / `acceptance` / `judgments` / `close` / `structureLog` / `taskIds` / `override` 一个都没有。

## 2. 判断种类（`judgments.jsonl`）

| `kind` | 字段 | 谁写 |
| --- | --- | --- |
| `acceptance` | `step, value(accepted\|rejected\|waived), reason?, evidence?, at, by, rev` | 主脑 / 人 / `system` |
| `structure` | `op(add\|drop), step, reason, at, by, rev` | 主脑 / 人 |
| `close` | `outcome, reason, evidence?, resourcesWaived?, at, by, rev` | 主脑 / 人 / worker |
| `cleanup` | `ledger{baseHead, removed[], skipped[], blocked[]}, at, by, rev` | close 执行方 |

`by`: `main` / `user` / `worker`（只在 close）/ `system`（按事实自动记）/ `migrated`（迁移翻译）。
缺失字段有默认值；坏行 / 不认识的记录 → **整份计划不加载**（不静默丢一行判断）。

## 3. fold 与审计视图

`foldPlan({ structure, judgments, tasks, judgmentLines }) → PlanView`。规则的完整表格见
`docs/hub-plan-status-model.md` §3；这里只记形状：

```
status(step) = deriveStepStatus(removed?, 末条 acceptance, 任务状态集合)
status(plan) = close ? close.outcome : derivePlanStatus(每步状态)
step.why     = { judgments:[{line,kind,at,by,summary}], facts:[{taskId,status}], summary }
plan.why     = close / cleanup 那两行（没关就是空）
```

- **行号是真的**：store 解析日志时连行号一起记、追加时继续编号；`hub_plan read` 打
  「依据 judgments.jsonl:N」，`/api/hub` 原样下发（前端可先只渲染末条，数据必须给全）。
- 真实语料：310/329 步有依据行或任务事实；其余 19 步是 pending 且没有判断 / 没有任务
  ——「没有依据」本身就是答案。

## 4. 迁移（旧格式 → 新布局）

```bash
node scripts/migrate-hub-plans.mjs                   # dry-run（默认）
node scripts/migrate-hub-plans.mjs --yes             # 真落盘（写前逐个备份）
node scripts/migrate-hub-plans.mjs --plan <planId>   # 只迁一个
```

翻译对照（只翻译盘上**已有**的记录，不替主脑补判断）：

| 旧 | 新 |
| --- | --- |
| `plans/<id>.json`（平铺） | `plans/<id>/plan.json` + `judgments.jsonl`（旧文件 rename 成 `<id>.bak-<ts>`） |
| `steps[].status` | 丢掉（状态不落盘） |
| `steps[].acceptance{state,…}` | 一条 `acceptance` 判断（`state=pending` 不翻译） |
| `steps[].judgments[]` | 原样搬成 `acceptance` 判断（`ref` → `evidence`） |
| `steps[].evidence` | 并入最后一条 `accepted` 判断（它没有证据时）；没有 accepted 判断 → 报告 + 留备份 |
| `steps[].note` / `criteria` / `verify` | 留在结构里 |
| `steps[].taskIds` / `taskId` | 丢掉（归属只看任务侧；不一致的逐条报告） |
| `structureLog[]` | `structure` 判断 |
| `close{…}` / `close.cleanup` | `close` 判断 / `cleanup` 判断 |
| `judgments[resources-waived]` | 并进 `close` 判断的 `resourcesWaived` |
| `close.derivedAtClose` / `adhoc` / `status` | 丢掉（不落快照；adhoc 是退役写法） |

纪律：默认 dry-run、`--yes` 才写、写前备份、幂等（已是新格式 → `需要迁移 0`）、
读不懂就停（不留兼容层）。任务侧另有 `scripts/hub-plan-status-migrate.mjs`（只补 `history`）。

部署顺序（顺序错了只能回滚）：

1. **迁移窗口内不许写计划**（主脑 / 收尾流水线都停）——写进来的判断会落在旧文件上，跟翻译抢同一份盘。
2. `migrate-hub-plans.mjs --yes` 落盘，立刻复跑 dry-run（应为 `需要迁移 0`）。
3. **必须重启**：plans 只在进程启动时 `loadPlans()` 一次，没有热加载路由。
4. 重启后先核 `/api/hub` 的计划条数，再恢复写。

## 5. 回滚

1. 停服务（迁移只在停机窗口跑）；2. 把 `plans/<id>/` 移走，`<id>.bak-<ts>` 改回 `<id>.json`；
3. `git checkout <旧 commit> -- server/hub/ docs/ scripts/`。旧代码只认平铺文件，第 2 步做完即恢复。

## 6. 验证

```bash
node scripts/check-hub-plan-fold.mjs          # fold 规则 / why 行号 / 迁移幂等 / 隔离实例端到端
node scripts/hub-plan-fold-replay.mjs --runtime /workspace/turn-pi/runtime --old-tree <base HEAD 的树>
# 旧实现 vs 新 fold 逐条 diff，每条带 why（judgments.jsonl:N），并核对 cited 行真能读到
```
