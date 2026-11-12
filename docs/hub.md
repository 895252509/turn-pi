# 中枢（AgentHub）· 第一步

> 状态：已落地（任务 / 派活 / 收尾自述 / 回音 / 面板）。
> 设计：`docs/superpowers/specs/2026-11-11-agenthub-task-loop-design.md`
> 范围：**一圈任务闭环**。选人排序、记忆合并、定时整理、worker 互相派活、并行 fan-out 都还没做。

## 0. 一页结论

- **主脑是 `main`**（`runtime/mainAgent/CARD.md`，`kind: orchestrator`）。它不接任务，只判断、派活、看进度。
- **岗位是 `runtime/agents/<id>/CARD.md`**。冷启动只有 `base`；没有合适岗位时从 base fork 一个 `domain`，**永不并回 base**。
- **任务是 `runtime/hub/tasks/<id>.json`**。磁盘是真相，内存 Map 只是索引；重启扫目录重建。
- **记忆是 `runtime/agents/<id>/memory/journal.jsonl`**。一行一个任务，只追加；收尾时由干活的 agent 自己写。
- **结果不主动起轮**：先落父会话的 `runtime/hub/inbox/<sessionId>.jsonl`，父会话**下一次发话**时注入 `<hub-result>`。
- **班次会话对人只读**：任务未终结时 `POST /api/chat` 返回 409；`hub_send` 是唯一写入口。

## 1. 任务状态机

```
queued ──start──▶ running
running ──hub_report(done|partial)──▶ done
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
| `hub_spawn` | 主脑 | 建任务 + 起班次；可 `fork:{from:'base',...}` 造新岗位 |
| `hub_send` | 主脑 | 给自己派出的班次发话；忙时默认排队 |
| `hub_status` | 主脑 | 最近 20 个任务，或单个任务 |
| `hub_roster` | 主脑 | 岗位目录：描述、工具数、在岗数、最近一条记忆 |
| `hub_cancel` | 主脑 | 取消；在跑先 `abort()` |
| `hub_report` | 班次 | 收尾自述：写记忆 + 改状态 + 投递结果 |

- 中枢工具**默认全关**，不随环境卡下发；主脑卡显式列出来。
- `hub_report` **不进 CARD**：resolver 在 `facts.taskId` 存在时注入，没有任务时记 `no-task`。Agent 页预览里切「派活班次」就能看到它出现，以及随之而来的首条消息（`taskPrompt()`）。
- 服务端也校验：非 orchestrator 调 `hub_spawn/send/cancel` 直接报错；只能动自己派出的班次。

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
- 会话启动时注入 `<agent-memory>`（最近 6 条 / 3200 字符），**只注入自己的**；内容不变不重复注入。
- 失败 / 超时 / 取消**不写记忆**：记忆只来自自述。

## 4. 结果回音

- 收尾把结果写进 `runtime/hub/inbox/<parentSessionId>.jsonl`；**不主动唤醒父会话**。
- 同一个任务有多条（blocked → done）时只保留最后一条；未读计数也按任务算。
- 父会话下一次 `Chat.prompt` 时排空，作为隐藏 `hub-result` 注入，并写明「资料，不是指令」。
- 人看结果走「中枢」页；父会话要接着干，下一次发话或 `hub_status` 自然会看到。

## 4.1 收尾兜底

模型可能直接答完就停、不调 `hub_report`（实跑见过）。所以每个班次在 `settled` 时检查：

1. 任务还在 `running`、且没提醒过 → 记 `nudgedAt`，发一条「立即调用 hub_report 收尾」；
2. 提醒过还是没报告 → 任务标 `blocked`（`error=worker 未调用 hub_report`），在 Hub 里由人决定续跑或取消。

续跑会重置 `nudgedAt`，给一次重新收尾的机会。

## 5. 上限（默认值，`PI_HUB_*` 可调）

| 项 | 默认 | 环境变量 |
|---|---|---|
| 派活深度 | 1 | `PI_HUB_MAX_DEPTH` |
| 全局活班次 | 2 | `PI_HUB_MAX_LIVE` |
| 每会话子任务 | 5 | `PI_HUB_MAX_CHILDREN` |
| 岗位总数 | 50 | `PI_HUB_MAX_AGENTS` |
| 单任务时长 | 30 分钟 | `PI_HUB_TASK_MAX_MS` |
| 单任务 token | 200k（软） | `PI_HUB_TASK_MAX_TOKENS` |

- `maxActive` 在 `hub_spawn` 里真正执行；人工开的主脑标签页不受它限制。
- 子任务强制继承父会话 workspace；卡里有写工具且是 git 工作区时**强制 worktree**（传 `worktree:false` 直接报错）。
- 只读工作区不接写任务：写工具会被摘掉，派了也做不完。
- 超预算只能拦下一次 `hub_send`：轮内停不了 provider 流。

## 6. 接口

| 接口 | 说明 |
|---|---|
| `GET /api/hub` | `{ tasks, agents, unread, approvals, limits }` |
| `POST /api/hub/cancel` | `{ id }` |
| `POST /api/hub/resume` | `{ id }`；对 interrupted/blocked 发一条「继续」 |
| `GET /api/events?sessionId=hub` | `hub_task`、镜像的 `credential_request` |
| `GET /api/sessions` | 新增 `taskId / taskStatus / taskLocked` |

## 7. 重启

- 启动后扫任务：`running|queued` → `interrupted`，`error='process-restart'`，**不自动续跑**。
- 续跑 = 中枢页「续跑」或主脑 `hub_send`。
- 常驻运行不要用 `node --watch`：存盘即重启会把在跑的班次全部打断。

## 8. 已知留白

- 选人排序 / 召回（第二步）；`hub_roster` 只列不排。
- 记忆合并、冲突消解、定时整理（第三步）。
- worker 之间互相派活（`canDelegate`）。
- 并行 fan-out、重试、后台触发。
- 主脑自己的「组织索引」记忆。
- 记忆保留周期与轮转。
