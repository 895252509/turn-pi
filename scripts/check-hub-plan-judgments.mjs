#!/usr/bin/env node
/**
 * 回归检查：判断日志（judgments.jsonl）append-only + 第三态 waived。
 *
 *   node scripts/check-hub-plan-judgments.mjs
 *
 * 守住的边界：
 *  - 判断只能追加（accepted → rejected → accepted 是 3 行 JSONL，当前值 = 最后一行）；
 *    撤回判断 = 追加一条新判断，不是覆盖；
 *  - 状态不落盘：`step.acceptance` / `step.status` 都是读时从（结构 + 判断 + 任务事实）算的，
 *    盘上 `plan.json` 里没有 status / acceptance / judgments 字段；
 *  - `waived`（决定不做）必须带 reason，否则 E_PLAN_WAIVED_REASON；
 *  - `waived` 是判断、`skipped` 是生效状态：该步没有活任务时派生 skipped，计划因此能收口；
 *  - evidence 是「这条判断的依据」：单独写 evidence（不带 acceptance）→ E_PLAN_EVIDENCE；
 *  - 旧格式（`plans/<id>.json`）**不读**：吵一声跳过，由迁移脚本负责翻译（不留兼容层）；
 *  - 坏行 / 不认识的判断 → 整份计划不收（不静默丢一行判断）；
 *  - 判断不碰事实层：`task.history` 一字不动。
 */
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const derive = await import(join(root, 'server/hub/plan-derive.ts'));
const { createHubTools } = await import(join(root, 'server/hub-tools.ts'));

/**
 * K19：`updatePlan` / `closePlan` 的 `rev` 必传——夹具跟工具调用方一样，写之前先「read」拿最新 rev。
 * 想显式测旧 / 错版本时在 input 里自带 `rev`（显式值优先）。
 */
const revOf = async (id) => (await planStore.getPlan(id)).rev;
const updatePlan = async (id, input) => planStore.updatePlan(id, { rev: await revOf(id), ...input });
const closePlan = async (id, input) => planStore.closePlan(id, { rev: await revOf(id), ...input });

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
const stepOf = async (planId, stepId) => (await planStore.getPlan(planId)).steps.find((step) => step.id === stepId);
const valuesOf = (step) => step.judgments.map((entry) => entry.value);
/** 盘上判断日志的行数（JSONL：一行一条判断）+ 解析出来的记录。 */
const linesOf = (planId) => {
	let raw = '';
	try {
		raw = readFileSync(join(plansDir, planId, 'judgments.jsonl'), 'utf8');
	} catch {
		return [];
	}
	return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
};
const structureOf = (planId) => JSON.parse(readFileSync(join(plansDir, planId, 'plan.json'), 'utf8'));

/* ① 连续三次判断：日志 3 条，当前值 = 最后一条 */
let judgePlanId = null;
await ok('① 连续三次判断（accepted → rejected → accepted）：3 行判断，acceptance = 最后一条', async () => {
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
	assert.equal(develop.acceptance.state, 'accepted', '当前值 = 最后一条判断');
	assert.equal(develop.acceptance.count, 3, '一共判过 3 次');
	assert.equal(develop.acceptance.last.value, 'accepted');

	// 盘上只有一份账本：judgments.jsonl 逐行追加，plan.json 里没有判断 / 状态字段。
	const lines = linesOf(plan.id);
	assert.equal(lines.length, 3, `judgments.jsonl 应有 3 行，实际 ${lines.length}`);
	assert.deepEqual(
		lines.map((line) => line.value),
		['accepted', 'rejected', 'accepted'],
	);
	assert.deepEqual(
		lines.map((line) => line.rev),
		[2, 3, 4],
		'每条判断带写它时的计划 rev（审计）',
	);
	const structure = structureOf(plan.id);
	assert.equal('status' in structure, false, 'plan.json 不许有 status');
	assert.equal('close' in structure, false, 'plan.json 不许有 close');
	for (const step of structure.steps) {
		for (const field of ['status', 'acceptance', 'judgments', 'taskIds', 'taskId', 'evidence']) {
			assert.equal(field in step, false, `plan.json 的步骤不许有 ${field}`);
		}
	}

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
	const before = linesOf(judgePlanId).length;
	const error = await rejectionCode(
		() => updatePlan(judgePlanId, { step: 'accept', acceptance: 'waived' }),
		'E_PLAN_WAIVED_REASON',
	);
	assert.match(String(error.message), /waived 必须说明为什么不做/, `报文要说清原因必填：${error.message}`);
	assert.equal(linesOf(judgePlanId).length, before, '被拒的写入不能落判断');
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

	// 派生规则（纯函数）也要一致：判断 waived + 没有任务 → skipped。
	assert.equal(derive.deriveStepStatus({}, 'waived', [], new Map()), 'skipped');
	assert.equal(derive.derivePlanStatus(['done', 'skipped']), 'done', 'develop accepted + accept waived → 计划 done');
	assert.equal(derive.planNeedsClose(['done', 'skipped']), true);

	const closed = await closePlan(judgePlanId, {
		outcome: 'done',
		reason: '代码已交付，人工验收决定不做',
		by: 'main',
		actorSessionId: 'web-main',
	});
	assert.equal(closed.close.outcome, 'done', 'waived 算终态判断，不再卡 E_PLAN_ACCEPTANCE');
	assert.equal(closed.close.by, 'main');
});

/* ④ 旧格式不读：吵一声跳过（不留兼容层，翻译交给迁移脚本） */
await ok('④ 旧格式 plans/<id>.json 不被读取（跳过），新代码只认 plans/<id>/plan.json', async () => {
	const id = 'p-legacy-0001';
	writeFileSync(
		join(plansDir, `${id}.json`),
		`${JSON.stringify({
			v: 1,
			id,
			parentSessionId: 'web-main',
			goal: '老计划：P3 之前把状态也写在 steps 里',
			delivery: 'shared',
			status: 'active',
			steps: [{ id: 'develop', title: '开发', kind: 'develop', status: 'done' }],
			createdAt: 1699990000000,
			updatedAt: 1700000100000,
			close: null,
			rev: 2,
		})}\n`,
		'utf8',
	);
	await planStore.reloadPlans();
	assert.equal(await planStore.getPlan(id), undefined, '旧格式计划不加载（迁移脚本负责搬）');
	rmSync(join(plansDir, `${id}.json`), { force: true });
});

/* ⑤ 全 waived → 计划 done */
await ok('⑤ 全 waived 的步骤 → 每步生效 skipped → 计划 done', async () => {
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
		await updatePlan(plan.id, { step: stepId, acceptance: 'waived', reason: '需求取消，两步都不做' });
	}
	const stored = await planStore.getPlan(plan.id);
	assert.deepEqual(
		stored.steps.map((step) => step.status),
		['skipped', 'skipped'],
	);
	assert.equal(stored.status, 'done', '全 skipped → 计划 done');
	assert.equal(stored.needsClose, true, '完成不等于关闭：只提示');
});

/* ⑥ 判断不改变事实层：task.history 一字不动 */
let factPlanId = null;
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
	assert.equal((await stepOf(factPlanId, 'develop')).acceptance.state, 'accepted');
});

/* ⑧ evidence 只能跟判断一起写（它是判断的依据，不是步上的第二份） */
await ok('⑧ 单独写 evidence（不带 acceptance）→ E_PLAN_EVIDENCE', async () => {
	const error = await rejectionCode(
		() => updatePlan(factPlanId, { step: 'develop', evidence: ['commit deadbeef'] }),
		'E_PLAN_EVIDENCE',
	);
	assert.match(String(error.message), /跟判断一起写/, `报文要说出路：${error.message}`);
	const step = await stepOf(factPlanId, 'develop');
	assert.deepEqual(step.acceptance.evidence, ['node scripts/check-hub-plan-judgments.mjs'], '没有落新证据');
});

/* ⑨ 坏行 → 整份计划不收（不静默丢一行判断） */
await ok('⑨ judgments.jsonl 有坏行 → 该计划不加载（不猜、不静默丢）', async () => {
	const plan = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '坏行',
		delivery: 'shared',
		steps: [{ id: 'develop', title: '开发', kind: 'develop' }],
	});
	await updatePlan(plan.id, { step: 'develop', acceptance: 'waived', reason: '不做' });
	appendFileSync(join(plansDir, plan.id, 'judgments.jsonl'), '{"kind":"nonsense"}\n', 'utf8');
	await planStore.reloadPlans();
	assert.equal(await planStore.getPlan(plan.id), undefined, '有坏行的计划整份不收');
	// 修掉坏行后能重新加载（账本本身没被改写）。
	const clean = readFileSync(join(plansDir, plan.id, 'judgments.jsonl'), 'utf8')
		.split('\n')
		.filter((line) => line.trim() && !line.includes('nonsense'))
		.join('\n');
	writeFileSync(join(plansDir, plan.id, 'judgments.jsonl'), `${clean}\n`, 'utf8');
	await planStore.reloadPlans();
	assert.equal((await planStore.getPlan(plan.id))?.steps[0].status, 'skipped', '修好后照常读');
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
