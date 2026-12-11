# 临时卡收尾与有条件删除（第一步）实施计划

> 依据：[`../specs/2026-12-09-fork-merge-teardown-design.md`](../specs/2026-12-09-fork-merge-teardown-design.md)（修订 3）
> 姊妹篇：[`../specs/2026-12-09-card-memory-merge-design.md`](../specs/2026-12-09-card-memory-merge-design.md) —— **不在本计划内**，可独立上线。
>
> **状态：任务 0–4 已全部落地**（2026-12-11）。任务 0 单独在 PR #203；
> **任务 1–4 在同一个分支、同一个 PR（标题带 `(A+B)`）** —— 拆开合会在中间态造成真实故障：
> 任务 2 之后 `moveCardMemory` 不再写 `retired`（D12），而 `finalizeForkCard` 在任务 3，
> 单独上线 = 临时卡永不退役 = `maxEphemeral` 的槽被占满 = 第 6 张临时卡直接 `E_AGENT_FORK_LIMIT`。
> 下面各节的「断言」一栏是当时的验收口径，实际落在哪两个脚本见任务 4。

---

## 相对设计稿的一处偏差（先说清）

设计稿的搬家范围（B 缩小版）里写了「`hub/fork-merge.ts` 也进 `server/agent/`」，
**实施时改为不搬**：它 import `./contracts.js`、`./memory.js`、`./task-store.js` —— 全是 hub 运行层。
搬过去会让 `server/agent/`（定义层）**反向依赖** `server/hub/`（运行层），层级就脏了。

所以搬家的边界是：**只搬定义层那几个文件**，`fork-merge.ts` 留在 `server/hub/`。
新增的两个原语（`moveCardMemory` / `finalizeForkCard`）也留在 `server/hub/fork-merge.ts`；
`trashCard` / `scanOrphanCardDirs` 是卡目录操作，放 `server/agent/cards.ts`。

---

## 任务 0：搬家 —— ✅ 已完成（PR #203 / merge `fce3da8`）

**这一节原来的清单是错的**：它列了 6 个待搬文件，实际只搬过 3 个，另外 3 个从来没存在过。
以磁盘为准（`find server -name '*agent*.ts'` 只剩 `agent-assembly.ts` / `agent-defaults.ts` / `agents.ts`，
它们不是卡定义层）：

```
server/agent-types.ts  → server/agent/types.ts     ✅ 已搬（#203）
server/agent-cards.ts  → server/agent/cards.ts     ✅ 已搬（#203）
server/agent-spec.ts   → server/agent/spec.ts      ✅ 已搬（#203）

server/agent-cards-schema.ts    —— 从不存在，不要造
server/agent-prompts.ts         —— 从不存在，不要造
server/agent-template-loader.ts —— 从不存在，不要造
```

- `server/agent/` 下就这三个文件；**没有** `schema.ts` / `prompts.ts` / `template-loader.ts`，
  也不要加 `server/agent/index.ts` 桶文件（YAGNI；现有代码都是按文件 import 的）。
- 引用面很小（实测）：`agent-types` 7 个文件、`agent-spec` 6 个、`agent-cards` 2 个。
- 已做的改动就是「只改 import 路径 + 文件内的相对路径」（`./agent-cards.js` → `./cards.js` 等），
  没动任何逻辑、任何导出名；闸门脚本里按路径读源文件的那几个（`check-agent-card-templates.mjs`、
  `check-agent-spec.mjs`）已同步改路径。

**验证（当时过的）**：`npx tsc --noEmit` + `npm run check` 全绿。
**回滚**：`git revert -m 1 fce3da8`（合并 commit）。
**后续任务不要再碰这一节**：任务 1–4 都在 `server/hub/` 与 `scripts/` 里改，卡定义层只读。

---

## 任务 1：写入点补齐（D10） —— ✅ 已完成（A）

目标：**任何终态都有 journal 条目**。今天是「有 `task.result` 才写」（`closing.ts:85`），
而「没 result 的终态」正是最该记的（为什么没做成）。

| 位置 | 现状 | 改成 |
|---|---|---|
| `closing.ts:85` | `if (!task.result) return` | 去掉早退；无 result 时写占位条目（`did: '任务未交卷，原因见任务记录'`） |
| `closing.ts:100` | 注释「有交卷内容才写，否则写条噪音」 | 改掉（那句描述是虚的） |
| `closing.ts:104` | 「下一次收尾再试」 | 改成「下一次对账会补」（配合任务 3 的 `reconcileForkCards`） |
| `spawn.ts:1934` | 只给 `blocked`/`failed` 写 | 补 `exhausted`/`paused`/`cancelled`（`:1426`） |
| `cascade.ts:180` | 同上 | 同步 |

- 幂等键 `(taskId, outcome)` 已经能区分不同 outcome（`memory.ts:106` 的注释明说）→ 多条共存是对的。
- `appendMemoryEntry` 按条 try/catch：`SECRET_RE` 命中的那条跳过并报告，**不静默吞**。

**断言**：⑬（取消的卡 → 父卡 journal 有 `outcome=cancelled` 条目）、⑭（blocked 无 result → 有占位条目）。

---

## 任务 2：`moveCardMemory(cardId)`（卡级搬家） —— ✅ 已完成（A）

替换 `mergeForkCard(task)`（`hub/fork-merge.ts:54`，**退休**）。

```
moveCardMemory(cardId)
  card = readCard(cardId)；不是 forkOf → 返回
  entries = readMemoryEntries(cardId)                    // memory.ts:125
  for entry of entries:
      facts = 从 listTasks 按 entry.taskId 取（outcome → partial、activeMs）
      appendMemoryEntry({ ...entry, agent: parentId, did: 头 + entry.did })
```

- **不 gate 任何东西**（这是 D9 的全部要点）。
- 幂等键按目标 journal 作用域去重（`memory.ts:110-112`）→ **重放是 no-op**，不需要锁。
- 按条 try/catch，单条失败不阻断其它条，但整卡标记「没搬完」。
- 找不到 taskId 对应任务的条目**照搬**，只记日志。
- 调用点：`closing.ts:99`（收尾里，去掉 `task.agent` 依赖）+ 任务 3 的对账。

**断言**：⑮（同一卡调两次 → 父卡 journal 无重复条目）、⑳（多任务卡 T1 blocked + T3 done → 两条都到父卡）。

---

## 任务 3：`finalizeForkCard` + 回收站 + 启动对账 —— ✅ 已完成（B）

### 3.1 `server/agent/cards.ts` 新增

```
trashCard(id)                 守卫四条：ephemeral === true / 记忆已搬完 /
                              MEMORY.md 若存在必须已送进 incoming / 路径落在 AGENTS_DIR 内
                              实现 = 把整个卡目录 move 到 AGENTS_DIR/.trash/<id>-<ts>
drainTrash(maxAgeDays = 7)    启动时调；超过 7 天的才真删，其余留着
scanOrphanCardDirs()          有目录没 CARD.md → 只返回列表，不删（D8）
```

`.trash` 目录要在 `.gitignore` 里加一条。

### 3.2 `server/hub/fork-merge.ts` 新增

```
finalizeForkCard(cardId)
  1. 不是临时卡 → 返回
  2. 还有非终态任务 → 返回 { reason:'siblings' }
  3. changes = configChanges(cardId)
       抛错 / dep 未注入 / 结构断言不过 → **一律保留**（只有确证零差异才删）
  4. 零差异 → trashCard；有差异 → patchCardMeta(retired:true, pendingConfigMerge:changes)

reconcileForkCards(cardId) = moveCardMemory(cardId) →（无非终态任务时）finalizeForkCard(cardId)
```

- `mergeForkCard` 里那行 `patchCardMeta(retired:true)`（`fork-merge.ts:109`）**移到 finalize**（D12）。
- 启动对账挂在 `index.ts:1877`（`autoResumeInterrupted`）之后：
  `scanOrphanCardDirs()` 报告 + 对每张 `ephemeral` 卡跑 `reconcileForkCards` + `drainTrash()`。

### 3.3 调用点改造

| 位置 | 现在 | 改成 |
|---|---|---|
| `closing.ts:99` | `mergeForkCard({task, result})` | `moveCardMemory(task.agent)` |
| `closing.ts:609` / `:653`（其它终态出口） | 不合并 | 补 `moveCardMemory` |
| `spawn.ts:1426`（取消） | 不合并 | 补 `moveCardMemory` |

### 3.4 UI

- `web/src/components/AgentsView.tsx:660` 卡片行加标记：`已合并`（retired 且无待合）/
  `⚠ N 项可合回`（`pendingConfigMerge.length > 0`）。
- `spawn.ts:112` 的 `retiredMessage` 文案按会话类型分叉（班次 / 普通会话）。
- 「合并回」按钮（`:747`）保留，语义改成「② 充分性工具」，文案跟着改。

### 3.5 清孤儿

启动扫描会报出这类目录（有东西、没 `CARD.md`，`readCards` 扫不到）。落地当时是这 5 个：
`runtime/agents/web-05601e98`、`web-8af7109f`、`web-af57952f`、`web-d17d19a6`、`web-f792612a`。
**数量会变**：审核时（2026-12-11 11:29）扫到的是 **6 个**，多出来的 `web-7ff50fe7` mtime 是当天 11:08
—— 说明「全是 11-23 旧机制遗留」不成立，取消路径给已消失的卡目录补 journal 条目就会新造一个。
以启动那行 `[hub] 孤儿卡目录 …：N 个` 的实测为准；**手工确认后删**（它们是磁盘孤儿，不是卡）。

**断言**（落地后实际占的号，返修补的那批在括号里）：
⑯（零差异 → 进回收站、`listAgents` 不再含它、父卡 `CARD.md` md5 不变；**⑯-1…⑯-4 四条守卫逐条反例**）、
⑰（有差异 → 保留 + `pendingConfigMerge` + `mergedInto` / `mergedAt`；② 仍能合；合完后下次对账 finalize）、
⑱（单条抛错 → 其它条照搬、整卡不删；**没搬完时不许 finalize、回收站零调用**）、
⑲（孤儿被报告不被删；**⑲b 默认上限 20 + 依赖全抛也不抛**）、
⑮（siblings 闸 + 崩溃窗口「不标 retired」）、⑳（blocked 那条也搬）、
㉑（结构断言：CARD frontmatter 字段集 == `mergeDiff` 字段集 ∪ 生命周期字段）、
㉒（`MEMORY.md` 先送 `incoming/` 再删；送不到就不删）。

---

## 任务 4：② 的定位落地 + 闸门脚本 —— ✅ 已完成（B）

### 4.1 注释与文案（三处过期）

| 位置 | 现状 | 改成 |
|---|---|---|
| `agent-cards.ts:532`（搬家后 `agent/cards.ts`） | 「岗位记忆还没有存储，别假装能合」 | 改掉 —— `hub/memory.ts` 就是存储 |
| `memory.ts:233` | 「别人只能通过 roster 看摘要」 | 改掉 —— `readMemoryBrief` 只有 `hub-tools.ts:1414` 一个调用点，roster 压根不读记忆 |
| `agent-types.ts:52/56/59` | `forkOf`/`mergedInto`/`retired` 三处注释 | 按新语义改 |

### 4.2 文档联动（设计稿 §7 全表）

`docs/hub-card-fork-merge.md` §3 修法列（`mergeForkCard` → `moveCardMemory`）+ §8 编号顺延；
`docs/hub-card-autofork.md` §3 修法列 + **§8 的 ⑬–⑳ 顺延到 ㉒ 起**（两份文档都要写明）+ §11 两条非目标；
`docs/agent-templates.md`、`docs/agent-spec.md` 写清 ② 是充分性工具、只对 `variant` 可达。

### 4.3 闸门

- 新脚本 `scripts/check-hub-card-lifecycle.mjs`：实际承载 **⑮⑯⑰⑲⑳㉑㉒**
  （⑬⑭⑱ 留在 `check-hub-fork-merge.mjs`，那边管「搬记忆」、这边管「删不删」）。
- 沿用 `scripts/lib/gate.mjs` 的 `reportGate` 契约（显式 `status` + `exitCode`）。
- 注册进 `scripts/gate.mjs` 的 REGISTRY（+ `package.json` 的 `check:hub-card-lifecycle`）。
- `check-hub-fork-merge.mjs` 里凡是断言 `mergeForkCard` 的条目，跟着改。

---

## 验收

```bash
npm run typecheck                              # web 的 tsc（server 没有 tsconfig）
node scripts/check-server-undefined.mjs        # server 侧的 TS2304/2552 入口
node scripts/check-hub-fork-merge.mjs          # ①–⑭⑱：fork 语义 + 卡级搬家（15 项）
node scripts/check-hub-card-lifecycle.mjs      # ⑮⑯⑰⑲⑳㉑㉒：finalize / 回收站 / 孤儿 / 结构断言（7 项）
env -u PI_TOOLS -u PI_MODEL -u PI_PROVIDER -u PI_RUNTIME_DIR node scripts/gate.mjs --all --json   # 全套闸门，failed 必须为空
node scripts/check-markdown.mjs && node scripts/check-docs-index.mjs                             # 文档 5 项
git status --short                             # 干净
```

**实际落地时的两处偏差**（与上面的原计划比）：
1. 断言分布：⑬⑭⑱ 在 `check-hub-fork-merge.mjs`，⑮⑯⑰⑲⑳㉑㉒ 在 `check-hub-card-lifecycle.mjs`；
2. 那 5 个孤儿目录（`runtime/agents/web-*`）本轮**只报不删** —— 它们是线上运行目录，
   物理清理由合并阶段先备份再进回收站（D8 的口径本来就是「只报告」）。

**手工验一遍**（最重要的一条）：派一张临时卡 → 跑完 → 看父卡 journal 多了条目 →
看临时卡进了 `runtime/agents/.trash/` → 重启 → 回收站里的旧卡被真删、孤儿目录被报告。

**回滚**：任务 0 已在 `fce3da8` 落地（要回滚是 `git revert -m 1 fce3da8`）；任务 1–4 各一个 commit。

---

## 已知残留（不在本计划内）

- **泄漏 ④**：`blocked`/`exhausted`/`paused` 的 `outcome` 恒为 `null` → 永远非终态 →
  该卡永不 finalize，且**永久占一个 `maxEphemeral` 槽**（`spawn.ts:736` 数
  `ephemeral && retired !== true`）。本轮只做到「记忆能搬」，槽位占用不处理。
- **`mergeApply` 的「人确认」只在 UI 层**：`mergeApply` 自己不看 `parentApproves`。
  本轮不改（它不是自动路径）。
- **`MEMORY.md` 的整合**：本计划只做到「送进 `incoming/`」，整合会话归姊妹篇。