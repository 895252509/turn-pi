#!/usr/bin/env node
/**
 * 回归检查：决策生命周期 / 自动清理（`server/hub/decisions-flow.ts` + `decision-clear.ts`）。
 *
 *   node scripts/check-hub-decision-clear.mjs
 *
 * P2b 语义：决策只留 pending / answered / cleared；**只有请求方任务仍在 waiting 等答案才算 pending**；
 * 请求方任务终态/取消/丢失、会话不在、任务不再等这批答案的 pending 由 ticker + 启动自动 clear。
 * 锁这些事：
 *   1. 纯规则：只认 pending；terminal / missing / session-gone / 不再 waiting / ref 不匹配 → 各自 cause；
 *   2. 活着的 pending 一条都不可清除（clearDecisions 拒绝 E_NOT_CLEARABLE）；
 *   3. 清除只落盘：status=cleared + cleared 留痕 + path；不改任务状态、不投递、不 emit；
 *   4. 决策列表只返回活着的 pending（陈旧 pending 即便 ticker 还没跑也不出现）；
 *   5. sweepDecisions 自动清理：终态/取消/孤儿/陈旧/会话丢失 → cleared；活着的 pending 不动；
 *   6. retract 脚本/expiresAt 已删（文件不存在）。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-decision-clear-'));
const runtime = join(sandbox, 'runtime');
const sessions = join(sandbox, 'sessions');
process.env.PI_RUNTIME_DIR = runtime;
process.env.PI_HUB_DIR = join(runtime, 'hub');
process.env.PI_SESSION_DIR = sessions;
process.env.PI_AGENT_DIR = join(runtime, 'agents');
process.env.PI_MCP = '0';
mkdirSync(runtime, { recursive: true });

// 顺序耦合：paths.ts 的常量在 import 时求值 —— 先设 env，再 import。
const decisions = await import(join(root, 'server/hub/decisions.ts'));
const flow = await import(join(root, 'server/hub/decisions-flow.ts'));
const store = await import(join(root, 'server/hub/task-store.ts'));
const inbox = await import(join(root, 'server/hub/inbox.ts'));
const contracts = await import(join(root, 'server/hub/contracts.ts'));
const clearRule = await import(join(root, 'server/hub/decision-clear.ts'));

const emitted = [];
contracts.initHub({
	registry: {
		async start() {
			throw new Error('本检查不需要起会话');
		},
		async open() {
			throw new Error('本检查不需要开会话');
		},
		find() {
			return undefined;
		},
	},
	wire() {},
	readCard: async () => undefined,
	forkCard: async () => undefined,
	countAgents: async () => 0,
	workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
	isWriteTool: () => false,
	isApprovalPending: () => false,
	emit: (event, payload) => emitted.push({ event, payload }),
});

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

const DECISIONS_DIR = join(runtime, 'hub', 'decisions');

/** 会话目录扫描有 10 秒缓存：所有活着的会话文件先建好，免得缓存漏看。 */
function writeSession(sessionId) {
	mkdirSync(sessions, { recursive: true });
	writeFileSync(join(sessions, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`), '', 'utf8');
}
for (const sid of ['s-live', 's-stale', 's-terminal', 's-main', 's-sweep-live', 's-sweep-term']) writeSession(sid);

/** 建一个 waiting{answer} 任务，并给它建一张 pending 决策。 */
async function askOnTask(sessionId, { goal = '清除判定', to = 'parent', parentSessionId = 'web-main', refMismatch = false } = {}) {
	const task = await store.createTask({ goal, agent: 'agent-clear', parent: { sessionId: parentSessionId, agent: 'main' } });
	await store.transition(task.id, 'running', { sessionId });
	const asked = await decisions.askBatch(
		{ to, questions: [{ question: `要不要动 ${goal}？` }] },
		{ sessionId, taskId: task.id, agent: task.agent, depth: task.depth, parentSessionId },
	);
	await store.transition(task.id, 'waiting', {
		waitingFor: { by: to === 'user' ? 'user' : 'main', action: 'answer', ref: refMismatch ? 'batch-other' : asked.batchId },
	});
	return { task, id: asked.requests[0].id, batchId: asked.batchId };
}

/** 直接写一条 pending 请求（孤儿任务 / 主脑会话 / 旧数据兼容用）。 */
function writePending({ id, sessionId, taskId = null, batchId = `batch-${id}`, status = 'pending', fromTask = null }) {
	const at = Date.now() - 60_000;
	const request = {
		v: 1,
		id,
		batchId,
		from: { sessionId, taskId: fromTask ?? taskId, agent: 'agent-clear', depth: 1 },
		to: 'user',
		toSessionId: null,
		question: '这条是夹具',
		options: [],
		multi: false,
		status,
		path: [],
		createdAt: at,
		updatedAt: at,
	};
	mkdirSync(DECISIONS_DIR, { recursive: true });
	writeFileSync(join(DECISIONS_DIR, `${id}.json`), `${JSON.stringify(request, null, 2)}\n`, 'utf8');
	return id;
}

async function rejectionCode(fn, code) {
	await assert.rejects(fn, (error) => {
		assert.equal(error?.code, code, `期望 ${code}，实际 ${error?.code}：${error?.message}`);
		return true;
	});
}

async function viewOf(id) {
	const views = await flow.listDecisionViews({ status: 'pending', limit: 200 });
	return views.find((view) => view.id === id);
}

/* ------------------------------ ① 纯函数规则 ------------------------------ */

await ok('① 只有 pending 才谈得上清除', async () => {
	assert.equal(clearRule.decisionClearCause({ status: 'answered' }), null);
	assert.equal(clearRule.decisionClearCause({ status: 'cleared' }), null);
	assert.equal(clearRule.decisionClearCause({ status: 'pending' }), null, '没有任务、会话也在 → 活着');
});

await ok('① 任务终态 / 丢失 / 会话不在 / 不再等答案，各给一个 cause', async () => {
	assert.equal(clearRule.decisionClearCause({ status: 'pending', taskId: 't-1', taskStatus: 'done' }), 'task-ended');
	assert.equal(clearRule.decisionClearCause({ status: 'pending', taskId: 't-1', taskStatus: 'cancelled' }), 'task-ended');
	assert.equal(clearRule.decisionClearCause({ status: 'pending', taskId: 't-1', taskStatus: 'missing' }), 'task-ended');
	assert.equal(
		clearRule.decisionClearCause({ status: 'pending', taskId: 't-1', taskStatus: 'waiting', taskWaitingFor: { action: 'send' } }),
		'stale',
	);
	assert.equal(
		clearRule.decisionClearCause({ status: 'pending', taskId: 't-1', taskStatus: 'running' }),
		'stale',
	);
	assert.equal(
		clearRule.decisionClearCause({
			status: 'pending',
			taskId: 't-1',
			taskStatus: 'waiting',
			taskWaitingFor: { action: 'answer', ref: 'b-1' },
			batchId: 'b-2',
		}),
		'stale',
		'ref 不匹配 = 不在等这批答案',
	);
	assert.equal(
		clearRule.decisionClearCause({ status: 'pending', taskId: 't-1', taskStatus: 'waiting', taskWaitingFor: { action: 'answer', ref: 'b-1' }, batchId: 'b-1' }),
		null,
		'任务确实在等这批答案 → 活着',
	);
	assert.equal(
		clearRule.decisionClearCause({ status: 'pending', taskId: 't-1', taskStatus: 'waiting', taskWaitingFor: { action: 'answer' }, sessionAlive: false }),
		'session-gone',
	);
	// 查不到 = 待定：null 不是 false，不许当成「会话已不在」。
	assert.equal(clearRule.decisionClearCause({ status: 'pending', sessionAlive: null }), null);
	assert.equal(clearRule.decisionClearCause({ status: 'pending', sessionId: 's-x', sessionAlive: false }), 'session-gone');
	// 单条视图没查任务事实：不知道就不清（clear.eligible=false）。
	assert.equal(clearRule.decisionClearCause({ status: 'pending', taskId: 't-1' }), null);
});

await ok('① 文案：摘要与理由都要能读懂（不统一一句话）', async () => {
	assert.equal(clearRule.decisionClearSummary('task-ended'), '已清除 · 未回答 · 请求方已结束');
	assert.equal(clearRule.decisionClearSummary('session-gone'), '已清除 · 未回答 · 请求方会话已不在');
	assert.equal(clearRule.decisionClearSummary('stale'), '已清除 · 未回答 · 请求方已不在等待答案');
	const ended = clearRule.decisionClearReason('task-ended', { status: 'pending', taskId: 't-9', taskStatus: 'done' });
	assert.match(ended, /t-9/);
	assert.match(ended, /done/);
	const gone = clearRule.decisionClearReason('session-gone', { status: 'pending', sessionId: 's-gone' });
	assert.match(gone, /s-gone/);
});

/* ------------------------------ ② 活着的 pending ------------------------------ */

await ok('② 反向断言：活着的 pending 不可清除（只能回答或转交）', async () => {
	const { task, id } = await askOnTask('s-live', { goal: '活着' });
	const view = await viewOf(id);
	assert.ok(view, '活着的 pending 要在列表里');
	assert.equal(view.status, 'pending');
	assert.equal(view.clear.eligible, false, '任务在等这批答案 + 会话在 → 不许清除');
	assert.equal(view.clear.summary, null);
	assert.equal(view.clear.taskStatus, 'waiting');
	await rejectionCode(() => flow.clearDecisions({ ids: [id] }, { sessionId: 'web', kind: 'user' }), 'E_NOT_CLEARABLE');
	const after = await decisions.getRequest(id);
	assert.equal(after.status, 'pending', '被拒绝的清除不许改盘');
	assert.equal(after.cleared, undefined);
	assert.equal(after.path.length, 0);
	assert.equal((await store.getTask(task.id)).status, 'waiting', '任务状态一动不动');
});

/* ------------------------------ ③ 清除只落盘 ------------------------------ */

await ok('③ 不在等答案的 pending：列表不返回、clearDecisions 清除后 cleared + 留痕 + 不叫醒', async () => {
	const { task, id } = await askOnTask('s-stale', { goal: '陈旧', refMismatch: true });
	assert.equal(await viewOf(id), undefined, '列表只返回活着的 pending');
	const request = await decisions.getRequest(id);
	const view = flow.decisionView(request, {
		status: request.status,
		taskId: request.from.taskId,
		taskStatus: (await store.getTask(task.id)).status,
		taskWaitingFor: (await store.getTask(task.id)).waitingFor,
		batchId: request.batchId,
		sessionId: request.from.sessionId,
		sessionAlive: true,
	});
	assert.equal(view.clear.eligible, true);
	assert.equal(view.clear.cause, 'stale');

	const emittedBefore = emitted.length;
	const inboxBefore = (await inbox.peekInbox('web-main', 50)).length;
	const result = await flow.clearDecisions({ ids: [id] }, { sessionId: 'web', kind: 'user' });
	assert.deepEqual(result.ids, [id]);
	assert.equal(result.causes[id], 'stale');

	const cleared = await decisions.getRequest(id);
	assert.equal(cleared.status, 'cleared', '清除 = 状态 cleared');
	assert.equal(cleared.answer, undefined, '不是回答：不许编答案');
	assert.equal(cleared.cleared.cause, 'stale');
	assert.equal(cleared.cleared.by.kind, 'user');
	assert.equal(cleared.cleared.by.sessionId, 'web');
	assert.ok(cleared.cleared.at > 0);
	assert.match(cleared.cleared.reason, /没有在等这批答案/);
	assert.equal(cleared.path.length, 1);
	assert.equal(cleared.path[0].sessionId, 'web');
	assert.match(cleared.path[0].note, /^清除（不回答）：/);
	assert.equal((await store.getTask(task.id)).status, 'waiting', '不改任何任务状态');
	assert.equal(emitted.length, emittedBefore, '不 emit（否则页面会立刻重拉，摘要看不见）');
	assert.equal((await inbox.peekInbox('web-main', 50)).length, inboxBefore, '不往收件箱里塞东西');
});

await ok('③ 清完就不再复现：pending 列表里没有它；重复清除被拒', async () => {
	const { id } = await askOnTask('s-stale', { goal: '清完', refMismatch: true });
	await flow.clearDecisions({ ids: [id] }, { sessionId: 'web', kind: 'user' });
	assert.equal(await viewOf(id), undefined);
	await rejectionCode(() => flow.clearDecisions({ ids: [id] }, { sessionId: 'web', kind: 'user' }), 'E_DECISION_STATE');
});

await ok('③ 单条视图（SSE 推的新卡）不会把没查事实的活卡标成可清除', async () => {
	const { id } = await askOnTask('s-live', { goal: '视图' });
	const request = await decisions.getRequest(id);
	const view = flow.decisionView(request);
	assert.equal(view.clear.eligible, false);
	assert.equal(view.clear.sessionAlive, null);
});

/* ------------------------------ ④ 自动清理 ------------------------------ */

await ok('④ 自动清理：终态/取消的请求方任务 → task-ended；活着的 pending 不动', async () => {
	const live = await askOnTask('s-sweep-live', { goal: '自动清理活着' });
	const term = await askOnTask('s-sweep-term', { goal: '自动清理终态' });
	await store.transition(term.task.id, 'cancelled', { error: null });

	const before = emitted.length;
	const cleared = await flow.sweepDecisions();
	assert.ok(cleared.includes(term.id), '终态任务的 pending 要自动 clear');
	assert.ok(!cleared.includes(live.id), '活着的 pending 不许清');
	const termAfter = await decisions.getRequest(term.id);
	assert.equal(termAfter.status, 'cleared');
	assert.equal(termAfter.cleared.cause, 'task-ended');
	assert.equal(termAfter.cleared.by.kind, 'system');
	assert.equal((await decisions.getRequest(live.id)).status, 'pending');
	assert.equal(emitted.length, before, '自动清理也不 emit');
});

await ok('④ 自动清理：孤儿任务（记录不存在）与旧 deferred/expired/stale 状态读侧归一', async () => {
	const orphan = writePending({ id: 'req-orphan-0001', sessionId: 's-gone-1', taskId: 't-missing-0001' });
	const cleared = await flow.sweepDecisions();
	assert.ok(cleared.includes(orphan));
	const orphanAfter = await decisions.getRequest(orphan);
	assert.equal(orphanAfter.status, 'cleared');
	assert.equal(orphanAfter.cleared.cause, 'task-ended');
	assert.match(orphanAfter.cleared.reason, /已不存在/);

	for (const [id, oldStatus] of [
		['req-legacy-def0001', 'deferred'],
		['req-legacy-exp0001', 'expired'],
		['req-legacy-sta0001', 'stale'],
	]) {
		writePending({ id, sessionId: 's-live', status: oldStatus });
		const read = await decisions.getRequest(id);
		assert.equal(read.status, 'cleared', `${oldStatus} 旧状态读成 cleared`);
	}
});

await ok('④ 自动清理：主脑会话问用户的卡在会话没了之后 clear（session-gone）', async () => {
	const liveMain = await decisions.askBatch(
		{ to: 'user', questions: [{ question: '主脑还活着' }] },
		{ sessionId: 's-main', taskId: null, agent: 'main', depth: 1 },
	);
	assert.ok(await viewOf(liveMain.requests[0].id), '主脑会话还在 → 活着');
	const gone = writePending({ id: 'req-session-gone-0001', sessionId: 's-nowhere' });
	const cleared = await flow.sweepDecisions();
	assert.ok(cleared.includes(gone), '会话不在 → 自动 clear');
	const after = await decisions.getRequest(gone);
	assert.equal(after.status, 'cleared');
	assert.equal(after.cleared.cause, 'session-gone');
	assert.equal((await decisions.getRequest(liveMain.requests[0].id)).status, 'pending', '活着的主脑决策不动');
});

/* ------------------------------ ⑤ 删掉的旧语义 ------------------------------ */

await ok('⑤ 旧语义已删：hub-retract-decisions.mjs 不存在，正常决策不落 expiresAt', async () => {
	assert.equal(existsSync(join(root, 'scripts/hub-retract-decisions.mjs')), false, 'retract 脚本已删');
	const { requests } = await decisions.askBatch({ to: 'parent', questions: [{ question: 'q' }] }, {
		sessionId: 's-live',
		taskId: 't-1',
		parentSessionId: 'web-main',
	});
	assert.equal('expiresAt' in requests[0], false);
	const indexSrc = readFileSync(join(root, 'server/index.ts'), 'utf8');
	assert.match(indexSrc, /const sweptDecisions = await sweepDecisions\(\)/, '启动对账要自动 clear 陈旧 pending');
	assert.match(indexSrc, /startHubTicker\([\s\S]*sweepDecisions\(\)/, 'ticker 要挂决策自动清理');
});

/* ------------------------------ 收尾 ------------------------------ */

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) console.error(`\n${failures.length} 项失败，${passed} 项通过`);
await reportGate({
	name: 'check-hub-decision-clear',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败，${passed} 项通过` : `全部通过（${passed} 项）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `全部通过（${passed} 项）` },
});
