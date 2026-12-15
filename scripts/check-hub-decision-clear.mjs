#!/usr/bin/env node
/**
 * 回归检查：决策「清除」（= 留痕的「不回答」）+ 请求方收回脚本（`scripts/hub-retract-decisions.mjs`）。
 *
 *   node scripts/check-hub-decision-clear.mjs
 *
 * 为什么需要它：清除不是隐藏卡片 —— 它会改盘（status → deferred），还会给人一个「不用回答」的出口。
 * 一旦条件放宽，就会变成「把不想回答的问题删掉」。所以锁四件事：
 *   1. 可清除的三条：expiresAt 已过 / 请求方任务已终态 / 请求方会话已不在（查不到 = 待定，不清）；
 *   2. **反向断言**：活着的 pending 一条都不 eligible，`clearDecisions` 直接拒绝；
 *   3. 清除只落盘：状态 deferred + cleared 留痕 + path；**不改任务状态、不投递、不 emit**；
 *   4. 收回脚本：默认 dry-run、`--yes` 才落盘、重复执行幂等（非 pending 跳过）。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

/** 建一个 running 任务，再从它的会话问一道（to:'user'，不需要派活者）。 */
async function askFrom(sessionId, { goal = '清除判定', expiresAt } = {}) {
	const task = await store.createTask({ goal, agent: 'agent-clear', parent: { sessionId: 'web-main', taskId: null } });
	await store.transition(task.id, 'running', { sessionId });
	const asked = await decisions.askBatch(
		{ to: 'user', questions: [{ question: `要不要动 ${goal}？` }], ...(expiresAt ? { expiresAt } : {}) },
		{ sessionId, taskId: task.id, agent: task.agent, depth: task.depth },
	);
	return { task, id: asked.requests[0].id };
}

/** 直接写一条 pending 请求（askBatch 不接受过去的 expiresAt，过期用例只能造盘）。 */
function writePending({ id, sessionId, expiresAt, taskId = null }) {
	const at = Date.now() - 60_000;
	const request = {
		v: 1,
		id,
		batchId: `batch-${id}`,
		from: { sessionId, taskId, agent: 'agent-clear', depth: 1 },
		to: 'user',
		toSessionId: null,
		question: '这条是过期卡',
		options: [],
		multi: false,
		...(expiresAt ? { expiresAt } : {}),
		status: 'pending',
		path: [],
		createdAt: at,
		updatedAt: at,
	};
	mkdirSync(DECISIONS_DIR, { recursive: true });
	writeFileSync(join(DECISIONS_DIR, `${id}.json`), `${JSON.stringify(request, null, 2)}\n`, 'utf8');
	return id;
}

function writeSession(sessionId) {
	mkdirSync(sessions, { recursive: true });
	writeFileSync(join(sessions, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`), '', 'utf8');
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

/* ------------------------------ ① 纯函数：三条规则 ------------------------------ */

await ok('① 规则：只有 pending 才谈得上清除', async () => {
	assert.equal(clearRule.decisionClearCause({ status: 'answered', expiresAt: 1 }), null);
	assert.equal(clearRule.decisionClearCause({ status: 'deferred' }), null);
	assert.equal(clearRule.decisionClearCause({ status: 'stale' }), null);
	assert.equal(clearRule.decisionClearCause({ status: 'pending' }), null, '活着 = 不可清除');
});

await ok('① 规则：过期 / 任务终态 / 会话不在，各给一个 cause', async () => {
	const now = 1_000_000;
	assert.equal(clearRule.decisionClearCause({ status: 'pending', expiresAt: now - 1 }, now), 'expired');
	assert.equal(clearRule.decisionClearCause({ status: 'pending', expiresAt: now + 1 }, now), null);
	assert.equal(clearRule.decisionClearCause({ status: 'pending', taskTerminal: true }, now), 'task-ended');
	assert.equal(clearRule.decisionClearCause({ status: 'pending', taskTerminal: false }, now), null);
	assert.equal(clearRule.decisionClearCause({ status: 'pending', sessionAlive: false }, now), 'session-gone');
	// 查不到 = 待定：null 不是 false，不许当成「会话已不在」。
	assert.equal(clearRule.decisionClearCause({ status: 'pending', sessionAlive: null }, now), null);
	assert.equal(clearRule.decisionClearCause({ status: 'pending', taskTerminal: null }, now), null);
});

await ok('① 文案：摘要与理由都要能读懂（不统一一句话）', async () => {
	assert.equal(clearRule.decisionClearSummary('expired'), '已清除 · 未回答 · 请求已过期');
	assert.equal(clearRule.decisionClearSummary('task-ended'), '已清除 · 未回答 · 请求方已结束');
	assert.equal(clearRule.decisionClearSummary('session-gone'), '已清除 · 未回答 · 请求方会话已不在');
	const expired = clearRule.decisionClearReason('expired', { status: 'pending', expiresAt: Date.parse('2026-01-02T03:04:05Z') });
	assert.match(expired, /2026-01-02T03:04:05\.000Z/);
	const ended = clearRule.decisionClearReason('task-ended', { status: 'pending', taskId: 't-9', taskStatus: 'done' });
	assert.match(ended, /t-9/);
	assert.match(ended, /done/);
	const gone = clearRule.decisionClearReason('session-gone', { status: 'pending', sessionId: 's-gone' });
	assert.match(gone, /s-gone/);
});

/* ------------------------------ ② 待定：会话目录读不到 ------------------------------ */

await ok('② 会话目录还不存在 → sessionAlive 待定（null），不当作「已不在」', async () => {
	const { id } = await askFrom('s-unknown');
	const view = await viewOf(id);
	assert.ok(view, '这张卡要在 pending 列表里');
	assert.equal(view.clear.eligible, false, '判不了就不给清除');
	assert.equal(view.clear.sessionAlive, null, '待定要如实写 null');
	assert.equal(view.clear.taskStatus, 'running');
});

/* ------------------------------ ③ 反向断言：活着的 pending ------------------------------ */

await ok('③ 反向断言：活着的 pending 不可清除（只能回答或转交）', async () => {
	writeSession('s-live');
	const { task, id } = await askFrom('s-live');
	const view = await viewOf(id);
	assert.ok(view);
	assert.equal(view.status, 'pending');
	assert.equal(view.clear.eligible, false, '任务在跑 + 会话在 + 没过期 → 不许清除');
	assert.equal(view.clear.summary, null);
	assert.equal(view.clear.taskStatus, 'running');
	assert.equal(view.clear.sessionAlive, true);
	await rejectionCode(() => flow.clearDecisions({ ids: [id] }, { sessionId: 'web', kind: 'user' }), 'E_NOT_CLEARABLE');
	const after = await decisions.getRequest(id);
	assert.equal(after.status, 'pending', '被拒绝的清除不许改盘');
	assert.equal(after.cleared, undefined);
	assert.equal(after.path.length, 0);
	assert.equal((await store.getTask(task.id)).status, 'running', '任务状态一动不动');
});

/* ------------------------------ ④ 三条可清除的路径 ------------------------------ */

await ok('④ 过期：eligible=expired；清除后 deferred + 留痕 + 不叫醒', async () => {
	writeSession('s-expired');
	const { task } = await askFrom('s-expired', { goal: '过期卡' });
	const id = writePending({ id: 'req-clear-expired-0001', sessionId: 's-expired', expiresAt: Date.now() - 1_000, taskId: task.id });
	const view = await viewOf(id);
	assert.equal(view.clear.eligible, true);
	assert.equal(view.clear.cause, 'expired');
	assert.equal(view.clear.summary, '已清除 · 未回答 · 请求已过期');
	assert.match(view.clear.reason, /expiresAt/);

	const emittedBefore = emitted.length;
	const inboxBefore = (await inbox.peekInbox('web-main', 50)).length;
	const result = await flow.clearDecisions({ ids: [id] }, { sessionId: 'web', kind: 'user' });
	assert.deepEqual(result.ids, [id]);
	assert.equal(result.causes[id], 'expired');

	const cleared = await decisions.getRequest(id);
	assert.equal(cleared.status, 'deferred', '清除 = defer 语义');
	assert.equal(cleared.answer, undefined, '不是回答：不许编答案');
	assert.equal(cleared.cleared.cause, 'expired');
	assert.equal(cleared.cleared.by.kind, 'user');
	assert.equal(cleared.cleared.by.sessionId, 'web');
	assert.ok(cleared.cleared.at > 0);
	assert.match(cleared.cleared.reason, /请求已过期/);
	assert.equal(cleared.path.length, 1);
	assert.equal(cleared.path[0].sessionId, 'web');
	assert.match(cleared.path[0].note, /^清除（不回答）：/);
	assert.equal((await store.getTask(task.id)).status, 'running', '不改任何任务状态');
	assert.equal(emitted.length, emittedBefore, '不 emit（否则页面会立刻重拉，摘要看不见）');
	assert.equal((await inbox.peekInbox('web-main', 50)).length, inboxBefore, '不往收件箱里塞东西');
});

await ok('④ 请求方任务已终态：eligible=task-ended，摘要写「请求方已结束」', async () => {
	writeSession('s-ended');
	const { task, id } = await askFrom('s-ended', { goal: '任务已结束' });
	// `outcome` 不在补丁面里（它是 `closed` 事件自带的）：写进来会被 `E_PATCH_FIELD` 拒收。
	// P1：done 只能从收尾标记置位后来——先走 closing 事件再落地。
	await store.transition(task.id, 'closing', {});
	await store.transition(task.id, 'done', { endedAt: Date.now() });
	const view = await viewOf(id);
	assert.equal(view.clear.eligible, true);
	assert.equal(view.clear.cause, 'task-ended');
	assert.equal(view.clear.taskStatus, 'done');
	assert.equal(view.clear.summary, '已清除 · 未回答 · 请求方已结束');
	await flow.clearDecisions({ ids: [id] }, { sessionId: 'web', kind: 'user' });
	const cleared = await decisions.getRequest(id);
	assert.equal(cleared.status, 'deferred');
	assert.equal(cleared.cleared.cause, 'task-ended');
	assert.match(cleared.cleared.reason, new RegExp(task.id));
	assert.match(cleared.cleared.reason, /done/);
});

await ok('④ 请求方会话已不在：eligible=session-gone', async () => {
	const { id } = await askFrom('s-gone');
	const view = await viewOf(id);
	assert.equal(view.clear.sessionAlive, false);
	assert.equal(view.clear.eligible, true);
	assert.equal(view.clear.cause, 'session-gone');
	assert.equal(view.clear.summary, '已清除 · 未回答 · 请求方会话已不在');
});

await ok('④ 清完就不再复现：pending 列表里没有它；重复清除被拒', async () => {
	const id = writePending({ id: 'req-clear-gone-0002', sessionId: 's-gone' });
	assert.ok(await viewOf(id), '清之前它在 pending 列表里');
	await flow.clearDecisions({ ids: [id] }, { sessionId: 'web', kind: 'user' });
	assert.equal(await viewOf(id), undefined, '清之后 pending 列表不再返回它（刷新 / 重启都不复现）');
	await rejectionCode(() => flow.clearDecisions({ ids: [id] }, { sessionId: 'web', kind: 'user' }), 'E_DECISION_STATE');
});

await ok('④ 单条视图（SSE 推的新卡）也不会把活卡标成可清除', async () => {
	const { id } = await askFrom('s-live');
	const request = await decisions.getRequest(id);
	const view = flow.decisionView(request);
	assert.equal(view.clear.eligible, false, '没查事实时只认过期，不猜任务 / 会话');
	assert.equal(view.clear.sessionAlive, null);
});

/* ------------------------------ ⑤ 收回脚本 ------------------------------ */

const script = join(root, 'scripts/hub-retract-decisions.mjs');
function runScript(args) {
	return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

await ok('⑤ 收回脚本：默认 dry-run 不落盘', async () => {
	const id = writePending({ id: 'req-retract-0003', sessionId: 's-gone' });
	const result = runScript(['--dir', DECISIONS_DIR, '--retract', `${id}=时过境迁，已被后续实现覆盖`]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /dry-run/);
	assert.match(result.stdout, /would defer/);
	assert.match(result.stdout, /时过境迁，已被后续实现覆盖/);
	const untouched = JSON.parse(readFileSync(join(DECISIONS_DIR, `${id}.json`), 'utf8'));
	assert.equal(untouched.status, 'pending', 'dry-run 不许改盘');
});

await ok('⑤ 收回脚本：--yes 落盘（deferred + cleared + path），再跑一次幂等', async () => {
	const id = writePending({ id: 'req-retract-0004', sessionId: 's-gone' });
	const first = runScript(['--dir', DECISIONS_DIR, '--yes', '--retract', `${id}=时过境迁，已被后续实现覆盖`]);
	assert.equal(first.status, 0, first.stderr);
	assert.match(first.stdout, /deferred（已落盘）/);
	const retracted = JSON.parse(readFileSync(join(DECISIONS_DIR, `${id}.json`), 'utf8'));
	assert.equal(retracted.status, 'deferred');
	assert.equal(retracted.cleared.cause, 'requester-retracted');
	assert.equal(retracted.cleared.by.kind, 'script');
	assert.equal(retracted.cleared.reason, '时过境迁，已被后续实现覆盖');
	assert.match(retracted.path.at(-1).note, /^收回（不回答）：/);
	assert.ok(retracted.updatedAt >= retracted.createdAt);

	const again = runScript(['--dir', DECISIONS_DIR, '--yes', '--retract', `${id}=时过境迁，已被后续实现覆盖`]);
	assert.equal(again.status, 0, again.stderr);
	assert.match(again.stdout, /skip（已经是 deferred）/);
	const still = JSON.parse(readFileSync(join(DECISIONS_DIR, `${id}.json`), 'utf8'));
	assert.deepEqual(still.cleared, retracted.cleared, '幂等：第二次不许覆盖第一次的留痕');
	assert.equal(still.path.length, retracted.path.length);
});

await ok('⑤ 收回脚本：未知 id 报错（退出码 1），不静默成功', async () => {
	const result = runScript(['--dir', DECISIONS_DIR, '--retract', 'req-does-not-exist-9999=理由']);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /没处理成功/);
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
