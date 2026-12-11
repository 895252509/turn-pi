# 中枢（AgentHub）· 第一步

> 状态：已落地（任务 / 派活 / 收尾自述 / 回音 / 面板）。
> 设计：`docs/superpowers/specs/2026-11-11-agenthub-task-loop-design.md`
> 范围：**一圈任务闭环**。选人排序、记忆合并、定时整理、worker 互相派活、并行 fan-out 都还没做。

## 0. 一页结论

- **主脑是 `main`**（`runtime/mainAgent/CARD.md`，`kind: orchestrator`）。它不接任务，只判断、派活、看进度。
- **岗位是 `runtime/agents/<id>/CARD.md`**。冷启动只有 `base`；没有合适岗位时从 base fork 一个 `domain`，**永不并回 base**。
- **任务是 `runtime/hub/tasks/<id>.json`**。磁盘是真相，内存 Map 只是索引；重启扫目录重建。
- **计划是 `runtime/hub/plans/<id>/{plan.json,judgments.jsonl}`**。检查清单，只有主脑通过 `hub_plan` 写；任务工具不自动回写。磁盘上只有「结构 + 判断」，状态读时由 `server/hub/plan-fold.ts` 现算（`docs/hub-plan-storage.md`）；计划可挂子计划（树），见 `docs/hub-plan-tree.md`。
- **记忆分两层**：`runtime/agents/<id>/memory/journal.jsonl` 是原始流水（一行一个任务，只追加）；`MEMORY.md` 是 agent 自己整理的方法论（覆盖写，`hub_memory` 读写）。
- **结果不主动起轮**：先落父会话的 `runtime/hub/inbox/<sessionId>.jsonl`，父会话**下一次发话**时注入 `<hub-result>`。
- **班次会话对人只读**：任务未终结时 `POST /api/chat` 返回 409；`hub_send` 是唯一写入口。

## 1. 任务状态机

```
queued ──start──▶ running
queued ──起班失败──▶ failed（worktree / 岗位卡 / 首条消息失败）
running ──hub_report(done|partial)──▶ reported ──hub_accept(accept)──▶ closing ──▶ done
                                              └──hub_accept(reject)──▶ running（rejects++，上限 maxRejects）
running ──hub_report(blocked)──▶ blocked
running ──hub_report(failed)──▶ failed
queued|running|blocked ──cancel──▶ cancelled
running ──超时 / abort / 超 token ──▶ exhausted（不是 failed：等用户决定）
exhausted ──加时 / hub_budget──▶ running
reported|exhausted ──hub_report(done|partial)──▶ reported（预算烧完也能交卷）
exhausted ──hub_accept(accept)──▶ closing ──▶ done（稿子在手上就不用先去点预算卡）
queued|running ──进程退出 / 重启──▶ interrupted
interrupted|blocked ──hub_send / resume──▶ running
```

- 终态：`done / failed / cancelled`，不可再变。
- **上面这张图是 fold 的投影，不是磁盘格式**（2026-12 重写，`docs/hub-task-storage.md`）：任务只存
  `tasks/<taskId>.jsonl` 事件行，`status` / `debt`（欠谁什么）/ `exec` / `outcome` 每次读现算；
  非法事件顺序由 fold 拒绝（`E_TRANSITION`），没有第二张状态机白名单。
- **页面上的任务徽标是「状态词 · 等谁」**：状态词只是投影，后缀由 `debt.owedBy` 决定（欠主脑恢复 /
  等你答 / 系统收尾…）；`debt` / `exec` / `outcome` 缺一个就显示「未知（无状态依据）」，不按词猜。
  映射与文案见 [`hub-ui-status.md`](./hub-ui-status.md)。
- 占并发额度（`maxLive`）的只有 `running / waiting`。`blocked / exhausted` **不算**：它们已经停了、等的是人；算进去等于让两个卡住的任务吃光额度，之后任何派活都是 `E_LIMIT_LIVE`（死锁）。
- `queued → failed` 这条边必须有：建任务和起会话是两步，中间失败是真实路径；缺了它，失败处理里的 `.catch(() => undefined)` 会把 `E_TRANSITION` 吞掉，磁盘上留一个没人跑的 `queued` 僵尸。
- 等审批（`pendingApprovalSessionIds` 非空）时**不算超时**，并且任务会带上 `waitingOn.kind='approval'`（由 60 秒的心跳补上）：否则它就是一个「停着但说不出在等谁」的 `running`。

## 2. 工具

| 工具 | 谁有 | 说明 |
|---|---|---|
| `hub_spawn` | 主脑 | 建任务 + 起班次；可 `fork:{from:<任意已有卡>,...}`（非 base 出**临时卡**，最后一个任务收尾时记忆合并回父卡并 retired）；**必须**带 `planId+stepId`（归属类型层必填）；卡忙可 `queue:true` |
| `hub_plan` | 主脑 | 建 / 读 / 显式更新计划；计划状态的唯一写入口 |
| `hub_send` | 主脑 | 给自己派出的班次发话；忙时默认排队 |
| `hub_status` | 主脑 | 最近 20 个任务，或单个任务 |
| `hub_roster` | 主脑 | 岗位目录：描述、工具数、在岗数、最近一条记忆 |
| `hub_cancel` | 主脑 | 取消；在跑先 `abort()` |
| `hub_report` | 班次 | 交卷自述：投递结果 + 状态 → reported（记忆留到验收通过才写） |
| `hub_accept` | 主脑 | 验收：accept 走收尾流水线，reject 带回反馈退回 running（`reported` 和 `exhausted` 都能验收） |
| `hub_budget` | 主脑 | 给自己派出的任务加 / 设额度（`addTokens` / `addMs` / `setTokens` / `setMs` / `wrap`），可顺手带一句话给 worker；`exhausted` 会被拉回 `running` 并关掉那张 pending 的预算卡 |
| `hub_memory` | 岗位 | 读写自己的 `MEMORY.md`（方法论）；按 `facts.memoryAgentId` 注入 |

- 中枢工具**默认全关**，不随环境卡下发；主脑卡显式列出来。
- `hub_report` **不进 CARD**：resolver 在 `facts.taskId` 存在时注入，没有任务时记 `no-task`。Agent 页预览里切「派活班次」就能看到它出现，以及随之而来的首条消息（`taskPrompt()`）。
- 服务端也校验：非 orchestrator 调 `hub_spawn/plan/send/cancel` 直接报错；只能动自己派出的班次和自己的计划。

### 2.1 计划与固定工作流

计划是一张检查清单，steps 顺序执行。一个计划属于一个主脑会话（`parentSessionId`）。

> 计划可以嵌套（`parentPlanId` / `parentStepId`）；任务归属只写在任务侧（`task.planId` / `task.stepId`），
> 计划侧不存 `taskIds`。**状态不落盘**：磁盘上只有结构 + 判断日志，步骤 / 计划状态由 `server/hub/plan-fold.ts`
> 每次读现算（2026-12 重写，`docs/hub-plan-storage.md` / `docs/hub-plan-status-model.md`）。
> 本阶段仍不强制依赖，写入口仍是 `hub_plan`。

```json
{"v":1,"id":"p-…","parentSessionId":"web-…","goal":"…",
 "delivery":"git","rev":3,
 "steps":[{"id":"develop","title":"开发","kind":"develop","owner":"worker",
           "taskId":"t-…","dependsOn":["dispatch"],"acceptance":["…"],"verify":"npm run check:hub",
           "evidence":["commit abc123"],"note":""}]}
```

| 交付 | 步骤 |
|---|---|
| `git` | 派活 → 开发（worktree）→ 验收 → 合并（push + PR + 合并执行者 + base 验证）→ 清理 |
| `shared` | 派活 → 开发（共享目录串行）→ 验收 → 清理 |

- **PR 是合并步骤里的事**，不是单独一步。
- `hub_plan` 是计划唯一写入口。`hub_spawn` / `hub_report` / `hub_reject` / `hub_cancel` / closing **都不会自动改 step 状态**；`hub_accept` 只顺手写该任务所属 step 的判断（`acceptance`）。步骤状态是投影（任务事实 + 判断），不能手写。三层模型见 [`hub-plan-status-model.md`](./hub-plan-status-model.md)。
- `stage=develop` 的 git 任务，`hub_accept` 只做冻结 / 验证 / 写记忆，**不自动合 worktree**；合并由 `stage=merge` 的独立任务执行。不保留旧任务「accept 即自动合并」的兼容分支。
- **合并冲突回退**：合并任务发现 PR / base 同步冲突时立即 `hub_report(blocked)`，不动 base；主脑用 `intoWorktree=<原开发树>` 派一个 `stage=develop` 的冲突任务，操作员在原 worktree 里合 base、解冲突、测试、commit；验收后把冲突任务绑到 `develop`（判断 `acceptance=accepted`），再派 `merge` 任务重试——步骤状态会跟着任务事实自己变，不用手写。
- `hub_spawn` 绑 `planId + stepId` 只做校验和 task 追溯：步骤 kind 决定它能承载哪种 `stage`（见下表，**不是一一相等**），计划 delivery 必须一致；spawn 不写 `step.taskId`、不改 `step.status`。

**步骤 kind ↔ 允许的 stage**（唯一真相是 `server/hub/spawn.ts` 的 `STEP_STAGE_ALLOWED`：拒绝报文的对照表由它**派生**（`stageTableText()`），下面这张表由 `scripts/check-hub-plan-binding.mjs` ⑫ 逐格比对——改表不改这两处都会红）：

| 步骤 kind | 允许的 stage | 为什么 |
| --- | --- | --- |
| `develop` | `develop` | 写代码：worktree + 跑命令 + commit |
| `review` | `develop` | 审核要动手跑命令（fetch 分支、在临时树里跑判据、读 diff、贴证据）——**它就是 develop 形态的任务，只是产出是结论不是代码** |
| `investigate` / `spike` / `verify` | `develop` | 同样是「要动手跑命令」的活，只是交付的是结论 / 探路结果 / 验证输出 |
| `merge` | `merge` | push / PR / merge 在 base 共享目录执行，要 git 权限 |
| `cleanup` | `cleanup` | 删 worktree / 分支，同样在 base 跑 |
| `dispatch` / `accept` | —（不承载任务） | 主脑自己的步骤，不开班次 |

非法组合照旧拒绝（`E_PLAN_STAGE`），报文先给**这一步的可选值**、再给整张对照表：

```text
步骤 review 是 review，不能跑 merge 任务：这一步的可选 stage：develop。kind ↔ stage 对照：develop / review / investigate / verify / spike → stage=develop；merge → stage=merge；cleanup → stage=cleanup；dispatch / accept 由主脑自己做，不承载任务
```

```text
步骤 accept 是 accept，不能跑 develop 任务：这一步由主脑自己执行，不承载任务（可选 stage：无）。kind ↔ stage 对照：develop / review / investigate / verify / spike → stage=develop；merge → stage=merge；cleanup → stage=cleanup；dispatch / accept 由主脑自己做，不承载任务
```

> 以前这里是 `step.kind === task.stage`：于是「计划里写着 review」只能临时 `addStep` 一个叫 `review-run` 的 develop 真步骤来承载审核——计划和事实对不上，每审一轮多一个假步骤。

- **归属是必填的（P0b）**：`spawnTask(binding, opts, caller)` 的第一个参数是判别联合 `SpawnBinding = {planId, stepId} | {direct:true}`，spawn **只接收**归属、不再决定归属（「忘了传」是类型错误）。运行期不再有兜底：
  - 没有 `planId`（又不是 `direct`）→ `E_PLAN_REQUIRED`，报文列**最近 3 个 active 计划**（id + goal 摘要）；
  - 有 `planId` 没 `stepId` → `E_PLAN_STEP_REQUIRED`，报文列该计划**所有未终态步骤**（id + kind + 派生状态）；
  - **「默认绑第一个同 stage 未决步骤」的推定已删除**：哪怕只有一个候选步也不替你选。
  - 内部委派（`closing` 的 `needs-worker` → `accept.ts` 的 `delegateClosingWorker`）**继承**父任务的 `planId/stepId`，不新建计划；退役前没有归属的老任务才走 `{direct:true}`。
- **adhoc 计划已退役**：`hub_spawn` 不再自动建计划（`ADHOC_STEP_ID` / `createAdhocPlan` / `adhocReason` 写入路径全删）。老计划里的 `adhoc` / `adhocReason` / `template:'adhoc'` **只读兼容**：读得出来、`hub_plan read` 会标「自动生成（adhoc，已退役写法）」，`E_PLAN_ADHOC_LOCKED` 仍然拒它们加步骤。
- **单卡恒 1**：同一张卡同时只允许 1 个占槽任务（`occupiesSlot` = running/waiting），`CARD.md` 的 `maxActive` 不再决定上限（只剩 `maxActive=0 = 不可激活` 的语义）。卡忙时默认 `E_LIMIT_AGENT-BUSY`，报文给三条出路：**fork 一张临时卡**（已实现，见 [`hub-card-fork-merge.md`](./hub-card-fork-merge.md)）/ **`queue:true` 显式排队** / **`hub_roster` 换一张已有卡**。
- **临时卡（fork）生命周期**：`fork.from` 可以是任意已有卡（默认 base）。非 base 的 fork 出 `ephemeral` 卡（`forkOf` / `forkTaskId`），**fork 深度限 1**（临时卡不能再 fork → `E_AGENT_FORK_DEPTH`），存活临时卡上限 5（`HUB_LIMITS.maxEphemeral` → `E_AGENT_FORK_LIMIT`）。
  **2026-12-11 起改成「卡级搬家 + 有条件删除」**（细节看 [`hub-card-fork-merge.md`](./hub-card-fork-merge.md) §0，这里只留结论）：任务每次进终态就把这张卡自己的 `journal.jsonl` **逐条 append** 到父卡 journal（带 `来自 <卡>（<taskId>，工作 N 分钟，<终态>）` 的头），幂等键是 `(taskId, outcome)` 而不是 `mergedAt`；没交卷的收尾也留占位条目。**不 gate「最后一个任务」**，也**只 append、不改父卡 `CARD.md`**。
  卡本身的 `retired` / `mergedInto` / `mergedAt` / `pendingConfigMerge` **只由 `finalizeForkCard` 写**：确证零差异 → 先送 `MEMORY.md` 进父卡 `incoming/<子卡>/` 再整目录进 `runtime/agents/.trash/<id>-<ts>`（保留 7 天，按目录名的进站时刻算）；有配置差异 → 保留 + 标 `pendingConfigMerge` 等人工 ②（`mergeApply`）合回。退役卡派活 → `E_AGENT_RETIRED` 并指向父卡；`hub_roster` 里标 `临时（fork of 父卡，N 分钟）` / `retired · 已合并 → 父卡`（retired 不隐藏、排最后）。
- **「卡忙」和「工作区锁忙」是两件事**：卡忙**始终**检查（不因排队而跳过），报 `E_LIMIT_AGENT-BUSY`；工作区写锁忙是物理约束（fork 也绕不过去），照旧**排队**（`queued` + `pumpSerialWorkspace`），不报错。串行 pump 提队列时**跳过卡忙的排队任务**（否则单卡闸门会被队列绕过），等那张卡空出来再提（卡在别的工作区时由 60 秒心跳兜）。
- **派活时会注入两样主脑以前只能手抄的东西**：`step.criteria`（验收判据，worker 看不到计划；旧计划里这个列表还叫 `acceptance`，读时自动搬过来）和**现场快照**（base 的 HEAD / 脏文件 / 与 upstream 的左右计数 / 开发树与分支，读不到就省掉那一行）。快照只陈述事实，不替执行者下结论——「能不能 ff」由执行者按实际状态判断。
- `evidence` 是主脑手写的证据清单；`step.verify` 是可执行的验收判据（`closing.verifyStep` 优先用它）。`develop` / `merge` 步骤判 `acceptance=accepted` 必须带 `evidence` 或 `note`，否则 `E_PLAN_EVIDENCE`。
- `hub_plan read` / `update` 的结果会附一段「计划与任务对不上」（`server/hub/reconcile.ts`）：step 说 `awaiting_accept` 但任务还在 `running` 这类偏差会被摆出来，以任务状态为准。工具仍然**不替你改计划**。
- plan 状态由步骤投影推导：步骤全 `done/skipped` → `done`；有在跑 / 待验收的步骤 → `active`；没有进行中的步骤且有 `blocked` → `blocked`。取消/明确 `planStatus` 以显式值为准。关计划还要求每一步都有判断（`acceptance` 不为 pending）、名下没有 running/reported 任务（`E_PLAN_ACCEPTANCE` / `E_PLAN_OPEN_TASKS`）。
- 任务字段：`delivery`（git/shared）、`stage`（develop/merge/cleanup）、`planId`、`stepId`。旧任务没有这些字段时，有 `worktreeId` 按 git，否则 shared；stage 默认 develop。
- 工作流门禁：
  - git 开发任务必须 `delivery:git` + worktree；`worktree:false` 直接拒绝。
  - git 合并/清理任务在 base 共享目录跑，不允许再开 worktree / 复用开发树。
  - shared 计划不能有 merge 步骤；shared 开发写任务不能出现在 git 工作区（避免绕过隔离）。
  - 显式指定非 git 子工作区时必须 `delivery:shared`；旧调用仍按 `E_NO_WORKTREE` 提醒。

## 3. 记忆

```json
{"v":1,"ts":0,"taskId":"t-…","agent":"agent-ci","workspaceId":"ws-main",
 "outcome":"done","did":"交付了什么","how":"可复用的做法",
 "pitfalls":["坑"],"tools":["bash","edit"],
 "evidence":[{"kind":"file","ref":"server/x.ts:12","line":12,"contains":"port"}],
 "cost":{"tokens":12345,"ms":800000}}
```

- 只追加；同一个 `taskId + outcome` 去重（重试不写两遍），不同结论（blocked → done）会追加。本步不压缩、不做采纳状态。
- 落盘前校验：长度、任务 id、疑似密钥（`sk-…` / `ghp_…` / `xoxb-…` / `Bearer …`）直接拒绝。
- 失败 / 超时 / 取消**不写记忆**：记忆只来自自述。
- `cost` 由平台在交卷时自动填（会话累计 token + activeMs）：worker 不用传，也不会漏。

### 3.1 MEMORY.md（方法论）

- `runtime/agents/<id>/memory/MEMORY.md`，agent 自己维护；覆盖写，上一版留 `.bak`。
- **每一版都留档**：`memory/history/index.jsonl` 一行一版（`id` = `<epochms>-<sha8>`、`hash`、`reason`、`by`），
  `memory/history/<id>.md` 是那一版的逐字节内容。写入口只有 `recordMemoryVersion` 一个收口：
  覆盖写 `manual` / 清空 `clear`（记的是被清掉的那份）/ fork 复制 `fork-copy` / 回滚 `rollback` / 整合会话 `integration`。
  于是「回滚到任意一版」= 追加一版 `rollback` 再原子替换 `MEMORY.md`，旧版本文件与旧 index 行一律不动。
- 保留策略：每张卡最多 500 版内容文件 / 合计 1MB，超了只删**最老且不是当前版**的**内容文件**，
  `index.jsonl` 的行一行不删 —— 删了行就真的不知道曾经有过哪些版本了。被清理那版在列表里报
  `available:false`，取正文报 `E_VERSION_PRUNED`(410)。
- `hub_memory`：`{op:'read'}` 返回 MEMORY.md + 最近 6 条流水；`{op:'write', text}` 原子覆盖写。
- Agent 页的「岗位记忆」卡也能直接编辑 MEMORY.md（`GET/POST /api/agents/memory`）：同样走长度 / 密钥校验、`.bak` 和 tmp+rename；journal 只读，不能从页面改历史。
- 上限 4096 字符（≈1k tokens），超了让模型自己删，不静默截断；空写、疑似密钥拒绝。
- 只对**下一个班次**生效：本会话中途写的，靠工具结果本身进上下文。

### 3.2 注入

- 会话启动时注入一次 `<agent-memory>`：`## 方法论（MEMORY.md · 会话开始时的快照）` + `## 最近任务`（最近 6 条）。
- 总长约 6000 字符；没有 MEMORY.md 就只注入最近任务。
- **只注入自己的**；一个会话只注入一次（不是实时同步），重开后内容变了才会再注入一版。

## 4. 结果回音

- 收尾把结果写进 `runtime/hub/inbox/<parentSessionId>.jsonl`，然后**叫醒派活会话**：
  - 空闲 → 起一轮，排空 inbox，注入隐藏 `<hub-result>`（会话里留一条 `「中枢」` 消息）；
  - 正忙 → 只置 `wakePending`，这一轮 `settled` 后合并成一次；
  - 父会话不在内存 → 按 `task.parent.agent` 重开再叫醒；老任务没记 agent 就留在 inbox。
- 同一个任务有多条（blocked → done）时只保留最后一条；未读计数也按任务算。
- 叫醒/发话失败会把条目写回 inbox；默认每会话 minWakeInterval 内合并、1 小时窗口最多自动叫醒 30 次（`PI_HUB_MIN_WAKE_MS` / `PI_HUB_MAX_WAKES_PER_HOUR`）。

### 收尾流水线

步骤：`freeze → verify → evidence → merge → remove → memory → archive`（git 开发任务跳过 `merge`）。

- **验证命令**：计划步骤的 `verify` 优先，其次是全局 `PI_HUB_VERIFY_CMD`；两者都没有就跳过（服务端猜不到你的测试怎么跑）。失败挂决策（重试 / 人工 / 放弃）。
- **证据机检**（`evidence`）：`kind=file` 的证据会真的打开文件核——文件在不在、`line` 在不在范围内、`contains` 在不在那一行。它只做「便宜且确定」的那半，语义判断仍归主脑。
  **路径白名单**：证据路径要落在工作区/worktree 内，**或**落在允许的运行目录内。缺省是 `/runtime`、`/sessions`，用 `PI_HUB_EVIDENCE_ROOTS`（冒号或逗号分隔）覆盖；比较前两边都 `resolve()`，所以容器内是 `/runtime`、宿主机是别的路径也不会判错。
  为什么运行目录里的证据是合法的：`PI_RUNTIME_DIR` / `PI_SESSION_DIR` 是 bind mount，物理上就不在工作区里；跨挂载任务的证据只能写这些路径，旧规则会把它们全判成越界。越界文案单独写成「路径跑出了工作区（也不在允许的运行目录内）」，跟配置缺失区分开。
  放宽的只有路径这一条：白名单命中的证据照样要过普通文件、≤2MB、行号范围、`contains` 检查。
  **对不上 = 警告不阻塞**：任务照常往 `done` 走，前三条原因写成 `task.result.warning`（`closing.data.warning` 也留一份），`hub_accept` 的回复与 `hub_status` 里都带出来，**不把任务从 reported 掉进 blocked**。
  为什么：以前失败落 `blocked`，主脑又被预算/状态机卡住，最后只能 cancel 一个已经干完的活。机检只是提醒，收不收归主脑。
  区别对待：`verify` 命令跑失败仍然是真失败（挂决策卡），两者不走同一条路。
- `PI_HUB_CLOSING_MERGE=off`：只冻结与记账，不合并不删 worktree——出事时的熔断，现场留着给人看。

`remove` 只在**真的合过**之后才删树；树如果还被别的活任务用着（委托解冲突的子任务与父任务共用一棵），先保留。
- 人看结果走「中枢」页；父会话要接着干，下一次发话或 `hub_status` 自然会看到。

## 4.1 收尾兜底

模型可能直接答完就停、不调 `hub_report`（实跑见过）。所以每个班次在 `settled` 时检查：

1. 任务还在 `running`、且没提醒过 → 记 `nudgedAt`，发一条「立即调用 hub_report 收尾」；
2. 提醒过还是没报告 → 任务标 `blocked`（`error=worker 未调用 hub_report`），在 Hub 里由人决定续跑或取消。

续跑会重置 `nudgedAt`，给一次重新收尾的机会。

### 4.1.1 重启打断怎么自愈（先恢复，恢复不了才记丢失）

改 `server/**` 会触发 node --watch 重启，正在跑的班次当场死掉。启动时三步走（`server/index.ts`）：

1. `recoverInterruptedTasks()`：**已经交过卷**（`result.did` 有正文）只差记账 → 补回 `reported`，走正常验收；这一步绝不唤醒会话。
2. `autoResumeInterrupted()`：**没交卷**的 → 重开会话 + 注入一句「服务重启了，继续执行。」→ 追加 `resumed`（`by:'system'` / `reason:'process-restart'`），**不写 `session_lost`**。打不开 / 起不来才写 `session_lost` + 明确欠账（`owedBy:'system'` / `actions:['resume']`）。
3. `reconcileTasks(now, { except })`：前两步没接住的（没会话 / 开关关掉 / 槽满等补拉）才落成 `interrupted`（同样欠 system 的 `resume`）。

**顺序的理由**：先记丢失再恢复等于让日志说假话（「会话丢了」），每重启一次就多一条、`debt.since` 也被刷成重启时刻；反过来才是「接回来了 = `resumed`，接不回来才叫丢了」。停机前在飞的那一轮算不清跑了多久 → 续跑 / 补记账前按零时长结掉（`turn:end` 落在旧起跑点）+ `timerAttached=false`。

- **过了时效的**（`now - (endedAt ?? startedAt)` > 阈值）→ 不补记账，只打 `task.staleAt`；残留 `running` 同时落 `session_lost`（不能假装还在跑）。
- **数量上限**：`recoverInterruptedTasks` 单次最多处理 N 条，其余只记日志。
- **自动续跑**尊重 `PI_HUB_MAX_LIVE`：槽满的留给对账先落 `interrupted`，由 pump 路径的 `retryDeferredResumes()` 补拉；开关 `PI_HUB_AUTO_RESUME`（缺省开，`off` 回到「只判不拉」）。

| 项 | 默认 | 环境变量 |
|---|---|---|
| 恢复开关 | 开（`off` 关掉） | `PI_HUB_STARTUP_RECOVER` |
| 单次处理上限 | 3 | `PI_HUB_STARTUP_RECOVER_MAX` |
| 时效阈值 | 30 分钟 | `PI_HUB_STARTUP_RECOVER_STALE_MS` |
| 自动续跑 | 开（`off` 只判不拉） | `PI_HUB_AUTO_RESUME` |

三个恢复值都在启动时**现读**。日志是三行可核对的计数：`[hub] 启动归一：reported=x stale=y skipped=z`、`[hub] 自动续跑：resumed=x deferred=y failed=z`、以及接不回来的 `[hub] … 个任务接不回来，记为会话丢失`。

为什么要自动续跑：干到一半被打断的班次上下文还在会话文件里，人工捞不现实（主脑自己也可能被打断）。续跑只注入一句，不重述目标 / 判据；要不要停下由预算与主人决定。

## 4.2 任务 aging

`reported`（等验收）/ `blocked` / `interrupted`（等续跑）都是「停着但没人在看」的状态。满 30 分钟在**派活者**收件箱留一条 system 消息（只提醒一次、不叫醒）：决策有 aging，任务以前没有，主脑关掉页面就再没人管这一单。

## 5. 上限（默认值，`PI_HUB_*` 可调）

| 项 | 默认 | 环境变量 |
|---|---|---|
| 派活深度 | 2 | `PI_HUB_MAX_DEPTH`（主脑 → 执行者 → 收尾委托） |
| 全局活班次 | 2 | `PI_HUB_MAX_LIVE` |
| 每会话子任务 | 5 | `PI_HUB_MAX_CHILDREN` |
| 岗位总数 | 50 | `PI_HUB_MAX_AGENTS` |
| 单任务时长 | 30 分钟 | `PI_HUB_TASK_MAX_MS` |
| 单任务 token | 200k | `PI_HUB_TASK_MAX_TOKENS` |
| 预算是否硬停 | 关（只记账） | `PI_HUB_BUDGET_ENFORCE=1` |
| 单任务打回次数 | 3 | `PI_HUB_MAX_REJECTS` |
| 凭据审批等待 | 5 分钟 | `PI_CRED_APPROVAL_TIMEOUT_MS` |

- `maxActive` 在 `hub_spawn` 里真正执行；人工开的主脑标签页不受它限制。
- 子任务默认继承父会话 workspace；目标在已注册的 git 子工作区时，用 `workspaceId` 显式指定。git 交付的开发任务**强制 worktree**（传 `worktree:false` 直接报错）；merge/cleanup 在 base 共享目录；非 git 工作区用 `delivery:'shared'` 走串行。
- 只读工作区不接写任务：写工具会被摘掉，派了也做不完。
- **预算默认只记账，不停任务**：60 秒心跳照样用 `chat.stats()` 对账 `usage`（所以跑的过程中 `hub_status` 也能看到在烧多少），越界时只在任务上写 `budgetFlags: { overTokens?, overTimes?, firstSeenAt }`（`Task` 的新字段；旧任务没有就是 `null`，读得到），并在**首次**越界给派活者（`task.parent.sessionId`）发一条 system 收件箱消息。不 `abort`、不 `transition`、不建卡：打断一轮正在产出的活，代价通常比多烧几个 token 大。`budgetFlags` 只增不减，`firstSeenAt` 不会被后续心跳刷新（所以提示只发一次）。
- 要恢复硬停（旧行为）把 `PI_HUB_BUDGET_ENFORCE` 设成 `1` / `true`（每次调用现读，不用重启就能切）：超 `maxMs` 或超 `maxTokens` → `abort` + 停成 `exhausted` + 给用户一张「加时 / 收尾 / 放弃」的卡；`hub_send` 的 `E_BUDGET` 与 `hub_accept(reject)` 的打回拦截也一起回来。开关关闭时那两处都不拦（预算只是记录）。
- 无论开关开不开，`hub_budget` 都能用：人 / 主脑主动加额度不需要等「已经停下」。`exhausted` 不是死路：两条出口都有。worker 在烧完的那一轮里如果已经能交卷，`hub_report` 直接落 `reported`（交卷不需要额度）；主脑也可以 `hub_accept` 直接验收一个 `exhausted` 任务。
- 打回有上限（`PI_HUB_MAX_REJECTS`）：到上限后 `hub_accept(reject)` 直接报错，逼主脑选一个（收下 / 取消重派 / 问用户），而不是无限返修。
- `exhausted` 不是死路：两条出口都有。worker 在烧完的那一轮里如果已经能交卷，`hub_report` 直接落 `reported`（交卷不需要额度）；主脑也可以 `hub_accept` 直接验收一个 `exhausted` 任务。
- 主脑能协商额度：预算卡是问**用户**的，一张卡要等一个人点；`hub_budget` 让主脑自己给额度（`addTokens` / `addMs` / `setTokens` / `setMs`）。额度统一按 `max(当前上限, 已用) + 加量` 算（用量已超上限时只加常量等于空操作），`wrap:true` 复用收尾余量（够跑完 `hub_report`）。把 `exhausted` 拉回 `running` 时先 `transition` 再关卡（标 `deferred`），顺序反了会二次加额度。

## 5.1 效率统计

任务进终态（`done` / `failed` / `cancelled`）时，`server/hub/metrics.ts` 往 `runtime/hub/metrics.jsonl` **追加一行**（一任务一行，按 `taskId` 幂等：同一个任务重进终态不会写两行；进程重启后从盘上重建已写的 id）。只追加不重写：一行写坏只丢一行，读的时候跳过并计数。

一行字段：

| 字段 | 含义 |
|---|---|
| `v` | 行格式版本（当前 `1`） |
| `taskId` / `title` / `depth` | 任务身份与派活深度 |
| `agent` / `workspaceId` / `delivery` / `stage` / `planId` / `stepId` | 岗位（CARD）、工作区、交付方式、阶段、计划、步骤 |
| `status` | 终态：`done` / `failed` / `cancelled` |
| `tokens` / `calls` | 会话累计 token / 工具调用数；没有可信 token 时是 `null`（不是 0） |
| `input` / `output` / `cacheRead` / `cacheWrite` | 四项明细（K20）：四个都在时加起来**必等于** `tokens`；缺项 / 对不上就整组是 `null`（「没测到」，不补 0）。旧行没有这些字段，读作 `null`，不重写历史行 |
| `usageKey` | 记账键：现在一律 `task:<taskId>`；按卡 roll-up 时改用 `card:<agent>`，聚合侧按前缀分组即可（`server/hub/usage.ts` 的 `usageKeyOf`） |
| `parentUsage` / `parentSessionId` | **主脑（派活者）开销**（K3）：`{ total, input…, at, source }` + 派活者会话 id，与上面的班次 `tokens` **并列、不混加**；取不到时 `source: 'unknown'` + `note`（会话不在内存 / 旧任务没记 parent），不写 0。聚合按 `parentSessionId` 去重（同一颗主脑带多单只算一次） |
| `activeMs` / `wallMs` | 模型真在跑的毫秒 / 墙钟（`createdAt → endedAt`） |
| `rejects` | 被打回次数（记录的是终态那一刻的累计值） |
| `createdAt` / `endedAt` | 起止时间 |
| `budgetFlags` | 只记账模式下的越界记录（`overTokens` / `overTimes` / `firstSeenAt`） |
| `closingSteps?` | 收尾各步耗时；`task.closing.data` 里有 `{ step, ms }` 轨迹才带，取不到就省 |

主脑那一半单独给：`summarize(rows).parent = { tokens, unknown }`（按派活者会话去重后相加；取不到的只计数、不当 0），报表末尾一行 + 明细表「主脑」列；它**不并进**任何 bucket 的 `tokens`。

四维聚合（`summarize(rows)`，API 与报表共用）：按 **agent(CARD) / stage / stepId / planId** 分组，每组给任务数、完成 / 失败 / 取消、成功率（`done / tasks`）、tokens 总和与均值、calls 均值、activeMs 均值、tokens/分钟、rejects 总数。**缺值不当 0 混进均值**：`tokens` 为 `null` 的行不进 token 总和与均值，也不进 tokens/分钟的分母；一个可信数字都没有时给 `null` 而不是 `0`；`activeMs` 为 0 / 缺失同样不进 activeMs 均值（那种行等于没测到）。没有 `planId` / `stepId` 的行归到「（未填）」，不丢。

报表：

```bash
node scripts/report-hub-metrics.mjs                    # 最近 30 天，四张表 + 最近 10 条明细
node scripts/report-hub-metrics.mjs --days 7 --agent backend --stage develop
node scripts/report-hub-metrics.mjs --json             # 同一份聚合的 JSON，给脚本 / 模型读
```

接口：`GET /api/hub/metrics?days=N`（默认 30 天，响应 `{ days, since, skipped, total, agent, stage, stepId, planId }`）。

评估口径（看这四件事，别只看成功率）：

1. **每 CARD 的 tokens/分钟**：同一岗位在不同任务上烧得快不快、产出对不对得上；单看 token 总量会被「活多」解释掉。
2. **单任务 calls 中位数**（报表给均值，明细能看到分布）：调用数暴涨通常意味着在试错，而不是在改代码。
3. **各 stage 的 token 占比**：`develop` / `merge` / `cleanup` 哪一段最贵；merge 占比高往往说明合并冲突反复，而不是开发本身难。
4. **同一步的 rejects 次数**：rejects 最能反映**目标写得清不清楚**——同一个 `stepId` 反复被打回，该改的是派活时的验收判据，不是催 worker 返修。

## 6. 接口

| 接口 | 说明 |
|---|---|
| `GET /api/hub` | `{ tasks, plans, agents, unread, approvals, limits }` |
| `GET /api/hub/metrics?days=N` | 效率统计四维聚合（默认 30 天） |
| `POST /api/hub/cancel` | `{ id }` |
| `POST /api/hub/resume` | `{ id }`；对 interrupted/blocked 发一条「继续」 |
| `GET /api/events?sessionId=hub` | `hub_task`、`hub_plan`、镜像的 `credential_request` |
| `GET /api/sessions` | 新增 `taskId / taskStatus / taskLocked` |

## 6.1 环境自检

- 启动时对每个注册工作区跑一次 `git rev-parse --git-dir`；撞上 `dubious ownership`（服务端以 root 跑、仓库属于别的 uid）就自动 `git config --global --add safe.directory <仓库>`，并在日志里说明修了哪些。
- `server/git.ts` / `server/worktrees.ts` 的 git 错误统一补一行「下一步」：认证失败 → 用 `cred_list` / `cred_use`；非快进 → 先 fetch、别 force；工作区有未提交改动 → 别 stash / checkout --；`index.lock` → 等它结束。原始 stderr 一字不丢，翻译只是附加。

## 7. 重启

- 启动后扫任务：`running|queued` → `interrupted`，`error='process-restart'`，**不自动续跑**。
- 续跑 = 中枢页「续跑」或主脑 `hub_send`。
- 常驻运行不要用 `node --watch`：存盘即重启会把在跑的班次全部打断。

## 8. 已知留白

- 选人排序 / 召回（第二步）；`hub_roster` 只列不排。
- 记忆合并、冲突消解、定时整理（第三步）；`MEMORY.md` 目前靠模型自觉整理。
- worker 之间互相派活（`canDelegate`）。
- 并行 fan-out、重试、后台触发。
- 主脑自己的「组织索引」记忆。
- 记忆保留周期与轮转。
- 纯文档 / 单文件小改还没有轻量通道：git 交付仍要走「开发 → 验收 → 合并 → 清理」，而主脑卡没有 bash，做不到「自己在 base 里 ff」。要么给主脑一个窄的 git 工具，要么加第三档模式（git + 本地合并、不开 PR）。
- 凭据审批仍是 SSE 临时对象（内存、5 分钟 TTL），没有做成决策批：派活时也还不能预取租约（要等 `hub_spawn.credentials` 这类设计）。审批只在前端（Hub 页 / 班次会话页）能点，CLI 里没有入口——**绕法是凭据自己的审批策略开关**：`auto-read`（只读 scope 免审批）或 `auto`（读写都免审批、留审计），见 `docs/credential-manager.md §9.1`。
- 合并步骤不内置 forge 客户端：push / PR / merge 由 `stage=merge` 的执行者用 bash + `cred_use` 完成；服务端记录 PR URL、merge commit 和验证证据。固定 `agent-integrator` 岗位尚未内置，需要时由主脑 fork。
