#!/usr/bin/env node
/**
 * 回归检查：Agent 页「自演进」时间树的**前端纯函数**（`web/src/lib/memory-history.ts`）。
 *
 *   node scripts/check-web-memory-history.mjs
 *
 * 为什么需要它（这一单就是补它）：这四条判定原先**一条门禁都没有** —— 把「未知 reason 回落成
 * 手动」或「diff 拿相邻行冒充上一版」改回去，`gate --all` 仍然全绿（复审变异 m4 / m5 实测）。
 * 它们的错法都属于「假记录 / 假 diff」：**没有任何红灯**。
 *
 * 为什么能跑：`web/src/lib/memory-history.ts` 是**零 import 的纯模块**，node 22 剥掉类型
 * 就能直接 import（与 `check-diff.mjs` / `check-web-hub-ui.mjs` 同一套做法）。
 * 只有「组件有没有消费这些判定」这一层才读源码（⑤，与 `check-web-hub-ui` 同风格）。
 *
 * 断言编号（每条都要能单独红）：
 *  ①  未知 reason（`MANUAL` / 空白变体 / 非字符串）→ `known:false` 且 label **不是**「手动」，
 *      文案里带上原值；`isSelfEvolving` 也不认它；
 *  ②  reason 缺失（undefined / null / 空串）→ 同上，且**不崩**（服务端老数据没有这个字段）；
 *  ③  首版（没有 parent）→ `first` + 字符变化写「首版」，**不产出 `0 → 1200` 这种假 diff**；
 *  ④  `memoryPredecessor` 按 **parent** 找，不按「相邻上一行」：造一份 parent ≠ 相邻行的数据，
 *      必须指到真正的父版；parent 不在本页说 `missing`，**不拿相邻行冒充**；
 *  ⑤  `available:false` 的版本**不进回滚入口**：TSX 里回滚按钮挂在 `version.available` 上，
 *      另一支渲染 `data-rollback-blocked`（不是「渲染了再禁用」）；
 *  ⑥  前端 reason 白名单 = 服务端 `REASONS`（镜像不许漂），每个已知 reason 都有非空文案；
 *      纯函数层**零 import**（它是能被门禁直接 import 的前提）。
 *
 * 退出码：断言失败 → 1。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const read = (relative) => readFileSync(join(root, relative), 'utf8');

let fe = null;
try {
	fe = await import(join(root, 'web/src/lib/memory-history.ts'));
} catch (error) {
	console.error('找不到 / 加载不了 web/src/lib/memory-history.ts（前端判定的唯一入口）：', error.message);
}

const failures = [];
let passed = 0;
async function ok(name, fn) {
	try {
		if (!fe) throw new Error('缺少 web/src/lib/memory-history.ts');
		await fn();
		passed += 1;
		console.log('ok  :', name);
	} catch (error) {
		failures.push(name);
		console.error('FAIL:', name);
		console.error('     ', error instanceof Error ? error.message : String(error));
	}
}

/* ------------------------------ ① 未知 reason 不回落「手动」 ------------------------------ */

await ok('① 未知 reason → known:false，label 不是「手动」且带上原值', () => {
	for (const reason of ['integration-x', 'MANUAL', 'Manual', '  ', 'system', 42, {}, [], true, () => 'manual']) {
		const badge = fe.memoryReasonBadge(reason);
		assert.equal(badge.known, false, `①：reason=${JSON.stringify(String(reason))} 是未知的，不许 known:true`);
		assert.notEqual(badge.label, '手动', `①：reason=${JSON.stringify(String(reason))} 被回落成了「手动」（假记录）`);
		assert.notEqual(badge.className, `agents-mem-rev-manual`, `①：reason=${JSON.stringify(String(reason))} 拿到了「手动」的样式类`);
		assert.ok(badge.label.length > 0, `①：reason=${JSON.stringify(String(reason))} 的徽章文案不能是空的`);
		assert.ok(/未知来源/.test(badge.label), `①：未知来源要在文案里说清：${badge.label}`);
		assert.equal(fe.isSelfEvolving(reason), false, `①：未知 reason 不算自演进：${JSON.stringify(String(reason))}`);
	}
	// 带原值的那种要能对上号（人看徽章时得知道服务端到底给了什么）。
	assert.match(fe.memoryReasonBadge('integration-x').label, /integration-x/, '①：文案要带原值');
	// 大小写不算「认识」：白名单是逐条对上的（只有首尾空白会被 trim，那不是猜 reason）。
	assert.equal(fe.memoryReasonBadge('MANUAL').known, false, '①：MANUAL 不等于 manual（不做大小写归一）');
	// 反向：真·已知 reason 必须 known:true，否则这一条就变成「全都未知」的假绿。
	assert.equal(fe.memoryReasonBadge('manual').known, true, '①：manual 是已知的');
	assert.equal(fe.memoryReasonBadge('manual').label, '手动', '①：manual 的文案就是「手动」');
});

/* ------------------------------ ② reason 缺失不崩、也不猜 ------------------------------ */

await ok('② reason 缺失（undefined / null / 空串）→ known:false 且不崩', () => {
	for (const reason of [undefined, null, '', '   ', 0, NaN, {}]) {
		const badge = fe.memoryReasonBadge(reason);
		assert.equal(badge.known, false, `②：reason=${String(reason)} 缺失/非字符串，不许 known:true`);
		assert.notEqual(badge.label, '手动', `②：reason=${String(reason)} 缺失时被回落成了「手动」`);
		assert.ok(/未知来源/.test(badge.label), `②：缺失也要说「未知来源」：${badge.label}`);
		assert.match(badge.title, /没有 reason|不认识的 reason/, `②：title 要说清是缺失还是不认识：${badge.title}`);
		assert.equal(fe.isSelfEvolving(reason), false, `②：缺失不算自演进`);
	}
});

/* ------------------------------ ③ 首版不算 diff ------------------------------ */

await ok('③ 首版（无 parent）→ first + 「首版」，不产出 0 → 1200 的假变化', () => {
	const list = [{ id: 'v2', parent: 'v1' }, { id: 'v1', parent: null }];
	assert.deepEqual(fe.memoryPredecessor(list, 1), { state: 'first' }, '③：没有 parent 就是首版');
	assert.equal(fe.charChangeText(1200, null), '首版', '③：previous 是 null 要写「首版」');
	assert.equal(fe.charChangeText(1200, undefined), '首版', '③：previous 缺失也要写「首版」');
	assert.equal(fe.charChangeText(1200, Number.NaN), '首版', '③：previous 是 NaN 也不许编一个数出来');
	assert.doesNotMatch(fe.charChangeText(1200, null), /0\s*→/, '③：不许出现 `0 → 1200` 这种把「没有上一版」编成的变化');
	// 组件那条分支也要在：首版显示「首版」，不是 charChangeText 的兜底数字。
	const tsx = read('web/src/components/agents/MemoryHistoryTree.tsx');
	assert.match(tsx, /predecessor\.state === 'first'\s*\?\s*'首版'/, '③：TSX 里首版要直接写「首版」');
	assert.match(tsx, /predecessor\.state === 'missing'\s*\?\s*'上一版不在本页'/, '③：TSX 里 parent 不在本页要说「上一版不在本页」');
});

/* ------------------------------ ④ parent ≠ 相邻行：按 parent 找 ------------------------------ */

await ok('④ memoryPredecessor 按 parent 找，不拿相邻行（index-1）冒充上一版', () => {
	// 造一份「相邻行不是直系父版」的数据（并发写入时就是这个形状）：
	//   v3 的 parent 是 v1，可它旁边那行是 v2 —— 拿相邻行比出来的 diff 是假的。
	const list = [
		{ id: 'v3', parent: 'v1' },
		{ id: 'v2', parent: 'no-such-version' },
		{ id: 'v1', parent: null },
	];
	assert.deepEqual(fe.memoryPredecessor(list, 0), { state: 'found', index: 2 }, '④：v3 的上一版是 v1（下标 2），不是相邻的 v2');
	assert.deepEqual(fe.memoryPredecessor(list, 1), { state: 'missing' }, '④：parent 不在本页要说 missing，不许拿 v1 冒充');
	assert.deepEqual(fe.memoryPredecessor(list, 2), { state: 'first' }, '④：v1 没有 parent = 首版');
	// parent 指向自己 / 空白 / 非字符串 → 按「没有 parent」处理，不许死循环或乱指。
	assert.deepEqual(fe.memoryPredecessor([{ id: 'x', parent: '   ' }], 0), { state: 'first' }, '④：空白 parent 按首版处理');
	assert.deepEqual(fe.memoryPredecessor([{ id: 'x', parent: 7 }], 0), { state: 'first' }, '④：非字符串 parent 按首版处理');
	assert.deepEqual(fe.memoryPredecessor(list, 99), { state: 'first' }, '④：下标越界不崩（组件筛选后可能出现）');
	// 找到之后字符变化要拿**真正的父版**算，不是相邻行。
	const found = fe.memoryPredecessor(list, 0);
	assert.equal(fe.charChangeText(100, list[found.index].chars ?? 300), '300 → 100（-200）', '④：拿到的那一版就是用来算字符变化的');
});

/* ------------------------------ ⑤ available:false 不进回滚入口 ------------------------------ */

await ok('⑤ available:false 的版本不渲染回滚按钮（另一支说明「不能回滚」）', () => {
	const tsx = read('web/src/components/agents/MemoryHistoryTree.tsx');
	const buttonAt = tsx.indexOf('agents-memory-version-rollback');
	assert.ok(buttonAt > 0, '⑤：找不到回滚按钮的类名（锚点失效 = 断言本身过期）');
	const gateAt = tsx.lastIndexOf('{version.available ? (', buttonAt);
	assert.ok(gateAt > 0, '⑤：回滚按钮没有挂在 `version.available ?` 上（正文被清掉的版本也会给出回滚入口）');
	const confirmAt = tsx.lastIndexOf('data-confirm="1"', buttonAt);
	assert.ok(confirmAt > gateAt, '⑤：二次确认弹层也必须在 available 那一支里（否则照样能提交一个必然失败的回滚）');
	const tail = tsx.slice(buttonAt);
	const blockedAt = tail.indexOf('data-rollback-blocked="1"');
	assert.ok(blockedAt > 0 && blockedAt < 2000, '⑤：不可回滚那一支要有一句 `data-rollback-blocked` 说明');
	assert.match(tail.slice(blockedAt, blockedAt + 400), /不能回滚/, '⑤：说明文案要写清「这一版不能回滚」');
	// 反向：不许是「渲染出来再 disabled」—— 禁用按钮还在，人会以为点一下就有反应。
	assert.doesNotMatch(
		tsx.slice(buttonAt - 400, buttonAt + 400),
		/agents-memory-version-rollback[\s\S]{0,200}?disabled/,
		'⑤：回滚按钮不许用 disabled 表达「不可回滚」（那一支根本不该渲染）',
	);
	// 展开后的说明也用同一个口径（正文被清掉的版本不能长得像正常版）。
	assert.match(tsx, /version\.available \? \([\s\S]{0,400}?prunedMemoryText\(\)/, '⑤：pruned 那一行要显示 prunedMemoryText()');
});

/* ------------------------------ ⑥ 白名单镜像不许漂 + 零 import ------------------------------ */

await ok('⑥ 前端 reason 白名单 = 服务端 REASONS；每个已知 reason 有文案；纯函数层零 import', () => {
	const server = read('server/memory-history.ts');
	const match = server.match(/const REASONS: readonly string\[\] = \[([^\]]+)\]/);
	assert.ok(match, '⑥：服务端 REASONS 的锚点失效（白名单换了写法就要跟着改这条断言）');
	const serverReasons = match[1]
		.split(',')
		.map((item) => item.trim().replace(/^'|'$/g, ''))
		.filter(Boolean)
		.sort();
	assert.ok(serverReasons.length >= 3, `⑥：服务端白名单读出来不对：${JSON.stringify(serverReasons)}`);
	assert.deepEqual(
		[...fe.MEMORY_VERSION_REASONS].sort(),
		serverReasons,
		'⑥：前端镜像与服务端白名单漂了 —— 新 reason 在前端会显示成「未知来源」（假记录）',
	);
	for (const reason of fe.MEMORY_VERSION_REASONS) {
		const badge = fe.memoryReasonBadge(reason);
		assert.equal(badge.known, true, `⑥：${reason} 在白名单里却 known:false`);
		assert.ok(badge.label && !/^未知/.test(badge.label), `⑥：${reason} 的文案是空的或还是「未知来源」：${badge.label}`);
		assert.equal(badge.label, fe.MEMORY_REASON_LABELS[reason], `⑥：${reason} 的徽章文案与映射表不一致`);
	}
	// 保留策略的镜像数也要跟服务端一致（前端只能镜像：服务端没下发这个数）。
	const keep = server.match(/export const MEMORY_VERSION_MAX = (\d+)/);
	assert.ok(keep, '⑥：服务端 MEMORY_VERSION_MAX 的锚点失效');
	assert.equal(fe.MEMORY_VERSION_KEEP, Number(keep[1]), '⑥：前端镜像的保留上限与服务端不一致（说明文案会写错数）');
	// 零 import：这是「门禁能直接 import 它」的前提，也是它不会偷偷长出第二份口径的保证。
	const source = read('web/src/lib/memory-history.ts');
	assert.doesNotMatch(source, /^\s*import\s/m, '⑥：纯函数层出现了 import（门禁能跑的前提是它零依赖）');
	assert.doesNotMatch(source, /\brequire\(/, '⑥：纯函数层出现了 require');
});

/* ------------------------------ 收尾 ------------------------------ */

if (failures.length) console.error(`\n${failures.length} 项失败，${passed} 项通过`);

await reportGate({
	name: 'check-web-memory-history',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length
		? `${failures.length} 项失败：${failures.join('；')}`
		: `全部通过（${passed} 项）：未知 reason 不回落手动 / 首版不算 diff / diff 按 parent 不按相邻行 / 不可回滚的版本不渲染回滚入口 / 白名单镜像不漂`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `全部通过（${passed} 项）` },
});
process.exitCode = failures.length ? 1 : 0;