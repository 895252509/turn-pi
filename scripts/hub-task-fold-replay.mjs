#!/usr/bin/env node
/**
 * 真实语料回放：同一批任务，**旧实现**（`--old-tree` 指向 base HEAD 的 checkout，12 情形旧模型）
 * 与**新 fold**（当前 worktree，P1 最小核心 7 状态 + waitingFor）各算一份投影，逐条 diff。
 *
 *   node scripts/hub-task-fold-replay.mjs \
 *     --runtime /workspace/turn-pi/runtime \
 *     --old-tree /tmp/pi-base-tree
 *
 * 新侧先跑 `scripts/migrate-hub-minimal-tasks.mjs --yes`（12 情形旧事件日志 → 新 11 事件），
 * 真实 `runtime/` 只读复制、一个字节不写。
 *
 * 为什么要有这个脚本：fold 重写最怕「看起来差不多」。这里把两份投影按**新口径**拍平再比：
 *  - 旧 12 状态 → 新 7 状态（paused/waiting/blocked/exhausted/interrupted 并入 waiting，
 *    closing 并入 running 且 closing=true），以及 waitingFor{by,action,reason,ref}；
 *  - 两侧共有事实：sessionId / startedAt / endedAt / activeMs / turn 计时 / usage / rejects /
 *    result / error；新侧还带 `why`（依据行 = `.jsonl` 的行号），每条差异都能指回具体几行事件；
 *  - 新模型已删字段（pausedAt / pausedMs / pauseRequestedAt / budget / waitingOn / closing.step）
 *    不再逐字段比较（pauseReason / blocked reason 归到 waitingFor.reason，closing 游标归成布尔）；
 *  - 旧 closing 的等待（patched.waitingOn）由旧 fold 最终视图独立推出期望：公开 status=waiting、
 *    closing=true、waitingFor{by,action,ref} 与 reason（worker 的 closing:<step>）、since 逐毫秒
 *    对齐，并核对新旧最终 closing.step 一致；漏掉 / 篡改都归「迁移翻译遗漏必须修」并非零退出，
 *    不读取迁移器自身输出的任何预期投影。
 *
 * 差异**不自动判对错**：脚本按规则分类（见 `classifyField`），逐条打印；报告里逐条解释。
 * `迁移翻译遗漏必须修` 与 `需人工判断` 会非零退出。
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseArgs(argv) {
	const args = { runtime: null, oldTree: null, work: null, keep: false, limit: null };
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
		} else if (arg === '--limit') {
			const value = takeValue(++i, '--limit');
			args.limit = Number(value);
		} else if (arg === '--keep') args.keep = true;
		else if (arg === '--help' || arg === '-h') {
			console.log(
				'用法：node scripts/hub-task-fold-replay.mjs --runtime <PI_RUNTIME_DIR> --old-tree <base HEAD 的 checkout> [--work <dir>] [--limit N] [--keep]',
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
	if (args.limit !== null && (!Number.isFinite(args.limit) || args.limit < 0)) {
		console.error(`--limit 不合法：${args.limit}`);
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

/* ---- 源文件清单：回放完整性以语料目录里的任务文件为真相，不拿两边输出集合互相抵消。 ---- */
const sourceTasksDir = join(runtimeDir, 'hub', 'tasks');
const sourceManifest = [];
const errors = [];
let sourceTaskEntries = [];
try {
	sourceTaskEntries = readdirSync(sourceTasksDir, { withFileTypes: true });
} catch (error) {
	if (error?.code !== 'ENOENT') throw error;
}
for (const entry of sourceTaskEntries.sort((a, b) => a.name.localeCompare(b.name))) {
	if (entry.name.startsWith('.')) continue;
	const ext = entry.name.endsWith('.jsonl') ? '.jsonl' : entry.name.endsWith('.json') ? '.json' : null;
	if (!ext) continue;
	const name = entry.name;
	const id = name.slice(0, -ext.length);
	if (!/^t-[a-z0-9-]{4,40}$/.test(id)) {
		errors.push(`任务文件名不合法：${name}`);
		continue;
	}
	sourceManifest.push({ id, name });
	if (!entry.isFile()) {
		errors.push(`${id}：${name} 不是普通文件`);
		continue;
	}
	let source;
	try {
		const lines = readFileSync(join(sourceTasksDir, name), 'utf8').split('\n');
		source = [];
		for (let i = 0; i < lines.length; i += 1) {
			if (!lines[i].trim()) continue;
			try {
				source.push(JSON.parse(lines[i]));
			} catch (error) {
				throw new Error(`第 ${i + 1} 行不是 JSON（${error.message}）`);
			}
		}
	} catch (error) {
		errors.push(`${id}：解析失败（${error.message}）`);
		continue;
	}
	if (!source.length) {
		errors.push(`${id}：空日志（缺少 created 事件）`);
		continue;
	}
	const first = source[0];
	if (!first || typeof first !== 'object' || Array.isArray(first) || first.kind !== 'created') {
		errors.push(`${id}：首条事件不是 created（无法校验 created.id）`);
		continue;
	}
	if (first.id !== id) {
		errors.push(`${id}：created.id=${JSON.stringify(first.id ?? null)} 与文件名不一致`);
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
	work = mkdtempSync(join(tmpdir(), 'pi-task-replay-'));
}
rejectWorkOverlap(work, actualPath(work), () => rmSync(work, { recursive: true, force: true }));
mkdirSync(join(work, 'old/hub'), { recursive: true });
mkdirSync(join(work, 'new/hub'), { recursive: true });

// ① 各复制一份语料（真实语料只读）。
for (const side of ['old', 'new']) {
	try {
		cpSync(join(runtimeDir, 'hub', 'tasks'), join(work, side, 'hub', 'tasks'), { recursive: true });
	} catch (error) {
		if (error?.code !== 'ENOENT') throw error;
	}
}

// ② 新侧迁移（--yes 落盘到沙箱；旧侧保持 12 情形旧事件日志）。
// 旧树读得动 12 情形日志；新 fold 只认 7 状态 11 事件，所以新侧先按 §G.1 翻译（带 v:2 标记、幂等）。
const migrateEnv = childEnv({ PI_RUNTIME_DIR: join(work, 'new'), PI_HUB_DIR: join(work, 'new/hub') });
const migrateRun = spawnSync(
	process.execPath,
	[join(root, 'scripts/migrate-hub-minimal-tasks.mjs'), '--runtime', join(work, 'new'), '--yes'],
	{ encoding: 'utf8', env: migrateEnv, maxBuffer: 64 * 1024 * 1024 },
);
const migrateOut = `${migrateRun.stdout ?? ''}${migrateRun.stderr ?? ''}`;
const migratedSummary = (migrateOut.match(/已写 (\d+) 个任务/) ?? [])[1] ?? '0';
const migrateErrors = migrateOut
	.split('\n')
	.filter((line) => line.trim().startsWith('✗'))
	.map((line) => line.trim());
if (migrateRun.status !== 0) {
	if (migrateErrors.length) for (const line of migrateErrors) errors.push(`迁移失败：${line}`);
	else errors.push(`迁移失败（exit ${migrateRun.status}）：${migrateOut.trim().split('\n').slice(-3).join(' / ')}`);
}

// ③ 两侧各跑一个采集器（同一段代码，只是 import 的 store 不同）。
const collector = join(work, 'collect.mjs');
writeFileSync(
	collector,
	`import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
const [tree, runtime, out] = process.argv.slice(2);
process.env.PI_RUNTIME_DIR = runtime;
process.env.PI_HUB_DIR = runtime + '/hub';
process.env.PI_HUB_AUTO_RESUME = 'off';
process.env.PI_HUB_STARTUP_RECOVER = 'off';
const store = await import(tree + '/server/hub/task-store.ts');
const dir = runtime + '/hub/tasks';
const ids = readdirSync(dir)
	.map((name) => name.replace(/\\.(jsonl|json)$/, ''))
	.filter((id) => /^t-[a-z0-9-]{4,40}$/.test(id));
const rows = [];
const missing = [];
for (const id of ids) {
	const task = await store.getTask(id);
	if (!task) { missing.push(id); continue; }
	let closingStage = null;
	if (task.closing) {
		try {
			const raw = readFileSync(dir + '/' + id + '.jsonl', 'utf8')
				.split('\\n')
				.filter(Boolean)
				.map((line) => JSON.parse(line));
			const lastClosing = [...raw].reverse().find((event) => event.kind === 'closing');
			closingStage = typeof lastClosing?.stage === 'string' ? lastClosing.stage : null;
		} catch {
			/* 读不到原始事件时由声明字段 / 完整性清单报错 */
		}
	}
	rows.push({
		id: task.id,
		status: task.status,
		// 旧 12 情形模型才有（用于按新口径推期望值）；新模型已删这些字段。
		exec: task.exec ?? null,
		debt: task.debt ?? null,
		outcome: task.outcome ?? null,
		pausedAt: task.pausedAt ?? null,
		pausedMs: task.pausedMs ?? 0,
		pauseRequestedAt: task.pauseRequestedAt ?? null,
		pauseReason: task.pauseReason ?? null,
		budget: task.budget ?? null,
		waitingOn: task.waitingOn ? { kind: task.waitingOn.kind, owner: task.waitingOn.owner, ref: task.waitingOn.ref ?? null, since: task.waitingOn.since ?? null } : null,
		closingCursor: task.closing && typeof task.closing === 'object' ? { step: task.closing.step, retries: task.closing.retries } : null,
		closingStage,
		// 两侧共有事实。
		sessionId: task.sessionId ?? null,
		startedAt: task.startedAt ?? null,
		endedAt: task.endedAt ?? null,
		activeMs: task.activeMs ?? 0,
		turnStartedAt: task.turnStartedAt ?? null,
		timerAttached: task.timerAttached ?? null,
		usage: task.usage ?? null,
		rejects: task.rejects ?? 0,
		closing: typeof task.closing === 'boolean' ? task.closing : Boolean(task.closing),
		interrupted: task.interrupted === true,
		waitingFor: task.waitingFor ?? null,
		result: task.result ? { outcome: task.result.outcome, did: task.result.did, late: task.result.late ?? false } : null,
		error: task.error ?? null,
		history: (task.history ?? []).map((entry) => entry.s),
		why: task.why ? { lines: task.why.facts.map((fact) => fact.event), summary: task.why.summary } : null,
		consistent: store.viewIsConsistent ? store.viewIsConsistent(task) : null,
	});
}
writeFileSync(out, JSON.stringify({ rows, missing }, null, 2));
console.log('collector ok', rows.length, 'missing', missing.length);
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

const oldSide = run(oldTree, 'old');
const newSide = run(root, 'new');
const oldRaw = new Map();
if (existsSync(join(work, 'old/hub/tasks'))) {
	for (const name of readdirSync(join(work, 'old/hub/tasks'))) {
		if (!name.endsWith('.json')) continue;
		const id = name.slice(0, -'.json'.length);
		try {
			oldRaw.set(id, JSON.parse(readFileSync(join(work, 'old/hub/tasks', name), 'utf8')));
		} catch {
			/* 旧侧坏文件由旧实现自己吵，这里不管 */
		}
	}
}
const oldById = new Map(oldSide.rows.map((row) => [row.id, row]));
const newById = new Map(newSide.rows.map((row) => [row.id, row]));
const addError = (message) => {
	if (!errors.includes(message)) errors.push(message);
};
// 完整性以源文件清单为准：任何一侧没读到 / 两侧同时缺 / 多出来都点名。
const sourceIds = new Set(sourceManifest.map((item) => item.id));
for (const { id } of sourceManifest) {
	if (!oldById.has(id)) addError(`旧侧缺任务：${id}`);
	if (!newById.has(id)) addError(`新侧缺任务：${id}`);
}
for (const id of oldSide.missing ?? []) addError(`旧侧缺任务：${id}`);
for (const id of newSide.missing ?? []) addError(`新侧缺任务：${id}`);
for (const row of oldSide.rows) if (!sourceIds.has(row.id)) addError(`旧侧多出任务：${row.id}`);
for (const row of newSide.rows) if (!sourceIds.has(row.id)) addError(`新侧多出任务：${row.id}`);

/** 旧 12 情形 → 新 7 公开状态（§G.1 / task-fold.ts 的并入规则）。 */
const OLD_TO_NEW_STATUS = {
	queued: 'queued',
	running: 'running',
	paused: 'waiting',
	waiting: 'waiting',
	blocked: 'waiting',
	exhausted: 'waiting',
	interrupted: 'waiting',
	closing: 'running',
	reported: 'reported',
	done: 'done',
	failed: 'failed',
	cancelled: 'cancelled',
};

/** 旧视图按 §G.1 迁移后，新 fold 上应有的 waitingFor（只取映射里能确定的部分）。 */
function expectedWaitingFor(oldRow) {
	switch (oldRow.status) {
		case 'paused':
			return { by: 'main', action: 'send', ...(oldRow.pauseReason ? { reason: oldRow.pauseReason } : {}) };
		case 'waiting':
			return {
				by: oldRow.debt?.owedBy === 'user' ? 'user' : 'main',
				action: 'answer',
				...(oldRow.waitingOn?.ref ? { ref: oldRow.waitingOn.ref } : {}),
			};
		case 'blocked':
			return {
				by: oldRow.debt?.owedBy === 'main' ? 'main' : 'user',
				action: 'decide',
				...(oldRow.error ? { reason: oldRow.error } : {}),
			};
		case 'exhausted':
			return { by: 'main', action: 'decide', reason: 'legacy-exhausted' };
		case 'interrupted':
			return { by: 'system', action: 'resume', ...(oldRow.error ? { ref: oldRow.error } : {}) };
		default:
			return null;
	}
}

/**
 * 旧 closing 里的等待语义（closing.ts:646/662 的 patched.waitingOn）独立从**旧 fold 最终视图**推期望，
 * 绝不读迁移器输出 / 迁移器自己的预期投影。返回 null 表示旧最终不是「收尾中等谁」。
 */
function expectedClosingWait(oldRow) {
	if (oldRow.status !== 'closing' || !oldRow.waitingOn) return null;
	const waitingOn = oldRow.waitingOn;
	const step = oldRow.closingCursor?.step;
	if (typeof step !== 'string' || !step.trim() || step === 'undefined') {
		return { error: `${oldRow.id}：旧 closing 等待缺少有效的 closing.step（${JSON.stringify(step ?? null)}）` };
	}
	if (typeof waitingOn.ref !== 'string' || !waitingOn.ref.trim()) {
		return { error: `${oldRow.id}：旧 closing 等待（${String(waitingOn.kind)}）缺少 ref` };
	}
	if (typeof waitingOn.since !== 'number' || !Number.isFinite(waitingOn.since) || waitingOn.since < 0) {
		return { error: `${oldRow.id}：旧 closing 等待缺少有效 since（${JSON.stringify(waitingOn.since ?? null)}）` };
	}
	if (waitingOn.kind === 'decision') {
		if (waitingOn.owner !== undefined && waitingOn.owner !== null && waitingOn.owner !== 'main') {
			return { error: `${oldRow.id}：旧 closing decision 等待的 owner=${JSON.stringify(waitingOn.owner)} 不能映射为 main` };
		}
		return {
			status: 'waiting',
			closing: true,
			waitingFor: { by: 'main', action: 'answer', ref: waitingOn.ref, reason: null },
			since: waitingOn.since,
			step: null,
		};
	}
	if (waitingOn.kind === 'worker') {
		if (waitingOn.owner !== undefined && waitingOn.owner !== null && waitingOn.owner !== 'worker') {
			return { error: `${oldRow.id}：旧 closing worker 等待的 owner=${JSON.stringify(waitingOn.owner)} 不能映射为 worker` };
		}
		return {
			status: 'waiting',
			closing: true,
			waitingFor: { by: 'worker', action: 'decide', ref: waitingOn.ref, reason: `closing:${step}` },
			since: waitingOn.since,
			step,
		};
	}
	return { error: `${oldRow.id}：旧 closing 等待 kind=${JSON.stringify(waitingOn.kind)} 不能可靠映射（只认 decision / worker）` };
}

function normWaitingFor(waitingFor) {
	if (!waitingFor) return null;
	return {
		by: waitingFor.by ?? null,
		action: waitingFor.action ?? null,
		reason: waitingFor.reason ?? null,
		ref: waitingFor.ref ?? null,
	};
}

const rows = [];
const push = (id, where, oldValue, newValue, category) => {
	const why = newById.get(id)?.why;
	rows.push({
		id,
		where,
		old: JSON.stringify(oldValue),
		new: JSON.stringify(newValue),
		category,
		why: why?.lines?.length ? `jsonl:${why.lines.join(',')}` : '',
	});
};

/**
 * 差异分类（四类，报告里逐条解释用）：
 *  - `旧记录值过期`：旧记录顶层 `status` 与它自己的 history 末条对不上（旧实现按顶层读）；
 *  - `旧实现漏算`：旧实现有这个字段但算不出来 / 算错（例如飞行中的一轮没并进 activeMs）；
 *  - `新 fold 更准`：同一事实两种口径，新的是从事件现算的（冻结区间、用量明细）；
 *  - `迁移翻译遗漏必须修`：**新侧丢了旧记录里的事实**（这一类必须为 0）。
 */
function classifyStatus(id, oldRow) {
	const raw = oldRaw.get(id);
	const last = raw?.history?.at(-1)?.s;
	if (raw && last && last !== raw.status) return '旧记录值过期';
	return '迁移翻译遗漏必须修';
}

function classifyField(where) {
	if (/activeMs|turnStartedAt|timerAttached/.test(where)) return '新 fold 更准';
	if (/usage|closing|result|rejects|sessionId|startedAt|endedAt|error/.test(where)) {
		return '迁移翻译遗漏必须修';
	}
	return '需人工判断';
}

for (const oldRow of oldSide.rows) {
	const newRow = newById.get(oldRow.id);
	if (!newRow) {
		push(oldRow.id, 'task', '存在', '缺失', '迁移翻译遗漏必须修');
		continue;
	}
	const closingWait = expectedClosingWait(oldRow);
	if (closingWait?.error) addError(closingWait.error);
	const expectedStatus = closingWait?.status ?? OLD_TO_NEW_STATUS[oldRow.status] ?? null;
	if (expectedStatus !== newRow.status) {
		push(oldRow.id, 'status', `${oldRow.status}→${expectedStatus}`, newRow.status, classifyStatus(oldRow.id, oldRow));
	}
	const expectedClosing = closingWait?.closing ?? oldRow.status === 'closing';
	if (expectedClosing !== newRow.closing) {
		push(oldRow.id, 'closing', expectedClosing, newRow.closing, '迁移翻译遗漏必须修');
	}
	const expectedInterrupted = oldRow.status === 'interrupted';
	if (expectedInterrupted !== newRow.interrupted) {
		push(oldRow.id, 'interrupted', expectedInterrupted, newRow.interrupted, '迁移翻译遗漏必须修');
	}
	const oldWaiting = normWaitingFor(closingWait?.waitingFor ?? expectedWaitingFor(oldRow));
	const newWaiting = normWaitingFor(newRow.waitingFor);
	if (JSON.stringify(oldWaiting) !== JSON.stringify(newWaiting)) {
		push(oldRow.id, 'waitingFor', oldWaiting, newWaiting, '迁移翻译遗漏必须修');
	}
	// `waitingFor.since` = 开账时刻：旧 closing 的等待必须逐毫秒对齐（漏 / 篡改都算迁移遗漏，red）；
	// 其它情形沿用历史语料口径（两边都有且不同记「新 fold 更准」）。
	const oldSince = oldRow.waitingOn?.since ?? oldRow.debt?.since ?? null;
	const newSince = newRow.waitingFor?.since ?? null;
	if (closingWait) {
		if (closingWait.since !== newSince) {
			push(oldRow.id, 'waitingFor.since', closingWait.since, newSince, '迁移翻译遗漏必须修');
		}
	} else if (oldSince !== null && newSince !== null && oldSince !== newSince) {
		push(oldRow.id, 'waitingFor.since', oldSince, newSince, '新 fold 更准');
	}
	// 旧 closing 最终有效的实际步骤：新日志 closing 事件带回来（决策等待只能在这里验；worker 的 reason 也会验）。
	if (oldRow.status === 'closing') {
		const oldStep = oldRow.closingCursor?.step;
		const meaningfulStep = typeof oldStep === 'string' && oldStep.trim() && oldStep !== 'undefined' ? oldStep : null;
		if (meaningfulStep && newRow.closing && newRow.closingStage !== meaningfulStep) {
			push(oldRow.id, 'closing.stage', meaningfulStep, newRow.closingStage ?? null, '迁移翻译遗漏必须修');
		}
		if (closingWait?.step && closingWait.step !== meaningfulStep) {
			addError(`${oldRow.id}：旧 worker 收尾等待的步骤 ${JSON.stringify(closingWait.step)} 与 closing.step ${JSON.stringify(meaningfulStep)} 不一致`);
		}
	}
	// `why.summary` 是给人看的那句话：只比文案，依据行在 ③.6 里另验。
	// 只差时间戳的是真实时间漂移（例如 reported 的「自何时」），不能一概当「新 fold 更准」放行，留人工核对。
	if ((oldRow.why?.summary ?? null) !== (newRow.why?.summary ?? null)) {
		const stripTime = (text) => String(text ?? '').replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<time>');
		const category =
			stripTime(oldRow.why?.summary) === stripTime(newRow.why?.summary) ? '需人工判断' : '新 fold 更准';
		push(oldRow.id, 'why.summary', oldRow.why?.summary ?? null, newRow.why?.summary ?? null, category);
	}
	for (const field of [
		'activeMs',
		'timerAttached',
		'turnStartedAt',
		'sessionId',
		'startedAt',
		'endedAt',
		'rejects',
		'usage',
		'result',
		'error',
	]) {
		if (JSON.stringify(oldRow[field] ?? null) !== JSON.stringify(newRow[field] ?? null)) {
			let category = classifyField(field);
			// 新模型不再把「等谁/为什么等」塞进 error：旧 blocked 的 reason / interrupted 的 ref
			// 迁到 waitingFor.reason / waitingFor.ref（见 task-fold.ts waitingFor 语义）。
			if (field === 'error' && ['blocked', 'interrupted'].includes(oldRow.status) && oldRow.error) {
				if (newRow.waitingFor?.reason === oldRow.error || newRow.waitingFor?.ref === oldRow.error) {
					category = '新 fold 更准';
				}
			}
			push(oldRow.id, field, oldRow[field] ?? null, newRow[field] ?? null, category);
		}
	}
	if (newRow.consistent === false) push(oldRow.id, 'viewIsConsistent', true, false, '迁移翻译遗漏必须修');
}
for (const newRow of newSide.rows) {
	if (!oldById.has(newRow.id)) push(newRow.id, 'task', '缺失', '存在', '需人工判断');
}

// ③.5 语料体检（跟新 fold 无关，只看旧记录自己的自洽性）。
const rawRows = [...oldRaw.values()];
const staleStatus = rawRows.filter((raw) => {
	const last = raw.history?.at(-1)?.s;
	return last && raw.status && last !== raw.status;
});
const settled = new Set(['done', 'failed', 'cancelled']);
const stalePaused = rawRows.filter((raw) => settled.has(raw.status) && Number(raw.pausedAt));
const historyTrimmed = rawRows.filter((raw) => Array.isArray(raw.history) && raw.history.length >= 20);

// ③.6 `why` 的 cited 行真能读到（迁移后的 .jsonl 里那一行必须存在、且 kind 对得上）。
const whyChecked = { cited: 0, readable: 0, bad: [] };
for (const row of newSide.rows) {
	if (!row.why?.lines?.length) continue;
	let lines;
	try {
		lines = readFileSync(join(work, 'new/hub/tasks', `${row.id}.jsonl`), 'utf8').split('\n');
	} catch {
		whyChecked.bad.push(`${row.id}：读不到 jsonl`);
		continue;
	}
	for (const line of row.why.lines) {
		whyChecked.cited += 1;
		const text = (lines[line - 1] ?? '').trim();
		if (!text) {
			whyChecked.bad.push(`${row.id}:${line} 是空行`);
			continue;
		}
		try {
			JSON.parse(text);
			whyChecked.readable += 1;
		} catch {
			whyChecked.bad.push(`${row.id}:${line} 不是合法 JSON`);
		}
	}
}
const answerable = newSide.rows.filter((row) => (row.why?.lines?.length ?? 0) > 0).length;

/**
 * ③.7 中间态回放：`debt.since` 在**最终视图**上常常看不见——真实语料里「session_lost 之后又 resumed」
 * 的任务全都已经落地（`debt = null`）。所以把它们折叠到每条 `resumed` 那一刻，用旧 / 新 fold 各算一次，
 * 逐条列出 `since` 的变化。这才是本次重启语义修改在历史语料上的直接证据。
 */
const oldFold = await import(`${oldTree}/server/hub/task-fold.ts`);
const newFold = await import(`${root}/server/hub/task-fold.ts`);
const resumedSince = [];
const newTasksDir = join(work, 'new/hub/tasks');
for (const name of existsSync(newTasksDir) ? readdirSync(newTasksDir) : []) {
	if (!name.endsWith('.jsonl')) continue;
	const id = name.slice(0, -'.jsonl'.length);
	let events;
	try {
		events = readFileSync(join(work, 'new/hub/tasks', name), 'utf8')
			.split('\n')
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	} catch (error) {
		addError(`${id}：中间态回放解析失败（${error.message}）`);
		continue;
	}
	if (!Array.isArray(events) || !events.some((event) => event.kind === 'session_lost') || !events.some((event) => event.kind === 'resumed')) continue;
	events.forEach((event, index) => {
		if (event.kind !== 'resumed') return;
		const prefix = events.slice(0, index + 1);
		let before;
		let after;
		try {
			before = oldFold.foldTask(prefix);
			after = newFold.foldTask(prefix);
		} catch {
			return;
		}
		if (!before.debt || !after.debt || before.debt.since === after.debt.since) return;
		resumedSince.push({ id, line: index + 1, old: before.debt.since, new: after.debt.since });
	});
}

// ④ 报告：逐条 + 分类计数 + 新高置信度自检。
const byCategory = new Map();
for (const row of rows) byCategory.set(row.category, (byCategory.get(row.category) ?? 0) + 1);
console.log(
	`\n回放：旧侧 ${oldSide.rows.length} 个任务（缺 ${oldSide.missing.length}） · 新侧 ${newSide.rows.length} 个任务（缺 ${newSide.missing.length}） · 迁移 ${migratedSummary} 个`,
);
if (migrateErrors.length) {
	console.log(`迁移报了 ${migrateErrors.length} 个错误：`);
	for (const line of migrateErrors) console.log(`  ${line}`);
}
console.log(`差异 ${rows.length} 条：`);
for (const [category, count] of [...byCategory.entries()].sort((a, b) => b[1] - a[1])) {
	console.log(`  · ${category}：${count}`);
}
const printRows = args.limit ? rows.slice(0, args.limit) : rows;
for (const row of printRows) {
	console.log(`  [${row.category}] ${row.id} ${row.where}: ${row.old} → ${row.new}  ${row.why}`);
}
if (args.limit && rows.length > printRows.length) console.log(`  …（还有 ${rows.length - printRows.length} 条，去掉 --limit 看全部）`);

console.log(
	`\n语料体检（旧记录自身）：顶层 status ≠ history 末条 ${staleStatus.length} 个` +
		(staleStatus.length ? `（${staleStatus.map((raw) => raw.id).join('、')}）` : '') +
		` · 已落地但 pausedAt 还挂着 ${stalePaused.length} 个` +
		(stalePaused.length ? `（${stalePaused.map((raw) => raw.id).join('、')}）` : '') +
		` · history 已被截到 20 条 ${historyTrimmed.length} 个`,
);
console.log(
	`why 依据行：${answerable}/${newSide.rows.length} 个任务有依据行；cited ${whyChecked.cited} 行，可读 ${whyChecked.readable} 行` +
		(whyChecked.bad.length ? `，坏行 ${whyChecked.bad.length}（${whyChecked.bad.slice(0, 5).join('；')}）` : '，坏行 0'),
);
console.log(`\n中间态回放（session_lost → resumed，since 变化）：${resumedSince.length} 条`);
for (const row of resumedSince) {
	console.log(
		`  ${row.id} @jsonl:${row.line}  since ${new Date(row.old).toISOString()} → ${new Date(row.new).toISOString()}`,
	);
}
const bad = rows.filter((row) => row.category === '迁移翻译遗漏必须修' || row.category === '需人工判断');
if (errors.length) {
	console.error(`\n回放完整性校验失败 ${errors.length} 条：`);
	for (const error of errors) console.error(`  ✗ ${error}`);
}
console.log(
	`\nSUMMARY ${JSON.stringify({
		oldTasks: oldSide.rows.length,
		newTasks: newSide.rows.length,
		migrated: Number(migratedSummary) || null,
		diff: rows.length,
		byCategory: Object.fromEntries(byCategory),
		mustFix: bad.length,
		errors: errors.length,
	})}`,
);
writeFileSync(join(work, 'diff.json'), JSON.stringify(rows, null, 2));
console.log(`（逐条明细：${join(work, 'diff.json')}）`);
console.log(`（本次沙箱：${work}；${args.keep ? '--keep 保留' : '不需要就删掉'}）`);
process.exit(bad.length || errors.length ? 1 : 0);
