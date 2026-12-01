#!/usr/bin/env node
/**
 * 回归检查：计划投影的「步骤任务集合」口径（taskIds 空 → 回落任务侧扫描）。
 *
 *   node scripts/check-hub-plan-projection.mjs
 *
 * 真实现场：`hub_spawn` 带 `planId` + `stepId` 时只把归属写在**任务**上
 * （spawn 不写计划，计划只由主脑和 ad-hoc 路径写），于是「真计划」里那一步的
 * `step.taskIds` 是空的，而任务自己早就 done 了——投影却一直说 idle，
 * `hub_plan read` 还会打一条「标了 running 但没有绑定任务」的假告警。
 *
 * 守住的边界（读侧统一口径，**不动 spawn 的写入策略**）：
 *  - 步骤的任务集合 = `step.taskIds` 非空就以它为准；为空则回落到任务侧扫描
 *    （`task.planId === plan.id && task.stepId === step.id`）；
 *  - 派生状态 / 进度计数 / tree 的 tasks / 「计划与任务对不上」都走同一份集合；
 *  - 显式 taskIds 的步骤不会被任务侧扫描「塞进」别的任务（显式优先，不两头算）；
 *  - adhoc 计划（spawn 写了 taskIds）行为不变，同一条任务不会算两次；
 *  - 已关闭计划仍然只读，投影照常可读（`close.derivedAtClose` 也来自这份集合）。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-projection-'));
const hubDir = join(sandbox, 'hub');
mkdirSync(join(hubDir, 'plans'), { recursive: true });
mkdirSync(join(hubDir, 'tasks'), { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;

const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));

/**
 * K19：`updatePlan` / `closePlan` 的 `rev` 必传——夹具跟工具调用方一样，写之前先「read」拿最新 rev。
 * 想显式测旧 / 错版本时在 input 里自带 `rev`（显式值优先）。
 */
const revOf = async (id) => (await planStore.getPlan(id)).rev;
const updatePlan = async (id, input) => planStore.updatePlan(id, { rev: await revOf(id), ...input });
const closePlan = async (id, input) => planStore.closePlan(id, { rev: await revOf(id), ...input });

const derive = await import(join(root, 'server/hub/plan-derive.ts'));
const planTree = await import(join(root, 'server/hub/plan-tree.ts'));
const reconcile = await import(join(root, 'server/hub/reconcile.ts'));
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

const allTasks = () => taskStore.listTasks({ limit: 1000 });
const newTask = (planId, stepId, goal = '干活') =>
	taskStore.createTask({
		goal,
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId,
		stepId,
	});
const planTool = () =>
	createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' }).find(
		(item) => item.name === 'hub_plan',
	);
const readText = async (planId) => (await planTool().execute('x', { op: 'read', plan: planId })).content[0].text;

/* ① 复现（修前就是红的那几条）：显式 planId/stepId、step.taskIds 为空 → 投影必须跟着任务走 */
let boundPlanId = null;
let boundTaskId = null;

await ok('复现：spawn 只写任务侧归属（step.taskIds 为空）→ 读侧要按任务侧扫描派生', async () => {
	const plan = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '真计划：develop 步骤没写 taskIds',
		delivery: 'git',
	});
	boundPlanId = plan.id;
	const task = await newTask(plan.id, 'develop');
	boundTaskId = task.id;
	await taskStore.transition(task.id, 'running');

	// spawn 的写入策略没变：计划这一步仍然没有 taskIds（这行是前提，不是断言目标）。
	const onDisk = await planStore.getPlan(plan.id);
	assert.deepEqual(
		onDisk.steps.find((step) => step.id === 'develop').taskIds,
		[],
		'显式 planId/stepId 不写计划：step.taskIds 仍为空',
	);
	// 任务自己记着归属（任务侧扫描的唯一输入）。
	const stored = await taskStore.getTask(task.id);
	assert.equal(stored.planId, plan.id);
	assert.equal(stored.stepId, 'develop');

	// 纯函数口径：显式为空 → 回落任务侧扫描。
	const index = derive.taskSideIndex(onDisk, await allTasks());
	assert.deepEqual(derive.stepTaskIds({ id: 'develop', taskIds: [] }, index), [task.id], '空 taskIds 回落任务侧扫描');
	const statuses = await planStore.planTaskStatuses(onDisk);
	assert.equal(statuses.get(task.id), 'running', '派生输入要含任务侧扫描到的任务');
	assert.equal(derive.deriveStepStatus({ id: 'develop', taskIds: [] }, statuses, index), 'running', '派生 running');

	// 写一笔 note 触发 syncProjection：落盘的记录值也得是 running（不是 pending）。
	const synced = await updatePlan(plan.id, { step: 'develop', note: '同步一次投影' });
	assert.equal(synced.steps.find((step) => step.id === 'develop').status, 'running', '记录值 = 派生值');
});

await ok('读侧四处同口径：进度计数 / PlanView / tree / 「对不上」清单', async () => {
	const plan = await planStore.getPlan(boundPlanId);
	// 进度层：planStepProgress（hub_plan read 用的那条）。
	const progress = await planStore.planStepProgress(plan);
	const develop = progress.get('develop');
	assert.equal(develop.phase, 'active');
	assert.deepEqual(develop.tasks.map((row) => [row.id, row.status]), [[boundTaskId, 'running']]);
	assert.equal(develop.counts.running, 1, '跑 1');

	// PlanView（/api/hub 与 planView 那条）：同一份任务集合。
	const view = (await planStore.listPlanViews({ limit: 50 })).find((item) => item.id === boundPlanId);
	assert.equal(view.steps.find((step) => step.id === 'develop').progress.counts.running, 1);

	// 计划树：steps[].tasks 不能是空的（修前就是空数组）。
	const tree = await planTree.readPlanTree({});
	const node = tree.plans.find((item) => item.id === boundPlanId);
	assert.ok(node, '派生 active 的计划要在树里');
	const treeStep = node.steps.find((step) => step.id === 'develop');
	assert.deepEqual(treeStep.tasks.map((task) => task.id), [boundTaskId], 'tree 的 tasks 走同一份集合');
	assert.equal(treeStep.tasks[0].status, 'running');
	assert.equal(treeStep.status, 'running');

	// 「计划与任务对不上」：同一份集合下不该再报「标了 running 但没有绑定任务」。
	assert.deepEqual(await reconcile.planDivergence(plan), [], '对不上清单为空');
});

await ok('hub_plan read 自洽：不再同时说 running 与「没有绑定任务」', async () => {
	const text = await readText(boundPlanId);
	assert.match(text, /记录 running \/ 派生 running/, text);
	assert.match(text, /进度：active（done 0 \/ 跑 1/, text);
	assert.match(text, new RegExp(`task=${boundTaskId}`), '步骤行要带出真实绑定的任务');
	assert.doesNotMatch(text, /计划与任务对不上/, text);
	assert.doesNotMatch(text, /没有绑定任务/, text);
	// 同一份投影不会再自相矛盾（pending 与 running 同时出现）。
	assert.doesNotMatch(text, /记录 pending \/ 派生 running/, text);
});

await ok('hub_plan read：没人写过计划时，过期的记录值要标成过期（不冒充 pending）', async () => {
	// 真实现场：spawn 只写任务，计划之后再也没被写过 → 盘上记录值停在 pending。
	const plan = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '建完计划就派活，没再动过计划',
		delivery: 'shared',
		steps: [{ id: 'develop', title: '开发', kind: 'develop' }],
	});
	const task = await newTask(plan.id, 'develop', '跑起来');
	await taskStore.transition(task.id, 'running');
	const text = await readText(plan.id);
	assert.match(text, /记录 pending \/ 派生 running（记录值过期，以派生为准）/, text);
	assert.match(text, /进度：active（done 0 \/ 跑 1/, text);
	assert.doesNotMatch(text, /计划与任务对不上/, text);
	assert.doesNotMatch(text, /没有绑定任务/, text);
});

await ok('任务做完 + 判 accepted：步骤 done、计数 done 1、对不上清单仍为空', async () => {
	await taskStore.transition(boundTaskId, 'done');
	const plan = await planStore.getPlan(boundPlanId);
	// 任务 done 但没人下判断 → awaiting_accept（事实比判断强，不会自己变 done）。
	let progress = await planStore.planStepProgress(plan);
	assert.equal(progress.get('develop').phase, 'settled');
	assert.equal(progress.get('develop').counts.done, 1, 'done 1');
	const judged = await updatePlan(boundPlanId, {
		step: 'develop',
		acceptance: 'accepted',
		evidence: ['commit abc1234'],
	});
	assert.equal(judged.steps.find((step) => step.id === 'develop').status, 'done');
	progress = await planStore.planStepProgress(judged);
	assert.deepEqual(
		progress.get('develop').tasks.map((row) => [row.id, row.outcomeClass]),
		[[boundTaskId, 'settled']],
	);
	assert.deepEqual(await reconcile.planDivergence(judged), [], 'done + accepted → 没有出入');
});

/* ② 显式 taskIds 以它为准：任务侧扫描不许「塞进」别的任务，也不许重复计数 */
await ok('显式 taskIds 优先：任务侧扫描不会把别的任务塞进这一步', async () => {
	const plan = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '显式绑定的步骤以 taskIds 为准',
		delivery: 'shared',
		steps: [{ id: 'develop', title: '开发', kind: 'develop' }],
	});
	const explicit = await newTask(plan.id, 'develop', '显式绑进来');
	const alsoSaysDevelop = await newTask(plan.id, 'develop', '任务侧也说在 develop');
	await taskStore.transition(explicit.id, 'running');
	await taskStore.transition(alsoSaysDevelop.id, 'running');
	await updatePlan(plan.id, { step: 'develop', taskId: explicit.id });

	const stored = await planStore.getPlan(plan.id);
	const step = stored.steps.find((item) => item.id === 'develop');
	assert.deepEqual(step.taskIds, [explicit.id], '显式写入的 taskIds');
	const index = derive.taskSideIndex(stored, await allTasks());
	assert.deepEqual(derive.stepTaskIds(step, index), [explicit.id], '显式非空就以它为准');
	const progress = await planStore.planStepProgress(stored);
	assert.deepEqual(progress.get('develop').tasks.map((row) => row.id), [explicit.id], '不混进扫描到的任务');
	assert.equal(progress.get('develop').counts.running, 1, '不重复计数');
	const statuses = await planStore.planTaskStatuses(stored);
	assert.deepEqual([...statuses.keys()], [explicit.id], '派生输入只含显式绑定的任务');
});

/* ③ 单步计划 + 事后写进 taskIds：显式与扫描是同一个任务时只算一次
   （P0b 前这里用的是 adhoc 计划；adhoc 退役后同一条口径换普通单步计划验，断言不变） */
await ok('单步计划：taskIds 事后写入 → 只算一次', async () => {
	const adhoc = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '琐碎任务',
		delivery: 'shared',
		steps: [{ id: 'task', title: '开发（派活）', kind: 'develop' }],
	});
	const task = await newTask(adhoc.id, 'task', '跑个报表');
	await taskStore.transition(task.id, 'running');
	await taskStore.transition(task.id, 'done');
	// spawn 的第二笔写：任务 id 出来后绑进 taskIds。
	await updatePlan(adhoc.id, { step: 'task', taskId: task.id });

	const stored = await planStore.getPlan(adhoc.id);
	assert.equal(stored.adhoc, false, '新计划不再带 adhoc 标记（退役）');
	assert.deepEqual(stored.steps[0].taskIds, [task.id]);
	const progress = await planStore.planStepProgress(stored);
	assert.equal(progress.get('task').counts.done, 1, '显式 + 扫描是同一任务，只算一次');
	assert.equal(progress.get('task').tasks.length, 1);
	assert.equal((await planStore.planTaskStatuses(stored)).size, 1);
	const index = derive.taskSideIndex(stored, await allTasks());
	assert.deepEqual(derive.stepTaskIds(stored.steps[0], index), [task.id]);
	assert.equal(
		derive.planDerivedStatus(stored, await planStore.planTaskStatuses(stored), index).steps.get('task').status,
		'awaiting_accept',
		'干活干完了、还没下判断',
	);
	// adhoc 计划仍能正常关（既有前置不变）——这里只验投影，不重复 check-hub-adhoc 的断言。
	// `awaiting_accept` vs 实际 `done` 是既有出入（判断还没下），与 taskIds 有没有写过无关：照旧报一条。
	assert.deepEqual(await reconcile.planDivergence(stored), ['task：计划说 awaiting_accept，任务 ' + task.id + ' 实际是 done']);
});

/* ④ 已关闭计划：只读，投影照常可读（含 close.derivedAtClose） */
await ok('已关闭计划：只读，投影照常可读（taskIds 仍空也按任务侧扫描）', async () => {
	const plan = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '关掉之后还能读投影',
		delivery: 'shared',
		steps: [{ id: 'develop', title: '开发', kind: 'develop' }],
	});
	const task = await newTask(plan.id, 'develop', '干完就关');
	await taskStore.transition(task.id, 'running');
	await taskStore.transition(task.id, 'done');
	await updatePlan(plan.id, { step: 'develop', acceptance: 'accepted', evidence: ['commit abc1234'] });
	const closed = await closePlan(plan.id, {
		outcome: 'done',
		reason: '干完了并验收',
		by: 'main',
		actorSessionId: 'web-main',
	});
	assert.equal(closed.close.outcome, 'done');
	assert.deepEqual(closed.steps[0].taskIds, [], '关计划不改写 taskIds（只读）');
	// close.derivedAtClose 来自进度层投影：同一份任务集合，done 1。
	assert.equal(closed.close.derivedAtClose.counts.done, 1, 'derivedAtClose 也走这份集合');
	assert.equal(closed.close.derivedAtClose.phase, 'settled');

	// 关闭后投影照常可读。
	const progress = await planStore.planStepProgress(closed);
	assert.equal(progress.get('develop').counts.done, 1);
	const view = planStore.planView(closed, await planStore.planTaskLookup([closed]));
	assert.equal(view.closed, true);
	assert.equal(view.steps[0].progress.counts.done, 1);
	const tree = await planTree.readPlanTree({ includeDone: true });
	const node = tree.plans.find((item) => item.id === plan.id);
	assert.ok(node, 'includeDone 时关闭的计划在树里');
	assert.equal(node.closed, true);
	assert.deepEqual(node.steps[0].tasks.map((item) => item.id), [task.id]);

	// 只读：写入仍然被拒。
	await rejectionCode(() => updatePlan(plan.id, { step: 'develop', note: '改' }), 'E_PLAN_CLOSED');
});

rmSync(sandbox, { recursive: true, force: true });
console.log(`\n${passed} 项通过，${failures.length} 项失败`);
if (failures.length) {
	console.error('失败项：', failures.join(' | '));
}

await reportGate({
	name: 'check-hub-plan-projection',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
});
