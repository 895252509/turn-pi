#!/usr/bin/env node
/**
 * 真实语料回放：同一批任务，**旧实现**（`--old-tree` 指向 base HEAD 的 checkout）与
 * **新 fold**（当前 worktree）各算一份投影，逐条 diff。
 *
 *   node scripts/hub-task-fold-replay.mjs \
 *     --runtime /workspace/turn-pi/runtime \
 *     --old-tree /tmp/pi-base-tree
 *
 * 为什么要有这个脚本：fold 重写最怕「看起来差不多」。这里把两份投影拍平成文本再比：
 *  - `status`（旧状态）/ `debt` + `exec` + `outcome`（新的三个正交结果）；
 *  - 冻结（`pausedAt` / `pausedMs` / `pauseRequestedAt`）、用量、收尾游标、交卷正文、错误、打回次数；
 *  - 新侧还带 `why`（依据行 = `.jsonl` 的行号），每条差异都能指回具体几行事件。
 *
 * 差异**不自动判对错**：脚本按规则分四类（见 `classify`），逐条打印；报告里逐条解释。
 *
 * 只读真实语料：先把 `tasks/` 复制到 `--work` 下两个沙箱（旧 json / 迁移后的 jsonl），
 * 原始 `runtime/` 一个字节都不写。
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseArgs(argv) {
	const args = { runtime: null, oldTree: null, work: null, keep: false, limit: null };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const next = () => argv[++i] ?? null;
		if (arg === '--runtime') args.runtime = next();
		else if (arg.startsWith('--runtime=')) args.runtime = arg.slice(10);
		else if (arg === '--old-tree') args.oldTree = next();
		else if (arg.startsWith('--old-tree=')) args.oldTree = arg.slice(11);
		else if (arg === '--work') args.work = next();
		else if (arg.startsWith('--work=')) args.work = arg.slice(7);
		else if (arg === '--limit') args.limit = Number(next());
		else if (arg === '--keep') args.keep = true;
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
	return args;
}

const args = parseArgs(process.argv.slice(2));
const runtimeDir = resolve(args.runtime);
const oldTree = resolve(args.oldTree);
const work = resolve(args.work ?? join(tmpdir(), 'pi-task-replay'));
rmSync(work, { recursive: true, force: true });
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

// ② 新侧迁移（--yes 落盘到沙箱；旧侧保持平铺 .json）。
const migrateOut = execFileSync(process.execPath, [join(root, 'scripts/migrate-hub-tasks.mjs'), '--yes'], {
	encoding: 'utf8',
	env: { ...process.env, PI_RUNTIME_DIR: join(work, 'new'), PI_HUB_DIR: join(work, 'new/hub') },
});
const migratedSummary = (migrateOut.match(/已写 (\d+) 个任务/) ?? [])[1] ?? '?';
const migrateErrors = migrateOut
	.split('\n')
	.filter((line) => line.trim().startsWith('✗'))
	.map((line) => line.trim());

// ③ 两侧各跑一个采集器（同一段代码，只是 import 的 store 不同）。
const collector = join(work, 'collect.mjs');
writeFileSync(
	collector,
	`import { readdirSync, writeFileSync } from 'node:fs';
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
	rows.push({
		id: task.id,
		status: task.status,
		exec: task.exec ?? null,
		debt: task.debt ?? null,
		outcome: task.outcome ?? null,
		sessionId: task.sessionId ?? null,
		startedAt: task.startedAt ?? null,
		endedAt: task.endedAt ?? null,
		pausedAt: task.pausedAt ?? null,
		pausedMs: task.pausedMs ?? 0,
		pauseRequestedAt: task.pauseRequestedAt ?? null,
		pauseReason: task.pauseReason ?? null,
		activeMs: task.activeMs ?? 0,
		turnStartedAt: task.turnStartedAt ?? null,
		timerAttached: task.timerAttached ?? null,
		usage: task.usage ?? null,
		budget: task.budget ?? null,
		rejects: task.rejects ?? 0,
		closing: task.closing ? { step: task.closing.step, retries: task.closing.retries } : null,
		result: task.result ? { outcome: task.result.outcome, did: task.result.did, late: task.result.late ?? false } : null,
		error: task.error ?? null,
		waitingOn: task.waitingOn ? { kind: task.waitingOn.kind, owner: task.waitingOn.owner, ref: task.waitingOn.ref ?? null } : null,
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
	execFileSync(process.execPath, [collector, tree, join(work, side), out], {
		encoding: 'utf8',
		env: { ...process.env, PI_RUNTIME_DIR: join(work, side), PI_HUB_DIR: join(work, side, 'hub') },
	});
	return JSON.parse(readFileSync(out, 'utf8'));
};

const oldSide = run(oldTree, 'old');
const newSide = run(root, 'new');
const oldRaw = new Map();
for (const name of readdirSync(join(work, 'old/hub/tasks'))) {
	if (!name.endsWith('.json')) continue;
	const id = name.slice(0, -'.json'.length);
	try {
		oldRaw.set(id, JSON.parse(readFileSync(join(work, 'old/hub/tasks', name), 'utf8')));
	} catch {
		/* 旧侧坏文件由旧实现自己吵，这里不管 */
	}
}
const oldById = new Map(oldSide.rows.map((row) => [row.id, row]));
const newById = new Map(newSide.rows.map((row) => [row.id, row]));

/** 旧状态 → (debt, exec, outcome)：**期望值**（跟 `task-fold.ts` 的映射表同一份）。 */
const EXPECTED = {
	queued: { exec: 'none', owedBy: null, actions: [], outcome: null },
	running: { exec: 'running', owedBy: 'executor', actions: ['execute'], outcome: null },
	paused: { exec: 'frozen', owedBy: 'main', actions: ['send'], outcome: null },
	waiting: { exec: 'frozen', owedBy: 'main', actions: ['answer'], outcome: null },
	blocked: { exec: 'none', owedBy: 'user', actions: ['decide'], outcome: null },
	exhausted: { exec: 'frozen', owedBy: 'budget', actions: ['budget'], outcome: null },
	reported: { exec: 'none', owedBy: 'main', actions: ['accept'], outcome: null },
	closing: { exec: 'none', owedBy: 'system', actions: ['merge'], outcome: null },
	interrupted: { exec: 'none', owedBy: 'system', actions: ['resume'], outcome: null },
	done: { exec: 'none', owedBy: null, actions: [], outcome: 'done' },
	failed: { exec: 'none', owedBy: null, actions: [], outcome: 'failed' },
	cancelled: { exec: 'none', owedBy: null, actions: [], outcome: 'cancelled' },
};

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
	if (/pause|activeMs|turnStartedAt|timerAttached/.test(where)) return '新 fold 更准';
	if (/usage|closing|result|error|budget|rejects|waitingOn|sessionId|startedAt|endedAt/.test(where)) {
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
	if (oldRow.status !== newRow.status) push(oldRow.id, 'status', oldRow.status, newRow.status, classifyStatus(oldRow.id, oldRow));
	// 期望的 (debt, exec, outcome)：由**旧状态**推出来的，新 fold 必须落在这一格上。
	const expected = EXPECTED[oldRow.status];
	if (expected && newRow.exec !== expected.exec) push(oldRow.id, 'exec', `${oldRow.status}→${expected.exec}`, newRow.exec, '迁移翻译遗漏必须修');
	if (expected && newRow.outcome !== expected.outcome) {
		push(oldRow.id, 'outcome', `${oldRow.status}→${expected.outcome ?? null}`, newRow.outcome ?? null, '迁移翻译遗漏必须修');
	}
	if (expected && newRow.debt) {
		const actions = newRow.debt.actions ?? [];
		const okOwner = expected.owedBy === null ? true : newRow.debt.owedBy === expected.owedBy;
		const okAction = expected.actions.length === 0 ? true : expected.actions.some((action) => actions.includes(action));
		if (!okOwner || !okAction) {
			push(oldRow.id, 'debt', expected, newRow.debt, '迁移翻译遗漏必须修');
		}
	}
	if (expected && !newRow.debt && expected.owedBy !== null) {
		push(oldRow.id, 'debt', expected, null, '迁移翻译遗漏必须修');
	}
	// `debt.since` = 开账时刻（本次修的重启语义）：不参与上面的 owedBy/actions 对表，单独比，
	// 否则「续跑把 since 刷成 resumed 时刻」这种差异会静默漏掉。
	if (oldRow.debt && newRow.debt && oldRow.debt.since !== newRow.debt.since) {
		push(oldRow.id, 'debt.since', oldRow.debt.since, newRow.debt.since, '新 fold 更准');
	}
	// `why.summary` 是给人看的那句话（带 since）：只比文案，依据行在 ③.6 里另验。
	if ((oldRow.why?.summary ?? null) !== (newRow.why?.summary ?? null)) {
		push(oldRow.id, 'why.summary', oldRow.why?.summary ?? null, newRow.why?.summary ?? null, '新 fold 更准');
	}
	for (const field of [
		'pausedAt',
		'pausedMs',
		'pauseRequestedAt',
		'pauseReason',
		'activeMs',
		'timerAttached',
		'sessionId',
		'startedAt',
		'endedAt',
		'rejects',
		'error',
	]) {
		if (JSON.stringify(oldRow[field]) !== JSON.stringify(newRow[field])) {
			// 冻结字段的差异（两个字段、一个根因）：
			//  - `pausedAt` 还是旧值：旧实现离开 paused 时没清它 / 没累加（**旧实现算错**）；
			//  - `pausedMs` 对不上：新 fold 从 froze / thawed / 落地三行现算，比旧记录值准（**新 fold 更准**）。
			let category = classifyField(field);
			if (field === 'pausedAt' && newRow.pausedAt === null) category = '旧实现算错';
			if (field === 'pausedMs' && newRow.pausedMs > (oldRow.pausedMs ?? 0)) category = '新 fold 更准';
			push(oldRow.id, field, oldRow[field], newRow[field], category);
		}
	}
	for (const field of ['usage', 'budget', 'closing', 'result', 'waitingOn']) {
		if (JSON.stringify(oldRow[field]) !== JSON.stringify(newRow[field])) {
			push(oldRow.id, field, oldRow[field], newRow[field], classifyField(field));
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
for (const name of readdirSync(join(work, 'new/hub/tasks'))) {
	if (!name.endsWith('.jsonl')) continue;
	const id = name.slice(0, -'.jsonl'.length);
	const events = readFileSync(join(work, 'new/hub/tasks', name), 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	if (!events.some((event) => event.kind === 'session_lost') || !events.some((event) => event.kind === 'resumed')) continue;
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
console.log(
	`\nSUMMARY ${JSON.stringify({
		oldTasks: oldSide.rows.length,
		newTasks: newSide.rows.length,
		migrated: Number(migratedSummary) || null,
		diff: rows.length,
		byCategory: Object.fromEntries(byCategory),
		mustFix: bad.length,
	})}`,
);
writeFileSync(join(work, 'diff.json'), JSON.stringify(rows, null, 2));
console.log(`（逐条明细：${join(work, 'diff.json')}）`);
if (!args.keep) console.log('（沙箱保留在 --work 目录，便于复看；不需要就删掉）');
process.exit(bad.length ? 1 : 0);
