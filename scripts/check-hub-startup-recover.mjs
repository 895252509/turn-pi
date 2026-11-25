#!/usr/bin/env node
/**
 * 回归检查：启动归一（只记账、不唤醒）。
 *
 *   node scripts/check-hub-startup-recover.mjs
 *
 * 改 `server/**` 触发 node --watch 重启，正在跑的班次当场死掉，任务停在 `interrupted`。
 * 以前只能靠主脑 `hub_send` 续跑或 `hub_cancel`（后者把会话永久钉在 interrupted）。
 * `recoverInterruptedTasks()` 只做一件事：**已经交过卷**（`result.did` 有正文）的被重启打断
 * → 补回 `reported`。它绝不唤醒会话：不起 turn、不 hub_send、不发消息。
 *
 * 锁六件事：
 *   1. interrupted + 有 result + 新鲜 → reported；
 *   2. interrupted + 无 result → 保持 interrupted（只列进 skipped）；
 *   3. interrupted + 有 result + 超时效 → 状态不动，只打 `staleAt`；
 *   4. 超过单次上限 → 不处理（deferred），保持 interrupted；
 *   5. `PI_HUB_STARTUP_RECOVER=off` → 什么都不做；
 *   6. 全程没有产生会话文件（没有起会话 / 唤醒）。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-startup-recover-'));
const sessionDir = join(dir, 'sessions');

process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_SESSION_DIR = sessionDir;
process.env.PI_MCP = '0';
for (const path of [process.env.PI_RUNTIME_DIR, sessionDir]) mkdirSync(path, { recursive: true });
delete process.env.PI_HUB_STARTUP_RECOVER;
delete process.env.PI_HUB_STARTUP_RECOVER_MAX;
delete process.env.PI_HUB_STARTUP_RECOVER_STALE_MS;

const hubStore = await import(join(root, 'server/hub/task-store.ts'));

let passed = 0;
const failures = [];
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

/** 造一个「被重启打断」的任务：running → 可选写 result → interrupted。 */
async function interruptedTask(goal, { result = null, startedAgo = 60_000 } = {}) {
	const started = Date.now() - startedAgo;
	const task = await hubStore.createTask({
		goal,
		agent: 'agent-recover',
		parent: { sessionId: 's-parent' },
		now: started,
	});
	await hubStore.transition(task.id, 'running', { sessionId: `s-${task.id}` }, started);
	if (result) await hubStore.patchTask(task.id, { result });
	await hubStore.transition(task.id, 'interrupted', { error: 'process-restart' }, Date.now());
	return task.id;
}

function reportResult(did) {
	return { outcome: 'done', did, how: 'h', pitfalls: [], tools: [], evidence: [] };
}

/** 会话目录必须一直是空的：归一不能起 turn、不能给会话发消息。 */
function assertNoSessionFiles() {
	assert.deepEqual(readdirSync(sessionDir), [], '启动归一不该产生/唤醒任何会话');
}

await ok('interrupted + 有 result + 新鲜 → reported（只记账）', async () => {
	const fresh = await interruptedTask('已交卷但被重启打断', { result: reportResult('写完了') });
	const missing = await interruptedTask('干到一半被打断');

	const out = await hubStore.recoverInterruptedTasks();
	assert.ok(out.reported.includes(fresh), `新鲜的已交卷任务该补成 reported，实际：${JSON.stringify(out)}`);
	const after = await hubStore.getTask(fresh);
	assert.equal(after.status, 'reported');
	assert.equal(after.error, null, '补记账后 environment 的 process-restart 不该留着');
	assert.equal(after.turnStartedAt, null, '归一不跑 turn');
	assert.equal(after.result.did, '写完了', '报的内容原样保留');

	// 没有 report 正文的：状态不动，只列进 skipped。
	assert.ok(out.skipped.includes(missing), '没有 result 的该列进 skipped');
	const untouched = await hubStore.getTask(missing);
	assert.equal(untouched.status, 'interrupted', '没交卷的任务一律不动');
	assert.equal(untouched.error, 'process-restart');
	assert.equal(untouched.staleAt ?? null, null, '没交卷的也不该被打 stale');
	assertNoSessionFiles();
});

await ok('interrupted + 有 result + 超时效 → 状态不动，只打 staleAt', async () => {
	process.env.PI_HUB_STARTUP_RECOVER_STALE_MS = '1000';
	try {
		const old = await interruptedTask('两分钟前就开始的旧打断', {
			result: reportResult('旧结论'),
			startedAgo: 120_000,
		});
		const out = await hubStore.recoverInterruptedTasks();
		assert.ok(out.stale.includes(old), `超时效的该标 stale，实际：${JSON.stringify(out)}`);
		const after = await hubStore.getTask(old);
		assert.equal(after.status, 'interrupted', '超时效的连状态都不改');
		assert.equal(typeof after.staleAt, 'number', '要留下 staleAt 标记');
		assert.equal(after.result.did, '旧结论', '不改报的内容');
		assertNoSessionFiles();
	} finally {
		delete process.env.PI_HUB_STARTUP_RECOVER_STALE_MS;
	}
});

await ok('超过单次上限 → 只处理前 N 条，其余保持 interrupted', async () => {
	// 先把前面用例留下的 interrupted 清掉（取消是终态，归一不会再碰），免得上限被它们吃掉。
	for (const leftover of await hubStore.listTasks({ status: 'interrupted', limit: 100 })) {
		await hubStore.transition(leftover.id, 'cancelled', { error: null });
	}
	process.env.PI_HUB_STARTUP_RECOVER_MAX = '1';
	try {
		const first = await interruptedTask('上限内的第一条', { result: reportResult('一') });
		const second = await interruptedTask('上限外的第二条', { result: reportResult('二') });
		const out = await hubStore.recoverInterruptedTasks();
		assert.deepEqual(out.reported, [first], `上限 1 时只该处理最早的一条，实际：${JSON.stringify(out)}`);
		assert.deepEqual(out.deferred, [second], '超出上限的列进 deferred');
		assert.equal((await hubStore.getTask(second)).status, 'interrupted', '超出上限的不处理');
		assertNoSessionFiles();
	} finally {
		delete process.env.PI_HUB_STARTUP_RECOVER_MAX;
	}
});

await ok('PI_HUB_STARTUP_RECOVER=off → 什么都不做', async () => {
	process.env.PI_HUB_STARTUP_RECOVER = 'off';
	try {
		const task = await interruptedTask('开关关掉时不处理', { result: reportResult('关') });
		const out = await hubStore.recoverInterruptedTasks();
		assert.equal(out.disabled, true);
		assert.deepEqual(out.reported, [], '关掉时不该补记账');
		assert.equal((await hubStore.getTask(task)).status, 'interrupted');
		assertNoSessionFiles();
	} finally {
		delete process.env.PI_HUB_STARTUP_RECOVER;
	}
});

await ok('启动日志带可核对的计数行', async () => {
	const source = readFileSync(join(root, 'server/index.ts'), 'utf8');
	assert.match(source, /\[hub\] 启动归一：reported=\$\{recovered\.reported\.length\} stale=/, '启动时要落一行计数日志');
});

rmSync(dir, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败，${passed} 项通过`);
	process.exit(1);
}
console.log(`\n全部通过（${passed} 项）`);
