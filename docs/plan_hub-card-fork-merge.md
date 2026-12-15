# 卡（agent card）fork / 合并机制 —— 设计稿（现状 + 指针）

**状态**：**A+B 已落地（卡级搬家 + 有条件删除）**；**C「单卡恒 1 限流语义」、临时卡自动过期回收未做**（见 §7.3）。**这份稿子已经不是细节的真相**。细节看
[`plan_hub-card-teardown.md`](plan_hub-card-teardown.md)
（修订 3，含 D1–D15 与被否掉的选项）与它的实施计划
[`plan_hub-card-teardown.md`](plan_hub-card-teardown.md)（§11 已并入第一步实施计划残留）。
下面 §1–§7 是**历史设计稿**，保留是为了看清「当时为什么这么定」；凡与现状冲突的地方以 §0 为准。

**不包含**：C 部分「单卡恒 1」的限流语义（`maxActive` 那套判定一行未动，见 §7）。
**后续**：「卡忙自动 fork」见 `docs/plan_hub-card-autofork.md`（未实施；它的 §8 编号已顺延到 ㉓ 起）。

---

## 0. 现状（2026-12-11 之后，以代码为准）

| 这件事 | 现在的实现 | 与本文旧稿的差别 |
| --- | --- | --- |
| 合并是什么 | **卡级搬家**：`hub/fork-merge.ts` 的 `moveCardMemory(cardId)` 读子卡自己的 `journal.jsonl`，逐条 append 到父卡 journal，provenance 从 `listTasks` 取 | 旧稿是 `mergeForkCard(task)`：不读 journal，用 `task.result` **当场现造一条**，还吃 `partial` 参数。已删除 |
| 什么时候判 | 任务进入**终态之后**（`transition` 之后调 `reconcileForkCards`） | 旧稿在收尾流水线里判「是不是最后一个任务」——那条 siblings 判定正是泄漏 ② 的成因，已去掉（搬家不 gate 任何东西，D9） |
| 幂等靠什么 | `(taskId, outcome)`（`appendMemoryEntry` 已有的键）→ **重放是 no-op**，所以不需要锁、也不比较收尾时刻 | 旧稿靠卡上的 `mergedAt` 锚点；现在 `mergedAt` 只是「已 finalize 的时刻」这一条信息，不承担幂等 |
| 谁写卡字段 | 只有 `finalizeForkCard(cardId)` 写 `retired` / `mergedInto` / `mergedAt` / `pendingConfigMerge`（D12） | 旧稿由合并顺手写 |
| 卡去哪 | 零差异 → `trashCard()` 进 `runtime/agents/.trash/<id>-<ts>`（保留 7 天）；有配置差异 → 保留 + `pendingConfigMerge` 等 ② 合回 | 旧稿一律「标 retired、目录留着」 |
| 回收站保留期怎么算 | **按目录名里的 `<ts>` 后缀**（进站时刻），下次启动 `drainTrash()` 真删超期的；认不出 `<ts>` 的不删 | 第一版按目录 mtime —— `rename` 不改 mtime，闲置很久的卡一进站就被判超期，7 天缓冲等于 0 |
| 谁删卡、凭什么 | `trashCard()` 四条守卫（非临时卡 / 记忆没搬完 / `MEMORY.md` 没去处 / `mergeDiff` 非空）**逐条有反例断言**（⑯-1…⑯-4） | 守卫只写在实现里、没有反例 = 删掉它两个脚本照样全绿 |
| 没交卷的任务 | 也留占位条目（`memoryStep` 去掉早退 + 取消/收尾失败路径补写，D10） | 旧稿「有交卷内容才写」 |
| `MEMORY.md` | 删卡前先送父卡 `incoming/<子卡>/`（`MEMORY.md` + journal 副本 + `meta.json`），送不到就不删（D15 / D6）；**整合**归姊妹稿 `2026-12-09-card-memory-merge-design.md` | 旧稿没有这一层 |
| 启动兜底 | `startupCardReconcile()`：孤儿卡目录只报告不删、回收站超期的真删、每张临时卡对一次账（上限 20 张，多出来的记 `deferred` 留给下次）；四个依赖全抛也不抛（`index.ts` 是顶层 `await`） | 旧稿的「下一次收尾再试」不存在下一次（泄漏 ③） |

**回归**：`node scripts/check-hub-fork-merge.mjs`（①–⑭⑱：fork 语义 + 卡级搬家）与
`node scripts/check-hub-card-lifecycle.mjs`（⑮⑯⑰⑲⑳㉑㉒ + ⑯-1…⑯-4 / ⑲b：finalize / 回收站 / 守卫反例 / 启动对账 / 结构断言）。
**每条守卫与每条新断言都有变异证据**：删掉它 → 脚本 exit 非 0 且报错指向那一条（`docs/` 的返修记录与 PR #212 描述里逐条列了变异）。
**基线**：设计稿写于 `public/main` @ `9e714a0`；实现在 `65b9644` 之上落地，**§1 的现状已按当前代码重核**——
失效的条目逐条列在 §1.0，别按旧稿的行号去读代码（任务侧已重写成「事件日志 + fold」）。
**关联**：`docs/known-issues.md` 的 **K17 / K18**（这条设计要解决的问题）、`docs/known-issues.md「中枢语义 / 工具 / 状态机」`（任务状态机）、
`docs/known-issues.md「清理 / 取消级联 / 会话归档 / 暂停矩阵 / 主脑工作模式 / playbook」`（派活模板）。

一句话：**能靠 fork 解决的排队就拒绝；不能靠 fork 解决的排队才排队。**
下面第 3 节把这句话拆成两类，那是这份稿子里最容易做错的地方。

---

## 1.0 重核（实现前按当前 base 逐条核过）

| 设计稿 §1 说的现状 | 当前 base（`65b9644`）的实况 | 还成立吗 | 本单怎么处理 |
| --- | --- | --- | --- |
| `occupiesSlot` 在 `task-store.ts:335` = `running \|\| waiting` | 已搬到 `server/hub/task-fold.ts:688`（问 fold）：`exec === 'running' \|\| 欠 answer`；语义等价 | **成立（位置变了）** | 不动；本单的合并判定用 `isTerminal`，不碰占槽口径 |
| 按卡闸门读卡自己的 `maxActive`（`agent-cards.ts:152`） | 已改成 `PER_CARD_CAP = 1`（`spawn.ts:78`），`maxActive` 只剩 `=0 不可激活` 的语义 | **不成立（已实现）** | C 部分不在本单：`PER_CARD_CAP` / `checkSpawnLimits` 一行未改（§7 有 diff 证明） |
| 卡忙报文不给三条出路 | 已给三条路，但第 ① 条写着「fork/merge 生命周期尚未实现」 | 部分成立 | 本单把那条文案改成「实现已落地」，并补 fork/深度/退役的报文 |
| `queue:true` 不存在 | 已存在（`SpawnInput.queue` + `checkSpawnLimits.cardQueue`） | **不成立（已实现）** | 不动 |
| `cancelTask` 在 `task-store.ts:1256`，直接 `transition(...,'cancelled')` | 在 `spawn.ts:1411`；**级联取消不走 `cancelTask`**：`cascade.ts:173` 自己对每个子任务 `transition` | 位置不成立，结构也不成立 | 合并钩子挂**三处**（`closing.memoryStep` / `cancelTask` / `cascade.ts`），靠 `mergedAt` 幂等 |
| `closing.ts:80-100` 的 `memoryStep` 是唯一写记忆的地方 | 它仍是「验收后收尾」的唯一入口；但 `spawn.ts` 在交卷 blocked/failed 时也 append（`:1889`），所以「唯一」不准确 | 部分成立 | done 路径的钩子还是挂在 `memoryStep`（append 之后） |
| `agent-cards.ts` 的 `parseCard` / `serializeCard` 成对 | 成对（`parseCard:138` / `serializeCard:99`），老卡缺键有默认值 | 成立 | 本单加的 8 个字段两处同时加，并让 `normalizeForWrite` 透传（否则页面保存一次就抹掉合并记录） |
| `contracts.ts:44-50` `HubCard` 只有 id/kind/domain/maxActive/tools；`HubDeps.forkCard` 的 `from: 'base'` | 现在 `HubCard` 多了 fork/合并元数据（全部可选，假 deps 不用改），`forkCard.from: string`，另加 `patchCardMeta?` | 不成立（已扩） | 见 §4 ② |
| fork 卡可指定的父卡只有 base（hub 侧写死，`index.ts:1681`） | 仍写死 base | 成立 | 改成透传 `input.from`，并落 `forkOf` / `ephemeral` / `forkTaskId` |
| `agent-cards.ts:384` `forkAgent` 本来就能指定任意父卡 | 成立（`domain/variant → variant`） | 成立 | 在它上面加深度 1 / 退役拦截，HTTP 直调也挡住 |

**结论**：稿子里的「单卡恒 1 / `queue:true` / 卡忙报文」已经落地（C 部分），本单只做 A+B；
**最要紧的失效点是「级联取消不走 `cancelTask`」**——按稿子在 `cancelTask` 一处挂钩子会漏掉级联。

---

## 1 现状（都已核过，可直接引用）

### 1.1 全局上限

`server/hub/task-store.ts` 的 `HUB_LIMITS`：

| 字段 | 行 | 默认值 | 环境变量 |
| --- | --- | --- | --- |
| `maxDepth` | `task-store.ts:222` | 2 | `PI_HUB_MAX_DEPTH` |
| `maxLive` | `task-store.ts:223` | 2 | `PI_HUB_MAX_LIVE` |
| `maxChildren` | `task-store.ts:224` | 5 | `PI_HUB_MAX_CHILDREN` |
| `maxAgents` | `task-store.ts:225` | 50 | `PI_HUB_MAX_AGENTS` |

上限**没有关闭开关**（同段注释：能派活和能无限派活是两件事）。

### 1.2 占槽口径（本设计的基准）

- `task-store.ts:335` `occupiesSlot(status)` = `running || waiting`。
- `closing` / `reported` / `blocked` / `exhausted` / `paused` **都不占槽**。理由写在 `task-store.ts:329-334`：
  `blocked` 占槽会死锁（两个 blocked 就吃光 `maxLive=2`，人还不知道该点哪里）、
  `paused` 冻结就是为了**让出**额度。
- 全局闸门：`server/hub/spawn.ts:81-84`，`live = tasks.filter(occupiesSlot)`，`live.length >= maxLive` → `code: 'live'`；
  错误码由 `spawn.ts:745` 拼成 `E_LIMIT_<CODE大>`，即 **`E_LIMIT_LIVE`**。

### 1.3 按卡上限：**已经有一道闸门，但它不是设计要的那道**

任务卡原文写「没有按卡并发限制，同一张 agent card 可以同时承载 2 个 running 会话，只有 `hub_roster` 展示 active task count」。
**这条与当前代码不符**，下面以代码为准（数字与结论都留了复现命令，见 §6）：

- 按卡闸门确实存在：`spawn.ts:92-96`
  `sameAgent = live.filter(task => task.agent === facts.agent)`；`sameAgent >= cap` → `code: 'agent-busy'`
  （落到报文里是 `E_LIMIT_AGENT-BUSY`，因为 `spawn.ts:745` 是机械拼接）。
- `cap` 来自**卡自己**的 `maxActive`：`server/agent-cards.ts:152`
  `maxActive: asNumber(frontmatter.maxActive, kind === 'orchestrator' ? 3 : 1)`。
  现场 9 张 domain 卡（`runtime/agents/*/CARD.md`）**全都是 `maxActive: 1`**（另有 base / environment 两张是 `0`，不可激活；
  5 个 `runtime/agents/web-*` 目录只有 `memory/`、没有 CARD.md）；
  另外扫过 `runtime/hub/tasks/*.json` 的全部 history，同卡 `running` 区间重叠 **0 例**。
- 名单来源（"只有 `hub_roster` 展示 active task count"这条是对的）：`server/hub-tools.ts:513` 的工具描述，
  数据在 `server/hub/decisions-flow.ts:53` 的 `roster()`（`:56` 用 `isActive` 统计 `active`，**不是** `occupiesSlot`，两处口径不同），
  渲染在 `renderRoster`（`:609-621`）。

**所以缺的不是"再来一道闸门"，而是这道闸门的语义**：

1. 上限是 CARD.md 里一行手写数字，谁把某个岗位写成 `maxActive: 2`，同卡就能有两个 `running` 会话 ——
   上限不在代码里，在每张卡的一行 YAML 里；
2. 报文只说「岗位 X 已有 N 个班次（maxActive=1）」，**不给三条出路**（fork 一张临时卡 / 显式排队 / 换一张已有卡）；
3. `queueing` 的任务跳过这道检查（`spawn.ts:743` 传的 `queueing: Boolean(blockedBy)`，`spawn.ts:94` 判 `!facts.queueing`），
   也就是「工作区锁忙」和「卡忙」在报文里长得一样，模型分不清该 fork 还是该等；
4. `kind: orchestrator` 的卡默认 `maxActive: 3` —— 今天 `spawn` 只收 `domain` / `variant`（`spawn.ts:626-628`），
   所以这只是隐患不是现状，但"默认 3"这件事本身说明上限是配置不是约束；
5. 完全没有 fork / 合并生命周期：**"卡忙就 fork 一张临时卡、干完并回去"这条路不存在**
   （`fork.from` 只能是 `base`，见 §1.5）。

规则 1 因此仍然是新东西：把「隐式可配置的 `maxActive`」收成「**显式、不可放宽的单卡 1**」，并换掉报文。

### 1.4 现状不是"静默排队"，是"当场报错但报不清楚"

任务卡原文说「卡忙静默进 `deferred`，由 pump 补拉」。**这条也不符**：

- spawn 超限是**当场抛错**（`spawn.ts:82` / `spawn.ts:94`），既不建任务也不进 `deferred`。
- `deferred` 只属于**启动自动续跑**：槽满的被打断任务记进 `deferredResumes`（`task-store.ts:1200`），
  由 `retryDeferredResumes()`（`task-store.ts:1220` 起）在腾槽后补拉。它跟"派活时卡忙"是两件事。
- 真正有"排队"语义的只有**工作区写锁**：`queued` 状态（`spawn.ts:802`）+ `pumpSerialWorkspace` / `pumpQueuedSerial`（`spawn.ts:1465`）。

规则 3 的**实质不变**（默认报错，要排队必须显式 `queue: true`）；变的只是理由：
不是"把静默排队改成报错"，而是"现状报错太糊，而且没有 `queue` 这个口子"。

### 1.5 fork 的现状

- `spawn.ts:609`：`if (from !== 'base') throw hubError('E_FORK', '本步只允许从 base fork 新岗位')`。
- 工具 schema 也锁死：`server/hub-tools.ts:123` `from: Type.Optional(Type.Literal('base'))`
  （注意类型层是松的：`spawn.ts:133` 的 `fork.from?: string`，真正拦住的是上面那行运行时判断）。
- 总量闸门：`spawn.ts:610` `countAgents() >= HUB_LIMITS.maxAgents`（50）→ `E_AGENTS`。
- 卡侧已有的 fork 元数据（都在 `parseCard` 里落盘）：`parent`（`agent-cards.ts:147`）、`forkedAt`（`:148`）、`forkOffset`（`:149`）、
  `expiresAt`（`:150`，`variant` 自动 24h）、`status`（`:153`）。
- `forkAgent` 本来就能指定任意父卡（`agent-cards.ts:384`），是 hub 侧把父卡写死成 base：
  `server/index.ts:1681` `forkAgent('base', …)`。`agent-cards.ts:378-383` 已定的口径：
  `base → domain` **永不合并回 base**；`domain` / `variant → variant` 才是"临时工，可合并回父模板"。

### 1.6 委托链为什么不会被单卡 1 挡住（**这条是设计能成立的关键**）

- `server/hub/accept.ts:75-93` `delegateClosingWorker` 派"收尾执行者"，用的是**父任务那张卡**：
  `:80` `agent: input.agent ?? task.agent`。
- 但它 `run` 的时候父任务停在 `closing`（`accept.ts` 问 fold 的 `inClosing()`——欠 `merge` / `cleanup`
  就是收尾中），而 `closing` **不占槽**（§1.2：`occupiesSlot` 只算 `exec='running'` 或欠 `answer`）
  → 按卡计数为 0 → 委托必然放行。

**结论：只要单卡限流的口径仍然是 `occupiesSlot`，委托链就不会被自己挡住。**
反过来说，如果为了"稳妥"把口径改成"卡上有没有活会话"（把 `blocked` / `paused` / `isActive` 都算进去），
收尾委托会当场被掐死 —— 这是本设计能不能落地的分水岭，改实现时第一个要验的就是它。

---

## 2 规则（已定稿，别再改数字）

1. **槽位两级**：全局 `maxLive`（2，不变）+ **单卡 1 个 `occupiesSlot` 任务**（新）。
2. **超了立即失败**：`E_AGENT_BUSY`，**派活那一刻就报错，不排队**。报文给三条路：
   fork 一张临时卡 / `queue: true` 显式排队 / `hub_roster` 换一张已有卡。
3. **默认值反转**：卡忙时**报错**（现状是报错，但报文不给出路，见 §1.4）；要排队必须显式 `queue: true`。
4. **`fork.from` 放宽**：从"只能是 `base`"扩成"可以是任意已有卡 id"。
   fork 出的卡必须带 `forkOf` / `ephemeral: true` / `forkTaskId`，
   且 `description` **必填**写清"为什么 fork、只做哪件事"。
5. **fork 深度限 1**：fork 出来的卡不能再 fork → `E_AGENT_FORK_DEPTH`。
6. **合并回去**：fork 卡的**最后一个任务收尾**（`done` 或 `cancelled` 都算）时，
   - 把它这段时间的 memory 条目 **append** 到父卡，带一条头：
     `来自 <fork 卡>（<taskId>，工作 N 分钟，<终态>）`；
   - 写 `mergedInto` / `mergedAt` / `mergedFrom`；
   - 临时卡标 `retired: true`：**留在 roster 可查**，但派活到它报 `E_AGENT_RETIRED` 并指向父卡；
   - **只 append，不改父卡 `CARD.md`**；
   - **幂等**：`mergedAt` 已存在就跳过；
   - 任务被 cancel 时合并要标 `partial: true`。
7. **存活临时卡上限 ≤ 5**（`maxAgents=50` 是老的、太宽）；超了提示"先合并回去"。

---

## 3 两类排队必须分开（最容易做错的地方）

| 排队来源 | 能否靠 fork 解决 | 处理 |
| --- | --- | --- |
| 卡忙（同一张卡已有活会话） | 能 | **拒绝** `E_AGENT_BUSY` |
| 工作区写锁忙（base 共享目录串行） | 不能，物理约束 | **排队**（现状合理，`queued` + `pumpSerialWorkspace`） |
| 全局 `maxLive` 满 | 能，但要先降别的 | **拒绝** `E_LIMIT_LIVE`（已有） |

一句话：**能靠 fork 解决的排队就拒绝；不能靠 fork 解决的排队才排队。**

判据怎么落地（实现时别凭感觉）：
- 卡忙 = `tasks.filter(occupiesSlot).filter(t => t.agent === card.id).length >= 1`；
- 写锁忙 = 现有 `serialHolder()`（`spawn.ts:372`）非空，判定口径是 `holdsSerialSlot()`（`spawn.ts:319`）；
- 两者**同时成立**时，先报卡忙（`E_AGENT_BUSY`）——因为 fork 是模型能自己做的动作，写锁只能等。

---

## 4 接入点（"留口子"：后续实现按这张表动手）

> 每条都是 `文件 + 位置 + 改什么`。行号是 `9e714a0` 的，改之前先 `grep -n` 重取。

### ① 派活前校验 —— `server/hub/spawn.ts`

| 位置 | 改什么 |
| --- | --- |
| `SpawnFacts`（`:63-72`） | 加 `forkOf?: string`、`forkDepth?: number`、`retiredParent?: string`；`agentMaxActive` 保留但不再参与判定（留给卡自己的 `maxActive: 0 = 不可激活` 语义） |
| `checkSpawnLimits`（`:77-98`） | `:93` 的 `cap = Math.max(1, Math.floor(facts.agentMaxActive \|\| 1))` 换成**常量 1**（新增 `HUB_LIMITS.perCard = 1`）；`:94-95` 的报文换成三条路（fork / `queue: true` / `hub_roster`）；`queueing` 不再跳过这道检查（`queue: true` 只影响全局 `maxLive` 那一档，见 §3） |
| `SpawnDenial`（`:74`） | 联合类型加 `'agent-busy'` 之外的 `'agent-retired'`、`'fork-depth'` |
| 错误码映射（`:745`） | 现在是 `E_LIMIT_${code.toUpperCase()}` 机械拼接（所以今天叫 `E_LIMIT_AGENT-BUSY`）；换成显式表：`live → E_LIMIT_LIVE`、`agent-busy → E_AGENT_BUSY`、`agent-retired → E_AGENT_RETIRED`、`fork-depth → E_AGENT_FORK_DEPTH`，其余保持 `E_LIMIT_*` |
| 校验插入点 | 就是现有调用点 `spawn.ts:737-745`（`runSpawn` 里、`createTask` 之前）。**不需要新的调用点**，加的是 facts 与判定 |
| fork 分支（`:606-619`） | `:609` 的 `from !== 'base'` 改成"任意已有卡 id"（`readCard(from)` 存在即可）；加 fork 链深度判定（父卡 `forkOf != null` → `E_AGENT_FORK_DEPTH`）；`:610` 的 `countAgents() >= maxAgents` 之外再加"存活临时卡 ≤ 5" |
| `retired` 拦截 | 在 `:622` `readCard(input.agent)` 之后：卡 `retired: true` → `E_AGENT_RETIRED`，报文指向 `mergedInto` |
| `SpawnInput`（`:129-149`） | `fork.from` 的类型注释改成"任意已有卡 id"；新增 `queue?: boolean`（与 `allowShared` 分开：`allowShared` 是"无视工作区锁"，`queue` 是"卡忙先排队"，两者不能互相顶替） |

### ② agent card 结构 —— `server/agent-types.ts` + `server/agent-cards.ts` + `server/hub/contracts.ts`

| 位置 | 改什么 |
| --- | --- |
| `agent-types.ts:14-43` `AgentCard` | 加 6 个字段：`forkOf: string \| null`、`ephemeral: boolean`、`forkTaskId: string \| null`、`mergedInto: string \| null`、`mergedAt: string \| null`、`retired: boolean` |
| `agent-cards.ts:128-159` `parseCard` | frontmatter → 卡；6 个字段各加一行 `asString` / `asBool`（缺省 `null` / `false`，老卡不需要迁移） |
| `agent-cards.ts:99-124` `serializeCard` | 卡 → frontmatter；**必须与本表上一行成对改**，漏一处就是"写进去读不回来"（`serializeCard` 是唯一的写出口） |
| `agent-cards.ts:384` `forkAgent` | 入参 `id` 已经不限于 base（hub 侧的 `server/index.ts:1681` 才写死 `'base'`）；改成透传 `input.from`，并在这里落 `forkOf` / `ephemeral: true` / `forkTaskId` |
| `server/hub/contracts.ts:44-50` `HubCard` | hub 逻辑只拿到这个子集；`retired` / `forkOf` 要在 spawn 侧读到，至少补这两个 |
| `server/hub/contracts.ts:57` `HubDeps.forkCard` | `from: 'base'` 放宽成 `string` |
| 别重复造字段 | 已有 `parent`（`:147`）、`forkedAt`（`:148`）、`forkOffset`（`:149`）、`expiresAt`（`:150`）、`status`（`:153`）。`forkOf` 语义上等于 `parent`，但**必须独立落字段**：`parent` 对 `base → domain` 也成立，而 `agent-cards.ts:378-383` 的口径是那种卡**永不合并回 base**；`retired` 也**不要复用 `status`**（`status` 已被 `active` / 线上禁用语义占用），否则两套语义会打架 |

### ③ `hub_roster` —— `server/hub/decisions-flow.ts` + `server/hub-tools.ts`

| 位置 | 改什么 |
| --- | --- |
| `decisions-flow.ts:39-50` `RosterEntry` | 加 `ephemeral` / `forkOf` / `retired` / `mergedAt` |
| `decisions-flow.ts:53` 起 `roster()` | 把上面几个字段从卡里带出来（`:56` 的 `active` 用的是 `isActive`，`task-store.ts:310`；与限流用的 `occupiesSlot`，`task-store.ts:335`，**不是同一个数**，标注时必须说清是哪一个） |
| `decisions-flow.ts:609-621` `renderRoster` | `:616` 的 `在岗 N` 后面加 `· 临时（fork of <父卡>，N 分钟）` / `· 已合并 → <父卡>`；`retired` 卡**不隐藏**（设计要"留在 roster 可查"），排到最后一行并显式标 `retired` |
| `hub-tools.ts:513` | 工具描述里 "active task count" 的措辞要能区分"在跑/在等"（`occupiesSlot`）与"卡上还有几个活任务"（`isActive`）；`hub-tools.ts:492-493` 的 guidelines 补一句"`retired` 卡不能派活，去它的父卡" |

### ④ memory 合并 —— `server/hub/memory.ts`（调用点在 `closing.ts` 与 `spawn.ts`）

| 位置 | 改什么 |
| --- | --- |
| `memory.ts:109-122` `appendMemoryEntry` | **不动**。它已具备两件本设计需要的东西：幂等（同 `taskId` + `outcome` 跳过，`:112`）与 `SECRET_RE` 过滤（`normalizeMemoryEntry`） |
| `memory.ts`（紧跟 `appendMemoryEntry` 之后） | 新增 `mergeForkMemory(...)`：入参 `{ forkAgentId, parentAgentId, taskId, outcome, startedAt, endedAt, partial }`；拼一条头 `来自 <fork 卡>（<taskId>，工作 N 分钟，<终态>）`，**复用 `appendMemoryEntry` 落盘**（`agent` 填父卡 id）；然后 `saveAgent({ mergedInto, mergedAt, mergedFrom, retired: true })`；`mergedAt` 已存在直接返回（幂等锚点）。**只 append，绝不改父卡 `CARD.md` 正文** |
| `closing.ts:80-100` `memoryStep` | `done` 路径的调用点：`appendMemoryEntry` 之后判 `task.agent` 是 `ephemeral` 卡 → `mergeForkMemory`（今天是**唯一**写记忆的地方，`closing.ts:25` 就是它的 import） |
| `spawn.ts:1256` `cancelTask` | `cancelled` 路径的调用点：`:1271` `transition(task.id, 'cancelled', …)` 之后调 `mergeForkMemory(..., { partial: true })`；级联取消（`server/hub/cascade.ts:164`）走的也是这条 transition，注意别重复合并（靠 `mergedAt` 幂等兜） |

### ⑤ `hub-tools.ts` 的 schema —— `fork.from` 与 `queue`

| 位置 | 改什么 |
| --- | --- |
| `hub-tools.ts:123` | `from: Type.Optional(Type.Literal('base'))` → `Type.Optional(Type.String({ description: '任意已有卡 id；默认 base' }))` |
| `hub-tools.ts:126` | `description` 的描述改成**必填语义**："为什么 fork、只做哪一件事"（设计规则 4 要求写清） |
| `hub-tools.ts:117-140`（`hub_spawn` 的 `parameters`） | 新增 `queue: Type.Optional(Type.Boolean({ description: '卡忙时排队而不是报错；默认 false' }))` |
| `hub-tools.ts:825-847`（`spawn.execute` 的 `spawnTask` 入参） | 透传 `queue: params?.queue === true`（照 `:842` 的 `allowShared` 写法）；`spawn.ts` 的 `SpawnInput` 加 `queue?: boolean` |

---

## 5 何时做（判据，这是决定不是建议）

**第一次需要在同一个 plan 里并行两个 `develop` 步时**再做本设计。

在那之前，并行只能靠"**两张已有卡**"：现在的 `maxLive=2` 允许两个班次同时跑，只要它们不是同一张卡
（卡忙撞的是 `maxActive` 那一道，见 §1.3）。这条判据的理由：

- 一卡一活的收益只在"真并行"时兑现；串行 plan 里 fork / 合并只是多一次收尾写盘；
- fork 出来的卡会永久占 roster（`agent-cards.ts` 没有删除出口，只有 `retired`），
  没有真实并行需求就 fork，正是 `hub_roster` guidelines（`hub-tools.ts:49`）说的"fork 太便宜，会长出一堆没人认识的岗位"；
- 合并只 append 记忆、**不改父卡 `CARD.md`**（规则 6），所以它解决的是"经验别丢"，不是"能力别丢"——
  真需要能力分化时仍然要人改父卡。

---

## 6 怎么核这些事实（复现命令）

```bash
# 上限与占槽口径
sed -n '222,225p;329,335p' server/hub/task-store.ts

# 全局闸门 / 按卡闸门 / 错误码拼接
sed -n '81,84p;92,96p;745p' server/hub/spawn.ts

# fork 现状（只允许 base）+ 总量闸门
sed -n '609,610p' server/hub/spawn.ts; sed -n '123p' server/hub-tools.ts

# 卡的 maxActive 默认值
sed -n '152p' server/agent-cards.ts

# 现场所有卡的 maxActive（要在**服务运行的那个根目录**跑，不是 worktree：
# 建出来的卡落在 runtime/agents/ 下且不进 git，worktree 里只有 base/CARD.md 一张）
cd /workspace/turn-pi && grep -n '^maxActive' runtime/agents/*/CARD.md | sort

# 委托链用父任务那张卡、父任务在 closing
sed -n '68p;75,80p' server/hub/accept.ts

# 同卡 running 区间有没有重叠过（应输出 total running-overlaps: 0）
python3 - <<'PY'
import json,glob
from collections import defaultdict
def iv(d):
    out=[];s=None
    for h in d.get('history') or []:
        st=h.get('status'); ts=h.get('at') or h.get('ts') or h.get('time')
        if ts is None: continue
        if st=='running' and s is None: s=ts
        elif st and st!='running' and s is not None: out.append((s,ts)); s=None
    if s is not None: out.append((s,d.get('finishedAt') or 10**15))
    return out
by=defaultdict(list)
for p in glob.glob('runtime/hub/tasks/*.json'):
    d=json.load(open(p))
    for a,b in iv(d):
        if b-a>1000: by[d.get('agent')].append((a,b,d['id']))
n=0
for a,v in by.items():
    v.sort()
    for i in range(len(v)):
        for j in range(i+1,len(v)):
            if v[j][0] < v[i][1]-500 and v[j][1]-v[j][0]>1000: n+=1
print('total running-overlaps:',n)
PY
```

---

## 7 实现对照（A+B 已落地，C 不做）

### 7.1 §4 接入点 → 实际落点

| §4 条目 | 落点 |
| --- | --- |
| fork.from 放宽 + 深度限 1 + 存活临时卡 ≤5 + 退役拦截 | `server/hub/spawn.ts` 的 `spawnTask` fork 分支（`E_FORK` / `E_AGENT_FORK_DEPTH` / `E_AGENT_FORK_LIMIT` / `E_AGENT_RETIRED`、`retiredMessage`） |
| 存活上限 5 | `HUB_LIMITS.maxEphemeral`（`server/hub/task-store.ts`，`PI_HUB_MAX_EPHEMERAL`，默认 5） |
| 卡字段（forkOf / ephemeral / forkTaskId / mergedInto / mergedAt / mergedFrom / mergedPartial / retired） | `server/agent-types.ts`（`AgentCard` + `CardMetaPatch`）、`server/agent-cards.ts` 的 `parseCard` / `serializeCard` **成对**、`normalizeForWrite` 透传、`forkAgent` 落值、`patchCardMeta` 只改元数据的写入口 |
| hub 侧读写的契约 | `server/hub/contracts.ts` 的 `HubCard`（新字段全可选）与 `HubDeps.patchCardMeta?`；`index.ts` 注入真实现 |
| fork 分支不再写死 base | `server/index.ts` 的 `forkCard` 透传 `input.from` |
| 合并（done / cancelled / 级联取消） | ~~`mergeForkCard`~~ → 现在是 `server/hub/fork-merge.ts` 的 `moveCardMemory` / `reconcileForkCards`；调用点见 §0 |
| hub_roster 标注 | `server/hub/decisions-flow.ts` 的 `RosterEntry` / `roster()` / `renderRoster`（`临时（fork of 父卡，N 分钟）` / `retired · 已合并 → 父卡`，retired 不隐藏、排最后） |
| schema / guidelines | `server/hub-tools.ts`：`fork.from` 改 `Type.String`、`description` 必填语义、卡忙三条出路与 roster 的 retired 提示 |

**回归**：`node scripts/check-hub-fork-merge.mjs`（用真 `agent-cards` / `memory` 落盘，
「父卡 `CARD.md` 字节不变」按 md5 核）。当时 12 项，现在 15 项（⑬⑭⑱ 是 teardown 设计稿的号）；
「收尾之后去哪」那批在 `scripts/check-hub-card-lifecycle.mjs`。

### 7.2 两条实现时定死的口径（稿子没写透的地方）

1. **从 base fork 出来的卡不是临时卡**：`forkOf: null` / `ephemeral: false` / `forkTaskId: null`，
   父子关系留在已有的 `parent: base` 里。理由：`base → domain` 是**新建长期岗位**，
   若算临时卡，它第一单收尾就会被 `retired`，而且要把记忆合并进 `base` 这个只读原型——
   与 `agent-cards.ts` 一直以来的口径（base 永不作为合并目标）冲突。
   由此「fork 深度限 1」的判据是 `parent.ephemeral === true || parent.forkOf != null`：
   新岗位还能再分化出一次临时卡，临时卡不能再 fork。
2. **`mergedFrom` 记「触发合并的任务 id」（写在临时卡上）**：父卡**一个字节都不改**（只 append journal），
   所以三个字段只能落在临时卡上；`mergedInto` = 父卡、`mergedAt` = 幂等锚点、
   `mergedFrom` = 哪一单的记忆合过来的（比再抄一遍自己的 id 有用）。
   取消路径另落 `mergedPartial: true`，同一条记忆的 `outcome` 也是 `partial`、头里写 `cancelled · partial`。

### 7.3 不包含（本单明确不做）

- **C 部分：单卡恒 1 的限流语义**。`PER_CARD_CAP = 1` / `checkSpawnLimits` / `agentBusyMessage`
  的判定**一行未改**（本单只改了 `agentBusyMessage` 里「尚未实现」那句话）。理由见 §1.6：
  它会改变派活成功率，而收尾委托（`accept.ts` 的 `delegateClosingWorker`）靠 `closing` 不占槽才不被卡住，
  是独立的风险面，另开一单验。
- **临时卡自动过期回收**：`expiresAt` 早就有（variant 24h），但「到点自动退役 / 自动合并」没有做——
  合并只发生在「最后一个任务收尾」那一刻。
- **配置合并（`mergeDiff` / `mergeApply`）不动**：那是人 review 的「能力」合并，与本单的「经验 append」是两件事。
