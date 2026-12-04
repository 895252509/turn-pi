# 中枢页：「状态词」与「等谁」

> 适用范围：任务列表的任务徽标、计划步骤上的任务链接（`web/src/components/HubView.tsx`）。
> 真相：`server/hub/task-fold.ts`（事件日志 fold 出的三个字段）；展示口径：`web/src/lib/hub-debt.ts`。

## 1. 两件事，别混成一个词

- **状态词 = 投影**：`word` 是 `TaskView.status`（旧 `TaskStatus` 的 12 个名字）的中文名，
  由 `(debt, exec, outcome)` 现算、**不落盘**。它只回答「停在哪」。
- **等谁 = `debt.owedBy`**：`main` / `user` / `budget` / `system` / `executor`，配 `debt.actions`
  （`send` / `answer` / `budget` / `accept` / `merge` / `cleanup` / `resume` / `decide` / `fix` / `execute`）
  才回答「该谁动手、下一步怎么做」。
- 同一个状态词可能欠不同的人：同样是「等决策」，主脑欠的是「派活者决策」，人欠的是「用户决策」。
  **页面不许按状态词猜 owedBy**（`scripts/check-web-hub-debt.mjs` 有反向断言，会真红）。
- **零依赖纯函数**：`hub-debt.ts` 不 import 任何模块（不引状态词表、不引颜色、不碰 React），
  输入只有 `debt` / `exec` / `final`，输出 `{word, who, next}`。所以它能不能在 node 里被
  `scripts/check-web-hub-debt.mjs` 直接跑、投影表改了会不会跟着漂，都只看这一个文件。

## 2. 映射（12 个情形 → 徽标文案）

| 情形（投影） | word · who | next（只放 tooltip） |
| --- | --- | --- |
| `queued` | 排队 · 等系统起会话 | 系统会自动起会话，不用催 |
| `running` | 在跑 · 执行中 | 等这一轮跑完 |
| `paused` | 已暂停 · 等主脑恢复 | hub_send 一句就能续 |
| `waiting` | 等决策 · 等主脑答 / 等你答 | 答完自动续跑 |
| `blocked` | 等决定 · 等你决定 / 等主脑决定 | 给出决定后解挂 |
| `exhausted` | 预算用尽 · 等你决定 | 加时 / 收尾 / 放弃 |
| `reported` | 待验收 · 等主脑验收 | 主脑验收通过后进收尾 |
| `closing` | 收尾中 · 系统在收尾 | 合并与清理自动跑，不用催 |
| `interrupted` | 已中断 · 等系统续跑 | 重启后自动续跑或补记账 |
| `done` | 完成 | —（不欠任何人） |
| `failed` | 失败 | — |
| `cancelled` | 已取消 | — |

`waiting` / `blocked` 的 owedBy 由事件细化（`asked.owedBy`、`blocked.owedBy`），表里是两种常见归属。

## 3. 未知就显示未知

- `debt` / `exec` / `outcome` 缺一个（旧服务、字段缺失）→ 徽标显示 **「未知（无状态依据）」**，`who` 不编。
- **不许**回落到状态词（旧服务给的 `paused` **不等于**「已暂停 · 等主脑恢复」），**不许**省略这一格。
- `debt: null` 是「明确不欠账」，`debt: undefined` 是「服务端没说」——两者不是一回事。

## 4. 颜色与位置

- 颜色只来自 `web/src/lib/hub-tone.ts` 的 `taskTone(exec / debt / outcome)`：在跑=强调、完成=绿、
  失败=红、冻结 / 要人决定=橙、停着等系统=灰、未知不上色。**颜色不是唯一信号**，文字自己就能读。
- 列表行显示 `word · who`；空间紧时至少保留 `word`，但 `title` 必须是 `word · who · 下一步`
  （`debtTooltip`）。回归：`node scripts/check-web-hub-debt.mjs`（`npm run check:web-hub-debt`）。
