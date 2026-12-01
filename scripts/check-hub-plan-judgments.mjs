#!/usr/bin/env node
/**
 * 回归检查：判断层 append-only（judgments[]）+ 第三态 waived。
 *
 *   node scripts/check-hub-plan-judgments.mjs
 *
 * 守住的边界：
 *  - 判断只能追加（accepted → rejected → accepted 是 3 条记录，当前值 = 最后一条）；
 *    撤回判断 = 追加一条新判断，不是覆盖；
 *  - `acceptance` 只是最后一条判断的投影（唯一写入口 `appendJudgment`），
 *    对外输出（read / close 前置 / 判断摘要）统一走 `effectiveAcceptance`；
 *  - `waived`（决定不做）必须带 reason，否则 E_PLAN_WAIVED_REASON；
 *  - `waived` 是判断、`skipped` 是生效状态：该步没有活任务时派生 skipped，
 *    计划因此能派生成 done 并可 close（修前 waived 会永远卡在 active）；
 *  - 老计划（只有 acceptance、没有 judgments）读时归一补一条 `by: 'migrated'`，不改盘；
 *  - 判断不碰事实层：`task.history` 一字不动。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-judgments-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
mkdirSync(plansDir, { recursive: true });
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

const planTool = () =>
	createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' }).find(
		(item) => item.name === 'hub_plan',
	);
const readText = async (planId) => (await planTool().execute('x', { op: 'read', plan: planId })).content[0].text;
const stepOf = async (planId, stepId) => {
	const plan = await planStore.getPlan(planId);
	return plan.steps.find((step) => step.id === stepId);
};
const valuesOf = (step) => (step.judgments ?? []).map((entry) => entry.value);

/* ① 连续三次判断：日志 3 条，当前值 = 最后一条 */
let judgePlanId = null;
await ok('① 连续三次判断（accepted → rejected → accepted）：judgments 3 条，effectiveAcceptance = 最后一条', async () => {
	const plan = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '判断层 append-only：反复判也要留痕',
		delivery: 'shared',
		steps: [
			{ id: 'develop', title: '开发', kind: 'develop' },
			{ id: 'accept', title: '验收', kind: 'accept' },
		],
	});
	judgePlanId = plan.id;
	assert.deepEqual(plan.steps.find((step) => step.id === 'develop').judgments, [], '新计划没有判断记录');

	await updatePlan(plan.id, { step: 'develop', acceptance: 'accepted', evidence: ['commit abc1234'] });
	await updatePlan(plan.id, { step: 'develop', acceptance: 'rejected', reason: '测试没跑' });
	const judged = await updatePlan(plan.id, {
		step: 'develop',
		acceptance: 'accepted',
		evidence: ['commit abc1234', 'node scripts/check-hub-plan-judgments.mjs'],
	});

	const develop = judged.steps.find((step) => step.id === 'develop');
	assert.deepEqual(valuesOf(develop), ['accepted', 'rejected', 'accepted'], '三次判断按时间顺序追加');
	const effective = planStore.effectiveAcceptance(judged, 'develop');
	assert.equal(effective.state, 'accepted', '当前值 = 最后一条判断');
	assert.equal(effective.count, 3, '一共判过 3 次');
	assert.equal(effective.last.value, 'accepted');
	assert.equal(develop.acceptance.state, 'accepted', 'acceptance 是最后一条判断的投影');

	// 对外输出：判断摘要能看出「判过几次」，不只有最后值。
	const text = await readText(plan.id);
	assert.match(
		text,
		/判断：accepted（by main · 3 条记录 · 最后一条 \d{4}-\d{2}-\d{2}T\d{2}:\d{2}/,
		`read 的判断摘要要带记录条数与最后时间：\n${text}`,
	);
});

/* ② waived 不给 reason → E_PLAN_WAIVED_REASON */
await ok('② waived 不给 reason → E_PLAN_WAIVED_REASON（且不写入判断）', async () => {
	const before = await stepOf(judgePlanId, 'accept');
	const error = await rejectionCode(
		() => updatePlan(judgePlanId, { step: 'accept', acceptance: 'waived' }),
		'E_PLAN_WAIVED_REASON',
	);
	assert.match(String(error.message), /waived 必须说明为什么不做/, `报文要说清原因必填：${error.message}`);
	const after = await stepOf(judgePlanId, 'accept');
	assert.equal((after.judgments ?? []).length, (before.judgments ?? []).length, '被拒的写入不能落判断');
});

/* ③ waived 给 reason → 该步生效状态 skipped，计划可 close */
await ok('③ waived + reason → 该步生效状态 skipped，计划可以 close', async () => {
	const waived = await updatePlan(judgePlanId, {
		step: 'accept',
		acceptance: 'waived',
		reason: '这次只出代码，不做人工验收',
	});
	const acceptStep = waived.steps.find((step) => step.id === 'accept');
	assert.deepEqual(valuesOf(acceptStep), ['waived'], 'waived 也是一条判断');
	assert.equal(acceptStep.acceptance.state, 'waived');
	assert.equal(acceptStep.status, 'skipped', 'waived 是判断，skipped 是生效状态');

	// 派生口径（纯函数）也要一致。
	const facts = await planStore.planTaskFacts(waived);
	assert.equal(derive.deriveStepStatus(acceptStep, facts.statuses, facts.stepIds), 'skipped');

	const derived = derive.planDerivedStatus(waived, facts.statuses, facts.stepIds);
	assert.equal(derived.status, 'done', 'develop accepted + accept waived → 计划 done');
	assert.equal(derive.planNeedsClose([...derived.steps.values()].map((item) => item.status)), true);

	const closed = await closePlan(judgePlanId, {
		outcome: 'done',
		reason: '代码已交付，人工验收决定不做',
		by: 'main',
		actorSessionId: 'web-main',
	});
	assert.equal(closed.close.outcome, 'done', 'waived 算终态判断，不再卡 E_PLAN_ACCEPTANCE');
});

/* ④ 老计划读时归一：补一条 by=migrated */
await ok('④ 老计划（只有 acceptance）读时补一条 by=migrated，effectiveAcceptance 与原来一致', async () => {
	const id = 'p-legacy-0001';
	const at = 1700000100000;
	writeFileSync(
		join(plansDir, `${id}.json`),
		`${JSON.stringify(
			{
				v: 1,
				id,
				parentSessionId: 'web-main',
				goal: '老计划：P3 之前只有 acceptance 对象',
				delivery: 'shared',
				status: 'active',
				steps: [
					{
						id: 'develop',
						title: '开发',
						kind: 'develop',
						owner: 'worker',
						status: 'done',
						dependsOn: [],
						criteria: [],
						acceptance: { state: 'accepted', by: 'main', at: 1699990000000, basedOnT: 0, evidence: ['commit old'] },
						evidence: ['commit old'],
						verify: '',
						note: '',
					},
				],
				createdAt: 1699990000000,
				updatedAt: at,
				close: null,
				rev: 2,
			},
			null,
			2,
		)}\n`,
		'utf8',
	);
	await planStore.loadPlans();
	const legacy = await planStore.getPlan(id);
	const step = legacy.steps.find((item) => item.id === 'develop');
	assert.equal(step.judgments.length, 1, '读时补一条判断，不改盘');
	assert.equal(step.judgments[0].by, 'migrated', '补的是 by=migrated');
	assert.equal(step.judgments[0].value, 'accepted');
	assert.equal(step.judgments[0].at, at, 'at 用计划 updatedAt');
	assert.equal(planStore.effectiveAcceptance(legacy, 'develop').state, 'accepted', '与原来的 acceptance 一致');

	// 下次写入自然落新形态（不再只有 acceptance）。
	await updatePlan(id, { step: 'develop', note: '写一笔触发落盘' });
	const reloaded = JSON.parse(
		await (await import('node:fs/promises')).readFile(join(plansDir, `${id}.json`), 'utf8'),
	);
	assert.equal(reloaded.steps[0].judgments.length, 1, '新形态落盘带 judgments');
});

/* ⑤ 全 waived → derivePlanStatus = done */
await ok('⑤ 全 waived 的步骤派生进 derivePlanStatus → 计划 done', async () => {
	const plan = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '整件事决定不做',
		delivery: 'shared',
		steps: [
			{ id: 'develop', title: '开发', kind: 'develop' },
			{ id: 'cleanup', title: '清理', kind: 'cleanup' },
		],
	});
	for (const stepId of ['develop', 'cleanup']) {
		await updatePlan(plan.id, {
			step: stepId,
			acceptance: 'waived',
			reason: '需求取消，两步都不做',
		});
	}
	const stored = await planStore.getPlan(plan.id);
	const facts = await planStore.planTaskFacts(stored);
	const statuses = [...derive.planDerivedStatus(stored, facts.statuses, facts.stepIds).steps.values()].map(
		(item) => item.status,
	);
	assert.deepEqual(statuses, ['skipped', 'skipped']);
	assert.equal(derive.derivePlanStatus(statuses), 'done', '全 skipped → 计划 done');
	assert.equal(derive.planNeedsClose(statuses), true);
});

/* ⑥ 判断不改变事实层：task.history 一字不动 */
let factPlanId = null;
let factTaskId = null;
await ok('⑥ 判断不改变事实层：task.history 一字不动（反向断言）', async () => {
	const plan = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '判断只写判断层，不碰任务事实',
		delivery: 'shared',
		steps: [{ id: 'develop', title: '开发', kind: 'develop' }],
	});
	factPlanId = plan.id;
	const task = await taskStore.createTask({
		goal: '干活',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId: plan.id,
		stepId: 'develop',
	});
	factTaskId = task.id;
	await taskStore.transition(task.id, 'running');
	const before = JSON.stringify((await taskStore.getTask(task.id)).history);

	await updatePlan(plan.id, { step: 'develop', acceptance: 'rejected', reason: '测试没跑' });
	await updatePlan(plan.id, {
		step: 'develop',
		acceptance: 'accepted',
		evidence: ['node scripts/check-hub-plan-judgments.mjs'],
	});

	const afterTask = await taskStore.getTask(task.id);
	assert.equal(JSON.stringify(afterTask.history), before, '判断不能写任务 history');
	assert.equal(afterTask.status, 'running', '判断也不能改任务状态');
});

/* ⑦ 撤回判断是追加不是覆盖 */
await ok('⑦ 撤回判断是追加不是覆盖（rejected → accepted：2 条，第一条仍是 rejected）', async () => {
	const step = await stepOf(factPlanId, 'develop');
	assert.equal(step.judgments.length, 2, '两次判断 = 两条记录');
	assert.deepEqual(
		step.judgments.map((entry) => entry.value),
		['rejected', 'accepted'],
	);
	assert.equal(step.judgments[0].value, 'rejected', '第一条保持原判，不被覆盖');
	assert.equal(planStore.effectiveAcceptance(await planStore.getPlan(factPlanId), 'develop').state, 'accepted');
});

rmSync(sandbox, { recursive: true, force: true });
console.log(`\n${passed} 项通过，${failures.length} 项失败`);
if (failures.length) {
	console.error('失败项：', failures.join(' | '));
}

await reportGate({
	name: 'check-hub-plan-judgments',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
});
