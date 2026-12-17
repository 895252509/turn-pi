#!/usr/bin/env node
/**
 * 回归检查：P3 显式清单计划 —— 纯 fold + 旧计划迁移（§G.2）+ 迁移产物可读。
 *
 *   node scripts/check-hub-plan-fold.mjs
 *
 * 守住的边界：
 *  A. `plan-fold.ts` / `plan-format.ts` 纯函数：
 *     - 步骤状态只看显式 doneAt / cancelledAt（pending / done / cancelled），不再派生；
 *     - taskIds 只从任务侧 task.planId + task.stepId 投影，children 由 ownerTaskId 推导后传入；
 *     - 计划进度 / needsClose / clopen 状态只由 steps + closed 算；
 *     - 纯函数无 IO / env；旧格式字段（judgments/rev/acceptance/...）读不进来。
 *  B. `scripts/migrate-hub-minimal-plans.mjs`：
 *     - 默认 dry-run 不写盘、--yes 落盘且写前备份、二次执行幂等；
 *     - accepted→doneAt、waived→cancelledAt、rejected 只写 note、structure add/drop→steps、
 *       close→closed、cleanup→note、parentPlanId/createdBy/rootPlanId/rev 丢弃、ownerTaskId 推导；
 *     - 混合失败整批不写（合法计划也不动、不建备份目录）。
 *  C. 迁移产物能被当前 normalizeStructure / foldPlan 读动（回放旧 plan 夹具）。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-fold-'));
const migrateScript = join(root, 'scripts/migrate-hub-minimal-plans.mjs');

const fold = await import(join(root, 'server/hub/plan-fold.ts'));
const format = await import(join(root, 'server/hub/plan-format.ts'));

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

/* ------------------------------ A. 纯 fold / format ------------------------------ */

const structureOf = (overrides = {}) => ({
	id: 'p-fold-0001',
	goal: '显式清单 fold 夹具',
	ownerTaskId: null,
	delivery: 'shared',
	steps: [
		{ id: 'dispatch', title: '派活', owner: 'main', verify: '', dependsOn: [], note: '', doneAt: null, cancelledAt: null },
		{ id: 'develop', title: '开发', owner: 'worker', verify: 'npm test', dependsOn: ['dispatch'], note: '', doneAt: null, cancelledAt: null },
		{ id: 'accept', title: '验收', owner: 'main', verify: '', dependsOn: ['develop'], note: '', doneAt: null, cancelledAt: null },
	],
	closed: null,
	supersedesPlanId: null,
	createdAt: 1_000,
	updatedAt: 1_000,
	...overrides,
});

await ok('A1 无 doneAt/cancelledAt：每步 pending、计划 active、progress 0/3、needsClose=false', () => {
	const view = fold.foldPlan({ structure: structureOf(), tasks: [] });
	assert.deepEqual(view.steps.map((step) => step.status), ['pending', 'pending', 'pending']);
	assert.deepEqual(view.steps.map((step) => step.taskIds), [[], [], []]);
	assert.deepEqual(view.steps.map((step) => step.activeTaskIds), [[], [], []], '空步骤没有活动任务事实');
	assert.equal(view.status, 'active');
	assert.equal(view.closed, null);
	assert.equal(view.isClosed, false);
	assert.deepEqual(view.progress, { done: 0, total: 3 });
	assert.equal(view.needsClose, false);
	assert.deepEqual(view.children, []);
});

await ok('A2 doneAt / cancelledAt 显式终态 + 任务侧 taskIds / activeTaskIds 投影 + needsClose', () => {
	const structure = structureOf();
	structure.steps[0].doneAt = 2_000;
	structure.steps[1].cancelledAt = 2_100;
	structure.steps[2].doneAt = 2_200;
	const tasks = [
		{ id: 't-1', status: 'done', final: 'done', planId: 'p-fold-0001', stepId: 'dispatch' },
		{ id: 't-2', status: 'running', planId: 'p-fold-0001', stepId: 'develop' },
		{ id: 't-3', status: 'running', planId: 'p-other-0001', stepId: 'develop' },
		{ id: 't-4', status: 'running', planId: 'p-fold-0001', stepId: 'nope' },
	];
	const view = fold.foldPlan({ structure, tasks, children: [{ planId: 'p-child-0001', ownerTaskId: 't-9', stepId: 'develop', closed: false }] });
	assert.deepEqual(view.steps.map((step) => step.status), ['done', 'cancelled', 'done']);
	assert.deepEqual(view.steps.map((step) => step.taskIds), [['t-1'], ['t-2'], []]);
	assert.deepEqual(view.steps.map((step) => step.activeTaskIds), [[], ['t-2'], []], '活动事实是 taskIds 的子集（只看未落地任务）');
	assert.deepEqual(view.progress, { done: 2, total: 3 });
	assert.equal(view.needsClose, true, '全部终态但还没 close → 提示待关闭，不自动关');
	assert.equal(view.status, 'active');
	assert.equal(view.children.length, 1);
	assert.equal(view.close, null, '未关闭时 close 与 closed 同值 null');
});

await ok('A2b 步骤活动事实：跨页唯一活跃 / 仅终态 / 空步骤 / 显式终态优先', () => {
	const structure = structureOf();
	structure.steps[0].doneAt = 5_000;
	structure.steps[1].cancelledAt = 5_100;
	const tasks = [
		// 唯一活跃任务：服务端投影必须给出它，不依赖读侧当前拿了哪一页任务。
		{ id: 't-active', status: 'running', final: null, planId: 'p-fold-0001', stepId: 'dispatch' },
		{ id: 't-queued', status: 'queued', planId: 'p-fold-0001', stepId: 'dispatch' },
		// 仅终态：done / failed / cancelled 都算已落地。
		{ id: 't-done', status: 'done', final: 'done', planId: 'p-fold-0001', stepId: 'develop' },
		{ id: 't-failed', status: 'failed', final: 'failed', planId: 'p-fold-0001', stepId: 'develop' },
		{ id: 't-cancelled', status: 'cancelled', final: 'cancelled', planId: 'p-fold-0001', stepId: 'develop' },
	];
	const view = fold.foldPlan({ structure, tasks });
	const [dispatch, develop, accept] = view.steps;
	assert.deepEqual(dispatch.taskIds, ['t-active', 't-queued']);
	assert.deepEqual(dispatch.activeTaskIds, ['t-active', 't-queued'], '未落地任务都算活动事实');
	assert.equal(dispatch.status, 'done', '显式 doneAt 优先于活动事实');
	assert.deepEqual(develop.taskIds, ['t-cancelled', 't-done', 't-failed']);
	assert.deepEqual(develop.activeTaskIds, [], '仅终态任务不算活动');
	assert.equal(develop.status, 'cancelled', '显式 cancelledAt 优先于任务事实');
	assert.deepEqual(accept.taskIds, [], '空步骤没有绑定任务');
	assert.deepEqual(accept.activeTaskIds, [], '空步骤没有活动事实');
	assert.equal(accept.status, 'pending');
});

await ok('A3 closed 决定 status/isClosed/close；cancelled 也算终态；stepStatus 只认显式字段', () => {
	const structure = structureOf({ closed: { outcome: 'done', reason: '做完了', at: 3_000, by: 'main' } });
	const view = fold.foldPlan({ structure, tasks: [] });
	assert.equal(view.status, 'done');
	assert.equal(view.isClosed, true);
	assert.equal(view.close.outcome, 'done');
	assert.equal(view.closed.outcome, 'done');
	assert.equal(fold.planStepStatus({ doneAt: 1, cancelledAt: null }), 'done');
	assert.equal(fold.planStepStatus({ doneAt: null, cancelledAt: 1 }), 'cancelled');
	assert.equal(fold.planStepStatus({ doneAt: null, cancelledAt: null }), 'pending');
	assert.equal(fold.isStepTerminal({ doneAt: 1, cancelledAt: null }), true);
	assert.equal(fold.isStepTerminal({ doneAt: null, cancelledAt: 1 }), true);
	assert.equal(fold.isStepTerminal({ doneAt: null, cancelledAt: null }), false);
});

await ok('A4 纯函数：plan-fold.ts 没有 IO / env / 时间随机；plan-format 拒绝旧格式字段', () => {
	const source = readFileSync(join(root, 'server/hub/plan-fold.ts'), 'utf8');
	for (const pattern of [/from 'node:/, /process\.env/, /\bDate\.now\(\)/, /\bMath\.random\(/]) {
		assert.equal(pattern.test(source), false, `plan-fold.ts 不许出现 ${pattern}`);
	}
	const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
	for (const marker of ['judgments', 'acceptance', 'waived', 'STEP_KINDS', 'STEP_STAGE_ALLOWED']) {
		assert.equal(codeOnly.includes(marker), false, `plan-fold.ts 代码里不应再残留旧模型字段 ${marker}`);
	}
	const old = {
		v: 1,
		id: 'p-old-0001',
		parentSessionId: 'web-main',
		goal: '旧结构',
		delivery: 'shared',
		parentPlanId: null,
		parentStepId: null,
		rootPlanId: 'p-old-0001',
		rev: 1,
		createdBy: null,
		context: null,
		template: 'shared',
		createdAt: 1,
		updatedAt: 1,
		steps: [{ id: 'develop', kind: 'develop', title: '开发', owner: 'worker', dependsOn: [], criteria: [], verify: '', note: '' }],
	};
	assert.equal(format.normalizeStructure(old, 'p-old-0001'), undefined, '旧 v1 结构不被新代码接收');
});

/* ------------------------------ B. 迁移脚本 ------------------------------ */

function legacyPlan(id, overrides = {}) {
	return {
		v: 1,
		id,
		parentSessionId: 'web-main',
		goal: '旧计划夹具',
		delivery: 'shared',
		parentPlanId: 'p-parent-0001',
		parentStepId: 'develop',
		rootPlanId: 'p-parent-0001',
		supersedesPlanId: null,
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_005_000,
		createdBy: { sessionId: 's-worker', taskId: 't-worker-0001', agent: 'agent-dev' },
		context: { workspaceId: 'ws', delivery: 'shared', baseRef: 'HEAD', baseCommit: null, isolation: 'shared', allowedAgents: [], depth: 1, maxFanout: 2, credentialScopes: [] },
		template: 'shared',
		rev: 7,
		nudgeAt: null,
		steps: [
			{ id: 'dispatch', kind: 'dispatch', title: '派活', owner: 'main', dependsOn: [], criteria: ['x'], verify: '', note: '旧备注' },
			{ id: 'develop', kind: 'develop', title: '开发', owner: 'worker', dependsOn: ['dispatch'], criteria: [], verify: 'npm test', note: '' },
			{ id: 'accept', kind: 'accept', title: '验收', owner: 'main', dependsOn: ['develop'], criteria: [], verify: '', note: '等验收' },
			{ id: 'cleanup', kind: 'cleanup', title: '清理', owner: 'main', dependsOn: ['accept'], criteria: [], verify: '', note: '' },
		],
		...overrides,
	};
}

function writeLegacyPlan(plansDir, id, plan, judgments) {
	const dir = join(plansDir, id);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
	if (judgments !== undefined) writeFileSync(join(dir, 'judgments.jsonl'), judgments.map((row) => JSON.stringify(row)).join('\n') + (judgments.length ? '\n' : ''), 'utf8');
	return dir;
}

function baseJudgments() {
	return [
		{ kind: 'acceptance', step: 'develop', value: 'rejected', reason: '第一次不过，要改', at: 1_700_000_000_500, by: 'main', rev: 2 },
		{ kind: 'acceptance', step: 'develop', value: 'accepted', reason: '过了', at: 1_700_000_001_000, by: 'main', rev: 3 },
		{ kind: 'acceptance', step: 'accept', value: 'waived', reason: '这次不做', at: 1_700_000_002_000, by: 'main', rev: 4 },
		{ kind: 'structure', op: 'add', step: 'verify', reason: '补一步验证', at: 1_700_000_002_100, by: 'main', rev: 5 },
		{ kind: 'structure', op: 'drop', step: 'cleanup', reason: '并到 verify', at: 1_700_000_002_200, by: 'main', rev: 6 },
		{ kind: 'cleanup', ledger: { baseHead: 'abc1234', removed: [{ kind: 'worktree', target: 'wt-1', branch: 'b', tip: 't', state: 'removed', code: null, reason: '已并入' }], skipped: [], blocked: [] }, at: 1_700_000_003_500, by: 'main', rev: 7 },
		{ kind: 'close', outcome: 'done', reason: '做完了', evidence: ['PR #1'], at: 1_700_000_004_000, by: 'main', rev: 8 },
	];
}

await ok('B1 默认 dry-run：一个字节都不写，不建备份目录，打印翻译摘要', () => {
	const runtime = join(sandbox, 'dry');
	const plans = join(runtime, 'hub', 'plans');
	writeLegacyPlan(plans, 'p-old-0001', legacyPlan('p-old-0001'), baseJudgments());
	const before = createHash('sha256').update(readFileSync(join(plans, 'p-old-0001', 'plan.json'))).digest('hex');
	const result = spawnSync(process.execPath, [migrateScript, '--runtime', runtime], { encoding: 'utf8' });
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /\[plan\] p-old-0001/);
	assert.match(result.stdout, /需要迁移 1/);
	assert.match(result.stdout, /dry-run：没有写盘/);
	assert.equal(createHash('sha256').update(readFileSync(join(plans, 'p-old-0001', 'plan.json'))).digest('hex'), before, 'dry-run 不改源文件');
	assert.equal(existsSync(join(plans, 'p-old-0001', 'judgments.jsonl')), true, 'dry-run 不删判断日志');
	assert.deepEqual(readdirSync(runtime).filter((name) => name.startsWith('.migration-backup-')), [], 'dry-run 不建备份目录');
});

await ok('B2 --yes 落盘：字段按 §G.2 翻译，写前备份，judgments.jsonl 删除', () => {
	const runtime = join(sandbox, 'write');
	const plans = join(runtime, 'hub', 'plans');
	const originalPlan = legacyPlan('p-old-0001');
	const originalJudgments = baseJudgments();
	writeLegacyPlan(plans, 'p-old-0001', originalPlan, originalJudgments);
	// 主脑建的旧计划：createdBy.taskId=null → ownerTaskId=null。
	const mainPlan = legacyPlan('p-main-0002', {
		goal: '主脑旧计划',
		parentPlanId: null,
		parentStepId: null,
		rootPlanId: 'p-main-0002',
		createdBy: { sessionId: 'web-main', taskId: null, agent: 'main' },
		rev: 1,
	});
	writeLegacyPlan(plans, 'p-main-0002', mainPlan, []);
	const result = spawnSync(process.execPath, [migrateScript, '--runtime', runtime, '--yes'], { encoding: 'utf8' });
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /已写 2 个计划/);

	const dir = join(plans, 'p-old-0001');
	const raw = JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8'));
	assert.equal(existsSync(join(dir, 'judgments.jsonl')), false, '旧 judgments.jsonl 删除');
	// 旧字段一律丢弃；只有显式清单字段。
	for (const field of ['v', 'parentSessionId', 'parentPlanId', 'parentStepId', 'rootPlanId', 'createdBy', 'context', 'template', 'rev', 'nudgeAt', 'status', 'judgments', 'structureLog', 'close']) {
		assert.equal(field in raw, false, `plan.json 不应再有旧字段 ${field}`);
	}
	assert.equal(raw.ownerTaskId, 't-worker-0001', 'worker 子计划 ownerTaskId = createdBy.taskId');
	assert.equal(raw.goal, '旧计划夹具');
	assert.equal(raw.delivery, 'shared');
	assert.equal(raw.closed.outcome, 'done');
	assert.equal(raw.closed.reason, '做完了');
	assert.equal(raw.closed.at, 1_700_000_004_000);
	assert.equal(raw.closed.by, 'main');
	assert.ok(format.normalizeStructure(raw, 'p-old-0001'), '迁移产物能被新 normalizeStructure 读动');

	const byId = new Map(raw.steps.map((step) => [step.id, step]));
	for (const step of raw.steps) {
		assert.deepEqual(Object.keys(step).sort(), ['cancelledAt', 'dependsOn', 'doneAt', 'id', 'note', 'owner', 'title', 'verify'], `步骤字段只该有显式清单字段：${step.id}`);
	}
	const develop = byId.get('develop');
	assert.equal(develop.doneAt, 1_700_000_001_000, '末条 accepted → doneAt = judgment.at');
	assert.equal(develop.cancelledAt, null);
	assert.match(develop.note, /\[judgment\] accepted: 过了/, 'note 追加 accepted 理由');
	assert.match(develop.note, /rejected: 第一次不过，要改/, 'rejected 不置终态但记 note');
	assert.equal(develop.verify, 'npm test');
	const accept = byId.get('accept');
	assert.equal(accept.doneAt, null);
	assert.equal(accept.cancelledAt, 1_700_000_002_000, 'waived → cancelledAt = judgment.at');
	assert.match(accept.note, /waived: 这次不做/, 'note 追加 waived 理由');
	const verify = byId.get('verify');
	assert.ok(verify, 'structure op=add 合并进 steps（旧 steps 没有时补最小步骤）');
	assert.equal(verify.doneAt, null);
	const cleanup = byId.get('cleanup');
	assert.equal(cleanup.cancelledAt, 1_700_000_002_200, 'structure op=drop → cancelledAt');
	assert.match(cleanup.note, /并到 verify/, 'drop 的 note 记移除理由');
	assert.match(cleanup.note, /cleanup 记录/, 'cleanup 判断并入 note');
	assert.equal(cleanup.doneAt, null);
	assert.equal(byId.get('dispatch').note, '旧备注');

	const mainRaw = JSON.parse(readFileSync(join(plans, 'p-main-0002', 'plan.json'), 'utf8'));
	assert.equal(mainRaw.ownerTaskId, null, '主脑旧计划 ownerTaskId=null');
	assert.equal(mainRaw.closed, null);
	assert.equal(mainRaw.steps.length, 4);

	// 备份整批含原判判断日志；两处旧文件都在。
	const backups = readdirSync(runtime).filter((name) => name.startsWith('.migration-backup-'));
	assert.equal(backups.length, 1, '写前建一个备份目录');
	const backupDir = join(runtime, backups[0]);
	const backupPlan = JSON.parse(readFileSync(join(backupDir, 'plans', 'p-old-0001', 'plan.json'), 'utf8'));
	assert.equal(backupPlan.rev, 7, '备份是原文');
	assert.equal(readFileSync(join(backupDir, 'plans', 'p-old-0001', 'judgments.jsonl'), 'utf8').trim().split('\n').length, originalJudgments.length);
});

await ok('B3 幂等：再跑一次 --yes 0 改动、不新建备份目录、内容哈希不变', () => {
	const runtime = join(sandbox, 'write');
	const plans = join(runtime, 'hub', 'plans');
	const before = readFileSync(join(plans, 'p-old-0001', 'plan.json'), 'utf8');
	const backupsBefore = readdirSync(runtime).filter((name) => name.startsWith('.migration-backup-')).length;
	const result = spawnSync(process.execPath, [migrateScript, '--runtime', runtime, '--yes'], { encoding: 'utf8' });
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /需要迁移 0/);
	assert.match(result.stdout, /已是新格式 2/);
	assert.equal(readFileSync(join(plans, 'p-old-0001', 'plan.json'), 'utf8'), before, '幂等：文件内容不变');
	assert.equal(readdirSync(runtime).filter((name) => name.startsWith('.migration-backup-')).length, backupsBefore, '无改动不建新备份');
});

await ok('B4 混合失败整批不写：一份合法 + 一份坏计划 → 退出码 1，合法计划也不动、不建备份', () => {
	const runtime = join(sandbox, 'mixed');
	const plans = join(runtime, 'hub', 'plans');
	writeLegacyPlan(plans, 'p-good-0001', legacyPlan('p-good-0001'), baseJudgments());
	writeLegacyPlan(plans, 'p-bad-0002', legacyPlan('p-bad-0002', { delivery: 'unknown' }), []);
	const goodBefore = readFileSync(join(plans, 'p-good-0001', 'plan.json'), 'utf8');
	const goodJudgeBefore = readFileSync(join(plans, 'p-good-0001', 'judgments.jsonl'), 'utf8');
	const badBefore = readFileSync(join(plans, 'p-bad-0002', 'plan.json'), 'utf8');
	const result = spawnSync(process.execPath, [migrateScript, '--runtime', runtime, '--yes'], { encoding: 'utf8' });
	assert.notEqual(result.status, 0, '有坏计划必须失败');
	assert.match(result.stdout + result.stderr, /p-bad-0002/);
	assert.equal(readFileSync(join(plans, 'p-good-0001', 'plan.json'), 'utf8'), goodBefore, '合法计划不能被写半份');
	assert.equal(readFileSync(join(plans, 'p-good-0001', 'judgments.jsonl'), 'utf8'), goodJudgeBefore, '合法计划判断日志不能被删');
	assert.equal(readFileSync(join(plans, 'p-bad-0002', 'plan.json'), 'utf8'), badBefore);
	assert.deepEqual(readdirSync(runtime).filter((name) => name.startsWith('.migration-backup-')), [], '失败不建备份目录');
});

/* ------------------------------ C. 回放旧夹具到新 fold ------------------------------ */

await ok('C1 迁移产物回放：旧夹具翻译后 foldPlan 能读出 doneAt/cancelledAt/closed 对应状态', () => {
	const runtime = join(sandbox, 'write');
	const raw = JSON.parse(readFileSync(join(runtime, 'hub', 'plans', 'p-old-0001', 'plan.json'), 'utf8'));
	const structure = format.normalizeStructure(raw, 'p-old-0001');
	assert.ok(structure, '归一通过');
	const view = fold.foldPlan({ structure, tasks: [] });
	assert.equal(view.status, 'done');
	assert.equal(view.steps.find((step) => step.id === 'develop').status, 'done');
	assert.equal(view.steps.find((step) => step.id === 'accept').status, 'cancelled');
	assert.equal(view.steps.find((step) => step.id === 'cleanup').status, 'cancelled');
	assert.equal(view.steps.find((step) => step.id === 'verify').status, 'pending');
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-plan-fold',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
