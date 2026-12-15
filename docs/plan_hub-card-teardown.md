# 设计：临时卡收尾的可靠合并 + 有条件删除

> 2026-12-09。**已实施（任务 0–4，2026-12-11）** —— 落地记录与两处偏差见
> [`plan_hub-card-teardown.md`](plan_hub-card-teardown.md)（§11 已并入第一步实施计划残留）；
> 现状口径看 [`plan_hub-card-fork-merge.md`](plan_hub-card-fork-merge.md) §0。
> 下面的正文保留设计时的原样（含「未实施」时期的行号与判据），别拿它当现状读。
>
> 上游设计：[`plan_hub-card-fork-merge.md`](plan_hub-card-fork-merge.md)（A+B 已落地，12/12 绿）、
> [`plan_hub-card-autofork.md`](plan_hub-card-autofork.md)（自动 fork，未实施）。
> 本文处理的是这两者之间那段：**合并到底可不可靠、合完之后这张卡去哪**。
>
> **修订 2（2026-12-09）**：合并的抽象层级从「任务级」改成「卡级」——
> `mergeForkCard(task)` 退休，换成 `moveCardMemory(cardId)`。
> 理由见 §0.1；这一处纠正改写了 §4.1 / §4.2 / §4.8，并新增 D10–D13。
>
> **修订 3（2026-12-09）拆稿**：`MEMORY.md` 的整合**移出本文**，另立
> [`plan_hub-card-memory-merge.md`](plan_hub-card-memory-merge.md)。
> 本文只管「journal 机械搬 + `MEMORY.md` 送进 `incoming/` + 卡进回收站」；
> **D11 作废** —— 卡不再因为「有 `MEMORY.md`」而豁免删除。

---

## 0. 一句话

把「谁来合、合什么、合完删不删」从收尾流水线里挪出来，收到**卡级的两个原语**里：
`moveCardMemory(cardId)` 搬经验、`finalizeForkCard(cardId)` 决定删还是留；
由**任务进入终态之后**触发，启动时再对一次账。

### 0.1 为什么是卡级，不是任务级（修订 2 的核心）

`mergeForkCard` 现在要吃 `task` / `partial`，是因为它**不读卡自己的 journal，而是当场用
`task.result` 现造一条**（`fork-merge.ts:87-102`）。可那条经验**早就躺在卡自己的 journal 里**：

| 谁写的 | 坐标 | 终态 |
|---|---|---|
| `memoryStep` | `hub/closing.ts:86`（`agent: task.agent`） | `done` |
| 任务结算 | `hub/spawn.ts:1934`（`agent: task.agent`） | `blocked` / `failed` |

所以合并的本质是**卡内记账的搬运**，跟「哪一单」没有因果关系：

```
moveCardMemory(cardId) = 把卡 journal 里还没搬过的条目搬到父卡
                         （幂等键 (taskId, outcome)，memory.ts:110 已有）
                       + 给搬过去的条目补 provenance（头 / partial），输入是 cardId + listTasks
finalizeForkCard(cardId) = 算配置差异 → 删 / 标 retired
reconcileForkCards(cardId) = move →（没有活任务时才）finalize
```

**调用者只需要保证一条偏序**：等任务落地、记忆写完，再调。这条偏序在三个调用点上
都已经由「放在 `transition` 之后」满足了 —— 它是**时序**，不是**函数的因果输入**。
把 `task` 传进去，等于把「调用者知道的时序」当成「函数需要的数据」，是倒置。

**改成卡级之后白拿的三件事**：

1. **搬家可重放** → 不需要锁，也不需要「恰好一次」；两个任务同时落终态时，
   两个 reconcile 都搬 = 后到的按 `(taskId, outcome)` 去重成 no-op，**不会吞掉谁的记忆**；
2. **`partial` 不用传** —— 从 `listTasks` 里看那个任务的 outcome 是不是 `cancelled` 就有了；
3. **保留分支（有配置差异）的经验也不会漏** —— 搬家不再是「删除前的一步」，而是每次终态后都做。

---

## 1. 现状：两个 fork、两种 merge，混在一起

### 1.1 两个 fork 是两件事

| | **Fork 1：建岗位** | **Fork 2：开运行时** |
|---|---|---|
| 什么时候 | 设计期 —— 人决定要分化 | 运行期 —— 岗位正忙 / 要并行 |
| 谁触发 | 人（UI → `POST /api/agents/fork`） | 系统（`hub_spawn({fork})`） |
| 产物 | `kind: domain`，长期，`ephemeral: false` | `kind: variant`，`ephemeral: true`，`expiresAt` 24h |
| 目的 | 能力分化 | **规避记忆落地问题** + 绕开单卡排队 |
| 合并 | **没有，也不该有** | 见 1.2 |

代码里两者共用一个入口，靠 `parent.kind === 'base'` 分叉（`server/agent-cards.ts:453 forkAgent`）：

```js
const targetKind = parent.kind === 'base' ? 'domain' : 'variant';
parent:  parent.kind === 'base' ? 'base' : parent.id,   // Fork 2 时与 forkOf 同值
forkOf:  parent.kind === 'base' ? null   : parent.id,
ephemeral: parent.kind !== 'base',                       // ← 非 base fork 一律临时卡
```

> 「绕开单卡排队」的准确含义：`PER_CARD_CAP = 1`（`spawn.ts:78`）数的是 `occupiesSlot`
> （`running || 欠 answer`），而 `closing` 情形是 `exec:'none', actions:['merge']`
> （`task-fold.ts:112`）→ **不占槽**。所以同一张卡可以同时有两条收尾在跑 ——
> 这既是 2.1 ② 能发生的前提，也是「加锁修不好它」的直接证据。

### 1.2 两种 merge 是一对，不是两套

| | 合什么 | 坐标 | 触发 |
|---|---|---|---|
| **②`mergeDiff` / `mergeApply`** | **能力**（配置） | `agent-cards.ts:533` / `:596` | 人工：UI 上挑字段（`web/src/components/AgentsView.tsx:747`、`:1171`） |
| **③合并经验** | **经验**（记忆） | `hub/fork-merge.ts:71` | 自动：收尾 / 取消 / 级联 |

② 自己的 `blocked` 文案把可达范围写死了（`agent-cards.ts:546`、`:550`）：

```
base 是原型，永不作为合并目标（I14）。想合并请从 domain fork 出 variant。
只有 variant（临时工）能合并回父模板；domain 是独立岗位。
```

→ **② 只对 Fork 2 的产物可达**。它不是「Fork 1 的合并」，它是「Fork 2 里能力变更过人的那条路」。

---

## 2. 要解决的问题

### 2.1 四条记忆泄漏路径（既有 bug，与自动 fork 无关）

| # | 路径 | 坐标 | 后果 |
|---|---|---|---|
| ① | 最后一个任务**没有 `result`** 就被验收 → `memoryStep` 整步早退 | `hub/closing.ts:85` | 卡 journal 里**压根没有这一单的条目**，搬无可搬 |
| ② | 同卡两个任务**并发收尾** → 各自的 siblings 判定都看到对方「还没终态」 | `hub/fork-merge.ts:82` | **谁都不合**，两张卡都留着 |
| ③ | 合并失败只打 stderr，文案说「下一次收尾再试」 | `hub/closing.ts:104` | 走到这里前提就是「已是最后一个任务」，**不存在下一次** |
| ④ | `blocked` / `exhausted` / `paused` 的 `outcome` 恒为 `null` | `task-fold.ts:106/108/102` | **永远非终态** → 该卡永不 finalize，且**永久占一个 `maxEphemeral` 槽**（`spawn.ts:736` 数 `ephemeral && retired !== true`） |

**② 的成因**：`isTerminal` = `factsOf(task).outcome !== null`（`task-fold.ts:675`），
而 `done` 的 outcome 直到**所有步骤跑完**才由 `closing.ts:666` 那次 `transition` 落下。
也就是说 `memoryStep` 执行时，**当前任务自己还不是终态**。

所以「加一把按卡 id 的锁」**修不好 ②**：T1 拿锁 → 看 siblings（T2 在 closing，非终态）→ 跳过 → 放锁；
T2 拿锁 → 看 siblings（T1 还在 closing）→ 跳过。**锁只解决互斥，没解决时序。**

### 2.2 合完之后这张卡去哪

现在一律「标记 `retired`、目录留在磁盘上」。后果：

- roster 长草 —— `spawn.ts:706` 那条注释早就警告过「fork 太便宜就会长草」；
- 卡自己的 journal 是死重量：卡退役后没人读它那份（`closing.ts:100` 那句
  「写在自己那里就算合并不成也不会丢」的注释，理由本来就是虚的）。

### 2.3 磁盘上已经有 5 个「删一半」的孤儿

```
runtime/agents/web-05601e98   CARD.md=无   memory/MEMORY.md
runtime/agents/web-8af7109f   CARD.md=无   memory/MEMORY.md + .bak
runtime/agents/web-af57952f   CARD.md=无   memory/MEMORY.md + .bak
runtime/agents/web-d17d19a6   CARD.md=无   memory/MEMORY.md + .bak
runtime/agents/web-f792612a   CARD.md=无   memory/MEMORY.md
```

全是 **11-23** 的旧 `MEMORY.md` 机制遗留，**与当前 fork/merge 代码无关** ——
`agent-cards.ts` 里根本没有删除路径，`forkAgent` 必写 `CARD.md`。
`readCards` 扫不到（没 CARD.md 就跳过），roster 里也看不见，属于纯垃圾。
**这 5 个是「删一半」的反面教材**，本次顺手清掉，并加启动扫描防止再犯。

---

## 3. 决定（含被否掉的）

| # | 决定 | 被否掉的选项 & 为什么 |
|---|---|---|
| D1 | **两个 fork 都保留**，语义在文档里分开 | —— |
| D2 | **② 保留**，定位 = **充分性工具**（能力变更过人的唯一实现），不加触发点、不加自动化 | 「② 没人用 → 删」：三种卡型里它只对 variant 可达，删了就没有「临时工改好配置怎么回传」这条路 |
| D3 | **合并判定移到「任务进入终态之后」**，一个函数、两个触发点 | 「按卡 id 加锁」：见 2.1 的时序分析。「比较收尾时刻」：依赖时钟，且同样没解决「自己还不是终态」 |
| D4 | **有条件删除**：finalize 时算配置差异，零差异 → 删；有差异 → 保留 + 标记 | 「无条件删除」：② 三种卡型全堵死 = 真死代码，与 D2 冲突 |
| D5 | 删除**只删整个目录**，不删单个文件 | 「只删 CARD.md」：制造 2.3 那种孤儿 |
| D6 | 删除的**前置条件是「记忆已搬完」**，不是「任务收尾」 | 先上删除后修回收：① 那条路径上的卡会永远不合也不删 |
| D7 | **旧会话不做存根卡**，只把 stderr 文案改准 | 「存根卡」：为「事后翻旧会话」打对折「删干净」的目标。「墓碑映射」：**等于引入注册表**，而卡的原则是目录即真相（`agent-cards.ts:203` 直接扫目录）—— 这正是 worktree 幽灵（K13）的成因 |
| D8 | 孤儿目录**启动只报告、不自动删**，现有 5 个手工清 | 自动删：误删代价高于收益 |
| **D9** | **搬家是 merge 的定义本身**，不是「删除前的一步」 | 原稿的「删除前才搬家」：保留分支（有配置差异）的非末任务经验仍然只在卡自己的 journal 里，而 2.2 刚论证过「退役卡没人读」 |
| **D10** | **写入点保证 journal 不缺条目**：`memoryStep` 去掉早退、写占位；取消 / 收尾失败路径补写 | 「搬家时扫 listTasks 补占位」：那等于把「现造一条」从 merge 搬进搬家函数， journal 仍然不是完整记录 |
| **D11** | ~~`MEMORY.md` 非空就不删~~ → **作废（修订 3）**：整合另立设计稿；**卡照删**，但 `MEMORY.md` 必须先送进父卡 `incoming/` | 原决定「非空就不删、标 `pendingMemoryDoc` 给人看」：那张卡**永远不删**，直接制造 roster 长草 —— 正是本文要消灭的东西 |
| **D12** | **`retired` 归 finalize，`merge` 不再碰它** | 现状 `mergeForkCard` 自己写 `retired:true`（`fork-merge.ts:109`）→ 崩溃窗口里「记忆搬完、卡没 finalize」的卡会被早退逻辑永久跳过 |
| **D13** | **删除走回收站**（`runtime/agents/.trash/<id>-<ts>`），下次启动真删 | 「直接 `rm`」：不可逆，且要为此加一个环境变量开关。「加开关」：默认值本身就是退路，藏起来等于没有 |
| **D14** | **两份记忆走两条路**：journal 机械搬进父卡 journal，`MEMORY.md` 送进父卡 `incoming/` | 「都进 incoming 等整合」：journal 是有幂等键的追加语义，机械就能搬；搬完父卡**日常**开会话立刻能用，不必等整合 |
| **D15** | `incoming/` 里放**这一单的完整证据包**（`MEMORY.md` + `journal.jsonl` + `meta.json`），不靠注入摘要 | 注入摘要有硬上限：**最近 6 条 / 6000 字符**（`memory.ts:239`；`session.ts:636` 调用时不传参走默认）→ 靠它读证据会被削，父卡自己的历史条目还会把子卡的挤出去 |

---

## 4. 方案

### 4.1 三个原语

放在 `server/hub/fork-merge.ts`（就是这条线的核心；现在 116 行，加完仍在 250 行内）。

```
moveCardMemory(cardId)                      ← 可重放，幂等，不 gate 任何东西
  entries = readMemoryEntries(cardId)                 // memory.ts:125
  for each entry:
      provenance = 从 listTasks 里按 entry.taskId 取 facts（outcome → partial、activeMs）
      appendMemoryEntry({ ...entry, agent: parentId, did: 头 + entry.did })
      // 幂等键 (taskId, outcome) 按目标 journal 作用域去重（memory.ts:110-112）→ 重放是 no-op
      // 按条 try/catch：单条失败（例如 SECRET_RE 命中）不阻断其它条，但整卡标记「没搬完」

finalizeForkCard(cardId)                    ← 只在「没有活任务」时被调用
  1. card = readCard(cardId)；不是临时卡 → 返回
  2. 还有非终态任务 → 返回 { reason:'siblings' }
  3. MEMORY.md 非空 → 先送进父卡 incoming/（见记忆整合设计稿），再删（D11 修订）
  4. changes = configChanges(cardId)
       抛错 / dep 未注入 / 结构断言不过 → **一律保留**（只有「确证零差异」才删）
  5. 零差异 → trashCard(cardId)（D13）
     有差异 → patchCardMeta(retired: true, pendingConfigMerge: changes)

reconcileForkCards(cardId) = moveCardMemory(cardId) →（无非终态任务时）finalizeForkCard(cardId)
```

**两个触发点**（都在 `transition` 之后，偏序已满足）：

| 触发 | 坐标 | 说明 |
|---|---|---|
| 任务进入终态后 | `hub/closing.ts:666` 的 `transition(task.id,'done')` 之后 | 主路径。**其余终态出口同样要接**：`closing.ts:609`（步骤失败）、`:653`（needs-worker 无委托） |
| 取消 | `hub/spawn.ts:1426` 的 `transition(task.id,'cancelled')` 之后 | 已经是终态之后，只换函数 |
| 级联 | `hub/cascade.ts:180` | 同上 |
| 启动对账 | `server/index.ts:1877` 的 `reconcileTasks` **之后** | 兜底 ③；**上限 20 张**，剩下的下次再说 |

**④ 不在本文解决**：`blocked` / `exhausted` / `paused` 的任务永远非终态 → 卡永远不 finalize。
本文只做到「它至少能搬记忆」，**槽位占用写进 §8 已知残留**。

### 4.2 职责重新切分

| 现在 | 改成 |
|---|---|
| `mergeForkCard(task)`：用 `task.result` 现造一条 + 写 `mergedAt/retired` | **`moveCardMemory(cardId)`**：搬 journal 条目 + 补 provenance，**不碰 `retired`** |
| —— | **`finalizeForkCard(cardId)`**：算差异 → 删 / 标 |
| `memoryStep`：写卡自己的记忆 **+** 调 merge | `memoryStep`：**只写卡自己的记忆**，且**去掉 `!task.result` 早退**（D10） |
| 三处调用点各调各的 | 三处都改成「终态之后调 `reconcileForkCards`」 |

> ⚠️ 原稿 §4.2 那条「`mergeForkCard` 一行不改」**删掉** —— 它正是错位 API 的守卫。

### 4.3 `memoryStep` 的具体改法（D10）

```diff
 export const memoryStep: ClosingStep = {
   name: 'memory',
   async run({ task }) {
-    if (!task.result) return { kind: 'done' };
     await appendMemoryEntry({
       ...
-      did: task.result.did,
+      // 没交卷也要留条目：这一单卡在哪、耗在哪，比「交没交卷」更值得记
+      did: task.result?.did?.trim() || '（这个班次没有交卷就收尾了：只留下计时与状态）',
       ...
     });
     return { kind: 'done' };
   },
 };
```

**取消 / 收尾失败路径同样要写**：`spawn.ts:1426` 取消后、`closing.ts:609` 步骤失败后，
各补一条 `appendMemoryEntry`（卡级，输入来自 task facts）。
**结构断言**：每个终态任务在卡 journal 里至少有一条 `(taskId, outcome)` —— 写进 §5。

### 4.4 新增的 dep（都必须可选）

`server/hub/contracts.ts` 的 `HubDeps` 增加：

```ts
/** 子卡相对父卡的配置差异字段名（空数组 = 无差异）。注入 `mergeDiff().changes.map(c => c.field)`。 */
configChanges?(id: string): Promise<string[]>;

/** 把整张卡目录移进回收站（`runtime/agents/.trash/<id>-<ts>`）。实现见 `agent-cards.ts`。 */
trashCard?(id: string): Promise<boolean>;
```

**为什么必须可选**：`contracts.ts:83` 那条注释写着「假 deps 不给时合并路径只跳过
（旧用例里没有临时卡，不该为此改 40 个脚本）」。两个新 dep 缺失时**退回现有行为**
（标 `retired`、不删），`scripts/check-hub*.mjs` 那一票脚本一个都不用改。

`agent-cards.ts` 新增 `trashCard(id)`，守卫四条：

1. 卡必须存在且 `ephemeral === true`；
2. 记忆必须已搬完（D6 的机器 Enforcement）；
3. `MEMORY.md` 若存在，必须**已送进父卡 `incoming/`**（修订 3：不再因为「有 `MEMORY.md`」拒删，
   而是要求它**先有去处**）；
4. 路径必须落在 `AGENTS_DIR` 内（防穿越）。

**回收站**（D13）：`rename` 到 `runtime/agents/.trash/<id>-<ts>/`，下次启动扫 `.trash`
真删（超过保留期的）。好处：误删可捞、崩溃窗口自动被下一次启动收掉、
**不需要 `PI_HUB_EPHEMERAL_DELETE` 开关**（原 §9 的头号未拍板就此消失）。

### 4.5 字段

> ⚠️ 这一条**推翻了** `docs/plan_hub-card-autofork.md` §11 的非目标
> 「`ephemeral`/`forkOf`/`mergedInto`/`mergedAt`/`retired` 一个字不动」。实施时要同步改那一节。

| 字段 | 变化 |
|---|---|
| `mergedAt` | **语义改成「已 finalize」**（不再是「已合并过这条记忆」）。搬家靠 `(taskId, outcome)` 幂等，不需要锚点 |
| `retired` | **归 finalize 专属**；`moveCardMemory` 不碰它（D12） |
| `mergedFrom` | **失去意义**（一张卡可能搬 N 条）→ 换成 `mergedMoved: number` |
| `pendingConfigMerge?: string[]` | 新增：待合回的字段名，给 UI 用（4.7） |
| ~~`pendingMemoryDoc`~~ | **作废（修订 3）**：`MEMORY.md` 送进 `incoming/` 后卡照删，不需要这个豁免字段 |

`agent-types.ts` 的三处注释要跟着改：`:52`（「`mergedAt` 是幂等锚点」）、
`:59`（「`retired`：卡留在 roster 可查」）、`spawn.ts:112 retiredMessage`。

### 4.6 会话：旧的与正在开着的

会话记住的是**它自己的卡 id**（session 文件的 template entry →
`session-snapshots.ts:173` → `chat/session-meta.ts:20 readTemplateId`），**不记父卡 id** ——
父卡 id 只活在卡文件里，卡一删链接就断。

删卡后重开该会话的现有行为（`server/engine/session.ts:303-311`）：
`chat.card = undefined` → `memoryAgentId()`（`:557`）返回 undefined →
`tools.ts:273` 摘掉 `hub_memory` → `injection.ts:37` 不注入。**即：彻底失忆且不能再写记忆。**

**决定（D7）**：接受。受影响的只有「删卡前就已存在的会话」，而临时卡的会话基本都是班次会话
（任务已收尾，`autoResumeInterrupted` 不会再驱动终态任务的会话）。**只把文案改准**：

```
if (是班次会话 && 任务已终态)
  → `[chat …] 模板 <id> 是已合并删除的临时卡：本会话是它的历史班次记录（不再驱动）`
else
  → 保留现有警告（这才是异常情况）
```

**正在开着的会话**：`siblings` 只看任务终态，用户手动开着的 CARD 会话拦不住。
`trashCard` 之前查一次 `registry`，有绑定该卡的活会话就**推迟到下次启动**
（回收站正好提供这个延迟），不硬删。

### 4.7 UI：让 ② 有地方被看见

`web/src/components/AgentsView.tsx:660` 的卡片列表现在**完全不区分** `retired` / `ephemeral`。改法：

- 卡片行加标记：`已合并`（retired 且无待合）/ `⚠ N 项可合回`（`pendingConfigMerge.length > 0`）；
- **载荷已经够用**：`index.ts:573` 是 `{...agent}` 整体展开，`AgentCard` 本身带
  `forkOf`/`ephemeral`/`mergedInto`/`mergedAt`/`retired`（`agent-types.ts:47-60`）→ 前端直接读；
  新字段加进类型即可（序列化靠展开，自动带出）。
- 卡被删后 ② 的报文：现在会落进 `E_NOT_FOUND`「模板不存在」→ 改成
  「已合并删除，无可合回」（回收站里的卡还能查到，报文可以指向父卡）。

**不加**任何自动触发 —— ② 是充分性工具，「想起来了才用」。

### 4.8 两份记忆走两条路（修订 3）

卡目录里其实有**两份**记忆：

| 文件 | 谁写 | 形态 | 本文怎么处理 |
|---|---|---|---|
| `memory/journal.jsonl` | 系统（`memoryStep` / `spawn.ts:1934`） | 追加，条目化，幂等键 `(taskId, outcome)` | **机械搬进父卡 journal**（D14） |
| `memory/MEMORY.md`（+`.bak`） | **模型**（`hub-tools.ts:1411` → `writeMemoryDoc`） | **覆盖写**，上限 4096 字符（`memory.ts:147`） | **送进父卡 `incoming/`**，整合归记忆整合设计稿 |

`MEMORY.md` 不能机械合的四条硬约束（都验过）：

1. **覆盖写、没有幂等键** —— 它是一整篇被模型反复重写的 prose，两个版本之间没有机械合并规则；
2. **有硬上限且设计上拒绝静默截断** —— `>4096` 直接抛 `E_MEMORY_LONG`，注释写「超了让模型自己删，不静默截断」；
3. **它是能力层**（`readMemoryDoc`：「岗位自己整理的方法论」）—— 按 D2，能力变更过人；
4. **系统从不让 A 卡的 `MEMORY.md` 出现在 B 卡的上下文里** —— `readMemoryDigest` 注释：「只给**自己的**岗位」。

**所以合并交给模型**：`incoming/` 里放这一单的完整证据包，空闲时起一次父卡会话让它自己判断该保留什么。
**细节在记忆整合设计稿**；本文只负责一件事 —— **删卡之前先把 `MEMORY.md` 送进去**（`trashCard` 守卫 3）。

> journal 为什么**也要**在 `incoming/` 里放一份：它是整合会话判断「该不该保留」的**依据**。
> 而注入摘要有硬上限（最近 6 条 / 6000 字符），靠摘要读证据会被削（D15）。
> `runtime/` 就在仓库里（`paths.ts:22`），模型用现成的 `read` 就能读，不需要新工具。

### 4.9 孤儿目录：启动扫描 + 手工清理

- 抽成 `scanOrphanCardDirs()` 放进 `agent-cards.ts`（**内联在 `index.ts` 就测不到**），
  启动对账调用，打一行 `[hub] 孤儿卡目录（有 memory 没 CARD.md）：N 个 —— 不自动删`；
- 同一个扫描顺带收 `runtime/agents/.trash/` 里超过保留期的（D13）；
- 现有 5 个（2.3）在本次实施中手工清掉。

### 4.10 两条纪律

- **`reconcileForkCards` 必须不抛**：三个调用点的既有纪律是「记账失败不阻断」
  （`fork-merge.ts` 头注释、`spawn.ts:1429`）。搬家 / trash / finalize 整体包 try/catch，
  失败只写 stderr。
- **「零差异」的判据会静默漂移**：`mergeDiff` 只比 10 个字段（`MergeChange`，`agent-cards.ts:526`）。
  将来 CARD 加字段而 `mergeDiff` 不跟 → **错删**。加一条结构断言（§5 ㉑）：
  **CARD frontmatter 字段 ⊆ `mergeDiff` 字段集 ∪ 生命周期字段**，不满足一律退回保留。

---

## 5. 门禁与断言

`scripts/check-hub-fork-merge.mjs`（511 行，现有 ①–⑫，已注册在 `scripts/gate.mjs:66`）追加。

> ⚠️ **编号冲突**：`docs/plan_hub-card-autofork.md` §8 已经预订了 ⑬–⑳，用的是**同一个脚本**。
> 本文是前置、先实施 → **本文占 ⑬–㉑，autofork 那套要顺延到 ㉒ 起**，两份文档都要写明。

| # | 断言 | 覆盖 |
|---|---|---|
| ⑬ | 没有 `result` 的任务收尾：卡 journal **有占位条目**，父卡 journal 也有 | D10 / ① |
| ⑭ | 同卡两个任务并发收尾：父卡 journal **同时含 T1 和 T2 两条**（不是数次数） | ② + 卡级搬家 |
| ⑮ | finalize 中途崩（`trashCard` 抛错）：卡不丢，**下次启动对账补上** | D12 / D13 |
| ⑯ | 确证零差异 → 进回收站；`listAgents` 不再含它；父卡 `CARD.md` md5 不变 | D4 删除分支 |
| ⑰ | 有配置差异 → 保留 + `pendingConfigMerge`；② 仍能合；**合完后下次对账会 finalize** | D4 保留分支 + 出口 |
| ⑱ | `appendMemoryEntry` 单条抛错 → 其它条照搬，**整卡不删** | D6 |
| ⑲ | 孤儿目录（有目录没 CARD.md）启动被报告、不被删 | 4.9 |
| ⑳ | 多任务临时卡（T1 blocked 有 result、T3 done）→ 搬完后父卡 journal **含 T1 那条** | D9 |
| ㉑ | 结构断言：CARD frontmatter 字段 ⊆ `mergeDiff` 字段集 ∪ 生命周期字段 | 4.10 |
| ㉒ | 子卡有 `MEMORY.md` 时：**卡照删**，但父卡 `incoming/<子卡>/` 里有它的副本 + `meta.json` | D11 修订 / D15 |

**要改口径的旧断言**：⑥ / ⑧ 现在断言的是 merge 现造的头文案（`来自 <card>（<taskId>，工作 N 分钟）`）
与 `mergedFrom`；改成卡级搬家后 provenance 在搬家时补、`mergedFrom` 换成 `mergedMoved`
→ 断言改成「**父卡 journal 含这些 `(taskId, outcome)`**」。别让实施者以为 ⑥ 能原样留着。

**父卡 md5 钉住**这条既有约束（⑥ 的 `parentCardMd5`）在所有新断言里继续成立。

---

## 6. 实施顺序

| 步 | 内容 | 验收 |
|---|---|---|
| 1 | **写入点补齐**（D10）：`memoryStep` 去早退 + 写占位；取消 / 收尾失败路径补写；结构断言「每个终态任务有条目」 | ⑬ 绿；⑥–⑫ 仍绿 |
| 2 | **搬家**：`moveCardMemory(cardId)` 落地；三个调用点换成 `reconcileForkCards`；`mergeForkCard` 退休 | ⑭⑳ 绿；⑥⑧ 改口径后绿 |
| 3 | **finalize + 回收站**：`trashCard` / `scanOrphanCardDirs` / `configChanges` 三个 dep；差异分流；启动对账（含 `.trash` 回收 + 上限 20） | ⑮⑯⑰⑱⑲㉑ 绿 |
| 4 | **② 的定位落地**：修过期注释（`agent-cards.ts:532`）；stderr 文案分班次/普通会话；UI 标记；清 5 个孤儿目录 | `check:tools` / `check-hub` 全绿 |

**顺序不能反**：1 是 2 的地基（journal 不缺条目，搬家才搬得全），2 是 3 的地基（记忆先搬完才敢删，D6）。

---

## 7. 文档与注释联动

| 文件 | 改什么 |
|---|---|
| `docs/plan_hub-card-autofork.md` | **三处**：§3 的「修法」列（①「把 mergeForkCard 移到早退之前」、②「比较收尾时刻 / 加锁」都被本文推翻）；§8 的断言编号顺延到 ㉒ 起；§11 的两条非目标（`retired`/`mergedAt` 那条 + 「❌ 不做卡的自动删除」与 D4 冲突） |
| `docs/plan_hub-card-fork-merge.md` | 补一节「合并是卡级的：搬 journal，不是现造条目」+「判定在终态之后」 |
| `docs/known-issues.md（原 docs/agent-templates.md）`、`docs/known-issues.md（原 docs/agent-spec.md）` | 写清 ② 的定位：充分性工具、只对 variant 可达、Fork 1 无合并 |
| `server/agent-cards.ts:532` | 修过期注释「岗位记忆还没有存储，别假装能合」（`hub/memory.ts` 就是存储） |
| `server/agent-types.ts:52/56/59` | `mergedAt` 语义、`mergedFrom` → `mergedMoved`、`retired` 归 finalize |
| `server/hub/spawn.ts:112` | `retiredMessage` 的措辞跟 `retired` 新语义对齐 |
| `docs/plan_hub-card-memory-merge.md` | **新建**（修订 3 拆稿）：`MEMORY.md` 的 fork 复制 + 差分 + `incoming/` + 整合会话 |
| `docs/README.md` | 索引状态同步（两篇都登记） |

---

## 8. 非目标 / 反目标 / 已知残留

**非目标**

- ❌ 不做自动 fork（那是 `plan_hub-card-autofork.md` 的事）
- ❌ 不动 `maxEphemeral` / `maxLive` / `PER_CARD_CAP`
- ❌ 不做卡的自动过期删除（`expiresAt` 仍然只是字段）
- ❌ 不改 ② 的语义、不给 ② 加任何入口或自动化
- ❌ 不引入卡注册表

**反目标**（做到这些就是做坏了）

- 🚫 为了「看起来干净」而删卡 —— 删除必须在记忆搬完之后
- 🚫 引入墓碑映射文件 —— 那等于引入注册表（K13 的教训）
- 🚫 用「加锁」去修 ② —— 时序没解决，锁只是把竞态变成排队
- 🚫 为 ② 做「收尾时提示」的入口 —— 加了入口就违背「充分性工具」的定位
- 🚫 把 `task` 当参数喂给 merge —— 那是调用者的时序，不是函数的输入（§0.1）

**已知残留**（本文不解决，明写出来）

- ⚠️ `blocked` / `exhausted` / `paused` 的任务永远非终态 → 卡永不 finalize、
  **永久占一个 `maxEphemeral` 槽**（`spawn.ts:736`）。泄漏 ④ 只做到「记忆能搬」。
- ⚠️ 搬家是 O(n) 全量比对（`readMemoryEntries(card)` + `appendMemoryEntry` 内部再读父卡）。
  条目量小可以接受，但**没有索引** —— 别让实施者以为有。

---

## 9. 已拍板（2026-12-09，全部确认）

1. **回收站（D13）采纳**，`PI_HUB_EPHEMERAL_DELETE` 开关**不做**。
2. **泄漏 ④ 这一轮不给出口**：`blocked`/`exhausted`/`paused` 永远非终态 → 卡永不 finalize。
   给出口就要引入「`expiresAt` 到了强制 finalize」，那会带来「强删一张还有活任务的卡」的新风险。
   **写进 §8 已知残留**，等它真的咬人再说。
3. **`.trash` 保留期 7 天**（卡是 KB 级，且已经有回收站这层缓冲；跟记忆整合稿的
   `incoming/done/` 同参数，少一个旋钮）。

> 实施顺序与任务切分见 [`plan_hub-card-teardown.md`](plan_hub-card-teardown.md)（§11 已并入第一步实施计划残留）。
> **卡代码文件夹搬家（B 缩小版）并进这一轮，且先行** —— 这一轮要改的正是那些文件。

---

## 10. 留给实施者的判断

- 三个原语放 `fork-merge.ts` 还是拆文件 —— 我倾向同文件（116 → ~250 行，仍是这条线的核心）。
- `scanOrphanCardDirs` 与 `.trash` 回收要不要共用一次启动扫描 —— 我倾向共用（少一次 IO）。
- `health` 里加不加计数器（`pendingMerge` / `trashedCards`）—— 我倾向加，
  「泄漏必须可见」是 `plan_hub-card-autofork.md` §7 的既有要求。
- 步 4 的 UI 标记样式（跟 `agents-kind` 那套徽章一致即可）。

---

## 11. 第一步实施计划残留（原 docs/superpowers/plans/2026-12-09-fork-merge-teardown-phase1.md，已并入）

任务 0–4 已全部落地（2026-12-11；任务 0 在 PR #203，任务 1–4 在同一个 A+B 分支/PR）。当时计划的验收口径落在 `scripts/check-hub-fork-merge.mjs`（15 项）与 `scripts/check-hub-card-lifecycle.mjs`（12 项）；两处实施偏差：`hub/fork-merge.ts` 没有搬进 `server/agent/`（避免定义层反向依赖 hub 运行层），`②` 的定位落到充分性工具、只对 `variant` 可达。

**已知残留（不在本计划内，仍未完成）：**

- **泄漏 ④**：`blocked` / `exhausted` / `paused` 的 `outcome` 恒为 `null` → 永远非终态 → 该卡永不 finalize，且**永久占一个 `maxEphemeral` 槽**（`spawn.ts` 数 `ephemeral && retired !== true`）。本轮只做到「记忆能搬」，槽位占用不处理。
- **`mergeApply` 的「人确认」只在 UI 层**：`mergeApply` 自己不看 `parentApproves`；本轮不改（它不是自动路径）。
- **`MEMORY.md` 的整合**：本计划只做到「送进 `incoming/`」，整合会话归 `plan_hub-card-memory-merge.md`。
- **UI 标记**（`retired · 已合并 → 父卡` 等展示）与自动过期回收仍未做（见 §8 与 `plan_hub-card-fork-merge.md` §7.3）。
