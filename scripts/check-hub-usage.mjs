#!/usr/bin/env node
/**
 * 回归检查：计量统一入口（K20）+ 主脑开销入账（K3）+ 接线。
 *
 *   node scripts/check-hub-usage.mjs
 *
 * 病根（K20）：同一单任务 `hub_status` 与「预算越界」报文差 5~13 倍——不是两套公式，
 * 是两处各自读同一个字段、但读的时刻不同（越界报文冻在首次越界那一刻）。这里锁四件事：
 *
 *   1. 同一时刻对同一任务，`hub_status` 与越界报文**逐位相同**（同一个入口、同一个 `at`）；
 *   2. 四项明细（input / output / cacheRead / cacheWrite）与总领自洽：四个都在时加起来等于 total，
 *      对不上就整组当「没测到」（不展示互相矛盾的数字）；
 *   3. 「没测到」不许写成 0：无数据 → `total` 是 null、渲染成「用量未知」；主脑开销取不到 →
 *      `source: 'unknown'` + 原因，聚合里也计数而不是加 0；
 *   4. 接线：记账键能表达 `task:` / `card:`，展示层接受「一组任务」并给合计（传 1 个时行为不变）。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-usage-'));
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_MCP = '0';
delete process.env.PI_HUB_BUDGET_ENFORCE;
mkdirSync(process.env.PI_RUNTIME_DIR, { recursive: true });

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubFlow = await import(join(root, 'server/hub/decisions-flow.ts'));
const hubInbox = await import(join(root, 'server/hub/inbox.ts'));
const hubMetrics = await import(join(root, 'server/hub/metrics.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));
const hubUsage = await import(join(root, 'server/hub/usage.ts'));

const failures = [];
let passed = 0;
async function ok(name, fn) {
	try {
		await fn();
		passed += 1;
		console.log('ok  :', name);
	} catch (error) {
		failures.push(name);
		console.error('FAIL:', name);
		console.error('     ', error instanceof Error ? error.message : String(error));
	}
}

/** 假会话：`stats()` 可换、`on()` 给上（钩子挂得上）。 */
const chats = new Map();
function fakeChat(sessionId, usageStats) {
	const chat = {
		id: `hub:${sessionId}`,
		sessionId,
		busy: false,
		prompts: [],
		stats: () => usageStats,
		on() {
			return () => {};
		},
		async prompt(text) {
			chat.prompts.push(text);
		},
		async deliver(text) {
			chat.prompts.push(text);
		},
		async abort() {},
		setHubLocked() {},
		setAwaitingDecision() {},
	};
	chats.set(sessionId, chat);
	return chat;
}

hubContracts.initHub({
	registry: {
		start: async (input) => fakeChat(input?.sessionId ?? 's-fake'),
		open: async (input) => fakeChat(input?.sessionId ?? 's-fake'),
		// 只认显式塞进来的会话：没塞 = 不在内存（这正是 K3 里「取不到主脑用量」的现场）。
		find: (key) => chats.get(key),
	},
	wire() {},
	readCard: async () => ({ id: 'agent-usage', kind: 'domain', maxActive: 1, tools: ['read'] }),
	listCards: async () => [],
	forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: [] }),
	countAgents: async () => 1,
	workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
	isWriteTool: () => false,
	isApprovalPending: () => false,
	emit() {},
});

const parentSession = 'web-usage-parent';
const parent = { sessionId: parentSession, taskId: null };
const card = { agent: 'agent-usage', parent };
let seq = 0;

async function running(goal, sessionId, budget = { maxMs: 30 * 60_000, maxTokens: 400_000 }) {
	const task = await hubStore.createTask({ goal: `${goal} ${(seq += 1)}`, ...card, budget });
	await hubStore.transition(task.id, 'running', { sessionId });
	return hubStore.getTask(task.id);
}

async function systemNotes(taskId) {
	const list = await hubInbox.peekInbox(parentSession, 100);
	return list.filter((entry) => entry.taskId === taskId && entry.kind === 'system');
}

/** 四项明细自洽的一组数字（照 K20 文档里 docs 单的真实值）。 */
const DOCS_USAGE = { input: 100_787, output: 40_499, cacheRead: 2_583_936, cacheWrite: 0, total: 2_725_222 };
const T = 1_795_784_124_228;

/* ------------------------------ ① 同一时刻两处逐位一致 ------------------------------ */

await ok('① 同一时刻：越界报文与 hub_status 的用量输出逐位相同（同一个入口、同一个 at）', async () => {
	const task = await running('K20 首次越界', 's-usage-1');
	// 首次越界那一刻的数字：501130 / 上限 400000（真实报文里的值）。
	await hubStore.patchTask(task.id, {
		activeMs: 60_000,
		usage: { tokens: 501_130, calls: 3, input: 100_000, output: 10_000, cacheRead: 391_130, cacheWrite: 0 },
	});
	const before = await hubStore.getTask(task.id);
	// sweep 只记账（默认），且 worker 会话不在内存 → 用量不会被 syncUsage 改写。
	await hubSpawn.sweepHubTimeouts(T);
	const after = await hubStore.getTask(task.id);
	assert.equal(after.usage.tokens, before.usage.tokens, '只记账不该改用量');
	const snapshot = hubUsage.usageSnapshot({ task: after }, T);
	const rendered = hubUsage.renderUsage(snapshot, { detail: true });
	assert.match(rendered, /^501130 tokens（input 100000 \/ output 10000 \/ cacheRead 391130 \/ cacheWrite 0）· 读取时刻 1795784124228 · 来源 task$/);
	const notes = await systemNotes(task.id);
	assert.equal(notes.length, 1, '首次越界发一条 system 消息');
	assert.ok(notes[0].text.includes(rendered), `报文里的用量块要与同一入口逐位相同，实际：${notes[0].text}`);
	assert.match(notes[0].text, /首次越界那一刻/, '要明写这是首次越界那一刻的快照');
	assert.match(notes[0].text, /以 hub_status 为准/, '要给当前值的出处（报文只发一次，不可能自己实时刷新）');
	const status = hubFlow.renderStatus([after], { detail: true, at: T });
	assert.ok(status.includes(rendered), `hub_status 必须渲染同一份快照，实际：${status}`);
});

await ok('① 不同时刻：报文保持那一刻的快照（带 at），hub_status 给现值并带新的 at', async () => {
	const task = await running('K20 终值', 's-usage-2');
	await hubStore.patchTask(task.id, {
		activeMs: 60_000,
		usage: { tokens: 501_130, calls: 3, input: 100_787, output: 40_499, cacheRead: 359_844, cacheWrite: 0 },
	});
	await hubSpawn.sweepHubTimeouts(T);
	const first = (await systemNotes(task.id))[0].text;
	// 之后 token 涨到终值（真实 docs 单：2,725,222）。
	const later = T + 600_000;
	await hubStore.patchTask(task.id, {
		usage: {
			tokens: DOCS_USAGE.total,
			calls: 9,
			input: DOCS_USAGE.input,
			output: DOCS_USAGE.output,
			cacheRead: DOCS_USAGE.cacheRead,
			cacheWrite: DOCS_USAGE.cacheWrite,
		},
	});
	const after = await hubStore.getTask(task.id);
	const status = hubFlow.renderStatus([after], { detail: true, at: later });
	assert.match(status, /2725222 tokens（input 100787 \/ output 40499 \/ cacheRead 2583936 \/ cacheWrite 0）/);
	assert.ok(status.includes(`读取时刻 ${later}`), '现值要带新的读取时刻');
	assert.ok(first.includes('501130 tokens') && first.includes(`读取时刻 ${T}`), '报文不该被改写：它就是对那一刻的快照');
	assert.doesNotMatch(first, /2725222 tokens/, '报文不是现值，别假装是');
});

/* ------------------------------ 四项明细自洽 ------------------------------ */

await ok('② 四项之和等于 total；明细对不上 total 时整组当未知（不展示矛盾数字）', async () => {
	const good = hubUsage.usageSnapshot({ stats: { usage: DOCS_USAGE, toolCalls: 9 } }, T);
	assert.equal(good.total, 2_725_222);
	assert.equal(good.source, 'session');
	assert.equal(good.input + good.output + good.cacheRead + good.cacheWrite, good.total, '四项之和必须等于 total');
	const mismatch = hubUsage.usageSnapshot({ stats: { usage: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1, total: 99 } } }, T);
	assert.equal(mismatch.total, 99, '总量照给');
	assert.equal(mismatch.input, null, '加不出 99 就不展示明细');
	assert.equal(hubUsage.usageBreakdownOf(mismatch), null);
	// 只有总数（旧形状）：明细未知，不拿 0 填满四项。
	const legacy = hubUsage.usageSnapshot({ stats: { usage: 500 } }, T);
	assert.equal(legacy.total, 500);
	assert.equal(legacy.input, null);
	assert.equal(hubUsage.renderUsage(legacy, { detail: true }), `500 tokens（四项明细未知）· 读取时刻 ${T} · 来源 session`);
});

await ok('② recordUsage 落盘四项明细；hub_status detail 渲染四项；对不上的明细不落盘', async () => {
	const task = await running('四项明细', 's-usage-3');
	await hubStore.recordUsage(task.id, 120, 2, { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 });
	let current = await hubStore.getTask(task.id);
	assert.deepEqual(
		{ tokens: current.usage.tokens, input: current.usage.input, output: current.usage.output, cacheRead: current.usage.cacheRead, cacheWrite: current.usage.cacheWrite },
		{ tokens: 120, input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
	);
	const line = hubFlow.renderStatus([current], { detail: true, at: T });
	assert.match(line, /120 tokens（input 100 \/ output 20 \/ cacheRead 0 \/ cacheWrite 0）· 读取时刻 1795784124228 · 来源 task/);
	// 明细加起来不等于总数 → 四个一起写 null（「没测到」），不是写错的明细。
	await hubStore.recordUsage(task.id, 200, 2, { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 });
	current = await hubStore.getTask(task.id);
	assert.equal(current.usage.tokens, 200);
	assert.equal(current.usage.input, null);
	assert.equal(current.usage.cacheRead, null);
});

/* ------------------------------ ③ 没测到 ≠ 0 ------------------------------ */

await ok('③ 没有可信用量：total 是 null、渲染「用量未知」，不是 0', async () => {
	const empty = hubUsage.usageSnapshot({}, T);
	assert.equal(empty.total, null);
	assert.equal(empty.source, 'unknown');
	assert.ok(empty.note, '未知要带一句为什么');
	const rendered = hubUsage.renderUsage(empty, { detail: true });
	assert.match(rendered, /用量未知/);
	assert.doesNotMatch(rendered, /^0 tokens/);
	const task = await running('还没有用量', 's-usage-4');
	const fromTask = hubUsage.usageSnapshot({ task }, T);
	assert.equal(fromTask.total, null, '还没记账的任务不许读成 0');
	const line = hubFlow.renderStatus([task], { detail: true, at: T });
	assert.match(line, /用量未知/, 'detail 模式要明写未知，不能默默不显示');
});

await ok('③ 主脑开销取不到 → metrics 里是 unknown + 原因，聚合不给 0', async () => {
	const task = await running('主脑不在内存', 's-usage-5');
	chats.delete(parentSession);
	await hubStore.transition(task.id, 'done');
	const { rows } = await hubMetrics.readMetrics();
	const row = rows.find((item) => item.taskId === task.id);
	assert.ok(row, '终态要有 metrics 行');
	assert.ok(row.parentUsage, '主脑开销是单独一列');
	assert.equal(row.parentUsage.total, null, '取不到就是 null');
	assert.equal(row.parentUsage.source, 'unknown');
	assert.match(row.parentUsage.note, /不在内存/, '要说明为什么取不到');
	const raw = readFileSync(hubMetrics.METRICS_FILE, 'utf8')
		.trimEnd()
		.split('\n')
		.map((text) => JSON.parse(text))
		.find((item) => item.taskId === task.id);
	assert.equal(raw.parentUsage.total, null, '盘上也不许写成 0');
	assert.equal(hubMetrics.summarize([row]).parent.tokens, null, '一单都没取到时是 null');
	assert.equal(hubMetrics.summarize([row]).parent.unknown, 1);
});

await ok('③ 主脑开销取得到 → 与班次并列记一列，不并进 tokens', async () => {
	const task = await running('主脑在内存', 's-usage-6');
	// 班次只烧了 120；主脑（派活者会话）烧了 4000。
	await hubStore.recordUsage(task.id, 120, 2, { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 });
	fakeChat(parentSession, { usage: { input: 1_000, output: 1_000, cacheRead: 2_000, cacheWrite: 0, total: 4_000 }, toolCalls: 5 });
	await hubStore.transition(task.id, 'done');
	const { rows } = await hubMetrics.readMetrics();
	const row = rows.find((item) => item.taskId === task.id);
	assert.equal(row.tokens, 120, '班次用量照旧只算 worker');
	assert.equal(row.parentUsage.total, 4_000, '主脑用量单独一列');
	assert.equal(row.parentUsage.source, 'session');
	assert.equal(row.parentUsage.input + row.parentUsage.output + row.parentUsage.cacheRead, 4_000);
	const summary = hubMetrics.summarize(rows);
	assert.equal(summary.parent.tokens, 4_000, '聚合里主脑与班次并列，不混加');
	assert.equal(summary.agent.find((bucket) => bucket.key === 'agent-usage').tokens != null, true);

	// 同一颗主脑（同一个派活者会话）带两单：会话累计用量是同一个数，聚合只能算一次。
	const second = await running('主脑在内存 B', 's-usage-6b');
	await hubStore.transition(second.id, 'done');
	const again = await hubMetrics.readMetrics();
	assert.equal(hubMetrics.summarize(again.rows).parent.tokens, 4_000, '同一派活者会话不重复相加（不是 8000）');
	assert.equal(again.rows.filter((row) => row.parentSessionId === parentSession).length >= 2, true, '两行都要记会话 id');
});

/* ------------------------------ 接线 ------------------------------ */

await ok('④ 接线：记账键能表达 task / card；展示层接受一组任务并给合计（单项行为不变）', async () => {
	assert.equal(hubUsage.usageKeyOf({ taskId: 't-abc' }), 'task:t-abc');
	assert.equal(hubUsage.usageKeyOf({ cardId: 'backend' }), 'card:backend');
	const { rows } = await hubMetrics.readMetrics();
	assert.ok(rows.every((row) => row.usageKey === `task:${row.taskId}`), '现有行一律 task:<id>，按卡时换前缀即可');

	const a = await running('一组任务 A', 's-usage-7');
	await hubStore.recordUsage(a.id, 100, 1, { input: 10, output: 20, cacheRead: 70, cacheWrite: 0 });
	const aFresh = await hubStore.getTask(a.id);
	const b = await running('一组任务 B', 's-usage-8');
	const list = hubFlow.renderStatus([aFresh, b], { at: T });
	assert.match(list, /本页 2 单合计/, '多任务要给合计行');
	assert.match(list, /1 单已测到、1 单未测到/, '没测到的不当 0 加进去');
	assert.ok(list.includes(`读取时刻 ${T}`), '一个列表只读一次：所有行共用同一个 at');
	const single = hubFlow.renderStatus([aFresh], { detail: true, at: T });
	assert.doesNotMatch(single, /合计/, '传 1 个时行为不变');
	assert.match(single, /100 tokens/);
});

/* ------------------------------ 交卷快照 ------------------------------ */

await ok('⑤ 交卷快照 result.cost 也走同一入口（四项明细 + 总领）', async () => {
	const task = await running('交卷快照', 's-usage-9');
	fakeChat('s-usage-9', { usage: { input: 10, output: 5, cacheRead: 20, cacheWrite: 5, total: 40 }, toolCalls: 2 });
	await hubSpawn.reportTask({ outcome: 'done', did: '跑完了' }, { sessionId: 's-usage-9', taskId: task.id });
	const after = await hubStore.getTask(task.id);
	assert.deepEqual(after.result.cost, { tokens: 40 }, '成本由平台填，数字与同一入口一致');
	assert.equal(after.usage.tokens, 40);
	assert.deepEqual(
		{ input: after.usage.input, output: after.usage.output, cacheRead: after.usage.cacheRead, cacheWrite: after.usage.cacheWrite },
		{ input: 10, output: 5, cacheRead: 20, cacheWrite: 5 },
		'交卷时四项明细也要落盘',
	);
});

rmSync(dir, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项未通过：`);
	for (const name of failures) console.error(' -', name);
}

await reportGate({
	name: 'check-hub-usage',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项未通过` : `\n全部通过（${passed} 项）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n全部通过（${passed} 项）` },
});
