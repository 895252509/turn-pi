#!/usr/bin/env node
/**
 * 回归检查：计划 fold（结构 + 判断日志 + 任务事实 → 视图）+ 迁移 + 端到端。
 *
 *   node scripts/check-hub-plan-fold.mjs
 *
 * 守住的边界（三段）：
 *  A. `plan-fold.ts` 是**纯函数**：同样的输入一定同样的输出，规则只有一套
 *     - 判断 / 任务的每种组合 → 期望 status；waived → skipped；removed → skipped 且不进分母；
 *     - `effectiveAcceptance` = 日志末条 + 条数；`derivedPhase` / `derivedStatus` 只看状态与 close；
 *     - 模块里不许出现 IO / env（`node:` 导入、`process.env`）——「读时现算」的前提是它可重放。
 *  B. `scripts/migrate-hub-plans.mjs`：默认 dry-run 不写盘、`--yes` 才写、写前备份、二次执行幂等；
 *     旧字段按对照表翻译成判断（不凭空造判断）。
 *  C. 端到端：隔离实例（非 44100 端口 + 临时 runtime）里，磁盘上只有结构 + 判断，
 *     `/api/hub` 与 `hub_plan read` 的步骤状态是读时算出来的。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';
import { writeTaskFixture } from './lib/task-fixture.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-fold-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
mkdirSync(plansDir, { recursive: true });
mkdirSync(join(hubDir, 'tasks'), { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;

const fold = await import(join(root, 'server/hub/plan-fold.ts'));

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

/* ------------------------------ A. 纯 fold ------------------------------ */

const structureOf = (overrides = {}) => ({
	v: 1,
	id: 'p-fold-0001',
	parentSessionId: 'web-main',
	goal: 'fold 夹具',
	delivery: 'shared',
	parentPlanId: null,
	parentStepId: null,
	supersedesPlanId: null,
	createdAt: 1_000,
	updatedAt: 1_000,
	createdBy: null,
	context: null,
	template: 'shared',
	rootPlanId: 'p-fold-0001',
	rev: 1,
	nudgeAt: null,
	steps: [
		{ id: 'dispatch', kind: 'dispatch', title: '派活', owner: 'main', dependsOn: [], criteria: [], verify: '', note: '' },
		{ id: 'develop', kind: 'develop', title: '开发', owner: 'worker', dependsOn: ['dispatch'], criteria: [], verify: '', note: '' },
		{ id: 'accept', kind: 'accept', title: '验收', owner: 'main', dependsOn: ['develop'], criteria: [], verify: '', note: '' },
	],
	...overrides,
});
const acceptance = (step, value, extra = {}) => ({
	kind: 'acceptance',
	step,
	value,
	by: 'main',
	at: 2_000,
	rev: 2,
	...extra,
});
/** 任务事实：只给 fold 需要的字段（`task-store` 的 Task 结构上也满足它）。 */
const tasksOf = (...rows) => rows.map(([id, status, stepId]) => ({ id, status, planId: 'p-fold-0001', stepId }));

await ok('A1 无判断无任务：每步 pending，计划 active，phase idle', () => {
	const view = fold.foldPlan({ structure: structureOf(), judgments: [], tasks: [] });
	assert.deepEqual(view.steps.map((step) => step.status), ['pending', 'pending', 'pending']);
	assert.deepEqual(view.steps.map((step) => step.acceptance.state), ['pending', 'pending', 'pending']);
	assert.equal(view.status, 'active');
	assert.equal(view.closed, false);
	assert.equal(view.progress.done, 0);
	assert.equal(fold.derivedPhase(view.steps), 'idle');
});

await ok('A2 没任务的步只看判断：accepted → done，rejected → blocked，waived → skipped', () => {
	const view = fold.foldPlan({
		structure: structureOf(),
		judgments: [acceptance('dispatch', 'accepted'), acceptance('develop', 'rejected', { reason: '要改' }), acceptance('accept', 'waived', { reason: '不做' })],
		tasks: [],
	});
	assert.deepEqual(view.steps.map((step) => step.status), ['done', 'blocked', 'skipped']);
	assert.equal(view.status, 'blocked', '有 blocked 且没有 running → 计划 blocked');
});

await ok('A3 任务事实：running/queued → running，reported → awaiting_accept，done+没判断 → awaiting_accept，done+accepted → done', () => {
	const statusFor = (status, value = null) => {
		const judgments = value ? [acceptance('develop', value)] : [];
		const view = fold.foldPlan({ structure: structureOf(), judgments, tasks: tasksOf(['t-1', status, 'develop']) });
		return view.steps.find((step) => step.id === 'develop').status;
	};
	assert.equal(statusFor('queued'), 'running');
	assert.equal(statusFor('running'), 'running');
	assert.equal(statusFor('reported'), 'awaiting_accept');
	assert.equal(statusFor('done'), 'awaiting_accept');
	assert.equal(statusFor('done', 'accepted'), 'done');
	assert.equal(statusFor('failed'), 'blocked');
	assert.equal(statusFor('cancelled'), 'blocked');
	// P1：waiting 按 waitingFor 细分——等答案算在跑，等决定 / 没写 waitingFor 都算停住。
	const waitingFor = (wf) =>
		fold
			.foldPlan({
				structure: structureOf(),
				judgments: [],
				tasks: [{ ...tasksOf(['t-1', 'waiting', 'develop'])[0], waitingFor: wf }],
			})
			.steps.find((step) => step.id === 'develop').status;
	assert.equal(waitingFor({ by: 'main', action: 'answer' }), 'running', '等答案 = 随时会被叫起来跑');
	assert.equal(waitingFor({ by: 'user', action: 'decide' }), 'blocked', '等决定 = 停住');
	assert.equal(waitingFor(null), 'blocked', '没有 waitingFor 的 waiting 兜底算停住');
	// 事实比判断强：任务还在跑，判 accepted 也不能变 done。
	assert.equal(statusFor('running', 'accepted'), 'running');
	// waived + 活任务：等它收口，不能把没干完的活写成 skipped。
	assert.equal(statusFor('running', 'waived'), 'running');
	assert.equal(statusFor('done', 'waived'), 'skipped');
});

await ok('A4 已移除（软删）的步：生效 skipped、不进完成度分母、也不卡 needsClose', () => {
	const structure = structureOf();
	structure.steps[1] = { ...structure.steps[1], removed: { at: 3_000, reason: '不做了' } };
	const view = fold.foldPlan({
		structure,
		judgments: [acceptance('dispatch', 'accepted'), acceptance('accept', 'accepted', { evidence: ['x'] })],
		tasks: tasksOf(['t-9', 'running', 'develop']),
	});
	const develop = view.steps.find((step) => step.id === 'develop');
	assert.equal(develop.status, 'skipped', '软删的步生效 skipped（活任务也不派 state）');
	assert.equal(view.progress.total, 2, '分母不含已移除的步');
	assert.equal(view.progress.done, 2);
	assert.equal(view.status, 'done', '已移除的步不挡计划收口');
	assert.equal(view.needsClose, true);
});

await ok('A5 判断日志：effectiveAcceptance = 末条 + 条数；只看这一步的判断', () => {
	const judgments = [
		acceptance('develop', 'rejected', { reason: '第一次不过' }),
		acceptance('develop', 'accepted', { evidence: ['commit abc1234'] }),
		acceptance('accept', 'waived', { reason: '不做' }),
	];
	const effective = fold.effectiveAcceptance(judgments, 'develop');
	assert.equal(effective.state, 'accepted');
	assert.equal(effective.count, 2, '判过两次');
	assert.equal(effective.last.value, 'accepted');
	assert.deepEqual(effective.evidence, ['commit abc1234']);
	assert.equal(effective.reason, undefined, '末条没有 reason 就不编');
	const missing = fold.effectiveAcceptance(judgments, 'dispatch');
	assert.deepEqual({ state: missing.state, count: missing.count, last: missing.last }, { state: 'pending', count: 0, last: null });
});

await ok('A6 close 判断：状态 = close.outcome，cleanup 账跟着；derivedPhase / derivedStatus 只看输入', () => {
	const cleanup = { baseHead: 'abc1234', removed: [{ kind: 'worktree', target: 'wt-1', branch: null, tip: null, state: 'ready', code: null, reason: '' }], skipped: [], blocked: [] };
	const view = fold.foldPlan({
		structure: structureOf(),
		judgments: [
			acceptance('dispatch', 'accepted'),
			acceptance('develop', 'waived', { reason: '不做' }),
			acceptance('accept', 'accepted'),
			{ kind: 'cleanup', ledger: cleanup, at: 4_000, by: 'main', rev: 3 },
			{ kind: 'close', outcome: 'cancelled', reason: '范围取消', resourcesWaived: '树留着', at: 4_100, by: 'main', rev: 4 },
		],
		tasks: [],
	});
	assert.equal(view.closed, true);
	assert.equal(view.status, 'cancelled', '关了以后状态 = close.outcome');
	assert.equal(view.close.reason, '范围取消');
	assert.equal(view.close.resourcesWaived, '树留着');
	assert.equal(view.close.cleanup.removed.length, 1, '清理账来自 cleanup 判断');
	assert.equal('derivedAtClose' in view.close, false, '不落进度快照');
	// 纯函数口径。
	assert.equal(fold.derivedStatus(['done', 'skipped'], null), 'done');
	assert.equal(fold.derivedStatus(['done', 'running'], null), 'active');
	assert.equal(fold.derivedPhase([{ status: 'done' }, { status: 'skipped' }]), 'settled');
	assert.equal(fold.derivedPhase([{ status: 'running' }, { status: 'done' }]), 'active');
	assert.equal(fold.derivedPhase([]), 'idle');
});

await ok('A7 structure 判断（add/drop）派生 structureLog；判断顺序不影响 fold', () => {
	const view = fold.foldPlan({
		structure: structureOf(),
		judgments: [
			{ kind: 'structure', op: 'add', step: 'verify', reason: '补一次核对', at: 2_000, by: 'main', rev: 2 },
			{ kind: 'structure', op: 'drop', step: 'accept', reason: '并到 verify', at: 3_000, by: 'main', rev: 3 },
		],
		tasks: [],
	});
	assert.deepEqual(view.structureLog.map((entry) => [entry.op, entry.step]), [['add', 'verify'], ['drop', 'accept']]);
	// 同样的输入换个顺序 → 视图逐字段一致（账本顺序不影响读）。
	const shuffled = fold.foldPlan({ structure: structureOf(), judgments: [...view.structureLog].reverse(), tasks: [] });
	assert.deepEqual(shuffled.status, view.status);
	assert.deepEqual(shuffled.steps.map((step) => step.status), view.steps.map((step) => step.status));
});

await ok('A8 纯函数：plan-fold.ts 里没有 IO / env（读时现算才可重放）', () => {
	const source = readFileSync(join(root, 'server/hub/plan-fold.ts'), 'utf8');
	for (const pattern of [/from 'node:/, /process\.env/, /\bDate\.now\(\)/, /\bMath\.random\(\)/]) {
		assert.ok(!pattern.test(source), `plan-fold.ts 不许出现 ${pattern}`);
	}
});

await ok('A9 why：每个非 pending 状态都能指回具体判断行（行号 + 一句话）', () => {
	const judgments = [
		acceptance('dispatch', 'accepted'),
		{ kind: 'structure', op: 'add', step: 'verify', reason: '补一次核对', at: 2_100, by: 'main', rev: 3 },
		acceptance('develop', 'rejected', { reason: '第一次不过' }),
		acceptance('develop', 'accepted', { evidence: ['commit abc1234'] }),
	];
	const view = fold.foldPlan({
		structure: structureOf(),
		judgments,
		// 模拟真实文件：行号不是 1..4（中间有别的计划的判断行也能对得上）。
		judgmentLines: [7, 8, 9, 10],
		tasks: tasksOf(['t-1', 'done', 'develop']),
	});
	const dispatch = view.steps.find((step) => step.id === 'dispatch');
	assert.deepEqual(dispatch.why.judgments.map((ref) => ref.line), [7], 'dispatch 只引用它自己的那条判断（真实行号 7）');
	assert.match(dispatch.why.summary, /judgments\.jsonl:7/, dispatch.why.summary);
	const develop = view.steps.find((step) => step.id === 'develop');
	assert.deepEqual(develop.why.judgments.map((ref) => ref.line), [9, 10], '两次判断都列出来，末条是当前依据');
	assert.deepEqual(develop.why.facts, [{ taskId: 't-1', status: 'done' }], '任务事实也是依据的一部分');
	assert.equal(develop.status, 'done', '任务 done + 末条 accepted');
	assert.match(develop.why.summary, /acceptance=accepted/, develop.why.summary);
	// 结构判断只挂到它涉及的那一步。
	assert.deepEqual(
		view.steps.find((step) => step.id === 'accept').why.judgments.map((ref) => ref.kind),
		[],
		'这一步没有任何依据',
	);
});

await ok('A10 why 的两种「没有依据」：pending 空步 / 只有事实', () => {
	const empty = fold.foldPlan({ structure: structureOf(), judgments: [], tasks: [] }).steps[0];
	assert.deepEqual(empty.why.judgments, []);
	assert.deepEqual(empty.why.facts, []);
	assert.match(empty.why.summary, /没有任何 acceptance 判断/);
	assert.match(empty.why.summary, /没有绑定任务/);
	// 没有判断、但任务在跑：依据全来自事实。
	const factOnly = fold.foldPlan({
		structure: structureOf(),
		judgments: [],
		tasks: tasksOf(['t-2', 'waiting', 'develop']),
	}).steps.find((step) => step.id === 'develop');
	assert.deepEqual(factOnly.why.judgments, []);
	assert.deepEqual(factOnly.why.facts, [{ taskId: 't-2', status: 'waiting' }]);
	assert.match(factOnly.why.summary, /任务 t-2=waiting/);
	// 已软删的步：依据里说明「已软删」，状态是 skipped。
	const structure = structureOf();
	structure.steps[1] = { ...structure.steps[1], removed: { at: 3_000, reason: '不做了' } };
	const removed = fold.foldPlan({ structure, judgments: [acceptance('develop', 'accepted')], tasks: [] }).steps.find(
		(step) => step.id === 'develop',
	);
	assert.equal(removed.status, 'skipped');
	assert.match(removed.why.summary, /已软删（不做了）/, removed.why.summary);
});

/* ------------------------------ B. 迁移 ------------------------------ */

const legacyPlan = (id, overrides = {}) => ({
	v: 1,
	id,
	parentSessionId: 'web-main',
	goal: '旧格式计划',
	delivery: 'shared',
	status: 'active',
	rev: 3,
	steps: [
		{
			id: 'develop',
			title: '开发',
			kind: 'develop',
			owner: 'worker',
			status: 'done',
			taskIds: ['t-old-1'],
			dependsOn: [],
			criteria: [],
			acceptance: { state: 'accepted', by: 'main', at: 1_700_000_001_000, basedOnT: 9, evidence: ['commit abc1234'] },
			evidence: ['commit abc1234'],
			verify: 'npm test',
			note: '旧备注',
		},
		{
			id: 'accept',
			title: '验收',
			kind: 'accept',
			owner: 'main',
			status: 'pending',
			taskIds: [],
			dependsOn: ['develop'],
			acceptance: ['验收判据（旧写法：字符串数组）'],
			evidence: [],
			note: '等验收',
		},
	],
	createdAt: 1_700_000_000_000,
	updatedAt: 1_700_000_002_000,
	structureLog: [{ at: 1_700_000_000_500, by: 'main', op: 'add', step: 'accept', reason: '补一步验收', rev: 2 }],
	close: null,
	...overrides,
});

await ok('B1 迁移默认 dry-run：一个字节都不写', async () => {
	const dir = join(sandbox, 'migrate-dry');
	mkdirSync(join(dir, 'hub', 'plans'), { recursive: true });
	writeFileSync(join(dir, 'hub', 'plans', 'p-old-0001.json'), `${JSON.stringify(legacyPlan('p-old-0001'))}\n`, 'utf8');
	const before = readFileSync(join(dir, 'hub', 'plans', 'p-old-0001.json'), 'utf8');
	const out = execFileSync(process.execPath, [join(root, 'scripts/migrate-hub-plans.mjs'), '--runtime', dir], {
		encoding: 'utf8',
		env: { ...process.env, PI_RUNTIME_DIR: dir, PI_HUB_DIR: join(dir, 'hub') },
	});
	assert.match(out, /\[plan\] p-old-0001/);
	assert.match(out, /判断 2 条/, out);
	assert.match(out, /dry-run：没有写盘/, out);
	assert.equal(readFileSync(join(dir, 'hub', 'plans', 'p-old-0001.json'), 'utf8'), before, 'dry-run 不改源文件');
	assert.equal(existsSync(join(dir, 'hub', 'plans', 'p-old-0001')), false, 'dry-run 不建新目录');
});

await ok('B2 --yes 落盘：结构 + 判断日志，旧状态翻译成判断（不凭空造），写前备份', async () => {
	const dir = join(sandbox, 'migrate-write');
	const plans = join(dir, 'hub', 'plans');
	mkdirSync(plans, { recursive: true });
	writeFileSync(
		join(plans, 'p-old-0002.json'),
		`${JSON.stringify(
			legacyPlan('p-old-0002', {
				close: { outcome: 'done', reason: '做完了', evidence: ['PR #1'], derivedAtClose: { phase: 'settled', counts: {}, steps: [] }, by: 'main', at: 1_700_000_003_000 },
				judgments: [{ at: 1_700_000_002_500, kind: 'resources-waived', value: 'waived', by: 'main', reason: '树留着', rev: 3 }],
			}),
		)}\n`,
		'utf8',
	);
	const out = execFileSync(process.execPath, [join(root, 'scripts/migrate-hub-plans.mjs'), '--runtime', dir, '--yes'], {
		encoding: 'utf8',
		env: { ...process.env, PI_RUNTIME_DIR: dir, PI_HUB_DIR: join(dir, 'hub') },
	});
	assert.match(out, /已写/);
	const target = join(plans, 'p-old-0002');
	const structure = JSON.parse(readFileSync(join(target, 'plan.json'), 'utf8'));
	const judgments = readFileSync(join(target, 'judgments.jsonl'), 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));

	// 结构：只剩「这一步要干什么」，旧字段全丢。
	for (const marker of ['status', 'close', 'structureLog', 'adhoc', 'judgments']) {
		assert.equal(marker in structure, false, `结构里不许有 ${marker}`);
	}
	for (const step of structure.steps) {
		for (const marker of ['status', 'acceptance', 'judgments', 'taskIds', 'taskId', 'evidence']) {
			assert.equal(marker in step, false, `步骤里不许有 ${marker}`);
		}
	}
	assert.equal(structure.steps[0].note, '旧备注', 'note 留在结构里（它是说明，不是判断）');
	assert.equal(structure.steps[0].verify, 'npm test');
	assert.deepEqual(structure.steps[1].criteria, ['验收判据（旧写法：字符串数组）'], '旧 acceptance 字符串数组 → criteria');
	assert.equal(structure.rev, 3, 'rev 原样保留（后续写入从它继续）');

	// 判断：structure + acceptance + close（这份旧记录的 close 没有 cleanup 快照 → 不造 cleanup 判断）。
	assert.deepEqual(judgments.map((entry) => entry.kind), ['structure', 'acceptance', 'close']);
	const develop = judgments.find((entry) => entry.kind === 'acceptance' && entry.step === 'develop');
	assert.equal(develop.value, 'accepted', '旧 accepted → 一条 accepted 判断');
	assert.equal(develop.by, 'main', '作者照抄记录里的作者');
	assert.deepEqual(develop.evidence, ['commit abc1234'], '证据搬进判断');
	assert.equal(develop.reason, undefined, '旧记录没有 reason 就不编');
	const closeJudgment = judgments.at(-1);
	assert.equal(closeJudgment.outcome, 'done');
	assert.deepEqual(closeJudgment.evidence, ['PR #1']);
	assert.equal(closeJudgment.resourcesWaived, '树留着', '计划级 resources-waived 并进 close 判断');
	assert.equal(judgments.some((entry) => entry.kind === 'cleanup'), false, '旧记录没有清理账就不编一条');

	// 备份存在。
	assert.ok(
		readdirSync(plans).some((name) => /^p-old-0002\.bak-/.test(name)),
		`写前要备份成 <planId>.bak-<ts>：${readdirSync(plans).join(',')}`,
	);
	// 读侧：pending 的步保持 pending（迁移不替主脑站台）。用纯 fold 直接读迁移产物，
	// 不借 store 的进程内索引（它的目录在 import 时就定了，这里换不了）。
	const view = fold.foldPlan({ structure, judgments, tasks: [] });
	assert.equal(view.steps.find((step) => step.id === 'develop').status, 'done', 'accepted + 无任务 → done');
	assert.equal(view.steps.find((step) => step.id === 'accept').acceptance.state, 'pending', '没证据的 pending 不补判断');
	assert.equal(view.close.outcome, 'done');
	assert.equal(view.close.resourcesWaived, '树留着');
});

await ok('B3 幂等：再跑一次 --yes 什么都不写（内容哈希不变，需要迁移 0）', async () => {
	const dir = join(sandbox, 'migrate-write');
	const plans = join(dir, 'hub', 'plans');
	const hash = () =>
		['plan.json', 'judgments.jsonl']
			.map((name) => createHash('sha256').update(readFileSync(join(plans, 'p-old-0002', name))).digest('hex'))
			.join(':');
	const before = hash();
	const out = execFileSync(process.execPath, [join(root, 'scripts/migrate-hub-plans.mjs'), '--runtime', dir, '--yes'], {
		encoding: 'utf8',
		env: { ...process.env, PI_RUNTIME_DIR: dir, PI_HUB_DIR: join(dir, 'hub') },
	});
	assert.match(out, /需要迁移 0/, out);
	assert.match(out, /已是新格式 1/, out);
	assert.equal(hash(), before, '幂等：文件内容一个字节都不变');
});

/* ------------------------------ C. 端到端 ------------------------------ */

const webFixture = join(sandbox, 'e2e');
const e2eHub = join(webFixture, 'hub');
const e2ePlans = join(e2eHub, 'plans');

/** 端到端夹具：磁盘上只有结构 + 判断（状态一个都不落盘），任务在跑。 */
async function writeE2EFixture() {
	mkdirSync(join(e2ePlans, 'p-e2e-0001'), { recursive: true });
	mkdirSync(join(e2eHub, 'tasks'), { recursive: true });
	writeFileSync(
		join(e2ePlans, 'p-e2e-0001', 'plan.json'),
		`${JSON.stringify({
			v: 1,
			id: 'p-e2e-0001',
			parentSessionId: 'web-e2e',
			goal: '端到端：状态是读时算出来的',
			delivery: 'shared',
			parentPlanId: null,
			parentStepId: null,
			supersedesPlanId: null,
			createdAt: Date.now() - 60_000,
			updatedAt: Date.now() - 60_000,
			createdBy: { sessionId: 'web-e2e', taskId: null, agent: 'main' },
			context: null,
			template: 'shared',
			rootPlanId: 'p-e2e-0001',
			rev: 2,
			nudgeAt: null,
			steps: [
				{ id: 'dispatch', kind: 'dispatch', title: '派活', owner: 'main', dependsOn: [], criteria: [], verify: '', note: '' },
				{ id: 'develop', kind: 'develop', title: '开发', owner: 'worker', dependsOn: ['dispatch'], criteria: [], verify: '', note: '' },
			],
		})}\n`,
		'utf8',
	);
	writeFileSync(
		join(e2ePlans, 'p-e2e-0001', 'judgments.jsonl'),
		`${JSON.stringify({ kind: 'acceptance', step: 'dispatch', value: 'accepted', by: 'main', at: Date.now() - 30_000, rev: 2 })}\n`,
		'utf8',
	);
	// 任务夹具写成**事件日志**（新布局）：`waiting` + `waitingFor{action:'answer'}`（等答案）
	// 在计划派生里算「在跑」。开机归一会把 running / queued 判成 interrupted（进程重启的现场），
	// 所以夹具不能用它们；等决定（decide）会派生成停住，也不符合这个用例要锁的「在跑」。
	await writeTaskFixture(join(e2eHub, 'tasks'), {
		id: 't-e2e-0001',
		status: 'waiting',
		waitingFor: { by: 'main', action: 'answer', ref: 'batch-e2e' },
		goal: '端到端任务',
		agent: 'agent-dev',
		parent: { sessionId: 'web-e2e' },
		planId: 'p-e2e-0001',
		stepId: 'develop',
		createdAt: Date.now() - 20_000,
	});
}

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

let child = null;
let log = '';
async function startServer(port) {
	const env = {
		...process.env,
		PORT: String(port),
		HOST: '127.0.0.1',
		PI_ACCESS_TOKEN: 'plan-fold-test-token',
		PI_RUNTIME_DIR: webFixture,
		PI_HUB_DIR: e2eHub,
		PI_SESSION_DIR: join(webFixture, 'sessions'),
		PI_WORKSPACE: join(webFixture, 'ws'),
		PI_AGENT_DIR: join(webFixture, 'agent'),
		PI_AGENTS_DIR: join(webFixture, 'agents'),
		PI_MAIN_AGENT_DIR: join(webFixture, 'mainAgent'),
		PI_WAKES_DIR: join(webFixture, 'wakes'),
		PI_TOOLS_CACHE_FILE: join(webFixture, 'tools-cache.json'),
		PI_TOOL_AUDIT_FILE: join(webFixture, 'tool-audit.jsonl'),
		PI_WEB_DIR: join(webFixture, 'web'),
		PI_MCP: '0',
		PI_HUB_STARTUP_RECOVER: 'off',
		PI_HUB_AUTO_RESUME: 'off',
	};
	child = spawn(process.execPath, [join(root, 'server/index.ts')], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
	child.stdout.on('data', (chunk) => {
		log += chunk;
	});
	child.stderr.on('data', (chunk) => {
		log += chunk;
	});
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		if (child.exitCode != null) throw new Error(`隔离实例提前退出（code=${child.exitCode}）：\n${log.slice(-2000)}`);
		if (log.includes('turn-pi listening')) return;
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`隔离实例 30s 内没起来：\n${log.slice(-2000)}`);
}

try {
	await writeE2EFixture();
	let port = 0;
	await ok('C1 隔离实例真的起来了（端口不是生产 44100）', async () => {
		port = await freePort();
		assert.notEqual(port, 44100, '探针不许占用生产端口');
		await startServer(port);
	});

	await ok('C2 /api/hub：步骤状态用 fold 算出来（running / done），盘上没有任何状态字段', async () => {
		const res = await fetch(`http://127.0.0.1:${port}/api/hub`, {
			headers: { cookie: 'pi_access=plan-fold-test-token' },
		});
		assert.equal(res.status, 200);
		const body = await res.json();
		const row = (body.plans ?? []).find((plan) => plan.id === 'p-e2e-0001');
		assert.ok(row, `/api/hub 要列出这份计划：${JSON.stringify(body).slice(0, 400)}`);
		const steps = new Map(row.steps.map((step) => [step.id, step]));
		assert.equal(steps.get('dispatch').status, 'done', 'dispatch 判了 accepted → done');
		assert.equal(steps.get('develop').status, 'running', '任务在跑（waiting）→ 这一步 running');
		assert.deepEqual(steps.get('develop').taskIds, ['t-e2e-0001'], '归属来自任务侧');
		assert.equal(row.status, 'active');
		assert.equal('close' in row && row.close, null);
		// 盘上仍然是结构 + 判断（没有状态）。
		const raw = JSON.parse(readFileSync(join(e2ePlans, 'p-e2e-0001', 'plan.json'), 'utf8'));
		assert.equal('status' in raw, false);
		assert.equal('status' in raw.steps[1], false);
		// 审计视图：/api/hub 下发的每一步都带 why，且 cited 行真的能在 judgments.jsonl 里读到。
		const judgmentRows = readFileSync(join(e2ePlans, 'p-e2e-0001', 'judgments.jsonl'), 'utf8').split('\n');
		const dispatchWhy = steps.get('dispatch').why;
		assert.ok(dispatchWhy, '每步都要带 why');
		assert.ok(dispatchWhy.judgments.length >= 1, JSON.stringify(dispatchWhy));
		const cited = JSON.parse(judgmentRows[dispatchWhy.judgments.at(-1).line - 1]);
		assert.equal(cited.kind, 'acceptance', 'cited 行就是那条判断');
		assert.equal(cited.step, 'dispatch');
		assert.match(dispatchWhy.summary, /judgments\.jsonl:\d+/, dispatchWhy.summary);
		// develop 只有任务事实：why.facts 必须给出任务与状态。
		const developWhy = steps.get('develop').why;
		assert.deepEqual(developWhy.facts, [{ taskId: 't-e2e-0001', status: 'waiting' }]);
	});

	await ok('C3 hub_plan read：同一个状态口径（- [running] develop）', async () => {
		// 单独起一个进程读（store 的目录在 import 时就定了，本进程已经被 B 段的沙箱占住）。
		const script = join(sandbox, 'read-plan.mjs');
		writeFileSync(
			script,
			`const { createHubTools } = await import(${JSON.stringify(join(root, 'server/hub-tools.ts'))});
const tool = createHubTools({ sessionId: 'web-e2e', cardKind: 'orchestrator', agentId: 'main' }).find((item) => item.name === 'hub_plan');
const out = await tool.execute('x', { op: 'read', plan: 'p-e2e-0001' });
process.stdout.write(out.content[0].text);\n`,
			'utf8',
		);
		const text = execFileSync(process.execPath, [script], {
			encoding: 'utf8',
			env: { ...process.env, PI_RUNTIME_DIR: webFixture, PI_HUB_DIR: e2eHub },
		});
		assert.match(text, /- \[done\] dispatch /, text);
		assert.match(text, /- \[running\] develop /, text);
		assert.match(text, /· task=t-e2e-0001/, text);
		assert.doesNotMatch(text, /记录值|派生值/, '不再有「记录值 / 派生值」两套口径');
	});
} finally {
	if (child) {
		child.kill('SIGTERM');
		await new Promise((r) => setTimeout(r, 500));
	}
	rmSync(sandbox, { recursive: true, force: true });
}

console.log(`\n${passed} 项通过，${failures.length} 项失败`);
if (failures.length) {
	console.error('失败项：', failures.join(' | '));
}

await reportGate({
	name: 'check-hub-plan-fold',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
});
