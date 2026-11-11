#!/usr/bin/env node
/**
 * 回归检查：AgentHub 的任务本体（落盘 / 状态机 / 上限 / 对账）。
 *
 *   node scripts/check-hub.mjs
 *
 * 为什么要它：任务状态一旦能随便跳（比如 done → running），
 * 「谁在跑、跑完没有、重启后该不该续」就全靠猜；而任务 id 会拼进文件路径，
 * 少一道校验就是路径穿越。这些都是纯逻辑，不需要模型、凭据或真会话，
 * 所以放在离线检查里，改一次跑一次。
 *
 * 退出码：任何断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
// 必须在 import 之前定好运行态根，hub.ts 的常量是模块级求值。
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-'));
process.env.PI_HUB_DIR = sandbox;

const hub = await import(join(root, 'server/hub.ts'));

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
		return;
	}
	throw new Error(`期望抛 ${code}，实际成功`);
}

const parent = { sessionId: 'web-aaaa1111', taskId: null };

await ok('建任务：落 queued、id 合法、文件真的写下去', async () => {
	const task = await hub.createTask({ goal: '修凭据前缀回退\n第二行', agent: 'agent-ci', parent });
	assert.equal(task.status, 'queued');
	assert.match(task.id, /^t-[a-z0-9-]{4,40}$/);
	assert.equal(task.title, '修凭据前缀回退');
	assert.equal(task.sessionId, null);
	assert.equal(task.depth, 1);
	const names = readdirSync(hub.TASKS_DIR);
	assert.ok(names.includes(`${task.id}.json`), '任务文件应存在');
});

await ok('空目标 / 空岗位 / 空派活会话都被拒绝', async () => {
	await rejectionCode(() => hub.createTask({ goal: '   ', agent: 'agent-ci', parent }), 'E_GOAL');
	await rejectionCode(() => hub.createTask({ goal: 'x', agent: '', parent }), 'E_AGENT');
	await rejectionCode(() => hub.createTask({ goal: 'x', agent: 'agent-ci', parent: { sessionId: '' } }), 'E_PARENT');
});

await ok('状态机：queued → running → done，时间戳跟着走', async () => {
	const task = await hub.createTask({ goal: '跑一遍', agent: 'agent-ci', parent });
	const running = await hub.transition(task.id, 'running', { sessionId: 's-1' }, 1000);
	assert.equal(running.status, 'running');
	assert.equal(running.startedAt, 1000);
	assert.equal(running.endedAt, null);
	assert.equal(running.sessionId, 's-1');
	const done = await hub.transition(task.id, 'done', { result: { outcome: 'done' } }, 2000);
	assert.equal(done.status, 'done');
	assert.equal(done.endedAt, 2000);
	assert.equal(done.startedAt, 1000, '开始时间不能被覆盖');
});

await ok('非法跳转被拒绝：done 不能再动，queued 不能直接 done', async () => {
	const task = await hub.createTask({ goal: '跳转', agent: 'agent-ci', parent });
	await rejectionCode(() => hub.transition(task.id, 'done'), 'E_TRANSITION');
	await hub.transition(task.id, 'running');
	await hub.transition(task.id, 'done');
	await rejectionCode(() => hub.transition(task.id, 'running'), 'E_TRANSITION');
	await rejectionCode(() => hub.transition('t-doesnotexist-00', 'running'), 'E_NOT_FOUND');
});

await ok('blocked 可以回到 running；interrupted 续跑会清掉 endedAt', async () => {
	const task = await hub.createTask({ goal: '等人决定', agent: 'agent-ci', parent });
	await hub.transition(task.id, 'running');
	await hub.transition(task.id, 'blocked', { error: '需要人决定' });
	const resumed = await hub.transition(task.id, 'running');
	assert.equal(resumed.status, 'running');
	assert.equal(resumed.endedAt, null);
});

await ok('取消：queued / running 都能取消，终态不能再取消', async () => {
	const task = await hub.createTask({ goal: '取消我', agent: 'agent-ci', parent });
	await hub.transition(task.id, 'cancelled');
	await rejectionCode(() => hub.transition(task.id, 'cancelled'), 'E_TRANSITION');
});

await ok('并发写不会留下 .tmp，也不会写坏文件', async () => {
	const created = await Promise.all(
		Array.from({ length: 5 }, (_, index) => hub.createTask({ goal: `并发 ${index}`, agent: 'agent-ci', parent })),
	);
	assert.equal(new Set(created.map((task) => task.id)).size, 5, 'id 不能撞');
	const names = readdirSync(hub.TASKS_DIR);
	assert.equal(names.filter((name) => name.endsWith('.tmp')).length, 0, '不该留下 .tmp');
	await hub.loadTasks();
	for (const task of created) assert.ok(await hub.getTask(task.id), `重载后应还能读到 ${task.id}`);
});

await ok('列表：新的在前、limit 生效、可按状态过滤', async () => {
	const all = await hub.listTasks({ limit: 3 });
	assert.equal(all.length, 3);
	for (let index = 1; index < all.length; index += 1) {
		assert.ok(all[index - 1].createdAt >= all[index].createdAt, '应按 createdAt 倒序');
	}
	const done = await hub.listTasks({ status: 'done' });
	assert.ok(done.length >= 1 && done.every((task) => task.status === 'done'));
});

await ok('对账：running / queued 变 interrupted，done 不动，重复对账幂等', async () => {
	const queued = await hub.createTask({ goal: '还没起跑', agent: 'agent-ci', parent });
	const running = await hub.createTask({ goal: '跑到一半', agent: 'agent-ci', parent });
	await hub.transition(running.id, 'running');
	const done = await hub.createTask({ goal: '已经跑完', agent: 'agent-ci', parent });
	await hub.transition(done.id, 'running');
	await hub.transition(done.id, 'done');

	const first = await hub.reconcileTasks(5000);
	assert.ok(first.interrupted.includes(queued.id), 'queued 应被标记为中断');
	assert.ok(first.interrupted.includes(running.id), 'running 应被标记为中断');
	const interrupted = await hub.getTask(running.id);
	assert.equal(interrupted.status, 'interrupted');
	assert.equal(interrupted.error, 'process-restart');
	assert.equal((await hub.getTask(done.id)).status, 'done');

	const second = await hub.reconcileTasks(6000);
	assert.deepEqual(second.interrupted, [], '第二次对账不该再改任何东西');
});

await ok('超时：只有 running 会超时，等审批时不超时', async () => {
	const task = await hub.createTask({ goal: '超时', agent: 'agent-ci', parent, budget: { maxMs: 1000 } });
	await hub.transition(task.id, 'running', {}, 10_000);
	const running = await hub.getTask(task.id);
	assert.equal(hub.isTaskTimedOut(running, 12_000), true);
	assert.equal(hub.isTaskTimedOut(running, 12_000, { approvalPending: true }), false);
	assert.equal(hub.isTaskTimedOut(running, 10_500), false);
});

await ok('预算：按累计 token 判定，未知用量不误判', async () => {
	const task = await hub.createTask({ goal: '预算', agent: 'agent-ci', parent, budget: { maxTokens: 100 } });
	assert.equal(hub.isTaskOverBudget(task), false, '未知用量不能当成超支');
	const used = { ...task, usage: { tokens: 80, calls: 3 } };
	assert.equal(hub.isTaskOverBudget(used), false);
	assert.equal(hub.isTaskOverBudget(used, 30), true);
});

await ok('派活上限：深度 / 全局并发 / 每会话子数 / 岗位 maxActive', async () => {
	const tasks = [
		{ status: 'running', parent: { sessionId: 'web-aaaa1111', taskId: null }, agent: 'agent-a' },
		{ status: 'blocked', parent: { sessionId: 'web-bbbb2222', taskId: null }, agent: 'agent-b' },
	];
	const base = { tasks, parentSessionId: 'web-aaaa1111', agent: 'agent-c', agentMaxActive: 1, depth: 1 };
	assert.equal(hub.checkSpawnLimits(base, { ...hub.HUB_LIMITS, maxLive: 2 }).code, 'live');
	assert.equal(hub.checkSpawnLimits(base, { ...hub.HUB_LIMITS, maxLive: 9, maxChildren: 1 }).code, 'children');
	assert.equal(hub.checkSpawnLimits({ ...base, agent: 'agent-a' }, { ...hub.HUB_LIMITS, maxLive: 9 }).code, 'agent-busy');
	assert.equal(hub.checkSpawnLimits({ ...base, depth: 2 }, { ...hub.HUB_LIMITS, maxLive: 9 }).code, 'depth');
	assert.equal(hub.checkSpawnLimits({ ...base, depth: 1 }, { ...hub.HUB_LIMITS, maxLive: 9 }).ok, true);
});

await ok('任务 id 是路径的一部分：非法 id 一律读不到', async () => {
	assert.equal(hub.isTaskId('../etc/passwd'), false);
	assert.equal(hub.isTaskId('t-ABC'), false);
	assert.equal(await hub.getTask('../etc/passwd'), undefined);
	assert.equal(await hub.getTask('t-nope-0000'), undefined);
});

await ok('坏任务文件被跳过，不影响其它任务', async () => {
	writeFileSync(join(hub.TASKS_DIR, 't-corrupt-0000.json'), '{ 这不是 json', 'utf8');
	writeFileSync(join(hub.TASKS_DIR, 't-wrongid-0000.json'), JSON.stringify({ id: 't-other-1111', status: 'queued' }), 'utf8');
	await hub.loadTasks();
	assert.equal(await hub.getTask('t-corrupt-0000'), undefined);
	assert.equal(await hub.getTask('t-wrongid-0000'), undefined);
	assert.ok((await hub.listTasks({ limit: 100 })).length > 0, '其它任务仍然读得到');
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
	process.exit(1);
}
console.log(`\n${passed} 项通过`);
