#!/usr/bin/env node
/**
 * 回归检查：三层状态模型（P3）—— 事实（task.history）/ 进度（plan-progress）/ 判断（step.acceptance）。
 *
 *   node scripts/check-hub-plan-status.mjs
 *
 * 守住的边界：
 *  - 状态迁移自动追加 history（by 由调用方给，默认 system；error 里的 process-restart 进 ref）；
 *  - 主脑/人的显式迁移必须写 reason（E_HISTORY_REASON）；
 *  - `status === history.at(-1).s`，旧任务（无 history）归一成一条 `by: 'migrated'`；
 *  - 上限 20 条：超出丢最旧的，但首条常驻；
 *  - 并发 transition 不丢事件（整段串行，不是只串行写盘）；
 *  - 进度层四类 outcomeClass（settled / active / cancelled-after-report / cancelled-bare / failed）
 *    与 phase 投影；派生值永不返回 `ready`；
 *  - 判断层：逐步 acceptance（默认 pending）、rejected 必填 reason、basedOnT = 任务 history 最新 t；
 *  - `hub_plan update status` → E_PLAN_DERIVED；override 新写入 → E_PLAN_OVERRIDE；
 *  - close 前置：还有 pending 判断 → E_PLAN_ACCEPTANCE，还有 running/reported 任务 → E_PLAN_OPEN_TASKS；
 *    `close.derivedAtClose` 来自进度层投影（phase + counts），不是手填；
 *  - `hub_accept` 顺手写所属 step 的 acceptance（by main）；
 *  - 迁移脚本：默认 dry-run、`--write` 才落盘且备份、二次执行 `changed: []`。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-status-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
const tasksDir = join(hubDir, 'tasks');
mkdirSync(plansDir, { recursive: true });
mkdirSync(tasksDir, { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;
// 迁移脚本的备份落点：别写真的 /runtime/archive。
process.env.PI_ARCHIVE_DIR = join(sandbox, 'archive');

const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));

/**
 * K19：`updatePlan` / `closePlan` 的 `rev` 必传——夹具跟工具调用方一样，写之前先「read」拿最新 rev。
 * 想显式测旧 / 错版本时在 input 里自带 `rev`（显式值优先）。
 */
const revOf = async (id) => (await planStore.getPlan(id)).rev;
const updatePlan = async (id, input) => planStore.updatePlan(id, { rev: await revOf(id), ...input });
const closePlan = async (id, input) => planStore.closePlan(id, { rev: await revOf(id), ...input });

const progress = await import(join(root, 'server/hub/plan-progress.ts'));
const derive = await import(join(root, 'server/hub/plan-derive.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubAccept = await import(join(root, 'server/hub/accept.ts'));
const { createHubTools } = await import(join(root, 'server/hub-tools.ts'));

const cards = {
	'agent-dev': { id: 'agent-dev', kind: 'domain', domain: 'ci', maxActive: 2, tools: ['read', 'bash', 'edit'] },
};
hubContracts.initHub({
	registry: {
		async start() {
			throw new Error('这个测试不应该真起会话');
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
	workspaceInfo: (id) => ({ id: id ?? 'ws', kind: 'git', readonly: false, root: '/tmp/ws' }),
	isGitWorkspace: async () => true,
	isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
	isApprovalPending: () => false,
	emit() {},
});
const caller = { sessionId: 'web-main', taskId: null, workspaceId: 'ws' };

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

const newTask = (goal = '干活') =>
	taskStore.createTask({ goal, agent: 'agent-dev', parent: { sessionId: 'web-main' } });

const toolOf = (sessionId = 'web-main', cardKind = 'orchestrator') =>
	createHubTools({ sessionId, cardKind, agentId: 'main' }).find((item) => item.name === 'hub_plan');

await ok('事实层：建任务是首条 queued，迁移动追加一条（by 默认 system）', async () => {
	const task = await newTask();
	assert.equal(task.history.length, 1);
	assert.deepEqual(
		{ s: task.history[0].s, by: task.history[0].by },
		{ s: 'queued', by: 'system' },
		'建任务就有一条事实',
	);
	const running = await taskStore.transition(task.id, 'running');
	assert.equal(running.history.length, 2);
	assert.equal(running.history.at(-1).s, 'running');
	assert.equal(running.history.at(-1).by, 'system', '默认 by = system');
	assert.equal(running.status, running.history.at(-1).s, 'status 是末条的投影');
	// ref 从 error 里认得出来：process-restart
	const interrupted = await taskStore.transition(task.id, 'interrupted', { error: 'process-restart' });
	assert.equal(interrupted.history.at(-1).ref, 'process-restart');
	assert.equal(interrupted.status, 'interrupted');
	// 主脑/人的显式动作必须写 reason。
	await rejectionCode(() => taskStore.transition(task.id, 'running', {}, Date.now(), { by: 'main' }), 'E_HISTORY_REASON');
	const resumed = await taskStore.transition(task.id, 'running', {}, Date.now(), {
		by: 'main',
		reason: '主脑续跑',
		ref: 'turn#7',
	});
	const last = resumed.history.at(-1);
	assert.equal(last.by, 'main');
	assert.equal(last.reason, '主脑续跑');
	assert.equal(last.ref, 'turn#7');
	await taskStore.transition(task.id, 'cancelled', { error: null });
});

await ok('事实层：上限 20 条（丢最旧的、首条常驻），status 始终 = 末条', async () => {
	const task = await newTask('刷历史');
	await taskStore.transition(task.id, 'running');
	// reported → reported 是允许的边：拿它反复写同一状态，专门压上限。
	for (let i = 0; i < 40; i += 1) {
		await taskStore.transition(task.id, 'reported', { error: null });
	}
	const after = await taskStore.getTask(task.id);
	assert.equal(after.history.length, taskStore.HISTORY_LIMIT, `上限 ${taskStore.HISTORY_LIMIT}`);
	assert.equal(after.history[0].s, 'queued', '首条（从哪来）永远留着');
	assert.equal(after.history.at(-1).s, 'reported');
	assert.equal(after.status, after.history.at(-1).s);
	// 磁盘上也是同一份（写盘 = 事实，不是内存里演一遍）。
	const raw = JSON.parse(readFileSync(join(tasksDir, `${task.id}.json`), 'utf8'));
	assert.equal(raw.history.length, taskStore.HISTORY_LIMIT);
	assert.equal(raw.status, raw.history.at(-1).s);
	await taskStore.transition(task.id, 'cancelled', { error: null });
});

await ok('事实层：并发 transition 不丢事件（Promise.all × 5）', async () => {
	const task = await newTask('并发');
	await taskStore.transition(task.id, 'running');
	const before = (await taskStore.getTask(task.id)).history.length;
	await Promise.all(Array.from({ length: 5 }, () => taskStore.transition(task.id, 'reported', { error: null })));
	const after = await taskStore.getTask(task.id);
	assert.equal(after.history.length, before + 5, `并发迁移要 5 条全在，实际只是 ${after.history.length - before} 条`);
	assert.equal(after.status, 'reported');
	assert.equal(after.status, after.history.at(-1).s);
	// 磁盘上的条数也要对（不能只有内存看到）。
	const raw = JSON.parse(readFileSync(join(tasksDir, `${task.id}.json`), 'utf8'));
	assert.equal(raw.history.length, after.history.length);
	await taskStore.transition(task.id, 'cancelled', { error: null });
});

await ok('事实层：旧任务（无 history）归一成一条 by:migrated，status 取它', async () => {
	// 旧数据：盘上没有 history / updatedAt，只有 status 与时间戳。
	writeFileSync(
		join(tasksDir, 't-legacy0001.json'),
		JSON.stringify({
			v: 1,
			id: 't-legacy0001',
			title: '旧任务',
			goal: '旧任务',
			status: 'done',
			agent: 'agent-dev',
			sessionId: null,
			parent: { sessionId: 'web-main', taskId: null, agent: null, domain: null },
			createdAt: 1700000000000,
			completedAt: 1700000009000,
			endedAt: 1700000009000,
			budget: { maxMs: 1, maxTokens: 1 },
			usage: { tokens: null, calls: 0 },
		}),
		'utf8',
	);
	await taskStore.loadTasks();
	const legacy = await taskStore.getTask('t-legacy0001');
	assert.equal(legacy.history.length, 1, '迁移出一条');
	assert.equal(legacy.history[0].by, 'migrated');
	assert.equal(legacy.history[0].s, 'done', 'status = 末条');
	assert.equal(legacy.history[0].t, 1700000009000, 't 用 updatedAt/endedAt，退到 createdAt');
	assert.equal(legacy.status, legacy.history.at(-1).s, '两个字段不打架');
});

await ok('进度层：四类 outcomeClass + phase 投影（永不返回 ready）', () => {
	const history = (...items) => items.map(([s, t, extra]) => ({ s, t, by: 'system', ...(extra ?? {}) }));
	// settled
	assert.equal(progress.classifyOutcome({ id: 'a', status: 'done', history: history(['done', 5]) }), 'settled');
	// active：还在跑 / 待验收
	assert.equal(progress.classifyOutcome({ id: 'a', status: 'running', history: history(['running', 5]) }), 'active');
	assert.equal(progress.classifyOutcome({ id: 'a', status: 'blocked', history: history(['blocked', 5]) }), 'active');
	// failed
	assert.equal(progress.classifyOutcome({ id: 'a', status: 'failed', history: history(['failed', 5]) }), 'failed');
	// cancelled-after-report：取消前出现过 reported
	assert.equal(
		progress.classifyOutcome({
			id: 'a',
			status: 'cancelled',
			history: history(['running', 1], ['reported', 2], ['cancelled', 3]),
		}),
		'cancelled-after-report',
	);
	// cancelled-after-report：历史里出现过 merge 相关 ref（PR URL）
	assert.equal(
		progress.classifyOutcome({
			id: 'a',
			status: 'cancelled',
			history: history(['running', 1], ['cancelled', 3, { ref: 'https://gitea.example/x/y/pulls/42' }]),
		}),
		'cancelled-after-report',
	);
	// cancelled-bare：打完就取消，没人收口
	assert.equal(
		progress.classifyOutcome({ id: 'a', status: 'cancelled', history: history(['running', 1], ['cancelled', 2]) }),
		'cancelled-bare',
	);
	// reported 在取消**之后**不算（时间顺序：只看取消之前发生过什么）
	assert.equal(
		progress.classifyOutcome({
			id: 'a',
			status: 'cancelled',
			history: history(['cancelled', 2], ['reported', 3]),
		}),
		'cancelled-bare',
	);

	const step = progress.stepProgress([
		{ id: 't1', status: 'done', history: history(['done', 10]) },
		{ id: 't2', status: 'failed', history: history(['failed', 11]) },
		{ id: 't3', status: 'reported', history: history(['reported', 12]) },
	]);
	assert.equal(step.phase, 'active');
	assert.deepEqual(step.counts, {
		done: 1,
		failed: 1,
		cancelledAfterReport: 0,
		cancelledBare: 0,
		running: 0,
		awaitingAccept: 1,
	});
	assert.deepEqual(
		step.tasks.map((item) => [item.id, item.outcomeClass, item.lastAt]),
		[
			['t1', 'settled', 10],
			['t2', 'failed', 11],
			['t3', 'active', 12],
		],
	);
	assert.equal(progress.stepProgress([]).phase, 'idle');
	assert.equal(progress.stepProgress([{ id: 't1', status: 'done', history: history(['done', 1]) }]).phase, 'settled');
	// 派生值永不返回 ready（P1 的约定）。
	for (const value of [progress.stepProgress([]).phase, step.phase]) assert.notEqual(value, 'ready');
	const planLevel = progress.planProgress([
		{ id: 'develop', progress: progress.stepProgress([{ id: 't1', status: 'done', history: history(['done', 1]) }]) },
		{ id: 'accept', progress: progress.stepProgress([]), acceptance: { state: 'accepted' } },
	]);
	assert.equal(planLevel.phase, 'settled', '没任务的步骤靠判断 settled');
	assert.equal(planLevel.steps.find((item) => item.id === 'accept').phase, 'settled');
});

await ok('判断层：每一步都有自己的 acceptance（默认 pending），basedOnT 取任务 history 最新 t', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '逐步判断', delivery: 'git' });
	for (const step of plan.steps) {
		assert.equal(step.acceptance.state, 'pending', `${step.id} 默认 pending`);
	}
	const task = await newTask('开发');
	await taskStore.transition(task.id, 'running');
	await taskStore.transition(task.id, 'done');
	await updatePlan(plan.id, { step: 'develop', taskId: task.id, evidence: ['commit abc1234'] });
	const accepted = await updatePlan(plan.id, { step: 'develop', acceptance: 'accepted' });
	const step = accepted.steps.find((item) => item.id === 'develop');
	assert.equal(step.acceptance.state, 'accepted');
	assert.equal(step.acceptance.by, 'main');
	assert.equal(step.status, 'done', '任务 done + 判断 accepted → done');
	const latestT = (await taskStore.getTask(task.id)).history.at(-1).t;
	assert.equal(step.acceptance.basedOnT, latestT, 'basedOnT 是判断时的事实时间戳');
	// 其它步骤仍然是 pending：判断要逐步给，不会互相传染。
	assert.deepEqual(
		accepted.steps.filter((item) => item.acceptance.state === 'pending').map((item) => item.id).sort(),
		['accept', 'cleanup', 'dispatch', 'merge'],
	);
	// rejected 必须写 reason；acceptance 只收两种值。
	const rejected = await updatePlan(plan.id, {
		step: 'develop',
		acceptance: 'rejected',
		reason: '测试没跑',
	});
	assert.equal(rejected.steps.find((item) => item.id === 'develop').status, 'blocked', 'rejected → blocked');
	await rejectionCode(
		() => updatePlan(plan.id, { step: 'develop', acceptance: 'pending' }),
		'E_PLAN_ACCEPTANCE',
	);
	await taskStore.transition(task.id, 'cancelled', { error: null }).catch(() => undefined);
});

await ok('PlanView 契约：step.progress 由任务 history 投影 / acceptance 取持久字段（与 hub_plan read 同口径）', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '视图契约', delivery: 'git' });
	// 干完的任务 → done 1
	const finished = await newTask('干完');
	await taskStore.transition(finished.id, 'running');
	await taskStore.transition(finished.id, 'done');
	// 交卷后被取消（取消之前有 reported）→ cancelledAfterReport 1
	const reported = await newTask('被打断');
	await taskStore.transition(reported.id, 'running');
	await taskStore.transition(reported.id, 'reported');
	await taskStore.transition(reported.id, 'cancelled');
	await updatePlan(plan.id, { step: 'develop', taskId: finished.id, evidence: ['commit abc1234'] });
	await updatePlan(plan.id, { step: 'develop', acceptance: 'accepted' });
	await updatePlan(plan.id, { step: 'merge', taskId: reported.id });

	// /api/hub 走的这条读路径：listPlanViews → planView
	const view = (await planStore.listPlanViews({ limit: 50 })).find((item) => item.id === plan.id);
	assert.ok(view, 'listPlanViews 要能拿到计划');
	const develop = view.steps.find((step) => step.id === 'develop');
	assert.equal(develop.progress.phase, 'settled');
	assert.equal(develop.progress.counts.done, 1, '任务 done → counts.done = 1');
	assert.deepEqual(
		develop.progress.tasks.map((row) => [row.id, row.outcomeClass]),
		[[finished.id, 'settled']],
	);
	assert.equal(develop.acceptance.state, 'accepted', 'acceptance 是持久字段，视图直接带出来');
	const merge = view.steps.find((step) => step.id === 'merge');
	assert.equal(merge.progress.counts.cancelledAfterReport, 1, 'cancelled 前有 reported → cancelledAfterReport = 1');
	assert.equal(merge.progress.counts.cancelledBare, 0);
	assert.equal(merge.progress.phase, 'active');
	assert.equal(merge.acceptance.state, 'pending', '没人下判断就是 pending');
	// 没任务的步骤降级成 idle，不伪造事实。
	assert.equal(view.steps.find((step) => step.id === 'dispatch').progress.phase, 'idle');

	// 三处同口径：视图的 counts 必须与 hub_plan read 用的投影一模一样。
	const readProgress = await planStore.planStepProgress(await planStore.getPlan(plan.id));
	assert.deepEqual(readProgress.get('merge').counts, merge.progress.counts, '视图与 read 的投影一致');

	// 同步调用（不传任务表）也要能降级，不能去查盘、不能抛。
	const sync = planStore.planView(await planStore.getPlan(plan.id));
	assert.equal(sync.steps.find((step) => step.id === 'develop').progress.phase, 'idle');
});

await ok('PlanView 老数据兼容：缺 taskIds / 任务不存在 → progress 降级 idle、acceptance pending，不报错', async () => {
	writeFileSync(
		join(plansDir, 'p-view-old-01.json'),
		JSON.stringify({
			v: 1,
			id: 'p-view-old-01',
			parentSessionId: 'web-main',
			goal: '老计划视图',
			delivery: 'git',
			status: 'active',
			steps: [
				{
					id: 'develop',
					title: '开发',
					kind: 'develop',
					owner: 'worker',
					status: 'running',
					dependsOn: [],
					acceptance: [],
					evidence: [],
					note: '',
				},
				{
					id: 'merge',
					title: '合并',
					kind: 'merge',
					owner: 'main',
					status: 'pending',
					taskIds: ['t-nope-0001'],
					dependsOn: [],
					evidence: [],
					note: '',
				},
			],
			createdAt: 1,
			updatedAt: 1,
		}),
		'utf8',
	);
	await planStore.loadPlans();
	const view = (await planStore.listPlanViews({ limit: 200 })).find((item) => item.id === 'p-view-old-01');
	assert.ok(view, '老计划要能在视图里读出来');
	for (const step of view.steps) {
		assert.equal(step.progress.phase, 'idle', `${step.id} 没有可用任务事实 → idle`);
		assert.deepEqual(step.progress.counts, {
			done: 0,
			failed: 0,
			cancelledAfterReport: 0,
			cancelledBare: 0,
			running: 0,
			awaitingAccept: 0,
		});
		assert.equal(step.acceptance.state, 'pending', `${step.id} 缺 acceptance → pending`);
	}
	assert.deepEqual(view.steps[0].taskIds, [], '缺 taskIds → []');
	assert.deepEqual(view.steps[1].taskIds, ['t-nope-0001'], '任务不存在也照原样带出 id，不丢');
});

await ok('update 语义：status 报 E_PLAN_DERIVED，override 报 E_PLAN_OVERRIDE，verify/note/evidence 仍可写', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '写入收紧', delivery: 'shared' });
	const derivedError = await rejectionCode(() => updatePlan(plan.id, { step: 'develop', status: 'done' }), 'E_PLAN_DERIVED');
	assert.match(derivedError.message, /acceptance/, derivedError.message);
	await rejectionCode(
		() => updatePlan(plan.id, { step: 'develop', override: { status: 'done' } }),
		'E_PLAN_OVERRIDE',
	);
	const written = await updatePlan(plan.id, {
		step: 'develop',
		verify: 'npm test',
		note: '判据写清',
		evidence: ['commit abc1234'],
	});
	const step = written.steps.find((item) => item.id === 'develop');
	assert.equal(step.verify, 'npm test');
	assert.equal(step.note, '判据写清');
	assert.deepEqual(step.evidence, ['commit abc1234']);
	// 工具层同一套：传 status 直接失败，不悄悄忽略。
	const tool = toolOf();
	await assert.rejects(
		() => tool.execute('x', { op: 'update', plan: plan.id, step: 'develop', status: 'done' }),
		/E_PLAN_DERIVED|步骤状态不可手写/,
	);
});

await ok('close 前置：还有 pending 判断 → E_PLAN_ACCEPTANCE（报文列出 step id）', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '关计划前要判断', delivery: 'shared' });
	await updatePlan(plan.id, { step: 'dispatch', acceptance: 'accepted' });
	const error = await rejectionCode(
		() => closePlan(plan.id, { outcome: 'done', reason: '做完了', by: 'main', actorSessionId: 'web-main' }),
		'E_PLAN_ACCEPTANCE',
	);
	for (const id of ['develop', 'accept']) assert.match(error.message, new RegExp(id), error.message);
	assert.doesNotMatch(error.message, /dispatch/, '已经判过的步骤不列出来');
	// P4：cleanup 步不用人下判断 —— 资源账已空时它按事实自动 skipped（close 里记 by=system 的 waived）。
	assert.doesNotMatch(error.message, /cleanup/, '资源已空的 cleanup 步不再要求人下判断');
	// 补完判断就能关；derivedAtClose 是进度快照。
	for (const id of ['develop', 'accept']) {
		await updatePlan(plan.id, { step: id, acceptance: 'accepted', evidence: ['看过'] });
	}
	const closed = await closePlan(plan.id, { outcome: 'done', reason: '全部判过', by: 'main', actorSessionId: 'web-main' });
	const cleanupStep = closed.steps.find((step) => step.id === 'cleanup');
	assert.equal(cleanupStep.acceptance.state, 'waived', 'cleanup 步按事实记 waived（by system）');
	assert.equal(cleanupStep.acceptance.by, 'system');
	const closedFacts = await planStore.planTaskFacts(closed);
	assert.equal(
		derive.deriveStepStatus(cleanupStep, closedFacts.statuses, closedFacts.stepIds),
		'skipped',
		'资源已空 → cleanup 步生效 skipped（不需要人下判断）',
	);
	assert.equal(closed.close.derivedAtClose.phase, 'settled', 'derivedAtClose 来自进度层投影');
	assert.deepEqual(Object.keys(closed.close.derivedAtClose.counts).sort(), [
		'awaitingAccept',
		'cancelledAfterReport',
		'cancelledBare',
		'done',
		'failed',
		'running',
	]);
	assert.equal(closed.close.derivedAtClose.counts.done, 0, '没绑任务就没有 done 计数（不编）');
});

await ok('close 前置：还有 running / reported 任务 → E_PLAN_OPEN_TASKS', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '任务还开着', delivery: 'shared' });
	const task = await newTask('还没交卷');
	await taskStore.transition(task.id, 'running');
	await updatePlan(plan.id, { step: 'develop', taskId: task.id, evidence: ['commit 1'] });
	// 判断先给全（任务还开着时判断也可以是 accepted），这样才测得到「任务没关」这条前置。
	for (const id of ['dispatch', 'develop', 'accept', 'cleanup']) {
		await updatePlan(plan.id, { step: id, acceptance: 'accepted' });
	}
	const error = await rejectionCode(
		() => closePlan(plan.id, { outcome: 'done', reason: '想关', by: 'main', actorSessionId: 'web-main' }),
		'E_PLAN_OPEN_TASKS',
	);
	assert.match(error.message, new RegExp(task.id), error.message);
	assert.match(error.message, /running/, error.message);
	// reported 也一样：稿子在路上不能关。
	await taskStore.transition(task.id, 'reported', { error: null });
	const reportedError = await rejectionCode(
		() => closePlan(plan.id, { outcome: 'done', reason: '想关', by: 'main', actorSessionId: 'web-main' }),
		'E_PLAN_OPEN_TASKS',
	);
	assert.match(reportedError.message, /reported/, reportedError.message);
	// 任务收口 + 判断补上，就能关。
	const done = await taskStore.transition(task.id, 'closing').catch(() => undefined);
	assert.ok(done || true);
	await taskStore.transition(task.id, 'done', { waitingAt: null }).catch(() => undefined);
	if ((await taskStore.getTask(task.id)).status !== 'done') {
		// closing → done 是收尾流水线的事；这里直接从 closing 落到 done（幂等检查不走流水线）。
		const current = await taskStore.getTask(task.id);
		if (current.status === 'closing') await taskStore.transition(task.id, 'done');
	}
	const closed = await closePlan(plan.id, { outcome: 'done', reason: '任务收口了', by: 'main', actorSessionId: 'web-main' });
	assert.equal(closed.close.outcome, 'done');
	assert.equal(closed.close.derivedAtClose.counts.done, 1, '快照里数到那个 done');
});

await ok('hub_accept：顺手写所属 step 的 acceptance（by main），basedOnT = 任务 history 最新 t', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '验收写判断', delivery: 'shared' });
	const task = await newTask('交卷');
	await taskStore.transition(task.id, 'running');
	await updatePlan(plan.id, { step: 'develop', taskId: task.id });
	// 任务 → 步骤的绑定字段（生产里是 hub_spawn 写的）：hub_accept 靠它找所属 step。
	await taskStore.patchTask(task.id, { planId: plan.id, stepId: 'develop' });
	await taskStore.transition(task.id, 'reported', { error: null });
	// 让 step 有可核对的证据（develop 判 accepted 要求有 evidence / note）。
	await updatePlan(plan.id, { step: 'develop', evidence: ['commit abc1234'] });
	const accepted = await hubAccept.acceptTask(task.id, { sessionId: caller.sessionId });
	assert.equal(accepted.status, 'done');
	const after = await planStore.getPlan(plan.id);
	const step = after.steps.find((item) => item.id === 'develop');
	assert.equal(step.acceptance.state, 'accepted');
	assert.equal(step.acceptance.by, 'main');
	assert.equal(step.acceptance.basedOnT, accepted.history.at(-1).t, 'basedOnT 取任务事实末条');
	assert.equal(step.status, 'done');
	// 事实层：验收是主脑的动作（by=main + reason）。
	assert.equal(accepted.history.at(-1).by, 'main');
	assert.match(String(accepted.history.at(-1).reason), /hub_accept/);
	// 读路径把进度摆出来（step.progress 从事实投影，不落盘）。
	const read = await toolOf().execute('x', { op: 'read', plan: plan.id });
	assert.match(read.content[0].text, /进度：settled（done 1/, read.content[0].text);
});

await ok('迁移脚本：dry-run 不落盘；--write 落盘且备份；二次执行 changed: []', async () => {
	const fixture = join(sandbox, 'migrate-runtime');
	const fixtureHub = join(fixture, 'hub');
	const fixturePlans = join(fixtureHub, 'plans');
	const fixtureTasks = join(fixtureHub, 'tasks');
	mkdirSync(fixturePlans, { recursive: true });
	mkdirSync(fixtureTasks, { recursive: true });
	process.env.PI_ARCHIVE_DIR = join(sandbox, 'migrate-archive');

	// 旧任务：没有 history。
	writeFileSync(
		join(fixtureTasks, 't-old000001.json'),
		JSON.stringify({
			v: 1,
			id: 't-old000001',
			title: '旧任务',
			goal: '旧任务',
			status: 'done',
			agent: 'agent-dev',
			sessionId: null,
			parent: { sessionId: 'web-main', taskId: null, agent: null, domain: null },
			createdAt: 1700000000000,
			endedAt: 1700000008000,
			budget: { maxMs: 1, maxTokens: 1 },
			usage: { tokens: null, calls: 0 },
		}),
		'utf8',
	);
	// 旧计划：develop 记录 done + 证据 → accepted；accept 记录 done 但没证据 → pending。
	writeFileSync(
		join(fixturePlans, 'p-old00001.json'),
		JSON.stringify({
			v: 1,
			id: 'p-old00001',
			parentSessionId: 'web-main',
			goal: '历史计划',
			delivery: 'shared',
			status: 'done',
			rev: 3,
			steps: [
				{
					id: 'develop',
					title: '开发',
					kind: 'develop',
					owner: 'worker',
					status: 'done',
					taskIds: ['t-old000001'],
					dependsOn: [],
					acceptance: ['改动已写入共享目录'],
					evidence: ['commit abc1234'],
					note: '',
				},
				{
					id: 'accept',
					title: '验收',
					kind: 'accept',
					owner: 'main',
					status: 'done',
					taskIds: [],
					dependsOn: ['develop'],
					acceptance: [],
					evidence: [],
					note: '',
				},
			],
			createdAt: 1700000000000,
			updatedAt: 1700000005000,
		}),
		'utf8',
	);

	const script = join(root, 'scripts/hub-plan-status-migrate.mjs');
	const childEnv = { ...process.env, PI_HUB_DIR: fixtureHub, PI_ARCHIVE_DIR: join(sandbox, 'migrate-archive') };
	const dry = execFileSync(process.execPath, [script, '--runtime', fixture], { encoding: 'utf8', env: childEnv });
	assert.match(dry, /\[task\] t-old000001/, dry);
	assert.match(dry, /\[plan\] p-old00001\/develop\s+判断 ← accepted/, dry);
	assert.match(dry, /\[plan\] p-old00001\/accept\s+判断 ← pending/, dry);
	assert.match(dry, /dry-run：没有写盘/, dry);
	const untouched = JSON.parse(readFileSync(join(fixturePlans, 'p-old00001.json'), 'utf8'));
	assert.equal(untouched.steps[0].acceptance.state, undefined, 'dry-run 不写判断对象');

	const wrote = execFileSync(process.execPath, [script, '--runtime', fixture, '--write'], { encoding: 'utf8', env: childEnv });
	assert.match(wrote, /已写/, wrote);
	const planRaw = JSON.parse(readFileSync(join(fixturePlans, 'p-old00001.json'), 'utf8'));
	assert.equal(planRaw.steps[0].acceptance.state, 'accepted');
	assert.equal(planRaw.steps[0].acceptance.by, 'migrated');
	assert.equal(planRaw.steps[0].acceptance.basedOnT, 1700000008000, 'basedOnT 取任务事实时间');
	assert.deepEqual(planRaw.steps[0].criteria, ['改动已写入共享目录'], '旧判据搬到 criteria');
	assert.equal(planRaw.steps[1].acceptance.state, 'pending', '没证据的 done 不由脚本站台');
	assert.equal(planRaw.rev, 4, '迁移也是一次写入：rev +1');
	assert.ok(
		readdirSync(join(sandbox, 'migrate-archive')).some((name) => name.startsWith('p-old00001.json.')),
		'写前要有备份',
	);
	const taskRaw = JSON.parse(readFileSync(join(fixtureTasks, 't-old000001.json'), 'utf8'));
	assert.equal(taskRaw.history.length, 1);
	assert.equal(taskRaw.history[0].by, 'migrated');

	// 幂等：再跑一次（write）什么都不改。
	const again = execFileSync(process.execPath, [script, '--runtime', fixture, '--write'], { encoding: 'utf8', env: childEnv });
	assert.match(again, /changed: \[\]/, again);
	const planAgain = JSON.parse(readFileSync(join(fixturePlans, 'p-old00001.json'), 'utf8'));
	assert.equal(planAgain.rev, 4, '幂等：rev 不再涨');
	assert.equal(planAgain.steps[0].acceptance.state, 'accepted');
	assert.equal(existsSync(join(sandbox, 'archive', 'x')), false);
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败：`);
	for (const name of failures) console.error(' - ' + name);
}

await reportGate({
	name: 'check-hub-plan-status',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `\n${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
