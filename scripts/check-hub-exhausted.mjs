#!/usr/bin/env node
/**
 * 回归检查：预算用尽（P3-2）。
 *
 *   node scripts/check-hub-exhausted.mjs
 *
 * 预算用尽以前直接 `failed`：任务被判死、会话还在跑、人只能看着。
 * 现在停成 `exhausted` 并给用户一张「加时 / 收尾 / 放弃」的卡。这里锁五件事：
 *
 *   1. 状态机：running → exhausted 合法；exhausted → done 不合法；exhausted → running 合法；
 *      exhausted → reported / closing 也要合法（预算烧完不等于活没干完，交卷 / 验收都能走）；
 *   2. sweep 只停一次，并建一张 3 选项的卡；
 *   3. 再扫一跳不会重复建卡（否则用户会看到一堆一样的卡）；
 *   4. 三个答案各自的后果：加时回 running 并加预算、收尾只要求 report、放弃直接取消；
 *   5. 重启对账不把 exhausted 当「中断」，activeMs 保留；
 *   6. 超的是 token 时卡正文与选项说 tokens（不是「加时 30 分钟」），extend 加 tokens，
 *      wrap 只留收尾余量，wrap / extend 之后下一跳 sweep 不许再把它停回 exhausted。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-exhausted-'));
// 预算默认只记账（不停任务）；这个脚本锁的是硬停路径，显式打开开关。
process.env.PI_HUB_BUDGET_ENFORCE = '1';
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_MCP = '0';
mkdirSync(process.env.PI_RUNTIME_DIR, { recursive: true });

const hubBudget = await import(join(root, 'server/hub/budget.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubDecisions = await import(join(root, 'server/hub/decisions.ts'));
const hubFlow = await import(join(root, 'server/hub/decisions-flow.ts'));
const hubInbox = await import(join(root, 'server/hub/inbox.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));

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

const delivered = [];
const chats = new Map();
function fakeChat(sessionId) {
	const chat = {
		id: `hub:${sessionId}`,
		sessionId,
		busy: true,
		prompts: [],
		async prompt(text, mode) {
			chat.prompts.push({ text, mode });
			delivered.push({ sessionId, text, mode });
		},
		async deliver(text) {
			chat.prompts.push({ text, mode: 'deliver' });
			delivered.push({ sessionId, text, mode: 'deliver' });
		},
		async abort() {
			chat.aborted = (chat.aborted ?? 0) + 1;
		},
		setHubLocked() {},
		setAwaitingDecision() {},
	};
	chats.set(sessionId, chat);
	return chat;
}

const events = [];
hubContracts.initHub({
	registry: {
		start: async () => fakeChat('s-fake'),
		open: async () => fakeChat('s-fake'),
		find: (key) => chats.get(key),
	},
	wire() {},
	readCard: async () => ({ id: 'agent-budget', kind: 'domain', maxActive: 1, tools: ['read'] }),
	listCards: async () => [],
	forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: [] }),
	countAgents: async () => 1,
	workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
	isWriteTool: () => false,
	isApprovalPending: () => false,
	emit(event, payload) {
		events.push({ event, payload });
	},
});

const parent = { sessionId: 'web-parent', taskId: null };

async function running(goal, sessionId, budget = { maxMs: 1_000 }, usage = null) {
	const task = await hubStore.createTask({ goal, agent: 'agent-budget', parent, budget });
	await hubStore.transition(task.id, 'running', { sessionId });
	await hubStore.patchTask(task.id, usage ? { activeMs: 5_000, usage } : { activeMs: 5_000 });
	fakeChat(sessionId);
	return hubStore.getTask(task.id);
}

async function batchOf(taskId) {
	const task = await hubStore.getTask(taskId);
	assert.equal(task.waitingOn?.kind, 'budget', '要记着在等谁：用户 + 预算');
	const requests = await hubDecisions.batchRequests(task.waitingOn.ref);
	return { task, requests };
}

await ok('状态机：exhausted 的边', async () => {
	const task = await running('状态机', 's-state');
	const exhausted = await hubStore.transition(task.id, 'exhausted');
	assert.equal(exhausted.status, 'exhausted');
	await assert.rejects(() => hubStore.transition(task.id, 'done'), /不能从 exhausted 变成 done/);
	const resumed = await hubStore.transition(task.id, 'running');
	assert.equal(resumed.status, 'running');
});

await ok('exhausted → closing 合法（直接验收），exhausted → done 仍非法', async () => {
	const task = await running('直接验收', 's-state-closing');
	await hubStore.transition(task.id, 'exhausted', { error: 'budget' });
	const closing = await hubStore.transition(task.id, 'closing', { closing: { step: 'memory', retries: 0 } });
	assert.equal(closing.status, 'closing');
	// 验收是流水线跑的，人不能一步跳进终态：done 只能由收尾写。
	const second = await running('跳终态', 's-state-done');
	await hubStore.transition(second.id, 'exhausted', { error: 'budget' });
	await assert.rejects(() => hubStore.transition(second.id, 'done'), /不能从 exhausted 变成 done/);
});

await ok('exhausted 时 hub_report 能交卷：reported（预算烧完不等于活没干完）', async () => {
	const task = await running('烧完才交卷', 's-exhausted-report');
	await hubStore.transition(task.id, 'exhausted', { error: 'budget' });
	// 以前这里撞 E_TRANSITION：exhausted 只允许 running / cancelled / interrupted。
	const result = await hubSpawn.reportTask(
		{ outcome: 'done', did: '跑完了', how: '先读再写', tools: ['read'] },
		{ sessionId: 's-exhausted-report', taskId: task.id },
	);
	assert.equal(result.status, 'reported');
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'reported', 'exhausted 交卷要落 reported，不是迟到报告');
	assert.equal(after.result.did, '跑完了');
	assert.notEqual(after.result.late, true);
});

await ok('sweep：超时 → exhausted，并建一张 3 选项的卡', async () => {
	const task = await running('超时', 's-sweep');
	const swept = await hubSpawn.sweepHubTimeouts(Date.now());
	assert.ok(swept.includes(task.id), '这次扫除要命中它');
	const { task: exhausted, requests } = await batchOf(task.id);
	assert.equal(exhausted.status, 'exhausted');
	assert.equal(exhausted.error, 'budget');
	assert.equal(requests.length, 1, '一个问题');
	assert.equal(requests[0].to, 'user');
	assert.deepEqual(requests[0].options.map((option) => option.id), ['extend', 'wrap', 'abandon']);
	assert.equal(chats.get('s-sweep').aborted, 1, '预算用尽要先停掉这一轮');
});

await ok('再扫一跳：不重复建卡', async () => {
	const task = await running('不重复', 's-dup');
	await hubSpawn.sweepHubTimeouts(Date.now());
	const first = (await hubStore.getTask(task.id)).waitingOn.ref;
	await hubSpawn.sweepHubTimeouts(Date.now());
	const second = (await hubStore.getTask(task.id)).waitingOn.ref;
	assert.equal(second, first, 'batchId 不该变');
	const requests = await hubDecisions.batchRequests(first);
	assert.equal(requests.length, 1, '还是一张卡，不多不少');
});

await ok('加时：budget 增加、回 running、投递「继续」', async () => {
	const task = await running('加时', 's-extend');
	await hubSpawn.sweepHubTimeouts(Date.now());
	const { requests } = await batchOf(task.id);
	await hubFlow.answerDecisions({ ids: [requests[0].id], optionIds: ['extend'] }, { sessionId: 'web-user', kind: 'user' });
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'running');
	assert.equal(after.waitingOn, null);
	assert.equal(after.budget.maxMs, 1_000 + hubBudget.BUDGET_EXTEND_MS);
	assert.equal(after.activeMs, 5_000, 'activeMs 不能因为加时被清掉');
	const prompts = chats.get('s-extend').prompts;
	assert.match(prompts.at(-1).text, /加时/);
});

await ok('收尾：回 running，只让它 hub_report（留够跑完的余量，sweep 不再停）', async () => {
	const task = await running('收尾', 's-wrap');
	await hubSpawn.sweepHubTimeouts(Date.now());
	const { requests } = await batchOf(task.id);
	await hubFlow.answerDecisions({ ids: [requests[0].id], optionIds: ['wrap'] }, { sessionId: 'web-user', kind: 'user' });
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'running');
	// 不收尾余量的话，worker 还没跑完 hub_report，下一跳 sweep 又把它停回 exhausted。
	assert.equal(after.budget.maxMs, 1_000 + hubBudget.WRAP_GRACE_MS, '只给够跑完 hub_report 的余量');
	assert.ok(after.budget.maxMs > after.activeMs, '余量要盖住已跑的 active time');
	assert.match(chats.get('s-wrap').prompts.at(-1).text, /hub_report/);
	const again = await hubSpawn.sweepHubTimeouts(Date.now());
	assert.ok(!again.includes(task.id), 'wrap 之后下一跳 sweep 不该再停它');
	assert.equal((await hubStore.getTask(task.id)).status, 'running');
});

await ok('token 超支：卡正文/选项说 tokens，extend 加 tokens 不加分钟', async () => {
	// 现场：365041 tokens / 上限 200000。这时候给「加时 30 分钟」是空操作。
	const task = await running('token 超支', 's-token', { maxMs: 30 * 60_000, maxTokens: 200_000 }, { tokens: 365_041, calls: 12 });
	const swept = await hubSpawn.sweepHubTimeouts(Date.now());
	assert.ok(swept.includes(task.id), 'token 超预算也要被扫停');
	const { task: exhausted, requests } = await batchOf(task.id);
	assert.equal(exhausted.status, 'exhausted');
	assert.match(requests[0].question, /365041 tokens/, '正文要说是 tokens 超了');
	assert.match(requests[0].question, /上限 200000/);
	assert.equal(requests[0].options.length, 3);
	assert.deepEqual(requests[0].options.map((option) => option.id), ['extend', 'wrap', 'abandon'], 'id 不变');
	const [extend, wrap] = requests[0].options;
	assert.doesNotMatch(extend.label, /30 分钟/, 'token 超支不该给「加时 30 分钟」');
	assert.match(extend.label, /200k tokens/);
	assert.match(extend.hint, /200k tokens/, 'hint 要说上限从哪提到哪');
	assert.match(extend.hint, /565k tokens/);
	assert.match(wrap.hint, /20k tokens/);
	await hubFlow.answerDecisions({ ids: [requests[0].id], optionIds: ['extend'] }, { sessionId: 'web-user', kind: 'user' });
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'running');
	assert.equal(after.budget.maxTokens, 365_041 + hubBudget.BUDGET_EXTEND_TOKENS, 'token 超支要加 tokens');
	assert.equal(after.budget.maxMs, 30 * 60_000, 'token 超支不该动分钟');
	const text = chats.get('s-token').prompts.at(-1).text;
	assert.match(text, /200k tokens/, '话术要说清楚加了 tokens');
	assert.doesNotMatch(text, /加时/, '加了 tokens 就不能再说加时');
	const again = await hubSpawn.sweepHubTimeouts(Date.now());
	assert.ok(!again.includes(task.id), 'token 超支加预算后下一跳 sweep 不该再停它');
	assert.equal((await hubStore.getTask(task.id)).status, 'running');
});

await ok('token 超支 + wrap：只留收尾余量，下一跳 sweep 不再停它', async () => {
	const task = await running('token 超支收尾', 's-token-wrap', { maxMs: 30 * 60_000, maxTokens: 200_000 }, { tokens: 365_041, calls: 12 });
	await hubSpawn.sweepHubTimeouts(Date.now());
	const { requests } = await batchOf(task.id);
	await hubFlow.answerDecisions({ ids: [requests[0].id], optionIds: ['wrap'] }, { sessionId: 'web-user', kind: 'user' });
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'running');
	assert.equal(after.budget.maxTokens, 365_041 + hubBudget.WRAP_GRACE_TOKENS, '余量要盖住已用量');
	assert.ok(after.budget.maxTokens > (after.usage.tokens ?? 0), 'wrap 之后不能再算超支');
	assert.equal(after.budget.maxMs, 30 * 60_000, 'token 超支不靠加分钟');
	assert.match(chats.get('s-token-wrap').prompts.at(-1).text, /hub_report/);
	const again = await hubSpawn.sweepHubTimeouts(Date.now());
	assert.ok(!again.includes(task.id), 'wrap 之后下一跳 sweep 不该再停它');
	assert.equal((await hubStore.getTask(task.id)).status, 'running');
});

await ok('放弃：任务取消，派活者收到系统消息', async () => {
	const task = await running('放弃', 's-abandon');
	await hubSpawn.sweepHubTimeouts(Date.now());
	const { requests } = await batchOf(task.id);
	await hubFlow.answerDecisions({ ids: [requests[0].id], optionIds: ['abandon'] }, { sessionId: 'web-user', kind: 'user' });
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'cancelled');
	const inbox = await hubInbox.peekInbox('web-parent', 20);
	assert.ok(
		inbox.some((entry) => entry.taskId === task.id && /放弃/.test(entry.text)),
		'派活者要知道任务被放弃了',
	);
});

await ok('重启后：已有的卡不重建（P3-5）', async () => {
	const task = await running('重启后有卡', 's-restart-card');
	await hubSpawn.sweepHubTimeouts(Date.now());
	const first = (await hubStore.getTask(task.id)).waitingOn.ref;
	// 模拟重启：重新扫盘，内存索引按磁盘重建。
	await hubStore.loadTasks();
	const reloaded = await hubStore.getTask(task.id);
	assert.equal(reloaded.status, 'exhausted');
	assert.equal(reloaded.activeMs, 5_000, 'activeMs 要留着，不能重启就清零');
	assert.equal(reloaded.waitingOn?.ref, first, 'batchId 要留着');
	// 重启后的 sweep 只补建缺失的卡，不会再造一张。
	await hubSpawn.sweepHubTimeouts(Date.now());
	assert.equal((await hubStore.getTask(task.id)).waitingOn.ref, first);
});

await ok('重启后：旧卡还能答，答案照样生效（P3-5）', async () => {
	const task = await running('重启后答题', 's-restart-answer');
	await hubSpawn.sweepHubTimeouts(Date.now());
	const { requests } = await batchOf(task.id);
	await hubStore.loadTasks();
	await hubFlow.answerDecisions({ ids: [requests[0].id], optionIds: ['extend'] }, { sessionId: 'web-user', kind: 'user' });
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'running');
	assert.equal(after.budget.maxMs, 1_000 + hubBudget.BUDGET_EXTEND_MS);
});

await ok('重启对账：exhausted 不算中断，activeMs 保留', async () => {
	const task = await running('重启', 's-restart');
	await hubStore.transition(task.id, 'exhausted', { error: 'budget' });
	const { interrupted } = await hubStore.reconcileTasks();
	assert.equal(interrupted.includes(task.id), false, '它不是「进程没了」，是在等人');
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'exhausted');
	assert.equal(after.activeMs, 5_000);
});

rmSync(dir, { recursive: true, force: true });
if (failures.length) {
	console.error(`hub-exhausted check: ${failures.length} 项失败`);
}

await reportGate({
	name: 'check-hub-exhausted',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `hub-exhausted check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `hub-exhausted check: ok (${passed}/${passed})` },
});
