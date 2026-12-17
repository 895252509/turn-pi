#!/usr/bin/env node
/**
 * 回归检查：归档保护（会话不能一边被归档、一边还能自己动起来）。
 *
 *   node scripts/check-session-archive-guard.mjs
 *
 * 用户口径：「禁止归档，不仅仅是正在运行的禁止归档，也有可能恰好卡在运行完、但是有 steer
 * 的时候」；「如果已暂停不是终态、可以恢复，那就需要拦截」。所以拦的是**三种同一个理由**的情形
 * —— 归档之后它仍会自行动作：
 *
 *   ① 正在运行：`chat.busy`；
 *   ② 不在运行但有插话：`chat.queue()` 的 steering / followUp 非空（这一轮一结束就送进去）；
 *   ③ 有会自行续跑 / 还没落地的任务：running / waiting（等决策，答了就续跑）/ paused（可恢复）
 *      / reported（已交卷待验收）。
 *
 * **只拦，不给一键出路**（用户 2026-12 的决定）：409 body 里没有 `hint`，前端也不渲染
 * 「取消任务 / 验收后归档」按钮（按钮置灰、文案就是服务端的 `error`）。本脚本把这条决定钉死：
 * 任务档各状态**一律不带 `hint`**、HTTP 409 body **不含 `hint`**、前端源码里**不再出现**
 * `runArchiveOutlet` / `hint.action` / `session-outlet` 这类出路驱动。
 * 两种会话归属不同：班次会话（有 taskId）的文案要点名任务 id + 「中枢 / 主脑」，
 * 手动会话（与 busy / 队列两档）只说原因，不得出现中枢 / 主脑 / 任务 id（⑤c 反向对照）。
 *
 * 断言分三层，缺一层就会「假绿」：
 *   A. 判定纯函数 `server/chat/archive-guard.ts` 的 `archiveBlock`（各状态用例 + 无 hint + 顺序）；
 *   B. HTTP 分支 `applySessionArchive`：命中 409 且 `save` **一次都不调**（先判后写，
 *      不允许「写完再回滚」），放行才 200 且真的写出 marker；
 *   C. 真起一个隔离实例（非 44100 端口、临时 runtime/session/hub），用盘上的
 *      paused / waiting / reported / done / cancelled / failed / 无任务 夹具走真实 HTTP：
 *      禁止的**不返回 200**且 archive 目录里**没有** marker；对照组 200 且真有 marker。
 *
 * 改前是「无条件 200 + 无条件写 marker」，A/B/C 全红（`archiveBlock` 不存在，红在断言上）；
 * 收紧成「只拦」时，上面三条反向断言在带 `hint` 的旧代码上红。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';
import { writeTaskFixture } from './lib/task-fixture.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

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

/** 模块缺失也要落成断言失败（不是脚本崩溃）：红要说明缺的是哪个入口。 */
async function tryImport(path) {
	try {
		return await import(path);
	} catch (error) {
		return { __error: error instanceof Error ? error.message : String(error) };
	}
}

const guard = await tryImport(join(root, 'server/chat/archive-guard.ts'));
const webStatus = await tryImport(join(root, 'web/src/lib/hub-status.ts'));

/** 子进程起隔离实例用的临时目录（最后统一删）。 */
const dir = mkdtempSync(join(tmpdir(), 'turnpi-archive-guard-'));
const SESSIONS = join(dir, 'sessions');
const HUB = join(dir, 'hub');
const ARCHIVE = join(SESSIONS, '.archive');
mkdirSync(SESSIONS, { recursive: true });
mkdirSync(join(HUB, 'tasks'), { recursive: true });

const read = (relative) => readFileSync(join(root, relative), 'utf8');
const chinese = /[\u4e00-\u9fa5]/;

/* ------------------------------ A. 判定纯函数 ------------------------------ */

/**
 * 夹具：一句话摆出「某个情形」的 fold 投影。
 *
 * P1 起归档保护读的是**公开状态 + `waitingFor` + 内部标记**（exec / debt 投影已删）：
 * 这张小表让用例能摆出现场（键名沿用旧情形词，值是新投影），判定本身在
 * `archiveBlockingTask`（生产代码）里。
 */
const PROJ = {
	running: { status: 'running', waitingFor: null },
	paused: { status: 'waiting', waitingFor: { by: 'main', action: 'send', reason: '暂停' } },
	waiting: { status: 'waiting', waitingFor: { by: 'main', action: 'answer', ref: 'batch-1' } },
	reported: { status: 'reported', waitingFor: null },
	interrupted: { status: 'waiting', waitingFor: { by: 'system', action: 'resume' }, interrupted: true },
	blocked: { status: 'waiting', waitingFor: { by: 'user', action: 'decide' } },
	exhausted: { status: 'waiting', waitingFor: { by: 'main', action: 'decide', reason: 'legacy-exhausted' } },
	queued: { status: 'queued', waitingFor: null },
	done: { status: 'done', waitingFor: null },
	failed: { status: 'failed', waitingFor: null },
	cancelled: { status: 'cancelled', waitingFor: null },
};
const taskOf = (id, status) => ({ id, ...PROJ[status] });

await ok('① 判定入口存在（archiveBlock / applySessionArchive / archiveBlockingTask）', () => {
	assert.equal(typeof guard.archiveBlock, 'function', `缺少 server/chat/archive-guard.ts 的 archiveBlock：${guard.__error ?? ''}`);
	assert.equal(typeof guard.applySessionArchive, 'function', '缺少 applySessionArchive（HTTP 分支的唯一实现）');
	// 判定入口按 fold 的投影分类，**没有状态清单**：旧常量（ARCHIVE_BLOCKING_TASK_STATUSES）已删。
	assert.equal('ARCHIVE_BLOCKING_TASK_STATUSES' in guard, false, '不再维护状态清单：判定问 status + waitingFor');
	assert.equal(typeof guard.archiveBlockingTask, 'function', '缺少 archiveBlockingTask（命中哪一类的唯一入口）');
	assert.deepEqual(
		['running', 'paused', 'waiting', 'reported'].map((status) => guard.archiveBlockingTask(taskOf('t-a', status))),
		['running', 'frozen', 'answer', 'accept'],
		'四类命中：在跑 / 冻结 / 欠答案 / 欠验收',
	);
});

await ok('② busy=true → reason=busy（优先级最高）', () => {
	const block = guard.archiveBlock({ busy: true, queue: { steering: ['x'], followUp: ['y'] }, task: taskOf('t-a', 'paused') });
	assert.ok(block, 'busy 必须命中');
	assert.equal(block.reason, 'busy', '同时命中队列 / 任务时先报 busy');
	assert.match(block.error, chinese, 'error 要是用户可读中文');
	assert.match(block.error, /运行/, `error 要说明「在运行」：${block.error}`);
});

await ok('③ busy=false 但 queue.followUp 非空 → reason=queued，并带队列条数', () => {
	const block = guard.archiveBlock({ busy: false, queue: { steering: [], followUp: ['续上'] }, task: null });
	assert.ok(block, '队列非空必须命中');
	assert.equal(block.reason, 'queued');
	assert.deepEqual(block.queue, { steering: 0, followUp: 1 }, 'body 里的条数要如实（插话 0 / 续聊 1）');
	assert.match(block.error, /1 条/, `error 要写清几条：${block.error}`);
	const both = guard.archiveBlock({ queue: { steering: ['a'], followUp: ['b'] } });
	assert.ok(both);
	assert.equal(both.reason, 'queued');
	assert.deepEqual(both.queue, { steering: 1, followUp: 1 });
});

await ok('④ 队列空但任务等答案 → reason=task（id + 状态 + waitingFor 都要给）', () => {
	const block = guard.archiveBlock({
		busy: false,
		queue: { steering: [], followUp: [] },
		task: taskOf('t-wait-1', 'waiting'),
	});
	assert.ok(block, 'waiting 任务必须命中');
	assert.equal(block.reason, 'task');
	// P1：body 给的是公开状态 + waitingFor（exec / debt 投影已删）。
	assert.equal(block.task.id, 't-wait-1');
	assert.equal(block.task.status, 'waiting');
	assert.equal(block.task.waitingFor.action, 'answer', 'body 要说得出在等什么');
	assert.equal(block.task.waitingFor.by, 'main');
	assert.match(block.error, /等决策/, `error 要说明任务在等什么：${block.error}`);
});

await ok('⑤ 队列空但任务在跑 / 冻结 / 等验收 → reason=task；真终态与「等人答」的不拦', () => {
	for (const status of ['paused', 'running', 'reported']) {
		const block = guard.archiveBlock({ task: taskOf(`t-${status}`, status) });
		assert.ok(block, `${status} 任务必须命中`);
		assert.equal(block.reason, 'task');
		assert.equal(block.task.id, `t-${status}`);
	}
// 真终态（done / cancelled / failed）与「停下来等人、不答就不动」的不拦。
	// P1：'closing' 不再是情形（收尾中的任务公开是 running，走「在跑」那档照拦）。
	for (const status of ['done', 'cancelled', 'failed', 'blocked', 'exhausted', 'queued', 'interrupted']) {
		assert.equal(guard.archiveBlock({ task: taskOf('t-x', status) }), null, `${status} 不该拦`);
	}
});

await ok('⑤b 只有拦截，没有出路：任务档一律不带 hint（用户决定：拦住就拦住了）', () => {
	for (const status of ['running', 'waiting', 'paused', 'reported']) {
		const block = guard.archiveBlock({ task: taskOf(`t-${status}-9`, status) });
		assert.ok(block, `${status} 必须拦`);
		assert.equal('hint' in block, false, `${status} 的 409 body 不许带可执行出路（hint）`);
		assert.equal(block.hint, undefined, `${status} 不许下发取消 / 验收按钮`);
	}
});

await ok('⑤c 归属不同：有 task 的 409 说「中枢 / 主脑 + 任务 id」；busy / 队列不说', () => {
	for (const status of ['running', 'waiting', 'paused', 'reported']) {
		const id = `t-owner-${status}`;
		const block = guard.archiveBlock({ task: taskOf(id, status) });
		assert.ok(block, `${status} 必须拦`);
		assert.ok(block.error.includes(id), `${status} 的文案要点名是哪个任务：${block.error}`);
		assert.match(block.error, /中枢/, `班次会话要说状态由中枢的任务状态决定：${block.error}`);
		assert.match(block.error, /主脑/, `班次会话要说处理责任在主脑：${block.error}`);
	}
	const manual = [
		{ busy: true },
		{ busy: true, task: taskOf('t-busy-0', 'running') },
		{ queue: { steering: ['a'], followUp: ['b'] } },
		{ queue: { steering: ['a'], followUp: [] }, task: taskOf('t-queue-0', 'paused') },
	];
	for (const input of manual) {
		const block = guard.archiveBlock(input);
		assert.ok(block, `${JSON.stringify(input)} 必须拦`);
		assert.doesNotMatch(block.error, /中枢|主脑/, `这一档不说归属、只说原因：${block.error}`);
		assert.doesNotMatch(block.error, /t-[a-z0-9]/, `这一档不提任务 id：${block.error}`);
	}
});

await ok('⑥ 对照：不忙、队列空、无任务/done → 不拦', () => {
	assert.equal(guard.archiveBlock({ busy: false, queue: { steering: [], followUp: [] }, task: null }), null);
	assert.equal(guard.archiveBlock({}), null);
	assert.equal(guard.archiveBlock({ task: taskOf('t-done', 'done') }), null);
});

/* --------------------------- B. HTTP 分支（先判后写） --------------------------- */

/** 记录调用的假写盘入口：命中时它必须一次都不被调用（= marker 根本不会落盘）。 */
function spySave(result = { sessionId: 's', sessionPath: '/tmp/s.jsonl', archived: true }) {
	const calls = [];
	const fn = async (sessionId, archived) => {
		calls.push({ sessionId, archived });
		return result;
	};
	fn.calls = calls;
	return fn;
}

await ok('⑦ 命中 409：不是 200，且 save 一次都没调（先判后写）；body 不含 hint', async () => {
	const cases = [
		{ name: 'busy', input: { busy: true, queue: { steering: [], followUp: [] }, task: null }, reason: 'busy' },
		{ name: 'queued', input: { busy: false, queue: { steering: [], followUp: ['x'] }, task: null }, reason: 'queued' },
		{ name: 'waiting', input: { busy: false, queue: { steering: [], followUp: [] }, task: taskOf('t-w', 'waiting') }, reason: 'task' },
		{ name: 'paused', input: { busy: false, queue: { steering: [], followUp: [] }, task: taskOf('t-p', 'paused') }, reason: 'task' },
		{ name: 'reported', input: { busy: false, queue: { steering: [], followUp: [] }, task: taskOf('t-r', 'reported') }, reason: 'task' },
	];
	for (const item of cases) {
		const save = spySave();
		const out = await guard.applySessionArchive({ sessionId: 'sess-1', archived: true, save, ...item.input });
		assert.equal(out.status, 409, `${item.name} 必须 409，不能是 ${out.status}`);
		assert.equal(out.body.reason, item.reason, `${item.name} 的 reason`);
		assert.equal(typeof out.body.error, 'string');
		assert.match(out.body.error, chinese);
		// 用户决定：只拦，不给一键出路 —— 409 body 里没有 hint。
		assert.equal('hint' in out.body, false, `${item.name} 的 409 body 不许带 hint`);
		assert.equal(save.calls.length, 0, `${item.name} 命中时不许调用写盘（marker 一次都不写）`);
	}
});

await ok('⑧ 放行 200：save 被调用一次，body 仍是原来的 ok + 归档信息', async () => {
	const save = spySave();
	const out = await guard.applySessionArchive({
		sessionId: 'sess-free',
		archived: true,
		busy: false,
		queue: { steering: [], followUp: [] },
		task: taskOf('t-done', 'done'),
		save,
	});
	assert.equal(out.status, 200);
	assert.equal(out.body.ok, true);
	assert.deepEqual(save.calls, [{ sessionId: 'sess-free', archived: true }]);
});

await ok('⑨ 恢复归档（archived=false）不受保护限制：busy 也放行', async () => {
	const save = spySave();
	const out = await guard.applySessionArchive({ sessionId: 'sess-busy', archived: false, busy: true, queue: { steering: ['x'], followUp: [] }, save });
	assert.equal(out.status, 200, '恢复只是解除 UI 元数据，不该被拦');
	assert.equal(save.calls.length, 1);
});

/* ------------------------------ 前端：不能静默失败 ------------------------------ */

await ok('⑩ 前端本地半边：busy / running / waiting / paused / reported 置灰并给说明，终态不拦', () => {
	assert.equal(typeof webStatus.archiveBlockedHint, 'function', `缺少 web/src/lib/hub-status.ts 的 archiveBlockedHint：${webStatus.__error ?? ''}`);
	const inputs = [
		{ busy: true },
		...['running', 'waiting', 'paused', 'reported'].map((status) => ({
			busy: false,
			task: taskOf(`t-${status}`, status),
		})),
	];
	for (const input of inputs) {
		const hint = webStatus.archiveBlockedHint(input);
		assert.ok(hint, `${JSON.stringify(input)} 要有禁用说明`);
		assert.match(hint, chinese, '禁用说明要是中文');
	}
	for (const status of ['done', 'cancelled', 'failed', 'blocked', 'exhausted', 'queued', 'interrupted']) {
		assert.equal(webStatus.archiveBlockedHint({ busy: false, task: taskOf('t-x', status) }), null, `${status} 不该置灰`);
	}
	assert.equal(webStatus.archiveBlockedHint({}), null);
	// 与服务端同一口径：**没有状态清单**，四类命中由同一份投影推出（两边都问 status + waitingFor）。
	assert.equal('ARCHIVE_BLOCKING_TASK_STATUSES' in webStatus, false, '前端也不许再维护状态清单');
	for (const status of ['running', 'waiting', 'paused', 'reported']) {
		const task = taskOf(`t-${status}`, status);
		assert.ok(guard.archiveBlockingTask(task), `服务端要拦 ${status}`);
		assert.ok(webStatus.archiveBlockingTask(task), `前端要拦 ${status}`);
	}
});

await ok('⑪ 前端只显示原因：源码里不再有出路驱动（runArchiveOutlet / hint.action / session-outlet）', () => {
	const list = read('web/src/components/SessionList.tsx');
	assert.match(list, /archiveBlockedHint\(\{/, '会话列表要按归档保护置灰（本地兜底还在用）');
	assert.match(list, /disabled=\{pending !== null \|\| Boolean\(blockedHint\)\}/, '置灰要真的进 disabled');
	assert.match(list, /title=\{actionLabel\}/, '置灰时要有 title 说明（不能静默）');
	const builtins = read('web/src/lib/commands/builtins.ts');
	assert.match(builtins, /archiveBlockedHint\(currentSession\(state\)\)/, '/archive 命令也要先判');
	const store = read('web/src/lib/store.ts');
	assert.match(
		store,
		/get\(\)\.showToast\(`\$\{archived \? '归档' : '恢复'\}失败：\$\{\(error as Error\)\.message\}`\)/,
		'被拦时把服务端的 error 原样弹成 toast（不能静默）',
	);
	// 反向断言：这条决定（不要一键出路）必须由源码文本钉死；改回按钮就红。
	const sources = [
		['web/src/components/SessionList.tsx', list],
		['web/src/lib/store.ts', store],
		['web/src/lib/types.ts', read('web/src/lib/types.ts')],
		['web/src/lib/hub-status.ts', read('web/src/lib/hub-status.ts')],
		['web/src/lib/api.ts', read('web/src/lib/api.ts')],
	];
	for (const [name, source] of sources) {
		assert.doesNotMatch(source, /runArchiveOutlet/, `${name} 不许再有「先动作再重试归档」的出入口`);
		assert.doesNotMatch(source, /hint\.action/, `${name} 不许再按 hint.action 执行动作`);
	}
	assert.doesNotMatch(list, /session-outlet/, '会话列表不许再渲染出路按钮');
	assert.doesNotMatch(list, /\/api\/hub\/(cancel|accept)'/, '会话列表不许自己调任务动作接口');
	assert.doesNotMatch(read('web/src/lib/types.ts'), /ArchiveHintInfo/, '前端类型里不许再有 ArchiveHintInfo');
});

/* ------------------------- C. 真实例：禁止时不落盘 ------------------------- */

/** 找一个空闲端口（**绝不是 44100**：那是生产端口）。 */
async function freePort() {
	for (;;) {
		const port = await new Promise((resolvePort, reject) => {
			const srv = createServer();
			srv.once('error', reject);
			srv.listen(0, '127.0.0.1', () => {
				const { port: got } = srv.address();
				srv.close(() => resolvePort(got));
			});
		});
		if (port !== 44100) return port;
	}
}

/** 盘上的最小会话文件：`getSessionSnapshot` 只认 header 的 id/cwd。 */
function writeSession(sessionId) {
	const name = `2024-01-01T00-00-00_${sessionId}.jsonl`;
	writeFileSync(
		join(SESSIONS, name),
		`${JSON.stringify({ type: 'session', id: sessionId, timestamp: '2024-01-01T00:00:00.000Z', cwd: join(dir, 'ws') })}\n`,
		'utf8',
	);
	return sessionId;
}

/** 盘上的最小任务文件：`normalizeTask` 只要求 id/status/sessionId/parent.sessionId。 */
async function writeTask(taskId, status, sessionId, extra = {}) {
	// 夹具 = 一条事件日志（新布局）：服务端读它 fold 出公开状态 + waitingFor，归档保护只读这些。
	await writeTaskFixture(join(HUB, 'tasks'), {
		id: taskId,
		status,
		...extra,
		goal: '归档保护夹具',
		sessionId,
		parent: { sessionId: 'web-fixture' },
		createdAt: Date.now(),
	});
}

const marker = (sessionId) => join(ARCHIVE, `${encodeURIComponent(sessionId)}.json`);
const archivedOnDisk = () => {
	try {
		return readdirSync(ARCHIVE);
	} catch {
		return [];
	}
};

const fixture = {
	paused: writeSession('bbbbbbbb-1111-2222-3333-000000000001'),
	waiting: writeSession('bbbbbbbb-1111-2222-3333-000000000002'),
	done: writeSession('bbbbbbbb-1111-2222-3333-000000000003'),
	free: writeSession('bbbbbbbb-1111-2222-3333-000000000004'),
	reported: writeSession('bbbbbbbb-1111-2222-3333-000000000005'),
	cancelled: writeSession('bbbbbbbb-1111-2222-3333-000000000006'),
	failed: writeSession('bbbbbbbb-1111-2222-3333-000000000007'),
};
await writeTask('t-fixture-paused', 'waiting', fixture.paused);
await writeTask('t-fixture-waiting', 'waiting', fixture.waiting, { waitingFor: { by: 'main', action: 'answer', ref: 'batch-fixture' } });
await writeTask('t-fixture-done', 'done', fixture.done);
await writeTask('t-fixture-reported', 'reported', fixture.reported);
await writeTask('t-fixture-cancelled', 'cancelled', fixture.cancelled);
await writeTask('t-fixture-failed', 'failed', fixture.failed);

let child;
let port;

/** 起隔离实例：临时 runtime/session/hub + 临时访问令牌；只按自己的 pid 收。 */
async function startServer() {
	port = await freePort();
	const env = {
		...process.env,
		PORT: String(port),
		HOST: '127.0.0.1',
		PI_ACCESS_TOKEN: 'archive-guard-test-token',
		PI_RUNTIME_DIR: join(dir, 'runtime'),
		PI_HUB_DIR: HUB,
		PI_HUB_DECISIONS_DIR: join(HUB, 'decisions'),
		PI_SESSION_DIR: SESSIONS,
		PI_WORKSPACE: join(dir, 'ws'),
		PI_AGENT_DIR: join(dir, 'agent'),
		PI_AGENTS_DIR: join(dir, 'runtime', 'agents'),
		PI_MAIN_AGENT_DIR: join(dir, 'runtime', 'mainAgent'),
		PI_WAKES_DIR: join(dir, 'runtime', 'wakes'),
		PI_TOOLS_CACHE_FILE: join(dir, 'tools-cache.json'),
		PI_TOOL_AUDIT_FILE: join(dir, 'tool-audit.jsonl'),
		PI_WEB_DIR: join(dir, 'web'),
		PI_MCP: '0',
		// 启动归一 / 自动续跑关掉：夹具是「事实」，不该被开机流程改写。
		PI_HUB_STARTUP_RECOVER: 'off',
		PI_HUB_AUTO_RESUME: 'off',
	};
	child = spawn(process.execPath, [join(root, 'server/index.ts')], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
	let log = '';
	child.stdout.on('data', (chunk) => {
		log += chunk;
	});
	child.stderr.on('data', (chunk) => {
		log += chunk;
	});
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		if (child.exitCode != null) throw new Error(`隔离实例提前退出（code=${child.exitCode}）：\n${log.slice(-2000)}`);
		if (log.includes('turn-pi listening')) return log;
		await new Promise((resolveWait) => setTimeout(resolveWait, 100));
	}
	throw new Error(`隔离实例 30s 内没起来：\n${log.slice(-2000)}`);
}

async function archive(sessionId, archived = true) {
	const res = await fetch(`http://127.0.0.1:${port}/api/session/archive`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', cookie: 'pi_access=archive-guard-test-token' },
		body: JSON.stringify({ sessionId, archived }),
	});
	const text = await res.text();
	let body = null;
	try {
		body = JSON.parse(text);
	} catch {
		/* 断言里会带上原文 */
	}
	return { status: res.status, body, text };
}

/** 会话列表：归档保护的原因也下发在这里（只有原因，没有出路按钮）。 */
async function sessionRows() {
	const res = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
		headers: { cookie: 'pi_access=archive-guard-test-token' },
	});
	assert.equal(res.status, 200);
	return res.json();
}

try {
	await ok('⑫ 隔离实例真的起来了（且端口不是生产 44100）', async () => {
		const log = await startServer();
		assert.notEqual(port, 44100, '探针不许占用生产端口');
		assert.match(log, /turn-pi listening/, '要等到 listen 才算起来');
	});

	await ok('⑬ e2e：paused 任务 → 409 + reason=task，且 body 没有 hint（只拦不给出路）', async () => {
		assert.equal(existsSync(marker(fixture.paused)), false, '前置：起点没有 marker');
		const out = await archive(fixture.paused);
		assert.notEqual(out.status, 200, `必须不是 200：${out.text}`);
		assert.equal(out.status, 409);
		assert.equal(out.body.reason, 'task', out.text);
		assert.equal(out.body.task?.id, 't-fixture-paused', out.text);
		assert.equal(out.body.task?.status, 'waiting', out.text);
		assert.equal(out.body.task?.waitingFor?.action, 'send', `body 要说得出在等什么：${out.text}`);
		assert.match(out.body.error, /已暂停/, `409 的原因要说明任务状态：${out.text}`);
		assert.match(out.body.error, /中枢/, `班次会话要说状态由中枢决定：${out.text}`);
		assert.ok(out.body.error.includes('t-fixture-paused'), `文案要点名任务 id：${out.text}`);
		assert.equal('hint' in out.body, false, `409 body 不许带 hint：${out.text}`);
		assert.equal(existsSync(marker(fixture.paused)), false, '命中时 marker 一次都不许写');
		assert.deepEqual(archivedOnDisk().filter((name) => name.includes(fixture.paused)), [], 'archive 目录里没有该会话');
	});

	await ok('⑭ e2e：会话列表下发 archiveBlock（只有原因，没有 hint）', async () => {
		const rows = await sessionRows();
		const row = rows.find((item) => item.id === fixture.paused);
		assert.ok(row, '列表里要有 paused 夹具会话');
		assert.equal(row.archiveBlock?.reason, 'task', JSON.stringify(row.archiveBlock));
		assert.equal(row.archiveBlock?.task?.id, 't-fixture-paused');
		assert.equal(row.archiveBlock?.task?.status, 'waiting');
		assert.equal(row.archiveBlock?.task?.waitingFor?.action, 'send', 'body 要说得出在等什么');
		assert.match(row.archiveBlock?.error ?? '', /中枢/, '列表行也要点明归属（班次会话由中枢决定）');
		assert.ok((row.archiveBlock?.error ?? '').includes('t-fixture-paused'), '列表行要点名任务 id');
		assert.equal('hint' in (row.archiveBlock ?? {}), false, '列表行不许下发出路');
		const free = rows.find((item) => item.id === fixture.free);
		assert.equal(free?.archiveBlock ?? null, null, '可归档的会话不该带拦截信息');
	});

	await ok('⑮ e2e：waiting 任务 → 409 + reason=task，没有 hint，且没有写 marker', async () => {
		const out = await archive(fixture.waiting);
		assert.equal(out.status, 409, out.text);
		assert.equal(out.body.reason, 'task', out.text);
		assert.equal(out.body.task?.id, 't-fixture-waiting', out.text);
		assert.equal(out.body.task?.status, 'waiting', out.text);
		assert.equal(out.body.task?.waitingFor?.action, 'answer', `body 要说得出在等什么：${out.text}`);
		assert.match(out.body.error, /中枢/, `waiting 也要说归属：${out.text}`);
		assert.equal('hint' in out.body, false, `409 body 不许带 hint：${out.text}`);
		assert.equal(existsSync(marker(fixture.waiting)), false, '命中时 marker 一次都不许写');
	});

	await ok('⑯ e2e：reported 任务 → 409 + reason=task，没有 hint，且不写 marker', async () => {
		const blocked = await archive(fixture.reported);
		assert.equal(blocked.status, 409, blocked.text);
		assert.equal(blocked.body.reason, 'task', blocked.text);
		assert.equal(blocked.body.task?.id, 't-fixture-reported', blocked.text);
		assert.equal(blocked.body.task?.status, 'reported', blocked.text);
		assert.equal('hint' in blocked.body, false, `reported 也不给验收按钮：${blocked.text}`);
		assert.equal(existsSync(marker(fixture.reported)), false, '被拦时不写 marker');
	});

	await ok('⑰ e2e：对照 done / cancelled / failed 真终态 → 直接 200，不需要任何前置动作', async () => {
		for (const [name, sessionId] of [['done', fixture.done], ['cancelled', fixture.cancelled], ['failed', fixture.failed]]) {
			const out = await archive(sessionId);
			assert.equal(out.status, 200, `${name} 是真终态，不该被拦：${out.text}`);
			assert.equal(out.body.archived, true, out.text);
			assert.equal(existsSync(marker(sessionId)), true, `${name} 的 marker 要真的写出`);
		}
	});

	await ok('⑱ e2e：对照无任务 → 200 且 marker 写出来；撤销归档能删掉 marker', async () => {
		const out = await archive(fixture.free);
		assert.equal(out.status, 200, out.text);
		assert.equal(existsSync(marker(fixture.free)), true);
		const undone = await archive(fixture.free, false);
		assert.equal(undone.status, 200, undone.text);
		assert.equal(existsSync(marker(fixture.free)), false, '恢复归档要真的删掉 marker');
	});

	await ok('⑲ e2e：waiting 始终没被自动归档（拦截没有偷偷写盘）', () => {
		const names = archivedOnDisk();
		assert.equal(names.includes(`${encodeURIComponent(fixture.waiting)}.json`), false);
	});
} finally {
	if (child && child.exitCode == null) {
		child.kill('SIGTERM');
		await new Promise((resolveExit) => {
			const timer = setTimeout(() => {
				child.kill('SIGKILL');
				resolveExit();
			}, 5_000);
			child.once('exit', () => {
				clearTimeout(timer);
				resolveExit();
			});
		});
	}
	rmSync(dir, { recursive: true, force: true });
}

if (failures.length) {
	console.error(`session-archive-guard check: ${failures.length} 项失败`);
}

await reportGate({
	name: 'check-session-archive-guard',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `session-archive-guard check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `session-archive-guard check: ok (${passed}/${passed})` },
});
