#!/usr/bin/env node
/**
 * 回归检查：P2 —— 计划结构可变（`addStep` / `dropStep`）+ 结构日志（`structureLog`）。
 *
 *   node scripts/check-hub-plan-structure.mjs
 *
 * 守住的边界：
 *  - `hub_plan update addStep=...` 是一个真实的工具入口：加成功了 `read` 里能看到新步，
 *    并且计划上追加一条 append-only 的 `structureLog`（`reason` 必填）；
 *  - id 省略时按 kind 自动生成（`<kind>` / `<kind>-2` …），规则可预测，报文里告知新 id；
 *  - **加步到「各步都 done/skipped」的计划 = 重新打开范围**：派生值从 `done` 回到 `active`，
 *    `[待关闭]` 消失，新步立即带验收义务（没判断就 close 不了 → `E_PLAN_ACCEPTANCE`）；
 *  - 加步**不改动**已有步的 `judgments`（反向断言：条数与内容一字不动）；
 *  - 结构变更都受 rev 乐观锁保护（`E_PLAN_STALE`）；
 *  - `dropStep` 是**软删**：步上写 `removed`，`judgments` 一条不少，`read` 显示「已移除（理由…）」；
 *    已移除的步不参与 close 的「每步都有终态判断」检查，也不参与派生；
 *  - 删有活任务的步 → `E_PLAN_STEP_BUSY`；删已 `done`（派生值）的步 → `E_PLAN_STEP_DONE`；
 *    `dependsOn` 指向不存在的步 / 缺 `reason` → `E_PLAN_STRUCTURE`。
 *
 * 全程在 mkdtemp 沙箱里：计划 / 任务 / worktrees 注册表都是假的，绝不碰真 runtime。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-structure-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
const tasksDir = join(hubDir, 'tasks');
mkdirSync(plansDir, { recursive: true });
mkdirSync(tasksDir, { recursive: true });
mkdirSync(join(sandbox, 'sessions'), { recursive: true });

// 路径常量都是模块级的：全部在 import 之前定好（close 会读 worktrees / workspaces 注册表）。
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;
process.env.PI_WORKTREES_FILE = join(sandbox, 'worktrees.json');
process.env.PI_WORKSPACES_FILE = join(sandbox, 'workspaces.json');
process.env.PI_WORKTREE_ROOT = join(sandbox, 'worktrees');
process.env.PI_SESSION_DIR = join(sandbox, 'sessions');
process.env.PI_WORKSPACE = join(sandbox, 'ws');
process.env.PI_WORKSPACE_DISCOVER = 'none';
process.env.PI_HUB_MAX_LIVE = '9';
process.env.PI_HUB_MAX_CHILDREN = '9';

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
const derivedOf = async (planId) => {
	const plan = await planStore.getPlan(planId);
	const facts = await planStore.planTaskFacts(plan);
	return derive.planDerivedStatus(plan, facts.statuses, facts.stepIds);
};
const derivedPlanStatus = async (planId) => (await derivedOf(planId)).status;

/** 建一个两步的 shared 计划（develop + accept），两步都可以只靠判断收口。 */
async function createTwoStepPlan(goal) {
	return planStore.createPlan({
		parentSessionId: 'web-main',
		goal,
		delivery: 'shared',
		steps: [
			{ id: 'develop', title: '开发', kind: 'develop' },
			{ id: 'accept', title: '验收', kind: 'accept' },
		],
	});
}

/* ① addStep 经工具生效：read 里有新步 + structureLog 一条 */
let addPlanId = null;
await ok('① addStep 成功后 read 里有新步，structureLog 记一条（op/step/reason/by）', async () => {
	const plan = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '事后加一步：并行 develop 合一个计划',
		delivery: 'shared',
		steps: [{ id: 'develop', title: '开发', kind: 'develop' }],
	});
	addPlanId = plan.id;
	const result = await planTool().execute('x', {
		op: 'update',
		plan: plan.id,
		// K19：update 必须带 rev（先 read 拿最新 rev；工具层不再有「不带就跳过校验」）。
		rev: (await planStore.getPlan(plan.id)).rev,
		addStep: {
			kind: 'verify',
			title: '复核 K13/K14',
			dependsOn: ['develop'],
			acceptance: ['两条 issue 都复核过'],
		},
		reason: '并行 develop：K13/K14 合一个计划',
	});
	const text = result.content[0].text;
	assert.match(text, /结构变更：\+ verify/, `工具报文要告知新 id：\n${text}`);

	const stored = await planStore.getPlan(plan.id);
	const added = stored.steps.find((step) => step.id === 'verify');
	assert.ok(added, `计划里要有新步 verify：${stored.steps.map((step) => step.id).join(',')}`);
	assert.deepEqual(added.dependsOn, ['develop'], 'dependsOn 指向已存在的步');
	assert.deepEqual(added.criteria, ['两条 issue 都复核过'], 'acceptance 落成判据列表');
	assert.equal(stored.structureLog.length, 1, '结构日志一条');
	const entry = stored.structureLog[0];
	assert.equal(entry.op, 'add');
	assert.equal(entry.step, 'verify');
	assert.equal(entry.by, 'main');
	assert.equal(entry.reason, '并行 develop：K13/K14 合一个计划');
	assert.ok(entry.at > 0 && entry.rev >= 2, '结构日志带时间与写入后的 rev');

	const read = await readText(plan.id);
	assert.match(
		read,
		/结构变更：\d{4}-\d{2}-\d{2} \+ verify（并行 develop：K13\/K14 合一个计划）/,
		`read 里要看得见结构日志：\n${read}`,
	);
});

/* ② id 自动生成：连加两次同 kind，第二次得 -2 */
await ok('② addStep 省略 id：第一次 <kind>，第二次 <kind>-2（不冲突、不覆盖）', async () => {
	const plan = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '自动生成步骤 id',
		delivery: 'shared',
		steps: [{ id: 'accept', title: '验收', kind: 'accept' }],
	});
	const first = await updatePlan(plan.id, {
		addStep: { kind: 'develop', title: '开发 A' },
		reason: '拆成两个并行开发',
	});
	assert.ok(first.steps.some((step) => step.id === 'develop'), '第一次取 kind 本身');
	const second = await updatePlan(plan.id, {
		addStep: { kind: 'develop', title: '开发 B' },
		reason: '第二个并行开发',
	});
	assert.ok(second.steps.some((step) => step.id === 'develop-2'), '第二次取 develop-2');
	assert.equal(second.steps.filter((step) => step.kind === 'develop').length, 2, '两个开发步都在');
	assert.deepEqual(
		second.structureLog.map((entry) => entry.step),
		['develop', 'develop-2'],
		'结构日志按顺序记两个新 id',
	);
});

/* ③ 核心：加步到全 done 的计划 → 派生从 done 变 active，[待关闭] 消失，已有 judgments 不动 */
let reopenPlanId = null;
await ok('③ addStep 到全 done 计划 → 派生 done 回到 active（核心）+ 已有步 judgments 一字不动', async () => {
	const plan = await createTwoStepPlan('各步都 done 的计划被重新打开');
	reopenPlanId = plan.id;
	await updatePlan(plan.id, { step: 'develop', acceptance: 'accepted', evidence: ['commit abc1234'] });
	await updatePlan(plan.id, { step: 'accept', acceptance: 'accepted', note: '代码与证据都核过' });
	assert.equal(await derivedPlanStatus(plan.id), 'done', '两步都判过 → 派生 done');
	assert.match(await readText(plan.id), /\[待关闭\]/, '所有步完成但没关闭 → [待关闭]');

	const before = JSON.stringify((await stepOf(plan.id, 'develop')).judgments);
	await updatePlan(plan.id, {
		addStep: { kind: 'verify', title: '补充复核' },
		reason: '验收后又发现一个要复核的点：范围重新打开',
	});
	const after = await derivedOf(plan.id);
	assert.equal(after.status, 'active', '加步 = 重新打开范围：派生从 done 回到 active');
	assert.equal(
		derive.planNeedsClose([...after.steps.values()].map((item) => item.status)),
		false,
		'[待关闭] 提示消失（不再是「全部完成」）',
	);
	const read = await readText(plan.id);
	assert.doesNotMatch(read, /\[待关闭\]/, `加步之后不该再显示 [待关闭]：\n${read}`);
	// 反向断言：加步不改动已有步的判断日志。
	assert.equal(
		JSON.stringify((await stepOf(plan.id, 'develop')).judgments),
		before,
		'加步不能碰已有步的 judgments（条数与内容都不变）',
	);
});

/* ④ 新加的步立即带验收义务：close → E_PLAN_ACCEPTANCE */
await ok('④ addStep 后 close → E_PLAN_ACCEPTANCE（新步没有终态判断，close 不了）', async () => {
	const error = await rejectionCode(
		() =>
			closePlan(reopenPlanId, {
				outcome: 'done',
				reason: '以为都做完了',
				by: 'main',
				actorSessionId: 'web-main',
			}),
		'E_PLAN_ACCEPTANCE',
	);
	assert.match(String(error.message), /verify/, `报文要列出新加的步：${error.message}`);
});

/* ⑤ dependsOn 指向不存在的步 / dropStep 不存在的步 → 拒绝 */
await ok('⑤ addStep 的 dependsOn 指向不存在的步 → E_PLAN_STRUCTURE；dropStep 不存在的步 → E_PLAN_STEP_NOT_FOUND', async () => {
	const error = await rejectionCode(
		() =>
			updatePlan(addPlanId, {
				addStep: { kind: 'develop', title: '依赖一个还没建的步', dependsOn: ['merge'] },
				reason: '想接在 merge 后面',
			}),
		'E_PLAN_STRUCTURE',
	);
	assert.match(String(error.message), /merge/, `报文要指出缺哪个依赖：${error.message}`);
	await rejectionCode(
		() => updatePlan(addPlanId, { dropStep: 'nope', reason: '清理' }),
		'E_PLAN_STEP_NOT_FOUND',
	);
});

/* ⑥ 结构变更都要 reason */
await ok('⑥ addStep / dropStep 无 reason → 报错（reason 写进结构日志，必填）', async () => {
	const plan = await createTwoStepPlan('结构变更必须写理由');
	await rejectionCode(
		() => updatePlan(plan.id, { addStep: { kind: 'verify', title: '没理由' } }),
		'E_PLAN_STRUCTURE',
	);
	await rejectionCode(() => updatePlan(plan.id, { dropStep: 'accept' }), 'E_PLAN_STRUCTURE');
	const stored = await planStore.getPlan(plan.id);
	assert.equal(stored.structureLog.length, 0, '被拒的写入不落结构日志');
	assert.equal(stored.steps.length, 2, '被拒的写入不改结构');
});

/* ⑦ 有活任务的步不能删：E_PLAN_STEP_BUSY */
await ok('⑦ dropStep 一个有 running 任务的步 → E_PLAN_STEP_BUSY', async () => {
	const plan = await createTwoStepPlan('删有活任务的步');
	const task = await taskStore.createTask({
		goal: '还在干',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId: plan.id,
		stepId: 'develop',
	});
	await taskStore.transition(task.id, 'running');
	const error = await rejectionCode(
		() => updatePlan(plan.id, { dropStep: 'develop', reason: '想直接砍掉' }),
		'E_PLAN_STEP_BUSY',
	);
	assert.match(String(error.message), new RegExp(task.id), `报文要指出哪个任务还活着：${error.message}`);
	const stored = await planStore.getPlan(plan.id);
	assert.equal(stored.steps.find((step) => step.id === 'develop').removed, undefined, '被拒的删除不能落 removed');
});

/* ⑧ 已 done 的步不能删：E_PLAN_STEP_DONE */
await ok('⑧ dropStep 一个已 done（派生值）的步 → E_PLAN_STEP_DONE', async () => {
	const plan = await createTwoStepPlan('删已完成的步 = 改写历史');
	await updatePlan(plan.id, { step: 'develop', acceptance: 'accepted', evidence: ['commit abc1234'] });
	assert.equal(
		(await derivedOf(plan.id)).steps.get('develop').status,
		'done',
		'develop 派生 done（判过 + 没任务）',
	);
	const error = await rejectionCode(
		() => updatePlan(plan.id, { dropStep: 'develop', reason: '看着碍眼' }),
		'E_PLAN_STEP_DONE',
	);
	assert.match(String(error.message), /done/, `报文要说清「做完的步不能删」：${error.message}`);
	const stored = await planStore.getPlan(plan.id);
	assert.equal(stored.steps.find((step) => step.id === 'develop').removed, undefined);
});

/* ⑨ 软删：removed 有值、judgments 一条没少、close 不再要求它判断 */
await ok('⑨ dropStep 是软删：removed 有值、judgments 保留、close 不再要求它判断（read 显示已移除）', async () => {
	const plan = await createTwoStepPlan('软删一个判过的步');
	await updatePlan(plan.id, {
		step: 'develop',
		acceptance: 'rejected',
		reason: '这条线不做了，改成别的交付方式',
	});
	const before = (await stepOf(plan.id, 'develop')).judgments;
	assert.equal(before.length, 1, '删之前有一条判断');

	const dropped = await updatePlan(plan.id, {
		dropStep: 'develop',
		reason: '已并入 develop-2',
	});
	const gone = dropped.steps.find((step) => step.id === 'develop');
	assert.equal(gone.removed.reason, '已并入 develop-2', 'removed 带理由');
	assert.equal(gone.removed.by, 'main');
	assert.ok(gone.removed.at > 0, 'removed 带时间');
	assert.equal(gone.judgments.length, 1, 'judgments 一条没少（账本不可改）');
	assert.deepEqual(gone.judgments, before, '判断内容一字不动');
	assert.equal(dropped.structureLog.at(-1).op, 'drop');
	assert.equal(dropped.structureLog.at(-1).step, 'develop');

	const read = await readText(plan.id);
	assert.match(read, /已移除（理由：已并入 develop-2/, `read 要标出已移除与理由：\n${read}`);

	// 已移除的步不参与 close 的 pending 检查：只剩 accept 要判断。
	const error = await rejectionCode(
		() =>
			closePlan(plan.id, {
				outcome: 'done',
				reason: '范围收窄后收口',
				by: 'main',
				actorSessionId: 'web-main',
			}),
		'E_PLAN_ACCEPTANCE',
	);
	assert.match(String(error.message), /accept/, `报文要仍列出 accept：${error.message}`);
	assert.doesNotMatch(String(error.message), /develop/, `已移除的 develop 不该再被要求判断：${error.message}`);

	await updatePlan(plan.id, { step: 'accept', acceptance: 'accepted', note: '剩下一半核过了' });
	const closed = await closePlan(plan.id, {
		outcome: 'done',
		reason: '范围收窄后收口',
		by: 'main',
		actorSessionId: 'web-main',
	});
	assert.equal(closed.close.outcome, 'done', '软删后计划能正常关');
});

/* ⑩ waived 的步被 drop 掉后，计划仍能派生成 done */
await ok('⑩ waived 的步被 drop 掉后，计划仍能正常派生成 done 并 close', async () => {
	const plan = await createTwoStepPlan('waived 的步被移除');
	await updatePlan(plan.id, {
		step: 'develop',
		acceptance: 'waived',
		reason: '这次只出文档，不写代码',
	});
	await updatePlan(plan.id, { step: 'accept', acceptance: 'accepted', note: '文档核过了' });
	assert.equal(await derivedPlanStatus(plan.id), 'done', 'waived + accepted → done');
	await updatePlan(plan.id, { dropStep: 'develop', reason: '连这个 waived 步也不留痕在清单里' });
	assert.equal(await derivedPlanStatus(plan.id), 'done', '移除 skipped 步后仍是 done（不因「已移除」卡住）');
	const closed = await closePlan(plan.id, {
		outcome: 'done',
		reason: '文档交付完成',
		by: 'main',
		actorSessionId: 'web-main',
	});
	assert.equal(closed.close.outcome, 'done');
});

/* ⑪ rev 乐观锁：旧 rev 改结构 → E_PLAN_STALE */
await ok('⑪ 结构变更受 rev 锁：旧 rev → E_PLAN_STALE，新 rev 才写进去', async () => {
	const plan = await createTwoStepPlan('rev 锁');
	const stale = updatePlan(plan.id, {
		addStep: { kind: 'verify', title: '复核' },
		reason: '旧版本上改结构',
		rev: plan.rev - 1,
	});
	await rejectionCode(() => stale, 'E_PLAN_STALE');
	const fresh = await planStore.getPlan(plan.id);
	const updated = await updatePlan(plan.id, {
		addStep: { kind: 'verify', title: '复核' },
		reason: '拿最新 rev 改结构',
		rev: fresh.rev,
	});
	assert.ok(updated.rev > fresh.rev, '写入后 rev 前进');
	assert.equal(updated.steps.filter((step) => step.kind === 'verify').length, 1, '只加了一次');
});

rmSync(sandbox, { recursive: true, force: true });
console.log(`\n${passed} 项通过，${failures.length} 项失败`);
if (failures.length) {
	console.error('失败项：', failures.join(' | '));
}

await reportGate({
	name: 'check-hub-plan-structure',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
});
