#!/usr/bin/env node
/**
 * 回归检查：任务的 active time 账本（P3-1）。
 *
 *   node scripts/check-hub-budget.mjs
 *
 * 为什么要它：预算以前按 `now - startedAt` 算，等于「墙上挂了多久」。
 * 于是等答案（`waiting`）、等审批（cred_use 挂着人没点）、进程停机，
 * 都在烧预算 —— 人去吃个饭，任务就被判超时。这里锁三件事：
 *
 *   1. 只有 turn 真的在跑才计时（turn 事件 → settle 并入 activeMs）；
 *   2. 超时判定读 activeMs，不读墙钟；
 *   3. 重启对账保留已结算的 activeMs，丢掉停机时那一轮。
 *
 * 退出码：任何断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';
import { writeTaskFixture } from './lib/task-fixture.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
// 必须在 import 之前定好运行态根：hub 的目录常量是模块级求值。
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-budget-'));
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = join(sandbox, 'hub');

const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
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

const parent = { sessionId: 'web-bbbb2222', taskId: null };
const T0 = 1_700_000_000_000;

async function running(goal, budget = { maxMs: 60_000 }) {
	const task = await hubStore.createTask({ goal, agent: 'agent-budget', parent, budget });
	return hubStore.transition(task.id, 'running', {}, T0);
}

await ok('新任务：activeMs=0，turnStartedAt=null', async () => {
	const task = await hubStore.createTask({ goal: '空账本', agent: 'agent-budget', parent });
	assert.equal(task.activeMs, 0);
	assert.equal(task.turnStartedAt, null);
});

await ok('一轮结束：时长并进 activeMs 并落盘', async () => {
	const task = await running('一轮');
	await hubStore.startTurn(task.id, T0 + 100);
	await hubStore.endTurn(task.id, T0 + 700);
	const after = await hubStore.getTask(task.id);
	assert.equal(after.activeMs, 600);
	assert.equal(after.turnStartedAt, null);
	// 「落盘」= 重新从盘上读一遍事件日志还能算出 600（不是读某个快照字段）。
	await hubStore.reloadTasks();
	assert.equal((await hubStore.getTask(task.id)).activeMs, 600, 'activeMs 必须落盘，否则重启就丢');
});

await ok('两轮累加，不覆盖', async () => {
	const task = await running('两轮');
	await hubStore.startTurn(task.id, T0);
	await hubStore.endTurn(task.id, T0 + 300);
	await hubStore.startTurn(task.id, T0 + 10_000);
	await hubStore.endTurn(task.id, T0 + 10_400);
	assert.equal((await hubStore.getTask(task.id)).activeMs, 700);
});

await ok('重复 start 不重置起跑时间（同一轮只有一次）', async () => {
	const task = await running('重复');
	await hubStore.startTurn(task.id, T0);
	await hubStore.startTurn(task.id, T0 + 5_000);
	await hubStore.endTurn(task.id, T0 + 400);
	assert.equal((await hubStore.getTask(task.id)).activeMs, 400);
});

await ok('没起跑就 end：空操作', async () => {
	const task = await running('空转');
	await hubStore.endTurn(task.id, T0 + 5_000);
	const after = await hubStore.getTask(task.id);
	assert.equal(after.activeMs, 0);
	assert.equal(after.turnStartedAt, null);
});

await ok('running 的 turn 也算进 activeMsOf（跑到一半就要能判）', async () => {
	const task = await running('半轮');
	await hubStore.startTurn(task.id, T0);
	assert.equal(hubStore.activeMsOf(await hubStore.getTask(task.id), T0 + 900), 900);
});

await ok('超时只看 active：墙钟很久但没跑 → 不算超时', async () => {
	const task = await running('摸鱼', { maxMs: 1_000 });
	// 墙钟已经过去 1 小时，但一次 turn 都没跑。
	assert.equal(hubSpawn.isTaskTimedOut(await hubStore.getTask(task.id), T0 + 3_600_000), false);
});

await ok('超时只看 active：active 过了就超时', async () => {
	const task = await running('跑超', { maxMs: 1_000 });
	await hubStore.startTurn(task.id, T0);
	await hubStore.endTurn(task.id, T0 + 1_500);
	assert.equal(hubSpawn.isTaskTimedOut(await hubStore.getTask(task.id), T0 + 3_600_000), true);
});

await ok('超时判定把正在跑的这一轮算进去', async () => {
	const task = await running('半轮超', { maxMs: 1_000 });
	await hubStore.startTurn(task.id, T0);
	// 这一轮还没 settle：900 → 1_500 已经越过 1_000 的预算线。
	assert.equal(hubSpawn.isTaskTimedOut(await hubStore.getTask(task.id), T0 + 1_500), true);
});

await ok('waiting 不判超时（等答案不烧预算）', async () => {
	const task = await running('等答案', { maxMs: 1_000 });
	await hubStore.transition(
		task.id,
		'waiting',
		{ waitingOn: { kind: 'decision', owner: 'user', since: T0 + 10 } },
		T0 + 10,
	);
	await hubStore.patchTask(task.id, { activeMs: 9_999 });
	assert.equal(hubSpawn.isTaskTimedOut(await hubStore.getTask(task.id), T0 + 3_600_000), false);
});

await ok('等审批不判超时', async () => {
	const task = await running('等审批', { maxMs: 1_000 });
	await hubStore.patchTask(task.id, { activeMs: 9_999 });
	assert.equal(hubSpawn.isTaskTimedOut(await hubStore.getTask(task.id), T0 + 3_600_000, { approvalPending: true }), false);
});

await ok('重启对账：保留 activeMs，丢掉停机那一轮', async () => {
	const task = await running('重启');
	await hubStore.startTurn(task.id, T0);
	await hubStore.endTurn(task.id, T0 + 700);
	await hubStore.startTurn(task.id, T0 + 1_000);
	const { interrupted } = await hubStore.reconcileTasks(T0 + 900_000);
	assert.ok(interrupted.includes(task.id));
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'interrupted');
	assert.equal(after.activeMs, 700, '已结算的 activeMs 不能丢');
	assert.equal(after.turnStartedAt, null, '停机那一轮不能继续计时');
});

await ok('旧任务文件没有字段：按 0 / null 补，不误算', async () => {
	const task = await running('旧格式');
	// 旧记录（没有 activeMs / turnStartedAt 字段）→ 事件日志里就没有对应行：读出来必须是 0 / null。
	await writeTaskFixture(join(sandbox, 'hub', 'tasks'), {
		id: task.id,
		goal: '旧格式',
		agent: task.agent,
		parent: task.parent,
		status: task.status,
		createdAt: task.createdAt,
	});
	await hubStore.loadTasks();
	const loaded = await hubStore.getTask(task.id);
	assert.equal(loaded.activeMs, 0);
	assert.equal(loaded.turnStartedAt, null);
	assert.equal(hubSpawn.isTaskTimedOut(loaded, T0 + 3_600_000), false);
});

if (failures.length) {
	console.error(`hub-budget check: ${failures.length} 项失败`);
}

await reportGate({
	name: 'check-hub-budget',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `hub-budget check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `hub-budget check: ok (${passed}/${passed})` },
});
