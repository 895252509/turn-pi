#!/usr/bin/env node
/**
 * 回归检查：效率统计（metrics.jsonl + 四维聚合 + 报表）。
 *
 *   node scripts/check-hub-metrics.mjs
 *
 * 锁六件事：
 *   1. 任务进终态才写、一个任务一行（内存里重复调用 + 换进程重启都不重复写）；
 *   2. 脏行跳过并计数，坏数据不拖垮报表；
 *   3. 四维聚合（agent / stage / stepId / planId）与手算一致，缺 tokens / activeMs=0 不进均值；
 *   4. 行字段对得上任务（tokens / calls / activeMs / wallMs / rejects / budgetFlags）；
 *   5. `report-hub-metrics.mjs --json` 输出可解析，人读模式不报错；
 *   6. 跑到一半 cancel：进终态前先结算 activeMs（不是 0），缺值显示 `—` 而不是 0.0m / NaN。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-metrics-'));
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_MCP = '0';
mkdirSync(process.env.PI_RUNTIME_DIR, { recursive: true });

const hubMetrics = await import(join(root, 'server/hub/metrics.ts'));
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

	const filtered = JSON.parse(run(['--json', '--days', '7', '--agent', 'agent-a2', '--stage', 'merge']));
	assert.equal(filtered.total, 1, '--agent / --stage 要真的过滤');
	assert.equal(filtered.agent[0].key, 'agent-a2');

	const human = run(['--days', '7']);
	assert.match(human, /按岗位（CARD）/);
	assert.match(human, /按阶段（stage）/);
	assert.match(human, /按步骤（stepId）/);
	assert.match(human, /按计划（planId）/);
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

rmSync(dir, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项未通过：`);
	for (const name of failures) console.error(' -', name);
	process.exit(1);
}
console.log(`\n全部通过（${passed} 项）`);
