# Turn Pi 0.3.0 发布说明

0.3.0 没有新功能。它修的是「读数」：同一件事实在两处各算一套、没测到被写成 0、报错只说「不行」、
文档比代码旧——这些毛刺不会让服务崩，但会让下一个读它的人（人或模型）判断错。

- 逐条清单与证据：[`docs/release-0.3.0-checklist.md`](release-0.3.0-checklist.md)（18 条，已修 17 / 部分 1）
- 路线与阶段： [`docs/roadmap.md`](roadmap.md)
- 合并点：`public/main` @ `308a6f6`（四个 PR 的 merge commit 与内容 commit 见清单文末《发布记录》）
- 版本号：本次发版的版本改动只有一行——`package.json` 的 `version` 从 `0.2.0` 改成 `0.3.0`。
  `/api/health` 的 `appVersion` 与 MCP 客户端对外报的版本都从这一行派生（`server/app-version.ts:24`、
  `server/mcp.ts:440`），代码里没有第二处版本字面量。

## 这个版本修了什么

### A 组：同一件事实，一套算法（PR #174 / `da2e3e4`｜清单 #2 #3 #5 #12 #20）

- **「计时」不再把四种完全不同的现场说成同一个「未知」**。修前 `hub_status` 只有「未知 / 已挂上 / 未挂上」
  三档，于是「还没起跑」「第一轮正在跑」「老任务没记这个字段」共用一个「未知」，正在推进的任务被读成故障。
  现在按 `turnStartedAt` / `timerAttached` / `timerTracked` / `startedAt` 一起分成五档，正在跑时还会说
  「这一轮已经跑了多久」（`server/hub/timer.ts:54`）。
- **「活动 / 已跑」不再只算已经结算的那一段**。修前展示侧取盘上的 `activeMs`，跑到第 40 分钟、这一轮还没结算
  就显示 0 或上一轮的旧值；同一单在 `hub_status`、任务视图、预算判定里是三个数字。现在三处都走
  `activeMsOf`（已结算 + 当前在飞这一轮），不足 1 分钟写秒、不再四舍五入成 `0m`（`server/hub/task-view.ts:82`、
  `server/hub/timer.ts:77`）。
- **重启不再「丢一段时长却仍写已量到」**。修前重启对账把在飞那一轮的 `turnStartedAt` 清成 `null` 就完了，
  `activeMs` 少一段却继续显示「已量到」。现在同一次写里标 `timerAttached=false`，并把丢掉多少秒写进 stderr
  （`server/hub/task-store.ts:1040`），展示侧立刻变成「未挂上」。
- **冻结期间「耗时」不再继续涨**。修前前端只扣已恢复的 `pausedMs`，正在冻结的那一段（`pausedAt`）没算，
  暂停 2 小时的班次显示「已跑 2h+」。现在前端耗时统一走一个纯函数：已恢复的冻结 + 正在冻结的那一段
  （`web/src/lib/hub-time.ts:24`），与服务端恢复摘要同一套口径。
- **版本号不再有两处真相**。修前 `server/mcp.ts` 硬编码 `version: '0.2.0'`，发版改 `package.json` 不会带着它走。
  现在两边都从 `package.json` 派生，读不到就是 `null`（不猜）。

### B 组：中枢页不再把「不知道」画成「没有」（PR #175 / `39b4034`｜清单 #7 #8 #10 #11 #13 #14）

- **200 但不是 JSON 的响应不再变成空对象**。修前解析失败被当成 `{}`，页面于是显示「还没有任务」——一个坏响应
  看起来像「一单都没有」。现在这种响应按失败处理，报文直接说「响应不是 JSON（…）」（`web/src/lib/api.ts:50`）。
- **首屏不再把「还没加载」画成「没有数据」，请求也有了超时**。修前三态只有两态（有数据 / 空），请求挂着不返回时
  页面什么都不会变。现在有独立的加载态「正在读取中枢状态…」（`web/src/lib/hub-status.ts:89`），GET 默认 20 秒超时
  （`web/src/lib/api.ts:19`）。
- **「在等谁」这一格不再是空的**。服务端一直下发 `waitingOn`（等审批 / 等决策 / 等预算），前端从来没用。现在任务行
  会写「等 X · 已等 N 分钟」（`web/src/components/HubView.tsx:367`），中文话术与 `hub_status` 的文字版同口径。
- **`paused` 不再在页面上显示成英文 token**。修前前端标签表少一个 `paused`，冻结中的班次直接显示 `paused`，
  也没有续跑入口。现在标签表覆盖服务端全部 12 个状态，`paused` 也在可续跑清单里（`web/src/lib/hub-status.ts:16`、
  `:143`）。
- **收件箱徽标不再数错东西**。修前徽标数的是父会话里未读消息的条数，列表列的却是审批 + 有结果的任务，于是
  「徽标 3、列表 0 条」。现在徽标只数列表里真有的行（`web/src/lib/hub-status.ts:105`），未读消息单独写成一句
  位置提示。
- **「已答 x/N」这个永远错的数字被删掉**。`/api/hub` 只返回 pending 决策，所以「已答」恒为 0，多题批次答掉一题后
  分母还会缩水。现在只有响应里真有已答题时才提「已答」，否则直说「全部待答」（`web/src/components/HubView.tsx:689`）。

### C 组：读数与报错不再吞掉坏消息（PR #177｜清单 #6 #9 #15 #16 #17 #18）

- **混合步（同一步既有 running 又有 exhausted / interrupted）不再一条出路都不给**。修前读侧提示只在派生状态是
  `blocked` 时出，派生先判 running，停住的那个任务就被跳过了。现在不看派生值，直接扫「停住的任务」交给同一套话术
  （`server/hub-tools.ts:925`）。
- **列表被截断时不再报成总数**。`/api/hub` 只给最近 50 单 / 20 个计划，响应里却没有总数，页面把 `length` 当总数写
  「50 条」。现在响应带 `totals`（`listed` / `total` / `truncated`，`server/index.ts:1292`），前端写「50 / 224 条
  （最近 50）」这类说法；默认 limit 没动。
- **闸门类错误开始给下一步**。步骤已终态、计划已关闭、未知岗位、`maxActive=0` 这四种以前只说「不行」，模型只能自己猜
  （实跑里就是白跑一轮）。现在每条报文都点名该调哪个工具、改哪个字段（`server/hub/spawn.ts:289` / `:711` / `:725`、
  `server/hub/plan-store.ts:1216`）。
- **证据机检不再把「读不了」说成「文件不存在」**。修前任何 `stat` 失败都报「不存在」，`EACCES` / `ENOTDIR` 也算——
  主脑于是去猜是哪个根路径写错了。现在只把 `ENOENT` 当缺席，其余如实报「读不了（errno）」（`server/hub/closing.ts:211`、
  `:213`）。
- **自动同步不再把 git 失败读成「已是最新」**。修前 `rev-list` 失败被写成 `behind = 0`，于是判「未落后上游，无需同步」，
  服务跑着旧代码而日志写着一切正常。现在失败单独成 `action: 'error'` 并点名「取不到落后数（…）」（`server/hub/auto-sync.ts:81`）。
- **`/api/health` 能证明「这个进程是什么时候起来的」**。新增 `startedAt` + `pid` + `code{commit,branch,dirty}`，
  合并后不必再人工 `ss` + `ps -o lstart`（`server/health.ts:43`）。其中 `code.commit` 在部署态还没生效，见下节。

### D 组：文档比代码旧（PR #176 / `04dfc4c`｜清单 #19）

这一批只改 `docs/hub-known-issues.md`（一个文件，32 增 7 删），不动代码；改的都是「文档里的结论与代码不一致」。

- **K26 不再写着「smoke 仍量不到（未修）」**。那一行说没有脚本守滚动条占位，实际 `web/scripts/mobile-smoke.mjs:72`
  已经摘掉 `--hide-scrollbars`、`:630` 起有会判失败的断言（`grep -rn ignoreDefaultArgs web/scripts` 是 3 处命中，不是 0）。
  发布说明若照旧结论写，会凭空多一条「这一维没守」（`docs/hub-known-issues.md:86`）。
- **K16 的证据补齐了**。原来写「PR #待合并单填」、回归项数 9，现在是 PR #150 / commit `942558a`、回归 12 项，
  并把实现搬家后的行号重指（`docs/hub-known-issues.md:74`）。留个占位号等于让人去猜是哪一单。
- **P15 从「schema 里没有这个字段」改成「已补出口」**。指南教 `intoWorktree`、工具参数表里却找不到，这个错已修
  （`docs/hub-known-issues.md:136`）。留着旧结论会让读者以为主脑还在白试。
- **V2 的回归项数从 11 改成 20**（复核日实测），并写明「11 项」是写这条时的数字（`docs/hub-known-issues.md:97`）。
- **「今天明确没做」里 P6 巡检那段重指了 ticker 的行号**（`docs/hub-known-issues.md:149`）：四个 job 的行号早已漂了，
  照旧行号去查会查到无关代码。

这一批还在文末加了一节《本次核对范围（2026-12-04）》，写清哪些改了、哪些故意不改（引「修前」代码的证据不该重指）。

## 已知缺口

这一版**没有**动的部分，逐条都在 [`docs/roadmap.md`](roadmap.md) 里有阶段与判据；这里只列边界，不重复论证。

- **多租户 / 沙箱未开工**（roadmap 的 ①A 授权 / ①B 运行时边界）：仍然单用户、单个访问 token、所有会话共享一个运行态；
  隔离 worktree 只隔离文件不隔离进程。①B 的「三档梯度」目前只有文档，代码没动。
- **K17 / K18（fork 临时卡、fork 深度与 `retired`）没做**，归 roadmap ②-1 / ②-2：单卡仍恒 1
  （`server/hub/spawn.ts:77` 的 `PER_CARD_CAP = 1`），`fork.from` 仍只允许 `base`（`server/hub/spawn.ts:693`），
  所以「在同一个 plan 里并行两个 develop 步」今天只有换卡或 `queue:true` 两条路。
- **P6 巡检 / `hub-clean` 单树粒度没做**，归 roadmap ②-0b：ticker 里没有「计划 done 了、名下的树还挂着」这种扫描
  （`server/index.ts:1749` 起的 job 清单），`scripts/hub-clean.mjs:140` 仍只认 `--plan` / `--workspace`，
  既无 planId 也无 taskId 的树两头都不在射程里。
- **预算整条线待定**（清单 #1 #4 #23，含 K1 轮次上限 / K4 暂停恢复上限）：用户已定「预算只提醒、不做阻塞」，
  所以这一版不改默认行为、不给修法——`blocked` 任务加预算的通道仍然没开，阈值也仍然没有。
- **部分完成：`/api/health` 的 `code.commit` 在部署态仍是 `null`**（清单 #18）。`startedAt` + `pid` 已生效，
  可以判断「进程换过没有」；但部署根不是 git 仓库，读不到 HEAD 就照实报 `null` + `error`。另有一单在补「多根解析」，
  合并后才算修完。在那之前，别拿 `code.commit` 判断「跑的是不是新代码」。

## 怎么验证

三条都能自己复算，不需要等到发版：

```bash
# 1) 部署进程是不是「新起来的」：startedAt / pid 都在（code.commit 为 null 是已知缺口，见上节）
curl -s http://127.0.0.1:44100/api/health
#   → {"ok":true,…,"startedAt":<毫秒时间戳>,"pid":<进程号>,"code":{"commit":…,"branch":…,"dirty":…}}
#   startedAt 早于你合并的时刻 = 跑的还是旧进程（K10：node --watch 会静默丢监听）

# 2) 门禁全量：0.3.0 分支实测 77 个脚本 → 75 passed / 1 warned / 0 failed / 1 skipped（exit 0）
node scripts/gate.mjs --all
#   无模型凭据的环境里 check-e2e 会按设计红（那是唯一已知红项，不是回归）
#   warned 是 check-hub-clean 的工作区体检；skipped 是 check-network（docker CLI 不可用）

# 3) `hub_status` 的计时四态（纯函数，不连服务、不读盘；这台 node 直接跑 .ts）
node -e "import('./server/hub/timer.ts').then(({timerStateOf:t,TIMER_STATE_LABELS:L})=>{const b={activeMs:0,turnStartedAt:null,timerAttached:null,timerTracked:true,startedAt:null};const c={未开始:b,计时中:{...b,turnStartedAt:Date.now()},已量到:{...b,timerAttached:true},未挂上:{...b,timerAttached:false},旧任务:{...b,timerTracked:false}};for(const[k,v]of Object.entries(c))console.log(k,'->',t(v),'|',L[t(v)])})"
#   → 未开始 -> idle | 未开始 … 旧任务 -> unknown | 未知（旧任务没记）
```

第 3 条也可以直接跑 `node scripts/gate.mjs -- check-hub-state-truth`：它断言的就是这四态（外加「活动 = `activeMsOf`」
「重启丢段标未挂上」「冻结含 `pausedAt`」「版本唯一真相」四件事）。
