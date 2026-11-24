#!/usr/bin/env node
/**
 * 回归检查：主脑计划 + git/shared 固定工作流。
 *
 *   node scripts/check-hub-plan.mjs
 *
 * 守住的边界：
 *  - 计划只有一个写入口（hub_plan / plan-store），spawn / report / accept 不自动改；
 *  - git 五步、shared 四步；PR 属于 merge，不单独拆一步；
 *  - git 开发任务必须 worktree，merge/cleanup 在 base；shared 不能有 merge；
 *  - 计划绑定只做校验，不替主脑回写 step。
 *
 * 不建模型、不碰真实 git / worktree：registry 和 workspace 都是假的。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-'));
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = join(sandbox, 'hub');
process.env.PI_HUB_MAX_LIVE = '9';
process.env.PI_HUB_MAX_CHILDREN = '9';

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubPlans = await import(join(root, 'server/hub/plan-store.ts'));
const hubReconcile = await import(join(root, 'server/hub/reconcile.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubAccept = await import(join(root, 'server/hub/accept.ts'));
const hubClosing = await import(join(root, 'server/hub/closing.ts'));
const { createHubTools } = await import(join(root, 'server/hub-tools.ts'));
const { taskPrompt } = await import(join(root, 'server/hub/prompts.ts'));
const { renderStatus } = await import(join(root, 'server/hub/decisions-flow.ts'));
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

async function rejectionCode(fn, code) {
	try {
		await fn();
	} catch (error) {
		assert.equal(error?.code, code, `期望 ${code}，实际 ${error?.code ?? error}`);
		return;
	}
	throw new Error(`期望抛 ${code}，实际成功`);
}

const state = { git: true, kind: 'git' };
const cards = {
	'agent-dev': { id: 'agent-dev', kind: 'domain', domain: 'ci', maxActive: 2, tools: ['read', 'bash', 'edit'] },
	'agent-merge': { id: 'agent-merge', kind: 'domain', domain: 'git', maxActive: 2, tools: ['read', 'bash'] },
	'agent-read': { id: 'agent-read', kind: 'domain', domain: 'docs', maxActive: 2, tools: ['read'] },
};
const chats = [];
const registry = {
	starts: [],
	async start(options) {
		const chat = {
			id: `hub:${options.hub?.taskId ?? 'x'}`,
			sessionId: `s-${chats.length + 1}`,
			busy: false,
			worktreeId: options.worktree ? 'wt-1' : undefined,
			async prompt() {},
			async abort() {},
			setHubLocked() {},
			on() {
				return () => {};
			},
		};
		chats.push(chat);
		registry.starts.push({ options, chat });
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
	forkCard: async () => ({ id: 'agent-fork', kind: 'domain', maxActive: 1, tools: ['read'] }),
	countAgents: async () => 2,
	workspaceInfo: (id) => ({ id: id ?? 'ws', kind: state.kind, readonly: false, root: '/tmp/ws' }),
	isGitWorkspace: async () => state.git,
	isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
	isApprovalPending: () => false,
	emit() {},
});

const caller = { sessionId: 'web-main', taskId: null, workspaceId: 'ws' };
const cleanup = async (id) => {
	const task = await hubStore.getTask(id);
	if (task && !hubStore.isTerminal(task.status)) await hubSpawn.cancelTask(id, { sessionId: caller.sessionId });
};

await ok('合并冲突回退：merge prompt 要求 blocked，develop 重开保持 plan active', async () => {
	const prompt = taskPrompt({
		id: 't-conflict-001',
		title: '合并 PR',
		goal: '合并开发分支',
		delivery: 'git',
		stage: 'merge',
	});
	assert.match(prompt, /冲突/);
	assert.match(prompt, /不要 checkout|不要切换/);
	assert.match(prompt, /blocked/);

	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '冲突回退', delivery: 'git' });
	await hubPlans.updatePlan(plan.id, { step: 'dispatch', status: 'done' });
	// develop 标 done 必须带证据：这是新增的硬规则（E_PLAN_EVIDENCE）。
	await hubPlans.updatePlan(plan.id, { step: 'develop', status: 'done', evidence: ['commit abc1234'] });
	await hubPlans.updatePlan(plan.id, { step: 'accept', status: 'done' });
	await hubPlans.updatePlan(plan.id, { step: 'cleanup', status: 'done' });
	const blocked = await hubPlans.updatePlan(plan.id, { step: 'merge', status: 'blocked', note: 'PR 冲突' });
	assert.equal(blocked.status, 'blocked', '没有进行中的步骤时，blocked 步骤让计划 blocked');
	const reopened = await hubPlans.updatePlan(plan.id, { step: 'develop', status: 'running', note: '回退解冲突' });
	assert.equal(reopened.status, 'active', 'develop 重开 running 后计划不能继续 blocked');

	const worktreeTask = await hubStore.createTask({
		goal: '冲突任务',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		worktreeId: 'wt-check-status',
	});
	const status = renderStatus([worktreeTask]);
	assert.match(status, /worktree=wt-check-status/, status);
	await cleanup(worktreeTask.id);
});

await ok('hub_plan 工具：只有主脑能建，create/update/read 都能用', async () => {
	const tools = createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' });
	const planTool = tools.find((tool) => tool.name === 'hub_plan');
	assert.ok(planTool, 'hub_plan 要注册进主脑工具');
	const created = await planTool.execute('x', { op: 'create', goal: '工具建计划', delivery: 'git' });
	assert.match(created.content[0].text, /已建计划/);
	const planId = created.content[0].text.match(/计划 (p-[a-z0-9-]+)/)?.[1];
	assert.ok(planId, created.content[0].text);
	const read = await planTool.execute('x', { op: 'read', plan: planId });
	assert.match(read.content[0].text, /develop/);
	const updated = await planTool.execute('x', { op: 'update', plan: planId, step: 'develop', status: 'running' });
	assert.match(updated.content[0].text, /running/);
	const denied = createHubTools({ sessionId: 's-worker', cardKind: 'domain', agentId: 'agent-dev' }).find(
		(tool) => tool.name === 'hub_plan',
	);
	await assert.rejects(() => denied.execute('x', { op: 'read' }), /只有主脑/);
});

await ok('建 git 计划：五步，PR 在 merge 里，不单独成步', async () => {
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '加计划页', delivery: 'git' });
	assert.match(plan.id, /^p-[a-z0-9-]{4,40}$/);
	assert.deepEqual(plan.steps.map((step) => step.kind), ['dispatch', 'develop', 'accept', 'merge', 'cleanup']);
	assert.equal(plan.steps.find((step) => step.kind === 'merge').title, '合并');
	assert.equal(plan.steps.some((step) => step.kind === 'pr'), false, 'PR 不该单独成步');
	assert.equal(plan.status, 'active');
	await hubPlans.loadPlans();
	assert.ok(await hubPlans.getPlan(plan.id), '计划要能从磁盘重新加载');
});

await ok('建 shared 计划：四步，没有 merge', async () => {
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '改文档', delivery: 'shared' });
	assert.deepEqual(plan.steps.map((step) => step.kind), ['dispatch', 'develop', 'accept', 'cleanup']);
});

await ok('计划更新：主脑显式写 step / taskId / evidence，状态按步骤推导', async () => {
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '更新', delivery: 'git' });
	const running = await hubPlans.updatePlan(plan.id, {
		step: 'develop',
		status: 'running',
		taskId: 't-abc-1234',
		evidence: ['commit abc123'],
		note: '开工',
	});
	assert.equal(running.steps.find((step) => step.kind === 'develop').status, 'running');
	assert.equal(running.steps.find((step) => step.kind === 'develop').taskId, 't-abc-1234');
	assert.equal(running.status, 'active');
	for (const step of running.steps) {
		// 真产出物（develop / merge）标 done 要带证据，其余步骤不强制。
		await hubPlans.updatePlan(plan.id, { step: step.id, status: 'done', evidence: ['commit abc1234'] });
	}
	const done = await hubPlans.getPlan(plan.id);
	assert.equal(done.status, 'done', '所有步骤完成 → 计划完成');
});

await ok('非法计划：空目标 / shared 带 merge / 未知依赖 / 未知步骤', async () => {
	await rejectionCode(() => hubPlans.createPlan({ parentSessionId: 'web-main', goal: ' ', delivery: 'git' }), 'E_PLAN_GOAL');
	await rejectionCode(
		() =>
			hubPlans.createPlan({
				parentSessionId: 'web-main',
				goal: 'x',
				delivery: 'shared',
				steps: [{ title: '合并', kind: 'merge' }],
			}),
		'E_PLAN_DELIVERY',
	);
	await rejectionCode(
		() =>
			hubPlans.createPlan({
				parentSessionId: 'web-main',
				goal: 'x',
				delivery: 'git',
				steps: [{ title: '开发', kind: 'develop', dependsOn: ['nope'] }],
			}),
		'E_PLAN_STEP',
	);
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: 'x', delivery: 'git' });
	await rejectionCode(() => hubPlans.updatePlan(plan.id, { step: 'nope', status: 'done' }), 'E_PLAN_STEP_NOT_FOUND');
	await rejectionCode(() => hubPlans.updatePlan(plan.id, { status: 'done' }), 'E_PLAN_STEP');
});

await ok('派活绑定 plan：task 带字段，但计划本身不被 spawn 自动改写', async () => {
	state.git = true;
	state.kind = 'git';
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '开发', delivery: 'git' });
	const result = await hubSpawn.spawnTask(
		{
			goal: '实现计划页',
			agent: 'agent-dev',
			delivery: 'git',
			stage: 'develop',
			planId: plan.id,
			stepId: 'develop',
		},
		caller,
	);
	assert.equal(result.delivery, 'git');
	assert.equal(result.stage, 'develop');
	assert.equal(result.planId, plan.id);
	assert.equal(result.stepId, 'develop');
	assert.equal(result.isolation.mode, 'worktree');
	assert.deepEqual(registry.starts.at(-1).options.worktree, {}, 'git 开发任务要给 worktree');
	const task = await hubStore.getTask(result.taskId);
	assert.equal(task.delivery, 'git');
	assert.equal(task.stage, 'develop');
	const planAfter = await hubPlans.getPlan(plan.id);
	const step = planAfter.steps.find((item) => item.id === 'develop');
	assert.equal(step.status, 'pending', 'spawn 不能替主脑写 step 状态');
	assert.equal(step.taskId, null, 'spawn 不能替主脑绑定 taskId');
	await cleanup(result.taskId);
});

await ok('merge / cleanup 在 base 共享目录，不再开 worktree', async () => {
	state.git = true;
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '合并', delivery: 'git' });
	const merge = await hubSpawn.spawnTask(
		{
			goal: '合并 PR',
			agent: 'agent-merge',
			delivery: 'git',
			stage: 'merge',
			planId: plan.id,
			stepId: 'merge',
		},
		caller,
	);
	assert.equal(merge.stage, 'merge');
	assert.equal(merge.isolation.mode, 'shared', 'merge 在 base 跑，不是 worktree');
	assert.equal(registry.starts.at(-1).options.worktree, undefined);
	await cleanup(merge.taskId);

	const cleanupTask = await hubSpawn.spawnTask(
		{ goal: '清理 worktree', agent: 'agent-merge', delivery: 'git', stage: 'cleanup', planId: plan.id, stepId: 'cleanup' },
		caller,
	);
	assert.equal(cleanupTask.stage, 'cleanup');
	assert.equal(cleanupTask.isolation.mode, 'shared');
	await cleanup(cleanupTask.taskId);
});

await ok('shared 计划：非 git 工作区显式 delivery:shared 可派，且没有 merge', async () => {
	state.git = false;
	state.kind = 'dir';
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '改共享目录', delivery: 'shared' });
	const result = await hubSpawn.spawnTask(
		{
			goal: '改文档',
			agent: 'agent-dev',
			workspaceId: 'ws-shared',
			delivery: 'shared',
			stage: 'develop',
			planId: plan.id,
			stepId: 'develop',
		},
		caller,
	);
	assert.equal(result.delivery, 'shared');
	assert.equal(result.isolation.mode, 'shared');
	await cleanup(result.taskId);
	await rejectionCode(
		async () => {
			// 模板没有 merge；手工构造也不允许。
			await hubPlans.createPlan({
				parentSessionId: 'web-main',
				goal: 'x',
				delivery: 'shared',
				steps: [{ title: '合并', kind: 'merge' }],
			});
		},
		'E_PLAN_DELIVERY',
	);
	state.git = true;
	state.kind = 'git';
});

await ok('report / accept 不会改计划：只有主脑显式 update 才动 step', async () => {
	state.git = false;
	state.kind = 'dir';
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '验收不回写', delivery: 'shared' });
	const result = await hubSpawn.spawnTask(
		{
			goal: '写一段说明',
			agent: 'agent-read',
			workspaceId: 'ws-shared',
			delivery: 'shared',
			stage: 'develop',
			planId: plan.id,
			stepId: 'develop',
		},
		caller,
	);
	await hubSpawn.reportTask(
		{ outcome: 'done', did: '写完了', how: 'read + report', pitfalls: [], tools: ['read'] },
		{ sessionId: result.sessionId, taskId: result.taskId },
	);
	assert.equal((await hubStore.getTask(result.taskId)).status, 'reported');
	assert.equal((await hubPlans.getPlan(plan.id)).steps.find((step) => step.id === 'develop').status, 'pending');
	await hubAccept.acceptTask(result.taskId, { sessionId: caller.sessionId });
	assert.equal((await hubStore.getTask(result.taskId)).status, 'done');
	const after = await hubPlans.getPlan(plan.id);
	const step = after.steps.find((item) => item.id === 'develop');
	assert.equal(step.status, 'pending', 'accept 不能替主脑改计划');
	assert.equal(step.taskId, null, 'accept 不能替主脑绑定 taskId');
	state.git = true;
	state.kind = 'git';
});

await ok('绑定校验：缺 step / 工作流不匹配 / 步骤不匹配 / 计划完成 / 非 git 开发', async () => {
	state.git = true;
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '校验', delivery: 'git' });
	await rejectionCode(
		() => hubSpawn.spawnTask({ goal: 'x', agent: 'agent-dev', delivery: 'git', planId: plan.id }, caller),
		'E_PLAN_STEP',
	);
	await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ goal: 'x', agent: 'agent-read', delivery: 'shared', stage: 'develop', planId: plan.id, stepId: 'develop' },
				caller,
			),
		'E_PLAN_DELIVERY',
	);
	await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ goal: 'x', agent: 'agent-dev', delivery: 'git', stage: 'develop', planId: plan.id, stepId: 'accept' },
				caller,
			),
		'E_PLAN_STAGE',
	);
	await hubPlans.updatePlan(plan.id, { planStatus: 'done' });
	await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ goal: 'x', agent: 'agent-dev', delivery: 'git', stage: 'develop', planId: plan.id, stepId: 'develop' },
				caller,
			),
		'E_PLAN_STATE',
	);

	state.git = false;
	state.kind = 'dir';
	const sharedPlan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '非 git', delivery: 'shared' });
	await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{
					goal: 'x',
					agent: 'agent-dev',
					workspaceId: 'ws',
					delivery: 'git',
					stage: 'develop',
					planId: sharedPlan.id,
					stepId: 'develop',
				},
				caller,
			),
		'E_NO_WORKTREE',
	);
	state.git = true;
	state.kind = 'git';
});

await ok('shared 不能跑 merge；git 开发不能 worktree:false', async () => {
	state.git = true;
	await rejectionCode(
		() => hubSpawn.spawnTask({ goal: 'x', agent: 'agent-dev', delivery: 'shared', stage: 'merge' }, caller),
		'E_WORKFLOW',
	);
	await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ goal: 'x', agent: 'agent-dev', delivery: 'git', stage: 'develop', worktree: false },
				caller,
			),
		'E_WORKTREE',
	);
});

await ok('旧任务：没有 delivery/stage 时按 worktreeId 反推', async () => {
	const legacy = await hubStore.createTask({ goal: '老任务', agent: 'agent-dev', parent: { sessionId: 'web-main' } });
	assert.equal(legacy.delivery, 'shared');
	assert.equal(legacy.stage, 'develop');
	assert.equal(legacy.planId, null);
	const withTree = await hubStore.createTask({
		goal: '老 worktree 任务',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		worktreeId: 'wt-legacy',
	});
	assert.equal(withTree.delivery, 'git', '有 worktreeId 的旧任务按 git 处理');
	await cleanup(legacy.id);
	await cleanup(withTree.id);
});

await ok('计划与任务对账：step 说 awaiting_accept、任务还在 running → 摆出来', async () => {
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '对账', delivery: 'git' });
	const task = await hubStore.createTask({ goal: '还在干', agent: 'agent-dev', parent: { sessionId: 'web-main' } });
	await hubStore.transition(task.id, 'running');
	await hubPlans.updatePlan(plan.id, { step: 'develop', status: 'awaiting_accept', taskId: task.id });
	const diff = await hubReconcile.planDivergence(await hubPlans.getPlan(plan.id));
	assert.ok(diff.some((line) => /awaiting_accept/.test(line) && /running/.test(line)), diff.join('|'));
	await hubStore.transition(task.id, 'reported');
	const after = await hubReconcile.planDivergence(await hubPlans.getPlan(plan.id));
	assert.equal(after.length, 0, after.join('|'));
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
	process.exit(1);
}
console.log(`\n${passed} 项通过`);
