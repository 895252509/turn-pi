# 三层状态模型（P3：事实 / 进度 / 判断）

计划以前只有一套状态：主脑在 `hub_plan update` 里手写。手写状态会跟现实漂：任务还在跑、
步骤写着 done；班次被重启打断、计划还停在 running。P3 把状态拆成三层，**每层只有一个来源**：

| 层 | 落在哪 | 谁写 | 用来回答 |
| --- | --- | --- | --- |
| 事实 | `task.history`（`runtime/hub/tasks/<id>.json`） | **只有系统**（状态机自动追加） | 这个任务发生过什么 |
| 进度 | `step.progress`（读时投影，不落盘） | 纯函数从事实算 | 这一步干到哪了、算不算干完 |
| 判断 | `step.judgments`（append-only）+ `step.acceptance`（投影） | 主脑 / 人（`hub_plan update acceptance=...`） | 这一步过没过 / 做不做（判过几次见 `docs/hub-plan-judgments.md`） |

一句话：**事实不撒谎，判断不乱写，进度不拍脑袋。**

## 1. 事实层：`task.history`

`server/hub/task-store.ts`：

```ts
interface TaskHistoryEntry {
  t: number;                                  // 这次迁移的墙钟
  s: TaskStatus;                              // 迁移到哪个状态
  by: 'system' | 'worker' | 'main' | 'user' | 'migrated';
  ref?: string;                               // 'process-restart' | 'turn#12' | PR URL ...
  reason?: string;                            // 主脑/人的显式动作必填
}
task.history: TaskHistoryEntry[];             // 最近 20 条（首条常驻）
task.status: TaskStatus;                      // 只读投影 = history.at(-1).s
```

规则（都是硬约定，别绕）：

- **history 只由系统追加。** 任何状态迁移（`transition()`，以及直接写 `status` 的路径）都会自动补一条；
  `by` 由调用方给，默认 `system`。主脑/人推进时必须写 `reason`（否则 `E_HISTORY_REASON`）。
- **主脑的意见永远进 `step.judgments`，不进 history。** 事实层记的是「发生了什么」，
  「我觉得这算不算过」是判断，追加到 `step.judgments`（`acceptance` 只是它的投影）。
- `ref` 能从 `error` 里认出 `process-restart` 就自动写上（重启打断是最常见的一类）。
- **`status` 是投影**：读旧数据（没有 history）时 `normalize` 合成一条
  `{ t: updatedAt ?? createdAt, s: status, by: 'migrated' }`，之后两个字段永不打假。
  末条跟顶层 `status` 对不上（半截写入 / 手改过盘）时补一条 `by: 'migrated'`，让投影回到盘上的事实。
- **上限 20 条**：超出时丢最旧的，但**首条常驻**——出问题了得能回答「这个任务从哪来」。
- **写串行化**：迁移是「读当前 → 追加事实 → 落盘」整段串行（模块级 promise 链），
  不是只串行写盘；否则并发迁移会读到同一份 current，把一个事件盖掉。

## 2. 进度层：`server/hub/plan-progress.ts`

纯函数、不碰 IO：同一份 history 一定算出同样的 progress。

```ts
type OutcomeClass = 'settled' | 'active' | 'cancelled-after-report' | 'cancelled-bare' | 'failed';
step.progress = {
  phase: 'idle' | 'active' | 'settled',
  counts: { done, failed, cancelledAfterReport, cancelledBare, running, awaitingAccept },
  tasks: [{ id, status, outcomeClass, lastAt }],
};
```

判定规则（写死、可测）：

| 任务状态 | outcomeClass |
| --- | --- |
| `done` | `settled` |
| `failed` | `failed` |
| `cancelled` 且**取消之前**出现过 `reported` | `cancelled-after-report`（被打断后人工收口，不算失败） |
| `cancelled` 且历史里出现过 merge 相关 `ref`（PR URL / merge commit） | `cancelled-after-report` |
| 其余 `cancelled` | `cancelled-bare` |
| 其它（running / reported / waiting / blocked / …） | `active` |

phase：没任务 = `idle`；全 `settled` = `settled`；其余 = `active`。
**派生值永不返回 `ready`**（P1 起的约定）：ready 是主脑对依赖的判断，任务事实推不出来。

计划级快照 `planProgress([...])` 把每步的 counts 汇总、phase 取最需要的那个；
没有任务的步骤（dispatch / accept 这类主脑步骤）自己有判断：`accepted` → settled、
`rejected` → active、`pending` → idle。`close.derivedAtClose` 就用这份快照
（`{ phase, counts, steps }`），**值必须来自投影，不许手填**。

**读路径同一套投影**：`/api/hub` 的 PlanView（`steps[].progress` / `steps[].acceptance`）与
`hub_plan read`、tree API 用的是同一套投影（`plan-progress.ts` 的纯函数），视图层不另写算法，
也不拿记录状态冒充进度。`plan-store.ts` 用 `planTaskLookup` 一次把任务表读成 map 再逐计划投影
（不让每个 step 各查一遍）；老数据没有 `taskIds` / `history`、或任务已删时降级成 `idle`，
缺 `acceptance` 时是 `pending`，接口不报错。

**步骤的任务集合（读侧唯一口径，`plan-derive.ts` 的 `stepTaskIds`）**：`step.taskIds` 非空就以它为准
（显式写了就是明确说「这一步就这些任务」，也能表达「故意不归这一步」）；为空则回落到**任务侧扫描**——
所有 `task.planId === plan.id && task.stepId === step.id` 的任务。为什么要有回落：`hub_spawn` 带
`planId` + `stepId` 时只把归属写在任务上（计划只由主脑和 ad-hoc 路径写），真计划里那一步的
`taskIds` 经常是空的。派生 / 进度计数 / tree 的 `tasks` / 「计划与任务对不上」检查都走这一个函数，
别在四处各写一遍（否则同一个任务会同时被说成 running 和 pending）。

## 3. 判断层：`step.judgments`（append-only）+ `step.acceptance`（投影）

判断是**日志**，不是单个值（详情见 `docs/hub-plan-judgments.md`）：

```ts
step.judgments = {
  at: number,
  value: 'accepted' | 'rejected' | 'waived',
  by: 'main' | 'user' | 'migrated',
  reason?: string,       // rejected / waived 必填
  ref?: string,
  rev: number,
}[];

// 投影列：= judgments 最后一条（不是真相，唯一写入口 appendJudgment）
step.acceptance = {
  state: 'pending' | 'accepted' | 'rejected' | 'waived',
  by: 'main' | 'user' | 'migrated',
  at: number,
  basedOnT: number,      // 下判断时这一步名下任务 history 的最新 t（没任务记 0）
  reason?: string,       // rejected / waived 必填
  evidence: string[],
};
```

- 判断**只能追加**，撤回 = 追加一条新判断；`acceptance` 只是最后一条的投影。
  对外输出（`hub_plan read`、close 前置、判断摘要）统一走 `effectiveAcceptance(plan, stepId)`。
- 默认 `pending`：新建计划里每一步都是 pending，**判断要逐步给**（不是计划级一个）。
- `hub_accept(task)` 顺手写该任务所属 step 的判断：`accepted`、`by: 'main'`、
  `basedOnT` 取该 step 名下任务 history 的最新 `t`。计划侧写失败只告警，不把已收完的任务打回去。
- `hub_plan update`：`acceptance=accepted|rejected|waived`（配 `reason` / `evidence`）。
  `rejected` 不写 `reason` → `E_PLAN_ACCEPTANCE`；`waived` 不写 `reason` → `E_PLAN_WAIVED_REASON`；
  `develop` / `merge` 判 `accepted` 但既没 `evidence` 也没 `note` → `E_PLAN_EVIDENCE`。
- `waived` = 决定不做（第三态）：该步没有活任务时派生 `skipped`，计划因此能收口。
- 老计划只有 `acceptance` 没 `judgments`：读时补一条 `by: 'migrated'`（不批量改盘）。
- 判据列表（「怎么算过」）是另一件事：存在 `step.criteria`（创建时的 `steps[].acceptance` 会搬进这里）。
  旧计划把判据存在 `acceptance` 字符串数组里，读的时候自动搬进 `criteria`。

### 步骤状态 = 投影

`step.status` 是「事实 + 判断」算出来的（`plan-derive.ts` 的 `deriveStepStatus`），
每次写盘时用最新任务事实刷一遍，读的时候还会再算一次派生值并排显示：

- 绑了任务：全 done → `accepted` 才是 `done`，`rejected` 是 `blocked`、没判断是 `awaiting_accept`；
  有 reported → `awaiting_accept`；有在跑 → `running`；停住 / 失败 / 取消 → `blocked`；
- 没任务：只看判断（accepted → done / rejected → blocked / pending → pending）；
- 判断是 `waived`（决定不做）且没有活任务：`skipped`（判断是 waived，生效状态是 skipped）。
- 步被 `dropStep` 软删（`step.removed` 有值，P2）：生效值直接 `skipped`（已不在范围内），
  `judgments` 原样保留，只是不再参与「计划全完成了吗」与 close 的 pending 检查。

事实比判断强：任务还在跑时，谁判 accepted 都不能把它变成 done。

## 4. `hub_plan update` 语义收紧

| 传什么 | 结果 |
| --- | --- |
| `status` | `E_PLAN_DERIVED`：状态由事实投影 + acceptance 决定，要表达判断请用 `acceptance` |
| `override` | `E_PLAN_OVERRIDE`：override 只保留读取兼容（旧记录仍会显示 `overrideStale`），不再接受新写入 |
| `acceptance` | 写判断层（见上） |
| `addStep` | 加一步（P2）：`{id?, kind, title, dependsOn?, acceptance?, verify?}` + **`reason` 必填**。
  id 省略按 kind 自动生成（`<kind>` / `<kind>-2` …，结果报新 id）；违规（kind / id 冲突 / dependsOn 不存在 / title 空）→ `E_PLAN_STRUCTURE`。
  加到全 done 的计划 = 重新打开范围（派生 `done` → `active`），新步立即需要一条终态判断 |
| `dropStep` | 软删一步（P2）+ **`reason` 必填**：步上写 `removed: {at,by,reason}`，`judgments` 一条不少；
  有活任务 → `E_PLAN_STEP_BUSY`，已 `done` → `E_PLAN_STEP_DONE`。结构日志记 `structureLog` |
| `verify` / `evidence` / `note` / `taskId` / `criteria` / `rev` | 照旧可写 |

`planStatus` 仍然可写（旧通道），不写时计划状态照旧由步骤投影推导。

## 5. 关计划的前置（`closePlan`）

四个条件按顺序判，缺哪个报哪个：

1. 所有 step 的 `acceptance.state !== 'pending'` → 否则 `E_PLAN_ACCEPTANCE`（报文列出还 pending 的 step id）；
   `kind === 'cleanup'` 的步骤**不参与这条检查**：它的完成条件就是资源账（第 4 条）。资源已空
   （或已 `resourcesWaived`，或 close 这一遍把它清空了）时按**事实**自动 `skipped`（系统记一条
   `by: 'system'` 的 waived）；资源非空就往下走 ④，不逼人先给 cleanup 下判断；
   已被 `dropStep` 软删（`step.removed`）的步也**不参与**这条：它已经不在范围内了；
2. 名下没有 `running` / `reported` 任务 → 否则 `E_PLAN_OPEN_TASKS`；
3. 子计划全部终态 → 否则 `E_PLAN_OPEN_CHILDREN`（P1.5 起的规则，不变）；
4. 资源账清空（P4）→ 否则 `E_PLAN_RESOURCES`：非空且没 `resourcesWaived` 时 close 会先尝试清理
   （已并入 base 的树 / 本地 / 远端分支 + 会话归档），清完还有剩的逐条列出（`ready` / `unmerged` /
   `dirty` / `remote-skip`，带树 id 与 tip）并拒绝关闭。

关的时候照旧落 `close.derivedAtClose`（进度层快照 phase + counts）与 `close.cleanup`
（清理快照 `{removed, skipped, blocked}`）；两者都是**事实**，`outcome` 才是判断。
细节见 `docs/hub-clean.md` 的「close 承担清理」。

## 6. 迁移（`scripts/hub-plan-status-migrate.mjs`）

```bash
node scripts/hub-plan-status-migrate.mjs                    # dry-run（默认）
node scripts/hub-plan-status-migrate.mjs --write            # 真落盘，写前备份到 /runtime/archive/
node scripts/hub-plan-status-migrate.mjs --runtime /workspace/turn-pi/runtime
```

- 任务没有 history → 补一条 `by: 'migrated'`（末条与 status 不符就追加，不覆盖已有事实）；
- 计划步骤：记录 `status === 'done'` **且**有证据 → `acceptance = accepted`（by `migrated`，
  reason 写明是迁移，`basedOnT` 取该步任务事实的最新 t）；其它一律留 `pending`，
  由主脑逐个补判断（脚本不替主脑站台）；
- 旧判据数组搬进 `criteria`；`rev` +1（迁移也是一次写入）；
- 幂等：二次执行输出 `changed: []`。

## 7. 检查

```bash
node scripts/check-hub-plan-status.mjs
# 覆盖：history 追加 / 上限 / 并发不丢；status === history.at(-1).s；四类 outcomeClass；
# 逐步 acceptance；update status → E_PLAN_DERIVED；close 的 E_PLAN_ACCEPTANCE / E_PLAN_OPEN_TASKS；
# hub_accept 写判断；迁移幂等。

node scripts/check-hub-plan-structure.mjs
# 覆盖：addStep / dropStep + structureLog（rev 锁 / 软删 / 加步把 done 拉回 active）。
```

相关：`docs/hub-plan-tree.md`（计划树 / 派生状态）、`docs/hub.md`（任务状态机）。
