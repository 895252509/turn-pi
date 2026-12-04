# `/api/health` 的进程身份（清单 #18 / #18b）

`/api/health` 的响应体在探活字段（`ok` / `port` / `appVersion` / `piVersion` / `workspaces` / `worktrees`）之外，
多了两半能回答「**新代码在跑吗**」的字段（实现：`server/health.ts`、`server/app-identity.ts`）：

| 字段 | 含义 | 读不到时 |
|---|---|---|
| `startedAt` | 进程启动的墙钟时刻（毫秒）= `now − uptime` | 不会读不到 |
| `pid` | 本进程 pid，与 `ps -o lstart -p <pid>` 对账 | 不会读不到 |
| `code.commit` | 启动时 `HEAD` 的短 sha | `null` |
| `code.branch` | 启动时 `HEAD` 所在分支（游离头是 `HEAD`） | `null` |
| `code.dirty` | 启动时工作树是否有未提交改动 | `null` |
| `code.root` | **身份是从哪个根读的**（绝对路径） | `null` |
| `code.error` | 读不到时的原因 + **试过哪些根**；读到了就不出现 | — |

取值全部在**模块加载时读一次**：每次请求现读就成了「现状」，证明不了「这个进程起来时是哪份代码」。
合并了 + `/api/health` 200 不再足以冒充「新代码在跑」——`code.commit` 与合并进来的 commit 对不上，
或者 `startedAt` 早于合并时刻，都说明进程还是旧的（K10 的现场表现就是这样）。

## 多根解析：`REPO_ROOT` 不是唯一答案

容器部署里 compose 只把 `./server` 挂到 `/app/server`（`docker-compose.yml`），`.git` 留在宿主仓库目录，
所以 `/app` 本身**不在任何 git 仓库里**。只认 `REPO_ROOT` 的旧实现就只能恒报
`code: { commit: null, …, error: 'git -C /app rev-parse' }`。

现在按候选根**依次尝试**，第一个读到 `HEAD` 的获胜，并用 `code.root` 报出用的是哪个
（候选列表在 `server/paths.ts` 的 `codeRootCandidates()`，顺序即优先级）：

| 顺序 | 根 | 说明 |
|---|---|---|
| 1 | `PI_CODE_ROOT` | 部署者显式指定。宿主路径与容器路径不同名时（compose 只挂 `server/`）这是唯一可靠来源 |
| 2 | `REPO_ROOT` | `server/` 的上一级；本地直跑 / 开发态命中这个 |
| 3 | `process.cwd()` | 从仓库根以外的目录启动时仍然靠得上 |
| 4 | 上面两者的上级目录 | 各最多 **3 层**（`CODE_ROOT_MAX_ANCESTORS`）；上限写小是故意的——再往上爬就有机会撞到别的仓库 |

`git -C <dir>` 自己会向上找 `.git`，所以第 4 项对常见布局是冗余的；留在列表里是为了两件事：
候选根不存在（挂载变了）时 git 会当场失败、不会继续向上，以及失败时报出的「试过哪些根」
能让人直接看出仓库可能在哪一层。

**为什么不用工作区注册表里的仓库、也不写死宿主路径**：注册表里是「agent 能改的目录」，
不一定是「本进程在跑的那份代码」，拿它报 commit 会报出**别的仓库**的 HEAD（比 `null` 更糟）；
写死某个用户的目录等于把别人的机器当前提。候选只从「已有的配置入口 + 本模块自己的位置 + 进程 cwd」推导。

## 读不到时：`null` + `error`，不猜

硬约束与清单 #17 同一条红线：**没测到写 `null`，不写空串、不写 `'unknown'`、不拿别处的 HEAD 充数**。
全部候选都失败时 `commit` / `branch` / `dirty` / `root` 都是 `null`，`error` 形如：

```
试过 4 个根都读不到 commit：/app、/、/workspace/turn-pi、/workspace；错误：Command failed: git -C /app rev-parse --short HEAD
```

## 部署态怎么让 `code.commit` 有值

在 `.env` 里把 `PI_CODE_ROOT` 指到**容器内能被看到**的宿主仓库路径，例如：

```bash
# .env
PI_CODE_ROOT=/workspace/turn-pi
```

前提是那个路径在容器里可见（`PI_WORKSPACE_PATH` 把宿主工作区挂进来时通常成立）。
不挂宿主仓库、也不设 `PI_CODE_ROOT` 时，`code` 仍是 `null` + 列出试过的根——**如实说读不到**，不是假绿。

回归：`node scripts/check-server-health.mjs`（#18 本身）、
`node scripts/check-server-health-roots.mjs`（多根 / 回退 / 失败时列出根 / `PI_CODE_ROOT` 优先）。
