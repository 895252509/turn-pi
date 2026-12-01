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
