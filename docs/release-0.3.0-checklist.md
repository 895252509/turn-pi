# 0.3.0 发布前细节巡检清单

> **这份文档说什么**：0.2.0 之后收尾（plan 重构、rev 乐观锁、暂停 / 续跑、计量 activeMs / usage、
> gate 契约统一、blocked→spawn 解死锁、读侧 hints、假绿灯清理）之后，**还剩下的细节毛刺**。
> 每条都带 `file:line`，都是读过那一行才写进来的；行号会漂，复核以函数名 / 命令输出为准。
>
> **这份文档不说什么**：不是待办、不是路线图（那是 `docs/roadmap.md`），也不重复
> `docs/hub-known-issues.md` 的现场证据——那边记「哪里有问题」，这边只记「发布前还差哪几刀」。
>
> **2026-12 更新（存储重写）**：本文里「`TaskStatus` 在 `server/hub/task-store.ts:21-41`」
> 这类位置已经搬走——情形值域（12 个名字）现在在 `server/hub/task-fold.ts` 的 `TASK_SITUATIONS`，
> 而且**不落盘**（由事件现算的投影）。前端标签表 / 兜底文案的结论不变，口径见
> `docs/hub-task-storage.md`。
>
> 基线：`public/main` @ `c5c8cf3`。巡检是**只读**的：没改源码、没跑 gate 全量、没重启、没动 runtime 数据。
>
> **状态（0.3.0 发布）**：`0.3.0` 那 18 条已全部落地并合入 `public/main`（四个 PR），**已修 17 / 部分 1**
> （#18 的 `code.commit` 还是 `null`，等「多根解析」那一单）；`roadmap:②` 2 条、`待定（预算线）` 3 条没动。
> 逐条证据在总表最后一列，每节开头另有「状态」行给落点 `file:line` / 回归脚本；发布记录见文末《发布记录》。

## 怎么读

- **成本**：`S` = ≤30 行、单文件，看一遍就能改；`M` = 多文件或需要补回归；`L` = 要改架构或要人先定口径。
- **重启**：`是` = 改了 `server/**`，合并后必须验进程启动时刻（见 `docs/hub-known-issues.md` 的 P12）；
  `否` = 只改 `web/src` 或文档，但前端改完仍要在 base 里 `npm run build:web:swap`（原地换入，P11 / playbook §4.1）。
- **归属**：`0.3.0` = 发布前该做；`roadmap:②` = 等到中期②（fork/merge、合并队列、hub-clean 单树粒度）；
  `待定（预算线）` = 预算整条线，用户已明确「预算只提醒、不做阻塞」，相关决策全部等定口径（见下面「预算线（待定）」一节）；
  `不做` = 需要人先定口径或没有现场样本，这一版明确不碰。
- **排序**：按「影响 × 频率 ÷ 成本」从高到低；`0.3.0` 的在前，`待定` / `roadmap` / `不做` 的在后。
- 上限 25 条，这里 23 条：`0.3.0` 18 条、`roadmap:②` 2 条、`待定（预算线）` 3 条（#1、#4、#23）。凡是「理论上可能」但没在现场出现过的一律没写。
- **已修 17 / 部分 1**（`0.3.0` 那一档）：已修 = #2 #3 #5 #6 #7 #8 #9 #10 #11 #12 #13 #14 #15 #16 #17 #19 #20；部分 = #18
  （`startedAt` + `pid` 已生效，`code.commit` 在部署态仍为 `null`）。`roadmap:②` / `待定（预算线）` 的 5 条状态不变。

## 总表

| # | 维度 | 位置(file:line) | 问题 | 影响 | 成本 | 重启 | 归属 | 状态 · 证据 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 6 静默兜底 | `server/hub/spawn.ts:149`、`server/hub/budget.ts:71` | 「没测到」在两个预算维度上都不宣称越界：`usage.tokens ?? 0` 把「没测到」当 0（`server/hub/spawn.ts:149`），提醒路径却用 `tokens != null` 挡了一道（`server/hub/budget.ts:71`）；`activeMsOf` 也只加已结算 + 当前轮 | 钩子没挂上（`timerAttached=false`）或会话从没给过 usage 的任务，硬预算开着也不会被停，`hub_status` 只有一行「计时未挂上」；两条路径对「不知道」的答案不同，统一成哪种语义待定 | S | 是 | 待定（预算线） | 未动（待定：预算线） |
| 2 | 1 状态语义 | `server/hub/decisions-flow.ts:610` | `计时=` 只有三档（未知 / 已挂上 / 未挂上），把「还没起跑」「第一轮正在跑、还没结算」「老任务没这个字段」「钩子没挂上」压进同一个「未知」 | 正在跑第一轮的任务被读成故障，读者会去查一个不存在的 bug；四态（未开始 / 计时中 / 已量到 / 未挂上）分不开 | S | 是 | 0.3.0 | 已修 · PR #174 / `da2e3e4`（`server/hub/timer.ts:54`） |
| 3 | 1 状态语义 | `server/hub/decisions-flow.ts:603`、`server/hub/task-view.ts:76` | 「活动 / 已跑」只用盘上已结算的 `activeMs`，不含当前这一轮（当前这一轮记在 `turnStartedAt`，`server/hub/task-store.ts:196`） | 同一单两个数字：跑到 40 分钟的任务显示 0m / 上一轮的旧值，实际已跑 40 分钟；`web/src/components/HubView.tsx:1067` 同病 | S | 是 | 0.3.0 | 已修 · PR #174 / `da2e3e4`（`server/hub/task-view.ts:82`） |
| 4 | 2 known issues | `server/hub/budget.ts:299` | K2：`hub_budget` 只认 `running` / `exhausted`，`blocked` 报 `E_STATE`（`server/hub/budget.ts:298-299`），提高预算的通道对 blocked 没开 | 硬停模式（`PI_HUB_BUDGET_ENFORCE=1`）下 blocked 任务既不能加时也不能续跑，只能人工改盘；默认只记账，所以平时看不出来。通道怎么开待定 | S | 是 | 待定（预算线） | 未动（待定：预算线） |
| 5 | 6 静默兜底 | `server/hub/task-store.ts:1010` | 重启对账把在飞的那一轮 `turnStartedAt` 直接清成 null，不标 `timerAttached=false`，也不留任何记录 | 每重启一次，`activeMs` 就少一段，界面上却仍写「已量到」；预算按时间判的任务被静默低估 | S | 是 | 0.3.0 | 已修 · PR #174 / `da2e3e4`（`server/hub/task-store.ts:1040`） |
| 6 | 2 known issues | `server/hub-tools.ts:905`、`server/hub/plan-derive.ts:163` | 「今天明确没做」里的读侧缺口：`blockedStepHints` 只在步骤派生 `blocked` 时调用，同一步里既有 running 又有 exhausted / interrupted 时，running 优先 | 混合步里停住的任务一条出路都不显示；`plan-hints.ts` 里 exhausted / interrupted 的话术已经写好（`:118`、`:138`），只是没被调到 | M | 是 | 0.3.0 | 已修 · PR #177 / `3a2ab6b`（`server/hub-tools.ts:925`） |
| 7 | 6 静默兜底 | `web/src/lib/api.ts:10` | `res.json().catch(() => ({}))`：解析失败当成空对象，`res.ok` 为真就照常返回 | 200 但内容坏了（代理错误页 / 被截断）时页面拿到 `{}`，中枢整页变成「还没有任务」，没有任何错误提示 | S | 否 | 0.3.0 | 已修 · PR #175 / `39b4034`（`web/src/lib/api.ts:50`） |
| 8 | 5 空状态 | `web/src/components/HubView.tsx:489`、`web/src/lib/api.ts:4` | 首屏没有 loading 态：`snapshot` 还是 null 时 `tasks` 就是 `[]`，直接渲染 `:1117` 的「还没有任务」；`api()` 的 `fetch` 也没有超时 | 首次请求没回来（或永远不回来）时，页面看起来像「一单都没有」，用户不会去刷新；同仓的 `JobSettings.tsx:204` 已有 loading / 空 / 错误三态可抄 | S | 否 | 0.3.0 | 已修 · PR #175 / `39b4034`（`web/src/lib/hub-status.ts:89`） |
| 9 | 5 空状态 | `server/index.ts:1290`、`server/index.ts:1310`、`web/src/components/HubView.tsx:1045` | `/api/hub` 只给最近 50 单、20 个计划，响应里没有「被截断了 / 一共多少」，前端把 `tasks.length` 当总数显示 | 部署态本次只读计数 224 个任务、89 个计划，页面却写「50 条 / 20 个计划」，老任务和老计划静默消失 | M | 是 | 0.3.0 | 已修 · PR #177 / `ef4b8d1`（`server/index.ts:1292`） |
| 10 | 3 契约漂移 | `server/hub/task-view.ts:26` | `/api/hub` 下发 `waitingOn`（在等谁、为什么停），前端 `HubTask` 里没有这个字段（`web/src/components/HubView.tsx:11-42`） | 中枢页看不出「等决定」在等谁；只有 `hub_status` 的文字版有，人与模型看到的不是同一份事实 | S | 否 | 0.3.0 | 已修 · PR #175 / `39b4034`（`web/src/components/HubView.tsx:367`） |
| 11 | 3 契约漂移 | `web/src/components/HubView.tsx:256` | 前端 `STATUS_LABELS` 只有 11 个状态，服务端有 12 个（`server/hub/task-store.ts:29` 的 `paused` 缺） | 冻结中的班次在页面上直接显示英文 `paused`，没有「已暂停」这类中文标签，也没有恢复入口 | S | 否 | 0.3.0 | 已修 · PR #175 / `39b4034`（`web/src/lib/hub-status.ts:16`） |
| 12 | 1 状态语义 | `web/src/components/HubView.tsx:342` | `elapsed()` 只扣已累计的 `pausedMs`，不扣「正在冻结」的 `pausedAt`；服务端摘要用的是 `pausedMs + (now - pausedAt)`（`server/hub/spawn.ts:943`） | 冻结期间「耗时」继续涨，暂停越久数字越离谱——两处各算一套暂停口径 | S | 否 | 0.3.0 | 已修 · PR #174 / `da2e3e4`（`web/src/lib/hub-time.ts:24`） |
| 13 | 1 状态语义 | `web/src/components/HubView.tsx:551`、`web/src/components/HubView.tsx:493` | 收件箱徽标数的是「未读消息条数」（`server/hub/inbox.ts:264`），列表列的却是「审批 + 所有有 outcome 的任务」，且任务一旦有 outcome 就永不离开 | 徽标写 3、列表里找不到那 3 条；收件箱既不能按消息看，也不能标已读 | S | 否 | 0.3.0 | 已修 · PR #175 / `39b4034`（`web/src/lib/hub-status.ts:105`） |
| 14 | 3 契约漂移 | `web/src/components/HubView.tsx:638`、`server/index.ts:1309` | 前端算「已答 x/N」，但 `/api/hub` 只返回 `status: 'pending'` 的决策 | `answeredCount` 恒为 0；多题批次答掉一题后分母还会缩水，「已答」这个信息在页面上永远是错的 | S | 否 | 0.3.0 | 已修 · PR #175 / `39b4034`（`web/src/components/HubView.tsx:689`） |
| 15 | 4 错误信息 | `server/hub/spawn.ts:283`、`server/hub/plan-store.ts:1583`、`server/hub/spawn.ts:699` | 闸门类错误只说「不行」：步骤已终态、计划已关闭、未知岗位、`maxActive=0` 都不给下一步；同一文件的 `:268` 和 `:98` 已经给了出路 | 模型收到这类报文只能自己猜（或白试一轮）：该开新计划、该 `hub_roster`、还是该改卡 | S | 是 | 0.3.0 | 已修 · PR #177 / `0a9aa2b`（`server/hub/spawn.ts:289`） |
| 16 | 6 静默兜底 | `server/hub/closing.ts:202` | `probeEvidenceFile` 把任何 `stat` 失败都报成「不存在」（EACCES / ENOTDIR 也算），与 `docs/gate.md:27` 的规矩 2 相反 | 证据机检把「读不了」说成「文件不存在」，主脑按这句话去猜是哪个根路径写错——正是这段代码注释里说的那种白跑一轮 | S | 是 | 0.3.0 | 已修 · PR #177 / `328bacc`（`server/hub/closing.ts:211`） |
| 17 | 6 静默兜底 | `server/hub/auto-sync.ts:165`、`server/hub/auto-sync.ts:70` | `rev-list` 失败 `.catch(() => '0')`，`behind` 变 0，于是判成「未落后上游，无需同步」 | git 真出错时自动同步静默停摆，日志还写着「已是最新」——服务跑着旧代码而没人知道（与 P12 同一类假信号） | S | 是 | 0.3.0 | 已修 · PR #177 / `38984c4`（`server/hub/auto-sync.ts:81`） |
| 18 | 2 known issues | `server/index.ts:412` | K10 的读侧缺口：`/api/health` 只有 `ok / port / appVersion / piVersion`，没有进程启动时刻或代码版本 | 「合并了、health 200」仍不能证明新代码在跑；每次合并都要人工 `ss` + `ps -o lstart`（P12） | S | 是 | 0.3.0 | **部分** · PR #177 / `21a0d93`（`server/health.ts:51`；`code.commit` 待多根解析） |
| 19 | 2 known issues | `docs/hub-known-issues.md:86` | K26 仍写「smoke 仍量不到（未修）」，但 `web/scripts/mobile-smoke.mjs:72` 已经是 `chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] })`，`grep -rn ignoreDefaultArgs web/scripts` 有 2 处命中（行内自引的 `:44` 也漂了） | 发布说明会照着旧结论写「这一维没守」；实际已有断言，属于文档比代码旧 | S | 否 | 0.3.0 | 已修 · PR #176 / `04dfc4c`（`docs/hub-known-issues.md:86`） |
| 20 | 3 契约漂移 | `server/mcp.ts:437`、`package.json:3` | 版本号两处真相：`package.json` 是 `0.2.0`，MCP 客户端名字里硬编码 `'0.2.0'`，`/api/health` 的 `appVersion` 取自前者 | 发版改一处不会同步另一处；用 `appVersion` 判断「部署的是不是新版」也不可靠 | S | 是 | 0.3.0 | 已修 · PR #174 / `da2e3e4`（`server/app-version.ts:24`、`server/mcp.ts:440`） |
| 21 | 2 known issues | `server/hub/spawn.ts:77`、`server/hub/spawn.ts:685` | K17 / K18 仍未实现：单卡恒 1（`PER_CARD_CAP = 1`）、`fork.from` 只允许 `base`，没有 fork 深度限制、没有 `retired`、没有合并回父卡 | 需要真并行时只有「换卡」或 `queue:true` 两条路；第三条出路（fork 临时卡）是设计上有、实现上没有 | L | 是 | roadmap:② | 未动（roadmap:②） |
| 22 | 2 known issues | `scripts/hub-clean.mjs:140`、`server/index.ts:1743` | P6 巡检与「单树粒度」都没做：ticker 只有四个 job + 独立的 `worktree-gc`（默认 `dryRun`），`hub-clean` 只有 `--plan` / `--workspace` 两种模式 | 计划 done 之后还挂着的树没人扫、没人提醒；L1 那种「既无 planId 也无 taskId」的树两头都不在射程里 | M | 是 | roadmap:② | 未动（roadmap:②） |
| 23 | 2 known issues | `server/hub/metrics.ts:130` | K1（班次没有轮次上限）与 K4（暂停 / 恢复没有上限）都没有阈值，`grep -rn resumeCount server/hub` 0 命中 | 阈值（「同类失败 ≥2 次或调用 >N 次」）是产品口径，要人定；K4 连「按什么量」都还没有现场样本 | L | 是 | 待定（预算线） | 未动（待定：预算线） |

## 预算线（待定）

用户 2026-12 的决定（原话）：「预算只提醒，不做阻塞，关于这条线上的问题都待定，包括超预算阻塞，以及预算申请的决策，以及提高预算的方法，这些全都待定。」

所以这一版**不动**预算线：不改默认行为、不提修法、不排期。今天的行为是**设计意图，不是漏修**：`budgetEnforceEnabled()`（`server/hub/budget.ts:27-30`）每次现读 `PI_HUB_BUDGET_ENFORCE`，没设就是 `false`；sweep 里走到 `if (!budgetEnforceEnabled())` 只调 `noteBudgetOverrun` 记账并写一条 inbox，然后 `continue`——不动状态机、不 abort、不建卡（`server/hub/spawn.ts:1394-1396`，函数注释在 `:1413`）。

待定的是五个决策。每个都写清「要定什么」和「今天是什么样」：

| # | 待定决策 | 今天的现状 |
| --- | --- | --- |
| ① | **是否阻塞** | 默认只记账（`server/hub/spawn.ts:1394-1396`）；`PI_HUB_BUDGET_ENFORCE=1` / `true` 才硬停（`server/hub/budget.ts:27-30`）。 |
| ② | **越界后做什么** | 硬停模式下 `exhaustTask` 把 `running` 推成 `exhausted`（`server/hub/budget.ts:152`、`:160`），随后 `ensureExhaustedDecision` 建一张决策卡（`server/hub/budget.ts:166`），选项是「加时 30 分钟 / 立刻收尾 / 放弃这个任务」（`server/hub/budget.ts:40-44`）；调用点在 `server/hub/spawn.ts:1403-1405`。这套要不要保留待定。 |
| ③ | **提高预算的方法** | `budgetTask` 只认 `running` / `exhausted`，`blocked` 抛 `E_STATE`（`server/hub/budget.ts:298-299`）；也就是说 blocked 的任务今天没有加额度通道。通道怎么开待定。 |
| ④ | **「没测到」怎么算** | 两条路径不一致：提醒路径 `budgetOverrun` 用 `tokens != null` 先挡一道（不知道就不宣称越界，`server/hub/budget.ts:71`）；强制路径 `isTaskOverBudget` 用 `usage.tokens ?? 0`（不知道就当 0，于是永远不超，`server/hub/spawn.ts:149`）。统一成哪种语义待定。 |
| ⑤ | **轮次与恢复上限** | K1（班次没有轮次上限）/ K4（暂停 / 恢复没有上限）都还没有阈值：`grep -rn "resumeCount" server/hub` 0 命中，轮数唯一可量的字段是 `calls`（`server/hub/metrics.ts:130`）。阈值取多少、超了是拒绝恢复还是转 `blocked`，要人定。 |

因此 #1 / #4 / #23 三条从 0.3.0 移出、归到这条线：逐条详述里保留现场事实与 `file:line`，但**不给修法**（用户要的是待定，不是方案）。

## 逐条详述

### 1. 预算在「没测到」时的语义（维度 6）

**状态：待定（预算线）。** 用户已明确「预算只提醒、不做阻塞」，本条不作为 0.3.0 修复项；待定内容是「没测到」到底算 0、算不可评估、还是按墙钟兜底。

今天的三条事实（是待定的落点，不是漏修）：

- 强制路径 `isTaskOverBudget`（`server/hub/spawn.ts:149`）写的是 `(task.usage.tokens ?? 0) + extraTokens > maxTokens`：`tokens` 为 `null`（这一单没有可信数字）时按 0 算。
- 提醒路径 `budgetOverrun`（`server/hub/budget.ts:71`）先挡一道 `maxTokens > 0 && tokens != null`：不知道就不宣称越界。
- 时间维度：`budgetOverrun` 的 `activeMs` 来自 `activeMsOf`（`server/hub/budget.ts:72`），而 `activeMsOf` 只加「已结算 + 当前轮」（`server/hub/task-store.ts:922`），钩子没挂上时两者都是 0。

两条路径对同一个「没测到」给了不同答案（当作 0 vs 不宣称越界），这就是「预算线（待定）」里的决策 ④。今天默认只记账，所以这个分歧只影响 `hub_status` 里的一句话，不改变任何任务的去向（`server/hub/spawn.ts:1394-1396`）。

顺带一条展示侧的口径（同一类「没测到 ≠ 0」的规矩，不属于本条的待定范围）：`server/hub/usage.ts:76` 的 `unknownUsage` 注释写着「**不要**在这里填 0」，`server/hub/metrics.ts:355` 也写着「`activeMs = 0` 是没测到，不进均值」——展示侧守着这条规矩，判定侧没有。

证据：`server/hub/spawn.ts:149`、`server/hub/budget.ts:71`、`server/hub/budget.ts:72`、`server/hub/budget.ts:73`、`server/hub/task-store.ts:922`、`server/hub/spawn.ts:1394`、`server/hub/usage.ts:76`、`server/hub/metrics.ts:355`。

### 2. `计时=` 把四态压成三档（维度 1）

**状态：已修**（PR #174 / merge `f39a0f1` / commit `da2e3e4`）。`server/hub/timer.ts:54` 的 `timerStateOf` 把
`turnStartedAt` / `timerAttached` / `timerTracked` / `startedAt` 一起读，分出 `running` / `measured` / `unhooked` /
`idle` / `unknown` 五档（类型在 `:50`，文案在 `:65-71`；`unknown` 那句就是「未知（旧任务没记）」）。
`server/hub/decisions-flow.ts:606` 取档、`:608-609` 对 `unhooked` 明写「计时未挂上（activeMs 不可信）」、
`:617-623` 在 detail 模式渲染 `计时=`，`running` 时把「这一轮」跑了多久一起写出来。回归：
`scripts/check-hub-state-truth.mjs` ①（`node scripts/gate.mjs -- check-hub-state-truth`）。

`server/hub/decisions-flow.ts:610` 的渲染是：

```
计时=${task.timerAttached === null ? '未知' : task.timerAttached ? '已挂上' : '未挂上'}
```

而 `timerAttached` 的取值含义（`server/hub/task-store.ts:199`）是：`true` = 至少结算过一轮；`false` = 钩子没挂上（0 是没测到）；`null` = 老任务不知道。新建任务就写 `null`（`task-store.ts:741`），第一轮没结算前一直是 `null`，老任务也是 `null`。

于是三类完全不同的现场共用一个「未知」：**还没起跑**、**第一轮正在跑**、**老任务**。读者会把它当成故障（而这恰恰是新任务最常见的形态）。顺带：列表模式（`detail=false`）下 `:603` 的 `else if (task.activeMs)` 为假，整行连计时都不出现，于是「未开始」和「0 秒」也分不开。

修前建议（**已落地**，实现以本节状态行为准）：渲染从「四个事实」派生四档——`turnStartedAt` 非 null → 「计时中」；`timerAttached === true` → 「已量到（N 轮）」；`timerAttached === false` → 「未挂上」；否则（从未起跑且无历史）→ 「未开始」。`null` 只留给真正读不出来的老任务，并且文案要写「旧任务没记」。

证据：`server/hub/decisions-flow.ts:610`、`server/hub/task-store.ts:199`、`server/hub/task-store.ts:741`。

### 3. 「活动 / 已跑」只算已结算的那一段（维度 1）

**状态：已修**（PR #174 / `da2e3e4`）。`server/hub/task-view.ts:82` 的 `activeMs` 改成 `activeMsOf(task, now)`
（`:37-39` 的注释写明「已结算 + 当前在飞这一轮，与预算判定同源」）；`hub_status` 的「活动」走同一个函数
（`server/hub/decisions-flow.ts:607-609`）。前端不再自己算：直接渲染服务端下发的 `task.activeMs`
（`web/src/components/HubView.tsx:1134`），不足 1 分钟写秒（`server/hub/timer.ts:77` 的 `formatActiveMs`），
不再四舍五入成 `0m`。回归：`scripts/check-hub-state-truth.mjs` ②。

`renderStatus`（`server/hub/decisions-flow.ts:603`）用 `task.activeMs`，`TaskView`（`server/hub/task-view.ts:76`）也直接下发 `task.activeMs ?? 0`。而 `activeMs` 的定义是**已结算**累计（`server/hub/task-store.ts:193` 的注释；`settleTurn`（`server/hub/task-store.ts:942`）才把这一轮并进去），当前这一轮记在 `turnStartedAt` 里（`server/hub/task-store.ts:196`）。

同一单的两个数字因此对不上：展示侧只有已结算的那一段，实际已跑的时长还要多出当前这一轮。一个任务跑到第 40 分钟、还没结算过，展示侧就是 0 或上一轮的旧值。前端 `web/src/components/HubView.tsx:1067` 的 `task.activeMs ?` 同病（0 时干脆不显示）。

修前建议（**已落地**，实现以本节状态行为准）：展示侧也走 `activeMsOf(task, now)`（一处派生，两个视图共用），并把「<1m」显示成秒而不是四舍五入成 `0m`。

证据：`server/hub/decisions-flow.ts:603`、`server/hub/task-view.ts:76`、`server/hub/task-store.ts:193`、`server/hub/task-store.ts:196`、`server/hub/task-store.ts:942`（`settleTurn`）、`server/hub/task-store.ts:922`（`activeMsOf`）、`web/src/components/HubView.tsx:1067`。

### 4. K2：`blocked` 任务的加预算通道（维度 2）

**状态：待定（预算线）。** 用户已明确「预算只提醒、不做阻塞」，本条不作为 0.3.0 修复项；待定内容是「加预算的通道要不要对 `blocked` 开、开了之后任务回哪一档」。

事实：`server/hub/budget.ts:298-299` 是 `if (task.status !== 'running' && task.status !== 'exhausted') throw hubError('E_STATE', …只有 running / exhausted 能调预算)`。而 `blocked` 恰恰是「停下了、要继续得先有额度」的那一档：开着 `PI_HUB_BUDGET_ENFORCE` 时，`hub_send` 会被 `isTaskOverBudget`（`server/hub/spawn.ts:149`）的守卫拦成 `E_BUDGET`（`server/hub/spawn.ts:901`、`:903`），`hub_budget` 又被上面这条拦，于是只剩人工改盘。

今天默认没开 `PI_HUB_BUDGET_ENFORCE`（`server/hub/budget.ts:27-30`），走的是「只记账」那条路（`server/hub/spawn.ts:1394-1396`），所以 `blocked` 任务不会因为缺这条通道而卡住——它也因此不阻塞 0.3.0。

证据：`server/hub/budget.ts:298`、`server/hub/budget.ts:299`、`server/hub/budget.ts:27`、`server/hub/spawn.ts:149`、`server/hub/spawn.ts:901`、`server/hub/spawn.ts:903`、`docs/hub-known-issues.md:61`（K2 原文）。

### 5. 重启那一刀丢了时长，却仍写「已量到」（维度 6）

**状态：已修**（PR #174 / `da2e3e4`）。`server/hub/task-store.ts:1040` 在清 `turnStartedAt` 的**同一次写**里带上
`timerAttached: false`，并把丢掉的这一段时长写进事实层与 stderr（`:1041-1042`），展示侧因此立刻从「已量到」
变成「未挂上」。另补了 `markTimerUnhooked`（`server/hub/task-store.ts:995`）给「这一轮压根没记到」的路径用。
与原建议的差别：**没有**新增 history 条目，丢的那一段只写 stderr。回归：`scripts/check-hub-state-truth.mjs` ③。

`reconcileTasks`（`server/hub/task-store.ts:1010`）对在飞的一轮只做 `patchTask({ turnStartedAt: null })`，注释解释了为什么不能保留（否则停机时间会被算成在干活），但**没有第二个动作**：既不记「这一段丢了」，也不把 `timerAttached` 标成不可信。

后果：`hub_status` 继续显示「活动 Nm」并带「计时=已挂上」，而 N 少算了被打断的那一整轮；按时间预算判的任务因此被低估。这条和 K12 的自动续跑是同一处代码路径，续跑会重新记账，但**丢掉的那一段永远补不回来，也没人知道**。

修前建议（**已落地**，实现以本节状态行为准）：这一支里同时写 `timerAttached: false`（或者新增一个「已丢一段」的标记 + history 条目），让展示侧说「这段没算清」。

证据：`server/hub/task-store.ts:1010`、`server/hub/task-store.ts:961`（`endTurn` 才把 `timerAttached` 记 true）、`server/hub/decisions-flow.ts:602`（「计时未挂上」的唯一出口）。

### 6. 混合步（running + exhausted）没有读侧出路（维度 2，「今天明确没做」表）

**状态：已修**（PR #177 / merge `308a6f6` / commit `3a2ab6b`）。`server/hub-tools.ts:921-931`：派生状态不是
`blocked` 时，不再看派生值，直接按任务状态扫「停住的」任务（`server/hub/plan-derive.ts:45` 的 `STOPPED`
= blocked / exhausted / interrupted / paused），把它们交给同一套 `blockedStepHints` 话术，并在标题里写明
「这一步派生的是什么状态，不是 blocked」。`deriveStepStatus` 的语义没动。回归：`scripts/check-hub-blocked-hints.mjs`
（这一批加了 C 段：停住的任务必须有一条出路）。

`server/hub-tools.ts:905` 只在 `effective.status === 'blocked'` 时才调 `blockedStepHints`；`deriveStepStatus`（`server/hub/plan-derive.ts:163`）先判 running，所以「同一步绑了两个任务：一个还在跑、一个已经 exhausted / interrupted」时该步派生 running，提示一条都不出。

而话术已经写好了：`plan-hints.ts:118` 的 `interrupted` 分支（`hub_send` 续跑 / 等自动续跑，还会区分末条 history 是不是 `process-restart`）、`:138` 的 `exhausted` 分支（先 `hub_budget` 再 `hub_send`，交过卷的直接 `hub_accept`）。缺的只是**入口**。

判：**已修**（PR #177 / `3a2ab6b`，成本 M，带回归）。落地形态与下面的原提案略有差别：**没有**单开一节，而是在同一处（`server/hub-tools.ts:921-931`）加一个「停住的任务」分支——不看派生值，直接扫落在 `STOPPED`（`plan-derive.ts:45`）的任务，交给同一套 `blockedStepHints`。`deriveStepStatus` 的语义没动。

证据：`server/hub-tools.ts:905`、`server/hub/plan-derive.ts:163`、`server/hub/plan-derive.ts:45`、`server/hub/plan-hints.ts:118`、`server/hub/plan-hints.ts:138`。

### 7. 响应体解析失败被当成空对象（维度 6）

**状态：已修**（PR #175 / merge `6bf802f` / commit `39b4034`）。`web/src/lib/api.ts:34` 的 `parseBodyText` 把
「空 body」「不是 JSON」分开（`:24` 的 `invalid` 分支），`api()` 拿到 `invalid` 就抛错，文案点名
`响应不是 JSON（…）`（`:50`），不再返回 `{}` 让页面显示「还没有任务」；非 2xx 且 body 不是 JSON 时也点名
（`:121`）。只有 `204 / 205` 允许空 body（`:112-113`）。回归：`scripts/check-web-hub-ui.mjs`。

`web/src/lib/api.ts:10` 是 `const data = await res.json().catch(() => ({}));`，紧接着 `if (!res.ok) throw`。也就是说：状态码 200、内容却不是 JSON（反代错误页、被截断的响应、旧的 dist 命中不存在的接口）时，调用方拿到的是 `{}` 并且**类型断言成 `T`**。

中枢页的第一跳就是 `api<HubSnapshot>('/api/hub')`，拿到 `{}` 后所有 `?? []` 都变空，页面显示「还没有任务」；`setError(null)` 还会把之前记住的错误清掉。

修前建议（**已落地**，实现以本节状态行为准）：解析失败按失败处理（抛 `new Error('响应不是 JSON：…')`），只有 `204` 之类确实没有 body 的才允许空。

证据：`web/src/lib/api.ts:10`、`web/src/components/HubView.tsx:444`（`api<HubSnapshot>`）与 `:447`（`setError(null)`）。

### 8. 首屏没有 loading 态，请求也没有超时（维度 5）

**状态：已修**（PR #175 / `39b4034`）。`web/src/lib/hub-status.ts:89` 的 `hubLoadState` 分
`loading / ready / error` 三态（`snapshot == null` 且没错误 = `loading`），加载文案是 `:96` 的
「正在读取中枢状态…」（与空状态分开），`web/src/components/HubView.tsx:562` 首屏渲染它、`:525` 用它当列表提示；
`api()` 的 GET 默认带超时（`web/src/lib/api.ts:89-90`，`DEFAULT_TIMEOUT_MS` 在 `:19` = 20s），超时显式抛
`请求超时（…）`（`:101`）。回归：`scripts/check-web-hub-ui.mjs`。

`HubView` 的 `snapshot` 初值是 `null`（`web/src/components/HubView.tsx:430`），渲染时 `snapshot?.tasks ?? []`（`:489`），于是第一帧就是 `tasks.length === 0` → 渲染 `:1117` 的空状态「还没有任务。在主脑对话里让它派活，这里就会出现。」；计划 / 团队同样（`:1038`、`:1147`）。`error` 只在 `catch` 里设置（`:448`），请求**挂着不返回**时什么都不会发生。

这不是风格问题：同一仓库里 `JobSettings.tsx` 已经写了三态——`:204` 的「正在读取任务状态…」、`:205` 的空列表、`:197` 的错误块；`skills.ts:156` / `mcp.ts:121` 的 store 也有 `loading` + `error`。中枢页是唯一一个把「还没加载」画成「没有数据」的页面。

修前建议（**已落地**，实现以本节状态行为准）：`api()` 加 `AbortSignal.timeout`（或在 `refresh` 里加），`HubView` 用 `snapshot === null && !error` 判 loading，文案别和空状态共用。

证据：`web/src/components/HubView.tsx:489`、`web/src/components/HubView.tsx:1117`、`web/src/lib/api.ts:4`、`web/src/components/JobSettings.tsx:204`。

### 9. 列表被截断，却报成总数（维度 5）

**状态：已修**（PR #177 / `ef4b8d1`）。`server/index.ts:1292-1295` 在 `/api/hub` 响应里加 `totals`：
`tasks` / `plans` 各是 `listPage(listed, total)`（`server/hub/util.ts:62`，字段 `listed` / `total` / `truncated`），
默认 limit 没动（仍是 50 / 20）。前端把总数读出来：任务列表 `web/src/components/HubView.tsx:1108`、
计划角标 `:834-835`，截断时写「N / M 条（最近 N）」。回归：`scripts/check-hub-list-totals.mjs`。

`/api/hub` 给的是 `listTasks({ limit: 50 })`（`server/index.ts:1290`）和 `listPlanViews({ limit: 20 })`（`:1310`），响应里没有 `total` / `truncated` 字段；前端把 `tasks.length` 直接当总数渲染（`web/src/components/HubView.tsx:1045` 的 `{tasks.length} 条`、`:775` 的 `{plans.length} 个计划`）。

部署态本次只读计数是 224 个任务 JSON、89 个计划（数量随班次增长），于是页面写「50 条 / 20 个计划」，剩下的既看不见也没有「还有更多」。收件箱的 `reported` 列表也来自同一批 50 单（`HubView.tsx:493`），老结果因此彻底消失。

修前建议（**已落地**，实现以本节状态行为准）：响应加 `{ total, truncated }`（或 `hasMore`），前端在标题旁写「50 / 223 条（最近 50）」。别动默认 limit——把 223 单一次吐给浏览器是另一个问题。

证据：`server/index.ts:1290`、`server/index.ts:1310`、`web/src/components/HubView.tsx:1045`、`web/src/components/HubView.tsx:493`。

### 10. 服务端下发 `waitingOn`，前端从不消费（维度 3）

**状态：已修**（PR #175 / `39b4034`）。`HubTask` 加了 `waitingOn`（`web/src/components/HubView.tsx:45`），
任务行用 `waitingLine`（`:367`）渲染「等 X · 已等 N 分钟」；中文话术在 `web/src/lib/hub-status.ts:58` 的 `waitingLabel`，
口径照 `server/hub/decisions-flow.ts` 的 `waitingWho`，未知 `kind` 有兜底（不显生英文）。
回归：`scripts/check-web-hub-ui.mjs`。

`TaskView`（`server/hub/task-view.ts:26`）明确下发 `waitingOn: TaskWaitingOn | null`（在等谁、为什么停），`hub_status` 的文字版据此渲染「等审批 / 等用户决策 / 等预算」（`decisions-flow.ts:598`）；但 `HubView` 的 `HubTask` 接口（`web/src/components/HubView.tsx:11-42`）根本没有这个字段，`grep -rn waitingOn web/src` 0 命中。

影响：中枢页上「等决定」的任务看不出在等谁、等了多久；人看到的是半个事实，模型看到的是全的。

修前建议（**已落地**，实现以本节状态行为准）：`HubTask` 加 `waitingOn`，任务行渲染一个「等 X」标签（`waitingWho()` 的中文话术可以照搬，或者抽到共享处）。

证据：`server/hub/task-view.ts:26`、`server/hub/decisions-flow.ts:598`、`web/src/components/HubView.tsx:11`。

### 11. `paused` 在前端没有标签（维度 3）

**状态：已修**（PR #175 / `39b4034`）。标签表搬到 `web/src/lib/hub-status.ts`，`:16` 是 `paused: '已暂停'`，
覆盖服务端 `TaskStatus` 的全部 12 个值；`paused` 也进了「可续跑」清单（`:143` 的 `RESUMABLE`，`canResumeTask` 在 `:145`），
任务行因此有续跑入口。服务端出现前端不认识的新状态时也不再把机器 token 直接写字在屏幕上
（`:33-37` 的 `UNKNOWN_STATUS_LABEL` + `statusHint`）。回归：`scripts/check-web-hub-ui.mjs`（拿 `server/hub/task-store.ts`
的联合类型逐值比对）。

服务端 `TaskStatus` 有 12 个值（`server/hub/task-store.ts:21-41`，含 `paused`），前端 `STATUS_LABELS`（`web/src/components/HubView.tsx:256-269`）只有 11 个，缺 `paused`，渲染时走 `STATUS_LABELS[task.status] ?? task.status` 的兜底，页面上直接出现英文 `paused`。

0.3.0 主打暂停 / 续跑，用户第一次冻结班次就会看到这个。顺带：任务行也没有恢复（`hub_send`）入口——`:1090` 的「续跑」只对 `interrupted` / `blocked` 出现，`paused` 不在列。

证据：`server/hub/task-store.ts:29`、`web/src/components/HubView.tsx:256`、`web/src/components/HubView.tsx:1078`。

### 12. 冻结期间「耗时」继续涨（维度 1）

**状态：已修**（PR #174 / `da2e3e4`）。前端耗时统一走 `web/src/lib/hub-time.ts`：`pausedTotalMs`（`:24`）
= 已恢复的 `pausedMs` + `now - pausedAt`，`elapsedMs`（`:31`）= 墙钟 − 冻结，`HubView` 的「耗时」用它
（`web/src/components/HubView.tsx:1128`）；`pausedAt` 也在 `HubTask` 里（`HubView.tsx:53`）。服务端恢复摘要
用 `pausedMsOf`（`server/hub/timer.ts:33`），两处同式。不足 1 分钟写秒（`hub-time.ts:38`）。
回归：`scripts/check-hub-state-truth.mjs` ④（直接 import 前端纯函数对数）。

`web/src/components/HubView.tsx:342`：`const ms = Math.max(0, ended - started - (task.pausedMs ?? 0));`。`pausedMs` 只在**恢复时**累加（`server/hub/spawn.ts:943` 的那一套口径），正在冻结的那一段记在 `pausedAt` 里、还没进 `pausedMs`。

于是冻结 2 小时的班次在页面上显示「已跑 2h+」，而服务端的恢复摘要用的是 `pausedMs + (now - pausedAt)`——同一概念两套算法。服务端已经把 `pausedAt` 下发（`server/hub/task-view.ts:80`），前端接口里没有它（`HubView.tsx:30` 只有 `pausedMs`）。

修前建议（**已落地**，实现以本节状态行为准）：前端按 `pausedMs + (pausedAt ? Date.now() - pausedAt : 0)` 扣；更彻底的解法是服务端直接下发 `activeMsOf` + `elapsedMs`，别让每个消费方各算一遍（与第 3 条合并做最省）。

证据：`web/src/components/HubView.tsx:342`、`server/hub/spawn.ts:943`、`server/hub/task-view.ts:80`。

### 13. 收件箱徽标与列表不是同一件事（维度 1）

**状态：已修**（PR #175 / `39b4034`），只做了「便宜的那半」：徽标改数**收件箱列表里真有的行**
（`web/src/lib/hub-status.ts:105` 的 `inboxEntryCount` = 审批数 + 有 outcome 的任务数，`HubView.tsx:518` 调用、
`:595` 渲染）；未读消息不再冒充条目数，它单独作为一句位置提示出现（`HubView.tsx:601-603`
「父会话还有 N 条未读消息（在父会话里读）」）。`GET /api/hub/inbox` 仍然没有（那是 M + 重启，没做），
所以「按消息看 / 标已读」这一半依旧缺。回归：`scripts/check-web-hub-ui.mjs`。

`unread` 来自 `countInbox()`（`server/index.ts:1306` → `server/hub/inbox.ts:264`），统计的是**未读消息条数**；而「收件箱」页里列的两块是审批（`HubView.tsx:557`）和 `tasks.filter((task) => task.outcome)`（`:493`，即所有交过卷的任务，含 `done` / `failed`）。徽标写的是 `unread + approvals.length`（`:551`），列表里根本没有消息。

两个具体后果：① 徽标 3、列表 0 条时用户找不到那 3 条（`server/hub/inbox.ts:155` 的 `peekInbox` 已有，但只被 `server/engine/wire.ts:48` 用来注入唤醒文案，没有任何 HTTP 出口）；② 已交卷的任务永远不会离开这个列表，久了就是一坨历史。

修前建议（**已落地**，只做了便宜的那半）：要么把徽标改成「N 条未读消息（在父会话里读）」，别放在「收件箱」这个标题下当条目数；要么补一个只读的 `GET /api/hub/inbox` 把消息列出来（那一步是 M + 重启）。

证据：`web/src/components/HubView.tsx:551`、`web/src/components/HubView.tsx:493`、`server/hub/inbox.ts:264`、`server/index.ts:1306`、`server/hub/inbox.ts:155`（`peekInbox` 无 HTTP 出口）。

### 14. 「已答 x/N」永远是 0（维度 3）

**状态：已修**（PR #175 / `39b4034`）。前端删掉了 `answeredCount`：批次标题改由
`decisionBatchCounts` / `decisionBatchHeadline` / `decisionBatchPartialNote`
（`web/src/lib/hub-status.ts:121` / `:131` / `:138`）算，全部 pending 就直说「全部待答」，只有响应里真有已答题时
才提「已答」（`HubView.tsx:689-692`）。服务端仍只返 `status: 'pending'`，这一条没有改后端，也没有补「整批含已答」的接口；
回归脚本反向断言 `HubView.tsx` 里不许再出现 `answeredCount`。

`web/src/components/HubView.tsx:638`：`const answeredCount = batch.length - pending.length;`，`batch` 来自 `snapshot.decisions`，而 `/api/hub` 取的是 `listDecisionViews({ status: 'pending', limit: 50 })`（`server/index.ts:1309`）——**只有 pending**。所以 `pending.length === batch.length`，`answeredCount` 恒为 0，`:648` 渲染成「N 题 · 0/N 已答」；`:657` 的 `locked`（`status !== 'pending'`）同样恒为假。

部分作答是真实现场：前端「提交」是一题一条 `POST /api/hub/decision` 的循环（`HubView.tsx:747-753`），主脑侧 `hub_answer` 也可以只答其中一条；`batchReadyToResume`（`decisions-flow.ts:172`）要求**整批**都 answered / deferred 才 resume，所以中途失败一次，该批次就会以「N-1 题 · 0/N-1 已答」重新出现——分母缩水、已答信息丢失。连带 `HubView.tsx:717` 那句「已提交的部分不会被重复发送」也永远不会出现（条件是 `answeredCount &&`）。

修前建议（**已落地**，实现以本节状态行为准）：0.3.0 只做诚实版——只有 pending 时别说「已答」；要真显示已答，得让服务端把整批（含已答）一起返回。

证据：`web/src/components/HubView.tsx:638`、`web/src/components/HubView.tsx:648`、`server/index.ts:1309`。

### 15. 闸门类错误只说「不行」（维度 4）

**状态：已修**（PR #177 / `0a9aa2b`）。四处都补了下一步：步骤已终态 → 「`hub_plan update … addStep={…}` 加一步新承接
（已完成的步不能 `dropStep`）」（`server/hub/spawn.ts:284-290`）；计划已关闭 → 「新开计划 + supersedes 指过去」
（`server/hub/plan-store.ts:1216`、`server/hub/spawn.ts:259`）；未知岗位 → 「先 `hub_roster` 看现有卡」（`:711`）；
`maxActive=0` → 「把那张卡的 maxActive 改成 >0，或 `hub_roster` 换一张能开班的卡」（`:725`）。
回归：`scripts/check-hub-gate-messages.mjs`（除了关键字，还断言报文里的动作名是真实工具）。

做得好的样本就在同一个文件里：`server/hub/spawn.ts:268`（「计划已是终态……要接着干请新开计划」）、`:98` 的 `agentBusyMessage`（fork / `queue:true` / `hub_roster` 三条出路）。没对齐的有四处：

- `server/hub/spawn.ts:283`「步骤 X 已经是 done，不能再派任务」——不说该派到哪、也不说重开要 `dropStep` + reason；
- `server/hub/plan-store.ts:1583`「计划已关闭；关闭后一律只读」——不说新计划 + `supersedes` 这条路；
- `server/hub/spawn.ts:699`「未知岗位：X」——不说先 `hub_roster` 看有哪些卡；
- `server/hub/spawn.ts:705`「maxActive=0，不能开班」——不说这是卡的配置、该找谁改。

成本 S（四句文案），影响是真实的：模型收到这类报文只能猜，实跑里就是白跑一轮。回归可照 `scripts/check-hub-plan-binding.mjs` 的做法断言「报文里必须出现关键字」。

证据：`server/hub/spawn.ts:283`、`server/hub/plan-store.ts:1583`、`server/hub/spawn.ts:699`、`server/hub/spawn.ts:705`、对比 `server/hub/spawn.ts:268`、`server/hub/spawn.ts:98`。

### 16. 证据机检把「读不了」当「不存在」（维度 6）

**状态：已修**（PR #177 / `328bacc`）。`probeEvidenceFile`（`server/hub/closing.ts:202`）按 `error.code` 分档：
`ENOENT` → 「不存在」（`:211`），其余 → 「读不了（errno）」（`:213`），连 errno 都没拿到也算「读不了」而不是「不存在」；
核对报文把「读不了」排第一档并点名命中位置（`:295-300`）。回归：`scripts/check-hub-evidence.mjs` 新增的用例。

`server/hub/closing.ts:195-204` 的 `probeEvidenceFile`：`catch { return { state: '不存在' } }`。`stat` 的失败有两种性质完全不同的情况——`ENOENT`（真的没有）和 `EACCES` / `ENOTDIR` / `ELOOP`（读不了）。这里合并成一句「不存在」。

`docs/gate.md:27` 的规矩 2 正是为这件事写的：「探到了但不能读（EACCES、ENOTDIR…）仍算 `failed`」。hub 侧的这条检查是同一种判据，却没有同样的区分。影响写在它自己的注释里（`:221`）：「文件不存在」这四个字让主脑花了一整轮去猜是哪个根错了。

修前建议（**已落地**，实现以本节状态行为准）：按 `error.code` 分档，`ENOENT` → 「不存在」，其它 → 「读不了（code）」，后者在报文里点名。

证据：`server/hub/closing.ts:202`、`server/hub/closing.ts:221`、`docs/gate.md:27`。

### 17. 自动同步把 git 失败读成「已是最新」（维度 6）

**状态：已修**（PR #177 / `38984c4`）。`readBehind`（`server/hub/auto-sync.ts:129`）返回
`{ behind: number | null, error }`，git 失败 / 返回值不是数字都是 `behind: null`（`:134-139`）；
`autoSyncDecision` 把 `null` 判成 `action: 'error'` 并点名「取不到落后数（rev-list 失败：…）——不知道落后多少，这轮不动」
（`:81-85`），不再复用 0；ticker 侧也按 `error` 分支处理（`:237` 起）。回归：`scripts/check-hub-auto-sync.mjs`。

`server/hub/auto-sync.ts:165`：`const behind = Number(await git(root, ['rev-list', '--count', ...]).catch(() => '0')) || 0;`。git 报错（超时 / 仓库损坏 / 权限）时 `behind = 0`，随后 `autoSyncDecision`（`:70`）返回 `{ action: 'skip', reason: '未落后上游，无需同步' }`，日志照抄这句话。

这就是「缺席 ≠ 通过」的运行时版：没测到被写成了「测到了，是 0」。它偏危险，因为自动同步是让部署态跟上 `server/**` 的唯一自动路径，静默停摆时表现和「上游确实没动」一模一样。

修前建议（**已落地**，实现以本节状态行为准）：`rev-list` 失败单独成一条 `action: 'error'`（或 skip + 点名「取不到落后数：<错误>」），别复用 0。

证据：`server/hub/auto-sync.ts:165`、`server/hub/auto-sync.ts:70`。

### 18. K10 的读侧缺口：health 不能证明新代码在跑（维度 2）

**状态：部分完成**。

- **已生效**：`/api/health` 现在带 `startedAt` + `pid` + `code{commit,branch,dirty,error}`
  （`server/health.ts:43` 的 `healthPayload`，字段在 `:51-52` 与 `:39`；路由在 `server/index.ts:405` 调它）；
  代码身份在进程启动时读一次（`server/app-identity.ts:43` 的 `readCodeIdentity`，模块加载定 `CODE_IDENTITY`），
  不是每次请求现算。
- **未生效**：部署态的 `code.commit` 仍是 `null`。`REPO_ROOT` 是 `/app`（`server/paths.ts:14`），而 `/app`
  不是 git 仓库，`git -C /app rev-parse --short HEAD` 直接失败，health 照实报
  `"code":{"commit":null,…,"error":"Command failed: git -C /app rev-parse --short HEAD"}`。
  **另有一单在补「多根解析」**（部署根 / 源码树各是哪个根），合并后这一项才算修完——在此之前别拿
  `code.commit` 判断「新代码在不在跑」，只能看 `startedAt` / `pid`。
- 回归：`scripts/check-server-health.mjs`。它的 ③ 用临时非 git 目录覆盖了「读不到 → `null` + `error`」这一支，
  但只到「照实报 `null`」为止：它不判断真实部署根是不是 git 仓库，所以发现不了上面这个现场。

K10 的机制（`node --watch` 丢 inotify watch，改过几次的文件静默失去监听）没有便宜的根治办法，但**判断成本**是可以降的：`/api/health`（`server/index.ts:412-420`）只给 `ok / port / appVersion / piVersion / workspaces / worktrees`。

今天要回答「新代码在跑吗」必须 `ss -lptnH 'sport = :44100'` + `ps -o lstart -p <pid>`（P12 的判据），这个动作每次合并都要人工做一遍，而它恰恰是可以机器回答的。

修前建议（**部分落地**：`startedAt` + `pid` 已生效，`code.commit` 见上面的「未生效」那条）：「进程启动时刻」+「启动时 HEAD 短 sha」写进 health（启动时读一次 git / 或从 build 时注入），合并后 `curl /api/health` 就能判断，不用碰进程表。别顺手去改 `--watch` 的实现（那是另一个量级）。

证据：`server/index.ts:412`、`docs/hub-known-issues.md:69`（K10）、`docs/hub-known-issues.md:133`（P12）。

### 19. K26 已修，文档还写「未修」（维度 2）

**状态：已修**（PR #176 / merge `333e920` / commit `04dfc4c`）。`docs/hub-known-issues.md:86` 已改成
「现状（已修）」，证据指向 `web/scripts/mobile-smoke.mjs:72` / `:630` / `:631-635`，并把
「`grep -rn 'ignoreDefaultArgs' web/scripts` 0 命中」纠正为 3 处命中（`:30` 注释 / `:72` 启动参数 / `:627` 打印文案）。
这一条只改文档；`docs/hub-known-issues.md` 不在本次发布范围内再动。

`docs/hub-known-issues.md:86` 说「smoke 仍量不到（未修）」，并把证据指到 `web/scripts/mobile-smoke.mjs:44`。现状：`web/scripts/mobile-smoke.mjs:72` 已经是 `chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] })`，`:30` 的注释也写着「经典滚动条 lane……≤ 0 直接判失败」，`:627` 会把读数打出来。

另外该行写的「没有脚本守这一条：`grep -rn 'ignoreDefaultArgs' web/scripts` 0 命中」现在也是 2 处命中；引用的 `:44` 早已漂到别的内容（现在是 `let desktopModCount = 0;`）。

判：**已修**（PR #176 / `333e920` / `04dfc4c`，只改文档、不重启）。这条要是不改，发布说明会引用一条已经不成立的结论——和 K21–K25 那批「假绿灯」是同一类问题，只不过这次错在文档。

证据：`docs/hub-known-issues.md:86`、`web/scripts/mobile-smoke.mjs:72`、`web/scripts/mobile-smoke.mjs:30`、`web/scripts/mobile-smoke.mjs:627`。

### 20. 版本号有两处真相（维度 3）

**状态：已修**（PR #174 / `da2e3e4`）。唯一真相是仓库根的 `package.json`：`server/app-version.ts:24` 的
`APP_VERSION` 由 `readAppVersion()`（`:13`）读出，读不到返回 `null`（不猜）；MCP 客户端用它
（`server/mcp.ts:440` 的 `version: APP_VERSION ?? 'unknown'`，import 在 `:20`），`/api/health` 的 `appVersion`
也用它（`server/index.ts:152`）。本次发版只改 `package.json:3` 一行 → `0.3.0`，两处一起变。
回归：`scripts/check-hub-state-truth.mjs` ⑤（`server/mcp.ts` 必须出现 `APP_VERSION`，且 `readAppVersion()` 与
`package.json` 的 `version` 一致）。

`package.json:3` 是 `"version": "0.2.0"`，`/api/health` 的 `appVersion` 取自它（`server/index.ts:151` 的 `readAppVersion()`）；`server/mcp.ts:437` 另有一处硬编码：

```
client = new McpClient({ name: 'turn-pi', version: '0.2.0', requestTimeoutMs: timeoutMs });
```

发版时改 `package.json` 不会带着它走，MCP 客户端对外报的版本会永远停在 0.2.0。这也让「用 appVersion 判断部署版本」（第 18 条）多一个坑：得先保证版本号真的会变。

修前建议（**已落地**，实现以本节状态行为准）：`mcp.ts` 从 `readAppVersion()` 取，别写字面量；0.3.0 发版时两处一起核（`grep -rn "0\\.2\\.0" --include=*.ts --include=*.json .` 排除 lock 文件后应为 0 命中）。

证据：`server/mcp.ts:437`、`package.json:3`、`server/index.ts:151`、`server/index.ts:416`。

### 21. K17 / K18：fork/merge 生命周期未实现（维度 2 → roadmap:②）

单卡恒 1 已经落地（`server/hub/spawn.ts:77` 的 `PER_CARD_CAP = 1`），卡忙报文给了三条出路（`:98`），但第 ① 条「fork 一张临时卡」在设计上有、实现上没有：`spawn.ts:685` 仍是「本步只允许从 base fork 新岗位」，没有 fork 深度限制、没有 `retired` 拦截、没有合并回父卡。

判：**不在 0.3.0 做**，归 `roadmap:②`（`docs/roadmap.md` 的 ②-1 / ②-2 就是它）。判据仍是「第一次需要在同一个 plan 里并行两个 develop 步」。0.3.0 不修它的前提是：报文里已经把 `queue:true` 这条路说清（`spawn.ts:102` 已写），所以模型不会因为「以为能 fork」而白试。

证据：`server/hub/spawn.ts:77`、`server/hub/spawn.ts:685`、`server/hub/spawn.ts:102`、`docs/hub-known-issues.md:75`（K17）、`docs/hub-known-issues.md:76`（K18）。

### 22. P6 巡检 / `hub-clean` 单树粒度（维度 2 → roadmap:②）

ticker 现在固定四个 job：决策过期、决策 aging、任务 aging、工作区自动同步（`server/index.ts:1743-1753`），外加单独注册的 `worktree-gc`（`:1754`，`defaultDryRun: true` 在 `server/worktree-gc.ts:106`）。没有任何 job 去扫「计划已 done、名下的树还是 ready」这种残留（K16 候选③）。

`scripts/hub-clean.mjs` 也只有两种模式：`--workspace` 或 `--plan`，缺一个就报错（`:140`）。「既无 planId 也无 taskId」的树（L1 的 `wt_59e5efda`）两头都不在射程里。

判：**不在 0.3.0 做**，归 `roadmap:②`（roadmap 的 ②-0b-2 就是「hub-clean 单树粒度」）。理由：它和 fork/merge 的清理路径绑在一起，先做单树粒度再谈自动巡检，否则要写两遍。

证据：`scripts/hub-clean.mjs:140`、`server/index.ts:1743`、`server/index.ts:1754`、`server/worktree-gc.ts:106`。

### 23. K1 / K4：轮次与恢复上限要人先定阈值（维度 2）

**状态：待定（预算线）。** 用户已明确「预算只提醒、不做阻塞」，本条不作为 0.3.0 修复项；待定内容是阈值取多少（「同类失败 ≥2 次或调用 >N 次」），以及超了之后是拒绝恢复还是转 `blocked`。

事实：K1（班次没有轮次上限）要定的是一个**产品阈值**，不只是一个开关；轮数唯一可量的字段是 `MetricRow.calls`（`server/hub/metrics.ts:130`）。K4（暂停 / 恢复反复打转没有熔断）至今 `grep -rn "resumeCount" server/hub` 0 命中、也没有现场样本，连「按什么量」都还没定。

证据：`server/hub/metrics.ts:130`、`docs/hub-known-issues.md:60`（K1）、`docs/hub-known-issues.md:63`（K4）。

## 检查了但没发现问题的维度

这一节是为了让「巡检真的做了」可以核对：写清扫了什么、为什么判没问题。没扫到的地方不在这里假装扫过。

### 计量口径（`server/hub/usage.ts` 全文 + 三个数据源）

`usageSnapshot()` / `unknownUsage()` / `breakdownSnapshot()` / `aggregateUsage()` 逐个读过：`total` 为 null 时四项一律 null，明细四项之和不等于 `total` 时整组降级为 null，聚合只加同一来源（`:204` 的 `known` 过滤掉了没测到的），`renderUsageGroup` 还把「未测到几单」写出来。K20 那套规矩在**展示侧**是守住的；判定侧（`isTaskOverBudget`）没有共享 `usage.ts` 的这条判据，那正是第 1 条待定的语义分歧。

### 状态机与迁移（`server/hub/task-store.ts`）

`TASK_TRANSITIONS`（`:369` 的报错文本会列出允许的目标）、`occupiesSlot` / `isLive` 的口径注释（`:329-335`）、`settleTurn` / `endTurn` / `activeMsOf` 三个时间函数的幂等性（重复 `endTurn` 返回 false 而不是写 0）、`patchTask` 不许改 `id/status/createdAt`——都没发现语义冲突。第 3 / 5 条是**读侧**没跟上，不是状态机本身的问题。

### gate 契约（`scripts/lib/gate.mjs` + 三个被 K22–K25 改过的脚本）

`GATE_STATUSES` 校验（`gate.mjs:79`：「status 缺失或非法 → 不许默认 passed」）、`check-agent-card` 的 `probeDir` 只把 `ENOENT` 当缺席（`check-agent-card.mjs:77`）、`check-e2e` 的跳闸门在 spawn 之前且只认 `PI_GATE_SKIP_E2E=1`（`check-e2e.mjs:35`）——三条规矩与新代码对得上；`check-network.mjs:119` 那处 `docker CLI 不可用 → skipped` 走的是「运行时探依赖 + reason 点名」这条合法路径，不是 blanket skip。`grep -rn "status: 'skipped'" scripts` 的命中里，真正会上报的是 `check-agent-card` / `check-e2e` / `check-network` 三个（其余是注释、夹具和自检脚本的反向断言），三个都在探针之后。

### 暂停 / 续跑（`server/hub/spawn.ts` 的 pause / resume 分支）

`paused` 不占串行写槽（K7）、恢复前现查 `serialWriter` 并报 `E_WORKSPACE_BUSY`（`:933-940`，这条报文给出了「等它结束 / 抢写」两条路）、恢复时 `pausedMs` 按 `+ (now - pausedAt)` 累加（`:943`）、离开 `paused` 但不回 `running`（取消 / 判死 / 重启打断）时也会把冻结段并进去（`server/hub/task-store.ts:874`，K9 的落点）——服务端口径自洽。第 12 条是前端没跟上，第 11 条是标签漏了一个。

### 其余前端模块的空 / loading / 错误三态

抽查了 `JobSettings.tsx`（`:197` 错误块、`:204` 加载中、`:205` 空列表）、`skills.ts`（`:156` loading / `:161` error）、`mcp.ts`（`:121` 起同一套）、`SkillsView` / `McpView` / `AgentsView` / `GitRepoView` 的空状态文案——这几处都有明示。**中枢页（`HubView`）是唯一把「还没加载」画成「没有数据」的页面**，所以第 8 条只列它。

### 决策 / 收件箱的后端

`decisions-flow.ts` 的 `expireDecisions` / `batchReadyToResume` / `status !== 'waiting'` 守卫（`:266`）、`inbox.ts` 的 `id` 去重与 `seq` 单调（v1 旧行归一化不重写文件）、`drainInbox` 的「排空后失败要写回」（`restoreInbox`）都读过，没发现会吞掉消息的分支。第 13 / 14 条是**读侧展示**的语义错位，不是后端丢数据。

### 明确不在这份清单里的东西

- **需要先做 ①B（多租户 / 沙箱）才能做的**：一处都没列。凡是「路径该不该被读」「谁能看谁的会话」这类判断，属于 `docs/roadmap.md` 的 ①A / ①B，不在这里。
- **纯风格问题**（缩进、命名偏好、注释缺失）：一处都没列。第 15 条虽然是「文案」，但列它的理由是**报文可操作性**（模型据此决定下一步），不是措辞好坏。
- **只差实测、没有代码毛刺的**：`docs/hub-known-issues.md` 表 2 的 V2（取消级联没在真实三层现场跑过）——那是验收缺口，不是细节毛刺，随 `roadmap:②` 的真实现场一起做，不占本表条目。
- **已知限制 / 已决定不做的**：表 3（L1–L5）、表 4（D1–D4）逐条看过，都有明确理由与决定人，不重复列（K3 的剩余部分就是 D1 的「不合并、不优化」，已定）。

## 复核命令

```bash
# 总表里每条 file:line 都可以这样核（示例）
sed -n '610p' server/hub/decisions-flow.ts
sed -n '149p' server/hub/spawn.ts
sed -n '1010p' server/hub/task-store.ts

# 第 11 条：前端状态标签缺 paused
grep -n "const STATUS_LABELS" -A 14 web/src/components/HubView.tsx
grep -n "'paused'" server/hub/task-store.ts

# 第 12 条：两处暂停口径
grep -n "pausedMs" web/src/components/HubView.tsx server/hub/spawn.ts

# 第 14 条：只返回 pending 的决策
grep -n "listDecisionViews" server/index.ts

# 第 17 条：rev-list 失败当 0
grep -n "rev-list" -A 1 server/hub/auto-sync.ts

# 第 19 条：K26 的现状与文档是否一致
grep -rn "ignoreDefaultArgs" web/scripts

# 第 23 条：K4 仍然没有计数
grep -rn "resumeCount" server/hub

# 「预算线（待定）」一节：五个决策的今日现状
sed -n '27,30p' server/hub/budget.ts      # budgetEnforceEnabled：默认 false
sed -n '71p' server/hub/budget.ts         # 提醒路径：tokens != null
sed -n '40,44p' server/hub/budget.ts      # 「加时 / 收尾 / 放弃」三选项
sed -n '298,299p' server/hub/budget.ts    # blocked 报 E_STATE
sed -n '1394,1396p' server/hub/spawn.ts   # 只记账分支
```

## 发布记录

- **版本**：`0.3.0`。版本号唯一真相是 `package.json:3`（`"version": "0.2.0"` → `"0.3.0"`）：`/api/health` 的
  `appVersion` 与 MCP 客户端名字都从它派生（`server/app-version.ts:24`、`server/mcp.ts:440`），所以发版只动这一行。
- **合并点**：`public/main` @ `308a6f6`（0.3.0 四个 PR 的最后一个 merge commit）。
- **四个 PR**：

| 批 | PR | merge commit | 内容 commit | 清单条目 |
| --- | --- | --- | --- | --- |
| A | #174 | `f39a0f1` | `da2e3e4` | #2 #3 #5 #12 #20 |
| B | #175 | `6bf802f` | `39b4034` | #7 #8 #10 #11 #13 #14 |
| C | #177 | `308a6f6` | `3a2ab6b`(#6) / `328bacc`(#16) / `38984c4`(#17) / `0a9aa2b`(#15) / `ef4b8d1`(#9) / `21a0d93`(#18) | #6 #9 #15 #16 #17 #18 |
| D | #176 | `333e920` | `04dfc4c` | #19 |

- **新增的回归脚本**（A/B/C 三批各带，都在 `scripts/gate.mjs` 里登记）：`check-hub-state-truth`（#2 #3 #5 #12 #20）、
  `check-web-hub-ui`（#7 #8 #10 #11 #13 #14）、`check-hub-gate-messages`（#15）、`check-hub-list-totals`（#9）、
  `check-server-health`（#18）。已有脚本补用例的有四个：`check-hub-blocked-hints`（#6）、`check-hub-evidence`（#16）、
  `check-hub-auto-sync`（#17）、`check-hub-active-ms`（#2 的四态口径）。
- **gate 现状**：`scripts/gate.mjs` 登记的脚本从基线 `c5c8cf3` 的 72 个涨到 77 个（净 +5 条回归）。发版前的口径是
  基线 `72/1/0/1` → 现在 `75/1/0/1`（顺序：passed / warned / failed / skipped；`failed` 那条是 `check-e2e` 在
  **没有模型凭据**的环境里按设计红，不是回归）。
  本次在 0.3.0 分支实测 `node scripts/gate.mjs --all --json`：**77 个脚本 → 75 passed / 1 warned / 0 failed / 1 skipped**，
  exit 0。warned 是 `check-hub-clean`（工作区体检：0 条违反、3 条警告、3 条说明），skipped 是 `check-network`
  （docker CLI 不可用）。这台机器有模型凭据，所以 `check-e2e` 真跑通了（派活 → 交卷 → develop 验收 → merge → 冻结 →
  回收 → 归档），`check-e2e` 那条红只在无凭据环境复现。
- **发版步骤不在本次交付里**：本次只做了「清单标状态 + 升 `package.json` 版本 + 写发布说明」，
  **没有**重启进程、没有合并 PR、没有打 tag。
