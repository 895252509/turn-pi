# hub-clean：一条幂等的清理命令

P2b 把 cleanup 从「派一个 AI 班次」换成「一条命令 + 一组不变量」；P4 起
`hub_plan close` **自己承担清理**（资源账是关闭的前置条件，见下文「close 承担清理」）。

背景：清理动作本来是确定性的（删 worktree、删已合并分支、跑 check），但曾经 5 次
cleanup 班次合计烧掉约 760k token。现在这些动作由 `hub_plan close`（首选）或两条脚本承担，
AI 班次只在 `check-hub-clean` 报出违反项时介入。

```
node scripts/hub-clean.mjs       --workspace turn-pi --plan p-xxxx [--dry-run] [--yes]
node scripts/hub-clean.mjs       --workspace turn-pi [--dry-run] [--yes]   # 工作区模式：无主会话归档
node scripts/check-hub-clean.mjs --workspace turn-pi --plan p-xxxx [--no-network] [--ignore-task t-xxx]
node scripts/check-hub-clean.mjs --workspace turn-pi [--strict]   # 工作区体检（不带 --plan）
node scripts/check-hub-clean.mjs --selftest
```

## 三种模式的分工

| 模式 | 命令 | 管什么 | 不管什么 |
| --- | --- | --- | --- |
| 计划模式 | `hub-clean --workspace <id> --plan <p-xxxx>` | 该计划名下的 worktree / 本地分支 / 远端分支 / 会话 | 无主（`planId` 为空）的历史账 |
| 工作区模式 | `hub-clean --workspace <id>`（不带 `--plan`） | 该 workspace 下**无主**（`planId` 为空）的 `cancelled/failed` 任务会话归档 | 任何树与分支（那是各自计划或人的事）、计划名下的账 |
| 工作区体检 `--strict` | `check-hub-clean --workspace <id> --strict` | 把「无主未归档会话」当违反（exit 1），即工作区模式能收口的那部分 | 归属漂移（仍是警告）、计划名下的会话（仍是警告） |

一句话：**计划名下的账归 plan 模式，无主历史账归 workspace 模式**。
两条路径不重叠：`planId` 非空的 `cancelled/failed` 任务在工作区模式下会被点名跳过
（说明里写明「归 `--plan` 模式」），工作区模式下也不会删任何树 / 分支。

工作区模式认「本 workspace」的规则：任务的 `workspaceId` 等于 `--workspace`，或为 `null`
（`workspaceId` 字段后加，旧任务没有它，但都在 turn-pi 里跑）；明确是别的 workspace 的无主任务
会被跳过并在说明里点名。工作区模式**不查 git、不调 API、不读令牌**。

## close 承担清理（P4，首选路径）

cleanup 不是「一步任务」，而是**关闭的前置条件**：`hub_plan close` 会先派生该计划名下的资源账，
能删的删掉；删不掉 / 判不了的**拒绝关闭**（`E_PLAN_RESOURCES`，逐条列树 / 分支、tip 与原因）。

```
hub_plan close plan=p-xxxx outcome=done reason=...            # 派生资源账 → 能删的删掉 → 关闭
hub_plan close plan=p-xxxx outcome=done reason=... dryRun=true # 只报账：会删 / 会跳过 / 为什么跳过
hub_plan close plan=p-xxxx outcome=done reason=... resourcesWaived={reason:"树留给下一个计划"}  # 决定不清
```

- 资源账从 `runtime/worktrees.json` + `runtime/hub/tasks/*.jsonl`（事件日志，经 `task-fold.ts` 读数）**现算**（三条归属路径），
  不落第二份注册表；每棵树带 `tip` / `merged`（`git merge-base --is-ancestor`）/ `dirty`。
- 清理动作与 `hub-clean --plan` **同一份实现**（`server/hub/plan-resources.ts`）：
  worktree → 本地分支 → 远端分支 → 会话归档；远端只认 `git ls-remote` 的现查结果。
- 输出落一条 `cleanup` 判断（`judgments.jsonl`，`ledger = { baseHead, removed, skipped, blocked }`）：
  它是「关那一刻做了什么」的事实，读时投影成 `close.cleanup`；不落进度快照（进度随时重算）。
- 三种 outcome（`done` / `blocked` / `cancelled`）一视同仁：放弃也要收摊。
- cleanup 步在资源已空时按事实自动 `skipped`（系统记一条 `by=system` 的 waived 判断），
  **不需要人下判断**；资源非空就走 `E_PLAN_RESOURCES`。
- 远端缺凭据时落 `blocked[].needs-credentials`（不失败半截），close 仍被拒；先 `cred_use`（或跑下面的脚本）再 close。

### 已取消 / 失败任务的产物：按放弃处理

`cancelled` / `failed` 任务的产物视为**已被放弃**：它们名下的 worktree 与本地 / 远端分支
**一律 remove，哪怕未并入 base**；reason 必须写清「任务已取消/失败，产物按放弃处理；tip=<sha>」。
`running` / `reported` / `queued` 等活任务名下未并入的分支照旧 `skip(unmerged)` —— 那些是真不能动。

**为什么不能只看「有没有并入 base」**：

- 「未并入 base」原本被当作「可能还有用」的证据。但对一个已取消的任务，这个推断不成立 ——
  取消本身就是「不要了」的信号。
- 原来的规则把两件事混在一起了：① 内容是否已在 base；② 这份产物还有没有人要。
  ② 由任务状态回答，不该再让人去猜。

放弃口径**不改其他护栏**：脏树仍 `skip(dirty-worktree)`、base 判不出仍 `skip(unknown-base)`、
merge-base 判不出（null）仍 skip；动手前的「已并入」复核（`confirmMerged`）对放弃口径豁免 ——
它们本来就不在 base 里，复核只会让这条口径空转。

远端分支同口径：有凭据且 ls-remote 判明未并入 → 照删；没凭据 → 仍
`skip(skipped-needs-credentials)`，但 reason 会写明待删的分支与 tip（远端 tip 查不到就写本地 tip），
不留给人猜。

**范围限制**：这条口径只对「能归属到任务」的树生效 —— 两条反查路径是
「树 `taskId` → 任务状态」与「任务 `worktreeId` → 树」，**都查不到就仍
`skip(unmerged)`**（conservative，不当作放弃）。所以 L1 事故那种「既无
`planId` 也无 `taskId`」的树（如 `wt_59e5efda`）**不会**被这条口径自动收 ——
别以为那两次事故留下的树现在会自动清掉；它们还是要靠 `--strict` 体检点名后人工处置。

**风险与找回（唯一的不可逆风险）**：这条口径唯一的新风险是
**任务被误取消**（cancel 点错 / 误判失败）→ 未并入 base 的产物被删，
删完不可逆。找回办法：`tip` 落在三处 —— `close.cleanup.removed[].tip`、
`E_PLAN_RESOURCES` 报文、reason 文本（`tip=<sha>`）。删 ref 不删对象，所以
`git branch <branch> <tip>` 还救得回来（`git gc --prune=now` 之后才真没）；
远端已 `push --delete` 的，要在服务端对象库还在时 `git fetch origin <tip>`
拿回对象再重新 push。

实现：`server/hub/plan-resources.ts` 的 `planCleanup()`（文案常量 `ABANDONED_REASON_LABEL`）；
断言在 `scripts/check-hub-clean.mjs --selftest` 的「决策 a–f」（a–d 同上；e/f 守
「查不到归属 → 保守 skip」这条安全边界）。`--selftest` 的 `ok()` 收集失败而不是遇错即停，
一条变异能暴露**全部**红点；变异实测（跑完全部 40 项再统一 exit 1）：
`abandonedOf` 的 null 兑底改成 `'cancelled'` → e/f 红；活任务也当放弃 → done / 决策 c /
远端 unmerged 三条红；删掉「查不到 → skip」守卫 → 五条红。

## 手工清理（close 报 E_PLAN_RESOURCES 时）

1. `node scripts/hub-clean.mjs --workspace <id> --plan <p-xxxx> --yes` —— 释放该计划名下的资源；
2. `node scripts/check-hub-clean.mjs --workspace <id> --plan <p-xxxx>` —— 不变量检查，
   必须是 `exit 0`（没有违反项）；
3. 再 `hub_plan close`（或 `dryRun=true` 先看账）。

退出码不是 0 时再叫人：hub-clean 的 2 表示「该删但删不掉」，check 的 1 表示还有活资源。
两条命令都不用模型，跑多少遍都不会多发一次 token。

## hub-clean

### 收集什么

**唯一实现**在 `server/hub/plan-resources.ts`（`collectPlanResources()`），
`hub-clean` 与 `hub_plan close` 共用同一份；本文件只描述口径，别在别处再写一套。

`--plan` 名下的资源来自两处（P1.5 起的树有 `planId`，旧树靠任务反查）：

- `runtime/hub/tasks/*.jsonl` 里 fold 出来的 `planId` 等于该计划的任务 → 它们的 `worktreeId`；
- `runtime/worktrees.json` 里 `planId` 等于该计划的树；以及 `taskId` 命中上面任务的树
  （注册表补写归属时的兜底）。

分支名取 worktree 记录的 `branch`。`--workspace` 用来过滤/定位工作区根目录
（`runtime/workspaces.json` 的 `root`），后者是「是否已并入 base」的判定基准。
会话目录不在注册表里：取 `--sessions` / `$PI_SESSION_DIR` / `<runtime>/sessions`，
与 git 完全解耦（只读两个目录）。

### 释放顺序（每步先自证再动手）

| 步骤 | 自证 | 动作 |
| --- | --- | --- |
| 1. worktree | `state !== 'removed'`、树里没有未提交改动、`git merge-base --is-ancestor refs/heads/<branch> <base HEAD>` 为真 | `POST /api/worktrees/remove`，body `{"id":"wt_x","force":true}` |
| 2. 本地分支 | `refs/heads/<branch>` 还在，且动手前再复核一次已并入 base | `git branch -D` |
| 3. 远端分支 | `git ls-remote --heads origin refs/heads/<branch>` 给出真实 tip，且该 tip 已并入 base | `git push origin --delete <branch>`，随后 `git update-ref -d refs/remotes/origin/<branch>` |
| 4. 会话 | 任务状态 ∈ `{cancelled, failed}`（只看这两种），会话三件套还在 `<sessions>/` 根 | `rename` 到 `<sessions>/archive/<YYYY-MM>/`（同设备 rename，**只 move、绝不删**） |

工作区模式（不带 `--plan`）**只跑第 4 步**，而且只跑无主（`planId` 为空）的那部分：
1–3 步（树 / 分支）一步不跑，所以也不需要工作区根目录、API 与令牌。

例外（1–3 步的「已并入」自证）：`cancelled` / `failed` 任务名下未并入的资源按「产物放弃」直接删，
见下文「已取消 / 失败任务的产物：按放弃处理」。

**远端事实只认 `ls-remote`。** 本地 `refs/remotes/origin/<branch>` 是缓存：远端分支删掉后它
还在，也可能停在旧 commit。拿它判断「远端已合并」会误判 `unmerged`、也不会发现
「远端已删但本地引用残留」——P2c 的实战 bug 就是这两条。顺序固定为：

1. `ls-remote` 拿 tip；
2. 该 commit 本地没有（`merge-base` 报错）→ `git fetch <remote> <branch>` 再判，
   fetch 失败按凭据 / unknown 记，**绝不猜成已合并**；
3. 对该 tip 做 `merge-base --is-ancestor <tip> <base HEAD>`。

远端删成功后顺手 `git update-ref -d refs/remotes/origin/<branch>`（失败只记 warning，不影响
退出码）—— 不清理的话 `check-hub-clean` 会永远报「tracking ref 残留」。

**没凭据不裸 push**：`ls-remote` / `push` 被拒时记 `skipped-needs-credentials`（既不是
success 也不是 error，`exit 0`），提示先 `cred_use` 拿租约，再以
`PI_CRED_LEASE=... PI_BASE_URL=...` 配
`credential.helper='!node scripts/git-credential-pi.mjs'` 重跑。

**worktree 必须走 API。** `POST /api/worktrees/remove` 会在当次更新注册表
（`state: "removed"` + `removedAt`）；裸 `git worktree remove` 只动磁盘，注册表会留下
幽灵条目，Hub 面板与 `/api/health` 的计数长期虚高。API 不可达时 `hub-clean` 明确报错
并以 2 退出，**绝不退回裸 git 命令**。

未提交改动会拦住删树（`dirty-worktree`，计入退出码 2）：`force` 删会直接丢数据，
宁可停下来让人看一眼。分支同理——树没删掉，分支和远端分支都留着力气。

**会话只归档 cancelled / failed**：`<sessions>/` 根下的会话三件套
（`<ISO时间戳>_<sessionId>.jsonl`、`.jsonl.calls.ndjson`、`.jsonl.payloads/`）只在任务状态是
`cancelled` / `failed` 时 move 到 `archive/<YYYY-MM>/`，月份取文件名里的会话起始时间
（读不出来才退回任务 `endedAt` / 当前月）。

- `done` / `reported` / `running` / `awaiting_accept` 任务的会话**一律不动**：它们可能还要回看；
- 已在 `archive/` 里 → `skip(already-archived)`；从未存在（无 `sessionId` 或文件不在）→
  `skip(no-session)` 并写明原因；
- **绝不碰**主脑会话与 `<sessions>/.session-snapshots.json`（活文件，会自己重扫）：只按
  `_<sessionId>.jsonl[.calls.ndjson|.payloads]` 这三个名字匹配，别的名字一个都不认；
- 归档目录里已有同名对象就跳过（不覆盖），所以重跑不会搬第二遍。

取舍：清理归 cleanup 管，**不让 `hub_cancel` 变重**——取消任务只是记账（快、不碰磁盘），
把会话搬到 archive 这种带副作用、可能失败的活留给 `hub-clean` 一遍幂等扫描；否则取消路径要
处理 IO 失败、跨设备 rename、并发重名，而且取消时刻可能还需要回看会话。

### 幂等

第二遍必须全部 `skip(already-clean)`（会话是 `skip(already-archived|no-session)`）、`changed: []`：

- 树已是 `removed` → 不碰；
- 本地分支已不存在（`rev-parse` exit 1）→ 不碰；
- 会话已在 `archive/` → 不碰（`already-archived`）；任务没有 `sessionId` 或文件不存在 →
  `no-session`（不算失败）；
- 远端分支 `ls-remote` 为空 / 没配远端 → 不碰；
- 本地 tracking ref 已在上一遍删掉 → 不碰。

远端查不出结论（无凭据、无网络）时记 `skipped-needs-credentials` 或 `remote-unknown`，
**不算失败**，`exit 0`。要离线跑干净可用 `--no-remote`。

### 参数与输出

```
--workspace <id>   工作区 id（runtime/workspaces.json 里的 id，如 turn-pi）
--plan <p-xxxx>    计划 id；不给就是工作区模式（只归档无主会话）
--dry-run          只打印计划动作
--yes              真的动手；不加只打印计划（不会交互提问）
--port <n>         API 端口，默认 $PI_PORT 或 44100
--token-file <p>   访问令牌文件，默认 $PI_ACCESS_TOKEN_FILE 或 /runtime/access-token
--runtime <dir>    运行目录，默认 $PI_RUNTIME_DIR 或仓库内 runtime/
--sessions <dir>   会话目录，默认 $PI_SESSION_DIR 或 <runtime>/sessions
--no-remote        不碰远端分支
```

输出 = 人类可读的动作清单 + 一行 JSON 摘要：

```json
{"mode":"plan","planId":"p-xxxx","baseHead":"a7072d1","changed":[],"planned":[],"skipped":[...],"failed":[],"blocked":[]}
```

`mode` 区分两种模式（`plan` / `workspace`，工作区模式 `planId` 为 `null`）；
`changed` 是这一遍真的动过的资源（会话是 `archived`，`files` 列出搬走的名字）；
`planned` 只在 `--dry-run`/未加 `--yes` 时出现；
`blocked` 是「该删但不敢删」（目前只有 `dirty-worktree`）。

只有清单里真有 `remove` 的树时才需要 API 与令牌；纯会话归档（工作区模式）不联网、不读令牌。

### 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 没事可做，或全做成了 |
| 2 | 有「该删但删不掉」：API 失败、git 失败、树脏、API 不可达、参数或运行目录有问题 |

## check-hub-clean（不变量）

只读：不写盘、不改注册表；远端用 `git ls-remote`（`--no-network` 时改用本地 ref，并一律标
`unknown`，不算失败），且不会 push。逐条检查，非 0 时列出违反项。

1. 该计划名下没有 `state !== 'removed'` 的 worktree；
2. 对应本地分支不存在（`refs/heads/<branch>`）；
3. 远端分支不存在——以 `ls-remote` 为准；查不到 / `--no-network` 报 `unknown`（点名但不算失败）；
4. 本地 tracking ref `refs/remotes/origin/<branch>` 不残留（**独立违反项**）：远端已无此分支
   （`ls-remote` 返回空）却还有本地引用 → 违反，并给出修复命令
   `git -C <工作区根> update-ref -d refs/remotes/origin/<branch>`；远端未判定时只警告；
5. 注册表与磁盘一致：非 removed 条目目录必须存在（无幽灵条目），
   `runtime/worktrees/<ws>/<id>` 下的目录必须已登记（无未登记目录），
   removed 条目目录不该还在；
6. 归属漂移：非 removed 却既没有 `planId` 也没有 `taskId` 的树。只看 `--workspace`
   （默认 `turn-pi`）自己的树，别的 workspace 不参与；指定了 `--plan` 时它只是工作区级问题
   （不是本计划的账）→ 只进「说明」，不影响退出码；不带 `--plan`（工作区体检）才警告 / exit 3；
7. 该计划下没有活任务（`queued/running/waiting/blocked/exhausted/closing`，以及
   等待验收的 `reported`）；`interrupted` 只警告。**cleanup 步骤自身的任务**（正在跑这次
   收尾的那个）与 `--ignore-task` 点名的一律只进「说明」：否则 cleanup 的 verify 永远绿不了；
8. **会话归档**：该计划下 `cancelled` / `failed` 任务的会话三件套必须已进
   `<sessions>/archive/<YYYY-MM>/`；根目录还留着 → 违反（报文给出 taskId + sessionId +
   建议命令：有计划就 `node scripts/hub-clean.mjs --workspace <id> --plan <p-xxxx> --yes`，
   无主就给 `node scripts/hub-clean.mjs --workspace <id> --yes`）。
   `done` / `reported` / `running` 的会话**不在不变量里**（它们可能还要回看）。
   带 `--plan` 时只管本计划的账；不带 `--plan` 的工作区体检里这些残留默认只算警告（exit 3），
   加 `--strict` 后**无主（`planId` 为空、属于本 workspace）未归档会话**升级为违反（exit 1）——
   那正是 `hub-clean --workspace` 能收口的部分。归属漂移在 `--strict` 下**仍是警告**：
   那不是脚本能自动修的。别的 workspace 的无主任务也只警告（用那个 workspace 跑）。
   会话目录可以注入（`runCheck({ sessionsRoot })`），自始至终**只读**。

| 码 | 含义 |
| --- | --- |
| 0 | 干净 |
| 1 | 有违反项 |
| 3 | 只有警告（工作区体检的归属漂移 / 远端 unknown / interrupted 任务 / 计划名下的未归档会话） |

`--selftest` 用 `mkdtemp` 造假 `runtime/`（tasks / worktrees.json / workspaces.json /
`sessions/` 与会话文件），覆盖「干净 / 有活树 / tracking ref 残留 / 注册表不一致 / 归属漂移」
等判定（含「cleanup 任务自身 running 不算违反」「同 workspace 别人的漂移树 + `--plan` 只进说明」
「不同 `workspaceId` 的漂移树完全不出现」三条回归），会话归档三条：

- `cancelled` 任务的会话还在根目录 → 违反、exit 1（点名 taskId + sessionId + 建议命令）；
- 归档后 → 通过、exit 0；
- `done` 任务的会话仍在根目录 → **不算违反**（证明没过度扩张）；
- 工作区体检（不带 `--plan`）里别的计划还剩开会话 → 只警告、exit 3。

无主账（`planId` 为空）另加四条：

- 工作区体检 `--strict`：无主 `cancelled` 会话还在根 → 违反、exit 1（点名 taskId，建议命令不带 `--plan`）；
- 同一现场不带 `--strict` → 仍是警告、exit 3；
- 归档后 → `--strict` 下 exit 0；
- `--strict` 不升级归属漂移（仍 exit 3），也不碰带 `planId` 的 `cancelled` 任务
  （`collectWorkspaceResources` 的清单里没有它，`changed` 也不含它，计划名下的会话原地不动）。

并用桩 + 注入依赖（`lsRemote` / `mergeBaseIsAncestor` / `fetchBranch` / `deleteRemoteBranch` /
`pruneTrackingRef` / 会话目录）断言 `hub-clean` 的决策：

- 远端 tip 已合并 → `remove`（删远端 + 清 tracking ref）；
- 远端 tip 真领先 base → `skip(unmerged)`；
- **本地 tracking ref 陈旧、远端 tip 已合并 → 仍然删**（P2c 回归用例）；
- 没凭据（决策时 / push 时）→ `skipped-needs-credentials`，不算 failed；
- 会话三态（根有 / 已归档 / 不存在）与「重名不重复移动」：`done` 任务的会话不进清单，
  `archive/` 里已有同名对象时跳过且**不覆盖**，重跑 `moved` 为空。

全程不碰真仓库、不联网、不真调 API、不真删树、不真 push。

## 真机跑之前注意

- 本仓库 worktree 里的 `runtime/` 几乎是空的；看真数据要
  `PI_RUNTIME_DIR=/workspace/turn-pi/runtime`（或 `--runtime /workspace/turn-pi/runtime`）。
- 正在被本会话占用的 worktree 会有未提交改动，因此表现为 `blocked(dirty-worktree)`；
  这是预期的，不是脚本坏了。
