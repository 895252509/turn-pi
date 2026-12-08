# worktree 收尸：闸门 / 工具 / 归档（讨论稿）

> 状态：**讨论稿，未拍板**（2026-12-08）。本文只记录分析与备选方案，**没有实施**。
> 起因：2026-12-08 我（模型）用 `bash` 的 `git worktree remove --force` 清掉 4 条开发树，
> 在注册表里留下 3 条「`state=ready` 但目录已不存在」的幽灵条目（K13 原形），
> 且 `wt_511d831f` 里 3 个未提交 docs 差点一起没了。
> 由此引出三层讨论：**运行时闸门**、**给模型的工具**、**与归档的关系**。

---

## 0. 摘要

三层不是竞争关系，是**分工**；今天第三层其实已经存在（`worktree-gc` 定时任务），
缺的是「模型手上的动作」和「走错路时的拦截」。

| 层 | 解决的问题 | 今天 | 本文建议 |
|---|---|---|---|
| ① 运行时闸门 | 模型拿 `bash` 裸删 | 只有两条规则（交棒后、共享依赖安装） | 加一条「worktree 破坏性命令」规则 |
| ② 工具 | 模型**没有**正确的删树动作 | 无任何 worktree 下线工具 | `worktree_status` + `worktree_remove` |
| ③ 归档关系 | 模型没参与时谁收尸 | `worktree-gc`：默认干跑、6h 一轮、14 天宽限 | 讨论是否改成归档触发（A/B/C 三案） |

一句话：**闸门负责"别走错"，工具负责"走对很轻松"，归档/GC 负责"没人管也有人兜"**。
三者必须共用**同一份判定**和**同一个删除出口**，否则就是 K16 / P2c 那种「两份实现必然漂」。

```
                  ┌──────────── 共用：一份判定 + 一个出口 ────────────┐
模型 ──bash──► ①闸门 ──拦下并指向──► ②worktree_remove ──┐             │
                                                        ├─► removeWorktree(id, {rescue}) ─► 注册表 + prune + 审计
用户归档 ─────────────────────────► ③worktree-gc ───────┘
```

---

## 1. 事实基线（实测，带代码坐标）

| 事实 | 位置 |
|---|---|
| 删树唯一正确出口是 `removeWorktree`（当次更新注册表） | `server/worktrees.ts:707` |
| API 入口只做「busy 会话」守卫，然后转调上面 | `server/index.ts:460`（busy 判定在 `:466`） |
| 脏树保护靠 `force !== true`；调用方可随手 `force:true` | `worktrees.ts:739`；反例 `scripts/hub-clean-core.mjs:67` 硬编码 `force:true` |
| 删树**不删分支**、**不 `worktree prune`**、**没有任何审计** | 同上（只有一行 stdout） |
| 一条树只属于一个会话，改绑会被拒绝 | `worktrees.ts:580 bindWorktreeSession`（`:590` 抛错） |
| 未提交改动可以落成一笔（幂等） | `worktrees.ts:621 freezeWorktree` |
| 归档是**可逆的 UI 标记**（写/删一个 marker 文件） | `chat/catalog.ts:250 setSessionArchived` |
| 归档保护（busy / 插话 / 任务未落地 → 409，且**只拦不给一键出路**） | `chat/archive-guard.ts` |
| 已有延迟 GC：归档 + 无占用 + 干净 + 宽限期，默认干跑 | `server/worktree-gc.ts:102`，口径见 `docs/workspace-and-worktree.md` §5.5 |
| 运行时唯一的副作用拦截点 | `server/engine/gates.ts`（`toolCall`，现有两条规则） |
| guideline 必须点名自己的工具 | `scripts/check-tools.mjs:127` |
| 边界事实：**worktree 只是默认工作目录，不是边界** | `docs/roadmap.md:19`（①B-1 才是真边界） |

---

## 2. 第一层 · 运行时闸门

### 2.1 为什么代码门禁不够

`scripts/check-*.mjs`（包括我建议的静态断言）只能保证**代码里不再出现裸删**。
模型运行时手里是 `bash`，`rm -rf` 不经过任何 check。上层任何"约定"都拦不住它。

### 2.2 闸门在哪、长什么样

`server/engine/gates.ts` 的注释自己写着「唯一会**拦截副作用**的地方」。现有两条先例：

1. `hub_ask` 之后关闸（不许边问边干）；
2. worktree 里装共享依赖会写穿主工作区 → `sharedDepsInstallBlock`（`worktrees.ts:432`）。

形态就是 `toolCall(event)` 里对 `toolName === 'bash'` 的命令串做判定，命中返回 `{ block: true, reason }`——
拒绝理由会作为工具结果回到模型，这也是**教它正确路径**的唯一机会。

### 2.3 拟加规则（草案）

| 命中 | 拦截文案（回给模型） |
|---|---|
| `git worktree remove` / `git worktree prune` | 「下线 worktree 用 `worktree_remove`。裸 `git worktree remove` 不更新注册表，会留下幽灵条目（K13）。」 |
| `rm -rf` 且路径命中 `runtime/worktrees/` 或注册表里的 path | 「不要直接删 worktree 目录；用 `worktree_remove({id})`（它会救援未提交改动并更新注册表）。」 |
| `git branch -D pi/…` | 「删分支前先确认已并入 base；`worktree_remove` 会在判定已并入后处理。」 |

### 2.4 诚实的限制

- **可绕过**：`$(printf ...)`、脚本文件、`python -c`、`cd && rm`。这不是安全边界。
- 它的价值是三条：把「顺手删」变成「必须故意」；把模型引到正确工具；绕过时命令本身留在会话历史里（可追责）。
- 因此它必须和 §2.5 的审计 + §4 的对账一起看，**不能宣称"防住了"**。

### 2.5 配套：命令级审计

`runtime/tool-audit.jsonl`（`server/tool-audit.ts`）今天是**工具装配审计**，不记命令。
建议扩成 policy 事件：`{at, kind:'bash-policy', command, verdict:'blocked'|'allowed', rule, sessionId}`。
事后能回答「谁删的、被拦过几次」。

---

## 3. 第二层 · 工具（模型的动作）

工具的参数表、回执形状、判定矩阵与门禁验收都在本节（原 `2026-12-08-worktree-tools-design.md`
已并入本文并删除，避免两份真相）。

### 3.1 `worktree_status`（读，取证）

- 参数：`id?`（缺省 = 我自己这条树；`"all"` = 列出全部）
- 返回每条树：`state` / `dirExists`（注册表与磁盘是否一致）/ `dirty{modified,untracked,ignored,samples}`
  / `merged{local,remote,base,remoteTip}` / `sessions[{busy}]`
  / **`verdict: removable | dirty | busy | unmerged | ghost | unregistered`**
- 用途：动手前取证；也直接回答「这条树能不能删」。

### 3.2 `worktree_remove`（写，唯一删树通道）

| 参数 | 默认 | 说明 |
|---|---|---|
| `id?` | 我自己这条 | 删别人的必须用户显式给 id |
| `dryRun` | `false` | 只报「会删什么 / 会救什么 / 为什么不能删」 |
| `rescue` | `true` | 删前把「已修改 + 未跟踪」拷到 `runtime/rescue/<id>-<ts>/` |
| `forceDirty` | `false` | 唯一能丢数据的开关 |
| `keepBranch` | `false` | 只删树 |
| `remote` | `true` | 连带删远端分支（未并入拒绝；无凭据 → `skipped-needs-credentials`） |

返回 `{ok, status: done|refused|skipped, steps[], reasons[], next[]}`——**拒绝也带下一步**。

### 3.3 服务端不写第二套

```
工具层  server/custom-tools.ts     → 调下面两个
事实层  server/worktree-exit.ts    → inspectWorktreeExit / decideExit（新文件；复用 plan-resources 的已并入判定）
写动作  server/worktrees.ts        → removeWorktree 扩三点：rescue / prune / 审计；busy 守卫内聚进来
```

`check-tools.mjs` 的顺序表要加两个名字；新增 `check-worktree-tools.mjs`（fixture 8 条 + 静态断言）。

---

## 4. 第三层 · 与归档的关系

### 4.1 归档是什么（决定它能扛什么）

- `setSessionArchived` 只写/删一个 marker 文件（`chat/catalog.ts:250`）——**随手可逆的 UI 操作**。
- `archive-guard.ts` 明确：「归档只是 UI 元数据，**不暂停、不取消**任何东西」，命中 busy / 插话 / 任务未落地就 409，
  而且**只拦、不给一键出路**（用户 2026-12 的决定）。
- 立即可见的风险：**把"删除"挂到归档上，等于让侧栏整理变成不可逆的数据动作**；恢复（删 marker）时树已经没了。

### 4.2 但这一层已经存在：`worktree-gc`

`server/worktree-gc.ts` 就是「会话归档之后谁来收尸」的答案，口径很克制：

| 项 | 值 |
|---|---|
| 默认 | **干跑**（`defaultDryRun: true`），6 小时一轮，单次最多 5 个 |
| 宽限期 | 14 天（按 `lastUsedAt` 与 `archivedAt` 较晚者算），可配 |
| 跳过原因 | `in-use`（有打开的 chat）/ `session-active`（未归档会话）/ `no-session` / `grace` / `dirty` / `limit` / `status-error` |
| 目录缺失 | 只标 `removed`，不跑 git、不删分支（`includeMissing` 默认 true） |
| 脏树 | 只报告，不 reset、不 force |
| 不做的 | 不 `worktree prune`、不删分支 |

**结论：你的思路（"归档时顺手收尸"）不是新想法，它已经是"延迟 GC"这个形态了。**
真正要讨论的是：要不要把它从「延迟 + 干跑」改成「归档时触发」。

### 4.3 三个备选（A / B / C）

| 方案 | 做法 | 好处 | 代价 |
|---|---|---|---|
| **A. 归档只登记意图** | 归档时写 `cleanupIntent`，顺手 `freezeWorktree()`（把未提交落成一笔）；删除仍交给 GC / `hub_plan close` | 归档保持"轻"；数据零风险；恢复无忧 | 树不会立刻消失（要等 GC 或手动） |
| **B. 归档即删，留分支 + 留救援包** | 删前 `freeze` → 删目录、**保留分支** → 恢复时检测 cwd 缺失，用 `git worktree add <path> <branch>` 重建 | 磁盘立刻回收，归档仍可逆（提交在分支上） | 要新增"恢复即重建"路径；重建失败会让会话变成"工作区不可用"；与 hub 的 `planId` 归属要定优先级 |
| **C. 归档强制清理** | 树不干净/未并入就不许归档 | — | 用户为了整理侧栏被迫丢东西；与 §4.1 三条既有纪律全冲突。**不推荐** |

### 4.4 零风险的最小版本（可以先做）

归档**什么都不改**，只**把树报出来**：`POST /api/sessions/archive` 的返回里带
`worktree: {id, verdict, reason}`，前端在归档成功的 toast 里加一句
「它还有一条开发树 `wt_xxx`（干净且已并入，可下线）」。

不改行为、不动数据，但把「忘了收尸」这个真问题解决了大半；也是将来 A/B 的天然入口。

### 4.5 归属优先级（必须先定，否则清理跑两遍）

`worktree.planId` 非空 → 归 **hub**（`hub_plan close` 的资源清理，已有「先自证再动手」）；
为空 → 归 **GC / 归档生命周期**。这条规则必须写进代码，不能靠约定。

### 4.6 若走 B，恢复语义要一起定

- 恢复 = `setSessionArchived(id, false)`；此时 cwd 可能不存在 → 需要用**保留下来的分支**重建树；
- 重建失败（分支被删 / 工作区不可用）→ 会话标「工作区不可用」，并给出重建命令，不要静默；
- 救援包（`runtime/rescue/…`）不自动回填，只提示路径（自动回填会覆盖用户后来的改动）。

---

## 5. 三条线必须共用的东西

1. **一份判定**：`decideExit(facts)`（verdict 与拒绝理由只有一处实现）。
2. **一个出口**：`removeWorktree`（注册表当次更新 + 救援 + prune + 审计）。API / 工具 / GC / hub-clean 全走它。
3. **一个审计文件**：`runtime/worktree-audit.jsonl`（`by: 'tool' | 'api' | 'gc' | 'hub'`）。

---

## 6. 已知缺口清单（讨论中确认的）

| # | 缺口 | 影响 | 归属层 |
|---|---|---|---|
| 1 | 模型没有任何 worktree 下线工具 | 只会拼 bash | ② |
| 2 | 裸删不更新注册表 → 幽灵条目（K13） | health 计数虚高、workspace 行残留 | ①② |
| 3 | `removeWorktree` 无审计、不 prune | 事后无法追责、`worktree list` 残留 | ② |
| 4 | `hub-clean-core.mjs:67` 硬编码 `force: true` | API 层永不拒绝脏树，全靠调用方自觉 | ③ |
| 5 | busy 守卫只在 API 层（`index.ts:466`），不在 `removeWorktree` | 其它调用路径可绕过 | ② |
| 6 | GC 只判「干净」，不判「分支是否已并入 base」 | 目录被回收时提交还在分支上（可恢复），但工具/报告不提示 | ③ |
| 7 | GC 结果只在「定时任务」页可见，不告知相关会话 | 用户不知道自己的树被回收了 | ③ |
| 8 | 目录在、注册表没有的「野树」没有任何入口 | 只能人工 `rm -rf`（又是同一个坑） | ② |
| 9 | 归档可逆，但归档与"树的生命终点"没有建立任何联系 | 靠 14 天宽限 + 干跑兜着 | ③ |

---

## 7. 落地顺序（若决定做）

| 步 | 内容 | 依赖 | 验收 |
|---|---|---|---|
| 1 | `server/worktree-exit.ts`（facts + decide，纯函数）+ `removeWorktree` 扩展（rescue / prune / audit / busy 内聚）+ 修 §6-4 | — | 新 `check-worktree-tools` 的纯函数部分 |
| 2 | 两个工具进注册表 + `agent-spec.ts` + `check-tools` 顺序 + 会话注入块一行 | 1 | `check:tools` / `check:agent-card` / 手跑 `worktree_status` |
| 3 | 闸门规则 + 命令级审计 | 2（闸门要指向工具） | 单元断言：命中命令被 block、文案含工具名 |
| 4 | 归档关系（先做 §4.4 最小版；A/B 待拍板） | 1 | 归档 API 回执含 `worktree.verdict` |
| 5 | GC 补「已并入」判定 + 结果告知会话（§6-6/7） | 1 | GC 报告里每条的 verdict 一致 |

---

## 8. 未拍板（本文不预设）

1. 闸门：只在 `bash` 上拦，还是也给 `codemode` 的 `child_process` 拦？（后者要另一套）
2. 工具 `worktree_remove` 的 id 边界：只能删自己绑定的树，还是允许显式任意 id？
3. 工具 `remote` 默认 `true`/`false`；`forceDirty` 这个口子留不留？
4. 归档：A（登记意图）/ B（即删留分支）/ 最小版（只报告）选哪个？
5. GC 的 14 天宽限与 6 小时周期是否调整；要不要把 `dryRun` 默认值改成 false（我倾向不改）。
6. 野树（§6-8）要不要提供 `--adopt` 之类入口，还是永远拒绝、只报给人。

---

## 9. 非目标

- ❌ 不宣称能阻止模型运行时删目录（真边界是 `docs/roadmap.md` ①B-1 的 uid / mount 隔离）。
- ❌ 不改 `hub_plan close` 的清理语义（它是计划语境，继续用同一份资源账）。
- ❌ 不新增 `worktree_create` / `worktree_merge` 工具（建树走 `hub_spawn(intoWorktree)`、合并在 hub 收尾里，避免多套口径）。
- ❌ 不做自动 `git worktree prune` 之外的任何 git 破坏性操作（不 `reset --hard`、不 `branch -D` 未合并分支）。

---

## 10. 后续（另案）

把闸门规则做成「用户在页面上配的策略」已单独开稿：
`docs/superpowers/specs/2026-12-08-tool-policy-gate-design.md`。
与本文的关系：本文 §2 是**平台纪律（硬编码、不可关闭）**，那份是**用户可配的策略层**，
两者共用同一个落点（`server/engine/gates.ts` 的 `toolCall`）。落地顺序见那份的 §6
（先做本文 §2.3 的三条硬规则，验证"拦截文案能否改变模型行为"，再上配置页面）。
