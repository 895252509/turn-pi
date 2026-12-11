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

这条过滤器决定了这套机制是「偶尔跑一次」还是「每单都跑」—— 没有它，每次派活都会触发一次整合会话。

### 3.3 证据包的结构

```
runtime/agents/<父卡>/incoming/<子卡id>-<ts>/
  MEMORY.md        ← 子卡那份（有差分才放）
  journal.jsonl    ← 子卡这一单的完整条目（判断「该不该保留」的依据）
  meta.json        ← { cardId, taskIds[], outcome, mergedAt, forkOf, memoryDocHash }
```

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
（`occupiesSlot` 的定义见 `task-fold.ts:687`：`running || 欠 answer`。）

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

### 5.4 顺序与认领：一次一份，且要能自证「有人在弄」

5.1 只回答了「什么时候起」，没回答「一次处理几份」和「并发来了怎么办」。三条补上：

```
顺序    incoming/ 下按「最老一份的时间戳」升序（FIFO），最新的留到下一轮
批量    每次 job 只处理 **1 张**（最多 2）—— 整合是压缩，不是打包
全局    整合会话**最多 1 个**（不分父卡）：别跟真实工作抢 maxLive=2
认领    起会话后立刻写 incoming/.inflight（含 taskId）；
        job 见到 .inflight 就跳过；
        它记的 taskId 已是终态 / 压根不存在 → 清掉标记，下次重新排队
```

**为什么要 `.inflight` 这个文件，而不是只看 `occupiesSlot`**：`occupiesSlot`
（`task-fold.ts:687`：`running || 欠 answer`）只数**任务表里已经落表的活任务**，
它看不到两种中间态：

1. **刚 spawn 还没落表**：这一瞬间父卡看起来空闲，下一次 tick 会再起一个整合会话；
2. **会话崩了但状态停在 running**：这一瞬间父卡看起来忙，整合就永久停摆。

`.inflight` 是**会话自己的凭据**（不是从任务表现算的结论），所以两种都能自愈：
前者靠「有标记就跳过」挡住重复起，后者靠「标记里的 taskId 已终态 / 不存在」自动清。

---

## 6. 三条纪律

1. **整合成功才挪走原文**：整合完把子目录移到 `incoming/done/`（保留一段时间，跟 `.trash` 同源），
   **不直接删** —— 模型压缩得太狠时还能回捞。崩了就重跑（`done/` 里的不重复处理）。
2. **整合任务自己不再产生待合并**：写死「它的父卡就是自己」，否则递归。
3. **质量兜底靠 `done/` 保留原文**，不靠「相信模型合得好」。
4. **`done/` 由启动对账清**：新增 `drainIncomingDone()`，与姊妹篇的 `drainTrash()` 并排挂在启动对账上，
   用**同一个 7 天判据**（`TRASH_RETENTION_DAYS`，少一个旋钮）。
   年龄同样只认**记录里的时间**（`meta.json` 的 `deliveredAt` / 目录名里的 `<ts>`），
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
| ⑥ | 整合中途崩（模拟写父卡 `MEMORY.md` 抛错）→ `incoming/` 原文**还在**，下次重跑能完成 |
| ⑦ | 攒批门槛：1 份待合并 + 未过 24h → **不起**会话；3 份 → 起 |
| ⑧ | 父卡忙（有 `occupiesSlot` 的任务）→ **不起**会话 |
| ⑨ | 整合任务自己的收尾**不产生**新的待合并（防递归） |
| ⑩ | ✅ S1 已落：`base` fork 出来的新岗位（Fork 1）：`base` 没有 `MEMORY.md` → 子卡也不该有（不制造空文件） |
| ⑪ | S2 补：只差**末行换行 / 尾部空白**也算「改过」→ 必须归档（`trim()` 后比较会把真经验当副本丢掉，且没有红灯） |
| ⑫ | S2 补：**老卡（无 `memoryDocHash`）保守归档** —— 没有指纹 ≠ 没改过；meta 里 `memoryDocHashBase` / `memoryDocChanged` 都是 `null`（判不出就写 `null`，不许写成 `false` 假装确证过） |

两条与本文初稿不同的**实现事实**（S2 落地时定下，以代码为准）：

1. **目录名不带 `<ts>`**：幂等键就是 `incoming/<子卡 id>`。带 ts 的话每次收尾多一个目录，
   `incoming/` 只增不减 —— 攒批门槛反而更容易被假副本触发（§3.3 的 `<子卡id>-<ts>` 作废）。
2. **判据比卡上的 `memoryDocHash`，不现读父卡正文**（§3.2 伪码写的是 `childDoc === readMemoryDoc(parentId)`）：
   父卡可能在 fork 之后自己也变了，现读比的是「现在的世界」而不是「这张卡抄来的那一份」——
   父卡一改，所有老实例的抄本都会被当成「改过」重新归档。

---

## 7.1 实现记录（S3c，2026-12-11 落地；以代码为准）

整合会话已实施（`server/hub/memory-integration.ts` + `server/index.ts` 接线），回归在
`scripts/check-hub-memory-integration.mjs`（§7 的 ⑤⑥⑦⑧⑨ 在那边展开成 12 条，编号以工单为准）。
与本文初稿不同的实现事实：

1. **job 默认关闭**：`createMemoryIntegrationJob` 的 `defaultEnabled: false` —— 一次整合 =
   一整个班次的 token（实测单班次 0.3M–5M），默认开着 = 静默烧钱。门槛两数确实做成了
   `JobField`（`minPackages` 默认 3、`maxAgeHours` 默认 24，页面可调，§9.1 已拍板）；
   手动跑一次走 scheduler 现成的 `runJob`（页面「立即运行」），没有新造入口。
2. **起会话的三步（两轮返修后，审核 `t-mxirvie6-104a` 实测 p1/p2 + 第 1 次打回后改）**：
   ① 先抢 **O_EXCL 并发锁** `runtime/jobs/memory-integration.lock`（`writeFile(..., {flag:'wx'})`，
   跨进程有效；抢不到 = 有另一跳/另一进程在做，这一跳不起）—— 挡住「并发两跳给同一张卡
   起 2 个」（断言 ⑬）。锁 TTL **独立为分钟级** `INTEGRATION_LOCK_TTL_MS`（10 分钟，不复用
   认领的 12h：崩一次不再静默停摆 12h）；残锁被偷走时**必打 warn**（不静默）；锁内容只带
   `agent/at`（**不带 pid** —— 不判活的字段删掉）；锁龄优先按锁内容 `at`（写入方时钟，
   与读方同域）算、解不出回退 mtime（断言 ⑬c）；
   **抢到锁之后再重判一次「能不能起」**（第 1 次打回必修）：候选卡自己的 `.inflight` 重读 +
   全局 busy 判定合成到唯一判据 `findIntegrationBusy`，锁外那次结论会过期（不对称延迟下
   实测同卡 2 个），断言 ⑬b 用不对称延迟钉住它；
   ② spawn 与认领确认是**两个独立的 try**：spawn 抛错 = 放锁、`incoming/` 原样，下一跳干净重跑
   （断言 ⑥）；spawn 成功但 `.inflight` 写失败 = **立即结束这一跳**、结果带已起的 taskId、
   另写 runtime 兜底标记 `runtime/jobs/memory-integration-claim.json`（下一跳靠它知道
   「有整合在跑却没认领」，断言 ⑫）；
   ③ 认领标记带 **TTL**：`at` 超过 `claimTtlHours`（job 字段，默认 = 间隔 × 2 = 12h）且任务
   非终态 → warn 并按死处理（防一个卡死/长期排队的任务永久停摆全局，断言 ⑭）。
   另：`readInflight` 区分 `ENOENT`（确实没有）与其它读错/坏形状（安全侧：当作有认领，
   不清不起 + warn，断言 ⑤c）。
3. **`done/` 的年龄优先认 `meta.json` 的 `integratedAt`**（搬进 done/ 的时刻，由
   `markIncomingIntegrated` 在整合任务搬完后写，任务书 ④ 已带命令），没有才回退
   `deliveredAt`（归档时刻），都认不出就不删（断言 ⑪c）—— 修掉了初版「归档很久后才
   整合的包一进 done/ 就可能被真删、回捞窗口≈0」的已知差异。
4. **`hub_memory` 工具加了 `reason` / `note` 两个可选参数**：整合会话靠它落
   `reason='integration'` 的版本（S3b 的「整合」徽章）。防冒领（返修后收紧）：
   `reason='integration'` 只认 **`task.parent.sessionId === 'memory-integration'`** 的任务 ——
   不认标题前缀（标题是任务自己起的，任何会话 hub_spawn 都能带一样的前缀，旧版防冒领
   形同虚设；`parent.sessionId` 只有平台侧 spawn 能写）。断言 ⑧b 同时钉「冒领标题」反证。
5. **整合任务的 caller 是系统身份**：`sessionId: 'memory-integration'`（常量
   `MEMORY_INTEGRATION_CALLER_SESSION`，没有派活者会话；它同时是第 4 条徽章守卫的认据），
   `queue: true`（门槛已判过空闲，排队只是竞态的兼容，排上队也算认领）。
6. **防递归不靠约定靠断言**：整合任务的 agent 是父卡自己，而 `finalizeForkCard` 对
   `ephemeral !== true` 当场 `kept('not-ephemeral')`、**不调** `deliverIncomingMemory` ——
   断言 ⑨ 同时钉住「reason 对」和「deliver 没被调」，两少一都红。
7. **`agent/cards.ts` 在整合模块里只能动态 import**：静态 import 会接出环
   `tools → custom-tools → hub-tools → memory-integration → cards → tool-discovery → tools`
   （strip-types 下当场 TDZ 炸，`check-tools` 红）。
8. **`.inflight.tmp` 残留**：初版 tmp 名多拼了一个点（`..inflight.tmp-*`）且从不清理；
   返修后 tmp 名为 `.inflight.tmp-*`，每跳对账时顺手清掉年龄 > TTL 的残留。

返修来源：独立审核 `t-mxirvie6-104a` 在部署前实测复现三条花钱侧缺陷（p1 同跳 2 起、
p2 并发两跳起 2 个、p4c 坏标记照起）+ 一条停摆风险（无 TTL），逐条对应上面的 2/3/4/8。

## 8. 与姊妹篇的边界

| | 姊妹篇（收尾 + 删除） | 本文（记忆整合） |
|---|---|---|
| journal | **机械搬进父卡 journal**（幂等键 `(taskId, outcome)`） | 在 `incoming/` 放一份副本当证据 |
| `MEMORY.md` | **送进父卡 `incoming/`**，然后卡照删 | 差分比对 + 整合会话 |
| 卡本身 | 进 `.trash` | 不涉及 |
| 触发 | 任务终态后 + 启动对账 | scheduler job + 攒批门槛 + 父卡空闲 |
| 上线顺序 | **先**（修既有 bug） | S3 整合会话在后；**S1/S2（复制 + 差分过滤）是修漏油，可先上**（见下） |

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
3. **整合失败重试 2 次**（跟收尾步骤的 `MAX_STEP_RETRIES` 同源），之后只报告不再试。
4. **手动入口复用 `scheduler.ts` 的页面**（已有「能看 / 能手动触发 / 能暂停」），不新造。
5. **Fork 1（base → domain）照抄同一套规则**：有 `MEMORY.md` 就复制、没有就不制造空文件。
   今天 `base` 只有 `journal.jsonl`，所以没差别；将来 base 攒了方法论自动生效，不搞两套规则。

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