# 任务存储：一份事件日志，只追加

2026-12 重写：`server/hub/task-store.ts` 从 1,476 行的「状态机 + 快照」缩成
「读事件 / 追加事件 / 原子写 / 索引 / 分页与计数」；状态推导整层搬到 `task-fold.ts`（纯函数），
事件格式与归一搬到 `task-format.ts`。

## 0. 地基：事件是唯一真相

```
tasks/<taskId>.jsonl   事件（created / started / froze / asked / reported / closed …）—— 只追加
```

以前磁盘上有一份 `status` + `history`：`status` 是「现在是什么」，`history` 是「怎么走到这儿的」。
两份一起写，迟早对不上（2026-11 真实的 `t-mwyt1ty5-b43f`：`status=cancelled` 但 `pausedAt`
还挂着、`pausedMs` 没累加）。现在只剩**一份**：事件。

三条硬约束：

1. **只追加**：`open('a') → write → fsync → close`，一行一条 JSON；不「读整份 → 改 → 写回」。
   修改历史 = 违约。撤销 = 追加补偿事件（`thawed` / `unblocked` / 再判一次），旧行永远留着。
   这条纪律与判断日志（`judgments.jsonl`）共用**同一份实现**：`server/hub/store-io.ts` 的 `writeAndSync`
   （两份只追加的账本各写一遍 open / try / finally 就会漂，一处漏 fsync 就没人看得出来）。
2. **不落盘快照**：`status` / `debt` / `exec` / `outcome` / `pausedMs` / 收尾游标以外的派生量
   一个都不写。要提速只能进程内缓存（进程死即失效）。
3. **合法性由 fold 判**：追加前先把「已有事件 + 这一条」丢给 `foldTask`；它抛 `E_EVENT_ORDER`
   就拒绝写入（`task-store.ts` 翻成 `E_TRANSITION`，报文同时给人看「意图」和「哪一行讲不通」）。
   系统里**没有**第二张状态机白名单可写——顺序表就在 `task-fold.ts` 里。

### 顺序：按追加顺序处理，`at` 不单调

**fold 只认行序，不认 `at`。** `foldTask`（`server/hub/task-fold.ts:1147`）从第 2 行起逐行迭代，全文无
`sort`、无按 `at` 比较；判断日志同一份规矩（`server/hub/plan-fold.ts` 读 `plans/<id>/judgments.jsonl`，
同样没有 `sort`）。所以「末条事件」= **最后追加的那一行**，不是 `at` 最大的那一行。

`at` 会倒挂：它是**计算时刻**，不是落盘次序。实测 `runtime/hub/tasks/t-mxckzset-3859.jsonl`：

```
line 12  {"kind":"turn","phase":"start","at":1796606496476,…}
line 13  {"kind":"resumed","at":1796606496406,…,"lostMs":212956}
```

`resumed.at` 比它**后面**那行的 `turn:start.at` 早 70ms。来源是重启路径 `resumeInterrupted`
（`server/hub/task-store.ts:1150`）：进来先拿那个 `now` 量 `lostMsOf`（`:1132`）、`discardInFlightTurn`
补一条 `turn:end`（`:1092`，`at` 用旧起跑点），再挂钩子 + `prompt` 同步 emit 新的 `turn:start`
（此刻再取一次 `Date.now()`），最后才 `transition('running', …, now, {lostMs})` 写 `resumed`——
它的 `at` 还是**进来时**那个较早的 `now`。先算后写，于是落盘顺序与 `at` 顺序相反。
（`lostMs` 口径见下面 §「`resumed.lostMs`」。）

**纪律：取「末条」按行序（`events[events.length - 1]`），不要 `sort((a, b) => b.at - a.at)[0]`。**
按 `at` 取，在倒挂行上取到的不是最后追加的那条，而且不报错。

当下核查结论（base `65b9644`，2026-12）——**没有服务期消费方依赖 `at` 单调**：

| 消费方 | 怎么排序 / 怎么取末条 | 是否依赖 `at` 单调 |
| --- | --- | --- |
| `server/hub/task-fold.ts` | 逐行 fold，全文无 `sort`、无 `at` 比较 | 否，按行序（安全） |
| `server/hub/inbox.ts:109`、`:178` | `sort((a, b) => a.seq - b.seq \|\| a.at - b.at)` | 否，先 `seq`；`at` 只做同 `seq` 内兜底 |
| `scripts/migrate-hub-plans.mjs:281` | `judgments.sort((a, b) => a.at - b.at)` | 是，但那是**一次性迁移脚本**（计划侧），不在服务路径上 |

（`server/skill-market.ts` 也有按 `at` 排的，排的是市场索引，不是事件账本。）

新增「取最新事件」的代码按行序写；真要按 `at` 排，先照上面的例子想想倒挂。

## 1. 事件

| `kind` | 字段 | 谁写 |
| --- | --- | --- |
| `created` | `id, goal, title?, agent, parentSessionId, parent{taskId,agent,domain}, depth?, delivery?, stage?, planId?, stepId?, workspaceId?, worktreeId?, isolation?, budget?, sessionId?` | 建任务 |
| `started` | `sessionId?, at, by` | 派活起会话 / 打回重做 |
| `froze` | `pauseReason?, at, by` | 安全点冻结（暂停被消化） |
| `thawed` | `via, at, by` | `hub_send` 恢复 |
| `asked` | `requestId, owedBy?, waitingOn?, at, by` | 交棒（有未结决策 / 审批） |
| `answered` | `requestId, at, by` | 答案回来 |
| `budget_exhausted` | `tokens, limit, at, by` | 预算用尽 |
| `budget_granted` | `maxTokens, at, by` | 加时 |
| `reported` | `outcome?, did, how, pitfalls[], tools[], evidence[], cost?, warning?, late?, at, by` | `hub_report` |
| `blocked` | `reason, owedBy?, actions?, waitingOn?, at, by` | 验收 / 机检挂住、等外部 |
| `unblocked` | `at, by` | 解挂 |
| `session_lost` | `ref, reason?, at, by` | 确认接不回来时（会话打不开 / 没会话 / 续跑失败 / 过期不补记账） |
| `resumed` | `ref, reason?, lostMs?, at, by` | 进程重启后接着跑（`ref=auto-resume` / `reason=process-restart`）；成功续跑不写 `session_lost`；`lostMs` 见 §「`resumed.lostMs`」 |
| `closing` | `stage, at, by` | 收尾流水线推进 |
| `closed` | `outcome(done\|failed\|cancelled), reason?, at, by` | 落地 |
| `usage` | `tokens(可 null), calls, input?, output?, cacheRead?, cacheWrite?, at, by` | 用量对账 |
| `turn` | `phase(start\|end), at, by` | 一轮开始 / 结束（`activeMs` 的记账点） |
| `patched` | `fields{…纯字段…}, at, by` | 提醒、收件箱、打回次数、隔离、收尾游标… |

`by`: `system` / `worker` / `main` / `user` / `migrated`（迁移翻译出来的行）。
`patched.fields` 只收纯事实（`server/hub/task-format.ts` 的白名单）；**状态与时间线不在里面**。

### `patched` 的能力边界

`patched` 是「对已有事实的修正」，**不是第二个状态入口**。三件事写死：

- **能改什么**：白名单里的非语义事实（`TASK_PATCH_FIELDS`，`server/hub/task-format.ts`）——`title` /
  `parent` / `planId` / `stepId` / `delivery` / `stage` / `error` / `rejects` / `nudgedAt` / `inboxedAt` /
  `staleAt` / `timerAttached` / `timerTracked` / `pauseRequestedAt` / `pauseReason` / `budget` /
  `budgetFlags` / `isolation` / `worktreeId` / `waitingOn` / `closing` / `result` / `activeMs` /
  `pausedMs` / `startedAt`。白名单外的键在读侧丢掉（兼容历史行），写侧不许进。
- **谁写**：只有三处代码——`transition()` 里「事件没表达完」的剩余字段、`patchTask()`、
  `markReportNudged()`（`by` 跟调用方：`system` / `worker` / `main` / `user`）；迁移脚本写 `by:'migrated'`。
  读 / 重建索引（`loadTasks` / `reloadTasks`）不写任何事件。
- **被禁的字段**：`status` / `outcome` / `debt` / `exec` / `closed` / `closedAt` / `sessionId`。
  追加时直接抛 `E_PATCH_FIELD`，**一行都不落盘**（`TASK_PATCH_FORBIDDEN`）：不是写完再忽略——
  那样日志里会留下一堆假事实，下一个人照样读到「这条 `patched` 写了 status」。
- **为什么它当不了第二真相**：`fold` 的 `applyPatch` 里没有「`fields.status` 改情形」这种分支，
  `debt` / `exec` / `outcome` 只由状态事件（`started` / `froze` / `reported` / `closing` / `closed`…）推；
  会话归属只由 `started` / `created` 写。`result`（交卷正文）是唯一可补的正文：它只补内容、不改情形，
  首次交卷仍然走 `reported`（带 `by` 与 `ref`，`why` 能引用）。
- **为什么是写侧拒收而不是读侧丢弃**：读侧丢弃等于先把假事实写进唯一真相、再假装没看见，日志里会留下
  自己都说不通的字段；写侧在 `appendTaskEvents` 落盘前就抛 `E_PATCH_FIELD`，文件一个字节都不动。
- **`result` 为什么不在禁列**：它只补正文、不推情形，而且 `exhausted` / `interrupted` 两种情形历史上只能靠它
  补记（预算烧完但稿子在手上 / 交过卷又被打断）；回归用反向断言钉住「它改不动情形」。

## 2. 情形 ↔ (debt, exec, outcome)

「情形」是 fold 的中间结果，也是**投影标签**（旧 `TaskStatus` 的那 12 个名字，给展示与既有回归读，
**不落盘**）。`debt` = 欠谁一个动作（零号原则：非终态任务必须答得出「在等谁」），
`exec` = 执行态，`outcome` = 落地结果。

> 页面怎么显示：状态词 = 投影，徽标后缀「等谁」= `debt.owedBy`；缺字段显示「未知（无状态依据）」。
> 口径与 12 行文案见 [`hub-ui-status.md`](./hub-ui-status.md)（回归 `scripts/check-web-hub-debt.mjs`）。

| 情形（旧状态） | exec | owedBy | outcome | 为什么 |
| --- | --- | --- | --- | --- |
| `queued` | `none` | — | — | 等系统起会话：没有欠账，也没人在跑 |
| `running` | `running` | `executor` | — | 干活的那班该动手 |
| `paused` | `frozen` | `main` | — | 安全点冻结，等主脑 `hub_send`（欠 `send`） |
| `waiting` | `frozen` | `main` | — | 交棒中，答案一到就续跑（欠 `answer`；用户决策时 owedBy=`user`） |
| `blocked` | `none` | `user` | — | 挂住等外部（欠 `decide` / `fix`；主脑侧问题时 owedBy=`main`） |
| `exhausted` | `frozen` | `budget` | — | 预算烧完，等用户决定加时 / 收尾 / 放弃（欠 `budget`） |
| `reported` | `none` | `main` | — | 已交卷待验收（欠 `accept`） |
| `closing` | `none` | `system` | — | 收尾流水线在跑（欠 `merge` / `cleanup`） |
| `interrupted` | `none` | `system` | — | 会话丢了，等系统续跑 / 补记账（欠 `resume`） |
| `done` | `none` | — | `done` | 落地 |
| `failed` | `none` | — | `failed` | 落地 |
| `cancelled` | `none` | — | `cancelled` | 落地 |

`debt.actions`（具体动作）比 `owedBy` 细一档，消费方按它分支：
`execute` / `answer` / `send` / `budget` / `accept` / `merge` / `cleanup` / `resume` / `decide` / `fix`。

### `debt.since` = 开账时刻，不是「上次重启」

`since` 回答「这件事从什么时候开始欠着」，**不回答「上次重启是什么时候」**（实现：`task-fold.ts` 的 `nextDebt`）：

- **开账**：欠的人 / 欠的事变了 = 新的一笔账 → `since` 就是那条事件的 `at`。
  例：`started`（第一次起跑）、`froze`（等主脑 `send`）、`asked`（等答案）、`budget_exhausted`、
  `reported`（等验收）、`blocked`、`session_lost`（等系统接回来）、第一次进 `closing`。
- **不刷新**：`usage` / `patched` / `turn` 是事实事件，根本不推情形；`resumed`（重启后接着干）
  与 `closing → closing`（收尾流水线往下一步）不算新账，沿用旧 `since`。同一笔欠账连对象都复用
  （`why.facts` 不把「没改任何一维」的事件记成依据）。
- 所以重启次数不会把 `since` 往前推：能续跑成功的重启只追加 `resumed`（不写 `session_lost`），
  欠账没换人，`since` 纹丝不动。只有真的接不回来（`session_lost`）才开新账。

### `session_lost` / `resumed`：谁写、什么时候写

启动序列是「**先恢复、后记丢失**」（`server/index.ts`）：

1. `recoverInterruptedTasks()`：进程重启残留的 `running` / 旧数据里的 `interrupted`，只要
   `result.did` 有正文 → 补成 `reported`（不写 `session_lost`）。
2. `autoResumeInterrupted()`：没交卷的 → 重开会话 + 注入一句续跑提示 → 追加
   `resumed`（`by:'system'`, `ref:'auto-resume'`, `reason:'process-restart'`）。**能续跑成功就不写
   `session_lost`**；打不开（会话文件没了 / 起不来）才当场写 `session_lost` + 落到明确欠账。
3. `reconcileTasks(now, { except })`：前两步没接住的（没会话 / 开关关掉 / 槽满等补拉）才在这里
   落成 `interrupted`（`session_lost` + `owedBy:'system'` / `actions:['resume']`）。
   `except` = 本轮已续跑的 id：它们也是 `running`，不能再判成「丢了」。

为什么是这个顺序：先记 `session_lost` 再恢复，等于让日志说一句假话（「会话丢了」）——每重启一次
就多一条，`debt.since` 也跟着刷成重启时刻。**顺序反过来**，事件才与事实一致：接回来了就是
`resumed`，接不回来才叫丢了。停机前在飞的那一轮算不清跑了多久：恢复 / 补记账前按**零时长**结掉
（`turn:end` 落在旧起跑点），并标 `timerAttached=false`，不把停机算成在干活。

### `resumed.lostMs`：这次重启丢掉多少没结算的计时

`resumed`（`reason:'process-restart'`）带 `lostMs`（ms）：**这次重启有多少计时没结算进 `activeMs`**。
修前这条信息只以文字写在 `session_lost` 的 `reason` 里；能续跑成功的重启不再写 `session_lost`，
所以由 `resumed` 自己记下来（**历史 `session_lost` 的 `reason` 文本原样保留**，那是历史事实）。

- **锚点**：fold 视图里的 `turnStartedAt`（= 最近一条 `turn:start` 的 `at`），`lostMs = 恢复时刻 - 锚点`。
  为什么是它：`activeMs` 只在 `turn:end` / `froze` / `closed` 结算，算式一律 `event.at - turnStartedAt`；
  重启把在飞的那一轮按零时长结掉，丢的就是这一段——「丢了多少」只能是「这一段从哪儿起算」。
  不拿 `usage.at` 当锚点：用量事件不驱动计时（一轮里可以有好几条、结算才落盘），拿它会把损失算少。
- **是上界**：进程具体在哪一刻死掉我们不知道，口径里含停机时长——宁多说、不少说。
- **不知道就写 `null`**（`unhooked` / `unknown`：钩子没挂上、老任务没记计时状态、时钟倒退）。
  **从不写 0 兜底**：0 是「这一轮没丢时间」的断言，`Number(null) === 0` 会把「不知道」静默变成
  「没丢」。只有 fold 能证明停机时没有未结算的一轮（`timerStateOf` 的 `measured` / `idle`）才写 `0`。
  字段**缺省** = 历史事件没记（同样按「不知道」读，不补写历史行）。
- **为什么不进 `facts`**：`why` 回答「为什么欠着」；重启不改变谁欠谁（`resumed` 不重开账，`debt.since`
  也不动），所以这条字段不参与投影——`debt` / `exec` / `outcome` / `why.facts` / `why.summary` 一个都不读它
  （fold 的 `case 'resumed'` 故意不碰它）。它只是给对账的审计值：日后 `activeMs` 少算了，日志里答得出原因。
  回归：`scripts/check-hub-task-fold.mjs` 的 A10（带 / 不带 `lostMs` 投影完全相同）、
  `scripts/check-hub-active-ms.mjs` 的 ⑩（已知 → 数字；计时不可信 → `null`，不是 0）。

**合法的下一个事件**由「当前情形」决定（`ALLOWED` 表）；`closed` 还要看落成什么（`CLOSED_ALLOWED`：

- `done` 只能从 `running` / `closing` 来（没人跑过就写 done 是假话）；
- `failed` 从任何活着的形情都能来；`cancelled` 比它更宽（被打断的也能放弃）。

`usage` / `turn` / `patched` 是**事实**事件：不推情形，任何时候都能追加。

### 与旧 `E_TRANSITION` 的差别

- 旧表 `TRANSITIONS` 问「status 能不能从 A 跳到 B」：入参是一对状态，**来路与意图都丢了**。
  两个不同原因（暂停被消化 / 交棒解挂）写出同一对 `(running, paused)` 时，表只能一起放行或一起拒。
- 新表 `ALLOWED` 问「这个事件在当前情形下讲得通吗」：入参是事件（带载荷），被拒的是**组合**而不是状态。
- `closed` 再细一层：`CLOSED_ALLOWED` 按情形限定能落成 `done` / `failed` / `cancelled`（`done` 只从 `running` / `closing` 来）。
- 例：`paused` 只接受 `thawed`（hub_send 恢复）、`session_lost`、`closed`，不接受 `started` ——
  谁也不能凭空「重新派活」把冻结的班次顶掉（表外组合一律 `E_EVENT_ORDER`，不猜、不静默忽略）。
- 好处：加一条新路径时只回答「这事件在这情形下意味着什么」，不用去补一张 N×N 的边表。

## 3. fold 与 why

`foldTask(events, { lines }) → TaskView`。视图 = 身份字段 + 投影（`status` / `debt` / `exec` /
`outcome` / `history` / 计时）+ 事实（`usage` / `result` / `closing` / 提醒）。

```
why.facts = [{ event: 行号, kind, effect: 'debt'|'exec'|'outcome'|… }]
why.summary = '情形 paused：欠 main 的 send，自 …（started@2 + froze@3）'
```

- **行号是真的**：store 解析日志时连行号一起记（`parseTaskEvents` 返回 `lines`），追加时续号；
  `/api/hub` 原样下发 `why`，`hub_status` 可以按它显示「依据 `tasks/<id>.jsonl:12`」。
- 真实语料（261 个任务）：988 行 cited 全部可读；261/261 个任务有依据行。
- 只有 `created` 的任务**没有**依据行——「没有依据」本身就是答案，不编。

## 4. 迁移（旧格式 → 事件日志）

```bash
node scripts/migrate-hub-tasks.mjs                   # dry-run（默认）：只打印会发生什么
node scripts/migrate-hub-tasks.mjs --yes             # 真落盘（写前逐个备份）
node scripts/migrate-hub-tasks.mjs --task t-mx9057pl-f876
```

翻译对照（只翻译盘上**已有**的记录，不凭空造事件；翻译本体在 `scripts/lib/task-migrate-core.mjs`）：

| 旧 | 新 |
| --- | --- |
| `tasks/<id>.json`（平铺） | `tasks/<id>.jsonl`（旧文件 rename 成 `<id>.bak-<ts>`） |
| `status` | 等价事件（`reported`→`reported`；`paused`→`froze`；`waiting`→`asked`；`exhausted`→`budget_exhausted`；`interrupted`→`session_lost`；`done\|failed\|cancelled`→`closed`），合成的那条 `by:'migrated'` |
| `history[]` | 逐条翻成事件，原 `t` / `by` / `ref` / `reason` 保留（**一条不丢**；被旧代码截到 20 条的只翻这 20 条，盘上就是这样） |
| `startedAt` | history 里没有 `running` 时补一条 `started`（有 `startedAt` 就是真的起过） |
| `pausedAt` / `pausedMs` | `froze` 事件的 `at`（冻结区间由 fold 现算）；history 被截断到没有 `froze`/`thawed` 时才把旧 `pausedMs` 写进 `patched` |
| `pauseReason` / `pauseRequestedAt` | `froze.pauseReason` / `patched.pauseRequestedAt` |
| `usage` | 一条 `usage` 事件（`tokens:null` **不写**：写了就是「测到 0」） |
| `result` | `reported` 事件的正文（终态任务随 `patched` 记下来） |
| `closing`（游标） | `closing` 事件表达「进了收尾」，游标走 `patched.closing` |
| `turnStartedAt` | `turn:start` 事件（那一轮还在飞） |
| `status` / `history` 字段本身 | 不落盘 |

纪律：默认 dry-run、`--yes` 才写、写前备份、幂等（已有 `.jsonl` 就 skip）、
读不懂就停（不留兼容层；`task-store.ts` 看到 `.json` 只吵一声提示跑迁移，不猜着读）。

## 5. 回滚

1. 停服务（迁移只在停机窗口跑）；2. 删 `tasks/<id>.jsonl`，把 `<id>.bak-<ts>` 改回 `<id>.json`；
3. `git checkout <旧 commit> -- server/hub/ scripts/ docs/`。旧代码只认 `.json`，第 2 步做完即恢复。

## 6. 验证

```bash
node scripts/check-hub-task-fold.mjs          # 映射表 / 只追加 / 迁移幂等 / 消费方改窄 / why / 隔离实例
node scripts/hub-task-fold-replay.mjs --runtime /workspace/turn-pi/runtime --old-tree <base HEAD 的树>
# 旧实现 vs 新 fold 逐条 diff（带 why 行号 + 语料体检 + cited 行可读率）
```
