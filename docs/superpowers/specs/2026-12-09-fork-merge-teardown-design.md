# 设计：临时卡收尾的可靠合并 + 有条件删除

> 2026-12-09。**未实施** —— 本文是设计稿，`server/` 下一行代码都还没改。
>
> 上游设计：[`docs/hub-card-fork-merge.md`](../../hub-card-fork-merge.md)（A+B 已落地，12/12 绿）、
> [`docs/hub-card-autofork.md`](../../hub-card-autofork.md)（自动 fork，未实施）。
> 本文处理的是这两者之间那段：**合并到底可不可靠、合完之后这张卡去哪**。

---

## 0. 一句话

把「谁来合、合什么、合完删不删」从收尾流水线里挪出来，收到**一个函数**里，
由**任务进入终态之后**触发；合并成功后按配置差异决定**删除还是保留**。
顺带修好三条已知的记忆泄漏路径，并给 ②（配置合并）一个明确的定位。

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

### 1.2 两种 merge 是一对，不是两套

| | 合什么 | 坐标 | 触发 |
|---|---|---|---|
| **②`mergeDiff` / `mergeApply`** | **能力**（配置） | `agent-cards.ts:533` / `:596` | 人工：UI 上挑字段（`web/src/components/AgentsView.tsx:747`、`:1171`） |
| **③`mergeForkCard`** | **经验**（记忆） | `hub/fork-merge.ts:71` | 自动：收尾 / 取消 / 级联 |

② 自己的 `blocked` 文案把可达范围写死了（`agent-cards.ts:541`、`:548`）：

```
base 是原型，永不作为合并目标（I14）。想合并请从 domain fork 出 variant。
只有 variant（临时工）能合并回父模板；domain 是独立岗位。
```

→ **② 只对 Fork 2 的产物可达**。它不是「Fork 1 的合并」，它是「Fork 2 里能力变更过人的那条路」。

---

## 2. 要解决的问题（按严重度）

### 2.1 三条记忆泄漏路径（既有 bug，与自动 fork 无关）

| # | 路径 | 坐标 | 后果 |
|---|---|---|---|
| ① | 最后一个任务**没有 `result`** 就被验收 → `memoryStep` 整步早退 | `hub/closing.ts:85` 的 `if (!task.result) return` | 记忆不合、卡也不标 —— **卡住了、耗尽了的班次，坑在哪没人记** |
| ② | 同卡两个任务**并发收尾** → 各自的 siblings 判定都看到对方「还没终态」 | `hub/fork-merge.ts:82` | **谁都不合**，两张卡都留着 |
| ③ | 合并失败只打 stderr，文案说「下一次收尾再试」 | `hub/closing.ts:104` | 走到这里前提就是「已是最后一个任务」，**不存在下一次** |

**② 的成因（这次查清了，跟之前设想的修法不一样）**：

```
runClosing 流水线：freezeStep → … → memoryStep → … → cursor==='done' → break
                                                                        ↓
                                              transition(task.id, 'done')   ← closing.ts:665
```

`isTerminal(task)` 的定义是 `factsOf(task).outcome !== null`（`hub/task-fold.ts:675`），
而 `outcome` 是在**所有步骤跑完之后**才由 `closing.ts:665` 那次 `transition` 落下的。
也就是说：**`memoryStep` 执行时，当前任务自己还不是终态**。

所以「加一把按卡 id 的锁」**修不好 ②**：T1 拿到锁 → 看 siblings（T2 在 closing，非终态）→ 跳过 → 放锁；
T2 拿锁 → 看 siblings（T1 还在 closing）→ 跳过。**锁只解决了互斥，没解决时序。**

### 2.2 合完之后这张卡去哪（本次的新决定）

现在一律「标记 `retired`、目录留在磁盘上」。后果：

- roster 长草 —— 而 `spawn.ts:706` 那条注释早就警告过「fork 太便宜就会长草」；
- 卡自己的 journal 是死重量：`closing.ts:86` 把记忆写进卡自己（`agent: task.agent`），
  `fork-merge.ts:87` 再写一份给父卡。**卡退役后没人读它自己那份** ——
  `closing.ts:100` 那句「写在自己那里就算合并不成也不会丢」的注释，理由本来就是虚的。

### 2.3 磁盘上已经有 5 个「删一半」的孤儿

```
runtime/agents/web-05601e98   CARD.md=无   memory/MEMORY.md
runtime/agents/web-8af7109f   CARD.md=无   memory/MEMORY.md + .bak
runtime/agents/web-af57952f   CARD.md=无   memory/MEMORY.md + .bak
runtime/agents/web-d17d19a6   CARD.md=无   memory/MEMORY.md + .bak
runtime/agents/web-f792612a   CARD.md=无   memory/MEMORY.md
```

全是 **11-23** 的旧 `MEMORY.md` 机制遗留（不是 `journal.jsonl`），**与当前 fork/merge 代码无关** ——
`agent-cards.ts` 里根本没有删除路径，`forkAgent` 必写 `CARD.md`。
它们 `readCards` 扫不到（没 CARD.md 就跳过），所以 roster 里也看不见，属于纯垃圾。
**这 5 个是「删一半」的反面教材**，本次顺手清掉，并加启动扫描防止再犯。

---

## 3. 决定（三轮讨论的结论，含被否掉的）

| # | 决定 | 被否掉的选项 & 为什么 |
|---|---|---|
| D1 | **两个 fork 都保留**，语义在文档里分开 | —— |
| D2 | **② 保留**，定位 = **充分性工具**（能力变更过人的唯一实现），不加触发点、不加自动化 | 「② 没人用 → 删」：三种卡型里它只对 variant 可达，删了就没有「临时工改好配置怎么回传」这条路了。它不是死代码，是**没有门铃的房间** |
| D3 | **合并判定移到「任务进入终态之后」**，一个函数、两个触发点 | 「按卡 id 加锁」：见 2.1 的时序分析，锁修不好 ②。「比较收尾时刻」：依赖时钟，且同样没解决「自己还不是终态」这个根因 |
| D4 | **有条件删除**：合完记忆后算配置差异，零差异 → 删目录；有差异 → 保留 + 标记 | 「无条件删除」：② 三种卡型全堵死 = 真死代码，与 D2 冲突 |
| D5 | 删除**只删整个目录**，不删单个文件 | 「只删 CARD.md」：制造 2.3 那种孤儿 |
| D6 | 删除的**前置条件是「记忆已落父卡」**，不是「任务收尾」 | 先上删除后修回收：① 那条路径上的卡会永远不合也不删，比现在更僵 |
| D7 | **旧会话不做存根卡**，只把 stderr 文案改准 | 「存根卡」：为「事后翻旧会话还能看到经验」打对折「删干净」的目标；「墓碑映射」：**等于引入注册表**，而卡的原则是目录即真相（`listAgents` 直接扫目录，`agent-cards.ts:203`）—— 这正是 worktree 幽灵（K13）的成因 |
| D8 | 孤儿目录**启动只报告、不自动删**，现有 5 个手工清 | 自动删：误删代价高于收益 |
| D9 | **删除前先把卡自己 journal 里的条目全部搬到父卡**（4.8） | 「只合最后一个任务的 result」：多任务卡上前面那些任务的失败经验只落在卡自己的 journal，一删就丢 —— 违反 D6 |

---

## 4. 方案

### 4.1 一个函数：`reconcileForkCards(cardId)`

放在 `server/hub/fork-merge.ts`（与 `mergeForkCard` 同文件，它是这条线的核心）。

```
reconcileForkCards(cardId)
  1. card = readCard(cardId)；不是临时卡 / 已 mergedAt / 已 retired → 直接返回
  2. tasks = listTasks()；除自己外还有非终态任务 → 返回 { merged:false, reason:'siblings' }
     （调用点保证「当前任务已终态」，所以这里的 siblings 判定是可靠的 —— 见 4.2）
  3. result = mergeForkCard(...)            ← 现有逻辑不动：先写父卡记忆、后写卡
  4. 合并成功 → 算配置差异（新 dep，见 4.4）：
       零差异 → deleteCard(cardId)          ← 新 dep，删整个目录
       有差异 → patchCardMeta(retired: true, pendingConfigMerge: <字段名列表>)
  5. 合并失败 → 不删、不标，返回 reason（调用方打日志）
```

**两个触发点**：

| 触发 | 坐标 | 说明 |
|---|---|---|
| 任务进入终态后 | `hub/closing.ts:665` 的 `transition(task.id,'done')` **之后** | 主路径 |
| 取消 | `hub/spawn.ts:1426` 的 `transition(task.id,'cancelled')` 之后 | **已经是在终态之后**（`cancelled` 的 `outcome:'cancelled'`，`task-fold.ts:117`）—— 只需把 `mergeForkCard` 换成 `reconcileForkCards`，**不用挪位置** |
| 级联 | `hub/cascade.ts:180`，同样在 `transition` 之后 | 同上，换函数即可 |
| 启动对账 | `server/index.ts:1877` 的 `reconcileTasks` **之后** | 兜底 ③：扫「`ephemeral && !retired && 无非终态任务`」的卡逐个 reconcile，打一行 `[hub] 临时卡补合：merged=N skipped=M deleted=D` |

**为什么这样能同时修好 ①②③**：

- ①：`memoryStep` 的早退只影响「写卡自己的记忆」，reconcile 在终态后照样跑，
  而 `mergeForkCard` 本来就处理「没有交卷结论」（`did` 里写「这个班次没有交卷就收尾了」）；
- ②：T1 终态 → reconcile → 看到 T2 还活着 → 跳过；T2 终态 → reconcile → 没人了 → 合。**恰好一次**；
- ③：启动对账是同一个函数的第二个触发点，文案也从「下一次收尾再试」改成实话。

### 4.2 职责重新切分

| 现在 | 改成 |
|---|---|
| `memoryStep`：写卡自己的记忆 **+** 调 `mergeForkCard` | `memoryStep`：**只写卡自己的记忆**（`closing.ts:86` 保持不动） |
| 合并散在 `memoryStep` / `cancelTask` / `cascade.ts` 三处 | 三处都改成「终态之后调 `reconcileForkCards`」 |

`mergeForkCard` 本身**一行不改**（它是被 reconcile 调用的执行体）。

### 4.3 `memoryStep` 的具体改法

```diff
 export const memoryStep: ClosingStep = {
   name: 'memory',
   async run({ task }) {
     if (!task.result) return { kind: 'done' };          // ← 保留：只影响「写自己的记忆」
     await appendMemoryEntry({ ... agent: task.agent ... });
-    // 临时卡的合并交给 reconcileForkCards（终态后触发），这里不再调 mergeForkCard
-    const merged = await mergeForkCard({ cardId: task.agent, task, outcome: 'done' });
-    if (merged.reason === 'failed') { process.stderr.write(...「下一次收尾再试」...); }
     return { kind: 'done' };
   },
 };
```

### 4.4 新增的两个 dep（都必须可选）

`server/hub/contracts.ts` 的 `HubDeps` 增加：

```ts
/** 子卡相对父卡的配置差异字段名（空数组 = 无差异）。注入 `mergeDiff().changes.map(c => c.field)`。 */
configChanges?(id: string): Promise<string[]>;

/** 删掉整张卡的目录（`runtime/agents/<id>/`）。实现见 `agent-cards.ts` 新增的 `deleteCardDir`。 */
deleteCard?(id: string): Promise<boolean>;
```

**为什么必须可选**：`contracts.ts:82` 那条注释写着「假 deps 不给时合并路径只跳过（旧用例里没有临时卡，
不该为此改 40 个脚本）」。两个新 dep 缺失时**退回现有行为**（标记 `retired`、不删），
这样 `scripts/check-hub*.mjs` 那一票脚本一个都不用改。

`agent-cards.ts` 新增 `deleteCardDir(id)`，守卫三条：

1. 卡必须存在且 `ephemeral === true`（长期岗位、base、environment、main 一律拒绝）；
2. 卡必须 `mergedAt` 非空 —— **删除永远发生在记忆落盘之后**（D6 的机器 Enforcement）；
3. 只删 `AGENTS_DIR/<id>/`，路径必须落在 `AGENTS_DIR` 内（防穿越）。

### 4.5 字段：`mergedAt` / `retired` 都保留

> ⚠️ 这一条**推翻了** `docs/hub-card-autofork.md` §11 的非目标「`ephemeral`/`forkOf`/`mergedInto`/`mergedAt`/`retired` 一个字不动」。
> 实施时要同步改那一节，不能悄悄改。

- `mergedAt`：**保留**。删除路径天然幂等（第二次 `readCard` → undefined → `not-ephemeral`），
  但**保留路径**（有配置差异、卡还在）仍然要靠它做幂等锚点。
- `retired`：**保留**，语义收窄成「有配置待合的临时卡」。
- 新增 `pendingConfigMerge?: string[]`：待合回的字段名，给 UI 用（4.7）。

### 4.6 旧会话：只改文案，不做存根

会话记住的是**它自己的卡 id**（session 文件的 template entry →
`session-snapshots.ts:173` → `chat/session-meta.ts:20 readTemplateId`），**不记父卡 id** ——
父卡 id 只活在卡文件里，卡一删链接就断。

删卡后重开该会话的现有行为（`server/engine/session.ts:303-311`）：

```js
chat.card = (await cardById(templateId).catch(() => undefined)) ?? undefined;
// 岗位被删 / CARD 坏了：不能静默退回环境工具集……必须留下可见的痕迹。
if (!chat.card) process.stderr.write(`[chat …] 模板 ${templateId} 不存在或读取失败：本会话按环境默认工具集装载…`);
```

连带后果（已核实）：`memoryAgentId()`（`session.ts:557`）在 card 为空时返回 undefined →
`tools.ts:273` 摘掉 `hub_memory` 工具 → `chat/injection.ts:37` 注入不到记忆。
**即：那个会话彻底失忆，且不能再写记忆。**

**决定（D7）**：接受它。受影响的只有「删卡前就已存在的会话」，而临时卡的会话基本都是班次会话
（任务已收尾，`autoResumeInterrupted` 不会再驱动终态任务的会话）。**只把文案改准**：

```
if (是班次会话 && 任务已终态)
  → `[chat …] 模板 <id> 是已合并删除的临时卡：本会话是它的历史班次记录（不再驱动）`
else
  → 保留现有警告（这才是异常情况）
```

### 4.7 UI：让 ② 有地方被看见（D2 的 (c) 方案）

`web/src/components/AgentsView.tsx:660` 的卡片列表现在**完全不区分** `retired` / `ephemeral`
（全文搜不到这两个词），退役卡跟长期岗位长得一样。改法：

- 卡片行加标记：`已合并`（retired 且无待合）/ `⚠ N 项可合回`（`pendingConfigMerge.length > 0`）；
- **载荷已经够用（已核实）**：`index.ts:572` 是 `{...agent, requiresCodemode}` 整体展开，
  而 `AgentCard` 本身就带 `forkOf` / `ephemeral` / `mergedInto` / `mergedAt` / `retired`
  （`agent-types.ts:47-60`）→ 前端直接读 `card.retired` 即可；
  只有新字段 `pendingConfigMerge` 需要加进 `agent-types.ts` 的类型（序列化靠展开，自动带出）。

**不加**任何自动触发（不弹提示、不自动合）—— ② 是充分性工具，「想起来了才用」。

### 4.8 删除前必须先把卡自己的记忆搬走（builder check 查出的洞）

**问题**：`spawn.ts:1934` 在任务 `blocked` / `failed` 时，把失败经验写进
**任务自己那张卡**的 journal（`agent: task.agent`），**不写父卡**。
而 `mergeForkCard` 只把**最后那一个任务**的 `task.result` 合给父卡。

于是一张**多任务**的临时卡（`PER_CARD_CAP=1` 限制的是并发，不是总数；断言 ⑨ 就是在测这种卡）：

```
T1 blocked（有 result：did/how/pitfalls）→ 只落在 web-xxxx 自己的 journal
T2 done                                  → 只落在自己的 journal
T3 done（最后一个）                      → mergeForkCard 把 T3 的 result 合给父卡
删除 web-xxxx                            → T1 的失败经验、T2 的经验，一起没了
```

**这跟 D6「删除的前置是记忆已落父卡」直接冲突** —— 对最后那个任务成立，对前面的任务不成立。

**修法**：删除动作之前加一步「记忆搬家」——

```
reconcile 决定删除
  → entries = readMemoryEntries(cardId)              // memory.ts:125
  → 对每条：appendMemoryEntry({ ...entry, agent: parentId })
     （appendMemoryEntry 按 taskId+outcome 幂等，重放安全 —— fork-merge.ts:19 那条注释）
  → 搬家完成 → deleteCardDir(cardId)
```

放在 `deleteCardDir` 之前、由 reconcile 调用（不放 `deleteCardDir` 内部：它得保持「纯粹删目录 + 三条守卫」，
好让守卫 2「`mergedAt` 非空」有明确的时序意义）。

**新增断言 ⑳**：多任务临时卡（T1 blocked 有 result、T3 done）→ 删除后父卡 journal **含 T1 那条**。

### 4.9 孤儿目录：启动扫描 + 手工清理

- 启动对账（4.1 的第二个触发点）顺带扫 `AGENTS_DIR` 下「有目录、没 `CARD.md`」的项，
  打一行 `[hub] 孤儿卡目录（有 memory 没 CARD.md）：N 个 —— 不自动删`；
- 现有 5 个（2.3）在本次实施中手工清掉。

---

## 5. 门禁与断言

`scripts/check-hub-fork-merge.mjs`（511 行，现有 ①–⑫，已注册在 `scripts/gate.mjs:66`）追加：

| # | 断言 | 覆盖 |
|---|---|---|
| ⑬ | 没有 `result` 的任务收尾：父卡 journal 有「没有交卷就收尾了」那条，卡照删/照留 | ① |
| ⑭ | 同卡两个任务并发收尾：两个都终态后**恰好合并一次**（不是零次、不是两次） | ② |
| ⑮ | `patchCardMeta` 抛错：卡不删、日志一行、**启动对账能补合** | ③ |
| ⑯ | 零配置差异 → 目录被删；`listAgents` 不再含它；父卡 `CARD.md` md5 不变 | D4 删除分支 |
| ⑰ | 有配置差异 → 保留 + `retired` + `pendingConfigMerge`；② 仍能合 | D4 保留分支 |
| ⑱ | `appendMemoryEntry` 失败 → **不删卡**（D6 的机器 Enforcement） | D6 |
| ⑲ | 孤儿目录（有目录没 CARD.md）启动被报告、不被删 | 4.9 |
| ⑳ | 多任务临时卡（T1 blocked 有 result、T3 done）删除后，父卡 journal **含 T1 那条** | D9 / 4.8 |

**父卡 md5 钉住**这条现有约束（⑥ 里的 `parentCardMd5`）在所有新断言里继续成立。

**env 开关**：`PI_HUB_EPHEMERAL_DELETE`（默认 `on`；`off` 退回「一律标记」）。
理由：删除不可逆而标记可逆，第一次上线给一条退路。**旧断言 ⑥–⑫ 在 `off` 下跑**
（否则 ⑪「retired 卡不隐藏」会因为卡被删而失败），新断言 ⑯⑰ 显式切到 `on`。
开关读取放在**判断点**而不是模块加载点，测试才能在用例间切换。

---

## 6. 实施顺序（一条线，拆开做要改三遍同一段代码）

| 步 | 内容 | 验收 |
|---|---|---|
| 1 | 合并判定搬家：新增 `reconcileForkCards`；`memoryStep` 只写自己的记忆；`closing.ts:665` 后、`cancelTask`、`cascade.ts` 三处改成「终态后 reconcile」；启动对账接第二个触发点；文案改实话 | ⑬⑭⑮ 红→绿；⑥–⑫ 仍绿 |
| 2 | 有条件删除：`HubDeps` 加两个可选 dep；`agent-cards.ts` 加 `deleteCardDir`（三条守卫）；**删除前的记忆搬家（4.8）**；reconcile 里按差异分流；`PI_HUB_EPHEMERAL_DELETE` 开关 | ⑯⑰⑱⑳ 红→绿；⑥–⑫ 在 `off` 下仍绿 |
| 3 | ② 的定位落地：修过期注释（`agent-cards.ts:532`）；stderr 文案分班次/普通会话；UI 标记退役卡；清 5 个孤儿目录 + 启动扫描 | ⑲ 绿；`check:tools` / `check-hub` 全绿 |

**步 1 必须先行**（D6）：删除的前置是「记忆已落父卡」，而 ① 恰恰是记忆不落的那条路。

---

## 7. 文档要跟着改

| 文件 | 改什么 |
|---|---|
| `docs/hub-card-autofork.md` §11 | **修订**「`retired`/`mergedAt` 一个字不动」那条非目标（被 D4 推翻） |
| `docs/hub-card-fork-merge.md` | 补一节「合并判定的位置：终态之后」，说明为什么不在收尾流水线里 |
| `docs/agent-templates.md`、`docs/agent-spec.md` | 写清 ② 的定位：充分性工具、只对 variant 可达、Fork 1 无合并 |
| `server/agent-cards.ts:532` | 修过期注释「岗位记忆还没有存储，别假装能合」（`hub/memory.ts` 就是存储） |
| `docs/README.md` | 索引状态同步 |

---

## 8. 非目标 / 反目标

**非目标**

- ❌ 不做自动 fork（那是 `hub-card-autofork.md` 的事，本文只负责「合得可靠、删得干净」）
- ❌ 不动 `maxEphemeral` / `maxLive` / `PER_CARD_CAP`
- ❌ 不做卡的自动过期删除（`expiresAt` 仍然只是字段）
- ❌ 不改 ② 的语义、不给 ② 加任何入口或自动化
- ❌ 不引入卡注册表

**反目标**（做到这些就是做坏了）

- 🚫 为了「看起来干净」而删卡 —— 删除必须在记忆落盘之后，否则是把泄漏升级成丢失
- 🚫 引入墓碑映射文件 —— 那等于引入注册表，而卡的原则是目录即真相（K13 的教训）
- 🚫 用「加锁」去修 ② —— 时序没解决，锁只是把竞态变成排队
- 🚫 为 ② 做一个「收尾时提示」的入口 —— 它是充分性工具，加了入口就违背了它的定位

---

## 9. 未拍板

1. **`PI_HUB_EPHEMERAL_DELETE` 要不要留**？我倾向留（不可逆操作给退路），跑稳一个迭代后摘掉。
   如果你嫌开关多，另一条路是**不加开关、直接改 ⑥–⑫ 的断言**（让它们构造一个有配置差异的卡）——
   测试改动大一些，但少一个环境变量。**这条会显著改变测试文件的工作量，所以留给你拍。**

**已由 builder 视角核实、不再待定**：

- 取消 / 级联路径**已经在终态之后**调合并（`spawn.ts:1426`、`cascade.ts:180` 都在 `transition` 之后，
  `cancelled` 的 `outcome:'cancelled'` 见 `task-fold.ts:117`）→ 只换函数名，不挪位置；
- `/api/agents` 的载荷**已经带** `retired`/`ephemeral`/`forkOf`/`mergedAt`（`index.ts:572` 整体展开 +
  `agent-types.ts:47-60`）→ UI 直接读，只有新字段要加类型。

**我自己拍了的两条小事**（不影响做什么，只影响怎么写）：

- `pendingConfigMerge` **只存字段名**（`['prompt','model']`），UI 点开时实时算 `mergeDiff` ——
  存完整 diff 会过期（父卡这期间可能被改过）；
- 启动对账**设上限 20 张**，剩下的下次再说 —— 一次刷几百行日志等于没有日志。

---

## 10. 留给实施者的判断

- `reconcileForkCards` 放 `fork-merge.ts` 还是新开一个文件 —— 我倾向同文件（它就是这条线的核心，
  且 `fork-merge.ts` 只有 116 行，加完仍在 200 行内）。
- 删除的日志格式、`health` 里要不要加计数器（`deletedCards` / `pendingMerge`）—— 我倾向加，
  因为「泄漏必须可见」是 `hub-card-autofork.md` §7 的既有要求。
- 步 3 的 UI 标记用什么样式（跟 `agents-kind` 那套徽章一致即可）。