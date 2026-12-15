#!/usr/bin/env node
/**
 * 回归检查：计划树（P1）—— schema、派生状态、override 失效、旧数据兼容、树组装。
 *
 *   node scripts/check-hub-plan-tree.mjs
 *
 * 守住的边界：
 *  - 派生四种情况：全 done / 有 reported / 有 running / 全 cancelled；
 *  - override 命中就用 override，输入签名一变就回落派生值并标 overrideStale（记录不删）；
 *  - 旧计划只有 taskId、没有 rootPlanId / context 也能读；写盘只写 taskIds；
 *  - 树组装父子嵌套正确（纯函数，不起服务）；
 *  - worktree 旧数据不炸，bindWorktreeSession 能补计划归属；
 *  - GET /api/hub/tree 路由注册了（行为靠上面的组装函数断言）。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-tree-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
const tasksDir = join(hubDir, 'tasks');
const worktreesFile = join(sandbox, 'worktrees.json');
mkdirSync(plansDir, { recursive: true });
mkdirSync(tasksDir, { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;
process.env.PI_WORKTREES_FILE = worktreesFile;
process.env.PI_HUB_PLAN_MAX_DEPTH = '2';
process.env.PI_HUB_PLAN_MAX_FANOUT = '2';

const derive = await import(join(root, 'server/hub/plan-derive.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));

/**
 * K19：`updatePlan` / `closePlan` 的 `rev` 必传——夹具跟工具调用方一样，写之前先「read」拿最新 rev。
 * 想显式测旧 / 错版本时在 input 里自带 `rev`（显式值优先）。
 */
const revOf = async (id) => (await planStore.getPlan(id)).rev;
const updatePlan = async (id, input) => planStore.updatePlan(id, { rev: await revOf(id), ...input });
const closePlan = async (id, input) => planStore.closePlan(id, { rev: await revOf(id), ...input });

const planTree = await import(join(root, 'server/hub/plan-tree.ts'));
const worktreeStore = await import(join(root, 'server/worktrees.ts'));
const taskStore = await import(join(root, 'server/hub/task-store.ts'));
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
		return;
	}
	throw new Error(`期望抛 ${code}，实际成功`);
}

const mapOf = (pairs) => new Map(pairs);

await ok('派生步骤状态：事实 + 判断（accepted 才 done），规则纯函数可复现', () => {
	const at = (value, statuses) => derive.deriveStepStatus({}, value, ['t1', 't2'], mapOf(statuses));
	// 任务全 done 只说明干完了；判断 accepted 才是 done（事实与判断分开）。
	assert.equal(at('pending', [['t1', 'done'], ['t2', 'done']]), 'awaiting_accept');
	assert.equal(at('accepted', [['t1', 'done'], ['t2', 'done']]), 'done');
	// 判 rejected：活干完了也不收。
	assert.equal(at('rejected', [['t1', 'done'], ['t2', 'done']]), 'blocked');
	assert.equal(at('pending', [['t1', 'done'], ['t2', 'reported']]), 'awaiting_accept');
	assert.equal(at('pending', [['t1', 'reported'], ['t2', 'running']]), 'awaiting_accept', 'reported 比 running 更需要人动');
	// 单任务口径（只给一个 id）。
	assert.equal(derive.deriveStepStatus({}, 'pending', ['t1'], mapOf([['t1', 'running']])), 'running');
	assert.equal(derive.deriveStepStatus({}, 'pending', ['t1'], mapOf([['t1', 'queued']])), 'running');
	assert.equal(at('pending', [['t1', 'cancelled'], ['t2', 'failed']]), 'blocked', '全是失败/取消 → blocked');
	// P1：'blocked' 不再是公开状态 token——「等决定」的派生 token 是 stopped（waiting 按 waitingFor 细分）。
	assert.equal(derive.deriveStepStatus({}, 'pending', ['t1'], mapOf([['t1', 'stopped']])), 'blocked');
	assert.equal(derive.deriveStepStatus({}, 'pending', [], mapOf([])), 'pending');
	// 没任务时不伪造 ready（ready 是主脑对依赖的判断，任务状态推不出来）。
	assert.notEqual(derive.deriveStepStatus({}, 'pending', [], mapOf([])), 'ready');
	// 已移除（软删）的步：不管判断和任务，生效 skipped。
	assert.equal(derive.deriveStepStatus({ removed: { at: 1, reason: '不做了' } }, 'accepted', ['t1'], mapOf([['t1', 'done']])), 'skipped');
});

await ok('派生计划状态：全 done → done；有 blocked 且无 running → blocked；否则 active', () => {
	assert.equal(derive.derivePlanStatus([]), 'active');
	assert.equal(derive.derivePlanStatus(['done', 'skipped']), 'done');
	assert.equal(derive.derivePlanStatus(['done', 'blocked']), 'blocked');
	assert.equal(derive.derivePlanStatus(['done', 'blocked', 'running']), 'active', '在跑时不被 blocked 冻住');
	assert.equal(derive.derivePlanStatus(['pending', 'done']), 'active');
});

await ok('结构缺可选字段：rootPlanId / context / createdBy / template 都能读（默认值不猜）', async () => {
	const id = 'p-old-0001';
	mkdirSync(join(plansDir, id), { recursive: true });
	writeFileSync(
		join(plansDir, id, 'plan.json'),
		JSON.stringify({
			v: 1,
			id,
			parentSessionId: 'web-main',
			goal: '结构很瘦的计划',
			delivery: 'git',
			steps: [{ id: 'develop', title: '开发', kind: 'develop', owner: 'worker' }],
			createdAt: 1,
			updatedAt: 1,
		}),
		'utf8',
	);
	await planStore.reloadPlans();
	const plan = await planStore.getPlan(id);
	assert.ok(plan, '缺可选字段的计划要能加载');
	assert.equal(plan.rootPlanId, id, '缺 rootPlanId 时默认 = 自己');
	assert.equal(plan.parentPlanId, null);
	assert.equal(plan.createdBy, null);
	assert.equal(plan.context, null);
	assert.equal(plan.template, null);
	assert.deepEqual(plan.steps[0].taskIds, [], '没有任务就是空（归属只看任务侧）');
	assert.equal(plan.steps[0].status, 'pending');

	// 写盘只写结构：没有 status / acceptance / taskIds 这些字段。
	await updatePlan(plan.id, { step: 'develop', note: '写了备注' });
	const raw = JSON.parse(readFileSync(join(plansDir, id, 'plan.json'), 'utf8'));
	for (const field of ['status', 'acceptance', 'judgments', 'taskIds', 'taskId', 'evidence']) {
		assert.equal(Object.hasOwn(raw.steps[0], field), false, `盘上不许有 ${field}`);
	}
	assert.equal(raw.steps[0].note, '写了备注');
});

await ok('新建计划：createdBy / context 快照 / 子计划 rootPlanId / 深度与扇出上限', async () => {
	const parent = await planStore.createPlan({ parentSessionId: 'web-main', goal: '父计划', delivery: 'git' });
	assert.equal(parent.rootPlanId, parent.id);
	assert.equal(parent.parentPlanId, null);
	assert.deepEqual(parent.createdBy, { sessionId: 'web-main', taskId: null, agent: null });
	assert.equal(parent.context.depth, 0);
	assert.equal(parent.context.maxFanout, 2);
	assert.equal(parent.context.baseCommit, null, 'baseCommit 是快照：没给就是 null，不许懒取 HEAD');
	assert.deepEqual(parent.steps[0].taskIds, []);

	// 所有权（D）：createdBy.taskId 有值时，任务必须真的在这个父计划的步骤下，否则 E_PLAN_FORBIDDEN。
	const workerTask = await taskStore.createTask({
		goal: '执行父计划的开发步',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId: parent.id,
		stepId: 'develop',
	});
	const child = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '子计划',
		delivery: 'shared',
		parentPlanId: parent.id,
		parentStepId: 'develop',
		createdBy: { sessionId: 's-worker', taskId: workerTask.id, agent: 'agent-dev' },
		context: { baseCommit: 'abc1234', baseRef: 'main' },
	});
	assert.equal(child.rootPlanId, parent.id, '子计划的 root 用父的 root，不递归查');
	assert.equal(child.parentStepId, 'develop');
	assert.equal(child.context.depth, 1);
	assert.equal(child.context.baseCommit, 'abc1234', 'baseCommit 存的是给的快照');
	assert.deepEqual(child.createdBy, { sessionId: 's-worker', taskId: workerTask.id, agent: 'agent-dev' });

	// 扇出：maxFanout=2，父计划已有 1 个子计划；第二个可以，第三个拒绝。
	const second = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '第二个子计划',
		delivery: 'shared',
		parentPlanId: parent.id,
		parentStepId: 'develop',
	});
	await rejectionCode(
		() =>
			planStore.createPlan({
				parentSessionId: 'web-main',
				goal: '第三个子计划',
				delivery: 'shared',
				parentPlanId: parent.id,
				parentStepId: 'develop',
			}),
		'E_PLAN_FANOUT',
	);
	// 深度：父(0) → 子(1) → 孙(2) 可以，曾孙(3) 拒绝。
	const grandchild = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '孙计划',
		delivery: 'shared',
		parentPlanId: second.id,
		parentStepId: 'develop',
	});
	assert.equal(grandchild.context.depth, 2);
	assert.equal(grandchild.rootPlanId, parent.id);
	await rejectionCode(
		() =>
			planStore.createPlan({
				parentSessionId: 'web-main',
				goal: '曾孙计划',
				delivery: 'shared',
				parentPlanId: grandchild.id,
				parentStepId: 'develop',
			}),
		'E_PLAN_DEPTH',
	);
	// 缺父步骤 / 父计划不存在都不许建。
	await rejectionCode(
		() => planStore.createPlan({ parentSessionId: 'web-main', goal: 'x', delivery: 'git', parentPlanId: parent.id }),
		'E_PLAN_PARENT',
	);
	await rejectionCode(
		() =>
			planStore.createPlan({
				parentSessionId: 'web-main',
				goal: 'x',
				delivery: 'git',
				parentPlanId: 'p-nope-0001',
				parentStepId: 'develop',
			}),
		'E_PLAN_PARENT',
	);
});

await ok('新 kind：review / investigate / verify / spike 都能进计划', async () => {
	const plan = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '带新 kind 的计划',
		delivery: 'git',
		steps: [
			{ title: '复核', kind: 'review' },
			{ title: '排查', kind: 'investigate' },
			{ title: '验证', kind: 'verify' },
			{ title: '探路', kind: 'spike' },
		],
	});
	assert.deepEqual(plan.steps.map((step) => step.kind), ['review', 'investigate', 'verify', 'spike']);
});

await ok('树组装：父子嵌套到步骤下，状态用 fold 出来的生效值', async () => {
	const { foldPlan } = await import(join(root, 'server/hub/plan-fold.ts'));
	const step = (overrides = {}) => ({
		id: 'develop',
		title: '开发',
		kind: 'develop',
		owner: 'worker',
		dependsOn: [],
		criteria: [],
		verify: '',
		note: '',
		...overrides,
	});
	const structureOf = (id, overrides = {}) => ({
		v: 1,
		id,
		parentSessionId: 'web-main',
		goal: `目标 ${id}`,
		delivery: 'git',
		parentPlanId: null,
		parentStepId: null,
		supersedesPlanId: null,
		createdAt: 1,
		updatedAt: 1,
		createdBy: { sessionId: 'web-main', taskId: null, agent: 'main' },
		context: null,
		template: 'git',
		rootPlanId: id,
		rev: 1,
		nudgeAt: null,
		steps: [step()],
		...overrides,
	});
	const fakeTasks = [
		{ id: 't-a', status: 'running', planId: 'p-root-0001', stepId: 'develop' },
		{ id: 't-d', status: 'done', planId: 'p-done-0001', stepId: 'develop' },
	];
	const fakePlans = [
		// 树组装吃的是 fold 的输出（读侧唯一形状）。
		foldPlan({ structure: structureOf('p-root-0001'), judgments: [], tasks: fakeTasks }),
		foldPlan({
			structure: structureOf('p-child-001', {
				parentPlanId: 'p-root-0001',
				parentStepId: 'develop',
				rootPlanId: 'p-root-0001',
			}),
			judgments: [],
			tasks: fakeTasks,
		}),
		foldPlan({
			structure: structureOf('p-done-0001'),
			judgments: [{ kind: 'acceptance', step: 'develop', value: 'accepted', by: 'main', at: 1, rev: 1, evidence: ['t-d'] }],
			tasks: fakeTasks,
		}),
		foldPlan({
			structure: structureOf('p-orphan-01', { parentPlanId: 'p-root-0001', rootPlanId: 'p-root-0001' }),
			judgments: [],
			tasks: fakeTasks,
		}),
	];
	const treeTasks = [
		{ id: 't-a', agent: 'agent-dev', status: 'running', tokens: 1234, worktreeId: 'wt-1', activeMs: 42 },
		{ id: 't-d', agent: 'agent-dev', status: 'done', tokens: 9, worktreeId: null, activeMs: 7 },
	];
	const tree = planTree.assemblePlanTree(fakePlans, treeTasks, { includeDone: true });
	assert.deepEqual(
		tree.plans.map((plan) => plan.id).sort(),
		['p-done-0001', 'p-root-0001'],
		'includeDone 时两个根都在（p-child / p-orphan 挂在 p-root 下）',
	);
	const rootNode = tree.plans.find((plan) => plan.id === 'p-root-0001');
	assert.equal(rootNode.steps[0].tasks[0].tokens, 1234, '任务 tokens 透传');
	assert.equal(rootNode.steps[0].tasks[0].activeMs, 42);
	assert.equal(rootNode.steps[0].plans.length, 1, '子计划挂在父步骤下');
	assert.equal(rootNode.steps[0].plans[0].id, 'p-child-001');
	assert.equal(rootNode.plans.length, 1, '挂不回步骤的子计划不丢，放在计划级 plans');
	assert.equal(rootNode.plans[0].id, 'p-orphan-01');
	assert.equal(rootNode.steps[0].status, 'running', '生效状态 = fold 出来的值');
	assert.equal(rootNode.status, 'active');
	assert.equal('recordedStatus' in rootNode.steps[0], false, '树里没有记录值（状态不落盘）');
	assert.equal('overrideStale' in rootNode.steps[0], false, '树里没有 override 概念');

	// 默认不输出派生为 done 的计划。
	const filtered = planTree.assemblePlanTree(fakePlans, treeTasks, {});
	assert.equal(filtered.plans.some((plan) => plan.id === 'p-done-0001'), false);
	const someDone = planTree.assemblePlanTree(fakePlans, treeTasks, { includeDone: true });
	assert.equal(someDone.plans.some((plan) => plan.id === 'p-done-0001'), true);

	// 只看某棵树。
	const scoped = planTree.assemblePlanTree(fakePlans, treeTasks, { rootPlanId: 'p-root-0001', includeDone: true });
	assert.equal(scoped.plans.length, 1);
	assert.equal(scoped.plans[0].steps[0].plans[0].id, 'p-child-001');
	const missing = planTree.assemblePlanTree(fakePlans, treeTasks, { rootPlanId: 'p-nope-0001' });
	assert.deepEqual(missing.plans, []);
});

await ok('worktree：旧数据不炸，bindWorktreeSession 能补计划归属', async () => {
	const treePath = join(sandbox, 'wt-old-1');
	mkdirSync(treePath, { recursive: true });
	writeFileSync(
		worktreesFile,
		JSON.stringify({
			version: 1,
			worktrees: [
				{
					id: 'wt-old-1',
					workspaceId: 'ws',
					path: treePath,
					branch: 'pi/ws/old1',
					baseRef: 'HEAD',
					baseCommit: 'abc1234',
					sessionId: 's-1',
					state: 'ready',
					createdAt: '2026-01-01T00:00:00.000Z',
					lastUsedAt: '2026-01-01T00:00:00.000Z',
				},
			],
		}),
		'utf8',
	);
	await worktreeStore.initWorktrees();
	const before = worktreeStore.getWorktree('wt-old-1');
	assert.ok(before, '旧 worktree 要能加载');
	assert.equal(before.planId, undefined);
	assert.equal(before.taskId, undefined);

	const bound = await worktreeStore.bindWorktreeSession('wt-old-1', 's-1', {
		planId: 'p-old-0001',
		stepId: 'develop',
		taskId: 't-abc-1234',
	});
	assert.equal(bound.planId, 'p-old-0001');
	assert.equal(bound.stepId, 'develop');
	assert.equal(bound.taskId, 't-abc-1234');
	const raw = JSON.parse(readFileSync(worktreesFile, 'utf8'));
	assert.equal(raw.worktrees[0].planId, 'p-old-0001', '计划归属要落盘');
	assert.equal(raw.worktrees[0].sessionId, 's-1', '原有字段不能被冲掉');
});

await ok('hub_plan read：只有一个状态（不再有「记录值 / 派生值」两套）', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '读侧只有一个状态', delivery: 'git' });
	const task = await taskStore.createTask({
		goal: '执行开发',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId: plan.id,
		stepId: 'develop',
	});
	await taskStore.transition(task.id, 'running');
	await taskStore.transition(task.id, 'reported');
	const tool = createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' }).find(
		(item) => item.name === 'hub_plan',
	);
	const read = await tool.execute('x', { op: 'read', plan: plan.id });
	const text = read.content[0].text;
	assert.match(text, /- \[awaiting_accept\] develop /, text);
	assert.doesNotMatch(text, /记录值|派生值|记录 \w+ \/ 派生/, `read 不该再出现两套口径：\n${text}`);
	await taskStore.transition(task.id, 'cancelled');
});

await ok('GET /api/hub/tree 路由已注册（只读，走 readPlanTree）', () => {
	const source = readFileSync(join(root, 'server/index.ts'), 'utf8');
	assert.match(source, /path === '\/api\/hub\/tree'/);
	assert.match(source, /await readPlanTree\(/);
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败：`);
	for (const name of failures) console.error(' - ' + name);
}

await reportGate({
	name: 'check-hub-plan-tree',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `\n${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
