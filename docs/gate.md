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

## 环境依赖（ambient）清单

有些 check 的结果取决于环境（凭据 / 外部命令 / 网络），而不是本树代码。这类脚本必须写清
「缺席时是什么颜色」，否则 `failed` 会被读成「代码坏了」（假红灯），`skipped` 会被读成「没问题」（假绿）。

| 脚本 | 依赖什么 | 缺席时现状 | 结论 |
| --- | --- | --- | --- |
| `check-e2e` | 真模型凭据（变量名由 CARD 模型的 provider 决定，本部署是 `OPENCODE_API_KEY`）+ 网络 + `git` | 旧：沉默跑满 240s 后报「worker 应该交卷（状态 running）」= 假红灯 | **本次已修**：起 worker 前探凭据，探不到 ≤5s `failed` 并点名变量；跳过只认 `PI_GATE_SKIP_E2E=1` |
| `check-assembly` | 模型运行时 / 凭据（只注册工具，不调模型） | `catch` 里按错误文案匹配 → `skipped`（退出码 0） | 已知问题（留给以后）：skipped 由错误文案触发，不是显式人工决定 |
| `check-refactor-golden` | 模型运行时 / 工作区 | 同上 → `skipped`（打印原因） | 已知问题：与 `check-assembly` 同源 |
| `check-network` | `docker` CLI + `docker network inspect` | `skipped`（显式探测 docker 不可用） | 已有：显式探测，符合契约 |
| `check-hub-clean` | `git ls-remote`（远端 + git 凭据） | 默认 REGISTRY 带 `--no-network`；查不到 → `unknown`，不算失败 | 已有 |
| `check-agent-card` | 盘上的 `runtime/`（`PI_RUNTIME_DIR` / `PI_AGENTS_DIR` / `PI_MAIN_AGENT_DIR`） | 在干净 worktree 里通过的其实是 worktree 自己的 runtime/ | 设计如此（部署态体检）；看部署态要 `PI_RUNTIME_DIR=/runtime` |
| `check-agent-spec` | `PI_PROVIDER` / `PI_MODEL`（环境默认模型） | 参与断言输入 | 设计如此 |
| 约 30 个脚本（`check-e2e-merge-timing`、`check-git-panel`、`check-hub-*`、`check-worktree-*` 等） | `PATH` 里的 `git`（临时仓库 init/commit/merge） | git 缺席 → 抛错 `failed` | 硬依赖，按真红处理 |
| `check-credential-policy` / `check-credentials` | 绑定 `127.0.0.1` 临时端口（不连外网） | 端口绑不上 → `failed` | 硬依赖，按真红处理 |
| `check-chat-golden` / `check-gate-golden` / `check-session-claim` / `check-turn-context` | 无（pi-ai faux provider） | — | 无环境依赖 |

清单是 2026-12 的一次扫描快照；**只修了 `check-e2e`**，其余按「已知问题 / 设计如此」登记。
