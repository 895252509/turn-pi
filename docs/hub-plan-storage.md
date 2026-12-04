# 计划存储：结构 + 判断日志

2026-12 重写（基线 `461dafd`）：`server/hub/plan-store.ts` 从 2,075 行的「读写 + 状态推导混合体」
缩成「读结构 / 追加判断 / 原子写 / rev 乐观锁 / 列表分页」；状态推导整层搬到
`server/hub/plan-fold.ts`（纯函数），形状校验 / 文本格式搬到 `server/hub/plan-format.ts`。**磁盘上不再有任何状态字段**，也没有「记录值」可跟派生值对照。

## 1. 布局

```
runtime/hub/plans/<planId>/plan.json       结构（要干什么）
runtime/hub/plans/<planId>/judgments.jsonl 判断（谁在什么时候说了什么，一行一条，只追加）
runtime/hub/tasks/<taskId>.json            事实（状态机 + planId / stepId 归属）
```

一次计划写入 = 追加若干判断行（先落，账本不可重建）+ 原子换 `plan.json`（tmp → rename，`rev` +1）。
「读快照 → 改 → 落盘」整段串行，写队列里再核一次 `rev`（对不上 → `E_PLAN_STALE`，不静默覆盖）。

`plan.json` 的形状见 `docs/hub-plan-status-model.md` §1。要点：
`steps[]` 只有 `id / kind / title / owner / dependsOn / criteria / verify / note / removed?`；
`rev` / `updatedAt` / `nudgeAt` / `rootPlanId` / `template` 是运维字段（不是状态）。

## 2. 判断种类

| `kind` | 字段 | 谁写 | 说明 |
| --- | --- | --- | --- |
| `acceptance` | `step, value(accepted\|rejected\|waived), reason?, evidence?, at, by, rev` | 主脑 / 人 / `system` | 这一步过没过。生效判断 = 该步末条 |
| `structure` | `op(add\|drop), step, reason, at, by, rev` | 主脑 / 人 | 加 / 软删一步（`reason` 必填） |
| `close` | `outcome, reason, evidence?, resourcesWaived?, at, by, rev` | 主脑 / 人 / worker | 这个计划算什么结果 |
| `cleanup` | `ledger{baseHead, removed[], skipped[], blocked[]}, at, by, rev` | close 执行方 | 关那一刻做了什么清理 |

- `by`: `main` / `user` / `worker`（只在 close）/ `system`（按事实自动记）/ `migrated`（迁移翻译）。
- 缺失字段有默认值（`at=0`、`rev=1`）；坏行 / 不认识的记录 → **整份计划不加载**（不静默丢一行判断）。
- 顺序：文件和内存都按追加顺序；读的时候只有「同类末条」有意义（`effectiveAcceptance` /
  `close` / `cleanup`），所以顺序不影响视图语义。

## 3. fold 规则

`foldPlan({ structure, judgments, tasks }) → PlanView`（`PlanStepStatus` /
`EffectiveAcceptance` / `derivedPhase` / `derivedStatus` 都在这里）。规则的完整表格见
`docs/hub-plan-status-model.md` §3；一句话概括：

```
status(step) = deriveStepStatus(removed?, 末条 acceptance, 任务状态集合)
status(plan) = close ? close.outcome : derivePlanStatus(每步状态)
```

任务集合 = 任务侧归属（`task.planId === plan.id && task.stepId === step.id`），计划侧不存第二份。

## 4. 迁移（旧格式 → 新布局）

```bash
node scripts/migrate-hub-plans.mjs                      # dry-run（默认）：只打印会发生什么
node scripts/migrate-hub-plans.mjs --yes                # 真落盘（写前逐个备份）
node scripts/migrate-hub-plans.mjs --plan <planId>      # 只迁一个
node scripts/migrate-hub-plans.mjs --runtime <PI_RUNTIME_DIR>
```

翻译对照（只翻译盘上**已有**的记录，不替主脑补判断）：

| 旧 | 新 |
| --- | --- |
| `plans/<id>.json`（平铺） | `plans/<id>/plan.json` + `judgments.jsonl`（旧文件 rename 成 `<id>.bak-<ts>`） |
| `steps[].status` | 丢掉（状态不落盘） |
| `steps[].acceptance{state,by,at,evidence}` | 一条 `acceptance` 判断（`state=pending` 不翻译） |
| `steps[].judgments[]` | 原样搬成 `acceptance` 判断（`ref` → `evidence`） |
| `steps[].evidence` | 并入最后一条 `accepted` 判断（它自己没有证据时）；没有 accepted 判断则留备份 + 报告 |
| `steps[].note` / `criteria` / `verify` | 留在结构里 |
| `steps[].taskIds` / `taskId` | 丢掉（归属只看任务侧；不一致的会在报告里逐条列） |
| `structureLog[]` | `structure` 判断 |
| `close{…}` / `close.cleanup` | `close` 判断 / `cleanup` 判断 |
| `judgments[resources-waived]` | 并进 `close` 判断的 `resourcesWaived` |
| `close.derivedAtClose` / `adhoc` / `status`（计划级） | 丢掉（不落进度快照；adhoc 是退役写法） |

纪律：

- **默认 dry-run**，`--yes` 才写；写前备份（平铺文件 → `<planId>.bak-<ts>`；目录内旧格式 →
  `plan.json.bak-<ts>`）；
- **幂等**：已是新格式的计划输出 `skip: already-new`，再跑一次「需要迁移 0」；
- **不留兼容层**：新代码读不到旧格式时会吵一声并跳过（提示跑迁移），不猜。

任务侧另有 `scripts/hub-plan-status-migrate.mjs`（给历史任务补 `history`），两者互不重叠：
一个只管计划文件，一个只管任务文件。

## 5. 回滚

1. 停服务（迁移只在停机窗口跑）；
2. 把 `plans/<id>/` 整个目录移走，`<id>.bak-<ts>` 改回 `<id>.json`；
3. 回到重写前的 commit（`git checkout <旧 commit> -- server/hub/ docs/ scripts/`）；
4. 旧代码只认平铺 `<id>.json`，所以第 2 步做完就恢复原状；`judgments.jsonl` 留着不碍事。

## 6. 验证

```bash
node scripts/check-hub-plan-fold.mjs          # fold 纯函数 / 迁移幂等 / 隔离实例端到端
node scripts/hub-plan-fold-replay.mjs \
  --runtime /workspace/turn-pi/runtime --old-tree <base HEAD 的 checkout>
# 真实语料回放：旧实现与新 fold 各算一份投影，逐条列差异（差异要人工解释，不是自动判对错）
```
