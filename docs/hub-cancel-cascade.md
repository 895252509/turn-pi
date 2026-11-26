# 取消级联（P2d2）

主脑 `hub_cancel` 一个任务时，**它派生出来的活不能变成孤儿在后台继续烧钱**。
P2d2 给取消加了一段级联：从被取消的任务出发，把它开出来的子计划里的活一起停掉。

实现：`server/hub/cascade.ts`（`cascadeCancel`），挂在 `server/hub/spawn.ts` 的 `cancelTask`
里——**`transition('cancelled')` 之后、`pumpSerialWorkspace` 之前**。

## 1. 语义（定死的，别改）

- **只取消任务，不动计划的结构**：不删计划、不改父子关系、不加步骤。
- **子计划不自动 close**：关闭是判断（P1.5），系统不能替人下判断。级联只在计划 note 与
  父会话收件箱里说清楚发生了什么。
- **级联是系统行为**：`history` 里 `by: 'system'`、`ref: 'cascade:<根任务 id>'`，
  `reason` 写「上游任务 `<根任务>` 已取消」。
- **一次性同步逻辑**：没有轮询、没有后台任务、没有新的定时器。

## 2. 收集：哪些计划算「派生出来的」

从被取消的任务 `T` 出发：

1. 候选 = `parentPlanId != null` 且 `createdBy.taskId === T.id` 的计划（= 这个班次亲自开的子计划）；
2. 对这些计划下的任务（`task.planId === plan.id`）再找它们派生的计划，**递归**；
3. 三条保护：
   - **深度上限**：用 `defaultMaxDepth()`（`PI_HUB_PLAN_MAX_DEPTH`，缺省 2）；第 1 层是
     `T` 直接派生的计划。超限的计划不处理，父计划的 note 里写「级联在深度上限 N 处停下：
     未处理的衍生计划 …」，并把它们的任务数记进 `skipped`。**不抛**。
   - **环保护**：`visited` 计划集合，命中就跳过（A 的子计划是 B、B 的子计划又是 A 时不循环）。
   - **跨 workspace 隔离**：只处理与 `T` 同 `workspaceId` 的任务。计划本身没有 workspace 字段，
     看它下面的任务；一个任务都没有的计划放行（它烧不了钱，放行只是为了让它的子计划也能被找到）。

## 3. 取消：哪些任务

| 状态 | 处理 |
| --- | --- |
| `queued` / `running` / `waiting` / `blocked` / `exhausted` / `paused` | 级联取消；`running` / `paused` 有会话的先 `abort()`（**这是取消，不是暂停**），再 `transition('cancelled')` |
| `reported` | **不动**：活已经干完了，取消等于把成果扔掉；只记一条 warn，等人验收 |
| `done` / `failed` / `cancelled` / `interrupted`（以及 `closing`） | 不动 |

`transition` 报 `E_TRANSITION`（某个状态没有到 `cancelled` 的边、盘上已被别人改过）时
记 warn 继续下一个——**不让级联整体失败**。级联本身抛错也只写 stderr 并吞掉：根任务已经落
终态，级联只是收拾残局，不能回滚「已取消」这个事实。

## 4. 通知：note + 收件箱

- **计划 note**：`updatePlan({ step, note })` 写在这张计划**绑定了被取消任务**的那个步骤上
  （没有就写第一步），形如
  `[cancel-cascade:<根任务>] 上游任务 <根任务> 已取消（hub_cancel），其下 N 个任务已级联取消（任务：…）`。
  **不改 status、不 close、不动 acceptance**——状态仍然是任务事实的投影。
  P3 起计划没有独立的 note 字段，note 是步骤级的，所以落在步骤上。
- **父会话收件箱**：一串消息，id 固定 `msg-cancel-cascade-<根任务>-<计划 id>`，`kind: 'system'`，
  正文含根任务、被取消任务数（按状态分类计数）、计划 id，以及
  「子计划未自动关闭（关闭是判断）：请看过现场后决定是否 close」。
- 发消息 / 写 note 失败只写 stderr，**不能让取消失败**。
- **幂等**：收件箱靠消息 id 去重（`appendInbox`），note 靠 `[cancel-cascade:<根任务>]` 标记去重；
  重复调用 `cancelTask`（根任务已 `cancelled`）在 `cancelTask` 入口就返回，连级联都不会再跑。

## 5. 开关

`PI_HUB_CANCEL_CASCADE=0` 关掉级联（默认开）。关掉时只取消根任务，行为回到 P2d2 之前；
写了别的值不会悄悄关掉（只有显式的 `0` 才关）。

## 6. 返回值与回执

`cancelTask` 返回 `Task & { cascade?: { plans: string[]; tasks: number; skipped: number } }`：

- `plans`：真的被级联取消的计划 id（至少有一个任务被取消）；
- `tasks`：被级联取消的任务数（不含根任务）；
- `skipped`：看了但没动的任务数（`reported` / 终态 / 跨 workspace / 深度超限 / 迁移被拒）。

`hub_cancel` 的回执文案会带上「级联取消 N 个任务（M 个计划）」，让人看得见发生了什么。

## 7. 回归

```bash
node scripts/check-hub-cancel-cascade.mjs   # npm run check:hub-cancel-cascade
```

mkdtemp + 假 `PI_HUB_DIR` + 假 chat（`busy` / `abort` 打桩），不起模型。锁十一件事：只取消
非终态、`history` 的 `by` / `ref`、`reported` 不动且留 warn、重复调用不重复迁移 / note / 收件箱、
造环不死循环、深度超限不被取消且返回 `skipped`、跨 workspace 不动、`planId` 为 null 的旧任务
不受影响、开关关掉只取消根任务、子计划没有被 close 且 note 含根任务 id、`hub_cancel` 回执带
上级联统计。
