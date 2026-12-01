#!/usr/bin/env node
/**
 * 回归检查：中枢心跳真的跑一跳，且跳任务不报错。
 *
 *   node scripts/check-hub-ticker.mjs
 *
 * 为什么要它：2026-11-20，PR #100 合并后服务在启动 **60 秒** 时必崩：
 *
 *     file:///app/server/hub/spawn.ts:639
 *     void expireDecisions().catch(...)
 *     ReferenceError: expireDecisions is not defined
 *     Failed running 'server/index.ts'. Waiting for file changes before restarting...
 *
 * 函数定义在 hub/decisions-flow.ts，而那个模块反向 import spawn.ts（会成环），
 * 所以当时没加 import。语法检查抓不到——标识符在函数体里，只有真的执行到才报。
 * 而 node --watch 对"非正常退出"只停在 "Waiting for file changes"，容器还活着、
 * healthcheck 报 unhealthy，服务静默停摆。
 *
 * 所以这里按 index.ts 的真实装配起一次 ticker（间隔调到 20ms），跑若干跳：
 *   - 未捕获异常 → 进程非零退出 → 失败
 *   - 被 try/catch 兜住的（比如 ReferenceError）→ 打 [hub] 日志 → 也判失败
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

// 隔离运行态：ticker 会读写 <runtime>/hub 下的任务/决策文件。
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-ticker-'));
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = join(sandbox, 'hub');

const { initHub } = await import(join(root, 'server/hub/contracts.ts'));
const { startHubTicker, stopHubTicker } = await import(join(root, 'server/hub/spawn.ts'));
const { expireDecisions } = await import(join(root, 'server/hub/decisions-flow.ts'));

// 最小桩：ticker 内置的两跳会调 deps()，但不需要真的起会话。
initHub({
	registry: {
		start: async () => ({}),
		open: async () => ({}),
		find: () => undefined,
	},
	wire: () => {},
	readCard: async () => undefined,
	listCards: async () => [],
	forkCard: async () => {
		throw new Error('unused');
	},
	countAgents: async () => 0,
	workspaceInfo: () => ({ id: 'workspace', kind: 'dir', readonly: false }),
	isWriteTool: () => false,
	isApprovalPending: () => false,
	emit: () => {},
});

// 抓 ticker 内部被兜住的失败日志：这类错误不会让进程退出，只能看日志。
const failures = [];
const originalWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => {
	const text = String(chunk);
	if (text.includes('[hub]')) failures.push(text.trim());
	return originalWrite(chunk, ...rest);
};

// 与 index.ts 同一组注入 —— 装配漏了/函数没了，都会在这里暴露。
startHubTicker(20, [{ label: '决策过期扫描', run: () => expireDecisions() }]);
await new Promise((done) => setTimeout(done, 150));
stopHubTicker();
process.stderr.write = originalWrite;
rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error('ticker 跑了，但跳任务报错：');
	for (const line of [...new Set(failures)].slice(0, 5)) console.error('  ' + line);
}

await reportGate({
	name: 'check-hub-ticker',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `跳任务报错 ${failures.length} 次` : 'ok: 中枢心跳跑完若干跳，无错误',
	exitCode: failures.length ? 1 : 0,
	details: { failures: [...new Set(failures)] },
	human: { stdout: failures.length ? '' : 'ok: 中枢心跳跑完若干跳，无错误' },
});
