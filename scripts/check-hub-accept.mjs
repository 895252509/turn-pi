#!/usr/bin/env node
/**
 * 回归检查：交卷与验收（P4-1 / P4-2）。
 *
 *   node scripts/check-hub-accept.mjs
 *
 * 以前 `hub_report` 直接把任务写成 done：worker 自己说了算，主脑没有验收这一步。
 * 现在分开——交卷是 `reported`（可多次，最后一次为准），验收才进 closing → done。
 *
 * 锁七件事：
 *   1. 交卷落在 reported，不写记忆、结果仍进派活者收件箱；
 *   2. 重复交卷最后一次为准（result 被替换）；
 *   3. accept → done 并写一份记忆；重复 accept 幂等；
 *   4. reject → running、rejects++、反馈真的投递给 worker；
 *   5. 非派活者不能验收（E_FORBIDDEN）；
 *   6. 不在 reported 的任务不能验收/打回（E_STATE）；
 *   7. 终态后的迟到交卷不改状态，标 late + 通知派活者。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-accept-'));
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_MCP = '0';
mkdirSync(process.env.PI_RUNTIME_DIR, { recursive: true });

const hubAccept = await import(join(root, 'server/hub/accept.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubInbox = await import(join(root, 'server/hub/inbox.ts'));
const hubMemory = await import(join(root, 'server/hub/memory.ts'));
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

const delivered = [];
const chats = new Map();
function fakeChat(sessionId) {
	const chat = {
		id: `hub:${sessionId}`,
		sessionId,
		busy: false,
		async prompt(text, mode) {
			delivered.push({ sessionId, text, mode });
		},
		async deliver(text) {
			delivered.push({ sessionId, text, mode: 'deliver' });
		},
		async abort() {},
		setHubLocked() {},
		setAwaitingDecision() {},
	};
	chats.set(sessionId, chat);
	return chat;
}

hubContracts.initHub({
	registry: {
		start: async () => fakeChat('s-fake'),
		open: async () => fakeChat('s-fake'),
		find: (key) => chats.get(key) ?? fakeChat(key),
	},
	wire() {},
	readCard: async () => ({ id: 'agent-accept', kind: 'domain', maxActive: 1, tools: ['read'] }),
	listCards: async () => [],
	forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: [] }),
	countAgents: async () => 1,
	workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
	isWriteTool: () => false,
	isApprovalPending: () => false,
	emit() {},
});

const parent = { sessionId: 'web-accept-parent', taskId: null };

async function runningTask(goal, sessionId) {
	const task = await hubStore.createTask({ goal, agent: 'agent-accept', parent });
	await hubStore.transition(task.id, 'running', { sessionId });
	fakeChat(sessionId);
	return hubStore.getTask(task.id);
}

async function memoryCount(taskId) {
	return (await hubMemory.readMemoryEntries('agent-accept')).filter((entry) => entry.taskId === taskId).length;
}

await ok('交卷 → reported：不写记忆，结果进派活者收件箱', async () => {
	const task = await runningTask('交卷', 's-accept-1');
	const result = await hubSpawn.reportTask(
		{ outcome: 'done', did: '写完了', how: '先读再写', tools: ['read'], evidence: [{ kind: 'file', ref: 'a.ts' }] },
		{ sessionId: 's-accept-1', taskId: task.id },
	);
	assert.equal(result.status, 'reported');
	const reported = await hubStore.getTask(task.id);
	assert.equal(reported.status, 'reported');
	assert.equal(reported.result.did, '写完了');
	assert.equal(await memoryCount(task.id), 0, '交卷不写记忆');
	const inbox = await hubInbox.drainInbox('web-accept-parent');
	assert.ok(inbox.some((entry) => entry.taskId === task.id), '报告仍要进收件箱');
});

await ok('重复交卷：最后一次为准', async () => {
	const task = await runningTask('再交一次', 's-accept-2');
	await hubSpawn.reportTask({ outcome: 'partial', did: '第一版' }, { sessionId: 's-accept-2', taskId: task.id });
	await hubSpawn.reportTask({ outcome: 'done', did: '第二版' }, { sessionId: 's-accept-2', taskId: task.id });
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'reported');
	assert.equal(after.result.did, '第二版', '最后一次为准');
});

await ok('accept：closing → done，写一份记忆，重复验收幂等', async () => {
	const task = await runningTask('验收', 's-accept-3');
	await hubSpawn.reportTask({ outcome: 'done', did: '做完了', how: '按计划' }, { sessionId: 's-accept-3', taskId: task.id });
	const accepted = await hubAccept.acceptTask(task.id, { sessionId: 'web-accept-parent' });
	assert.equal(accepted.status, 'done');
	assert.equal(await memoryCount(task.id), 1, '验收写记忆');
	const again = await hubAccept.acceptTask(task.id, { sessionId: 'web-accept-parent' });
	assert.equal(again.status, 'done');
	assert.equal(await memoryCount(task.id), 1, '重复验收不写第二份');
});

await ok('reject：回 running、rejects++、反馈投递给 worker', async () => {
	const task = await runningTask('打回', 's-accept-4');
	await hubSpawn.reportTask({ outcome: 'done', did: '第一版' }, { sessionId: 's-accept-4', taskId: task.id });
	const rejected = await hubAccept.rejectTask(task.id, { sessionId: 'web-accept-parent' }, '测试没跑，补上再交');
	assert.equal(rejected.status, 'running');
	assert.equal(rejected.rejects, 1);
	assert.equal(await memoryCount(task.id), 0, '打回的稿子不进记忆');
	const feedback = delivered.filter((item) => item.sessionId === 's-accept-4').at(-1);
	assert.ok(feedback, '反馈要发出去');
	assert.match(feedback.text, /测试没跑/);
	assert.match(feedback.text, /hub_report/);
});

await ok('子任务交卷被验收后，父任务从「等执行者」里放出来继续收尾', async () => {
	// 父任务在收尾，merge 冲突选了「起解冲突任务」：等一个子任务。
	const parentTask = await hubStore.createTask({ goal: '父任务收尾', agent: 'agent-accept', parent });
	await hubStore.transition(parentTask.id, 'running', { sessionId: 's-parent-flow' });
	await hubStore.transition(parentTask.id, 'reported', {
		result: { outcome: 'done', did: '父稿', how: 'h', pitfalls: [], tools: [], evidence: [] },
	});
	// 子任务：同一个派活者。
	const child = await hubStore.createTask({
		goal: '解冲突：README.md',
		agent: 'agent-accept',
		parent: { sessionId: 'web-accept-parent', taskId: parentTask.id },
	});
	await hubStore.transition(child.id, 'running', { sessionId: 's-child-flow' });
	await hubStore.transition(parentTask.id, 'closing', {
		waitingOn: { kind: 'worker', ref: child.id, owner: 'worker', since: Date.now() },
		closing: { step: 'memory', retries: 0 },
	});

	await hubSpawn.reportTask({ outcome: 'done', did: '冲突解决了' }, { sessionId: 's-child-flow', taskId: child.id });
	await hubAccept.acceptTask(child.id, { sessionId: 'web-accept-parent' });

	const parentAfter = await hubStore.getTask(parentTask.id);
	assert.equal(child.id, child.id);
	assert.equal(parentAfter.status, 'done', '父任务应该接着跑完收尾');
	assert.equal(parentAfter.waitingOn, null);
});

await ok('非派活者不能验收', async () => {
	const task = await runningTask('越权', 's-accept-5');
	await hubSpawn.reportTask({ outcome: 'done', did: 'x' }, { sessionId: 's-accept-5', taskId: task.id });
	await assert.rejects(() => hubAccept.acceptTask(task.id, { sessionId: 'web-someone-else' }), /只有派活者/);
});

await ok('不在 reported 的任务不能验收 / 打回', async () => {
	const task = await runningTask('状态不对', 's-accept-6');
	await assert.rejects(() => hubAccept.acceptTask(task.id, { sessionId: 'web-accept-parent' }), /只有 reported/);
	await assert.rejects(() => hubAccept.rejectTask(task.id, { sessionId: 'web-accept-parent' }), /只有 reported/);
});

await ok('终态后迟到交卷：标 late、不改状态、通知派活者', async () => {
	const task = await runningTask('迟到', 's-accept-7');
	await hubStore.transition(task.id, 'cancelled');
	const result = await hubSpawn.reportTask({ outcome: 'done', did: '其实做完了' }, { sessionId: 's-accept-7', taskId: task.id });
	assert.equal(result.late, true);
	assert.equal(result.status, 'cancelled');
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'cancelled');
	assert.equal(after.result.late, true);
	const inbox = await hubInbox.peekInbox('web-accept-parent', 20);
	assert.ok(inbox.some((entry) => /迟到/.test(entry.text)), '迟到交卷要通知派活者');
});

rmSync(dir, { recursive: true, force: true });
if (failures.length) {
	console.error(`hub-accept check: ${failures.length} 项失败`);
	process.exit(1);
}
console.log(`hub-accept check: ok (${passed}/${passed})`);
