#!/usr/bin/env node
/**
 * 真实语料回放（P3 显式清单口径）：同一批计划与任务，**旧实现**（`--old-tree` 指向 P3 之前的
 * checkout，例如基线 `9753478`）与**新 fold**（当前 worktree）各算一份投影，按新口径逐项核对。
 *
 *   node scripts/hub-plan-fold-replay.mjs \
 *     --runtime /workspace/turn-pi/runtime \
 *     --old-tree /tmp/pi-old-tree
 *
 * 新口径投影核对 `steps[].doneAt/cancelledAt/status`、计划 `closed`、任务侧 `taskIds`，以及
 * 每一步的 `owner/verify/dependsOn` 配置：
 *  - 新侧先跑 `scripts/migrate-hub-minimal-tasks.mjs --yes` 与
 *    `scripts/migrate-hub-minimal-plans.mjs --yes`（都用沙箱 runtime，真实语料一个字节不写）；
 *  - 旧树算出来的 acceptance/removed/close 翻译成「按 §G.2 迁移后**应该**得到的显式清单」，
 *    与新侧实际投影比较；旧模型独有的派生状态（running/awaiting_accept/blocked 等）只作为
 *    「按新口径解释」计数，不算差异；
 *  - `owner/verify/dependsOn` 直接从未迁移的旧 `plan.json` + 旧 `judgments.jsonl` 独立推导
 *    （不复用迁移脚本的输出），逐项与迁后实际值比较；缺失/多出步骤或配置变动未解释都失败；
 *  - **任何未解释差异、解析失败、计划缺失/多出都 exit 1**（不再像旧脚本那样 144 条差异还 exit 0）；
 *  - 输出差异时不打印 verify 命令正文，只报长度与摘要，避免把命令里的参数/密钥带进日志。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PLAN_ID_RE = /^p-[a-z0-9-]{4,40}$/;

function parseArgs(argv) {
	const args = { runtime: null, oldTree: null, work: null, keep: false };
	const takeValue = (index, flag) => {
		const value = argv[index];
		if (value === undefined || value === '' || value.startsWith('--')) {
			console.error(`${flag} 需要一个非空值`);
			process.exit(2);
		}
		return value;
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--runtime') args.runtime = takeValue(++i, '--runtime');
		else if (arg.startsWith('--runtime=')) {
			const value = arg.slice(10);
			if (!value) { console.error('--runtime 需要一个非空值'); process.exit(2); }
			args.runtime = value;
		} else if (arg === '--old-tree') args.oldTree = takeValue(++i, '--old-tree');
		else if (arg.startsWith('--old-tree=')) {
			const value = arg.slice(11);
			if (!value) { console.error('--old-tree 需要一个非空值'); process.exit(2); }
			args.oldTree = value;
		} else if (arg === '--work') args.work = takeValue(++i, '--work');
		else if (arg.startsWith('--work=')) {
			const value = arg.slice(7);
			if (!value) { console.error('--work 需要一个非空值'); process.exit(2); }
			args.work = value;
		} else if (arg === '--keep') args.keep = true;
		else if (arg === '--help' || arg === '-h') {
			console.log(
				'用法：node scripts/hub-plan-fold-replay.mjs --runtime <PI_RUNTIME_DIR> --old-tree <P3 之前的 checkout> [--work <dir>] [--keep]',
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
const within = (child, parent) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
const overlaps = (a, b) => within(a, b) || within(b, a);
/** 解析到真实路径（含符号链接）；路径尚不存在时回溯到最近的已存在祖先再拼回尾部。 */
function actualPath(path) {
	const absolute = resolve(path);
	const tail = [];
	let current = absolute;
	while (true) {
		try {
			const real = realpathSync(current);
			return tail.length ? join(real, ...tail.reverse()) : real;
		} catch (error) {
			if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
		}
		const parent = dirname(current);
		if (parent === current) return absolute;
		tail.push(basename(current));
		current = parent;
	}
}
const pathTargets = [
	['--runtime 语料目录', runtimeDir],
	['--old-tree', oldTree],
	['代码树', root],
];
const actualTargets = pathTargets.map(([label, path]) => [label, actualPath(path)]);
function rejectWorkOverlap(candidatePath, candidateActual, cleanup = null) {
	for (const [label, other] of [...pathTargets, ...actualTargets]) {
		if (overlaps(candidatePath, other) || overlaps(candidateActual, other)) {
			if (cleanup) cleanup();
			console.error(`--work 沙箱不能与${label}重叠：${candidateActual} ↔ ${other}`);
			process.exit(2);
		}
	}
}
// 先核对 --work 的（真实）路径：符号链接也不能把沙箱绕进语料 / old-tree / 代码树。
if (args.work !== null) {
	const requestedWork = resolve(args.work);
	rejectWorkOverlap(requestedWork, actualPath(requestedWork));
}

/** 回放子进程只继承非 PI_* 环境（PI_REPLAY_STUB_PROJECTION 是回放夹具专用口），路径全由显式覆盖给。 */
function childEnv(overrides = {}) {
	const env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (key.startsWith('PI_') && key !== 'PI_REPLAY_STUB_PROJECTION') continue;
		env[key] = value;
	}
	return { ...env, ...overrides };
}

/* ---- 源文件清单：计划以语料目录里每个 plan 目录为真相；缺失/解析失败/两侧都缺都必须失败。 ---- */
const sourcePlansDir = join(runtimeDir, 'hub', 'plans');
const sourcePlanIds = [];
const errors = [];
let sourcePlanEntries = [];
try {
	sourcePlanEntries = readdirSync(sourcePlansDir, { withFileTypes: true });
} catch (error) {
	if (error?.code !== 'ENOENT') throw error;
}
for (const entry of sourcePlanEntries.sort((a, b) => a.name.localeCompare(b.name))) {
	if (entry.name.startsWith('.')) continue;
	if (!entry.isDirectory()) {
		if (entry.name.endsWith('.json')) errors.push(`计划源文件不是目录布局（会漏读）：${entry.name}`);
		continue;
	}
	const id = entry.name;
	if (!PLAN_ID_RE.test(id)) {
		errors.push(`计划目录名不合法：${id}`);
		continue;
	}
	sourcePlanIds.push(id);
	const planPath = join(sourcePlansDir, id, 'plan.json');
	if (!existsSync(planPath)) {
		errors.push(`${id}：缺少 plan.json`);
		continue;
	}
	let raw;
	try {
		raw = JSON.parse(readFileSync(planPath, 'utf8'));
	} catch (error) {
		errors.push(`${id}：plan.json 解析失败（${error.message}）`);
		continue;
	}
	if (raw && typeof raw === 'object' && raw.id !== undefined && raw.id !== id) {
		errors.push(`${id}：plan.json 的 id=${raw.id} 与目录名不一致`);
	}
	const jpath = join(sourcePlansDir, id, 'judgments.jsonl');
	if (existsSync(jpath)) {
		const lines = readFileSync(jpath, 'utf8').split('\n');
		for (let i = 0; i < lines.length; i += 1) {
			if (!lines[i].trim()) continue;
			try {
				JSON.parse(lines[i]);
			} catch (error) {
				errors.push(`${id}：judgments.jsonl 第 ${i + 1} 行解析失败（${error.message}）`);
			}
		}
	}
}

// 源清单预检失败：提前退出，不建沙箱、不碰调用者 --work 的任何文件。
if (errors.length) {
	console.error(`\n回放源清单校验失败 ${errors.length} 条：`);
	for (const error of errors) console.error(`  ✗ ${error}`);
	process.exit(1);
}

// 不递归删除调用者提供的目录：显式 --work 下只建本次专有子目录；默认也每次 mkdtemp 隔离（多次回放互不删除）。
let work;
if (args.work !== null) {
	const base = resolve(args.work);
	const info = existsSync(base) ? statSync(base) : null;
	if (info && !info.isDirectory()) {
		console.error(`--work 不是目录：${base}`);
		process.exit(2);
	}
	mkdirSync(base, { recursive: true });
	work = mkdtempSync(join(base, 'run-'));
} else {
	work = mkdtempSync(join(tmpdir(), 'pi-plan-replay-'));
}
rejectWorkOverlap(work, actualPath(work), () => rmSync(work, { recursive: true, force: true }));
mkdirSync(join(work, 'old/hub'), { recursive: true });
mkdirSync(join(work, 'new/hub'), { recursive: true });

// ① 各复制一份语料（只读真实 runtime）。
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

// ② 新侧迁移（--yes 只落沙箱）：任务先迁到 v2（新 task-store 才 fold 得动），再迁计划到显式清单。
const migrateEnv = childEnv({ PI_RUNTIME_DIR: join(work, 'new'), PI_HUB_DIR: join(work, 'new/hub') });
const runMigrate = (script, label) => {
	const result = spawnSync(process.execPath, [script, '--runtime', join(work, 'new'), '--yes'], {
		encoding: 'utf8',
		env: migrateEnv,
		maxBuffer: 64 * 1024 * 1024,
	});
	const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
	if (result.status !== 0) {
		const failedLines = out
			.split('\n')
			.map((line) => line.trim())
			.filter((line) => line.startsWith('✗'));
		if (failedLines.length) for (const line of failedLines) errors.push(`${label}失败：${line}`);
		else errors.push(`${label}失败（exit ${result.status}）：${out.trim().split('\n').slice(-3).join(' / ')}`);
	}
	return out;
};
const taskMigrateOut = runMigrate(join(root, 'scripts/migrate-hub-minimal-tasks.mjs'), '任务迁移');
const planMigrateOut = runMigrate(join(root, 'scripts/migrate-hub-minimal-plans.mjs'), '计划迁移');

// ③ 两侧各跑同一段采集器（只是 import 的 plan-store 不同）。
const collector = join(work, 'collect.mjs');
writeFileSync(
	collector,
	`import { writeFileSync } from 'node:fs';
const [tree, runtime, out] = process.argv.slice(2);
process.env.PI_RUNTIME_DIR = runtime;
process.env.PI_HUB_DIR = runtime + '/hub';
process.env.PI_HUB_AUTO_RESUME = 'off';
process.env.PI_HUB_STARTUP_RECOVER = 'off';
const store = await import(tree + '/server/hub/plan-store.ts');
const plans = await store.listPlanViews({ limit: 100000 });
const projection = plans.map((plan) => {
	const close = plan.closed && typeof plan.closed === 'object' ? plan.closed : plan.close && typeof plan.close === 'object' ? plan.close : null;
	return {
		id: plan.id,
		status: plan.status,
		closed: Boolean(close),
		close: close
			? {
					outcome: close.outcome,
					reason: close.reason,
					at: close.at,
					by: close.by,
					cleanup: close.cleanup
						? {
								removed: close.cleanup.removed?.length ?? 0,
								skipped: close.cleanup.skipped?.length ?? 0,
								blocked: close.cleanup.blocked?.length ?? 0,
							}
						: null,
				}
			: null,
		steps: plan.steps.map((step) => ({
			id: step.id,
			status: step.status,
			doneAt: step.doneAt ?? null,
			cancelledAt: step.cancelledAt ?? null,
			// 旧视图没有 doneAt/cancelledAt，但有 acceptance/removed；这两个只用于「按新口径解释」。
			acceptance: step.acceptance?.state ?? null,
			removed: Boolean(step.removed),
			taskIds: [...(step.taskIds ?? [])].map(String).sort(),
			// 步骤配置：新侧由显式清单给出；旧侧没有这些字段也不影响既有对照。
			owner: typeof step.owner === 'string' ? step.owner : null,
			verify: typeof step.verify === 'string' ? step.verify : null,
			dependsOn: Array.isArray(step.dependsOn) ? [...step.dependsOn] : [],
		})),
	};
});
writeFileSync(out, JSON.stringify(projection, null, 2));
console.log('collector ok', projection.length);
`,
	'utf8',
);

const run = (tree, side) => {
	const out = join(work, `${side}.json`);
	const result = spawnSync(process.execPath, [collector, tree, join(work, side), out], {
		encoding: 'utf8',
		env: childEnv({
			PI_RUNTIME_DIR: join(work, side),
			PI_HUB_DIR: join(work, side, 'hub'),
			PI_HUB_AUTO_RESUME: 'off',
			PI_HUB_STARTUP_RECOVER: 'off',
		}),
	});
	if (result.status !== 0) {
		throw new Error(`${side} 侧采集失败（exit ${result.status}）：${(result.stderr || result.stdout || '').trim()}`);
	}
	return JSON.parse(readFileSync(out, 'utf8'));
};

const oldProjection = run(oldTree, 'old');
const newProjection = run(root, 'new');

const planIdsOnDisk = (side) => {
	const dir = join(work, side, 'hub', 'plans');
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && PLAN_ID_RE.test(entry.name) && existsSync(join(dir, entry.name, 'plan.json')))
		.map((entry) => entry.name)
		.sort();
};
const oldPlanIdsOnDisk = planIdsOnDisk('old');
const newPlanIdsOnDisk = planIdsOnDisk('new');

const addError = (message) => {
	if (!errors.includes(message)) errors.push(message);
};
// 解析失败 / 被 plan-store 静默跳过 / 两侧同时缺 = 失败，不能拿「两边都少了同一份」当一致。
const oldIds = new Set(oldProjection.map((plan) => plan.id));
const newIds = new Set(newProjection.map((plan) => plan.id));
const oldById = new Map(oldProjection.map((plan) => [plan.id, plan]));
const newById = new Map(newProjection.map((plan) => [plan.id, plan]));
for (const id of oldPlanIdsOnDisk) if (!oldIds.has(id)) addError(`旧树解析失败/跳过计划：${id}`);
for (const id of newPlanIdsOnDisk) if (!newIds.has(id)) addError(`新 fold 解析失败/跳过计划：${id}`);
for (const id of sourcePlanIds) {
	if (!oldById.has(id)) addError(`旧侧缺计划：${id}`);
	if (!newById.has(id)) addError(`新侧缺计划：${id}`);
}
const sourceIdSet = new Set(sourcePlanIds);
for (const plan of oldProjection) if (!sourceIdSet.has(plan.id)) addError(`旧侧多出计划：${plan.id}`);
for (const plan of newProjection) if (!sourceIdSet.has(plan.id)) addError(`新侧多出计划：${plan.id}`);

// ④ 按新口径核对：旧视图 → §G.2 迁移后应有的显式清单。
const clip = (value, max) => {
	const text = String(value ?? '').trim();
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const normalizeBy = (by) => (by === 'user' || by === 'worker' ? by : 'main');

function loadOldRaw(planId) {
	const dir = join(work, 'old/hub/plans', planId);
	let raw = null;
	let judgments = [];
	try {
		raw = JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8'));
	} catch (error) {
		errors.push(`${planId}：旧 plan.json 读不出来（${error.message}）`);
	}
	const jpath = join(dir, 'judgments.jsonl');
	if (existsSync(jpath)) {
		const lines = readFileSync(jpath, 'utf8').split('\n');
		for (let i = 0; i < lines.length; i += 1) {
			if (!lines[i].trim()) continue;
			try {
				judgments.push({ value: JSON.parse(lines[i]), index: i });
			} catch (error) {
				errors.push(`${planId}：judgments.jsonl 第 ${i + 1} 行解析失败（${error.message}）`);
			}
		}
	}
	return { raw, judgments };
}

const oldRawCache = new Map();
const rawOf = (planId) => {
	if (!oldRawCache.has(planId)) oldRawCache.set(planId, loadOldRaw(planId));
	return oldRawCache.get(planId);
};

/** 旧视图一步在 §G.2 迁移后应有的 doneAt/cancelledAt（与 migrate-hub-minimal-plans.mjs 同一口径）。 */
function expectedStepTimes(planId, stepId) {
	const { raw, judgments } = rawOf(planId);
	const timeFallback = Number(raw?.updatedAt) || Number(raw?.createdAt) || 0;
	const rawStep = Array.isArray(raw?.steps) ? raw.steps.find((step) => step?.id === stepId) : undefined;
	if (rawStep?.removed && typeof rawStep.removed === 'object') {
		return { doneAt: null, cancelledAt: Number(rawStep.removed.at) || timeFallback };
	}
	const ordered = judgments
		.filter((item) => item.value && typeof item.value === 'object' && item.value.kind === 'acceptance' && item.value.step === stepId)
		.sort((a, b) => (Number(a.value.at) || 0) - (Number(b.value.at) || 0) || a.index - b.index);
	const last = ordered[ordered.length - 1]?.value;
	if (!last) return { doneAt: null, cancelledAt: null };
	const at = Number(last.at) || timeFallback;
	if (last.value === 'accepted') return { doneAt: at, cancelledAt: null };
	if (last.value === 'waived') return { doneAt: null, cancelledAt: at };
	return { doneAt: null, cancelledAt: null };
}

const unexplained = [];
const explained = new Map();
const unexplainedKeys = new Set();
const noteExplained = (planId, where, oldValue, newValue, why) => {
	const key = why;
	explained.set(key, (explained.get(key) ?? 0) + 1);
};
const pushUnexplained = (planId, where, expected, actual) => {
	const key = JSON.stringify([planId, where, expected, actual]);
	if (unexplainedKeys.has(key)) return;
	unexplainedKeys.add(key);
	unexplained.push({ planId, where, expected, actual });
};

/**
 * 独立从旧树未迁移的原始数据推导每一步在 §G.2 迁移后的应有配置。
 * 只读旧 plan.json + 旧 judgments.jsonl，不读取也不调用迁移脚本的产物/函数。
 */
const STEP_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;
const STEP_OWNERS = new Set(['main', 'worker', 'system']);
// 与 §G.2 的字段收敛口径一致：字符串 trim 后按字段上限截断；dependsOn 去空、上限 10 项、每项 30 字。
function migratedClip(value, max) {
	return String(value ?? '').trim().slice(0, max);
}
function expectedStepConfigs(planId) {
	const { raw, judgments } = rawOf(planId);
	const expected = new Map();
	if (!raw || typeof raw !== 'object') return expected;
	const usedIds = new Set();
	const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
	rawSteps.forEach((step, index) => {
		if (!step || typeof step !== 'object' || Array.isArray(step)) return;
		let stepId = typeof step.id === 'string' && STEP_ID_RE.test(step.id) ? step.id : '';
		if (!stepId) stepId = `step-${index + 1}`;
		if (usedIds.has(stepId)) {
			const base = stepId;
			for (let n = 2; n < 100; n += 1) {
				if (!usedIds.has(`${base}-${n}`)) {
					stepId = `${base}-${n}`;
					break;
				}
			}
		}
		usedIds.add(stepId);
		const kind = typeof step.kind === 'string' ? step.kind : '';
		const owner =
			STEP_OWNERS.has(step.owner) ? step.owner : kind === 'develop' || kind === 'merge' ? 'worker' : 'main';
		const dependsOn = Array.isArray(step.dependsOn)
			? step.dependsOn
					.map((item) => migratedClip(item, 30))
					.filter(Boolean)
					.slice(0, 10)
			: [];
		expected.set(stepId, {
			owner,
			verify: migratedClip(step.verify, 500),
			dependsOn,
			origin: `旧 steps[${index}]`,
		});
	});
	const ordered = judgments
		.filter((item) => item && item.value && typeof item.value === 'object')
		.sort((a, b) => (Number(a.value.at) || 0) - (Number(b.value.at) || 0) || a.index - b.index);
	for (const { value: judgment } of ordered) {
		if (!judgment || (judgment.kind !== 'acceptance' && judgment.kind !== 'structure')) continue;
		if (typeof judgment.step !== 'string' || !judgment.step) continue;
		if (expected.has(judgment.step)) continue;
		// 只出现在旧判断日志里的步骤：迁移补最小步骤（owner=worker, verify 空, 无依赖）。
		expected.set(judgment.step, {
			owner: 'worker',
			verify: '',
			dependsOn: [],
			origin: `旧 judgments ${judgment.kind}${judgment.op ? ` ${judgment.op}` : ''} 补步`,
		});
	}
	return expected;
}

for (const oldPlan of oldProjection) {
	const newPlan = newById.get(oldPlan.id);
	if (!newPlan) {
		pushUnexplained(oldPlan.id, 'plan', '存在', '缺失');
		continue;
	}
	// closed（新模型是对象 null；旧模型是 close 对象 null）
	if (oldPlan.closed !== newPlan.closed) pushUnexplained(oldPlan.id, 'closed', oldPlan.closed, newPlan.closed);
	if (oldPlan.close && newPlan.close) {
		if (oldPlan.close.outcome !== newPlan.close.outcome) {
			pushUnexplained(oldPlan.id, 'closed.outcome', oldPlan.close.outcome, newPlan.close.outcome);
		}
		if (clip(oldPlan.close.reason, 1000) !== clip(newPlan.close.reason, 1000)) {
			pushUnexplained(oldPlan.id, 'closed.reason', clip(oldPlan.close.reason, 1000), clip(newPlan.close.reason, 1000));
		}
		if (oldPlan.close.at !== newPlan.close.at) {
			pushUnexplained(oldPlan.id, 'closed.at', oldPlan.close.at, newPlan.close.at);
		}
		const expectedBy = normalizeBy(oldPlan.close.by);
		if (expectedBy !== newPlan.close.by) {
			pushUnexplained(oldPlan.id, 'closed.by', expectedBy, newPlan.close.by);
		}
		if (oldPlan.close.by !== expectedBy) {
			noteExplained(oldPlan.id, 'closed.by', oldPlan.close.by, newPlan.close.by, '新模型 closed.by 只留 main/user/worker（system/migrated 归 main）');
		}
	}
	// 计划 status：新模型未关闭恒 active（不再从步骤派生）。
	const expectedStatus = newPlan.closed ? newPlan.close?.outcome ?? 'active' : 'active';
	if (newPlan.status !== expectedStatus) {
		pushUnexplained(oldPlan.id, 'status', expectedStatus, newPlan.status);
	}
	if (oldPlan.status !== newPlan.status) {
		if (!oldPlan.closed) {
			noteExplained(
				oldPlan.id,
				'status',
				oldPlan.status,
				newPlan.status,
				'计划未 closed 时新模型恒 active（旧模型从步骤派生 done/blocked）',
			);
		} else {
			pushUnexplained(oldPlan.id, 'status', oldPlan.status, newPlan.status);
		}
	}

	// 步骤：集合 + taskIds + 显式终态（doneAt/cancelledAt）+ status。
	const newSteps = new Map(newPlan.steps.map((step) => [step.id, step]));
	const oldStepIds = new Set(oldPlan.steps.map((step) => step.id));
	const { raw: oldRaw, judgments: oldJudgments } = rawOf(oldPlan.id);
	const structureAddedIds = new Set(
		oldJudgments
			.map((item) => item.value)
			.filter((judgment) => judgment?.kind === 'structure' && (judgment.op === 'add' || judgment.op === 'drop'))
			.map((judgment) => judgment.step),
	);
	for (const oldStep of oldPlan.steps) {
		const newStep = newSteps.get(oldStep.id);
		if (!newStep) {
			pushUnexplained(oldPlan.id, `step ${oldStep.id}`, '存在', '缺失');
			continue;
		}
		if (JSON.stringify(oldStep.taskIds) !== JSON.stringify(newStep.taskIds)) {
			pushUnexplained(oldPlan.id, `step ${oldStep.id}.taskIds`, oldStep.taskIds, newStep.taskIds);
		}
		const times = expectedStepTimes(oldPlan.id, oldStep.id);
		// removed 的步骤在旧视图 acceptance 可能还是 accepted；新口径以 removed 为准置 cancelledAt。
		const expectedStepStatus = oldStep.removed
			? 'cancelled'
			: oldStep.acceptance === 'accepted'
				? 'done'
				: oldStep.acceptance === 'waived'
					? 'cancelled'
					: 'pending';
		if (newStep.status !== expectedStepStatus) {
			pushUnexplained(oldPlan.id, `step ${oldStep.id}.status`, expectedStepStatus, newStep.status);
		}
		if (newStep.doneAt !== times.doneAt) {
			pushUnexplained(oldPlan.id, `step ${oldStep.id}.doneAt`, times.doneAt, newStep.doneAt);
		}
		if (newStep.cancelledAt !== times.cancelledAt) {
			pushUnexplained(oldPlan.id, `step ${oldStep.id}.cancelledAt`, times.cancelledAt, newStep.cancelledAt);
		}
		// 显式字段自洽性：done/cancelled/pending 与两个时间戳不能互相打架。
		if (newStep.status === 'done' && !(newStep.doneAt > 0 && newStep.cancelledAt === null)) {
			pushUnexplained(oldPlan.id, `step ${oldStep.id}.timestamps`, 'doneAt>0 且 cancelledAt=null', newStep);
		}
		if (newStep.status === 'cancelled' && !(newStep.cancelledAt > 0 && newStep.doneAt === null)) {
			pushUnexplained(oldPlan.id, `step ${oldStep.id}.timestamps`, 'cancelledAt>0 且 doneAt=null', newStep);
		}
		if (newStep.status === 'pending' && !(newStep.doneAt === null && newStep.cancelledAt === null)) {
			pushUnexplained(oldPlan.id, `step ${oldStep.id}.timestamps`, 'doneAt=null 且 cancelledAt=null', newStep);
		}
		const normalizedOldStatus =
			oldStep.status === 'done' ? 'done' : oldStep.status === 'skipped' ? 'cancelled' : 'pending';
		if (normalizedOldStatus !== newStep.status) {
			noteExplained(
				oldPlan.id,
				`step ${oldStep.id}.status`,
				oldStep.status,
				newStep.status,
				'新模型步骤只看显式 doneAt/cancelledAt（旧模型按 acceptance+任务事实派生 running/awaiting_accept/blocked）',
			);
		} else if (['pending', 'ready', 'running', 'awaiting_accept', 'blocked'].includes(oldStep.status) && newStep.status === 'pending') {
			noteExplained(
				oldPlan.id,
				`step ${oldStep.id}.status`,
				oldStep.status,
				newStep.status,
				'旧步骤非终态（pending/ready/running/awaiting_accept/blocked）在新模型统一投影为 pending',
			);
		}
	}
	for (const newStep of newPlan.steps) {
		if (oldStepIds.has(newStep.id)) continue;
		if (structureAddedIds.has(newStep.id)) {
			noteExplained(
				oldPlan.id,
				`step ${newStep.id}`,
				'旧结构判断里存在',
				'新显式 steps 保留',
				'旧 structure op=add/drop 判断合并进显式 steps（旧 steps 数组里没有该步）',
			);
			// 结构新增/删除步也要核对终态时间与 taskIds（旧视图没有该步 taskIds 时只要求为空）。
			const times = expectedStepTimes(oldPlan.id, newStep.id);
			if (newStep.doneAt !== times.doneAt) {
				pushUnexplained(oldPlan.id, `step ${newStep.id}.doneAt`, times.doneAt, newStep.doneAt);
			}
			if (newStep.cancelledAt !== times.cancelledAt) {
				pushUnexplained(oldPlan.id, `step ${newStep.id}.cancelledAt`, times.cancelledAt, newStep.cancelledAt);
			}
			const expectedStepStatus =
				times.doneAt != null ? 'done' : times.cancelledAt != null ? 'cancelled' : 'pending';
			if (newStep.status !== expectedStepStatus) {
				pushUnexplained(oldPlan.id, `step ${newStep.id}.status`, expectedStepStatus, newStep.status);
			}
		} else {
			pushUnexplained(oldPlan.id, `step ${newStep.id}`, '缺失', '存在');
		}
	}

	// 步骤配置独立核对：以旧树原始未迁数据推导 owner / verify / dependsOn，与迁后实际逐项比。
	const expectedConfigs = expectedStepConfigs(oldPlan.id);
	for (const [stepId, expected] of expectedConfigs) {
		const newStep = newSteps.get(stepId);
		if (!newStep) {
			pushUnexplained(oldPlan.id, `step ${stepId}.存在`, '存在', '缺失');
			continue;
		}
		if (newStep.owner !== expected.owner) {
			pushUnexplained(oldPlan.id, `step ${stepId}.owner`, expected.owner, newStep.owner);
		}
		if (newStep.verify !== expected.verify) {
			pushUnexplained(oldPlan.id, `step ${stepId}.verify`, expected.verify, newStep.verify);
		}
		if (JSON.stringify(newStep.dependsOn) !== JSON.stringify(expected.dependsOn)) {
			pushUnexplained(oldPlan.id, `step ${stepId}.dependsOn`, expected.dependsOn, newStep.dependsOn);
		}
	}
	for (const newStep of newPlan.steps) {
		if (!expectedConfigs.has(newStep.id)) {
			pushUnexplained(oldPlan.id, `step ${newStep.id}.存在`, '缺失', '存在');
		}
	}
}
for (const newPlan of newProjection) {
	if (!oldById.has(newPlan.id)) pushUnexplained(newPlan.id, 'plan', '缺失', '存在');
}

// ⑤ 输出：旧树对照保留；未解释差异 / 解析失败必须 exit 非零。
const redactVerify = (value) => {
	const text = typeof value === 'string' ? value : null;
	if (text === null) return `<verify 非字符串：${value === null ? 'null' : typeof value}>`;
	const digest = createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
	return `<verify 长度=${text.length} sha256=${digest}>`;
};
const redactForLog = (value, key = '') => {
	if (key === 'verify') return redactVerify(value);
	if (Array.isArray(value)) return value.map((item) => redactForLog(item));
	if (value && typeof value === 'object') {
		const out = {};
		for (const [k, v] of Object.entries(value)) out[k] = redactForLog(v, k);
		return out;
	}
	return value;
};
const displayMismatchValue = (where, value) => JSON.stringify(redactForLog(value, where.split('.').at(-1)));

console.log(taskMigrateOut.trim().split('\n').slice(-1).join('\n'));
console.log(planMigrateOut.trim().split('\n').slice(-2).join('\n'));
console.log(
	`\n旧实现 ${oldProjection.length} 个计划 · 新 fold ${newProjection.length} 个计划 · ` +
		`按新口径解释 ${[...explained.values()].reduce((sum, n) => sum + n, 0)} 条（${explained.size} 类） · ` +
		`未解释差异 ${unexplained.length} 条 · 解析/校验失败 ${errors.length} 条`,
);
for (const [why, count] of [...explained.entries()].sort((a, b) => b[1] - a[1])) {
	console.log(`  [解释 ${count}] ${why}`);
}
if (errors.length) {
	for (const error of errors) console.error(`  ✗ ${error}`);
}
if (unexplained.length) {
	const width = Math.max(...unexplained.map((row) => row.where.length));
	for (const row of unexplained.slice(0, 120)) {
		console.log(
			`${row.planId}  ${row.where.padEnd(width)}  期望 ${displayMismatchValue(row.where, row.expected)}  →  实际 ${displayMismatchValue(row.where, row.actual)}`,
		);
	}
	if (unexplained.length > 120) console.log(`  …还有 ${unexplained.length - 120} 条未解释差异`);
}

if (!args.keep) rmSync(work, { recursive: true, force: true });
else console.log(`（本次沙箱：${work}）`);
if (errors.length || unexplained.length) {
	console.error(`\n回放失败：未解释差异 ${unexplained.length} 条 / 解析或校验失败 ${errors.length} 条。`);
	process.exit(1);
}
console.log('\n回放通过：旧树对照按 §G.2 新口径全部对齐。');
process.exit(0);
