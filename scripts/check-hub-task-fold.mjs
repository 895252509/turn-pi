#!/usr/bin/env node
/**
 * 回归检查：任务侧是**事件日志 + fold**（2026-12 重写）。
 *
 *   node scripts/check-hub-task-fold.mjs
 *
 * 守住的边界（改一条就在这里加一条；红过之后再变绿才算数）：
 *
 *  A. fold 是纯函数、零 IO：12 个情形 ↔ (exec, debt, outcome) 的映射表逐行对得上；
 *     非法事件顺序抛 `E_EVENT_ORDER`（`queued → froze` / `done → started` / `exhausted → done`）；
 *     `debt.since` = 开账时刻：`usage` / `patched` / `turn` 不刷新，`resumed` 不重开账（A6–A9）；
 *     `resumed.lostMs` 只是审计值：不进 `facts`、不改任何一维投影，未知时 `null` 不是 0（A10–A11）；
 *  B. 磁盘上**没有 status 字段**：只追加（旧行字节不变）、重载后视图一致、非法迁移不落盘；
 *  C. 迁移：默认 dry-run、`--yes` 才写、幂等、备份 `<id>.bak-<ts>`、合成行 `by:'migrated'`、
 *     旧的 status / history / pause / usage / closing **一条事实不丢**；
 *  D. 消费方改窄：archive-guard / plan-hints / closing / accept / cascade / web 不再自己列状态清单；
 *  E. 文档：`docs/hub-task-storage.md` 在，且映射表与 `TASK_SITUATION_SHAPE` 逐行一致；
 *  F. 端到端：隔离实例的 `/api/hub` 里任务带 `exec` / `debt` / `final` / `why`（依据行是真实行号）。
 *
 * 不建模型：deps 注入假的，HTTP 只读 `/api/hub`。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';
import { writeTaskFixture } from './lib/task-fixture.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const read = (relative) => readFileSync(join(root, relative), 'utf8');

/* ------------------------------ 断言小工具 ------------------------------ */

const failures = [];
async function ok(name, fn) {
	try {
		await fn();
		console.log('ok  :', name);
	} catch (error) {
		failures.push(name);
		console.error('FAIL:', name);
		console.error(`     ${error instanceof Error ? error.message : String(error)}`);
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

/* ------------------------------ 沙箱 ------------------------------ */

const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-task-fold-'));
const hubDir = join(sandbox, 'hub');
const tasksDir = join(hubDir, 'tasks');
mkdirSync(tasksDir, { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;
process.env.PI_HUB_AUTO_RESUME = 'off';
process.env.PI_HUB_STARTUP_RECOVER = 'off';

/**
 * 三份被测模块：缺任何一个都直接判红（并说清缺什么）。
 * 为什么包一层：这次重写之前根本没有 `task-fold.ts` / `task-format.ts`——「先红」要红在一句人话上，
 * 而不是一段 `ERR_MODULE_NOT_FOUND` 栈。
 */
const missing = [];
const load = async (relative) => {
	try {
		return await import(join(root, relative));
	} catch (error) {
		missing.push(`${relative}（${error instanceof Error ? error.message.split('\n')[0] : String(error)}）`);
		return null;
	}
};
const fold = await load('server/hub/task-fold.ts');
const format = await load('server/hub/task-format.ts');
const store = await load('server/hub/task-store.ts');
if (missing.length) {
	console.error(`FAIL: 缺少被测模块：${missing.join('；')}`);
	await reportGate({
		name: 'check-hub-task-fold',
		status: 'failed',
		exitCode: 1,
		reason: `缺少被测模块：${missing.join('；')}`,
		details: { missing },
	});
	process.exit(1);
}

const base = { kind: 'created', at: 1_000, by: 'system', ref: 'created', id: 't-fold-0001', goal: '干点活', agent: 'agent-dev', parentSessionId: 'web-main' };
const ev = (kind, extra = {}, at = 1_100) => ({ kind, at, by: 'system', ...extra });

/* ------------------------------ A. fold 纯函数 ------------------------------ */

await ok('A1 fold 层不碰 IO / env：三个模块里没有 fs / process.env', () => {
	for (const file of ['server/hub/task-fold.ts', 'server/hub/task-format.ts']) {
		const source = read(file);
		assert.doesNotMatch(source, /from 'node:fs/, `${file} 不该 import fs（纯函数层）`);
		assert.doesNotMatch(source, /process\.env/, `${file} 不该读 env（纯函数层）`);
		assert.doesNotMatch(source, /await /, `${file} 不该有 await（纯函数层）`);
	}
});

/**
 * 每个旧状态一行：最小合法事件序列 → **必须**落在表里那一格。
 * 这张表就是 `docs/hub-task-storage.md` §2 的机器版（E 段再对一次文档）。
 */
const SEQUENCES = {
	queued: [],
	running: [ev('started', { sessionId: 's-1' })],
	paused: [ev('started', { sessionId: 's-1' }), ev('froze', {}, 1_200)],
	waiting: [ev('started', { sessionId: 's-1' }), ev('asked', { requestId: 'b-1' }, 1_200)],
	blocked: [ev('started', { sessionId: 's-1' }), ev('blocked', { reason: '要人决定' }, 1_200)],
	exhausted: [ev('started', { sessionId: 's-1' }), ev('budget_exhausted', { tokens: 10, limit: 10 }, 1_200)],
	reported: [
		ev('started', { sessionId: 's-1' }),
		ev('reported', { did: '做了', how: '这么做的', pitfalls: [], tools: [], evidence: [] }, 1_200),
	],
	closing: [
		ev('started', { sessionId: 's-1' }),
		ev('reported', { did: '做了', how: '这么做的', pitfalls: [], tools: [], evidence: [] }, 1_200),
		ev('closing', { stage: 'merge' }, 1_300),
	],
	done: [
		ev('started', { sessionId: 's-1' }),
		ev('reported', { did: '做了', how: '这么做的', pitfalls: [], tools: [], evidence: [] }, 1_200),
		ev('closing', { stage: 'merge' }, 1_300),
		ev('closed', { outcome: 'done' }, 1_400),
	],
	failed: [ev('started', { sessionId: 's-1' }), ev('closed', { outcome: 'failed' }, 1_200)],
	cancelled: [ev('started', { sessionId: 's-1' }), ev('closed', { outcome: 'cancelled' }, 1_200)],
	interrupted: [ev('started', { sessionId: 's-1' }), ev('session_lost', { ref: 'process-restart' }, 1_200)],
};

await ok('A2 12 个情形 ↔ (exec, debt, outcome) 全域映射（一个不漏）', () => {
	const expected = {
		queued: { exec: 'none', owedBy: null, outcome: null },
		running: { exec: 'running', owedBy: 'executor', outcome: null },
		paused: { exec: 'frozen', owedBy: 'main', outcome: null },
		waiting: { exec: 'frozen', owedBy: 'main', outcome: null },
		blocked: { exec: 'none', owedBy: 'user', outcome: null },
		exhausted: { exec: 'frozen', owedBy: 'budget', outcome: null },
		reported: { exec: 'none', owedBy: 'main', outcome: null },
		closing: { exec: 'none', owedBy: 'system', outcome: null },
		done: { exec: 'none', owedBy: null, outcome: 'done' },
		failed: { exec: 'none', owedBy: null, outcome: 'failed' },
		cancelled: { exec: 'none', owedBy: null, outcome: 'cancelled' },
		interrupted: { exec: 'none', owedBy: 'system', outcome: null },
	};
	assert.deepEqual(
		[...fold.TASK_SITUATIONS].sort(),
		Object.keys(expected).sort(),
		'情形值域要跟这张表一样（多一个少一个都是漏映射）',
	);
	for (const [status, shape] of Object.entries(expected)) {
		const view = fold.foldTask([base, ...SEQUENCES[status]]);
		assert.equal(view.status, status, `${status}：序列推出来的情形不对`);
		assert.equal(view.exec, shape.exec, `${status} 的 exec`);
		assert.equal(view.outcome, shape.outcome, `${status} 的 outcome`);
		if (shape.owedBy === null) assert.equal(view.debt, null, `${status} 不该欠账`);
		else {
			assert.ok(view.debt, `${status} 必须欠一笔账（零号原则：非终态要答得出在等谁）`);
			assert.equal(view.debt.owedBy, shape.owedBy, `${status} 的 owedBy`);
		}
		assert.ok(fold.viewIsConsistent(view), `${status} 的 status 与 (debt, exec, outcome) 自洽`);
	}
});

await ok('A3 非法事件顺序抛 E_EVENT_ORDER（不猜、不静默忽略）', async () => {
	const cases = [
		['queued → froze', [base, ev('froze')]],
		['done → started', [base, ...SEQUENCES.done, ev('started', { sessionId: 's-1' })]],
		['exhausted → done', [base, ...SEQUENCES.exhausted, ev('closed', { outcome: 'done' })]],
		['第一行不是 created', [{ ...base, kind: 'started' }]],
		['不认识的 kind', [base, { kind: 'teleported', at: 1_100, by: 'system' }]],
	];
	for (const [name, events] of cases) {
		const error = await rejectionCode(() => fold.foldTask(events), 'E_EVENT_ORDER');
		assert.match(String(error.message), /事件顺序|第一行/, `${name} 的报错要说清是哪一行`);
	}
	// 对照：合法边都认（`reported → reported` / `interrupted → resumed` / `blocked → closing`）。
	fold.foldTask([base, ...SEQUENCES.reported, ev('reported', { did: '再来一次', how: '', pitfalls: [], tools: [], evidence: [] }, 1_300)]);
	fold.foldTask([base, ...SEQUENCES.interrupted, ev('resumed', {}, 1_300)]);
	fold.foldTask([base, ...SEQUENCES.blocked, ev('closing', { stage: 'cleanup' }, 1_300)]);
});

await ok('A4 why：依据行 = 真实行号，末条说了当前 debt / exec', () => {
	const events = [base, ...SEQUENCES.paused];
	const view = fold.foldTask(events);
	assert.deepEqual(view.why.facts.map((fact) => fact.event), [2, 3], 'started@2 + froze@3');
	assert.equal(view.why.facts.at(-1).kind, 'froze');
	assert.match(view.why.facts.at(-1).effect, /debt/, '决定当前 debt 的是最后一条');
	assert.match(view.why.summary, /欠 main 的 send/, view.why.summary);
	// 空日志 / 只有 created：没有依据行也是答案（不编）。
	assert.deepEqual(fold.foldTask([base]).why.facts, []);
	assert.match(fold.foldTask([base]).why.summary, /不欠任何动作/);
});

await ok('A5 计时由事件现算：turn 起止 / 冻结区间 / 落地结算', () => {
	const view = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }, 1_100),
		ev('turn', { phase: 'start' }, 1_200),
		ev('turn', { phase: 'end' }, 1_800),
		ev('turn', { phase: 'start' }, 2_000),
		ev('froze', {}, 2_500),
		ev('thawed', { via: 'hub_send' }, 3_000),
	]);
	assert.equal(view.activeMs, 600 + 500, '结算两轮：600 + （冻结那一刻结算的）500');
	assert.equal(view.pausedMs, 500, '冻结区间 = thawed − froze');
	assert.equal(view.pausedAt, null, '恢复后不再挂着冻结时间戳');
	assert.equal(view.turnStartedAt, null);
	assert.equal(view.startedAt, 1_100);
});

/* ---------------------- A6–A9. debt.since = 开账时刻 ---------------------- */

await ok('A6 since = 开账时刻：后续 usage / patched / turn 事件不刷新它', () => {
	const view = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }, 1_100),
		ev('asked', { requestId: 'b-1' }, 1_200),
		ev('usage', { tokens: null, calls: 1 }, 1_300),
		ev('patched', { fields: { nudgedAt: 1_400 } }, 1_400),
		ev('turn', { phase: 'start' }, 1_500),
	]);
	assert.equal(view.status, 'waiting');
	assert.equal(view.debt.since, 1_200, 'since 该是 asked 的开账时刻');
	assert.match(view.why.summary, /自 1970-01-01T00:00:01\.200Z/, `summary 要按开账时刻说，实际：${view.why.summary}`);
});

await ok('A7 重新开账：budget_exhausted → reported，since 变成 reported 的 at', () => {
	const view = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }, 1_100),
		ev('budget_exhausted', { tokens: 10, limit: 10 }, 1_200),
		ev('reported', { did: '写完了', how: 'h', pitfalls: [], tools: [], evidence: [] }, 1_300),
	]);
	assert.equal(view.status, 'reported');
	assert.equal(view.debt.owedBy, 'main');
	assert.deepEqual(view.debt.actions, ['accept']);
	assert.equal(view.debt.since, 1_300, 'reported 是新的一笔账（等主脑验收），since 就是它');
});

await ok('A8 重启续跑不重开账：running --resumed--> since 仍是第一次起跑', () => {
	const view = fold.foldTask([base, ev('started', { sessionId: 's-1' }, 1_100), ev('resumed', {}, 1_700)]);
	assert.equal(view.status, 'running');
	assert.equal(view.debt.since, 1_100, 'resumed 只是接着干，不是新账');
	assert.deepEqual(view.why.facts.map((fact) => fact.event), [2], '没改任何一维的事件不该进依据行');
});

await ok('A9 会话丢了再续跑：since 停在 session_lost 那一刻（不是 resumed 时刻）', () => {
	const view = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }, 1_100),
		ev('session_lost', { ref: 'process-restart' }, 1_200),
		ev('resumed', { ref: 'auto-resume' }, 1_300),
	]);
	assert.equal(view.status, 'running');
	assert.equal(view.debt.since, 1_200, 'session_lost 开了这笔账，resumed 不重开');
});

await ok('A10 `lostMs` 不进投影：带数字 / 带 null 与不带，情形、欠账、依据行、历史完全相同', () => {
	const events = (lostMs) => [
		base,
		ev('started', { sessionId: 's-1' }, 1_100),
		ev('turn', { phase: 'start' }, 1_150),
		ev(
			'resumed',
			{ ref: 'auto-resume', reason: 'process-restart', ...(lostMs === undefined ? {} : { lostMs }) },
			1_300,
		),
	];
	// 对比面按验收要求来：debt / exec / outcome / why.summary / why.facts（再加 status 与 history）。
	const projection = (view) => ({
		status: view.status,
		exec: view.exec,
		outcome: view.outcome,
		debt: view.debt,
		why: view.why,
		history: view.history,
	});
	const without = projection(fold.foldTask(events(undefined)));
	for (const [label, lostMs] of [
		['数字', 420_000],
		['null', null],
	]) {
		const view = fold.foldTask(events(lostMs));
		assert.deepEqual(projection(view), without, `lostMs=${label} 不该改任何一维投影`);
		// 审计值只活在事件行里：视图里没有这个字段（否则展示层会拿它当事实）。
		assert.ok(!('lostMs' in view), `视图里不该出现 lostMs（lostMs=${label}）`);
	}
	assert.equal(without.status, 'running');
	assert.deepEqual(without.why.facts.map((fact) => fact.event), [2], 'resumed 没改哪一维，不进依据行');
});

await ok('A11 格式层：`lostMs` 收非负数与 null；坏值一律落成 null（绝不 0）；缺省不补字段', () => {
	const resumed = (extra = {}) =>
		format.normalizeTaskEvent({ kind: 'resumed', at: 1_300, by: 'system', ref: 'auto-resume', reason: 'process-restart', ...extra });
	assert.equal(resumed({ lostMs: 420_000 }).lostMs, 420_000, '数字原样读回');
	assert.equal(resumed({ lostMs: null }).lostMs, null, '`null` = 不知道，要能读回（不是 0）');
	assert.ok(!('lostMs' in resumed()), '历史行没这个字段就不补（缺省 = 不知道）');
	for (const bad of [-1, '420000', 'abc', Number.NaN, Number.POSITIVE_INFINITY]) {
		const got = resumed({ lostMs: bad });
		assert.equal(got.lostMs, null, `坏值 ${JSON.stringify(bad)} 该落成 null（不知道），实际 ${got.lostMs}`);
		assert.notEqual(got.lostMs, 0, `坏值 ${JSON.stringify(bad)} 绝不许变成 0（那会声称「没丢」）`);
	}
	// 读回一整份日志时字段也得在（不静默丢一行的事实）。
	const raw = [
		JSON.stringify({ ...base }),
		JSON.stringify({ kind: 'started', at: 1_100, by: 'system', sessionId: 's-1' }),
		JSON.stringify({ kind: 'resumed', at: 1_300, by: 'system', ref: 'auto-resume', reason: 'process-restart', lostMs: null }),
	].join('\n');
	const parsed = format.parseTaskEvents(raw);
	assert.ok(parsed, '一份带 lostMs:null 的日志要能读');
	assert.equal(parsed.events.at(-1).lostMs, null, 'null 不能被读成 0');
});

/* ------------------------------ B. store 只追加 ------------------------------ */

const fileOf = (id) => join(tasksDir, `${id}.jsonl`);
const linesOf = (id) => readFileSync(fileOf(id), 'utf8').trimEnd().split('\n');

await ok('B1 建任务 = 一行 created；磁盘上没有 status 字段', async () => {
	const task = await store.createTask({ goal: '新任务', agent: 'agent-dev', parent: { sessionId: 'web-main' } });
	assert.equal(task.status, 'queued');
	const lines = linesOf(task.id);
	assert.equal(lines.length, 1);
	const created = JSON.parse(lines[0]);
	assert.equal(created.kind, 'created');
	assert.equal(created.id, task.id);
	// 「磁盘上不再有 status 字段」：任何一行都不许出现 `status` / `history`。
	for (const line of lines) {
		const event = JSON.parse(line);
		assert.equal('status' in event, false, `事件里不该有 status：${line}`);
		assert.equal('history' in event, false, `事件里不该有 history：${line}`);
	}
	assert.equal(existsSync(join(tasksDir, `${task.id}.json`)), false, '不该再写旧格式 .json');
});

await ok('B2 只追加：旧行一个字节都不变，行数只增不减', async () => {
	const task = await store.createTask({ goal: '只追加', agent: 'agent-dev', parent: { sessionId: 'web-main' } });
	const first = readFileSync(fileOf(task.id), 'utf8');
	await store.transition(task.id, 'running', { sessionId: 's-1' });
	const second = readFileSync(fileOf(task.id), 'utf8');
	assert.ok(second.startsWith(first), '新内容必须是旧内容的前缀（append-only）');
	await store.startTurn(task.id, Date.now() + 10);
	await store.endTurn(task.id, Date.now() + 20);
	const third = readFileSync(fileOf(task.id), 'utf8');
	assert.ok(third.startsWith(second), 'turn 事件也只能追加');
	assert.equal(linesOf(task.id).length, 4, 'created + started + turn(start) + turn(end)');
});

await ok('B3 重载后视图一致（fold 只依赖盘上的事件）', async () => {
	const task = await store.createTask({ goal: '重载', agent: 'agent-dev', parent: { sessionId: 'web-main' } });
	await store.transition(task.id, 'running', { sessionId: 's-1' });
	await store.transition(task.id, 'waiting', { waitingOn: { kind: 'decision', ref: 'b-1', owner: 'main', since: Date.now() } });
	const live = await store.getTask(task.id);
	await store.reloadTasks();
	const reloaded = await store.getTask(task.id);
	assert.deepEqual(
		{ status: reloaded.status, exec: reloaded.exec, debt: reloaded.debt, outcome: reloaded.outcome },
		{ status: live.status, exec: live.exec, debt: live.debt, outcome: live.outcome },
		'重载后三个投影必须逐位相同',
	);
	assert.equal(reloaded.status, 'waiting');
	assert.deepEqual(reloaded.debt.actions, ['answer']);
});

await ok('B4 非法迁移被 fold 拦下（E_TRANSITION）且**没有**落盘', async () => {
	const task = await store.createTask({ goal: '非法', agent: 'agent-dev', parent: { sessionId: 'web-main' } });
	const before = readFileSync(fileOf(task.id), 'utf8');
	const error = await rejectionCode(() => store.transition(task.id, 'paused'), 'E_TRANSITION');
	assert.match(String(error.message), /不能从 queued 变成 paused/, String(error.message));
	assert.equal(readFileSync(fileOf(task.id), 'utf8'), before, '被拒绝的迁移不该写盘');
	await rejectionCode(() => store.transition(task.id, 'done'), 'E_TRANSITION');
	assert.equal(readFileSync(fileOf(task.id), 'utf8'), before, 'queued → done 同样不落盘');
});

await ok('B5 分页 / 计数仍按 createdAt（存储层只剩读事件 + 索引）', async () => {
	const before = await store.countTasks();
	const created = [];
	for (let index = 0; index < 3; index += 1) {
		created.push(await store.createTask({ goal: `分页 ${index}`, agent: 'agent-dev', parent: { sessionId: 'web-main' } }));
	}
	assert.equal(await store.countTasks(), before + 3);
	const page = await store.listTasks({ limit: 2 });
	assert.equal(page.length, 2);
	assert.ok(page[0].createdAt >= page[1].createdAt, '新的在前');
	const offset = await store.listTasks({ limit: 2, offset: 1 });
	assert.equal(offset[0].id, page[1].id, 'offset 接着上一页');
});

/* ------------------------------ C. 迁移 ------------------------------ */

const legacyDir = join(sandbox, 'legacy');
const legacyHub = join(legacyDir, 'hub');
const legacyTasks = join(legacyHub, 'tasks');
mkdirSync(legacyTasks, { recursive: true });

const legacyTask = {
	v: 1,
	id: 't-legacy-0001',
	title: '旧任务',
	goal: '旧的活',
	status: 'paused',
	agent: 'agent-dev',
	sessionId: 's-old',
	parent: { sessionId: 'web-main', taskId: null, agent: null, domain: null },
	depth: 1,
	delivery: 'shared',
	stage: 'develop',
	planId: null,
	stepId: null,
	workspaceId: null,
	worktreeId: null,
	createdAt: 1_700_000_000_000,
	updatedAt: 1_700_000_100_000,
	startedAt: 1_700_000_010_000,
	// 冻结 90 秒后被「写入记录」，但 pausedMs 还是 0（旧实现的现场：离开 paused 时没累加）。
	pausedAt: 1_700_000_050_000,
	pausedMs: 0,
	pauseReason: '等人决定',
	pauseRequestedAt: null,
	turnStartedAt: null,
	timerAttached: false,
	activeMs: 42_000,
	endedAt: null,
	budget: { maxMs: 1_800_000, maxTokens: 200_000 },
	budgetFlags: { overTokens: true, firstSeenAt: 1_700_000_060_000 },
	usage: { tokens: 1_234, calls: 7, input: 1_000, output: 200, cacheRead: 30, cacheWrite: 4 },
	rejects: 1,
	closing: null,
	result: null,
	inboxedAt: null,
	nudgedAt: null,
	error: null,
	waitingOn: null,
	isolation: { mode: 'shared', reason: '旧记录', write: true, blockedBy: null },
	history: [
		{ t: 1_700_000_000_000, s: 'queued', by: 'system', ref: 'created' },
		{ t: 1_700_000_010_000, s: 'running', by: 'system' },
		{ t: 1_700_000_020_000, s: 'waiting', by: 'worker', reason: '要问一句' },
		{ t: 1_700_000_030_000, s: 'running', by: 'system' },
		{ t: 1_700_000_050_000, s: 'paused', by: 'system', ref: 'turn-boundary', reason: '主脑要求暂停' },
	],
};
writeFileSync(join(legacyTasks, `${legacyTask.id}.json`), `${JSON.stringify(legacyTask, null, 2)}\n`, 'utf8');

const migrateScript = join(root, 'scripts/migrate-hub-tasks.mjs');
const runMigrate = (args = []) => {
	const out = spawnSync(process.execPath, [migrateScript, ...args], {
		env: { ...process.env, PI_RUNTIME_DIR: legacyDir, PI_HUB_DIR: legacyHub },
		encoding: 'utf8',
	});
	return { code: out.status, out: `${out.stdout ?? ''}${out.stderr ?? ''}` };
};

await ok('C1 迁移默认 dry-run：一行都不写', () => {
	const result = runMigrate();
	assert.equal(result.code, 0, result.out);
	assert.match(result.out, /需要迁移 1/, result.out);
	assert.match(result.out, /dry-run/, result.out);
	assert.equal(existsSync(join(legacyTasks, `${legacyTask.id}.jsonl`)), false, 'dry-run 不许写 .jsonl');
	assert.equal(existsSync(join(legacyTasks, `${legacyTask.id}.json`)), true, 'dry-run 也不许动旧文件');
});

await ok('C2 --yes 才写：备份 <id>.bak-<ts> + 翻译出一份能 fold 的事件日志', async () => {
	const result = runMigrate(['--yes']);
	assert.equal(result.code, 0, result.out);
	assert.match(result.out, /已写 1 个任务/, result.out);
	const backups = readdirSync(legacyTasks).filter((name) => name.startsWith(`${legacyTask.id}.bak-`));
	assert.equal(backups.length, 1, `要留一份备份：${readdirSync(legacyTasks).join(',')}`);
	assert.equal(existsSync(join(legacyTasks, `${legacyTask.id}.json`)), false, '旧平铺文件要移走（rename 才幂等）');
	const parsed = format.parseTaskEvents(readFileSync(join(legacyTasks, `${legacyTask.id}.jsonl`), 'utf8'));
	assert.ok(parsed, '迁移产物必须能被 format 层解析');
	const view = fold.foldTask(parsed.events, { lines: parsed.lines });
	assert.equal(view.status, 'paused');
	assert.equal(view.exec, 'frozen');
	assert.deepEqual(view.debt.actions, ['send']);
	assert.equal(view.sessionId, 's-old', '会话事实要搬过来');
	assert.equal(view.activeMs, 42_000, 'activeMs 是事实，必须搬过来');
	assert.equal(view.usage.tokens, 1_234, '用量要搬过来');
	assert.equal(view.usage.input, 1_000, '四项明细也要搬（缺 0 会变成「测到 0」）');
	assert.equal(view.rejects, 1);
	assert.equal(view.pauseReason, '等人决定', '冻结那一刻的 pauseReason 原样带上（history 的 reason 是另一栏审计）');
	assert.equal(view.budgetFlags.overTokens, true);
	assert.equal(view.isolation.write, true);
	// 历史一条不丢：5 条 history → 5 条状态事件（created 之外）。
	const stateKinds = parsed.events.filter((event) => !['created', 'usage', 'turn', 'patched'].includes(event.kind));
	// 旧 history 5 条：第 1 条（queued）由 created 表达，其余 4 条一条不少。
	assert.equal(stateKinds.length, 4, `history 要一条不少：${stateKinds.map((event) => event.kind).join(',')}`);
	assert.deepEqual(
		stateKinds.map((event) => event.at),
		[1_700_000_010_000, 1_700_000_020_000, 1_700_000_030_000, 1_700_000_050_000],
		'最先那条（queued）由 created 表达，其余原 t 保留',
	);
	// 合成出来的 `patched` 标 by:migrated。
	const patched = parsed.events.filter((event) => event.kind === 'patched');
	assert.ok(patched.length >= 1);
	for (const event of patched) assert.equal(event.by, 'migrated');
});

await ok('C3 迁移幂等：再跑一次什么都不写', () => {
	const before = readFileSync(join(legacyTasks, `${legacyTask.id}.jsonl`), 'utf8');
	const result = runMigrate(['--yes']);
	assert.equal(result.code, 0, result.out);
	assert.match(result.out, /需要迁移 0/, result.out);
	assert.equal(readFileSync(join(legacyTasks, `${legacyTask.id}.jsonl`), 'utf8'), before, '幂等：内容不变');
});

/* ------------------------------ D. 消费方改窄 ------------------------------ */

await ok('D1 archive-guard：判定问 fold 的 exec / debt，没有状态清单', () => {
	const source = read('server/chat/archive-guard.ts');
	assert.doesNotMatch(source, /ARCHIVE_BLOCKING_TASK_STATUSES/, '状态清单要删掉');
	assert.match(source, /archiveBlockingTask/, '改为问 fold 的投影');
	assert.match(source, /actions\.includes\('answer'\)/, '「答了就续跑」按 debt 判');
	assert.doesNotMatch(source, /status === 'running'/, '不许再判状态字面量');
});

await ok('D2 plan-hints：按情形（debt / outcome）分支，不按状态字面量', () => {
	const source = read('server/hub/plan-hints.ts');
	assert.match(source, /hintSituationOf/, '情形从投影推出来');
	assert.match(source, /actions\.includes\('resume'\)/, '「等续跑」按 debt 判');
	assert.doesNotMatch(source, /fact\.status ===|task\.status ===/, '分支键不该是任务的状态字面量');
	assert.match(source, /switch \(situation\)/, '分支键是情形（由 debt / outcome 推出来）');
});

await ok('D3 closing / accept / cascade 不再自己列「哪些状态能验收 / 能收尾 / 能取消」', () => {
	const closing = read('server/hub/closing.ts');
	assert.doesNotMatch(closing, /task\.status === 'reported'/, 'closing 不算状态');
	assert.match(closing, /awaitsAcceptance|inClosing/, 'closing 问 fold');
	const accept = read('server/hub/accept.ts');
	assert.doesNotMatch(accept, /task\.status === 'reported'/, 'accept 不算状态');
	assert.match(accept, /awaitsAcceptance|inClosing/, 'accept 问 fold');
	const cascade = read('server/hub/cascade.ts');
	assert.doesNotMatch(cascade, /CANCELLABLE\.includes|const CANCELLABLE/, 'cascade 的取消清单要删掉');
	assert.match(cascade, /canCancel/, 'cascade 问 fold 的 canCancel');
});

await ok('D4 web / 会话层：归档保护也问投影，不复制状态清单', () => {
	const web = read('web/src/lib/hub-status.ts');
	assert.doesNotMatch(web, /ARCHIVE_BLOCKING_TASK_STATUSES/, '前端也要删掉状态清单');
	assert.match(web, /archiveBlockingTask/, '前端问同一份投影');
	const claim = read('server/hub/task-store.ts');
	const claimBlock = claim.slice(claim.indexOf('export function taskClaim'), claim.indexOf('export function taskClaim') + 600);
	assert.match(claimBlock, /exec: TaskExec/, 'taskClaim 要带 fold 的 exec');
	assert.match(claimBlock, /debt: TaskDebt/, 'taskClaim 要带 fold 的 debt');
});

/* ------------------------------ E. 文档 ------------------------------ */

await ok('E1 docs/hub-task-storage.md 在，且映射表与 TASK_SITUATION_SHAPE 逐行一致', () => {
	const doc = read('docs/hub-task-storage.md');
	for (const status of fold.TASK_SITUATIONS) {
		assert.match(doc, new RegExp(`\\b${status}\\b`), `文档要写清 ${status} 落在哪一格`);
	}
	assert.match(doc, /只追加/, '文档要写「只追加」');
	assert.match(doc, /dry-run/, '文档要写迁移默认 dry-run');
	assert.match(doc, /by:'migrated'/, '文档要写合成事件标 by:migrated');
	// 文档里的映射表逐行对：`| 情形 | exec | owedBy | outcome |`。
	for (const [status, shape] of Object.entries(fold.TASK_SITUATION_SHAPE)) {
		const row = new RegExp(`\\|\\s*\`?${status}\`?\\s*\\|\\s*\`?${shape.exec}\`?\\s*\\|\\s*\`?${shape.owedBy ?? '—'}\`?\\s*\\|\\s*\`?${shape.outcome ?? '—'}\`?`);
		assert.match(doc, row, `文档表格里 ${status} 那一行要跟 TASK_SITUATION_SHAPE 一致`);
	}
});

await ok('E2 文档写清 `resumed.lostMs`：定义 / 锚点 / 为何不进 facts / 为何未知写 null 而不是 0', () => {
	const doc = read('docs/hub-task-storage.md');
	const at = doc.indexOf('### `resumed.lostMs`');
	assert.ok(at > 0, '文档要有「resumed.lostMs」一节');
	const section = doc.slice(at, at + 3000);
	for (const token of ['turnStartedAt', 'turn:start', 'activeMs', 'facts', 'why', '`null`']) {
		assert.ok(section.includes(token), `文档要提到 \`${token}\``);
	}
	assert.ok(section.includes('Number(null) === 0'), '文档要说清「为什么未知写 null 而不是 0」那个坑');
	assert.ok(section.includes('历史'), '文档要说清历史 `session_lost` 的 reason 保留原样');
});

/* ------------------------------ G. `patched` 的能力边界 ------------------------------ */

/**
 * `patched` 是「对已有事实的修正」通道，也是潜在的第二真相入口。
 * 这一组守两件事：**能改什么**（只有非语义事实）、**写不进去时会不会留假事实**（拒收 + 无副作用）。
 */
const digest = (text) => createHash('md5').update(text).digest('hex');

await ok('G1 允许的字段：patched 生效，且改不动情形', async () => {
	const task = await store.createTask({ goal: '补事实', agent: 'agent-dev', parent: { sessionId: 'web-main' } });
	await store.transition(task.id, 'running', { sessionId: 's-g1' });
	const before = linesOf(task.id).length;
	await store.patchTask(task.id, {
		error: 'process-restart',
		timerAttached: false,
		timerTracked: true,
		budget: { maxMs: 60_000, maxTokens: 1_000 },
		isolation: { mode: 'worktree', reason: 'g1', write: true },
		startedAt: 1_234,
	});
	const view = await store.getTask(task.id);
	assert.equal(view.error, 'process-restart', 'error 是事实，允许补');
	assert.equal(view.timerAttached, false);
	assert.equal(view.timerTracked, true);
	assert.equal(view.budget.maxTokens, 1_000);
	assert.equal(view.isolation.mode, 'worktree');
	assert.equal(view.startedAt, 1_234);
	assert.equal(linesOf(task.id).length, before + 1, '一条允许的补丁只多一行');
	assert.equal(view.status, 'running', 'patched 不推情形（只有状态事件能改）');
	assert.equal(view.exec, 'running');
});

await ok('G2 禁止的字段：追加被拒（E_PATCH_FIELD）且**无副作用**（行数 / md5 都不变）', async () => {
	const task = await store.createTask({ goal: '禁字段', agent: 'agent-dev', parent: { sessionId: 'web-main' } });
	await store.transition(task.id, 'running', { sessionId: 's-g2' });
	const before = readFileSync(fileOf(task.id), 'utf8');
	const cases = [
		['status', 'done'],
		['outcome', 'done'],
		['debt', null],
		['exec', 'none'],
		['sessionId', 's-evil'],
		['closed', 'done'],
		['closedAt', 1],
	];
	for (const [key, value] of cases) {
		const error = await rejectionCode(() => store.patchTask(task.id, { [key]: value }), 'E_PATCH_FIELD');
		assert.match(String(error.message), new RegExp(key), `${key} 的报错要点名这个字段：${error.message}`);
	}
	// 换一条路（直接 append）也一样被拦：唯一写入口就这一道关。
	await rejectionCode(
		() => store.appendTaskEvent(task.id, { kind: 'patched', at: Date.now(), by: 'system', fields: { status: 'done' } }),
		'E_PATCH_FIELD',
	);
	assert.equal(linesOf(task.id).length, before.trimEnd().split('\n').length, '被拒的补丁不许多一行');
	assert.equal(readFileSync(fileOf(task.id), 'utf8'), before, '被拒的补丁一个字节都不许落盘');
	assert.equal(digest(readFileSync(fileOf(task.id), 'utf8')), digest(before), 'md5 不变（内容也没被改写）');
	const after = await store.getTask(task.id);
	assert.equal(after.status, 'running', '情形没被假事实带歪');
	assert.equal(after.sessionId, 's-g2', '会话归属没被改');
});

await ok('G3 result（交卷正文）：可以补内容，但改不动情形（情形只认 reported / closed）', async () => {
	const task = await store.createTask({ goal: '交卷正文', agent: 'agent-dev', parent: { sessionId: 'web-main' } });
	await store.transition(task.id, 'running', { sessionId: 's-g3' });
	// 为什么要留这条口子：`exhausted + 正文` / `interrupted + 正文` 这两种真形态只能靠它补（迁移也是这么写）。
	await store.patchTask(task.id, {
		result: { outcome: 'done', did: '稿子在手上', how: 'h', pitfalls: [], tools: [], evidence: [] },
	});
	const after = await store.getTask(task.id);
	assert.equal(after.result.did, '稿子在手上', '正文补得进去（`hub_accept` / 读侧提示要读它）');
	assert.equal(after.status, 'running', '正文不是交卷：情形仍由 reported / closed 事件推');
	assert.equal(after.outcome, null, '落地结果没被正文带走');
	assert.deepEqual(after.debt.actions, ['execute'], '欠账还是「干活」');
	// 想改落地的，得走事件；写进 patched 会被拒（G2 已验）。
	await rejectionCode(() => store.patchTask(task.id, { outcome: 'done' }), 'E_PATCH_FIELD');
	assert.equal((await store.getTask(task.id)).status, 'running');
});

await ok('G4 反向断言：fold 里没有「fields.status/outcome/debt/exec 覆盖派生状态」的分支', () => {
	const source = read('server/hub/task-fold.ts');
	const at = source.indexOf('function applyPatch');
	assert.ok(at > 0, '找不到 applyPatch');
	const apply = source.slice(at, at + 3000);
	for (const key of ['status', 'outcome', 'debt', 'exec', 'sessionId', 'closedAt']) {
		assert.doesNotMatch(apply, new RegExp(`fields\\.${key}\\b`), `applyPatch 不该有 fields.${key} 这个分支`);
	}
	assert.equal(typeof format.forbiddenPatchKeys, 'function', '缺少 task-format 的 forbiddenPatchKeys（写侧边界）');
	for (const key of ['status', 'outcome', 'debt', 'exec', 'sessionId', 'closed', 'closedAt']) {
		assert.ok(format.TASK_PATCH_FORBIDDEN.includes(key), `TASK_PATCH_FORBIDDEN 要含 ${key}`);
	}
	assert.ok(!format.TASK_PATCH_FIELDS.includes('sessionId'), '白名单里不该再有 sessionId（它走 started 事件）');
	// 就算有人手工把 status 写进日志，fold 也只认事件顺序：情形不变。
	const view = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }),
		{ kind: 'patched', at: 1_200, by: 'system', fields: { status: 'done', outcome: 'done', exec: 'none' } },
	]);
	assert.equal(view.status, 'running', 'patched 不许把 running 改成 done');
	assert.equal(view.outcome, null, 'patched 不许写落地结果');
	assert.equal(view.exec, 'running');
	// 读侧也不把禁字段收进视图（不静默「收下有假事实」）。
	assert.equal('status' in (format.normalizePatch({ status: 'done' }) ?? {}), false);
});

await ok('G5 读侧兼容：历史 migrated 行的 patched.result 仍读得出来（真语料 60 行）', () => {
	const view = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }),
		ev('reported', { did: '做了', how: '', pitfalls: [], tools: [], evidence: [] }, 1_200),
		ev('closing', { stage: 'merge' }, 1_250),
		ev('closed', { outcome: 'done' }, 1_300),
		{
			kind: 'patched',
			at: 1_400,
			by: 'migrated',
			fields: { result: { outcome: 'done', did: '真的做了', how: '', pitfalls: [], tools: [], evidence: [] } },
		},
	]);
	assert.equal(view.result.did, '真的做了', '历史行（迁移写进来的正文）仍要读出来');
	assert.equal(view.status, 'done', '补记正文不改情形');
});

await ok('G6 文档：`patched` 的能力边界写清了（能改什么 / 谁写 / 被禁 / 为什么不是第二真相）', () => {
	const doc = read('docs/hub-task-storage.md');
	const at = doc.indexOf('`patched` 的能力边界');
	assert.ok(at > 0, '文档要有「patched 的能力边界」一节');
	const section = doc.slice(at, at + 4000);
	assert.ok(Array.isArray(format.TASK_PATCH_FORBIDDEN), '缺少 task-format 的 TASK_PATCH_FORBIDDEN（写侧禁收列表）');
	for (const key of format.TASK_PATCH_FORBIDDEN) {
		assert.ok(section.includes(`\`${key}\``), `文档要点名被禁字段 \`${key}\``);
	}
	assert.ok(section.includes('E_PATCH_FIELD'), '文档要说清被禁字段会抛 E_PATCH_FIELD');
	assert.ok(section.includes('applyPatch'), '文档要说清 fold 里没有改情形的分支');
	for (const writer of ['`transition()`', '`patchTask()`', '`markReportNudged()`']) {
		assert.ok(section.includes(writer), `文档要点名写入口 ${writer}`);
	}
});

/* ------------------------------ F. 端到端 ------------------------------ */

function freePort() {
	return new Promise((resolvePort, reject) => {
		const srv = createServer();
		srv.once('error', reject);
		srv.listen(0, '127.0.0.1', () => {
			const { port } = srv.address();
			srv.close(() => resolvePort(port));
		});
	});
}

await ok('F 隔离实例：/api/hub 的任务带 exec / debt / final / why（依据行是真行号）', async () => {
	const e2eDir = join(sandbox, 'e2e');
	const e2eHub = join(e2eDir, 'hub');
	const e2eTasks = join(e2eHub, 'tasks');
	mkdirSync(e2eTasks, { recursive: true });
	// 夹具：一个「等验收」的任务（reported），why 必须指回它的两行事件。
	await writeTaskFixture(e2eTasks, { id: 't-e2e-0001', status: 'reported', goal: '端到端', agent: 'agent-dev', parent: { sessionId: 'web-e2e' } });
	const port = await freePort();
	const token = 'task-fold-test-token';
	const child = spawn(process.execPath, ['server/index.ts'], {
		cwd: root,
		env: {
			...process.env,
			PORT: String(port),
			HOST: '127.0.0.1',
			PI_ACCESS_TOKEN: token,
			PI_RUNTIME_DIR: e2eDir,
			PI_HUB_DIR: e2eHub,
			PI_MCP: '0',
			PI_HUB_STARTUP_RECOVER: 'off',
			PI_HUB_AUTO_RESUME: 'off',
		},
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	let ready = false;
	child.stdout.on('data', (chunk) => {
		if (String(chunk).includes('turn-pi listening')) ready = true;
	});
	const started = Date.now();
	while (!ready && Date.now() - started < 20_000) await new Promise((r) => setTimeout(r, 100));
	try {
		assert.ok(ready, '隔离实例没起来（20s）');
		const res = await fetch(`http://127.0.0.1:${port}/api/hub`, { headers: { cookie: `pi_access=${token}` } });
		assert.equal(res.status, 200);
		const body = await res.json();
		const row = (body.tasks ?? []).find((task) => task.id === 't-e2e-0001');
		assert.ok(row, `/api/hub 要列出这个任务：${JSON.stringify(body).slice(0, 300)}`);
		assert.equal(row.status, 'reported', '投影标签');
		assert.equal(row.exec, 'none', 'fold 的 exec 要下发');
		assert.equal(row.final, null, '还没落地');
		assert.equal(row.debt.owedBy, 'main');
		assert.deepEqual(row.debt.actions, ['accept']);
		assert.ok(Array.isArray(row.why?.facts) && row.why.facts.length >= 1, 'why 要带依据行');
		assert.match(row.why.summary, /欠 main 的 accept/, row.why.summary);
		// 依据行是真行号：指的那一行在盘上存在、且是它说的那条事件。
		const lines = readFileSync(join(e2eTasks, 't-e2e-0001.jsonl'), 'utf8').trimEnd().split('\n');
		for (const fact of row.why.facts) {
			const parsed = JSON.parse(lines[fact.event - 1]);
			assert.equal(parsed.kind, fact.kind, `why 指的第 ${fact.event} 行应该是 ${fact.kind}`);
		}
	} finally {
		child.kill('SIGTERM');
		await new Promise((r) => setTimeout(r, 200));
	}
});

/* ------------------------------ 收尾 ------------------------------ */

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) console.error(`hub-task-fold check: ${failures.length} 项失败`);
await reportGate({
	name: 'check-hub-task-fold',
	status: failures.length ? 'failed' : 'passed',
	exitCode: failures.length ? 1 : 0,
	reason: failures.length
		? `失败 ${failures.length} 项：${failures.join('；')}`
		: '任务侧事件日志 + fold：映射表 / 只追加 / 迁移 / 消费方改窄 / why / 端到端',
	details: { failures },
});
