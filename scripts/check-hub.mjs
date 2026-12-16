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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';
import { writeTaskFixture } from './lib/task-fixture.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
// 必须在 import 之前定好运行态根，hub.ts 的常量是模块级求值。
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-'));
// 记忆写在 <runtime>/agents/<id>/memory 下；整个沙箱都要隔离，别碰仓库 runtime。
// 预算默认只记账（不停任务）；这个脚本锁的是硬停路径，显式打开开关。
process.env.PI_HUB_BUDGET_ENFORCE = '1';
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = join(sandbox, 'hub');
// 这组测试要连着起好几个班次；上限本身用显式 limits 单独测。
process.env.PI_HUB_MAX_LIVE = '9';
process.env.PI_HUB_MAX_CHILDREN = '9';
// 收尾兜底回归：API 失败/中断自动续跑的退避/上限（真实默认是 1s 退避、最多 3 次）。
process.env.PI_HUB_ERROR_RESUME_DELAY_MS = '20';
process.env.PI_HUB_ERROR_RESUME_MAX = '2';

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubFlow = await import(join(root, 'server/hub/decisions-flow.ts'));
const hubInbox = await import(join(root, 'server/hub/inbox.ts'));
const hubMemory = await import(join(root, 'server/hub/memory.ts'));
const hubPaths = await import(join(root, 'server/paths.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubAccept = await import(join(root, 'server/hub/accept.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));
const hubUtil = await import(join(root, 'server/hub/util.ts'));
const chatBridge = await import(join(root, 'server/chat/bridge.ts'));
const { createForwarder } = await import(join(root, 'server/engine/forward.ts'));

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
	const task = await hubStore.createTask({ goal: '修凭据前缀回退\n第二行', agent: 'agent-ci', parent });
	assert.equal(task.status, 'queued');
	assert.match(task.id, /^t-[a-z0-9-]{4,40}$/);
	assert.equal(task.title, '修凭据前缀回退');
	assert.equal(task.sessionId, null);
	assert.equal(task.depth, 1);
	const names = readdirSync(hubPaths.TASKS_DIR);
	assert.ok(names.includes(`${task.id}.jsonl`), '任务事件日志应存在');
});

await ok('空目标 / 空岗位 / 空派活会话都被拒绝', async () => {
	await rejectionCode(() => hubStore.createTask({ goal: '   ', agent: 'agent-ci', parent }), 'E_GOAL');
	await rejectionCode(() => hubStore.createTask({ goal: 'x', agent: '', parent }), 'E_AGENT');
	await rejectionCode(() => hubStore.createTask({ goal: 'x', agent: 'agent-ci', parent: { sessionId: '' } }), 'E_PARENT');
});

await ok('状态机：queued → running → done，时间戳跟着走', async () => {
	const task = await hubStore.createTask({ goal: '跑一遍', agent: 'agent-ci', parent });
	const running = await hubStore.transition(task.id, 'running', { sessionId: 's-1' }, 1000);
	assert.equal(running.status, 'running');
	assert.equal(running.startedAt, 1000);
	assert.equal(running.endedAt, null);
	assert.equal(running.sessionId, 's-1');
	const done = await hubStore.transition(task.id, 'done', { result: { outcome: 'done' } }, 2000);
	assert.equal(done.status, 'done');
	assert.equal(done.endedAt, 2000);
	assert.equal(done.startedAt, 1000, '开始时间不能被覆盖');
});

await ok('非法跳转被拒绝：done 不能再动，queued 不能直接 done', async () => {
	const task = await hubStore.createTask({ goal: '跳转', agent: 'agent-ci', parent });
	await rejectionCode(() => hubStore.transition(task.id, 'done'), 'E_TRANSITION');
	await hubStore.transition(task.id, 'running');
	await hubStore.transition(task.id, 'done');
	await rejectionCode(() => hubStore.transition(task.id, 'running'), 'E_TRANSITION');
	await rejectionCode(() => hubStore.transition('t-doesnotexist-00', 'running'), 'E_NOT_FOUND');
});

await ok('blocked 可以回到 running；interrupted 续跑会清掉 endedAt', async () => {
	const task = await hubStore.createTask({ goal: '等人决定', agent: 'agent-ci', parent });
	await hubStore.transition(task.id, 'running');
	await hubStore.transition(task.id, 'blocked', { error: '需要人决定' });
	const resumed = await hubStore.transition(task.id, 'running');
	assert.equal(resumed.status, 'running');
	assert.equal(resumed.endedAt, null);
});

await ok('取消：queued / running 都能取消，终态不能再取消', async () => {
	const task = await hubStore.createTask({ goal: '取消我', agent: 'agent-ci', parent });
	await hubStore.transition(task.id, 'cancelled');
	await rejectionCode(() => hubStore.transition(task.id, 'cancelled'), 'E_TRANSITION');
});

await ok('并发写不会留下 .tmp，也不会写坏文件', async () => {
	const created = await Promise.all(
		Array.from({ length: 5 }, (_, index) => hubStore.createTask({ goal: `并发 ${index}`, agent: 'agent-ci', parent })),
	);
	assert.equal(new Set(created.map((task) => task.id)).size, 5, 'id 不能撞');
	const names = readdirSync(hubPaths.TASKS_DIR);
	assert.equal(names.filter((name) => name.endsWith('.tmp')).length, 0, '不该留下 .tmp');
	await hubStore.loadTasks();
	for (const task of created) assert.ok(await hubStore.getTask(task.id), `重载后应还能读到 ${task.id}`);
});

await ok('列表：新的在前、limit 生效、可按状态过滤', async () => {
	const all = await hubStore.listTasks({ limit: 3 });
	assert.equal(all.length, 3);
	for (let index = 1; index < all.length; index += 1) {
		assert.ok(all[index - 1].createdAt >= all[index].createdAt, '应按 createdAt 倒序');
	}
	const done = await hubStore.listTasks({ status: 'done' });
	assert.ok(done.length >= 1 && done.every((task) => task.status === 'done'));
});

await ok('对账：running / queued 变 interrupted，done 不动，重复对账幂等', async () => {
	const queued = await hubStore.createTask({ goal: '还没起跑', agent: 'agent-ci', parent });
	const running = await hubStore.createTask({ goal: '跑到一半', agent: 'agent-ci', parent });
	await hubStore.transition(running.id, 'running');
	const done = await hubStore.createTask({ goal: '已经跑完', agent: 'agent-ci', parent });
	await hubStore.transition(done.id, 'running');
	await hubStore.transition(done.id, 'done');

	const first = await hubStore.reconcileTasks(5000);
	assert.ok(first.interrupted.includes(queued.id), 'queued 应被标记为中断');
	assert.ok(first.interrupted.includes(running.id), 'running 应被标记为中断');
	const interrupted = await hubStore.getTask(running.id);
	assert.equal(interrupted.status, 'interrupted');
	assert.equal(interrupted.error, 'process-restart');
	assert.equal((await hubStore.getTask(done.id)).status, 'done');

	const second = await hubStore.reconcileTasks(6000);
	assert.deepEqual(second.interrupted, [], '第二次对账不该再改任何东西');
});

await ok('超时：只算 active time，等审批 / 没在跑都不超时', async () => {
	// 预算读的是 activeMs（模型真在跑的时长），不是墙钟：startedAt 早一万毫秒也没关系。
	const task = await hubStore.createTask({ goal: '超时', agent: 'agent-ci', parent, budget: { maxMs: 1000 } });
	await hubStore.transition(task.id, 'running', {}, 10_000);
	await hubStore.patchTask(task.id, { activeMs: 1200 });
	const running = await hubStore.getTask(task.id);
	assert.equal(hubSpawn.isTaskTimedOut(running, 12_000), true);
	assert.equal(hubSpawn.isTaskTimedOut(running, 12_000, { approvalPending: true }), false);

	const idle = await hubStore.createTask({ goal: '没在跑', agent: 'agent-ci', parent, budget: { maxMs: 1000 } });
	await hubStore.transition(idle.id, 'running', {}, 10_000);
	await hubStore.patchTask(idle.id, { activeMs: 500 });
	assert.equal(hubSpawn.isTaskTimedOut(await hubStore.getTask(idle.id), 3_600_000), false, '墙钟再久，没跑就不超时');
	// 收尾：别让这两条 running 留到后面的 sweep 用例里（active 是绝对值，sweep 的 now 挡不住）。
	await hubStore.transition(task.id, 'cancelled', {}, 20_000);
	await hubStore.transition(idle.id, 'cancelled', {}, 20_000);
});

await ok('预算：按累计 token 判定，未知用量不误判', async () => {
	const task = await hubStore.createTask({ goal: '预算', agent: 'agent-ci', parent, budget: { maxTokens: 100 } });
	assert.equal(hubSpawn.isTaskOverBudget(task), false, '未知用量不能当成超支');
	const used = { ...task, usage: { tokens: 80, calls: 3 } };
	assert.equal(hubSpawn.isTaskOverBudget(used), false);
	assert.equal(hubSpawn.isTaskOverBudget(used, 30), true);
});

await ok('派活上限：深度 / 全局并发 / 每会话子数 / 岗位 maxActive', async () => {
	// 夹具现在要给 fold 的投影（`exec` / `debt`）：`occupiesSlot` / `isActive` 问的是它们，
	// 不再读 `status` 字面量（见 `server/hub/task-fold.ts`）。
	const running = {
		status: 'running',
		exec: 'running',
		debt: { owedBy: 'executor', actions: ['execute'], since: 0 },
		parent: { sessionId: 'web-aaaa1111', taskId: null },
		agent: 'agent-a',
	};
	const waiting = {
		status: 'waiting',
		exec: 'frozen',
		debt: { owedBy: 'main', actions: ['answer'], since: 0 },
		parent: { sessionId: 'web-bbbb2222', taskId: null },
		agent: 'agent-b',
	};
	const tasks = [running, waiting];
	const base = { tasks, parentSessionId: 'web-aaaa1111', agent: 'agent-c', agentMaxActive: 1, depth: 1 };
	assert.equal(hubSpawn.checkSpawnLimits(base, { ...hubStore.HUB_LIMITS, maxLive: 2 }).code, 'live');
	// blocked / exhausted 不占并发额度：它们已经停了、等的是人。
	// 把 blocked 算进 live，两个卡住的任务就能吃光 maxLive=2，之后所有派活都是 E_LIMIT_LIVE。
	const blocked = { status: 'blocked', exec: 'none', debt: { owedBy: 'user', actions: ['decide'], since: 0 }, parent: { sessionId: 'web-bbbb2222', taskId: null }, agent: 'agent-b' };
	assert.equal(hubSpawn.checkSpawnLimits({ ...base, tasks: [tasks[0], blocked] }, { ...hubStore.HUB_LIMITS, maxLive: 2 }).ok, true);
	const exhausted = { ...tasks[0], status: 'exhausted', exec: 'frozen', debt: { owedBy: 'budget', actions: ['budget'], since: 0 } };
	assert.equal(hubSpawn.checkSpawnLimits({ ...base, tasks: [exhausted] }, { ...hubStore.HUB_LIMITS, maxLive: 1 }).ok, true);
	assert.equal(hubSpawn.checkSpawnLimits(base, { ...hubStore.HUB_LIMITS, maxLive: 9, maxChildren: 1 }).code, 'children');
	assert.equal(hubSpawn.checkSpawnLimits({ ...base, agent: 'agent-a' }, { ...hubStore.HUB_LIMITS, maxLive: 9 }).code, 'agent-busy');
	// 默认 2 层：主脑 → 执行者 → 收尾委托；第 3 层才拦。
	assert.equal(hubStore.HUB_LIMITS.maxDepth, 2, '默认深度要够收尾委托用');
	assert.equal(hubSpawn.checkSpawnLimits({ ...base, depth: 3 }, { ...hubStore.HUB_LIMITS, maxLive: 9 }).code, 'depth');
	assert.equal(hubSpawn.checkSpawnLimits({ ...base, depth: 2 }, { ...hubStore.HUB_LIMITS, maxLive: 9 }).ok, true);
});

await ok('任务 id 是路径的一部分：非法 id 一律读不到', async () => {
	assert.equal(hubUtil.isTaskId('../etc/passwd'), false);
	assert.equal(hubUtil.isTaskId('t-ABC'), false);
	assert.equal(await hubStore.getTask('../etc/passwd'), undefined);
	assert.equal(await hubStore.getTask('t-nope-0000'), undefined);
});

await ok('坏任务文件被跳过，不影响其它任务', async () => {
	writeFileSync(join(hubPaths.TASKS_DIR, 't-corrupt-0000.json'), '{ 这不是 json', 'utf8');
	writeFileSync(join(hubPaths.TASKS_DIR, 't-wrongid-0000.json'), JSON.stringify({ id: 't-other-1111', status: 'queued' }), 'utf8');
	await hubStore.loadTasks();
	assert.equal(await hubStore.getTask('t-corrupt-0000'), undefined);
	assert.equal(await hubStore.getTask('t-wrongid-0000'), undefined);
	assert.ok((await hubStore.listTasks({ limit: 100 })).length > 0, '其它任务仍然读得到');
});

await ok('派活：起班次、任务转 running、首条消息带任务 id 与目标', async () => {
	const sent = [];
	const fakeChat = {
		id: 'hub:x',
		sessionId: 's-1',
		busy: false,
		lastStart: null,
		async prompt(text, mode) {
			sent.push({ text, mode });
		},
		async abort() {},
		setHubLocked() {},
	};
	const cards = {
		'agent-ro': { id: 'agent-ro', kind: 'domain', domain: 'docs', maxActive: 1, tools: ['read'] },
		'agent-rw': { id: 'agent-rw', kind: 'domain', domain: 'ci', maxActive: 1, tools: ['read', 'bash'] },
	};
	hubContracts.initHub({
		registry: {
			async start(options) {
				fakeChat.lastStart = options;
				return fakeChat;
			},
			async open() {
				return fakeChat;
			},
			find() {
				return undefined;
			},
		},
		wire() {},
		readCard: async (id) => cards[id],
		listCards: async () => Object.values(cards),
		forkCard: async (input) => ({ id: `agent-${input.name}`, kind: 'domain', domain: input.domain, maxActive: 1, tools: ['read'] }),
		countAgents: async () => 2,
		workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
		isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
		isApprovalPending: () => false,
		emit() {},
	});

	const readOnly = await hubSpawn.spawnTask({ direct: true }, { goal: '写一份说明', agent: 'agent-ro' }, { sessionId: 'web-main', taskId: null, workspaceId: 'ws' });
	assert.equal(readOnly.status, 'running');
	const task = await hubStore.getTask(readOnly.taskId);
	assert.equal(task.sessionId, 's-1');
	assert.equal(task.workspaceId, 'ws');
	assert.equal(task.depth, 1);
	assert.equal(fakeChat.lastStart.worktree, undefined, '只读岗位不该开 worktree');
	assert.equal(sent.length, 1);
	assert.ok(sent[0].text.includes(readOnly.taskId) && sent[0].text.includes('写一份说明'), sent[0].text);
	assert.equal(sent[0].mode, 'prompt');

	const write = await hubSpawn.spawnTask({ direct: true }, { goal: '改代码', agent: 'agent-rw' }, { sessionId: 'web-main', taskId: null, workspaceId: 'ws' });
	assert.equal((await hubStore.getTask(write.taskId)).status, 'running');
	assert.deepEqual(fakeChat.lastStart.worktree, {}, '有写工具的岗位必须隔离到 worktree');

	const forked = await hubSpawn.spawnTask(
		{ direct: true },
		{ goal: '整理文档', fork: { name: 'docs', domain: 'docs', description: '文档整理', prompt: '你负责文档' } },
		{ sessionId: 'web-main', taskId: null, workspaceId: 'ws' },
	);
	assert.equal(forked.agent, 'agent-docs');
});

await ok('派活被拒绝：未知岗位 / 环境卡 / base / 既给 agent 又 fork', async () => {
	const caller = { sessionId: 'web-main', taskId: null, workspaceId: 'ws' };
	await rejectionCode(() => hubSpawn.spawnTask({ direct: true }, { goal: 'x', agent: 'nope' }, caller), 'E_CARD');
	await rejectionCode(() => hubSpawn.spawnTask({ direct: true }, { goal: 'x', agent: 'environment' }, caller), 'E_CARD');
	await rejectionCode(() => hubSpawn.spawnTask({ direct: true }, { goal: 'x', agent: 'base' }, caller), 'E_CARD');
	await rejectionCode(
		() => hubSpawn.spawnTask({ direct: true }, { goal: 'x', agent: 'agent-ro', fork: { name: 'd', domain: 'd', description: 'd', prompt: 'p' } }, caller),
		'E_ARGS',
	);
});

await ok('发话：只能给自己派出的班次；忙时默认 followUp；终态拒绝', async () => {
	const task = (await hubStore.listTasks({ status: 'running' }))[0];
	const fakeChat = {
		id: 'hub:x',
		sessionId: task.sessionId,
		busy: true,
		async prompt() {},
		async abort() {},
		setHubLocked() {},
	};
	hubContracts.initHub({
		...{
			registry: { start: async () => fakeChat, open: async () => fakeChat, find: () => undefined },
			wire() {},
			readCard: async () => ({ id: 'agent-ro', kind: 'domain', domain: 'docs', maxActive: 1, tools: ['read'] }),
			forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: ['read'] }),
			countAgents: async () => 1,
			workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
			isWriteTool: () => false,
			isApprovalPending: () => false,
			emit() {},
		},
	});
	const sent = await hubSpawn.sendToTask({ task: task.id, text: '继续' }, { sessionId: task.parent.sessionId });
	assert.equal(sent.mode, 'followUp');
	await rejectionCode(() => hubSpawn.sendToTask({ task: task.id, text: 'x' }, { sessionId: 'web-other' }), 'E_FORBIDDEN');
	const cancelled = await hubSpawn.cancelTask(task.id, { sessionId: task.parent.sessionId });
	assert.equal(cancelled.status, 'cancelled');
	await rejectionCode(() => hubSpawn.sendToTask({ task: task.id, text: 'x' }, { sessionId: task.parent.sessionId }), 'E_TERMINAL');
});

await ok('超时扫除：只挑超时的 running，审批中的放过', async () => {
	const task = await hubStore.createTask({ goal: '会超时', agent: 'agent-ro', parent: { sessionId: 'web-main' }, budget: { maxMs: 10 } });
	await hubStore.transition(task.id, 'running', { sessionId: 's-2' }, 1000);
	await hubStore.patchTask(task.id, { activeMs: 100 });
	const now = 2000;
	const pending = new Set();
	const fakeChat = { id: 'hub:x', sessionId: 's-2', busy: true, async prompt() {}, async abort() {}, setHubLocked() {} };
	hubContracts.initHub({
		registry: { start: async () => fakeChat, open: async () => fakeChat, find: () => fakeChat },
		wire() {},
		readCard: async () => ({ id: 'agent-ro', kind: 'domain', maxActive: 1, tools: ['read'] }),
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: ['read'] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
		isWriteTool: () => false,
		isApprovalPending: (sessionId) => pending.has(sessionId),
		emit() {},
	});
	pending.add('s-2');
	assert.deepEqual(await hubSpawn.sweepHubTimeouts(now), [], '等审批时不该超时');
	pending.clear();
	const swept = await hubSpawn.sweepHubTimeouts(now);
	assert.ok(swept.includes(task.id));
	// 预算用尽不再是 failed：停成 exhausted，并挂一张「加时 / 收尾 / 放弃」的卡（见 check:hub-exhausted）。
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'exhausted');
	assert.equal(after.waitingOn?.kind, 'budget');
});

await ok('token 预算：跑的过程中记账，超了停成 exhausted（不是只在 hub_send 拦）', async () => {
	const task = await hubStore.createTask({
		goal: '会烧超',
		agent: 'agent-ro',
		parent: { sessionId: 'web-main' },
		budget: { maxMs: 60 * 60_000, maxTokens: 100 },
	});
	await hubStore.transition(task.id, 'running', { sessionId: 's-3' }, 1000);
	const fakeChat = {
		id: 'hub:x',
		sessionId: 's-3',
		busy: true,
		async prompt() {},
		async abort() {},
		setHubLocked() {},
		// 会话累计用量：以前只有 settled 才落盘，跑到一半主脑看不到在烧多少。
		stats: () => ({ usage: 500, toolCalls: 7 }),
	};
	hubContracts.initHub({
		registry: { start: async () => fakeChat, open: async () => fakeChat, find: () => fakeChat },
		wire() {},
		readCard: async () => ({ id: 'agent-ro', kind: 'domain', maxActive: 1, tools: ['read'] }),
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: ['read'] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
		isWriteTool: () => false,
		isApprovalPending: () => false,
		emit() {},
	});
	const swept = await hubSpawn.sweepHubTimeouts(2000);
	assert.ok(swept.includes(task.id), '超预算的任务要在这跳里被停下来');
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'exhausted');
	assert.equal(after.usage.tokens, 500, '跑的过程中也要记账');
	assert.equal(after.usage.calls, 7);
});

await ok('等审批写进状态：running + waitingOn=approval，审批结束清掉', async () => {
	const task = await hubStore.createTask({ goal: '要凭据', agent: 'agent-ro', parent: { sessionId: 'web-main' } });
	await hubStore.transition(task.id, 'running', { sessionId: 's-4' }, 1000);
	const fakeChat = { id: 'hub:x', sessionId: 's-4', busy: true, async prompt() {}, async abort() {}, setHubLocked() {} };
	const pending = new Set(['s-4']);
	hubContracts.initHub({
		registry: { start: async () => fakeChat, open: async () => fakeChat, find: () => fakeChat },
		wire() {},
		readCard: async () => ({ id: 'agent-ro', kind: 'domain', maxActive: 1, tools: ['read'] }),
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: ['read'] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
		isWriteTool: () => false,
		isApprovalPending: (sessionId) => pending.has(sessionId),
		emit() {},
	});
	await hubSpawn.sweepHubTimeouts(2000);
	assert.equal((await hubStore.getTask(task.id)).waitingOn?.kind, 'approval', '等审批要能说出来在等谁');
	pending.clear();
	await hubSpawn.sweepHubTimeouts(3000);
	assert.equal((await hubStore.getTask(task.id)).waitingOn, null, '审批结束要把 waitingOn 清掉');
});

await ok('建任务后起班失败：任务落 failed，不留 queued 僵尸', async () => {
	// 状态机必须有 queued → failed 这条边：建任务和起会话是两步，中间失败是真实路径
	// （worktree 建不出来、岗位卡读不到、prompt 发不出去）。缺这条边时，那些
	// `.catch(() => undefined)` 会把 E_TRANSITION 吞掉，磁盘上留一个没人跑的 queued。
	const direct = await hubStore.createTask({ goal: '边', agent: 'agent-ro', parent: { sessionId: 'web-main' } });
	assert.equal((await hubStore.transition(direct.id, 'failed', { error: '起班失败' })).status, 'failed');

	hubContracts.initHub({
		registry: {
			start: async () => {
				throw new Error('worktree 创建失败');
			},
			open: async () => {
				throw new Error('nope');
			},
			find: () => undefined,
		},
		wire() {},
		readCard: async () => ({ id: 'agent-rw', kind: 'domain', maxActive: 1, tools: ['bash', 'edit'] }),
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: ['bash'] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false, root: process.cwd() }),
		isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
		isApprovalPending: () => false,
		emit() {},
	});
	// 前面的用例留了一些在跑的任务：先清场，否则这次派活会先撞 maxLive，走不到起班失败那一行。
	for (const item of await hubStore.listTasks({ limit: 200 })) {
		if (!hubStore.isTerminal(item.status)) await hubStore.transition(item.id, 'cancelled').catch(() => undefined);
	}
	const before = new Set((await hubStore.listTasks({ limit: 200 })).map((item) => item.id));
	await assert.rejects(() =>
		hubSpawn.spawnTask(
			{ direct: true },
			{ goal: '会失败', agent: 'agent-rw', delivery: 'git', stage: 'develop' },
			{ sessionId: 'web-main', taskId: null, workspaceId: 'ws' },
		),
	);
	const created = (await hubStore.listTasks({ limit: 200 })).filter((item) => !before.has(item.id));
	assert.equal(created.length, 1, '派活只该建一个任务');
	assert.equal(created[0].status, 'failed', '起班失败要落 failed，留在 queued 就是僵尸');
});

await ok('叫醒节流默认值：chat 的兜底与 HUB_LIMITS 同源（防漂移）', async () => {
	// chat 不再 import hub，兜底值另存了一份；两边一旦不同步，叫醒频率会悄悄变。
	assert.deepEqual(chatBridge.DEFAULT_WAKE_LIMITS, {
		minWakeInterval: hubStore.HUB_LIMITS.minWakeInterval ?? 120_000,
		wakeWindowMs: hubStore.HUB_LIMITS.wakeWindowMs ?? 3_600_000,
		maxWakesPerHour: hubStore.HUB_LIMITS.maxWakesPerHour ?? 30,
	});
});

await ok('记忆：写入、按 taskId 去重、只取尾部、密钥拒绝、超长截断', async () => {
	const agent = 'agent-mem';
	const base = {
		v: 1,
		ts: Date.now(),
		agent,
		workspaceId: 'ws',
		outcome: 'done',
		did: '做了 A',
		how: '先 B 再 C',
		pitfalls: ['坑 D'],
		tools: ['bash'],
		evidence: [{ kind: 'file', ref: 'a.ts:1' }],
	};
	assert.equal(await hubMemory.appendMemoryEntry({ ...base, taskId: 't-mem-0001' }), true);
	assert.equal(await hubMemory.appendMemoryEntry({ ...base, taskId: 't-mem-0001' }), false, '同一任务同一结论只写一行');
	assert.equal(
		await hubMemory.appendMemoryEntry({ ...base, taskId: 't-mem-0001', outcome: 'blocked', did: '停在这里' }),
		true,
		'同一任务的新结论要追加',
	);
	for (let index = 2; index <= 8; index += 1) {
		await hubMemory.appendMemoryEntry({ ...base, taskId: `t-mem-000${index}`, did: `第 ${index} 件` });
	}
	const digest = await hubMemory.readMemoryDigest(agent);
	assert.ok(digest.startsWith('<agent-memory>') && digest.includes('第 8 件'), digest);
	assert.ok(!digest.includes('做了 A'), '摘要只取最近 6 条');
	assert.equal((await hubMemory.readMemoryEntries(agent)).length, 9);
	await rejectionCode(
		() => hubMemory.appendMemoryEntry({ ...base, taskId: 't-secret-1', did: 'key sk-abcdefghijklmnop1234' }),
		'E_SECRET',
	);
	await rejectionCode(
		() => hubMemory.appendMemoryEntry({ ...base, taskId: 't-secret-2', pitfalls: ['token ghp_abcdefghijklmnopqrstuvwx'] }),
		'E_SECRET',
	);
	await rejectionCode(
		() => hubMemory.appendMemoryEntry({ ...base, taskId: 't-secret-3', evidence: [{ kind: 'cmd', ref: 'Bearer abcdefghijklmnopqrstuvwx' }] }),
		'E_SECRET',
	);
	await hubMemory.appendMemoryEntry({ ...base, taskId: 't-long-1', did: 'x'.repeat(5000) });
	const entries = await hubMemory.readMemoryEntries(agent);
	assert.equal(entries.at(-1).did.length, 2000, '超长截断');
});

await ok('MEMORY.md：写读、覆盖留 .bak、空/超长/密钥拒绝', async () => {
	const agent = 'agent-memdoc';
	assert.equal(await hubMemory.readMemoryDoc(agent), undefined, '还没写');
	const first = '## 方法论\n- 改前端先跑 typecheck';
	const r1 = await hubMemory.writeMemoryDoc(agent, first);
	assert.equal(r1.chars, first.length);
	assert.equal(await hubMemory.readMemoryDoc(agent), first);
	assert.equal(existsSync(join(hubPaths.AGENTS_DIR, agent, 'memory', 'MEMORY.md.bak')), false, '第一版没有 .bak');
	const second = '## 方法论\n- 改前端先跑 typecheck\n- EADDRINUSE 先用 ss 找 PID';
	await hubMemory.writeMemoryDoc(agent, second);
	assert.equal(await hubMemory.readMemoryDoc(agent), second);
	assert.equal(
		readFileSync(join(hubPaths.AGENTS_DIR, agent, 'memory', 'MEMORY.md.bak'), 'utf8').trim(),
		first,
		'上一版留 .bak',
	);
	await rejectionCode(() => hubMemory.writeMemoryDoc(agent, '   '), 'E_EMPTY');
	await rejectionCode(() => hubMemory.writeMemoryDoc(agent, 'x'.repeat(hubMemory.MEMORY_DOC_MAX + 1)), 'E_MEMORY_LONG');
	await rejectionCode(() => hubMemory.writeMemoryDoc(agent, 'token ghp_abcdefghijklmnopqrstuvwx'), 'E_SECRET');
	assert.equal(await hubMemory.readMemoryDoc(agent), second, '被拒绝的写入不改文件');
});

await ok('记忆摘要：方法论在前、最近任务在后；没有 MEMORY.md 时退回旧格式', async () => {
	const agent = 'agent-memdoc';
	const base = {
		v: 1,
		ts: Date.now(),
		agent,
		workspaceId: null,
		outcome: 'done',
		did: '结论',
		how: '做法',
		pitfalls: [],
		tools: [],
		evidence: [],
	};
	await hubMemory.appendMemoryEntry({ ...base, taskId: 't-md-1' });
	await hubMemory.appendMemoryEntry({ ...base, taskId: 't-md-2', did: '第二条' });
	const digest = await hubMemory.readMemoryDigest(agent);
	assert.ok(digest.startsWith('<agent-memory>'));
	const docAt = digest.indexOf('## 方法论');
	const recentAt = digest.indexOf('## 最近任务');
	assert.ok(docAt > 0 && recentAt > docAt, '方法论在前、最近任务在后');
	assert.ok(digest.includes('EADDRINUSE'), '带 MEMORY.md 内容');
	assert.ok(digest.includes('t-md-2') && digest.includes('第二条'), '带最近任务');

	const brief = await hubMemory.readMemoryBrief(agent);
	assert.ok(brief.includes('MEMORY.md（') && brief.includes('最近任务'), brief);

	const onlyJournal = 'agent-memdoc-journal';
	await hubMemory.appendMemoryEntry({ ...base, agent: onlyJournal, taskId: 't-md-3' });
	const fallback = await hubMemory.readMemoryDigest(onlyJournal);
	assert.ok(!fallback.includes('## 方法论'), '没有 MEMORY.md 时不造方法论段');
	assert.ok(fallback.includes('t-md-3'));
	assert.equal(await hubMemory.readMemoryDigest('agent-no-memory'), undefined);
});

await ok('收尾：写记忆 + 任务 done + 结果进父会话收件箱 + 解锁班次', async () => {
	const task = await hubStore.createTask({ goal: '写报告', agent: 'agent-report', parent: { sessionId: 'web-parent' } });
	await hubStore.transition(task.id, 'running', { sessionId: 's-report' }, 1000);
	let unlocked = null;
	const fakeChat = {
		id: 'hub:x',
		sessionId: 's-report',
		busy: false,
		async prompt() {},
		async abort() {},
		setHubLocked(value) {
			unlocked = value;
		},
		stats() {
			return { usage: { total: 500 }, toolCalls: 2 };
		},
	};
	hubContracts.initHub({
		registry: { start: async () => fakeChat, open: async () => fakeChat, find: (key) => (key === 's-report' ? fakeChat : undefined) },
		wire() {},
		readCard: async () => ({ id: 'agent-report', kind: 'domain', domain: 'docs', maxActive: 1, tools: ['read'] }),
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: ['read'] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
		isWriteTool: () => false,
		isApprovalPending: () => false,
		emit() {},
	});

	const result = await hubSpawn.reportTask(
		{
			outcome: 'done',
			did: '写完了',
			how: '先读再写',
			pitfalls: ['别信旧缓存'],
			tools: ['read', 'edit'],
			evidence: [{ kind: 'file', ref: 'docs/x.md' }],
		},
		{ sessionId: 's-report', taskId: task.id },
	);
	assert.equal(result.status, 'reported', '交卷先落在 reported，等验收');
	const done = await hubStore.getTask(task.id);
	assert.equal(done.status, 'reported');
	assert.equal(done.result.outcome, 'done');
	assert.ok(done.inboxedAt > 0);
	assert.equal(done.usage.tokens, 500, '收尾时从会话累计 token 记用量');
	assert.equal(done.usage.calls, 2);
	assert.equal(unlocked, false, '收尾后要解锁，让空闲回收生效');

	const inbox = await hubInbox.drainInbox('web-parent');
	assert.equal(inbox.length, 1);
	assert.ok(inbox[0].text.includes(task.id) && inbox[0].text.includes('写完了'), inbox[0].text);
	assert.equal((await hubInbox.drainInbox('web-parent')).length, 0, '排空后文件删除');
	// 交卷不写记忆：只有验收通过才写（P4-5）。
	assert.equal(
		(await hubMemory.readMemoryEntries('agent-report')).filter((entry) => entry.taskId === task.id).length,
		0,
		'交卷不该写岗位记忆',
	);
	const accepted = await hubAccept.acceptTask(task.id, { sessionId: 'web-parent' });
	assert.equal(accepted.status, 'done', '验收通过才收尾');
	assert.ok(
		(await hubMemory.readMemoryEntries('agent-report')).some((entry) => entry.taskId === task.id),
		'验收写记忆',
	);

	// 终态之后的迟到交卷：记下来、标 late，不改状态（P4-1）。
	const late = await hubSpawn.reportTask({ outcome: 'partial', did: '补充一下' }, { sessionId: 's-report', taskId: task.id });
	assert.equal(late.late, true);
	assert.equal(late.status, 'done');
	assert.equal((await hubStore.getTask(task.id)).result.late, true, '迟到交卷要标 late');
	assert.ok(
		(await hubInbox.drainInbox('web-parent')).some((entry) => /迟到/.test(entry.text)),
		'迟到交卷要通知派活者',
	);

	const other = await hubStore.createTask({ goal: '别人的任务', agent: 'agent-report', parent: { sessionId: 'web-other' } });
	await hubStore.transition(other.id, 'running', { sessionId: 's-other' }, 1000);
	await rejectionCode(() => hubSpawn.reportTask({ did: 'x' }, { sessionId: 's-report', taskId: other.id }), 'E_FORBIDDEN');
});

await ok('收尾提交点：inbox 写失败 → 状态不提交、可重试、记忆不重复', async () => {
	const task = await hubStore.createTask({ goal: '失败注入', agent: 'agent-fail', parent: { sessionId: 'web-fail-parent' } });
	await hubStore.transition(task.id, 'running', { sessionId: 's-fail' }, 1000);

	// 故障注入：把 inbox 文件本该在的位置做成目录，appendFile 会撞 EISDIR。
	// 这正是「投递失败」的真实形状，不需要给生产代码开测试钩子。
	const inboxPath = join(process.env.PI_HUB_DIR, 'inbox', 'web-fail-parent.jsonl');
	mkdirSync(inboxPath, { recursive: true });
	await assert.rejects(
		() => hubSpawn.reportTask({ outcome: 'done', did: '第一次' }, { sessionId: 's-fail', taskId: task.id }),
		'投递失败必须抛出，而不是假装收尾成功',
	);
	const still = await hubStore.getTask(task.id);
	assert.equal(still.status, 'running', 'inbox 写失败时状态不能提交（否则重试被 E_TERMINAL 拒绝）');
	assert.equal(
		(await hubMemory.readMemoryEntries('agent-fail')).filter((entry) => entry.taskId === task.id).length,
		0,
		'交卷不写记忆，验收才写',
	);

	rmSync(inboxPath, { recursive: true, force: true });
	const result = await hubSpawn.reportTask({ outcome: 'done', did: '第一次' }, { sessionId: 's-fail', taskId: task.id });
	assert.equal(result.status, 'reported', '修复投递后重试成功');
	await hubAccept.acceptTask(task.id, { sessionId: 'web-fail-parent' });
	assert.equal(
		(await hubMemory.readMemoryEntries('agent-fail')).filter((entry) => entry.taskId === task.id).length,
		1,
		'验收写一份记忆（按 taskId+outcome 去重）',
	);
	// 重复验收幂等：不会写第二份，也不会改状态。
	await hubAccept.acceptTask(task.id, { sessionId: 'web-fail-parent' });
	assert.equal(
		(await hubMemory.readMemoryEntries('agent-fail')).filter((entry) => entry.taskId === task.id).length,
		1,
		'重复验收不能写第二份记忆',
	);
	const inbox = await hubInbox.drainInbox('web-fail-parent');
	assert.equal(inbox.length, 1);
});

await ok('收件箱：hasInbox 不消费、restoreInbox 原样写回', async () => {
	const entry = { v: 1, taskId: 't-restore-1', agent: 'agent-ci', outcome: 'done', text: '结果', at: Date.now() };
	assert.equal(await hubInbox.hasInbox('web-restore'), false);
	await hubInbox.appendInbox('web-restore', entry);
	assert.equal(await hubInbox.hasInbox('web-restore'), true, '有内容');
	const drained = await hubInbox.drainInbox('web-restore');
	assert.equal(drained.length, 1);
	assert.equal(await hubInbox.hasInbox('web-restore'), false, '排空后没有');
	await hubInbox.restoreInbox('web-restore', drained);
	assert.equal((await hubInbox.drainInbox('web-restore')).length, 1, '写回后还能再排一次');
});

await ok('收尾叫醒派活会话：记下 parent.agent，report 后 wake 一次', async () => {
	let wakeCalls = 0;
	let opened = null;
	const parentChat = {
		id: 'hub:parent',
		sessionId: 'web-wake',
		busy: false,
		async prompt() {},
		async abort() {},
		async wake() {
			wakeCalls += 1;
		},
	};
	const workerChat = {
		id: 'hub:worker',
		sessionId: 's-wake',
		busy: false,
		async prompt() {},
		async abort() {},
		setHubLocked() {},
	};
	hubContracts.initHub({
		registry: {
			start: async () => workerChat,
			open: async (options) => {
				opened = options;
				return parentChat;
			},
			find: (key) => (key === 's-wake' ? workerChat : undefined),
		},
		wire() {},
		readCard: async () => ({ id: 'agent-wake', kind: 'domain', domain: 'docs', maxActive: 1, tools: ['read'] }),
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: ['read'] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
		isWriteTool: () => false,
		isApprovalPending: () => false,
		emit() {},
	});

	const task = await hubStore.createTask({
		goal: '叫醒测试',
		agent: 'agent-wake',
		parent: { sessionId: 'web-wake', agent: 'main', domain: 'general' },
	});
	await hubStore.transition(task.id, 'running', { sessionId: 's-wake' }, 1000);
	const stored = await hubStore.getTask(task.id);
	assert.equal(stored.parent.agent, 'main');
	assert.equal(stored.parent.domain, 'general');

	await hubSpawn.reportTask({ outcome: 'done', did: '做完了' }, { sessionId: 's-wake', taskId: task.id });
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(wakeCalls, 1, 'report 后要叫醒父会话');
	assert.equal(opened?.agentId, 'main', '父会话不在内存时按 parent.agent 重开');
	assert.equal(opened?.sessionId, 'web-wake');
	await hubInbox.drainInbox('web-wake');

	// 老任务没记 agent：不自动重开，结果仍在 inbox。
	const legacy = await hubStore.createTask({ goal: '老任务', agent: 'agent-wake', parent: { sessionId: 'web-legacy' } });
	await hubStore.transition(legacy.id, 'running', { sessionId: 's-legacy' }, 1000);
	const legacyWorker = { ...workerChat, sessionId: 's-legacy' };
	hubContracts.initHub({
		registry: {
			start: async () => legacyWorker,
			open: async () => {
				throw new Error('不该重开没有 agent 的父会话');
			},
			find: (key) => (key === 's-legacy' ? legacyWorker : undefined),
		},
		wire() {},
		readCard: async () => ({ id: 'agent-wake', kind: 'domain', domain: 'docs', maxActive: 1, tools: ['read'] }),
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: ['read'] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
		isWriteTool: () => false,
		isApprovalPending: () => false,
		emit() {},
	});
	await hubSpawn.reportTask({ outcome: 'done', did: '也做完了' }, { sessionId: 's-legacy', taskId: legacy.id });
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal((await hubInbox.drainInbox('web-legacy')).length, 1, '结果仍要进 inbox');
});

await ok('收尾 blocked：任务停在 blocked，可被 hub_send 续跑', async () => {
	const task = await hubStore.createTask({ goal: '要人决定', agent: 'agent-blocked', parent: { sessionId: 'web-parent' } });
	await hubStore.transition(task.id, 'running', { sessionId: 's-blocked' }, 1000);
	const fakeChat = { id: 'hub:x', sessionId: 's-blocked', busy: false, async prompt() {}, async abort() {}, setHubLocked() {} };
	hubContracts.initHub({
		registry: { start: async () => fakeChat, open: async () => fakeChat, find: () => fakeChat },
		wire() {},
		readCard: async () => ({ id: 'agent-blocked', kind: 'domain', maxActive: 1, tools: ['read'] }),
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: ['read'] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
		isWriteTool: () => false,
		isApprovalPending: () => false,
		emit() {},
	});
	const result = await hubSpawn.reportTask({ outcome: 'blocked', did: '需要选 A 还是 B', how: '停在分支点' }, { sessionId: 's-blocked', taskId: task.id });
	assert.equal(result.status, 'blocked');
	const sent = await hubSpawn.sendToTask({ task: task.id, text: '选 A' }, { sessionId: 'web-parent' });
	assert.equal(sent.status, 'running');
	const resumed = await hubStore.getTask(task.id);
	assert.equal(resumed.status, 'running');
	assert.equal(resumed.result, null, '续跑要清掉上一次的 blocked 结论');
	assert.ok((await hubInbox.drainInbox('web-parent')).some((entry) => entry.taskId === task.id));
});

await ok('目录：卡 + 最近记忆 + 在岗数，可过滤，不可派活的也标出来', async () => {
	const cards = [
		{ id: 'agent-ci', kind: 'domain', domain: 'ci', description: 'CI 修复', maxActive: 1, tools: ['read', 'bash'] },
		{ id: 'agent-docs', kind: 'domain', domain: 'docs', description: '文档整理', maxActive: 1, tools: ['read'] },
		{ id: 'agent-report', kind: 'domain', domain: 'docs', description: '报告', maxActive: 1, tools: ['read'] },
		{ id: 'main', kind: 'orchestrator', domain: 'general', description: '主脑', maxActive: 1, tools: ['read'] },
		{ id: 'base', kind: 'base', domain: 'general', description: '基线', maxActive: 0, tools: ['read'] },
		{ id: 'environment', kind: 'environment', domain: 'general', description: '环境', maxActive: 0, tools: ['read'] },
	];
	hubContracts.initHub({
		registry: { start: async () => ({}), open: async () => ({}), find: () => undefined },
		wire() {},
		readCard: async () => undefined,
		listCards: async () => cards,
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: [] }),
		countAgents: async () => cards.length,
		workspaceInfo: () => undefined,
		isWriteTool: () => false,
		isApprovalPending: () => false,
		emit() {},
	});
	const all = await hubFlow.roster();
	assert.ok(all.some((entry) => entry.id === 'agent-ci' && entry.spawnable && entry.tools === 2));
	assert.ok(!all.some((entry) => entry.id === 'base' || entry.id === 'environment'), '原型和环境卡不进目录');
	assert.equal(all.find((entry) => entry.id === 'main').spawnable, false, '主脑不可派活');
	assert.deepEqual((await hubFlow.roster('agent-docs')).map((entry) => entry.id), ['agent-docs']);
	const reported = all.find((entry) => entry.id === 'agent-report');
	assert.equal(reported?.lastMemory?.did, '写完了', '目录带最近一条记忆');
	assert.ok(hubFlow.renderRoster(all).includes('agent-ci'));
});

const inboxEntry = (id, text, overrides = {}) => ({
	v: 2,
	id,
	kind: 'say',
	seq: 0,
	at: Date.now(),
	taskId: 't-unread-1',
	agent: 'agent-ci',
	text,
	...overrides,
});

await ok('未读计数：按消息条数算，不是按任务去重', async () => {
	await hubInbox.appendInbox('web-unread', inboxEntry('msg-a', '进度一', { taskId: 't-unread-1' }));
	await hubInbox.appendInbox('web-unread', inboxEntry('msg-b', '进度二', { taskId: 't-unread-2' }));
	await hubInbox.appendInbox('web-unread', inboxEntry('msg-c', '进度三', { taskId: 't-unread-1' }));
	assert.equal(await hubInbox.countInbox(), 3, '同一任务的两条 say 要算两条');
	const counts = await hubInbox.inboxCounts();
	assert.equal(counts['web-unread'], 3);
	assert.equal((await hubInbox.drainInbox('web-unread')).length, 3, 'say 一条都不许合并');
	assert.equal(await hubInbox.countInbox(), 0);
});

await ok('inbox 按消息 id 去重：report 重投幂等，say 不被吞', async () => {
	const report = { v: 2, id: 'msg-report-t-dup-1-done', kind: 'report', seq: 0, at: Date.now(), taskId: 't-dup-1', agent: 'agent-ci', outcome: 'done', text: '结果' };
	await hubInbox.appendInbox('web-dup', report);
	await hubInbox.appendInbox('web-dup', report);
	await hubInbox.appendInbox('web-dup', inboxEntry('msg-say-1', '还在跑', { taskId: 't-dup-1' }));
	await hubInbox.appendInbox('web-dup', {
		v: 2,
		id: 'msg-report-t-dup-1-blocked',
		kind: 'report',
		seq: 0,
		at: Date.now(),
		taskId: 't-dup-1',
		agent: 'agent-ci',
		outcome: 'blocked',
		text: '卡住了',
	});
	const before = await hubInbox.peekInbox('web-dup', 10);
	assert.equal(before.filter((entry) => entry.kind === 'report').length, 2, '同 id 重投只留一条（done 重投被吞，blocked 是新消息）');
	const drained = await hubInbox.drainInbox('web-dup');
	assert.equal(drained.length, 2, 'report 按任务合并成一条，say 保留');
	assert.equal(drained.filter((entry) => entry.kind === 'report').length, 1);
	assert.equal(drained.find((entry) => entry.kind === 'report').outcome, 'blocked', 'report 合并取最新结论');
	assert.equal(drained.filter((entry) => entry.kind === 'say').length, 1, 'say 不能被 report 合并掉');
});

await ok('inbox v1 旧行仍然可读：补 legacy id，当 report', async () => {
	await hubInbox.appendInbox('web-legacy-inbox', { v: 1, taskId: 't-old-1', agent: 'agent-ci', outcome: 'done', text: '老结果', at: 1 });
	const peeked = await hubInbox.peekInbox('web-legacy-inbox', 5);
	assert.equal(peeked.length, 1);
	assert.equal(peeked[0].kind, 'report');
	assert.ok(peeked[0].id, '要补出 id');
	assert.equal(await hubInbox.countInbox() > 0, true, '旧行也要算未读');
	await hubInbox.drainInbox('web-legacy-inbox');
});

await ok('用量：按累计 token 记录，终态也能补记（settled 可能晚于 report）', async () => {
	const task = await hubStore.createTask({ goal: '用量', agent: 'agent-ro', parent: { sessionId: 'web-main' } });
	await hubStore.transition(task.id, 'running', { sessionId: 's-usage' }, 1000);
	await hubStore.recordUsage(task.id, 1234.6, 3);
	let current = await hubStore.getTask(task.id);
	assert.equal(current.usage.tokens, 1235);
	assert.equal(current.usage.calls, 3);
	await hubStore.transition(task.id, 'done');
	await hubStore.recordUsage(task.id, 9999, 9);
	current = await hubStore.getTask(task.id);
	assert.equal(current.usage.tokens, 9999, '终态仍可补记用量');
});

await ok('有写工具的岗位不能关 worktree', async () => {
	hubContracts.initHub({
		registry: { start: async () => ({}), open: async () => ({}), find: () => undefined },
		wire() {},
		readCard: async () => ({ id: 'agent-wt', kind: 'domain', domain: 'ci', maxActive: 1, tools: ['bash'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: [] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
		isWriteTool: () => true,
		isApprovalPending: () => false,
		emit() {},
	});
	await rejectionCode(
		() => hubSpawn.spawnTask({ direct: true }, { goal: 'x', agent: 'agent-wt', worktree: false }, { sessionId: 'web-main', taskId: null, workspaceId: 'ws' }),
		'E_WORKTREE',
	);
});

await ok('只读工作区不接写任务', async () => {
	hubContracts.initHub({
		registry: { start: async () => ({}), open: async () => ({}), find: () => undefined },
		wire() {},
		readCard: async () => ({ id: 'agent-ro-write', kind: 'domain', domain: 'ci', maxActive: 1, tools: ['bash'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: [] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'ro', kind: 'git', readonly: true }),
		isWriteTool: () => true,
		isApprovalPending: () => false,
		emit() {},
	});
	await rejectionCode(
		() => hubSpawn.spawnTask({ direct: true }, { goal: 'x', agent: 'agent-ro-write' }, { sessionId: 'web-main', taskId: null, workspaceId: 'ro' }),
		'E_READONLY',
	);
});

await ok('收尾兜底：settled 没 report 先提醒一次，第二次标 blocked', async () => {
	const listeners = [];
	const prompts = [];
	const fakeChat = {
		id: 'hub:x',
		sessionId: 's-nudge',
		busy: false,
		async prompt(text) {
			prompts.push(text);
		},
		async abort() {},
		setHubLocked() {},
		stats() {
			return { usage: { total: 100 }, toolCalls: 1 };
		},
		on(event, fn) {
			if (event === 'settled') listeners.push(fn);
			return () => {};
		},
	};
	hubContracts.initHub({
		registry: { start: async () => fakeChat, open: async () => fakeChat, find: () => fakeChat },
		wire() {},
		readCard: async () => ({ id: 'agent-nudge', kind: 'domain', maxActive: 1, tools: ['read'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: [] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
		isWriteTool: () => false,
		isApprovalPending: () => false,
		emit() {},
	});
	const result = await hubSpawn.spawnTask({ direct: true }, { goal: '测试兜底', agent: 'agent-nudge' }, { sessionId: 'web-main', taskId: null, workspaceId: 'ws' });
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(listeners.length, 3, 'spawn 注册了三个 settled 监听（active + 用量 + 兜底）');
	listeners[2]();
	await new Promise((resolve) => setTimeout(resolve, 30));
	let task = await hubStore.getTask(result.taskId);
	assert.ok(task.nudgedAt, '第一次要记提醒');
	assert.ok(prompts.some((text) => text.includes('hub_report')), '提醒要明确要求 hub_report');
	listeners[2]();
	await new Promise((resolve) => setTimeout(resolve, 30));
	task = await hubStore.getTask(result.taskId);
	assert.equal(task.status, 'blocked');
	assert.equal(task.error, 'worker 未调用 hub_report');
});

await ok('settled outcome：stopReason / agent_settled.aborted 翻译成 completed / error / aborted', () => {
	const cases = [
		{ label: '正常结束', events: [{ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } }], expect: 'completed' },
		{ label: 'max_tokens 截断仍算正常答完', events: [{ type: 'message_end', message: { role: 'assistant', stopReason: 'length' } }], expect: 'completed' },
		{ label: 'stopReason=error', events: [{ type: 'message_end', message: { role: 'assistant', stopReason: 'error' } }], expect: 'error' },
		{ label: 'stopReason=aborted', events: [{ type: 'message_end', message: { role: 'assistant', stopReason: 'aborted' } }], expect: 'aborted' },
		{
			label: 'agent_settled.aborted 覆盖 stopReason',
			events: [
				{ type: 'message_end', message: { role: 'assistant', stopReason: 'error' } },
				{ type: 'agent_settled', aborted: true },
			],
			expect: 'aborted',
		},
	];
	for (const item of cases) {
		// 用真接线覆盖 noteStopReason / markSettled：先喂 assistant message_end，再收尾。
		const sessionSettled = [];
		let outcome = 'completed';
		const realForward = createForwarder({
			ident: () => ({ sessionId: 's-outcome', chatId: 'hub:outcome' }),
			emit: (event, payload) => {
				if (event === 'settled') sessionSettled.push(payload);
			},
			emitStats: () => {},
			queueUpdated: () => {},
			clearRetry: () => {},
			getLive: () => null,
			getRetry: () => undefined,
			setRetry: () => {},
			touch: () => {},
			takeIgnoredUserMessage: () => false,
			noteFirstToken: () => {},
			noteStopReason: (stopReason) => {
				outcome = stopReason === 'aborted' ? 'aborted' : stopReason === 'error' ? 'error' : 'completed';
			},
			markSettled: (aborted) => {
				if (aborted) outcome = 'aborted';
				return outcome;
			},
		});
		for (const event of item.events) realForward(event);
		if (!item.events.some((event) => event.type === 'agent_settled')) realForward({ type: 'agent_settled' });
		assert.equal(sessionSettled.length, 1, `${item.label}：收尾只发一次 settled`);
		assert.equal(sessionSettled[0]?.outcome, item.expect, `${item.label}：outcome 应为 ${item.expect}`);
	}
});

await ok('收尾兜底：API 失败/异常中断不催 hub_report，自动发继续工作续跑，超额转 blocked 留痕', async () => {
	const listeners = [];
	const prompts = [];
	const fakeChat = {
		id: 'hub:x',
		sessionId: 's-resume',
		busy: false,
		async prompt(text) {
			prompts.push(text);
		},
		async abort() {},
		setHubLocked() {},
		stats() {
			return { usage: { total: 10 }, toolCalls: 0 };
		},
		on(event, fn) {
			if (event === 'settled') listeners.push(fn);
			return () => {};
		},
	};
	hubContracts.initHub({
		registry: { start: async () => fakeChat, open: async () => fakeChat, find: () => fakeChat },
		wire() {},
		readCard: async () => ({ id: 'agent-resume', kind: 'domain', maxActive: 1, tools: ['read'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: [] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
		isWriteTool: () => false,
		isApprovalPending: () => false,
		emit() {},
	});
	const result = await hubSpawn.spawnTask({ direct: true }, { goal: '测试中断自动续跑', agent: 'agent-resume' }, { sessionId: 'web-main', taskId: null, workspaceId: 'ws' });
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(listeners.length, 3, 'spawn 注册了三个 settled 监听（active + 用量 + 兜底）');
	const nudges = () => prompts.filter((text) => text.includes('这个任务还没有收尾')).length;
	const resumes = () => prompts.filter((text) => text.includes('继续工作')).length;
	// API 超时/失败：outcome=error，不是「忘了收尾」→ 自动续跑，不催报
	listeners[2]({ outcome: 'error' });
	await new Promise((resolve) => setTimeout(resolve, 30));
	let task = await hubStore.getTask(result.taskId);
	assert.equal(task.nudgedAt, null, 'API 失败不能记提醒');
	assert.equal(task.status, 'running', 'API 失败不能因催办转 blocked');
	assert.equal(nudges(), 0, 'API 失败不能发 hub_report 催办');
	assert.equal(resumes(), 1, 'API 失败要自动向同一会话发继续工作');
	const resumePrompt = prompts.find((text) => text.includes('继续工作')) ?? '';
	assert.match(resumePrompt, /继续工作/);
	assert.doesNotMatch(resumePrompt, /hub_report/, '续跑提示不能逼 worker 报完成');
	// 异常中断：outcome=aborted，同样不催报、继续续跑（第二次失败带退避）
	listeners[2]({ outcome: 'aborted' });
	await new Promise((resolve) => setTimeout(resolve, 80));
	task = await hubStore.getTask(result.taskId);
	assert.equal(task.nudgedAt, null, '异常中断不能记提醒');
	assert.equal(task.status, 'running', '异常中断不能因催办转 blocked');
	assert.equal(nudges(), 0, '异常中断不能发 hub_report 催办');
	assert.equal(resumes(), 2, '异常中断也要继续续跑');
	// 第三次连续失败超过上限 2：转 blocked 留痕，不再发继续工作、也不催 report
	listeners[2]({ outcome: 'error' });
	await new Promise((resolve) => setTimeout(resolve, 30));
	task = await hubStore.getTask(result.taskId);
	assert.equal(task.status, 'blocked', '连续失败超上限要停下来等人/主脑决定');
	assert.match(task.error ?? '', /API 失败|异常中断/, 'blocked 要留痕说明为什么停');
	assert.match(task.error ?? '', /自动续跑/, 'blocked 要写清续跑已达上限');
	assert.equal(task.nudgedAt, null, '超上限停下也不能记成 hub_report 提醒');
	assert.equal(nudges(), 0, '超上限也不能催 hub_report');
	assert.equal(resumes(), 2, '超上限后不再发继续工作');
});

await ok('收尾兜底：中断续跑后正常 completed 未 report 仍走原 hub_report 提醒', async () => {
	const listeners = [];
	const prompts = [];
	const fakeChat = {
		id: 'hub:x',
		sessionId: 's-resume-ok',
		busy: false,
		async prompt(text) {
			prompts.push(text);
		},
		async abort() {},
		setHubLocked() {},
		stats() {
			return { usage: { total: 10 }, toolCalls: 0 };
		},
		on(event, fn) {
			if (event === 'settled') listeners.push(fn);
			return () => {};
		},
	};
	hubContracts.initHub({
		registry: { start: async () => fakeChat, open: async () => fakeChat, find: () => fakeChat },
		wire() {},
		readCard: async () => ({ id: 'agent-resume-ok', kind: 'domain', maxActive: 1, tools: ['read'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: [] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
		isWriteTool: () => false,
		isApprovalPending: () => false,
		emit() {},
	});
	const result = await hubSpawn.spawnTask({ direct: true }, { goal: '测试正常结束仍催报', agent: 'agent-resume-ok' }, { sessionId: 'web-main', taskId: null, workspaceId: 'ws' });
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(listeners.length, 3);
	const resumes = () => prompts.filter((text) => text.includes('继续工作')).length;
	const nudges = () => prompts.filter((text) => text.includes('这个任务还没有收尾')).length;
	listeners[2]({ outcome: 'error' });
	await new Promise((resolve) => setTimeout(resolve, 30));
	let task = await hubStore.getTask(result.taskId);
	assert.equal(resumes(), 1, 'API 失败先自动续跑');
	assert.equal(task.nudgedAt, null);
	listeners[2]({ outcome: 'completed' });
	await new Promise((resolve) => setTimeout(resolve, 30));
	task = await hubStore.getTask(result.taskId);
	assert.ok(task.nudgedAt, '正常 completed 未 report 要记提醒');
	assert.equal(nudges(), 1, '正常 completed 未 report 要催一次 hub_report');
	assert.ok(prompts.some((text) => text.includes('hub_report')), '提醒要明确要求 hub_report');
	assert.equal(resumes(), 1, '正常 completed 不能再发继续工作');
});

/* ------------------- P0：隔离自证 / 串行队列 / 目标工作区 ------------------- */

/**
 * 每个 P0 用例开跑前清掉上一个用例留下的活任务：
 * 单卡恒 1（P0b）之后，前一个用例留着的 running 任务会让同卡的下一用例当场撞
 * `E_LIMIT_AGENT-BUSY`——那时测到的就不是串行 / 隔离语义了。
 */
async function freshP0Hub(options = {}) {
	for (const task of await hubStore.listTasks({ limit: 500 })) {
		if (hubStore.isTerminal(task.status)) continue;
		await hubSpawn.cancelTask(task.id, { sessionId: task.parent.sessionId }).catch(() => undefined);
	}
	return isolationHub(options);
}

function isolationHub(options = {}) {
	const chats = [];
	const state = { git: options.git ?? false, kind: options.kind ?? 'dir' };
	const cards = {
		'agent-p0rw': { id: 'agent-p0rw', kind: 'domain', domain: 'ci', maxActive: 2, tools: ['read', 'bash'] },
		'agent-p0ro': { id: 'agent-p0ro', kind: 'domain', domain: 'docs', maxActive: 2, tools: ['read'] },
		// 单卡恒 1（P0b）：要验「不同卡并行」「只读可以并发」必须有第二张卡，
		// 否则同卡第二个任务撞的是 E_LIMIT_AGENT-BUSY，而不是被测的串行 / 并发语义。
		'agent-p0rw2': { id: 'agent-p0rw2', kind: 'domain', domain: 'ci', maxActive: 2, tools: ['read', 'bash'] },
		'agent-p0ro2': { id: 'agent-p0ro2', kind: 'domain', domain: 'docs', maxActive: 2, tools: ['read'] },
	};
	const makeChat = (taskId) => {
		const sent = [];
		const listeners = [];
		const chat = {
			id: `hub:${taskId}`,
			sessionId: `s-${chats.length + 1}`,
			busy: false,
			worktreeId: state.git ? 'wt-1' : undefined,
			sent,
			listeners,
			async prompt(text, mode) {
				sent.push({ text, mode });
			},
			async abort() {},
			setHubLocked() {},
			on(event, fn) {
				if (event === 'settled') listeners.push(fn);
				return () => {};
			},
		};
		return chat;
	};
	const registry = {
		starts: [],
		async start(opts) {
			const chat = makeChat(opts.hub?.taskId ?? 'x');
			registry.starts.push({ opts, chat });
			chats.push(chat);
			return chat;
		},
		async open() {
			return chats.at(-1) ?? makeChat('x');
		},
		find(sessionId) {
			return chats.find((chat) => chat.sessionId === sessionId);
		},
	};
	hubContracts.initHub({
		registry,
		wire() {},
		readCard: async (id) => cards[id],
		listCards: async () => Object.values(cards),
		forkCard: async (input) => ({ id: `agent-${input.name}`, kind: 'domain', maxActive: 1, tools: ['read'] }),
		countAgents: async () => 2,
		workspaceInfo: (id) => {
			// 每个 P0 用例用自己的工作区，别让上一个用例跑着的任务把串行队列堵住。
			if (id && !id.startsWith('ws')) return undefined;
			return { id: id ?? 'ws', kind: state.kind, readonly: Boolean(options.readonly) };
		},
		isGitWorkspace: async () => state.git,
		isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
		isApprovalPending: () => false,
		emit() {},
	});
	return { registry, state };
}

await ok('P0 隔离自证：非 git 工作区如实报 shared，git 工作区报 worktree', async () => {
	const { registry, state } = await freshP0Hub({ git: false });
	const caller = { sessionId: 'web-p0', taskId: null, workspaceId: 'ws' };

	const shared = await hubSpawn.spawnTask({ direct: true }, { goal: '改代码', agent: 'agent-p0rw' }, caller);
	assert.equal(shared.queued, false);
	assert.equal(shared.isolation.mode, 'shared');
	assert.ok(shared.isolation.reason.includes('不是 git'), shared.isolation.reason);
	assert.equal(shared.worktreeId, null);
	assert.equal(registry.starts[0].opts.worktree, undefined, '非 git 不该传 worktree');
	assert.equal((await hubStore.getTask(shared.taskId)).isolation.mode, 'shared', '落盘也要带隔离实况');
	await hubSpawn.cancelTask(shared.taskId, { sessionId: caller.sessionId });

	// 用户中途把目录变成 git：实时判定要让下一次派活立刻拿到 worktree，不需要重启/刷新缓存。
	state.git = true;
	const isolated = await hubSpawn.spawnTask({ direct: true }, { goal: '改另一个文件', agent: 'agent-p0rw' }, caller);
	assert.equal(isolated.isolation.mode, 'worktree');
	assert.deepEqual(registry.starts.at(-1).opts.worktree, {}, 'git 工作区要给 worktree');
	await hubSpawn.cancelTask(isolated.taskId, { sessionId: caller.sessionId });
});

await ok('P0 非 git 工作区显式 worktree:true 不再静默 no-op', async () => {
	await freshP0Hub({ git: false });
	const caller = { sessionId: 'web-p0b', taskId: null, workspaceId: 'ws' };
	await rejectionCode(() => hubSpawn.spawnTask({ direct: true }, { goal: 'x', agent: 'agent-p0rw', worktree: true }, caller), 'E_NO_WORKTREE');
});

await ok('P0 串行队列：第二个写任务排队，前一个收尾后自动起，不报错', async () => {
	const { registry } = await freshP0Hub({ git: false });
	const caller = { sessionId: 'web-p0c', taskId: null, workspaceId: 'ws' };

	const first = await hubSpawn.spawnTask({ direct: true }, { goal: '第一个写任务', agent: 'agent-p0rw' }, caller);
	assert.equal(first.isolation.mode, 'shared');

	// 同卡第二个任务：单卡恒 1（P0b）→ 必须显式 queue:true 才会排队（默认是 E_LIMIT_AGENT-BUSY）。
	const second = await hubSpawn.spawnTask({ direct: true }, { goal: '第二个写任务', agent: 'agent-p0rw', queue: true }, caller);
	assert.equal(second.queued, true, '同工作区的第二个写任务要排队而不是报错');
	assert.equal(second.isolation.blockedBy, first.taskId);
	const queued = await hubStore.getTask(second.taskId);
	assert.equal(queued.status, 'queued');
	assert.equal(queued.sessionId, null, '排队任务还没起会话');
	const startsBefore = registry.starts.length;

	// 第一个收尾 → 队列自动提上来。
	await hubSpawn.reportTask(
		{ outcome: 'done', did: '改完', how: 'edit', pitfalls: [], tools: ['bash'] },
		{ sessionId: first.sessionId, taskId: first.taskId },
	);
	await new Promise((resolve) => setTimeout(resolve, 20));
	const promoted = await hubStore.getTask(second.taskId);
	assert.equal(promoted.status, 'running', '前一个收尾后，排队的要自动起');
	assert.ok(promoted.sessionId, '提上来的任务要有自己的会话');
	assert.equal(promoted.isolation.blockedBy, null);
	assert.equal(registry.starts.length, startsBefore + 1);
});

await ok('P0 队列兜底不影响读任务：只读岗位可以并发', async () => {
	await freshP0Hub({ git: false });
	const caller = { sessionId: 'web-p0d', taskId: null, workspaceId: 'ws' };
	const a = await hubSpawn.spawnTask({ direct: true }, { goal: '读一读', agent: 'agent-p0ro' }, caller);
	// 不同卡才能真并发（单卡恒 1）：同卡第二个任务会撞 E_LIMIT_AGENT-BUSY。
	const b = await hubSpawn.spawnTask({ direct: true }, { goal: '再读一读', agent: 'agent-p0ro2' }, caller);
	assert.equal(a.queued, false);
	assert.equal(b.queued, false, '只读任务不写盘，不该排队');
	assert.equal((await hubStore.getTask(b.taskId)).status, 'running');
	await hubSpawn.cancelTask(a.taskId, { sessionId: caller.sessionId });
	await hubSpawn.cancelTask(b.taskId, { sessionId: caller.sessionId });
});

await ok('P0 allowShared 绕过串行（显式授权才真并发）', async () => {
	await freshP0Hub({ git: false });
	const caller = { sessionId: 'web-p0e', taskId: null, workspaceId: 'ws' };
	const first = await hubSpawn.spawnTask({ direct: true }, { goal: '写 A', agent: 'agent-p0rw' }, caller);
	// allowShared 只绕工作区写锁，不绕单卡闸门：第二张写卡才测得到「真并发」。
	const forced = await hubSpawn.spawnTask({ direct: true }, { goal: '写 B', agent: 'agent-p0rw2', allowShared: true }, caller);
	assert.equal(forced.queued, false);
	assert.equal(forced.status, 'running');
	await hubSpawn.cancelTask(first.taskId, { sessionId: caller.sessionId });
	await hubSpawn.cancelTask(forced.taskId, { sessionId: caller.sessionId });
});

await ok('P0 目标工作区：未知 / 非 git / 只读都拒绝，git 才放行', async () => {
	const { state } = await freshP0Hub({ git: false });
	const caller = { sessionId: 'web-p0f', taskId: null, workspaceId: 'ws' };
	await rejectionCode(() => hubSpawn.spawnTask({ direct: true }, { goal: 'x', agent: 'agent-p0ro', workspaceId: 'nope' }, caller), 'E_WORKSPACE');
	await rejectionCode(() => hubSpawn.spawnTask({ direct: true }, { goal: 'x', agent: 'agent-p0ro', workspaceId: 'ws' }, caller), 'E_NO_WORKTREE');

	state.git = true;
	state.kind = 'git';
	const okTask = await hubSpawn.spawnTask({ direct: true }, { goal: 'x', agent: 'agent-p0ro', workspaceId: 'ws' }, caller);
	assert.equal(okTask.status, 'running');
	await hubSpawn.cancelTask(okTask.taskId, { sessionId: caller.sessionId });
});

await ok('P0 串行队列不会把同一个排队任务起两个会话', async () => {
	const { registry } = await freshP0Hub({ git: false });
	const caller = { sessionId: 'web-p0g', taskId: null, workspaceId: 'ws-race' };
	const first = await hubSpawn.spawnTask({ direct: true }, { goal: '写 A', agent: 'agent-p0rw' }, caller);
	const second = await hubSpawn.spawnTask({ direct: true }, { goal: '写 B', agent: 'agent-p0rw', queue: true }, caller);
	assert.equal(second.queued, true);
	const before = registry.starts.length;
	// 取消、ticker、显式补跑同时来推队列：只能起一个。
	await hubSpawn.cancelTask(first.taskId, { sessionId: caller.sessionId });
	const [, , ] = await Promise.all([
		hubSpawn.pumpSerialWorkspace('ws-race'),
		hubSpawn.pumpSerialWorkspace('ws-race'),
		hubSpawn.pumpSerialWorkspace('ws-race'),
	]);
	await new Promise((resolve) => setTimeout(resolve, 30));
	const promoted = await hubStore.getTask(second.taskId);
	assert.equal(promoted.status, 'running');
	assert.equal(registry.starts.length, before + 1, '三个并发 pump 只该起一个会话');
	await hubSpawn.cancelTask(second.taskId, { sessionId: caller.sessionId });
});

await ok('P0 取消与新派活并发：队列 FIFO，新任务不插队、不多起会话', async () => {
	const { registry } = await freshP0Hub({ git: false });
	const caller = { sessionId: 'web-p0h', taskId: null, workspaceId: 'ws-fifo' };
	const running = await hubSpawn.spawnTask({ direct: true }, { goal: '写 1', agent: 'agent-p0rw' }, caller);
	const queued = await hubSpawn.spawnTask({ direct: true }, { goal: '写 2', agent: 'agent-p0rw', queue: true }, caller);
	assert.equal(queued.queued, true);

	const before = registry.starts.length;
	// 同一瞬间：取消第一个（会推队列）+ 新派第三个（也可能抢到闸门）。
	const [, third] = await Promise.all([
		hubSpawn.cancelTask(running.taskId, { sessionId: caller.sessionId }),
		hubSpawn.spawnTask({ direct: true }, { goal: '写 3', agent: 'agent-p0rw', queue: true }, caller),
	]);
	await new Promise((resolve) => setTimeout(resolve, 120));

	assert.equal((await hubStore.getTask(queued.taskId)).status, 'running', '本来排队的要先起');
	assert.equal(third.queued, true, '后来的写任务要排在已有队列后面');
	// 队首换人后，排队任务的「在等谁」要跟着改，不能指向已取消的任务。
	assert.equal((await hubStore.getTask(third.taskId)).isolation.blockedBy, queued.taskId, '新任务不能插队');
	assert.equal(registry.starts.length, before + 1, '这一刻只该多起一个会话');
	await hubSpawn.cancelTask(queued.taskId, { sessionId: caller.sessionId });
	await hubSpawn.cancelTask(third.taskId, { sessionId: caller.sessionId });
});

await ok('旧任务文件没有 isolation：读出来有默认值，不当成 worktree', async () => {
	// 「旧任务」= 旧形状的记录（没有 isolation 字段），交给迁移核心翻成事件行：
	// 新代码只读 `.jsonl`，但**旧记录的事实**照样能表达（isolation 缺省由 fold 补 shared）。
	await writeTaskFixture(hubPaths.TASKS_DIR, {
		id: 't-legacy-0001',
		title: '老任务',
		goal: '老任务',
		status: 'done',
		agent: 'agent-ci',
		sessionId: 's-old',
		parent: { sessionId: 'web-main', taskId: null },
		depth: 1,
		workspaceId: 'ws',
		worktreeId: null,
		createdAt: 1,
	});
	await hubStore.loadTasks();
	const legacy = await hubStore.getTask('t-legacy-0001');
	assert.equal(legacy.isolation.mode, 'shared');
	assert.equal(legacy.isolation.write, false);
	assert.equal(hubSpawn.taskView(legacy).isolation.mode, 'shared', 'taskView 也要带出去，UI 不用猜');
});

/* ---------------- P15：intoWorktree（复用已有开发树）必须在工具参数里 ---------------- */

// 现场代价：指南教主脑用 intoWorktree 做冲突回退，但参数表里没声明这个字段 → SDK 按 schema
// 把参数丢掉，服务照旧新开一棵空树（现场多出一棵空的 wt_4aae5913）。
// 所以下面从「工具声明 + execute」整条路走，不直接调 spawnTask：只测 spawnTask 的话，
// 删掉 hub-tools.ts 里的透传仍然会全绿，等于没锁住这次的坑。
function reuseHub() {
	const starts = [];
	const makeChat = (options = {}) => ({
		id: `hub:${options.hub?.taskId ?? 'reuse'}`,
		sessionId: `s-reuse-${starts.length}`,
		// 真服务的 Session 会按 worktreeId 复用那棵树；夹具照抄：把进来的 id 原样回显。
		worktreeId: options.worktreeId,
		busy: false,
		async prompt() {},
		async abort() {},
		setHubLocked() {},
		on() {
			return () => {};
		},
	});
	const registry = {
		starts,
		async start(options) {
			starts.push(options);
			return makeChat(options);
		},
		async open(options) {
			return makeChat(options);
		},
		find() {
			return undefined;
		},
	};
	hubContracts.initHub({
		registry,
		wire() {},
		readCard: async () => ({ id: 'agent-wt', kind: 'domain', domain: 'general', maxActive: 2, tools: ['read', 'edit'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 2, tools: ['read', 'edit'] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
		isGitWorkspace: async () => true,
		isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
		isApprovalPending: () => false,
		emit() {},
	});
	return { registry };
}

// 沙箱注册表里放一条「已存在」的树：目录真建出来，initWorktrees 的对账才不会判成 removed。
const REUSE_WT = 'wt_checkreuse01';
const reuseDir = join(sandbox, 'worktrees', 'ws', REUSE_WT);
mkdirSync(reuseDir, { recursive: true });
writeFileSync(
	join(sandbox, 'worktrees.json'),
	JSON.stringify({
		version: 1,
		worktrees: [
			{
				id: REUSE_WT,
				workspaceId: 'ws',
				path: reuseDir,
				branch: `pi/ws/${REUSE_WT}`,
				baseRef: 'HEAD',
				baseCommit: '0'.repeat(40),
				state: 'ready',
				createdAt: new Date().toISOString(),
			},
		],
	}),
);
const hubWorktrees = await import(join(root, 'server/worktrees.ts'));
await hubWorktrees.initWorktrees();
const hubTools = await import(join(root, 'server/hub-tools.ts'));
const spawnTool = hubTools
	.createHubTools({ sessionId: 'web-p15', cardKind: 'orchestrator', workspaceId: 'ws', agentId: 'main', domain: 'general' })
	.find((tool) => tool.name === 'hub_spawn');
// P0b 起 hub_spawn 必须显式给归属（运行期不再自动建计划）：这些用例先排一个 git 计划。
const hubPlans = await import(join(root, 'server/hub/plan-store.ts'));
const p15Plan = await hubPlans.createPlan({ parentSessionId: 'web-p15', goal: 'P15 worktree 复用', delivery: 'git' });

await ok('P15 参数表声明 intoWorktree（指南教的动作必须能传进来）', async () => {
	const param = spawnTool?.parameters?.properties?.intoWorktree;
	assert.ok(param, 'hub_spawn.parameters 必须声明 intoWorktree，否则 SDK 按 schema 把字段丢掉');
	assert.equal(param.type, 'string', JSON.stringify(param));
	assert.ok(!(spawnTool.parameters.required ?? []).includes('intoWorktree'), '必须可选：不给就开新树');
	// P15 的教训：指南里教的每一个动作都必须在参数表里有声明，否则 SDK 按 schema 把字段丢掉。
	const queueParam = spawnTool?.parameters?.properties?.queue;
	assert.ok(queueParam, 'hub_spawn.parameters 必须声明 queue（卡忙排队的显式开关）');
	assert.equal(queueParam.type, 'boolean', JSON.stringify(queueParam));
	const description = String(param.description ?? '').toLowerCase();
	for (const word of ['reuse', 'develop', 'worktree', 'conflict']) {
		assert.ok(description.includes(word), `描述要写清用途与限制，缺「${word}」：${description}`);
	}
});

await ok('P15 intoWorktree：复用原树，不新建 worktree，任务挂同一棵树', async () => {
	const { registry } = reuseHub();
	const before = hubWorktrees.listWorktrees().length;
	const result = await spawnTool.execute('p15-reuse', {
		goal: '在原开发树里合 base、解冲突、跑测试并 commit',
		agent: 'agent-wt',
		delivery: 'git',
		stage: 'develop',
		intoWorktree: REUSE_WT,
		planId: p15Plan.id,
		stepId: 'develop',
	});
	const out = result.content[0].text;
	const taskId = /已派活：(t-[a-z0-9-]+)/.exec(out)?.[1];
	assert.ok(taskId, `派活结果里要有 taskId：${out}`);
	const task = await hubStore.getTask(taskId);
	assert.equal(task.worktreeId, REUSE_WT, '任务要挂在传入的那棵树上');
	assert.equal(task.isolation.mode, 'worktree');
	assert.match(task.isolation.reason, new RegExp(`复用 worktree ${REUSE_WT}`), task.isolation.reason);
	assert.equal(hubWorktrees.listWorktrees().length, before, '不能新建 worktree');
	assert.equal(registry.starts.at(-1)?.worktree, undefined, '不能同时要求新建');
	assert.equal(registry.starts.at(-1)?.worktreeId, REUSE_WT, '起会话时要传复用 id');
	await hubSpawn.cancelTask(taskId, { sessionId: 'web-p15' });
});

await ok('P15 不存在的 intoWorktree → E_WORKTREE', async () => {
	reuseHub();
	await rejectionCode(
		() =>
			spawnTool.execute('p15-missing', {
				goal: 'x',
				agent: 'agent-wt',
				delivery: 'git',
				stage: 'develop',
				intoWorktree: 'wt_doesnotexist',
				planId: p15Plan.id,
				stepId: 'develop',
			}),
		'E_WORKTREE',
	);
});

await ok('P15 stage:merge + intoWorktree → E_WORKFLOW', async () => {
	reuseHub();
	await rejectionCode(
		() =>
			spawnTool.execute('p15-merge', {
				goal: 'x',
				agent: 'agent-wt',
				delivery: 'git',
				stage: 'merge',
				intoWorktree: REUSE_WT,
				planId: p15Plan.id,
				stepId: 'merge',
			}),
		'E_WORKFLOW',
	);
});

/* ------------------------------ P2：决策 ------------------------------ */

function decisionHub() {
	const chats = new Map();
	const makeChat = (sessionId) => {
		const chat = {
			id: `chat:${sessionId}`,
			sessionId,
			busy: false,
			delivered: [],
			gate: null,
			wakes: [],
			async prompt(text, mode) {
				chat.delivered.push({ text, mode });
			},
			async abort() {},
			setHubLocked() {},
			setAwaitingDecision(value) {
				chat.gate = value;
			},
			async deliver(text) {
				chat.delivered.push({ text, mode: 'deliver' });
			},
			async wake(options) {
				chat.wakes.push(options ?? {});
			},
		};
		chats.set(sessionId, chat);
		return chat;
	};
	hubContracts.initHub({
		registry: {
			async start() {
				throw new Error('not used');
			},
			async open() {
				throw new Error('not used');
			},
			find(sessionId) {
				return chats.get(sessionId);
			},
		},
		wire() {},
		readCard: async () => undefined,
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: [] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
		isGitWorkspace: async () => true,
		isWriteTool: () => false,
		isApprovalPending: () => false,
		emit() {},
	});
	return { chats, makeChat };
}

async function runningTask(parentSessionId = 's-lead') {
	const task = await hubStore.createTask({
		goal: '需要授权的活',
		agent: 'agent-ci',
		parent: { sessionId: parentSessionId, agent: 'main' },
	});
	await hubStore.transition(task.id, 'running', { sessionId: 's-worker' });
	return hubStore.getTask(task.id);
}

await ok('P2 ask：任务转 waiting、闸门关闭、派活者收到 ask 消息并被立刻叫醒', async () => {
	const { makeChat } = decisionHub();
	const worker = makeChat('s-worker');
	const lead = makeChat('s-lead');
	const task = await runningTask();
	const result = await hubFlow.askDecisions(
		{ questions: [{ question: '用 main 还是 dev？', options: [{ id: 'main', label: 'main' }, { id: 'dev', label: 'dev' }] }] },
		{ sessionId: 's-worker', taskId: task.id },
	);
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'waiting');
	assert.equal(after.waitingOn.kind, 'decision', '零号原则：要说得出在等什么');
	assert.equal(after.waitingOn.owner, 'main');
	assert.equal(worker.gate, true, 'hub_ask 之后本轮闸门要关');
	assert.ok(lead.wakes.length >= 1, '派活者要被叫醒');
	assert.equal(lead.wakes[0].urgent, true, '交棒不受前导节流');
	const inbox = await hubInbox.peekInbox('s-lead', 10);
	assert.equal(inbox.at(-1).kind, 'ask');
	assert.ok(inbox.at(-1).text.includes(result.batchId) === false, '文案不塞整个 batchId');
	assert.ok(inbox.at(-1).text.includes('用 main 还是 dev？'), inbox.at(-1).text);
});

await ok('P2 answer：一批落定后投递回 origin，只 resume 一次', async () => {
	const { makeChat } = decisionHub();
	const worker = makeChat('s-worker');
	makeChat('s-lead');
	const task = await runningTask();
	const asked = await hubFlow.askDecisions({ questions: [{ question: '走哪条？' }] }, { sessionId: 's-worker', taskId: task.id });
	await hubFlow.answerDecisions({ ids: asked.ids, text: '走 main，别动别的项目' }, { sessionId: 's-lead', kind: 'agent' });
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'running');
	assert.equal(after.waitingOn, null);
	assert.equal(worker.gate, false, '答案到了要把闸门打开');
	const delivered = worker.delivered.at(-1);
	assert.ok(delivered.text.startsWith('<decision>') && delivered.text.includes('不是新任务'), delivered.text);
	assert.ok(delivered.text.includes('别动别的项目'), 'text 必须原样回传');
	await rejectionCode(
		() => hubFlow.answerDecisions({ ids: asked.ids, text: '再改一次' }, { sessionId: 's-lead', kind: 'agent' }),
		'E_DECISION_STATE',
	);
});

await ok('P2 ACL：不是 to 指向的会话不能答，agent 不能替用户答', async () => {
	decisionHub();
	const task = await runningTask();
	const asked = await hubFlow.askDecisions({ questions: [{ question: 'q' }] }, { sessionId: 's-worker', taskId: task.id });
	await rejectionCode(
		() => hubFlow.answerDecisions({ ids: asked.ids, text: '越权' }, { sessionId: 's-other', kind: 'agent' }),
		'E_FORBIDDEN',
	);
	const toUser = await hubFlow.askDecisions(
		{ to: 'user', questions: [{ question: '问用户' }] },
		{ sessionId: 'web-main', taskId: null },
	);
	await rejectionCode(
		() => hubFlow.answerDecisions({ ids: toUser.ids, text: '代理答' }, { sessionId: 's-lead', kind: 'agent' }),
		'E_FORBIDDEN',
	);
});

await ok('P2 defer：显式不决定，批次仍能落定并 resume', async () => {
	const { makeChat } = decisionHub();
	const worker = makeChat('s-worker');
	makeChat('s-lead');
	const task = await runningTask();
	const asked = await hubFlow.askDecisions({ questions: [{ question: '要不要动生产库？' }] }, { sessionId: 's-worker', taskId: task.id });
	await hubFlow.answerDecisions({ ids: asked.ids, defer: true }, { sessionId: 's-lead', kind: 'agent' });
	assert.equal((await hubStore.getTask(task.id)).status, 'running', 'defer 也把球交回去');
	assert.ok(worker.delivered.at(-1).text.includes('暂不决定'), worker.delivered.at(-1).text);
});

await ok('P2 forward：主脑没有派活者时直接上浮给用户，path 留痕', async () => {
	const { makeChat } = decisionHub();
	const worker = makeChat('s-worker');
	makeChat('s-lead');
	const task = await runningTask();
	const asked = await hubFlow.askDecisions({ questions: [{ question: '要合并吗？' }] }, { sessionId: 's-worker', taskId: task.id });
	// 派活者（main）没有 task，也没有父会话 → 上浮给用户
	const forwarded = await hubFlow.forwardDecisions(
		{ ids: asked.ids, note: '这条得你拍板' },
		{ sessionId: 's-lead', taskId: null, agent: 'main' },
	);
	assert.equal(forwarded.to, 'user');
	// 用户从非模型通道回答
	await hubFlow.answerDecisions({ ids: asked.ids, optionIds: [], text: '合并，但先跑测试' }, { sessionId: 'web', kind: 'user' });
	assert.equal((await hubStore.getTask(task.id)).status, 'running');
	assert.ok(worker.delivered.at(-1).text.includes('合并，但先跑测试'));
});

await ok('P2 过期：有默认值自动答并 resume；没默认标 stale 但不 resume', async () => {
	const { makeChat } = decisionHub();
	const worker = makeChat('s-worker');
	makeChat('s-lead');
	const withDefault = await runningTask();
	const asked = await hubFlow.askDecisions(
		{
			questions: [{ question: '超时用哪个？', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], defaultOptionId: 'b' }],
			expiresAt: Date.now() + 50,
		},
		{ sessionId: 's-worker', taskId: withDefault.id },
	);
	await new Promise((resolve) => setTimeout(resolve, 80));
	const expiredIds = await hubFlow.expireDecisions(Date.now() + 200);
	assert.ok(expiredIds.includes(asked.ids[0]));
	assert.equal((await hubStore.getTask(withDefault.id)).status, 'running', '有默认值就自动答并继续');
	assert.ok(worker.delivered.at(-1).text.includes('自动回答'), worker.delivered.at(-1).text);

	const noDefault = await hubStore.createTask({ goal: '另一件事', agent: 'agent-ci', parent: { sessionId: 's-lead', agent: 'main' } });
	await hubStore.transition(noDefault.id, 'running', { sessionId: 's-worker-2' });
	const askedNoDefault = await hubFlow.askDecisions(
		{ questions: [{ question: '没人答怎么办' }], expiresAt: Date.now() + 50 },
		{ sessionId: 's-worker-2', taskId: noDefault.id },
	);
	await new Promise((resolve) => setTimeout(resolve, 80));
	await hubFlow.expireDecisions(Date.now() + 200);
	assert.equal((await hubStore.getTask(noDefault.id)).status, 'waiting', '沉默不等于同意：没有默认值就继续等');
	const stale = (await hubFlow.listDecisionViews({ status: 'stale' })).map((item) => item.id);
	assert.ok(stale.includes(askedNoDefault.ids[0]), '要标 stale 让人看见');
});

await ok('P2 主脑直接问用户：用户答完开它新一轮（不依赖任务）', async () => {
	const { makeChat } = decisionHub();
	const main = makeChat('s-main');
	const asked = await hubFlow.askDecisions(
		{ to: 'user', questions: [{ question: '这个目录要不要纳入 git？', options: [{ id: 'yes', label: '要' }, { id: 'no', label: '不要' }] }] },
		{ sessionId: 's-main', taskId: null },
	);
	assert.equal(asked.to, 'user');
	await hubFlow.answerDecisions({ ids: asked.ids, optionIds: ['yes'] }, { sessionId: 'web', kind: 'user' });
	const delivered = main.delivered.at(-1);
	assert.ok(delivered, '主脑要收到答复');
	assert.ok(delivered.text.includes('<decision>') && delivered.text.includes('要'), delivered.text);
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `\n${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
