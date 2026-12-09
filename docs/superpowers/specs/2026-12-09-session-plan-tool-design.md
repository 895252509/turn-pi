# 会话计划（session plan）工具设计

日期：2026-12-09 · 状态：已实现（文头保留当时的设计原文）

## 意图与动机

给会话加一个轻量的 `plan` 工具：模型在动手干活前建一份计划、干活中勾进度，用户在会话的
【计划】tab 里随时看到「现在做到哪了」。它和 `hub_plan` 完全独立——后者是主脑给班次派活用的
重家伙（任务状态机、判断层、资源账），本工具不碰 `server/hub/` 一行代码，也不共享任何存储。

## 目标 / 非目标

**目标**

- 每个会话同时最多一个激活计划；能创建、读取、标记计划项完成 / 取消（不可删除）、标记整个计划完成、往任意位置插入计划项。
- 计划项 = 标题 + 内容 + 状态；项数不限（单次 create / insert 最多带 100 项，分几次插即可；review 后补的防灌爆上限）。
- 仅在会话内有效：跟着 session JSONL 走，重启 / 重开会话自动恢复，不跨会话共享。
- UI 在【轨迹】旁加【计划】tab，**纯展示**：状态只能由模型通过工具改。

**非目标**

- 不做用户侧编辑（tab 里没有勾选框、没有写 API）。
- 不做计划历史 / 归档：新计划覆盖旧计划（含已完成的），旧的不留底。
- 不注入系统提示词：模型靠 `plan read` 拿当前计划（压缩后忘了就再读一次）。
- 不做多计划、子计划、计划 ↔ 任务联动。

## 约束

- 工具定义只能进 `server/custom-tools.ts`（唯一定义处），注册表元数据进 `server/tools.ts` 的静态段。
- 会话元数据的既有通道是 session JSONL 的 custom entry（`server/chat/session-meta.ts`、`server/session-snapshots.ts`），本次沿用，不新建 store。
- 前端 tab 是 `ChatPane.tsx` 的 `ChatView` 联合类型，已有「每会话记住最后停的 tab」机制，新视图自动继承。

## 方案取舍（存储）

| 方案 | 取舍 |
|---|---|
| **A. session JSONL custom entry（选定）** | 天然会话内有效；重开自动恢复；快照解析已有先例（`codemode-mode` / `hub-task`）；不用新 store、不用清理。代价：每次变更追加一行完整快照，计划变更频繁时 JSONL 略胖——可接受（本工具变更频率极低）。 |
| B. `runtime/plans/<sessionId>.json`（wake-store 式） | 也行，但多一个 store、多一套清理；且「会话没了计划变孤儿」的问题又回来了。 |
| C. 纯内存 | 重启即丢，直接排除。 |

custom entry 约定：`{ type: 'custom', customType: 'session-plan', data: <Plan> }`，**最后一条即当前状态**（与 `codemode-mode` 同款读法）。

## 数据形状

```ts
interface Plan {
  v: 1;
  id: string;            // 'plan-<rand>'
  title: string;
  status: 'active' | 'completed';
  items: PlanItem[];
  createdAt: number;
  updatedAt: number;
}
interface PlanItem {
  id: string;            // 'it-<rand>'，创建即生成，永不复用、永不删除
  title: string;
  body?: string;
  status: 'pending' | 'done' | 'cancelled';
}
```

## 工具设计：一个 `plan` 工具，`action` 分动作

| action | 参数 | 语义 |
|---|---|---|
| `create` | `title`，`items?: [{title, body?}]` | 建计划。**已有非 completed 计划时直接拒绝**，结果里附当前计划摘要，提示先 `read` / `complete`。返回新计划全文（含各项 id）。 |
| `read` | 无 | 返回当前计划全文（含 id 与状态）；没有计划返回明确的空态文案。 |
| `insert` | `items: [{title, body?}]`，`index?: number` | 在 `index` 处插入（0 起，越界夹到末尾；省略 `index` = 追加到末尾）。无激活计划时报错提示先 `create`。 |
| `update` | `updates: [{id, status}]` | 批量改项状态，`status ∈ done / cancelled / pending`（允许把 done/cancelled 改回 pending——撤销是合理操作；**没有删除**）。id 不存在时逐项报错、其余照改。 |
| `complete` | 无 | 标记整个计划完成。不强制所有项 done；有剩余项时在结果里报数（还剩几项 pending / cancelled），让模型自己决定是否先收拾再收工。 |

返回一律是渲染好的文本清单（id + 状态 + 标题），模型不需要自己拼 JSON。

**注册与授予**（`tools.ts` / `custom-tools.ts`）：`{ name: 'plan', kind: 'sdk', defaultOn: true }`。
**不打 `write` 标签**——它写的是会话状态、不是工作区文件，只读工作区的会话也应该能记计划。
卡里可以显式排除。附一段 `promptGuidelines`（何时该建计划、何时勾状态）。

## 服务端接线

- `server/chat/session-meta.ts`：加 `SESSION_PLAN_ENTRY_TYPE = 'session-plan'` 与读写函数（append + 取最后一条）。
- 工具执行侧：模块内 `Map<sessionId, Plan>` 缓存当前计划，首次访问从会话文件灌入；每次变更 = 改缓存 + append 一条 custom entry。单进程内无并发问题（工具调用本来就串行）。
- `CustomToolHost.emit` 联合类型加 `'plan'` 事件，经现有 SSE 通道（`/api/events?sessionId=`）推给前端。
- 新路由：`GET /api/plan?sessionId=...` → 读会话文件里的最后一条 `session-plan` entry，没有则 `{ plan: null }`。

## UI 设计

- `ChatView` 加 `'plan'`；tab 顺序：对话 · 轨迹 · **计划** · git…（每会话 tab 记忆自动生效）。
- 新组件 `web/src/components/PlanView.tsx`，纯展示：
  - 有激活计划：标题 + 进度（`已完成 x / n`）+ 项列表。pending 空心圈、done 划线勾、cancelled 置灰删除线。项可展开看 body。
  - 已完成的计划：顶部一条「计划已完成」横幅，列表照常展示。
  - 没有计划：空态文案「本会话还没有计划。让模型用 plan 工具建一个。」
- 实时刷新：收到该会话的 `plan` SSE 事件后重新拉 `/api/plan`；切到 tab 时也拉一次兜底。

## 收尾

- `GLOSSARY.md` 加「会话计划（Session plan）」词条（实现时按 domain-modeling 的口径写）。
- `docs/` 不新增大文档：行为简单，写进工具 description + 本 spec 即可。

## 留给实现者的

- SSE 事件在 `server/chat/bridge.ts` 一层的转发写法（照 `search_sources` 的样子）。
- `/api/plan` 的鉴权走 `index.ts` 现有的 token 检查，不单独设计。
- PlanView 的样式细节（沿用 `chat.css` 现有 tab / 列表语汇）。

## 工作量

小改动：服务端约 3 个文件 + 1 个路由，前端 1 个新组件 + ChatPane 一处，加 GLOSSARY 一行。