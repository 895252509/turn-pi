#!/usr/bin/env node
/**
 * 回归检查：暂停 = 立即 abort + 转 waiting（P1 新语义，spec §A.4 / §B#5）。
 *
 *   node scripts/check-hub-pause.mjs
 *
 * 语义（定死的，别改）：
 *  - 暂停 = **立即 abort 当前轮**并把任务转 `waiting{by:'main', action:'send', reason}`；
 *    没有「请求 → 安全点冻结」两段式，没有 pauseRequestedAt / pausedAt / pausedMs；
 *  - 会话不销毁：恢复用 hub_send（同一个 session，模型上下文还在），
 *    断点摘要（resumeBrief）由系统注入，主脑不用手写前情；
 *  - 已在等主脑发话（waiting + action=send）的任务上再暂停是幂等：不报错、不重复写事件、不再 abort；
 *  - queued 还没起会话（没东西可停）→ E_PAUSE_STATE，提示改用 hub_cancel；
 *  - waiting{action:'answer'}（等决策）不能 hub_send 续跑 → E_STATE，提示 hub_answer / hub_forward。
 *
 * 这里用一个假 chat（`busy` / `prompt` / `abort` / `on` 打桩）走真实的 `spawnTask`，
 * 不起模型、不碰仓库 runtime（mkdtemp + 假 PI_HUB_DIR）。锁十件事：
 *
 *   1. `hub_pause` 在 running 上：立即 abort、转 waiting、waitingFor 三个字段齐、不注入 steer；
 *   2. 幂等：waiting(send) 上再调 → 原样回执，不 abort、不追加事件；
 *   3. queued / waiting(decide) / 终态 → E_PAUSE_STATE（queued 提示用 hub_cancel）；
 *   4. 只能暂停自己派出的班次（E_FORBIDDEN）；
 *   5. hub_send 在 waiting(send) 上 → running、waitingFor 清掉、注入【恢复】摘要（带原因与主脑原话）；
 *   6. hub_send 在 waiting(answer) 上 → E_STATE（等决策的路走 hub_answer）；
 *   7. hub_pause 工具回执 = 中文句子 + 一行结构化 JSON（`{taskId,status:'waiting',waitingFor,cascade?}`）；
 *   7b. 暂停级联：running/queued 后代 abort/转 waiting（ref=pausedBy=<根任务>），已 waiting 后代不动，恢复不自动级联；
 *   8. hub_status / taskView：waitingFor 可读，暂停计时字段（pauseRequestedAt/pausedAt）不再出现；
 *   9. 判定：waiting(send) 不占并发额度、不占串行写槽，但仍是 live（不许重复派活）；
 *  10. K7 延续：写槽被别的任务占着时恢复报 E_WORKSPACE_BUSY、任务继续等着；
 *      串行队列不被 waiting 挡住（pump 能把它后面排队的写任务提上来）。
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
	readCard: async () => ({ id: 'agent-pause', kind: 'domain', domain: 'docs', tools: ['read'] }),
	listCards: async () => [],
	forkCard: async () => ({ id: 'agent-x', kind: 'domain', tools: [] }),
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

// 1：真实的 spawnTask 起班次（走 attachTaskLifecycle），再 hub_pause。
let pausedTask;
const spawned = await hubSpawn.spawnTask({ direct: true }, { goal: '写一份暂停说明', agent: 'agent-pause' }, caller);
const spawnedChat = chats.get(spawned.sessionId);
const initialPrompts = spawnedChat.prompts.length;

await ok('hub_pause 在 running 上：立即 abort、转 waiting、waitingFor 齐、不注入 steer', async () => {
	const result = await hubSpawn.pauseTask(
		{ task: spawned.taskId, reason: '检查点：等人力决定' },
		{ sessionId: 'web-pause' },
	);
	// P1 回执（spec §B#5）：{taskId, status:'waiting', waitingFor}——旧三态（pause-requested/paused/already）已删。
	assert.equal(result.taskId, spawned.taskId);
	assert.equal(result.status, 'waiting');
	assert.equal(result.waitingFor.by, 'main');
	assert.equal(result.waitingFor.action, 'send');
	assert.equal(result.waitingFor.reason, '检查点：等人力决定');
	assert.equal(spawnedChat.aborts, 1, '暂停 = 立即 abort 当前轮（不是等安全点）');
	const after = await hubStore.getTask(spawned.taskId);
	assert.equal(after.status, 'waiting');
	assert.equal(after.waitingFor.action, 'send');
	assert.equal(after.waitingFor.reason, '检查点：等人力决定');
	assert.equal(spawnedChat.prompts.length, initialPrompts, '暂停不注入 steer：直接 abort，没有「停止指令」这一步');
	pausedTask = after;
});

await ok('幂等：waiting(send) 上再调 hub_pause → 原样回执，不 abort、不追加事件', async () => {
	const before = await hubStore.getTask(spawned.taskId);
	const result = await hubSpawn.pauseTask({ task: spawned.taskId, reason: '再来一次' }, { sessionId: 'web-pause' });
	assert.equal(result.status, 'waiting');
	assert.equal(result.waitingFor.action, 'send');
	assert.equal(result.waitingFor.reason, '检查点：等人力决定', '原因保留第一次的');
	assert.equal(spawnedChat.aborts, 1, '幂等调用不再 abort');
	const after = await hubStore.getTask(spawned.taskId);
	assert.equal(after.waitingFor.reason, before.waitingFor.reason, '幂等调用不改写等待语义');
});

await ok('queued / waiting(decide) / 终态 → E_PAUSE_STATE；queued 提示用 hub_cancel', async () => {
	const queued = await hubStore.createTask({ goal: '还没起会话', agent: 'agent-pause', parent });
	const queuedError = await rejectionCode(
		() => hubSpawn.pauseTask({ task: queued.id }, { sessionId: 'web-pause' }),
		'E_PAUSE_STATE',
	);
	assert.match(queuedError.message, /hub_cancel/, 'queued 要告诉主脑改用 hub_cancel');

	const deciding = await runningTask('等决策的任务', 's-decide');
	await hubStore.transition(deciding.task.id, 'waiting', {
		waitingFor: { by: 'main', action: 'answer', ref: 'batch-x' },
	});
	await rejectionCode(() => hubSpawn.pauseTask({ task: deciding.task.id }, { sessionId: 'web-pause' }), 'E_PAUSE_STATE');

	const done = await runningTask('已经结束的任务', 's-done');
	await hubStore.transition(done.task.id, 'closing', {});
	await hubStore.transition(done.task.id, 'done');
	await rejectionCode(() => hubSpawn.pauseTask({ task: done.task.id }, { sessionId: 'web-pause' }), 'E_PAUSE_STATE');
});

await ok('只能暂停自己派出的班次（E_FORBIDDEN）', async () => {
	const { task } = await runningTask('别人的任务', 's-forbidden');
	await rejectionCode(() => hubSpawn.pauseTask({ task: task.id }, { sessionId: 'web-someone-else' }), 'E_FORBIDDEN');
});

await ok('hub_send 在 waiting(send) 上：回 running、waitingFor 清掉、注入【恢复】断点摘要', async () => {
	const chat = chats.get(pausedTask.sessionId);
	const sent = await hubSpawn.sendToTask({ task: pausedTask.id, text: '继续把结论补完' }, { sessionId: 'web-pause' });
	assert.equal(sent.status, 'running');
	assert.equal(sent.mode, 'prompt');
	const resumed = await hubStore.getTask(pausedTask.id);
	assert.equal(resumed.status, 'running');
	assert.equal(resumed.waitingFor, null, '恢复要摘掉等待语义');
	const prompt = chat.prompts.at(-1);
	assert.equal(prompt.mode, 'prompt');
	assert.ok(prompt.text.includes('【恢复】'), prompt.text);
	assert.ok(prompt.text.includes('检查点：等人力决定'), '恢复摘要要带暂停原因');
	assert.ok(prompt.text.includes('继续把结论补完'), '主脑的话要接在摘要后面');
	assert.match(resumed.history.at(-1).ref ?? '', /^resume$/);
});

await ok('hub_send 在 waiting(answer) 上：E_STATE，提示走 hub_answer / hub_forward', async () => {
	const { task } = await runningTask('等决策答案', 's-answer');
	await hubStore.transition(task.id, 'waiting', { waitingFor: { by: 'main', action: 'answer', ref: 'batch-y' } });
	const error = await rejectionCode(
		() => hubSpawn.sendToTask({ task: task.id, text: '继续' }, { sessionId: 'web-pause' }),
		'E_STATE',
	);
	assert.match(error.message, /hub_answer/, '等决策的续跑路径已删：必须走 hub_answer / hub_forward');
});

await ok('hub_pause 工具回执：中文句子 + 一行结构化 JSON（按字段判）', async () => {
	const pauseTool = hubTools
		.createHubTools({ sessionId: 'web-pause', cardKind: 'orchestrator', agentId: 'main' })
		.find((tool) => tool.name === 'hub_pause');
	assert.ok(pauseTool, '找不到 hub_pause 工具');

	const live = await runningTask('回执：正在跑', 's-receipt', { busy: true });
	const fresh = await pauseTool.execute('call-1', { task: live.task.id, reason: '回执' });
	const receipt = pauseReceiptLine(fresh);
	assert.equal(receipt.taskId, live.task.id);
	assert.equal(receipt.status, 'waiting');
	assert.equal(receipt.waitingFor.by, 'main');
	assert.equal(receipt.waitingFor.action, 'send');
	assert.equal(receipt.waitingFor.reason, '回执');
	// 中文句子还在（人读），结构化行才是判断依据（按字段，不解析中文）。
	const body = fresh.content[0].text;
	assert.equal(body.split('\n').length, 2, '一条中文句子 + 一行 JSON');
	assert.ok(!body.split('\n')[0].startsWith('{'), '中文句子在前');
	assert.equal(live.chat.aborts, 1);

	// 幂等分支：waiting(send) 上再调，回执字段一致。
	const again = pauseReceiptLine(await pauseTool.execute('call-2', { task: live.task.id }));
	assert.equal(again.status, 'waiting');
	assert.equal(again.waitingFor.reason, '回执', '幂等回执保留第一次的原因');
	assert.equal(live.chat.aborts, 1, '幂等不再 abort');
});

await ok('暂停级联：running/queued 后代转 waiting（ref=pausedBy 根任务），已 waiting 不动，恢复不自动级联', async () => {
	const root = await hubStore.createTask({ goal: '级联根', agent: 'agent-pause', parent });
	const rootChat = fakeChat('s-cascade-root', { busy: true });
	await hubStore.transition(root.id, 'running', { sessionId: 's-cascade-root' });

	const child = await hubStore.createTask({
		goal: '级联 running 子',
		agent: 'agent-pause',
		parent: { sessionId: 'web-pause', taskId: root.id },
	});
	const childChat = fakeChat('s-cascade-child', { busy: true });
	await hubStore.transition(child.id, 'running', { sessionId: 's-cascade-child' });

	const queued = await hubStore.createTask({
		goal: '级联 queued 孙',
		agent: 'agent-pause',
		parent: { sessionId: 'web-pause', taskId: child.id },
	});

	const alreadyWaiting = await hubStore.createTask({
		goal: '已 waiting 子',
		agent: 'agent-pause',
		parent: { sessionId: 'web-pause', taskId: root.id },
	});
	await hubStore.transition(alreadyWaiting.id, 'running', { sessionId: 's-cascade-wait' });
	await hubStore.transition(alreadyWaiting.id, 'waiting', {
		waitingFor: { by: 'user', action: 'decide', reason: '原有等待' },
	});

	const receipt = await hubSpawn.pauseTask({ task: root.id, reason: '级联检查' }, { sessionId: 'web-pause' });
	assert.equal(receipt.status, 'waiting');
	assert.equal(receipt.cascade?.tasks, 2, `应级联暂停 2 个后代，实际 ${JSON.stringify(receipt.cascade)}`);
	assert.deepEqual([...receipt.cascade.paused].sort(), [child.id, queued.id].sort());
	assert.equal(rootChat.aborts, 1);
	assert.equal(childChat.aborts, 1, 'running 后代要立即 abort');

	const childAfter = await hubStore.getTask(child.id);
	assert.equal(childAfter.status, 'waiting');
	assert.equal(childAfter.waitingFor?.action, 'send');
	assert.equal(childAfter.waitingFor?.ref, `pausedBy=${root.id}`);
	const queuedAfter = await hubStore.getTask(queued.id);
	assert.equal(queuedAfter.status, 'waiting', 'queued 后代也要转 waiting');
	assert.equal(queuedAfter.waitingFor?.ref, `pausedBy=${root.id}`);
	const waitingAfter = await hubStore.getTask(alreadyWaiting.id);
	assert.equal(waitingAfter.status, 'waiting');
	assert.equal(waitingAfter.waitingFor?.action, 'decide', '已是 waiting 的后代不动');
	assert.equal(waitingAfter.waitingFor?.reason, '原有等待');

	// 恢复不自动级联：根恢复后，后代仍停在 waiting，等父任务自己决定 send / accept / cancel。
	await hubSpawn.sendToTask({ task: root.id, text: '根恢复' }, { sessionId: 'web-pause' });
	assert.equal((await hubStore.getTask(root.id)).status, 'running');
	assert.equal((await hubStore.getTask(child.id)).status, 'waiting', '恢复根任务不自动恢复后代');
	await hubSpawn.cancelTask(root.id, { sessionId: 'web-pause' }).catch(() => undefined);
});

await ok('hub_pause 工具回执：有级联时 JSON 带 cascade（tasks/paused）', async () => {
	const pauseTool = hubTools
		.createHubTools({ sessionId: 'web-pause', cardKind: 'orchestrator', agentId: 'main' })
		.find((tool) => tool.name === 'hub_pause');
	const root = await hubStore.createTask({ goal: '回执级联根', agent: 'agent-pause', parent });
	fakeChat('s-receipt-root', { busy: true });
	await hubStore.transition(root.id, 'running', { sessionId: 's-receipt-root' });
	const child = await hubStore.createTask({
		goal: '回执级联子',
		agent: 'agent-pause',
		parent: { sessionId: 'web-pause', taskId: root.id },
	});
	fakeChat('s-receipt-child', { busy: true });
	await hubStore.transition(child.id, 'running', { sessionId: 's-receipt-child' });
	const body = await pauseTool.execute('call-cascade', { task: root.id, reason: '带级联' });
	const receipt = pauseReceiptLine(body);
	assert.equal(receipt.status, 'waiting');
	assert.equal(receipt.cascade?.tasks, 1);
	assert.deepEqual(receipt.cascade.paused, [child.id]);
	await hubSpawn.cancelTask(root.id, { sessionId: 'web-pause' }).catch(() => undefined);
});

await ok('hub_status / taskView：waitingFor 可读，暂停计时字段不再出现', async () => {
	const statusTool = hubTools
		.createHubTools({ sessionId: 'web-pause', cardKind: 'orchestrator', agentId: 'main' })
		.find((tool) => tool.name === 'hub_status');
	assert.ok(statusTool, '找不到 hub_status 工具');

	const { task } = await runningTask('查现场', 's-status');
	await hubStore.transition(task.id, 'waiting', { waitingFor: { by: 'main', action: 'send', reason: '人力' } });
	const body = (await statusTool.execute('call-1', { task: task.id })).content[0].text;
	assert.ok(/waiting/.test(body), body);
	assert.ok(/send|发话|恢复/.test(body), `要能说出在等谁：${body}`);
	assert.ok(!body.includes('pauseRequestedAt'), '暂停请求标记字段已删');
	assert.ok(!body.includes('pausedAt'), '冻结时间戳字段已删');

	// taskView（SSE / UI 那条路）：waitingFor 原样可读，旧字段不存在。
	const view = hubTaskView.taskView(await hubStore.getTask(task.id));
	assert.equal(view.waitingFor.action, 'send');
	assert.equal(view.waitingFor.reason, '人力');
	assert.equal('pauseRequestedAt' in view, false);
	assert.equal('pausedAt' in view, false);
});

await ok('判定：waiting(send) 不占并发额度、仍是 live（不许重复派活）', async () => {
	const waitingSend = { status: 'waiting', waitingFor: { by: 'main', action: 'send' }, parent: { sessionId: 'web-pause', taskId: null }, agent: 'agent-a' };
	const running = { status: 'running', parent: { sessionId: 'web-pause', taskId: null }, agent: 'agent-b' };
	assert.equal(hubStore.isTerminal('waiting'), false);
	assert.equal(hubStore.isLive(waitingSend), true);
	// 等待中的班次不占 maxLive：暂停腾额度的语义要能被派活侧读到。
	const facts = { tasks: [waitingSend, running], parentSessionId: 'web-other', agent: 'agent-c', depth: 1 };
	assert.equal(hubSpawn.checkSpawnLimits(facts, { ...hubStore.HUB_LIMITS, maxLive: 2 }).ok, true);
	// 但仍是 live：子任务上限照算，同一个活不许无限派。
	assert.equal(
		hubSpawn.checkSpawnLimits({ ...facts, parentSessionId: 'web-pause' }, { ...hubStore.HUB_LIMITS, maxLive: 9, maxChildren: 2 }).code,
		'children',
	);
	// waiting(answer)（等决策）仍占额度：这是与暂停等待的关键区别。
	const waitingAnswer = { status: 'waiting', waitingFor: { by: 'main', action: 'answer' }, parent: { sessionId: 'web-other', taskId: null }, agent: 'agent-d' };
	assert.equal(
		hubSpawn.checkSpawnLimits({ ...facts, tasks: [waitingAnswer, running] }, { ...hubStore.HUB_LIMITS, maxLive: 2 }).code,
		'live',
	);
});

await ok('重启对账 / 启动归一不动 waiting(send)', async () => {
	const { task } = await runningTask('等待中重启', 's-restart-wait');
	await hubStore.transition(task.id, 'waiting', { waitingFor: { by: 'main', action: 'send', reason: '暂停' } });
	const reconciled = await hubStore.reconcileTasks();
	assert.equal(reconciled.interrupted.includes(task.id), false, 'waiting 不是中断');
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'waiting');
	assert.equal(after.waitingFor.action, 'send');
});

await ok('metrics 行：不再有 pausedMs / 冻结扣减口径（P1 删暂停计时）', async () => {
	const { task } = await runningTask('计量', 's-metrics');
	await hubStore.patchTask(task.id, { startedAt: 1_000, activeMs: 20_000 });
	const row = hubMetrics.rowFromTask({ ...task, startedAt: 1_000, activeMs: 20_000, turnStartedAt: null }, 61_000);
	assert.equal(row.activeMs, 20_000);
	assert.ok(row.activeMs >= 0);
	assert.equal('pausedMs' in row, false, 'metrics 行不再带 pausedMs');
});

/* ------------------------------ K7：waiting 不占串行写槽 ------------------------------ */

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
		readCard: async () => ({ id: 'agent-pause-w', kind: 'domain', domain: 'ci', tools: ['read', 'bash'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', tools: [] }),
		countAgents: async () => 1,
		workspaceInfo: (id) => (id && !id.startsWith('ws') ? undefined : { id: id ?? 'ws', kind: 'dir', readonly: false }),
		isGitWorkspace: async () => state.git,
		isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
		isApprovalPending: () => false,
		emit() {},
	});
	return { registry, state };
}

await ok('K7：waiting 不占串行写槽、恢复撞写槽报 E_WORKSPACE_BUSY、队列不被挡', async () => {
	const { registry } = serialHub({ git: false });
	const serialCaller = { sessionId: 'web-serial', taskId: null, workspaceId: 'ws-k7' };
	// 清掉前面用例留下的活任务：maxLive 是全局的，不清的话这里撞的是额度而不是被测语义。
	for (const task of await hubStore.listTasks({ limit: 500 })) {
		if (hubStore.isTerminal(task.status)) continue;
		await hubSpawn.cancelTask(task.id, { sessionId: task.parent.sessionId }).catch(() => undefined);
	}

	const first = await hubSpawn.spawnTask({ direct: true }, { goal: '写 A', agent: 'agent-pause-w' }, serialCaller);
	assert.equal(first.isolation.mode, 'shared');
	assert.equal(first.isolation.write, true, '夹具要真的是共享目录写任务');
	const pausedResult = await hubSpawn.pauseTask({ task: first.taskId, reason: 'K7' }, { sessionId: 'web-serial' });
	assert.equal(pausedResult.status, 'waiting');
	const waiting = await hubStore.getTask(first.taskId);
	assert.equal(waiting.status, 'waiting');
	// 两条判定必须同时成立：不占槽，但仍是 live（不许重复派活）。
	assert.equal(hubStore.isLive(waiting), true, 'waiting 仍是 live：同一个活不许再派一次');

	// waiting 不占串行写槽：第二个写任务直接起跑（旧模型 paused 同款语义，槽不再被钉死）。
	const second = await hubSpawn.spawnTask({ direct: true }, { goal: '写 B', agent: 'agent-pause-w' }, serialCaller);
	assert.equal(second.queued, false, 'waiting 不该占串行写槽');
	assert.equal(second.status, 'running');
	assert.equal(second.isolation.blockedBy, null);

	// waiting 期间别人写着：恢复要报冲突，任务继续等着（不抢写）。
	const busy = await rejectionCode(
		() => hubSpawn.sendToTask({ task: first.taskId, text: '继续' }, { sessionId: 'web-serial' }),
		'E_WORKSPACE_BUSY',
	);
	assert.match(busy.message, new RegExp(second.taskId), '报错要说清是谁占着写槽');
	const stillWaiting = await hubStore.getTask(first.taskId);
	assert.equal(stillWaiting.status, 'waiting', '冲突时任务继续等着');
	assert.equal(stillWaiting.waitingFor.reason, 'K7');

	// 写槽空了 → 恢复照常。
	await hubSpawn.cancelTask(second.taskId, { sessionId: 'web-serial' });

	// 串行队列那条路：blockedBy 指着一个 waiting 任务的排队写任务，pump 要能把它提上来。
	const queued = await hubStore.createTask({
		goal: '排在等待任务后面',
		agent: 'agent-pause-w',
		parent: { sessionId: 'web-serial', taskId: null },
		workspaceId: 'ws-k7',
		isolation: { mode: 'shared', reason: 'K7 用例', write: true, blockedBy: first.taskId },
	});
	const startsBefore = registry.starts.length;
	assert.equal(await hubSpawn.pumpSerialWorkspace('ws-k7'), queued.id, 'waiting 不该挡住队列');
	assert.equal(registry.starts.length, startsBefore + 1);
	await hubSpawn.cancelTask(queued.id, { sessionId: 'web-serial' });

	const resumed = await hubSpawn.sendToTask({ task: first.taskId, text: '继续把 A 写完' }, { sessionId: 'web-serial' });
	assert.equal(resumed.status, 'running');
	const afterResume = await hubStore.getTask(first.taskId);
	assert.equal(afterResume.waitingFor, null);
	await hubSpawn.cancelTask(first.taskId, { sessionId: 'web-serial' });
});

await ok('K7b：无会话 waiting 恢复也守共享写槽（被占报 E_WORKSPACE_BUSY 保持 waiting）', async () => {
	const { registry } = serialHub({ git: false });
	const parent = { sessionId: 'web-serial-b', taskId: null };
	const runner = await hubStore.createTask({
		goal: '占着写槽的写任务',
		agent: 'agent-pause-w',
		parent,
		workspaceId: 'ws-k7b',
		isolation: { mode: 'shared', reason: 'K7b 用例', write: true, blockedBy: null },
	});
	await hubStore.transition(runner.id, 'running', { sessionId: 's-runner-b' });
	const waiting = await hubStore.createTask({
		goal: '排队期被暂停的无会话写任务',
		agent: 'agent-pause-w',
		parent,
		workspaceId: 'ws-k7b',
		isolation: { mode: 'shared', reason: 'K7b 用例', write: true, blockedBy: runner.id },
	});
	await hubStore.transition(waiting.id, 'waiting', {
		waitingFor: { by: 'main', action: 'send', reason: '排队期暂停' },
	});
	const before = await hubStore.getTask(waiting.id);
	assert.equal(before.status, 'waiting');
	assert.equal(before.sessionId, null, '无会话 waiting 夹具成立');
	assert.equal(before.isolation.write, true);
	assert.equal(before.isolation.mode, 'shared');

	const busy = await rejectionCode(
		() => hubSpawn.sendToTask({ task: waiting.id, text: '继续' }, { sessionId: 'web-serial-b' }),
		'E_WORKSPACE_BUSY',
	);
	assert.match(busy.message, new RegExp(runner.id), '报错要说清谁占着写槽');
	const still = await hubStore.getTask(waiting.id);
	assert.equal(still.status, 'waiting', '写槽被占时保持 waiting');
	assert.equal(still.sessionId, null, '没有起会话');
	assert.equal(still.waitingFor?.reason, '排队期暂停', '等待原因保持不变');

	// 写槽空了才恢复：launchTask 新起会话后转 running，并补发恢复消息。
	await hubSpawn.cancelTask(runner.id, { sessionId: 'web-serial-b' });
	const startsBefore = registry.starts.length;
	const resumed = await hubSpawn.sendToTask({ task: waiting.id, text: '继续把活干完' }, { sessionId: 'web-serial-b' });
	assert.equal(resumed.status, 'running');
	const after = await hubStore.getTask(waiting.id);
	assert.equal(after.status, 'running');
	assert.ok(after.sessionId, '恢复后绑定了新会话');
	assert.equal(registry.starts.length, startsBefore + 1, '恢复只起一个会话');
	await hubSpawn.cancelTask(waiting.id, { sessionId: 'web-serial-b' });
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