#!/usr/bin/env node
/**
 * 回归检查：归档保护（会话不能一边被归档、一边还能自己动起来）+ 「先取消/完成再归档」的完整链路。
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
 * 光拦不够：命中任务那一档时 409 要带**可执行出路**（`hint.action`），用户点了才动作、
 * 成功后自动重试归档。本脚本把这条链路端到端锁住：paused → 409(cancel) → /api/hub/cancel
 * → cancelled → 归档 200 + marker；reported → 409(accept) → /api/hub/accept → done → 200。
 *
 * 断言分三层，缺一层就会「假绿」：
 *   A. 判定纯函数 `server/chat/archive-guard.ts` 的 `archiveBlock`（各状态用例 + 出路 + 顺序）；
 *   B. HTTP 分支 `applySessionArchive`：命中 409 且 `save` **一次都不调**（先判后写，
 *      不允许「写完再回滚」），放行才 200 且真的写出 marker；
 *   C. 真起一个隔离实例（非 44100 端口、临时 runtime/session/hub），用盘上的
 *      paused / waiting / reported / done / cancelled / failed / 无任务 夹具走真实 HTTP：
 *      禁止的**不返回 200**且 archive 目录里**没有** marker；对照组 200 且真有 marker。
 *
 * 改前是「无条件 200 + 无条件写 marker」，A/B/C 全红（`archiveBlock` 不存在，红在断言上）。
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

await ok('① 判定入口存在（archiveBlock / applySessionArchive / 状态清单）', () => {
	assert.equal(typeof guard.archiveBlock, 'function', `缺少 server/chat/archive-guard.ts 的 archiveBlock：${guard.__error ?? ''}`);
	assert.equal(typeof guard.applySessionArchive, 'function', '缺少 applySessionArchive（HTTP 分支的唯一实现）');
	assert.deepEqual(
		[...(guard.ARCHIVE_BLOCKING_TASK_STATUSES ?? [])].sort(),
		['paused', 'reported', 'running', 'waiting'],
		'会自行续跑 / 还没落地的任务状态：running / waiting / paused（可恢复）/ reported（待验收）',
	);
});

await ok('② busy=true → reason=busy（优先级最高）', () => {
	const block = guard.archiveBlock({ busy: true, queue: { steering: ['x'], followUp: ['y'] }, task: { id: 't-a', status: 'paused' } });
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
	// steering 也算：插话与续聊同一个理由（这一轮结束就送进去）。
	const both = guard.archiveBlock({ queue: { steering: ['a'], followUp: ['b'] } });
	assert.ok(both);
	assert.equal(both.reason, 'queued');
	assert.deepEqual(both.queue, { steering: 1, followUp: 1 });
});

await ok('④ 队列空但任务 waiting → reason=task（id + status 都要给）', () => {
	const block = guard.archiveBlock({ busy: false, queue: { steering: [], followUp: [] }, task: { id: 't-wait-1', status: 'waiting' } });
	assert.ok(block, 'waiting 任务必须命中');
	assert.equal(block.reason, 'task');
	assert.deepEqual(block.task, { id: 't-wait-1', status: 'waiting' });
	assert.match(block.error, /等决策/, `error 要说明任务在等什么：${block.error}`);
});

await ok('⑤ 队列空但任务 paused / running / reported → reason=task；真终态不拦', () => {
	for (const status of ['paused', 'running', 'reported']) {
		const block = guard.archiveBlock({ task: { id: `t-${status}`, status } });
		assert.ok(block, `${status} 任务必须命中`);
		assert.equal(block.reason, 'task');
		assert.equal(block.task.status, status);
	}
	// 真终态（done / cancelled / failed）与「停下来等人、不答就不动」的状态不拦。
	for (const status of ['done', 'cancelled', 'failed', 'blocked', 'exhausted', 'queued', 'closing', 'interrupted']) {
		assert.equal(guard.archiveBlock({ task: { id: 't-x', status } }), null, `${status} 不该拦`);
	}
});

await ok('⑤b 出路（hint）：paused/waiting/running → cancel，reported → accept；终态无 hint', () => {
	const outlets = {
		paused: { action: 'cancel', label: '取消任务' },
		waiting: { action: 'cancel', label: '取消任务' },
		running: { action: 'cancel', label: '取消任务' },
		reported: { action: 'accept', label: '验收后归档' },
	};
	for (const [status, expected] of Object.entries(outlets)) {
		const block = guard.archiveBlock({ task: { id: `t-${status}-9`, status } });
		assert.ok(block?.hint, `${status} 必须带可执行出路（只报错不够）`);
		assert.equal(block.hint.action, expected.action, `${status} 的 action`);
		assert.equal(block.hint.taskId, `t-${status}-9`, 'hint 要指明对哪个任务动手');
		assert.equal(block.hint.label, expected.label);
		assert.equal(block.hint.then, 'archive', '动作成功后要重试归档');
	}
	// busy / queued 不是任务层面的拦截，没有 hint（只说明）。
	assert.equal(guard.archiveBlock({ busy: true }).hint, undefined);
	assert.equal(guard.archiveBlock({ queue: { steering: ['a'], followUp: [] } }).hint, undefined);
});

await ok('⑥ 对照：不忙、队列空、无任务/done → 不拦', () => {
	assert.equal(guard.archiveBlock({ busy: false, queue: { steering: [], followUp: [] }, task: null }), null);
	assert.equal(guard.archiveBlock({}), null);
	assert.equal(guard.archiveBlock({ task: { id: 't-done', status: 'done' } }), null);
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

await ok('⑦ 命中 409：不是 200，且 save 一次都没调（先判后写）', async () => {
	const cases = [
		{ name: 'busy', input: { busy: true, queue: { steering: [], followUp: [] }, task: null }, reason: 'busy', action: null },
		{ name: 'queued', input: { busy: false, queue: { steering: [], followUp: ['x'] }, task: null }, reason: 'queued', action: null },
		{ name: 'waiting', input: { busy: false, queue: { steering: [], followUp: [] }, task: { id: 't-w', status: 'waiting' } }, reason: 'task', action: 'cancel' },
		{ name: 'paused', input: { busy: false, queue: { steering: [], followUp: [] }, task: { id: 't-p', status: 'paused' } }, reason: 'task', action: 'cancel' },
		{ name: 'reported', input: { busy: false, queue: { steering: [], followUp: [] }, task: { id: 't-r', status: 'reported' } }, reason: 'task', action: 'accept' },
	];
	for (const item of cases) {
		const save = spySave();
		const out = await guard.applySessionArchive({ sessionId: 'sess-1', archived: true, save, ...item.input });
		assert.equal(out.status, 409, `${item.name} 必须 409，不能是 ${out.status}`);
		assert.equal(out.body.reason, item.reason, `${item.name} 的 reason`);
		assert.equal(typeof out.body.error, 'string');
		assert.match(out.body.error, chinese);
		assert.equal(out.body.hint?.action ?? null, item.action, `${item.name} 的出路 action`);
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
		task: { id: 't-done', status: 'done' },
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
	for (const input of [{ busy: true }, { taskStatus: 'running' }, { taskStatus: 'waiting' }, { taskStatus: 'paused' }, { taskStatus: 'reported' }]) {
		const hint = webStatus.archiveBlockedHint(input);
		assert.ok(hint, `${JSON.stringify(input)} 要有禁用说明`);
		assert.match(hint, chinese, '禁用说明要是中文');
	}
	for (const status of ['done', 'cancelled', 'failed']) {
		assert.equal(webStatus.archiveBlockedHint({ busy: false, taskStatus: status }), null, `${status} 是真终态，不该置灰`);
	}
	assert.equal(webStatus.archiveBlockedHint({}), null);
	// 与服务端同一份清单：这里少一个值，按钮就会在该拦的时候可点。
	assert.deepEqual(
		[...webStatus.ARCHIVE_BLOCKING_TASK_STATUSES].sort(),
		[...guard.ARCHIVE_BLOCKING_TASK_STATUSES].sort(),
		'前端的禁归档状态清单必须与服务端一致',
	);
});

await ok('⑪ 前端真的消费了它（列表置灰 + 出路按钮 + /archive 命令 + toast）', () => {
	const list = read('web/src/components/SessionList.tsx');
	assert.match(list, /archiveBlockedHint\(item\)/, '会话列表要按归档保护置灰');
	assert.match(list, /disabled=\{pending !== null \|\| Boolean\(blockedHint\)\}/, '置灰要真的进 disabled');
	assert.match(list, /title=\{actionLabel\}/, '置灰时要有 title 说明（不能静默）');
	// 出路按钮：拿服务端的 hint 渲染，点了才动作。
	assert.match(list, /className="session-outlet"/, '被拦时要渲染出路按钮（不是只报错）');
	assert.match(list, /void runOutlet\(item\.id, outlet\)/, '按钮点击才执行动作');
	const builtins = read('web/src/lib/commands/builtins.ts');
	assert.match(builtins, /archiveBlockedHint\(currentSession\(state\)\)/, '/archive 命令也要先判');
	const store = read('web/src/lib/store.ts');
	assert.match(store, /actionLabel: hint\.label/, '409 的 hint 要在 toast 上渲染成按钮');
	assert.match(store, /action: \(\) => void get\(\)\.runArchiveOutlet/, 'toast 按钮要接出路流程');
	assert.match(store, /\/api\/hub\/cancel'/, 'cancel 出路调现有取消接口');
	assert.match(store, /\/api\/hub\/accept'/, 'accept 出路调验收接口');
	assert.match(store, /await get\(\)\.archiveSession\(sessionId, true\)/, '动作成功后自动重试归档');
	assert.match(
		store,
		/get\(\)\.showToast\(`\$\{archived \? '归档' : '恢复'\}失败：\$\{\(error as Error\)\.message\}`\)/,
		'没有 hint 时仍要把 409 的原因弹成 toast（不能静默）',
	);
	// 结构化 body 得真的传到调用方：api() 要把 409 的 JSON 挂到 error.body 上。
	const apiSource = read('web/src/lib/api.ts');
	assert.match(apiSource, /error\.body = parsed\.value/, 'api() 要把非 2xx 的结构化 body 挂到 error.body');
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
function writeTask(taskId, status, sessionId) {
	writeFileSync(
		join(HUB, 'tasks', `${taskId}.json`),
		`${JSON.stringify({ id: taskId, status, goal: '归档保护夹具', sessionId, parent: { sessionId: 'web-fixture' }, createdAt: Date.now() })}\n`,
		'utf8',
	);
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
writeTask('t-fixture-paused', 'paused', fixture.paused);
writeTask('t-fixture-waiting', 'waiting', fixture.waiting);
writeTask('t-fixture-done', 'done', fixture.done);
writeTask('t-fixture-reported', 'reported', fixture.reported);
writeTask('t-fixture-cancelled', 'cancelled', fixture.cancelled);
writeTask('t-fixture-failed', 'failed', fixture.failed);

/** 盘上的任务状态（服务端写回同一个 tasks 目录；读文件就是读事实）。 */
function taskStatusOnDisk(taskId) {
	return JSON.parse(readFileSync(join(HUB, 'tasks', `${taskId}.json`), 'utf8')).status;
}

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

/** 中枢用户侧动作（取消 / 验收）：就是前端出路按钮调的那两个接口。 */
async function hubPost(path, payload) {
	const res = await fetch(`http://127.0.0.1:${port}${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', cookie: 'pi_access=archive-guard-test-token' },
		body: JSON.stringify(payload),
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

/** 会话列表：归档保护的「出路」也耍下发在这里（列表行直接渲染按钮）。 */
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

	await ok('⑬ e2e：paused 任务 → 409 + hint.action=cancel（可恢复不是终态）', async () => {
		assert.equal(existsSync(marker(fixture.paused)), false, '前置：起点没有 marker');
		const out = await archive(fixture.paused);
		assert.notEqual(out.status, 200, `必须不是 200：${out.text}`);
		assert.equal(out.status, 409);
		assert.equal(out.body.reason, 'task', out.text);
		assert.deepEqual(out.body.task, { id: 't-fixture-paused', status: 'paused' }, out.text);
		assert.match(out.body.error, /已暂停/, `409 的原因要说明任务状态：${out.text}`);
		assert.deepEqual(
			out.body.hint,
			{ action: 'cancel', taskId: 't-fixture-paused', label: '取消任务', then: 'archive' },
			'paused 必须给出可执行出路（取消任务）',
		);
		assert.equal(existsSync(marker(fixture.paused)), false, '命中时 marker 一次都不许写');
		assert.deepEqual(archivedOnDisk().filter((name) => name.includes(fixture.paused)), [], 'archive 目录里没有该会话');
	});

	await ok('⑭ e2e：会话列表直接下发 archiveBlock + 出路（列表行不用点了才知道）', async () => {
		const rows = await sessionRows();
		const row = rows.find((item) => item.id === fixture.paused);
		assert.ok(row, '列表里要有 paused 夹具会话');
		assert.equal(row.archiveBlock?.reason, 'task', JSON.stringify(row.archiveBlock));
		assert.equal(row.archiveBlock?.hint?.action, 'cancel');
		assert.equal(row.archiveBlock?.hint?.taskId, 't-fixture-paused');
		const free = rows.find((item) => item.id === fixture.free);
		assert.equal(free?.archiveBlock ?? null, null, '可归档的会话不该带拦截信息');
	});

	await ok('⑮ e2e：waiting 任务 → 409 + reason=task + hint=cancel，且没有写 marker', async () => {
		const out = await archive(fixture.waiting);
		assert.equal(out.status, 409, out.text);
		assert.equal(out.body.reason, 'task', out.text);
		assert.deepEqual(out.body.task, { id: 't-fixture-waiting', status: 'waiting' }, out.text);
		assert.equal(out.body.hint?.action, 'cancel', 'waiting 的出路也是取消');
		assert.equal(existsSync(marker(fixture.waiting)), false, '命中时 marker 一次都不许写');
	});

	await ok('⑯ e2e 完整链路：paused → 409(cancel) → 取消 → cancelled → 归档 200 + marker 真的写出', async () => {
		const blocked = await archive(fixture.paused);
		assert.equal(blocked.status, 409, blocked.text);
		assert.equal(blocked.body.hint.action, 'cancel');
		// 用户点「取消任务」：前端按 hint 调的就是这个接口。
		const cancelled = await hubPost('/api/hub/cancel', { id: blocked.body.hint.taskId });
		assert.equal(cancelled.status, 200, `取消要成功：${cancelled.text}`);
		assert.equal(taskStatusOnDisk('t-fixture-paused'), 'cancelled', '任务真的变成终态（不是只换了 UI）');
		// 然后自动重试归档：拦截没有把路堆死。
		const retried = await archive(fixture.paused);
		assert.equal(retried.status, 200, `取消后归档必须放行：${retried.text}`);
		assert.equal(retried.body.archived, true, retried.text);
		assert.equal(existsSync(marker(fixture.paused)), true, '放行后 marker 必须真的写出来');
	});

	await ok('⑰ e2e：reported → 409 + hint.action=accept；验收后归档 200 + marker', async () => {
		const blocked = await archive(fixture.reported);
		assert.equal(blocked.status, 409, blocked.text);
		assert.equal(blocked.body.reason, 'task', blocked.text);
		assert.deepEqual(blocked.body.task, { id: 't-fixture-reported', status: 'reported' }, blocked.text);
		assert.deepEqual(
			blocked.body.hint,
			{ action: 'accept', taskId: 't-fixture-reported', label: '验收后归档', then: 'archive' },
			'reported 的出路是验收（用户说的「完成」）',
		);
		assert.equal(existsSync(marker(fixture.reported)), false, '被拦时不写 marker');
		// 用户点「验收后归档」：前端调验收接口。
		const accepted = await hubPost('/api/hub/accept', { id: blocked.body.hint.taskId });
		assert.equal(accepted.status, 200, `验收要成功：${accepted.text}`);
		assert.equal(taskStatusOnDisk('t-fixture-reported'), 'done', '验收走完收尾，任务落到终态');
		const retried = await archive(fixture.reported);
		assert.equal(retried.status, 200, `验收后归档必须放行：${retried.text}`);
		assert.equal(existsSync(marker(fixture.reported)), true, '放行后 marker 必须真的写出来');
	});

	await ok('⑱ e2e：对照 done / cancelled / failed 真终态 → 直接 200，不需要任何前置动作', async () => {
		for (const [name, sessionId] of [['done', fixture.done], ['cancelled', fixture.cancelled], ['failed', fixture.failed]]) {
			const out = await archive(sessionId);
			assert.equal(out.status, 200, `${name} 是真终态，不该被拦：${out.text}`);
			assert.equal(out.body.archived, true, out.text);
			assert.equal(existsSync(marker(sessionId)), true, `${name} 的 marker 要真的写出`);
		}
	});

	await ok('⑲ e2e：对照无任务 → 200 且 marker 写出来；撤销归档能删掉 marker', async () => {
		const out = await archive(fixture.free);
		assert.equal(out.status, 200, out.text);
		assert.equal(existsSync(marker(fixture.free)), true);
		const undone = await archive(fixture.free, false);
		assert.equal(undone.status, 200, undone.text);
		assert.equal(existsSync(marker(fixture.free)), false, '恢复归档要真的删掉 marker');
	});

	await ok('⑳ e2e：waiting 始终没被自动归档（拦截没有偷偷写盘）', () => {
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
