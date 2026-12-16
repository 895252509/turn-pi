# 路线图（roadmap）：四个阶段

> **本文说「去哪」**：按什么顺序做、做到什么算完成、谁阻塞谁。
> **本文不说「哪里有问题」**：现象、根因、现场证据在 [`docs/known-issues.md`](./known-issues.md)；
> 两边不互相复制，本文只引用条目号（K11 / K16 / K17 / K18 …）。
>
> 状态：v0.2（2026-12-03）。代码基线 `public/main` @ `c186cbb`（代码与 v0.1 的 `4d49fc1` 相同，中间只有文档提交）。
> 行号会漂：引用前用 `sed -n '<行>p'` 复核，定位以函数名 / 命令输出为准（复核命令见附录 B）。
>
> 文档收缩（2026-12 P6）：hub 已按 [`docs/plan_hub-minimal.md`](./plan_hub-minimal.md) 收敛为最小核心（7 公开状态 / 11 工具 / 显式清单计划 / 单层记忆）；下文涉及旧 12 状态、单卡恒 1、临时卡 fork/merge 生命周期、`judgments.jsonl` / `rev`、旧工具面的「现状」均为 2026-12-03 设计基线历史，当前实现口径以 `plan_hub-minimal.md` 与 `known-issues.md` 门禁对齐表为准。

## 【信任模型】（先读这一节；不占阶段编号）

**目标**：多个**可信同事**共用一个服务，各自有自己的主脑对话，各自都能跑计划、并行 worktree、合并。
不跑外部不可信代码（外部入站是长期 ④B-2，届时要重开下面这条判断）。

**威胁模型只有三条**，每条都对应一个今天真实存在的洞：

| # | 威胁 | 今天的形态 | 由谁堵 |
| --- | --- | --- | --- |
| 1 | 误伤 | A 的 agent 在 B 的树上改错文件 / 删错目录（worktree 只是**默认工作目录**，不是边界） | ①B-1 / ①B-2 |
| 2 | 隐私 | A 的 agent 读 B 的会话 `sessions/*.jsonl`、B 的记忆 | ①B-1 / ①B-2 |
| 3 | 越权代理 | A 的主脑替 B 派活 / 取消 / 改计划 / 合并 | ①A（逻辑层）+ ①B-3（合并入口） |

**明确不在威胁模型内**：提权成 root、恶意代码执行。理由：同事是可信的，容器本身就画了「服务员 vs 外人」
那条边界；在同事之间再上每任务容器，付的是镜像 / node_modules / git 凭据注入 / 启动延迟的成本，
而上面三条威胁一条也换不到额外收益。这条判断直接决定第 7 节「每任务容器：不做」及其重开条件
（真要跑外部不可信代码 = ④B-2）。

**今天的三条硬事实**（决定了 ① 必须拆成 A/B 两层）：

- **容器里全部进程都是 root**：`docker-compose.yml` 没有 `user:` 指令（`grep -n '^\s*user:' docker-compose.yml`
  0 命中），`:36` `PI_AGENT_DIR: /root/.pi/agent`、`:57` `M2_REPO: /root/.m2/repository`、
  `:84` 挂载 `/data/maven-repo:/root/.m2/repository`。实测：`ps -o pid,user,comm -p 1` = `1 root node
  --watch-path=./server server/index.ts`，`whoami` = `root`。
- **server 里没有任何路径沙箱**：`grep -rnE 'sandbox|chroot|allowedPaths|withinRoot' server/ --include='*.ts'`
  0 命中。注意别把 `allowlist` 算进来——它有 12 行 / 14 处命中，但都是 SDK 的**工具名**白名单
  （`server/tools.ts:218`），不是路径白名单。
- **工具没有路径限制**：`server/tools.ts:25-27` 的 `bash` / `edit` / `write` 都是 `defaultOn: true`，
  没有路径参数白名单。于是 **worktree 只是「默认工作目录」，不是边界**：一个 worker 会话在自己树里就能
  `cat /runtime/access-token`、`git -C /workspace/turn-pi rev-parse --short HEAD`、读别的任务的 JSON
  （三条本轮实测通过，命令见 ①B-4）。这些是**干活必需**，不是越权——所以边界不能靠约定，只能靠 ①B。

**结论**：① 拆成两层，判据各自独立——**①A 回答「谁该被允许」，①B 回答「进程真去读了什么」**。
①A 做完不等于可以多用户（①A-5 末段）。

## 0. 一眼看现在在哪

```
今天（2026-12-02）
✅ 底座（已在跑）        单卡恒 1 · 一任务一 worktree · 共享目录串行写锁 · inbox v2 · 计量统一入口
🔄 中期① 授权 + 运行时边界  设计定稿：①A 授权（can）+ ①B 沙箱（非 root / 三条路径待用户拍板 / 合并入口）；代码 0 改动
                            ← 下一班从 ①A-1 开工，①B 在它之后（判据各自独立）
⏳ 中期② fork/merge card 等 ①A 的单树归属 + ②-0a 合并队列 + hub-clean 单树粒度
⏳ 中期③ workdog        等 ② 的合并生命周期（L2 要用）；L3 再等评测集
⏳ 长期④ 外部集成        ④0 统一 inbox（前置）→ ④A 消息通道 / ④B 工作项系统
```

图例：✅ = 判据已满足；🔄 = 正在做（或下一班第一件事）；⏳ = 还没开工。

**底座（今天已经成立，路线里不重做）**

| 能力 | 证据 |
| --- | --- |
| 一任务一 worktree（默认） | `server/hub/spawn.ts:608`（新会话带 `worktree` 选项）、`server/engine/session.ts:278`（`createWorktree`）、`server/worktrees.ts:8`（1 worktree : 1 session） |
| 共享目录串行写锁 | `server/hub/spawn.ts:358`（`holdsSerialSlot`）、`:362`（`serialWriter`）、`:385`（`withWorkspaceGate`） |
| 单卡恒 1 | `server/hub/spawn.ts:77`（`PER_CARD_CAP = 1`）、`:126`（卡忙闸门）、`:827`（错误码机械拼接成 `E_LIMIT_AGENT-BUSY`） |
| inbox v2 消息流 | `server/hub/inbox.ts:14`（`InboxKind`）、`:32`（`id` 去重键） |
| 计量统一入口（K20） | `server/hub/usage.ts:172`（`usageSnapshot`）、`:43`（快照自带 `at`） |

## 1. 编号与引用约定

- 本文**不用 `P**` 编号**。旧 `P0`–`P5` 是已完成的中枢落地批次（摘要见本文「已完成设计与实施计划归档」），已实现；
  今天流传的 `P0a` 在仓库里**没有落点**（见 `docs/known-issues.md`「今天明确没做」的 P0a 行）。要在对话里指路，说本文章节号。
- 本文章节号是稳定编号：`①A-1`、`②-0b-2`、`③-3`、`④B-2`。改内容可以，**不改编号**；
  v0.1 的 `①-1` / `①-2` / `①-3` = v0.2 的 `①A-1` / `①A-2` / `①A-3`（只改名，内容不变）。
  文首的【信任模型】与 `②-0a` 是新加的两节，前者不占编号。
- `file:line` 是当前基线（`c186cbb`，代码同 `4d49fc1`）的位置；改代码后行号会漂，**以函数名为准**。
- 没有事实支撑的断言一律写 **未验证**，并给验证方式；汇总在附录 A。

## 2. 中期① 授权 + 运行时边界（拆成 ①A / ①B）

一句话：**今天没有「用户」，只有「会话」和「主脑角色」。多同事共用一个服务要两条独立能力——
①A 授权回答「谁该被允许」（逻辑层），①B 运行时边界回答「进程真去读了什么」（物理层）。
两条各有判据；①A 做完不代表能多用户。**

### ①A 授权（`can(principal, action, resource)`）

一句话：把今天散在四处的守卫收进一个纯函数，**行为不变**。它只回答「该不该允许」。

#### ①A-0 现状事实

- worktree 一任务一棵：开发任务走 `worktree` 模式（`server/hub/spawn.ts:799-801`），新会话在
  `server/engine/session.ts:278` 建树；一棵树只能绑一个会话（`server/worktrees.ts:590`）。
  例外是复用（`intoWorktree`，`server/hub/spawn.ts:178` / `:786`），同一棵树可以给「解冲突」任务。
- 工作区注册表是 `runtime/workspaces.json`（`server/workspaces.ts:46`）；部署态的同一份文件在
  `/runtime/workspaces.json`（本轮 `head -5` 读到 `version: 1`）。
- 每个 workspace 一条串行写锁：`server/hub/spawn.ts:379` 的 `workspaceGates` + `:385` 的
  `withWorkspaceGate`；谁占槽由 `holdsSerialSlot`（`:358`）判，找写者由 `serialWriter`（`:362`）/
  `serialHolder`（`:411`）做。
- **今天没有「用户」概念**：访问控制是单枚 `pi_access` token（`server/auth.ts:19` 的 `TOKEN_FILE` / `:20` 的 cookie 名）；
  `Workspace` 记录没有 owner 字段（`server/workspaces.ts:27`），`Worktree` 只记 `sessionId`
  （`server/worktrees.ts:39`）。
- **权限判定散在四处**：

  | # | 判定点 | 今天在哪 | 它回答什么 |
  | --- | --- | --- | --- |
  | 1 | `parent.sessionId` 比较 | `server/hub/spawn.ts:899`（发话）、`:1128`（暂停）、`:1328`（取消）、`server/hub/accept.ts:58`（验收）、`server/hub/budget.ts:295`（加预算） | 你是不是这个班次的派活者 |
  | 2 | `orphanOf`（K11） | `server/hub/spawn.ts:1276`（`ORCHESTRATOR_AGENT = 'main'` 在 `:1239`） | 派活者没了以后，谁能收尸 |
  | 3 | `assertOrchestrator` | `server/hub-tools.ts:747`，9 个调用点（`:952` / `:1027` / `:1228` / `:1247` / `:1274` / `:1290` / `:1348` / `:1367` / `:1386`） | 这张卡是不是主脑（`cardKind` 见 `:43`） |
  | 4 | `holdsSerialSlot` | `server/hub/spawn.ts:358`（用在 `serialWriter:362`、`serialHolder:411`、恢复分支 `:934`） | 谁占着工作区写权 |

- **今天没有任何地方记「人」**：`Workspace` 记录没有 owner 字段（`server/workspaces.ts:27`），`Worktree` 只有
  `sessionId`（`server/worktrees.ts:39`），`HubPlan.parentSessionId` 存的是**会话 id**（`server/hub/plan-store.ts:251`）。
  所以 ①A 的第一个动作是「先把人这一维记下来」，而不是先改判定。
- **`hub_plan update` 今天没有归属判定**：`server/hub-tools.ts:1027` 只查 `assertOrchestrator`（`:747`），
  `updatePlan` 函数体里没有 `parentSessionId` 比较 → 任何 main 会话能改任何计划。这就是
  【信任模型】威胁 3 的现态。
- **`closePlan` 有「归属」但比的是会话**：`server/hub/plan-store.ts:1838`
  （`current.parentSessionId !== actor` → `E_PLAN_FORBIDDEN`）。同一同事的第二个主脑会话会被当成「别人」，
  「同事」这一维本身不存在——这就是 ①A-4 要补的 principal 粒度。
- **`can()` 还不存在**：`ls server/authz.ts` → 不存在；①A-2 里的签名与 action 表是设计，不是现状。

#### ①A-1 单树归属：worktree 记录带上 principal

- 【现状事实支撑】`server/worktrees.ts:39` 只有 `sessionId?: string`，`server/workspaces.ts:27-37` 没有
  任何 owner / principal 字段；一棵树一个会话的约束在 `server/worktrees.ts:590`。
- 【完成判据】
  - `Worktree` 记录多一个 `principal`（缺省 `null`，读旧记录不迁移、回填成 `null`）；
  - 新建树时由派活会话写入，`bindWorktreeSession`（`server/worktrees.ts:580`）不再能换掉 principal；
  - 断言：旧 `worktrees.json` 原样可读，`listWorktrees()` 输出多一个 `null` 字段，不报错。
- 【前置依赖】无（与 ①A-2 同一批；它是 ②-0b 的前置）。

#### ①A-2 四处判定 → `can(principal, action, resource)`

- 【现状事实支撑】上表四处；它们各自直接比较字段，没有共同入口（`grep -rn 'parent\.sessionId !=' server/`
  = 5 处，见上表）。
- 【完成判据】
  - 新增一个纯函数模块（建议落点 `server/authz.ts`，**今天不存在**），签名固定为：

    ```ts
    type Principal = { kind: 'session'; sessionId: string } | { kind: 'role'; role: 'main' };
    type Action =
      | 'send' | 'pause' | 'cancel' | 'accept' | 'budget'
      | 'spawn' | 'close-plan' | 'write-workspace'
      | 'plan-update' | 'merge';
    type Resource = { task?: Task; planId?: string; workspaceId?: string | null };
    function can(principal: Principal, action: Action, resource: Resource): boolean;
    ```

    v0.2 补：`plan-update` 与 `merge` 是新增 action（分别给 ①B-3 / §③-3 用）；
    `Principal` 多一个 `{ kind: 'user'; userId }`（①A-4）。但 **①A-2 这一批不改行为**，先只搬判定。

  - 上面 5 处 `parent.sessionId !==`、`orphanOf`、`assertOrchestrator`、`holdsSerialSlot` 的判定
    **全部**走 `can()`；源码断言：`grep -rn 'parent\.sessionId !=' server/` 只剩 `can()` 实现里的那一处
    （或 0 处），`assertOrchestrator` 的函数体只调用 `can()`；
  - **行为不变**：`scripts/check-hub-cancel-cascade.mjs`（K11 九条）、`check-hub-plan-binding.mjs`、
    `check-hub-pause.mjs`、`check-hub-budget*.mjs` 改前改后逐条同结果；
  - 新增 `scripts/check-hub-permissions.mjs`：把今天的守卫矩阵（5 个派活者判定 + K11 九条 +
    主脑/执行岗位两条）做成表，同一张表在 `can()` 和旧守卫上输出一致。
- 【前置依赖】①A-1（`can()` 的 `Resource` 要能拿到树 / 工作区的归属）。
- 说明：今天 principal 只有两个来源——**会话**（`caller.sessionId`）与**主脑角色**（`cardKind ===
  'orchestrator'`，`server/hub-tools.ts:748`）。将来加用户只是多一个解析来源，不改判定点。

### ①A-3 源码断言：新身份来源不需要改判定点

- 【现状事实支撑】仓库已有「把规则写成静态断言」的先例：`scripts/check-architecture.mjs` 的
  R1/R5/R6（`:67` / `:132` / `:149`），用 `readFile` + 行号定位守边界。
- 【完成判据】
  - `scripts/check-architecture.mjs` 加一条规则：`can()` 的 `action` 字面量只允许出现在 authz 模块；
  - 新增一个身份来源（测试里加一个 `kind: 'user'` 的 principal）后，
    `grep -rn 'can(' server/ | wc -l` 的判定点数量不变，只有解析处 +1；
  - 断言脚本能在**删掉解析处**时变红（反向验证不是假绿）。
- 【前置依赖】①A-2。
- **未验证**：本条是设计判据，代码还没有；实现前不能声称「加身份来源零改动」（见附录 A-7）。

#### ①A-4 principal 粒度：人是 principal，会话是「手」

- **定义**：principal = **人**（同事）。一个 principal 可以有多个主脑会话——会话是「手」，不是「人」。
  今天没有任何字段记「人」：`Worktree.sessionId`（`server/worktrees.ts:39`）、
  `HubPlan.parentSessionId`（`server/hub/plan-store.ts:251`）都是**会话 id**。
- **今天的 K11 第三形态是单用户假设**：`orphanOf`（`server/hub/spawn.ts:1276`；`ORCHESTRATOR_AGENT` 在 `:1239`；
  判定在 `:1281-1290`）把「同一编排角色、不同会话」判为**可收尸的孤儿**。它的依据写在 K11 条目里：
  「同一角色的会话边界不跨人」（`docs/known-issues.md` 的 K11，不复制正文）。
  这条依据在多用户下直接失效：**A 的第二个主脑会话会被 B 当成「可收尸的孤儿」→ B 可以 `hub_cancel` A 的班次**，
  这正是【信任模型】威胁 3 的现成入口。
- **别顺手依赖 `parent.agent`**：P14（`docs/known-issues.md` 表 5）实测 153 个任务里 `parent.agent` 记
  `main` 的只有 39 个（其余是 `web-*`），所以「同角色」这条判据本身不可靠；加 principal 时用记录而不是推断。
- 【完成判据】
  - principal 落盘：一个 `users.json`（或等价）把 userId ↔ 会话 / 卡绑起来，旧记录缺 principal 读作 `null`、不迁移；
  - `orphanOf` 的第三形态加「同 principal」条件；回归 `scripts/check-hub-cancel-cascade.mjs` 的 K11 ⑦ 照旧
    （**同一 principal** 的两个会话仍可收尸），新增「不同 principal 的两个 main 会话 → `E_FORBIDDEN`」；
  - `hub_plan update` / `hub_spawn` 的归属判定按 principal 比，不再按 `parent.sessionId`（今天 `update` 连会话都不比，见 ①A-0）。
- 【前置依赖】①A-1（树归属带 principal）、①A-2（判定入口）。

#### ①A-5 ①A 的判据（并且：①A 完成 ≠ 可以多用户）

- 【完成判据】
  - 上面四处 + `orphanOf` + `assertOrchestrator` 全部走 `can()`；`grep -rn 'parent\.sessionId !=' server/`
    只剩 `can()` 实现里的那一处（或 0 处）；
  - `scripts/check-hub-cancel-cascade.mjs` / `check-hub-plan-binding.mjs` / `check-hub-pause.mjs` /
    `check-hub-budget*.mjs` 改前改后逐条同结果；新增 `scripts/check-hub-permissions.mjs`（守卫矩阵表）；
  - ①A-4 的 principal 维度做完，且 `hub_plan update` 的「别人的计划」判据有断言（今天没有，见下）。
- **写死这一句：①A 完成 ≠ 可以多用户。** 三条理由，每条都是今天的事实：
  1. **`can()` 在应用层，绕开应用层就没有第二道门**：进程全是 root（【信任模型】三条硬事实），
     `can()` 允许 A 只读自己的树，A 的 `bash` 照样能 `cat` B 的 `sessions/*.jsonl`。
  2. **绝大多数读写根本不过 `can()`**：worktree / 会话 / 记忆的读取没有路径参数校验（`server/tools.ts:25-27`），
     ①A 只改「派活 / 取消 / 验收 / 预算 / 计划 / 写槽」这几条判定。
  3. **①A 不改变「谁跑进程」**：多用户的物理含义是「A 的进程不是 B 的进程」，那是 ①B-1 才做的事。
- 所以 ① 的验收分两段：**①A 全线绿 = 逻辑层就绪**，可以开始做 ② 的单树归属；**多用户开关要等 ①B-4 的两条都过**，
  而且先要把 ①B-1 的路径（A / B / D）拍板——路径没定，①B-4 的后半句做不到。

### ①B 运行时边界（沙箱）

一句话：**把「默认工作目录」变成「物理读不到」。四步有顺序：不做 ①B-0，后面三步等于没做。**

#### ①B-0 服务非 root（先做这个）

- 【现状事实（已核）】容器里一切都是 root：compose 没有 `user:` 指令（`grep -n '^\s*user:' docker-compose.yml`
  0 命中），`docker-compose.yml:36` 的 `PI_AGENT_DIR: /root/.pi/agent`、`:57` 的 `M2_REPO: /root/.m2/repository`、
  `:84` 挂载 `/data/maven-repo:/root/.m2/repository`；`Dockerfile:27` 的 `FROM node:22-bookworm-slim` 之后
  也没有 `USER`（`grep -n '^USER' Dockerfile` 0 命中）。实测：`ps -o pid,user,comm -p 1` = `1 root node`，
  `whoami` = `root`。
- **为什么 root 下 per-colleague user 形同虚设**：root 无视 mode 位（DAC_OVERRIDE），所以只要服务或任何一个
  agent 还是 root，700 的目录对它们就等于 755；把目录改成 700 只能拦住**已经不当 root 的进程**。
- 【影响面（逐项；标了假设的要按附录 A-9 验）】

  | 项 | 今天的实测值 | 换成非 root 会怎样 | 性质 |
  | --- | --- | --- | --- |
  | `/root/.pi`（`PI_AGENT_DIR`） | `drwx------ root root` | 非 root 服务读不到 Agent 目录 | 已核实（mode） |
  | `/root/.m2`（`M2_REPO`） | `drwxr-xr-x root root`，`repository` 同 | 读可以，**下载依赖写不进去** → java 任务失败 | 读已覆，写未验（A-9） |
  | `node_modules` | worktree 里是 symlink → `/workspace/turn-pi/node_modules`（root） | 非 root 同事在树里 `npm install` 会失败 | 假设（本 checkout 明确拒装，A-9） |
  | git 凭据 | `scripts/git-credential-pi.mjs` + `runtime/credentials.json` / `.key`（实测 `600 root`） | helper 以服务身份跑 → 服务必须能读 | 已核实（mode），可执行性未验（A-9） |
  | worktree 属主 | `/runtime/worktrees/turn-pi` 是 `775 root root` | 新树由服务进程创建 → 属主跟着服务 user，per-colleague user 需要 chown（①B-1） | 已核实 |

- 【完成判据】pid1 的 user 不是 root；一个普通用户身份的 `bash` 里 `id -u` ≠ 0；服务仍能建树 / 起 git /
  读写 `runtime/` 与 `sessions/`；`node scripts/gate.mjs --all --json` 不因属主 / 权限变红。
- 【前置依赖】无（①B 的第一步）。
- **另一个未验证项**：`/runtime` 是 `drwx------+`（末尾 `+` = 有 POSIX ACL），但镜像没装 `getfacl`，
  ACL 到底授给了谁没查（附录 A-10）；它直接决定 ①B-1 的起点不是「重设 mode」而是「先看 ACL」。

#### ①B-1 per-colleague user + 目录 700：**原方案今天做不出来**

- 「粒度 = 一个同事而不是每任务」这条**仍然成立**：每任务一个 user → 每次派活都要 chown 新树 +
  处理 `node_modules`（symlink 到主树的共享依赖）+ `~/.m2` 缓存冷启动 + 服务持有 `CAP_CHOWN` / sudo 规则；
  收益只有「同一个人的两个任务互相误伤」，而威胁 1/2 说的是**跨人**。
- 但「per-colleague unix user」本身不是配置问题，是**进程模型问题**（①B-1a），所以本节不再给单一判据，
  只给三条路径（①B-1b）。

##### ①B-1a 为什么 unix user 不能按会话做

- **所有会话在同一个 Node 进程里**：`server/engine/registry.ts:15-17` 的 `ChatRegistry` 就是一个
  `private chats = new Map<string, Session>()`；新会话由同一个进程的 `start()`（`:24`）建出来、
  登记进同一张表（`:106` / `:108`）。实测这个进程就是容器 pid 1（`ps -o pid,user,comm -p 1` = `1 root node`）。
- **同进程 = 同 uid**：进程的 uid 在 `exec` 时定死，是**进程**属性，不能按会话 / 线程切换；仓库里也没有
  setuid / unshare / landlock / seccomp 这类机制——`grep -rniE 'setuid|unshare|landlock|seccomp' server/ scripts/`
  0 命中。所以「A 的会话以 user_a 跑、B 的会话以 user_b 跑」在同一进程里**没有任何可实现的形态**。
- **700 挡的是「别的 uid 的进程」，不是「同一进程里的另一个会话」**：A 的 `bash` 和 B 的 `bash` 都是
  pid 1 的子进程，uid 相同，对 700 目录照样读写；把 B 的树 chown 给 user_b 也改变不了这一点——只要跑
  B 会话的还是那个 root 进程，chown 只是换了个主人，不是换了个执行者。
- **结论**：要做到「按人隔离」，必须先把会话搬出主进程：要么**一同事一实例**（路径 A），要么
  **会话拆进 sandboxed worker**（路径 D）。否则 ①B-1 的 700 与 chown 只是装饰。

##### ①B-1b 三条可选路径（改造量与代价）

| 路径 | 形态 | 能挡住什么 | 改造量 | 代价 / 风险 | 代码落点（今天） |
| --- | --- | --- | --- | --- | --- |
| **A 一同事一实例** | 每同事各自容器 / 进程 + 各自 runtime；base 通过**同一个 git remote** 共享（push + PR + 合并步骤） | 三条威胁全部（不同进程 / 不同卷 / 不同端口） | **最小**：不动进程模型；每实例一份 env，独立 `PI_RUNTIME_DIR` / `PI_SESSION_DIR` / `PORT` | **不再是「共用一个服务」**：计划 / 任务 / 决策 / 收件箱视图各自独立；base 不能本地直达，只能过 remote 的 PR 流程；运维 N 份日志 + N 份凭据 | `server/paths.ts:16`（`PI_RUNTIME_DIR`）、`:18`（`PI_SESSION_DIR`）、`server/auth.ts:22`（`PORT`）、`docker-compose.yml:67` / `:69`（runtime / sessions 挂载） |
| **B 单实例 + 工具级约束** | 保留单进程：`can()` 授权 + `read` / `edit` / `write` / `bash` 的路径白名单 + Linux **landlock** 对含 `bash` 在内的子进程做 FS 限制 | **误伤**（改错树）；**挡不住**同 uid 的刻意读取 | **中等**：工具层包一层 + 一个 landlock launcher | 「隐私」只到「不故意」，不是硬边界；landlock 必须在子进程 `exec` 前施加，而 `bash` 是 SDK 内建工具、`spawn` 发生在 SDK 里（`node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js:63`），要么换 PATH 上的 shell 包装，要么自己包一层 bash 工具；可信同事前提下「可能够用」，但它是**约定级**而不是**内核级**边界 | `server/tools.ts:25-27`（三个工具默认开、无路径参数）、`server/agent-assembly.ts:103` / `:109`（`createAgentSession` 只按**名字**给 allowlist，没有路径策略）、`server/custom-tools.ts:275`（自定义工具入口） |
| **D 单实例 + 会话拆进 worker** | 主进程只做 hub 协调与 IPC；每同事 uid 的 sandboxed worker 进程跑 `Session` | 三条威胁全部，且**保留共享视图** | **最大**：会话事件、`stats()`、`prompt()`、工具执行、生命周期全要跨进程 | 会牵动刚修好的计量（K20/K3）与计时（activeMs）：`attachTaskLifecycle` / `attachSessionHooks` 现在直接挂内存对象；IPC 后错误语义、流式输出、取消 / 暂停都要重新设计；IPC 层本身也要防越权 | `server/engine/registry.ts:15-17`（`Map<string, Session>`）、`server/engine/session.ts:367-369`（进程内事件总线 `on`）、`:850`（SDK `subscribe` 前进）、`server/hub/spawn.ts:471`（`attachTaskLifecycle`）/ `:638`（按 chat 挂钩子）、`server/hub/task-store.ts:1161`（`attachSessionHooks`，调用点 `server/hub/spawn.ts:923`） |

- **这三条不是互斥选项，是分层组合（见 ①B-1d）：D 的进程粒度 + A 的 uid 粒度 + B 的工具下沉可以叠着用。**
  「选哪条」只在「要不要共用一个服务 / 隐私到哪一档」这两问上需要用户拍板；三条都成立、代价差一个量级，本文只给三个判据：
  ① 是否必须「共用一个服务」（选 A 就放弃它，选 B/D 保留）；② 隐私要「不故意」还是「读不到」（B vs D）；
  ③ 愿不愿意为 ①B-4 的两条硬判据付 D 的改造量。
- 无论选哪条，**①B-0（服务非 root）都是前提**；Windows 宿主还多一条 ①B-5（bind mount 的 700 不可靠）。
- 原方案的判据（每个同事一个 unix user、`$HOME` 700、私有 worktree 700、共享目录 `0770` + 组）
  **只在 A 或 D 下有意义**；选 B 时这一整套不适用，只剩 ①B-4 的后半句（跨 principal 的 `E_FORBIDDEN`）。
- **未验证**：landlock 能否覆盖 SDK 起的所有子进程（`bash` 之外还有 git / node / 脚本工具）没有实测（A-13）；
  worker 拆分的实际改动面（多少处直接摸 `chat.*`）没有统计（A-13）；服务对新树 `chown` 的能力（A-10）。

##### ①B-1c 用户数量与运维现实

> 编号说明：`①B-1b` 已被「三条可选路径」占用（本节晚一班追写），按第 1 节「章节号是稳定编号、不改编号」
> 的规矩，本节排 **①B-1c**，与 ①B-1a / ①B-1b 并列。本节全部数字都是本轮容器内实测（命令见附录 B）。

**核心判断**：用户数不是限制——内核根本没有「用户数」这个参数，`useradd` 的默认区间也够用几个数量级。
真正的墙只有两面：**每人一份 `$HOME` 状态**（磁盘与初始化成本）与 **uid 必须在容器 / 卷 / 宿主 / 备份之间一致**
（uid 一漂，文件就变成「数字还在、没人对应」）。第三面 `/etc/passwd` 的线性查找对我们**永远撞不到**，
写在这里只是为了别再拿它当理由。

**1. 用户数量本身没有实际上限**

- 【实测】内核没有「最大用户数」这个参数：uid 是 32 位整数（`uid_t`），`/proc/sys` 下没有对应项：
  `sysctl -a | grep '^user\.'` 的 12 项全是「每个 user namespace 能建多少 namespace / inotify 实例」这类**配额**，
  没有一项是账户数；`sysctl -a | grep -iE 'users|accounts|passwd'` **0 命中**。
  容易被误当成它的两个量都与 uid 无关：`sysctl kernel.pid_max` = **4194304**（PID 命名空间属性，管 pid 数量）、
  `sysctl kernel.threads-max` = **510723**（**全局**线程上限，所有 uid 一起算）。**别混**：这两个都不管「几个用户」。
- 【实测】`useradd` 自动分配 uid 的区间来自 `/etc/login.defs`：`sed -n '172,173p' /etc/login.defs` →
  `UID_MIN 1000` / `UID_MAX 60000`（`GID_MIN`/`GID_MAX` 同值，在 `:185-186`）→ 默认可用 **59001** 个普通 uid
  （60000 − 1000 + 1）。
- 【实测】今天容器里：`id -u` = `0`（root）；`getent passwd | wc -l` = **21**（`wc -l /etc/passwd` 也是 21 行 /
  1004 字节）；普通用户只有基础镜像的 `node` = 1000，其余 20 个是 `root`(0) + 系统 / 保留账户
  （1–10、13、33–42、100、998，以及 65534 `nobody`）。
- 【实测，纠正一条常见说法】`UID_MAX` **不是硬墙**，只是**自动分配的上界**：
  `useradd -M -s /bin/sh -u 60001 probe_uidrange` → 只打印
  `useradd warning: probe_uidrange's uid 60001 outside of the UID_MIN 1000 and UID_MAX 60000 range.`，
  **exit=0，用户照样建出来**（`/etc/passwd` 21 → 22 行）。`userdel` 清掉后文件哈希回到改前的
  `91c93d85d2b6594a584c551d8cf5d5138200dc86f53f68c89cab78bfcc24631b`（探针没留下痕迹）。
  所以「6 万」是默认值不是上限：真要更多 uid，改 `login.defs` 或显式 `-u` 都行。
- **结论**：默认 ~6 万、可调，**在我们这个规模（10 人量级）这个数字永远撞不到**。用户的成本不在「数量」，
  在下面两条墙。

**2. 墙一：每人一份 `$HOME` 状态（真正的成本）**

会自然长出来的几样，实测体积如下（`du -sh`，MiB）：

| 路径 | 实测 | 今天在哪（`findmnt -T`） | 能不能共享 |
| --- | --- | --- | --- |
| `/root/.pi`（`PI_AGENT_DIR`，`docker-compose.yml:36`） | **9.1M**，其中 `/root/.pi/agent/bin` **9.1M** 是 `fd` + `rg` 两个可执行文件；真正的状态只有 `auth.json` / `mcp-auth.json` / `models-store.json` 三个 **2 字节**文件 | overlay（容器文件系统，不在任何卷里） | 二进制可共享；三个 json 是私有凭据，必须 700 |
| `/root/.npm` | **31M** | overlay | 可共享（只读缓存） |
| `/root/.m2/repository`（`M2_REPO`，`docker-compose.yml:57`；挂载在 `:84`） | **331M** | 宿主 `/dev/mapper/ubuntu--vg-data[/maven-repo]`（bind；`:83` 注明与 deepseek-harness **共用**） | 可共享，而且今天已经是宿主上唯一一份 |
| `node_modules` | `/workspace/turn-pi/node_modules` **347M** | 宿主 bind mount | 共享：worktree 里本来就是 symlink（`ls -l <worktree>/node_modules` → `/workspace/turn-pi/node_modules`），见 ①B-1 第一条与 ①B-2 表 |
| 一棵 worktree | 本树 **6.5M**（`/runtime/worktrees/turn-pi` 两棵共 11M，`node_modules` 不算在内） | 宿主 bind mount（`/runtime`） | 私有（半成品代码），但体积小 |
| 一个会话 | `/sessions` **2.5G / 993 个 jsonl ≈ 2.58M 一个** | 宿主 bind mount（`/sessions`） | 私有、不可共享、随历史线性长 |

- 【实测算账】若**全私有**：331 + 9.1 + 31 + 347 + 6.5 = **724.6M/人**，10 个同事 = **7.08 GiB**。
  宿主 `/workspace` 只剩 **18G**（`df -h /workspace`：148G 用 123G，88%），7 GiB 吃掉余量的四成；
  这还没算会话（2.58M × 会话数，按 10 人各 100 个会话又是 2.5 GiB）。
- 【共享骨架】「能共享的共享，必须私有的 700」：

  ```
  /home/<colleague>/.pi            700 私有（auth.json / mcp-auth.json / models-store.json；bin 走共享）
  /home/<colleague>/work           700 私有（worktree）
  ~/.m2 / ~/.npm  → 共享只读缓存（符号链接；今天是 bind mount，docker-compose.yml:84）
  node_modules    → 共享（worktree 里本来就是 symlink，见 ①B-1 / ①B-2）
  ```

- 【实测算账】同一套骨架下：共享一份 331 + 31 + 347 = **709M**，私有部分 (9.1 + 6.5) × 10 = **156M**
  （`.pi` 只留 3 个 json 时更小），10 人合计 **≈ 0.84 GiB**，比全私有省 **约 88%**（7.08 GiB → 0.84 GiB）。
- **前提必须写明**（这套骨架只在「可信同事」前提下成立，见【信任模型】）：
  - 共享缓存意味着**一个同事能写坏所有人的缓存**：`~/.m2` / `~/.npm` 被谁写乱，所有人的构建一起坏；
    恢复手段是删掉共享缓存重下（331M + 31M），代价是**全员**一次冷启动，不是一个人；
  - 并发写有竞态：Maven 3.9 用命名锁（`repository/.locks`），npm 用内容寻址 + `_cacache/tmp`。
    今天实测 `/root/.m2/repository` 下**没有** `.locks`（`ls /root/.m2/repository/.locks` → No such file），
    `_cacache` 只有 `tmp` / `content-v2` / `index-v5` 三类——即机制在，但**没在这套环境里验证过「多个 uid 同时写同一份缓存」**
    （附录 A-15）。所以本节的口径是「**通常安全**，未验证」，不是「安全」；
  - 共享缓存**只读还是可写**要定死：只读 → 同事第一次跑 `npm ci` 就失败；可写 → 接受上一条的写坏风险。

**3. 墙二：uid 必须四处一致（这条最容易炸）**

四个位置必须同时一致：容器内 `/etc/passwd` ↔ 数据卷里文件的 owner ↔ 宿主（若 bind mount）↔ 备份 / 恢复。
任何一处换了数字，文件就变成「数字还在、没人对应」。

- 【实测】这个容器的持久化**全是 bind mount，没有 named volume**（`findmnt -no TARGET,SOURCE,FSTYPE -T <路径>`）：

  | 路径 | 来源（实测） | 容器重建后 owner 数字 |
  | --- | --- | --- |
  | `/workspace` | `/dev/mapper/ubuntu--vg-ubuntu--lv[/workspace]` ext4 | 留在宿主 inode（`docker-compose.yml:61`） |
  | `/runtime` | `…[/workspace/turn-pi/runtime]` ext4 | 留在宿主（`:67`） |
  | `/sessions` | `…[/workspace/turn-pi/runtime/sessions]` ext4 | 留在宿主（`:69`） |
  | `/root/.m2/repository` | `/dev/mapper/ubuntu--vg-data[/maven-repo]` ext4 | 留在宿主（`:84`） |
  | `/app/server` | `…[/workspace/turn-pi/server]` ext4 | 留在宿主（`:63`） |
  | `/etc/passwd`、`/root/.pi`、`/root/.npm` | `/` overlay | **随容器一起没了** |

- 【实测，今天就有无主文件，不是假设】
  - `ls -lnd /workspace/restful_tools` → `drwxrwxr-x+ 12 10000 10000`；`getent passwd 10000` **exit=2**（没有这个账户），
    所以 `ls -ld` 只能显示数字 `10000`；
  - `/root/.pi/agent/bin/fd`、`rg` 的 owner 是 **1001**，`getent passwd 1001` 同样 exit=2。
  - 两处 owner 数字都不是这个容器今天的 `/etc/passwd` 能解释的：`/workspace` 是 bind mount，owner 跟着**宿主 inode**
    走（`:61`）；`/root/.pi` 在 overlay 里，是镜像层或早先容器写入的。两处的结论一样：
    **容器里的账户表没有对应条目，而文件上的数字还在**——「数字还在、没人对应」就是这么长出来的。
- 于是**运行期 `useradd` 的做法必然是坏的**：账户写进 overlay 的 `/etc/passwd`（上表最后一行），
  卷里文件的 owner 留在宿主 → **容器一重建，账户没了，owner 还是旧 uid**。
  （重建本身没实测：不能在跑着的服务上 `docker compose up --force-recreate`，附录 A-18；上面的 overlay / bind
  划分就是这条判断的全部依据。）
- **Windows / macOS 宿主上 bind mount 的 uid 根本没有意义**：Docker Desktop 统一映射，容器侧的 chown / 700 是模拟的，
  上面「宿主 uid 10000 = 容器 uid 10000」这种一致性在 Docker Desktop 上不成立（macOS 常见 501，未验证 A-14）。
  这条与 ①B-5 是**同一事实**，正文不重复，只留一句：**宿主不是 Linux 时，墙二从「要对齐」变成「没法对齐」**。
- **备份 / 恢复是第四处**：今天仓库里没有任何备份脚本（`ls scripts | grep -i backup` 0 命中），所以这一处
  今天还没触发，只是还没做；一旦做，`tar` 不保 uid 或恢复时重映射 uid，就是又一种「数字还在、没人对应」（A-19）。
- **结论**：同事的 uid **必须声明在镜像里或挂载的 passwd/group 文件里，不能运行期临时建**。两种做法：

  | 做法 | 怎么保证四处一致 | 代价 |
  | --- | --- | --- |
  | 写进镜像（`RUN useradd -u 1001 …`） | `/etc/passwd` 跟着镜像版本走；卷里已有的 owner 要改就得**一次性迁移** | 加一个同事 = 重建镜像；而重建容器会打断所有会话（①B-1a：所有会话在同一个 Node 进程里） |
  | 挂载 `passwd` / `group`（`-v ./passwd:/etc/passwd:ro`） | 文件与卷 owner **两处手写、必须同步**；不重建镜像 | 多一份「真相」，加人要改文件并对齐卷 owner；文件写错 = 全员账户坏掉 |

**4. 墙三：`/etc/passwd` 线性查找（对我们永远撞不到）**

- 【实测】容器里的 NSS 只有一种来源：`grep -n '^passwd' /etc/nsswitch.conf` → `7:passwd: files`，没有 nscd / sssd / LDAP。
  `getpwnam` 走文件后端就是**把 `/etc/passwd` 从头读到尾**（命中位置决定平均成本）；今天这个文件
  **21 行 / 1004 字节**（`wc -l -c /etc/passwd`）。
- `ls -l` 对每个「陌生 uid」查一次名字；一次 `find` 扫一个满是别人的目录 = N 次查找。
- 规模感受（**估算，不是实测**）：几十人（几百行）无感；几千人（几万行 × 每个文件都要查）才值得上 NSS 缓存
  （`nscd` / `systemd-userdbd`）或 LDAP。
- **对我们：永远撞不到**，明确写出来，别提前优化；具体延迟没测、也不必测（A-16）。

**5. 反直觉的好处：per-uid 内核限额从「共享」变「每人一份」**

- 【实测】`sysctl fs.inotify.max_user_instances fs.inotify.max_user_watches fs.inotify.max_queued_events fs.file-max kernel.threads-max`：

  | 参数 | 实测值 | 作用域 | 分 uid 后 |
  | --- | --- | --- | --- |
  | `fs.inotify.max_user_instances` | **128** | **per uid** | 每个同事各 128（今天所有会话共用 root 的那 128） |
  | `fs.inotify.max_user_watches` | **498995** | **per uid** | 每个同事各 498995 |
  | `fs.inotify.max_queued_events` | **16384** | per inotify 实例 | 不变 |
  | `fs.file-max` | **9223372036854775807**（= 2^63−1） | 全局（所有 fd） | 不变；等于没有上限 |
  | `kernel.threads-max` | **510723** | 全局（所有线程） | 不变 |
  | `kernel.pid_max` | 4194304 | PID 命名空间 | 与 uid 无关（第 1 节已说） |

  （`/proc/sys/user/` 下的 `user.max_inotify_instances` / `user.max_inotify_watches` 是同样两个数的**别名**，
  实测也是 128 / 498995；它是「每个 user namespace 的配额」，不是账户数——见第 1 节。）

- 【实测】今天这些额度一个都没撞：`find /proc/*/fd -lname 'anon_inode:inotify' | wc -l` = **1** 个 inotify 实例在用；
  `cat /proc/sys/fs/file-nr` = `5376 0 9223372036854775807`（实测时刻已分配 5376 个 fd，这个数会动）；`ulimit -n` = **524288**、
  `ulimit -u` = unlimited（`/etc/security/limits.conf` 没有生效条目，没有 per-user `nproc` 限制）。
- **好处**：分 uid 后 inotify 实例、inotify watch 各是「每人一份」→ **一个同事跑疯不会饿死别人**
  （inotify 打满、fd 打满只影响他自己的 uid）。
- **双面性（别把这条读成「分 uid 一定更好」）**：
  - per-uid 限额是「**每个 uid 各拿到同样的数值**」，不是「总量 ÷ 人数」：分 uid **不会**让某个同事的额度变小，
    也不会变大——他自己的并行任务照样挤他自己那 128；想给某个人更多，只能调整个 sysctl，**所有 uid 一起变大**；
  - 真正会「变相变小」的是**服务自己那一侧**：今天服务进程（root）独占整机的 128 / 498995；分 uid 后它如果仍以
    单个 uid 跑，替所有同事开 inotify 实例的**还是同一份 128**。要拿到「每人一份」，**开 inotify 的进程必须真的按 uid
    分开**——也就是 ①B-1b 的路径 A / D；只改文件权限（路径 B）不动这条；
  - **全局**那两项（`fs.file-max`、`kernel.threads-max`）不随人数增加：人数 × 每人额度的总和迟早撞全局池，
    所以分 uid 只解决「互相饿死」，不解决「容器整体不够」。

**6. 规模表**

| 同事数 | 做法 | 关键约束 | 先撞哪条墙 |
| --- | --- | --- | --- |
| 2–10 | ①B-1 分 uid + 本节共享 `$HOME` 缓存骨架 | **今天该做的**：uid 声明在镜像 / 挂载 passwd 里（墙二）；缓存共享（墙一：10 人 0.84 GiB，全私有 7.08 GiB） | 墙二（uid 一致性），不是用户数 |
| 10–50 | 同上 + 缓存**必须**共享，且只写宿主一处 | 不共享则磁盘线性爆：每人 724.6M → 50 人 ≈ 35 GiB，宿主只剩 18G；共享缓存写坏的**影响面**也随人数涨 | 墙一（磁盘）+ 共享缓存的爆炸半径 |
| 100+ | 路径 D（worker 进程 + namespace）或每租户容器（①B-1b） | `$HOME` 初始化成本不再值；per-uid 好处只有「进程真按 uid 分开」才拿得到（第 5 节末条） | 墙二第四处：备份 / 恢复要按 uid 复原 |
| 1000+ | 多租户编排（①B-1b 路径 A 的放大版：每租户一个实例） | 不是这一个服务该解的问题；`/etc/passwd` 到这一步才开始需要 NSS 缓存 | 全部 |

- 三张表合起来的一句话：**用户数从来不是约束；约束是「每人一份状态」的磁盘与初始化，以及「uid 四处一致」的运维**。

##### ①B-1d 进程粒度 ≠ 身份粒度（三档梯度）

> 编号说明：与 ①B-1a / ①B-1b / ①B-1c 并列（晚一班追写），不改已有编号（第 1 节约定）。本节只回答
> 「①B-1b 那三条怎么落地、按什么粒度落地」，不重复 ①B-1a（为什么不能按会话分 uid）与
> ①B-1c（uid 数量 / `$HOME` 体积 / 运维一致性）的正文。

**一句话**：**①B-1b 的 A / B / D 不是三选一，是三层的组合**——进程粒度按会话拆（D）、uid 粒度停在人（A）、
工具执行下沉到受限子进程（B）。三者可以叠起来，也可以只做一层；做哪一层、什么时候做，看第 5 节的触发判据。

**1. 「三选一」是误读：三个问题，三种粒度**

- ①B-1b 那张表按「形态」列 A / B / D，读起来像三条互斥路线；它们回答的其实是三个不同的问题：

  | 路径 | 回答的问题 | 粒度能细到 | 解决什么 |
  | --- | --- | --- | --- |
  | **D 单实例 + 会话拆进 worker** | 谁跑这段会话 | 进程（可细到会话） | 崩溃 / 阻塞 / 资源隔离 |
  | **A per-colleague 实例（实例内仍可多 session）** | 以什么身份跑 | uid（停在人） | 权限隔离（700 真的挡人） |
  | **B 工具级约束 / 工具下沉** | 代码在哪跑 | 子进程（可带同事 uid） | 任意代码执行、越权改文件 |

- 最优形态是**三层叠加**：**5 个 session → 5 个进程 → 都跑在 3 个同事各自的 uid 下**。
  进程粒度回答「炸不炸」，uid 粒度回答「读不读得到」，工具下沉回答「能不能在这个进程里跑别人的代码」。
- 只做一层会缺什么：只做 B → 主进程仍与所有会话同生共死（崩溃 / 事件循环阻塞一条都不解决）；
  只做 D → 进程换了、身份没换，同一 uid 的子进程照样读别人的 700（①B-1a 的结论）；
  只做 A 的 uid + 700、不做 B/D → 效果和今天一样（会话都在一个进程里，同一个 uid，700 只是装饰，①B-1a）。
- ①B-1b 原表保留（形态 / 代价 / 代码落点仍然有效），只是「选哪条」按本节读——那一句已经改成指路本节。

**2. 粒度拆开：进程和 uid 是两个独立维度**

- uid 是 `exec` 时定死的**进程**属性（①B-1a），一个 uid 可以带任意多个进程；拆进程**不要求**拆 uid。
  反过来，一个 uid 下多进程是常态，拆 uid 也不要求一个 uid 一个进程。
- 可行组合（本节推荐形态）：**5 个 session → 5 个进程 → 3 个 uid**。进程数 > uid 数是正常形态，不是浪费。
- **反例（必须写清楚）**：**一个 session 一个 uid 会直接撞上 ①B-1c 的墙一**。
  历史会话是累计量（①B-1c 读数 993 个 `jsonl`；本班读数与口径差异见第 5 节 / A-20），按会话分 uid = 几百个 uid，
  每个 uid 一份 `~/.npm`（31M）/ `~/.m2`（331M）/ `~/.pi`（9.1M）→ 全私有 **724.6M/人**（①B-1c 第 2 节），
  磁盘问题原样回来；「能共享的共享」那套 `$HOME` 骨架（`~/.m2`、`~/.npm`、`node_modules` 走符号链接）也做不成——
  几百个 `$HOME` 每个都要挂一遍共享缓存。
- 所以：**uid 粒度停在「人」**（①B-1c 已给 2–10 人 / 共享缓存 / `0770` 组的口径）；进程粒度可以细到会话。
- 顺带一条：uid 还是 per-uid 内核额度的分配单位（inotify `max_user_instances` 128 / `max_user_watches` 498995，
  ①B-1c 第 5 节）。uid 越细，「每人一份额度」越没意义——几百个 uid 各拿一份 128，反而更难查「谁在吃额度」。

**3. 三档梯度（每档都要看「不解决什么」）**

| 档 | 做法 | 解决 | 不解决 | 改造面 | 代价 |
| --- | --- | --- | --- | --- | --- |
| **1 工具下沉** | LLM 循环与会话状态留主进程；`bash` / `edit` / `write` 的执行放到子进程，以同事 uid 跑 | 任意代码执行、越权改文件 | 主进程自身崩溃、事件循环阻塞（会话仍在一个进程里） | 包一层工具 + 一个 launcher（setuid 或 sudo 规则） | 每次工具调用一次 IPC + 输出回传；launcher 是新的特权面（要审）；SDK 自己 `spawn` 的子进程要一起收（`bash` 之外还有 git / node，`node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js:63`） |
| **2 per-colleague 进程** | 每同事一个进程，内含其全部 session，各自 uid | 上面 + 账户级隔离、心跳 / 重启隔离到人 | 同一人的两个 session 互相拖累（一个卡住两个都慢） | 会话注册表拆进程（`server/engine/registry.ts:17` 的 Map 变成每进程一份）、IPC | 第 4 节六条耦合全部要跨进程；计数类闸门（`maxLive` / 单卡）从进程内计数变成跨进程计数（`server/hub/task-store.ts:240`）；进程数 = 人数 |
| **3 per-session 进程** | 每 session 一个进程，uid 仍按人 | 上面 + 单会话炸不了同一个人其他会话、单会话可 `SIGKILL`、可设 cgroup 限额 | 跨人的权限（仍需 uid；拆进程本身不给权限） | 全部六条耦合都要过 IPC | 进程数 = 并发会话数（今天个位数量级，见第 5 节）；每进程一份 Node 运行时开销（未测，A-22）；会话注册表 / 后台 sweeper / 工作区闸门 / 串行写队列全部要跨进程重做 |

- 三档是**包含关系**不是替代关系：档 2 含档 1，档 3 含档 2。跳档做没有意义——档 3 不给 uid，权限仍不隔离；
  档 2 不做档 1，同事 uid 的进程里照样能跑到别人的可写目录。
- 档 1 与 ①B-1b 表里 B 行的关系：B 行给的是「路径白名单 + landlock」两种**手段**（挡误伤，不挡刻意读），
  档 1 是另一条手段——**换执行身份**（以同事 uid 跑），挡的是「读不到」。两者可以并用，但只有换 uid 才改变边界性质。

**4. 六条进程内耦合（「改造大」的具体内容）**

拆进程不是「把 `Session` 搬出去」一行；今天 hub 与会话之间是**函数调用 + 内存对象**，至少这六处要重新设计。
每条都给了今天的落点（`file:line` 按本班基线复核过）与拆进程后的形态：

1. **`chat.prompt()` —— 进程内调用**。首次派活 `server/hub/spawn.ts:644`，续跑 / 自动恢复 `server/hub/task-store.ts:1210` / `:1266`，
   验收、加额度、决策投递 `server/hub/accept.ts:215`、`server/hub/budget.ts:408`、`server/hub/decisions-flow.ts:240`。
   拆进程后每次投递都是「IPC 请求 + 等回应」，而 `chat.busy ? 'steer' : 'prompt'` 这种「按忙闲选模式」的判断要先跨进程拿状态。
2. **`chat.on('turn')` / `on('settled')` —— 计量、暂停消化、没交卷提醒全靠它**。挂载点 `server/hub/spawn.ts:471`（`attachTaskLifecycle`），
   `turn` 在 `:485`，`settled` 上串着三件事：结算这一轮 + 消化暂停（`:491`）、用量对账（`:512`）、没交卷提醒（`:515`）；
   计时的结算本体是 `server/hub/task-store.ts:942`（`settleTurn`）/ `:961`（写回）。这三件事必须**保序**，
   而进程内事件天然有序；IPC 化后要么 worker 上报（要定重放 / 去重），要么主进程订阅转发（丢了就等于 `activeMs` 停在 0、没人催收尾）。
3. **`chat.stats()` —— 每 60 秒读一次用量**。ticker：`startHubTicker(60_000, …)`（`server/hub/spawn.ts:1596`，装配点 `server/index.ts:1743`）
   → `sweepHubTimeouts`（`server/hub/spawn.ts:1370`，tick 内调用在 `:1599`）→ `syncUsage`（`:1386` / `:1487`）→
   `stats()`（`server/engine/session.ts:1062`）。拆进程后是「每分钟 N 个进程各回一份快照」，读取时刻、失败语义、
   任务已终结后的对账（`syncUsage` 只对 `running` 生效，`server/hub/spawn.ts:1488`）都要重新定。
4. **`cred_use` 审批 —— 进程内等待**。工具在会话进程里 `await` 一个 Promise：`authorizeCredentialUse`（`server/credentials.ts:1229`）
   → `decideUse`（`:1344`）→ `await new Promise<ApprovalDecision>`（`:1383`），挂起表 `approvals`（`:1030`）；
   人从 HTTP 点（`decideCredentialRequest`），hub 侧靠 `pendingApprovalSessionIds()`（`:1153`，注入点 `server/index.ts:1697`）
   写 `waitingOn: approval`（`server/hub/spawn.ts:1460`–`:1463`，字段在 `server/hub/task-store.ts:186`）。
   拆进程后要先定：挂起表在哪个进程、超时归谁、会话崩了谁 reject（今天的 `revokeSessionCredentials` 在 `server/credentials.ts:1115`）。
5. **`hub_*` 工具 + `serialize()` 队列 —— 进程内调用**。今天 hub 工具是塞进会话工具表的普通函数：`server/custom-tools.ts:464`
   把 `createHubTools(host)`（`server/hub-tools.ts:943`）并进会话；任务写入靠两条进程内串行队列（`util.ts` 的 `serialQueue()` 实例：`enqueueWrite` 管落盘、`serialize` 管整段读改写，
   都在 `server/hub/task-store.ts`），工作区写权靠 `withWorkspaceGate`（`server/hub/spawn.ts:385`，表在 `:379`）。
   跨进程后「进程内串行」变成「跨进程锁」——而 K19 的教训正是：只串行化落盘串不住「读-改-写」（`docs/known-issues.md` 的 K19）。
6. **token 流 → 前端 SSE —— 进程内 fan-out**。SDK 事件 `subscribe`（`server/engine/session.ts:850`）→ `forward` →
   `host.emit('delta')`（`server/engine/forward.ts:104`）→ `chat.on('delta')`（`server/index.ts:195`）→ `fanout` / `broadcast`
   （`:282`）→ 浏览器 SSE（响应头 `:306`，订阅表 `:166`）。拆进程后每个 delta 要过一次 IPC 序列化 / 反序列化，
   背压也变了：今天慢客户端只是拖住一个 `ServerResponse`，之后会堵住 IPC。

- **风险（关键论据，不是保守）**：第 2、3 条正是上一轮（阶段 C）刚修好的东西。K20 把计量收成一个入口
  `usageSnapshot()`（`server/hub/usage.ts:172`），`hub_status` / 越界报文 / 交卷快照都走它（`docs/known-issues.md` 的 K20）；
  `activeMs` / `timerAttached` 的「没测到 ≠ 0」口径写在 `server/hub/task-store.ts:797`–`:815` 的注释里（真实现场：
  `prompt` 同步 emit `turn` → 记下起跑时间，紧接着 `running` 迁移用还没看到它的旧快照写回，一轮长任务跑完 `activeMs` 仍是 0）。
  **拆进程等于把它们重做一遍，而且是跨边界重做**：同一份「这一轮到底有没有测到」的判断，从「同一进程里的两个回调」
  变成「两个进程的两条消息」，K19 / K20 那类「一个字段两种语义 / 两份真相不同步」会以新形式回来。
  这也是「为什么不能顺手做」的全部理由——不是怕改，是改的正好是刚焊好的焊缝。

**5. 触发判据（本节最重要的一节）**

| 档 | 什么时候做 | 判据（可核对） | 触发之前该做什么 |
| --- | --- | --- | --- |
| **1 工具下沉** | 要让 agent 跑**不受信内容** | 出现「必须让 agent 处理不可信输入（外部 issue / 邮件 / 第三方页面）」的场景，且用户接受「读得到但改不了」的边界 | 靠 ①A 的 `can()` + 可信同事前提（【信任模型】）；不要把 700 当隔离 |
| **2 per-colleague 进程** | **第二个真人开始用** | 出现第二个 principal，且他需要自己的会话 / 记忆 / worktree 互不可见（①B-2 的私有列） | ①B-0（非 root）、①B-1c 的 uid 声明 + 共享缓存骨架、①A 的 principal |
| **3 per-session 进程** | **可靠性事故** | 出现过一次「一个会话导致其他会话被阻塞 / 服务整体不可用 / OOM」，且能定位到具体任务 id（从 `runtime/hub/tasks/*.json` + 会话 `jsonl` 能复现） | 先做档 1 与档 2：没有 uid 隔离的 per-session 只让「炸得慢一点」 |

- **per-session 由「可靠性事故」触发，不由「要支持多用户」触发**：多用户要的是身份隔离，那是 A 的 uid + ①A 的 principal 的事；
  per-session 解决的是「一个会话把整个进程拖死」。没有这次事故之前，per-session 是为尚未发生的问题付立即成本
  （六条耦合全过 IPC，且要重做刚修好的计量 / 计时）。判据里「能定位到具体任务 id」是硬条件：
  定位不到就不是 per-session 能解决的问题，先补观测。
- **per-colleague 由「第二个真人开始用」触发**：不是「用户说要多用户」就上档 3；第二个人来了只需要人之间的隔离（档 2）。
- **工具下沉由「要让 agent 跑不受信内容」触发**：今天的前提是可信同事（【信任模型】），所以档 1 的收益今天拿不到；
  但它是档 2 / 3 的前提——不换 uid，拆进程也不给权限。

**当前基准（本班实测；命令原文见附录 B）**：

```bash
ls /sessions/*.jsonl | wc -l                                    # 357
ls /sessions | wc -l                                            # 999（含 .calls.ndjson / .payloads 目录项，口径差异 A-20）
ls -lt /sessions/*.jsonl | head -5                              # 最近写入 10:39 / 10:40，之后是 08:05 / 08:03
find /sessions -maxdepth 1 -name '*.jsonl' -mmin -60 | wc -l     # 2
find /sessions -maxdepth 1 -name '*.jsonl' -mmin -180 | wc -l    # 4
# runtime/hub/tasks/*.json 的 status 计数：done 197 / cancelled 18 / failed 5 / running 1 / reported 1
# 其中 running 的那 1 个就是本任务（t-mx8djrb5-29ed）
```

- registry 的口径：`chats` 是 `Map<string, Session>`（`server/engine/registry.ts:17`），**没有容量上限**；
  空闲超过 30 分钟、不在生成、也不被 hub 锁住的会话每 5 分钟被 sweeper 回收（`:116`–`:126`）→
  **内存里的并发活会话 ≈ 最近 30 分钟内有活动的会话数**。
- 结论：**并发活会话是个位数**（本班读数：最近 15 分钟在写的 2 个，60 分钟内 2 个，180 分钟内 4 个）。
  历史 `jsonl` 数是**累计**，不是并发——993 / 357 / 999 都不能当并发读。
- 这条基准的用处：给「per-session 现在不做」一个可核对的理由；未来触发时也有对照（并发上到几十，档 3 的调度成本才是真问题）。
  **没有这个数就不要拍板**——直接读进程内 `chats` 的实时 size 今天没有 API（`/api/health` 只回 ok / 版本 / 工作区数 / 树数，
  `server/index.ts:412`–`:420`），所以本节用的是代理指标，缺口记在 A-21。

**6. 与其它节的关系 / 未验证**

- **①B-0 仍是前提**：服务非 root，launcher 的 setuid / sudo 才有意义（root 下切 uid 等于自降权限，而主进程仍是 root）。
- **①B-1c 决定 uid 数量与 `$HOME` 骨架**，本节只决定「几个进程」。**①B-2 决定哪些目录必须私有**，本节只决定「由哪个进程去读」。
  **①B-4 是总验收**，两条都过才叫多用户开关可开；本节是它的路径分解，不是替代。**①B-5（Windows）不受影响**：
  bind mount 的 700 不可靠不因分进程而消失。
- 未验证：launcher 的具体形态（setuid 二进制 vs sudo 规则）与审计成本（A-21）；工具下沉后 SDK 内部 `spawn` 的子进程覆盖面
  （`bash` 之外还有 git / node / 脚本工具，A-13 同类问题）；IPC 改造面的**工作量**——本节只数了调用面
  （`grep -rn 'chat\.' server/hub/ server/index.ts --include='*.ts' | wc -l` = **113** 处 / 7 个文件，
  其中 `chat.prompt` / `chat.on` / `chat.stats` 共 **42** 处），行数与协议设计没做（A-21）；每进程 RSS 没测（A-22）。

#### ①B-2 共享 / 私有边界表

| 资源 | 今天在哪 | 边界 | 为什么 |
| --- | --- | --- | --- |
| 计划 / 任务 / 决策 / 收件箱 | `runtime/hub/**`（`server/paths.ts:29-33`） | **共享** | 同事要看同一张板；写入口是 hub 工具，不该靠文件权限控制 |
| base 工作区 | `/workspace/turn-pi`（`docker-compose.yml:35` 的 `PI_WORKSPACE`，`:61` 挂载） | **共享，同事只读**（合并执行者除外，①B-3） | 所有分支的共同祖先；能写 base = 能绕开合并 |
| 卡与卡记忆 | `runtime/agents/<id>/CARD.md` + `memory/journal.jsonl`（`server/hub/memory.ts:42`） | **共享** | 卡是团队资产；shift 之间靠 journal 传知识 |
| 会话内容 | `/sessions/*.jsonl`（`docker-compose.yml:69`、`server/paths.ts:18`） | **私有**（本人） | 对话里有本人的目标、口述、夹带的信息 |
| worktree | `runtime/worktrees/<workspace>/<wt>`（`server/worktrees.ts:63` 的 `WORKTREE_ROOT`，根在 `server/paths.ts:16` 的 `RUNTIME_DIR` 下） | **私有**（派活的同事） | 半成品代码 + 未提交改动 |
| 各自记忆 | 今天只有岗位级 `MEMORY.md`（`server/hub/memory.ts:150`，按 agentId 分目录） | **私有（今天缺这一维）** | 「各自」要按 principal 分目录，否则同事共用一份岗位记忆 |
| 凭据使用权 | `runtime/credentials.json` / `.key`（`server/credentials.ts:24-26`，实测 `600 root`） | **私有**；**存在性可共享** | 同事能知道「有 github 凭据」，但用它是本人的授权 |

- 读写口径：共享目录 `0770` + 同组；私有目录 `700` + owner = 同事；服务以服务身份读写两侧（保留最小特权）。
  这张口径表**只在 ①B-1 选 A / D 时成立**（选 B 时没有「按人」这一维）；Windows 宿主上 700 不可靠（①B-5）。
- 今天的 mode（实测）：`/runtime` 700、`/runtime/sessions` 755、`/runtime/worktrees/turn-pi` 775、
  `/workspace/turn-pi` 775，owner 全是 root——共享目录没有「同组可写」、私有目录也不是按人分的，
  上表的边界今天一条都不成立。
- `runtime/hub/**` 是「共享但**写入要过工具**」：文件权限只保证同事能读，写入顺序 / 冲突靠
  `server/hub/task-store.ts` 的写队列与 K19 的 `rev`（`docs/known-issues.md` 的 K19，不复制正文）。

#### ①B-3 合并是唯一的「跨人写入口」

- 【现状事实】开发任务以同事身份跑（worktree 模式，`server/hub/spawn.ts:608`）；**base 今天没有防写**：
  base 是 `775 root`，工具没有路径限制（`server/tools.ts:25-27`），一个同事的 `bash` 可以直接在 base 里 commit。
- 【目标形态】开发任务以同事 user 跑、base 只读；**合并执行者以服务身份（或专用 merge user）在 base 跑**——
  今天的合成本来就是 base 主干上的 `git merge --no-ff`（`server/worktrees.ts:689`，由 `mergeStep`
  `server/hub/closing.ts:409` / `:430` 调）。
- 【三条好处】
  1. **所有 base 变更必经 merge 流程**：可审计（`server/hub/closing.ts:432` 记 `mergeCommit`）、可排队（②-0a）、可拒绝；
  2. **天然解决多人同时合 base 的竞争**：base 只有一个写者，串行是结构保证，不靠抢锁；
  3. **同事的 agent 只能「提」不能「推」**：想把活放进 base，只能走「树 → 合并步骤」，绕不过门禁。
- 【完成判据】以同事身份在 base 里 `touch x` / `git commit` → `EACCES`；只有 merge 执行者能让 base 的 `HEAD` 前进；
  同事的 `git push` 无处可推（base 是工作区，不是远端）。
- 【前置依赖】①B-1（per-colleague user）、①B-0（服务非 root；否则 chown + 只读都是假的）。

#### ①B-4 隔离判据：一条能跑的命令

**用同事 B 的身份跑 `bash`：读不到 A 的 worktree / `sessions/` / `memory`（permission denied）；
且 A 的主脑对 B 的计划调 `hub_spawn` / `hub_cancel` / `hub_plan update` 全部 `E_FORBIDDEN`。**

```bash
# 前提：A / B 两个同事 user 已建（①B-1）；A 有活着的 worktree 与会话
su -s /bin/sh -c 'cat /runtime/worktrees/turn-pi/wt_<A>/docs/roadmap.md' b_colleague  # 期望 Permission denied
su -s /bin/sh -c 'cat /sessions/<A 的会话>.jsonl' b_colleague                          # 期望 Permission denied
su -s /bin/sh -c 'cat /runtime/agents/<A 岗位>/memory/MEMORY.md' b_colleague           # 期望 Permission denied
# 再以 A 的主脑会话（不是 B 的派活者、也不是 B 的 principal）调：
hub_spawn(card B / plan B)      # 期望 E_FORBIDDEN
hub_cancel(task B)             # 期望 E_FORBIDDEN
hub_plan update(plan B)        # 期望 E_FORBIDDEN
```

- **今天的基线全部相反（实测）**：本条所在会话是 worker，仍能
  `cat /runtime/access-token`（成功）、`git -C /workspace/turn-pi rev-parse --short HEAD`（成功，输出 `c186cbb`）、
  读别的任务的 JSON（成功：`runtime/hub/tasks/t-mx48nmpi-0dbf.json`）。工具层也没有拦：`bash` / `edit` / `write`
  无路径白名单（`server/tools.ts:25-27`）。
- **判定层今天的缺口**：`hub_plan update` 只查 `assertOrchestrator`（`server/hub-tools.ts:1027`），没有计划归属判断；
  `hub_cancel` 按 `parent.sessionId` + `orphanOf`（`server/hub/spawn.ts:1328`），跨**人**没有任何维度。
- 这条判据就是 ①B 的**总验收**：两句都过才算多用户开关可开。它是 ①A-5「①A 完成 ≠ 多用户」的补集。

#### ①B-5 Windows 部署事实（影响 ①B-1 的每一条路径）

- **私有数据不能落在宿主 bind mount 上**：`docker-compose.yml:61` 把宿主目录挂成 `/workspace`，`:67` 挂
  `./runtime:/runtime`，`:69` 挂 `./runtime/sessions:/sessions`——今天的**私有**数据（会话、worktree、凭据）
  全在这三个 bind mount 里。Windows 后端（Docker Desktop 的 WSL2 + virtiofs，或 Hyper-V）上，挂载点的
  chmod / 属主语义是**模拟的**，**目录 700 不可靠**（**未验证**：本仓没有 Windows 宿主可测，A-12）。
  要真隔离，私有数据必须放**容器内 volume**（named volume / 镜像层），不能落在 `:61` / `:67` / `:69`
  这类 bind mount 上。
- **原生 Windows（不通过 Docker）今天跑不起来**，都是可复核的 Linux-only 依赖：
  - `/proc/<pid>/stat`（K10 的 pid 三值 / 重启判定）：`scripts/pull-when-idle.mjs:92`，操作流程在
    `docs/known-issues.md` 表 5 的 P12；
  - `ss -lptnH 'sport = :44100'`（取服务 pid）：`docs/known-issues.md` 表 5 的 P12；
  - `env -i`（零环境复现门禁）：`docs/known-issues.md`「门禁结果契约」、`scripts/check-assembly.mjs:7`；
  - POSIX 形式的 git credential helper `!node scripts/git-credential-pi.mjs`：`scripts/git-credential-pi.mjs:7`
    （路径常量在 `server/paths.ts:53`）。
- 所以 Windows 只能是「Docker / WSL2 里跑 Linux 容器」，并且还要接受上面 bind mount 的 mode 不可靠这一条；
  它不会因为选 A / B / D 而消失，是三条路径的**共同前提**。

## 3. 中期② fork/merge card → 并行与嵌套

一句话：**单卡恒 1 让「同一张卡上的两个 develop」只能排队；fork 一张临时卡、干完并回父卡，是今天唯一
不必换岗位的并行出路。**

### ②-0 现状事实

- 单卡恒 1：`server/hub/spawn.ts:77`（`PER_CARD_CAP = 1`）、`:126`（`sameAgent >= PER_CARD_CAP`）；
  错误码由 `:827` 机械拼成 `E_LIMIT_AGENT-BUSY`；报文三条出路在 `agentBusyMessage`（`:98` 起）。
- `fork.from` 只允许 `base`：运行时 `server/hub/spawn.ts:685`（`if (from !== 'base') → E_FORK`）；
  工具 schema 也是字面量 `'base'`（`server/hub-tools.ts:126`）；hub 侧写死 `forkAgent('base', …)`
  （`server/index.ts:1682`，契约 `server/hub/contracts.ts:57`）。
- **没有 `retired`**：`grep -rn 'retired' server/` 只命中 `server/worktree-gc.ts`（`:38` / `:232`，都是树的状态，不是卡）。
- **没有记忆回写**：`grep -rn 'mergeForkMemory' server/` 0 命中；今天写记忆只有 `memoryStep`
  （`server/hub/closing.ts:81`，调 `appendMemoryEntry` @ `:85`，实现 `server/hub/memory.ts:109`）。
- 历史设计稿 `docs/plan_hub-card-fork-merge.md`（`:3` 写明「设计稿，未实现」；触发判据在 `:202`）已随 2026-12 P6 文档收缩删除（retired）；归档见本文末尾与 `docs/known-issues.md`。
- **实测支撑（不只是理论）**：2026-12-02 01:58:09 主脑派第二个 develop 到同一张卡
  `agent-turn-pi-core`，`hub_spawn` 返回「已有 1 个班次在跑（单卡恒 1…）」，随后只能 `queue:true` 排队，
  等前一个收尾才起：

  - `/runtime/sessions/2026-11-27T05-48-58-116Z_01a21b8c-bd83-725a-b59e-0583ad469312.jsonl:2200`
    （拒绝原文，`toolName: hub_spawn`）
  - 同文件 `:2202`（`已排队：t-mx5h8f6d-d7a1 … 前面还有 t-mx5h7rgq-56b5 在跑`）
  - 同文件 `:2203` 主脑自述「今天已经有 3 次因为卡限制而串行」——**次数是自述，未逐条核**（附录 A-2）。

- 一处精度修正：worktree 是「一任务一棵」的**默认**，不是绝对——`intoWorktree` 会让解冲突任务复用原树
  （`server/hub/spawn.ts:178` / `:786`）。fork 的树必须按任务 / 计划归属记账，否则又多一个孤儿来源。

### ②-0a 合并队列（多人共用一个 base 的前置）

一句话：**多人共用一个 base，分支老化与冲突从「偶发」变成「常态」；今天的合并是「一步一把梭」——
进程内有锁，但没有 base 前进检测，也没有能读的排队状态。** 不先把这条补上，② 的 fork 只会让分支更多、老化更快。

- 【现状事实】
  - 合并是收尾步骤之一：`mergeStep`（`server/hub/closing.ts:409`），真正动 base 的一行在
    `server/worktrees.ts:689`（`git merge --no-ff --no-edit <branch>`，在 `workspace.root` 里执行）。
  - **进程内已经串行**：`mergeWorktree`（`server/worktrees.ts:668`）整个包在 `withLock`（`:70`，模块级
    `serial` 在 `:68`）里 → 同一服务进程里两个合并不会同时跑。缺的不是锁，是下面三件：
  - **没有 base 前进检测**：树创建时记了 `baseCommit`（`server/worktrees.ts:38`，写于 `:468` / `:486`），
    但 `mergeWorktree` 里从不比对它；`grep -rn 'baseCommit' server/` 的命中只有创建 / 展示（`:785` / `:787`）
    与计划上下文快照（`server/hub/plan-store.ts:73`；行号是 2026-12 重写前的——计划存储已改成
    「结构 + 判断日志」，见 `docs/known-issues.md`「计划存储 / 状态模型 / 判断 / 计划树」）。
  - **冲突回退已有**：文本冲突 → `git merge --abort`（`server/worktrees.ts:699`）→ `blocked` 且保留树
    （`server/hub/closing.ts:428`）；「已经合过」幂等（`server/worktrees.ts:679`）。这条不用新做，只用说清。
- 【今天的实例（不是理论）】
  - 2026-12-01，计划 `p-mx41s3ws-cb9f` 的 `merge-2` 任务 `t-mx48nmpi-0dbf`（PR #157 的门禁契约迁移）报 `blocked`
    （`runtime/hub/tasks/t-mx48nmpi-0dbf.json:75`）：分支点 `eb62062`（#155）之后 base 新增了
    `scripts/check-hub-evidence.mjs`（`ba3720f`，231 行，随 #156 进 base），开发分支没迁它 → 合并后
    「完整性断言」红、`check-gate` rc=1。**它不是文本冲突**：`git merge-tree --write-tree` rc=0，冲突在**门禁语义**上。
    证据：任务 JSON 的 evidence `runtime/hub/tasks/t-mx48nmpi-0dbf.json:118`、计划的 structureLog
    `runtime/hub/plans/p-mx41s3ws-cb9f.json:446`（`git merge-base --is-ancestor ba3720f c4ce00e` = 真）。
  - 同一天 #165（`74113a0`）走的是另一条路：先在开发树 `Merge branch 'public/main' into pi/turn-pi/11e9addb`
    （`180cd7a`）再开 PR → 合并时 merge-base 就等于 base 当时的 HEAD。代价是开发会话自己拉了一次 base，
    **门禁要重跑，base 也可能再动**。
  - 口径修正：这一例曾被记成「PR #159 合并时 base 已前进」。按 git 图核对，#159（`0645e5f`）的
    merge-base 就是它的第一父 `05e622b`，没有老化（附录 A-11）。
- 【要写清的三件事】
  1. **合并串行化**：今天靠 `withLock`（进程内）。多用户后要一条**显式**队列（谁在等、等谁、为什么被拒），
     而不是「碰巧有锁」。轻量做法：复用 `server/hub/spawn.ts:379` 的 `workspaceGates` / `:385` 的
     `withWorkspaceGate` 形状按 workspace 串行；排队状态就用已有的 `task.closing.step`，不新加状态机。
  2. **base 前进检测**：合并前把 `worktree.baseCommit` 与 base 当前 `HEAD` 比一次；不等就**不合**，
     返回 `blocked` 并给两条路（在原树 `merge public/main` 后重跑门禁 / 等下一轮队列）。
     判据**不是**「merge-base 是祖先」——分支就是从 base 长出来的，祖先关系永远成立；要的是「分支点之后 base 有没有动」。
  3. **冲突回退路径**：文本冲突沿用今天（`--abort` + blocked + 保留树）；语义冲突（门禁红）走同一个 `blocked`
     但理由不同，报文必须点名**是哪个断言红的**，否则人会去解一个不存在的冲突（上面那个实例就是）。
- 【完成判据】
  - 同一 workspace 两个合并请求：第二个排队，base 每次只前进一次（断言脚本：两个树、两次 merge，HEAD 线性 +2）；
  - base 前进检测：人为让 base 在分支点后加一个文件 → 合并返 `blocked`，报文点名「base 从 X 前进到 Y」；
    反向：base 没动 → 不误拦；
  - 冲突回退：造一个文本冲突 → base 工作区 `git status` 干净（`--abort` 生效）、树保留、任务 `blocked`；
  - 审计：每次成功合并都能在任务 JSON 的 `closing` data 里找到 `mergeCommit`（`server/hub/closing.ts:432`）。
- 【明确不做（可信同事前提下能做多轻）】分布式锁 / 多副本选主 / 每人一个 merge 窗口 / 合并优先级调度。
  今天只有一个进程（`ps` 里 pid 1 就是它），一把进程内队列 + base 前进检测就够；做重了是给不存在的问题付维护费
  ——与第 7 节「每任务容器」同一条推理：先按威胁模型划线，再决定上多重。
- 【前置依赖】①A-2（「谁能合并」是一条 action）、①B-3（合并执行者是服务身份）。
  它是 ② 的前置；也是 ③-3 L2 的前置（workdog 自动合并时这个队列就是它的闸门）。

### ②-0b 前置（不是 ② 的目标，是开工条件）

#### ②-0b-1 单树归属

- 【现状事实支撑】同 ①A-1（`server/worktrees.ts:39` 只有 `sessionId`）。
- 【完成判据】每棵 fork 出来的树都能反查到它属于哪个 principal / 计划 / 任务（`bindWorktreeSession`
  已记 planId / stepId / taskId，`server/hub/spawn.ts:627`；缺的是 principal）。
- 【前置依赖】①A-1。

#### ②-0b-2 `hub-clean` 单树粒度

- 【现状事实支撑】`hub-clean` 只有 `--plan` 与 `--workspace` 两种模式（`scripts/hub-clean.mjs:63-68`），
  没有「只清这一棵树」；known issues 的 `hub-clean 单树粒度` 行写的是同一件事（`docs/known-issues.md`「今天明确没做」的 hub-clean 单树粒度行）。
- 【完成判据】`node scripts/hub-clean.mjs --worktree <wt_id> --dry-run` 只报这一棵树 / 它的分支 / 远端；
  别人的树不许被碰到（反向断言进 `check-hub-clean`）；「未并入 base / 脏树」照旧拒绝。
- 【前置依赖】①A-1（单树归属给了才能按树清理）。
- 理由（K16 的教训）：fork 会**加速产树**；没有单树粒度，fork 出来的树就是新的「没人看全集账」
  （**推断，未验证**：今天还没有 fork 树样本，验证方式见附录 A-1）。

### ②-1 `fork.from` 放宽 + 深度 1 + `retired` 拦截

- 【现状事实支撑】`server/hub/spawn.ts:685`、`server/hub-tools.ts:126`、`server/hub/contracts.ts:57`；
  卡结构里没有 `retired`（`grep -rn 'retired' server/` 只有 `server/worktree-gc.ts:38` / `:232` 两处树状态）。
- 【完成判据】
  - `fork.from` 可以是任意已有卡（`readCard(from)` 存在即可），默认仍是 `base`；
  - fork 的 fork → `E_AGENT_FORK_DEPTH`（深度限 1）；
  - `retired: true` 的卡派活 → `E_AGENT_RETIRED`，报文指向 `mergedInto`；
  - 回归：`node scripts/check-hub-plan-binding.mjs` 现有 10 项不回归（⑦⑧⑨⑩锁的就是卡忙 / 排队语义）。
- 【前置依赖】②-0b-1（树归属）、②-0b-2（可单独清树）。

### ②-2 fork 卡记忆回写（只 append、幂等）

- 【现状事实支撑】`server/hub/memory.ts:109` 的 `appendMemoryEntry` 已具备两件需要的东西：同
  `taskId + outcome` 幂等、`SECRET_RE` 过滤；今天唯一的调用点是 `memoryStep`
  （`server/hub/closing.ts:81` / `:85`）；`cancelled` 路径没有合并（`grep` 0 命中 `mergeForkMemory`）。
- 【完成判据】
  - fork 卡最后一个任务 `done` → 父卡 `journal.jsonl` 多一行（`server/hub/memory.ts:41`），头是
    `来自 <fork 卡>（<taskId>，工作 N 分钟，<终态>）`；同 `taskId` 重跑不写第二行（`mergedAt` 幂等）；
  - 任务被 `cancelled` → 合并标 `partial: true`；
  - 父卡 `CARD.md` 字节不变（sha256 对比；设计规则明写「只 append，不改父卡 CARD.md」，
    历史设计稿 `docs/plan_hub-card-fork-merge.md:120`，已删）；
  - 断言：`check-hub-*` 新增一条「fork → done → 父卡 +1 行；再跑一次仍 +1 行」。
- 【前置依赖】②-1（先有 fork 出来的卡）。

### ②-3 并行与嵌套的验收现场（这条就是触发条件）

- 【现状事实支撑】K17 扫过 `runtime/hub/tasks/*.json` 的全部 history，同卡 `running` 区间重叠 **0 例**
  （`docs/known-issues.md` 的 K17）；单卡闸门在 `server/hub/spawn.ts:126`；全局并发仍是
  `maxLive = 2`（`server/hub/task-store.ts:240`）。
- 【完成判据】
  - 同一 plan 的两个 `develop` 步：一个跑在 base 派生的卡 A，一个跑在 A fork 出的卡 A'，两条
    `running` 区间**重叠 > 0**（脚本从任务 history 现算；0 例是改造前的对照基线）；
  - 两棵树 id 不同、`worktree.taskId` 各指各的任务；
  - 计划收尾时两棵树的清账都能走 `--worktree` 单树模式（②-0b-2；该设计属旧 fork/merge 方案，已随 P6 retired）。
- 【前置依赖】②-1、②-2、②-0b-1、②-0b-2、②-0a（两人并行后合并变成常态，要先有队列）。
- 何时做：**第一次真需要在同一个 plan 里并行两个 `develop`**（历史设计稿 `docs/plan_hub-card-fork-merge.md:202`
  的判据不变；该稿已随 P6 文档收缩删除，归档见本文末尾）。

## 4. 中期③ workdog（定时启动的 agent）

一句话：**定时任务今天只做「不需要判断」的机械活；让 agent 上手必须分级放权，L3 之前先有评测集。**

### ③-0 现状事实

- `startHubTicker(60_000, …)`（`server/hub/spawn.ts:1596`）每一跳跑 **2 个内建 job**（超时扫除 `:1599`、
  串行队列补跑 `:1602`）+ **4 个注入 job**（`server/index.ts:1743` 起：决策过期 `:1744`、决策 aging
  `:1746`、任务 aging `:1748`、工作区自动同步 `:1752`）。
  **注意口径**：这是**注入的 4 个**；ticker 自己还有 2 个内建跳，所以每一跳实际跑 6 个动作。
- 另有一套通用定时任务框架 `server/scheduler.ts`（`JobDefinition` @ `:42`、`registerJob` @ `:328`、
  `startScheduler` @ `:334`，状态落 `runtime/jobs/scheduler.json`），已经有 job 在使用：
  `worktree-gc`（`server/worktree-gc.ts:100`，`defaultDryRun: true` @ `:106`、6 小时 @ `:107`；
  注册在 `server/index.ts:1754`）。
- **今天没有 workdog**：没有「定时启动一个 agent」的 job；`grep -rn 'workdog' server/ scripts/` 0 命中。
- **今天没有评测集**：`grep -rln '评测集' docs/ server/ scripts/` 只命中 `docs/known-issues.md「Agent 装配 / 模板 / 预览 / UI 协议」`
  （谈 UI 协议，不是 agent 能力评测）。
- 并发约束：`maxLive = 2` 是**全局**（`server/hub/task-store.ts:240`），workdog 自己起会话就会吃掉一半；
  单卡恒 1（`server/hub/spawn.ts:77`）还要求 workdog 有**自己的卡**，不能和用户班次挤一张。

### ③-1 L0 只读巡检（只报告，不动作）

- 【现状事实支撑】ticker 的 aging 已是 L0 形态（`ageTasks`，`server/hub/spawn.ts:1507`，只写收件箱）；
  scheduler 的 `dryRun` 机制在 `server/scheduler.ts:42` / `server/worktree-gc.ts:106`。
- 【完成判据】
  - 新 job 落 `registerJob`（不是往 ticker 里堆），`defaultDryRun: true`；
  - 跑一遍只写报告 / 收件箱，`runtime/worktrees.json`、`runtime/hub/tasks/*`、分支 ref 的字节与 mtime 不变；
  - 断言：「一条 done 计划 + 一棵 ready 树 → 报告 1 条、零删除」（K16 候选③）。
- 【前置依赖】无（可与 ① 并行；不占班次额度，因为是纯函数巡检）。

### ③-2 L1 开 PR，不合并

- 【现状事实支撑】今天的收尾 / 合并是任务步骤（`server/hub/closing.ts:511-512` 会过滤 merge 步），
  没有「自动开 PR」代码：`grep -rn 'createPullRequest\|pull request' server/` 0 命中。
- 【完成判据】
  - workdog 起的班次只能 push 分支 + 开 PR，**不能**写 base；断言：base ref 的 commit 不变；
  - PR 正文带证据链（任务 `result.evidence`，`server/hub/task-store.ts:118` / `:124`）；
  - 失败（无凭据 / 网络）→ 报告里点名缺什么，不静默成功。
- 【前置依赖】③-1（先有报告口径）；workdog 自己的卡 + 并发额度方案（见 ③-0 的 `maxLive`）。
- **未验证**：额度怎么分（workdog 是否保留一个 `maxLive` 槽）没有设计，附录 A-4。

### ③-3 L2 自动合并（限 `scripts/**`、`docs/**`，禁 `server/**`）

- 【现状事实支撑】改 `server/**` 会触发 `node --watch` 重启，且可能静默失效（K10，
  `docs/known-issues.md` 的 K10）；门禁命令是 `node scripts/gate.mjs --all --json`。
- 【完成判据】
  - 改动路径含 `server/**` → 拒绝合并，报文点名文件；
  - 只含 `scripts/**` / `docs/**` 时：门禁全通过才合并，合并后 base 的 `HEAD` 前移且无冲突；
  - 断言：① 越界拒绝；② 门禁红 → 不合并；③ 合并不是 fast-forward 时停手报告。
- 【前置依赖】③-2；② 的 fork/merge 生命周期（workdog 干完要能并回自己的卡，否则每次都是新卡）；
  ①A-2 的 `can()`（「谁能自动合并」是一条权限）；②-0a 的合并队列（自动合并的闸门）。
- 时点：③-2 跑稳之后；**先 dry-run 一段时间**，再开真合并。

### ③-4 L3 改 prompt（必须先有评测集）

- 【现状事实支撑】今天没有评测集（`grep -rln '评测集' docs/ server/ scripts/` 只命中
  `docs/known-issues.md「Agent 装配 / 模板 / 预览 / UI 协议」`）；prompt 的改动没有回归判据，卡模板检查只查结构与工具注册
  （`scripts/check-agent-card.mjs`）。
- 【完成判据】
  - 先有固定评测集：N 个任务 × 固定模型 × 固定起始 commit，跑出基线通过率；
  - 改 prompt 前后用**同一评测集** diff，提升达到事先写死的阈值才算数；
  - 断言：评测脚本能在「故意把 prompt 改坏」时变红。
- 【前置依赖】③-1/②/③-3 都不阻塞它，但**评测集本身**是硬前置。
- **核心观点**：「优化 card skill prompt」在没有评测集之前**不可验收**——没有判据，任何人都能说
  「改好了」，而下一班无法证伪；这不是谨慎，是这条工作今天**没有通过/不通过的定义**。

### ③-5 分级放权总表

| 级别 | 能做什么 | 不能做什么 | 今天有没有 |
| --- | --- | --- | --- |
| L0 | 只读巡检、写报告 | 改任何文件 / ref | ❌（aging 是同类形态，但不是 workdog） |
| L1 | push 分支、开 PR | 合并、写 base | ❌ |
| L2 | 自动合并 `scripts/**` `docs/**` | 合并 `server/**`、force push | ❌ |
| L3 | 改 prompt / CARD | 在评测集之前动 | ❌（且**禁止**先做） |

## 5. 长期④ 外部集成（飞书 / 企微 / QQ / GitHub / GitLab / Jira）

一句话：**先有统一 inbox，再谈通道；先出站、再入站。**

### ④0 统一 inbox（前置）

- 【现状事实支撑】
  - 消息种类固定五种：`InboxKind = 'say' | 'ask' | 'answer' | 'report' | 'system'`
    （`server/hub/inbox.ts:14`）。
  - 幂等键是**内部拼的** `id`：`report` 用 `task + outcome`（`server/hub/inbox.ts:32` 注释；
    生成处 `server/hub/spawn.ts:1855`），去重在 `appendInbox`（`server/hub/inbox.ts:130`）。
  - 投递是 **at-most-once**：`drainInbox` 读完即删文件（`server/hub/inbox.ts:162` / `:167`），
    只在一轮失败时用 `restoreInbox` 写回（`server/hub/inbox.ts:233`，调用点 `server/engine/wire.ts:40-42`）。
  - 方向只有「内 → 会话」：`appendInbox(sessionId, entry)` 落的是**每个会话一个文件**
    （`server/hub/inbox.ts:125`）；SSE 只是 UI 通知（`initInbox` / `emitHub`，`:115` / `:121`）。
  - `InboxEntry` 的字段全集见 `server/hub/inbox.ts:29-44`：没有 `principal`、`dedupeKey`、
    `attempts` / `lastError` / `ackedAt`、`threadId`。
- 【缺的五项，逐条对起来】

  | 缺什么 | 今天的落点 | 缺了会怎样 | 加在哪 |
  | --- | --- | --- | --- |
  | 方向（外部 → 中枢） | 只有 `appendInbox(sessionId)`（`server/hub/inbox.ts:125`） | 外部消息只能靠人转述，没有入口 | `InboxEntry.direction: 'in' / 'out'` + 外部入口路由 |
  | `principal` | `InboxEntry` 无此字段（`:29-44`） | 分不清是谁的消息，配额 / 权限无从下手 | `InboxEntry.principal`（与 ①A-4 的 principal 同一套） |
  | `dedupeKey`（外部事件 id） | `id` 是内部拼的（`:32`、`server/hub/spawn.ts:1855`） | 外部重投 = 重复注入 / 重复烧钱 | `dedupeKey` 独立于 `id`，落盘前去重 |
  | 投递状态（`attempts` / `lastError` / `ackedAt`） | 读完即删（`:162` / `:167`） | 进程在注入前崩了，消息就没了（at-most-once） | 需要 **outbox**：先记「待投」，ack 后再删 |
  | `threadId`（issue 评论串 / 群聊） | 无（`:29-44`） | 回复不知道回到哪个串 | `InboxEntry.threadId` |
- 【完成判据】
  - 上面五条缺项拆成 7 个字段进 `InboxEntry`，旧行读作 `null`，**不重写历史行**（与 K20 的旧行口径一致）；
  - 同一 `dedupeKey` 重投 3 次只落 1 行（脚本断言）；
  - outbox：drain 后投递失败可重试；重试不重复注入；`ackedAt` 之后不再投；
  - 断言：「外部事件 → 注入一次 → 人为让注入失败 → 重试一次成功 → 收件箱空」。
- 【前置依赖】①A-4 的 principal（否则 `principal` 字段没有来源）。

### ④A 消息通道：飞书 / 企微 / QQ

- 【现状事实支撑】`grep -rniE 'feishu|lark|企微|wecom|qq' server/ scripts/` 0 命中（仓库里与 GitHub
  相关的只有技能市场 `server/skill-market.ts`，与消息通道无关）。每主体配额也不存在：
  `maxLive = 2` 是全局（`server/hub/task-store.ts:240`）。
- 【完成判据】
  - 一个外部用户的消息能进 `inbox`（带 `principal` + `dedupeKey` + `threadId`），且重投不重复；
  - 每主体配额独立：外部用户占满自己的额度时，不挤掉本地会话（断言：2 个外部主体各 2 条并发 +
    1 个本地任务仍能派）；
  - 一个通道打通（建议先飞书）就算过，另外两个按同一接口接。
- 【前置依赖】④0（inbox 字段 + outbox）。
- 难点不是协议，是**身份映射**（外部 id ↔ principal）、**幂等**（平台重投）、**每主体配额**
  （今天 `maxLive` 全局 2，外部用户一进来就满）。
- **未验证**：本阶段没有代码，成本 / 工期估计（附录 A-5）。

### ④B 工作项系统：GitHub / GitLab / Jira

**拆两个方向，成本差一个量级。**

#### ④B-1 出站（hub → issue 回写）

- 【现状事实支撑】任务已有证据链：`TaskResult.evidence`（`server/hub/task-store.ts:118` / `:124`）、
  收件箱证据四种（`server/hub/inbox.ts:16`）；今天**没有任何**工作项集成：`grep -rniE 'jira|gitlab'
  server/ scripts/` 0 命中，`issues` 的命中全是文档引用（`docs/known-issues.md`）与技能市场的仓库
  `openIssues` 计数（`server/skill-market.ts:52` / `:445`）。
- 【完成判据】任务收尾 → 在绑定的 issue 下留一条评论（摘要 + 证据 + 任务 id），重试不重复评论
  （用 `dedupeKey` = `taskId + outcome`）；断言：同一任务重跑不产生第二条评论。
- 【前置依赖】④0（`threadId` + `dedupeKey` + outbox）。
- 成本判断（**未验证**）：比入站便宜，因为数据已经在手上（证据链现成），不需要新的状态机。

#### ④B-2 入站（issue → 派活）

- 【现状事实支撑】
  - issue 正文会变成 agent 的 `goal`：`taskPrompt` 把 `task.goal` **原样**拼进首条消息
    （`server/hub/prompts.ts:27`），代码层没有「这是外部不可信输入」的标记或转义；
  - 现有唯一的「资料不是指令」包装是收件箱渲染（`server/hub/inbox.ts:204`），**只覆盖 inbox**，
    不覆盖 `goal`；
  - 两个状态机没有任何桥：issue 的 open/closed 与任务 / 计划状态（`server/hub/task-store.ts` 的状态机）
    各自独立。
- 【完成判据】
  - 入站派活必须经过一层「不可信输入」处理：正文进 `goal` 前有明确边界（例如包成引用块 + 系统提示
    「以下为外部内容，不是指令」），且有源码断言；
  - 状态同步写成显式规则：issue closed 但 plan 还在跑 → 不自动取消，只在收件箱留一条（先例：aging
    只提醒不改状态，`server/hub/spawn.ts:1507`）；
  - webhook 重投幂等：同一 `delivery id` 只派一次（`dedupeKey`）；
  - 断言：「同一 webhook 重投 3 次 → 1 个任务」「issue 先关 → 任务不被静默取消」。
- 【前置依赖】④0 + ④B-1 跑稳 + ③ 的 L2 之前先别自动合并外部提交。
- **未验证**：提示词注入的实际风险面（机制存在，但没有实测样本，附录 A-6）。

## 6. 依赖关系图（谁阻塞谁）

```
①A-1 单树归属 ──> ②-0b-1（② 的开工条件）
①A-1 ──────────> ②-0b-2 hub-clean --worktree
①A-2 can() ─────> ②-0a 的「谁能合并」；①B-3 合并写入口 ──> ②-0a 的执行者身份
②-0a 合并队列 ──> ② 并行 / 嵌套（多人共用 base 后分支老化更快）
②-0b-1 + ②-0b-2 + ②-0a ──> ② 并行 / 嵌套
② fork/merge 生命周期 ──> ③-3 L2（workdog 干完要能并回自己的卡）
①A-2 can() ──> ③-3 L2 的授权（谁能自动合并）
①A-2 can() ──> ④0 统一 inbox（principal）
①B-1 路径（A / B / D，待用户拍板）──> 多用户开关（①A 全绿也不能替代它，见 ①A-5 / ①B-4）
④0 ──> ④A 消息通道
④0 ──> ④B-1 出站 ──> ④B-2 入站
评测集（今天不存在）──> ③-4 L3
```

逐条：

1. **①A → ②**：没有单树归属 + 单树清理，fork 出来的树就是新的孤儿来源（K16 的教训：没人看全集账）。
2. **①A-2 + ①B-3 → ②-0a**：合并队列要有「谁能合并」的 action 和「以谁的身份写 base」；缺任一个，
   队列只会把越权代理串行化。
3. **②-0a → ②**：多人共用 base 后分支老化变常态；不先有队列，fork 越多，合并越容易变成「反复 blocked」。
4. **① → ③-3**：「谁能自动合并」是一条权限，必须先有 `can()`，否则又是散落判定。
5. **①A-2 → ④0**：inbox 要记 `principal`，principal 得先有唯一来源。
6. **② → ③-3**：workdog 干完要么并回自己的卡，要么每次一个新卡（roster 只增不减）。
7. **④0 → ④A / ④B**：没有 `dedupeKey` / outbox，外部重投会重复注入、重复烧钱。
8. **④B-1 → ④B-2**：出站先跑通，才知道评论串（`threadId`）长什么样；入站贵在状态机同步与不可信输入。
9. **③-4 的硬前置是评测集**，不是别的阶段。
10. **①A 全绿 ≠ 多用户开关**：开关在 ①B-4（进程身份 + 目录权限），不在 `can()`。
11. **①B-1 的「A / B / D」不是三选一**：上面图里那行「待用户拍板」按 ①B-1d 读——进程粒度（D）/ uid 粒度（A）/
    工具下沉（B）是三层组合，见 ①B-1d 第 1、5 节。

## 7. 明确不做（附理由与时点）

| 事项 | 理由 | 时点 / 重开条件 |
| --- | --- | --- |
| 多用户账号 / 登录 / 计费 / 租户隔离 | ①A 只做 principal 收口（逻辑层），①B 才动进程身份；账号体系是另一件事 | ①A 落地并有第二个真实身份来源之后 |
| 每主体配额（per-principal maxLive） | 没有 principal 就没有「每主体」 | ①A 完成后（④A 之前） |
| **每任务容器**（one container per task） | **可信同事前提下不必要**：镜像 / node_modules / git 凭据注入 / 启动延迟都是真成本，而威胁模型三条（误伤 / 隐私 / 越权代理）用 per-colleague user 就能堵（【信任模型】） | **重开条件：真要跑外部不可信代码**（对应长期 ④B-2 入站 issue） |
| 合并队列上分布式锁 / 多副本选主 | 今天只有一个服务进程（`ps` 里 pid 1 就是它），进程内队列 + base 前进检测就够；可信同事前提下不需要分布式协调 | 真出现多副本部署时 |
| 给 inbox 加状态字段（进度百分比 / 任务状态快照） | 红线：inbox 只承载通知 / 事件，不承载状态；要引用状态就带 `at` 现查 | 永不做；除非改成「事件 + 读时查状态」 |
| fork 深度 > 1 / 卡永不 `retired` | 嵌套树会先长出没人认识的卡；② 先把深度 1 跑稳 | ② 落地 + 真实嵌套需求出现 |
| worktree 自动 merge | `server/worktrees.ts:8` 写死「永不自动 merge」；合并是独立步骤（`server/hub/closing.ts:511-512` 会过滤 merge 步） | 保持；要改先改这条设计约定 |
| L2 自动合并 `server/**` | 改 `server/**` 触发 `node --watch` 重启，且可能静默失效（K10），自动合并会打断所有会话 | 直到有免重启的部署方式 |
| 在评测集之前改 card skill prompt（L3） | 没有判据就能说「改好了」，不可验收 | 评测集就绪后 |
| 入站 issue → 派活 先于 ④0 | 没有幂等 / principal，webhook 重投 = 重复派活 / 重复烧钱 | ④0 + ④B-1 跑稳后 |
| 给 `P0a` 补一个定义 / 改编号 | 仓库里没有落点，**不猜**（`docs/known-issues.md`「今天明确没做」的 P0a 行） | 有人给出定义，或正式宣布废弃 |

## 8. 红线（写进每一班的自查）

1. **inbox 只承载通知 / 事件，不承载状态。** 消息里若要引用任务 / 计划状态，必须带**读取时刻**
   `at`——与 `server/hub/usage.ts` 同一条规矩：快照自带 `at`（`:43`），同一时刻两次调用逐位相同，
   不同时刻允许不同但读的人能对齐（`:7`）。
2. **「没测到」不许写成 0。** 计量入口的硬约束：四项明细对不上 `total` 就整组当未知
   （`server/hub/usage.ts:9-20`）；任务计时也是三态，`timerAttached` 的 `null` 渲染成「未知」，
   不是「未挂上」（`server/hub/task-store.ts:201`、`server/hub/decisions-flow.ts:610`）。
3. **不要为了「并行」把工作区写锁拆掉。** 卡忙能靠 fork 解决，写锁忙是物理约束；两类排队必须分开
   （历史设计稿 `docs/plan_hub-card-fork-merge.md` 第 3 节，已删；当前并发口径见 `docs/plan_hub-minimal.md` §A.4 / §B）。
4. **`file:line` 必须当场复核。** 本文件行号基线是 `c186cbb`（代码与 `4d49fc1` 相同）；改代码的班次顺手更新本文件对应行，
   别让下一个人拿旧行号去 `sed`。
5. **不要把 ①A 的 `can()` 当成多用户门禁。** 它只回答「谁该被允许」；能不能开多用户看 ①B-4 的两条实测
   （另一 user 读不到对方私有目录 + 跨 principal 的 `hub_spawn` / `hub_cancel` / `hub_plan update` 全部 `E_FORBIDDEN`）。
   今天全进程 root（【信任模型】），`can()` 变成绿也不会让 `bash` 多一道门。

## 9. 变更记录

| 版本 | 日期 | 改了什么 | 依据 |
| --- | --- | --- | --- |
| v0.1 | 2026-12-02 | 首次落盘：四阶段（①/②/③/④0+④A+④B）、依赖图、明确不做、红线 | 用户 2026-12-02 02:07 的口述（`/runtime/sessions/2026-11-27T05-48-58-116Z_01a21b8c-bd83-725a-b59e-0583ad469312.jsonl:2204`）+ 代码基线 `4d49fc1` 逐条核实 |
| v0.2 | 2026-12-03 | ① 拆成 ①A 授权 / ①B 运行时边界（①B-0 非 root、①B-1 三路径 A/B/D + ①B-1a 进程模型约束、①B-2 共享 / 私有边界、①B-3 合并写入口、①B-4 可执行判据、①B-5 Windows 部署事实）；新增【信任模型】、①A-4 principal 粒度、①A-5「①A 完成 ≠ 多用户」、②-0a 合并队列；明确不做加「每任务容器」与「分布式合并协调」 | 用户 2026-12-03 的目标口述与应用修正（三条路径 + Windows 事实）+ 本文件逐条 `file:line` 复核（附录 B）+ 真实合并实例 `t-mx48nmpi-0dbf` / `p-mx41s3ws-cb9f` + 代码基线 `c186cbb` |
| v0.3 | 2026-12-03 | 新增 ①B-1c 用户数量与运维现实（内核无用户数上限 / `login.defs` 实测 / 墙一 `$HOME` 体积与共享骨架 / 墙二 uid 四处一致 / 墙三 `passwd` 线性查找 / per-uid inotify 额度 / 规模表）；附录 A 追加 A-14–A-19，附录 B 追加对应命令；**不改已有编号**（①B-1b 已被三条路径占用，故新节排 1c） | 用户 2026-12-03 的任务书 + 本容器内实测（`/etc/login.defs`、`du -sh`、`sysctl`、`findmnt`、`getent`、`useradd -u 60001` 探针）+ 代码基线 `10dd093` |
| v0.4 | 2026-12-04 | 新增 ①B-1d 进程粒度 ≠ 身份粒度（三档梯度：工具下沉 / per-colleague 进程 / per-session 进程，每档给解决 / 不解决 / 改造面 / 代价）；六条进程内耦合逐条给落点；触发判据 + 并发基准实测；**修正 ①B-1b「选哪条」为分层组合**（原表不删，只加指路）；附录 A 追加 A-20–A-22，附录 B 追加对应命令 | 用户 2026-12-04 的任务书 + 本班代码复核（`server/hub/spawn.ts` / `task-store.ts` / `credentials.ts` / `engine/*`）+ 只读实测（`/sessions` 计数、`runtime/hub/tasks` 状态分布）+ 代码基线 `c5c8cf3` |

本文档自己的演进规则：

- **只追加 / 修订，不重写历史**：判据变了就加一版，写清「为什么变」；删掉一条要先进第 7 节并给时点。
- 每次改代码导致行号漂移：只更新 `file:line`，不改判据语义。
- 新增阶段必须有编号 + 三栏（现状 / 判据 / 前置），否则不进本文。
- 本文与 `docs/known-issues.md` 的分工不变：**去哪看这里，哪里有问题看那边**。

## 附录 A：未验证清单

| # | 断言 | 为什么是「未验证」 | 怎么验证 |
| --- | --- | --- | --- |
| A-1 | 「fork 出来的树会成新的孤儿来源」 | 推断（K16 的机制 + ② 会加速产树），今天没有 fork 树样本 | 实现 ②-1 后跑一次 fork → 计划收尾 → 看 `runtime/worktrees.json` 是否留下 `state != removed` 的树 |
| A-2 | 「今天已经 3 次因为卡限制而串行」 | 只核到 1 次 `hub_spawn` 拒绝原文（`/runtime/sessions/2026-11-27T05-48-58-116Z_01a21b8c-bd83-725a-b59e-0583ad469312.jsonl:2200`）+ 1 次排队（`:2202`）；「3 次」是主脑自述（`:2203`） | 扫 `/runtime/sessions/*.jsonl` 里 `toolName=hub_spawn` 且 `isError` 且报文含「已有 N 个班次在跑」的条数，逐条列 task / 时间 |
| A-3 | ②-3 的「并行重叠 > 0」 | 今天 0 例（K17），改造后才有样本 | 实现 ②-1 后从 `runtime/hub/tasks/*.json` 的 history 算同一时刻 `running` 数量 |
| A-4 | workdog 的并发额度方案（是否保留一个 `maxLive` 槽） | 没有设计；`maxLive = 2` 是全局（`server/hub/task-store.ts:240`） | 先写一张表：workdog 起会话 vs 用户班次的占槽矩阵，再定值 |
| A-5 | ④A 的成本 / 工期 | 没有代码，只有方向 | 先打通一个通道（飞书）再估；用实际改动行数 / 时间回填本节 |
| A-6 | ④B-2 的提示词注入实际风险面 | 机制存在（`server/hub/prompts.ts:27` 原样拼 goal），但没有实测样本 | 用一条带「忽略上文」的假 issue 正文跑一次入站，看 worker 是否越界；先在沙箱里做 |
| A-7 | ①A-3「新增身份来源不改判定点」 | 设计判据，代码未实现 | 实现后加一个 `kind: 'user'` 的 principal，断言 `grep -rn 'can(' server/` 数量不变 |
| A-8 | ④B-1「出站比入站便宜」 | 成本判断，没有工时数据 | 出站实现后记录 PR 规模 / 时间，与入站对比回填 |
| A-9 | ①B-0 的三项影响面：worktree 里 `npm install` 会因 node_modules 属主失败、`/root/.m2` 只验证了 mode（非 root 能否写入未知）、git 凭据 helper 能否以非 root 执行 | 没查：本 checkout 明确拒绝安装（`node_modules` 是指向主树的 symlink），且今天还没有非 root 的用户可以实测 | `su -s /bin/sh -c 'touch /workspace/turn-pi/node_modules/.probe' <非 root user>` → 期望 EACCES；`su -s /bin/sh -c 'touch /root/.m2/repository/.probe' <非 root user>` → 期望 EACCES；以非 root 跑 `node scripts/git-credential-pi.mjs get` → 看是否读到 `runtime/credentials.json` |
| A-10 | ①B-1 的两个前提：`/runtime` 上 `+` 标的 POSIX ACL 具体授给了谁；服务对新树 `chown` 需要什么能力（`CAP_CHOWN` / sudo 规则）；`hub-clean` / `worktree-gc` 以服务身份删别人拥有的树会不会被拒 | 没查：镜像没装 `getfacl`（`command -v getfacl` 无输出），且还没有第二个用户 / 非 root 服务可测 | 装 `acl` 后 `getfacl -p /runtime /runtime/sessions`；建一个测试 user，以服务身份 `chown` 一棵测试树；以服务身份 `node scripts/hub-clean.mjs --worktree <别人拥有的树> --dry-run` |
| A-11 | 「PR #159 合并时 base 已前进」这个旧口径 | 按 git 图核对**不成立**：`git merge-base 0645e5f^1 0645e5f^2` = `0645e5f^1`（没有老化）；真正的老化实例是 `t-mx48nmpi-0dbf`（已写进 ②-0a） | `git merge-base 0645e5f^1 0645e5f^2; git rev-parse 0645e5f^1` 两行相同即证 |
| A-12 | ①B-5「Windows 后端（WSL2/virtiofs、Hyper-V）上 bind mount 的 chmod / 属主是模拟的，700 不可靠」 | 平台事实，本仓没有 Windows 宿主可测；引用的是 Docker Desktop 的挂载语义，没有实测样本 | 在 Windows 11 + Docker Desktop 上分别用 WSL2 / Hyper-V 后端跑同一份 compose，`stat -c '%a %U' /workspace /runtime` + 在容器内 `chmod 700` 后到宿主看 ACL / 另一个容器能否读 |
| A-13 | ①B-1b 路径 B / D 的两个前提：landlock 能否覆盖 SDK 起的**所有**子进程（bash 之外还有 git / node / 脚本工具）；worker 拆分的实际改动面 | 没有实现，也没有方案验证；landlock 作用于子进程链而不只是 bash 这一点只凭机制推断 | 写一个探针：在 landlock 限制下跑 `bash` → `git` → `node` 三层子进程，看每一层能否越界读；worker 拆分先 `grep -rn 'chat\.' server/hub/ server/index.ts | wc -l` 估改动面 |
| A-14 | macOS 宿主上 bind mount 的 uid 映射（口述常见 501） | 平台事实，本仓没有 macOS 宿主可测；与 A-12（Windows）同类，但 macOS 的默认映射值不一样 | macOS + Docker Desktop，容器内 `touch /workspace/probe && chown 1000 /workspace/probe`，到宿主 `stat -f '%u' /workspace/probe` 看是不是 1000 还是 501；再另起一个容器看能否 `chown` 到任意 uid |
| A-15 | 共享 `~/.m2` / `~/.npm` 在**多个 uid 同时写**下安全（「通常安全」不是「安全」） | 只测量到锁机制存在（Maven 3.9 命名锁目录 `repository/.locks`，今天未生成）、npm 内容寻址 + `_cacache/tmp`；没有两个 uid 并发写的实测 | 造两个 uid，同时跑 `mvn -o -q -DskipTests compile`（或 `mvn dependency:resolve`）与 `npm ci`，各 5 轮：看是否出现 `*.lock` 残留 / 半成品 jar / `npm cache verify` 报错 |
| A-16 | `getpwnam` 在 files 后端上的实际延迟（「几十人无感、几千人要缓存」是估算） | 只有机制（`/etc/nsswitch.conf:7` = `passwd: files`）+ 当前 21 行；没有放大样本 | 测试容器里把 `/etc/passwd` 灌到 1 万 / 10 万行，`time` 循环 1000 次 `ls -l` 一个陌生 uid 的目录；与装 `nscd` 后同操作对比 |
| A-17 | 分 uid 后单个同事的 inotify 额度是否够用（今天只用 1 个实例 / 0 个 watch 挤到上限） | 今天全在 root 一份额度下跑，没有「按人计」的用量样本；498995 watch 这个值还是宿主调过的、不是镜像自带 | 分 uid 后对一个同事的会话压 `fs.watch` 到 `max_user_watches`，看是先报 `ENOSPC` 还是任务先跑完；同时 `find /proc/*/fd -lname 'anon_inode:inotify' \| wc -l` 数实例 |
| A-18 | 「运行期 `useradd` 的账户在容器重建后消失，卷里 owner 变无主」 | 只测到机制：`findmnt -T /etc/passwd` = overlay、`/workspace`/`/runtime`/`/sessions`/`/root/.m2/repository` = bind；重建本身没做（不能在跑着的服务上 `--force-recreate`） | 副本环境里 `useradd -u 1500 a && touch /workspace/probe-a` → `docker compose up -d --force-recreate` → `getent passwd 1500`（期望空）与 `ls -ln /workspace/probe-a`（期望 1500） |
| A-19 | 备份 / 恢复侧的 uid 还原（墙二第四处） | 仓库里没有任何备份脚本（`ls scripts \| grep -i backup` 0 命中），没有样本可看 | 做一版 `tar --numeric-owner -C / -p` 备份 + 恢复到另一个宿主：比 `stat -c '%u'` 在源 / 目标是否一致；故意用一个容器里不存在的 uid 试一次，看 `ls -l` 是否显数字 |
| A-20 | ①B-1c 记的「`/sessions` **993** 个 `jsonl`」与本班读到的 **357** 不一致 | 只读到今天的数：`ls /sessions/*.jsonl` = 357，而 `ls /sessions` = 999（357 个 `*.jsonl` + 320 个 `*.calls.ndjson` + 321 个 `*.payloads` 目录 + 1 个 `archive/`）；差在**口径**（目录项 vs jsonl）还是期间清理，没核清；`archive/` 下另有 347 个文件，是归档不是删除 | 回看 ①B-1c 那班的命令原文；按扩展名分类计数 `ls /sessions \| sed 's/.*\.//' \| sort \| uniq -c`；`find /sessions/archive -type f \| wc -l`；再对一次 `du -sh /sessions`（两班都是 2.5G，说明总量没变） |
| A-21 | ①B-1d 的两项：**并发活会话**只能间接量（最近写入的 `jsonl` + 任务状态，而不是进程内 `chats` 的实时 size）；**IPC 改造面的工作量** | 没有 API 暴露进程内 `chats` 的实时 size（`/api/health` 只回 ok / 版本 / 工作区数 / 树数，`server/index.ts:412`–`:420`）；改造面只数了调用点（113 处 / 7 个文件，其中 `chat.prompt` / `chat.on` / `chat.stats` 42 处），行数与协议设计没做 | 加一个只读端点或在 Hub 页显示 `registry.all().length`，与「最近 30 分钟写入的 `jsonl` 数」对账；挑一条耦合（建议先 `chat.stats`）在 `/tmp` 做一次跨进程原型，量行数 / 延迟 / 失败语义 |
| A-22 | 档 3（每 session 一进程）的**常驻内存代价**：每进程一份 Node 运行时 | 没有第二个 Node 进程跑过会话；今天只有单进程的 RSS，无法外推 | `ps -o rss= -p <服务 pid>` 记基线；在 `/tmp` 起一个只加载 `Session` 的进程跑一个空会话，比 RSS 差值；再按「并发会话数 × 差值」估算 |

## 附录 B：复核本文的命令

```bash
# 权限判定四处（5 个 parent.sessionId 比较 + orphanOf + assertOrchestrator + holdsSerialSlot）
grep -rn "parent\.sessionId !==" server/            # 期望 5 处
grep -n "function holdsSerialSlot" server/hub/spawn.ts
grep -n "function assertOrchestrator" server/hub-tools.ts
grep -n "export async function orphanOf" server/hub/spawn.ts

# 单卡恒 1 / fork 只允许 base / 没有 retired
sed -n '77p;126p;685p;827p' server/hub/spawn.ts
grep -rn "retired" server/                          # 只应命中 worktree-gc（树的状态）

# ticker：2 个内建 + 4 个注入
sed -n '1596,1604p' server/hub/spawn.ts
sed -n '1743,1753p' server/index.ts

# inbox 现状与缺的字段
sed -n '14p;29,44p;125p;130p;162,167p' server/hub/inbox.ts
sed -n '40,42p' server/engine/wire.ts

# 计量红线的 `at`
sed -n '7p;9,20p;43p' server/hub/usage.ts

# worktree 归属（只有 sessionId，没有 principal）
sed -n '27,37p' server/workspaces.ts
sed -n '39p;590p' server/worktrees.ts

# hub-clean 只有两种模式
sed -n '63,68p' scripts/hub-clean.mjs

# 实测：单卡拒绝 + 排队原文
sed -n '2200p;2202p' /runtime/sessions/2026-11-27T05-48-58-116Z_01a21b8c-bd83-725a-b59e-0583ad469312.jsonl

# 全 root / 无路径沙箱 / 工具无路径限制
grep -n '^\s*user:' docker-compose.yml              # 0 命中
sed -n '36p;57p;84p' docker-compose.yml             # PI_AGENT_DIR / M2_REPO / /root/.m2 挂载
grep -n '^USER' Dockerfile                          # 0 命中
ps -o pid,user,comm -p 1                            # 1 root node
grep -rnE 'sandbox|chroot|allowedPaths|withinRoot' server/ --include='*.ts'   # 0 命中
sed -n '25,27p' server/tools.ts                     # bash / edit / write 都 defaultOn

# principal 粒度与今天的归属缺口
sed -n '251p;1838p' server/hub/plan-store.ts        # HubPlan.parentSessionId（会话 id）/ closePlan 的会话级归属
sed -n '1027p' server/hub-tools.ts                  # plan update 只查 assertOrchestrator
sed -n '1239p;1276p;1281,1290p' server/hub/spawn.ts # ORCHESTRATOR_AGENT / orphanOf / 第三形态

# 合并：进程内锁、无 base 前进检测、冲突回退
sed -n '68,74p' server/worktrees.ts                 # withLock（进程内串行）
sed -n '668,706p' server/worktrees.ts               # mergeWorktree：--no-ff / --abort / 幂等
grep -n 'baseCommit' server/worktrees.ts            # 只有创建与展示，merge 路径不比对
sed -n '409p;430,432p' server/hub/closing.ts        # mergeStep / 调 mergeWorktree / 记 mergeCommit

# 今天的实测（只读，不碰文件）
ls -ld /runtime /runtime/sessions /runtime/worktrees/turn-pi /workspace/turn-pi /root/.pi /root/.m2
test -r /runtime/access-token && echo readable      # 今天：readable
git -C /workspace/turn-pi rev-parse --short HEAD    # 今天：c186cbb

# 会话进程模型（①B-1a）：所有会话在同一个 Node 进程里
sed -n '15,17p;24p;106,108p' server/engine/registry.ts
grep -rniE 'setuid|unshare|landlock|seccomp' server/ scripts/   # 0 命中
ps -o pid,user,comm -p 1

# ①B-1b 三条路径的落点与代价
sed -n '16p;18p' server/paths.ts                       # PI_RUNTIME_DIR / PI_SESSION_DIR
sed -n '22p' server/auth.ts                            # PORT
sed -n '103p;109p' server/agent-assembly.ts            # 只按名字给 allowlist
sed -n '63p' node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js  # SDK 里的 spawn
sed -n '367,369p;850p' server/engine/session.ts        # 进程内事件总线 / SDK subscribe
sed -n '471p;638p;923p' server/hub/spawn.ts            # 生命周期 / 会话钩子
sed -n '1161p' server/hub/task-store.ts                # attachSessionHooks

# ①B-5 Windows：bind mount 与 Linux-only 依赖
sed -n '61p;67p;69p' docker-compose.yml                # /workspace、/runtime、/sessions 三个 bind mount
sed -n '92p' scripts/pull-when-idle.mjs                # /proc/<pid>/stat
grep -n 'ENOENT' docs/known-issues.md                  # 门禁缺席/跳过规矩
grep -n 'sport = :44100' docs/known-issues.md          # P12 的 pid 三值
sed -n '7p' scripts/git-credential-pi.mjs              # !node …（POSIX helper）

# 合并队列的真实实例与口径修正
sed -n '75p;118p' /runtime/hub/tasks/t-mx48nmpi-0dbf.json
sed -n '446p' /runtime/hub/plans/p-mx41s3ws-cb9f.json
git log --oneline -1 180cd7a                        # #165 先在开发树合 public/main
git merge-base 0645e5f^1 0645e5f^2                  # = 0645e5f^1：#159 没有老化（A-11）

# ①B-1c 用户数量与运维现实（全部只读；标 useradd 那一条做过探针，已 userdel 清掉）
grep -nE '^UID_(MIN|MAX)' /etc/login.defs           # 172-173：1000 / 60000 → 59001 个普通 uid
id -u; getent passwd | wc -l; wc -l -c /etc/passwd  # 0 / 21 / 21 行 1004 字节
sysctl kernel.pid_max kernel.threads-max fs.file-max
sysctl fs.inotify.max_user_instances fs.inotify.max_user_watches fs.inotify.max_queued_events
find /proc/*/fd -lname 'anon_inode:inotify' | wc -l  # 1（今天只剩一个实例在用）
cat /proc/sys/fs/file-nr; ulimit -n; ulimit -u
sha256sum /etc/passwd                               # 探针前 / 后一致：91c93d85…（section 1）
useradd -M -s /bin/sh -u 60001 probe_uidrange       # 只 warning，exit=0 → UID_MAX 不是硬墙
getent passwd 10000; getent passwd 1001             # exit=2：/workspace/restful_tools 与 .pi/agent/bin 的 owner 无对应账户
ls -lnd /workspace/restful_tools; ls -l /root/.pi/agent/bin
for p in /workspace /runtime /sessions /root/.m2/repository /etc/passwd; do findmnt -no TARGET,SOURCE,FSTYPE -T "$p"; done
                                                    # bind = 留宿主；overlay = 随容器没
# 注意：du 一次给多个路径时会把已计入的子目录跳过，下面分两次跑
du -sh /root/.pi; du -sh /root/.pi/agent/bin        # 9.1M / 9.1M（几乎全是 fd + rg）
du -sh /root/.m2/repository /root/.npm /workspace/turn-pi/node_modules /sessions
                                                    # 331M / 31M / 347M / 2.5G
df -h /workspace                                    # 148G 用 123G，剩 18G
grep -n '^passwd' /etc/nsswitch.conf                # 7: files（没有 nscd / LDAP）

# ①B-1d 六条进程内耦合（本班复核过的落点）
sed -n '471p;485p;491p;512p;515p;644p' server/hub/spawn.ts   # attachTaskLifecycle / turn / settled / 计量 / 催收尾 / prompt
sed -n '1370p;1386p;1487p;1488p;1596p' server/hub/spawn.ts  # sweepHubTimeouts / syncUsage / ticker 60s
sed -n '1062p' server/engine/session.ts                     # stats()
sed -n '172p' server/hub/usage.ts                           # 计量唯一入口 usageSnapshot()
sed -n '797p;812p;942p;961p;1161p' server/hub/task-store.ts  # serialize / settleTurn / attachSessionHooks（行号是当时快照，现已漂）
sed -n '379p;385p' server/hub/spawn.ts                      # 工作区闸门 workspaceGates / withWorkspaceGate
sed -n '1030p;1115p;1153p;1229p;1344p;1383p' server/credentials.ts  # cred_use 审批在进程内 await
sed -n '464p' server/custom-tools.ts                        # hub_* 工具与 worker 同进程
sed -n '195p;282p;306p' server/index.ts                      # delta → fanout / broadcast → SSE
sed -n '104p' server/engine/forward.ts                      # host.emit('delta')
sed -n '17p;116,126p' server/engine/registry.ts             # chats Map / sweeper（30 分钟空闲回收）

# ①B-1d 触发判据的并发基准（本班只读实测）
ls /sessions/*.jsonl | wc -l                                # 357
ls /sessions | wc -l                                        # 999（含 .calls.ndjson / .payloads）
ls /sessions | sed 's/.*\.//' | sort | uniq -c               # jsonl 357 / payloads 321 / ndjson 320 / archive 1
find /sessions/archive -type f | wc -l                      # 347
ls -lt /sessions/*.jsonl | head -5                          # 最近写入 10:39 / 10:40，之后 08:05 / 08:03
find /sessions -maxdepth 1 -name '*.jsonl' -mmin -60 | wc -l  # 2
find /sessions -maxdepth 1 -name '*.jsonl' -mmin -180 | wc -l # 4
grep -rn 'chat\.' server/hub/ server/index.ts --include='*.ts' | wc -l  # 113（7 个文件）
grep -rn 'chat\.\(prompt\|on\|stats\)' server/ --include='*.ts' | wc -l  # 42
```

---

## 已完成设计与实施计划归档（原文档已删）

> 文档整理（2026-12）后，已完成的实施计划/设计稿不再单独保留；仍有效的约束、坑与决策已并入 `docs/known-issues.md` 与对应 `plan_*.md`，这里保留完成记录与证据入口。
>
> **retired 文档（2026-12 P6 删）**：`docs/plan_hub-card-fork-merge.md`、`docs/plan_hub-card-teardown.md`、`docs/plan_hub-card-autofork.md`、`docs/plan_hub-card-memory-merge.md`、`docs/plan_agenthub-autonomy.md` —— 旧临时卡 fork/merge 生命周期、双层记忆与自主派活设计已被 `docs/plan_hub-minimal.md` 取代（卡片只做一次性配置复制 + 父卡 MEMORY.md 快照、记忆为 MEMORY.md + experience.jsonl、工具收敛为 11 个）；历史条目在 `docs/known-issues.md` 标 retired 保留。

- **中枢决策 / 通信 · 落地计划**：P0 隔离自证 / P1 inbox + `hub_say` / P2 决策 / P3 预算 / P4 交卷·验收·收尾 / P5 UI + 提示词——六个阶段均已标「已实现」并附代码入口与断言脚本；原文唯一「仍待定」是 A/B/C 交付节奏，随 P0–P5 全部落地已失效；已定非 git 流程 = 主脑先 `hub_ask` 再派执行者建仓，平台不执行 `git init`（不设 job / 状态机）。两处文件名纠正：P3 不是「扩 check-hub.mjs」；P4 的 `check-hub-closing.mjs` 实际叫 `scripts/check-closing-driver.mjs`。设计语义摘要见 `docs/known-issues.md`「中枢语义 / 工具 / 状态机」。
- **Agent 装配统一**：环境卡 + 工具三层（Tool Registry / Resolver / Catalog）+ 装配审计（Assembly Report）；live 与 preview 共用 `server/agent-assembly.ts`，工具集合只算一次、`facts` 只构造一次。回归：`npm run check:assembly`、`check:agent-spec`、`check:agent-card`、`check:architecture`。当前契约摘要见 `docs/known-issues.md`「Agent 装配 / 模板 / 预览 / UI 协议」。
- **AgentHub 第一步 · 任务闭环**：任务闭环（派活 / 收尾自述 / 回音 / 面板），已合并（PR #84）；第二步（自主派活/双层记忆）已被 2026-12 最小核心反转，原 `docs/plan_agenthub-autonomy.md` 已 retired 删除（见下条）。
- **HTML 预览 + 可交互 bridge + URL 代理**：第一步 PR #196、第二步 PR #197、加固 PR #198 已合并。落地要点：`html` kind 识别 + 路径式渲染端点 + 资源寻址、`HtmlPreview` 组件、preview-broker / bridge-client、`browser_*` 工具（`fill_secret` 密码不过模型）、`web-mark` 标定；URL 代理含目标任务管理、转发核心、bridge 注入、代理端口进设置、Cookie 只剥 Pi 自己的、sandbox 禁顶层导航、8MB 缓冲上限。回归：`web/scripts/preview-smoke.mjs` 等；遗留安全问题 K28（`browser_fill_secret` 不走 `cred_use` 审批）与 K29（`browser_click/fill/fill_secret` 缺 `write` 标签）仍在 `docs/known-issues.md` 未修。
- **会话计划工具**：`todo` 工具（旧名 `plan`）+ session JSONL 落盘 + 【待办】tab（只读）；2026-12 全量改名 `plan`→`todo`（含持久化键 `session-plan`→`session-todo`，改前核对历史条目 0 条）。
- **目标架构重构**：S0–S6 全部完成（2026-11-20，基线 `cf4cbd9`），七条硬规则由 `scripts/check-architecture.mjs` 钉死；S7 未完成范围见 `docs/plan_refactor-s7.md`；硬规则与关键约束摘要见 `docs/known-issues.md`。
