#!/usr/bin/env node
/**
 * 回归检查：P3 计划关闭 / 只读 / 子计划（ownerTaskId 推导）/ 级联 / 待关闭提示。
 *
 *   node scripts/check-hub-plan-close.mjs
 *
 * 守住的边界：
 *  - close 必填 outcome(done/blocked/cancelled) + reason；失败不留半截 close；
 *  - done 要求所有步骤已终结（doneAt / cancelledAt）且无活跃子计划（ownerTaskId 指向本计划任务）；
 *  - blocked 允许开着步骤直接写 closed=blocked；
 *  - cancelled 写 closed 并级联取消本计划未终态任务、递归关闭子计划为 cancelled；
 *  - 已关闭只读：update / done / reopen / cancel / 再 close 全部 E_PLAN_CLOSED；
 *  - 权限走 can()：main 全部，worker 只能关 ownerTaskId 属于自己的计划（E_PLAN_FORBIDDEN）；
 *  - [待关闭] 判定与 nudgeClosablePlans 收件箱提示只提一次（绝不自动关闭）。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-close-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
const tasksDir = join(hubDir, 'tasks');
mkdirSync(plansDir, { recursive: true });
mkdirSync(tasksDir, { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;

const planStore = await import(join(root, 'server/hub/plan-store.ts'));
const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const { createHubTools } = await import(join(root, 'server/hub-tools.ts'));

const cards = {
	'agent-dev': { id: 'agent-dev', kind: 'domain', domain: 'ci', maxActive: 2, tools: ['read', 'bash', 'edit'] },
};
hubContracts.initHub({
	registry: {
		async start() {
			return { id: 'hub:x', sessionId: 's-x', busy: false, async prompt() {}, async abort() {}, setHubLocked() {}, on: () => () => {} };
		},
		async open() {},
		find() {
			return undefined;
		},
	},
	wire() {},
	readCard: async (id) => cards[id],
	listCards: async () => Object.values(cards),
	forkCard: async () => cards['agent-dev'],
	countAgents: async () => 1,
	workspaceInfo: (id) => ({ id: id ?? 'ws', kind: 'dir', readonly: false, root: sandbox }),
	isGitWorkspace: async () => false,
	isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
	isApprovalPending: () => false,
	emit() {},
});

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
async function rejectionCode(fn, code) {
	try {
		await fn();
	} catch (error) {
		assert.equal(error?.code, code, `期望 ${code}，实际 ${error?.code ?? error}`);
		return error;
	}
	throw new Error(`期望抛 ${code}，实际成功`);
}

const toolOf = (sessionId = 'web-main', cardKind = 'orchestrator') =>
	createHubTools({ sessionId, cardKind, agentId: 'main' }).find((item) => item.name === 'hub_plan');
const readText = async (planId, sessionId = 'web-main') =>
	(await toolOf(sessionId).execute('x', { op: 'read', plan: planId })).content[0].text;

async function smallPlan(goal = '关闭夹具', extra = {}) {
	return planStore.createPlan({
		goal,
		delivery: 'shared',
		steps: [
			{ id: 'develop', title: '开发', owner: 'worker' },
			{ id: 'cleanup', title: '清理', owner: 'main', dependsOn: ['develop'] },
		],
		...extra,
	});
}

await ok('close 必填：outcome 合法且 reason 非空（E_PLAN_CLOSE），失败不留半截 close', async () => {
	const plan = await smallPlan('必填校验');
	const bad = await rejectionCode(
		() => planStore.closePlan(plan.id, { outcome: 'finished', reason: 'x', by: 'main' }),
		'E_PLAN_CLOSE',
	);
	assert.match(bad.message, /done \/ blocked \/ cancelled/, bad.message);
	await rejectionCode(() => planStore.closePlan(plan.id, { outcome: 'done', reason: '   ', by: 'main' }), 'E_PLAN_CLOSE');
	assert.equal((await planStore.getPlan(plan.id)).closed, null, '拒绝的 close 不落盘');
});

await ok('close done：要求步骤全终结；写 closed{outcome,reason,at,by}，状态=done，关闭后只读', async () => {
	const plan = await smallPlan('完成关闭');
	const pending = await rejectionCode(
		() => planStore.closePlan(plan.id, { outcome: 'done', reason: '想关', by: 'main' }),
		'E_PLAN_CLOSE',
	);
	assert.match(pending.message, /develop/, pending.message);
	await planStore.doneStep(plan.id, 'develop');
	await planStore.cancelStep(plan.id, 'cleanup', { reason: '不清理' });
	const closed = await planStore.closePlan(plan.id, { outcome: 'done', reason: '收口', by: 'main', now: 1_700_000_000_000 });
	assert.equal(closed.closed.outcome, 'done');
	assert.deepEqual(closed.closed, { outcome: 'done', reason: '收口', at: 1_700_000_000_000, by: 'main' });
	assert.equal(closed.status, 'done');
	assert.equal(closed.isClosed, true);
	const text = await readText(plan.id);
	assert.match(text, /closed:done/);
	assert.match(text, /关闭理由：收口/);
	assert.doesNotMatch(text, /\[待关闭\]/);
	for (const run of [
		() => planStore.updatePlan(plan.id, { step: 'develop', note: '事后改' }),
		() => planStore.doneStep(plan.id, 'develop'),
		() => planStore.reopenStep(plan.id, 'develop'),
		() => planStore.cancelStep(plan.id, 'develop'),
		() => planStore.closePlan(plan.id, { outcome: 'cancelled', reason: '再关' }),
	]) {
		await rejectionCode(run, 'E_PLAN_CLOSED');
	}
	const raw = JSON.parse(readFileSync(join(plansDir, plan.id, 'plan.json'), 'utf8'));
	assert.equal('judgments' in raw, false);
	assert.equal(existsSync(join(plansDir, plan.id, 'judgments.jsonl')), false);
});

await ok('close blocked：允许步骤未终结，直接写 closed=blocked', async () => {
	const plan = await smallPlan('阻塞关闭');
	const closed = await planStore.closePlan(plan.id, { outcome: 'blocked', reason: '等外部条件', by: 'user' });
	assert.equal(closed.status, 'blocked');
	assert.equal(closed.closed.outcome, 'blocked');
	assert.equal(closed.closed.by, 'user');
	assert.equal(closed.steps.find((step) => step.id === 'develop').status, 'pending');
});

await ok('close cancelled：级联取消本计划任务并把子计划（ownerTaskId）关成 cancelled', async () => {
	const parent = await smallPlan('级联关闭');
	const task = await taskStore.createTask({
		goal: '父计划上的活',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId: parent.id,
		stepId: 'develop',
	});
	await taskStore.transition(task.id, 'running', {});
	const child = await planStore.createPlan({ goal: '子计划', delivery: 'shared', ownerTaskId: task.id, steps: [{ id: 'work', title: '子活', owner: 'worker' }] });
	const closed = await planStore.closePlan(parent.id, { outcome: 'cancelled', reason: '方案取消' });
	assert.equal(closed.status, 'cancelled');
	assert.equal((await taskStore.getTask(task.id)).status, 'cancelled');
	const childAfter = await planStore.getPlan(child.id);
	assert.equal(childAfter.closed.outcome, 'cancelled', 'ownerTaskId 推导出的子计划递归关闭');
});

await ok('done 遇活跃子计划：E_PLAN_OPEN_CHILDREN（子计划关闭后才能关父）', async () => {
	const parent = await smallPlan('父计划有子计划');
	const task = await taskStore.createTask({
		goal: '父计划任务（已终态）',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId: parent.id,
		stepId: 'develop',
	});
	await taskStore.transition(task.id, 'running', {});
	await taskStore.transition(task.id, 'cancelled', {});
	await planStore.doneStep(parent.id, 'develop');
	await planStore.cancelStep(parent.id, 'cleanup');
	const child = await planStore.createPlan({ goal: '开着的子计划', delivery: 'shared', ownerTaskId: task.id, steps: [{ id: 'work', title: '子活', owner: 'worker' }] });
	const error = await rejectionCode(
		() => planStore.closePlan(parent.id, { outcome: 'done', reason: '父收口' }),
		'E_PLAN_OPEN_CHILDREN',
	);
	assert.match(error.message, new RegExp(child.id), error.message);
	await planStore.closePlan(child.id, { outcome: 'cancelled', reason: '子不做了' });
	const closed = await planStore.closePlan(parent.id, { outcome: 'done', reason: '父收口' });
	assert.equal(closed.closed.outcome, 'done');
});

await ok('worker 只能关 ownerTaskId 属于自己的计划；main 全部允许', async () => {
	const top = await smallPlan('顶层计划');
	const ownedTask = await taskStore.createTask({
		goal: 'worker 的任务',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		sessionId: 's-worker-x',
	});
	await taskStore.transition(ownedTask.id, 'running', { sessionId: 's-worker-x' });
	const worker = { sessionId: 's-worker-x', kind: 'worker', taskId: ownedTask.id };
	const text = await (async () => {
		try {
			await planStore.closePlan(top.id, { outcome: 'cancelled', reason: '不干了', actor: worker });
			return 'ok';
		} catch (error) {
			return `${error.code}:${error.message}`;
		}
	})();
	assert.match(text, /^E_PLAN_FORBIDDEN:/, text);
	const own = await planStore.createPlan({ goal: 'worker 自己的计划', delivery: 'shared', ownerTaskId: ownedTask.id, actor: worker });
	const closedByWorker = await planStore.closePlan(own.id, {
		outcome: 'cancelled',
		reason: '自己取消',
		by: 'worker',
		actor: worker,
	});
	assert.equal(closedByWorker.closed.outcome, 'cancelled');
	assert.equal(closedByWorker.closed.by, 'worker');
});

await ok('[待关闭] 提示：所有步骤终结未关闭 → nudgeClosablePlans 发一条 system 收件箱且只提一次，不自动关', async () => {
	const plan = await smallPlan('待关闭提示');
	const task = await taskStore.createTask({
		goal: '绑定在计划上的任务',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId: plan.id,
		stepId: 'develop',
	});
	await taskStore.transition(task.id, 'running', {});
	await taskStore.transition(task.id, 'cancelled', {});
	await planStore.doneStep(plan.id, 'develop');
	await planStore.cancelStep(plan.id, 'cleanup');
	const text = await readText(plan.id);
	assert.match(text, /\[待关闭\]/);
	assert.equal((await planStore.getPlan(plan.id)).closed, null, '提示不自动关闭');
	const first = await planStore.nudgeClosablePlans();
	assert.ok(first.includes(plan.id), `第一次要提醒：${JSON.stringify(first)}`);
	const inbox = readFileSync(join(hubDir, 'inbox', 'web-main.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
	const hit = inbox.find((entry) => entry.id === `msg-plan-closable-${plan.id}`);
	assert.ok(hit, '要有待关闭收件箱消息');
	assert.equal(hit.kind, 'system');
	assert.match(hit.text, new RegExp(plan.id));
	const second = await planStore.nudgeClosablePlans();
	assert.equal(second.includes(plan.id), false, '同一计划只提醒一次');
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-plan-close',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
