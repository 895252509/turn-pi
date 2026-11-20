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
 *   2. sweep 只停一次，并建一张 3 选项的卡；
 *   3. 再扫一跳不会重复建卡（否则用户会看到一堆一样的卡）；
 *   4. 三个答案各自的后果：加时回 running 并加预算、收尾只要求 report、放弃直接取消；
 *   5. 重启对账不把 exhausted 当「中断」，activeMs 保留。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-exhausted-'));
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

async function running(goal, sessionId, budget = { maxMs: 1_000 }) {
	const task = await hubStore.createTask({ goal, agent: 'agent-budget', parent, budget });
	await hubStore.transition(task.id, 'running', { sessionId });
	await hubStore.patchTask(task.id, { activeMs: 5_000 });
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

await ok('收尾：回 running，但只让它 hub_report', async () => {
	const task = await running('收尾', 's-wrap');
	await hubSpawn.sweepHubTimeouts(Date.now());
	const { requests } = await batchOf(task.id);
	await hubFlow.answerDecisions({ ids: [requests[0].id], optionIds: ['wrap'] }, { sessionId: 'web-user', kind: 'user' });
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'running');
	assert.equal(after.budget.maxMs, 1_000, '收尾不加预算');
	assert.match(chats.get('s-wrap').prompts.at(-1).text, /hub_report/);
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
	process.exit(1);
}
console.log(`hub-exhausted check: ok (${passed}/${passed})`);
