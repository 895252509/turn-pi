# 设计：卡忙自动 fork（fork/merge 作为 card 的基本能力）

> 状态：**设计稿，未拍板、未实施**（2026-12-08）。
> 讨论来源：用户 2026-12-08「fork merge 这块作为 card 的基本能力，对外可以不受限制地提供并行能力」。
> **前置**：`docs/hub-card-fork-merge.md`（A+B 已实现，commit `bbb377b`）。本文只讨论「把它变成默认路径」，
> 不改 A+B 已落地的语义。

---

## 0. 结论与范围

**要改的一句话**：`hub_spawn` 撞到「卡忙」不再报错让模型选出路，而是**自动 fork 一张临时卡**。
`PER_CARD_CAP = 1` 从「用户的约束」降级成「实现细节」——就像内存分配，调用方不该关心。

| 在范围内 | 不在范围内 |
|---|---|
| 卡忙 → 自动 fork（含语义边界，§4） | A+B 的 fork/merge 语义本身（已实现，不动） |
| 回收可靠性（**前置条件**，§3） | `PER_CARD_CAP` 改成可配（不改：上限不该是配置） |
| 要退场的报文与 guideline（§5） | 全局并发数 `maxLive` 的调整（另案，§6） |
| 可观测性（§7） | 卡的自动过期回收 / 自动删除（另案） |

**顺序不能反**：先修回收（§3），再放开默认路径（§4），最后调并发数（§6）。
现在就放开 = 把「偶尔漏一张临时卡」放大成「必然耗尽 `maxEphemeral`」。

---

## 1. 现状（代码坐标，实测）

派活要过的闸门（`server/hub/spawn.ts:124 checkSpawnLimits` + fork 分支 `:705-745`）：

| 闸 | 默认 | 位置 | 撞到会怎样 |
|---|---|---|---|
| `depth` | 2 | `spawn.ts:125` | `E_LIMIT_DEPTH` |
| `live`（全局同时跑的班次） | **2**（`PI_HUB_MAX_LIVE`） | `spawn.ts:128` | `E_LIMIT_LIVE` |
| `children`（每会话子任务，排队的也算） | 5 | `spawn.ts:133` | `E_LIMIT_CHILDREN` |
| `sameAgent` < `PER_CARD_CAP` | **1**（硬编码，`spawn.ts:78`） | `spawn.ts:142` | **`E_LIMIT_AGENT-BUSY` + 三条出路** |
| fork 专属 | `description` 必填 / 深度限 1 / `maxEphemeral` 5 / `maxAgents` 50 | `spawn.ts:705-745` | `E_FORK` / `E_AGENT_FORK_DEPTH` / `E_AGENT_FORK_LIMIT` |

**关键事实**：

1. `PER_CARD_CAP` 只数 `occupiesSlot`（= `running || 欠 answer`）的任务，而 **`closing` 不占槽**
   → 同一张卡的两个任务**可以同时在收尾**（这是 §3 泄漏路径 ② 的根）。
2. fork 之所以绕过卡忙，是因为它**新建了一张卡**：`spawn.ts:890` 的 `cardBusy` 按 `task.agent === card.id` 匹配，
   新卡 id 匹配不到 → `sameAgent = 0` → 放行。**全局那道 `maxLive` 一点没绕过去。**
3. 现在 fork 是**模型自己选的**：`hub-tools.ts:53` 的 guideline 要求卡忙时给三条出路
   （fork / `queue:true` / 换一张卡），由模型决定走哪条。
4. 工作区写锁忙是**另一回事**：它排队、不报错，且「fork 也绕不过去」（`spawn.ts:887-889` 的注释）。

---

## 2. 为什么值得改成自动 fork

| 现在的代价 | 自动 fork 之后 |
|---|---|
| 模型要在三条出路里选一个（选错的报文还得再跑一轮） | 平台直接决定，模型不用做这个决策 |
| `E_LIMIT_AGENT-BUSY` + 三条出路的报文、guideline、roster 提示都要维护 | 大部分退场（§5） |
| 「卡」在模型眼里是稀缺资源（一张卡 = 一个串行队列） | 卡回到它该是的东西：**一份人格 / 工具 / 记忆的模板** |

一句话：**模型少做一个决策，就少一个出错点。** 这与仓库既有口径一致
（`agentBusyMessage` 的注释：「别让模型自己猜该等还是该换卡」）——只是把「给三条路让它猜」升级成「不必猜」。

---

## 3. 前置条件（P0）：回收必须可靠

「临时卡」一旦变成每次派活的默认产物，**回收不可靠就从"有点脏"变成"必然耗尽"**：
存活卡吃的是同一个 `maxEphemeral = 5`，漏一张少一张，满了之后 `E_AGENT_FORK_LIMIT`
的报文还在说「先把手头的临时卡合并回去（最后一个任务收尾会自动合并）」——**而它恰恰不会自动合**。

已查出的三条泄漏路径（2026-12-08 复核 `bbb377b` 的实现）：

| # | 路径 | 坐标 | 修法 |
|---|---|---|---|
| ① | 最后一个任务**没有 `result`** 就被验收 → `memoryStep` 早退，合并钩子整行跳过 | `server/hub/closing.ts:85` 的 `if (!task.result) return`；`awaitsAcceptance` 对 `exhausted` 也返回 true（`task-fold.ts:723`），而该函数注释明说「那一轮**可能**已经把稿子交上来了」（`:718`） | 把 `mergeForkCard` 移到早退**之前**（`fork-merge.ts` 本来就处理了「没有交卷结论」：`did` 里写「这个班次没有交卷就收尾了」） |
| ② | 同卡两个任务**并发收尾** → 各自的 `siblings` 判定都看到对方「还没终态」→ **谁都不合** | `fork-merge.ts:82`；根因是 `closing` 不占槽（`spawn.ts:128`） | 判定改成「除我之外**没有非终态任务**，或**只剩比我后到的**」——即比较收尾时刻，最后到的那个负责合；或加一把按卡 id 的锁 |
| ③ | 合并**失败**只打 stderr，文案还写「下一次收尾再试」，但走到这里前提就是「这已是最后一个任务」，**不存在下一次** | `server/hub/closing.ts:104`；`siblings` 这条跳过连日志都没有 | 文案改成实话；加**启动对账补合**（见下） |

**启动对账补合**（三条路径的共同兜底）：挂在现有启动序列里
（`server/index.ts:1796` 的 `recoverInterruptedTasks` → `:1866 autoResumeInterrupted` → `:1877 reconcileTasks` 之后），
扫「`ephemeral && !retired && 没有非终态任务`」的卡，逐个调 `mergeForkCard` 补合，并把结果打一行
（`[hub] 临时卡补合：merged=N skipped=M`）。**放在 `reconcileTasks` 之后**：那时任务状态已经稳定。

**可观测性要求**：泄漏必须是**可见**的，不能只在 roster 里肉眼发现（§7）。

---

## 4. 自动 fork 的语义（本文的核心设计决定）

### 4.1 什么时候自动 fork

| 情形 | 自动 fork 吗 | 理由 |
|---|---|---|
| 指定了 `agent`，该卡忙（`occupiesSlot` 有它的任务） | ✅ | 这就是要解决的场景 |
| 指定了 `agent`，该卡空闲 | ❌ | 正常路径，不建卡 |
| `input.queue === true` | ❌ **绝不** | 调用方**已经显式选择排队**；自动 fork 会把它意图改掉 |
| `input.intoWorktree` 复用开发树 | ❌ **绝不**（见 §4.3） | 会静默丢注册表归属 |
| `stage: 'merge' \| 'cleanup'` | ❌ | 这两阶段**规定在 base 共享目录执行**（`spawn.ts:857`），语义上就不该有新卡 |
| 写锁忙导致的排队（`blockedBy`） | ❌ | 那是物理约束，fork 绕不过去（`spawn.ts:889`） |
| 父卡 `retired` | ❌ | 已 `E_AGENT_RETIRED`，报文指向父卡 |
| 已达 `maxEphemeral` / fork 深度 | ❌ | 照旧报错，但报文要改（§5.3） |

**一句话规则**：**只在「调用方明确指向一张卡、而那张卡正忙、且没有别的显式意图」时自动 fork。**

### 4.2 `description` 从哪来（最容易做错的一处）

现在 `description` **必填**，理由是「没有它，临时卡会变成 roster 里一堆没人认识的岗位（fork 太便宜就会长草）」
（`spawn.ts:706-707`）。自动 fork 没有调用方给的 description，三个选择：

| 方案 | 做法 | 问题 |
|---|---|---|
| a. 模板生成 | `「<父卡 domain> 临时并行：<任务目标前 40 字>」` | roster 能看懂，但**长期看还是长草** |
| b. 不写 description，只记 `forkTaskId` | 靠任务反查来历 | roster 行退化成 id，正是那条注释警告的形态 |
| c. 模板 + **任务目标必填**（`hub_spawn` 的 `goal` 本来就必填） | 用 `goal` 的首句当 description，并标注「（自动 fork）」 | ✅ 推荐 |

**推荐 c**：`goal` 是派活时就必须给的（模型已经在写"要做什么"），拿它当来历**不新增调用方负担**，
而且比模型随手写的 fork description 更贴近真实工作。roster 行形如
`agent-docs-fix（自动 fork of agent-web，「修 xxx 文档的断言」）`。

### 4.3 `intoWorktree` 绝不能自动 fork（实测的坑）

合并冲突的重试路径会**复用原来那棵开发树**（`hub_spawn({intoWorktree, stage:'develop'})`）。
而 `bindWorktreeSession` **拒绝把树改绑到另一个会话**（`server/worktrees.ts:590` 抛错），
`spawn.ts:648` 的调用又只 `.catch()` 打 stderr —— 也就是说：

> 如果自动 fork 让重试用了新卡（新会话），绑定会**静默失败**：任务照跑，但注册表里
> 「这棵树属于谁」丢了，后续收尸 / 对账全部对不上。

所以 `intoWorktree` 必须**沿用原卡**；若原卡忙，就报原来的错（这条路径本来就是"同一个树、同一个会话家族"）。

### 4.4 幂等与命名

- **同一任务重试不能再 fork 一张**：`forkTaskId` 已经落在卡上（`spawn.ts:935`），自动 fork 前先查
  「有没有 `forkTaskId === 本任务 id` 的卡」，有就复用它。
- **命名**：`<父卡 id>-<短 hash>`，人一眼能看出父子；不要自增序号（重启后会重号）。
- **卡不删除**：合并后 `retired: true` 留在 roster（A+B 已定的口径：「退役不隐藏、排最后」）。

### 4.5 继承什么、不继承什么

| 继承 | 不继承 |
|---|---|
| 卡的 `domain` / `tools` / 模型 / `CARD.md` 正文（fork 语义） | 父卡的**任务**（临时卡只干一件事） |
| 父卡记忆的**只读**部分（会话按卡加载 journal） | 父卡的并发额度（`PER_CARD_CAP` 仍按新卡算 = 1） |
| `forkOf` / `ephemeral: true`（合并锚点） | 再 fork 的能力（**深度限 1 正好挡住**，`spawn.ts:728`） |

---

## 5. 要退场 / 要改的东西

| 东西 | 现在 | 之后 |
|---|---|---|
| `agentBusyMessage` + 三条出路（`spawn.ts:99-106`） | 卡忙报文 | **只保留给 `queue:true` 被显式关掉且不能自动 fork 的情形**（§4.1 的 ❌ 行），文案改成「这张卡在收尾中 / 这条路径不能自动 fork，原因 X」 |
| `E_LIMIT_AGENT-BUSY` | 卡忙一律报 | 只在 §4.1 的 ❌ 情形出现 |
| `hub-tools.ts:53` 的 guideline | 教模型选三条出路 | 改成「卡忙会自动 fork 一张临时卡，你不用选；要显式排队加 `queue:true`」 |
| `hub-tools.ts:41` 的 guideline | 「fork 太便宜，会很快长出一堆没人认识的岗位」 | 保留但改指向**自动 fork 的回收**：`description` 由平台按 `goal` 生成，roster 行标「（自动 fork）」 |
| `hub_roster` 的临时卡提示（`hub-tools.ts:568`） | 「不要拿它当长期岗位」 | 补一句「自动 fork 的卡收尾时自动合并，不用你管」 |
| `E_AGENT_FORK_LIMIT` 报文（`spawn.ts:738-742`） | 「先把手头的临时卡合并回去（最后一个任务收尾会自动合并）」 | **必须与 §3 同步改**：这句现在是假的；改成报「有几张卡没有未终态任务却没合并（id 列表），已尝试补合但失败：X」 |

---

## 6. 旋钮与物理约束（放开后靠什么兜）

| 旋钮 | 现在 | 自动 fork 之后 | 兜底 |
|---|---|---|---|
| `PI_HUB_MAX_EPHEMERAL` | 5 | **实际可用可能 < 5**（泄漏只减不增） | §3 修完再谈调高 |
| `PI_HUB_MAX_LIVE` | 2（全局，**fork 绕不过**） | 不变——它才是真并发闸门 | 容器 CPU/内存 |
| `PI_HUB_MAX_CHILDREN` | 5 | 不变 | 主脑的注意力（它要盯得住） |
| `PI_HUB_MAX_DEPTH` | 2 | 不变 | — |
| 工作区写锁 | 串行排队 | 不变（fork 绕不过） | `pumpSerialWorkspace` |

**默认值我建议一个都先不动**：先把「卡忙不再挡路」和「回收可靠」做完，观察一周 roster 与 `maxEphemeral`
的实际水位，再决定要不要调。**没有关闭开关**这条口径保持（`task-store.ts:97-99`：「能派活和能无限派活是两件事」）。

---

## 7. 可观测性（泄漏必须可见）

1. **`hub_roster`**：临时卡行标 `临时（fork of <父卡>，自动，N 分钟）`；**没有未终态任务却没合并**的卡
   额外标 `⚠ 待补合`。
2. **启动对账**：补合一节打一行汇总（`merged=N skipped=M failed=K`），失败的**列出卡 id**。
3. **health**：加 `ephemeral: { live, retired, pendingMerge }` 三个计数——`pendingMerge > 0` 就是 §3 在漏。
4. **审计**：合并成功/失败进 `runtime/tool-audit.jsonl`（它是「装配与异常」的落点，
   `server/tool-audit.ts` 头部注释：只记结果与异常、不记参数——合并记账正合适）。

---

## 8. 门禁

> ⚠️ **编号顺延（2026-12-11）**：下表原本的 ⑬–⑳ 已经被
> [`specs/2026-12-09-fork-merge-teardown-design.md`](superpowers/specs/2026-12-09-fork-merge-teardown-design.md) §5
> 占走（那份先实施，占 ⑬–㉒；落在 `scripts/check-hub-fork-merge.mjs` 与
> `scripts/check-hub-card-lifecycle.mjs` 两个脚本里）。**本文这一套要顺延到 ㉓ 起**再实施。
> 这里只改编号说明，**表内容与判据一个字没动**（顺延是本文下一单的事）。

新增回归项（可加进 `scripts/check-hub-fork-merge.mjs`，它已有 15 项、真 agent-cards/memory 落盘、父卡 md5 钉住；
「收尾之后去哪」那批在 `scripts/check-hub-card-lifecycle.mjs`）：

| # | 断言 |
|---|---|
| ⑬ | 最后一个任务**没有 `result`** 也照样合并 + 退役（§3 路径 ①，红→绿） |
| ⑭ | 同卡两个任务**并发收尾**：恰好合并一次，且父卡 journal 只多一条（§3 路径 ②） |
| ⑮ | 启动对账补合：造一张「无未终态任务却 `!retired`」的卡 → 补合成功；补合失败 → 记 `failed` 且卡仍在 roster |
| ⑯ | 卡忙 → **自动 fork**：新卡 `ephemeral/forkOf` 落值、`description` 来自 `goal`、`forkTaskId` 落值 |
| ⑰ | **不自动 fork** 的四种情形（`queue:true` / `intoWorktree` / `stage:merge\|cleanup` / 写锁排队）各自照旧，且**没有新卡产生** |
| ⑱ | 同一任务重试不再 fork 第二张（复用 `forkTaskId`） |
| ⑲ | `intoWorktree` 自动 fork 会丢注册表归属 → **静态断言**：`spawn.ts` 的自动 fork 分支排除 `input.intoWorktree` |
| ⑳ | `E_AGENT_FORK_LIMIT` 报文不再出现「最后一个任务收尾会自动合并」这句假话（静态断言） |

---

## 9. 拆解（三步，各自可验证）

| 步 | 内容 | 验收 |
|---|---|---|
| 1 | **修回收**：§3 的 ①（一行位置调整）+ ②（收尾时刻比较或按卡锁）+ ③（文案改实话 + 启动对账补合） | 回归 ⑬⑭⑮ 红→绿；父卡 md5 仍不变 |
| 2 | **自动 fork**：§4 的语义（含 §4.3 排除 `intoWorktree`、§4.2 用 `goal` 生成 description、§4.4 幂等） | 回归 ⑯⑰⑱⑲ |
| 3 | **退场与可观测**：§5 的报文/guideline + §7 的 roster/health/审计 | 回归 ⑳ + `check:tools`（guideline 改动）+ `check-hub` 全绿 |

**第 1 步单独就有价值**（现在的三条泄漏与自动 fork 无关，是既有 bug），建议先做、先合。

---

## 10. 未拍板

1. **自动 fork 要不要有开关**？我倾向**不加**（它就是把"给三条路让模型猜"变成"平台决定"；加开关等于把决策还回去）。
   但如果你想要一条退路（例如出问题能立刻回到报错），那就加 `PI_HUB_AUTOFORK=off`。
2. **`description` 用 `goal` 首句（§4.2 方案 c）**是否够？还是要求 `hub_spawn` 增加一个可选的 `why` 字段？
3. **§3 路径 ② 用哪种修法**：比较收尾时刻（轻、无锁、但依赖时钟）还是按卡 id 加锁（稳、多一处状态）？
4. **补合失败怎么办**：只记 stderr + roster 标 `⚠ 待补合`（我倾向这个，不自动删卡），还是要给用户一个手动入口？
5. **`maxEphemeral` 要不要跟着调高**（§6 我建议先不动）。
6. **自动 fork 的卡能不能被 `hub_send` 直接发话**（绕过父卡）？我倾向能（它就是正常会话），但主脑得知道有这张卡——
   `hub_status` 里要不要单列「本次派活自动 fork 出来的卡」？

---

## 11. 非目标

- ❌ 不改 A+B 已落地的 fork/merge 语义（`ephemeral` / `forkOf` / `mergedAt` / `retired` 一个字不动）。
- ❌ 不把 `PER_CARD_CAP` 变成可配置（「上限不该是配置」这条口径保持）。
- ❌ 不做卡的自动删除 / 自动过期回收（`expiresAt` 仍然只是字段）。
- ❌ 不宣称提高了并行度：真并发闸门是 `maxLive`（默认 2），本设计只解决「同一张卡上的排队」。
- ❌ 不动 `maxEphemeral` / `maxLive` 默认值（§6：先观察水位）。
