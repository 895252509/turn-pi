#!/usr/bin/env node
/**
 * 回归检查：预算**只记账**（默认，不停任务）。
 *
 *   node scripts/check-hub-budget-account.mjs
 *
 * 以前预算一超就 abort + exhausted + 建卡，代价是打断一轮正在产出的活。
 * 现在默认只记账，`PI_HUB_BUDGET_ENFORCE=1` 才硬停。这里锁五件事：
 *
 *   1. 关闭时 sweep 不改状态、不 abort、不建卡，只写 `budgetFlags`；
 *   2. 首次越界给派活者收件箱一条 system 消息，第二次 sweep 不重复发；
 *   3. 时间越界与 token 越界都记（`overTimes` / `overTokens`）；
 *   4. 关闭时 `hub_send` / `reject` 的 E_BUDGET 也不拦；
 *   5. 打开开关：旧行为原样回来（exhausted + 卡 + E_BUDGET）。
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
const dir = mkdtempSync(join(tmpdir(), 'turnpi-budget-account-'));
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_MCP = '0';
// 本脚本的第一段锁「默认」，所以显式清掉（父进程可能带着它）。
delete process.env.PI_HUB_BUDGET_ENFORCE;
mkdirSync(process.env.PI_RUNTIME_DIR, { recursive: true });

const hubAccept = await import(join(root, 'server/hub/accept.ts'));
const hubBudget = await import(join(root, 'server/hub/budget.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubDecisions = await import(join(root, 'server/hub/decisions.ts'));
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

const chats = new Map();
function fakeChat(sessionId) {
	const chat = {
		id: `hub:${sessionId}`,
		sessionId,
		busy: true,
		prompts: [],
		aborted: 0,
		async prompt(text, mode) {
			chat.prompts.push({ text, mode });
		},
		async deliver(text) {
			chat.prompts.push({ text, mode: 'deliver' });
		},
		async abort() {
			chat.aborted += 1;
		},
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
	emit() {},
});

const parent = { sessionId: 'web-parent', taskId: null };

/** 造一个活任务：默认已经越界（activeMs 5s > maxMs 1s 或 token 500 > 100）。 */
async function running(goal, sessionId, budget = { maxMs: 1_000 }, usage = null) {
	const task = await hubStore.createTask({ goal, agent: 'agent-budget', parent, budget });
	await hubStore.transition(task.id, 'running', { sessionId });
	await hubStore.patchTask(task.id, usage ? { activeMs: 5_000, usage } : { activeMs: 5_000 });
	const chat = fakeChat(sessionId);
	return { task: await hubStore.getTask(task.id), chat };
}

async function inboxFor(taskId) {
	const list = await hubInbox.peekInbox('web-parent', 50);
	return list.filter((entry) => entry.taskId === taskId && entry.kind === 'system');
}

await ok('默认（关闭）：时间越界只写 budgetFlags，不改状态、不 abort、不建卡', async () => {
	const { task, chat } = await running('只记账', 's-account-1');
	// 开关每次现读：模块早已加载，这里才切 env 也必须生效。
	assert.equal(hubBudget.budgetEnforceEnabled(), false);
	const swept = await hubSpawn.sweepHubTimeouts(Date.now());
	assert.ok(!swept.includes(task.id), '只记账不该报「被停下来」');
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'running', '默认不停任务');
	assert.equal(after.waitingOn, null, '不该挂 waitingOn（那是硬停才有的）');
	assert.equal(chat.aborted, 0, '不该 abort 正在跑的一轮');
	assert.equal(after.budgetFlags?.overTimes, true, '要记下超的是时间');
	assert.ok(after.budgetFlags?.firstSeenAt > 0, '要记下第一次越界的时间');
	const notes = await inboxFor(task.id);
	assert.equal(notes.length, 1, '首次越界给派活者一条 system 消息');
	assert.match(notes[0].text, /只记账/, '文案要说清没停任务');
});

await ok('第二次 sweep：不重复提示、状态仍然不动', async () => {
	const { task } = await running('不重复', 's-account-2');
	await hubSpawn.sweepHubTimeouts(Date.now());
	const first = (await hubStore.getTask(task.id)).budgetFlags.firstSeenAt;
	await hubSpawn.sweepHubTimeouts(Date.now() + 60_000);
	await hubSpawn.sweepHubTimeouts(Date.now() + 120_000);
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'running');
	assert.equal(after.budgetFlags.firstSeenAt, first, 'firstSeenAt 不该被后续 sweep 刷新');
	assert.equal((await inboxFor(task.id)).length, 1, '提示只发一次，别刷屏');
});

await ok('token 越界：也记账，两个维度都留着', async () => {
	const { task } = await running('烧超了', 's-account-3', { maxMs: 1_000, maxTokens: 100 }, { tokens: 500, calls: 3 });
	await hubSpawn.sweepHubTimeouts(Date.now());
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'running');
	assert.equal(after.budgetFlags.overTokens, true);
	assert.equal(after.budgetFlags.overTimes, true, '时间也超了，不该只记一个维度');
	assert.equal((await inboxFor(task.id)).length, 1);
});

await ok('关闭时 hub_send 不拦（E_BUDGET 受开关控制）', async () => {
	const { task } = await running('发话', 's-account-4', { maxMs: 30 * 60_000, maxTokens: 100 }, { tokens: 500, calls: 1 });
	const sent = await hubSpawn.sendToTask({ task: task.id, text: '接着跑' }, { sessionId: 'web-parent' });
	assert.equal(sent.taskId, task.id);
	assert.equal(chats.get('s-account-4').prompts.at(-1).text, '接着跑');
});

await ok('关闭时 reject 不拦（打回拦截同样受开关控制）', async () => {
	const { task } = await running('打回', 's-account-5', { maxMs: 30 * 60_000, maxTokens: 100 }, { tokens: 500, calls: 1 });
	await hubStore.transition(task.id, 'reported', { result: { did: 'x', how: 'y' } });
	const rejected = await hubAccept.rejectTask(task.id, { sessionId: 'web-parent' }, '还差一次测试');
	assert.equal(rejected.status, 'running');
	assert.equal(rejected.rejects, 1);
});

await ok('打开开关：旧行为回来（exhausted + 卡 + hub_send 的 E_BUDGET）', async () => {
	process.env.PI_HUB_BUDGET_ENFORCE = '1';
	try {
		assert.equal(hubBudget.budgetEnforceEnabled(), true);
		const { task, chat } = await running('硬停', 's-account-6');
		const swept = await hubSpawn.sweepHubTimeouts(Date.now());
		assert.ok(swept.includes(task.id), '硬停模式要报「被停下来」');
		const after = await hubStore.getTask(task.id);
		assert.equal(after.status, 'exhausted');
		assert.equal(after.waitingOn?.kind, 'budget', '要给用户一张预算卡');
		assert.equal(chat.aborted, 1, '硬停要先 abort 这一轮');
		const requests = await hubDecisions.batchRequests(after.waitingOn.ref);
		assert.equal(requests.length, 1, '一张卡');

		const budgeted = await running('发话被拦', 's-account-7', { maxMs: 30 * 60_000, maxTokens: 100 }, { tokens: 500, calls: 1 });
		await assert.rejects(
			() => hubSpawn.sendToTask({ task: budgeted.task.id, text: '接着跑' }, { sessionId: 'web-parent' }),
			(error) => error.code === 'E_BUDGET',
		);
	} finally {
		delete process.env.PI_HUB_BUDGET_ENFORCE;
	}
	assert.equal(hubBudget.budgetEnforceEnabled(), false, '删掉 env 就该回到只记账');
});

rmSync(dir, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项未通过：`);
	for (const name of failures) console.error(' -', name);
}

await reportGate({
	name: 'check-hub-budget-account',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项未通过` : `\n全部通过（${passed} 项）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n全部通过（${passed} 项）` },
});
