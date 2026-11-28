# hub 已知问题清单（下次开工先看这里）

本文是「该做什么、什么还没验过、什么别信」的一张勾选表。流程语义不在这里重复：
派活模板与坑见 `docs/hub-workflow-playbook.md`，清理命令见 `docs/hub-clean.md`，
状态机见 `docs/hub.md`，三层状态见 `docs/hub-plan-status-model.md`。

## 怎么用这张表

1. 每条都带状态和证据；先按状态筛一遍，决定这一班动手、实测还是跳过。
2. 证据是 `文件:行号` 或一条命令；行号会漂移，定位以函数名 / 命令输出为准。
3. 引用任何「省了多少」「已验证」之前，先看本文的 LIMIT 与 VERIFY 两张表。

| 状态 | 含义 | 什么时候看 |
| --- | --- | --- |
| `TODO` | 待做，还没有实现 | 排下一班活 |
| `VERIFY` | 代码已实现，但没在真实现场跑过 | 想写「已验证」之前 |
| `LIMIT` | 已知限制，不打算修 | 引用数字或结论时排除 |
| `DECIDED-NO` | 已决定不做，写清是谁的决定 | 有人再提同一件事时 |
| `PITFALL` | 会让人白跑的坑 | 动手之前 |

## 表 1 该做的事（TODO）

| 编号 | 事项 | 影响面 | 建议做法 | 证据 |
| --- | --- | --- | --- | --- |
| K1 | 班次没有轮次上限（影响最大的一条） | 成本 ≈ 调用次数 × 每轮上下文：`t-mwwzwuno-d5c6` 7,067,825 tokens / 110 calls ≈ 64k/轮，多 10 轮就多 640k | goal 里写死「同类失败 ≥2 次或调用 >N 次就停下来报」；引擎侧在 `calls` 到阈值时给主脑一条提醒 | `docs/hub-workflow-playbook.md` §3.1；轮数唯一可量的字段是 `MetricRow.calls`（`server/hub/metrics.ts`） |
| K2 | `blocked` 任务没有超预算加时通道 | 开着硬停时：`hub_send` 被 `E_BUDGET` 拦、`hub_budget` 只认 running/exhausted → 加不了时也推不动，只能人工改盘。默认 `PI_HUB_BUDGET_ENFORCE` 未开（只记账不硬停），所以多数现场暂时看不出来 | 让 `hub_budget` 接受 blocked，或给 blocked 一条「只够收尾」的 `wrap` 通道 | `server/hub/budget.ts:296-297`；`server/hub/spawn.ts:814`；默认只记账见 `server/hub/spawn.ts:1161` |
| K3 | 主脑自身开销未入账 | 所有「省了多少 token」的结论只覆盖 worker 班次，缺主脑那一半 | 暂缓（用户 2026-11-26「先不管」）；在那之前引用经济性数字必须注明「只算班次」 | `recordMetric` 只在任务终态被调用（`server/hub/task-store.ts:829` 的 `isTerminal(next)`） |
| K4 | PAUSE 反复恢复没有上限 —— `未验证` | 暂停 / 恢复可以无限循环，没有计数也没有熔断；是否真的会打转没实测，以下是设计推理 | 引擎侧记 `resumeCount`，超阈值拒绝恢复或转 blocked；先按表 2 的 V1 实测再定阈值 | 未验证：`grep -rn "resumeCount\|pauseCount" server/` 无命中；`pausedMs` 只累计时长（`server/hub/spawn.ts:837`） |
| K5 | `hub_pause` 的回执没有结构化字段 —— **已修**（分支 `pi/turn-pi/99499853`） | 三个分支能直接按字段分开：①正在跑 → `status=pause-requested`（`pauseRequestedAt` 有值、`pausedAt=null`、`injected=true`）；②当时没在跑 → 当场冻结 → `status=paused`（`ref=pause-request`、`pausedAt>0`、`injected=false`）；③已暂停 / 已请求 → `status=already`（不重复注入、时间戳原样不改） | 回执 = 中文句子 + 一行结构化 JSON（`{` 开头）：`taskId` / `status` / `taskStatus` / `already` / `injected` / `pauseRequestedAt` / `pausedAt` / `reason`；两个时间戳取自任务 JSON 原值（没有就是 `null`，不用 0 冒充）；`hub_status` 查单个任务另外渲染 `pauseRequestedAt=` / `pausedAt=` | `server/hub/spawn.ts` 的 `PauseResult` / `pauseTask` / `pauseIdempotent`；`renderPauseReceipt`（`server/hub-tools.ts`）；`renderStatus(tasks, { detail })`（`server/hub/decisions-flow.ts`）；`TaskView.pauseRequestedAt` / `pausedAt`（`server/hub/task-view.ts`）；回归断言在 `scripts/check-hub-pause.mjs` 的 `hub_pause 工具回执：…` 与 `hub_status 单任务：…` 两条用例（`npm run check:hub-pause`，14/14） |
| K6 | `scripts/check-hub-plan-projection.mjs` 没有 `package.json` 入口 —— **已修**（分支 `pi/turn-pi/99499853`） | 现在 `npm run check:hub-plan-projection` 直接跑，不用记路径；入口紧跟 `check:hub-plan-tree`，与其他 check 同一形状 | 只加一行入口，脚本本体没动（仍由 PR #133 的 `a1c3852` 提供） | `package.json` 的 `"check:hub-plan-projection": "node scripts/check-hub-plan-projection.mjs"`；`grep -c 'hub-plan-projection' package.json` = 1（修前为 0/exit=1）；`npm run check:hub-plan-projection` 绿 |
| K7 | `paused` 占着 shared 工作区的串行写槽 —— **已修**（分支 `pi/turn-pi/ffd3847c`，commit `54a4044`） | 冻结的班次会把整个工作区永久堵死：如果它是孙任务（主脑不是派活者），主脑既不能 `hub_send` 也不能 `hub_cancel`（都是 `E_FORBIDDEN`），槽永远不放（现场：`t-mwyt6gmc-3c2a` 占着 `/workspace`） | 串行写槽判定改成 `holdsSerialSlot`（只认 `running` / `waiting` / `blocked`），`paused` 不占槽、但仍是 live（不许重复派活）；代价是冻结期间同工作区可能有别人在写，所以恢复前现查 `serialWriter`，冲突报 `E_WORKSPACE_BUSY`、任务继续冻着。**注意**：「让主脑能处置不是自己派出的孙任务」= 权限变更（谁能 `hub_cancel` 谁的班次）；用户已定（见 K11）：只放开「派它的父任务**不会再被推进**（`done` / `failed` / `cancelled` / `interrupted`）/ 已不在盘上」这一种取消（收尸），`hub_send` 不放开 | `server/hub/spawn.ts` 的 `holdsSerialSlot` / `serialWriter` / `sendToTask` 恢复分支；回归 `scripts/check-hub-pause.mjs` 的 `K7 paused 不占串行写槽…`（`npm run check:hub-pause`，18/18）；**已在运行进程生效（2026-11-27）**：`paused` 任务 `t-mwyt6gmc-3c2a` 冻结期间，同工作区 `/workspace` 派出的探针任务 `t-mwyzcfio-90e3` 20:51:01 被 `queued`（`hub_status` 显示「等t-mwyt6gmc-3c2a 收尾」= 旧进程仍把 `paused` 当占槽）；`docker restart` 后（容器 pid 1 `lstart` 20:54:17、服务 pid 13 `lstart` 20:54:20）探针 20:55:21 转 `running`、首条命令 `pwd && date +%s%3N` = `1795784124228`（20:55:24），期间 `t-mwyt6gmc-3c2a` 仍 `paused`（20:54:45 `hub_status`：`pausedAt=1795773574837`）→ 运行中的 `serialWriter` 已不再把 `paused` 当占槽 |
| K8 | 5.1 终态任务残留 `pauseRequestedAt` —— **已修**（commit `54a4044`） | 请求登记后 worker 把「停止」当成「先收尾」，直接 `hub_report`：`settlePause` 要求 `status==='running'`（返回 null），暂停没发生，但 `pauseRequestedAt` 永久留在 `done` 任务上（实测 `t-mwysx24m-e156`，现场见 `docs/hub-pause-v1-matrix.md` §5.1） | 进收尾态（`reported` / `done` / `cancelled` / `failed` / `exhausted` / `interrupted`）时统一清掉 `pauseRequestedAt` + `pauseReason`；`settlePause` 遇到非 running 也顺手清。判据：终态任务 JSON 里这两个字段是 `null` | `server/hub/task-store.ts` 的 `PAUSE_SEALED` 与 `transitionNow`；`server/hub/spawn.ts` 的 `settlePause`；回归 `scripts/check-hub-pause.mjs` 的两条 `5.1 …`；**已在运行进程生效（2026-11-27）**：与 K7 是同一个进程（commit `54a4044` 同时改了 `server/hub/task-store.ts`），服务 pid 13 于 20:54:20 启动、加载的 `server/hub/task-store.ts` mtime 是 `18:39:38`（早于启动时刻）；无独立行为证据，行为证据见 K7 行 |
| K9 | 5.2 冻结→取消漏记 `pausedMs` —— **已修**（commit `54a4044`） | 冻结 21679ms 后直接 `hub_cancel`：`pausedMs=0`、`elapsedMs=91928`（= `endedAt−startedAt`），冻结段被算成「在干活」（实测 `t-mwyt1ty5-b43f`，现场见 `docs/hub-pause-v1-matrix.md` §5.2） | 离开 `paused` 又不回 `running`（取消 / 判死 / 重启打断）时把 `(now − pausedAt)` 累加进 `pausedMs` 并清空 `pausedAt`；恢复（paused → running）仍由 `sendToTask` 自己算，避免重复累加。口径不变：`elapsedMs = endedAt − startedAt − pausedMs` | `server/hub/task-store.ts` 的 `transitionNow`（`thawed`）；回归 `scripts/check-hub-pause.mjs` 的 `5.2 …` 与 `scripts/check-hub-metrics.mjs` 的 `5.2 …`（有数字断言：`elapsedMs + pausedMs` = 墙钟）；**已在运行进程生效（2026-11-27）**：同进程已加载（`server/hub/task-store.ts` 的 `transitionNow`），行为证据见 K7 行 |
| K10 | 合并 `server/**` 后 `node --watch` 不重启，服务仍跑旧代码 | git 用「写新文件 + rename 覆盖」改写文件，**inode 换了，inotify 对旧 inode 的 watch 就永久失效**；Node 22（容器内 `node -v` = `v22.22.3`）的 `--watch-path` 不会给新 inode 补 watch。所以改过几次的文件会静默失去监听；`touch` 也救不回来——touch 的是新 inode，没 watch | ① 合并后必须验 `pid` + `lstart`（不是 health、不是 merge 状态）：`ss -lptnH 'sport = :44100'` 拿 pid → `ps -o lstart -p <pid>`，须晚于 PR 的 `merged_at`；② 要触发重启得 `touch` 一个**仍有 watch** 的文件，或直接 `docker restart`（最稳，不依赖 inotify 状态）；③ 长期方案可考虑改成轮询 / 启动时间戳自检。**重启打断后的正确姿势**：等启动自动续跑（K12，没交卷的会被重开会话拉起来），必要时再 `hub_send` 续跑补核；**不要 `hub_cancel`**——它把会话永久钉在 `interrupted`，活就白干了 | 2026-11-27：PR #137（merge `3be1196`，`merged_at` 18:39:22）改了 `server/hub/task-store.ts`、`server/hub/spawn.ts`，18:46 / 18:54 两次采样监听 44100 的 pid 仍是 `1119136`、`lstart` 仍是 `18:10:46`（比合并早 28 分钟）；`cat /proc/1/fdinfo/18` 有 74 个 `inotify wd`，`server/` 下 84 个文件里 14 个无 wd，`spawn.ts` / `task-store.ts` 在列（`stat -c %w`：`crtime` `18:39:38` = 合并时刻的新 inode）；`/tmp` 受控复现（node `v22.22.3`）：rename 覆盖后 append 不触发重启（`Restarting` 计数 2→2），`touch` 仍有 watch 的文件才触发（2→3）；`docker restart` 之后行为立刻变化（容器 pid 1 `lstart` 20:54:17、服务 pid 13 `lstart` 20:54:20，见 K7 行）。诊断任务 `t-mwyuv75d-0be5` |
| K11 | 孙任务孤儿化：父任务一收尾，它派出的班次就谁都管不了 —— **已修**（`server/hub/spawn.ts` 的 `orphanOf`，分支 `pi/turn-pi/d0168913`） | 主脑派 A、A 派 B；A `done` 收尾后 A 的会话结束，B 还 live 着，可 `cancelTask` / `sendToTask` 都只认 `task.parent.sessionId`（B 的父会话 = A），主脑对 B 既不能 `hub_send` 也不能 `hub_cancel`（都是 `E_FORBIDDEN`）：冻结的孤儿占着工作区、跑着的孤儿继续烧钱，没人能停（现场：`t-mwyt6gmc-3c2a`，`paused`，父 `t-mwys8v6g-0d94` 已 `done`） | 判据（`orphanOf`）：`parent.taskId` 非 null **且** 该任务要么已不存在、要么 `status` **不会再被推进**（`PARENT_STOPPED` = `done` / `failed` / `cancelled` / **`interrupted`**）——**不是** `isTerminal`（那个只有三态，会把「A 被进程重启打断、会话跟着没了」这种最典型的孤儿漏掉）；**`exhausted` 有意不算**（还能被 `hub_budget` 加时回 `running`，责任链没断）与 `reported`（成果还等人验收）同理；`parent.taskId === null`（顶层会话直派）**一般不算孤儿**，**但第三种形态例外**：`parent.taskId === null` 且 `parent.agent` 是编排角色（`main`）且 `parent.sessionId` 不是 caller ——**同一编排角色、不同会话**派出的活也算孤儿（成因记为 `session-only`，`parentStatus` 为 `null`；现场 `t-mwyt6gmc-3c2a` 的 `parent = { sessionId: '01a21c5e-…', taskId: null, agent: 'main' }`，是 V1 实测时用 `POST /api/chat {agentId:'main'}` 造的另一个 main 驱动会话派的活）。放开理由：**同一角色的会话边界不跨人**——这些会话都归同一个主脑，且 `hub_cancel` 本来就只有编排卡能调（`assertOrchestrator` 兜着），所以不存在「替别人处置他派出去的班次」；`parent.agent` 不是 `main`（`agent-docs` / `agent-turn-pi-core` 自己的会话）时**仍按原规则** `E_FORBIDDEN`，不误伤执行岗位的会话。守卫改成「`parent.sessionId` 是自己 **或** 该班次是孤儿 → 放行」，不是孤儿仍然 `E_FORBIDDEN`（文案说清「父任务还没结束，不归你管」）。**只放开 `hub_cancel`**：`sendToTask` 一个字没动——能收尸 ≠ 能接手指挥。`hub_status` 查单个任务时多渲染一行「孤儿：父任务 t-xxx 已 done（不归你管，但可以 hub_cancel 收尸）」，纯展示、不改状态、不加字段。**被否的方案**：给 `hub_cancel` 加 accept 闸门（先认领 / 接受才允许取消）——用户 2026-11-27 明确否决：不做 accept 闸门，也不加开关参数 / 新状态字段，只放宽守卫这一层 | 回归 `scripts/check-hub-cancel-cascade.mjs` 的 K11 ①～⑨（`grep -c "^await ok('K11" scripts/check-hub-cancel-cascade.mjs` = 9，全脚本 `grep -c "^await ok("` = 20，`node scripts/check-hub-cancel-cascade.mjs` 20/20 exit=0）；⑦ 是同角色跨会话能收尸，⑧ 是 `agent-docs` 跨会话仍 `E_FORBIDDEN`，⑨ 锁 `PARENT_STOPPED` 四态（含 `failed` / `cancelled`）防退化；`server/hub/decisions-flow.ts` 的 `renderStatus(…, { notes })`；`server/hub-tools.ts` 的 `hub_status` 单任务分支 |
| K12 | 被重启打断的班次以前不自动续跑，干到一半的活只能等人捞 —— **已决定改掉**（用户 2026-11-28：「干到一半被打断的，启动时自动拉起来接着跑」） | 旧行为：`reconcileTasks` 把 `running`/`queued` 判成 `interrupted`（`ref=process-restart`），`recoverInterruptedTasks` 只给**已经交过卷**（`result.did` 有正文）的补成 `reported`，没交卷的一律不碰（旧注释写的理由：「自动处理会越权」）。代价是每次改 `server/**` 触发重启，正在跑的班次就永久停在 `interrupted`，只能靠主脑 `hub_send` 续跑或 `hub_cancel`（后者把会话钉死）；主脑自己也是被打断的那一方时，整条链就没人推了 | **现在**：启动序列 `reconcileTasks → recoverInterruptedTasks → `autoResumeInterrupted`（`server/index.ts`，`task-store.ts` 同文件相邻实现）。选谁：`status === 'interrupted'` **且** 末条 `history.ref === 'process-restart'` **且** 没交过卷（`result.did` 为空，`autoResumable`）。对每条：`registry.open(task.sessionId)` 重开会话 → 注入**一句**极简提示 `服务重启了，继续执行。`（`AUTO_RESUME_PROMPT`；**不拼任务摘要、不重述目标与判据**——上下文本来就在会话文件里，重述只会让它花一轮对齐「哪份是新的」）→ `transition(…, 'running', { error: null }, now, { by: 'system', ref: 'auto-resume' })`。重开的会话会挂回正常派活那套轮次钩子（注入点 `HubDeps.attachTaskSession`，实现是 `server/hub/spawn.ts` 的 `attachTaskLifecycle`），否则续跑出来的任务会在跑但不算 activeMs、不记用量、不催收尾。**不加任何配额 / 次数上限**（用户明确说不要）；但**必须尊重 `PI_HUB_MAX_LIVE`**：并发槽满时留 `interrupted`、记进 `deferred`，由现有 pump 路径（`pumpSerialWorkspace`，收尾 / 取消 / 暂停腾槽都会走到）里的 `retryDeferredResumes()` 补一次。开关 `PI_HUB_AUTO_RESUME`（缺省开，`off` 时完全回到旧行为：只判不拉）。主脑核对轮：只要本次启动真判出被打断任务，就按 `parent.sessionId` 去重，给**每个派活会话**开**一轮**一句话提示（`parent.agent` 可能是 `web-*` 客户端 id，**不能**当角色判据，见 P14）（`服务刚重启：N 个任务被打断，已自动续跑 M 个，K 个等空位`，不列任务 id），同一进程只开一次；没有被打断任务 → 不开 | 回归 `scripts/check-hub-startup-recover.mjs` （`node scripts/check-hub-startup-recover.mjs`，11/11 exit=0）的 ①～⑥：① 无正文 → reopen + 注入文本等于 `AUTO_RESUME_PROMPT`（断言只有一句、不含目标 / 判据字样）+ 回 `running`（`by=system` / `ref=auto-resume`），并锁「末条 ref 不是 `process-restart` 的不续跑」；② 有正文 → 仍走 `reported`，且「有正文但过了时效仍停在 `interrupted`」的也不拉起；③ `PI_HUB_AUTO_RESUME=off` → 零动作；④ 槽满 → 留 `interrupted` + `deferred`，腾槽后 `retryDeferredResumes()` 补拉（并断言 `spawn.ts` 的 pump 路径确实接了它）；⑤ 没有被打断任务 → 假注册表 `open`/`prompt` 次数均为 0；⑥ 有 `main` 派活者 → 正好一轮、一句话。**未在真实现场验过（VERIFY）**：还没有一次真的重启把活拉起来的样本 |

## 表 2 已实现但没实测（VERIFY）

| 编号 | 事项 | 现状 | 下一步 | 证据 |
| --- | --- | --- | --- | --- |
| V1 | `hub_pause` 端到端（安全点冻结） | 已端到端实测通过（2026-11-27）：真班次 pause → resume，`pausedMs` 与墙钟冻结偏差 0ms；**剩余三条分支也已实测**：`pause-request`（请求时不在跑 → 当场冻结）、`pause-timeout-abort`（120s 没停稳 → abort 后冻结，实测 120030ms 到 abort）、`paused → cancelled`（冻结 21679ms 后取消）——明细见 [`docs/hub-pause-v1-matrix.md`](./hub-pause-v1-matrix.md) §3/§4。另：**`paused` 跨重启保持冻结 = 设计**，不是遗漏（第二实例实测 `t-mwyt6gmc-3c2a`：重启后仍 `paused`、`pausedAt=1795773574837` 原样、没有 `interrupted`；同一条启动路径上的合成 `running` 对照组被记为 `interrupted(process-restart)`） | 五种边都已实测过；本轮挖出的三条收尾遗漏已修（见表 1 的 K7 / K8 / K9） | 实测 `t-mwyksj3s-0099`：`pauseRequestedAt`=1795759467716 → paused 1795759474354（`ref=turn-boundary`，6638ms，远小于 `PI_HUB_PAUSE_TIMEOUT_MS`=120000）；steer 落在 step-01 的 bash（`durationMs=15010`）之后、下一轮之前，未打断进行中的调用；会话 jsonl 里 `pause-timeout-abort` 0 次；恢复冻结 47920ms = `pausedMs`（偏差 0ms），从 step-02 续跑、step-01 未重写。可核对：`runtime/hub/tasks/t-mwyksj3s-0099.json` 的 `"ref": "turn-boundary"`（第 47 行）、`runtime/hub/metrics.jsonl:71`（`pausedMs=47920`、`elapsedMs=238529`）；打桩回归是 `scripts/check-hub-pause.mjs`（`grep -c '^await ok('` = 18，本轮新增 5.1 ×2 / 5.2 / K7 四条） |
| V2 | 取消级联在真实多计划场景没跑过 | 11 项也是夹具测试，没在「父任务 + 子计划 + 子任务」现场取消过 | 造一个三层真实现场 cancel 一次，核对回执里的级联统计与子计划 note | 11 项 = `grep -c '^await ok(' scripts/check-hub-cancel-cascade.mjs` |

## 表 3 已知限制（LIMIT，不打算修）

| 编号 | 事项 | 为什么不修 | 引用时注意 | 证据 |
| --- | --- | --- | --- | --- |
| L1 | `wt_59e5efda` 归属漂移 | 别人的常驻工作树，按规矩不动 | `check-hub-clean --strict` 会常驻 exit=3（0 违反 / 1 警告），那不是失败 | 本轮实测 exit=3、1 条 WARN「既无 planId 也无 taskId」；码表见 `docs/hub-clean.md:210` |
| L2 | 历史 pending acceptance | 已关闭计划只读（`E_PLAN_CLOSED`），补判断等于改历史 | 想区分「历史未判断」与「待判断」要加 `legacy/unjudged` 状态，可选但不排期 | 本轮实测 26 条（27 个计划；其中 7 条落在 7 个已关闭计划里），命令见文末；早先记录 21 条，样本随新计划增长 |
| L3 | metrics 里 `planId` / `stepId` 为 null 的历史行 | C 之前的派活没有归属，回填不了 | 读侧把旧行读成「根 = 自己」且不重写历史行，别把 null 当异常 | `/runtime/hub/metrics.jsonl` 本轮 67 行里 22 行 `planId` 为 null；`server/hub/metrics.ts:224` |
| L4 | adhoc 计划与正式计划在列表里并列 | 用户已明确要求不隐藏（见 D2） | 看到 adhoc 不是 bug：它只是归属索引，不能加步骤 | `docs/hub-plan-tree.md:254-265`；树不按 adhoc 过滤（`server/hub/plan-tree.ts:196`） |
| L5 | `hub_pause` 没有级联暂停（一次只冻结一个班次） | 用户 2026-11-27 决定不补：暂停的恢复侧天生需要"给每个班次一条指令"（`hub_send` 的 text 是必填，恢复消息 = 【恢复】摘要 + 你这句话），所以"父恢复要不要带着子一起恢复"是策略决定，没有默认答案；而暂停是可逆的实时操作，半成品级联（A 冻住、B 还在跑、C 是 queued 直接 `E_PAUSE_STATE`）没有任何状态机边能表达，比不做更糟 | 想"整条链停"只有两条路：① `hub_cancel` 根任务——会级联，且 `CANCELLABLE` 里含 `paused`，所以挂着的冻结子任务会一起被取消（不可逆）；② 逐层 `hub_pause`——只能由**该任务的父会话本人**调，别的主脑会得到 `E_FORBIDDEN 只能暂停自己派出的班次`。另注意暂停期间子任务的 report / 决策答复只进收件箱，不会把暂停的班次叫醒（`hubLocked` 直接 return；决策投递有 `status !== 'waiting'` 守卫） | `server/hub/spawn.ts:987-1035`（`pauseTask` 全文无 `cascadeCancel`，与 `cancelTask` 的 `spawn.ts:1047-1075` 对比，级联调用在 `1059`）；`server/hub/cascade.ts:24`（`CANCELLABLE` 含 `paused`）；`server/chat/bridge.ts:52`（`hubLocked` 不叫醒）；`server/hub/decisions-flow.ts:262`（`if (task.status !== 'waiting') return`）；恢复侧 `server/hub/spawn.ts:833-855`（恢复分支注入 `resumeBrief`，`hub_send` 的 text 必填见 `server/hub-tools.ts:436`） |

## 表 4 已决定不做（DECIDED-NO）

| 编号 | 事项 | 决定 | 谁定的 | 证据 |
| --- | --- | --- | --- | --- |
| D1 | 主脑自身开销入账 | 不做 | 用户 2026-11-26「先不管」 | 与 K3 同一条，别重复提 |
| D2 | 隐藏 adhoc 计划 | 不隐藏，跟正常 plan 一样显示 | 用户 | 与 L4 同一条 |
| D3 | adhoc 计划追加 step | 不允许；要长大就新建正式计划（可用 `supersedes` 指过去） | 代码即决策 | `E_PLAN_ADHOC_LOCKED`（`server/hub/plan-store.ts:1221`） |
| D4 | 计划自动关闭 | 不做：`outcome` 是判断，自动关闭会抹平事实差异 | 架构决策 | `docs/hub-plan-tree.md:237`；`server/hub/cascade.ts:11-12` |

## 表 5 易踩坑（PITFALL）

| 编号 | 坑 | 正确做法 | 证据 / 条目 |
| --- | --- | --- | --- |
| P1 | `hub-clean` 不读 git config | 外层注入 `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0='!node scripts/git-credential-pi.mjs'` | playbook §4 第 1 条；`scripts/hub-clean-core.mjs` 的 git 调用只透传 `process.env`（本轮三单各踩一次） |
| P2 | 把路径拼在 cred proxy URL 后面 | 目标只走 `x-pi-target: <完整 URL>` 头，proxy URL 本身不带后缀 | playbook §4「把路径拼在 cred proxy URL 后面」 |
| P3 | `git push origin A:<sha>` | 远端会多出一个叫 `<sha>` 的分支；必须写全限定 `A:refs/heads/B` | 本轮 `/tmp` 复现：推送后远端出现 `refs/heads/9cc69a3f52b6…` |
| P4 | 分支没 push 就 `ls-remote` | 返回空且 exit=0，别据此判断「远端没有」；先 push 再建 PR | 本轮 `/tmp` 复现：`git ls-remote --heads origin feat` 无输出、exit=0 |
| P5 | 把 `--strict` 的 exit=3 当失败 | 3 = 有警告无违反；失败是 1（还有活资源） | `docs/hub-clean.md:210`；本轮实测 exit=3 / 0 违反 1 警告 |
| P6 | 重启打断 ≠ ff 没完成 | 先 `git rev-parse HEAD` 再决定是否重跑；合并本身幂等（`merge-base --is-ancestor` 命中就返回 alreadyMerged） | `server/worktrees.ts:679-686` |
| P7 | 派活给的行号锚点会漂移 | 写「以函数名为准」，核对用 `sed -n '<行>p'` | 本轮实例：任务书写 `server/hub/metrics.ts:147 recordMetric`，实际在 186 行 |
| P8 | `/api/hub/tasks` 不存在 | 探活用 `/api/hub/tree` 或 `/api/hub/metrics` | 路由只有 `server/index.ts:1317`（tree）与 `:1325`（metrics） |
| P9 | 报表里有那张表 ≠ 新字段生效 | 读侧会兼容旧行（缺字段补默认值），判断新字段要看磁盘新行有没有它 | `server/hub/metrics.ts:224-226`「旧行……不重写历史行」 |
| P10 | `elapsedMs` 与 `wallMs` 起点不同（`elapsedMs = (endedAt − startedAt) − pausedMs`，`wallMs = endedAt − createdAt`），照「`elapsedMs ≈ wallMs − pausedMs`」验算会差出排队时长 | 扣冻结用 `elapsedMs`，扣排队再看 `startedAt` | `server/hub/metrics.ts:103-104`；本轮差 33378ms = `startedAt − createdAt`（271907 vs 238529） |
| P11 | 前端改完合并了，界面却没变化：`web/dist` 是构建产物、**不进 git**（`.gitignore:7` = `web/dist/`）；容器只挂只读卷 `./web/dist:/app/web/dist:ro`（`docker-compose.yml:65`，`PI_WEB_DIR: /app/web/dist` 见 `docker-compose.yml:43`）。合并只改 `web/src`，dist 还是旧的 | 合并后**必须在 base 里**（不是 worktree）跑 `npm run build:web`，并验证三件事：`web/dist/index.html` 引用的主 JS hash 变了、新产物里 `grep` 得到这次的标志串、`curl` 首页 200 | 2026-11-27：前端改动在 `ba55a97`（PR #131，16:21 +0800）合并后没重建 dist（`web/dist` 仍是 2026-11-24 的产物，引用 `index-DtBZ7bSI.js`；当天更早合的 `865fa6c` 是 docs-only），16:27 用户报「前端发版了吗 没变化呢」；base 里补跑 `npm run build:web`（exit=0，built in 51.66s，任务 `t-mwypy47c-3c5e`）后主 JS 变成 `index-Dbt1stu-.js`；图标版合并 `559b986`（PR #132）后重建为 `index-DhEamxNi.js`，`grep -c 'code-copy-check' web/dist/assets/index-DhEamxNi.js` = 1（任务 `t-mwyqpuf8-840e`）；当前 `web/dist/index.html:124` 引用的就是这只 |
| P12 | 合并 `server/**` 后**不能假定服务会重启**：「合并成功」与 `health 200` 都不证明新代码在跑——`node --watch` 可能**完全没有反应**（原因见 K10），进程仍是旧的。被重启掐断只是其中一种结局（会发生，但不该被当成必然）：服务是 `node --watch-path=./server` 起的（`Dockerfile:131`，`Dockerfile:128-130` 的注释写明「会中断正在跑的那一轮」），合并落盘瞬间重启会把正在跑的那一轮掐断，任务记 `interrupted` 且 `ref=process-restart` | **唯一可靠的判据是进程启动时刻**：`ss -lptnH 'sport = :44100'` 拿 pid → `ps -o lstart -p <pid>`，这个时间必须晚于 PR 的 `merged_at`；无论哪种结局，都要先验进程、再验行为（`health 200` 不算数）。配套：合并类任务的 `hub_report` 在 push/merge **之前**写好结论（或至少先落一条 `hub_say`）；被打断或没重启都**不要重推**，用 `hub_send` 续跑只做补核（PR merged 状态、base HEAD、pid + lstart、回归重跑）；判断「合并完成没」用 `git merge-base --is-ancestor <dev commit> HEAD` + `rev-list --count`，别只认某一个 merge commit | 两种结局都有样本。①**被掐断**：`t-mwyqw22c-8866` 合 PR #133（merge `2c0945c`）后落 `interrupted`/`process-restart`：`node -e 'const t=require("/runtime/hub/tasks/t-mwyqw22c-8866.json");console.log(t.history.filter(h=>h.s==="interrupted"))'` 输出 `[ { t: 1795769790684, s: 'interrupted', by: 'system', ref: 'process-restart' } ]`（该任务现已 `done`）；`hub_send` 补核确认 merged:true、base HEAD==origin、服务重启后 health 200。②**根本没重启**：2026-11-27 合 PR #137（merge `3be1196`，`merged_at` 18:39:22）后 18:46 / 18:54 两次采样 `ss -lptnH 'sport = :44100'` 都是 pid `1119136`、`ps -o lstart` 都是 `18:10:46`（比 `merged_at` 早 28 分钟），`health` 全程 200，服务一直跑旧代码（机理与处置见 K10） |
| P13 | 看到 `hub_plan read` 里步骤「没绑任务 / 进度 idle」就以为 `step.verify` 没跑：其实 `closing.stepVerifyCommand` 是用 **`task.planId` + `task.stepId`** 去计划里找 verify 命令的（`server/hub/closing.ts:119-123`，取不到才回落 `PI_HUB_VERIFY_CMD`，见 `server/hub/closing.ts:233`），跟 `step.taskIds` 有没有绑定无关 | 判断门禁跑没跑，看任务 JSON 的 `closing.data.verify`（`passed` / `skipped`）与 `verifyCmd`；计划投影是另一回事（2026-11-27 已修：读侧 `stepTaskIds` 在 `taskIds` 为空时回落任务侧 `planId+stepId` 扫描，见 `server/hub/plan-derive.ts:100-104`） | 2026-11-27 我误判「verify 被跳过」，实际 `t-mwyoc7dg-3132.json` 的 `closing.data` 是 `"verify":"passed"`、`"verifyCmd":"node scripts/check-markdown.mjs && npm run check:web"`；同日 `t-mwyqb960-9d9c` 也是 `verify: passed`。复算：`node -e 'console.log(require("/runtime/hub/tasks/t-mwyoc7dg-3132.json").closing.data)'` |
| P14 | 把 `parent.agent` 当角色判据（`parent.agent === 'main'`） | 判「谁派的活」只能用 `parent.sessionId`（派活会话）或任务归属（`task.sessionId` ↔ `taskForSession`）；真要判角色得看会话的卡（`cardKind`），别从 `parent.agent` 推断 | 机理：`parent.agent` 记的是派活会话的 `Session.agentId`（`server/hub/spawn.ts` 的 `createTask` 取自 `server/hub-tools.ts` 的 `host.agentId`），而 `/api/chat` 重开已有会话且没带 `agentId` 时把它设成 `web-<clientId 前 8 位>`（`server/index.ts:1014`）——角色（卡）其实是从 session entry 恢复的，只有这个字段被改写成了客户端 id。现场（2026-11-28）：K12 自动续跑实测任务 `t-mwzuyg9r-bff5` 的 parent 块是 `{"sessionId":"01a21b8c-bd83-725a-b59e-0583ad469312","taskId":null,"agent":"web-d17d19a6","domain":"general"}`（`runtime/hub/tasks/t-mwzuyg9r-bff5.json`），于是 `notifyOrchestrators` 的 `parent.agent !== 'main'` 白名单把主脑自己派的任务全滤掉：被打断 2 次都被自动续跑拉起（续跑本身正常），但主脑**一条核对提示都没收到**。样本分布（`node -e` 复算见文末）：153 个任务 JSON 里 `parent.agent` 记 `web-*` 的 113 个、`main` 的 39 个、null 的 1 个，`parent.taskId` 全为 null。连带：`server/hub/spawn.ts:1208` 的 `orphanOf` 第三分支（`parent.agent !== ORCHESTRATOR_AGENT` → 不算孤儿）按同一分布几乎不会在真实场景命中，只有显式 `POST /api/chat {agentId:'main'}` 起的驱动会话才记 `main`（K11 ⑦ 的现场就是这样来的）；本轮**只修 notify**，`orphanOf` 没动——换成「父会话不属于任何任务」会一次性放开 113 个 `web-*` 派活任务的取消权（含别人 Hub 页正在管的活），并且与 `scripts/check-hub-cancel-cascade.mjs` 的 K11 ④ / ⑧ 两条守卫断言相冲，需要先定产品口径 |


## 证据怎么复算

所有数字都是 2026-11-26 在 `pi/turn-pi/22223d94`（base `a4e8de9`）上量的，口径写在命令里，
样本会随新班次增长，复算时以当场输出为准。

```bash
# metrics 行数与 planId 为 null 的行数（本轮：67 / 22）
node -e 'const fs=require("fs");const ls=fs.readFileSync("/runtime/hub/metrics.jsonl","utf8").trim().split("\n");
let n=0;for(const l of ls)if(!JSON.parse(l).planId)n++;console.log("lines",ls.length,"planId-null",n)'

# pending acceptance 计数（本轮：27 个计划 / 26 条 pending）
node -e 'const fs=require("fs"),d="/runtime/hub/plans";let p=0,f=0;for(const x of fs.readdirSync(d)){
if(!x.endsWith(".json"))continue;f++;const pl=JSON.parse(fs.readFileSync(d+"/"+x,"utf8"));
for(const s of pl.steps||[])if(s.acceptance?.state==="pending")p++;}console.log("plans",f,"pending",p)'

# parent.agent 分布（P14；本轮：153 个任务，web-* 113 / main 39 / null 1，parent.taskId 全为 null）
node -e 'const fs=require("fs"),d="/runtime/hub/tasks";const t=fs.readdirSync(d).filter(x=>x.endsWith(".json")).map(x=>JSON.parse(fs.readFileSync(d+"/"+x,"utf8")));
const c={};let tid=0;for(const task of t){const p=task.parent||{};const k=p.agent==="main"?"main":(p.agent||"").startsWith("web-")?"web-*":String(p.agent??"null");c[k]=(c[k]||0)+1;if(p.taskId)tid++;}
console.log("tasks",t.length,"parentTaskId-set",tid,c)'

# 工作区体检（本轮：exit=3，0 违反 1 警告）
unset PI_SESSION_DIR; node scripts/check-hub-clean.mjs --workspace turn-pi --strict; echo "exit=$?"
```

跑 check 前 `unset PI_SESSION_DIR`：本机它是 `/sessions`，不摘会让脚本对真实会话目录读。
