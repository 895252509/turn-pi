# hub_pause V1 剩余分支实测矩阵（2026-11-27）

> **2026-12 更新（存储重写）**：本文的实测结论是**当时**的现场，仍然有效；但里面引用的
> `task-store.ts:NNN` 行号与「`status` 字段」的写法已经过期——现在任务只存事件日志
> （`tasks/<taskId>.jsonl`），`paused` / `pausedMs` / `pausedAt` 由 `task-fold.ts` 从
> `froze` / `thawed` / 落地三类事件现算。口径与映射表见 `docs/hub-task-storage.md`。

V1（暂停 = 安全点冻结）此前只验过 `ref=turn-boundary`（`t-mwyksj3s-0099`，见
`.scratch/hub-pause-e2e/evidence.md`）。本文把剩下的四条边在**运行中的主实例**上真跑：

| # | 场景 | 一句话结论 |
|---|------|-----------|
| 1 | `pause-timeout-abort` | **通过**（主实例真触发）：请求 `1795772482863` → 120030ms 后 abort 并落 `paused(ref=pause-timeout-abort)`；`pausedMs` 从 **abort 时刻**起算（176963ms），不是请求时刻 |
| 2 | `pause-request` | **主实例不可达**：running 的班次会话一定有 `sessionId` 且 `hubLocked`，`chat.busy` 恒为 true；该分支只在单测级（假会话）验证语义（`pausedAt` 与请求同毫秒、`injected=false`） |
| 3 | `paused → cancelled` | **通过**（有遗留字段）：`history` 追加 `{s:'cancelled',by:'system'}`，`pausedMs` 停在冻结值 0；`pausedAt` 仍留在已取消任务上（观察项，未改码）；无子任务，级联为空，与 L5 现状一致 |
| 4 | `paused → interrupted` | **预期与实现不符**：`paused` 不参与重启对账（`task-store.ts:893` 只处理 running/queued），重启后仍是 `paused`，**不会**出现 `{s:'interrupted',ref:'process-restart'}`。第二实例同路径实测 + 合成 running 控制组 |

- 主实例：`http://127.0.0.1:44100`，`PI_HUB_PAUSE_TIMEOUT_MS` 未设置 → 默认 `120000`（`server/hub/spawn.ts:883`）。
- 测试任务全部 `v1-` 前缀，由**一个普通会话**（`agentId=main`，sessionId `01a21c5e-bf3c-7666-8659-316d9255a751`）调
  `hub_spawn` / `hub_pause` / `hub_cancel` 产生：`hub_pause` 只在主脑卡里、没有 HTTP 路由（`server/index.ts`
  只有 `/api/hub/cancel`、`/api/hub/resume`，没有 `/api/hub/pause`），所以只能经会话工具调用。
  这些任务的 `parent.sessionId` 就是这个驱动会话。
- 时间单位：**epoch ms**（UTC ISO 仅作可读性）。所有结论都能用
  `runtime/hub/tasks/<id>.json` + 会话 jsonl 复算，复算命令见文末。

---

## 1. `pause-timeout-abort`（主实例真触发）

任务 `t-mwysk898-5604`（agent `agent-docs`，workspace `workspace`，shared）：
目标只有一步——单次 bash `date > a-start.txt && sleep 180 && date > a-end.txt`。

| 项 | 值 |
|---|---|
| 怎么造 | `hub_spawn` 派一个 180s 单步班次；等 `a-start.txt` 出现（bash 已在跑）后 `hub_pause(task, reason)`；**不设** `PI_HUB_PAUSE_TIMEOUT_MS`，等 120s 自然升级 |
| 请求时刻 | `pauseRequestedAt = 1795772482863`（`2026-11-27T09:41:22.863Z`；agent 侧 `hub_pause` 工具结果 `1795772482871`） |
| bash 开始 / 被 abort | 开始 `1795772473201`（`a-start.txt`）；被 abort `1795772602877`（`toolResult`，`isError=true`，`durationMs=129689`，文本 `Command aborted`） |
| 超时触发（abort） | `1795772602893` = `pausedAt`；`pausedAt − pauseRequestedAt = 120030ms`（≈ 默认 120000 + 30ms 调度误差） |
| `history` | `{"t":1795772602893,"s":"paused","by":"system","ref":"pause-timeout-abort"}` |
| `pausedMs` 起点 | **abort 时刻**：`hub_send=1795772779856`，`pausedMs=176963` = `1795772779856 − 1795772602893`；若从请求时刻算应是 `296993`，实测不是 |
| 半截产物 | 只有 `a-start.txt`（`1795772473201`）；`a-end.txt` **不存在** → `sleep` 被拦腰 abort，写文件的两端只有前半 |
| 会话是否可用 | 可用：同一 session 恢复后没有再重跑 bash，只补了一次 `hub_report` |
| `hub_send` 能否接着跑 | 能：`1795772779856` → `running(ref=resume)`，`turnStartedAt` 重新开始，`1795772785717` 交卷 |
| 结论 | **通过** |

同刻旁证（会话 jsonl `2026-11-27T09-41-07-930Z_01a21c61-4ad9-7666-8659-316e8ab1cd74.jsonl`）：

- 第 12 行 `toolResult bash`：`"Command aborted"`、`isError: true`、`durationMs: 129689`、`timestamp: 1795772602877`
- 第 13 行 `user`：`主脑要求暂停（原因：v1 超时 abort 实测：等默认 120s 超时）…`（`message.timestamp=1795772482870`，
  即请求时刻就注入了 steer，但它只能排在**进行中的 bash 返回之后**生效）
- 第 14 行 `assistant`：`stopReason: error`（abort 收尾）
- 第 15 行 `user`：`【恢复】你在 2026-11-27 17:43 因「v1 超时 abort 实测…」暂停。之前进度：… paused(pause-timeout-abort)…`

复算：

```bash
python3 -c "import json;d=json.load(open('runtime/hub/tasks/t-mwysk898-5604.json'));print(d['status'],d['pausedAt'],d['history'][-1],d['pausedMs'],d['activeMs'])"
# paused 1795772602893 {'t':1795772602893,'s':'paused','by':'system','ref':'pause-timeout-abort'} 176963 140774
python3 -c "print(1795772602893-1795772482863, 1795772779856-1795772602893, 1795772779856-1795772482863)"
# 120030 176963 296993
ls /tmp/v1-pause/a-*.txt   # 只有 a-start.txt
```

> `activeMs` 说明：`settlePause` 在 `turnStartedAt` 非空时同一次迁移里结算这一轮（`spawn.ts:946`），
> 暂停那一刻 `activeMs=134921`（= `1795772602893 − turnStartedAt 1795772467972`），
> 所以这 129.7s 的「等 abort」被记进 `activeMs`，没有留下半截 `turnStartedAt`（暂停后是 `null`）。

---

## 2. `pause-request`（请求时没在跑 → 当场冻结）

| 项 | 值 |
|---|---|
| 能否在主实例造 | **不能（不可达）**。见下面的代码路径与理由；没有主实例实测数据，**不能**写成已验证 |
| 请求时刻 / `pausedAt` | 不适用（主实例无可触发入口）；单测级探针里 `pausedAt − 请求 = 0ms` |
| 分支定义 | `server/hub/spawn.ts:1014-1017`：`patchTask({pauseRequestedAt})` 之后 `if (!chat?.busy) { settlePause(ref:'pause-request'); return {status:'paused', injected:false} }` |
| 要命中它需要 | 任务 `status=running` **且** `registry.find(task.sessionId)` 为空 **或** 该 chat `busy=false` |
| 为什么 running 时 busy 恒真 | ① 派活时就带着 `sessionId` 进 running（`server/hub/spawn.ts:520-523`）；② 班次会话创建即 `hubLocked=true`（`server/engine/session.ts:292`，重开认领时 `:326`）；③ 空闲回收跳过 `busy || hubLocked`（`server/engine/registry.ts:122`），所以运行中的班次会话**不会被清出内存**；④ 只要这一轮在跑，`busy` 就是 true，唯一的空档是「transition→prompt」之间几毫秒的窗口，外部调用无法稳定命中 |
| 结论 | **不可达**（主实例）。语义只在单测级证明（见下） |

单测级探针（`/tmp/v1-pause/probe-pause-request.mjs`，**不碰主实例 runtime**：`PI_RUNTIME_DIR`/
`PI_HUB_DIR`/`PI_SESSION_DIR` 全指向 `mkdtemp` 临时目录，假 chat `busy=false`，走真实 `pauseTask`+`settlePause`）：

```json
{"result":{"status":"paused","already":false,"injected":false},
 "nowBefore":1795773610044,"pausedAt":1795773610044,"pausedAtMinusBefore":0,
 "pauseRequestedAt":null,"turnStartedAt":null,"pausedMs":0,"activeMs":0,
 "history":[...,{"t":1795773610044,"s":"running","by":"system"},
            {"t":1795773610044,"s":"paused","by":"system","ref":"pause-request"}],
 "prompts":[],"aborts":0}
```

即：该分支一旦命中，`pausedAt` 与请求**同一毫秒**、不注入 steer（`prompts=[]`）、不 abort、`turnStartedAt=null`。
这与主实例上观察不到它并不矛盾——它只是外部不可达，不是实现缺失。

> 想把这条变成主实例可测，需要一个「running 但本会话不在内存/不在忙」的合法状态；
> 现在 `paused` 是唯一「冻结但活着」的状态，而它已经不是 `running`（`pauseTask` 会走幂等分支），
> 所以主实例没有入口。

---

## 3. `paused → cancelled`

任务 `t-mwyt1ty5-b43f`（v1-pause-cancelled-2；第一个尝试 `t-mwysx24m-e156` 见 §5，失败原因是被测 worker 先交卷）。

| 项 | 值 |
|---|---|
| 怎么造 | 派一个单步 `sleep 60` 的班次；`b2-start.txt` 出现后 `hub_pause`；等这一轮自然结束 → `paused(ref=turn-boundary)`；然后 `hub_cancel` |
| 请求（`hub_pause` 工具结果） | `1795773302386`（`2026-11-27T09:55:02.386Z`） |
| 冻结（`pausedAt`） | `1795773359451`，`ref=turn-boundary`；`pausedAt − 请求 = 57065ms`（= 那一步 sleep 的剩余时长，安全点） |
| `hub_cancel` | `1795773381144`（工具结果）→ `cancelled` 迁移 `1795773381130` |
| `history` | `queued(created) 1795773289181` → `running 1795773289202` → `paused(turn-boundary) 1795773359451` → `{"t":1795773381130,"s":"cancelled","by":"system"}` |
| 最终 `status` | `cancelled`，`endedAt=1795773381130`，`error=null` |
| `pausedMs` 是否停在冻结值 | 是：`pausedMs=0`（冻结时长只有恢复时才累加，`server/hub/spawn.ts:837`；取消路径不动它）。metrics 行 `pausedMs=0`、`elapsedMs=91928 = endedAt−startedAt`——**这 21.7s 冻结被算进了 elapsed** |
| 级联 | 该任务无子任务：无「`parentPlanId != null` 且 `createdBy.taskId=它`」的计划（`server/hub/cascade.ts:100`），回执也没有级联后缀（`server/hub-tools.ts:1081-1085` 只在校级联非空时追加），等价 `{plans:[],tasks:0}`。L5 现状一致：`hub_pause` 本身无级联（`pauseTask` 全文 `spawn.ts:987-1035` 没有 `cascadeCancel`，它只在 `cancelTask` 里 `:1059` 出现）；取消侧 `CANCELLABLE` 含 `paused`（`cascade.ts:24`），所以**若真有 paused 子任务，取消根任务会把它一起取消**（`cascade.ts:148-161`，paused 还会 `stopSession(abort=true)`） |
| 遗留观察 | 取消后 `pausedAt` 仍是 `1795773359451`（未清零）：`cancelTask` 的迁移只传 `{error:null}`（`spawn.ts:1057`）。不影响状态机与 metrics（后者读 `pausedMs`），但任务 JSON / UI 上会一直显示一个过去的冻结时刻 |
| 结论 | **通过**（带一条遗留字段观察） |

复算：

```bash
python3 -c "import json;d=json.load(open('runtime/hub/tasks/t-mwyt1ty5-b43f.json'));print(d['status'],d['pausedMs'],d['pausedAt'],[h['s']+':'+str(h.get('ref','')) for h in d['history']])"
# cancelled 0 1795773359451 ['queued:created','running:','paused:turn-boundary','cancelled:']
grep -n 't-mwyt1ty5-b43f' runtime/hub/metrics.jsonl | tail -1   # pausedMs":0,"elapsedMs":91928
```

> 主脑会把「有子任务时的级联」当作 L5 的一部分核对；这里只能证明**当前不可达**：
> `hub_spawn` 只接受 `kind=domain|variant` 的卡（`server/hub/spawn.ts:599`），而带 hub 工具的卡是
> `main`（`kind=orchestrator`），所以班次不可能再派子班次——`createdBy.taskId` 永远不会有值。
> 代码侧 `CANCELLABLE` 含 `paused`、`stopSession(..., true)` 也在，语义是留着的。

---

## 4. `paused → interrupted`（留一个 paused 任务 + 第二实例验证重启对账）

**留着的任务：`t-mwyt6gmc-3c2a`（status=`paused`，`pausedAt=1795773574837`）**，请主脑在重启窗口后核对它。

| 项 | 值 |
|---|---|
| 怎么造 | 派单步 `sleep 60` 班次（workspace `workspace`，shared）；`c-start.txt` 出现后 `hub_pause`；这一轮自然结束 → `paused(ref=turn-boundary)`；**不恢复**，留着 |
| 请求（`hub_pause` 工具结果） | `1795773523558` |
| 冻结（`pausedAt`） | `1795773574837`，`ref=turn-boundary`；`pausedAt − 请求 = 51279ms` |
| 当前快照 | `status=paused`、`pausedMs=0`、`pauseRequestedAt=null`、`turnStartedAt=null`、`activeMs=69607`、`endedAt=null`、`result=null`、`error=null`；sessionId `01a21c71-1eb0-7666-8659-31753c8c4cff`（会话文件在 `/sessions/2026-11-27T09-58-25-200Z_01a21c71-1eb0-…jsonl`） |
| `history` | `queued(created) 1795773505188` → `running 1795773505218` → `{"t":1795773574837,"s":"paused","by":"system","ref":"turn-boundary"}` |
| 重启后**预期（按代码）** | `history` **不会**多出 `interrupted`；仍是 `paused`，`pausedAt` 保持不变 |
| 依据 | `reconcileTasks` 只处理 `closing` / `running` / `queued`（`server/hub/task-store.ts:886-902`，跳过的判据在 `:893`），`paused` 不在其中；`recoverInterruptedTasks` 只看 `status==='interrupted'`（`:937+`）。`scripts/check-hub-pause.mjs:311` 把「两个恢复函数都不动 paused」钉成了断言 |
| `pausedMs` 重启后怎么算 | 恢复走 `sendToTask` 的 paused 分支：`pausedMs = 旧值 + (恢复时刻 − pausedAt)`（`server/hub/spawn.ts:833-848`）。所以**停机时长会被算进暂停**：若重启窗口内（不恢复），`pausedMs` 不变；一旦 `hub_send` 在重启后于 `S` 恢复，`pausedMs = S − 1795773574837`。这个公式在 §1 已被真数据验证（176963 = `1795772779856 − 1795772602893`） |
| `hub_send` 还能不能续 | 按代码：能。`sendToTask` 在 `paused` 时 `registry.open` 同一 sessionId（`spawn.ts:819-830`），会话文件在磁盘上，恢复消息带【恢复】断点摘要。**这条是代码路径预期，未在主实例上真重启验证**（按任务书不自己重启主实例） |
| 结论 | **有问题（文档/预期层面）**：任务书假设重启会给 paused 补 `interrupted(process-restart)`，实现是「paused 跨越重启保持冻结」。已定：**保持冻结 = 设计**（不是遗漏），见 `docs/hub-known-issues.md` 的 V1 行 |

注意（实测当时的现场代价，现在已修）：`paused` 仍算 `isLive`（`server/hub/task-store.ts:305-308`），
当时它**占着 `workspace`（`/workspace`）的 shared 串行写权**（`serialWriter` 曾用 `isLive` 过滤）。
现在串行写槽改认 `holdsSerialSlot`（`running` / `waiting` / `blocked`），`paused` 不再占槽（K7，见 `docs/hub-known-issues.md`）；
代价是冻结期间同工作区可能有别人在写，恢复时冲突会报 `E_WORKSPACE_BUSY`。

第二实例验证（不重启主实例，不碰主实例 runtime）：

- 隔离边界：`PORT=44200`、`PI_RUNTIME_DIR=/tmp/v1-restart/runtime`、`PI_HUB_DIR=/tmp/v1-restart/hub`、
  `PI_SESSION_DIR=/tmp/v1-restart/sessions`，`PI_HUB_AUTO_SYNC=0`；只把 `t-mwyt6gmc-3c2a.json`
  **拷贝**到 `/tmp/v1-restart/hub/tasks/`，另放一个**合成控制组** `t-v1ctl000000-ctrl`（同结构、`status=running`，
  用来证明该实例真的跑了启动对账）。主实例的 `runtime/hub` 一个字节没写。
- 启动日志（`/tmp/v1-restart/server.log`）：

```
[hub] 1 个任务在重启时中断，等待续跑
[hub] 启动归一：reported=0 stale=0 skipped=1
[hub] 重启打断且没交卷（不自动处理）：t-v1ctl000000-ctrl
```

- 结果（`/tmp/v1-restart/hub/tasks/`）：

| 任务 | 重启前 | 重启后 | history 末条 |
|---|---|---|---|
| `t-mwyt6gmc-3c2a`（真任务） | paused | **paused**（`pausedAt=1795773574837` 原样） | `{"t":1795773574837,"s":"paused","by":"system","ref":"turn-boundary"}`（没变） |
| `t-v1ctl000000-ctrl`（合成控制组） | running | interrupted | `{"t":1795773634055,"s":"interrupted","by":"system","ref":"process-restart"}` |

即：同一条启动路径上，`running` 会被打断成 `interrupted(process-restart)`，`paused` **原样保留**。

---

## 5. 额外发现（实测当时只记录；现已修）

> 下面三条（5.1 / 5.2 / 以及 K7 的串行槽）已在本轮修掉：分支 `pi/turn-pi/ffd3847c`，commit `54a4044`，
> 条目与回归断言见 `docs/hub-known-issues.md` 的 K7 / K8 / K9。本节保留当时的现场数字，别当成现状。

### 5.1 pause 请求与「这一轮先交卷」竞态：请求被吞、`pauseRequestedAt` 留在终态任务上

- 任务 `t-mwysx24m-e156`：`pauseRequestedAt=1795773081157` 落盘时 worker 正在 `sleep 40`；
  steer 注入在工具返回后，但 worker 把「停止」理解成「先收尾」，直接 `hub_report`
  （`1795773125838 reported`），随后被驱动会话 `hub_accept` 成 `done`（`1795773136089`）。
- 结果：`settlePause` 要求 `status==='running'` 且有 `pauseRequestedAt`（`server/hub/spawn.ts:936`），
  此时已是 `reported` → 返回 `null`，**暂停没有发生**；`pausedAt=null`，但 `pauseRequestedAt` 仍是
  `1795773081157` 留在 `done` 任务上。
- 影响面：状态机不受影响（`pauseTask` 对终态返回 `E_PAUSE_STATE`），但任务 JSON / UI 会显示一个
  永远消化不掉的暂停请求。最小复现：对一个正在跑最后一步的班次发 `hub_pause`，让 worker 在被 pause 后
  仍然调用 `hub_report`。
- 这不是本次四条边的结论，只是实测中撞到的边（现在已修：`done` 任务上的 `pauseRequestedAt` / `pauseReason` 会被清成 `null`，见 `docs/hub-known-issues.md` K8）。

### 5.2 metrics `elapsedMs` 会把「冻结到取消」的那段算成 elapsed

- `t-mwyt1ty5-b43f` 冻结 21679ms（`1795773359451` → `1795773381130`）后直接取消：`pausedMs=0`、`elapsedMs=91928`（= `endedAt−startedAt`）。
- 口径上 `pausedMs` 当时只在恢复时累加，取消路径不补；所以「冻结后取消」的冻结时长落在 `elapsedMs` 里。
  口径已经定死并修掉：离开 `paused` 又不回 `running` 时把 `(now − pausedAt)` 并进 `pausedMs`，
  `elapsedMs = endedAt − startedAt − pausedMs` 不含冻结段（见 `docs/hub-known-issues.md` K9）。取 `elapsedMs`
  扣冻结、扣排队再看 `startedAt`（P10 的 elapsed/wall 起点问题照旧，两者不相干）。

---

## 6. 复算命令汇总

```bash
# 四个任务的关键字段（主实例，只读）
for t in t-mwysk898-5604 t-mwyt6gmc-3c2a t-mwyt1ty5-b43f t-mwysx24m-e156; do
  python3 - "$t" <<'PY'
import json,sys
t=sys.argv[1]
d=json.load(open(f'/workspace/turn-pi/runtime/hub/tasks/{t}.json'))
print(t, d['status'], 'pausedAt=',d.get('pausedAt'), 'pausedMs=',d.get('pausedMs'),
      'pauseRequestedAt=',d.get('pauseRequestedAt'))
print('   history:', [f"{h['t']}:{h['s']}:{h.get('ref','')}" for h in d['history']])
PY
done

# A：超时 abort 的数字关系
python3 -c "print(1795772602893-1795772482863, 1795772779856-1795772602893)"
# 120030 176963

# pause-request 探针（临时目录，假会话；跑完即删临时目录）
node /tmp/v1-pause/probe-pause-request.mjs

# 第二实例重启对账（隔离边界见 §4）
ls /tmp/v1-restart/hub/tasks/; grep -E '重启时中断|启动归一' /tmp/v1-restart/server.log
```

### 驱动会话与产物

- 驱动会话：`01a21c5e-bf3c-7666-8659-316d9255a751`（`agentId=main`，普通 web 会话，不是任务）
- 测试任务（全部 `v1-` 前缀）：
  - `t-mwysk898-5604` v1-pause-timeout-abort → done（驱动会话随后 `hub_accept`；adv 计划 `p-mwysk890-9915` 已 close）
  - `t-mwyt1ty5-b43f` v1-pause-cancelled-2 → cancelled
  - `t-mwyt6gmc-3c2a` v1-pause-interrupted → **paused（留给主脑核对重启）**
  - 旁证/失败尝试：`t-mwysx24m-e156`（v1-pause-cancelled，先交卷后 pause，见 §5.1）、`t-mwyt4cvy-2a51`（workspace `pi-agent` 不可用，failed）
- 测试产物：`/tmp/v1-pause/`（`a-start.txt`、`b2-*.txt`、`c-*.txt`、探针脚本、发给驱动的消息体）
- 遗留 adhoc 计划：`p-mwyt1ty0-18a0`（v1-pause-cancelled-2，任务已 cancelled）、`p-mwyt6gm7-2efb`（v1-pause-interrupted，任务仍 paused）；`p-mwysk890-9915` 已被驱动会话 close。
- 未做：没有改动 `server/**`、没有重启主实例、没有写主实例 `runtime/hub` 的拷贝/迁移。
