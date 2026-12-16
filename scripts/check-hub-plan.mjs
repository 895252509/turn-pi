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
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-'));
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = join(sandbox, 'hub');
process.env.PI_HUB_MAX_LIVE = '9';
process.env.PI_HUB_MAX_CHILDREN = '9';

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubPlans = await import(join(root, 'server/hub/plan-store.ts'));

/**
 * K19：`updatePlan` / `closePlan` 的 `rev` 必传——夹具跟工具调用方一样，写之前先「read」拿最新 rev。
 * 想显式测旧 / 错版本时在 input 里自带 `rev`（显式值优先）。
 */
const revOf = async (id) => (await hubPlans.getPlan(id)).rev;
const updatePlan = async (id, input) => hubPlans.updatePlan(id, { rev: await revOf(id), ...input });
const closePlan = async (id, input) => hubPlans.closePlan(id, { rev: await revOf(id), ...input });

const hubDerive = await import(join(root, 'server/hub/plan-derive.ts'));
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

await ok('合并冲突回退：merge 判 rejected 时计划 blocked，改判 accepted 后收口', async () => {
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
	// 判断层：主脑逐个下判断（状态是投影，不再手写）。
	for (const step of ['dispatch', 'develop', 'accept', 'cleanup']) {
		await updatePlan(plan.id, { step, acceptance: 'accepted', evidence: ['commit abc1234'] });
	}
	// reject 必须写 reason：不写就等于「你不行，但我不说为什么」。
	await rejectionCode(() => updatePlan(plan.id, { step: 'merge', acceptance: 'rejected' }), 'E_PLAN_ACCEPTANCE');
	const blocked = await updatePlan(plan.id, {
		step: 'merge',
		acceptance: 'rejected',
		reason: 'PR 冲突待解',
	});
	assert.equal(blocked.steps.find((step) => step.id === 'merge').status, 'blocked');
	assert.equal(blocked.status, 'blocked', '没有进行中的步骤时，blocked 步骤让计划 blocked');
	const reopened = await updatePlan(plan.id, {
		step: 'merge',
		acceptance: 'accepted',
		evidence: ['merge commit 0123456789abcdef0123456789abcdef01234567'],
	});
	assert.equal(reopened.steps.find((step) => step.id === 'merge').status, 'done');
	assert.equal(reopened.status, 'done', '改判 accepted 后计划收口');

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
	// 状态是投影：工具不再接 status（store 报 E_PLAN_DERIVED，不悄悄忽略）。
	const beforeRev = (await hubPlans.getPlan(planId)).rev;
	await assert.rejects(
		() => planTool.execute('x', { op: 'update', plan: planId, step: 'develop', status: 'running', rev: beforeRev }),
		/E_PLAN_DERIVED|状态不可手写/,
	);
	const updated = await planTool.execute('x', {
		op: 'update',
		plan: planId,
		step: 'develop',
		acceptance: 'accepted',
		reason: '代码看过没问题',
		evidence: ['commit abc1234'],
		// K19：update 必须带 rev（先 read 拿最新 rev）。
		rev: beforeRev,
	});
	assert.match(updated.content[0].text, /判断：accepted/, updated.content[0].text);
	const denied = createHubTools({ sessionId: 's-worker', cardKind: 'domain', agentId: 'agent-dev' }).find(
		(tool) => tool.name === 'hub_plan',
	);
	// worker 没有自己的计划：列表为空；不能读主脑的计划；不能建顶层计划（can 矩阵）。
	const workerRead = await denied.execute('x', { op: 'read' });
	assert.match(workerRead.content[0].text, /当前会话还没有计划/);
	await assert.rejects(() => denied.execute('x', { op: 'read', plan: planId }), /不存在或不属于当前会话|E_FORBIDDEN/);
	await assert.rejects(
		() => denied.execute('x', { op: 'create', goal: '班次建顶层计划', delivery: 'shared' }),
		/只有主脑/,
	);
});

await ok('hub_plan 工具：worker 在自己正在执行的步骤下能建/读自己的子计划，别人的不行', async () => {
	const parentPlan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: 'worker 子计划父计划', delivery: 'git' });
	const workerTask = await hubStore.createTask({
		goal: '执行开发步',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId: parentPlan.id,
		stepId: 'develop',
	});
	await hubStore.transition(workerTask.id, 'running', { sessionId: 's-worker-plan' });
	const workerTool = createHubTools({ sessionId: 's-worker-plan', cardKind: 'domain', agentId: 'agent-dev' }).find(
		(tool) => tool.name === 'hub_plan',
	);
	const created = await workerTool.execute('x', {
		op: 'create',
		goal: 'worker 自己的子计划',
		delivery: 'shared',
		parentPlan: parentPlan.id,
		parentStep: 'develop',
	});
	assert.match(created.content[0].text, /已建计划/);
	const childId = created.content[0].text.match(/计划 (p-[a-z0-9-]+)/)?.[1];
	assert.ok(childId, created.content[0].text);
	const readBack = await workerTool.execute('x', { op: 'read', plan: childId });
	assert.match(readBack.content[0].text, new RegExp(childId));
	// 别人的 worker 读不到它。
	const otherWorker = createHubTools({ sessionId: 's-other-worker', cardKind: 'domain', agentId: 'agent-dev' }).find(
		(tool) => tool.name === 'hub_plan',
	);
	await assert.rejects(() => otherWorker.execute('x', { op: 'read', plan: childId }), /不存在或不属于当前会话|E_FORBIDDEN/);
	// 主脑能读所有计划（can main 全部）。
	const mainTool = createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' }).find(
		(tool) => tool.name === 'hub_plan',
	);
	const mainRead = await mainTool.execute('x', { op: 'read', plan: childId });
	assert.match(mainRead.content[0].text, new RegExp(childId));
	await cleanup(workerTask.id);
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

await ok('计划更新：主脑只写 note / criteria / 判断，归属在任务侧，状态由事实算出来', async () => {
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '更新', delivery: 'git' });
	const task = await hubStore.createTask({
		goal: '干活',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId: plan.id,
		stepId: 'develop',
	});
	await hubStore.transition(task.id, 'running');
	const running = await updatePlan(plan.id, { step: 'develop', note: '开工', criteria: ['测试跑过'] });
	const develop = running.steps.find((step) => step.kind === 'develop');
	assert.deepEqual(develop.taskIds, [task.id], '归属来自任务自己记的 planId / stepId');
	assert.equal(develop.status, 'running', '状态跟着任务事实走');
	assert.equal(running.status, 'active');
	assert.equal(develop.note, '开工');
	assert.deepEqual(develop.criteria, ['测试跑过']);
	// 计划侧不再接受 taskId（归属只有任务侧一份）。
	await rejectionCode(() => updatePlan(plan.id, { step: 'develop', taskId: task.id }), 'E_PLAN_TASK');
	await hubStore.transition(task.id, 'closing', {});
	await hubStore.transition(task.id, 'done');
	for (const step of running.steps) {
		// develop / merge 判 accepted 要带可核对的东西（E_PLAN_EVIDENCE）。
		await updatePlan(plan.id, { step: step.id, acceptance: 'accepted', evidence: ['commit abc1234'] });
	}
	const done = await hubPlans.getPlan(plan.id);
	assert.equal(done.steps.find((step) => step.id === 'develop').status, 'done', '任务 done + 判断 accepted → done');
	assert.equal(done.status, 'done', '所有步骤完成 → 计划完成');
	await cleanup(task.id);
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
	await rejectionCode(() => updatePlan(plan.id, { step: 'nope', note: 'x' }), 'E_PLAN_STEP_NOT_FOUND');
	await rejectionCode(() => updatePlan(plan.id, { note: 'x' }), 'E_PLAN_STEP');
	// 状态不可手写：无论带不带 step 都是 E_PLAN_DERIVED。
	await rejectionCode(() => updatePlan(plan.id, { status: 'done' }), 'E_PLAN_DERIVED');
});

await ok('派活绑定 plan：task 带字段，但计划本身不被 spawn 自动改写', async () => {
	state.git = true;
	state.kind = 'git';
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '开发', delivery: 'git' });
	const result = await hubSpawn.spawnTask(
		{ planId: plan.id, stepId: 'develop' },
		{
			goal: '实现计划页',
			agent: 'agent-dev',
			delivery: 'git',
			stage: 'develop',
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
	assert.deepEqual(step.taskIds, [result.taskId], '读到这一步的任务（归属在任务侧）');
	assert.equal(step.status, 'running', '状态按任务事实现算（没人写计划）');
	await cleanup(result.taskId);
});

await ok('merge / cleanup 在 base 共享目录，不再开 worktree', async () => {
	state.git = true;
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '合并', delivery: 'git' });
	const merge = await hubSpawn.spawnTask(
		{ planId: plan.id, stepId: 'merge' },
		{
			goal: '合并 PR',
			agent: 'agent-merge',
			delivery: 'git',
			stage: 'merge',
		},
		caller,
	);
	assert.equal(merge.stage, 'merge');
	assert.equal(merge.isolation.mode, 'shared', 'merge 在 base 跑，不是 worktree');
	assert.equal(registry.starts.at(-1).options.worktree, undefined);
	await cleanup(merge.taskId);

	const cleanupTask = await hubSpawn.spawnTask(
		{ planId: plan.id, stepId: 'cleanup' },
		{ goal: '清理 worktree', agent: 'agent-merge', delivery: 'git', stage: 'cleanup' },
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
		{ planId: plan.id, stepId: 'develop' },
		{
			goal: '改文档',
			agent: 'agent-dev',
			workspaceId: 'ws-shared',
			delivery: 'shared',
			stage: 'develop',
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

await ok('report 不改计划；accept 只写判断（不绑任务、不手写状态）', async () => {
	state.git = false;
	state.kind = 'dir';
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '验收不回写', delivery: 'shared' });
	const result = await hubSpawn.spawnTask(
		{ planId: plan.id, stepId: 'develop' },
		{
			goal: '写一段说明',
			agent: 'agent-read',
			workspaceId: 'ws-shared',
			delivery: 'shared',
			stage: 'develop',
		},
		caller,
	);
	// 主脑只写说明；归属 / 状态全由任务事实来。
	await updatePlan(plan.id, { step: 'develop', note: 'report: 写完了' });
	await hubSpawn.reportTask(
		{ outcome: 'done', did: '写完了', how: 'read + report', pitfalls: [], tools: ['read'] },
		{ sessionId: result.sessionId, taskId: result.taskId },
	);
	assert.equal((await hubStore.getTask(result.taskId)).status, 'reported');
	// 交卷不写计划：状态是读的时候按任务事实算的。
	const afterReport = await hubPlans.getPlan(plan.id);
	assert.equal(
		afterReport.steps.find((step) => step.id === 'develop').status,
		'awaiting_accept',
		'任务 reported → awaiting_accept',
	);
	assert.equal(afterReport.steps.find((step) => step.id === 'develop').acceptance.state, 'pending', 'report 不写判断');
	await hubAccept.acceptTask(result.taskId, { sessionId: caller.sessionId });
	assert.equal((await hubStore.getTask(result.taskId)).status, 'done');
	const after = await hubPlans.getPlan(plan.id);
	const step = after.steps.find((item) => item.id === 'develop');
	assert.equal(step.acceptance.state, 'accepted', 'accept 顺手写判断层');
	assert.equal(step.acceptance.by, 'main');
	assert.ok(step.acceptance.at > 0, '判断带时间戳');
	assert.equal(step.acceptance.count, 1, '只追加了一条判断');
	assert.equal(step.status, 'done', '任务 done + 判断 accepted → 步骤 done');
	const task = await hubStore.getTask(result.taskId);
	assert.equal(task.history.at(-1).by, 'main', '验收是主脑的动作（事实层记 by=main）');
	assert.equal(task.history.at(-1).s, 'done');
	state.git = true;
	state.kind = 'git';
});

await ok('绑定校验：缺 stepId 一次报清（不再自动补）/ 工作流不匹配 / 步骤不匹配 / 计划完成 / 非 git 开发', async () => {
	state.git = true;
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '校验', delivery: 'git' });
	// 缺 stepId（P0b）：不再默认绑第一个未决步骤，一次往返把候选步骤列清。
	let missingMessage = '';
	try {
		await hubSpawn.resolveSpawnBinding({ planId: plan.id }, caller);
		throw new Error('期望抛 E_PLAN_STEP_REQUIRED，实际成功');
	} catch (error) {
		assert.equal(error?.code, 'E_PLAN_STEP_REQUIRED', `期望 E_PLAN_STEP_REQUIRED，实际 ${error?.code ?? error}`);
		missingMessage = error.message;
	}
	assert.match(missingMessage, /develop/, `报文要列未终态步骤：${missingMessage}`);
	// 显式给全才派活：spawn 只接收归属，不挑步骤、不改计划。
	const bound = await hubSpawn.spawnTask(
		{ planId: plan.id, stepId: 'develop' },
		{ goal: 'x', agent: 'agent-dev', delivery: 'git' },
		caller,
	);
	assert.equal(bound.planId, plan.id);
	assert.equal(bound.stepId, 'develop');
	await cleanup(bound.taskId);
	await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ planId: plan.id, stepId: 'develop' },
				{ goal: 'x', agent: 'agent-read', delivery: 'shared', stage: 'develop' },
				caller,
			),
		'E_PLAN_DELIVERY',
	);
	await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ planId: plan.id, stepId: 'accept' },
				{ goal: 'x', agent: 'agent-dev', delivery: 'git', stage: 'develop' },
				caller,
			),
		'E_PLAN_STAGE',
	);
	// 计划状态是派生的：把各步都判成终态 → 计划 done → 派活被拦（E_PLAN_STATE）。
	for (const step of plan.steps) {
		await updatePlan(plan.id, {
			step: step.id,
			acceptance: 'waived',
			reason: '夹具：这一步不做了',
		});
	}
	assert.equal((await hubPlans.getPlan(plan.id)).status, 'done', '夹具：每步终态 → 计划 done');
	await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ planId: plan.id, stepId: 'develop' },
				{ goal: 'x', agent: 'agent-dev', delivery: 'git', stage: 'develop' },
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
				{ planId: sharedPlan.id, stepId: 'develop' },
				{
					goal: 'x',
					agent: 'agent-dev',
					workspaceId: 'ws',
					delivery: 'git',
					stage: 'develop',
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
		() => hubSpawn.spawnTask({ direct: true }, { goal: 'x', agent: 'agent-dev', delivery: 'shared', stage: 'merge' }, caller),
		'E_WORKFLOW',
	);
	await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ direct: true },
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

await ok('计划与任务对账：判了 accepted 但任务还在跑 → 摆出来（事实比判断强）', async () => {
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-main', goal: '对账', delivery: 'git' });
	const task = await hubStore.createTask({
		goal: '还在干',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId: plan.id,
		stepId: 'develop',
	});
	await hubStore.transition(task.id, 'running');
	// 归属在任务侧：任务被清理 = 这一步就没有绑定了（没有第二份注册表可以对不上）。
	assert.deepEqual(await hubReconcile.planDivergence(await hubPlans.getPlan(plan.id)), []);
	// 判 accepted 但任务还在跑：事实比判断强，对账要把矛盾点出来。
	await updatePlan(plan.id, { step: 'develop', acceptance: 'accepted', evidence: ['commit abc1234'] });
	const planAfter = await hubPlans.getPlan(plan.id);
	assert.equal(planAfter.steps.find((step) => step.id === 'develop').status, 'running', '事实比判断强');
	const diff = await hubReconcile.planDivergence(planAfter);
	assert.ok(
		diff.some((line) => line.includes(task.id) && /accepted/.test(line) && /running/.test(line)),
		diff.join('|'),
	);
	await cleanup(task.id);
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-plan',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `\n${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
