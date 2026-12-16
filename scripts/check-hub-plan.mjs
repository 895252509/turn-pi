#!/usr/bin/env node
/**
 * 回归检查：P3 显式清单计划（hub_plan create/read/update/done/reopen/cancel + 模板 + 权限）。
 *
 *   node scripts/check-hub-plan.mjs
 *
 * 守住的边界：
 *  - git 五步 / shared 四步模板；plan.json 只有显式清单字段（无 judgments / rev / kind / criteria）；
 *  - hub_plan 是唯一写入口：update 改单步字段 / 整表 steps、done/reopen/cancel 显式写终态；
 *  - done 遇活跃任务拒绝并列出；cancel 写 cancelledAt 并级联取消该步任务；
 *  - supersedes 只接受已关闭的计划；read 渲染 ownerTaskId / doneAt / cancelledAt / [待关闭]；
 *  - 工具 schema 只声明 create/read/update/done/reopen/cancel/close，不再有 rev/acceptance 参数。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));
const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const { createHubTools } = await import(join(root, 'server/hub-tools.ts'));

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

const toolOf = (sessionId = 'web-main', cardKind = 'orchestrator') =>
	createHubTools({ sessionId, cardKind, agentId: 'main' }).find((item) => item.name === 'hub_plan');
const readText = async (planId, sessionId = 'web-main') =>
	(await toolOf(sessionId).execute('x', { op: 'read', plan: planId })).content[0].text;

await ok('模板与落盘形状：git 五步 / shared 四步，plan.json 只有显式清单字段', async () => {
	const git = await planStore.createPlan({ goal: 'git 计划', delivery: 'git' });
	assert.deepEqual(git.steps.map((step) => step.id), ['dispatch', 'develop', 'accept', 'merge', 'cleanup']);
	assert.deepEqual(git.steps.find((step) => step.id === 'develop').dependsOn, ['dispatch']);
	const shared = await planStore.createPlan({ goal: 'shared 计划', delivery: 'shared' });
	assert.deepEqual(shared.steps.map((step) => step.id), ['dispatch', 'develop', 'accept', 'cleanup']);
	assert.equal(shared.ownerTaskId, null);
	for (const plan of [git, shared]) {
		const dir = join(plansDir, plan.id);
		assert.equal(existsSync(join(dir, 'judgments.jsonl')), false, '不写 judgments.jsonl');
		const raw = JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8'));
		for (const field of ['v', 'rev', 'judgments', 'structureLog', 'status', 'close', 'parentPlanId', 'createdBy', 'context', 'template']) {
			assert.equal(field in raw, false, `plan.json 不应有旧字段 ${field}`);
		}
		assert.deepEqual(Object.keys(raw).sort(), ['closed', 'createdAt', 'delivery', 'goal', 'id', 'ownerTaskId', 'steps', 'supersedesPlanId', 'updatedAt']);
		for (const step of raw.steps) {
			assert.deepEqual(Object.keys(step).sort(), ['cancelledAt', 'dependsOn', 'doneAt', 'id', 'note', 'owner', 'title', 'verify']);
		}
	}
});

await ok('hub_plan update：改 note/verify/title/owner/dependsOn 与整表 steps；坏依赖拒绝', async () => {
	const plan = await planStore.createPlan({ goal: '更新字段', delivery: 'shared' });
	const tool = toolOf();
	const updated = await tool.execute('u1', {
		op: 'update',
		plan: plan.id,
		step: 'develop',
		title: '写代码',
		owner: 'worker',
		verify: 'npm test',
		dependsOn: ['dispatch'],
		note: '备注',
	});
	assert.match(updated.content[0].text, /写代码/);
	const after = await planStore.getPlan(plan.id);
	const develop = after.steps.find((step) => step.id === 'develop');
	assert.equal(develop.title, '写代码');
	assert.equal(develop.verify, 'npm test');
	assert.equal(develop.note, '备注');
	await rejectionCode(() => planStore.updatePlan(plan.id, { step: 'develop', dependsOn: ['missing'] }), 'E_PLAN_STEP');
	// 整表替换保留同 id 的 doneAt / cancelledAt。
	await planStore.doneStep(plan.id, 'dispatch');
	const replaced = await planStore.updatePlan(plan.id, {
		steps: [
			{ id: 'dispatch', title: '派活2', owner: 'main' },
			{ id: 'develop', title: '开发2', owner: 'worker', dependsOn: ['dispatch'] },
		],
	});
	assert.equal(replaced.steps[0].title, '派活2');
	assert.ok(replaced.steps[0].doneAt, '同 id 步骤终态保留');
});

await ok('done / reopen：done 写 doneAt，活跃任务拦截；reopen 清 doneAt 与 cancelledAt', async () => {
	const plan = await planStore.createPlan({ goal: 'done 语义', delivery: 'shared' });
	const task = await taskStore.createTask({
		goal: '占着 develop',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId: plan.id,
		stepId: 'develop',
	});
	await taskStore.transition(task.id, 'running', {});
	const error = await rejectionCode(() => planStore.doneStep(plan.id, 'develop'), 'E_PLAN_STEP_BUSY');
	assert.match(error.message, new RegExp(task.id), error.message);
	await taskStore.transition(task.id, 'cancelled', {});
	const done = await planStore.doneStep(plan.id, 'dispatch');
	assert.ok(done.steps.find((step) => step.id === 'dispatch').doneAt > 0);
	const reopened = await planStore.reopenStep(plan.id, 'dispatch');
	assert.equal(reopened.steps.find((step) => step.id === 'dispatch').doneAt, null);
	const cancelled = await planStore.cancelStep(plan.id, 'accept', { reason: '不做验收' });
	const step = cancelled.steps.find((item) => item.id === 'accept');
	assert.ok(step.cancelledAt > 0);
	assert.equal(step.doneAt, null);
	const reopened2 = await planStore.reopenStep(plan.id, 'accept');
	assert.equal(reopened2.steps.find((item) => item.id === 'accept').cancelledAt, null);
});

await ok('cancel 步骤：级联取消该步未终态任务', async () => {
	const plan = await planStore.createPlan({ goal: 'cancel 级联', delivery: 'shared' });
	const task = await taskStore.createTask({
		goal: '被取消',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId: plan.id,
		stepId: 'develop',
	});
	await taskStore.transition(task.id, 'running', {});
	const cancelled = await planStore.cancelStep(plan.id, 'develop', { reason: '换方案' });
	assert.ok(cancelled.steps.find((step) => step.id === 'develop').cancelledAt > 0);
	const after = await taskStore.getTask(task.id);
	assert.equal(after.status, 'cancelled');
});

await ok('supersedes 只接受已关闭计划；read 渲染显式字段与 [待关闭]', async () => {
	const oldPlan = await planStore.createPlan({
		goal: '旧计划',
		delivery: 'shared',
		steps: [{ id: 'work', title: '干活', owner: 'worker', verify: 'true' }],
	});
	await rejectionCode(
		() => planStore.createPlan({ goal: '接替未关闭', delivery: 'shared', supersedesPlanId: oldPlan.id }),
		'E_PLAN_SUPERSEDES',
	);
	const text = await readText(oldPlan.id);
	assert.match(text, /ownerTaskId：null（main）/);
	assert.match(text, /\[pending\] work 干活/);
	assert.match(text, /验证命令：true/);
	await planStore.doneStep(oldPlan.id, 'work');
	await planStore.closePlan(oldPlan.id, { outcome: 'done', reason: '完成', by: 'main' });
	const closedText = await readText(oldPlan.id);
	assert.match(closedText, /closed:done/);
	assert.match(closedText, /关闭理由：完成/);
	assert.doesNotMatch(closedText, /\[待关闭\]/);
	const next = await planStore.createPlan({ goal: '新计划', delivery: 'shared', supersedesPlanId: oldPlan.id });
	assert.equal(next.supersedesPlanId, oldPlan.id);
	const nextText = await readText(next.id);
	assert.match(nextText, /历史：接替已关闭的计划/);
});

await ok('工具 schema：op 七种、无 rev/acceptance/addStep/status 旧参数', () => {
	const tool = toolOf();
	const op = tool.parameters.properties.op;
	const literals = (op.anyOf ?? []).map((item) => item.const).sort();
	assert.deepEqual(literals, ['cancel', 'close', 'create', 'done', 'read', 'reopen', 'update']);
	for (const old of ['rev', 'acceptance', 'addStep', 'dropStep', 'status', 'planStatus', 'evidence']) {
		assert.equal(tool.parameters.properties[old], undefined, `不应再声明旧参数 ${old}`);
	}
	// spawn 与 accept 不写计划步骤（计划写入只在 plan-store / hub_plan）。
	const spawnSrc = readFileSync(join(root, 'server/hub/spawn.ts'), 'utf8');
	const acceptSrc = readFileSync(join(root, 'server/hub/accept.ts'), 'utf8');
	assert.equal(/doneStep\(|reopenStep\(|cancelStep\(/.test(spawnSrc), false, 'spawn 不自动改步骤终态');
	assert.equal(/doneStep\(|reopenStep\(|cancelStep\(/.test(acceptSrc), false, 'accept 不自动改步骤终态');
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-plan',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
