# 判断层：append-only `judgments[]` 与第三态 `waived`

判断层原来是**一个值**：`step.acceptance = { state: 'accepted' | 'rejected', ... }`。
写一次就把上一次盖掉，事后没人回答得了「这一步判过几次、先后怎么变的」。

P1 起判断层跟事实层一样是 **append-only 日志**：

```ts
step.judgments: {
  at: number,                                  // 下判断的时间
  value: 'accepted' | 'rejected' | 'waived',   // 判断值
  by: 'main' | 'user' | 'migrated',            // 谁下的；migrated = 老计划读时补的
  reason?: string,                             // rejected / waived 必填
  ref?: string,                                // 可核对的引用（commit / 命令 / PR）
  rev: number,                                 // 写这条判断时的计划 rev
}[]

step.acceptance                              // 投影列，不是真相
```

三条硬约定：

1. **只追加，不改写、不删除。** 撤回判断 = 再追加一条新判断；第一条原文永远留着。
2. **`acceptance` 降级为投影**：「最后一条判断的投影」。唯一写入口是
   `plan-store.ts` 的 `appendJudgment()`，它同时写 `judgments` 和 `acceptance`。
   任何代码都不要单独改 `acceptance`。
3. **对外输出只认日志**：`hub_plan read`、close 前置检查、判断摘要都走
   `effectiveAcceptance(plan, stepId)` → `{ state, last, count }`。

## `hub_plan read` 的判断摘要

每个步骤多一行，能看出「判过几次」，不只有最后值：

```text
  判断：accepted（by main · 3 条记录 · 最后一条 2026-11-28T15:46）
```

## 第三态：`waived`（决定不做）

`waived` 是**判断**：这件事决定不做。它跟 `rejected`（做了但不算过）不是一回事。

- `hub_plan update step=<id> acceptance=waived reason=...`
- **`reason` 必填**：不写 → `E_PLAN_WAIVED_REASON`（报文：「waived 必须说明为什么不做」）。
- `waived` 是判断、**`skipped` 是生效状态**：`plan-derive.ts` 里某步
  `effectiveAcceptance === 'waived'` 且**没有活任务**（在跑 / 待验收）时，派生 `skipped`。
  于是 `derivePlanStatus` / `planNeedsClose` 自然把它当终态，计划能派生成 `done` 并可 close。
- 事实比判断强：这步还有任务在跑时先不收口，等它结束（`waived` 不会把没干完的活写成 `skipped`）。

`hub_plan close` 的门槛因此是「**每步都有终态判断**（accepted / rejected / waived）」，
错误码仍是 `E_PLAN_ACCEPTANCE`。

## 老计划读时归一（不批量改盘）

老计划只有 `acceptance`、没有 `judgments`。读的时候补一条：

```ts
{ by: 'migrated', value: <现有 acceptance.state>, at: <计划 updatedAt（没有用 close / created）>, rev }
```

- 内存里补，**不动盘**；下一次写入自然落新形态。
- 补的 `at` 用计划 `updatedAt`，不拿老的 `acceptance.at` 冒充（那是判断时间，不是迁移时间）。
- `effectiveAcceptance` 的结果与原来的 `acceptance.state` 一致。

## 计划级判断（P4：资源不清的豁免）

`resourcesWaived:{reason}` 不是步骤判断，而是**计划级判断**，跟步骤判断同一套 append-only 语义：

```ts
plan.judgments: { at, kind: 'resources-waived', value: 'waived', by, reason, rev }[]
```

- 只能通过 `hub_plan close ... resourcesWaived={reason}` 追加；`reason` 必填（否则 `E_PLAN_WAIVED_REASON`）；
- `hub_plan read` 显示一行：`资源：主脑决定不清资源（理由：…；by main · 时间）`；
- 跟步骤 waived 的区别：它表达「树 / 分支 / 会话不清了」，不改变任何步骤的生效状态
  （cleanup 步会另记一条 `by: 'system'` 的 waived 表示「资源已空 / 已豁免」）。

## 不变量：判断不碰事实层

判断只写 `runtime/hub/plans/<id>.json` 的 `judgments` / `acceptance` 投影，
**不写** `task.history`、不改任务状态。回归里是反向断言：反复判 rejected → accepted 后，
`task.history` 与判断前逐字相同。

## 回归

```bash
node scripts/check-hub-plan-judgments.mjs
```

覆盖：三次判断 = 3 条记录 / waived 缺 reason / waived → skipped 且可 close /
老计划 `by: 'migrated'` / 全 waived → 计划 `done` / 判断不动 `task.history` /
撤回是追加不是覆盖。
