#!/usr/bin/env node
/**
 * 回归检查：会话归属（S7-2）。
 *
 *   node scripts/check-session-claim.mjs
 *
 * 为什么需要它：以前 `chat.ts` 直接 `getTask()` 去比 `task.sessionId`，等于会话层
 * 认识任务存储。S7-2 把判定倒过来——chat 只问注入的 `sessionClaim(sessionId)`，
 * 实现在 hub（`taskClaim`）。这个检查锁三件事：
 *
 *   1. `taskClaim` 按 sessionId 反查，状态只给不透明字符串，活没活着由 hub 判定；
 *   2. 重启后索引从磁盘重建，不需要额外注册；
 *   3. 重开会话时认领（taskId + hubLocked），别人的任务不认领（fork 场景）。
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
const dir = mkdtempSync(join(tmpdir(), 'turnpi-claim-'));
process.env.PI_SESSION_DIR = join(dir, 'sessions');
process.env.PI_WORKSPACE = join(dir, 'ws');
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_TOOLS_CACHE_FILE = join(dir, 'tools-cache.json');
process.env.PI_TOOL_AUDIT_FILE = join(dir, 'tool-audit.jsonl');
process.env.PI_MCP = '0';
mkdirSync(process.env.PI_SESSION_DIR, { recursive: true });
mkdirSync(process.env.PI_WORKSPACE, { recursive: true });

const { fauxAssistantMessage, fauxProvider } = await import('@earendil-works/pi-ai');
const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1', name: 'Faux', contextWindow: 128000, maxTokens: 4096 }] });
const chatModule = await import(join(root, 'server/engine/session.ts'));
const { getRuntime } = await import(join(root, 'server/model-runtime.ts'));
const { listSessions } = await import(join(root, 'server/chat/catalog.ts'));
const { setSessionClaim } = chatModule;
const hubStore = await import(join(root, 'server/hub/task-store.ts'));

const runtime = await getRuntime();
runtime.registerNativeProvider(faux.provider);
setSessionClaim(hubStore.taskClaim);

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

const parent = { sessionId: 'web-parent', taskId: null };

/** 会话文件要发过一轮才有：空会话只在内存里，盘上没有 header。 */
async function say(chat, text = 'ping') {
	faux.setResponses([fauxAssistantMessage('ok')]);
	await chat.prompt(text);
}

async function taskWithSession(goal, sessionId, budget) {
	const task = await hubStore.createTask({ goal, agent: 'agent-claim', parent, budget });
	await hubStore.transition(task.id, 'running', { sessionId }, Date.now());
	return hubStore.getTask(task.id);
}

await ok('未知会话：没有归属', async () => {
	assert.equal(hubStore.taskClaim('nope-session'), null);
});

await ok('running 任务：算出 taskId + live=true', async () => {
	const task = await taskWithSession('归属', 's-claim-1');
	const claim = hubStore.taskClaim('s-claim-1');
	// 归属 = 会话层要的那几个事实；`exec` / `debt` 是 fold 的投影（归档保护 / 置灰读它们，不读状态清单）。
	assert.equal(claim.taskId, task.id);
	assert.equal(claim.status, 'running');
	assert.equal(claim.live, true);
	assert.equal(claim.exec, 'running');
	assert.deepEqual(claim.debt && { owedBy: claim.debt.owedBy, actions: claim.debt.actions }, {
		owedBy: 'executor',
		actions: ['execute'],
	});
});

await ok('终态任务：仍然有归属，但 live=false', async () => {
	await taskWithSession('终态', 's-claim-2');
	const task = hubStore.taskClaim('s-claim-2').taskId;
	await hubStore.transition(task, 'cancelled');
	const settled = hubStore.taskClaim('s-claim-2');
	assert.equal(settled.taskId, task);
	assert.equal(settled.status, 'cancelled');
	assert.equal(settled.live, false);
	assert.equal(settled.exec, 'none');
	assert.equal(settled.debt, null, '落地之后不欠任何动作');
});

await ok('sessionId 不可改绑：patched 拒收（会话归属走 started 事件），索引不变', async () => {
	const task = await taskWithSession('改绑', 's-old');
	// `patched` 不能改会话归属：否则同一个任务能被悄悄指到另一个班次上（续跑 / 发话都会跑错会话）。
	await assert.rejects(() => hubStore.patchTask(task.id, { sessionId: 's-new' }), (error) => error?.code === 'E_PATCH_FIELD');
	assert.equal(hubStore.taskForSession('s-old')?.id, task.id, '旧会话仍然命中');
	assert.equal(hubStore.taskForSession('s-new'), undefined, '新会话不该被凭空绑定');
});

await ok('重启：索引从磁盘重建，不需要注册', async () => {
	// 模拟「新进程」：清空内存索引后重新扫盘。
	await hubStore.loadTasks();
	assert.ok(hubStore.taskForSession('s-old'), '重新加载后仍然能反查');
	assert.ok(hubStore.taskClaim('s-old'), '重新加载后仍然能反查');
});

await ok('重开班次会话：认领 taskId 并上锁', async () => {
	// 真实顺序（跟 `spawn.ts` 一致）：先有任务，用它的 id 起会话，**再**用 `started` 事件写入 sessionId。
	// `patched` 不能事后改绑会话（写侧 `E_PATCH_FIELD`）。
	const task = await hubStore.createTask({ goal: '认领', agent: 'agent-claim', parent });
	const chat = await chatModule.Session.create({
		id: 'claim-reopen-1',
		agentId: 'agent-claim',
		domain: 'general',
		model: 'faux/faux-1',
		hub: { taskId: task.id, parentSessionId: 'web-parent', depth: 1 },
	});
	await hubStore.transition(task.id, 'running', { sessionId: chat.sessionId });
	await say(chat);
	const sessionPath = chat.sessionPathNow();
	await chat.dispose('claim');
	const reopened = await chatModule.Session.create({
		id: 'claim-reopen-1b',
		agentId: 'agent-claim',
		domain: 'general',
		model: 'faux/faux-1',
		sessionPath,
	});
	try {
		assert.equal(reopened.taskId, task.id, '重开要认领回任务');
		assert.equal(reopened.hubLocked, true, '班次会话重开后仍然锁住');
	} finally {
		await reopened.dispose('claim');
	}
});

await ok('别人的任务不认领（fork 继承 entry 的场景）', async () => {
	const owner = await hubStore.createTask({ goal: '别人的', agent: 'agent-claim', parent });
	await hubStore.transition(owner.id, 'running', { sessionId: 's-somebody-else' });
	// 这个会话的 entry 指向 owner，但 owner 的 sessionId 是别人的（fork 继承 entry）。
	const chat = await chatModule.Session.create({
		id: 'claim-fork-1',
		agentId: 'agent-claim',
		domain: 'general',
		model: 'faux/faux-1',
		hub: { taskId: owner.id, parentSessionId: 'web-parent', depth: 1 },
	});
	await say(chat);
	const sessionPath = chat.sessionPathNow();
	await chat.dispose('claim');
	const reopened = await chatModule.Session.create({
		id: 'claim-fork-1b',
		agentId: 'agent-claim',
		domain: 'general',
		model: 'faux/faux-1',
		sessionPath,
	});
	try {
		assert.equal(reopened.taskId, undefined, '不是自己的任务不能认领');
		assert.equal(reopened.hubLocked, false);
	} finally {
		await reopened.dispose('claim');
	}
});

await ok('会话列表：班次带 taskId / taskStatus / taskLocked', async () => {
	const task = await hubStore.createTask({ goal: '列表', agent: 'agent-claim', parent });
	const chat = await chatModule.Session.create({
		id: 'claim-list-1',
		agentId: 'agent-claim',
		domain: 'general',
		model: 'faux/faux-1',
		hub: { taskId: task.id, parentSessionId: 'web-parent', depth: 1 },
	});
	const sessionId = chat.sessionId;
	// 会话归属由 `started` 事件写入（`patched` 不能改绑）。
	await hubStore.transition(task.id, 'running', { sessionId });
	await say(chat);
	await chat.dispose('claim');
	const list = await listSessions();
	const row = list.find((item) => item.id === sessionId);
	assert.ok(row, '会话列表里要有这个班次');
	assert.equal(row.taskId, task.id);
	assert.equal(row.taskStatus, 'running');
	assert.equal(row.taskLocked, true);
});

rmSync(dir, { recursive: true, force: true });
if (failures.length) {
	console.error(`session-claim check: ${failures.length} 项失败`);
}

await reportGate({
	name: 'check-session-claim',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `session-claim check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `session-claim check: ok (${passed}/${passed})` },
});
