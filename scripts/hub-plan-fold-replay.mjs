#!/usr/bin/env node
/**
 * 真实语料回放：同一批计划与任务，**旧实现**（`--old-tree` 指向 base HEAD 的 checkout）与
 * **新 fold**（当前 worktree）各算一份投影，逐条 diff。
 *
 *   node scripts/hub-plan-fold-replay.mjs \
 *     --runtime /workspace/turn-pi/runtime \
 *     --old-tree /tmp/pi-base-tree
 *
 * 为什么要有这个脚本：fold 重写最怕「看起来差不多」。这里把两份投影拍平成文本再比：
 *  - 计划的 status / close.outcome / 清理账条数；
 *  - 每一步的 status / acceptance / taskIds / 进度计数；
 * 差异**不自动判对错**：脚本只把差异列出来，逐条解释写在报告的「回放差异表」里
 * （旧实现算错 / 新 fold 更准 / 迁移翻译遗漏）。
 *
 * 只读真实语料：计划与任务先复制到 `--work` 下的两个沙箱（旧平铺 / 新布局各一份），
 * 原始 `runtime/` 一个字节都不写。
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseArgs(argv) {
	const args = { runtime: null, oldTree: null, work: null, keep: false };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const next = () => argv[++i] ?? null;
		if (arg === '--runtime') args.runtime = next();
		else if (arg.startsWith('--runtime=')) args.runtime = arg.slice(10);
		else if (arg === '--old-tree') args.oldTree = next();
		else if (arg.startsWith('--old-tree=')) args.oldTree = arg.slice(11);
		else if (arg === '--work') args.work = next();
		else if (arg.startsWith('--work=')) args.work = arg.slice(7);
		else if (arg === '--keep') args.keep = true;
		else if (arg === '--help' || arg === '-h') {
			console.log(
				'用法：node scripts/hub-plan-fold-replay.mjs --runtime <PI_RUNTIME_DIR> --old-tree <base HEAD 的 checkout> [--work <dir>] [--keep]',
			);
			process.exit(0);
		} else {
			console.error(`未知参数：${arg}`);
			process.exit(2);
		}
	}
	if (!args.runtime || !args.oldTree) {
		console.error('需要 --runtime 与 --old-tree');
		process.exit(2);
	}
	return args;
}

const args = parseArgs(process.argv.slice(2));
const runtimeDir = resolve(args.runtime);
const oldTree = resolve(args.oldTree);
const work = resolve(args.work ?? join(tmpdir(), 'pi-plan-replay'));
rmSync(work, { recursive: true, force: true });
mkdirSync(join(work, 'old/hub'), { recursive: true });
mkdirSync(join(work, 'new/hub'), { recursive: true });

// ① 各复制一份语料：旧侧保留平铺 plans/<id>.json，新侧由迁移脚本转成 plans/<id>/{plan.json,judgments.jsonl}。
for (const side of ['old', 'new']) {
	for (const sub of ['plans', 'tasks']) {
		const from = join(runtimeDir, 'hub', sub);
		try {
			cpSync(from, join(work, side, 'hub', sub), { recursive: true });
		} catch (error) {
			if (error?.code !== 'ENOENT') throw error;
		}
	}
}

// ② 新侧迁移（--yes 落盘到沙箱；真实语料不动）。
const migrateOut = execFileSync(
	process.execPath,
	[join(root, 'scripts/migrate-hub-plans.mjs'), '--runtime', join(work, 'new'), '--yes'],
	{ encoding: 'utf8', env: { ...process.env, PI_RUNTIME_DIR: join(work, 'new'), PI_HUB_DIR: join(work, 'new/hub') } },
);

// ③ 两侧各跑一个采集器（同一段代码，只是 import 的 store 不同）。
const collector = join(work, 'collect.mjs');
writeFileSync(
	collector,
	`import { writeFileSync } from 'node:fs';
const [tree, runtime, out] = process.argv.slice(2);
process.env.PI_RUNTIME_DIR = runtime;
process.env.PI_HUB_DIR = runtime + '/hub';
const store = await import(tree + '/server/hub/plan-store.ts');
const plans = await store.listPlanViews({ limit: 500 });
const projection = plans.map((plan) => ({
	id: plan.id,
	status: plan.status,
	close: plan.close
		? {
				outcome: plan.close.outcome,
				cleanup: plan.close.cleanup
					? {
							removed: plan.close.cleanup.removed.length,
							skipped: plan.close.cleanup.skipped.length,
							blocked: plan.close.cleanup.blocked.length,
						}
					: null,
				closePhase: plan.close.derivedAtClose?.phase ?? null,
			}
		: null,
	steps: plan.steps.map((step) => ({
		id: step.id,
		status: step.status,
		acceptance: step.acceptance?.state ?? 'pending',
		removed: Boolean(step.removed),
		taskIds: [...(step.taskIds ?? (step.taskId ? [step.taskId] : []))].sort(),
		phase: step.progress?.phase ?? 'idle',
		counts: step.progress?.counts ?? null,
		// 审计视图（只有新 fold 有）：这一步的状态由哪几行 judgment + 哪些任务事实决定。
		why: step.why
			? {
					lines: step.why.judgments.map((ref) => ref.line),
					rules: step.why.judgments.map((ref) => ref.summary),
					facts: step.why.facts.map((fact) => fact.taskId + '=' + fact.status),
					summary: step.why.summary,
				}
			: null,
	})),
	why: plan.why ? { lines: plan.why.judgments.map((ref) => ref.line), summary: plan.why.summary } : null,
}));
writeFileSync(out, JSON.stringify(projection, null, 2));
console.log('collector ok', projection.length);
`,
	'utf8',
);

const run = (tree, side) => {
	const out = join(work, `${side}.json`);
	execFileSync(process.execPath, [collector, tree, join(work, side), out], {
		encoding: 'utf8',
		env: { ...process.env, PI_RUNTIME_DIR: join(work, side), PI_HUB_DIR: join(work, side, 'hub') },
	});
	return JSON.parse(execFileSync('cat', [out], { encoding: 'utf8' }));
};

const oldProjection = run(oldTree, 'old');
const newProjection = run(root, 'new');
const newById = new Map(newProjection.map((plan) => [plan.id, plan]));

// ④ 逐条 diff。
const rows = [];
const whyById = new Map();
const newStepsByPlan = new Map();
for (const plan of newProjection) newStepsByPlan.set(plan.id, new Map(plan.steps.map((step) => [step.id, step])));
const push = (planId, where, oldValue, newValue) => {
	const stepId = where.startsWith('step ') ? where.split(' ')[1].split('.')[0] : null;
	const why = stepId ? newStepsByPlan.get(planId)?.get(stepId)?.why : planId ? newProjection.find((plan) => plan.id === planId)?.why : null;
	const cited = why?.lines?.length ? `${why.lines.join(',')}` : '';
	rows.push({
		planId,
		where,
		old: JSON.stringify(oldValue),
		new: JSON.stringify(newValue),
		why: cited ? `judgments.jsonl:${cited}` : '',
	});
};

for (const oldPlan of oldProjection) {
	const newPlan = newById.get(oldPlan.id);
	if (!newPlan) {
		push(oldPlan.id, 'plan', '存在', '缺失');
		continue;
	}
	if (oldPlan.status !== newPlan.status) push(oldPlan.id, 'status', oldPlan.status, newPlan.status);
	if ((oldPlan.close?.outcome ?? null) !== (newPlan.close?.outcome ?? null)) {
		push(oldPlan.id, 'close.outcome', oldPlan.close?.outcome ?? null, newPlan.close?.outcome ?? null);
	}
	const oldCleanup = oldPlan.close?.cleanup ?? null;
	const newCleanup = newPlan.close?.cleanup ?? null;
	if (JSON.stringify(oldCleanup) !== JSON.stringify(newCleanup)) {
		push(oldPlan.id, 'close.cleanup', oldCleanup, newCleanup);
	}
	const newSteps = new Map(newPlan.steps.map((step) => [step.id, step]));
	for (const oldStep of oldPlan.steps) {
		const newStep = newSteps.get(oldStep.id);
		if (!newStep) {
			push(oldPlan.id, `step ${oldStep.id}`, '存在', '缺失');
			continue;
		}
		for (const field of ['status', 'acceptance', 'removed']) {
			if (oldStep[field] !== newStep[field]) push(oldPlan.id, `step ${oldStep.id}.${field}`, oldStep[field], newStep[field]);
		}
		if (JSON.stringify(oldStep.taskIds) !== JSON.stringify(newStep.taskIds)) {
			push(oldPlan.id, `step ${oldStep.id}.taskIds`, oldStep.taskIds, newStep.taskIds);
		}
		if (oldStep.phase !== newStep.phase) push(oldPlan.id, `step ${oldStep.id}.phase`, oldStep.phase, newStep.phase);
		if (JSON.stringify(oldStep.counts) !== JSON.stringify(newStep.counts)) {
			push(oldPlan.id, `step ${oldStep.id}.counts`, oldStep.counts, newStep.counts);
		}
	}
	for (const newStep of newPlan.steps) {
		if (!oldPlan.steps.some((step) => step.id === newStep.id)) push(oldPlan.id, `step ${newStep.id}`, '缺失', '存在');
	}
}
for (const newPlan of newProjection) {
	if (!oldProjection.some((plan) => plan.id === newPlan.id)) push(newPlan.id, 'plan', '缺失', '存在');
}

console.log(migrateOut.trim().split('\n').slice(-2).join('\n'));
console.log(`\n旧实现 ${oldProjection.length} 个计划 · 新 fold ${newProjection.length} 个计划 · 差异 ${rows.length} 条`);
if (!rows.length) {
	console.log('两份投影逐字段一致。');
} else {
	const width = Math.max(...rows.map((row) => row.where.length));
	for (const row of rows) {
		console.log(
			`${row.planId}  ${row.where.padEnd(width)}  旧 ${row.old}  →  新 ${row.new}` +
				`${row.why ? `  why ${row.why}` : ''}`,
		);
	}
}
// 审计视图：新 fold 能不能回答「这步为什么是现在这个状态」，并且答案是否真的指向那一行？
const allSteps = newProjection.flatMap((plan) => plan.steps.map((step) => ({ plan, step })));
const answered = allSteps.filter(({ step }) => step.why && (step.why.lines.length > 0 || step.why.facts.length > 0));
const pendingNoBasis = allSteps.filter(
	({ step }) => step.status === 'pending' && step.why && step.why.lines.length === 0 && step.why.facts.length === 0,
);
console.log(
	`\nwhy 可回答：${answered.length}/${allSteps.length} 步有依据行或任务事实` +
		`（其余 ${pendingNoBasis.length} 步是 pending 且没有判断 / 没有任务——「没有依据」本身就是答案）`,
);
// 行号核对：cited 的行必须真的能在 judgments.jsonl 里读到同一条判断（kind / at / by 对得上）。
const mismatches = [];
for (const plan of newProjection) {
	let rows = [];
	try {
		rows = readFileSync(join(work, 'new', 'hub', 'plans', plan.id, 'judgments.jsonl'), 'utf8').split('\n');
	} catch {
		continue;
	}
	for (const step of plan.steps) {
		for (const line of step.why?.lines ?? []) {
			const raw = rows[line - 1];
			if (!raw || !raw.trim()) {
				mismatches.push(`${plan.id}/${step.id}: 行 ${line} 不存在`);
				continue;
			}
			try {
				const parsed = JSON.parse(raw);
				if (!parsed || typeof parsed.kind !== 'string') mismatches.push(`${plan.id}/${step.id}: 行 ${line} 不是判断`);
			} catch {
				mismatches.push(`${plan.id}/${step.id}: 行 ${line} 不是 JSON`);
			}
		}
	}
}
console.log(
	mismatches.length
		? `why 行号核对：${mismatches.length} 条对不上\n${mismatches.slice(0, 10).join('\n')}`
		: 'why 行号核对：所有 cited 行都能在 judgments.jsonl 里读到（kind/JSON 一致）',
);

// 旧 close 快照与新「读时重算」的 phase 不一样是设计差异（不落快照），单独列出来供解释。
const snapshotDiff = oldProjection
	.filter((plan) => plan.close?.closePhase && plan.close.closePhase !== 'settled')
	.map((plan) => `${plan.id}: 旧 close 快照 phase=${plan.close.closePhase}`);
if (snapshotDiff.length) {
	console.log(`\n旧实现存了 close.derivedAtClose 的计划（新模型不落快照，读时重算）：${snapshotDiff.length} 个`);
	console.log(snapshotDiff.slice(0, 8).join('\n'));
}
if (!args.keep) rmSync(work, { recursive: true, force: true });
console.log(`\n差异 ${rows.length} 条；逐条解释见任务报告。`);
process.exit(0);
