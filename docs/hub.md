# 中枢（AgentHub）· 第一步

> 状态：已落地（任务 / 派活 / 收尾自述 / 回音 / 面板）。
> 设计：`docs/superpowers/specs/2026-11-11-agenthub-task-loop-design.md`
> 范围：**一圈任务闭环**。选人排序、记忆合并、定时整理、worker 互相派活、并行 fan-out 都还没做。

## 0. 一页结论

- **主脑是 `main`**（`runtime/mainAgent/CARD.md`，`kind: orchestrator`）。它不接任务，只判断、派活、看进度。
- **岗位是 `runtime/agents/<id>/CARD.md`**。冷启动只有 `base`；没有合适岗位时从 base fork 一个 `domain`，**永不并回 base**。
- **任务是 `runtime/hub/tasks/<id>.json`**。磁盘是真相，内存 Map 只是索引；重启扫目录重建。
- **计划是 `runtime/hub/plans/<id>.json`**。扁平检查清单，只有主脑通过 `hub_plan` 写；任务工具不自动回写。
- **记忆分两层**：`runtime/agents/<id>/memory/journal.jsonl` 是原始流水（一行一个任务，只追加）；`MEMORY.md` 是 agent 自己整理的方法论（覆盖写，`hub_memory` 读写）。
- **结果不主动起轮**：先落父会话的 `runtime/hub/inbox/<sessionId>.jsonl`，父会话**下一次发话**时注入 `<hub-result>`。
- **班次会话对人只读**：任务未终结时 `POST /api/chat` 返回 409；`hub_send` 是唯一写入口。

## 1. 任务状态机

```
queued ──start──▶ running
running ──hub_report(done|partial)──▶ reported ──hub_accept(accept)──▶ closing ──▶ done
                                              └──hub_accept(reject)──▶ running（rejects++）
running ──hub_report(blocked)──▶ blocked
running ──hub_report(failed)──▶ failed
queued|running|blocked ──cancel──▶ cancelled
running ──超时 / abort──▶ failed(error=timeout)
queued|running ──进程退出 / 重启──▶ interrupted
interrupted|blocked ──hub_send / resume──▶ running
```

- 终态：`done / failed / cancelled`，不可再变。
- 活班次：`queued / running / blocked`，占并发额度。
- 等审批（`pendingApprovalSessionIds` 非空）时**不算超时**。

## 2. 工具

| 工具 | 谁有 | 说明 |
|---|---|---|
| `hub_spawn` | 主脑 | 建任务 + 起班次；可 `fork:{from:'base',...}` 造新岗位；可绑定 `planId/stepId` |
| `hub_plan` | 主脑 | 建 / 读 / 显式更新计划；计划状态的唯一写入口 |
| `hub_send` | 主脑 | 给自己派出的班次发话；忙时默认排队 |
| `hub_status` | 主脑 | 最近 20 个任务，或单个任务 |
| `hub_roster` | 主脑 | 岗位目录：描述、工具数、在岗数、最近一条记忆 |
| `hub_cancel` | 主脑 | 取消；在跑先 `abort()` |
| `hub_report` | 班次 | 交卷自述：投递结果 + 状态 → reported（记忆留到验收通过才写） |
| `hub_accept` | 主脑 | 验收：accept 走收尾流水线，reject 带回反馈退回 running |
| `hub_memory` | 岗位 | 读写自己的 `MEMORY.md`（方法论）；按 `facts.memoryAgentId` 注入 |

- 中枢工具**默认全关**，不随环境卡下发；主脑卡显式列出来。
- `hub_report` **不进 CARD**：resolver 在 `facts.taskId` 存在时注入，没有任务时记 `no-task`。Agent 页预览里切「派活班次」就能看到它出现，以及随之而来的首条消息（`taskPrompt()`）。
- 服务端也校验：非 orchestrator 调 `hub_spawn/plan/send/cancel` 直接报错；只能动自己派出的班次和自己的计划。

### 2.1 计划与固定工作流

计划是一张**扁平检查清单**，不做树、不做多计划调度。一个计划属于一个主脑会话（`parentSessionId`），steps 顺序执行。

```json
{"v":1,"id":"p-…","parentSessionId":"web-…","goal":"…",
 "delivery":"git","status":"active",
 "steps":[{"id":"develop","title":"开发","kind":"develop","owner":"worker","status":"running",
           "taskId":"t-…","dependsOn":["dispatch"],"acceptance":["…"],"evidence":["commit abc123"],"note":""}]}
```

| 交付 | 步骤 |
|---|---|
| `git` | 派活 → 开发（worktree）→ 验收 → 合并（push + PR + 合并执行者 + base 验证）→ 清理 |
| `shared` | 派活 → 开发（共享目录串行）→ 验收 → 清理 |

- **PR 是合并步骤里的事**，不是单独一步。
- `hub_plan` 是计划唯一写入口。`hub_spawn` / `hub_report` / `hub_accept` / `hub_reject` / `hub_cancel` / closing **都不会自动改 step**；主脑必须在每个节点亲自 `hub_plan update`。
- `stage=develop` 的 git 任务，`hub_accept` 只做冻结 / 验证 / 写记忆，**不自动合 worktree**；合并由 `stage=merge` 的独立任务执行。不保留旧任务「accept 即自动合并」的兼容分支。
- **合并冲突回退**：合并任务发现 PR / base 同步冲突时立即 `hub_report(blocked)`，不动 base；主脑把 `develop` 重开为 `running`，用 `intoWorktree=<原开发树>` 派一个 `stage=develop` 的冲突任务，操作员在原 worktree 里合 base、解冲突、测试、commit；验收后把 `develop` 标 `done`，再把 `merge` 置 `running` 重试。
- `hub_spawn` 绑 `planId + stepId` 只做校验和 task 追溯：step kind 必须等于 task stage，计划 delivery 必须一致；spawn 不写 `step.taskId`、不改 `step.status`。
- 全部 step 为 `done/skipped` 时，`hub_plan update` 会把 plan 推导为 `done`；有步骤在 `running/ready/awaiting_accept` 时保持 `active`；没有进行中的步骤且有 `blocked` 才推导为 `blocked`。取消/明确 `planStatus` 以显式值为准。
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
 "evidence":[{"kind":"file","ref":"server/x.ts:12"}],
 "cost":{"tokens":12345,"ms":800000}}
```

- 只追加；同一个 `taskId + outcome` 去重（重试不写两遍），不同结论（blocked → done）会追加。本步不压缩、不做采纳状态。
- 落盘前校验：长度、任务 id、疑似密钥（`sk-…` / `ghp_…` / `xoxb-…` / `Bearer …`）直接拒绝。
- 失败 / 超时 / 取消**不写记忆**：记忆只来自自述。

### 3.1 MEMORY.md（方法论）

- `runtime/agents/<id>/memory/MEMORY.md`，agent 自己维护；覆盖写，上一版留 `.bak`。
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
- 叫醒/发话失败会把条目写回 inbox；每会话最多自动叫醒 20 次（`PI_HUB_MAX_WAKES`）。

### 收尾流水线的两个开关

- `PI_HUB_VERIFY_CMD`：验证命令，默认不跑（服务端猜不到你的测试怎么跑）；失败挂决策（重试 / 人工 / 放弃）。
- `PI_HUB_CLOSING_MERGE=off`：只冻结与记账，不合并不删 worktree——出事时的熔断，现场留着给人看。

`remove` 只在**真的合过**之后才删树；树如果还被别的活任务用着（委托解冲突的子任务与父任务共用一棵），先保留。
- 人看结果走「中枢」页；父会话要接着干，下一次发话或 `hub_status` 自然会看到。

## 4.1 收尾兜底

模型可能直接答完就停、不调 `hub_report`（实跑见过）。所以每个班次在 `settled` 时检查：

1. 任务还在 `running`、且没提醒过 → 记 `nudgedAt`，发一条「立即调用 hub_report 收尾」；
2. 提醒过还是没报告 → 任务标 `blocked`（`error=worker 未调用 hub_report`），在 Hub 里由人决定续跑或取消。

续跑会重置 `nudgedAt`，给一次重新收尾的机会。

## 5. 上限（默认值，`PI_HUB_*` 可调）

| 项 | 默认 | 环境变量 |
|---|---|---|
| 派活深度 | 2 | `PI_HUB_MAX_DEPTH`（主脑 → 执行者 → 收尾委托） |
| 全局活班次 | 2 | `PI_HUB_MAX_LIVE` |
| 每会话子任务 | 5 | `PI_HUB_MAX_CHILDREN` |
| 岗位总数 | 50 | `PI_HUB_MAX_AGENTS` |
| 单任务时长 | 30 分钟 | `PI_HUB_TASK_MAX_MS` |
| 单任务 token | 200k（软） | `PI_HUB_TASK_MAX_TOKENS` |

- `maxActive` 在 `hub_spawn` 里真正执行；人工开的主脑标签页不受它限制。
- 子任务默认继承父会话 workspace；目标在已注册的 git 子工作区时，用 `workspaceId` 显式指定。git 交付的开发任务**强制 worktree**（传 `worktree:false` 直接报错）；merge/cleanup 在 base 共享目录；非 git 工作区用 `delivery:'shared'` 走串行。
- 只读工作区不接写任务：写工具会被摘掉，派了也做不完。
- 超预算只能拦下一次 `hub_send`：轮内停不了 provider 流。

## 6. 接口

| 接口 | 说明 |
|---|---|
| `GET /api/hub` | `{ tasks, plans, agents, unread, approvals, limits }` |
| `POST /api/hub/cancel` | `{ id }` |
| `POST /api/hub/resume` | `{ id }`；对 interrupted/blocked 发一条「继续」 |
| `GET /api/events?sessionId=hub` | `hub_task`、`hub_plan`、镜像的 `credential_request` |
| `GET /api/sessions` | 新增 `taskId / taskStatus / taskLocked` |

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
- 合并步骤不内置 forge 客户端：push / PR / merge 由 `stage=merge` 的执行者用 bash + `cred_use` 完成；服务端记录 PR URL、merge commit 和验证证据。固定 `agent-integrator` 岗位尚未内置，需要时由主脑 fork。
