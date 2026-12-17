#!/usr/bin/env node
/**
 * 回归检查：决策 aging（P3-4）。
 *
 *   node scripts/check-hub-aging.mjs
 *
 * 为什么需要它：决策没有 `expiresAt` 就永远 pending，而列表以前按「新到旧」排——
 * 卡住的那张会悄悄沉底，任务停在 waiting 谁也不知道。
 *
 * 锁四件事：
 *   1. 不到 30 分钟不提醒；
 *   2. 满 30 分钟在派活者收件箱留一条 system 消息（含问题和等了多久）；
 *   3. 只提醒一次（tick 每 60 秒跑一次，不能刷屏）；
 *   4. 列表把 pending 里等最久的排最前，并带上 waitedMs。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-aging-'));
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_SESSION_DIR = join(dir, 'sessions');
process.env.PI_MCP = '0';
mkdirSync(process.env.PI_RUNTIME_DIR, { recursive: true });

const hubDecisions = await import(join(root, 'server/hub/decisions.ts'));
const hubFlow = await import(join(root, 'server/hub/decisions-flow.ts'));
const hubInbox = await import(join(root, 'server/hub/inbox.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));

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

const AGED = hubFlow.DECISION_AGING_MS;

async function askOnTask(goal, sessionId, question) {
	const task = await hubStore.createTask({ goal, agent: 'agent-aging', parent: { sessionId: 'web-parent', taskId: null } });
	await hubStore.transition(task.id, 'running', { sessionId });
	const asked = await hubDecisions.askBatch(
		{ to: 'parent', questions: [{ question, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }] },
		{ sessionId, taskId: task.id, agent: task.agent, depth: task.depth, parentSessionId: task.parent.sessionId },
	);
	await hubStore.transition(task.id, 'waiting', {
		waitingFor: { by: 'main', action: 'answer', ref: asked.batchId },
	});
	return { task, asked, createdAt: asked.requests[0].createdAt };
}

await ok('不到 30 分钟：不提醒', async () => {
	const { asked, createdAt } = await askOnTask('年轻', 's-young', '要不要动这个表结构');
	assert.deepEqual(await hubFlow.ageDecisions(createdAt + AGED - 1), []);
	const inbox = await hubInbox.peekInbox('web-parent', 20);
	assert.equal(inbox.filter((entry) => /决策已经等了/.test(entry.text)).length, 0);
	assert.equal((await hubDecisions.getRequest(asked.requests[0].id)).nudgedAt, undefined);
});

await ok('满 30 分钟：派活者收件箱收到一条 system 消息', async () => {
	const { asked, createdAt } = await askOnTask('变老', 's-old', '要不要动这个表结构');
	const nudged = await hubFlow.ageDecisions(createdAt + AGED + 60_000);
	// 沙箱里前面用例留下的卡也会一起变老，只断言这一批被点到。
	assert.ok(nudged.includes(asked.batchId), '这一批要被提醒');
	const inbox = await hubInbox.peekInbox('web-parent', 20);
	const hit = inbox.find((entry) => entry.kind === 'system' && /决策已经等了/.test(entry.text));
	assert.ok(hit, '要有提醒');
	assert.match(hit.text, /要不要动这个表结构/);
	assert.match(hit.text, /31 分钟/, '文案要写等了多久');
});

await ok('只提醒一次：下一跳不再刷屏', async () => {
	const { asked, createdAt } = await askOnTask('只一次', 's-once', '要不要合并');
	await hubFlow.ageDecisions(createdAt + AGED + 60_000);
	const before = (await hubInbox.peekInbox('web-parent', 50)).filter((entry) => /决策已经等了/.test(entry.text)).length;
	assert.deepEqual(await hubFlow.ageDecisions(createdAt + AGED + 120_000), []);
	const after = (await hubInbox.peekInbox('web-parent', 50)).filter((entry) => /决策已经等了/.test(entry.text)).length;
	assert.equal(after, before, '同一条提醒不能重复落盘');
	assert.ok((await hubDecisions.getRequest(asked.requests[0].id)).nudgedAt, '要记下提醒时间');
});

await ok('已答的卡不提醒', async () => {
	const { task, asked, createdAt } = await askOnTask('已答', 's-answered', '要不要回滚');
	// 先把请求方任务取消，避免答案投递去开不存在的假会话；这里只测 aging 对已答卡不再提醒。
	await hubStore.transition(task.id, 'cancelled', { error: null });
	await hubFlow.answerDecisions({ ids: [asked.requests[0].id], optionIds: ['a'] }, { sessionId: 'web-user', kind: 'user' });
	const nudged = await hubFlow.ageDecisions(createdAt + AGED * 3);
	assert.equal(nudged.includes(asked.batchId), false);
});

await ok('列表：pending 按等最久排前，并带 waitedMs', async () => {
	const older = await askOnTask('老卡', 's-order-1', '老问题');
	await new Promise((resolve) => setTimeout(resolve, 5));
	const newer = await askOnTask('新卡', 's-order-2', '新问题');
	const views = await hubFlow.listDecisionViews({ status: 'pending', limit: 200 });
	const indexOfOlder = views.findIndex((view) => view.batchId === older.asked.batchId);
	const indexOfNewer = views.findIndex((view) => view.batchId === newer.asked.batchId);
	assert.ok(indexOfOlder >= 0 && indexOfNewer >= 0, '两张卡都要在列表里');
	assert.ok(indexOfOlder < indexOfNewer, '等得久的排在前面');
	assert.ok(views[0].waitedMs > 0, 'pending 要带已等时长');
	assert.equal(views[0].status, 'pending');
});
await ok('任务 aging：reported / blocked 卡久了在派活者收件箱留一条，只留一次', async () => {
	const t0 = Date.now();
	const reported = await hubStore.createTask({ goal: '等验收', agent: 'agent-aging', parent: { sessionId: 'web-task-aging' } });
	await hubStore.transition(reported.id, 'running', { sessionId: 's-aging-1' }, t0);
	await hubStore.transition(reported.id, 'reported', { endedAt: t0 }, t0);
	const blocked = await hubStore.createTask({ goal: '等续跑', agent: 'agent-aging', parent: { sessionId: 'web-task-aging' } });
	await hubStore.transition(blocked.id, 'running', { sessionId: 's-aging-2' }, t0);
	await hubStore.transition(blocked.id, 'waiting', { waitingFor: { by: 'user', action: 'decide', reason: 'worker 未调用 hub_report' } }, t0);

	assert.deepEqual(await hubSpawn.ageTasks(t0 + 1000), [], '没到时间不提醒');
	const nudged = await hubSpawn.ageTasks(t0 + hubSpawn.TASK_AGING_MS + 1000);
	assert.deepEqual(nudged.sort(), [reported.id, blocked.id].sort());
	const inbox = await hubInbox.peekInbox('web-task-aging', 50);
	assert.equal(inbox.filter((entry) => entry.kind === 'system').length, 2, '每个任务一条');
	assert.ok(inbox.some((entry) => /等你验收/.test(entry.text)));
	assert.deepEqual(await hubSpawn.ageTasks(t0 + hubSpawn.TASK_AGING_MS + 2000), [], '只提醒一次');
});

rmSync(dir, { recursive: true, force: true });
if (failures.length) {
	console.error(`hub-aging check: ${failures.length} 项失败`);
}

await reportGate({
	name: 'check-hub-aging',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `hub-aging check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `hub-aging check: ok (${passed}/${passed})` },
});
