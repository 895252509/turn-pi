#!/usr/bin/env node
/**
 * P3a 回归：计划显式清单（plan.json）+ ownerTaskId + hub_plan done/reopen/cancel/close
 * + hub_spawn 缺归属自动建计划 + verify 只取 plan.steps[stepId].verify。
 *
 *   node scripts/check-hub-plan-p3a.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-p3a-'));
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = join(sandbox, 'hub');
process.env.PI_HUB_MAX_LIVE = '99';
process.env.PI_HUB_MAX_CHILDREN = '99';

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));
const planFormat = await import(join(root, 'server/hub/plan-format.ts'));
const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubClosing = await import(join(root, 'server/hub/closing.ts'));
const { createHubTools } = await import(join(root, 'server/hub-tools.ts'));
await import(join(root, 'server/hub/accept.ts'));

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
		console.error('     ', error instanceof Error ? error.stack ?? error.message : String(error));
	}
}
async function rejectionCode(fn, code) {
	try {
		await fn();
	} catch (error) {
		assert.equal(error?.code, code, `期望 ${code}，实际 ${error?.code ?? error}`);
		return error;
	}
	throw new Error(`期望抛 ${code}，实际成功`);
}

const cards = {
	'agent-dev': { id: 'agent-dev', kind: 'domain', domain: 'ci', maxActive: 2, tools: ['read', 'bash', 'edit'] },
	'agent-read': { id: 'agent-read', kind: 'domain', domain: 'docs', maxActive: 2, tools: ['read'] },
};
const chats = [];
const registry = {
	async start(options) {
		const chat = {
			id: `hub:${options.hub?.taskId ?? 'x'}`,
			sessionId: `s-${chats.length + 1}`,
			busy: false,
			async prompt() {},
			async abort() {},
			setHubLocked() {},
			on() {
				return () => {};
			},
		};
		chats.push(chat);
		return chat;
	},
	async open() {
		return chats.at(-1);
	},
	find() {
		return undefined;
	},
};
hubContracts.initHub({
	registry,
	wire() {},
	readCard: async (id) => cards[id],
	listCards: async () => Object.values(cards),
	forkCard: async () => cards['agent-dev'],
	countAgents: async () => 2,
	workspaceInfo: (id) => ({ id: id ?? 'ws', kind: 'dir', readonly: false, root: sandbox }),
	isGitWorkspace: async () => false,
	isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
	isApprovalPending: () => false,
	emit() {},
});

let seq = 0;
async function makeTask({ goal = '测试任务', planId = null, stepId = null, sessionId = null, parentSession = 'web-main' } = {}) {
	seq += 1;
	const task = await taskStore.createTask({
		goal,
		agent: 'agent-read',
		parent: { sessionId: parentSession },
		planId,
		stepId,
	});
	if (sessionId || planId) {
		await taskStore.transition(task.id, 'running', { sessionId: sessionId ?? `s-task-${seq}` });
	}
	return taskStore.getTask(task.id);
}

await ok('① createPlan 落 plan.json 显式清单：无 judgments.jsonl / rev / 旧字段', async () => {
	const plan = await planStore.createPlan({
		goal: '显式清单计划',
		delivery: 'git',
		steps: [
			{ id: 'dispatch', title: '派活', owner: 'main' },
			{ id: 'develop', title: '开发', owner: 'worker', dependsOn: ['dispatch'], verify: 'npm test', note: '写代码' },
		],
	});
	assert.equal(plan.ownerTaskId, null, 'main 建计划 ownerTaskId=null');
	const file = join(process.env.PI_HUB_DIR, 'plans', plan.id, 'plan.json');
	const raw = JSON.parse(readFileSync(file, 'utf8'));
	assert.equal(raw.id, plan.id);
	assert.equal(raw.goal, '显式清单计划');
	assert.equal(raw.ownerTaskId, null);
	assert.equal(raw.delivery, 'git');
	assert.equal(raw.closed, null);
	assert.deepEqual(Object.keys(raw.steps[0]).sort(), [
		'cancelledAt',
		'dependsOn',
		'doneAt',
		'id',
		'note',
		'owner',
		'title',
		'verify',
	]);
	assert.equal(raw.steps[1].verify, 'npm test');
	assert.equal('rev' in raw, false);
	assert.equal('parentPlanId' in raw, false);
	assert.equal('rootPlanId' in raw, false);
	assert.equal(existsSync(join(process.env.PI_HUB_DIR, 'plans', plan.id, 'judgments.jsonl')), false, '不写 judgments.jsonl');
	// 旧格式结构（带 rev / createdBy / kind）不收
	const legacy = planFormat.normalizeStructure(
		{
			id: 'p-legacy-0001',
			goal: '旧',
			delivery: 'git',
			rev: 3,
			steps: [{ id: 'develop', title: '开发', owner: 'worker', kind: 'develop' }],
		},
		'p-legacy-0001',
	);
	assert.equal(legacy, undefined, '旧格式（kind/rev）拒绝加载');
});

await ok('② ownerTaskId：worker 建必须是自己的 task.id；别人/空拒绝', async () => {
	const workerTask = await makeTask({ sessionId: 's-worker-plan', parentSession: 'web-worker-parent' });
	const own = await planStore.createPlan({
		goal: 'worker 自己的计划',
		delivery: 'shared',
		ownerTaskId: workerTask.id,
		actor: { sessionId: 's-worker-plan', kind: 'worker', taskId: workerTask.id },
	});
	assert.equal(own.ownerTaskId, workerTask.id);
	await rejectionCode(
		() =>
			planStore.createPlan({
				goal: '冒名计划',
				delivery: 'shared',
				ownerTaskId: workerTask.id,
				actor: { sessionId: 's-other', kind: 'worker', taskId: 't-other-0001' },
			}),
		'E_PLAN_FORBIDDEN',
	);
	await rejectionCode(
		() =>
			planStore.createPlan({
				goal: 'worker 建主脑计划',
				delivery: 'shared',
				ownerTaskId: null,
				actor: { sessionId: 's-worker-plan', kind: 'worker', taskId: workerTask.id },
			}),
		'E_PLAN_FORBIDDEN',
	);
	await rejectionCode(
		() => planStore.updatePlan(own.id, { note: 'x', step: 'dispatch', actor: { sessionId: 's-other', kind: 'worker', taskId: 't-other-0001' } }),
		'E_PLAN_FORBIDDEN',
	);
});

await ok('③ update 显式写 steps/goal/step 字段；done/reopen 只写显式时间；done 拒绝活跃子任务/子计划并列出', async () => {
	const plan = await planStore.createPlan({
		goal: '初版',
		delivery: 'shared',
		steps: [
			{ id: 'develop', title: '开发', owner: 'worker' },
			{ id: 'accept', title: '验收', owner: 'main', dependsOn: ['develop'] },
		],
	});
	const updated = await planStore.updatePlan(plan.id, {
		goal: '改后目标',
		step: 'develop',
		verify: 'exit 0',
		note: '备注',
	});
	assert.equal(updated.goal, '改后目标');
	assert.equal(updated.steps[0].verify, 'exit 0');
	assert.equal(updated.steps[0].note, '备注');
	const task = await makeTask({ planId: plan.id, stepId: 'develop' });
	const child = await planStore.createPlan({
		goal: '子计划',
		delivery: 'shared',
		ownerTaskId: task.id,
		steps: [{ id: 'work', title: '子活', owner: 'worker' }],
	});
	const error = await rejectionCode(() => planStore.doneStep(plan.id, 'develop'), 'E_PLAN_STEP_BUSY');
	assert.match(error.message, new RegExp(task.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), '列出活跃子任务');
	assert.match(error.message, new RegExp(child.id), '列出活跃子计划');
	// 取消步骤：cancelledAt + 级联取消任务 + 递归关闭子计划
	const cancelled = await planStore.cancelStep(plan.id, 'develop', { reason: '不做了', actor: { sessionId: 'web-main', kind: 'main' } });
	assert.ok(cancelled.steps[0].cancelledAt, 'cancel 写 cancelledAt');
	assert.equal((await taskStore.getTask(task.id)).status, 'cancelled', '取消 step 级联取消未终态任务');
	assert.equal((await planStore.getPlan(child.id)).closed?.outcome, 'cancelled', '递归关闭子计划为 cancelled');
	const reopened = await planStore.reopenStep(plan.id, 'develop');
	assert.equal(reopened.steps[0].cancelledAt, null);
	assert.equal(reopened.steps[0].doneAt, null);
	const done = await planStore.doneStep(plan.id, 'develop');
	assert.ok(done.steps[0].doneAt > 0);
	const reopened2 = await planStore.reopenStep(plan.id, 'develop');
	assert.equal(reopened2.steps[0].doneAt, null, 'reopen 清 doneAt');
});

await ok('④ close：done 要求所有 step 终结且无活跃子计划；blocked 保留并列出活跃子计划；cancelled 级联；已关闭只读', async () => {
	const plan = await planStore.createPlan({
		goal: '关闭语义',
		delivery: 'shared',
		steps: [
			{ id: 'develop', title: '开发', owner: 'worker' },
			{ id: 'accept', title: '验收', owner: 'main' },
		],
	});
	await rejectionCode(() => planStore.closePlan(plan.id, { outcome: 'done', reason: '做完' }), 'E_PLAN_CLOSE');
	const task = await makeTask({ planId: plan.id, stepId: 'develop' });
	await taskStore.transition(task.id, 'cancelled', { error: null });
	await planStore.doneStep(plan.id, 'develop');
	await planStore.doneStep(plan.id, 'accept');
	// 步骤已终结后，任务名下又挂了一个未关闭子计划：close done 仍拒绝并列出
	const child = await planStore.createPlan({
		goal: '活跃子计划',
		delivery: 'shared',
		ownerTaskId: task.id,
		steps: [{ id: 'work', title: '子活', owner: 'worker' }],
	});
	const err = await rejectionCode(() => planStore.closePlan(plan.id, { outcome: 'done', reason: '全做完' }), 'E_PLAN_OPEN_CHILDREN');
	assert.match(err.message, new RegExp(child.id), 'done 列出活跃子计划');
	const blocked = await planStore.closePlan(plan.id, { outcome: 'blocked', reason: '等子计划' });
	assert.equal(blocked.closed?.outcome, 'blocked');
	assert.ok(blocked.children.some((item) => item.planId === child.id && !item.closed), 'blocked 视图列出活跃子计划');
	const tools = createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' });
	const planTool = tools.find((item) => item.name === 'hub_plan');
	const read = await planTool.execute('r1', { op: 'read', plan: plan.id });
	assert.match(read.content[0].text, new RegExp(child.id));
	// 已关闭只读
	await rejectionCode(() => planStore.updatePlan(plan.id, { goal: '改历史' }), 'E_PLAN_CLOSED');
	await rejectionCode(() => planStore.doneStep(plan.id, 'develop'), 'E_PLAN_CLOSED');
	await rejectionCode(() => planStore.reopenStep(plan.id, 'develop'), 'E_PLAN_CLOSED');
	await rejectionCode(() => planStore.cancelStep(plan.id, 'develop'), 'E_PLAN_CLOSED');
	await rejectionCode(() => planStore.closePlan(plan.id, { outcome: 'cancelled', reason: '再关' }), 'E_PLAN_CLOSED');

	// cancelled 级联
	const p2 = await planStore.createPlan({
		goal: '取消关闭',
		delivery: 'shared',
		steps: [{ id: 'develop', title: '开发', owner: 'worker' }],
	});
	const t2 = await makeTask({ planId: p2.id, stepId: 'develop' });
	const c2 = await planStore.createPlan({
		goal: '子计划2',
		delivery: 'shared',
		ownerTaskId: t2.id,
		steps: [{ id: 'work', title: '子活', owner: 'worker' }],
	});
	const closedCancelled = await planStore.closePlan(p2.id, { outcome: 'cancelled', reason: '整个取消' });
	assert.equal(closedCancelled.closed?.outcome, 'cancelled');
	assert.equal((await taskStore.getTask(t2.id)).status, 'cancelled');
	assert.equal((await planStore.getPlan(c2.id)).closed?.outcome, 'cancelled');
	// supersedes 只能指已关闭计划
	const next = await planStore.createPlan({ goal: '接替', delivery: 'shared', supersedesPlanId: p2.id });
	assert.equal(next.supersedesPlanId, p2.id);
	await rejectionCode(
		() => planStore.createPlan({ goal: '接替未关闭', delivery: 'shared', supersedesPlanId: plan.id === p2.id ? p2.id : next.id }),
		'E_PLAN_SUPERSEDES',
	);
});

await ok('⑤ hub_spawn：缺 planId+stepId 自动建最简计划并绑定（ownerTaskId 按调用方）；显式 pair 校验并绑定', async () => {
	const tool = createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' }).find(
		(item) => item.name === 'hub_spawn',
	);
	const auto = await tool.execute('s1', { goal: '自动计划任务', agent: 'agent-read', delivery: 'shared' });
	assert.match(auto.content[0].text, /计划[： ]p-/);
	const tasks = await taskStore.listTasks({ limit: 100 });
	const spawned = tasks.find((task) => task.goal === '自动计划任务');
	assert.ok(spawned.planId && spawned.stepId, '任务绑定到自动建的计划步骤');
	const autoPlan = await planStore.getPlan(spawned.planId);
	assert.equal(autoPlan.ownerTaskId, null, 'main 自动建计划 ownerTaskId=null');
	assert.equal(autoPlan.steps.length, 1);
	assert.equal(autoPlan.steps[0].id, spawned.stepId);
	await hubSpawn.cancelTask(spawned.id, { sessionId: 'web-main', kind: 'main' }).catch(() => undefined);
	// worker 自动建：ownerTaskId 是自己的 task.id
	const workerTask = await makeTask({ sessionId: 's-worker-spawn', parentSession: 'web-worker-parent' });
	const workerTools = createHubTools({ sessionId: 's-worker-spawn', cardKind: 'worker', agentId: 'agent-read', taskId: workerTask.id });
	const workerSpawn = workerTools.find((item) => item.name === 'hub_spawn');
	const workerAuto = await workerSpawn.execute('s2', { goal: 'worker 自己派活', agent: 'agent-read', delivery: 'shared' });
	assert.match(workerAuto.content[0].text, /计划[： ]p-/);
	const t2s = await taskStore.listTasks({ limit: 100 });
	const childTask = t2s.find((task) => task.goal === 'worker 自己派活');
	const childPlan = await planStore.getPlan(childTask.planId);
	assert.equal(childPlan.ownerTaskId, workerTask.id);
});

await ok('⑥ hub_plan 工具 op=create/update/done/reopen/cancel/close 全链路，旧参数无 rev 锁', async () => {
	const tools = createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' });
	const planTool = tools.find((item) => item.name === 'hub_plan');
	const create = await planTool.execute('p1', {
		op: 'create',
		goal: '工具链',
		delivery: 'shared',
		steps: [{ id: 'work', title: '执行', owner: 'worker', verify: 'exit 0' }],
	});
	assert.match(create.content[0].text, /计划[： ]p-/);
	const created = (await planStore.listPlans({ limit: 100 })).find((plan) => plan.goal === '工具链');
	assert.ok(created);
	assert.equal(created.ownerTaskId, null);
	const done = await planTool.execute('p2', { op: 'done', plan: created.id, step: 'work' });
	assert.match(done.content[0].text, /done/);
	const reopened = await planTool.execute('p3', { op: 'reopen', plan: created.id, step: 'work' });
	assert.match(reopened.content[0].text, /重开/);
	const cancelled = await planTool.execute('p4', { op: 'cancel', plan: created.id, step: 'work', reason: '不要了' });
	assert.match(cancelled.content[0].text, /取消/);
	const closed = await planTool.execute('p5', { op: 'close', plan: created.id, outcome: 'done', reason: '收口' });
	assert.match(closed.content[0].text, /已关闭/);
	await assert.rejects(() => planTool.execute('p6', { op: 'close', plan: created.id, outcome: 'done', reason: '再关' }), /已经关闭|已关闭/);
});

await ok('⑦ verify 只取 plan.steps[stepId].verify，删 PI_HUB_VERIFY_CMD 兜底', async () => {
	const plan = await planStore.createPlan({
		goal: 'verify 取用',
		delivery: 'shared',
		steps: [{ id: 'work', title: '执行', owner: 'worker' }],
	});
	const task = await makeTask({ planId: plan.id, stepId: 'work' });
	process.env.PI_HUB_VERIFY_CMD = 'exit 1';
	try {
		const skipped = await hubClosing.verifyStep.run({ task, step: 'verify', data: {}, setData: async () => {} });
		assert.equal(skipped.kind, 'done');
		assert.equal(skipped.data?.verify, 'skipped', '没写 verify 就不验证（不读 env）');
		await planStore.updatePlan(plan.id, { step: 'work', verify: 'exit 0' });
		const task2 = await taskStore.getTask(task.id);
		const passed = await hubClosing.verifyStep.run({ task: task2, step: 'verify', data: {}, setData: async () => {} });
		assert.equal(passed.kind, 'done');
		assert.equal(passed.data?.verify, 'passed');
	} finally {
		delete process.env.PI_HUB_VERIFY_CMD;
	}
});

await ok('⑧ accept 前置门：任务拥有计划（ownerTaskId=task.id）未 close 时拒绝并列出', async () => {
	const owner = await makeTask({ sessionId: 's-owner-accept' });
	await taskStore.transition(owner.id, 'reported', {
		result: { outcome: 'done', did: '做了', how: 'h', pitfalls: [], tools: [], evidence: [] },
	});
	const owned = await planStore.createPlan({
		goal: 'owner 名下的计划',
		delivery: 'shared',
		ownerTaskId: owner.id,
		steps: [{ id: 'work', title: '执行', owner: 'worker' }],
	});
	const { acceptTask } = await import(join(root, 'server/hub/accept.ts'));
	const error = await rejectionCode(
		() => acceptTask(owner.id, { sessionId: 'web-other', kind: 'worker' }),
		'E_FORBIDDEN',
	);
	assert.ok(error);
	// 用派活者身份（parent session）验收，才会走到 open plan 门
	const err2 = await rejectionCode(
		() => acceptTask(owner.id, { sessionId: 'web-main', kind: 'main' }),
		'E_PLAN_OPEN_CHILDREN',
	);
	assert.match(err2.message, new RegExp(owned.id));
});

await ok('⑨ 显式 planId+stepId 绑定（含权限）；hub_cancel 递归关闭后代任务名下的计划、step 不动', async () => {
	const plan = await planStore.createPlan({
		goal: '显式绑定',
		delivery: 'shared',
		steps: [
			{ id: 'step-a', title: 'A', owner: 'worker' },
			{ id: 'step-b', title: 'B', owner: 'worker' },
		],
	});
	const spawningTask = await makeTask({ planId: plan.id, stepId: 'step-a', sessionId: 's-step-a' });
	const otherTask = await makeTask({ planId: plan.id, stepId: 'step-b', sessionId: 's-step-b' });
	const mainTools = createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' });
	const mainSpawn = mainTools.find((item) => item.name === 'hub_spawn');
	const bound = await mainSpawn.execute('x1', { goal: '显式绑定任务', agent: 'agent-read', delivery: 'shared', planId: plan.id, stepId: 'step-a' });
	assert.match(bound.content[0].text, new RegExp(`${plan.id}/step-a`));
	// 正在执行 step-a 的 worker 可在同一条步骤下派活
	const workerTools = createHubTools({ sessionId: 's-step-a', cardKind: 'worker', agentId: 'agent-read', taskId: spawningTask.id });
	const workerSpawn = workerTools.find((item) => item.name === 'hub_spawn');
	const child = await workerSpawn.execute('x2', { goal: '同步骤子任务', agent: 'agent-read', delivery: 'shared', planId: plan.id, stepId: 'step-a' });
	assert.match(child.content[0].text, new RegExp(`${plan.id}/step-a`));
	// 不在该步骤、也不拥有该计划的 worker 被拒绝
	const otherTools = createHubTools({ sessionId: 's-step-b', cardKind: 'worker', agentId: 'agent-read', taskId: otherTask.id });
	const otherSpawn = otherTools.find((item) => item.name === 'hub_spawn');
	await rejectionCode(
		() => otherSpawn.execute('x3', { goal: '越权', agent: 'agent-read', delivery: 'shared', planId: plan.id, stepId: 'step-a' }),
		'E_PLAN_FORBIDDEN',
	);
	// 委派继承父任务 planId/stepId
	const parentTask = await makeTask({ goal: '委派父任务', planId: plan.id, stepId: 'step-a' });
	await taskStore.transition(parentTask.id, 'reported', {
		result: { outcome: 'done', did: 'x', how: 'h', pitfalls: [], tools: [], evidence: [] },
	});
	const driver = await hubClosing.runClosing(parentTask.id, {
		steps: [
			{
				name: 'delegate',
				async run() {
					return { kind: 'needs-worker', goal: '收尾委派' };
				},
			},
		],
	});
	const delegated = await taskStore.getTask(driver.waitingFor?.ref);
	assert.ok(delegated, '委派要派出子任务');
	assert.equal(delegated.planId, plan.id, '委派继承父任务 planId');
	assert.equal(delegated.stepId, 'step-a', '委派继承父任务 stepId');
	await hubSpawn.cancelTask(delegated.id, { sessionId: 'web-main', kind: 'main' }).catch(() => undefined);

	// hub_cancel：取消任务+后代，递归关闭后代任务名下计划，step 保留不动
	const p = await planStore.createPlan({
		goal: '取消级联',
		delivery: 'shared',
		steps: [{ id: 's1', title: 'S1', owner: 'worker' }],
	});
	const root = await makeTask({ planId: p.id, stepId: 's1' });
	const owned = await planStore.createPlan({
		goal: '后代任务名下计划',
		delivery: 'shared',
		ownerTaskId: root.id,
		steps: [{ id: 'w', title: 'W', owner: 'worker' }],
	});
	const grand = await makeTask({ planId: owned.id, stepId: 'w' });
	const cancelled = await hubSpawn.cancelTask(root.id, { sessionId: 'web-main', kind: 'main' });
	assert.equal(cancelled.status, 'cancelled');
	assert.equal((await hubSpawn.cancelTask(root.id, { sessionId: 'web-main', kind: 'main' })).status, 'cancelled');
	assert.equal((await planStore.getPlan(owned.id)).closed?.outcome, 'cancelled', 'hub_cancel 递归关闭后代任务名下计划');
	assert.equal((await taskStore.getTask(grand.id)).status, 'cancelled', '子计划里的任务被级联取消');
	const pv = await planStore.getPlan(p.id);
	assert.equal(pv.steps[0].doneAt, null);
	assert.equal(pv.steps[0].cancelledAt, null, 'hub_cancel 不动 step');
});

await ok('⑩ 计划投影提供完整步骤活动事实：跨页唯一活跃 / 仅终态 / 空步骤 / 显式完成取消', async () => {
	const plan = await planStore.createPlan({
		goal: '步骤活动事实跨页回归',
		delivery: 'shared',
		steps: [
			{ id: 'active', title: '跨页活跃', owner: 'worker' },
			{ id: 'terminal', title: '仅终态', owner: 'worker' },
			{ id: 'empty', title: '空步骤', owner: 'worker' },
			{ id: 'done-step', title: '显式完成', owner: 'main' },
			{ id: 'cancel-step', title: '显式取消', owner: 'main' },
		],
	});
	const active = await makeTask({ goal: '跨页唯一活跃任务', planId: plan.id, stepId: 'active' });
	const terminal = [];
	for (const goal of ['终态完成', '终态失败', '终态取消']) {
		const task = await makeTask({ goal, planId: plan.id, stepId: 'terminal' });
		await taskStore.transition(task.id, 'cancelled', {});
		terminal.push(task.id);
	}
	// 之后建 60 条无关的新任务，把唯一活跃任务挤出默认 50 条任务页（任务与计划独立分页）。
	for (let index = 0; index < 60; index += 1) {
		await taskStore.createTask({ goal: `分页占位 ${index}`, agent: 'agent-read', parent: { sessionId: 'web-main' } });
	}
	const firstPage = await taskStore.listTasks({ limit: 50 });
	assert.equal(firstPage.some((task) => task.id === active.id), false, '夹具：唯一活跃任务不在当前任务页');
	await planStore.doneStep(plan.id, 'done-step');
	await planStore.cancelStep(plan.id, 'cancel-step', { reason: '不做这一步' });
	const view = await planStore.getPlan(plan.id);
	const byId = new Map(view.steps.map((step) => [step.id, step]));
	assert.deepEqual(byId.get('active').taskIds, [active.id]);
	assert.deepEqual(byId.get('active').activeTaskIds, [active.id], '跨页唯一活跃任务仍投影为活动');
	assert.deepEqual([...byId.get('terminal').taskIds].sort(), [...terminal].sort());
	assert.deepEqual(byId.get('terminal').activeTaskIds, [], '仅终态任务不算活动');
	assert.deepEqual(byId.get('empty').taskIds, []);
	assert.deepEqual(byId.get('empty').activeTaskIds, [], '空步骤没有活动事实');
	assert.equal(byId.get('done-step').status, 'done');
	assert.ok(byId.get('done-step').doneAt > 0, '显式 doneAt 保留');
	assert.deepEqual(byId.get('done-step').activeTaskIds, [], '显式完成步骤无活动任务');
	assert.equal(byId.get('cancel-step').status, 'cancelled');
	assert.ok(byId.get('cancel-step').cancelledAt > 0, '显式 cancelledAt 保留');
	assert.deepEqual(byId.get('cancel-step').activeTaskIds, [], '显式取消步骤无活动任务');
});


rmSync(sandbox, { recursive: true, force: true });
if (failures.length) console.error(`hub-plan-p3a check: ${failures.length} 项失败`);
await reportGate({
	name: 'check-hub-plan-p3a',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `ok (${passed}/${passed})` },
});
