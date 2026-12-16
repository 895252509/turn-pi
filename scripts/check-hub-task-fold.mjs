#!/usr/bin/env node
/**
 * 回归检查：任务侧是**事件日志 + fold**（P1 最小核心：7 状态 / 11 事件）。
 *
 *   node scripts/check-hub-task-fold.mjs
 *
 * 守住的边界（改一条就在这里加一条；红过之后再变绿才算数）：
 *
 *  A. fold 是纯函数、零 IO：7 个公开状态 ↔ (waitingFor, closing, interrupted, final) 的映射表
 *     逐行对得上；11 种事件一个不多一个不少；非法事件顺序抛 `E_EVENT_ORDER`
 *     （`queued → waiting` / `done → started` / `waiting → waiting` / `closed(done)` 无收尾标记）；
 *     `waitingFor.since` = 开账时刻：`usage` / `patched` / `turn` 不刷新（A6–A7）；
 *     `resumed.lostMs` 只是审计值：不进 `facts`、不改任何一维投影，未知时 `null` 不是 0（A8–A9）；
 *  B. 磁盘上**没有 status 字段**：只追加（旧行字节不变）、重载后视图一致、非法迁移不落盘；
 *  C. 迁移（`migrate-hub-minimal-tasks.mjs`）：默认 dry-run 与显式 `--dry-run`、`--yes` 才写、
 *     幂等、备份到 `runtime/.migration-backup-<ts>/`、合成行 `by:'migrated'`、旧事件逐条翻译（§G.1）、
 *     旧合法边 blocked/exhausted→closing 补合成 resumed、混合好坏任务失败停（不写半份、不建备份）；
 *     新旧格式靠 `created.v:2` **版本标记**判（只跳带 `v:2` 的文件，kind 重合的旧日志一律走旧翻译）；
 *     C6 用基线 9753478 的合法表 BFS 穷举回放（语义断言不只比 status，closing / interrupted 也对）；
 *  D. 消费方改窄：archive-guard / plan-hints / closing / accept / cascade / web 不再引用
 *     debt / exec / outcome 三元组与 waitingOn；
 *  E. 文档：`docs/known-issues.md` 的公开状态映射表与 fold 的值域一致；
 *  F. 端到端：隔离实例的 `/api/hub` 里任务带 `status` / `waitingFor` / `final` / `why`（依据行是真实行号）；
 *  G. `patched` 的能力边界：能改什么（只有非语义事实）、写不进去时会不会留假事实（拒收 + 无副作用）。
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
import { fileURLToPath, pathToFileURL } from 'node:url';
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
 * 为什么包一层：模块不存在时「先红」要红在一句人话上，而不是一段 `ERR_MODULE_NOT_FOUND` 栈。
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
const REPORTED = { did: '做了', how: '这么做的', pitfalls: [], tools: [], evidence: [] };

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
 * 每个公开状态一行：最小合法事件序列 → **必须**落在表里那一格。
 * 这张表就是 `docs/known-issues.md`「门禁对齐表 · 任务公开状态」的机器版（E 段再对一次文档）。
 */
const SEQUENCES = {
	queued: [],
	running: [ev('started', { sessionId: 's-1' })],
	// waiting 的四种细分 + 内部标记（序列 → 期望投影在 A2 的表里逐行给）。
	waitingSend: [ev('started', { sessionId: 's-1' }), ev('waiting', { waitingFor: { by: 'main', action: 'send' } }, 1_200)],
	waitingAnswer: [ev('started', { sessionId: 's-1' }), ev('waiting', { waitingFor: { by: 'user', action: 'answer' }, requestId: 'b-1' }, 1_200)],
	waitingDecide: [ev('started', { sessionId: 's-1' }), ev('waiting', { waitingFor: { by: 'user', action: 'decide', reason: '要人决定' } }, 1_200)],
	waitingInterrupted: [ev('started', { sessionId: 's-1' }), ev('session_lost', { ref: 'process-restart' }, 1_200)],
	waitingExhausted: [ev('started', { sessionId: 's-1' }), ev('waiting', { waitingFor: { by: 'main', action: 'decide', reason: 'legacy-exhausted' } }, 1_200)],
	reported: [ev('started', { sessionId: 's-1' }), ev('reported', REPORTED, 1_200)],
	closing: [ev('started', { sessionId: 's-1' }), ev('reported', REPORTED, 1_200), ev('closing', { stage: 'merge' }, 1_300)],
	done: [ev('started', { sessionId: 's-1' }), ev('reported', REPORTED, 1_200), ev('closing', { stage: 'merge' }, 1_300), ev('closed', { outcome: 'done' }, 1_400)],
	failed: [ev('started', { sessionId: 's-1' }), ev('closed', { outcome: 'failed' }, 1_200)],
	cancelled: [ev('started', { sessionId: 's-1' }), ev('closed', { outcome: 'cancelled' }, 1_200)],
};

await ok('A2 7 个公开状态 ↔ (waitingFor, closing, interrupted, final) 全域映射（一个不漏）', () => {
	const expected = {
		queued: { status: 'queued', waitingFor: null, closing: false, interrupted: false, final: null },
		running: { status: 'running', waitingFor: null, closing: false, interrupted: false, final: null },
		waitingSend: { status: 'waiting', waitingFor: { by: 'main', action: 'send' }, closing: false, interrupted: false, final: null },
		waitingAnswer: { status: 'waiting', waitingFor: { by: 'user', action: 'answer' }, closing: false, interrupted: false, final: null },
		waitingDecide: { status: 'waiting', waitingFor: { by: 'user', action: 'decide' }, closing: false, interrupted: false, final: null },
		waitingInterrupted: { status: 'waiting', waitingFor: { by: 'system', action: 'resume' }, closing: false, interrupted: true, final: null },
		waitingExhausted: { status: 'waiting', waitingFor: { by: 'main', action: 'decide' }, closing: false, interrupted: false, final: null },
		reported: { status: 'reported', waitingFor: null, closing: false, interrupted: false, final: null },
		closing: { status: 'running', waitingFor: null, closing: true, interrupted: false, final: null },
		done: { status: 'done', waitingFor: null, closing: false, interrupted: false, final: 'done' },
		failed: { status: 'failed', waitingFor: null, closing: false, interrupted: false, final: 'failed' },
		cancelled: { status: 'cancelled', waitingFor: null, closing: false, interrupted: false, final: 'cancelled' },
	};
	assert.deepEqual(
		[...fold.TASK_SITUATIONS],
		['queued', 'running', 'waiting', 'reported', 'done', 'failed', 'cancelled'],
		'公开状态就是这 7 个（多一个少一个都是没收敛）',
	);
	assert.deepEqual(
		[...fold.TASK_EVENT_KINDS],
		['created', 'started', 'waiting', 'resumed', 'reported', 'closing', 'closed', 'session_lost', 'usage', 'turn', 'patched'],
		'事件就是这 11 种（旧 froze/thawed/asked/answered/blocked/unblocked/budget_* 都不该在）',
	);
	for (const [name, shape] of Object.entries(expected)) {
		const view = fold.foldTask([base, ...SEQUENCES[name]]);
		assert.equal(view.status, shape.status, `${name}：序列推出来的公开状态不对`);
		assert.equal(view.closing, shape.closing, `${name} 的 closing 标记`);
		assert.equal(view.interrupted, shape.interrupted, `${name} 的 interrupted 标记`);
		// fold 视图不存 final（task-view.ts 才派生）：终态 = status 本身。
		assert.equal(fold.isTerminal(view) ? view.status : null, shape.final, `${name} 的 final`);
		if (shape.waitingFor === null) assert.equal(view.waitingFor, null, `${name} 不该挂着等待语义`);
		else {
			assert.ok(view.waitingFor, `${name} 必须答得出在等谁（零号原则）`);
			assert.equal(view.waitingFor.by, shape.waitingFor.by, `${name} 的 waitingFor.by`);
			assert.equal(view.waitingFor.action, shape.waitingFor.action, `${name} 的 waitingFor.action`);
		}
		// 旧 debt 的同义物：obligation() 答得出「现在该谁动什么」。
		const owed = fold.obligation(view);
		if (shape.status === 'queued' || shape.final) assert.equal(owed, null, `${name} 不欠任何动作`);
		else assert.ok(owed, `${name} 的 obligation 不能是 null`);
	}
	// 迁移期的旧「预算烧完」：obligation 仍是 decide，但 owes(budget) 认这个遗留别名（P2 删预算时一并清）。
	const exhausted = fold.foldTask([base, ...SEQUENCES.waitingExhausted]);
	assert.equal(fold.owes(exhausted, 'budget'), true, 'legacy-exhausted 要认旧 budget 别名');
});

await ok('A3 非法事件顺序抛 E_EVENT_ORDER（不猜、不静默忽略）', async () => {
	const cases = [
		['queued → reported', [base, ev('reported', REPORTED)]],
		['done → started', [base, ...SEQUENCES.done, ev('started', { sessionId: 's-1' })]],
		['waiting → waiting（等两份答案）', [base, ...SEQUENCES.waitingAnswer, ev('waiting', { waitingFor: { by: 'main', action: 'send' } }, 1_300)]],
		['closed(done) 无收尾标记', [base, ev('started', { sessionId: 's-1' }), ev('closed', { outcome: 'done' }, 1_200)]],
		['第一行不是 created', [{ ...base, kind: 'started' }]],
		['不认识的 kind', [base, { kind: 'teleported', at: 1_100, by: 'system' }]],
	];
	for (const [name, events] of cases) {
		const error = await rejectionCode(() => fold.foldTask(events), 'E_EVENT_ORDER');
		assert.match(String(error.message), /事件顺序|第一行/, `${name} 的报错要说清是哪一行`);
	}
	// `closed(done)` 无标记的报错要点名真正的原因（不是笼统的「不认识 closed」）。
	const doneError = await rejectionCode(
		() => fold.foldTask([base, ev('started', { sessionId: 's-1' }), ev('closed', { outcome: 'done' }, 1_200)]),
		'E_EVENT_ORDER',
	);
	assert.match(String(doneError.message), /收尾标记/, `closed(done) 的报错要说「没有收尾标记」：${doneError.message}`);
	// 对照：合法边都认（`queued → waiting` 级联暂停 / `reported → reported` / `waiting → resumed` / `waiting → reported`）。
	const queuedPaused = fold.foldTask([base, ev('waiting', { waitingFor: { by: 'main', action: 'send', ref: 'pausedBy=t-root' } })]);
	assert.equal(queuedPaused.status, 'waiting', 'queued 被级联暂停可以转 waiting');
	assert.equal(queuedPaused.waitingFor.ref, 'pausedBy=t-root');
	fold.foldTask([base, ...SEQUENCES.reported, ev('reported', { did: '再来一次', how: '', pitfalls: [], tools: [], evidence: [] }, 1_300)]);
	const resumedWithSession = fold.foldTask([base, ...SEQUENCES.waitingSend, ev('resumed', { sessionId: 's-new' }, 1_300)]);
	assert.equal(resumedWithSession.sessionId, 's-new', 'resumed 可以带新会话（排队期暂停后恢复）');
	fold.foldTask([base, ...SEQUENCES.waitingDecide, ev('reported', REPORTED, 1_300)]);
});

await ok('A4 why：依据行 = 真实行号，末条说了当前等待语义', () => {
	const events = [base, ...SEQUENCES.waitingSend];
	const view = fold.foldTask(events);
	assert.deepEqual(view.why.facts.map((fact) => fact.event), [2, 3], 'started@2 + waiting@3');
	assert.equal(view.why.facts.at(-1).kind, 'waiting');
	assert.match(view.why.facts.at(-1).effect, /status|waitingFor/, '决定当前情形的是最后一条');
	assert.match(view.why.summary, /等 main 的 send/, view.why.summary);
	// 空日志 / 只有 created：没有依据行也是答案（不编）。
	assert.deepEqual(fold.foldTask([base]).why.facts, []);
	assert.match(fold.foldTask([base]).why.summary, /不欠任何动作|等系统起会话/);
});

await ok('A5 计时由事件现算：turn 起止 / 进等待结算 / session_lost 丢弃在飞轮次', () => {
	const view = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }, 1_100),
		ev('turn', { phase: 'start' }, 1_200),
		ev('turn', { phase: 'end' }, 1_800),
		ev('turn', { phase: 'start' }, 2_000),
		ev('waiting', { waitingFor: { by: 'main', action: 'send' } }, 2_500),
	]);
	// 进等待会把在飞那一轮结算掉：600 + 500。
	assert.equal(view.activeMs, 600 + 500, '结算两轮：600 +（进等待那一刻结算的）500');
	assert.equal(view.turnStartedAt, null, '进等待后不再有在飞轮次');
	assert.equal(view.startedAt, 1_100);
	// session_lost 丢掉在飞轮次（不算进 activeMs——停机时间算不清）。
	const lost = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }, 1_100),
		ev('turn', { phase: 'start' }, 1_200),
		ev('turn', { phase: 'end' }, 1_800),
		ev('turn', { phase: 'start' }, 2_000),
		ev('session_lost', { ref: 'process-restart' }, 2_500),
	]);
	assert.equal(lost.activeMs, 600, 'session_lost 只保留已结算的 600，在飞的 500 丢掉');
	assert.equal(lost.turnStartedAt, null);
	// P1 没有暂停计时：视图里不该再有 pausedMs / pausedAt。
	assert.equal('pausedMs' in view, false, '视图不该再有 pausedMs');
	assert.equal('pausedAt' in view, false, '视图不该再有 pausedAt');
});

/* ---------------------- A6–A7. waitingFor.since = 开账时刻 ---------------------- */

await ok('A6 since = 开账时刻：后续 usage / patched / turn 事件不刷新它', () => {
	const view = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }, 1_100),
		ev('waiting', { waitingFor: { by: 'user', action: 'answer' }, requestId: 'b-1' }, 1_200),
		ev('usage', { tokens: null, calls: 1 }, 1_300),
		ev('patched', { fields: { nudgedAt: 1_400 } }, 1_400),
		ev('turn', { phase: 'start' }, 1_500),
	]);
	assert.equal(view.status, 'waiting');
	assert.equal(view.waitingFor.since, 1_200, 'since 该是 waiting 的开账时刻');
	assert.match(view.why.summary, /等 user 的 answer/, `summary 要说清在等谁，实际：${view.why.summary}`);
});

await ok('A7 重新开账：waiting → resumed → 再 waiting，since 变成新等待的开账时刻', () => {
	const view = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }, 1_100),
		ev('waiting', { waitingFor: { by: 'user', action: 'decide' } }, 1_200),
		ev('resumed', {}, 1_300),
		ev('waiting', { waitingFor: { by: 'main', action: 'send' } }, 1_400),
	]);
	assert.equal(view.status, 'waiting');
	assert.equal(view.waitingFor.action, 'send');
	assert.equal(view.waitingFor.since, 1_400, '新一笔等待，since 就是它的开账时刻');
	// resumed 自己不改情形（waiting → running）：单独验一条「resumed 后 running、无等待语义」。
	const running = fold.foldTask([base, ev('started', { sessionId: 's-1' }, 1_100), ev('waiting', { waitingFor: { by: 'main', action: 'send' } }, 1_200), ev('resumed', {}, 1_300)]);
	assert.equal(running.status, 'running');
	assert.equal(running.waitingFor, null, '恢复后等待语义清空');
	assert.deepEqual(running.why.facts.map((fact) => fact.event), [2, 3, 4], 'started / waiting / resumed 都改了情形，都要进依据行');
});

await ok('A8 会话丢了再续跑：waitingFor 停在 session_lost 那一刻的 {system, resume}', () => {
	const view = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }, 1_100),
		ev('session_lost', { ref: 'process-restart' }, 1_200),
	]);
	assert.equal(view.status, 'waiting');
	assert.equal(view.interrupted, true);
	assert.deepEqual({ by: view.waitingFor.by, action: view.waitingFor.action }, { by: 'system', action: 'resume' });
	assert.equal(view.waitingFor.since, 1_200, 'since 停在 session_lost 那一刻');
});

await ok('A9 `lostMs` 不进投影：带数字 / 带 null 与不带，情形、等待语义、依据行、历史完全相同', () => {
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
	// 对比面按验收要求来：status / waitingFor / closing / interrupted / final / why / history。
	const projection = (view) => ({
		status: view.status,
		waitingFor: view.waitingFor,
		closing: view.closing,
		interrupted: view.interrupted,
		final: view.final,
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
});

await ok('A10 格式层：`lostMs` 收非负数与 null；坏值一律落成 null（绝不 0）；缺省不补字段', () => {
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

await ok('A11 interrupted 标记的生命周期：reported / closed 后清掉（不再是「等续跑」）', () => {
	// 重启恢复：session_lost → reported（worker 停机前把卷交了）→ 不该再显示「等续跑」。
	const reported = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }),
		ev('session_lost', { ref: 'process-restart' }, 1_200),
		ev('reported', REPORTED, 1_300),
	]);
	assert.equal(reported.status, 'reported');
	assert.equal(reported.interrupted, false, 'reported 后 interrupted 必须清（否则 hints/canCancel 全错）');
	// session_lost → closed(cancelled)：终态也不该挂着 interrupted。
	const cancelled = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }),
		ev('session_lost', { ref: 'process-restart' }, 1_200),
		ev('closed', { outcome: 'cancelled' }, 1_300),
	]);
	assert.equal(cancelled.status, 'cancelled');
	assert.equal(cancelled.interrupted, false, 'closed 后 interrupted 必须清');
	// 对照：只有停在 waiting 且 interrupted 时才是 true。
	const stuck = fold.foldTask([base, ev('started', { sessionId: 's-1' }), ev('session_lost', { ref: 'process-restart' }, 1_200)]);
	assert.equal(stuck.interrupted, true, '停在 waiting+interrupted 时标记要在');
});

await ok('A12 收尾流水线在跑时拒收 reported（不造「待验收 + 收尾中」的矛盾现场）', async () => {
	// reported → closing → reported：旧基线会接受且 closing 残留；新 fold 必须拒。
	const error = await rejectionCode(
		() => fold.foldTask([base, ...SEQUENCES.reported, ev('closing', {}, 1_300), ev('reported', REPORTED, 1_400)]),
		'E_EVENT_ORDER',
	);
	assert.match(String(error.message), /收尾流水线在跑时不能再交卷/, `报错要说清原因：${error.message}`);
	// 对照：终态后的迟到交卷不受影响（closed 已把标记清掉）。
	fold.foldTask([base, ...SEQUENCES.reported, ev('closing', {}, 1_300), ev('closed', { outcome: 'done' }, 1_400), ev('reported', REPORTED, 1_500)]);
});

await ok('A13 waitingFor.reason 不写进 error：暂停不是报错，也不覆盖原有 error', () => {
	// 暂停（reason=主脑暂停）：error 必须是 null——UI 不该把暂停显成红字报错。
	const paused = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }),
		ev('waiting', { waitingFor: { by: 'main', action: 'send', reason: '主脑暂停' } }, 1_200),
	]);
	assert.equal(paused.error, null, '暂停原因不是 error');
	// 原有 error 不被覆盖（error 只由显式补丁写）。
	const withError = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }),
		ev('patched', { fields: { error: '原错误' } }, 1_200),
		ev('waiting', { waitingFor: { by: 'main', action: 'send', reason: '主脑暂停' } }, 1_300),
	]);
	assert.equal(withError.error, '原错误', 'waiting 不许覆盖已有 error');
	// legacy-exhausted 同理：reason 进 waitingFor，不进 error。
	const exhausted = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }),
		ev('waiting', { waitingFor: { by: 'main', action: 'decide', reason: 'legacy-exhausted' } }, 1_200),
	]);
	assert.equal(exhausted.error, null);
	assert.equal(exhausted.waitingFor.reason, 'legacy-exhausted');
});

await ok('A14 reported 自何时 = 本轮有效交卷事件时刻：后续事实事件不漂移，打回再交用新轮', () => {
	const reportAt = 1_700_000_000_007;
	const assertStartsAt = (label, view, at, noiseAt, forbidden) => {
		assert.ok(view.why.summary.includes(`自 ${new Date(at).toISOString()}`), `${label}：自何时要用交卷事件时刻 ${new Date(at).toISOString()}，实际：${view.why.summary}`);
		assert.equal(view.why.summary.includes(new Date(noiseAt).toISOString()), false, `${label}：后续事实事件 ${new Date(noiseAt).toISOString()} 不该成为起点`);
		for (const other of forbidden) {
			assert.equal(view.why.summary.includes(new Date(other).toISOString()), false, `${label}：不能用别的轮次时刻 ${new Date(other).toISOString()}`);
		}
	};
	// 同例：交卷 .007，后续 usage / turn / patched 在 .011（4ms 后）。
	const later = reportAt + 4;
	const reportThenFacts = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }, reportAt - 100),
		ev('reported', REPORTED, reportAt),
		ev('usage', { tokens: 10, calls: 1 }, later),
		ev('turn', { phase: 'start' }, later),
		ev('patched', { fields: { nudgedAt: later } }, later),
	]);
	assert.equal(reportThenFacts.status, 'reported');
	assert.equal(reportThenFacts.updatedAt, later, 'updatedAt 仍是最新事实事件的时间');
	assert.equal(reportThenFacts.resultFresh, true);
	assertStartsAt('4ms 同例', reportThenFacts, reportAt, later, []);
	assert.match(reportThenFacts.why.summary, /欠派发会话的 accept/, `reported 摘要要说清欠派发会话验收而不是只有 main：${reportThenFacts.why.summary}`);
	assert.doesNotMatch(reportThenFacts.why.summary, /欠 main 的 accept/, '直接派单下摘要不能误导只有 main 可验收');
	// 较大时间偏移：同一轮交卷后隔一天多再来事实事件，起点也不能被拉走。
	const farLater = reportAt + 26 * 60 * 60 * 1000 + 321;
	const reportThenFarFacts = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }, reportAt - 100),
		ev('reported', REPORTED, reportAt),
		ev('usage', { tokens: 20, calls: 2 }, farLater),
		ev('turn', { phase: 'end' }, farLater),
		ev('patched', { fields: { nudgedAt: farLater } }, farLater),
	]);
	assert.equal(reportThenFarFacts.status, 'reported');
	assert.equal(reportThenFarFacts.updatedAt, farLater);
	assert.equal(reportThenFarFacts.resultFresh, true);
	assertStartsAt('大时间偏移', reportThenFarFacts, reportAt, farLater, []);
	// 打回再交：旧报告保留为事实但 resultFresh=false；新轮用新交卷事件时刻。
	const rejected = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }, reportAt - 100),
		ev('reported', REPORTED, reportAt),
		ev('started', { sessionId: 's-1', ref: 'reject' }, reportAt + 10_000),
	]);
	assert.equal(rejected.status, 'running');
	assert.equal(rejected.resultFresh, false, '打回后旧报告不算本轮有效交卷');
	assert.equal(rejected.result?.did, '做了', '旧报告正文仍作为事实保留');
	const reReportedAt = reportAt + 20_000;
	const latestFactAt = reReportedAt + 99;
	const rework = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }, reportAt - 100),
		ev('reported', REPORTED, reportAt),
		ev('started', { sessionId: 's-1', ref: 'reject' }, reportAt + 10_000),
		ev('reported', { ...REPORTED, did: '重做' }, reReportedAt),
		ev('usage', { tokens: 20, calls: 2 }, reReportedAt + 77),
		ev('turn', { phase: 'end' }, reReportedAt + 88),
		ev('patched', { fields: { rejects: 1 } }, latestFactAt),
	]);
	assert.equal(rework.status, 'reported');
	assert.equal(rework.resultFresh, true);
	assert.equal(rework.result?.did, '重做');
	assertStartsAt('打回再交', rework, reReportedAt, latestFactAt, [reportAt]);
});

await ok('A15 责任展示：obligation 的 reported 归直接派发会话；closing 等待时 summary 说真实等待', () => {
	const reportedB = fold.foldTask([
		base,
		ev('started', { sessionId: 's-b' }, 1_100),
		ev('reported', REPORTED, 1_200),
	]);
	const reportedC = fold.foldTask([
		{ ...base, id: 't-fold-child', parentSessionId: 's-b-worker', parent: { taskId: 't-fold-parent' } },
		ev('started', { sessionId: 's-c' }, 1_100),
		ev('reported', REPORTED, 1_200),
	]);
	// A 主脑派 B、B 派 C：两个 reported 都只欠「直接派发会话」，obligation 不写成 main。
	for (const view of [reportedB, reportedC]) {
		assert.deepEqual(fold.obligation(view), { owedBy: 'dispatcher', actions: ['accept'] }, 'reported 欠直接派发会话的 accept');
		assert.match(view.why.summary, /欠派发会话的 accept/);
		assert.doesNotMatch(view.why.summary, /欠 main|等 main/, '不能把 direct dispatch 说成等 main');
	}
	// closing 还在（closing=true）但停下来等答案：真实等待优先，不能写「系统推进 merge/cleanup」。
	const waitingAnswer = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }, 1_100),
		ev('reported', REPORTED, 1_200),
		ev('closing', { stage: 'verify' }, 1_300),
		ev('waiting', { waitingFor: { by: 'main', action: 'answer', ref: 'req-1' } }, 1_400),
	]);
	assert.equal(waitingAnswer.status, 'waiting');
	assert.equal(waitingAnswer.closing, true, '收尾标记仍在');
	assert.match(waitingAnswer.why.summary, /等 main 的 answer/);
	assert.doesNotMatch(waitingAnswer.why.summary, /系统推进 merge\/cleanup/, '等待时不能说系统在自动推进');

	const waitingWorker = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }, 1_100),
		ev('reported', REPORTED, 1_200),
		ev('closing', { stage: 'merge' }, 1_300),
		ev('waiting', { waitingFor: { by: 'worker', action: 'decide', ref: 't-child', reason: 'closing:merge' } }, 1_400),
	]);
	assert.equal(waitingWorker.status, 'waiting');
	assert.equal(waitingWorker.closing, true);
	assert.match(waitingWorker.why.summary, /等 worker 的 decide（closing:merge）/);
	assert.doesNotMatch(waitingWorker.why.summary, /系统推进 merge\/cleanup/);

	// 对照：closing 且没等任何人时，才说系统在推进收尾。
	const closingOnly = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }, 1_100),
		ev('reported', REPORTED, 1_200),
		ev('closing', { stage: 'merge' }, 1_300),
	]);
	assert.match(closingOnly.why.summary, /收尾流水线中（系统推进 merge\/cleanup/);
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
	// 版本标记：新代码建的日志一律带 `v: 2`——迁移只跳过带它的文件（复审四：不靠 kind 名称猜新旧）。
	assert.equal(created.v, 2, '新代码写的 created 要带版本标记 v:2');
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
	await store.transition(task.id, 'waiting', { waitingFor: { by: 'main', action: 'answer', ref: 'b-1' } });
	const live = await store.getTask(task.id);
	await store.reloadTasks();
	const reloaded = await store.getTask(task.id);
	assert.deepEqual(
		{ status: reloaded.status, waitingFor: reloaded.waitingFor, closing: reloaded.closing, interrupted: reloaded.interrupted, final: reloaded.status },
		{ status: live.status, waitingFor: live.waitingFor, closing: live.closing, interrupted: live.interrupted, final: live.status },
		'重载后投影必须逐位相同',
	);
	assert.equal(reloaded.status, 'waiting');
	assert.equal(reloaded.waitingFor.action, 'answer');
});

await ok('B4 非法迁移被 fold 拦下（E_TRANSITION）且**没有**落盘', async () => {
	const task = await store.createTask({ goal: '非法', agent: 'agent-dev', parent: { sessionId: 'web-main' } });
	const before = readFileSync(fileOf(task.id), 'utf8');
	const error = await rejectionCode(() => store.transition(task.id, 'reported'), 'E_TRANSITION');
	assert.match(String(error.message), /不能从 queued 变成 reported/, String(error.message));
	assert.equal(readFileSync(fileOf(task.id), 'utf8'), before, '被拒绝的迁移不该写盘');
	await rejectionCode(() => store.transition(task.id, 'done'), 'E_TRANSITION');
	assert.equal(readFileSync(fileOf(task.id), 'utf8'), before, 'queued → done 同样不落盘');
	// running 上直接 closed(done)（无收尾标记）也被拒。
	await store.transition(task.id, 'running', { sessionId: 's-b4' });
	await rejectionCode(() => store.transition(task.id, 'done'), 'E_TRANSITION');
	assert.equal(linesOf(task.id).length, 2, 'created + started，被拒的 done 不落盘');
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

/* ------------------------------ C. 迁移（P1 最小核心） ------------------------------ */

const legacyDir = join(sandbox, 'legacy');
const legacyHub = join(legacyDir, 'hub');
const legacyTasks = join(legacyHub, 'tasks');
mkdirSync(legacyTasks, { recursive: true });

/** 旧事件日志（12 情形时代）：覆盖了 §G.1 的每一条翻译规则 + 两个「已删模型字段」。 */
const legacyEvents = [
	{ kind: 'created', at: 1_700_000_000_000, by: 'system', ref: 'created', id: 't-legacy-0001', goal: '旧的活', title: '旧任务', agent: 'agent-dev', parentSessionId: 'web-main', depth: 1, sessionId: 's-old', budget: { maxMs: 1_800_000, maxTokens: 200_000 } },
	{ kind: 'started', at: 1_700_000_010_000, by: 'system', sessionId: 's-old' },
	{ kind: 'asked', at: 1_700_000_020_000, by: 'worker', requestId: 'b-old', owedBy: 'main' },
	{ kind: 'answered', at: 1_700_000_030_000, by: 'main', requestId: 'b-old' },
	{ kind: 'patched', at: 1_700_000_040_000, by: 'system', fields: { pauseReason: '等人决定', budgetFlags: { overTokens: true } } },
	{ kind: 'froze', at: 1_700_000_050_000, by: 'system', pauseReason: '主脑要求暂停' },
	{ kind: 'thawed', at: 1_700_000_060_000, by: 'main', via: 'hub_send' },
	{ kind: 'budget_exhausted', at: 1_700_000_070_000, by: 'system', tokens: 200_001, limit: 200_000 },
	{ kind: 'reported', at: 1_700_000_080_000, by: 'worker', outcome: 'done', did: '稿子在手上', how: 'h', pitfalls: [], tools: [], evidence: [] },
	// 旧时代的直达落地：running → closed(done) 没有 closing —— 迁移要补合成 closing。
	{ kind: 'closed', at: 1_700_000_090_000, by: 'system', outcome: 'failed' },
];
writeFileSync(join(legacyTasks, 't-legacy-0001.jsonl'), `${legacyEvents.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
// 第二条夹具：旧 interrupted（session_lost）→ waiting + interrupted + session_lost。
const legacyInterrupted = [
	{ kind: 'created', at: 1_700_000_000_000, by: 'system', id: 't-legacy-0002', goal: '断掉的活', agent: 'agent-dev', parentSessionId: 'web-main', sessionId: 's-old2' },
	{ kind: 'started', at: 1_700_000_010_000, by: 'system', sessionId: 's-old2' },
	{ kind: 'session_lost', at: 1_700_000_020_000, by: 'system', ref: 'process-restart' },
];
writeFileSync(join(legacyTasks, 't-legacy-0002.jsonl'), `${legacyInterrupted.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');

const migrateScript = join(root, 'scripts/migrate-hub-minimal-tasks.mjs');
const runMigrate = (extraArgs = []) => {
	const out = spawnSync(process.execPath, [migrateScript, ...extraArgs], {
		env: { ...process.env, PI_RUNTIME_DIR: legacyDir, PI_HUB_DIR: legacyHub },
		encoding: 'utf8',
	});
	return { code: out.status, out: `${out.stdout ?? ''}${out.stderr ?? ''}` };
};
/** 新 CLI 回归一律先清掉继承的 PI_*（只留测试显式给的），避免宿主路径混进来。 */
const cliEnv = (extra = {}) => {
	const env = {};
	for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('PI_')) env[key] = value;
	return { ...env, ...extra };
};
const runCli = (script, args, extraEnv = {}) => {
	const out = spawnSync(process.execPath, [script, ...args], { env: cliEnv(extraEnv), encoding: 'utf8' });
	return { code: out.status, out: `${out.stdout ?? ''}${out.stderr ?? ''}` };
};
function hashTree(dir) {
	const out = {};
	const walk = (rel) => {
		for (const entry of readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const child = rel ? join(rel, entry.name) : entry.name;
			const path = join(dir, child);
			if (entry.isDirectory()) walk(child);
			else if (entry.isFile()) out[child] = createHash('sha256').update(readFileSync(path)).digest('hex');
		}
	};
	walk('');
	return out;
}

await ok('C1 迁移默认 dry-run：一行都不写、备份目录都不建', () => {
	const result = runMigrate();
	assert.equal(result.code, 0, result.out);
	// 两条夹具都没有 `v:2` 版本标记 → 一律算旧日志要迁移（t-legacy-0002 虽然 kind 全是新模型也认识的，
	// 也不再按「identity 能过 fold = 新格式」跳过——复审四②：那会把 kind 重合的旧日志漏迁）。
	assert.match(result.out, /需要迁移 2/, result.out);
	assert.match(result.out, /已是新格式 0/, result.out);
	assert.match(result.out, /dry-run/, result.out);
	assert.equal(readdirSync(legacyTasks).filter((name) => name.endsWith('.jsonl')).length, 2, '不许多写文件');
	assert.equal(
		readFileSync(join(legacyTasks, 't-legacy-0001.jsonl'), 'utf8').trim(),
		legacyEvents.map((event) => JSON.stringify(event)).join('\n'),
		'dry-run 一个字都不许改',
	);
	assert.equal(readdirSync(legacyDir).filter((name) => name.startsWith('.migration-backup-')).length, 0, 'dry-run 不建备份目录');
});

await ok('C1b 显式 --dry-run：与默认 dry-run 同义（不写、不建备份）', () => {
	const result = runMigrate(['--dry-run']);
	assert.equal(result.code, 0, result.out);
	assert.match(result.out, /需要迁移 2/, result.out);
	assert.match(result.out, /dry-run/, result.out);
	assert.equal(
		readFileSync(join(legacyTasks, 't-legacy-0001.jsonl'), 'utf8').trim(),
		legacyEvents.map((event) => JSON.stringify(event)).join('\n'),
		'--dry-run 一个字都不许改',
	);
	assert.equal(readdirSync(legacyDir).filter((name) => name.startsWith('.migration-backup-')).length, 0, '--dry-run 不建备份目录');
});

await ok('C2 --yes 才写：备份到 .migration-backup-<ts> + 逐条翻译（§G.1）+ 合成行 by:migrated', () => {
	const result = runMigrate(['--yes']);
	assert.equal(result.code, 0, result.out);
	assert.match(result.out, /已写 2 个任务/, result.out);
	const backups = readdirSync(legacyDir).filter((name) => name.startsWith('.migration-backup-'));
	assert.equal(backups.length, 1, `要留一份备份目录：${readdirSync(legacyDir).join(',')}`);
	const backupFiles = readdirSync(join(legacyDir, backups[0]));
	assert.equal(backupFiles.length, 2, '只备份真正写过的任务（两条夹具都没 v:2，都要重写补标记）');
	// 备份的就是原文。
	assert.equal(
		readFileSync(join(legacyDir, backups[0], 't-legacy-0001.jsonl'), 'utf8').trim(),
		legacyEvents.map((event) => JSON.stringify(event)).join('\n'),
		'备份 = 原文',
	);

	// 任务 1：翻译后的日志必须能被新 fold 读，且终局是 failed（旧终态保留）。
	const parsed = format.parseTaskEvents(readFileSync(join(legacyTasks, 't-legacy-0001.jsonl'), 'utf8'));
	assert.ok(parsed, '迁移产物必须能被 format 层解析');
	const view = fold.foldTask(parsed.events, { lines: parsed.lines });
	assert.equal(view.status, 'failed', '旧终态保留');
	assert.equal('budget' in parsed.events[0], false, 'created 上的 budget 字段要删');
	// 重写时补写版本标记（下次迁移只认它）。
	assert.equal(parsed.events[0].v, 2, '迁移重写的 created 要补写 v:2');
	// asked → waiting(answer, ref)；answered → resumed；froze → waiting(send)；thawed → resumed；
	// budget_exhausted → waiting(decide, legacy-exhausted)。
	const kinds = parsed.events.map((event) => event.kind);
	assert.deepEqual(
		kinds,
		['created', 'started', 'waiting', 'resumed', 'waiting', 'resumed', 'waiting', 'reported', 'closed'],
		`事件序列要逐条对上 §G.1：${kinds.join(',')}`,
	);
	const waits = parsed.events.filter((event) => event.kind === 'waiting');
	assert.deepEqual({ by: waits[0].waitingFor.by, action: waits[0].waitingFor.action, ref: waits[0].waitingFor.ref }, { by: 'main', action: 'answer', ref: 'b-old' });
	assert.equal(waits[1].waitingFor.action, 'send');
	assert.match(waits[1].waitingFor.reason, /主脑要求暂停/);
	assert.deepEqual({ by: waits[2].waitingFor.by, action: waits[2].waitingFor.action, reason: waits[2].waitingFor.reason }, { by: 'main', action: 'decide', reason: 'legacy-exhausted' });
	// 合成的翻译事件标 by:'migrated'；原样的事件保留原 by。
	for (const event of parsed.events) {
		if (['waiting', 'resumed'].includes(event.kind)) assert.equal(event.by, 'migrated', `${event.kind} 是翻译产物，要标 migrated`);
	}
	assert.equal(parsed.events[0].by, 'system', 'created 原样保留 by');
	// 旧 patched（只剩已删字段）整条删除：不在 kinds 里。
	assert.equal(kinds.filter((kind) => kind === 'patched').length, 0, '删空的 patched 事件要丢掉');

	// 任务 2：interrupted → waiting + interrupted 标记（session_lost 事件保留）；
	// 翻译只补了 v:2（序列不变）——kind 全是新模型也认识的旧日志也走旧翻译，不再被 identity 跳过。
	const parsed2 = format.parseTaskEvents(readFileSync(join(legacyTasks, 't-legacy-0002.jsonl'), 'utf8'));
	const view2 = fold.foldTask(parsed2.events, { lines: parsed2.lines });
	assert.equal(view2.status, 'waiting');
	assert.equal(view2.interrupted, true);
	assert.equal(view2.waitingFor.action, 'resume');
	assert.deepEqual(parsed2.events.map((event) => event.kind), ['created', 'started', 'session_lost'], 't-legacy-0002 的序列不变');
	assert.equal(parsed2.events[0].v, 2, 't-legacy-0002 的 created 补写了 v:2');
});

await ok('C2b --backup=<dir>：自定义备份目录真的生效（不是只写不读的 flag）', () => {
	// 复审（review-rework2.md 顺手修 2）：--backup 曾只解析不使用。现在 --backup=<dir>
	// 把整批原文备份到指定目录（相对路径按 runtime 解析），且不再建默认目录。
	// 自带夹具（froze，确实需要迁移）：否则此时所有夹具已迁完，0 变更不会建任何备份。
	const custom = join(sandbox, 'custom-backup');
	const one = [
		{ kind: 'created', at: 1_700_000_000_000, by: 'system', id: 't-legacy-0013', goal: '备份目录夹具', agent: 'agent-dev', parentSessionId: 'web-main' },
		{ kind: 'started', at: 1_700_000_000_001, by: 'system', sessionId: 's-old13' },
		{ kind: 'froze', at: 1_700_000_000_002, by: 'system', pauseReason: '暂停' },
	];
	writeFileSync(join(legacyTasks, 't-legacy-0013.jsonl'), `${one.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
	const result = runMigrate(['--yes', `--backup=${custom}`]);
	assert.equal(result.code, 0, result.out);
	assert.match(result.out, /已写 1 个任务/, result.out);
	assert.ok(existsSync(custom), '自定义备份目录要真建出来');
	assert.deepEqual(readdirSync(custom), ['t-legacy-0013.jsonl'], '备份的就是那条夹具的原文');
	assert.equal(
		readFileSync(join(custom, 't-legacy-0013.jsonl'), 'utf8'),
		`${one.map((event) => JSON.stringify(event)).join('\n')}\n`,
		'自定义目录里存的必须是原文（未翻译）',
	);
	assert.equal(
		readdirSync(legacyDir).filter((name) => name.startsWith('.migration-backup-')).length,
		1,
		'用了自定义目录就不该再建默认目录（C2 建的那个除外）',
	);
	rmSync(join(legacyTasks, 't-legacy-0013.jsonl'), { force: true });
	rmSync(custom, { recursive: true, force: true });
});

await ok('C3 迁移幂等：再跑一次 0 改动', () => {
	const before1 = readFileSync(join(legacyTasks, 't-legacy-0001.jsonl'), 'utf8');
	const before2 = readFileSync(join(legacyTasks, 't-legacy-0002.jsonl'), 'utf8');
	const result = runMigrate(['--yes']);
	assert.equal(result.code, 0, result.out);
	assert.match(result.out, /需要迁移 0/, result.out);
	assert.equal(readFileSync(join(legacyTasks, 't-legacy-0001.jsonl'), 'utf8'), before1, '幂等：内容不变');
	assert.equal(readFileSync(join(legacyTasks, 't-legacy-0002.jsonl'), 'utf8'), before2, '幂等：内容不变');
});

/* -------- 基线 9753478：真身 fold（自验）+ 合法表（仅供 C6 的 BFS 枚举） -------- */

// 复审（review-rework2.md 结论 1）：夹具本身必须先经**基线 fold** 判合法，否则测试空转。
// 第五轮复审：之前手抄的表只抄了 ALLOWED——assertBaselineLegal 的 closed 分支没查
// CLOSED_ALLOWED，反例 created,closed(done) 能过自验（queued 的 ALLOWED 含 closed），
// 而真实基线 fold 会拒（queued 的 CLOSED_ALLOWED 只有 failed/cancelled）。
// 现在改为从 git 历史抽 9753478 的**真身**（server/hub/task-fold.ts + 它唯一的依赖 util.ts）
// 落进沙箱再 import：合法性判定 = 真身，不存在第二份会漂移的抄表。下面的表
// **只用于驱动 C6 的 BFS 路径枚举**（生成器侧）；枚举出的每条夹具仍经真身 fold 自验，
// 表若与真身漂移，夹具会先红（红在生成器，不是实现）。
// 基线合法前缀的关键事实（生成器枚举时照这个走）：running 不认 closing；
// **reported / blocked / exhausted 认 closing**；closing 认 closing / blocked / session_lost / closed
// （**不认 reported**，reported 在 unblocked 回到 running 之后）；interrupted 只认 resumed / reported / closed。
const BASELINE_ALLOWED = {
	queued: ['started', 'session_lost', 'closed'],
	running: ['froze', 'asked', 'reported', 'blocked', 'budget_exhausted', 'resumed', 'session_lost', 'closed'],
	paused: ['thawed', 'session_lost', 'closed'],
	waiting: ['answered', 'session_lost', 'closed'],
	blocked: ['unblocked', 'closing', 'closed'],
	exhausted: ['budget_granted', 'reported', 'closing', 'session_lost', 'closed'],
	reported: ['reported', 'started', 'closing', 'session_lost', 'closed'],
	interrupted: ['resumed', 'reported', 'closed'],
	closing: ['closing', 'blocked', 'closed', 'session_lost'],
	done: ['reported'],
	failed: ['reported'],
	cancelled: ['reported'],
};
const BASELINE_NEXT = {
	started: 'running',
	resumed: 'running',
	answered: 'running',
	unblocked: 'running',
	budget_granted: 'running',
	thawed: 'running',
	froze: 'paused',
	asked: 'waiting',
	budget_exhausted: 'exhausted',
	blocked: 'blocked',
	session_lost: 'interrupted',
	closing: 'closing',
	reported: 'reported',
};
/** 基线 CLOSED_ALLOWED（9753478 task-fold.ts）：同一个 closed 事件，能落成什么跟情形有关。
 * 只供 C6 的 BFS 枚举 closed 的分叉；夹具自验走下面的真身 fold，不查这张表。 */
const BASELINE_CLOSED_ALLOWED = {
	queued: ['failed', 'cancelled'],
	running: ['done', 'failed', 'cancelled'],
	paused: ['failed', 'cancelled'],
	waiting: ['failed', 'cancelled'],
	blocked: ['failed', 'cancelled'],
	exhausted: ['cancelled'],
	reported: ['failed', 'cancelled'],
	closing: ['done', 'failed', 'cancelled'],
	interrupted: ['cancelled'],
	done: [],
	failed: [],
	cancelled: [],
};
/**
 * 基线 9753478 的**真身 fold**（ALLOWED + CLOSED_ALLOWED + applyEvent 的落点全在里面）：
 * 从 git 历史抽 server/hub/task-fold.ts 与它唯一的依赖 util.ts 落进沙箱再 import。
 * 抽不出来 = 环境不对（没 git / 历史不可达），直接判红退出，不静默降级回手抄表。
 */
const baselineDir = join(sandbox, 'baseline-fold');
mkdirSync(baselineDir, { recursive: true });
const baselineFoldErrors = [];
let baselineFoldTask = null;
try {
	for (const file of ['task-fold.ts', 'util.ts']) {
		const out = spawnSync('git', ['show', `9753478:server/hub/${file}`], { cwd: root, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 });
		if (out.status !== 0) throw new Error(`git show 9753478:server/hub/${file} 失败：${String(out.stderr).slice(0, 200)}`);
		writeFileSync(join(baselineDir, file), out.stdout);
	}
	baselineFoldTask = (await import(pathToFileURL(join(baselineDir, 'task-fold.ts')).href)).foldTask;
} catch (error) {
	baselineFoldErrors.push(String(error?.message ?? error));
}
if (baselineFoldErrors.length) {
	console.error(`FAIL: 基线 9753478 fold 抽不出来：${baselineFoldErrors.join('；')}`);
	await reportGate({
		name: 'check-hub-task-fold',
		status: 'failed',
		exitCode: 1,
		reason: `基线 9753478 fold 抽不出来：${baselineFoldErrors.join('；')}`,
		details: { baselineFoldErrors },
	});
	process.exit(1);
}

/** 夹具自验：真身 fold 拒收（E_EVENT_ORDER）= 不是旧合法序列，断言先红。 */
const assertBaselineLegal = (id, events) => {
	try {
		baselineFoldTask(events);
	} catch (error) {
		assert.equal(error?.code, 'E_EVENT_ORDER', `夹具 ${id} 的基线 fold 因别的原因报错：${error?.message ?? error}`);
		assert.fail(`夹具 ${id} 不是旧合法序列：基线 fold 拒收（${error.message}）——这不是旧日志，别拿它测迁移`);
	}
};

await ok('C4 旧合法边（closing 的进出）全部能翻：基线 9753478 判合法的序列才配当夹具', () => {
	const at = 1_700_000_000_000;
	const head = (id) => [
		{ kind: 'created', at, by: 'system', id, goal: '旧合法边', agent: 'agent-dev', parentSessionId: 'web-main' },
		{ kind: 'started', at: at + 1, by: 'system', sessionId: 's-old' },
	];
	const REPORT = { kind: 'reported', at: at + 9, by: 'worker', outcome: 'done', did: '交卷', how: 'h', pitfalls: [], tools: [], evidence: [] };
	// [id, 旧序列, 期望]。序列全部是基线 9753478 的合法边（下面的表逐夹具自验）。
	const fixtures = [
		// 归宿①：进了收尾并落成 done——翻译在 closed(done) 前补合成标记。
		['t-legacy-0003', [...head('t-legacy-0003'),
			{ kind: 'blocked', at: at + 2, by: 'system', owedBy: 'user', reason: '等决定' },
			{ kind: 'closing', at: at + 3, by: 'system' },
			{ kind: 'closed', at: at + 4, by: 'system', outcome: 'done' }],
			{ status: 'done', kinds: ['created', 'started', 'waiting', 'patched', 'resumed', 'closing', 'closed'] }],
		['t-legacy-0004', [...head('t-legacy-0004'),
			{ kind: 'budget_exhausted', at: at + 2, by: 'system' },
			{ kind: 'closing', at: at + 3, by: 'system' },
			{ kind: 'closed', at: at + 4, by: 'system', outcome: 'done' }],
			{ status: 'done', kinds: ['created', 'started', 'waiting', 'resumed', 'closing', 'closed'] }],
		// 归宿②-a：reported→closing 后 blocked 再 unblocked、再交卷：blocked 必须落 waiting（原因/错误保留），
		// unblocked 后继续可交卷；旧模型里的责任/恢复链不丢（不是把 blocked/unblocked 整段丢掉）。
		['t-legacy-0006', [...head('t-legacy-0006'),
			REPORT,
			{ kind: 'closing', at: at + 3, by: 'system' },
			{ kind: 'blocked', at: at + 4, by: 'system', owedBy: 'user', reason: '收尾卡住' },
			{ kind: 'unblocked', at: at + 5, by: 'system' },
			{ kind: 'reported', at: at + 6, by: 'worker', outcome: 'done', did: '再交' }],
			{ status: 'reported', kinds: ['created', 'started', 'reported', 'started', 'waiting', 'patched', 'resumed', 'patched', 'reported'] }],
		// 归宿②-b：blocked→closing→blocked→unblocked→reported：第二次 blocked 更新等待责任/原因（resumed→waiting），
		// 随后 unblocked 清 error、reported 再交卷。
		['t-legacy-0007', [...head('t-legacy-0007'),
			{ kind: 'blocked', at: at + 2, by: 'system', owedBy: 'main', reason: 'r' },
			{ kind: 'closing', at: at + 3, by: 'system' },
			{ kind: 'blocked', at: at + 4, by: 'system', owedBy: 'user', reason: '卡住' },
			{ kind: 'unblocked', at: at + 5, by: 'system' },
			REPORT],
			{ status: 'reported', kinds: ['created', 'started', 'waiting', 'patched', 'resumed', 'waiting', 'patched', 'resumed', 'patched', 'reported'] }],
		// 归宿②-c：exhausted→closing→blocked→unblocked→reported（同 ②-b）。
		['t-legacy-0008', [...head('t-legacy-0008'),
			{ kind: 'budget_exhausted', at: at + 2, by: 'system' },
			{ kind: 'closing', at: at + 3, by: 'system' },
			{ kind: 'blocked', at: at + 4, by: 'system', owedBy: 'user', reason: 'x' },
			{ kind: 'unblocked', at: at + 5, by: 'system' },
			REPORT],
			{ status: 'reported', kinds: ['created', 'started', 'waiting', 'resumed', 'waiting', 'patched', 'resumed', 'patched', 'reported'] }],
		// 归宿②-d：blocked→closing→blocked→closed(failed)：第二次 blocked 的责任/原因保留，waiting 认 failed。
		['t-legacy-0009', [...head('t-legacy-0009'),
			{ kind: 'blocked', at: at + 2, by: 'system', owedBy: 'user', reason: 'x' },
			{ kind: 'closing', at: at + 3, by: 'system' },
			{ kind: 'blocked', at: at + 4, by: 'system', owedBy: 'user', reason: 'y' },
			{ kind: 'closed', at: at + 5, by: 'system', outcome: 'failed' }],
			{ status: 'failed', kinds: ['created', 'started', 'waiting', 'patched', 'resumed', 'waiting', 'patched', 'closed'] }],
		// 归宿②-e / ②-f：closing 里 session_lost（旧合法）→ reported / resumed→reported。
		['t-legacy-0010', [...head('t-legacy-0010'),
			REPORT,
			{ kind: 'closing', at: at + 3, by: 'system' },
			{ kind: 'session_lost', at: at + 4, by: 'system', ref: 'process-restart' },
			REPORT],
			{ status: 'reported', kinds: ['created', 'started', 'reported', 'session_lost', 'reported'] }],
		['t-legacy-0011', [...head('t-legacy-0011'),
			REPORT,
			{ kind: 'closing', at: at + 3, by: 'system' },
			{ kind: 'session_lost', at: at + 4, by: 'system', ref: 'process-restart' },
			{ kind: 'resumed', at: at + 5, by: 'system', ref: 'auto-resume' },
			REPORT],
			{ status: 'reported', kinds: ['created', 'started', 'reported', 'session_lost', 'resumed', 'patched', 'reported'] }],
		// 复审四①：末尾补 closing 前，waitingOpen 必须已被 reported 清零（基线合法的 7 事件序列）。
		// 旧实现会给已离开 waiting 的日志多补一条 resumed，新 fold 的 reported 情形不认 → 整批 exit 1。
		['t-legacy-0014', [...head('t-legacy-0014'),
			{ kind: 'blocked', at: at + 2, by: 'system', owedBy: 'user', reason: '等决定' },
			{ kind: 'closing', at: at + 3, by: 'system' },
			{ kind: 'session_lost', at: at + 4, by: 'system', ref: 'process-restart' },
			REPORT,
			{ kind: 'closing', at: at + 10, by: 'system' }],
			{ status: 'running', closing: true, kinds: ['created', 'started', 'waiting', 'patched', 'session_lost', 'reported', 'closing'] }],
		// 复审四②：只用新模型也认识的 kind 的旧日志——没有 v:2 标记，必须走旧翻译、不被 identity 跳过；
		// 收尾里的 blocked 落 waiting（保留责任/原因/错误），unblocked 后续交卷。
		['t-legacy-0015', [...head('t-legacy-0015'),
			REPORT,
			{ kind: 'closing', at: at + 3, by: 'system' },
			{ kind: 'blocked', at: at + 4, by: 'system', owedBy: 'user', reason: '收尾卡住' },
			{ kind: 'unblocked', at: at + 5, by: 'system' },
			{ kind: 'reported', at: at + 6, by: 'worker', outcome: 'done', did: '再交' }],
			{ status: 'reported', closing: false, kinds: ['created', 'started', 'reported', 'started', 'waiting', 'patched', 'resumed', 'patched', 'reported'] }],
		// P7 复现 3：旧合法 reported→closing→blocked（结尾就是 blocked）必须落 waiting，
		// 保留责任（owedBy=main）、原因/错误（merge conflict）和恢复动作（decide）；closing=false，不自动继续收尾。
		['t-legacy-0018', [...head('t-legacy-0018'),
			REPORT,
			{ kind: 'closing', at: at + 3, by: 'system' },
			{ kind: 'blocked', at: at + 4, by: 'system', owedBy: 'main', reason: 'merge conflict' }],
			{ status: 'waiting', closing: false, kinds: ['created', 'started', 'reported', 'started', 'waiting', 'patched'] }],
		// 复审四②的实锤夹具：identity 路径真漏网的那种旧日志——kind 全是新模型也认识的，
		// 恒等翻译能过 fold（末尾不是 reported，躲得开 A12），旧实现（7ab3973）拿它跑
		// 「已是新格式」exit 0 跳过 → closing 残留 true；而旧语义里 session_lost 离开过收尾流水线，
		// 标记该丢。没有 v:2 版本标记时这类日志一律走旧翻译，closing=false。
		['t-legacy-0017', [...head('t-legacy-0017'),
			REPORT,
			{ kind: 'closing', at: at + 3, by: 'system' },
			{ kind: 'session_lost', at: at + 4, by: 'system', ref: 'process-restart' },
			{ kind: 'resumed', at: at + 5, by: 'system', ref: 'auto-resume' }],
			{ status: 'running', closing: false, kinds: ['created', 'started', 'reported', 'session_lost', 'resumed', 'patched'] }],
	];
	// 带 v:2 标记的新格式文件（新代码建的 / 迁移重写过的）：一律 skip，一个字节不改。
	const freshSource = [
		{ kind: 'created', at, by: 'system', ref: 'created', id: 't-newfmt-0001', goal: '新格式日志（带 v:2）', agent: 'agent-dev', parentSessionId: 'web-main', v: 2 },
		{ kind: 'started', at: at + 1, by: 'system', sessionId: 's-new' },
		{ kind: 'reported', at: at + 2, by: 'worker', outcome: 'done', did: '交卷', how: 'h', pitfalls: [], tools: [], evidence: [] },
		{ kind: 'closing', at: at + 3, by: 'system', stage: 'merge' },
	];
	// 负例：自验要真能红（第五轮复审）——created,closed(done) 在基线非法（queued 的
	// CLOSED_ALLOWED 只有 failed/cancelled，真身 fold 拒）；手抄表时代的实现在这里会漏过去。
	const negativeHead = [{ kind: 'created', at, by: 'system', ref: 'created', id: 't-negative-0001', goal: '负例', agent: 'agent-dev', parentSessionId: 'web-main' }];
	assert.throws(
		() => assertBaselineLegal('t-negative-0001', [...negativeHead, { kind: 'closed', at: at + 1, by: 'system', outcome: 'done' }]),
		(error) => error?.code === 'ERR_ASSERTION' && /不是旧合法序列/.test(String(error.message)),
		'created,closed(done) 必须被自验判非法（基线 queued 落不了 done）',
	);
	// 对照：同形但 outcome=failed 合法（queued 的 CLOSED_ALLOWED 含 failed）——自验不是一刀切地拒。
	assertBaselineLegal('t-negative-0002', [...negativeHead, { kind: 'closed', at: at + 1, by: 'system', outcome: 'failed' }]);
	for (const [id, events] of fixtures) {
		assertBaselineLegal(id, events);
		writeFileSync(join(legacyTasks, `${id}.jsonl`), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
	}
	writeFileSync(join(legacyTasks, 't-newfmt-0001.jsonl'), `${freshSource.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');

	const dry = runMigrate(['--dry-run']);
	assert.equal(dry.code, 0, `旧合法序列必须 0 error：${dry.out}`);
	assert.match(dry.out, /错误 0/, dry.out);
	// 12 条旧格式夹具都要迁移；C2 已迁的 2 条（带 v:2）+ 新格式夹具共 3 条 skip。
	assert.match(dry.out, /需要迁移 12/, dry.out);
	assert.match(dry.out, /已是新格式 3/, dry.out);

	const wrote = runMigrate(['--yes']);
	assert.equal(wrote.code, 0, wrote.out);
	// v:2 文件被 skip：一个字节都不改（skip = 不重写，不是「重写后碰巧一样」）。
	assert.equal(
		readFileSync(join(legacyTasks, 't-newfmt-0001.jsonl'), 'utf8'),
		`${freshSource.map((event) => JSON.stringify(event)).join('\n')}\n`,
		'带 v:2 的文件被跳过，一个字节都不改',
	);
	for (const [id, , expect] of fixtures) {
		const parsed = format.parseTaskEvents(readFileSync(join(legacyTasks, `${id}.jsonl`), 'utf8'));
		assert.ok(parsed, `${id} 迁移产物要能被 format 解析`);
		const view = fold.foldTask(parsed.events, { lines: parsed.lines });
		assert.equal(view.status, expect.status, `${id}：迁移后情形`);
		// 语义断言补强（复审四③）：不只比 status——旧情形不是收尾时 closing 必须是 false。
		assert.equal(view.closing, expect.closing ?? false, `${id}：旧情形不是收尾时新视图 closing 必须为 false`);
		assert.equal(parsed.events[0].v, 2, `${id}：迁移重写的 created 要补写版本标记 v:2`);
		const kinds = parsed.events.map((event) => event.kind);
		assert.deepEqual(kinds, expect.kinds, `${id} 的序列：${kinds.join(',')}`);
		// 归宿①的两条：合成标记齐（resumed + closing 都标 migrated）。
		if (expect.status === 'done') {
			const resume = parsed.events.find((event) => event.kind === 'resumed');
			assert.equal(resume.ref, 'migrated-resume-for-closing', `${id}：补的 resumed 要标明是合成的`);
			assert.equal(resume.by, 'migrated', `${id}：合成事件标 by:migrated`);
		}
		// 复审四②的夹具：kind 重合的旧日志确实走了旧翻译（blocked 翻成 waiting 而不是原样保留）。
		if (id === 't-legacy-0015') {
			assert.equal(kinds.includes('blocked'), false, 't-legacy-0015：旧 blocked 不该原样留在产物里');
		}
		if (id === 't-legacy-0018') {
			assert.equal(view.waitingFor?.by, 'main', 'reported→closing→blocked 要保留责任（owedBy=main）');
			assert.equal(view.waitingFor?.action, 'decide', '恢复动作是等决定');
			assert.equal(view.waitingFor?.reason, 'merge conflict', '原因保留在 waitingFor.reason');
			assert.equal(view.error, 'merge conflict', '错误保留在 error（旧 blocked 把 reason 写进 error）');
			assert.equal(view.closing, false, '离开收尾流水线后不能再挂着 closing');
			assert.equal(view.result?.did, '交卷', '旧报告正文仍是事实，不被丢掉');
		}
	}
	// 日志末尾还停在收尾里的（reported→closing，基线合法）：补发标记（UI 要显示「收尾中」）。
	const tail = [...head('t-legacy-0012'), REPORT, { kind: 'closing', at: at + 3, by: 'system' }];
	assertBaselineLegal('t-legacy-0012', tail);
	writeFileSync(join(legacyTasks, 't-legacy-0012.jsonl'), `${tail.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
	const tailRun = runMigrate(['--yes']);
	assert.equal(tailRun.code, 0, tailRun.out);
	const tailView = fold.foldTask(format.parseTaskEvents(readFileSync(join(legacyTasks, 't-legacy-0012.jsonl'), 'utf8')).events);
	assert.equal(tailView.status, 'running', '还停在收尾里的任务公开状态是 running（closing 把情形推回 running）');
	assert.equal(tailView.closing, true, '日志末尾要补发 closing 标记');
	for (const id of ['t-legacy-0003', 't-legacy-0004', 't-legacy-0006', 't-legacy-0007', 't-legacy-0008', 't-legacy-0009', 't-legacy-0010', 't-legacy-0011', 't-legacy-0012', 't-legacy-0014', 't-legacy-0015', 't-legacy-0017', 't-legacy-0018', 't-newfmt-0001']) {
		rmSync(fileOf(id), { force: true });
	}
});

await ok('C5 混合好坏任务 --yes：失败停——好任务不写、备份目录不建', () => {
	const at = 1_700_000_000_000;
	// 复审（review-rework.md 结论 2）：好任务必须**确实需要迁移**且排序在坏任务之前，
	// 否则「边翻边写」的旧实现也能让本用例绿（空转）。t-legacy-0000 排最前：
	// 旧实现第一遍就会先改写它并建备份目录 → 下面两条断言真红。
	const good = [
		{ kind: 'created', at, by: 'system', id: 't-legacy-0000', goal: '好的（需要迁移）', agent: 'agent-dev', parentSessionId: 'web-main' },
		{ kind: 'started', at: at + 1, by: 'system', sessionId: 's-old0' },
		{ kind: 'froze', at: at + 2, by: 'system', pauseReason: '主脑要求暂停' },
	];
	writeFileSync(join(legacyTasks, 't-legacy-0000.jsonl'), `${good.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
	const goodBefore = readFileSync(join(legacyTasks, 't-legacy-0000.jsonl'), 'utf8');
	// 坏的：reported 出现在 started 之前（翻不成合法序列）。
	writeFileSync(join(legacyTasks, 't-legacy-0005.jsonl'), `${[
		{ kind: 'created', at, by: 'system', id: 't-legacy-0005', goal: '坏的', agent: 'agent-dev', parentSessionId: 'web-main' },
		{ kind: 'reported', at: at + 1, by: 'worker', outcome: 'done', did: 'x' },
		{ kind: 'started', at: at + 2, by: 'system', sessionId: 's-old' },
	].map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
	const backupsBefore = readdirSync(legacyDir).filter((name) => name.startsWith('.migration-backup-')).length;

	const result = runMigrate(['--yes']);
	assert.equal(result.code, 1, `混合失败必须 exit 1：${result.out}`);
	assert.match(result.out, /需要迁移 1/, `本轮要有一个确实需要迁移的好任务：${result.out}`);
	assert.match(result.out, /整批没有写盘/, result.out);
	assert.match(result.out, /t-legacy-0005/, `报错要点名坏任务：${result.out}`);
	// 「不写半份」的判据：备份目录数没涨、需要迁移的好任务一个字节都没变。
	assert.equal(readdirSync(legacyDir).filter((name) => name.startsWith('.migration-backup-')).length, backupsBefore, '失败时不建备份目录');
	assert.equal(readFileSync(join(legacyTasks, 't-legacy-0000.jsonl'), 'utf8'), goodBefore, '失败时好任务也不许被写');
	rmSync(fileOf('t-legacy-0005'), { force: true });
	rmSync(fileOf('t-legacy-0000'), { force: true });
});

await ok('C5b 迁移路径隔离：显式 --runtime 不被 PI_HUB_DIR / PI_RUNTIME_DIR 等覆盖，诱饵树字节不变', () => {
	const at = 1_700_000_000_000;
	const seed = (dir, id) => {
		const tasks = join(dir, 'hub/tasks');
		mkdirSync(tasks, { recursive: true });
		const events = [
			{ kind: 'created', at, by: 'system', id, goal: '隔离夹具', agent: 'agent-dev', parentSessionId: 'web-main' },
			{ kind: 'started', at: at + 1, by: 'system', sessionId: `s-${id}` },
			{ kind: 'froze', at: at + 2, by: 'system', pauseReason: '暂停' },
		];
		writeFileSync(join(tasks, `${id}.jsonl`), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
	};
	const explicit = join(sandbox, 'iso-explicit');
	const decoy = join(sandbox, 'iso-decoy');
	seed(explicit, 't-iso-expl-0001');
	seed(decoy, 't-iso-decoy-0001');
	const decoyEnv = {
		PI_RUNTIME_DIR: decoy,
		PI_HUB_DIR: join(decoy, 'hub'),
		PI_AGENTS_DIR: join(decoy, 'agents'),
		PI_MAIN_AGENT_DIR: join(decoy, 'mainAgent'),
		PI_HUB_DECISIONS_DIR: join(decoy, 'hub/decisions'),
	};
	const decoyBefore = hashTree(decoy);
	const customBackup = join(sandbox, 'iso-custom-backup');
	const first = runCli(migrateScript, ['--runtime', explicit, '--yes', `--backup=${customBackup}`], decoyEnv);
	assert.equal(first.code, 0, first.out);
	assert.deepEqual(hashTree(decoy), decoyBefore, '诱饵树（环境指向的另一棵树）一个字节都不变');
	const migrated = JSON.parse(readFileSync(join(explicit, 'hub/tasks/t-iso-expl-0001.jsonl'), 'utf8').split('\n')[0]);
	assert.equal(migrated.v, 2, '显式目标树真的迁了');
	assert.deepEqual(readdirSync(customBackup), ['t-iso-expl-0001.jsonl'], '备份只落指定备份目录');
	assert.equal(readdirSync(explicit).filter((name) => name.startsWith('.migration-backup-')).length, 0, '指定备份目录时目标树不建默认备份');
	const afterFirst = hashTree(explicit);
	const redo = runCli(migrateScript, ['--runtime', explicit, '--yes', `--backup=${customBackup}`], decoyEnv);
	assert.equal(redo.code, 0, redo.out);
	assert.deepEqual(hashTree(explicit), afterFirst, '重跑幂等：目标树一字节不变');
	assert.deepEqual(readdirSync(customBackup), ['t-iso-expl-0001.jsonl'], '重跑无变更不再写备份');

	const explicit2 = join(sandbox, 'iso-explicit-default-backup');
	seed(explicit2, 't-iso-expl-0002');
	const second = runCli(migrateScript, ['--runtime', explicit2, '--yes'], decoyEnv);
	assert.equal(second.code, 0, second.out);
	const backups = readdirSync(explicit2).filter((name) => name.startsWith('.migration-backup-'));
	assert.equal(backups.length, 1, '默认备份只落在显式 runtime 内');
	assert.equal(readdirSync(join(explicit2, backups[0])).includes('t-iso-expl-0002.jsonl'), true);
	assert.deepEqual(hashTree(decoy), decoyBefore, '第二次显式迁移也不动诱饵树');
});

await ok('C5c 显式路径为空/缺值必须失败（--runtime / --task / --backup=）', () => {
	for (const args of [['--runtime'], ['--runtime='], ['--backup='], ['--task'], ['--task=']]) {
		const result = runCli(migrateScript, args);
		assert.notEqual(result.code, 0, `${args.join(' ')} 必须非零退出：${result.out}`);
		assert.match(result.out, /非空|不合法/, `要说明哪里缺值：${result.out}`);
	}
});

await ok('C5d 文件名≠created.id（含 v:2）/ 解析错误 / 非法文件名：整批预检失败、--yes 不写不备份', () => {
	const runtime = join(sandbox, 'task-invalid');
	const tasks = join(runtime, 'hub/tasks');
	mkdirSync(tasks, { recursive: true });
	const at = 1_700_000_000_000;
	const good = [
		{ kind: 'created', at, by: 'system', id: 't-good-0001', goal: '需要迁移的好任务', agent: 'agent-dev', parentSessionId: 'web-main' },
		{ kind: 'started', at: at + 1, by: 'system', sessionId: 's-good' },
		{ kind: 'froze', at: at + 2, by: 'system', pauseReason: '暂停' },
	];
	writeFileSync(join(tasks, 't-good-0001.jsonl'), `${good.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
	writeFileSync(
		join(tasks, 't-old-mismatch-0001.jsonl'),
		`${JSON.stringify({ kind: 'created', at, by: 'system', id: 't-other-0001', goal: '旧日志 id 对不上', agent: 'agent-dev', parentSessionId: 'web-main' })}\n`,
		'utf8',
	);
	writeFileSync(
		join(tasks, 't-v2-mismatch-0001.jsonl'),
		`${JSON.stringify({ kind: 'created', at, by: 'system', v: 2, id: 't-other-0002', goal: 'v2 id 对不上', agent: 'agent-dev', parentSessionId: 'web-main' })}\n`,
		'utf8',
	);
	writeFileSync(
		join(tasks, 't-parse-bad-0001.jsonl'),
		`${JSON.stringify({ kind: 'created', at, by: 'system', id: 't-parse-bad-0001', goal: 'x', agent: 'agent-dev', parentSessionId: 'web-main' })}\n{坏 JSON\n`,
		'utf8',
	);
	writeFileSync(
		join(tasks, 'bad-name.jsonl'),
		`${JSON.stringify({ kind: 'created', at, by: 'system', id: 'bad-name', goal: '非法文件名', agent: 'agent-dev', parentSessionId: 'web-main' })}\n`,
		'utf8',
	);
	const before = hashTree(runtime);
	const result = runCli(migrateScript, ['--runtime', runtime, '--yes'], { PI_HUB_DIR: '/nonexistent' });
	assert.equal(result.code, 1, result.out);
	for (const token of ['t-old-mismatch-0001', 't-v2-mismatch-0001', 't-parse-bad-0001', 'bad-name.jsonl', '整批没有写盘']) {
		assert.ok(result.out.includes(token), `报错要点名 ${token}：${result.out}`);
	}
	assert.deepEqual(hashTree(runtime), before, '整批预检失败：--yes 一个字节都不写');
	assert.equal(readdirSync(runtime).filter((name) => name.startsWith('.migration-backup-')).length, 0, '失败不建备份');
});

await ok('C6 BFS 穷举回放：基线全部旧合法情形路径（created 后 ≤6 步）都能迁，语义断言不只比 status', () => {
	// 复审四③：拿基线 9753478 的合法表把情形路径穷举出来（按路径去重，每条路径取一个代表事件序列），
	// 全部落成夹具跑一遍迁移：每个产物都要 fold 得过，且语义断言不只看 status——
	// 旧情形不是收尾时 closing 必须为 false、末尾停在收尾时 closing 必须为 true、interrupted 同口径。
	const bfsDir = join(sandbox, 'bfs');
	const bfsHub = join(bfsDir, 'hub');
	const bfsTasks = join(bfsHub, 'tasks');
	mkdirSync(bfsTasks, { recursive: true });
	const runBfs = (extra = []) => {
		const out = spawnSync(process.execPath, [migrateScript, ...extra], {
			env: { ...process.env, PI_RUNTIME_DIR: bfsDir, PI_HUB_DIR: bfsHub },
			encoding: 'utf8',
			maxBuffer: 64 * 1024 * 1024, // 几千条夹具的翻译说明很长，别被默认 maxBuffer 掉
		});
		return { code: out.status, out: `${out.stdout ?? ''}${out.stderr ?? ''}` };
	};
	// BFS：created 后最多 6 步（覆盖复审四的 7 事件序列）；终态不再展开（迟到 reported 不改情形）。
	const paths = [];
	const walk = (sit, trail) => {
		paths.push({ sit, trail });
		if (trail.length >= 7) return;
		if (['done', 'failed', 'cancelled'].includes(sit)) return;
		for (const kind of BASELINE_ALLOWED[sit] ?? []) {
			if (kind === 'closed') {
				for (const outcome of BASELINE_CLOSED_ALLOWED[sit]) walk(outcome, [...trail, { kind: 'closed', outcome }]);
			} else {
				walk(BASELINE_NEXT[kind], [...trail, { kind }]);
			}
		}
	};
	walk('queued', [{ kind: 'created' }]);
	// 防空转：复审四①那条 7 事件序列必须真的在穷举集里（否则本用例盖不住那个 bug）。
	assert.ok(
		paths.some(({ trail }) => trail.map((step) => step.kind).join(',') === 'created,started,blocked,closing,session_lost,reported,closing'),
		'BFS 必须覆盖复审四的 7 事件序列',
	);
	const at = 1_700_000_000_000;
	const extras = {
		froze: { pauseReason: '主脑暂停' },
		asked: { requestId: 'b-bfs', owedBy: 'main' },
		blocked: { owedBy: 'user', reason: '等决定' },
		budget_exhausted: { tokens: 1, limit: 0 },
		session_lost: { ref: 'process-restart' },
		closing: { stage: 'merge' },
	};
	let count = 0;
	for (const entry of paths) {
		count += 1;
		entry.id = `t-bfs-${String(count).padStart(4, '0')}`;
		let t = at;
		const events = entry.trail.map((step, index) => {
			if (index === 0) {
				return { kind: 'created', at: t, by: 'system', ref: 'created', id: entry.id, goal: 'BFS 夹具', agent: 'agent-dev', parentSessionId: 'web-main' };
			}
			t += 1;
			const extra = step.kind === 'reported' ? { outcome: 'done', did: '交卷', how: 'h', pitfalls: [], tools: [], evidence: [] } : extras[step.kind] ?? {};
			return { kind: step.kind, at: t, by: step.kind === 'reported' ? 'worker' : 'system', ...extra, ...(step.outcome ? { outcome: step.outcome } : {}) };
		});
		// 生成器自验：每条路径都必须是基线判合法的旧序列（先红的应该是生成器，不是实现）。
		assertBaselineLegal(entry.id, events);
		writeFileSync(join(bfsTasks, `${entry.id}.jsonl`), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
	}
	const dry = runBfs(['--dry-run']);
	assert.equal(dry.code, 0, `BFS 夹具必须全部 0 error：${dry.out.slice(-1500)}`);
	// 用 includes + 尾部空格钉住计数（正则的 \b 写在模板字符串里会变退格符，别踩）。
	assert.ok(dry.out.includes(`需要迁移 ${count} `), `要迁的条数对不上：${dry.out.slice(-500)}`);
	const wrote = runBfs(['--yes']);
	assert.equal(wrote.code, 0, wrote.out.slice(-1500));
	assert.ok(wrote.out.includes(`已写 ${count} 个任务`), `已写条数对不上：${wrote.out.slice(-500)}`);
	// 旧情形 → 新视图的语义映射（不只比 status）。
	const STATUS_OF = { queued: 'queued', running: 'running', paused: 'waiting', waiting: 'waiting', blocked: 'waiting', exhausted: 'waiting', interrupted: 'waiting', reported: 'reported', closing: 'running' };
	for (const entry of paths) {
		const { id, sit } = entry;
		const parsed = format.parseTaskEvents(readFileSync(join(bfsTasks, `${id}.jsonl`), 'utf8'));
		assert.ok(parsed, `${id} 迁移产物要能被 format 解析`);
		assert.equal(parsed.events[0].v, 2, `${id}：迁移重写的 created 要带 v:2`);
		const view = fold.foldTask(parsed.events, { lines: parsed.lines });
		if (['done', 'failed', 'cancelled'].includes(sit)) {
			assert.equal(view.status, sit, `${id}：旧终态保留`);
			assert.equal(view.closing, false, `${id}：旧终态 → closing 必须 false`);
			assert.equal(view.interrupted, false, `${id}：旧终态 → interrupted 必须 false`);
		} else if (sit === 'closing') {
			assert.equal(view.closing, true, `${id}：旧末尾停在收尾 → 新视图必须有 closing 标记`);
			assert.equal(view.status, 'running', `${id}：收尾中公开状态是 running`);
			assert.equal(view.interrupted, false, `${id}：末尾停在收尾 → interrupted 必须 false`);
		} else {
			// P7：reported→closing→blocked 现在落 waiting（不再靠「跳边后停在 reported」的例外放行），
			// 所以旧情形 → 新公开状态必须逐条严判（不允许再把 blocked/exhausted 等落成 reported）。
			const expected = STATUS_OF[sit];
			assert.equal(
				view.status,
				expected,
				`${id}：旧情形 ${sit} 的新视图 status=${view.status}（期望 ${expected}）`,
			);
			assert.equal(view.closing, false, `${id}：旧情形不是收尾 → closing 必须 false（不只比 status）`);
			assert.equal(view.interrupted, sit === 'interrupted', `${id}：interrupted 只在旧情形是 interrupted 时为 true`);
		}
	}
	// 幂等：二次 --yes 全部 skip（都带上了 v:2）。
	const again = runBfs(['--yes']);
	assert.equal(again.code, 0, again.out.slice(-500));
	assert.ok(again.out.includes('需要迁移 0 '), `二次 --yes 应全部 skip：${again.out.slice(-500)}`);
	assert.ok(again.out.includes(`已是新格式 ${count} `), `二次 --yes 的 skip 计数对不上：${again.out.slice(-500)}`);
	rmSync(bfsDir, { recursive: true, force: true });
});

/* ------------------------------ D. 消费方改窄 ------------------------------ */

await ok('D1 archive-guard：按公开状态 + waitingFor 判，不再引用 debt / exec', () => {
	const source = read('server/chat/archive-guard.ts');
	assert.match(source, /archiveBlockingTask/, '判定入口还在');
	assert.doesNotMatch(source, /\bdebt\b/, '不该再引用 debt');
	assert.doesNotMatch(source, /\bexec\b/, '不该再引用 exec');
	assert.match(source, /action === 'answer'/, '「答了就续跑」按 waitingFor.action 判');
	assert.match(source, /action === 'send'/, '「可恢复的暂停」按 waitingFor 判');
});

await ok('D2 旧 plan-hints 已删：server/hub 不再有旧情形分支文件（status/waitingFor 直接由 fold 给）', () => {
	assert.equal(existsSync(join(root, 'server/hub/plan-hints.ts')), false, '旧 plan-hints.ts 已删');
	const reopening = read('server/hub/spawn.ts');
	assert.match(reopening, /waitingFor\?\.action/, '恢复按 waitingFor 判');
	assert.doesNotMatch(reopening, /\.debt\b|\.exec\b/, '不该引用 debt / exec');
});

await ok('D3 closing / accept / cascade 不再自己列「哪些状态能验收 / 能收尾 / 能取消」', () => {
	const closing = read('server/hub/closing.ts');
	assert.match(closing, /awaitsAcceptance|inClosing/, 'closing 问 fold');
	assert.doesNotMatch(closing, /task\.debt\b|task\.exec\b/, 'closing 不读三元组');
	const accept = read('server/hub/accept.ts');
	assert.match(accept, /awaitsAcceptance|inClosing/, 'accept 问 fold');
	assert.doesNotMatch(accept, /task\.debt\b|task\.exec\b/, 'accept 不读三元组');
	const cascade = read('server/hub/cascade.ts');
	assert.doesNotMatch(cascade, /CANCELLABLE\.includes|const CANCELLABLE/, 'cascade 的取消清单要删掉');
	assert.doesNotMatch(cascade, /task\.debt\b|task\.exec\b/, 'cascade 不读三元组');
});

await ok('D4 web / 会话层：归档保护也读公开状态 + waitingFor，taskClaim 不再下发 exec / debt', () => {
	const web = read('web/src/lib/hub-status.ts');
	assert.doesNotMatch(web, /\.debt\b|debt:/, '前端 hub-status 不该再引用 debt 字段（debtLabel 这个函数名 P5 再清）');
	assert.match(web, /archiveBlockingTask/, '前端问同一份投影');
	const claim = read('server/hub/task-store.ts');
	const claimBlock = claim.slice(claim.indexOf('export function taskClaim'), claim.indexOf('export function taskClaim') + 700);
	assert.match(claimBlock, /waitingFor/, 'taskClaim 要带 fold 的 waitingFor');
	assert.match(claimBlock, /closing/, 'taskClaim 要带 closing 标记');
	assert.doesNotMatch(claimBlock, /\bexec: |debt: /, 'taskClaim 不该再下发 exec / debt');
});

/* ------------------------------ E. 文档 ------------------------------ */

await ok('E1 docs/known-issues.md 在，且公开状态映射与 fold 的值域一致', () => {
	const doc = read('docs/known-issues.md');
	for (const status of fold.TASK_SITUATIONS) {
		assert.match(doc, new RegExp(`\`?${status}\`?`), `文档要写清 ${status}`);
	}
	assert.match(doc, /只追加/, '文档要写「只追加」');
	assert.match(doc, /dry-run/, '文档要写迁移默认 dry-run');
	assert.match(doc, /by:'migrated'/, '文档要写合成事件标 by:migrated');
	assert.match(doc, /migrate-hub-minimal-tasks\.mjs/, '文档要指向 P1 迁移脚本');
	// 文档里的映射表逐行对：7 个公开状态都要出现在表格行里（done/failed/cancelled 可以合一行）。
	for (const status of fold.TASK_SITUATIONS) {
		const row = new RegExp(`\\|[^\\n]*\`?${status}\`?[^\\n]*\\|`);
		assert.match(doc, row, `文档表格里要有 ${status} 那一行`);
	}
	// 旧 12 情形不许再以「公开状态」的口吻出现（映射表里只作为「旧情形 → 新状态」的迁移说明）。
	assert.doesNotMatch(doc, /TASK_SITUATION_SHAPE/, '文档不该再引用已删的 TASK_SITUATION_SHAPE');
	assert.doesNotMatch(doc, /main 全部允许/, '文档不能再写「main 全部允许」（普通任务 accept/reject 只认直接派发会话）');
});

await ok('E2 文档写清 `resumed.lostMs`：定义 / 锚点 / 为何不进 facts / 为何未知写 null 而不是 0', () => {
	const doc = read('docs/known-issues.md');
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
		isolation: { mode: 'worktree', reason: 'g1', write: true },
		startedAt: 1_234,
	});
	const view = await store.getTask(task.id);
	assert.equal(view.error, 'process-restart', 'error 是事实，允许补');
	assert.equal(view.timerAttached, false);
	assert.equal(view.isolation.mode, 'worktree');
	assert.equal(view.startedAt, 1_234);
	assert.equal(linesOf(task.id).length, before + 1, '一条允许的补丁只多一行');
	assert.equal(view.status, 'running', 'patched 不推情形（只有状态事件能改）');
	// 旧的预算 / 暂停字段随模型删除：写侧直接拒收。
	await rejectionCode(() => store.patchTask(task.id, { budget: { maxMs: 60_000 } }), 'E_PATCH_FIELD');
	await rejectionCode(() => store.patchTask(task.id, { pauseReason: 'x' }), 'E_PATCH_FIELD');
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
		// P1 新增：内部标记只能由事件表达。
		['closing', true],
		['interrupted', true],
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
	// 为什么要留这条口子：`waiting(interrupted) + 正文` 这种真形态只能靠它补（迁移也是这么写）。
	await store.patchTask(task.id, {
		result: { outcome: 'done', did: '稿子在手上', how: 'h', pitfalls: [], tools: [], evidence: [] },
	});
	const after = await store.getTask(task.id);
	assert.equal(after.result.did, '稿子在手上', '正文补得进去（`hub_accept` / 读侧提示要读它）');
	assert.equal(after.status, 'running', '正文不是交卷：情形仍由 reported / closed 事件推');
	assert.equal(after.waitingFor, null, '补正文不产生等待语义');
	// 想改落地的，得走事件；写进 patched 会被拒（G2 已验）。
	await rejectionCode(() => store.patchTask(task.id, { outcome: 'done' }), 'E_PATCH_FIELD');
	assert.equal((await store.getTask(task.id)).status, 'running');
});

await ok('G4 反向断言：fold 里没有「fields.status/outcome/debt/exec/closing/interrupted 覆盖派生状态」的分支', () => {
	const source = read('server/hub/task-fold.ts');
	const at = source.indexOf('function applyPatch');
	assert.ok(at > 0, '找不到 applyPatch');
	const apply = source.slice(at, at + 3000);
	for (const key of ['status', 'outcome', 'debt', 'exec', 'sessionId', 'closedAt', 'closing', 'interrupted']) {
		assert.doesNotMatch(apply, new RegExp(`fields\\.${key}\\b`), `applyPatch 不该有 fields.${key} 这个分支`);
	}
	assert.equal(typeof format.forbiddenPatchKeys, 'function', '缺少 task-format 的 forbiddenPatchKeys（写侧边界）');
	for (const key of ['status', 'outcome', 'debt', 'exec', 'sessionId', 'closed', 'closedAt', 'closing', 'interrupted']) {
		assert.ok(format.TASK_PATCH_FORBIDDEN.includes(key), `TASK_PATCH_FORBIDDEN 要含 ${key}`);
	}
	assert.ok(!format.TASK_PATCH_FIELDS.includes('sessionId'), '白名单里不该再有 sessionId（它走 started 事件）');
	assert.ok(format.TASK_PATCH_FIELDS.includes('waitingFor'), '白名单里要有 waitingFor（等待语义可以补写修正）');
	// 就算有人手工把 status 写进日志，fold 也只认事件顺序：情形不变。
	const view = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }),
		{ kind: 'patched', at: 1_200, by: 'system', fields: { status: 'done', outcome: 'done', exec: 'none', closing: true } },
	]);
	assert.equal(view.status, 'running', 'patched 不许把 running 改成 done');
	assert.equal(view.closing, false, 'patched 不许置 closing 标记（只能由 closing 事件）');
	// 读侧也不把禁字段收进视图（不静默「收下有假事实」）。
	assert.equal('status' in (format.normalizePatch({ status: 'done' }) ?? {}), false);
});

await ok('G5 读侧兼容：历史 migrated 行的 patched.result 仍读得出来（真语料 60 行）', () => {
	const view = fold.foldTask([
		base,
		ev('started', { sessionId: 's-1' }),
		ev('reported', REPORTED, 1_200),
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
	const doc = read('docs/known-issues.md');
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

await ok('F 隔离实例：/api/hub 的任务带 status / waitingFor / final / why（依据行是真行号）', async () => {
	const e2eDir = join(sandbox, 'e2e');
	const e2eHub = join(e2eDir, 'hub');
	const e2eTasks = join(e2eHub, 'tasks');
	mkdirSync(e2eTasks, { recursive: true });
	// 夹具：一个「等验收」的任务（reported），why 必须指回它的事件行。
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
		assert.equal(row.status, 'reported', '公开状态');
		assert.equal(row.final, null, '还没落地');
		assert.equal(row.closing, false, '不在收尾');
		assert.equal(row.interrupted, false, '没被打断');
		assert.equal(row.waitingFor, null, 'reported 不挂等待语义（欠 accept 由 obligation 表达）');
		assert.ok(Array.isArray(row.why?.facts) && row.why.facts.length >= 1, 'why 要带依据行');
		assert.match(row.why.summary, /reported|accept/, row.why.summary);
		// 依据行是真行号：指的那一行在盘上存在、且是它说的那条事件。
		const lines = readFileSync(join(e2eTasks, 't-e2e-0001.jsonl'), 'utf8').trimEnd().split('\n');
		for (const fact of row.why.facts) {
			const parsed = JSON.parse(lines[fact.event - 1]);
			assert.equal(parsed.kind, fact.kind, `why 指的第 ${fact.event} 行应该是 ${fact.kind}`);
		}
		// 旧三元组不许再下发。
		assert.equal('debt' in row, false, '/api/hub 不该再有 debt');
		assert.equal('exec' in row, false, '/api/hub 不该再有 exec');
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
		: '任务侧事件日志 + fold（P1：7 状态 / 11 事件）：映射表 / 只追加 / 迁移 / 消费方改窄 / why / 端到端',
	details: { failures },
});