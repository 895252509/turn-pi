#!/usr/bin/env node
/**
 * 检查 server 里"用了但没定义/没导入"的标识符（tsc 的 TS2304 / TS2552）。
 *
 *   node scripts/check-server-undefined.mjs
 *
 * 为什么单独挑这两个错误码：2026-11-20 一天内出了两次同类事故 ——
 *
 *   1. hub/spawn.ts 的 ticker 调用 `expireDecisions()`，函数在 decisions-flow.ts（会成环，没导入）
 *      → 服务启动 60 秒后抛 ReferenceError，进程退出，服务静默停摆。
 *   2. chat.ts 用了 `clipText` / `toolArgsFor`（在 chat/history.ts），分层重构时漏了 import
 *      → 一发生工具调用就报错，对话直接失败。
 *
 * 共同点：`scripts/check-server.mjs` 只做语法检查（Node 的 strip-types），看不见"标识符不存在"；
 * 而这类错误只有真的执行到那一行才会抛。tsc 的 TS2304 是唯一能在合并前抓住它的手段。
 *
 * 其余类型错误（TS2322 赋值不匹配、TS2345 参数签名等）是历史遗留，运行时不炸。
 * 它们**不阻断**，但走棘轮（ratchet）：预算写死在 MAX_OTHER，只许降不许升。
 * 没有棘轮的话「今天 30、明天 45」也没人发现，预算就会慢慢变成装饰。
 */

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

/**
 * 历史类型错误预算：当前数量。修好一批就把这个数字调小（只降不升）。
 * 调大的唯一理由是「新增的错误必须存在」，那种情况应该先讨论要不要它。
 */
const MAX_OTHER = 30;

const args = [
	'--noEmit',
	'--allowImportingTsExtensions',
	'--module',
	'nodenext',
	'--moduleResolution',
	'nodenext',
	'--target',
	'es2022',
	'--skipLibCheck',
	'--types',
	'node',
	'server/index.ts',
];

const run = spawnSync('npx', ['--no-install', 'tsc', ...args], {
	cwd: root,
	encoding: 'utf8',
	timeout: 300_000,
});

if (run.error) {
	console.error('跑不动 tsc：' + run.error.message);
	await reportGate({
		name: 'check-server-undefined',
		status: 'failed',
		reason: '跑不动 tsc：' + run.error.message,
		exitCode: 1,
		details: { stage: 'tsc' },
	});
}

const output = (run.stdout ?? '') + (run.stderr ?? '');
const lines = output.split('\n').filter((line) => /error TS\d+/.test(line));
const undefinedLines = lines.filter((line) => /error TS(2304|2552)/.test(line));
const otherCount = lines.length - undefinedLines.length;

if (undefinedLines.length) {
	console.error('server 里有未定义/未导入的标识符（运行时一定会抛 ReferenceError）：');
	for (const line of undefinedLines.slice(0, 20)) console.error('  ' + line.trim());
	if (undefinedLines.length > 20) console.error(`  …还有 ${undefinedLines.length - 20} 条`);
	await reportGate({
		name: 'check-server-undefined',
		status: 'failed',
		reason: `${undefinedLines.length} 个未定义/未导入的标识符`,
		exitCode: 1,
		details: { undefinedLines: undefinedLines.slice(0, 20), otherCount, maxOther: MAX_OTHER },
	});
}

if (otherCount > MAX_OTHER) {
	console.error(
		`历史类型错误从 ${MAX_OTHER} 涨到 ${otherCount}：新增的 ${otherCount - MAX_OTHER} 条要修掉，` +
			'或者说明为什么它必须存在（预算只降不升，见 MAX_OTHER）',
	);
	const added = lines.filter((line) => !/error TS(2304|2552)/.test(line));
	for (const line of added.slice(0, 10)) console.error('  ' + line.trim());
	await reportGate({
		name: 'check-server-undefined',
		status: 'failed',
		reason: `历史类型错误从 ${MAX_OTHER} 涨到 ${otherCount}`,
		exitCode: 1,
		details: { otherCount, maxOther: MAX_OTHER, added: added.slice(0, 10) },
	});
}

const okLine =
	'ok: server 没有未定义标识符' +
	(otherCount ? `（历史类型错误 ${otherCount}/${MAX_OTHER}，预算只降不升）` : '');
await reportGate({
	name: 'check-server-undefined',
	status: 'passed',
	reason: okLine,
	exitCode: 0,
	details: { otherCount, maxOther: MAX_OTHER },
	human: { stdout: okLine },
});
