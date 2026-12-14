# 设计：卡记忆的双向传递（fork 复制 + 空闲整合）

> 2026-12-09。**未实施** —— 设计稿，`server/` 下一行代码都还没动。
>
> 姊妹篇：[`2026-12-09-fork-merge-teardown-design.md`](2026-12-09-fork-merge-teardown-design.md)
> （临时卡收尾 + 有条件删除）。**两篇可以独立上线**：那一篇修的是既有 bug（三条记忆泄漏），
> 这一篇是新能力，不依赖它。

---

## 0. 一句话

临时卡是主卡的副本，**副本必须带着主卡的经验去干活**；干完的经验也要有去处 ——
但 `MEMORY.md` 的合并是**语义任务**，机械合不了，所以交给模型：
**空闲时起一次父卡会话，让它拿着这一单的完整证据自己判断该保留什么。**

---

## 1. 现状：经验传递是单向且断裂的

### 1.1 fork 不复制记忆

`forkAgent` 建卡时只做两件事（`agent-cards.ts:515-516`）：

```js
await mkdir(card.path.replace(/\/CARD\.md$/, ''), { recursive: true });   // 建空目录
await writeFile(card.path, serializeCard(card), 'utf8');                  // 只写 CARD.md
```

`{...parent}` 拷的是 **CARD.md 里的字段**（prompt / tools / model / skills），
**`memory/` 目录一个字都不拷**。临时卡出生时：

```
runtime/agents/web-xxxx/
  CARD.md          ← 从父卡拷来的配置
  memory/          ← 空的：既没 MEMORY.md，也没 journal.jsonl
```

### 1.2 会话注入的是它自己那份空记忆

```js
// engine/session.ts:557-562
private memoryAgentId(): string | undefined {
    const card = this.card;
    if (!card) return undefined;
    if (card.kind !== 'domain' && card.kind !== 'variant') return undefined;
    return card.id;                    // ← 绑哪张卡就注入哪张卡，没有回落到父卡的逻辑
}
```

grep `memory.ts` / `session.ts` / `injection.ts` 里的 `forkOf` / `mergedInto` —— **一处都没有**。

两份都空时 `readMemoryDigest` 直接 `return undefined`（`memory.ts:242-243`）→ **连 `<agent-memory>` 都不注入**。

### 1.3 连手动读父卡记忆都做不到

`hub_memory` 工具的 `agentId` 硬绑当前会话（`hub-tools.ts:1408`），**没有 `agentId` 参数**：

```js
const agentId = host.agentId?.trim();
if (!agentId) throw new Error('这个会话没有岗位记忆（只有 domain / variant 岗位有）');
```

> 顺带：`memory.ts:233` 那句注释「别人只能通过 roster 看摘要」是**过期的** ——
> `readMemoryBrief` 全仓库只有 `hub-tools.ts:1414` 一个调用点，roster 压根不读记忆。

### 1.4 于是真实图景是这样

```
        父卡积累的经验（MEMORY.md + journal）
                    │
                    ✗  fork 时不传
                    ↓
              临时卡（记忆空白，重新踩坑）
                    │
                    ✓  收尾时合回去（只有 journal，MEMORY.md 没人管）
                    ↓
        父卡（多了一条经验，MEMORY.md 仍然没动过）
```

**父 → 子 完全断**，而断的恰恰是最该传的那层：`MEMORY.md` 是「**岗位自己整理的方法论**」
（`readMemoryDoc` 的注释），父卡踩过的坑、总结的做法，临时工一条都看不到。

### 1.5 有东西可复制（实测）

| 卡 | `memory/` 里有什么 |
|---|---|
| `base` | 只有 `journal.jsonl`（空原型，符合「base 必须为空」） |
| `agent-turn-pi-core` | `MEMORY.md` + `MEMORY.md.bak` + `journal.jsonl` |
| `agent-turn-pi-web` | `MEMORY.md` + `MEMORY.md.bak` + `journal.jsonl` |

长期岗位都攒了方法论 —— **fork 它们时复制过去是有意义的**。

---

## 2. 目标与非目标

**目标**

1. 临时卡**带着父卡的 `MEMORY.md` 去干活**，并且**能加工它**（写回自己的 `MEMORY.md`）；
2. 临时卡加工过的 `MEMORY.md`，在收尾时**有去处**，且**不与父卡的版本硬碰硬**；
3. 合并由**模型**做，判据是**这一单的完整证据**；
4. 合并**不阻塞收尾**、**不占收尾流水线的脆弱路径**。

**非目标**

- ❌ 不做 `MEMORY.md` 的机械合并（四条硬约束见 §4.3）
- ❌ 不做跨卡记忆检索 / 索引
- ❌ 不改 `MEMORY_DOC_MAX = 4096` 这个上限（它本身就是筛选器）
- ❌ 不让 A 卡的 `MEMORY.md` 直接出现在 B 卡的注入里（打破 `readMemoryDigest` 的「只给自己」原则要另论证）

---

## 3. 三个原语

> **行号快照声明（2026-12-14 补）**：§1–§4 里写的 `文件:行号` 是 **2026-12-09 的快照**，
> 之后文件改过名、也长过（`agent-cards.ts` → `server/agent/cards.ts`，`memory.ts` 从 200 行长到 390 行）。
> 已经对不上的几处，现在的真实位置是：`MEMORY_DOC_MAX` 在 `server/hub/memory.ts:187`（§4.2 写的 `:147`）、
> 整文件替换在 `:241` 的 `writeMemoryDoc` → `:265` 的 `writeMemoryDocAtomic`（§4.3 写的 `:169`）、
> 注入摘要的「最近 6 条 / 6000 字符」在 `:376-377`（§3.3 写的 `:239-248`）、
> `readMemoryDigest` 空记忆直接返回在 `:380`（§1.2 写的 `:242-243`）、
> `hub_memory` 硬绑当前会话在 `server/hub-tools.ts:1415`（§1.3 写的 `:1408`）、
> `memoryAgentId` 在 `server/engine/session.ts:558`（§1.2 写的 `:557-562`）。
> **读 §1–§4 时以代码为准**；§5 之后（含 §11）的行号是落地时对过的。

```
fork 时：   copyMemoryDoc(parentId → cardId)     复制 + 记来源指纹
合并时：   archiveIncoming(parentId, cardId)     有差分才归档证据包
空闲时：   consolidate(parentId)                 起一次会话，让模型整合
```

### 3.1 fork 复制（而不是引用）

**为什么是复制**：设置临时卡的初衷就是**它也能在工作时积累经验、也能编辑 `MEMORY.md`**。
引用（注入时回落到父卡）是只读的，子卡加工不了，也就没有"加工后的版本"可合 —— 等于把这套机制的目的掐掉一半。

**代价**：子卡一出生就带着父卡的 `MEMORY.md` → **每张临时卡收尾时都有东西要合**。
其中绝大部分**跟父卡一字不差**（子卡只是抄来没动过）。所以必须配来源指纹：

```
fork 时在子卡上记：memoryDocFrom: <父卡 id> + memoryDocHash: <内容 hash>
```

### 3.2 合并时归档（有差分才归档）

```
archiveIncoming(parentId, cardId)
  childDoc = readMemoryDoc(cardId)
  if (!childDoc)                    → 无事可做
  if (childDoc === readMemoryDoc(parentId))  → **不归档**（它就是抄来的副本）
  else                              → 归档证据包（3.3）
```

> **这段伪码有一处与实现不同（§7 实现事实 2）**：实际比的是**卡上的 `memoryDocHash`**
> （fork 时记下的那份基准指纹），**不现读父卡正文**。父卡 fork 之后自己也变了的话，
> 现读比的是「现在的世界」而不是「这张卡抄来的那一份」—— 父卡一改，所有老实例的抄本
> 都会被当成「改过」重新归档。代码：`deliverIncomingMemory` → `memoryDocState`（`server/agent/cards.ts`）；
> 老卡没有基准指纹时判据是 `unknown` → **照常归档**（判不出改没改 ≠ 没改过）。

这条过滤器决定了这套机制是「偶尔跑一次」还是「每单都跑」—— 没有它，每次派活都会触发一次整合会话。

### 3.3 证据包的结构

```
runtime/agents/<父卡>/incoming/<子卡id>/     ← 幂等键就是子卡 id，**不带 <ts>**（§7 实现事实 1）
  MEMORY.md        ← 子卡那份（有差分才放）
  journal.jsonl    ← 子卡这一单的完整条目（判断「该不该保留」的依据）
  meta.json        ← 见下表（字段以 `deliverIncomingMemory` 写的为准）
```

`meta.json` 的真实字段（**2026-12-14 对过账**，以 `server/agent/cards.ts` 的 `deliverIncomingMemory` 为准）：

| 字段 | 是什么 |
|---|---|
| `v` / `cardId` / `parentId` | 结构版本号 / 这张子卡 / 父卡 |
| `deliveredAt` | **归档时刻**（ISO）。`done/` 的年龄优先认整合时写的 `integratedAt`，认不出才回退它（§6.4） |
| `forkOf` / `kind` / `forkTaskId` | 来历：从哪张卡 fork 的、卡种类、派活那一单 |
| `memoryDocFrom` / `memoryDocHashBase` | fork 时抄的那一份来自谁、内容 hash 是多少（**基准**） |
| `memoryDocHashNow` / `memoryDocChanged` | 归档这一刻的 hash、以及「相对基准改没改」；判不出时两个都是 `null`，**不写成 `false`** 假装确证过 |
| `tasks[]` | 这张卡干过哪几单：journal 里的 `"taskId:outcome"` 字符串，去重后排序 |

> 初稿写的是 `{ cardId, taskIds[], outcome, mergedAt, forkOf, memoryDocHash }` —— **已作废**，
> 四处对不上实现：`taskIds` 实际叫 `tasks`（且口径是 `"taskId:outcome"` 而不是裸 taskId）；
> `mergedAt` 实际叫 `deliveredAt`（归档时刻，不是合并时刻）；`outcome` **没有**进 meta
> （整合会话要的话从 `journal.jsonl` 自己读）；`memoryDocHash` 一个字段拆成了
> `Base` / `Now` / `Changed` **三件套** —— 只给一个 hash 就答不出「这份跟父卡差在哪」。

**为什么 journal 也要放一份**（尽管它已经机械搬进了父卡 journal）：

整合会话的判断依据是「这一单发生了什么」，而**注入摘要有硬上限**：

```js
// memory.ts:239-248
const limit = options.limit ?? 6;          // 只给最近 6 条
const maxChars = options.maxChars ?? 6000; // 6000 字符封顶
```

注入点 `session.ts:636` 是 `readMemory: (agentId) => memoryDigestProvider(agentId)` —— **不传参，走默认**。
子卡一单可能写好几条（`memory.ts:106` 注释：blocked → 续跑 → done 要各写一条），
父卡自己的历史条目还会把子卡的挤出这 6 条之外。

**所以证据包要自包含**，而不是「去一个会增长的文件里按 id 捞」。
`runtime/` 就在仓库里（`paths.ts:22` `RUNTIME_DIR = <repo>/runtime`），
模型用现成的 `read` 工具就能读，**不需要新工具、不需要新机制**。

同一批条目在磁盘上两份（KB 级）—— 认这个重复，它比「整合会话看不到证据」便宜得多。

---

## 4. 为什么合并必须交给模型

### 4.1 `MEMORY.md` 是语义对象

去重、压缩、判断哪条过时 —— 这些没有机械规则可用。

### 4.2 系统早就把管理权交给模型了

```js
export const MEMORY_DOC_MAX = 4096;                    // memory.ts:147
// 注释：「超了让模型自己删，不静默截断」
if (body.length > MEMORY_DOC_MAX) {
    throw hubError('E_MEMORY_LONG',
        `MEMORY.md 超过 ${MEMORY_DOC_MAX} 字符（当前 ${body.length}）；先删掉过时的条目`);
}
```

**这个设计不是本文引入的，是本文延续的** —— 连"合并"也纳入同一个所有权而已。

### 4.3 机械合并的四条硬约束（都验过）

| # | 约束 | 依据 |
|---|---|---|
| 1 | **覆盖写、没有幂等键** —— 一整篇被反复重写的 prose，两个版本之间没有机械合并规则 | `writeMemoryDoc` 整文件替换（`memory.ts:169`）；journal 有 `(taskId, outcome)` 而它没有 |
| 2 | **有硬上限且拒绝静默截断** —— 父卡已有 3000 字符时，子卡的 2000 加不进去 | `>4096` 抛 `E_MEMORY_LONG`；注释明写「不静默截断」 |
| 3 | **它是能力层** —— 自动搬 = 让临时工改父卡的行事方式 | `readMemoryDoc`：「岗位自己整理的方法论」；姊妹篇 D2「能力变更过人」 |
| 4 | **系统从不让 A 卡的 `MEMORY.md` 出现在 B 卡的上下文里** | `readMemoryDigest` 注释：「只给**自己的**岗位」 |

---

## 5. 整合会话怎么起

> **定位（先看这一段再往下看）**：记忆整合是**卡（父卡）的基本能力** —— 触发由 scheduler job
> 负责，执行由父卡自己的班次完成，产物落在卡目录（`incoming/`、`MEMORY.md` 的历史）。
> **主脑不参与、也不需要知道细节** —— 它对整合的可见面只有两样：父卡的 `MEMORY.md` 变了
> （有版本树可查），任务列表里多了一个父卡的班次。

### 5.0 这一层归属（别把「整合」当成主脑要编排的流程）

主脑只该看到**结果**；它不该看到、也不该需要知道门槛参数 / 认领 / 锁 / 任务标记 / 谁先谁后。
落到代码上是五条硬规矩（都已按此实现，改之前先读）：

1. **不新增工具**：不给主脑任何 `hub_*` 或自定义工具去「触发整合 / 查整合状态」——
   **job 是唯一的触发器**（手动跑一次走 scheduler 页面现成的「立即运行」，也不是工具）。
2. **实现细节不进主脑可见面**：`runtime/mainAgent/CARD.md`、主脑提示词、`hub_status` 的展示
   字段里不得出现 `inflight` / `lock` / `threshold` 这类词（这些概念已经全删了，见 §5.4）。
   已核：`hub_status` 只列任务不列 job 配置，所以门槛两个数主脑看不到；唯一提到整合的
   可见文本是 `hub_memory` 的 `reason` 参数说明（那是徒章守卫，不是编排入口）。
3. **参数走 job 自己的配置**：门槛两个数就是 `JobDefinition.fields`（落
   `runtime/jobs/scheduler.json`，页面可改）—— **不塞进主脑记忆，也不塞进 CARD**。
   要调门槛：改 job 配置或页面，不改主脑。
4. **整合任务的痕迹最小**：它在任务列表里就是父卡的一个**普通班次**（标题带「记忆整合」）；
   不给它加额外状态字段让主脑去理解（这也是为什么不需要认领文件：§5.4）。
5. **失败对主脑静默**：整合失败 → `incoming/` 原文还在 → 下一跳重试，中间**不发收件箱消息**
   （每次失败都发一条 = 噪音）。失败只进两个地方：进程 stderr 与 job 的运行记录
   （`JobRunRecord`，job 页面上看）。真要告知主脑，只在「连续 N 次失败」时发一条。

### 5.1 触发：挂现成的 scheduler，加攒批门槛

`server/scheduler.ts` 就是为这个造的 —— **进程内定时任务、单飞、失败隔离、重启后补跑、
页面能看能手动触发能暂停**，状态落 `runtime/jobs/scheduler.json`。**不用新机制。**

```
job（建议每 6 小时）
  → 扫所有父卡：incoming/ 下有子目录？
  → 门槛：子目录数 ≥ 3  **或**  最老的一份超过 24h
  → 且父卡空闲（没有 occupiesSlot 的任务）
  → 才起整合会话
```

**为什么要有门槛**：每次整合 = 一次会话 = token。门槛不是优化，是成本控制。
（`occupiesSlot` 的定义见 `task-fold.ts:688`：`running || 欠 answer`。）

### 5.2 会话：复用现有班次机制

`hub_spawn` 派一个「记忆整合」任务给父卡。理由：

- `autoResumeInterrupted`（K12）已经是「**系统主动起会话**」的先例，不是新概念；
- 白拿会话生命周期、收尾流水线、预算控制、任务记录可追溯；
- 整合完的清理可以挂在收尾步骤上。

**代价**：占一个 `maxLive` 槽（默认 2）—— 所以 5.1 的门槛不能太低。

**替代方案**（更省，但不推荐先做）：不起会话，改成父卡下次开会话时注入一行提示
（「有 N 份待整合记忆，用 `read` 看看 `incoming/`」）。省成本，但依赖主卡「记得」去做。

### 5.3 整合会话看到的输入

| 输入 | 从哪来 |
|---|---|
| 父卡自己的 `MEMORY.md` | 会话注入（`readMemoryDigest` 的 `## 方法论` 块） |
| 每个待合并包的 `MEMORY.md`（差分） | `read` 读 `incoming/<子卡>/MEMORY.md` |
| 每个包的 journal（证据） | `read` 读 `incoming/<子卡>/journal.jsonl` |
| 来历 | `meta.json` |

**不需要新工具** —— `runtime/` 在仓库里，`read` 就够。

### 5.4 顺序与并发：一次一张，并发判据只有「父卡空闲」一条

5.1 只回答了「什么时候起」，没回答「一次处理几份」和「并发来了怎么办」。三条补上：

```
顺序    incoming/ 下按「最老一份的时间」升序（FIFO），最新的留到下一轮
批量    每次 job 只起 **1 张**、起完就 return —— 整合是压缩，不是打包
并发    判据只有一条：**父卡此刻没有活任务**（`occupiesSlot`：running 或欠 answer）
```

#### 为什么**不需要**认领文件，也**不需要**锁（2026-12-11 简化，给下一个人看）

平台早就有一条不变量：**单卡恒 1** —— 同一张卡同时只能跑 1 个班次，要并发就 fork 出
a1 / a2。而**整合任务的 agent 就是父卡自己**，于是：

```
「父卡此刻没有活任务」  ⟺  「没有别的整合在跑」
```

也就是说 `occupiesSlot` 这一条**已经**把「同一张卡不会有两个整合」表达完了。
在它上面再加一层守卫，不是加安全，是给一个**已经存在的约束**配一套会自己坏掉的机制：

| 曾经的机制（已删） | 为什么多余 | 它自己带来的新故障源 |
|---|---|---|
| `incoming/.inflight` 认领文件（含 TTL、坏形状「安全侧」、tmp 残留清扫） | 单卡恒 1 已经把同一张卡串行化了 | 标记没清 → 这张卡被一个死 taskId 永久挡住；坏标记 / 读错 → 又得决定「照起还是不清」 |
| `runtime/jobs/*.lock` 并发锁（O_EXCL） | 它挡的是「同卡两起」，而那件事不会发生 | 锁没释放 → 全局永久停摆，只有一行 `skipped`，没有任何信号 |
| 锁 TTL / 锁龄判活 / 偷残锁打 warn | 纯粹是为了修「锁没释放」才需要存在 | 锁龄跨时钟域（注入时钟 vs 文件 mtime）误判残锁，把别人正在做的偷走 |
| `runtime/jobs/memory-integration-claim.json` 兜底标记 | 「会话起了但认领写失败」这个状态本身就不存在了 | 同上：又一个会停摆的全局文件 |

**结论：并发判据只留一条「父卡空闲」，不再有第二种真相。** 模块因此没有任何需要回收的
状态 —— 崩在 spawn 里也不留半截标记，下一跳重算一遍即可。断言在
`scripts/check-hub-memory-integration.mjs` 的 ⑮：API 面里没有认领/锁的导出、扫描不产生
任何标记文件、模块源码的非注释行里不再出现这些字样。

> 历史包袱说明：这一节曾经写过「必须有 `.inflight`，因为 `occupiesSlot` 看不到
> 『刚 spawn 还没落表』和『崩了但停在 running』两种中间态」。那个推理漏掉了一件事 ——
> 这两种中间态**都发生在同一张卡上**，而单卡恒 1 本来就不允许同一张卡有两个活任务；
> 而「停在 running 的僵尸任务」是任务表自己的回收职责（`recoverInterruptedTasks` /
> `ageTasks`），不该由整合模块拿一个文件去绕过它。

> 删掉这一整套之后**唯一真实失去的东西**：同一张卡上，「spawn 已发起、任务还没落表」
> 那几十毫秒里父卡看起来空闲。要撞上它，得让两跳 job 在这个窗口内重叠 —— 而 scheduler
> 本身是**单飞**的（一个 job 跑完才排下一跳），跨进程重叠要两个 server 指同一个
> `PI_RUNTIME_DIR`，那已经是部署错误而不是并发设计问题。真出现了也是同一张卡上多一个
> 整合任务，不会丢数据（整合是幂等压缩，且成功才搬 `done/`）。

#### 边界：`occupiesSlot` **不认 queued**（2026-12-14 复审补）

上面那条等价式只在「**在跑**」上成立。`occupiesSlot` 的实现是
`exec === 'running' || debt 里有 answer`（`server/hub/task-fold.ts`），**排队中的任务不占槽**；
而整合任务自己就是 `queue: true` 派出去的（`server/index.ts`）。于有一条可达路径：

```
spawn 时工作区写锁被别的任务占着（isolation.blockedBy）/ 竞态窗口里卡刚好变忙
  → 整合任务落成 queued（occupiesSlot = false）
  → 下一跳（6h 后）父卡看起来仍然空闲
  → 同一张卡再起一个整合      ← 多烧一个班次
```

后果是**多烧一个班次**（第二个起跑时 `incoming/` 大概率已被搬空，等于空跑一轮），
**不丢数据**（整合是幂等压缩，且成功才搬 `done/`）。

**修法（最小，已落）**：`cardBusy` 的 dep 实现里把「同卡存在 queued 的整合任务」也算忙 ——
`server/index.ts` 加一条 `queuedIntegrationOnCard(tasks, agentId)`（谓词在
`server/hub/memory-integration.ts`），认据是 `parent.sessionId === 'memory-integration'`
（**不认标题前缀**，与 §11.5 的徽章守卫同理；判错的方向在安全侧：误判成忙只是这一轮跳过）。

**这是唯一一条额外条件，不是第二套状态**：没有认领文件、没有锁、没有 TTL ——
并发判据仍然只有一条「父卡空闲」，这一条只是把「空闲」看全一点（排着队的整合任务也是这张卡上的活）。
断言在 `scripts/check-hub-memory-integration.mjs` 的 ③b（变异驱动 `scripts/memfix-mutations.mjs`
的 `queued-busy-removed` 钉住「删掉它必红」）。

**已知上限（不改，只记口径）**：`cardBusy` 的任务源是 `listTasks({ limit: 1000 })`
（`server/index.ts`），与 `occupiesSlot` 同口径 —— 任务表超过 1000 条时，比 1000 条更老的
queued 整合任务看不见，这个洞在极端量级下会重新打开。量级上不现实（一个 6h 区间内
不会超过 1000 单），且是既有写法不是本节引入的，所以不改代码。

---

## 6. 三条纪律

1. **整合成功才挪走原文**：整合完把子目录移到 `incoming/done/`（保留一段时间，跟 `.trash` 同源），
   **不直接删** —— 模型压缩得太狠时还能回捞。崩了就重跑（`done/` 里的不重复处理）。
2. **整合任务自己不再产生待合并**：写死「它的父卡就是自己」，否则递归。
3. **质量兜底靠 `done/` 保留原文**，不靠「相信模型合得好」。
4. **`done/` 由启动对账清**：新增 `drainIncomingDone()`，与姊妹篇的 `drainTrash()` 并排挂在启动对账上，
   用**同一个 7 天判据**（`TRASH_RETENTION_DAYS`，少一个旋钮）。
   年龄只认**记录里的时间**：优先 `meta.json` 的 `integratedAt`（搬进 `done/` 的时刻），
   没有才回退 `deliveredAt`（归档时刻）—— **不看目录名**（目录名不带 `<ts>`，见 §3.3 / §7 实现事实 1），
   认不出就不删 —— 理由与 `cards.ts` 的 `trashEntryAgeMs` 一致：`rename` 不改 mtime，
   按 mtime 算等于「保留 7 天」对它失效，而它正是最该被保护的那类。

---

## 7. 门禁与断言

新脚本 `scripts/check-hub-memory-merge.mjs`（沿用 `scripts/lib/gate.mjs` 的 `reportGate` 契约，
注册进 `scripts/gate.mjs` 的 REGISTRY + `hub` suite）：

| # | 断言 |
|---|---|
| ① | fork 后子卡 `memory/MEMORY.md` **存在且与父卡逐字节相同**；`memoryDocFrom` / `memoryDocHash` 已记 |
| ② | ✅ S2 已落：子卡没改过 `MEMORY.md` → 收尾后 `incoming/` **空的**（过滤器生效，连空目录都不留） |
| ③ | ✅ S2 已落：子卡改过 → `incoming/<子卡>/` 有 `MEMORY.md` + `journal.jsonl` + `meta.json`，journal 与子卡原来那份**逐字节相同**，且 meta 里 `memoryDocHashBase`（fork 时那份）/ `memoryDocHashNow`（归档这份）/ `memoryDocChanged` 三件套都对 |
| ④ | ✅ S2 已落：同一单重复合并两次 → `incoming/` 下**只有一份**（幂等） |
| ⑤ | 整合会话跑完 → 子目录进了 `done/`，父卡 `MEMORY.md` 被更新且 **≤ 4096** |
| ⑥ | 整合会话**失败 / 中途死掉**两态（起会话抛错 / 干了一半没搬 `done/`）→ `incoming/` 原文**还在**，下次重跑能完成。（初稿写的「模拟写父卡 `MEMORY.md` 抛错」在模块层造不出来：整合模块自己**不写** `MEMORY.md`，写它的是会话；用例 ⑥⑧ 就是这两态） |
| ⑦ | 攒批门槛：1 份待合并 + 未过 24h → **不起**会话；3 份 → 起 |
| ⑧ | 父卡忙（有 `occupiesSlot` 的任务）→ **不起**会话 |
| ⑨ | 整合任务自己的收尾**不产生**新的待合并（防递归） |
| ⑩ | ✅ S1 已落：`base` fork 出来的新岗位（Fork 1）：`base` 没有 `MEMORY.md` → 子卡也不该有（不制造空文件） |
| ⑪ | S2 补：只差**末行换行 / 尾部空白**也算「改过」→ 必须归档（`trim()` 后比较会把真经验当副本丢掉，且没有红灯） |
| ⑫ | S2 补：**老卡（无 `memoryDocHash`）保守归档** —— 没有指纹 ≠ 没改过；meta 里 `memoryDocHashBase` / `memoryDocChanged` 都是 `null`（判不出就写 `null`，不许写成 `false` 假装确证过） |

> **版本树另有一套断言**：S3a/S3b（§11）的 11 项回归在 `scripts/check-hub-memory-history.mjs`
> （① 写一次就留档 …… ⑪ 三条路由真的接线；**编号以脚本为准**，不在本表重复）。

两条与本文初稿不同的**实现事实**（S2 落地时定下，以代码为准）：

1. **目录名不带 `<ts>`**：幂等键就是 `incoming/<子卡 id>`。带 ts 的话每次收尾多一个目录，
   `incoming/` 只增不减 —— 攒批门槛反而更容易被假副本触发（§3.3 的 `<子卡id>-<ts>` 作废）。
2. **判据比卡上的 `memoryDocHash`，不现读父卡正文**（§3.2 伪码写的是 `childDoc === readMemoryDoc(parentId)`）：
   父卡可能在 fork 之后自己也变了，现读比的是「现在的世界」而不是「这张卡抄来的那一份」——
   父卡一改，所有老实例的抄本都会被当成「改过」重新归档。

---

## 7.1 实现记录（S3c，2026-12-11 落地；§5.4 简化后以代码为准）

整合会话已实施（`server/hub/memory-integration.ts` + `server/index.ts` 接线），回归在
`scripts/check-hub-memory-integration.mjs`（§7 的 ⑤⑥⑦⑧⑨ 在那边展开成 15 条，编号以脚本为准）。
与本文初稿不同的实现事实：

1. **并发判据只有一条：父卡空闲**（`deps.cardBusy`，`occupiesSlot` 口径）。理由与完整推导见
   §5.4「为什么**不需要**认领文件，也**不需要**锁」。曾经的 `.inflight` 认领文件、
   `runtime/jobs/memory-integration.lock`（O_EXCL 锁 + 锁 TTL + 锁龄判活 + 偷残锁 warn）、
   `runtime/jobs/memory-integration-claim.json` 兜底标记**全部删掉了**，连同它们的
   攻击用例 —— 它们守的那件事（同一张卡两个整合）由「单卡恒 1」保证，不会发生。
   于是模块**没有任何需要回收的状态**：崩在 spawn 里也不留半截标记，下一跳重算即可。
   依赖注入面也跟着瘦了：不再有 `taskState`（查某个 taskId 活没活），只有 `now` /
   `cardBusy` / `spawnIntegration` / `log`；job 的可调字段只剩 `minPackages` / `maxAgeHours`
   （认领 TTL 那个旋钮随认领机制一起删）。断言 ⑮ 三面钉住「真的删干净了」。
2. **一次 job 只起一张卡**：候选按「最老一份的 mtime」升序（FIFO），过门槛且父卡空闲的
   **第一张**起完就 `return`；`cardBusy` 抛错按「忙」处理（不抢是安全侧）。断言 ④ 用
   「字母序在前但更**新**」的两张卡钉住「起的是最老那份更老的那张」。
3. **job 默认关闭**：`createMemoryIntegrationJob` 的 `defaultEnabled: false` —— 一次整合 =
   一整个班次的 token（实测单班次 0.3M–5M），默认开着 = 静默烧钱。两个门槛数确实做成了
   `JobField`（`minPackages` 默认 3、`maxAgeHours` 默认 24，页面可调，§9.1 已拍板）；
   手动跑一次走 scheduler 现成的 `runJob`（页面「立即运行」），没有新造入口。
4. **`done/` 的年龄优先认 `meta.json` 的 `integratedAt`**（搬进 done/ 的时刻，由
   `markIncomingIntegrated` 在整合任务搬完后写，任务书 ④ 已带命令），没有才回退
   `deliveredAt`（归档时刻），都认不出就不删（断言 ⑪c）—— 修掉了初版「归档很久后才
   整合的包一进 done/ 就可能被真删、回捞窗口≈0」的已知差异。
5. **`hub_memory` 工具加了 `reason` / `note` 两个可选参数**：整合会话靠它落
   `reason='integration'` 的版本（S3b 的「整合」徽章）。防冒领：
   `reason='integration'` 只认 **`task.parent.sessionId === 'memory-integration'`** 的任务 ——
   不认标题前缀（标题是任务自己起的，任何会话 hub_spawn 都能带一样的前缀；
   `parent.sessionId` 只有平台侧 spawn 能写）。断言 ⑧b 同时钉「冒领标题」反证。
6. **整合任务的 caller 是系统身份**：`sessionId: 'memory-integration'`（常量
   `MEMORY_INTEGRATION_CALLER_SESSION`，没有派活者会话；它同时是第 5 条徽章守卫的认据），
   `queue: true`（门槛已判过空闲，排队只是竞态的兼容）。
7. **防递归不靠约定靠断言**：整合任务的 agent 是父卡自己，而 `finalizeForkCard` 对
   `ephemeral !== true` 当场 `kept('not-ephemeral')`、**不调** `deliverIncomingMemory` ——
   断言 ⑨ 同时钉住「reason 对」和「deliver 没被调」，两少一都红。
8. **`agent/cards.ts` 在整合模块里只能动态 import**：静态 import 会接出环
   `tools → custom-tools → hub-tools → memory-integration → cards → tool-discovery → tools`
   （strip-types 下当场 TDZ 炸，`check-tools` 红）。

> 变异驱动在 `scripts/memint-simplify-mutations.mjs`（可复跑）：删掉攒批门槛判据 /
> 删掉父卡空闲判据 / 把「一次一张」改成「一跳起全部」，三条各自把回归脚本打红。

---

## 8. 与姊妹篇的边界

| | 姊妹篇（收尾 + 删除） | 本文（记忆整合） |
|---|---|---|
| journal | **机械搬进父卡 journal**（幂等键 `(taskId, outcome)`） | 在 `incoming/` 放一份副本当证据 |
| `MEMORY.md` | **送进父卡 `incoming/`**，然后卡照删 | 差分比对 + 整合会话 |
| 卡本身 | 进 `.trash` | 不涉及 |
| 触发 | 任务终态后 + 启动对账 | scheduler job + 攒批门槛 + 父卡空闲 |
| 上线顺序 | **先**（修既有 bug） | S3 整合会话在后；**S1/S2（复制 + 差分过滤）是修漏油，可先上**（见下） |
| 版本树 / 时间树 | 不涉及 | **S3 之后又加了 S3a/S3b**（§11）：它是**整合能力的前置条件**，不是附加功能 —— 见 §11.1 |

**交接点只有一个**：姊妹篇的 `trashCard` 守卫 3 要求「`MEMORY.md` 若存在，必须已送进 `incoming/`」。
本文实现 `archiveIncoming` 之后，那条守卫才真正成立。

**但 S2 的差分过滤把这个交接点拆出了一半**：没改过的抄本**故意不归档**，于是「`incoming/` 里没这份
`MEMORY.md`」不再等于「记忆没去处」。守卫 3 必须跟着开口（`memoryDocState(card).delta === 'unchanged'`
时放行），否则每一张没改过 `MEMORY.md` 的临时卡都删不掉 —— 而那正是过滤器上线后 90% 的那一类
（止了漏油、添了堵）。断言在 `check-hub-memory-merge.mjs` 的 ②b，**两半都钉**：
抄本态可删；改过又没归档的老卡仍被 `memory-doc-undelivered` 拦住（守卫没变松）。

**但上线顺序不是铁的**：本文的 **S1（fork 复制 + 来源指纹）+ S2（收尾时的差分过滤）** 是**修漏油**，
可以、也应该**先于**整合会话上线。理由：没有这两个，`deliverIncomingMemory()` 只要非空就往父卡
`incoming/` 送，于是每张临时卡都塞一份与父卡一模一样的副本，攒够 3 份就触发整合会话 ——
模型被叫起来读三份**自己是作者**的副本。S1/S2 上线后这条漏油就止住了，整合会话（S3）晚点做不影响正确性。

---

## 9. 已拍板（2026-12-09，全部确认）

1. **整合频次**：默认「每 6 小时 + （≥ 3 份 **或** 最老的 > 24h）+ 父卡空闲」。
   **两个门槛数字做成 `scheduler.ts` 的可调字段**（`JobField` 支持 `number` + `min`/`max`/`default`，
   页面能改）—— 这样「该调高还是调低」不是一次性决定，而是**用一阵子看数据再调**，
   不用改代码。默认值保守（偏省 token），跳一次整合的代价只是 `MEMORY.md` 滞后。
2. **`incoming/done/` 保留 7 天**（跟收尾稿的 `.trash` 同参数）。
3. ~~**整合失败重试 2 次**（跟收尾步骤的 `MAX_STEP_RETRIES` 同源），之后只报告不再试。~~
   **已被 §5.0-5 取代，且没有实现**（2026-12-14 对账）：整合失败**不重试**，只写 stderr +
   `JobRunRecord`，靠**下一跳 6h 后**重跑（`incoming/` 原文不动，重跑是幂等的）。
   §5.0-5 里那句「连续 N 次失败给主脑发一条」也没实现 —— 失败对主脑**完全静默**。
   **为什么不补实现**：整合会话不受控（它自己就是一个跑模型的班次），机械重试 2 次
   = 一次坏输入烧 3 个班次，而「原文不动 + 下一跳重试」已经把代价压到「滞后一轮」。
4. **手动入口复用 `scheduler.ts` 的页面**（已有「能看 / 能手动触发 / 能暂停」），不新造。
5. **Fork 1（base → domain）照抄同一套规则**：有 `MEMORY.md` 就复制、没有就不制造空文件。
   今天 `base` 只有 `journal.jsonl`，所以没差别；将来 base 攒了方法论自动生效，不搞两套规则。
6. **A=3（2026-12-11 拍板，能力层变更）** —— 允许整合会话自动演进父卡的 `MEMORY.md`，
   但必须**①留全过程记录 ②可回滚到任意版本 ③Agent 页有「自演进」历史时间树**，三条缺一不可。
   落地见 §11。

> 本篇**晚于**收尾稿上线，且不依赖它（两半可独立交付）。
> 实施计划等收尾稿跑稳后再开，不现在写。

---

## 10. 留给实施者的判断

- `copyMemoryDoc` 放 `agent-cards.ts`（跟 `forkAgent` 一起）还是 `hub/memory.ts` —— 我倾向**前者**，
  它是建卡动作的一部分。
- `archiveIncoming` 放哪 —— 我倾向 `hub/memory.ts`（它操作的是记忆文件），但触发点在姊妹篇的
  `finalizeForkCard` 里，要走 dep 注入（照 `contracts.ts` 的既有做法，**必须是可选 dep**，
  否则 `scripts/check-hub*.mjs` 那一票假 deps 全要改）。
- 整合会话的提示词放哪 —— 建议放 `hub/prompts.ts`（那里已经有各阶段的提示词）。
- `meta.json` 的字段够不够 —— 实施时如果发现整合会话需要更多来历，加字段比改结构便宜。

---

## 11. 记忆版本树与「自演进」视图（用户裁决 A=3，2026-12-11 落地）

> 为什么编号是 11 而不是插在 §5 之后：这一节讲的是 §5 那条能力**上线时被迫补出来的前置件**，
> 时间上晚于 S1/S2/S3，且 §5–§10 的编号已被多处文档与 PR 引用。追加在末尾不改既有编号；
> §7 / §8 / §9 各留了一句指针指过来。

### 11.1 为什么要有它（用户裁决，三条缺一不可）

```
用户裁决：整合会话可以自动演进父卡的 MEMORY.md（这是能力层变更），
但必须：① 留全过程记录 ② 可回滚到任意版本 ③ Agent 页有「自演进」历史时间树
```

三条是**捆绑**的，所以版本树不是「顺手记个备份」，而是这条能力上线的**前置条件**：
没有它，「整合会话改父卡 MEMORY.md」就是一次不可追溯、不可撤销的自动改写。

顺带修掉的既有形状：写 `MEMORY.md` 的地方原来只留一层 `.bak` —— **写第二次，第一版就永远没了**
（`server/memory-history.ts:11` 那句注释就是在说这件事）。

### 11.2 存储与写入顺序（唯一收口 `server/memory-history.ts`）

```
runtime/agents/<卡>/memory/
  MEMORY.md              当前版（原子写：tmp + rename）
  MEMORY.md.bak          最近一版（**只有覆盖写 / 清空会刷新**；回滚不刷新，见下）
  history/
    index.jsonl          一行一版，**只追加**
    <epochms>-<sha8>.md  那一版的逐字节内容
```

| 事实 | 依据 |
|---|---|
| `id = <epochms>-<sha8>`（时间可排序、hash 可校验内容） | `server/memory-history.ts:138` |
| `reason ∈ manual \| fork-copy \| integration \| rollback \| clear` | `server/memory-history.ts:38`（白名单 `REASONS` 同文件，未知值当场抛错） |
| 另记 `by.agent` / `by.taskId`，回滚另记 `rollbackOf` | `server/memory-history.ts:58`（`by`）与 `:60`（`rollbackOf`，只在 `reason='rollback'` 时出现） |
| **顺序铁律：先写内容文件（`O_EXCL` / `'wx'`）→ 再 append index 行（`O_APPEND`）** | `server/memory-history.ts:159` 与 `server/memory-history.ts:164` |

**顺序为什么是这个方向**：反过来的话 index 会引用一个不存在的版本，或者更糟 ——
「内容变了、史没记」。那是**唯一一种没有任何红灯的错误**（同文件 `:20-21` 的注释）。
写入侧还有一条同向的规矩：**先记账再改 `MEMORY.md`**，记账失败时旧正文还在；
代价只是多一版「记了但没生效」，多一版无害、少一版就是丢史（`server/hub/memory.ts:237-239`）。

**四个写入口全部先记账、无例外**（2026-12-14 对账：初稿写的是「三个」，漏了回滚；
且 fork 那条当时是**先落正文再记账**，已在代码侧改成同序）：

- 覆盖写 `writeMemoryDoc`（`server/hub/memory.ts:251` 记账，`:265` 才原子替换正文）；
- 清空 `clearMemoryDoc`（`server/hub/memory.ts:275` 起，`:281` 记的是被清掉的 `old`）；
- **回滚 `rollbackMemoryDoc`**（`server/hub/memory.ts:315` 记账，`:322` 才原子替换正文）—— 初稿漏掉的第四个；
- fork 复制 `agent/cards.ts:592` 落 `reason='fork-copy'`，`note` 里带父卡 id 与父卡版本 id。
  **它现在也先记账**：`history/` 建不出来时 fork 直接抛错，子卡**不留 `MEMORY.md`**
  （改之前能造出「正文已落盘、index 没有这行、`CARD.md` 也没有」的孤儿目录）。
  断言 `scripts/check-hub-memory-history.mjs` 的 ⑬，变异 `fork-order-reverted` 钉住。
  另一种半截态要认识：记账成功后、**落正文那一步**失败（如 `MEMORY.md` 被占成目录，
  写时报 EISDIR）时，会留下「`history/` 里一条 fork-copy 史 + 一份内容文件，但没有
  `MEMORY.md`、没有 `CARD.md`」的孤儿目录 —— 方向比改之前安全（index 指向的内容文件
  确实存在，不悬空），孤儿目录由起手对账报告（不删）。见到这个状态别慌，它是记账
  顺序换来的。

`.bak` 的口径（初稿写成「最近一版」，不够准）：**只有 `writeMemoryDoc` / `clearMemoryDoc` 会刷新它**，
`rollbackMemoryDoc` 不写 `.bak` —— 所以回滚之后 `.bak` 并不等于「最近一版」。
`.bak` 有一个门禁读者，**别删它的写点**：`scripts/check-hub.mjs` 的 :542 / :547 断言
「第一版没有 `.bak`、第二版写完 `.bak` == 上一版正文」。真正的历史在 `history/`；
`.bak` 只留一层兼容旧行为，不为它加新逻辑，但删掉写它的代码会让 check-hub 变红。

顺序的两条都有断言：`server/memory-history.ts` 内部是 ⑫（`index.jsonl` 占成目录 → 抛错、
index 一行都没有、内容文件已成孤儿；外加源码面「两步不许调包」），
`cards.ts` 那条是 ⑬。

路由（三条，`server/index.ts`；函数实现了没接路由只会拿到 404，属于没有红灯的错，故有断言 ⑪）：

| 路由 | 干什么 | 行 |
|---|---|---|
| `GET /api/agents/<id>/memory/history?limit=` | 版本列表（倒序、不含正文） | `server/index.ts:821` |
| `GET /api/agents/<id>/memory/history/<versionId>` | 单版正文（同一条正则的可选段） | `server/index.ts:827` |
| `POST /api/agents/<id>/memory/rollback` | 回滚 = 追加一版 + 原子替换正文 | `server/index.ts:842` |

### 11.3 保留策略（index 保全量，只删最老的内容文件）

```
内容文件上限 500 个 / 合计 1MB，先到先算（server/memory-history.ts:34-35）
超了就删【最老且不是当前版】的那些（:204 显式跳过 keepId：当前版永不删）
index 行一行不少 —— 删了行就真的不知道曾经有过哪些版本
```

被删的版本在 index 里**还在**，列表里 `available:false`（`server/memory-history.ts:233`），
取正文报 `E_VERSION_PRUNED` / 410（`server/memory-history.ts:266`）—— 明说「历史行仍在，取不回正文」，
**绝不返回空 Buffer 冒充「那一版是空的」**。

### 11.4 回滚 = 追加一版，不是改历史

```
reason='rollback' + rollbackOf=<被回滚到的版本 id>（server/hub/memory.ts:315-317）
旧版本一个不消失 —— 回滚本身也成为历史的一部分（:296 的注释就是这条）
```

- `clear` 记的是**被清掉的那份正文**（`server/hub/memory.ts:281` 记的是 `old`），
  所以「回滚到 `clear` 那一版」= 撤销这次清空。记空内容会让回滚变成一次非法写。
- 目标就是当前版**也允许**（幂等追加），返回值里用 `idempotent` 说明这次没真换内容；
  `idempotent` 判的是「当前文件是不是已经等于目标版」，**不是**「目标是不是最后一版」
  —— 清空之后最后一版就是 clear 那版，可文件已经没了，那时回滚是真的在恢复内容
  （`server/hub/memory.ts:312-313` 的注释）。
- 正文替换走 `writeMemoryDocAtomic`（tmp + rename，`server/memory-history.ts:276`），
  放在收口里是因为回滚要用同一套写法：「先清空再写」会在中间留下一个空文件。

### 11.5 整合与版本树的关系

```
整合会话改 MEMORY.md 必须落 reason='integration'
防冒领：只认 task.parent.sessionId === 'memory-integration'（不认标题前缀）
→ S3b 的「整合」徽章就是靠这个 reason 点亮的
```

守卫在 `server/hub-tools.ts:1428`：`bound.parent?.sessionId !== MEMORY_INTEGRATION_CALLER_SESSION`
就抛错。**为什么不认标题前缀**：标题是任务自己起的，任何会话 `hub_spawn` 都能带一样的标题；
`parent.sessionId` 只有平台侧 spawn 能写（常量 `server/hub/memory-integration.ts:71`）。
回归 ⑧b 同时钉「冒领标题」的反证。

### 11.6 前端（`web/src/lib/memory-history.ts` + `MemoryHistoryTree.tsx`）

纯函数层 **零 import**（267 行），node 22 剥类型即可直接 import 对数 —— 这些判定不能靠读 JSX 猜。

| 判定 | 为什么不能反过来 | 行 |
|---|---|---|
| 未知 / 缺失 reason → `未知来源（<原值>）` + `known:false` | 回落成「手动」= 把模型自己写的整合说成有人动过手（假记录） | `web/src/lib/memory-history.ts:57-58` |
| 第一版写「首版」，不编 `0 → N` | 那是把「没有上一版」编成一个不存在的变化 | `web/src/lib/memory-history.ts:76` |
| diff 拿 **parent** 比，不拿相邻行比 | 并发写入时相邻行未必是直系父版；parent 不在本页就说「上一版不在本页」 | `web/src/lib/memory-history.ts:146`、`:154`（`first` / `missing` / `found`） |
| `available:false` 的版本**根本不渲染回滚按钮**，另一支渲染一句 `data-rollback-blocked` 说明（初稿写的「按钮禁用」不对，实现比描述更强：禁用按钮还在，人会以为点一下有反应） | 长得和正常版一样，人就会去点一个必然失败的回滚 | 判定在 `MemoryHistoryTree.tsx:61`（`!available → 'pruned'`）；回滚按钮挂在 `:399` 的 `version.available ?` 上，另一支在 `:439-441` |
| 取正文报 410/404 与 `available:false` 同一种表达 | 绝不能当成「这一版是空的」—— 那会回滚出一个空 `MEMORY.md` | `MemoryHistoryTree.tsx:170-171` |
| 回滚有二次确认，文案写明「回滚会追加一版，旧版本不会消失」 | 否则人会以为回滚会抹掉历史 | `MemoryHistoryTree.tsx:264`、`:405` |

行级 diff **只生成 unified patch 文本**，渲染交给既有的 `DiffPatch` + `parsePatch`
（`web/src/lib/diff.ts`）—— 不造第二个 diff 渲染器，也就不会有第二份行号口径。
「自演进」筛选只算 `integration` / `rollback` 两档，未知 reason 不算自演进。

**这四条判定原先一条门禁都没有**（复审点名：把「未知 reason 回落手动」或「diff 拿相邻行」
改回去，`gate --all` 仍然全绿）。现在由 `scripts/check-web-memory-history.mjs` 钉住，
见 §11.8。

### 11.7 主脑可见面（与 §5.0 同一条原则）

```
版本树属于卡的基本能力：主脑不参与、也不需要知道
对主脑的可见面仍然是两样：MEMORY.md 变了（在 Agent 页可查、可回滚）、任务列表多个班次
不新增工具给主脑「查版本 / 触发回滚」—— 要回滚在 Agent 页点
```

也就是说 §11 这一整套没有给主脑加任何 `hub_*` 工具，实现细节（index 格式、保留策略、
`available` 语义）也不进主脑提示词或 `runtime/mainAgent/CARD.md`。要回滚一版记忆是**人**在
Agent 页做的动作 —— 它是一次能力层改写，本来就该过人。

### 11.8 回归在哪

**两个脚本**（都注册在 `scripts/gate.mjs` 的 REGISTRY，`--all` 会跑到）：

| 脚本 | 钉什么 |
|---|---|
| `scripts/check-hub-memory-history.mjs` | 服务端版本树，14 项 ①–⑭（下表） |
| `scripts/check-web-memory-history.mjs` | 前端纯函数，6 项 ①–⑥：未知 reason 不回落「手动」/ reason 缺失不崩也不猜 / 首版写「首版」不编 `0 → N` / `memoryPredecessor` 按 parent 找不拿相邻行冒充 / `available:false` 不渲染回滚入口（TSX 源码级）/ 前端 reason 白名单 = 服务端 `REASONS` 且纯函数层零 import |

变异驱动：`scripts/memfix-mutations.mjs`（六条，每条命中恰好 1 处锚点）——
`fe-reason-fallback` / `fe-parent-adjacent` / `fe-first-fakediff` / `history-order-swapped` /
`fork-order-reverted` / `queued-busy-removed`，各自把对应的用例打红；S3c 那三条仍在
`scripts/memint-simplify-mutations.mjs`。

`scripts/check-hub-memory-history.mjs`（注册在 `scripts/gate.mjs:87` 的 REGISTRY）
共 14 项断言 ①–⑭：写一次就留档 / 连写三版旧版字节不变 / 回滚逐字节相同 / 回滚不改历史 /
失败写不记账 / fork-copy 留痕 / index 只追加（并发两行都合法）/ 老卡无 `history/` 兼容 /
clear 记被清掉的正文 / 保留策略删最老非当前版而 index 不少（**注入递增 `at`**：
同毫秒时 `byTime` 退回 id 字典序兜底，「哪一版更老」不确定 —— 曾实测 20 跑 9 红）/
三条路由真的接线 / ⑫ 先内容后 index 的顺序保护 / ⑬ fork 也先记账再落正文 /
⑭ 同毫秒 `(at, id)` 排序口径（手写夹具：两版 `at` 相同、append 序与 id 字典序相反 →
列表首行是 id 大的那版、保留策略删 id 小的那版；把 `byTime` 的 tie-break 删掉或反向，
⑭ 必红 —— ⑩ 注入递增 `at` 后，同毫秒路径只有 ⑭ 在测）。
（脚本头部注释是编号清单，**以脚本为准**。）用**真的** `hub/memory.ts` 与 `agent/cards.ts`，不起 HTTP 服务。