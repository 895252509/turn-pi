# hub-clean：一条幂等的清理命令

P2b 把 cleanup 从「派一个 AI 班次」换成「一条命令 + 一组不变量」。

背景：清理动作本来是确定性的（删 worktree、删已合并分支、跑 check），但曾经 5 次
cleanup 班次合计烧掉约 760k token。现在这些动作由两条脚本承担，AI 班次只在
`check-hub-clean` 报出违反项时介入。

```
node scripts/hub-clean.mjs       --workspace turn-pi --plan p-xxxx [--dry-run] [--yes]
node scripts/check-hub-clean.mjs --workspace turn-pi --plan p-xxxx [--no-network] [--ignore-task t-xxx]
node scripts/check-hub-clean.mjs --workspace turn-pi           # 工作区体检（不带 --plan）
node scripts/check-hub-clean.mjs --selftest
```

## 以后的 cleanup 步骤

1. `node scripts/hub-clean.mjs --workspace <id> --plan <p-xxxx> --yes` —— 释放该计划名下的资源；
2. `node scripts/check-hub-clean.mjs --workspace <id> --plan <p-xxxx>` —— 不变量检查，
   必须是 `exit 0`（没有违反项）。

退出码不是 0 时再叫人：hub-clean 的 2 表示「该删但删不掉」，check 的 1 表示还有活资源。
两条命令都不用模型，跑多少遍都不会多发一次 token。

## hub-clean

### 收集什么

`--plan` 名下的资源来自两处（P1.5 起的树有 `planId`，旧树靠任务反查）：

- `runtime/hub/tasks/*.json` 里 `planId` 等于该计划的任务 → 它们的 `worktreeId`；
- `runtime/worktrees.json` 里 `planId` 等于该计划的树；以及 `taskId` 命中上面任务的树
  （注册表补写归属时的兜底）。

分支名取 worktree 记录的 `branch`。`--workspace` 用来过滤/定位工作区根目录
（`runtime/workspaces.json` 的 `root`），后者是「是否已并入 base」的判定基准。

### 释放顺序（每步先自证再动手）

| 步骤 | 自证 | 动作 |
| --- | --- | --- |
| 1. worktree | `state !== 'removed'`、树里没有未提交改动、`git merge-base --is-ancestor refs/heads/<branch> <base HEAD>` 为真 | `POST /api/worktrees/remove`，body `{"id":"wt_x","force":true}` |
| 2. 本地分支 | `refs/heads/<branch>` 还在，且动手前再复核一次已并入 base | `git branch -D` |
| 3. 远端分支 | `git ls-remote --heads origin refs/heads/<branch>` 给出真实 tip，且该 tip 已并入 base | `git push origin --delete <branch>`，随后 `git update-ref -d refs/remotes/origin/<branch>` |
| 4. 会话 | — | 本阶段不做（见下） |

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

**会话清理不在 P2b**：删会话要先逐条判定归属（谁在这棵树上跑）、状态（还在跑 / 等验收），
顺手删会打断进行中的班次。报告里以 `skip(deferred-phase)` 显式列出，不假装做过。

### 幂等

第二遍必须全部 `skip(already-clean)`、`changed: []`：

- 树已是 `removed` → 不碰；
- 本地分支已不存在（`rev-parse` exit 1）→ 不碰；
- 远端分支 `ls-remote` 为空 / 没配远端 → 不碰；
- 本地 tracking ref 已在上一遍删掉 → 不碰。

远端查不出结论（无凭据、无网络）时记 `skipped-needs-credentials` 或 `remote-unknown`，
**不算失败**，`exit 0`。要离线跑干净可用 `--no-remote`。

### 参数与输出

```
--workspace <id>   工作区 id（runtime/workspaces.json 里的 id，如 turn-pi）
--plan <p-xxxx>    计划 id
--dry-run          只打印计划动作
--yes              真的动手；不加只打印计划（不会交互提问）
--port <n>         API 端口，默认 $PI_PORT 或 44100
--token-file <p>   访问令牌文件，默认 $PI_ACCESS_TOKEN_FILE 或 /runtime/access-token
--runtime <dir>    运行目录，默认 $PI_RUNTIME_DIR 或仓库内 runtime/
--no-remote        不碰远端分支
```

输出 = 人类可读的动作清单 + 一行 JSON 摘要：

```json
{"planId":"p-xxxx","baseHead":"a7072d1","changed":[],"planned":[],"skipped":[...],"failed":[],"blocked":[]}
```

`changed` 是这一遍真的动过的资源；`planned` 只在 `--dry-run`/未加 `--yes` 时出现；
`blocked` 是「该删但不敢删」（目前只有 `dirty-worktree`）。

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
   收尾的那个）与 `--ignore-task` 点名的一律只进「说明」：否则 cleanup 的 verify 永远绿不了。

| 码 | 含义 |
| --- | --- |
| 0 | 干净 |
| 1 | 有违反项 |
| 3 | 只有警告（工作区体检的归属漂移 / 远端 unknown / interrupted 任务） |

`--selftest` 用 `mkdtemp` 造假 `runtime/`（tasks / worktrees.json / workspaces.json），
覆盖「干净 / 有活树 / tracking ref 残留 / 注册表不一致 / 归属漂移」等判定（含
「cleanup 任务自身 running 不算违反」「同 workspace 别人的漂移树 + `--plan` 只进说明」
「不同 `workspaceId` 的漂移树完全不出现」三条回归），并用桩 + 
注入依赖（`lsRemote` / `mergeBaseIsAncestor` / `fetchBranch` / `deleteRemoteBranch` /
`pruneTrackingRef`）断言 `hub-clean` 的远端决策：

- 远端 tip 已合并 → `remove`（删远端 + 清 tracking ref）；
- 远端 tip 真领先 base → `skip(unmerged)`；
- **本地 tracking ref 陈旧、远端 tip 已合并 → 仍然删**（P2c 回归用例）；
- 没凭据（决策时 / push 时）→ `skipped-needs-credentials`，不算 failed。

全程不碰真仓库、不联网、不真调 API、不真删树、不真 push。

## 真机跑之前注意

- 本仓库 worktree 里的 `runtime/` 几乎是空的；看真数据要
  `PI_RUNTIME_DIR=/workspace/turn-pi/runtime`（或 `--runtime /workspace/turn-pi/runtime`）。
- 正在被本会话占用的 worktree 会有未提交改动，因此表现为 `blocked(dirty-worktree)`；
  这是预期的，不是脚本坏了。
