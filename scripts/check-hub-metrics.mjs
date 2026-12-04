#!/usr/bin/env node
/**
 * 回归检查：效率统计（metrics.jsonl + 四维聚合 + 报表）。
 *
 *   node scripts/check-hub-metrics.mjs
 *
 * 锁七件事：
 *   1. 任务进终态才写、一个任务一行（内存里重复调用 + 换进程重启都不重复写）；
 *   2. 脏行跳过并计数，坏数据不拖垮报表；
 *   3. 四维聚合（agent / stage / stepId / planId）与手算一致，缺 tokens / activeMs=0 不进均值；
 *   4. 行字段对得上任务（tokens / calls / activeMs / wallMs / rejects / budgetFlags）；
 *   5. `report-hub-metrics.mjs --json` 输出可解析，人读模式不报错；
 *   6. 跑到一半 cancel：进终态前先结算 activeMs（不是 0），缺值显示 `—` 而不是 0.0m / NaN。
 *   7. 根计划维度：`rootPlanIdFor` 沿父链解析（链长 3 / 环 / 父已关闭）、旧行兼容、
 *      子计划的消耗归到根的桶里，报表多一张「按根计划」表；
 *   8. 5.2：冻结后直接取消 → `pausedMs` 补上冻结段，`elapsedMs = endedAt − startedAt − pausedMs`
 *      不含冻结段（写进 metrics.jsonl 的那一行也要是结算后的值）。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-metrics-'));
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_MCP = '0';
mkdirSync(process.env.PI_RUNTIME_DIR, { recursive: true });

const hubMetrics = await import(join(root, 'server/hub/metrics.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));
const hubPlans = await import(join(root, 'server/hub/plan-store.ts'));
const plansDir = join(process.env.PI_HUB_DIR, 'plans');

/** 直接写计划 json（绕过 createPlan：测试要造环、造已关闭的父计划）。 */
/**
 * 写一份计划**结构**（`plans/<id>/plan.json`）：状态不落盘，所以漏斗只需要结构 + 父链；
 * 关闭状态靠 `judgments.jsonl` 里的 close 判断（metrics 的根计划解析不看它，但保持格式一致）。
 */
function writePlan(id, extra = {}) {
	const dir = join(plansDir, id);
	mkdirSync(dir, { recursive: true });
	const { close, ...rest } = extra;
	writeFileSync(
		join(dir, 'plan.json'),
		`${JSON.stringify(
			{
				v: 1,
				id,
				parentSessionId: 'web-main',
				goal: `测试计划 ${id}`,
				delivery: 'git',
				parentPlanId: null,
				parentStepId: null,
				supersedesPlanId: null,
				createdAt: Date.now(),
				updatedAt: Date.now(),
				createdBy: null,
				context: null,
				template: 'git',
				rootPlanId: id,
				rev: 1,
				nudgeAt: null,
				steps: [{ id: 'step-1', title: '开发', kind: 'develop', owner: 'worker', dependsOn: [], criteria: [], verify: '', note: '' }],
				...rest,
			},
			null,
			2,
		)}\n`,
		'utf8',
	);
	if (close) {
		writeFileSync(
			join(dir, 'judgments.jsonl'),
			`${JSON.stringify({ kind: 'close', outcome: close.outcome, reason: close.reason, by: close.by, at: close.at, rev: 2 })}\n`,
			'utf8',
		);
	}
}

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

const parent = { sessionId: 'web-main', taskId: null };
// 报表按「最近 N 天」过滤，所以造数据用当前时间往回退一点，不要写死某个历史时刻。
let clock = Date.now() - 3_600_000;
const nextNow = () => (clock += 1_000);

/** 造一个直接落终态的任务（跳过收尾流水线，只测记账）。 */
async function terminalTask(input) {
	const createdAt = nextNow();
	const task = await hubStore.createTask({
		goal: input.goal,
		agent: input.agent,
		parent,
		stage: input.stage ?? 'develop',
		planId: input.planId ?? null,
		stepId: input.stepId ?? null,
		workspaceId: input.workspaceId ?? null,
		now: createdAt,
	});
	await hubStore.transition(task.id, 'running', { sessionId: `s-${task.id}` }, nextNow());
	await hubStore.patchTask(task.id, {
		activeMs: input.activeMs ?? 0,
		usage: { tokens: input.tokens ?? null, calls: input.calls ?? 0 },
		rejects: input.rejects ?? 0,
		...(input.closing ? { closing: input.closing } : {}),
		...(input.budgetFlags ? { budgetFlags: input.budgetFlags } : {}),
	});
	await hubStore.transition(task.id, input.status ?? 'done', {}, nextNow());
	return hubStore.getTask(task.id);
}

const a1done = await terminalTask({
	goal: 'a1 一单',
	agent: 'agent-a1',
	stepId: 'step-1',
	planId: 'p-metrics-0001',
	tokens: 1_000,
	calls: 4,
	activeMs: 60_000,
	budgetFlags: { overTokens: true, firstSeenAt: clock - 5_000 },
});
const a1done2 = await terminalTask({
	goal: 'a1 二单',
	agent: 'agent-a1',
	stepId: 'step-1',
	planId: 'p-metrics-0001',
	tokens: 2_000,
	calls: 2,
	activeMs: 120_000,
});
const a2failed = await terminalTask({
	goal: 'a2 失败单',
	agent: 'agent-a2',
	stage: 'merge',
	stepId: 'step-2',
	tokens: null,
	calls: 1,
	activeMs: 30_000,
	status: 'failed',
});
const a2cancelled = await terminalTask({
	goal: 'a2 取消单',
	agent: 'agent-a2',
	stage: 'cleanup',
	stepId: 'step-3',
	tokens: 3_000,
	calls: 3,
	activeMs: 60_000,
	status: 'cancelled',
	rejects: 2,
	closing: { step: 'merge', retries: 0, data: { steps: [{ step: 'merge', ms: 1_200 }] } },
});

function readLines() {
	return readFileSync(hubMetrics.METRICS_FILE, 'utf8').trimEnd().split('\n');
}

await ok('终态写一行：字段与任务对得上，非终态不写', async () => {
	const lines = readLines();
	assert.equal(lines.length, 4, '四个终态任务四行');
	const rows = lines.map((line) => JSON.parse(line));
	const row = rows.find((item) => item.taskId === a1done.id);
	assert.equal(row.v, 1);
	assert.equal(row.agent, 'agent-a1');
	assert.equal(row.stage, 'develop');
	assert.equal(row.stepId, 'step-1');
	assert.equal(row.planId, 'p-metrics-0001');
	assert.equal(row.status, 'done');
	assert.equal(row.tokens, 1_000);
	assert.equal(row.calls, 4);
	assert.equal(row.activeMs, 60_000);
	assert.ok(row.wallMs >= 2_000, 'wallMs = endedAt - createdAt');
	assert.equal(row.budgetFlags.overTokens, true);
	const failed = rows.find((item) => item.taskId === a2failed.id);
	assert.equal(failed.tokens, null, '没有可信用量就是 null，不是 0');
	assert.equal(failed.status, 'failed');
	const cancelled = rows.find((item) => item.taskId === a2cancelled.id);
	assert.equal(cancelled.rejects, 2);
	assert.deepEqual(cancelled.closingSteps, [{ step: 'merge', ms: 1_200 }], '收尾轨迹有就带上');

	// 非终态不写：建一个 running 任务，行数不变。
	const running = await hubStore.createTask({ goal: '还在跑', agent: 'agent-a1', parent, now: nextNow() });
	await hubStore.transition(running.id, 'running', {}, nextNow());
	assert.equal(readLines().length, 4, 'running 不该记账');
});

await ok('按 taskId 幂等：内存重复调用 + 换进程重启都不重复写', async () => {
	assert.equal(await hubMetrics.recordMetric(a1done), false, '已经写过就返回 false');
	assert.equal(readLines().length, 4);

	const task = await hubStore.getTask(a1done2.id);
	const code = `
		const metrics = await import(${JSON.stringify(join(root, 'server/hub/metrics.ts'))});
		const wrote = await metrics.recordMetric(JSON.parse(process.env.METRIC_TASK));
		console.log(JSON.stringify({ wrote }));
	`;
	const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
		cwd: root,
		env: { ...process.env, METRIC_TASK: JSON.stringify(task) },
		encoding: 'utf8',
	});
	assert.deepEqual(JSON.parse(out.trim()), { wrote: false }, '新进程读到盘上已有一行，也要拒绝重复写');
	assert.equal(readLines().length, 4);
});

await ok('脏行跳过并计数，不影响正常行', async () => {
	appendFileSync(hubMetrics.METRICS_FILE, 'not json\n{"status":"done"}\n', 'utf8');
	const { rows, skipped } = await hubMetrics.readMetrics();
	assert.equal(rows.length, 4, '正常行一条不少');
	assert.equal(skipped, 2, '两行脏数据要计数');
});

await ok('四维聚合与手算一致（缺 tokens 不进均值）', async () => {
	const { rows } = await hubMetrics.readMetrics();
	const summary = hubMetrics.summarize(rows);
	assert.equal(summary.total, 4);

	const byAgent = new Map(summary.agent.map((bucket) => [bucket.key, bucket]));
	const a1 = byAgent.get('agent-a1');
	assert.equal(a1.tasks, 2);
	assert.equal(a1.done, 2);
	assert.equal(a1.successRate, 1);
	assert.equal(a1.tokens, 3_000);
	assert.equal(a1.tokensMean, 1_500);
	assert.equal(a1.callsMean, 3);
	assert.equal(a1.activeMsMean, 90_000);
	assert.equal(a1.tokensPerMinute, 1_000, '3000 tokens / 3 分钟');
	assert.equal(a1.rejects, 0);

	const a2 = byAgent.get('agent-a2');
	assert.equal(a2.tasks, 2);
	assert.equal(a2.done, 0);
	assert.equal(a2.failed, 1);
	assert.equal(a2.cancelled, 1);
	assert.equal(a2.successRate, 0);
	assert.equal(a2.tokens, 3_000, '缺 tokens 的那单不进 token 总和');
	assert.equal(a2.tokensMean, 3_000, '均值只按有 tokens 的一单算，不是 1500');
	assert.equal(a2.callsMean, 2);
	assert.equal(a2.activeMsMean, 45_000);
	assert.equal(a2.tokensPerMinute, 3_000, '3000 tokens / 1 分钟');
	assert.equal(a2.rejects, 2);

	const byStage = new Map(summary.stage.map((bucket) => [bucket.key, bucket]));
	assert.equal(byStage.get('develop').tasks, 2);
	assert.equal(byStage.get('merge').tokensMean, null, '一个可信数字都没有时是 null，不是 0');
	assert.equal(byStage.get('merge').tokensPerMinute, null);
	assert.equal(byStage.get('cleanup').tasks, 1);

	const byStep = new Map(summary.stepId.map((bucket) => [bucket.key, bucket]));
	assert.equal(byStep.get('step-1').tasks, 2);
	assert.equal(byStep.get('step-2').tasks, 1);
	assert.equal(byStep.get('step-3').tasks, 1);

	const byPlan = new Map(summary.planId.map((bucket) => [bucket.key, bucket]));
	assert.equal(byPlan.get('p-metrics-0001').tasks, 2);
	assert.equal(byPlan.get('（未填）').tasks, 2, '没有 planId 的归到「（未填）」，不是丢掉');
});

await ok('report-hub-metrics.mjs：--json 可解析，人读模式不报错', async () => {
	const run = (args) =>
		execFileSync(process.execPath, [join(root, 'scripts/report-hub-metrics.mjs'), ...args], {
			cwd: root,
			env: { ...process.env },
			encoding: 'utf8',
		});
	const parsed = JSON.parse(run(['--json']));
	assert.equal(parsed.days, 30);
	assert.equal(parsed.total, 4);
	assert.equal(parsed.skipped, 2);
	assert.equal(parsed.agent.length, 2);
	assert.equal(parsed.recent.length, 4, '明细最多 10 条，这里 4 条');
	assert.ok(Array.isArray(parsed.rootPlanId), '--json 也要带根计划维度');

	const filtered = JSON.parse(run(['--json', '--days', '7', '--agent', 'agent-a2', '--stage', 'merge']));
	assert.equal(filtered.total, 1, '--agent / --stage 要真的过滤');
	assert.equal(filtered.agent[0].key, 'agent-a2');

	const human = run(['--days', '7']);
	assert.match(human, /按岗位（CARD）/);
	assert.match(human, /按阶段（stage）/);
	assert.match(human, /按步骤（stepId）/);
	assert.match(human, /按计划（planId）/);
	assert.match(human, /按根计划（rootPlanId）/, '第五张表：子计划的消耗要能归到根');
	assert.match(human, /最近 10 条明细/);
	assert.match(human, /跳过 2 行脏数据/);
	assert.doesNotMatch(human, /NaN|Infinity/, '算不出来就留白，不能拿 NaN / Infinity 冒充数字');
});

await ok('cancel 进终态：正在跑的那一轮结算进 activeMs，缺值不算成 0', async () => {
	// 1) 跑到一半被 cancel：这一段时长必须并进 activeMs（旧代码记成 0）。
	const runningTask = await hubStore.createTask({ goal: '跑一半取消', agent: 'agent-cancel', parent, now: nextNow() });
	await hubStore.transition(runningTask.id, 'running', {}, nextNow());
	const turnStart = nextNow();
	await hubStore.startTurn(runningTask.id, turnStart);
	const cancelled = await hubStore.transition(runningTask.id, 'cancelled', {}, turnStart + 120_000);
	assert.equal(cancelled.turnStartedAt, null, '进终态要清掉起跑时间');
	assert.equal(cancelled.activeMs, 120_000, 'cancel 之前那一轮不能白跑');

	// 幂等：起跑时间已清空，再结算一次不重复累加。
	await hubStore.endTurn(runningTask.id, turnStart + 240_000);
	assert.equal((await hubStore.getTask(runningTask.id)).activeMs, 120_000, '重复结算不能重复累加');

	// 落进 metrics.jsonl 的也是结算后的值，不是 0。
	const { rows } = await hubMetrics.readMetrics();
	const row = rows.find((item) => item.taskId === runningTask.id);
	assert.equal(row.status, 'cancelled');
	assert.equal(row.activeMs, 120_000);

	// 2) 一单从头到尾没过 turn（activeMs=0）：报表占位符，不能写成 0.0m / 0/m。
	const quick = await hubStore.createTask({ goal: '没起跑就取消', agent: 'agent-untimed', parent, now: nextNow() });
	const quickCancelled = await hubStore.transition(quick.id, 'cancelled', {}, nextNow());
	assert.equal(quickCancelled.activeMs, 0);
	const human = execFileSync(
		process.execPath,
		[join(root, 'scripts/report-hub-metrics.mjs'), '--agent', 'agent-untimed'],
		{ cwd: root, env: { ...process.env }, encoding: 'utf8' },
	);
	assert.doesNotMatch(human, /NaN|Infinity|0\.0m|\d\/m/, '缺值不能变成 0.0m / 0/m');
	const line = human.split('\n').find((text) => text.trim().startsWith('agent-untimed'));
	assert.ok(line, 'agent-untimed 要有自己一行');
	assert.ok((line.match(/—/g) ?? []).length >= 3, `tokens/任务、tokens/分钟、active 均值都该是占位符：${line}`);
});

await ok('5.2 冻结→取消：pausedMs 补上冻结段，elapsedMs 扣掉冻结（数字相加 = 墙钟）', async () => {
	// 夹具：跑了 90s 的墙钟里，最后 21679ms 是冻结（同 V1 实测 t-mwyt1ty5-b43f），然后被取消。
	const task = await hubStore.createTask({ goal: '冻着取消', agent: 'agent-freeze', parent, now: nextNow() });
	await hubStore.transition(task.id, 'running', {}, nextNow());
	const pausedAt = nextNow();
	await hubStore.patchTask(task.id, { startedAt: pausedAt - 90_000, activeMs: 90_000 });
	await hubStore.transition(task.id, 'paused', { pausedAt }, pausedAt);
	const cancelledAt = pausedAt + 21_679;
	const cancelled = await hubStore.transition(task.id, 'cancelled', {}, cancelledAt);
	assert.equal(cancelled.pausedAt, null, '取消后不该还写着冻结时间戳');
	assert.equal(cancelled.pausedMs, 21_679, '冻结段要并进 pausedMs（修前是 0）');

	const row = JSON.parse(readLines().at(-1));
	assert.equal(row.taskId, task.id);
	assert.equal(row.status, 'cancelled');
	assert.equal(row.pausedMs, 21_679);
	assert.equal(row.elapsedMs, 90_000, 'elapsedMs = endedAt − startedAt − pausedMs');
	assert.equal(row.pausedMs + row.elapsedMs, cancelled.endedAt - cancelled.startedAt, '两段相加 = 墙钟');
});

/* ------------------------------ 根计划维度（E1） ------------------------------ */

await ok('rootPlanIdFor：链长 3 解析到顶，父计划已关闭仍能解析', async () => {
	writePlan('p-chain-root', { rootPlanId: 'p-chain-root' });
	writePlan('p-chain-mid', {
		parentPlanId: 'p-chain-root',
		parentStepId: 'step-1',
		rootPlanId: 'p-chain-root',
		close: { outcome: 'done', reason: '做完关了', evidence: [], derivedAtClose: null, by: 'main', at: clock },
	});
	writePlan('p-chain-leaf', {
		parentPlanId: 'p-chain-mid',
		parentStepId: 'step-1',
		rootPlanId: 'p-chain-root',
	});
	await hubPlans.loadPlans();
	assert.equal(hubPlans.rootPlanIdFor('p-chain-leaf'), 'p-chain-root', 'hierarchical 三级要走到顶');
	assert.equal(hubPlans.rootPlanIdFor('p-chain-mid'), 'p-chain-root');
	assert.equal(hubPlans.rootPlanIdFor('p-chain-root'), 'p-chain-root', '顶层计划根 = 自己');
	assert.equal(hubPlans.rootPlanIdFor('p-not-exist'), null, '不认识的计划：null，调用方退回自己');
	// 关闭不改变父子关系：mid 已关闭（close.outcome 存在），leaf 仍能走到 root。
	assert.ok((await hubPlans.getPlan('p-chain-mid')).close?.outcome === 'done', 'mid 确实是已关闭的父计划');
});

await ok('rootPlanIdFor：环（A→B→A / 自己指自己）不抛、不死循环、重复解析稳定', async () => {
	writePlan('p-cycle-a', { parentPlanId: 'p-cycle-b', parentStepId: 'step-1' });
	writePlan('p-cycle-b', { parentPlanId: 'p-cycle-a', parentStepId: 'step-1' });
	writePlan('p-cycle-self', { parentPlanId: 'p-cycle-self', parentStepId: 'step-1' });
	await hubPlans.loadPlans();
	// 环里无论停在哪，返回值必须是环成员之一，且重复调用一致。
	const fromA = hubPlans.rootPlanIdFor('p-cycle-a');
	assert.ok(['p-cycle-a', 'p-cycle-b'].includes(fromA), `环里要停在环成员上：${fromA}`);
	assert.equal(hubPlans.rootPlanIdFor('p-cycle-a'), fromA, '同一个起点重复解析结果稳定');
	assert.equal(hubPlans.rootPlanIdFor('p-cycle-self'), 'p-cycle-self', '自己指自己：停在它自己');
	assert.equal(hubPlans.rootPlanIdFor('p-cycle-b'), 'p-cycle-a', '反向起点也停住，不转圈');
});

await ok('旧行兼容：缺 rootPlanId 读作 planId（planId 也没就是 null）', async () => {
	const base = {
		v: 1,
		agent: 'agent-old',
		workspaceId: null,
		delivery: 'shared',
		stage: 'develop',
		stepId: 'step-old',
		title: '旧行',
		status: 'done',
		depth: 0,
		tokens: 500,
		calls: 1,
		activeMs: 60_000,
		wallMs: 60_000,
		rejects: 0,
		createdAt: clock - 1_000,
		endedAt: clock,
		budgetFlags: null,
	};
	appendFileSync(hubMetrics.METRICS_FILE, `${JSON.stringify({ ...base, taskId: 't-old-with-plan', planId: 'p-metrics-0001' })}\n`, 'utf8');
	appendFileSync(hubMetrics.METRICS_FILE, `${JSON.stringify({ ...base, taskId: 't-old-no-plan', planId: null })}\n`, 'utf8');
	const { rows } = await hubMetrics.readMetrics();
	assert.equal(rows.find((row) => row.taskId === 't-old-with-plan').rootPlanId, 'p-metrics-0001');
	assert.equal(rows.find((row) => row.taskId === 't-old-no-plan').rootPlanId, null);
	// 历史行本身没被重写：盘上还是没这个字段。
	const raw = readFileSync(hubMetrics.METRICS_FILE, 'utf8')
		.trimEnd()
		.split('\n')
		.filter((text) => text.trim().startsWith('{')) // 前面故意留了两行脏数据
		.map((text) => JSON.parse(text))
		.find((row) => row.taskId === 't-old-with-plan');
	assert.equal('rootPlanId' in raw, false, '不重写 metrics.jsonl 历史行');
});

await ok('根计划桶：子计划的 tokens 归到根（父子两行合并），planId 维度保持单列', async () => {
	writePlan('p-root-tokens');
	writePlan('p-child-tokens', {
		parentPlanId: 'p-root-tokens',
		parentStepId: 'step-1',
		rootPlanId: 'p-root-tokens',
	});
	await hubPlans.loadPlans();
	const rootTask = await terminalTask({
		goal: '根计划一单',
		agent: 'agent-root',
		planId: 'p-root-tokens',
		stepId: 'step-1',
		tokens: 1_000,
		calls: 1,
		activeMs: 60_000,
	});
	const childTask = await terminalTask({
		goal: '子计划一单',
		agent: 'agent-child',
		planId: 'p-child-tokens',
		stepId: 'step-1',
		tokens: 2_000,
		calls: 1,
		activeMs: 60_000,
	});
	const { rows } = await hubMetrics.readMetrics();
	assert.equal(rows.find((row) => row.taskId === rootTask.id).rootPlanId, 'p-root-tokens');
	assert.equal(rows.find((row) => row.taskId === childTask.id).rootPlanId, 'p-root-tokens', '子计划行要标到根');

	const summary = hubMetrics.summarize(rows);
	const rootBucket = summary.rootPlanId.find((bucket) => bucket.key === 'p-root-tokens');
	assert.ok(rootBucket, '根计划要有自己的桶');
	assert.equal(rootBucket.tasks, 2, '父子两行合并到一个根桶');
	assert.equal(rootBucket.tokens, 3_000, '子计划的 tokens 归到根');
	const childBucket = summary.planId.find((bucket) => bucket.key === 'p-child-tokens');
	assert.equal(childBucket.tasks, 1, 'planId 维度不变：子计划仍单列');
	assert.equal(childBucket.tokens, 2_000);

	// 第五张表：父计划那行要出现，且不是一张空表。
	const human = execFileSync(process.execPath, [join(root, 'scripts/report-hub-metrics.mjs'), '--days', '1'], {
		cwd: root,
		env: { ...process.env },
		encoding: 'utf8',
	});
	const rootTable = human.slice(human.indexOf('按根计划（rootPlanId）'));
	assert.ok(rootTable.length > 0, '要有按根计划这张表');
	assert.match(rootTable, /p-root-tokens/);
});

rmSync(dir, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项未通过：`);
	for (const name of failures) console.error(' -', name);
}

await reportGate({
	name: 'check-hub-metrics',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项未通过` : `\n全部通过（${passed} 项）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n全部通过（${passed} 项）` },
});
