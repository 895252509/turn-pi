#!/usr/bin/env node
/**
 * 回归检查：状态模型 —— 事实（task.history）/ 进度（plan-progress）/ 判断（judgments.jsonl）；
 * 步骤 / 计划状态由 fold 现算（`server/hub/plan-fold.ts`），盘上没有记录值。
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
 *  - 判断层：逐步 acceptance（默认 pending）、rejected 必填 reason；判断与任务事实一起折出生效状态；
 *  - `hub_plan update status` → E_PLAN_DERIVED；override 新写入 → E_PLAN_OVERRIDE；
 *  - close 前置：还有 pending 判断 → E_PLAN_ACCEPTANCE，还有 running/reported 任务 → E_PLAN_OPEN_TASKS；
 *    close 只落 close + cleanup 两条判断，不落进度快照（进度随时重算）；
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
import { readTaskEvents, writeTaskFixture } from './lib/task-fixture.mjs';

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
	// P1：interrupted 是内部标记——事件层走 session_lost，公开落点是 waiting。
	const lost = await taskStore.transition(task.id, 'session_lost', { error: 'process-restart' });
	assert.equal(lost.history.at(-1).ref, 'process-restart');
	assert.equal(lost.status, 'waiting');
	assert.equal(lost.interrupted, true);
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
	// 磁盘上也是同一份（写盘 = 事实，不是内存里演一遍）：事件日志里 reported 行一条不少，
	// 视图里的 history 只是最近 `HISTORY_LIMIT` 条投影（盘上不截断，读时才按上限展示）。
	const events = readTaskEvents(tasksDir, task.id);
	assert.equal(events.filter((event) => event.kind === 'reported').length, 40, '盘上 reported 事件一条不能少');
	await taskStore.reloadTasks();
	const reloaded = await taskStore.getTask(task.id);
	assert.equal(reloaded.history.length, taskStore.HISTORY_LIMIT, '重载后 history 仍按上限投影');
	assert.equal(reloaded.status, reloaded.history.at(-1).s);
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
	// 磁盘上的条数也要对（不能只有内存看到）：5 条 `reported` 事件都在日志里。
	const events = readTaskEvents(tasksDir, task.id);
	assert.equal(events.filter((event) => event.kind === 'reported').length, 5, '并发 5 条都要落盘');
	await taskStore.transition(task.id, 'cancelled', { error: null });
});

await ok('事实层：旧任务（无 history）→ 翻译成事件行，status 由 fold 算出来', async () => {
	// 旧数据：盘上没有 history / updatedAt，只有 status 与时间戳。
	await writeTaskFixture(tasksDir, {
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
	});
	await taskStore.loadTasks();
	const legacy = await taskStore.getTask('t-legacy0001');
	// 旧记录没有 history：翻译成一条**能走通的**最短事件序列（created → started → reported → closing → closed），
	// 合成出来的行记 `by:'migrated'`（底下没有人在那一刻按手印）。
	const lines = readTaskEvents(tasksDir, 't-legacy0001');
	// P1：夹具不再合成 `patched` 行——旧字段（budget / usage 等）不在白名单里，翻译只写
	// 能走通的最短序列；真数据由 scripts/migrate-hub-minimal-tasks.mjs 负责（有独立回归）。
	assert.deepEqual(lines.map((event) => event.kind), ['created', 'started', 'reported', 'closing', 'closed']);
	assert.equal(legacy.history[0].s, 'queued', '首条是 created 的投影（从哪来）');
	assert.equal(legacy.history.at(-1).s, 'done', 'status = 末条');
	assert.equal(legacy.history.at(-1).t, 1700000009000, '落地时间用盘上的 endedAt');
	assert.equal(legacy.status, legacy.history.at(-1).s, '两个字段不打架');
	// P1：`outcome` 三元组已删——终态就是末条 closed 的投影（status=done），不再另存一份判断。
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

await ok('判断 + 事实 → 生效状态：每一步只有一条派生值（结构 / 判断 / 任务事实）', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '逐步判断', delivery: 'git' });
	const statusOf = async (stepId) =>
		(await planStore.getPlan(plan.id)).steps.find((step) => step.id === stepId).status;
	// 没任务、没判断 → pending。
	assert.deepEqual(
		(await planStore.getPlan(plan.id)).steps.map((step) => step.status),
		['pending', 'pending', 'pending', 'pending', 'pending'],
		'新建计划每步都是 pending（没人判、没有任务）',
	);

	// 任务事实：develop 派一个、跑起来 → running。
	const task = await newTask('开发');
	await taskStore.patchTask(task.id, { planId: plan.id, stepId: 'develop' });
	await taskStore.transition(task.id, 'running');
	assert.equal(await statusOf('develop'), 'running', '任务在跑 → running');

	// 事实比判断强：判 accepted 也不能把 running 写成 done。
	const judgedWhileRunning = await updatePlan(plan.id, {
		step: 'develop',
		acceptance: 'accepted',
		evidence: ['commit abc1234'],
	});
	assert.equal(judgedWhileRunning.steps.find((step) => step.id === 'develop').status, 'running', '事实比判断强');
	assert.equal(judgedWhileRunning.steps.find((step) => step.id === 'develop').acceptance.state, 'accepted');

	// 任务干完 → 判断已 accepted → done（P1：done 前先写 closing 标记）。
	await taskStore.transition(task.id, 'closing', {});
	await taskStore.transition(task.id, 'done');
	assert.equal(await statusOf('develop'), 'done', '任务 done + 判断 accepted → done');

	// 没任务的步：只看判断。rejected → blocked；waived → skipped。
	await updatePlan(plan.id, { step: 'merge', acceptance: 'rejected', reason: 'PR 冲突' });
	assert.equal(await statusOf('merge'), 'blocked', '没任务 + rejected → blocked');
	await updatePlan(plan.id, { step: 'cleanup', acceptance: 'waived', reason: '这次不清场' });
	assert.equal(await statusOf('cleanup'), 'skipped', 'waived 是判断，skipped 是生效状态');

	// 判断只能逐条给：没判的步仍然是 pending（不互相传染）。
	assert.deepEqual(
		(await planStore.getPlan(plan.id)).steps.filter((step) => step.acceptance.state === 'pending').map((step) => step.id).sort(),
		['accept', 'dispatch'],
	);
	await rejectionCode(() => updatePlan(plan.id, { step: 'accept', acceptance: 'pending' }), 'E_PLAN_ACCEPTANCE');
});

await ok('PlanView 契约：同一份（结构 + 判断 + 任务事实）在 read / listPlanViews 里算出来的一样', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '视图契约', delivery: 'git' });
	// 干完的任务 → done 1
	const finished = await newTask('干完');
	await taskStore.patchTask(finished.id, { planId: plan.id, stepId: 'develop' });
	await taskStore.transition(finished.id, 'running');
	await taskStore.transition(finished.id, 'closing', {});
	await taskStore.transition(finished.id, 'done');
	// 交卷后被取消（取消之前有 reported）→ cancelledAfterReport 1
	const reported = await newTask('被打断');
	await taskStore.patchTask(reported.id, { planId: plan.id, stepId: 'merge' });
	await taskStore.transition(reported.id, 'running');
	await taskStore.transition(reported.id, 'reported');
	await taskStore.transition(reported.id, 'cancelled');
	await updatePlan(plan.id, { step: 'develop', acceptance: 'accepted', evidence: ['commit abc1234'] });

	// /api/hub 走的这条读路径：listPlanViews（新名字与 listPlans 同一个形状）。
	const view = (await planStore.listPlanViews({ limit: 50 })).find((item) => item.id === plan.id);
	assert.ok(view, 'listPlanViews 要能拿到计划');
	const develop = view.steps.find((step) => step.id === 'develop');
	assert.equal(develop.progress.phase, 'settled');
	assert.equal(develop.progress.counts.done, 1, '任务 done → counts.done = 1');
	assert.deepEqual(
		develop.progress.tasks.map((row) => [row.id, row.outcomeClass]),
		[[finished.id, 'settled']],
	);
	assert.equal(develop.acceptance.state, 'accepted', '判断是折叠出来的，视图直接带出来');
	assert.equal(develop.status, 'done');
	const merge = view.steps.find((step) => step.id === 'merge');
	assert.equal(merge.progress.counts.cancelledAfterReport, 1, 'cancelled 前有 reported → cancelledAfterReport = 1');
	assert.equal(merge.progress.counts.cancelledBare, 0);
	assert.equal(merge.status, 'blocked', '取消也是事实（没做成）→ blocked');
	assert.equal(merge.acceptance.state, 'pending', '没人下判断就是 pending');
	// 没任务的步骤降级成 idle，不伪造事实。
	assert.equal(view.steps.find((step) => step.id === 'dispatch').progress.phase, 'idle');

	// 两处同口径：read 用的进度表和视图的 counts 必须一模一样。
	const readProgress = await planStore.planStepProgress(await planStore.getPlan(plan.id));
	assert.deepEqual(readProgress.get('merge').counts, merge.progress.counts, '视图与 read 的投影一致');
});

await ok('update 语义：status / planStatus 报 E_PLAN_DERIVED，override 报 E_PLAN_OVERRIDE，verify/note 仍可写', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '写入收紧', delivery: 'shared' });
	const derivedError = await rejectionCode(() => updatePlan(plan.id, { step: 'develop', status: 'done' }), 'E_PLAN_DERIVED');
	assert.match(derivedError.message, /acceptance/, derivedError.message);
	await rejectionCode(() => updatePlan(plan.id, { planStatus: 'blocked' }), 'E_PLAN_DERIVED');
	await rejectionCode(
		() => updatePlan(plan.id, { step: 'develop', override: { status: 'done' } }),
		'E_PLAN_OVERRIDE',
	);
	// evidence 是判断的依据：单独写会被拒（不许在步上留第二份）。
	await rejectionCode(() => updatePlan(plan.id, { step: 'develop', evidence: ['commit abc1234'] }), 'E_PLAN_EVIDENCE');
	const written = await updatePlan(plan.id, { step: 'develop', verify: 'npm test', note: '判据写清' });
	const step = written.steps.find((item) => item.id === 'develop');
	assert.equal(step.verify, 'npm test');
	assert.equal(step.note, '判据写清');
	// 证据跟着判断走。
	const accepted = await updatePlan(plan.id, {
		step: 'develop',
		acceptance: 'accepted',
		evidence: ['commit abc1234'],
	});
	assert.deepEqual(accepted.steps.find((item) => item.id === 'develop').acceptance.evidence, ['commit abc1234']);
	// 工具层同一套：传 status / taskId 直接失败，不悄悄忽略。
	const tool = toolOf();
	await assert.rejects(
		() => tool.execute('x', { op: 'update', plan: plan.id, step: 'develop', status: 'done' }),
		/E_PLAN_DERIVED|状态不可手写/,
	);
	const currentRev = (await planStore.getPlan(plan.id)).rev;
	await assert.rejects(
		() => tool.execute('x', { op: 'update', plan: plan.id, step: 'develop', taskId: 't-abc123', rev: currentRev }),
		/计划不再绑定任务|E_PLAN_TASK/,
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
	assert.doesNotMatch(error.message, /cleanup/, '资源已空的 cleanup 步不再要求人下判断');
	for (const id of ['develop', 'accept']) {
		await updatePlan(plan.id, { step: id, acceptance: 'accepted', evidence: ['看过'] });
	}
	const closed = await closePlan(plan.id, { outcome: 'done', reason: '全部判过', by: 'main', actorSessionId: 'web-main' });
	const cleanupStep = closed.steps.find((step) => step.id === 'cleanup');
	assert.equal(cleanupStep.acceptance.state, 'waived', 'cleanup 步按事实记 waived（by system）');
	assert.equal(cleanupStep.acceptance.by, 'system');
	assert.equal(cleanupStep.status, 'skipped', '资源已空 → cleanup 步生效 skipped（不需要人下判断）');
	// 关的那一刻只落两条判断：close + cleanup（没有进度快照）。
	const lines = readFileSync(join(process.env.PI_HUB_DIR, 'plans', plan.id, 'judgments.jsonl'), 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	const kinds = lines.map((entry) => entry.kind);
	assert.deepEqual(kinds.slice(-2), ['cleanup', 'close'], `最后两条是 cleanup / close：${kinds.join(',')}`);
	assert.equal('derivedAtClose' in closed.close, false, '不落进度快照（读时重算）');
	assert.equal(closed.close.cleanup.baseHead, null, '清理账来自 cleanup 判断');
});

await ok('close 前置：还有 running / reported 任务 → E_PLAN_OPEN_TASKS', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '任务还开着', delivery: 'shared' });
	const task = await newTask('还没交卷');
	await taskStore.patchTask(task.id, { planId: plan.id, stepId: 'develop' });
	await taskStore.transition(task.id, 'running');
	// 判断先给全（任务还开着时判断也可以是 accepted），这样才测得到「任务没关」这条前置。
	for (const id of ['dispatch', 'develop', 'accept']) {
		await updatePlan(plan.id, { step: id, acceptance: 'accepted', evidence: ['commit 1'] });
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
	// 任务收口 + 判断补上，就能关（P1：closing 是内部标记，公开状态仍是 running——直接补 done）。
	await taskStore.transition(task.id, 'closing', {});
	await taskStore.transition(task.id, 'done');
	const closed = await closePlan(plan.id, { outcome: 'done', reason: '任务收口了', by: 'main', actorSessionId: 'web-main' });
	assert.equal(closed.close.outcome, 'done');
	assert.equal(closed.steps.find((step) => step.id === 'develop').progress.counts.done, 1, '读时能数到那个 done');
});

await ok('hub_accept：写所属 step 的判断（by main），任务 done + 判断 accepted → 步 done', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '验收写判断', delivery: 'shared' });
	const task = await newTask('交卷');
	// 任务 → 步骤的绑定字段（生产里是 hub_spawn 写的）：hub_accept 靠它找所属 step。
	await taskStore.patchTask(task.id, { planId: plan.id, stepId: 'develop' });
	await taskStore.transition(task.id, 'running');
	await taskStore.transition(task.id, 'reported', { error: null });
	// 让 step 有可核对的说明（develop 判 accepted 要求有 evidence 或 note）。
	await updatePlan(plan.id, { step: 'develop', note: 'commit abc1234' });
	const accepted = await hubAccept.acceptTask(task.id, { sessionId: caller.sessionId });
	assert.equal(accepted.status, 'done');
	const after = await planStore.getPlan(plan.id);
	const step = after.steps.find((item) => item.id === 'develop');
	assert.equal(step.acceptance.state, 'accepted');
	assert.equal(step.acceptance.by, 'main');
	assert.equal(step.status, 'done');
	// 事实层：验收是主脑的动作（by=main + reason）。
	assert.equal(accepted.history.at(-1).by, 'main');
	assert.match(String(accepted.history.at(-1).reason), /hub_accept/);
	// 读路径把进度摆出来（step.progress 从事实投影，不落盘）。
	const read = await toolOf().execute('x', { op: 'read', plan: plan.id });
	assert.match(read.content[0].text, /进度：settled（done 1/, read.content[0].text);
});

await ok('任务事实迁移脚本：dry-run 不落盘；--write 落盘且备份；二次执行 changed: []', async () => {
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

	const script = join(root, 'scripts/hub-plan-status-migrate.mjs');
	const childEnv = { ...process.env, PI_HUB_DIR: fixtureHub, PI_ARCHIVE_DIR: join(sandbox, 'migrate-archive') };
	const dry = execFileSync(process.execPath, [script, '--runtime', fixture], { encoding: 'utf8', env: childEnv });
	assert.match(dry, /\[task\] t-old000001/, dry);
	assert.match(dry, /dry-run：没有写盘/, dry);
	const untouched = JSON.parse(readFileSync(join(fixtureTasks, 't-old000001.json'), 'utf8'));
	assert.equal(untouched.history, undefined, 'dry-run 不写 history');

	const wrote = execFileSync(process.execPath, [script, '--runtime', fixture, '--write'], { encoding: 'utf8', env: childEnv });
	assert.match(wrote, /已写/, wrote);
	const taskRaw = JSON.parse(readFileSync(join(fixtureTasks, 't-old000001.json'), 'utf8'));
	assert.equal(taskRaw.history.length, 1);
	assert.equal(taskRaw.history[0].by, 'migrated');
	assert.equal(taskRaw.history[0].s, 'done');
	assert.ok(
		readdirSync(join(sandbox, 'migrate-archive')).some((name) => name.startsWith('t-old000001.json.')),
		'写前要有备份',
	);

	// 幂等：再跑一次（write）什么都不改。
	const again = execFileSync(process.execPath, [script, '--runtime', fixture, '--write'], { encoding: 'utf8', env: childEnv });
	assert.match(again, /changed: \[\]/, again);
	assert.equal(JSON.parse(readFileSync(join(fixtureTasks, 't-old000001.json'), 'utf8')).history.length, 1);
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
