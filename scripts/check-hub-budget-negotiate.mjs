#!/usr/bin/env node
/**
 * 回归检查：主脑协商额度（`hub_budget`，P3-6）。
 *
 *   node scripts/check-hub-budget-negotiate.mjs
 *
 * 以前额度只有一条路：预算卡（问**用户**）→ 答「加时 / 收尾 / 放弃」。
 * 主脑明知「还差 20 分钟跑完测试」也只能停下来等人。`hub_budget` 让主脑自己给额度。
 *
 * 这里锁六件事：
 *   1. 只有主脑、只对自己的任务：别人的任务 E_FORBIDDEN，不在 running / exhausted 的 E_STATE；
 *   2. addTokens 从 `max(当前上限, 已用)` 起算（不是从上限起算），addMs 不影响 maxMs；
 *   3. wrap 只给收尾余量，加完 sweep 不再把它停回 exhausted；
 *   4. exhausted 调用后：回 running、waitingOn === null、原卡不再 pending、额度只加一次；
 *   5. 加额度会往主脑收件箱写 system 消息（加了多少 / 原上限 / 已用 / reason）；
 *   6. `hub_send` 加额度前报 E_BUDGET 并指向 hub_budget，加完额度后能发。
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
const dir = mkdtempSync(join(tmpdir(), 'turnpi-budget-negotiate-'));
// 硬停路径（E_BUDGET / exhausted）在这个脚本里要生效：默认是只记账。
process.env.PI_HUB_BUDGET_ENFORCE = '1';
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_MCP = '0';
mkdirSync(process.env.PI_RUNTIME_DIR, { recursive: true });

const hubBudget = await import(join(root, 'server/hub/budget.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubDecisions = await import(join(root, 'server/hub/decisions.ts'));
const hubInbox = await import(join(root, 'server/hub/inbox.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));
const hubTools = await import(join(root, 'server/hub-tools.ts'));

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
		busy: false,
		prompts: [],
		async prompt(text, mode) {
			chat.prompts.push({ text, mode });
		},
		async deliver(text) {
			chat.prompts.push({ text, mode: 'deliver' });
		},
		async abort() {},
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
	readCard: async () => ({ id: 'agent-budget2', kind: 'domain', maxActive: 1, tools: ['read'] }),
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

const parent = { sessionId: 'web-main', taskId: null };

/** 起一个 running 任务；`usage` 给了就当「已经烧了这么多 token」。 */
async function running(goal, sessionId, budget, usage = null) {
	const task = await hubStore.createTask({ goal, agent: 'agent-budget2', parent, budget });
	await hubStore.transition(task.id, 'running', { sessionId });
	await hubStore.patchTask(task.id, usage ? { activeMs: 5_000, usage } : { activeMs: 5_000 });
	fakeChat(sessionId);
	return hubStore.getTask(task.id);
}

await ok('非主脑 / 别人的任务被拒；不在 running / exhausted 的报 E_STATE', async () => {
	const task = await running('越权', 's-over', { maxMs: 30 * 60_000, maxTokens: 200_000 });
	await assert.rejects(
		() => hubBudget.budgetTask({ task: task.id, addTokens: 1_000 }, { sessionId: 'web-other' }),
		/只有派活者/,
	);
	// 主脑自己也仍然要按状态来：reported 之后不该再有人给它加额度。
	await hubStore.transition(task.id, 'reported');
	await assert.rejects(
		() => hubBudget.budgetTask({ task: task.id, addTokens: 1_000 }, { sessionId: 'web-main' }),
		/只有 running \/ exhausted/,
	);
	// 工具层再挡一次：执行岗位里有这个 schema 也调不动。
	const workerTools = hubTools.createHubTools({ sessionId: 's-worker', cardKind: 'domain' });
	const budgetTool = workerTools.find((tool) => tool.name === 'hub_budget');
	assert.ok(budgetTool, 'schema 要在注册表里');
	await assert.rejects(
		() => budgetTool.execute('call-1', { task: task.id, addTokens: 1_000 }),
		/只有主脑/,
	);
});

await ok('addTokens 从 max(当前上限, 已用) 起算；maxMs 不动', async () => {
	const task = await running('加 token', 's-tokens', { maxMs: 30 * 60_000, maxTokens: 200_000 }, { tokens: 365_041, calls: 3 });
	const result = await hubBudget.budgetTask(
		{ task: task.id, addTokens: 50_000, reason: '还差一次测试' },
		{ sessionId: 'web-main' },
	);
	assert.equal(result.status, 'running');
	// 365041 已经超了 200000：从 200000 起算等于没加，下一跳 sweep 立刻再停一次。
	assert.equal(result.budget.maxTokens, 365_041 + 50_000);
	assert.equal(result.budget.maxMs, 30 * 60_000, 'token 超支不该顺手加分钟');
	assert.equal(result.usage.tokens, 365_041);
	const after = await hubStore.getTask(task.id);
	assert.equal(after.budget.maxTokens, 415_041);
	assert.equal(after.budget.maxMs, 30 * 60_000);
	const inbox = await hubInbox.peekInbox('web-main', 20);
	const note = inbox.find((entry) => entry.taskId === task.id && entry.kind === 'system');
	assert.ok(note, '主脑收件箱要有一条 system 消息');
	assert.match(note.text, /\+50000 tokens/, '要说加了多少');
	assert.match(note.text, /200000/, '要说原上限');
	assert.match(note.text, /365041/, '要说已用');
	assert.match(note.text, /还差一次测试/, '要带 reason');
});

await ok('wrap：只给收尾余量，之后 sweep 不再停', async () => {
	const task = await running('收尾余量', 's-wrap2', { maxMs: 1_000 });
	const result = await hubBudget.budgetTask({ task: task.id, wrap: true }, { sessionId: 'web-main' });
	assert.equal(result.budget.maxMs, 1_000 + hubBudget.WRAP_GRACE_MS);
	assert.ok(result.budget.maxMs > result.usage.activeMs, '余量要盖住已跑的 active time');
	const swept = await hubSpawn.sweepHubTimeouts(Date.now());
	assert.ok(!swept.includes(task.id), 'wrap 之后下一跳 sweep 不该再停它');
	assert.equal((await hubStore.getTask(task.id)).status, 'running');
});

await ok('exhausted：拉回 running、waitingOn 清空、原卡不再 pending、额度只加一次', async () => {
	const task = await running('停住后加额度', 's-exhausted2', { maxMs: 30 * 60_000, maxTokens: 200_000 }, { tokens: 365_041, calls: 4 });
	// 先让它真的停成 exhausted 并建卡（token 超支那条路）。
	await hubStore.patchTask(task.id, { budget: { maxMs: 30 * 60_000, maxTokens: 200_000 } });
	assert.equal((await hubSpawn.sweepHubTimeouts(Date.now())).includes(task.id), true);
	const stopped = await hubStore.getTask(task.id);
	assert.equal(stopped.status, 'exhausted');
	assert.equal(stopped.waitingOn?.kind, 'budget');
	const batchId = stopped.waitingOn.ref;
	const open = await hubDecisions.batchRequests(batchId);
	assert.equal(open[0].status, 'pending');

	const result = await hubBudget.budgetTask(
		{ task: task.id, addTokens: 100_000, reason: '跑完回归' },
		{ sessionId: 'web-main' },
	);
	assert.equal(result.status, 'running');
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'running', 'exhausted 要能直接拉回 running');
	assert.equal(after.waitingOn, null);
	assert.equal(after.error, null);
	// 只加一笔：365041 + 100000，不是 565041（决策流程再恢复一次就会变成那样）。
	assert.equal(after.budget.maxTokens, 365_041 + 100_000);
	const closed = await hubDecisions.batchRequests(batchId);
	assert.equal(closed[0].status, 'deferred', '那张卡不该还挂着等答案');
	// 卡片关掉之后，再点一次同一个答案也不会二次加额度（状态已经不是 exhausted）。
	assert.equal((await hubStore.getTask(task.id)).budget.maxTokens, 365_041 + 100_000);
});

await ok('hub_send：加额度前 E_BUDGET（文案指向 hub_budget），加完能发', async () => {
	const task = await running('发话被拦', 's-send2', { maxMs: 30 * 60_000, maxTokens: 100_000 }, { tokens: 365_041, calls: 2 });
	await assert.rejects(
		() => hubSpawn.sendToTask({ task: task.id, text: '接着跑测试' }, { sessionId: 'web-main' }),
		(error) => {
			assert.equal(error.code, 'E_BUDGET');
			assert.match(error.message, /hub_budget/, '文案要说下一步该调 hub_budget');
			return true;
		},
	);
	const result = await hubBudget.budgetTask(
		{ task: task.id, addTokens: 10_000, message: '额度加了，接着跑测试' },
		{ sessionId: 'web-main' },
	);
	assert.equal(result.status, 'running');
	const chat = chats.get('s-send2');
	assert.match(chat.prompts.at(-1).text, /接着跑测试/, 'message 要真的投给 worker');
	const sent = await hubSpawn.sendToTask({ task: task.id, text: '再补一句' }, { sessionId: 'web-main' });
	assert.equal(sent.taskId, task.id, '加完额度 hub_send 不该再被 E_BUDGET 拦住');
	assert.equal(sent.mode, 'prompt');
});

rmSync(dir, { recursive: true, force: true });
if (failures.length) {
	console.error(`hub-budget-negotiate check: ${failures.length} 项失败`);
}

await reportGate({
	name: 'check-hub-budget-negotiate',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `hub-budget-negotiate check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `hub-budget-negotiate check: ok (${passed}/${passed})` },
});
