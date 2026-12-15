# AgentHub 第二步：叫醒、排队与自主派活

> 状态：**部分落地**（原文头的「设计待批，未动代码」已过期）。逐项：
> ✅ 交卷叫醒派活者（inbox + `wake_me` / 唤醒节流）· ✅ 岗位忙排队（`queued` + `pumpSerialWorkspace`）·
> ✅ 记忆两层（`journal.jsonl` + `MEMORY.md`，见 `server/hub/memory.ts`）· ✅ `hub_roster` 带忙闲与最近记忆。
> ❌ **目标 4「所有 agent 都能派活 / 平等」后来被反转**：`adhoc` 已退役（只剩 `plan-format.ts` 的 legacy 标记），
> 派活与发话只认自己派出的任务（`server/hub/spawn.ts` 的 `E_FORBIDDEN`「只能给自己派出的班次发话」）；
> worker 互相派活、并行 fan-out、定时记忆整理仍未做（口径见 `docs/known-issues.md（原 docs/hub.md）` 的「范围」）。
> 前置：`docs/roadmap.md（已完成归档）`（第一步已合并，PR #84）
> 范围：**派活 → 反馈 → 整理记忆** 这一圈跑通；同一岗位多班次/克隆并回不在本步。

## 0. 一页结论

- **`hub_report` 直接叫醒派活会话**：空闲就立刻起一轮；正忙就留在 inbox，等这一轮结束再送。
- **岗位忙就排队**：任务落 `queued`，不 clone、不开第二个班次；空出来自动开班。
- **所有 agent 都能派活/发话**：去掉主脑独占；只有"派活者 / 执行者"角色，没有父子特权。
- **记忆分两层**：`journal.jsonl` 是原始流水，`MEMORY.md` 是 agent 自己整理的方法论；两样都注入。
- **选人靠目录**：`hub_roster` 带 query、忙闲、最近记忆，模型自己判断；先不做向量召回。
- **主脑的 CARD 写路由**：查状态直接答、查技术查完再说、改项目才转岗位。

## 1. 为什么现在不够

用户原话（2026-11-12）：

> 任何时候我都跟 mainAgent 对话……如果是一个关于某个项目的开发任务，那直接转到对应的 agent 里。先查询有没有合适的 agent，没有就 fork base。干过一次之后，下次自然就会找这个 fork base 的 agent。如果存在这个 agent 看看它是不是正在干活，如果正在干活就 fork 它一个并行干活……这个流程不限于代码开发任务。
>
> 我们确实需要这种能力（自己拆成三件）。将来一定会让非 mainAgent 也拥有，它们之间有平等对话的能力，不分父子关系，只分派活与执行者。

第一步只做到"人拉一下、它动一下"：主脑独占派活、结果等下次人发话才看到、岗位忙只能报错、worker 没有派活能力、记忆只写不整理。这一层补的是**编排**，不是新工具。

## 2. 目标 / 非目标 / 反目标

**目标**

1. 子任务收尾后，派活者不用人催就能继续（叫醒）。
2. 派活者正忙时结果不丢、不插话，忙完再送（队列）。
3. 岗位忙时任务排队，空出来自动接着干（不 clone）。
4. 任意 agent 都能拆活、派活、收结果（平等）。
5. 岗位记忆能被整理成可复用的方法论，下次开工自动带上。

**非目标（本步不做）**

- 同一岗位多班次 / 克隆并回（用户明确"先不考虑"）。
- 岗位长期在岗、自己找活（长期在岗只需要主脑）。
- 向量召回、成功率排序、记忆自动压缩、定时整理。
- 跨机器调度、任务优先级。

**反目标（做成了也算失败）**

- 叫醒形成自动循环：A 叫醒 B、B 又派 A，没人踩刹车。
- 同一条结果被投两遍，或叫醒失败就丢结果。
- 排队任务占满并发额度，把真正能跑的班次饿死。
- 人正在输入时被自动叫醒插话。

## 3. 方案取舍

### 3.1 反馈：怎么让派活者拿到结果

| 方案 | 做法 | 取舍 |
|---|---|---|
| A. 阻塞等 | `hub_join` 等到子任务全结束才返回 | 一轮内完成、确定可测；但一轮可能挂很久，审批也一起等 |
| **B. 叫醒（选）** | 收尾时直接起一轮；忙就排队等 settle | 最接近"自主"；要防循环、控成本、处理人正在输入 |
| C. 下次发话 | 现状 | 人不动它不动，已确认不满足 |

选 B。用户拍板："hub_report 直接叫醒；如果忙着，就交给 agent hub 队列，等 mainAgent 响应完之后再发给他。"

### 3.2 岗位忙：并行还是排队

| 方案 | 做法 | 取舍 |
|---|---|---|
| A. 克隆并回 | fork 一个临时克隆并行干，结束并回 | 成长故事完整；但合并规则、冲突、克隆生命周期都是新机器 |
| **B. 排队（选）** | 任务 `queued`，岗位空出来自动开班 | 简单、可测、不产生并行写冲突；代价是吞吐低 |
| C. 报错 | 现状 `E_LIMIT_AGENT_BUSY` | 把调度推回给人 |

选 B。用户拍板："先不考虑同一个岗位多班次运行的事。"

### 3.3 派活权限：主脑独占还是所有 agent

选"所有 agent"。理由：用户要的是"只分派活与执行者"；`assertOrchestrator` 是第一步的保守阀，现在换成**用量上限**而不是角色上限。

### 3.4 记忆：只流水还是加一层整理

选两层：`journal.jsonl` 保留原始事实（可追溯），`MEMORY.md` 放 agent 自己整理的方法论（短、可复用）。只做流水会越读越贵；只做整理会丢证据。

## 4. 设计

### 4.1 叫醒协议

```
worker 收尾
  └─ reportTask: journal → inbox → 状态
       └─ wakeSession(task.parent.sessionId)
            ├─ 会话在内存里且 busy → 什么都不做（inbox 留着）
            ├─ 会话在内存里且空闲   → chat.wake()
            └─ 会话不在内存         → registry.open(...) 后 chat.wake()
```

`Chat.wake()`：

1. `busy` → 置 `wakePending = true`，本轮 `settled` 后再来；
2. 空闲 → `drainInbox(sessionId)`；没有内容就返回；
3. 有内容 → `pendingHubContext = renderHubResults(entries)`，然后 `prompt('「中枢」有新的任务结果。', 'prompt')`；
4. 这一轮结束时（`prompt` 的 `finally`）如果 `wakePending`，再调一次 `wake()`，把等待期间到的结果合并成一次。

要点：

- **不丢**：`drainInbox` 之后 `prompt` 抛错，把 entries 写回 inbox（新增 `restoreInbox`），下次再试。
- **不重**：inbox 排空即消费；同一任务按 `taskId + outcome` 去重（第一步已有）。
- **不插话**：`busy` 时绝不 `prompt`；只置 pending。
- **防循环**：每个会话最多自动叫醒 `PI_HUB_MAX_WAKES` 次（默认 20）；超过后只留 inbox，不再自动起轮，等下一次人发话。
- **可见**：叫醒会在会话里留一条 `「中枢」任务 t-x 已收尾` 的 user 消息；`<hub-result>` 仍是隐藏 custom message。UI 可以给 `「中枢」` 前缀加样式，本步不做也行。
- **审批挂起**：`busy=false` 时会立即叫醒；审批是人的动作，叫醒不改变审批链。

`Task.parent` 新增 `agent` 和 `domain`（派活者的卡 id / 领域），用于父会话不在内存时 `registry.open`。老任务没有这两个字段，回退到"留在 inbox"。

### 4.2 排队

- `checkSpawnLimits` 的 `agent-busy` 不再抛错：`spawnTask` 建 `queued` 任务（`sessionId=null`），返回 `{ status: 'queued' }`。
- 新增 `pumpAgent(agentId)`：任务进入终态（`done/failed/cancelled`）后，取该 agent 最早的 `queued` 任务开班。开班逻辑从 `spawnTask` 抽成 `startTask(task, card, workspace)`，`spawnTask` 和 `pumpAgent` 共用。
- 额度口径调整：
  - `maxLive` 只算 `running/blocked`（真正占着 provider 的），不算 `queued`；
  - `maxChildren`、per-agent 上限仍算 `queued`（防止一个会话无限排队）；
  - 新增 `PI_HUB_MAX_QUEUE`（默认 10/岗位），超过直接报错。
- 排队任务的 `hub_send`：返回 `E_QUEUED`（"还在排队，开班后再发"），不偷偷改 goal。
- 排队任务的 `hub_cancel`：`queued → cancelled`，直接从队列消失。
- 重启对账：`running → interrupted`（现状）；`queued` **保留**，启动后 `pumpAgent` 接着开班（排队是磁盘上的意图，不该被重启吃掉）。

### 4.3 所有 agent 能派活

- `hub-tools.ts` 去掉 `assertOrchestrator`（`hub_spawn / hub_send / hub_cancel` 三处）。
- 工具注入：`hub_spawn / hub_send / hub_status / hub_roster / hub_cancel` 对所有 agent 注入（与 `hub_report` 的注入方式一致），不要求每张 CARD 都写；`hub_report` 仍只在 `facts.taskId` 存在时注入。
- 权限不变：`hub_send / hub_cancel` 仍只能操作自己派出的任务（`task.parent.sessionId === caller.sessionId`）。
- 限扇出（默认值，`PI_HUB_*` 可调）：
  - `maxDepth` 1 → **3**（主脑 → 岗位 → 子岗位）；
  - `maxChildren` 5（每个会话同时派出的活任务）；
  - `maxLive` 2（全局真正在跑的班次）；
  - `maxQueue` 10（每个岗位排队上限）；
  - 任务预算 30 分钟 / 200k tokens（现状）。
- 主脑 CARD 里的 hub 工具可以保留（幂等去重），以注入结果为准。

### 4.4 记忆整理

- `runtime/agents/<id>/memory/journal.jsonl`：原始流水（现状，收尾自述写入）。
- 新增 `runtime/agents/<id>/memory/MEMORY.md`：agent 自己维护的方法论 / 偏好 / 踩坑清单。
- 新工具 `hub_memory`：
  - `{ op: 'read' }` → 返回当前 MEMORY.md + 最近 6 条 journal 摘要；
  - `{ op: 'write', text }` → 覆盖写 MEMORY.md（上限 8KB，过 secret 检查，拒绝空写）。
  - 所有 agent 可用；只能读写自己的。
- 注入：`readMemoryDigest` 改成 `MEMORY.md` + 最近 6 条 journal；仍然是内容变了才重注入。
- 收尾 prompt 加一句"如果这次学到可复用的方法，用 `hub_memory` 更新 MEMORY.md"；不强制、不自动改写。
- 不做自动压缩、定时整理、跨岗位合并（下一步）。

### 4.5 选人

- `hub_roster` 增加可选 `query`：在 id / domain / description / 最近一条记忆里做不区分大小写的子串过滤。
- 返回增加 `busy`（有没有 running/blocked）、`queued`（排了几个）、`last`（最近一条记忆摘要）。
- 主脑流程：先 `hub_roster({query})` → 有合适的就 `hub_spawn({agent})`；没有就 `hub_spawn({fork:{from:'base'}})`。
- 不做 embedding、成功率排序。

### 4.6 主脑路由

`runtime/mainAgent/CARD.md` 的 prompt 写清：

1. 先判意图：状态查询 → 直接答（`hub_status`）；技术调查 → 自己查或派给对应岗位；项目改动 → 转岗位。
2. 转之前先 `hub_roster`，别急着 fork。
3. 岗位忙 → 直接派，任务会排队；不要为了并行去 fork 克隆。
4. 子任务收尾会叫醒你；汇总后再回人，不要把原始报告直接倒给用户。

### 4.7 API / UI

- `/api/hub` 的 `TaskView` 已经带 `status`，`queued` 直接可见；Hub 面板把"排队中"单独标一下。
- 叫醒产生的 `「中枢」` 消息走现有消息流，不新增路由。
- 不新增 HTTP 接口。

## 5. 失败模式

| 情况 | 处理 |
|---|---|
| 父会话已删除 / 找不到 | 结果留在 inbox；下次打开该会话时按现有逻辑注入 |
| 叫醒 prompt 抛错 | entries 回写 inbox，下轮再试 |
| 两个子任务同时收尾 | 一次 drain 全部，只叫醒一次（`wakePending` 合并） |
| 叫醒循环 | 每会话 wake 上限 + depth + children + budget |
| 排队饿死 | FIFO + 每岗位队列上限；`hub_cancel` 可清 |
| 排队任务被重启 | `queued` 保留，启动后重新 pump |
| 岗位 blocked 占着 | `blocked` 仍算占用；人续跑或取消后才 pump 下一个 |

## 6. 验证

- `check:hub` 新增：
  - 岗位忙 → 任务 `queued`，终态后自动开班；
  - `wake` 在 busy 时只置 pending，settle 后合并成一次；
  - wake 超过上限不再自动起轮；
  - `prompt` 失败后 inbox 回写、可重试；
  - peer spawn（非 orchestrator）能建任务，`send/cancel` 仍只限自己派出的。
- `check:tools`：所有 agent 都注入 hub 工具；`hub_report` 仍跟 taskId。
- `check:agent-card`：主脑卡与注册表一致（注入不改变卡校验）。
- 真跑：main 一次派 3 件 → 观察排队/并行（受 maxLive）→ 每件收尾叫醒 → main 汇总回人。

## 7. 留给 builder

- `startTask` 的抽取边界（会话创建、worktree、usage 订阅、收尾兜底）。
- 叫醒消息的文案与 UI 样式。
- `wakePending` 与 `hubLocked` 的交互细节（班次会话是只读的，不会被叫醒）。
- 排队任务在 Hub 面板的排序/分组。
