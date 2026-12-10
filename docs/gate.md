# 门禁结果契约（scripts/check-*.mjs）

所有 `scripts/check-*.mjs` 只通过一个出口报告结果：`scripts/lib/gate.mjs` 的 `reportGate`。
不要在脚本里自己 `process.exit(...)` / `process.exitCode = ...` —— 退出码会变成两份真相。

```js
import { reportGate } from './lib/gate.mjs';

await reportGate({
	name: 'check-hub-aging',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : 'ok (6/6)',
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : 'hub-aging check: ok (6/6)' },
});
```

## 四条规矩

1. **`status` 必须显式声明**，取值 `passed | warned | failed | skipped`。
   没声明（或写了别的值）= 契约违约 → 一律按 `failed`、退出码 1 处理。**不默认 passed**。
2. **`exitCode` 必须由调用方显式给**，库不会按 status 推算再覆盖。
   所以 `check-hub-clean` 的 `0=passed / 3=warned / 1=failed` 三档原样保留。
3. `details` 放机读明细（`failures` / `violations` 等），`human` 放人读文本：
   字符串走 stdout，`{ stdout, stderr }` 分别指定 —— 原来走 stderr 的错误行继续走 stderr。
4. **`skipped` 必须先在运行时探依赖**（目录 / 端口 / 命令 / 环境变量），`reason` 写清探的是哪一项、探到什么；
   探到了但不能读（EACCES、ENOTDIR…）仍算 `failed`。blanket `try/catch` 直接 skipped 不允许
   （`scripts/check-gate-skip-probe.mjs` 守这条）。
   另一种合法来源是**人的显式决定**，但必须由环境变量显式开启并写进 `reason`：
   `check-e2e` 的 `PI_GATE_SKIP_E2E=1` 就是这样，`reason` 里写明「人工显式跳过」。
   没设这个变量时缺模型凭据仍然是 `failed`（≤5s 点名缺哪个变量）——
   不从环境推断「跳过」，只承认人的决定（`scripts/check-e2e-requires-creds.mjs` 守这条）。

## 两种输出

- 默认：只打印 `human`，措辞沿用各脚本原来的摘要（人读不退化）。
- `--json`：只输出一行 `{name,status,reason,exitCode,details}`。脚本里原有的 print 全部静音，
  `--json` 也不出现在位置参数里（`gateArgs()` 会滤掉，路径类参数不受影响）。

## 汇总运行器

```bash
node scripts/gate.mjs -- <脚本> [参数]     # 单跑，退出码跟随该脚本
node scripts/gate.mjs --all               # 跑盘上全部 check-*.mjs
node scripts/gate.mjs --suite hub|plan|worktree|static
node scripts/gate.mjs --all --json        # 聚合 JSON
```

- 表格列出 脚本 / status / exitCode / reason。
- **`warned`（通常退出码 3）和 `skipped` 不算失败**；只有 `failed` 才让 `--all` 非零退出。
- 每个脚本必须在 `scripts/gate.mjs` 的 `REGISTRY` 里登记默认参数。
  没登记的 `check-*.mjs` 会被判 `failed`（reason：未登记），不会被 `--all` 静默跳过。
- 脚本自报的 `exitCode` 与进程真实退出码不一致 → 判 `failed`（输出通路说谎要当红）。

## 自检

`node scripts/check-gate.mjs` 锁四件事：全量接入（等价于 `grep -L reportGate scripts/check-*.mjs` 为空）、
全部登记、未声明语义不被放行、`warned/failed` 的退出码映射（含 hub-clean 三档）。

## 重录 golden 的准入条件

`check-chat-golden` / `check-refactor-golden` 这类冻结基线是「没人审过的行为变更」的唯一防线：
重录一次就等于把**当前**行为写成「正确」。所以重录不是维护动作，是一次需要交代的变更。三条硬条件，缺一条就不许合：

1. **先查明行为变更的引入 commit / PR，并把理由写进 `--reason`（或 fixture 的 `$note`）。**
   `node scripts/check-refactor-golden.mjs --record` 不带 `--reason` 直接拒绝；带了会写进
   `scripts/fixtures/assembly-golden.json` 的 `history[]`（含当时 HEAD 的 `baseCommit` 与逐项
   旧值→新值）。`check-chat-golden` 只有 `UPDATE_GOLDEN=1`、**没有理由闸门**，理由写在脚本的
   `RECORD_NOTE` 常量里，并随基线写进 `scripts/fixtures/chat-golden.json` 的 `$note`（`$` 开头 =
   元数据，不参与场景比对）。理由要能被核对：点名 PR 号 + 内层 commit（例：`#196` 的 5 个
   `browser_*` = 14→19、`#200` 的 `plan` = 19→20）；「同步基线 / 例行更新」这类等于没写。
2. **重录必须在干净 env 下跑。** 脚本自己会设 `PI_SESSION_DIR` / `PI_RUNTIME_DIR` 等沙箱变量，
   但 `PI_TOOLS` / `PI_MODEL` / `PI_PROVIDER` 是从父进程继承的：`PI_TOOLS` 有值就会把**这次会话**
   的工具集录进基线（`server/agent-defaults.ts:15` 读它），`PI_MODEL` / `PI_PROVIDER` 指到没注册的
   模型则直接红（`check-refactor-golden` 的 `Session.create` 会抛 `Model not available`）。所以一律：
   ```bash
   env -u PI_TOOLS -u PI_MODEL -u PI_PROVIDER UPDATE_GOLDEN=1 node scripts/check-chat-golden.mjs
   env -u PI_TOOLS -u PI_MODEL -u PI_PROVIDER node scripts/check-refactor-golden.mjs --record --reason "<点名的 PR>"
   ```
   差异里出现 `tools` / `specHash` / `omitted` 时还要 `--allow-spec-change` 显式承认——那是真变更，
   不是文案漂移（`scripts/lib/golden-record.mjs` 的 `specChangeProblems` 拦着）。
3. **重录单独一单，不和功能改动混在一起。** 功能 PR 里不捎带重录，重录 PR 里也不放功能改动：混在
   一起，reviewer 分不清哪个是行为变更、哪个是记账，等于在一堆 diff 里顺手点了个同意。重录单的
   fixture diff 应该只有数字 / 名字集合 / 哈希 + 一条理由；只允许「新增断言」「更新快照」两类改动，
   不许为了让红变绿去放宽断言。

两个配套：**新增断言要先证明「改前红」**（旧 fixture 上必须失败），改的是判据本身要配反向用例
（见 `docs/hub-known-issues.md` 的规矩 5）；**工具集合类快照要存名字集合、不只存条数**——删一个补一个
条数不变，只比条数的断言在「换了一套工具」时照样绿（实例：`check-chat-golden` 的 `system.toolNames`）。

## 环境依赖（ambient）清单

有些 check 的结果取决于环境（凭据 / 外部命令 / 网络），而不是本树代码。这类脚本必须写清
「缺席时是什么颜色」，否则 `failed` 会被读成「代码坏了」（假红灯），`skipped` 会被读成「没问题」（假绿）。

| 脚本 | 依赖什么 | 缺席时现状 | 结论 |
| --- | --- | --- | --- |
| `check-e2e` | 真模型凭据（变量名由 CARD 模型的 provider 决定，本部署是 `OPENCODE_API_KEY`）+ 网络 + `git` | 旧：沉默跑满 240s 后报「worker 应该交卷（状态 running）」= 假红灯 | **本次已修**：起 worker 前探凭据，探不到 ≤5s `failed` 并点名变量；跳过只认 `PI_GATE_SKIP_E2E=1` |
| `check-assembly` | 无：只注册工具、不调模型（`env -i`、零凭据下 ~0.5s `passed`） | 旧：`catch` 里按错误文案匹配（`/Model not available\|credential\|runtime\|未知工作区\|不可用/i`）→ `skipped`（退出码 0） | **本次已修（不需要那个依赖）**：`catch` 删掉，没有跳过这条路。唯一会红的是 `PI_PROVIDER` / `PI_MODEL` 指到没注册的模型（`Model not available: <provider>/<model>`）——那是配置错，按 `failed` 报 |
| `check-refactor-golden` | 本树代码 + 可写的 `/tmp/pi-golden`（不调模型、不要凭据/网络） | 旧：setup 的 `catch` 把「导入失败 / 临时工作区登记失败」当 `skipped`（只有 `ReferenceError`/`TypeError` 才红） | **本次已修（不需要那个依赖）**：`catch` 删掉。那两种都是「坏」（坏代码 / `/tmp` 写不了），按 `failed` 报；模型名写错直接崩，`--json` 下是 `未捕获异常：Model not available…` |
| `check-network` | `docker` CLI + `docker network inspect`；compose 里的显式 subnet | 两处 `skipped` 都是运行时探测（compose 里没显式 subnet / docker CLI 不可用），退出码 0 | 探测是在场的，但 `reason` 没写探针值，暂留在 `check-gate-skip-probe` 的 `LEGACY_BLANKET_SKIP` |
| `check-hub-clean` | `git ls-remote`（远端 + git 凭据） | 默认 REGISTRY 带 `--no-network`；查不到 → `unknown`，不算失败 | 已有 |
| `check-agent-card` | 盘上的 `runtime/`（`PI_RUNTIME_DIR` / `PI_AGENTS_DIR` / `PI_MAIN_AGENT_DIR`） | **两个卡目录都不存在（ENOENT）→ `skipped`，`reason` 点名 `agentsDir` 与 `mainAgent` 两个路径，`details.probes` 留探针记录；目录在但读不了（`ENOTDIR` / `EACCES` / `CARD.md` 是目录）→ `failed`** | 已有（探针触发，符合契约）；看部署态要 `PI_RUNTIME_DIR=/runtime`（干净 worktree 跑的是它自己的 `runtime/`） |
| `check-agent-spec` | `PI_PROVIDER` / `PI_MODEL`（环境默认模型） | 参与断言输入 | 设计如此 |
| 约 30 个脚本（`check-e2e-merge-timing`、`check-git-panel`、`check-hub-*`、`check-worktree-*` 等） | `PATH` 里的 `git`（临时仓库 init/commit/merge） | git 缺席 → 抛错 `failed` | 硬依赖，按真红处理 |
| `check-credential-policy` / `check-credentials` | 绑定 `127.0.0.1` 临时端口（不连外网） | 端口绑不上 → `failed` | 硬依赖，按真红处理 |
| `check-chat-golden` / `check-gate-golden` / `check-session-claim` / `check-turn-context` | 无（pi-ai faux provider）；但 `PI_TOOLS` / `PI_MODEL` / `PI_PROVIDER` 会污染结果 | — | 无环境依赖；**比对与重录一律 `env -u PI_TOOLS -u PI_MODEL -u PI_PROVIDER`**（见上一节） |

清单是 2026-12 的一次扫描快照。**结清情况**：`check-e2e`（凭据 fail-fast）、`check-assembly` 与 `check-refactor-golden`（删掉 `catch → skipped`，它们根本不需要那个依赖）；其余按「设计如此 / 硬依赖按真红」登记。
只剩 `check-network` 的 `skipped` 还没写探针值（`LEGACY_BLANKET_SKIP`，名单只许变短，见 `scripts/check-gate-skip-probe.mjs` 的 ⑨）。
