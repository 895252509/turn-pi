# S7：session-engine 与两条边（具体计划）

> 前置：S0–S6 已合并（`public/main`），P3-1 已落（`activeMs` / `turn` 事件）。
> 本文只改**依赖方向**，不改行为；每一步独立提交、独立验证，任何语义变化必须单列 `expected-diff`。
> 图：`docs/assets/architecture-layers.svg`。
>
> **2026-12 更新**：任务侧已改成「事件日志 + fold」（`docs/known-issues.md（原 docs/hub-task-storage.md）`）。
> 本文描述的分层（`task-store` 只存、派生单独一层）就是那次重写的做法，行号以新文件为准。

## 0. 目标与非目标

**目标**

```
        session-engine（基座：会话身份 / 装配 / 执行 / 闸门 / 上下文）
             ↑                      ↑
          chat（传输、呈现）      hub（任务编排）
```

- `chat` 与 `hub` 互不相邻；
- `hub` 通过 `engine.find(sessionId)` **拉**句柄，不维护注册表；
- 访客策略（任务归属、锁）由 `index.ts` 注入，`engine` 不 import `hub`；
- 两条规则可机器校验：`chat` 不 import `hub/**`，`hub` 不 import `chat/**`（`index.ts` 除外）。

**非目标**

- 不改磁盘格式、环境变量、HTTP 路由、SSE 事件名；
- 不把任务概念（`taskId`、预算、决策）搬进 engine；
- 不在这一片里重写提示词或工具集。

## 1. 名词与契约

```ts
// server/engine/types.ts（新）
export interface SessionHandle {
  readonly id: string;
  readonly cardId: string | null;
  readonly locked: boolean;
  prompt(text: string, mode?: 'prompt' | 'steer' | 'followUp', images?: unknown, refs?: unknown): Promise<void>;
  abort(): Promise<void>;
  deliver(text: string): Promise<void>;
  setGate(open: boolean): void;              // 原 setAwaitingDecision
  setLocked(locked: boolean): void;
  on(event: 'turn', fn: (e: { at: number }) => void): () => void;
  on(event: 'settled' | 'delta' | 'tool' | 'stats' | 'error' | 'queue' | 'user', fn: (e?: any) => void): () => void;
}

export interface Engine {
  start(input: StartInput): Promise<SessionHandle>;   // 起会话 + 装配
  open(sessionId: string): Promise<SessionHandle>;    // 磁盘懒加载
  find(sessionId: string): SessionHandle | undefined; // 只在内存，不加载
  list(): SessionView[];                              // 列表视图（含 taskLocked 由 index 拼）
  onBeforeTurn(fn: ContextProvider): void;
}

export interface ContextProvider {
  /** 本轮要带进上下文的文本；rollback 在 prompt 失败时回调（恰好一次）。 */
  (sessionId: string): Promise<{ text: string; rollback?: () => void } | null>;
}

export interface EnginePolicy {
  /** hub 注入：这个会话是不是某个任务的班次、要不要锁。engine 只当它是不透明查询。 */
  taskForSession(sessionId: string): { taskId: string; locked: boolean } | null;
}
```

`hub/contracts.ts` 的 `HubRegistry` 退化为 `Engine` 的投影（`start` / `open` / `find`），不再由 `ChatRegistry` 直接实现。

## 2. 分片

| # | 内容 | 规模 | 前置 | 验收 |
|---|---|---|---|---|
| ✅ S7-0 | **行为快照**：`check:chat-golden`（faux provider 跑真会话，2 场景） | S | — | 已落：改坏注入顺序会红（验证过） |
| ✅ S7-1 | **engine 门面**：`createEngine` 收 `ChatRegistry`，`index.ts` 改成 `initHub({ registry: engine })` | S | S7-0 | 25 个 `check:*` 全绿；真启动 `/api/hub` 200 |
| ✅ S7-2 | **任务事实回迁**：`taskForSession()` 索引 + `taskClaim()`；`chat` 改成注入的 `setSessionClaim`，不再 import `hub/task-store`；`hub-tools` 按 sessionId 反查 | M | S7-1 | 新 `check:session-claim` 8 项；26 个 `check:*` 全绿；真启动 `/api/{hub,sessions}` 200 |
| ✅ S7-3 | **上下文钩子**：`engine/wire.ts` 统一接线；chat 只留「文本 + 回滚」，不再 import `hub/inbox`、`hub/memory` | M | S7-2 | 新 `check:turn-context` 5 项；`chat-golden` 快照不变；27 个 `check:*` 全绿 |
| 🟡 S7-4 | **执行内迁**：✅ 闸门快照（`check:gate-golden`）、✅ 事件总线（`engine/events.ts`）、✅ 工具闸门（`engine/gates.ts`）、✅ 会话注册表（`engine/registry.ts`，chat.ts −122 行）；prompt 循环、持久化待搬 | L | S7-3 | 每步跑 `chat-golden` + `gate-golden` + `assembly` |
| S7-5 | **收口**：两条架构规则；删兼容 re-export；`chat` 只剩 SSE/历史/命令翻译 | S | S7-4 | `check:architecture` 8 条规则（6 旧 + 2 新） |

### S7-0 行为快照（先做，别省）

`check:golden` 只覆盖装配/预览，覆盖不到提示词与闸门——`clipText` 和 ticker 两个洞就是这样漏出去的。

产物：`scripts/check-chat-golden.mjs` + `fixtures/chat-golden/*.json`

固定什么：
1. **prompt 文本**：引用 → 记忆 → 收件箱 三段拼接的最终字符串（脱敏、去时间戳）；
2. **事件序列**：`turn → delta* → tool* → settled` 的**顺序**（不比内容）；
3. 两个场景：主脑会话（无卡）、班次会话（有卡 + 只读工作区）。

如果 SDK 不可注入，就退化为「纯函数快照」：`injection.ts` 的三段顺序 + `history.ts` 的渲染输出。**不要**为了可测性去改 Chat 的构造。

### S7-1 engine 门面

- 新建 `server/engine/index.ts`，内部持有 `ChatRegistry`；
- `index.ts` 用 `engine` 注入 hub，`hub/contracts.ts` 类型不动；
- 此时 `engine` 只是转发，**但它是后面所有迁移的落点**，先立住。
- 行为验证：跑全套 + `check:chat-golden`，事件序列必须逐字节一致。

### S7-2 任务事实回迁

| 现在 | 之后 |
|---|---|
| `chat.ts:672` 重开时 `getTask(hubTaskId)` 校验 | `index` 开完会话调 `policy.taskForSession(id)` → `engine.setLocked()` |
| `chat.ts:1946` 列表算 `taskLocked` | `engine.list()` 返回会话视图，`index` 批量补 `taskLocked` |
| `hub-tools.ts` 用 `host.taskId` | hub 侧 `taskForSession(host.id)`（工具在 hub，自己查） |
| `chat.taskId` 字段 | 删除；SSE 的 `taskId` 由 `index` 在 fanout 时补 |

`taskForSession` 实现：`task-store` 加 `sessionId → taskId` 索引，`ensureLoaded` 时重建，`saveTask` 时更新。

验收用例（`check:session-claim`）：
- 重开一个班次会话 → 仍然锁定，且不触发 idle 回收；
- fork 出来的会话继承了 `hub-task` entry → **不**锁定（`task.sessionId !== id`）；
- 任务终结后重开 → 不锁定；
- 重启后重开 → 靠磁盘 entry + 索引正确判定。

### S7-3 上下文钩子

`chat/injection.ts` 的三段顺序保留在 engine，内容全部由 provider 给：

```ts
const provider: ContextProvider = async (sessionId) => {
  const entries = await drainInbox(sessionId);            // hub
  const memory = await readMemoryDigest(sessionId);       // hub
  const references = ...;                                  // 轮次输入，engine 自己拼
  return { text: [references, memory, renderHubResults(entries)].join('\n\n'),
           rollback: () => restoreInbox(sessionId, entries) };
};
```

验收：`check:injection` 覆盖
- 顺序：引用 → 记忆 → 收件箱；
- 收件箱非空时 `rollback` 只被调用一次，且恢复后再次开轮能重新拿到；
- 钩子返回 `null` 时 prompt 文本与 S7-0 快照一致。

### S7-4 执行内迁（最大一片，按项拆提交）

顺序（依赖从少到多）：
1. 事件发射（`emit` 从 Chat 搬到 engine，Chat 订阅转发）；
2. 工具闸门（readonly / codemode / awaitingDecision / approval）；
3. prompt 循环（busy、queue、retry、abort）；
4. 持久化（session entry、usage、`activeMs` 的 turn 边界）。

每搬一项：`check:chat-golden` + `check:assembly` + `check:hub*` 全绿再提交。

### S7-5 收口

- `check-architecture.mjs` 加两条：
  - `server/chat*` 不得 import `server/hub/**`
  - `server/hub/**` 不得 import `server/chat/**`（`index.ts` 与 `type` 都不行）
- 删兼容层：`hub-decisions.ts`（上游已删）、`chat.ts` 里为外部留的 re-export；
- `chat.ts` 目标：只剩下 SSE 分发、历史渲染、页面状态镜像、HTTP 命令翻译。

## 3. 与产品计划（P3/P4/P5）的顺序

```
S7-0（快照）→ P3-2（exhausted + 决策）→ S7-1/S7-2 → P4-1/P4-2（reported / accept）
           → S7-3 → P4-3..6（closing）→ S7-4/S7-5 → P5
```

理由：
- **S7-0 必须最早**，否则 P3/P4 的状态机改动没有回归网；
- S7-1/S7-2 只动会话归属，和 P3 的预算/状态机不冲突；
- S7-3 之后 chat 不再碰 inbox，P3-4 的 aging、P4-1 的 late report 都只在 hub 侧改；
- S7-4 放最后一批大的，避免和 `closing` 流水线同时动 `spawn.ts`。

## 4. 风险与回退

| 风险 | 症状 | 缓解 |
|---|---|---|
| engine 门面变成“纯转发壳” | 多一层调用，无价值 | S7-1 只做 3 个动词；S7-4 起才让它有状态 |
| 行为快照太脆 | 改文案就红 | 只快照**顺序**与**结构**，文本归一化（去时间戳/路径） |
| `taskForSession` 索引与磁盘漂移 | 重开后锁错 | 索引只在 `ensureLoaded` 重建 + `saveTask` 更新，不缓存查询结果 |
| 一次搬太多 | 无法定位回归 | 一项一提交，每项跑全绿 |
| 迁移期两套 registry | 幽灵句柄 | 句柄只从 `engine.find()` 拉，禁止 hub 侧存 map |

回退：每片独立提交，`git revert` 单片即可；`index.ts` 是唯一切换点，切回 `ChatRegistry` 一行。
