# 判断：`judgments.jsonl`（append-only）与第三态 `waived`

判断层原来是**一个值**（`step.acceptance`）：写一次盖掉上一次，事后没人回答得了「这一步判过几次、
先后怎么变的」。2026-12 重写把它落成**只追加的日志**：

```
runtime/hub/plans/<planId>/judgments.jsonl   一行一条，永不改写、永不删除
```

四种记录（`kind`）：

```ts
{ kind: 'acceptance', step, value: 'accepted'|'rejected'|'waived', reason?, evidence?, at, by, rev }
{ kind: 'structure',  op: 'add'|'drop', step, reason, at, by, rev }
{ kind: 'close',      outcome: 'done'|'blocked'|'cancelled', reason, evidence?, resourcesWaived?, at, by, rev }
{ kind: 'cleanup',    ledger: { baseHead, removed[], skipped[], blocked[] }, at, by, rev }
```

细节对照见 [`hub-plan-storage.md`](./hub-plan-storage.md)。三条硬约定：

1. **只追加，不改写、不删除。** 撤回判断 = 再追加一条新判断；第一条原文永远留着。
2. **没有投影列。** 盘上没有 `step.acceptance`：读的时候 `plan-fold.ts` 的
   `effectiveAcceptance(judgments, stepId)` 现算 `{ state, last, count, by, at, reason, evidence }`。
3. **对外输出只认日志**：`hub_plan read`、close 前置检查、`/api/hub` 都是同一份 fold 输出；
   每一步还带 `why`（参与的行号 + 任务事实 + 一句话），见 `docs/hub-plan-storage.md` §3。

## `hub_plan read` 的判断摘要

每个步骤多一行，能看出「判过几次」，不只有最后值：

```text
  判断：accepted（by main · 3 条记录 · 最后一条 2026-11-28T15:46）
```

## 第三态：`waived`（决定不做）

`waived` 是**判断**：这件事决定不做。它跟 `rejected`（做了但不算过）不是一回事：

- `rejected` 必须写 `reason`（到底要改什么）→ 生效状态 `blocked`；
- `waived` 必须写 `reason`（为什么不做）→ 这一步**没有活任务时**生效 `skipped`；
- 一步被 `waived` 后再判 `accepted` / `rejected` 都只是再追加一条，当前值 = 末条。

## 资源豁免（close 的一条判断）

`hub_plan close ... resourcesWaived={reason}` 不是第五种记录：理由是**写进 `close` 判断**的
`resourcesWaived` 字段（`reason` 必填，否则 `E_PLAN_WAIVED_REASON`）。

- `hub_plan read` 显示一行：`资源：主脑决定不清资源（理由：…）`；
- 跟步骤 waived 的区别：它表达「树 / 分支 / 会话不清了」，不改变任何步骤的生效状态
  （cleanup 步会另记一条 `by: 'system'` 的 waived 表示「资源已空 / 已豁免」）。

## 不变量：判断不碰事实层

判断只写 `judgments.jsonl`，**不写** `task.history`、不改任务状态。回归里是反向断言：
反复判 rejected → accepted 后 `task.history` 与判断前逐字相同。

另外，`evidence` 是「这条判断的依据」，只能跟判断一起写：`hub_plan update step=… evidence=[…]`
单独传 → `E_PLAN_EVIDENCE`（不在步上留第二份）。

## 回归

```bash
node scripts/check-hub-plan-judgments.mjs
```

覆盖：三次判断 = 3 行 JSONL（`plan.json` 里没有任何状态字段）/ waived 缺 reason /
waived → skipped 且可 close / 旧格式计划不加载（交给迁移）/ 全 waived → 计划 `done` /
判断不动 `task.history` / 撤回是追加不是覆盖 / evidence 只能跟判断一起写 / 坏行整份不收。
