#!/usr/bin/env node
/**
 * 回归检查：P3 取消级联（cascade.ts）—— 任务后代 + 任务名下的计划（ownerTaskId 推导）。
 *
 *   node scripts/check-hub-cancel-cascade.mjs
 *
 * 守住的边界：
 *  ① hub_cancel 根任务：取消未终态后代（running/queued/waiting/reported），终态后代不动；
 *     递归关闭后代任务名下的活跃计划为 cancelled，并取消子计划里的任务；计划 step 保留不动；
 *  ② 历史：被级联取消的任务末条 history 记 by=system + ref=cascade:<根>;
 *  ③ hub_plan cancel step：只取消该步未终态任务并关闭其名下子计划，别步任务不动；
 *  ④ closePlan outcome=cancelled：取消本计划任务并递归关闭子计划；
 *  ⑤ 幂等：重复 cancelTask 不重复写事件、不重复关计划；
 *  ⑥ PI_HUB_CANCEL_CASCADE=0：只取消根任务，后代不动；
 *  ⑦ hub_cancel 工具回执带级联任务数 / 计划数。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';
import { readTaskEvents } from './lib/task-fixture.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-cancel-cascade-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
mkdirSync(plansDir, { recursive: true });
mkdirSync(join(hubDir, 'tasks'), { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;
process.env.PI_HUB_MAX_LIVE = '99';
process.env.PI_HUB_MAX_CHILDREN = '99';

const hubStore = await import(join(root, 'server/hub/task-store.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const { createHubTools } = await import(join(root, 'server/hub-tools.ts'));

const chats = new Map();
function fakeChat(sessionId) {
	const chat = {
		id: `hub:${sessionId}`,
		sessionId,
		busy: true,
		aborts: 0,
		locked: true,
		async prompt() {},
		async abort() {
			chat.aborts += 1;
			chat.busy = false;
		},
		setHubLocked(value) {
			chat.locked = value;
		},
	};
	chats.set(sessionId, chat);
	return chat;
}
hubContracts.initHub({
	registry: {
		async start() {
			return fakeChat('s-start');
		},
		async open(options) {
			return chats.get(options?.sessionId) ?? fakeChat(options?.sessionId ?? 's-open');
		},
		find(key) {
			return chats.get(key);
		},
	},
	wire() {},
	readCard: async () => ({ id: 'agent-x', kind: 'domain', domain: 'docs', maxActive: 4, tools: ['read'] }),
	listCards: async () => [],
	forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 4, tools: [] }),
	countAgents: async () => 1,
	workspaceInfo: (id) => ({ id: id ?? 'ws-1', kind: 'git', readonly: false, root: sandbox }),
	isGitWorkspace: async () => true,
	isWriteTool: () => false,
	isApprovalPending: () => false,
	emit() {},
});

/** 造任务并推进到指定状态（真实事件落盘）。 */
async function makeTask({ goal, planId = null, stepId = null, parentTaskId = null, status = 'running', sessionId = null }) {
	const created = await hubStore.createTask({
		goal,
		agent: 'agent-x',
		parent: { sessionId: 'web-main', taskId: parentTaskId },
		planId,
		stepId,
	});
	if (status === 'queued') return hubStore.getTask(created.id);
	await hubStore.transition(created.id, 'running', sessionId ? { sessionId } : {});
	if (status === 'running') return hubStore.getTask(created.id);
	if (status === 'reported') {
		await hubStore.transition(created.id, 'reported', {
			result: { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] },
		});
		return hubStore.getTask(created.id);
	}
	if (status === 'done') {
		await hubStore.transition(created.id, 'closing', {});
		await hubStore.transition(created.id, 'done', {});
		return hubStore.getTask(created.id);
	}
	if (status === 'waiting') {
		await hubStore.transition(created.id, 'waiting', { waitingFor: { by: 'main', action: 'send', reason: '暂停' } });
		return hubStore.getTask(created.id);
	}
	throw new Error(`未支持 ${status}`);
}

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

await ok('① hub_cancel 级联：任务后代 / 计划（ownerTaskId→任务所属）递归关闭，step 不动，终态不动', async () => {
	const rootPlan = await planStore.createPlan({
		goal: '取消级联根计划',
		delivery: 'shared',
		steps: [{ id: 's1', title: 'S1', owner: 'worker' }],
	});
	const rootTask = await makeTask({ goal: '被取消的根', planId: rootPlan.id, stepId: 's1', sessionId: 's-root' });
	const runningChild = await makeTask({ goal: 'running 子', parentTaskId: rootTask.id, status: 'running', sessionId: 's-run' });
	const waitingChild = await makeTask({ goal: 'waiting 子', parentTaskId: rootTask.id, status: 'waiting' });
	const reportedChild = await makeTask({ goal: 'reported 子', parentTaskId: rootTask.id, status: 'reported' });
	const doneChild = await makeTask({ goal: 'done 子', parentTaskId: rootTask.id, status: 'done' });
	const ownedPlan = await planStore.createPlan({
		goal: '子计划（owner=子任务）',
		delivery: 'shared',
		ownerTaskId: runningChild.id,
		steps: [{ id: 'w', title: 'W', owner: 'worker' }],
	});
	const grandTask = await makeTask({ goal: '子计划里的任务', planId: ownedPlan.id, stepId: 'w', status: 'running' });
	const result = await hubSpawn.cancelTask(rootTask.id, { sessionId: 'web-main', kind: 'main' });
	assert.equal(result.status, 'cancelled');
	assert.ok(result.cascade, '要有 cascade 结果');
	assert.equal(result.cascade.tasks, 4, `cascade 应取消 running/waiting/reported 子任务 + grand? runningChild, waitingChild, reportedChild, grandTask = 4，实际 ${result.cascade.tasks}`);
	assert.ok(result.cascade.plans.includes(ownedPlan.id));
	assert.equal((await hubStore.getTask(runningChild.id)).status, 'cancelled');
	assert.equal((await hubStore.getTask(waitingChild.id)).status, 'cancelled');
	assert.equal((await hubStore.getTask(reportedChild.id)).status, 'cancelled');
	assert.equal((await hubStore.getTask(doneChild.id)).status, 'done', '终态子任务不动');
	assert.equal((await hubStore.getTask(grandTask.id)).status, 'cancelled', '子计划里的任务被级联取消');
	assert.equal((await planStore.getPlan(ownedPlan.id)).closed?.outcome, 'cancelled');
	const rootPlanAfter = await planStore.getPlan(rootPlan.id);
	assert.equal(rootPlanAfter.closed, null, '根任务自己的计划不自动 close');
	assert.equal(rootPlanAfter.steps[0].doneAt, null);
	assert.equal(rootPlanAfter.steps[0].cancelledAt, null, 'hub_cancel 不动计划 step');
});

await ok('② 被级联取消的任务末条 history 记 by=system + ref=cascade:<根>', async () => {
	const rootTask = await makeTask({ goal: '级联历史根', status: 'running' });
	const child = await makeTask({ goal: '级联历史子', parentTaskId: rootTask.id, status: 'running' });
	await hubSpawn.cancelTask(rootTask.id, { sessionId: 'web-main', kind: 'main' });
	const after = await hubStore.getTask(child.id);
	const last = after.history.at(-1);
	assert.equal(last.s, 'cancelled');
	assert.equal(last.by, 'system');
	assert.equal(last.ref, `cascade:${rootTask.id}`);
});

await ok('③ hub_plan cancel step：只取消该步任务并递归关闭其名下计划，别步任务不动', async () => {
	const plan = await planStore.createPlan({
		goal: 'cancel 某一步',
		delivery: 'shared',
		steps: [
			{ id: 'step-a', title: 'A', owner: 'worker' },
			{ id: 'step-b', title: 'B', owner: 'worker' },
		],
	});
	const taskA = await makeTask({ goal: 'A 步任务', planId: plan.id, stepId: 'step-a', status: 'running' });
	const taskB = await makeTask({ goal: 'B 步任务', planId: plan.id, stepId: 'step-b', status: 'running' });
	const childPlan = await planStore.createPlan({
		goal: 'A 任务名下子计划',
		delivery: 'shared',
		ownerTaskId: taskA.id,
		steps: [{ id: 'w', title: 'W', owner: 'worker' }],
	});
	await planStore.cancelStep(plan.id, 'step-a', { reason: '只取消 A' });
	const afterPlan = await planStore.getPlan(plan.id);
	assert.ok(afterPlan.steps.find((step) => step.id === 'step-a').cancelledAt > 0);
	assert.equal(afterPlan.steps.find((step) => step.id === 'step-b').cancelledAt, null);
	assert.equal((await hubStore.getTask(taskA.id)).status, 'cancelled');
	assert.equal((await hubStore.getTask(taskB.id)).status, 'running', '别步任务不动');
	assert.equal((await planStore.getPlan(childPlan.id)).closed?.outcome, 'cancelled');
	await hubSpawn.cancelTask(taskB.id, { sessionId: 'web-main', kind: 'main' }).catch(() => undefined);
});

await ok('④ closePlan cancelled：取消本计划任务并递归关闭子计划', async () => {
	const plan = await planStore.createPlan({
		goal: '关闭取消级联',
		delivery: 'shared',
		steps: [{ id: 'work', title: '干活', owner: 'worker' }],
	});
	const task = await makeTask({ goal: '计划里的活', planId: plan.id, stepId: 'work', status: 'running' });
	const childPlan = await planStore.createPlan({
		goal: '子计划',
		delivery: 'shared',
		ownerTaskId: task.id,
		steps: [{ id: 'w', title: 'W', owner: 'worker' }],
	});
	const childTask = await makeTask({ goal: '子计划活', planId: childPlan.id, stepId: 'w', status: 'waiting' });
	const closed = await planStore.closePlan(plan.id, { outcome: 'cancelled', reason: '全部取消' });
	assert.equal(closed.closed.outcome, 'cancelled');
	assert.equal((await hubStore.getTask(task.id)).status, 'cancelled');
	assert.equal((await hubStore.getTask(childTask.id)).status, 'cancelled');
	assert.equal((await planStore.getPlan(childPlan.id)).closed?.outcome, 'cancelled');
});

await ok('⑤ 幂等：重复 cancelTask 不重复写事件、不重复关计划', async () => {
	const rootTask = await makeTask({ goal: '重复取消根', status: 'running' });
	const child = await makeTask({ goal: '重复取消子', parentTaskId: rootTask.id, status: 'running' });
	const plan = await planStore.createPlan({ goal: '重复关闭子计划', delivery: 'shared', ownerTaskId: child.id, steps: [{ id: 'w', title: 'W', owner: 'worker' }] });
	await hubSpawn.cancelTask(rootTask.id, { sessionId: 'web-main', kind: 'main' });
	const childEventsBefore = readTaskEvents(join(hubDir, 'tasks'), child.id).length;
	const planClosedAt = (await planStore.getPlan(plan.id)).closed.at;
	await new Promise((resolve) => setTimeout(resolve, 10));
	await hubSpawn.cancelTask(rootTask.id, { sessionId: 'web-main', kind: 'main' });
	assert.equal(readTaskEvents(join(hubDir, 'tasks'), child.id).length, childEventsBefore, '重复取消不追加事件');
	assert.equal((await planStore.getPlan(plan.id)).closed.at, planClosedAt, '重复取消不重写 closed.at');
});

await ok('⑥ PI_HUB_CANCEL_CASCADE=0：只取消根任务，后代不动（随后正常取消收尾）', async () => {
	process.env.PI_HUB_CANCEL_CASCADE = '0';
	try {
		const rootTask = await makeTask({ goal: '关闭级联根', status: 'running' });
		const child = await makeTask({ goal: '关闭级联子', parentTaskId: rootTask.id, status: 'running' });
		const result = await hubSpawn.cancelTask(rootTask.id, { sessionId: 'web-main', kind: 'main' });
		assert.equal(result.status, 'cancelled');
		assert.equal(result.cascade?.tasks ?? 0, 0);
		assert.equal(result.cascade?.plans.length ?? 0, 0);
		assert.equal((await hubStore.getTask(child.id)).status, 'running', '级联关闭后后代不动');
		await hubStore.transition(child.id, 'cancelled', {});
	} finally {
		delete process.env.PI_HUB_CANCEL_CASCADE;
	}
});

await ok('⑦ hub_cancel 工具回执带级联任务数 / 计划数', async () => {
	const rootTask = await makeTask({ goal: '工具回执根', status: 'running' });
	const child = await makeTask({ goal: '工具回执子', parentTaskId: rootTask.id, status: 'running' });
	const plan = await planStore.createPlan({ goal: '回执子计划', delivery: 'shared', ownerTaskId: child.id, steps: [{ id: 'w', title: 'W', owner: 'worker' }] });
	const tool = createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' }).find((item) => item.name === 'hub_cancel');
	const result = await tool.execute('c1', { task: rootTask.id });
	const body = result.content[0].text;
	assert.match(body, /已取消/);
	assert.match(body, /级联取消 1 个任务（1 个计划）/, body);
	assert.match(body, new RegExp(plan.id), body);
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-cancel-cascade',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
