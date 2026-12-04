#!/usr/bin/env node
/**
 * 回归检查：子计划的**所有权** + adhoc **不可增长** + 父计划收件箱汇总。
 *
 *   node scripts/check-hub-plan-ownership.mjs
 *
 * 守住的边界：
 *  - 班次（`createdBy.taskId` 有值）只能在自己正在执行的 plan/step 下建子计划，否则 `E_PLAN_FORBIDDEN`；
 *    主脑 / 人（`taskId` 为空）不受限：能建顶层，也能给任意未关闭的父计划挂子计划；
 *  - 加 step 是结构增长：**退役前的 adhoc 计划**（只读兼容）一律 `E_PLAN_ADHOC_LOCKED`
 *    （关闭 / 判断 / 证据仍可写）；P0b 起不再产生新的 adhoc 计划；
 *  - 深度超限 `E_PLAN_DEPTH`、扇出超限 `E_PLAN_FANOUT`、父计划已关闭 `E_PLAN_CLOSED`；
 *  - 子计划没终态时关父计划 `E_PLAN_OPEN_CHILDREN`；
 *  - 子计划建好后父计划主脑会话收到一条 `system` 收件箱汇总（不是决策卡）。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-ownership-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
const tasksDir = join(hubDir, 'tasks');
const inboxDir = join(hubDir, 'inbox');
mkdirSync(plansDir, { recursive: true });
mkdirSync(tasksDir, { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;
process.env.PI_HUB_PLAN_MAX_DEPTH = '2';
process.env.PI_HUB_PLAN_MAX_FANOUT = '2';

const planStore = await import(join(root, 'server/hub/plan-store.ts'));

/**
 * K19：`updatePlan` / `closePlan` 的 `rev` 必传——夹具跟工具调用方一样，写之前先「read」拿最新 rev。
 * 想显式测旧 / 错版本时在 input 里自带 `rev`（显式值优先）。
 */
const revOf = async (id) => (await planStore.getPlan(id)).rev;
const updatePlan = async (id, input) => planStore.updatePlan(id, { rev: await revOf(id), ...input });
const closePlan = async (id, input) => planStore.closePlan(id, { rev: await revOf(id), ...input });

const taskStore = await import(join(root, 'server/hub/task-store.ts'));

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

const makeParent = (goal) => planStore.createPlan({ parentSessionId: 'web-main', goal, delivery: 'git' });

/** 绑定到某个计划步骤的任务：所有权检查靠它反查 planId / stepId。 */
const bindTask = (planId, stepId = 'develop') =>
	taskStore.createTask({
		goal: `执行 ${stepId}`,
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId,
		stepId,
	});

/** 把每一步都判 accepted（develop / merge 要证据，统一带上）。 */
async function acceptAll(planId) {
	const plan = await planStore.getPlan(planId);
	for (const step of plan.steps) {
		await updatePlan(planId, { step: step.id, acceptance: 'accepted', evidence: [`核对过 ${step.id}`] });
	}
}

const childInput = (parent, stepId, createdBy, goal = '子计划') => ({
	parentSessionId: createdBy?.sessionId ?? 'web-main',
	goal,
	delivery: 'shared',
	parentPlanId: parent.id,
	parentStepId: stepId,
	...(createdBy ? { createdBy } : {}),
});

await ok('worker 在自己所在的步骤下建子计划：成功，parentPlanId / parentStepId 正确', async () => {
	const parent = await makeParent('父计划：自己步骤下开子计划');
	const task = await bindTask(parent.id, 'develop');
	const child = await planStore.createPlan(
		childInput(parent, 'develop', { sessionId: 's-worker', taskId: task.id, agent: 'agent-dev' }),
	);
	assert.equal(child.parentPlanId, parent.id, '子计划要挂在父计划上');
	assert.equal(child.parentStepId, 'develop', '子计划要挂在任务所在的步骤下');
	assert.equal(child.rootPlanId, parent.id, 'root 用父计划的 root');
	assert.deepEqual(child.createdBy, { sessionId: 's-worker', taskId: task.id, agent: 'agent-dev' });
});

await ok('worker 拿别的 step / 别的计划建子计划：E_PLAN_FORBIDDEN', async () => {
	const parent = await makeParent('父计划：禁止越权');
	const other = await makeParent('另一个父计划');
	const task = await bindTask(parent.id, 'develop');
	const byWorker = { sessionId: 's-worker', taskId: task.id, agent: 'agent-dev' };

	const wrongStep = await rejectionCode(
		() => planStore.createPlan(childInput(parent, 'merge', byWorker)),
		'E_PLAN_FORBIDDEN',
	);
	assert.match(wrongStep.message, new RegExp(`plan=${parent.id} step=develop`), wrongStep.message);
	assert.match(wrongStep.message, /收到的是 plan=\S+ step=merge/, wrongStep.message);

	const wrongPlan = await rejectionCode(
		() => planStore.createPlan(childInput(other, 'develop', byWorker)),
		'E_PLAN_FORBIDDEN',
	);
	assert.match(wrongPlan.message, new RegExp(`plan=${parent.id} step=develop`), wrongPlan.message);

	// 顶层计划也不给班次建：它没有「自己所在的步骤」可以挂。
	const topLevel = await rejectionCode(
		() =>
			planStore.createPlan({
				parentSessionId: 's-worker',
				goal: '班次自己开顶层计划',
				delivery: 'shared',
				createdBy: byWorker,
			}),
		'E_PLAN_FORBIDDEN',
	);
	assert.match(topLevel.message, /只能在自己所在的步骤下开子计划/, topLevel.message);
});

await ok('主脑（createdBy.taskId 为空）建子计划 / 顶层计划都不受限', async () => {
	const parent = await makeParent('父计划：主脑挂子计划');
	const byMain = { sessionId: 'web-main', taskId: null, agent: 'main' };
	const child = await planStore.createPlan(childInput(parent, 'develop', byMain, '主脑拆出来的子计划'));
	assert.equal(child.parentPlanId, parent.id);
	assert.equal(child.parentStepId, 'develop');
	assert.equal(child.createdBy?.taskId, null);

	// 不给 createdBy 时默认记 parentSessionId（taskId 也是空），同样能建顶层。
	const top = await planStore.createPlan({ parentSessionId: 'web-main', goal: '主脑的顶层计划', delivery: 'shared' });
	assert.equal(top.parentPlanId, null);
	assert.equal(top.createdBy?.taskId, null);
});

await ok('老 adhoc 计划不再有专门通道：盘上带 adhoc 标记 = 旧格式，不加载（迁移脚本丢弃标记）', async () => {
	// adhoc 已退役，且新模型**没有**「读旧字段猜行为」的兼容层：带 adhoc 的结构由迁移脚本转换。
	const legacy = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '临时补的归属',
		delivery: 'shared',
		steps: [{ id: 'task', title: '开发（ad-hoc 派活）', kind: 'develop', owner: 'worker' }],
	});
	const path = join(plansDir, legacy.id, 'plan.json');
	const raw = JSON.parse(readFileSync(path, 'utf8'));
	writeFileSync(path, `${JSON.stringify({ ...raw, adhoc: true, adhocReason: 'hub_spawn 没给 planId，服务补的归属' }, null, 2)}\n`, 'utf8');
	await planStore.reloadPlans();
	assert.equal(await planStore.getPlan(legacy.id), undefined, '带 adhoc 的旧格式不加载（迁移负责翻译）');
	// 迁移后是一份普通计划：结构可以长（addStep + reason），判断 / 关闭都不受影响。
	execFileSync(process.execPath, [join(root, 'scripts/migrate-hub-plans.mjs'), '--plan', legacy.id, '--yes'], {
		encoding: 'utf8',
		env: { ...process.env, PI_RUNTIME_DIR: sandbox, PI_HUB_DIR: process.env.PI_HUB_DIR },
	});
	await planStore.reloadPlans();
	const migrated = await planStore.getPlan(legacy.id);
	assert.ok(migrated, '迁移后能读');
	assert.equal('adhoc' in migrated, false, 'adhoc 字段不再存在');
	await updatePlan(migrated.id, {
		step: 'task',
		acceptance: 'accepted',
		reason: 'ad-hoc 任务已收口',
		note: '证据：t-xxx done',
	});
	const closed = await closePlan(migrated.id, {
		outcome: 'done',
		reason: 'ad-hoc 任务已收口',
		by: 'main',
		actorSessionId: 'web-main',
	});
	assert.equal(closed.close?.outcome, 'done');

	// 结构增长只有 addStep 一条路（旧的 `steps` 追加通道已删）。
	const normal = await planStore.createPlan({ parentSessionId: 'web-main', goal: '正常计划可以长', delivery: 'shared' });
	const grown = await updatePlan(normal.id, {
		addStep: { title: '补一次核对', kind: 'verify', owner: 'main', dependsOn: ['develop'] },
		reason: '补一次核对',
	});
	assert.equal(grown.steps.length, normal.steps.length + 1);
	assert.equal(grown.steps.at(-1).id, 'verify');
	assert.deepEqual(grown.steps.at(-1).dependsOn, ['develop'], '可以依赖已有步骤');
});

await ok('深度超限 E_PLAN_DEPTH / 扇出超限 E_PLAN_FANOUT / 父计划已关闭 E_PLAN_CLOSED', async () => {
	// 深度：父(0) → 子(1) → 孙(2) 可以，曾孙(3) 拒绝。
	const root = await makeParent('深度：根');
	const child = await planStore.createPlan(childInput(root, 'develop', null, '深度：子'));
	const grandchild = await planStore.createPlan(childInput(child, 'develop', null, '深度：孙'));
	assert.equal(grandchild.context.depth, 2);
	const tooDeep = await rejectionCode(
		() => planStore.createPlan(childInput(grandchild, 'develop', null, '深度：曾孙')),
		'E_PLAN_DEPTH',
	);
	assert.match(tooDeep.message, /计划树太深/, tooDeep.message);

	// 扇出：maxFanout=2，第三个拒绝。
	const wide = await makeParent('扇出：父计划');
	await planStore.createPlan(childInput(wide, 'develop', null, '扇出：1'));
	await planStore.createPlan(childInput(wide, 'develop', null, '扇出：2'));
	await rejectionCode(() => planStore.createPlan(childInput(wide, 'develop', null, '扇出：3')), 'E_PLAN_FANOUT');

	// 父计划关闭后不许再挂子计划。
	const closedParent = await makeParent('已关闭的父计划');
	await acceptAll(closedParent.id);
	await closePlan(closedParent.id, {
		outcome: 'done',
		reason: '父计划已经收口',
		by: 'main',
		actorSessionId: 'web-main',
	});
	const closedReject = await rejectionCode(
		() => planStore.createPlan(childInput(closedParent, 'develop', null, '关闭后再挂')),
		'E_PLAN_CLOSED',
	);
	assert.match(closedReject.message, /不能再挂子计划/, closedReject.message);
});

await ok('父计划有未终态子计划时关父：E_PLAN_OPEN_CHILDREN（关掉子计划后才能关）', async () => {
	const parent = await makeParent('父计划：有开着的子计划');
	const child = await planStore.createPlan(childInput(parent, 'develop', null, '开着的子计划'));
	await acceptAll(parent.id);
	const blocked = await rejectionCode(
		() =>
			closePlan(parent.id, {
				outcome: 'done',
				reason: '父计划想先收口',
				by: 'main',
				actorSessionId: 'web-main',
			}),
		'E_PLAN_OPEN_CHILDREN',
	);
	assert.match(blocked.message, new RegExp(child.id), blocked.message);

	await acceptAll(child.id);
	await closePlan(child.id, {
		outcome: 'done',
		reason: '子计划已经收口',
		by: 'main',
		actorSessionId: 'web-main',
	});
	const closed = await closePlan(parent.id, {
		outcome: 'done',
		reason: '子计划都终态了',
		by: 'main',
		actorSessionId: 'web-main',
	});
	assert.equal(closed.close?.outcome, 'done');
});

await ok('子计划创建后父计划的主脑会话收到一条收件箱汇总（system，非决策卡）', async () => {
	const parent = await makeParent('父计划：收件箱汇总');
	const task = await bindTask(parent.id, 'develop');
	const child = await planStore.createPlan(
		childInput(parent, 'develop', { sessionId: 's-worker', taskId: task.id, agent: 'agent-dev' }, '拆出来的活儿'),
	);
	// 汇总发给**父计划的主脑会话**（web-main），不是建计划的班次会话。
	const lines = readFileSync(join(inboxDir, 'web-main.jsonl'), 'utf8').trim().split('\n');
	const entries = lines.map((line) => JSON.parse(line));
	const hit = entries.find((entry) => entry.id === `msg-plan-child-${child.id}`);
	assert.ok(hit, `收件箱里要有 msg-plan-child-${child.id}`);
	assert.equal(hit.kind, 'system', '汇总不是决策卡（kind=system）');
	assert.match(hit.text, new RegExp(child.id), hit.text);
	assert.match(hit.text, /由 agent-dev 在 develop 下创建/, hit.text);
	assert.match(hit.text, /拆出来的活儿/, hit.text);
	assert.match(hit.text, /父计划还有 0 个子计划/, hit.text);
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败：`);
	for (const name of failures) console.error(' - ' + name);
}

await reportGate({
	name: 'check-hub-plan-ownership',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `\n${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
