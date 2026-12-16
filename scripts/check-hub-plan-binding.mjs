#!/usr/bin/env node
/**
 * 回归检查：P3 派活归属（hub_spawn 自动建最简计划 / 显式 planId+stepId 校验 / 委派继承）。
 *
 *   node scripts/check-hub-plan-binding.mjs
 *
 * 守住的边界：
 *  ① resolveSpawnBinding：缺 planId 或 stepId 任意一个 → { auto: true }；两个都给 → 显式 pair；
 *  ② spawnTask 走 auto：自动建 ownerTaskId=caller.taskId（main null）的最简计划（step id=work）并绑定；
 *  ③ 显式 planId+stepId：不新建计划，校验计划存在 / 未关闭 / delivery 一致 / 步骤存在未终结；
 *  ④ 委派（delegateClosingWorker）继承父任务 planId/stepId，不新建计划；
 *  ⑤ 直派（旧 direct）也走 auto，不会留下无归属任务；工具 schema 不再要求 planId 必填。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-binding-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
mkdirSync(plansDir, { recursive: true });
mkdirSync(join(hubDir, 'tasks'), { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;
process.env.PI_HUB_MAX_LIVE = '99';
process.env.PI_HUB_MAX_CHILDREN = '99';

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));
const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubClosing = await import(join(root, 'server/hub/closing.ts'));
await import(join(root, 'server/hub/accept.ts'));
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

const state = { git: false, kind: 'dir' };
const cards = {
	'agent-dev': { id: 'agent-dev', kind: 'domain', domain: 'ci', maxActive: 2, tools: ['read', 'bash', 'edit'] },
	'agent-read': { id: 'agent-read', kind: 'domain', domain: 'docs', maxActive: 2, tools: ['read'] },
};
const chats = [];
hubContracts.initHub({
	registry: {
		async start(options) {
			const chat = {
				id: `hub:${options.hub?.taskId ?? 'x'}`,
				sessionId: `s-${chats.length + 1}`,
				busy: false,
				worktreeId: options.worktree ? 'wt-1' : undefined,
				async prompt() {},
				async abort() {},
				setHubLocked() {},
				on: () => () => {},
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
	},
	wire() {},
	readCard: async (id) => cards[id],
	listCards: async () => Object.values(cards),
	forkCard: async () => cards['agent-dev'],
	countAgents: async () => 2,
	workspaceInfo: (id) => ({ id: id ?? 'ws', kind: state.kind, readonly: false, root: '/tmp/ws' }),
	isGitWorkspace: async () => state.git,
	isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
	isApprovalPending: () => false,
	emit() {},
});

const caller = { sessionId: 'web-main', taskId: null, kind: 'main', workspaceId: 'ws-shared' };
const planDirs = () => readdirSync(plansDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
const cleanup = async (id) => {
	const task = await taskStore.getTask(id);
	if (task && !taskStore.isTerminal(task.status)) await hubSpawn.cancelTask(id, { sessionId: 'web-main', kind: 'main' }).catch(() => undefined);
};

await ok('① resolveSpawnBinding：缺任意一个 → auto；两个都有 → 显式 pair', async () => {
	assert.deepEqual(await hubSpawn.resolveSpawnBinding({}, caller), { auto: true });
	assert.deepEqual(await hubSpawn.resolveSpawnBinding({ planId: 'p-only-0001' }, caller), { auto: true });
	assert.deepEqual(await hubSpawn.resolveSpawnBinding({ stepId: 'develop' }, caller), { auto: true });
	assert.deepEqual(await hubSpawn.resolveSpawnBinding({ planId: 'p-ok-0001', stepId: 'develop' }, caller), {
		planId: 'p-ok-0001',
		stepId: 'develop',
	});
});

await ok('② auto：自动建最简计划（ownerTaskId=null，step=work）并绑定；direct 同样不留无归属任务', async () => {
	const before = planDirs();
	const spawned = await hubSpawn.spawnTask(
		{ auto: true },
		{ goal: '自动建计划的活', agent: 'agent-read', delivery: 'shared' },
		caller,
	);
	assert.ok(spawned.planId, '要绑定自动建的计划');
	assert.equal(spawned.stepId, 'work');
	assert.equal(planDirs(), before + 1, '只新建一个最简计划');
	const plan = await planStore.getPlan(spawned.planId);
	assert.equal(plan.ownerTaskId, null, 'main 自动计划 ownerTaskId=null');
	assert.deepEqual(plan.steps.map((step) => step.id), ['work']);
	assert.equal(plan.goal, '自动建计划的活');
	const task = await taskStore.getTask(spawned.taskId);
	assert.equal(task.planId, spawned.planId);
	assert.equal(task.stepId, 'work');
	await cleanup(spawned.taskId);

	const beforeDirect = planDirs();
	const direct = await hubSpawn.spawnTask(
		{ direct: true },
		{ goal: '旧 direct 调用', agent: 'agent-read', delivery: 'shared' },
		{ ...caller, workspaceId: 'ws-direct' },
	);
	const directTask = await taskStore.getTask(direct.taskId);
	assert.ok(directTask.planId && directTask.stepId, 'direct 也自动建计划并绑定，不留无归属任务');
	assert.equal(planDirs(), beforeDirect + 1);
	await cleanup(direct.taskId);
});

await ok('③ 显式 planId+stepId：不新建计划；校验计划存在 / 未关闭 / delivery / 步骤存在未终结', async () => {
	state.git = true;
	state.kind = 'git';
	const plan = await planStore.createPlan({ goal: '显式绑定', delivery: 'git' });
	const before = planDirs();
	const spawned = await hubSpawn.spawnTask(
		{ planId: plan.id, stepId: 'develop' },
		{ goal: '绑定 develop', agent: 'agent-dev', delivery: 'git' },
		caller,
	);
	assert.equal(spawned.planId, plan.id);
	assert.equal(spawned.stepId, 'develop');
	assert.equal(planDirs(), before, '显式绑定不新建计划');
	await cleanup(spawned.taskId);

	await rejectionCode(
		() => hubSpawn.spawnTask({ planId: 'p-nope-0001', stepId: 'develop' }, { goal: 'x', agent: 'agent-dev', delivery: 'git' }, caller),
		'E_PLAN_NOT_FOUND',
	);
	await rejectionCode(
		() => hubSpawn.spawnTask({ planId: plan.id, stepId: 'nope' }, { goal: 'x', agent: 'agent-dev', delivery: 'git' }, caller),
		'E_PLAN_STEP_NOT_FOUND',
	);
	await rejectionCode(
		() => hubSpawn.spawnTask({ planId: plan.id, stepId: 'develop' }, { goal: 'x', agent: 'agent-read', delivery: 'shared' }, caller),
		'E_PLAN_DELIVERY',
	);
	await planStore.cancelStep(plan.id, 'cleanup');
	await rejectionCode(
		() => hubSpawn.spawnTask({ planId: plan.id, stepId: 'cleanup' }, { goal: 'x', agent: 'agent-dev', delivery: 'git' }, caller),
		'E_PLAN_STEP_STATE',
	);
	await planStore.closePlan(plan.id, { outcome: 'cancelled', reason: '收口', by: 'main' });
	await rejectionCode(
		() => hubSpawn.spawnTask({ planId: plan.id, stepId: 'develop' }, { goal: 'x', agent: 'agent-dev', delivery: 'git' }, caller),
		'E_PLAN_CLOSED',
	);
	state.git = false;
	state.kind = 'dir';
});

await ok('④ 委派继承父任务 planId / stepId（不新建计划）', async () => {
	state.git = true;
	state.kind = 'git';
	const plan = await planStore.createPlan({ goal: '委派继承', delivery: 'git' });
	const parent = await taskStore.createTask({
		goal: '父任务：收尾会委托',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		workspaceId: 'ws-git',
		planId: plan.id,
		stepId: 'develop',
	});
	await taskStore.transition(parent.id, 'running', { sessionId: 's-parent' });
	await taskStore.transition(parent.id, 'reported', {
		result: { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] },
	});
	const before = planDirs();
	const driver = await hubClosing.runClosing(parent.id, {
		steps: [
			{
				name: 'delegate',
				async run() {
					return { kind: 'needs-worker', goal: '只改冲突文件，改完 hub_report' };
				},
			},
		],
	});
	const child = await taskStore.getTask(driver.waitingFor?.ref);
	assert.ok(child, '委派要派出子任务');
	assert.equal(child.planId, plan.id, '子任务继承父任务 planId');
	assert.equal(child.stepId, 'develop', '子任务继承父任务 stepId');
	assert.equal(planDirs(), before, '委派不新建计划');
	await cleanup(child.id);
	state.git = false;
	state.kind = 'dir';
});

await ok('⑤ hub_spawn schema：planId/stepId 可选（缺了自动建计划），不要求必传', () => {
	const spawnTool = createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' }).find(
		(item) => item.name === 'hub_spawn',
	);
	const required = spawnTool.parameters.required ?? [];
	assert.equal(required.includes('planId'), false, 'planId 不应是必填参数');
	assert.equal(required.includes('stepId'), false, 'stepId 不应是必填参数');
	assert.equal(spawnTool.parameters.properties.queue, undefined, 'queue 参数已删');
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-plan-binding',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
