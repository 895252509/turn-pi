#!/usr/bin/env node
/**
 * 任务存储迁移：旧 `tasks/<id>.json`（status + history + pause + usage + closing）
 * → `tasks/<id>.jsonl`（只追加的事件日志）。
 *
 *   node scripts/migrate-hub-tasks.mjs                     # dry-run（默认）：只打印会发生什么
 *   node scripts/migrate-hub-tasks.mjs --yes               # 真落盘（写前逐个备份）
 *   node scripts/migrate-hub-tasks.mjs --runtime /workspace/turn-pi/runtime
 *   node scripts/migrate-hub-tasks.mjs --task t-mx8w76v5-d289   # 只迁一个任务
 *
 * 旧 → 新对照（见 `docs/known-issues.md「门禁对齐表 · 任务情形」`；翻译本体在 `scripts/lib/task-migrate-core.mjs`）：
 *
 *   status（顶层）           → 等价事件（`reported` → `reported`；`paused` → `froze`；
 *                              `interrupted` → `session_lost`；`done|failed|cancelled` → `closed`…），
 *                              合成出来的那条记 `by:'migrated'`
 *   history[]                → 逐条翻成事件，原 `t` / `by` / `ref` / `reason` 保留（一条不丢）
 *   pauseRequestedAt 等      → `patched` 事件的纯字段（不是状态）
 *   pausedAt / pausedMs      → `froze` 事件的 `at`（冻结区间由 fold 现算）；只有 history 被截断
 *                              到没有 froze/thawed 时才把旧 `pausedMs` 写进 `patched`
 *   usage                    → 一条 `usage` 事件
 *   result                   → `reported` 事件的正文（终态任务随 `patched` 记下来）
 *   closing（游标）          → `patched.closing`（`closing` 事件表达「进了收尾」）
 *   turnStartedAt            → `turn:start` 事件（那一轮还在飞）
 *   status / history 字段本身 → 不落盘：新代码读时 fold
 *
 * 纪律：
 *  - **默认 dry-run**；`--yes` 才写盘；
 *  - 写前备份：`tasks/<id>.json` → `tasks/<id>.bak-<ts>`（rename：旧路径消失，第二次跑就是幂等）；
 *  - **幂等**：已经有 `<id>.jsonl` 的任务直接 skip（`已是新格式`）；
 *  - 翻译失败就停：认不出的形状 / 顺序讲不通 / 写盘失败 → 记 error、退出码 1，不写半份。
 */
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { translateTask } from './lib/task-migrate-core.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseArgs(argv) {
	const args = { yes: false, runtime: null, task: null, help: false };
	const missing = (flag) => {
		console.error(`${flag} 需要一个非空值`);
		process.exit(2);
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--yes' || arg === '--write') args.yes = true;
		else if (arg === '--runtime') {
			const value = argv[++i];
			if (value === undefined || value === '' || value.startsWith('--')) missing('--runtime');
			args.runtime = value;
		} else if (arg.startsWith('--runtime=')) {
			const value = arg.slice('--runtime='.length);
			if (!value) missing('--runtime');
			args.runtime = value;
		} else if (arg === '--task') {
			const value = argv[++i];
			if (value === undefined || value === '' || value.startsWith('--')) missing('--task');
			args.task = value;
		} else if (arg.startsWith('--task=')) {
			const value = arg.slice('--task='.length);
			if (!value) missing('--task');
			args.task = value;
		} else if (arg === '--help' || arg === '-h') args.help = true;
		else {
			console.error(`未知参数：${arg}`);
			process.exit(2);
		}
	}
	return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
	console.log('用法：node scripts/migrate-hub-tasks.mjs [--yes] [--runtime <PI_RUNTIME_DIR>] [--task <taskId>]');
	process.exit(0);
}
const runtimeDir = resolve(args.runtime ?? process.env.PI_RUNTIME_DIR ?? join(root, 'runtime'));
// 显式 --runtime 时只认它，环境变量不能把读/写带偏。
const hubDir = args.runtime ? join(runtimeDir, 'hub') : process.env.PI_HUB_DIR ? resolve(process.env.PI_HUB_DIR) : join(runtimeDir, 'hub');
const tasksDir = join(hubDir, 'tasks');
const TASK_ID_RE = /^t-[a-z0-9-]{4,40}$/;

function stamp() {
	return new Date().toISOString().replace(/[:.]/g, '-');
}

async function listSources() {
	let entries = [];
	try {
		entries = await readdir(tasksDir);
	} catch (error) {
		if (error?.code === 'ENOENT') return { sources: [], migrated: [] };
		throw error;
	}
	const sources = [];
	const migrated = [];
	for (const name of entries) {
		if (name.endsWith('.json')) {
			const id = name.slice(0, -'.json'.length);
			if (TASK_ID_RE.test(id)) sources.push({ id, path: join(tasksDir, name) });
			continue;
		}
		if (name.endsWith('.jsonl')) migrated.push(name.slice(0, -'.jsonl'.length));
	}
	return {
		sources: sources.filter((item) => !args.task || item.id === args.task).sort((a, b) => a.id.localeCompare(b.id)),
		migrated,
	};
}

const { sources, migrated } = await listSources();
const summary = { scanned: sources.length, migrated: [], skipped: [], errors: [], notes: [] };
const ts = stamp();

for (const source of sources) {
	if (migrated.includes(source.id)) {
		summary.skipped.push(source.id);
		continue;
	}
	let raw;
	try {
		raw = JSON.parse(await readFile(source.path, 'utf8'));
	} catch (error) {
		summary.errors.push(`${source.id}：读不出来（${error.message}）`);
		continue;
	}
	let translated;
	try {
		translated = await translateTask(raw, { root });
	} catch (error) {
		summary.errors.push(`${source.id}：翻译失败（${error.message}）`);
		continue;
	}
	const { events, view, notes } = translated;
	const kinds = {};
	for (const event of events) kinds[event.kind] = (kinds[event.kind] ?? 0) + 1;
	summary.migrated.push({ id: source.id, events: events.length, status: view.status });
	console.log(
		`[task] ${source.id}  status=${raw.status} → 事件 ${events.length} 条（${Object.entries(kinds)
			.map(([kind, count]) => `${kind}×${count}`)
			.join(' · ')}）`,
	);
	for (const note of notes) {
		console.log(`        · ${note}`);
		summary.notes.push(`${source.id}：${note}`);
	}
	if (!args.yes) continue;
	try {
		await mkdir(tasksDir, { recursive: true });
		const backup = join(tasksDir, `${source.id}.bak-${ts}`);
		await rename(source.path, backup);
		await writeFile(join(tasksDir, `${source.id}.jsonl`), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
	} catch (error) {
		summary.errors.push(`${source.id}：写盘失败（${error.message}）`);
	}
}

console.log(
	`\n扫描 ${summary.scanned} 个任务 · 需要迁移 ${summary.migrated.length} · 已有事件日志 ${summary.skipped.length} · 错误 ${summary.errors.length}`,
);
for (const error of summary.errors) console.error(`  ✗ ${error}`);
if (!args.yes) {
	console.log('dry-run：没有写盘。确认无误后加 --yes 落盘（写前逐个备份为 <id>.bak-<ts>）。');
} else {
	console.log(`已写 ${summary.migrated.length} 个任务（备份后缀 .bak-${ts}）。`);
}
process.exit(summary.errors.length ? 1 : 0);
