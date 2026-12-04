# 会话归档保护：只拦，不给一键出路

归档只是 UI 元数据（`catalog.ts` 的 marker 文件），**不暂停、不取消**任何东西。所以只要会话还有可能自行动作，归档就是假的：列表里看不见了，它照样会跑完、照样会接着跑；拦截的唯一实现是 `server/chat/archive-guard.ts`（`archiveBlock` / `applySessionArchive`），`POST /api/session/archive` 与 `GET /api/sessions` 都调它。

## 拦哪些 / 不拦哪些

| 任务状态 | 拦？ | 理由 |
| --- | --- | --- |
| `running` | 拦 | 模型正在跑；归档不会停它 |
| `waiting` | 拦 | 交棒中，答案一到就回 `running` |
| `paused` | 拦 | 安全点冻结，`hub_send` 一句就能恢复（不是终态） |
| `reported` | 拦 | 已交卷待验收，归档会把它藏进「已归档」 |
| `queued` | 不拦 | 还没起会话，要等前面的活跑完才会被提上来，归档时它自己也动不了 |
| `blocked` / `exhausted` | 不拦 | 停下来等的是人，不答就一直不动，跟归档不冲突 |
| `closing` | 不拦 | 验收已经发生，推进它的是服务端收尾流水线（不是会话自己起一轮），且马上落到 `done` |

另两档不看任务、直接拦：`busy`（这一轮在跑）与 `queued`（会话队列里还有 steering / followUp，这一轮一结束就送进去）。判定顺序 `busy > queued(会话队列) > task`，只影响先报哪句中文；`applySessionArchive` **先判后写**：命中就 409，marker 一次都不写，恢复归档（`archived:false`）不拦。

## 两种会话：拦什么、谁处理

判据是会话有没有挂 hub 任务（`SessionSummary.taskId` 有值 = 班次会话）。

| 会话类型 | 拦什么 | 谁处理 |
| --- | --- | --- |
| 手动会话（没 task） | `busy` / 会话队列插话（没有任务档） | 没人 —— 等它跑完、队列空了再归档；没有任务可处理 |
| 班次会话（有 taskId） | 上述 + 任务状态（running / waiting / paused / reported） | **主脑**：先用 `hub_accept` / `hub_cancel` 处理任务，任务落地后再归档即 200 |

归档入口**永远不**替用户或主脑改任务状态（只读任务状态）；验收 / 取消是判断，不该做成界面按钮。
判定走到任务档时，班次会话的 `error` 点明「会话状态由中枢的任务状态决定」；正在跑的班次会话先命中 `busy`，只提示等这一轮结束（此时不需要知道归属）。手动会话只说运行 / 队列。

## 为什么不做「一键取消 / 验收」：用户决定（2026-12）不要「任务」按钮，拦住就拦住了

归档是一个误点代价很高的 UI 操作——一次误点会把同事正在跑的活藏起来、甚至中止。所以被拦时只告诉原因（手动会话等它跑完；班次会话去找主脑），前端只置灰按钮 + 显示服务端的 `error`，不提供任何可执行动作，也不自动重试归档。

## 409 body 字段契约

```json
{
  "error": "这是班次会话（任务 t-xxx，已暂停（可恢复）），会话状态由中枢的任务状态决定；要让主脑先结束或取消该任务再归档",
  "reason": "busy | queued | task",
  "queue": { "steering": 0, "followUp": 1 },
  "task": { "id": "t-xxx", "status": "paused" }
}
```

- `error`：给人看的中文（按归属说清原因与责任；班次会话点明中枢，**不含可执行动作**）。
- `reason`：给机器判；`queue` 只在 `queued` 时带，`task` 只在 `task` 时带。
- **没有 `hint`**：这是本页的核心决定，回归 `scripts/check-session-archive-guard.mjs` 反向锁死
  （任务档各状态不带 `hint`、409 body 不含 `hint`、前端源码无 `runArchiveOutlet` / `hint.action`）。

## 在哪看拦截原因

- 会话列表行：`GET /api/sessions` 每条下发 `archiveBlock`（同上结构，无 `hint`），按钮置灰、`title` 就是 `error`；本地兜底文案 `web/src/lib/hub-status.ts` 的 `archiveBlockedHint`。
- 直接点归档：409 的 `error` 原样进 toast（`web/src/lib/store.ts` 的 `archiveSession`）。
- `/archive` 命令：`web/src/lib/commands/builtins.ts` 先用 `archiveBlockedHint` 判，禁用并说明原因。
- 会话队列那一条只有服务端知道，列表快照不带，靠 409 兜底。
