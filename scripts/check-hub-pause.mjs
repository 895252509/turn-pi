#!/usr/bin/env node
/**
 * 回归检查：暂停 = 安全点冻结（P2d1）。
 *
 *   node scripts/check-hub-pause.mjs
 *
 * 语义（定死的，别改）：
 *  - 暂停 = **当前工具调用返回后、下一次模型调用前**停；**不 abort 正在进行的调用**；
 *  - 会话不销毁：恢复用同一个 session，模型上下文还在；
 *  - 状态迁移仍由系统写：主脑只写 `pauseRequestedAt` / `pauseReason`，`status` 由系统消化。
 *
 * 这里用一个假 chat（`busy` / `prompt` / `abort` / `on` 打桩）走真实的 `spawnTask`，
 * 不起模型、不碰仓库 runtime（mkdtemp + 假 PI_HUB_DIR）。锁十件事：
 *
 *   1. `hub_pause` 在 running 上：status 仍 running，pauseRequestedAt 有值，**没有** abort；
 *   2. 轮次结束回调（chat 的 settled）→ paused，pausedAt 有值，pauseRequestedAt 清空；
 *   3. queued / blocked / 终态 → E_PAUSE_STATE（queued 提示用 hub_cancel）；
 *   4. paused 上再调 hub_pause → 幂等成功，不重复注入；
 *   5. hub_send 在 paused 上 → running，pausedMs > 0，注入文本含「【恢复】」与暂停原因；
 *   6. 超时路径（PI_HUB_PAUSE_TIMEOUT_MS=1）→ abort 且最终 paused（ref=pause-timeout-abort）；
 *   7. occupiesSlot('paused') === false 且 isLive('paused') === true；
 *   8. metrics 行：activeMs 非负、pausedMs 带上、elapsedMs 扣掉冻结且不为负；
 *   9. recoverInterruptedTasks / reconcileTasks 都不动 paused；
 *  10. 状态机：paused → done 直接 E_TRANSITION。
 *
 * K5（结构化回执）另锁三条（11–13），全部按字段判断，**不靠中文正则**：
 *  11. 三个分支的回执 `status` 分别是 `pause-requested` / `paused` / `already`，
 *      `pauseRequestedAt` / `pausedAt` 取自任务 JSON 原值（没有就是 null，不是 0）；
 *  12. hub_pause 工具回执 = 中文句子 + 一行结构化 JSON（`{` 开头），两者都在；
 *  13. hub_status 查单个任务能读到 `pauseRequestedAt=` / `pausedAt=` 两个字段。
 *
 * 收尾遗漏另锁三条（14–16，V1 实测挖出来的）：
 *  14. 5.1：请求登记后 worker 先交卷 → 进终态（reported / done / …）时清掉
 *      `pauseRequestedAt` / `pauseReason`；`settlePause` 遇到非 running 也顺手清；
 *  15. 5.2：冻结后直接取消 → `pausedMs` 补上冻结段、`pausedAt` 清空，
 *      `elapsedMs = endedAt − startedAt − pausedMs` 不含冻结段（数字断言）；
 *  16. K7：`paused` 不占 shared 串行写槽（同工作区能起第二个写任务、队列能提上来），
 *      但仍是 live；写槽被别人占着时恢复报 `E_WORKSPACE_BUSY`、任务继续冻着。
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
const dir = mkdtempSync(join(tmpdir(), 'turnpi-pause-'));
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_SESSION_DIR = join(dir, 'sessions');
process.env.PI_MCP = '0';
// 前面的用例默认不超时（超时路径单独把这个值调成 1ms）。
process.env.PI_HUB_PAUSE_TIMEOUT_MS = '60000';
mkdirSync(process.env.PI_RUNTIME_DIR, { recursive: true });
mkdirSync(process.env.PI_SESSION_DIR, { recursive: true });

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubMetrics = await import(join(root, 'server/hub/metrics.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));
const hubTools = await import(join(root, 'server/hub-tools.ts'));
const hubTaskView = await import(join(root, 'server/hub/task-view.ts'));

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
		return error;
	}
	throw new Error(`期望抛 ${code}，实际成功`);
}

/** 轮询等待异步回调落地（settled 处理器是 fire-and-forget）。 */
async function waitFor(fn, timeout = 2000) {
	const start = Date.now();
	for (;;) {
		const value = await fn();
		if (value) return value;
		if (Date.now() - start > timeout) throw new Error('等待超时');
		await new Promise((done) => setTimeout(done, 10));
	}
}

/** 工具回执里的结构化行：单独一行、以 `{` 开头（中文句子在同一条结果里，人读用）。 */
function pauseReceiptLine(result) {
	const body = result?.content?.[0]?.text;
	assert.equal(typeof body, 'string', '工具结果里没有文本');
	const line = body.split('\n').find((item) => item.startsWith('{'));
	assert.ok(line, `回执里没有结构化 JSON 行：${body}`);
	return JSON.parse(line);
}

/* ------------------------------ 假会话层 ------------------------------ */

const chats = new Map();

function fakeChat(sessionId, { busy = true } = {}) {
	const chat = {
		id: `hub:${sessionId}`,
		sessionId,
		busy,
		prompts: [],
		aborts: 0,
		listeners: new Map(),
		on(event, listener) {
			if (!chat.listeners.has(event)) chat.listeners.set(event, []);
			chat.listeners.get(event).push(listener);
			return () => undefined;
		},
		emit(event, payload) {
			for (const listener of chat.listeners.get(event) ?? []) listener(payload);
		},
		async prompt(text, mode) {
			chat.prompts.push({ text, mode });
		},
		async deliver(text) {
			chat.prompts.push({ text, mode: 'deliver' });
		},
		async abort() {
			chat.aborts += 1;
			chat.busy = false;
		},
		setHubLocked() {},
		setAwaitingDecision() {},
		stats() {
			return { usage: 10, toolCalls: 1 };
		},
	};
	chats.set(sessionId, chat);
	return chat;
}

const parent = { sessionId: 'web-pause', taskId: null };
const caller = { sessionId: 'web-pause', taskId: null, workspaceId: 'ws' };

hubContracts.initHub({
	registry: {
		async start() {
			return fakeChat('s-pause-1');
		},
		async open(options) {
			return chats.get(options?.sessionId) ?? fakeChat(options?.sessionId ?? 's-open');
		},
		find(key) {
			return chats.get(key);
		},
	},
	wire() {},
	readCard: async () => ({ id: 'agent-pause', kind: 'domain', domain: 'docs', maxActive: 1, tools: ['read'] }),
	listCards: async () => [],
	forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: [] }),
	countAgents: async () => 1,
	workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
	isWriteTool: () => false,
	isApprovalPending: () => false,
	emit() {},
});

/** 造一个 running 任务（带假会话）；`chat` 可控制 busy。 */
async function runningTask(goal, sessionId, options = {}) {
	const task = await hubStore.createTask({ goal, agent: 'agent-pause', parent });
	await hubStore.transition(task.id, 'running', { sessionId });
	return { task: await hubStore.getTask(task.id), chat: fakeChat(sessionId, options) };
}

/* ------------------------------ 用例 ------------------------------ */

// 1 + 2：请求暂停 → 轮次边界消化。用真实的 spawnTask 起班次，让 attachTaskLifecycle 挂上 settled。
let pausedTask; // 后面 4 / 5 / 10 复用
const spawned = await hubSpawn.spawnTask({ direct: true }, { goal: '写一份暂停说明', agent: 'agent-pause' }, caller);
const spawnedChat = chats.get(spawned.sessionId);
pausedTask = await hubStore.getTask(spawned.taskId);
const initialPrompts = spawnedChat.prompts.length;

await ok('hub_pause 在 running 上：不改 status、写 pauseRequestedAt、注入 steer、不 abort', async () => {
	const result = await hubSpawn.pauseTask(
		{ task: spawned.taskId, reason: '检查点：等人力决定' },
		{ sessionId: 'web-pause' },
	);
	assert.equal(result.already, false);
	assert.equal(result.injected, true, '会话在跑 → 应该注入停止指令');
	assert.equal(result.taskStatus, 'running', '状态由系统写：这一步不该改 status');
	// K5：回执三态与两个时间戳（全部取自任务 JSON 原值）。
	assert.equal(result.status, 'pause-requested', '当场在跑 → 只登记请求');
	assert.ok(result.pauseRequestedAt > 0, '回执要带 pauseRequestedAt');
	assert.equal(result.pausedAt, null, '还没冻结：pausedAt 必须是 null，不许用 0 冒充');
	assert.equal(result.reason, '检查点：等人力决定');
	const after = await hubStore.getTask(spawned.taskId);
	assert.equal(after.status, 'running');
	assert.ok(after.pauseRequestedAt > 0, 'pauseRequestedAt 要有值');
	assert.equal(result.pauseRequestedAt, after.pauseRequestedAt, '回执时间戳 = 任务 JSON 原值');
	assert.equal(result.pausedAt, after.pausedAt);
	assert.equal(after.pauseReason, '检查点：等人力决定');
	assert.equal(after.pausedAt, null, '还没冻结，pausedAt 仍是 null');
	assert.equal(spawnedChat.aborts, 0, '暂停不许 abort 正在进行的调用');
	const steer = spawnedChat.prompts.at(-1);
	assert.equal(steer.mode, 'steer', '停止指令走 steer，不打断当前轮');
	assert.ok(steer.text.includes('主脑要求暂停') && steer.text.includes('检查点：等人力决定'), steer.text);
	assert.equal(spawnedChat.prompts.length, initialPrompts + 1, '只注入一条停止指令');
});

await ok('已请求、还没停稳时再调：status=already、时间戳不变、不重复注入', async () => {
	const before = spawnedChat.prompts.length;
	const result = await hubSpawn.pauseTask({ task: spawned.taskId, reason: '再来一次' }, { sessionId: 'web-pause' });
	assert.equal(result.already, true);
	assert.equal(result.status, 'already', '幂等回执不区分「已暂停」与「已请求」的措辞，只看执行结果');
	assert.equal(result.taskStatus, 'running', '请求还在等消化：任务仍是 running');
	assert.equal(result.injected, false, '不重复注入');
	assert.ok(result.pauseRequestedAt > 0, '保留原来的请求时间戳');
	assert.equal(result.pausedAt, null, '仍未冻结');
	assert.equal(result.reason, '检查点：等人力决定', '原因保留第一次的');
	assert.equal(spawnedChat.prompts.length, before, '幂等调用不该再注入');
});

await ok('轮次结束回调 → paused（turn-boundary），pausedAt 有值、pauseRequestedAt 清空', async () => {
	spawnedChat.busy = false;
	spawnedChat.emit('settled');
	const after = await waitFor(async () => {
		const current = await hubStore.getTask(spawned.taskId);
		return current?.status === 'paused' ? current : null;
	});
	assert.equal(after.status, 'paused');
	assert.ok(after.pausedAt > 0, 'pausedAt 要写');
	assert.equal(after.pauseRequestedAt, null, '消化后清掉请求标记');
	const last = after.history.at(-1);
	assert.equal(last.s, 'paused');
	assert.equal(last.ref, 'turn-boundary');
	assert.equal(spawnedChat.prompts.length, initialPrompts + 1, '轮次结束不该被『催交卷』再注入一条');
	pausedTask = after;
});

await ok('hub_pause 在 queued / blocked / 终态 → E_PAUSE_STATE', async () => {
	const queued = await hubStore.createTask({ goal: '还没起会话', agent: 'agent-pause', parent });
	const queuedError = await rejectionCode(
		() => hubSpawn.pauseTask({ task: queued.id }, { sessionId: 'web-pause' }),
		'E_PAUSE_STATE',
	);
	assert.match(queuedError.message, /hub_cancel/, 'queued 要告诉主脑改用 hub_cancel');

	const blocked = await runningTask('卡住的任务', 's-blocked');
	await hubStore.transition(blocked.task.id, 'blocked', { error: '等决定' });
	await rejectionCode(() => hubSpawn.pauseTask({ task: blocked.task.id }, { sessionId: 'web-pause' }), 'E_PAUSE_STATE');

	const done = await runningTask('已经结束的任务', 's-done');
	await hubStore.transition(done.task.id, 'done');
	await rejectionCode(() => hubSpawn.pauseTask({ task: done.task.id }, { sessionId: 'web-pause' }), 'E_PAUSE_STATE');
});

await ok('hub_pause 在 paused 上幂等：already、不重复注入、不 abort', async () => {
	const before = chats.get(pausedTask.sessionId).prompts.length;
	const result = await hubSpawn.pauseTask({ task: pausedTask.id, reason: '再来一次' }, { sessionId: 'web-pause' });
	assert.equal(result.already, true);
	assert.equal(result.taskStatus, 'paused');
	// K5：已冻结的回执 = already，两个时间戳取原值（请求标记已清空、冻结时间不被改写）。
	assert.equal(result.status, 'already');
	assert.equal(result.injected, false);
	assert.equal(result.pauseRequestedAt, null, '消化后请求标记是 null');
	assert.equal(result.pausedAt, pausedTask.pausedAt, '冻结时间戳不许被第二次调用改写');
	assert.equal(result.reason, '检查点：等人力决定');
	assert.equal(chats.get(pausedTask.sessionId).prompts.length, before, '幂等调用不该再注入');
	assert.equal(chats.get(pausedTask.sessionId).aborts, 0);
});

await ok('当时没在跑 → 当场冻结（ref=pause-request）：status=paused、pausedAt>0、没注入', async () => {
	const { task, chat } = await runningTask('两轮之间被暂停', 's-idle', { busy: false });
	const result = await hubSpawn.pauseTask({ task: task.id, reason: '空档期冻结' }, { sessionId: 'web-pause' });
	assert.equal(result.already, false);
	assert.equal(result.status, 'paused', '没在跑 = 当场冻结，不是 pause-requested');
	assert.equal(result.taskStatus, 'paused');
	assert.equal(result.injected, false, '没在跑就不需要注入 steer');
	assert.equal(result.pauseRequestedAt, null, '冻结后请求标记清掉');
	assert.ok(result.pausedAt > 0, 'pausedAt 要有值');
	assert.equal(result.reason, '空档期冻结');
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'paused');
	assert.equal(after.pausedAt, result.pausedAt, '回执时间戳 = 任务 JSON 原值');
	assert.equal(after.history.at(-1).ref, 'pause-request');
	assert.equal(chat.aborts, 0);
	assert.equal(chat.prompts.length, 0, '没在跑：不该注入 steer');
});

await ok('hub_pause 工具回执：中文句子 + 一行结构化 JSON（三个分支都能按字段判）', async () => {
	const pauseTool = hubTools
		.createHubTools({ sessionId: 'web-pause', cardKind: 'orchestrator', agentId: 'main' })
		.find((tool) => tool.name === 'hub_pause');
	assert.ok(pauseTool, '找不到 hub_pause 工具');

	// ① 正在跑：pause-requested
	const live = await runningTask('回执：正在跑', 's-receipt', { busy: true });
	const fresh = await pauseTool.execute('call-1', { task: live.task.id, reason: '回执' });
	const receipt = pauseReceiptLine(fresh);
	assert.equal(receipt.taskId, live.task.id);
	assert.equal(receipt.status, 'pause-requested');
	assert.equal(receipt.injected, true);
	assert.ok(receipt.pauseRequestedAt > 0);
	assert.equal(receipt.pausedAt, null);
	assert.equal(receipt.reason, '回执');
	// 中文句子还在（人读），结构化行才是判断依据（按字段，不解析中文）。
	const body = fresh.content[0].text;
	assert.equal(body.split('\n').length, 2, '一条中文句子 + 一行 JSON');
	assert.ok(!body.split('\n')[0].startsWith('{'), '中文句子在前');

	// ① 再调一次：already，时间戳不变、不重复注入
	const again = pauseReceiptLine(await pauseTool.execute('call-2', { task: live.task.id }));
	assert.equal(again.status, 'already');
	assert.equal(again.injected, false);
	assert.equal(again.pauseRequestedAt, receipt.pauseRequestedAt, '幂等不改时间戳');
	assert.equal(again.pausedAt, null);
	assert.equal(live.chat.prompts.length, 1, '第二次不再注入 steer');

	// ② 当时没在跑：paused
	const idle = await runningTask('回执：空档期', 's-receipt-idle', { busy: false });
	const frozen = pauseReceiptLine(await pauseTool.execute('call-3', { task: idle.task.id }));
	assert.equal(frozen.status, 'paused');
	assert.equal(frozen.injected, false);
	assert.ok(frozen.pausedAt > 0);
	assert.equal(frozen.pauseRequestedAt, null);

	// ③ 已经暂停：already（时间戳取原值）
	const sealed = pauseReceiptLine(await pauseTool.execute('call-4', { task: idle.task.id }));
	assert.equal(sealed.status, 'already');
	assert.equal(sealed.injected, false);
	assert.equal(sealed.pausedAt, frozen.pausedAt, '冻结时间戳不许被改写');
});

await ok('hub_status 单任务：pauseRequestedAt / pausedAt 两个字段都在，null 就是 null', async () => {
	const statusTool = hubTools
		.createHubTools({ sessionId: 'web-pause', cardKind: 'orchestrator', agentId: 'main' })
		.find((tool) => tool.name === 'hub_status');
	assert.ok(statusTool, '找不到 hub_status 工具');

	// 冻着的任务：从任务 JSON 原值读到 pausedAt，请求标记已经是 null。
	const frozenBody = (await statusTool.execute('call-1', { task: pausedTask.id })).content[0].text;
	assert.ok(frozenBody.includes('pauseRequestedAt=null'), frozenBody);
	assert.ok(frozenBody.includes(`pausedAt=${pausedTask.pausedAt}`), frozenBody);

	// 从没暂停过的新任务：两个都显示 null（不拿 0 冒充）。
	const fresh = await hubStore.createTask({ goal: '没暂停过的任务', agent: 'agent-pause', parent });
	const freshBody = (await statusTool.execute('call-2', { task: fresh.id })).content[0].text;
	assert.ok(freshBody.includes('pauseRequestedAt=null'), freshBody);
	assert.ok(freshBody.includes('pausedAt=null'), freshBody);

	// taskView（SSE / UI 那条路）也要带原值，别只给 pausedMs 汇总。
	const view = hubTaskView.taskView(await hubStore.getTask(pausedTask.id));
	assert.equal(view.pausedAt, pausedTask.pausedAt);
	assert.equal(view.pauseRequestedAt, null);
	const freshView = hubTaskView.taskView(fresh);
	assert.equal(freshView.pauseRequestedAt, null);
	assert.equal(freshView.pausedAt, null);
});

await ok('hub_send 在 paused 上：回 running、pausedMs 累加、注入【恢复】断点摘要', async () => {
	const chat = chats.get(pausedTask.sessionId);
	chat.busy = false;
	// 造一段真实的冻结时长（不用 sleep 真等）：先解冻、再在 5 秒前重新冻结。
	// 冻结起点 = `froze` 事件的时间（fold 现算），所以**不能**直接 patch `pausedAt`。
	await hubStore.transition(pausedTask.id, 'running', {}, Date.now() - 5_001);
	await hubStore.transition(pausedTask.id, 'paused', {}, Date.now() - 5_000);
	const sent = await hubSpawn.sendToTask({ task: pausedTask.id, text: '继续把结论补完' }, { sessionId: 'web-pause' });
	assert.equal(sent.status, 'running');
	assert.equal(sent.mode, 'prompt');
	const resumed = await hubStore.getTask(pausedTask.id);
	assert.equal(resumed.status, 'running');
	assert.ok(resumed.pausedMs >= 5_000, `pausedMs 要累加冻结时长，实际 ${resumed.pausedMs}`);
	assert.equal(resumed.pausedAt, null);
	assert.equal(resumed.pauseRequestedAt, null);
	const prompt = chat.prompts.at(-1);
	assert.equal(prompt.mode, 'prompt');
	assert.ok(prompt.text.includes('【恢复】'), prompt.text);
	assert.ok(prompt.text.includes('检查点：等人力决定'), '恢复摘要要带暂停原因');
	assert.ok(prompt.text.includes('继续把结论补完'), '主脑的话要接在摘要后面');
	assert.match(resumed.history.at(-1).ref ?? '', /^resume$/);
	assert.match(resumed.history.at(-1).reason ?? '', /检查点：等人力决定/);
});

await ok('超时路径（PI_HUB_PAUSE_TIMEOUT_MS=1）：abort 之后落成 paused', async () => {
	const { task, chat } = await runningTask('停不下来的任务', 's-timeout', { busy: true });
	const previous = process.env.PI_HUB_PAUSE_TIMEOUT_MS;
	process.env.PI_HUB_PAUSE_TIMEOUT_MS = '1';
	try {
		const result = await hubSpawn.pauseTask({ task: task.id, reason: '立刻停' }, { sessionId: 'web-pause' });
		assert.equal(result.injected, true);
		// 回执先报「请求已登记」，落到 paused 是超时升级之后的事。
		assert.equal(result.status, 'pause-requested');
		assert.equal(result.pausedAt, null);
		assert.ok(result.pauseRequestedAt > 0);
	} finally {
		process.env.PI_HUB_PAUSE_TIMEOUT_MS = previous;
	}
	const after = await waitFor(async () => {
		const current = await hubStore.getTask(task.id);
		return current?.status === 'paused' ? current : null;
	});
	assert.equal(chat.aborts, 1, '到点没停稳就要 abort');
	assert.equal(after.status, 'paused');
	assert.equal(after.history.at(-1).ref, 'pause-timeout-abort');
	assert.ok(after.pausedAt > 0);
});

await ok('判定必须分开：paused 不占额度，但仍是 live（不许重复派活）', async () => {
	assert.equal(hubStore.isTerminal('paused'), false);
	assert.equal(hubStore.isLive('paused'), true);
	assert.equal(hubStore.isFrozen('paused'), true);
	assert.equal(hubStore.occupiesSlot('paused'), false);
	// 冻结腾出额度：一个 paused + 一个 running 不该撞 maxLive=2。
	const tasks = [
		{ status: 'paused', parent: { sessionId: 'web-pause', taskId: null }, agent: 'agent-a' },
		{ status: 'running', parent: { sessionId: 'web-pause', taskId: null }, agent: 'agent-b' },
	];
	const facts = { tasks, parentSessionId: 'web-other', agent: 'agent-c', agentMaxActive: 1, depth: 1 };
	assert.equal(hubSpawn.checkSpawnLimits(facts, { ...hubStore.HUB_LIMITS, maxLive: 2 }).ok, true);
	// 但子任务上限仍然算它：班次还在，不能无限派。
	assert.equal(
		hubSpawn.checkSpawnLimits({ ...facts, parentSessionId: 'web-pause' }, { ...hubStore.HUB_LIMITS, maxLive: 9, maxChildren: 2 }).code,
		'children',
	);
});

await ok('metrics 行：activeMs 非负、pausedMs 带上、elapsedMs 扣掉冻结', async () => {
	const sample = await hubStore.getTask(pausedTask.id);
	const row = hubMetrics.rowFromTask(
		{ ...sample, startedAt: 1_000, endedAt: 61_000, pausedMs: 30_000, activeMs: 20_000, turnStartedAt: null },
		61_000,
	);
	assert.equal(row.activeMs, 20_000);
	assert.ok(row.activeMs >= 0);
	assert.equal(row.pausedMs, 30_000, 'metrics 行要带 pausedMs');
	assert.equal(row.elapsedMs, 30_000, '墙钟 60s 扣掉冻结 30s');
	const clamped = hubMetrics.rowFromTask(
		{ ...sample, startedAt: 1_000, endedAt: 11_000, pausedMs: 60_000, activeMs: 5_000, turnStartedAt: null },
		11_000,
	);
	assert.equal(clamped.elapsedMs, 0, '冻结比墙钟还长也不能是负数');
	assert.ok(clamped.activeMs >= 0);
});

await ok('recoverInterruptedTasks / reconcileTasks 都不动 paused', async () => {
	const { task } = await runningTask('暂停着又重启', 's-restart-pause');
	await hubStore.patchTask(task.id, {
		result: { outcome: 'done', did: '已经做完', how: 'h', pitfalls: [], tools: [], evidence: [] },
	});
	await hubStore.transition(task.id, 'paused', { pausedAt: Date.now() });
	const recovery = await hubStore.recoverInterruptedTasks();
	assert.equal(recovery.reported.includes(task.id), false, 'paused 不进启动归一');
	const reconciled = await hubStore.reconcileTasks();
	assert.equal(reconciled.interrupted.includes(task.id), false, '重启对账不把 paused 当 running');
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'paused');
	assert.ok(after.pausedAt > 0);
});

await ok('状态机：paused → done 直接 E_TRANSITION', async () => {
	const { task } = await runningTask('冻结中不能直接收尾', 's-transition');
	await hubStore.transition(task.id, 'paused', { pausedAt: Date.now() });
	await rejectionCode(() => hubStore.transition(task.id, 'done'), 'E_TRANSITION');
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'paused', '失败的迁移不该改状态');
});

await ok('5.1 请求后先交卷：进终态清掉 pauseRequestedAt / pauseReason（不留消化不掉的请求）', async () => {
	const { task, chat } = await runningTask('最后一步被叫停但先交卷', 's-report-race', { busy: true });
	const requested = await hubSpawn.pauseTask({ task: task.id, reason: '检查点' }, { sessionId: 'web-pause' });
	assert.equal(requested.status, 'pause-requested');
	assert.ok((await hubStore.getTask(task.id)).pauseRequestedAt > 0);

	// worker 把「停止」当成「先收尾」：直接 hub_report → reported（V1 实测 t-mwysx24m-e156 的现场）。
	chat.busy = false;
	await hubSpawn.reportTask(
		{ outcome: 'done', did: '做完了', how: 'h', pitfalls: [], tools: [] },
		{ sessionId: 's-report-race', taskId: task.id },
	);
	const reported = await hubStore.getTask(task.id);
	assert.equal(reported.status, 'reported');
	assert.equal(reported.pauseRequestedAt, null, '终态不许留暂停请求');
	assert.equal(reported.pauseReason, null, '原因也一起清掉');
	assert.equal(reported.pausedAt, null, '暂停没有发生：pausedAt 必须是 null');

	// 轮次边界的 settlePause 再来一次：状态不是 running，不能把它写回去，也不能冻结。
	assert.equal(await hubSpawn.settlePause(task.id, { ref: 'turn-boundary' }), null);
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'reported', '非 running 不会被 settlePause 冻成 paused');
	assert.equal(after.pauseRequestedAt, null);

	// 验收路径（reported → closing → done）也不该把请求带回来。
	await hubStore.transition(task.id, 'closing', {});
	const done = await hubStore.transition(task.id, 'done', {});
	assert.equal(done.pauseRequestedAt, null);
	assert.equal(done.pauseReason, null);
});

await ok('5.1 收尾态矩阵：exhausted / interrupted / failed / cancelled 都不留请求；blocked 靠 settlePause 清', async () => {
	for (const next of ['exhausted', 'interrupted', 'failed', 'cancelled']) {
		const { task } = await runningTask(`收尾态 ${next}`, `s-seal-${next}`, { busy: true });
		await hubStore.patchTask(task.id, { pauseRequestedAt: Date.now(), pauseReason: '检查点' });
		const sealed = await hubStore.transition(task.id, next, {});
		assert.equal(sealed.pauseRequestedAt, null, `${next} 要清掉 pauseRequestedAt`);
		assert.equal(sealed.pauseReason, null, `${next} 要清掉 pauseReason`);
	}

	// blocked 不在「进状态就清」的名单里（主脑还能 hub_send 推回 running），
	// 但收尾时轮次边界的 settlePause 会顺手清：非 running 的请求永远等不到边界。
	const { task } = await runningTask('交卷认输', 's-report-blocked', { busy: true });
	await hubSpawn.pauseTask({ task: task.id, reason: '检查点' }, { sessionId: 'web-pause' });
	await hubSpawn.reportTask(
		{ outcome: 'blocked', did: '卡住了', how: 'h', pitfalls: [], tools: [] },
		{ sessionId: 's-report-blocked', taskId: task.id },
	);
	assert.equal((await hubStore.getTask(task.id)).status, 'blocked');
	assert.equal(await hubSpawn.settlePause(task.id, { ref: 'turn-boundary' }), null);
	const cleaned = await hubStore.getTask(task.id);
	assert.equal(cleaned.pauseRequestedAt, null, 'settlePause 遇到非 running 也顺手清');
	assert.equal(cleaned.pauseReason, null);
	assert.equal(cleaned.pausedAt, null);
});

await ok('5.2 冻结后直接取消：冻结段并进 pausedMs，elapsedMs 不含冻结（数字对得上）', async () => {
	const { task } = await runningTask('冻着被取消', 's-freeze-cancel', { busy: false });
	// 与 V1 实测 t-mwyt1ty5-b43f 同量级：冻了 21679ms 后被取消。
	const pausedAt = Date.now() - 21_679;
	await hubStore.patchTask(task.id, { startedAt: pausedAt - 60_000, activeMs: 60_000 });
	await hubStore.transition(task.id, 'paused', { pausedAt });
	const cancelled = await hubSpawn.cancelTask(task.id, { sessionId: 'web-pause' });
	assert.equal(cancelled.status, 'cancelled');
	assert.equal(cancelled.pausedAt, null, '取消后不该还写着冻结时间戳');
	assert.equal(cancelled.pausedMs, cancelled.endedAt - pausedAt, 'pausedMs = 取消时刻 − pausedAt');
	assert.ok(cancelled.pausedMs >= 21_679, `冻结段要补上，实际 ${cancelled.pausedMs}`);

	// metrics 同一口径：elapsedMs = endedAt − startedAt − pausedMs，两段相加等于墙钟。
	const row = hubMetrics.rowFromTask(cancelled, cancelled.endedAt);
	assert.equal(row.pausedMs, cancelled.pausedMs);
	assert.equal(
		row.elapsedMs,
		cancelled.endedAt - cancelled.startedAt - cancelled.pausedMs,
		'elapsedMs 不能再把冻结段算进来',
	);
	assert.equal(row.elapsedMs, 60_000, '墙钟 81679ms 扣掉冻结 21679ms 正好 60000ms');
	assert.equal(row.elapsedMs + row.pausedMs, cancelled.endedAt - cancelled.startedAt, '两段相加 = 墙钟');

	// 落进 metrics.jsonl 的那一行也是结算后的值（修前是 pausedMs=0）。
	const { rows } = await hubMetrics.readMetrics();
	const written = rows.find((item) => item.taskId === task.id);
	assert.ok(written, '进终态要记一行');
	assert.equal(written.pausedMs, cancelled.pausedMs);
	assert.equal(written.elapsedMs, cancelled.endedAt - cancelled.startedAt - cancelled.pausedMs);
});

/* ------------------------------ K7：paused 不占串行写槽 ------------------------------ */

/** K7 用例的假中枢：写岗位（tools 含 bash）+ 非 git 工作区，串行语义走 shared。 */
function serialHub(state = { git: false }) {
	const registry = {
		starts: [],
		async start(options) {
			const chat = fakeChat(`s-serial-${registry.starts.length + 1}`, { busy: false });
			registry.starts.push({ options, chat });
			return chat;
		},
		async open(options) {
			return chats.get(options?.sessionId) ?? fakeChat(options?.sessionId ?? 's-open');
		},
		find(key) {
			return chats.get(key);
		},
	};
	hubContracts.initHub({
		registry,
		wire() {},
		readCard: async () => ({ id: 'agent-pause-w', kind: 'domain', domain: 'ci', maxActive: 4, tools: ['read', 'bash'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: [] }),
		countAgents: async () => 1,
		workspaceInfo: (id) => (id && !id.startsWith('ws') ? undefined : { id: id ?? 'ws', kind: 'dir', readonly: false }),
		isGitWorkspace: async () => state.git,
		isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
		isApprovalPending: () => false,
		emit() {},
	});
	return { registry, state };
}

await ok('K7 paused 不占串行写槽，但仍是 live；写槽被占时恢复报 E_WORKSPACE_BUSY', async () => {
	const { registry } = serialHub({ git: false });
	const caller = { sessionId: 'web-serial', taskId: null, workspaceId: 'ws-k7' };

	const first = await hubSpawn.spawnTask({ direct: true }, { goal: '写 A', agent: 'agent-pause-w' }, caller);
	assert.equal(first.isolation.mode, 'shared');
	assert.equal(first.isolation.write, true, '夹具要真的是共享目录写任务');
	// fake chat 当时没在跑 → hub_pause 当场冻结（ref=pause-request）。
	const pausedResult = await hubSpawn.pauseTask({ task: first.taskId, reason: 'K7' }, { sessionId: 'web-serial' });
	assert.equal(pausedResult.status, 'paused');
	const frozen = await hubStore.getTask(first.taskId);
	assert.equal(frozen.status, 'paused');
	// 两条判定必须同时成立：不占槽，但仍是 live（不许重复派活）。
	assert.equal(hubStore.isLive(frozen.status), true, 'paused 仍是 live：同一个活不许再派一次');
	assert.equal(hubStore.isActive(frozen.status), true, 'paused 仍算活班次，计入每会话子数');

	// 修前：serialHolder 用 isLive 过滤 → 第二个写任务排队（queued=true），槽被永久钉死。
	const second = await hubSpawn.spawnTask({ direct: true }, { goal: '写 B', agent: 'agent-pause-w' }, caller);
	assert.equal(second.queued, false, 'paused 不该占串行写槽');
	assert.equal(second.status, 'running');
	assert.equal(second.isolation.blockedBy, null);

	// paused 期间别人写着：恢复要报冲突，任务继续冻着（不抢写）。
	const busy = await rejectionCode(
		() => hubSpawn.sendToTask({ task: first.taskId, text: '继续' }, { sessionId: 'web-serial' }),
		'E_WORKSPACE_BUSY',
	);
	assert.match(busy.message, new RegExp(second.taskId), '报错要说清是谁占着写槽');
	const stillFrozen = await hubStore.getTask(first.taskId);
	assert.equal(stillFrozen.status, 'paused', '冲突时任务继续冻着');
	assert.equal(stillFrozen.pausedAt, frozen.pausedAt, '冻结时间戳不被冲突改写');

	// 写槽空了 → 恢复照常。
	await hubSpawn.cancelTask(second.taskId, { sessionId: 'web-serial' });

	// 串行队列那条路：blockedBy 指着一个 paused 任务的排队写任务，pump 要能把它提上来。
	const queued = await hubStore.createTask({
		goal: '排在暂停任务后面',
		agent: 'agent-pause-w',
		parent: { sessionId: 'web-serial', taskId: null },
		workspaceId: 'ws-k7',
		isolation: { mode: 'shared', reason: 'K7 用例', write: true, blockedBy: first.taskId },
	});
	const startsBefore = registry.starts.length;
	assert.equal(await hubSpawn.pumpSerialWorkspace('ws-k7'), queued.id, 'paused 不该挡住队列');
	assert.equal(registry.starts.length, startsBefore + 1);
	await hubSpawn.cancelTask(queued.id, { sessionId: 'web-serial' });

	const resumed = await hubSpawn.sendToTask({ task: first.taskId, text: '继续把 A 写完' }, { sessionId: 'web-serial' });
	assert.equal(resumed.status, 'running');
	const afterResume = await hubStore.getTask(first.taskId);
	assert.ok(afterResume.pausedMs >= 0);
	assert.equal(afterResume.pausedAt, null);
	await hubSpawn.cancelTask(first.taskId, { sessionId: 'web-serial' });
});

rmSync(dir, { recursive: true, force: true });
if (failures.length) {
	console.error(`hub-pause check: ${failures.length} 项失败`);
}

await reportGate({
	name: 'check-hub-pause',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `hub-pause check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `hub-pause check: ok (${passed}/${passed})` },
});
