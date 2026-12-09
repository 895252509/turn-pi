# 中枢「决策 / 通信」设计基线

> 状态：**已实现**（原文头的「尚未实现」是 2026-11 的现场，已过期）。
> 逐阶段验收看 [`docs/hub-rollout-plan.md`](./hub-rollout-plan.md)：P0 隔离自证 / P1 inbox + `hub_say` /
> P2 决策 / P3 预算 / P4 交卷验收收尾 / P5 UI 均已落地（代码入口：`server/hub/decisions.ts`、
> `decisions-flow.ts`、`decision-clear.ts`、`budget.ts`、`accept.ts`、`closing.ts`、`web/src/components/HubView.tsx`）。
> **本文仍是设计基线**：语义以本文为准，进度以 rollout 为准；文中行号会漂，认符号名。
> 范围：`server/hub.ts`、`server/hub-tools.ts`、`server/chat.ts`、中枢 UI。
> 不涉及：多用户（等「项目」概念落地后再扩展）。

## 0. 三条原则

1. **ask 是交棒，不是阻塞**：发问即结束本轮，任务不死；答案到达后开新一轮。工具不挂起。
2. **decision 是事实/授权，不是执行计划**：决策只回答“选哪个”；谁执行、怎么调度是派活者的职责。
3. **report 是交卷，不是结案**：`hub_report` → `reported`；验收通过 → `closing`；清理完成才终结。

配套一句：**消息是流（`say`），任务是状态机（`report/accept`），决策是问答（`ask/answer`）。**

## 1. 工具面

| 工具 | 谁调 | 作用 | 是否终态 |
|---|---|---|---|
| `hub_say` | worker | 非阻塞进度/发现，进父会话 inbox；默认不叫醒；限长限频；可带 evidence | 否 |
| `hub_ask` | worker | 建 1–4 个决策请求（一个 batch），本轮回合结束 | 否 |
| `hub_forward` | 派活者 / 祖先 | 原样上浮，保留 `requestId`，记录 `path` | 否 |
| `hub_answer` | `to` 的会话 / 用户通道 | 回答：`optionIds[] + text? + textBy` | 否 |
| `hub_accept` | 派活者 | 验收：`accept` → `closing`；`reject` → `running` + 反馈 | 否 |
| `hub_report` | worker | 提交结论 → `reported`；记忆在 accept 时才写 | 否 |

保留不变：`hub_spawn`、`hub_send`、`hub_status`、`hub_roster`、`hub_cancel`、`hub_memory`。

**身份零参数**：身份由 host 注入的 `sessionId/taskId` 推断；`requestId` / `task` 只是**目标**，不是身份。

## 2. 消息流（inbox）

现状必须改，否则“随时交流”会被静默吞掉：

| 现状 | 改为 |
|---|---|
| `hub.ts:1103` 按 `taskId + outcome` 去重 | 按消息 `id` 去重 |
| `hub.ts:1128` 每个 task 只留最后一条 | 全量返回；仅 `report` 类按 task 合并 |
| `hub.ts:1414` 按 taskId 计数 | 按未读消息计数 |

```ts
InboxEntry = {
  id: string;            // 单调递增/ULID
  kind: 'say' | 'ask' | 'answer' | 'report' | 'system';
  seq: number;
  at: number;
  taskId?: string;
  text: string;
  readAt?: number;
}
```

`system` 承载：aging 提醒、超时/加时、验收结果、迟到补报。

## 3. 决策请求

### 3.1 Schema

```ts
interface DecisionRequest {          // 一题一条
  id: string;                        // req_xxx
  batchId?: string;                  // 批量信封
  from: { sessionId; taskId; agent; depth };
  to: 'parent' | 'user' | 'session:<id>';
  question: string;
  details?: string;                  // 模型说明（不可信）
  options?: { id; label; hint? }[];  // 允许为空 = 纯输入题
  multi?: boolean;                   // 默认 false
  defaultOptionId?: string;
  expiresAt?: number;                // 可选；不填 = 无限等待
  status: 'pending' | 'answered' | 'deferred' | 'expired' | 'stale';
  answer?: { optionIds: string[]; text?: string; textBy?: 'user' | 'agent' | 'auto' };
  answeredBy?: { kind: 'user' | 'agent' | 'auto'; sessionId?; at };
  path: { sessionId; agent; at; note? }[];
  evidence?: Evidence[];             // 与 say 共用，≤8 条
}
```

`Answer` 有效性：**`optionIds.length > 0 || text.trim()`**。

### 3.2 已定规则

- **批量是信封**：一张卡、一次提交、一次 resume；每题独立 `status`，`hub_answer/forward/defer` 按题走。
- 每题**必须相互独立**；有依赖的必须分开问。
- 一批**一个受众**；需要用户拍板的整批上行。
- 上限 **4 题/批**；同一任务同时只允许 **1 个未结 batch**。
- **自由输入永远可用**（无 `allowOther`）：
  - 有选项 + 有文字 = **补充约束**（权威，冲突以文字为准）；
  - 无选项 + 有文字 = 自由作答（“其他”）；
  - 无选项 + 无文字 = 无效，UI 拦截（跳过请显式 `defer`）；
  - `options` 允许为空 = 纯输入题。
- `text` **永不丢、永不改写**：转发只能加 `note`，不能摘要；`textBy` 保留出处。
- `defer` 与 `text` 分开：defer = 不决定，text = 决定成这样。
- 过期：有 `defaultOptionId` 自动答（`textBy: 'auto'`）；没有则标 `stale`。**沉默不等于同意。**
- `expiresAt` 是可选参数，不是策略；不填就无限等。

### 3.3 路由

- 默认 `to: 'parent'`；**内容不参与路由**。
- 上浮只看内容：派活者能答就答，答不了才 `hub_forward`。**没有“多久没答自动上浮”。**
- `hub_forward` 四律：不换 id / 记 path / 可加 context / 可收窄选项但**不可新增**；答案直达 origin，path 各层收副本（不转述）。
- **唯一例外**：生命周期事件 `exhausted` 由 hub 直接对用户建请求（加时 / 收尾 / 放弃）。这不是内容决策，是系统策略。
- 兜底（不违反上述）：`waiting` 超 **30 分钟** → 给派活者一条 `system` 消息 + 决策页 aging 排序；同一任务多次 `defer` 时卡片标注次数。**不自动转发、不替人回答。**

## 4. 唤醒机制

### 4.1 现状与坑

- inbox 在 `prompt()` 开头 `drainInbox`（`chat.ts:2393`），内容以隐藏 `hub-result` 在 `before_agent_start` 注入（`chat.ts:1965`）；`wake()` 只是触发器（`chat.ts:2439`）。
- 忙 → `wakePending`，settle 后合并（`chat.ts:2416`）。
- worker 会话 `hubLocked`，`wake()` 直接 return（`chat.ts:2428`）→ **答案必须显式 deliver（steer/followUp），不能靠 wake**。
- **坑**：`wakeCount` 终身累计（`chat.ts:1463/2438`），20 次后该 Chat 实例永久不再自动醒且无提示。

### 4.2 策略

| 事件 | 醒谁 | 机制 |
|---|---|---|
| `say(later)`（默认） | 不醒 | inbox + SSE 角标 |
| `say(now)` | 父会话，**前导节流** | 首条立即醒；2 分钟内合并；窗口末有积压再醒一次 |
| `hub_ask` | 父会话 / forward 后到用户 | 立即 wake，不受节流 |
| `hub_answer` | 等待方 | 显式 deliver |
| `hub_report` | 父会话一次 | wake |
| `exhausted` | 用户 | 决策页 + 通知，不叫醒模型 |
| `defer` / `forward` | 不醒 | 只更新卡片 |

参数：`minWakeInterval = 2min`、`maxWakes = 30/h`（时间窗口计数，不再终身）、`nowQuota = 5/task`（用完自动降级 `later`）、`aging = 30min`。

唤醒文案改为摘要（新增 `peekInbox`），完整内容仍由隐藏 `hub-result` 注入。

## 5. `hub_say`

```ts
hub_say({
  text: string,                 // ≤500 字
  notify?: 'later' | 'now',     // 默认 later
  evidence?: { kind: 'file'|'cmd'|'url'|'session'; ref: string; note?: string }[]  // ≤8
})
```

- 限频：每任务 1 条/2 分钟；多条在同一窗口内合并进 inbox（保留最新 + 计数）。
- 不写岗位记忆、不改任务状态、默认不叫醒。

## 6. 生命周期与收尾

| 状态 | 终态 | 说明 |
|---|---|---|
| `queued` / `running` | 否 | 排队 / 本轮进行中 |
| `idle` | 否 | 本轮正常结束未收尾，可 `hub_send` 续跑 |
| `waiting` | 否 | 有未结决策；时钟暂停 |
| `exhausted` | 否 | 超预算，等用户决策；时钟暂停 |
| `reported` | 否 | 已交卷，等验收；仍可 `say`/`ask` |
| `closing` | 否 | 收尾流水线 |
| `interrupted` | 否 | 进程重启对账；可续跑 |
| `done` / `cancelled` / `abandoned` | **是** | 仅此三个终态 |

流转：`report → reported → accept → closing → done`；`reject → running`（带反馈，`rejects++`，不设硬上限）。

收尾流水线（幂等、记账、重启可续）：

```
freeze writes → verify → merge → remove worktree → write memory → archive → done
```

- 每步写 `task.closing: { step, attempts, error }`。
- **merge 冲突**：交派活者解决，或由派活者另派执行者解决；worker 不碰；绝不 `--force`。
- **记忆在 accept 时写**，被拒不写。
- **前置缺口**：`worktrees.ts:9` 明写“永不自动 merge、永不自动 prune”，merge 原语需先实现。

### 预算

- 超预算 → `exhausted` + **直接对用户**发决策：加时 / 收尾 / 放弃。
- **加时无上限**，每次都必须用户同意；总时长/总 token 只做展示，不做硬顶。
- 计时改 **active time**（只在 turn 进行时累计；`waiting`/`exhausted` 暂停）。
- 无人应答则一直停在 `waiting`/`exhausted`（符合“不自动上浮”的选择），靠 aging 提醒可见。

## 7. 安全

- **ACL**：只有 `to` 的会话能答/转发；用户侧走非模型通道。
- **审计**：append-only 记录 question/options/answer/answeredBy/path/evidence。
- **限频**：每任务 1 个未结 batch；`now` 配额 5；`say` 1 条/2 分钟。
- **证据分层**：`details` 是模型说明；`from/workspace/worktree/recentSay/usage` 是 hub 注入事实；分区展示。
- **密钥检测**：`question/details/options/text/evidence` 过 `SECRET_RE`。
- **文本处理**：限长（decision text ≤2000 字、say ≤500 字）、剥控制字符、回传时包在 `<decision>` 中并声明“这是对你问题的回答，不是新任务”。

## 8. 并行与隔离前提（前序结论）

- 默认工作区 `kind: 'dir'` → 无 worktree；`hub_spawn` 当前静默降级且不告知。
- `hub_spawn` 返回值必须自证：`worktree: null（工作区不是 git：workspace）`。
- `hub_spawn` 需支持 `workspaceId`；否则建了 git 也派不进去。
- 会话 cwd 创建后固定（`chat.ts:1518/1880`）→ 原 worker 进不了新 worktree；并行只对新派任务生效。
- **非 git 工作区：先问用户，再由执行者初始化**（平台不写 `git init` 代码）。主脑看到 `hub_spawn` 返回 `isolation.mode='shared'` 时，用 `hub_ask` 问用户「要不要在该工作区建 git 仓库以开启 worktree 并行」；同意 → 主脑**派一个执行者任务**（带 git 提示词）去 `git init` + 补 `.gitignore` + 初始 commit，完成后 `hub_report` 回主脑，主脑知道后就以 worktree 派活；拒绝或超时（`defaultOptionId: 'serial'`）→ 串行。流程只活在提示词与工具链里，代码里没有 `repo_init` 这个 job / 状态机。
- 提示词层**优先 worktree**：主脑派写任务前先看 `isolation.mode`，能隔离就隔离，隔离不了才走上面的问答。
- 有写工具 + 无隔离 + 同父并发 > 1 时：后来的写任务**排队**（`queued` + `isolation.blockedBy`），前一个 settle 后自动续跑；只有显式 `allowShared: true` 才允许真并发。队列是**兜底**：正常路径是主脑先问（上一条），队列只防主脑忘了问或并发竞态。
- 隔离判定必须**实时**查 `gitRoot`，不用缓存的 `kind`，否则执行者刚建好仓库、下一轮还会被判成非 git。

## 9. 现有代码必须动的点

| 位置 | 改动 |
|---|---|
| `chat.ts` | 新增 `awaitingDecision` 工具闸门：`ask` 后本轮后续工具调用一律拒绝 |
| `chat.ts:2427` | `wake()` 文案改摘要；`wakeCount` 改时间窗口；新增 `deliver()` 绕过 `hubLocked` |
| `hub.ts:723` | settled 兜底：`waiting` / 有未结决策时跳过“请立即 report” |
| `hub.ts:463` | `isTaskTimedOut` 改 active time + 等待期暂停 |
| `hub.ts:1244` | `hub_report` 终态守卫改为 `reported`；终态后允许 late report |
| `hub.ts:1103/1128/1414` | inbox 消息化（§2） |
| `hub.ts` | 新增 `peekInbox`、decision store、`deliver` |
| `hub-tools.ts` | 新工具 + guidelines；`hub_spawn` 返回隔离证据 |
| 中枢 UI | 决策 tab、决策卡、非模型通道 `POST /api/hub/decision`、SSE、未读角标、aging 排序 |

## 10. 落地计划

每个阶段一个 PR，自带 `scripts/check-hub*.mjs` 断言；阶段内条目按序提交。

### P0 隔离自证（S，独立，先做）

- P0-1 `hub_spawn` 返回值带隔离证据：`isolation: { mode: 'worktree' | 'shared', reason }`；`worktreeId` 一并回显。
- P0-2 非 git 工作区显式 `worktree: true` 不再静默 no-op → `E_NO_WORKTREE`（附原因）。
- P0-3 有写工具 + 无隔离 + 同父并发写任务 > 1 → 拒绝，除非 `allowShared: true`。
- P0-4 `SpawnInput.workspaceId`（可选；必须 git 且非只读），worker 在该 workspace 建会话。

验收：非 git 下第二个写任务被拒；返回值能看到隔离状态。

### P1 inbox 消息化 + `hub_say`（M）

- P1-1 `InboxEntry` v2（`id/kind/seq/at/readAt`）+ 旧行兼容（无 id 补 `legacy-<n>`，`kind='report'`）。
- P1-2 `appendInbox` 去重键改 id；`drainInbox` 全量 + 仅 report 合并；`countInbox` 改未读；新增 `peekInbox`。
- P1-3 `hub_say`：≤500 字、evidence ≤8、1 条/2 分钟、同窗口合并。
- P1-4 唤醒：`later` 不醒；`now` 前导节流 2min；`wakeCount` 30/h 窗口；`nowQuota` 5/task；文案改摘要。
- P1-5 SSE `hub_message` + 未读角标（最小 UI：任务行显示 N）。

验收：连续 5 条 `say` 全部可见；超过 20 次唤醒不再静默；旧 inbox 文件可读。

### P2 决策（L）

- P2-1 `server/hub-decisions.ts`：存储（`runtime/hub/decisions/<id>.json`，串行原子写）、状态机、校验（4 题/批、6 选项/题、text ≤2000、`SECRET_RE`）。
- P2-2 `hub_ask`：建 batch + 每题 request；任务 → `waiting`；置 `awaitingDecision`。
- P2-3 `chat.ts` 工具闸门：`awaitingDecision` 期间后续工具调用拒绝；新 prompt 清除。
- P2-4 `hub_answer` / `hub_forward` / `defer`：ACL、`path`、答案合并、batch 全落定。
- P2-5 `deliver()`：worker 是 `hubLocked`，忙则 steer、闲则 prompt；batch 只 resume 一次。
- P2-6 过期扫描（复用 ticker）：有默认自动答，无默认标 `stale`。
- P2-7 settled 兜底：`waiting` / 有未结决策时跳过。
- P2-8 最小决策页（列表 + 按钮 + 输入框 + defer），先能自用。

验收：R4 / R5；父会话忙时答案合并；重启后 pending 仍可答。

### P3 预算（M）

> 进度：P3-1 ✅（`activeMs` / `turnStartedAt` + `check:hub-budget` 13 项）；P3-2 ✅、P3-3 ✅、P3-5 ✅（`exhausted` + 加时/收尾/放弃 + 重启后卡不重建，`check:hub-exhausted` 9 项）；P3-4 ✅（30 分钟提醒 + 列表按等待排序，`check:hub-aging` 5 项）。**P3 全部完成。**
> sweep 不再写 `failed`：预算用尽 = `exhausted` + 一张给用户的决策卡。

- P3-1 active time 累计：turn 开始 / settle 记 `activeMs`；`waiting` / `exhausted` 不计。
- P3-2 sweep：超时 → `exhausted`（不再 `failed`）；直接对用户建决策（加时 / 收尾 / 放弃）。
- P3-3 加时：无上限，用户同意 → 增加 `budget`，回 `running`。
- P3-4 aging 30min：派活者 `system` 消息 + 决策页排序。
- P3-5 重启对账：保留 `activeMs`，pending 决策不重复创建。

验收：R2；连续加时 3 次仍正确；重启不重复计时。

### P4 交卷 / 验收 / 收尾（L）

> 进度：P4-1 ✅、P4-2 ✅、P4-5 ✅（`check:hub-accept` 7 项）；P4-3 ✅ 驱动与游标（`check:closing-driver` 11 项：四种结果 + 答案回传 + 重启续跑）；P4-4 ✅ 原语与 merge 步骤（`check:worktree-merge` 5 项）；P4-6 ✅ 重启续做收尾；**同 worktree 委托 ✅**（冲突卡片第三条路：子任务在同一棵树里解冲突，交卷验收后父任务接着 merge）。P4-3 六个步骤齐了：freeze（未提交改动落一笔）、verify（`PI_HUB_VERIFY_CMD` 可选，失败挂决策）、merge、remove（**只有合过才删**）、memory、archive（会话侧 UI 元数据，由 index 注入）。`check:worktree-merge` 10 项（含共享 worktree、合入熔断、验证失败挂决策）。

- P4-1 `hub_report` → `reported`（可多次，最后一次为准）；终态后 late report 标 `late`，不改状态。
- P4-2 `hub_accept`：accept → `closing`；reject → `running` + 反馈，`rejects++`。
- P4-3 `closing` 流水线（freeze → verify → merge → remove → memory → archive）+ `task.closing` 记账 + 幂等。
- P4-4 `worktrees.ts` merge 原语（ff/merge、冲突检测、不 force）；冲突 → 派活者决策。
- P4-5 记忆写入移到 accept；rejected 不写。
- P4-6 reconcile 扩展：`interrupted` / `waiting` / `closing`。

验收：拒绝后重做；冲突走决策；重启续做 `closing`。

### P5 UI + 提示词（M）

> 进度：P5-1 ✅（HubView 四个 tab：任务 / 团队 / 决策 / 收件箱）；P5-2 ✅（batch 计数、逐题输入、defer、只读态、aging 等待时长）；P5-3 ✅（`POST /api/hub/decision` 已是非模型通道）；P5-4 ✅（任务行显示 activeMs / rejects / closing 步骤 / isolation）；P5-5 ✅（`hub_accept` guidelines + 主脑 CARD 补验收与冲突职责）；P5-6 本文档与 README 同步。

- P5-1 HubView 分 tab：任务 / 团队 / 决策 / 收件箱。
- P5-2 决策卡组件：batch、`2/3 已答`、逐题输入、defer、只读态、aging、出处分区。
- P5-3 `POST /api/hub/decision`（非模型通道）+ SSE + 通知。
- P5-4 任务详情：`closing` 进度、`rejects`、`activeMs`、`isolation`。
- P5-5 主脑 CARD / guidelines：单写者、无隔离不并行、forward 判据、aging、验收职责。
- P5-6 README / 文档同步。

验收：R1–R6 全绿。

### 兼容与开关

- 状态迁移：`blocked` → `idle`（带 reason）；历史 `failed` 保持；新超时走 `exhausted`。
- 两个临时开关已删除（P5）：`PI_HUB_WAKE_POLICY`、`PI_HUB_REPORT_MODE`——语义已定，没有回滚分支。
- 旧 inbox 行兼容读取；旧任务文件加载时归一化。

### 回归场景（必须复现上次故障）

| 编号 | 场景 | 期望 |
|---|---|---|
| R1 | 非 git 工作区并行派两个写任务 | 主脑先 ask；同意 → 执行者初始化并 report，随后 worktree 并行；拒绝/超时 → 第二个排队、第一个结束后自动起 |
| R2 | 任务超时 | 用户收到决策卡，不再静默失败 |
| R3 | 两个 worker 同时报告 | 两条消息都可见，不再按 task 去重 |
| R4 | `ask` 交棒 | 本轮结束、任务 `waiting`、答案回来开新轮 |
| R7 | 非 git 建仓库 | 同意后由执行者任务完成初始化并 report，主脑下一轮即用 worktree；全程无平台侧 `git init` 代码 |
| R5 | `defer` + `forward` | 用户答后 origin 被唤醒，`path` 留痕 |
| R6 | 进程重启 | pending 决策可答、`closing` 续做、`activeMs` 不丢 |

## 11. 待定

- late report 的有效窗口（建议 7 天）。
- `closing` 的 verify 是否允许派活者自定义验收脚本。
- 多用户：等「项目」概念落地后再设计 principal 与权限模型；当前 schema 已预留 `to: 'session:<id>'` 与 `scope`。

## 附录 A · 决策来源（讨论记录 `01a1e834-9ec1-71c0-91ab-674e296c59b4`）

> 这份文档只留结论，代价是「谁定的、为什么、有没有被否决过」全部丢失。此后改任何一条，先在这里查出处；找不到出处的，就是没人定过。
> 记录：`runtime/sessions/2026-11-17T06-32-05-058Z_01a1e834-….jsonl`（U = 用户轮，A = 助手轮）。

| 结论（本文位置） | 出处 | 备注 |
|---|---|---|
| 起点：并行派活出问题（§0、R1） | U1 + A1 | 两个任务同毫秒创建、`worktreeId: null`、双超时、0 结果 |
| worktree 没开是继承 + 无法改派（§8） | U2 + A2 | `SpawnInput` 无 `workspaceId`；`workspace.kind === 'dir'` |
| 主脑**没有** `bash/edit/write`（§8） | A3（代码事实） | `runtime/mainAgent/CARD.md` 工具表；它只能派活，不能自己 `git init` |
| 非 git 的处置：主脑问用户 → 派执行者建仓 → report → worktree；拒绝/超时串行 | **U5 + U6（否决 A3/A6）** | A3 主张「所有权决策不该由主脑/worker 做」，A6 主张 `kind: repo_init` 权限审核式设计；均被否 |
| ask 是交棒，不是阻塞（§0.1） | U6（纠正 A5 用词） | 执行者是重资源、允许多轮，不是一轮即死的 subagent |
| `awaitingDecision` 工具闸门（§9） | A5（用户未反对，U6 采纳） | 防「边问边干」 |
| 超时不能是硬终态 → 决策页问加时（§6） | U6 | 「timeout 不能完全死」 |
| 终态 = 验收 + 回收 + 记忆 + merge + 删 worktree 之后（§6） | U6 | 因此有 `reported` / `closing` |
| 决策链路：允许 → 并行；拒绝 → 串行（§8） | U6 | 效率优先 |
| 决策 schema 通用化：一问多选 + 自由输入，不做 action 枚举（§3.1） | U8（否决 A6 的 `kind`） | 平台不专属 git 工作区 |
| 批量 = 信封 + 每题一条 request（§3.2） | U9 提问 → A8 方案 → U9/U10 采纳 | 一次交棒 = 一轮，省上下文 |
| 自由输入永远可用，删 `allowOther`（§3.2） | U10 | 单选也要能自己写 |
| `text` 永不丢、永不改写；`textBy` 保留出处（§3.2） | A9（U10 同意） | |
| 不上浮只看内容，没有「多久没答自动上浮」（§3.3） | U12 | |
| 加时无上限、每次都要用户同意（§6） | U12 | |
| merge 冲突归派活者（或其另派的执行者）（§6） | U12 | |
| `hub_say` 可带 evidence（§5） | U12 | |
| 多用户暂不做，schema 预留 `session:<id>`（§11） | U12 | 等「项目」概念 |
| aging 30 分钟、`maxWakes` 30/h、`nowQuota` 5/task（§4.2） | U13 定参数 → A13 | |
| `now` 前导节流 2 分钟（§4.2） | U14 定 → A13 给机制 | 首条立即醒，窗口内合并，窗口末补一次 |
| `expiresAt` 是可选参数、不填即无限等（§3.2） | A11（U12 之后推导） | 「不自动上浮」的必然结果 |

**分歧记录（改设计前必看）**

- **A3 vs U5/U6（建仓库）**：A3 认为「该不该成为仓库」是所有权决策，不该交给主脑或 worker；U5/U6 给出第三种做法——**主脑问用户，用户授权后派执行者去建，完成后 report 回主脑**。最终采用 U5/U6。落地的关键约束：流程只活在提示词与工具链里，代码里没有 `repo_init` job、没有状态机、没有枚举。
- **A6 vs U8（决策分类）**：A6 想用 `DecisionRequest.kind: repo_init | install_dep | …` 决定默认拒绝/允许；U8 指出这会把「决策」偷换成「权限审核」，换领域即失效。最终删除该枚举。

**本文之后新增、不在上述记录里的**（来源是本会话，不是那次讨论）

- R7（唤醒用尽后静默）、R8（worker 未 report 落 `blocked`）——从代码现状补的同类故障。
- 零号原则「每沉默一次都要能解释停在哪/为什么/该谁动」及其字段 `waitingOn`（`docs/hub-lead-model.md` §0）。
- P4 收尾默认自动 merge + 自动清理 worktree、「并行对用户无感」的四条验收口径。
