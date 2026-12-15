#!/usr/bin/env node
/**
 * 回归检查：轮次计时（activeMs）在所有「重开会话」的路径上都真的记上了。
 *
 *   node scripts/check-hub-active-ms.mjs
 *
 * 真实现场（t-mx5hvah2-5558）：`usage` 记了 456160 tokens / 32 calls，`activeMs` 却是 0；
 * 17 个自动续跑过的任务里 16 个都是 0（唯一非 0 的那个后来又被打回重跑过一轮）。后果不是显示：
 * （P1 注：预算模型已删，`activeMs` 现在的消费者是展示与 metrics；轮次计量的性质不变。）
 *
 * 根因（插桩实测，不是读代码猜的）：`startTurn` 的「读任务 → 写 turnStartedAt」与
 * `transition` 的「读任务 → 写整份快照」并发时互相覆盖。启动自动续跑的顺序恰好是
 * 「挂钩子 → `prompt`（同步 emit `turn` → startTurn）→ `interrupted → running` 迁移」，
 * 迁移读到的是还没带 turnStartedAt 的旧快照，写回时把它清成 null；这一轮 settle 时
 * `endTurn` 找不到在跑的轮次，`activeMs` 就停 0。
 *
 * 这里锁八件事（不依赖「sleep 多久」这类不确定因素：时间由假 chat 的 turn 事件给定）：
 *  1. 正常一轮：`turn` 记起跑 → `settled` 后 `activeMs > 0`、`turnStartedAt === null`、
 *     `timerAttached === true`；
 *  2. 机制：`startTurn` 之后同一个 tick 里 `transition`，`turnStartedAt` 不能被旧快照覆盖；
 *  3. 启动自动续跑（K12）：重开的会话挂上钩子，`turn`/`settled` 累加 `activeMs`，不是 0；
 *  4. `hub_send` 续跑（K7 的 interrupted / blocked 恢复分支）：重开会话也要挂钩子，
 *     `turn`/`settled` 累加 `activeMs`；
 *  5. 暂停恢复（waiting(send) → running）：同上，恢复后那一轮也要记；
 *  6. 反向 A：`HubDeps.attachTaskSession` 没注入 → 任务被标成「计时未挂上」
 *     （`timerAttached === false`），不是安静地 `activeMs: 0`；
 *  7. 反向 B：会话没有 `on()`（钩子挂不上）→ 同一条标记；`hub_status` 文字视图显式区分
 *     「计时未挂上」/「活动 Xm」/ detail 模式的「计时=未开始|计时中|已量到|未挂上|未知」；
 *  8. 同一个 chat 只挂一次钩子（重复 `attachSessionHooks` 不会把一轮结算两遍）；
 *  9. 重启续跑把“丢了多少”记进 `resumed.lostMs`：算得出来写数字，计时不可信写 `null`（**不是 0**）。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-active-ms-'));
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_SESSION_DIR = join(dir, 'sessions');
process.env.PI_MCP = '0';
delete process.env.PI_HUB_AUTO_RESUME;
delete process.env.PI_HUB_STARTUP_RECOVER;
mkdirSync(process.env.PI_RUNTIME_DIR, { recursive: true });
mkdirSync(process.env.PI_SESSION_DIR, { recursive: true });

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubFlow = await import(join(root, 'server/hub/decisions-flow.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));

/* ------------------------------ 假会话层 ------------------------------ */

const chats = new Map(); // sendToTask 能 find 到的（在内存里）
const reopenable = new Map(); // 只能按 sessionId 重开的（模拟会话被空闲回收后重开）

/**
 * 假 chat。`prompt()` 的第一件事就是同步 emit `turn`——真实现见
 * `server/engine/session.ts` 的 `Session.prompt`（`this.emit('turn', { at: Date.now() })`）。
 * `turnAt` 决定这一轮「从什么时候开始跑」，让 activeMs 的断言不依赖 sleep 时长。
 */
function fakeChat(sessionId, { turnAt = Date.now(), withOn = true, usage = 4321, toolCalls = 7 } = {}) {
	const listeners = new Map();
	const chat = {
		id: `hub:${sessionId}`,
		sessionId,
		busy: false,
		turnAt,
		prompts: [],
		on: withOn
			? (event, listener) => {
					if (!listeners.has(event)) listeners.set(event, []);
					listeners.get(event).push(listener);
					return () => undefined;
				}
			: undefined,
		listenerCount(event) {
			return (listeners.get(event) ?? []).length;
		},
		emit(event, payload) {
			for (const listener of listeners.get(event) ?? []) listener(payload);
		},
		async prompt(text, mode) {
			chat.prompts.push({ text, mode });
			chat.busy = true;
			if (withOn) chat.emit('turn', { at: chat.turnAt });
		},
		async abort() {
			chat.busy = false;
		},
		stats: () => ({ usage, toolCalls }),
	};
	return chat;
}

/** 一轮结束：真实现是 `Session.prompt` 的 finally 里 emit（`server/engine/session.ts`）。 */
function settle(chat) {
	chat.busy = false;
	chat.emit('settled', {});
}

/** 注入 / 不注入轮次钩子两套 deps（`attachTaskSession` 是组合根在生产里注入的那一个）。 */
function initDeps({ attach = true } = {}) {
	hubContracts.initHub({
		registry: {
			start: async () => {
				throw new Error('这里不该起新会话');
			},
			open: async (options) => {
				const chat = reopenable.get(options.sessionId) ?? chats.get(options.sessionId);
				if (!chat) throw new Error(`session not found: ${options.sessionId}`);
				chats.set(options.sessionId, chat);
				return chat;
			},
			find: (key) => chats.get(key),
		},
		wire: () => {},
		readCard: async (id) => ({ id, kind: 'domain', domain: 'docs', maxActive: 1, tools: [] }),
		listCards: async () => [],
		forkCard: async () => {
			throw new Error('no fork');
		},
		countAgents: async () => 1,
		workspaceInfo: () => undefined,
		isWriteTool: () => false,
		isApprovalPending: () => false,
		emit: () => {},
		...(attach ? { attachTaskSession: (task, chat) => hubSpawn.attachTaskLifecycle(task, chat) } : {}),
	});
}

/* ------------------------------ 断言工具 ------------------------------ */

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

/** 轮询等异步回调落地（settled 处理器是 fire-and-forget，没有 Promise 可 await）。 */
async function waitFor(fn, timeout = 2000) {
	const start = Date.now();
	for (;;) {
		const value = await fn();
		if (value) return value;
		if (Date.now() - start > timeout) throw new Error('等待超时');
		await new Promise((done) => setTimeout(done, 10));
	}
}

const parent = { sessionId: 'web-parent' };
let seq = 0;

/** 造一条 running 任务（已起过会话）。 */
async function runningTask(goal, sessionId, options = {}) {
	const task = await hubStore.createTask({ goal, agent: 'agent-ms', parent });
	await hubStore.transition(task.id, 'running', { sessionId });
	chats.set(sessionId, fakeChat(sessionId, options));
	return { task: await hubStore.getTask(task.id), chat: chats.get(sessionId) };
}

/** 清场：把非终态任务收成 cancelled（避免续跑 / 并发槽互相干扰）。 */
async function settleLeftovers() {
	for (const task of await hubStore.listTasks({ limit: 1000 })) {
		if (task.status === 'cancelled' || task.status === 'done' || task.status === 'failed') continue;
		await hubStore.transition(task.id, 'cancelled', { error: null }).catch(() => undefined);
	}
	chats.clear();
	reopenable.clear();
}

initDeps();

/* ------------------------------ 用例 ------------------------------ */

await ok('① 正常一轮：turn 记起跑 → settled 后 activeMs > 0、turnStartedAt 回 null、timerAttached = true', async () => {
	const startedAt = Date.now() - 3000;
	const { task, chat } = await runningTask(`正常一轮 ${(seq += 1)}`, 's-normal', { turnAt: startedAt });
	// spawn 路径：launchTask 直接挂的是同一套钩子。
	hubSpawn.attachTaskLifecycle(task, chat);
	await chat.prompt('干活');
	await waitFor(async () => (await hubStore.getTask(task.id)).turnStartedAt !== null);
	assert.equal(
		(await hubStore.getTask(task.id)).turnStartedAt,
		startedAt,
		'起跑时间要等于 turn 事件带的时间戳',
	);
	// worker 先交卷（reported 不是终态，不会替我们结算这一轮），然后这一轮才 settle。
	await hubStore.transition(task.id, 'reported', { error: null }, Date.now(), { by: 'worker', ref: 'report:done' });
	settle(chat);
	const after = await waitFor(async () => {
		const current = await hubStore.getTask(task.id);
		return current.turnStartedAt === null ? current : null;
	});
	assert.ok(after.activeMs > 0, `activeMs 该 > 0，实际 ${after.activeMs}`);
	assert.ok(after.activeMs >= 3000, `这一轮至少跑了 3s，实际 ${after.activeMs}ms`);
	assert.equal(after.timerAttached, true, '量到过一轮 → timerAttached 该是 true');
	assert.ok(after.usage.tokens > 0, '用量照旧要在 settle 时落盘');
});

await ok('② 机制：startTurn 之后同 tick 的 transition 不能把 turnStartedAt 覆盖回 null', async () => {
	const { task } = await runningTask(`机制 ${(seq += 1)}`, 's-mech');
	await hubStore.transition(task.id, 'session_lost', { error: 'process-restart' });
	const at = Date.now() - 1000;
	// 真实现场就是这个形状：prompt 同步 emit turn（startTurn 还没写完）→ 立刻 session_lost → running。
	const pStart = hubStore.startTurn(task.id, at);
	const pTransition = hubStore.transition(task.id, 'running', { error: null }, at + 1, {
		by: 'system',
		ref: 'auto-resume',
	});
	await Promise.all([pStart, pTransition]);
	const after = await hubStore.getTask(task.id);
	assert.equal(after.turnStartedAt, at, 'turnStartedAt 被那份没带它的旧快照盖掉了（activeMs 会永远 0）');
	assert.equal(after.status, 'running');
});

await ok('③ 启动自动续跑：重开的会话挂钩子，turn/settled 累加 activeMs（不是 0）', async () => {
	await settleLeftovers();
	const turnAt = Date.now() - 5000;
	const task = await hubStore.createTask({ goal: `自动续跑 ${(seq += 1)}`, agent: 'agent-ms', parent });
	await hubStore.transition(task.id, 'running', { sessionId: `s-auto-${task.id}` }, Date.now() - 60_000);
	await hubStore.transition(task.id, 'session_lost', { error: 'process-restart' }, Date.now() - 1_000);
	reopenable.set(`s-auto-${task.id}`, fakeChat(`s-auto-${task.id}`, { turnAt }));

	const out = await hubStore.autoResumeInterrupted();
	assert.deepEqual(out.resumed, [task.id], `该被续跑，实际 ${JSON.stringify(out)}`);
	const chat = chats.get(`s-auto-${task.id}`);
	assert.ok(chat, '续跑要重开这个会话');
	assert.equal(chat.listenerCount('turn'), 1, '重开的会话要挂 turn 钩子');
	assert.equal(chat.listenerCount('settled'), 3, '重开的会话要挂 settled 钩子（结算 / 用量 / 收尾提醒）');

	const during = await hubStore.getTask(task.id);
	assert.equal(during.status, 'running');
	assert.equal(during.turnStartedAt, turnAt, '续跑那一轮的起跑时间要活下来（修前这里是 null）');

	// 续跑后又交卷 + settle：这一轮要真的并进 activeMs。
	await hubStore.transition(task.id, 'reported', { error: null }, Date.now(), { by: 'worker', ref: 'report:done' });
	settle(chat);
	const after = await waitFor(async () => {
		const current = await hubStore.getTask(task.id);
		return current.turnStartedAt === null ? current : null;
	});
	assert.ok(after.activeMs >= 5000, `续跑那一轮至少 5s，实际 ${after.activeMs}ms`);
	assert.equal(after.timerAttached, true);
});

await ok('④ hub_send 续跑（K7 的 interrupted 分支）：重开的会话同样记账', async () => {
	await settleLeftovers();
	const turnAt = Date.now() - 4000;
	const task = await hubStore.createTask({ goal: `hub_send 续跑 ${(seq += 1)}`, agent: 'agent-ms', parent });
	await hubStore.transition(task.id, 'running', { sessionId: 's-send' }, Date.now() - 60_000);
	await hubStore.transition(task.id, 'session_lost', { error: null }, Date.now() - 1_000);
	// 会话被空闲回收：内存里 find 不到，只能按 sessionId 重开。
	reopenable.set('s-send', fakeChat('s-send', { turnAt }));

	const out = await hubSpawn.sendToTask({ task: task.id, text: '继续' }, { sessionId: 'web-parent' });
	assert.equal(out.status, 'running');
	const chat = chats.get('s-send');
	assert.ok(chat.prompts.length >= 1, '续跑要给会话发话');
	assert.equal(chat.listenerCount('turn'), 1, 'hub_send 重开的会话要挂 turn 钩子（修前是 0）');
	assert.ok(chat.listenerCount('settled') >= 1, 'hub_send 重开的会话要挂 settled 钩子');

	await waitFor(async () => (await hubStore.getTask(task.id)).turnStartedAt !== null);
	await hubStore.transition(task.id, 'reported', { error: null }, Date.now(), { by: 'worker', ref: 'report:done' });
	settle(chat);
	const after = await waitFor(async () => {
		const current = await hubStore.getTask(task.id);
		return current.turnStartedAt === null && current.activeMs > 0 ? current : null;
	});
	assert.ok(after.activeMs >= 4000, `续跑那一轮至少 4s，实际 ${after.activeMs}ms`);
	assert.equal(after.timerAttached, true, '量到过 → timerAttached 该是 true');
});

await ok('⑤ 暂停恢复（paused → running）：恢复后那一轮也记账', async () => {
	await settleLeftovers();
	const turnAt = Date.now() - 2000;
	const task = await hubStore.createTask({ goal: `暂停恢复 ${(seq += 1)}`, agent: 'agent-ms', parent });
	await hubStore.transition(task.id, 'running', { sessionId: 's-resume' }, Date.now() - 60_000);
	await hubStore.transition(
		task.id,
		'waiting',
		{ waitingFor: { by: 'main', action: 'send', reason: '等人决定' } },
		Date.now() - 30_000,
		{ ref: 'pause-request' },
	);
	reopenable.set('s-resume', fakeChat('s-resume', { turnAt }));

	const out = await hubSpawn.sendToTask({ task: task.id, text: '接着干' }, { sessionId: 'web-parent' });
	assert.equal(out.status, 'running');
	const chat = chats.get('s-resume');
	assert.match(chat.prompts[0].text, /【恢复】/, '恢复要带断点摘要');
	assert.equal(chat.listenerCount('turn'), 1, '恢复重开的会话要挂 turn 钩子（修前是 0）');
	await waitFor(async () => (await hubStore.getTask(task.id)).turnStartedAt !== null);

	await hubStore.transition(task.id, 'reported', { error: null }, Date.now(), { by: 'worker', ref: 'report:done' });
	settle(chat);
	const after = await waitFor(async () => {
		const current = await hubStore.getTask(task.id);
		return current.turnStartedAt === null && current.activeMs > 0 ? current : null;
	});
	assert.ok(after.activeMs >= 2000, `恢复后那一轮至少 2s，实际 ${after.activeMs}ms`);
	assert.equal(after.timerAttached, true);
	// P1：没有暂停计时了——等待段就是墙钟的一部分，但**不进 activeMs**（activeMs 只累计轮次）。
	assert.equal(after.waitingFor, null, '恢复后等待语义清空');
	assert.ok(after.activeMs >= 2000 && after.activeMs < 60_000, `activeMs 只算轮次（不含 30s 等待段），实际 ${after.activeMs}`);
});

await ok('⑥ 反向 A：attachTaskSession 没注入 → 标「计时未挂上」，不是安静地 activeMs: 0', async () => {
	await settleLeftovers();
	initDeps({ attach: false });
	try {
		const task = await hubStore.createTask({ goal: `没注入钩子 ${(seq += 1)}`, agent: 'agent-ms', parent });
		await hubStore.transition(task.id, 'running', { sessionId: `s-bare-${task.id}` }, Date.now() - 60_000);
		await hubStore.transition(task.id, 'session_lost', { error: 'process-restart' }, Date.now() - 1_000);
		reopenable.set(`s-bare-${task.id}`, fakeChat(`s-bare-${task.id}`));
		const out = await hubStore.autoResumeInterrupted();
		assert.deepEqual(out.resumed, [task.id], '续跑本身照旧');
		const after = await waitFor(async () => {
			const current = await hubStore.getTask(task.id);
			return current.timerAttached === false ? current : null;
		});
		assert.equal(after.activeMs, 0, '没挂上钩子必然量不到');
		assert.equal(after.timerAttached, false, '必须显式标成「计时未挂上」，不能静默 0');
		// 视图层也要能看出来：0 在这里不是「没花时间」。
		const line = hubFlow.renderStatus([after], { detail: true });
		assert.match(line, /计时未挂上/, `hub_status 要显式区分，实际：${line}`);
		assert.match(line, /timerAttached=false|计时=未挂上/, `detail 模式要给原值，实际：${line}`);
	} finally {
		initDeps();
	}
});

await ok('⑦ 反向 B：会话没有 on()（钩子挂不上）→ 同样标「计时未挂上」；视图区分 0 与未知', async () => {
	await settleLeftovers();
	const task = await hubStore.createTask({ goal: `没有 on ${(seq += 1)}`, agent: 'agent-ms', parent });
	await hubStore.transition(task.id, 'running', { sessionId: 's-no-on' });
	const chat = fakeChat('s-no-on', { withOn: false });
	hubSpawn.attachTaskLifecycle(await hubStore.getTask(task.id), chat);
	const after = await waitFor(async () => {
		const current = await hubStore.getTask(task.id);
		return current.timerAttached === false ? current : null;
	});
	assert.equal(after.activeMs, 0);
	assert.equal(after.timerAttached, false, '挂不上钩子要标出来');

	// 正常量到过的任务：列表视图照旧写「活动 Xm」，detail 模式写「计时=已量到」
	// （0.3.0 #2 起四态分开，旧的「已挂上」被「已量到」取代）。
	await hubStore.patchTask(task.id, { activeMs: 120_000, timerAttached: true });
	const tracked = await hubStore.getTask(task.id);
	const listLine = hubFlow.renderStatus([tracked]);
	assert.match(listLine, /活动 2m/, `量到过的要照旧显示时长，实际：${listLine}`);
	assert.doesNotMatch(listLine, /计时未挂上/);
	const detailLine = hubFlow.renderStatus([tracked], { detail: true });
	assert.match(detailLine, /计时=已量到/, `detail 模式要看得出量到过，实际：${detailLine}`);
	// 老任务（没有这个字段）在 detail 模式里读作「未知」，不替它断言。
	const legacy = { ...tracked, timerAttached: null };
	assert.match(hubFlow.renderStatus([legacy], { detail: true }), /计时=未知/);
});

await ok('⑦b 钩子在、但 turn 没送到 → settled 时同样标「计时未挂上」（这才是真实现场的形状）', async () => {
	await settleLeftovers();
	const task = await hubStore.createTask({ goal: `turn 没送到 ${(seq += 1)}`, agent: 'agent-ms', parent });
	await hubStore.transition(task.id, 'running', { sessionId: 's-no-turn' });
	const chat = fakeChat('s-no-turn');
	hubSpawn.attachTaskLifecycle(await hubStore.getTask(task.id), chat);
	// 只有 settled，没有 turn（修前就是“钩子看着挂上了，turn 没进来却没人知道”）。
	settle(chat);
	const after = await waitFor(async () => {
		const current = await hubStore.getTask(task.id);
		return current.timerAttached === false ? current : null;
	});
	assert.equal(after.activeMs, 0);
	assert.equal(after.timerAttached, false, 'settled 到了但这一轮没记到 → 必须标出来');
});

await ok('⑦c 暂停（P1：立即 abort + 转 waiting，transition 里先结算）不能误标成「计时未挂上」', async () => {
	// 旧断言锁的是 settlePause 的安全点冻结；P1 的 pauseTask 立即 abort 并转 waiting，
	// 「进入等待先在 transition 里结算这一轮」的口径没变（fold 的 waiting 分支 settleOpenTurn）。
	await settleLeftovers();
	const { task, chat } = await runningTask(`暂停不误标 ${(seq += 1)}`, 's-freeze', { turnAt: Date.now() - 3000 });
	hubSpawn.attachTaskLifecycle(task, chat);
	await chat.prompt('干活');
	await waitFor(async () => (await hubStore.getTask(task.id)).turnStartedAt !== null);
	const paused = await hubSpawn.pauseTask({ task: task.id, reason: '检查点' }, { sessionId: 'web-parent' });
	assert.equal(paused.status, 'waiting', '暂停转 waiting');
	assert.equal(paused.waitingFor?.action, 'send', '等主脑发话恢复');
	// 暂停之后这一轮才真正 settle（abort 先到）：turn 见过面 → 不能算「没测到」。
	// 用「用量落盘」当 settled 处理器跑完的信号（同一条回调链上，不靠 sleep 猜）。
	settle(chat);
	const after = await waitFor(async () => {
		const current = await hubStore.getTask(task.id);
		return current.usage.tokens === 4321 ? current : null;
	});
	assert.equal(after.status, 'waiting');
	assert.notEqual(after.timerAttached, false, 'turn 见过了这一轮，不能被误标成没测到');
	assert.ok(after.activeMs >= 3000, `暂停前那一段要算进 activeMs，实际 ${after.activeMs}`);
});

await ok('⑧ 同一个 chat 只挂一次：重复 attachSessionHooks 不会把一轮结算两遍', async () => {
	await settleLeftovers();
	const { task, chat } = await runningTask(`不重复挂 ${(seq += 1)}`, 's-once', { turnAt: Date.now() - 1000 });
	hubStore.attachSessionHooks(task, chat);
	const before = chat.listenerCount('turn');
	hubStore.attachSessionHooks(task, chat);
	hubSpawn.attachTaskLifecycle(task, chat);
	assert.equal(chat.listenerCount('turn'), before, 'turn 钩子只该挂一次');
	assert.equal(chat.listenerCount('turn'), 1);
	assert.equal(chat.listenerCount('settled'), 3, 'settled 钩子（结算 / 用量 / 收尾提醒）只该各一份');
});

await ok('⑨ 所有「重开会话」的路径都走 attachSessionHooks（源码级兜底）', async () => {
	const read = (path) => readFileSync(join(root, path), 'utf8');
	assert.match(read('server/hub/spawn.ts'), /attachSessionHooks\(task, chat\)/, 'hub_send / 暂停恢复要挂钩子');
	assert.match(read('server/hub/task-store.ts'), /attachSessionHooks\(task, chat\)/, '启动自动续跑要挂钩子');
	assert.match(read('server/hub/accept.ts'), /attachSessionHooks\(task, chat\)/, '验收重开的班次会话要挂钩子');
	assert.match(read('server/hub/decisions-flow.ts'), /attachSessionHooks\(task, chat\)/, '决策投递重开的班次会话要挂钩子');
});

/**
 * 重启续跑要记下「丢了多少没结算的计时」（`resumed.lostMs`）：
 *  - 算得出来（在飞的那一轮有 `turn:start` 锚点）→ 数字 = 恢复时刻 - 锚点；
 *  - 计时不可信（钩子没挂上 / 老任务没记计时状态）→ `null`；**不许是 0**（0 是「没丢」的断言）；
 *  - 没有未结算的一轮（`measured`）→ `0`（这是真 0，不是占位）。
 * 另外：这条字段不进 `facts`，所以 `why` 一个字都不该变。
 */
await ok('⑩ 重启续跑记下 `lostMs`：算得出来写数字，计时不可信写 null（不是 0），不进 why', async () => {
	await settleLeftovers();
	// ① 算得出来：turn:start 落在 T1，恢复时刻 T2 = T1 + 7m，`lostMs` 就是 420000。
	const anchor = Date.now() - 60_000;
	const known = await hubStore.createTask({ goal: `丢了多久 ${(seq += 1)}`, agent: 'agent-ms', parent });
	await hubStore.transition(known.id, 'running', { sessionId: `s-lost-${known.id}` }, anchor - 1_000);
	await hubStore.startTurn(known.id, anchor);
	reopenable.set(`s-lost-${known.id}`, fakeChat(`s-lost-${known.id}`, { turnAt: Date.now() }));
	const beforeWhy = (await hubStore.getTask(known.id)).why;
	const recoveredAt = anchor + 420_000;
	assert.deepEqual((await hubStore.autoResumeInterrupted(recoveredAt)).resumed, [known.id]);
	const resumedEvent = (await hubStore.getTaskEvents(known.id)).filter((event) => event.kind === 'resumed').at(-1);
	assert.ok(resumedEvent, '续跑要写一条 resumed');
	assert.equal(resumedEvent.lostMs, 420_000, `lostMs 该 = 恢复时刻 - 起跑锚点，实际 ${resumedEvent.lostMs}`);
	assert.equal(resumedEvent.reason, 'process-restart');
	assert.equal(resumedEvent.ref, 'auto-resume');
	const afterKnown = await hubStore.getTask(known.id);
	assert.deepEqual(afterKnown.why, beforeWhy, 'lostMs 不进 facts：why 一个字都不该变');
	assert.equal(
		(afterKnown.history.at(-1).ref ?? null),
		'auto-resume',
		'历史里仍是 resumed 那条（lostMs 不改情形）',
	);

	// ② 计时不可信（timerAttached=false = 钩子没挂上）：不知道丢了多少 → null，**不是 0**。
	await settleLeftovers();
	const unknown = await hubStore.createTask({ goal: `不知道丢多少 ${(seq += 1)}`, agent: 'agent-ms', parent });
	await hubStore.transition(unknown.id, 'running', { sessionId: `s-unhooked-${unknown.id}` });
	await hubStore.patchTask(unknown.id, { timerAttached: false });
	reopenable.set(`s-unhooked-${unknown.id}`, fakeChat(`s-unhooked-${unknown.id}`, { turnAt: Date.now() }));
	assert.deepEqual((await hubStore.autoResumeInterrupted(Date.now())).resumed, [unknown.id]);
	const unknownEvent = (await hubStore.getTaskEvents(unknown.id)).filter((event) => event.kind === 'resumed').at(-1);
	assert.ok(unknownEvent, '续跑要写一条 resumed');
	assert.ok('lostMs' in unknownEvent, '不知道也要显式写 null（不省略、不写成 0）');
	assert.equal(unknownEvent.lostMs, null, `计时不可信时 lostMs 必须是 null，实际 ${JSON.stringify(unknownEvent.lostMs)}`);
	assert.notEqual(unknownEvent.lostMs, 0, '0 会声称「没丢」，而我们只是不知道');

	// ③ 没有未结算的一轮（量到过一轮、停机时不在跑）：0 是真的。
	await settleLeftovers();
	const settled = await hubStore.createTask({ goal: `没在跑 ${(seq += 1)}`, agent: 'agent-ms', parent });
	await hubStore.transition(settled.id, 'running', { sessionId: `s-settled-${settled.id}` }, Date.now() - 10_000);
	await hubStore.startTurn(settled.id, Date.now() - 9_000);
	await hubStore.endTurn(settled.id, Date.now() - 8_000);
	reopenable.set(`s-settled-${settled.id}`, fakeChat(`s-settled-${settled.id}`, { turnAt: Date.now() }));
	assert.deepEqual((await hubStore.autoResumeInterrupted(Date.now())).resumed, [settled.id]);
	const settledEvent = (await hubStore.getTaskEvents(settled.id)).filter((event) => event.kind === 'resumed').at(-1);
	assert.equal(settledEvent.lostMs, 0, 'fold 证明停机时没有未结算的一轮 → 0 是真 0');
});

rmSync(dir, { recursive: true, force: true });

if (failures.length) console.error(`\n${failures.length} 项失败，${passed} 项通过`);

await reportGate({
	name: 'check-hub-active-ms',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败，${passed} 项通过` : `\n全部通过（${passed} 项）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n全部通过（${passed} 项）` },
});
