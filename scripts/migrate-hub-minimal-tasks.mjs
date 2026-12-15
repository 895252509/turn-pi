#!/usr/bin/env node
/**
 * P1 最小核心迁移：旧任务事件日志（12 情形时代的 `.jsonl`）→ 新 11 事件 / 7 状态日志。
 *
 *   node scripts/migrate-hub-minimal-tasks.mjs                      # dry-run（默认）：只打印会发生什么
 *   node scripts/migrate-hub-minimal-tasks.mjs --dry-run            # 显式 dry-run（= 默认）
 *   node scripts/migrate-hub-minimal-tasks.mjs --yes                # 真落盘（写前整目录备份；--backup 可显式声明）
 *   node scripts/migrate-hub-minimal-tasks.mjs --runtime /workspace/turn-pi/runtime
 *   node scripts/migrate-hub-minimal-tasks.mjs --task t-mx8w76v5-d289
 *
 * 事件翻译表（§G.1；翻译出来的新事件记 `by:'migrated'`）：
 *
 *   froze            → waiting{by:'main', action:'send', reason:旧 pauseReason}
 *   thawed           → resumed{ref:'thawed'}
 *   asked            → waiting{by:旧 owedBy||'main', action:'answer', ref:requestId}
 *   answered         → resumed{ref:'answer:<requestId>'}
 *   blocked          → waiting{by:旧 owedBy||'user', action:'decide', reason:旧 reason}
 *   unblocked        → resumed{ref:'unblocked'}
 *   （补边）旧 waiting/blocked/exhausted/interrupted 后直接跟 closing 是旧合法边
 *            （旧 ALLOWED.blocked/exhausted 含 closing）；新 fold 的 waiting 不认 closing，
 *            翻译时在 closing 前补一条合成 resumed{ref:'migrated-resume-for-closing'}。
 *   budget_exhausted → waiting{by:'main', action:'decide', reason:'legacy-exhausted'}
 *   budget_granted   → resumed{ref:'budget-granted'}
 *   closing/interrupted(=session_lost) / 终态 → 原样（closing 事件保留为内部标记；
 *                        session_lost 由 fold 翻成 waiting+interrupted；done/failed/cancelled 原样）
 *   created          → 去掉 budget / budgetFlags 字段，其余原样
 *   patched          → fields 只保留新模型认识的纯字段；删空的 patched 事件直接丢掉
 *   closed(done)     → 若此前没有 closing 标记（旧时代 running→closed(done) 直达），
 *                      补一条合成 closing 事件（新 fold 拒绝无验收的 done）
 *
 * 纪律：
 *  - **默认 dry-run**（`--dry-run` 显式声明同义）；`--yes` 才写盘；
 *  - **两遍式**：第一遍全量读 + 翻译 + 用新 fold（`server/hub/task-fold.ts`）校验，
 *    **有 error 就整批不写**（备份目录也不建）；第二遍才备份 + 落盘——「失败停、不写半份」
 *    指的是翻译/校验失败；第二遍的 IO 失败会立刻停手（已写的不回滚，备份在）。
 *  - 写前备份：整批原文复制到 `runtime/.migration-backup-<ts>/`，再逐个覆盖 `<id>.jsonl`；
 *  - **幂等**：翻译结果与原文逐行相等 = 已是新格式，skip（第二遍跑 = 0 改动）。
 */
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const { foldTask } = await import(join(root, 'server/hub/task-fold.ts'));

function parseArgs(argv) {
	const args = { yes: false, backup: false, runtime: null, task: null, help: false };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--yes' || arg === '--write') args.yes = true;
		// dry-run 是默认行为；这两个 flag 只为把意图写明（spec §G.3 / 验收命令用显式 flag）。
		else if (arg === '--dry-run') args.yes = false;
		else if (arg === '--backup') args.backup = true;
		else if (arg === '--runtime') args.runtime = argv[++i] ?? null;
		else if (arg.startsWith('--runtime=')) args.runtime = arg.slice('--runtime='.length) || null;
		else if (arg === '--task') args.task = argv[++i] ?? null;
		else if (arg.startsWith('--task=')) args.task = arg.slice('--task='.length) || null;
		else if (arg === '--help' || arg === '-h') args.help = true;
		else {
			console.error(`未知参数：${arg}`);
			process.exit(2);
		}
	}
	return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
	console.log(
		'用法：node scripts/migrate-hub-minimal-tasks.mjs [--dry-run|--yes] [--backup] [--runtime <PI_RUNTIME_DIR>] [--task <taskId>]',
	);
	process.exit(0);
}
const runtimeDir = resolve(args.runtime ?? process.env.PI_RUNTIME_DIR ?? join(root, 'runtime'));
const hubDir = process.env.PI_HUB_DIR ? resolve(process.env.PI_HUB_DIR) : join(runtimeDir, 'hub');
const tasksDir = join(hubDir, 'tasks');
const TASK_ID_RE = /^t-[a-z0-9-]{4,40}$/;

/* ------------------------------ 翻译本体 ------------------------------ */

/** 旧模型删掉的 patch 字段：出现在 `patched.fields` 里就删（整个 patch 删空则丢事件）。 */
const REMOVED_PATCH_FIELDS = new Set([
	'pauseReason',
	'pauseRequestedAt',
	'waitingOn',
	'closing',
	'pausedMs',
	'budget',
	'budgetFlags',
]);

/** 旧 created 上带、新模型不再认的字段。 */
const REMOVED_CREATED_FIELDS = new Set(['budget', 'budgetFlags']);

/**
 * 旧事件序列 → 新事件序列。**纯函数**：同样的输入永远得到同样的输出（幂等判定的基础）。
 *
 * 返回 `{ events, notes }`；notes 是给人看的翻译说明（合成事件、删空 patch 等）。
 */
export function translateEvents(source) {
	const events = [];
	const notes = [];
	/** 已发事件里收尾标记是否已置位（决定 closed(done) 前要不要补 closing）。 */
	let closingSeen = false;
	/**
	 * 当前是不是「翻译出来的等待」（froze/asked/blocked/budget_exhausted/session_lost 之后）。
	 * 旧模型里 waiting/blocked/exhausted 直接进 closing 是合法边；新 fold 的 waiting 不认
	 * closing——遇到就先补一条合成 resumed（和 closing.ts 的恢复路径同构：resume → closing）。
	 */
	let waitingOpen = false;
	for (const event of source) {
		switch (event.kind) {
			case 'froze': {
				events.push({
					kind: 'waiting',
					at: event.at,
					by: 'migrated',
					waitingFor: { by: 'main', action: 'send', ...(event.pauseReason ? { reason: String(event.pauseReason) } : {}) },
				});
				notes.push(`froze → waiting(send)${event.pauseReason ? `（原因：${event.pauseReason}）` : ''}`);
				waitingOpen = true;
				break;
			}
			case 'thawed':
				events.push({ kind: 'resumed', at: event.at, by: 'migrated', ref: 'thawed' });
				notes.push('thawed → resumed');
				waitingOpen = false;
				break;
			case 'asked': {
				const by = event.owedBy === 'user' ? 'user' : 'main';
				events.push({
					kind: 'waiting',
					at: event.at,
					by: 'migrated',
					...(event.requestId ? { requestId: String(event.requestId) } : {}),
					waitingFor: { by, action: 'answer', ...(event.requestId ? { ref: String(event.requestId) } : {}) },
				});
				notes.push(`asked → waiting(answer, ref=${event.requestId ?? '无'})`);
				waitingOpen = true;
				break;
			}
			case 'answered':
				events.push({ kind: 'resumed', at: event.at, by: 'migrated', ref: `answer:${event.requestId ?? '?'}` });
				notes.push(`answered → resumed（${event.requestId ?? '?'}）`);
				waitingOpen = false;
				break;
			case 'blocked': {
				const by = event.owedBy === 'main' ? 'main' : 'user';
				events.push({
					kind: 'waiting',
					at: event.at,
					by: 'migrated',
					waitingFor: { by, action: 'decide', ...(event.reason ? { reason: String(event.reason) } : {}) },
				});
				notes.push(`blocked → waiting(decide)${event.reason ? `（原因：${event.reason}）` : ''}`);
				waitingOpen = true;
				break;
			}
			case 'unblocked':
				events.push({ kind: 'resumed', at: event.at, by: 'migrated', ref: 'unblocked' });
				notes.push('unblocked → resumed');
				waitingOpen = false;
				break;
			case 'budget_exhausted':
				events.push({
					kind: 'waiting',
					at: event.at,
					by: 'migrated',
					waitingFor: { by: 'main', action: 'decide', reason: 'legacy-exhausted' },
				});
				notes.push('budget_exhausted → waiting(decide, legacy-exhausted)');
				waitingOpen = true;
				break;
			case 'budget_granted':
				events.push({ kind: 'resumed', at: event.at, by: 'migrated', ref: 'budget-granted' });
				notes.push('budget_granted → resumed');
				waitingOpen = false;
				break;
			case 'created': {
				const next = { ...event };
				let stripped = false;
				for (const field of REMOVED_CREATED_FIELDS) {
					if (field in next) {
						delete next[field];
						stripped = true;
					}
				}
				if (stripped) notes.push('created：去掉 budget / budgetFlags');
				events.push(next);
				closingSeen = false;
				waitingOpen = false;
				break;
			}
			case 'patched': {
				const fields = event.fields && typeof event.fields === 'object' ? event.fields : {};
				const kept = Object.fromEntries(Object.entries(fields).filter(([key]) => !REMOVED_PATCH_FIELDS.has(key)));
				const removed = Object.keys(fields).filter((key) => REMOVED_PATCH_FIELDS.has(key));
				if (!Object.keys(kept).length) {
					notes.push(`patched（${removed.join('、')}）：字段全部是已删模型字段，事件删除`);
					break;
				}
				if (removed.length) notes.push(`patched：去掉 ${removed.join('、')}`);
				events.push({ ...event, fields: kept });
				break;
			}
			case 'closing':
				// 旧合法边：waiting / blocked / exhausted / interrupted 直接进 closing。
				// 新 fold 的 waiting 不认 closing——先补一条合成 resumed 再 closing。
				if (waitingOpen) {
					events.push({ kind: 'resumed', at: event.at, by: 'migrated', ref: 'migrated-resume-for-closing' });
					notes.push('closing 前补合成 resumed（旧模型允许 waiting/blocked/exhausted 直接进收尾）');
					waitingOpen = false;
				}
				closingSeen = true;
				events.push(event);
				break;
			case 'closed': {
				// 新 fold 拒绝没有验收的 done：旧时代 running→closed(done) 直达的补一条合成 closing。
				if (event.outcome === 'done' && !closingSeen) {
					events.push({ kind: 'closing', at: Math.max(0, event.at - 1), by: 'migrated', stage: 'merge', ref: 'migrated-done' });
					notes.push('closed(done) 前补合成 closing（旧日志无验收标记）');
					closingSeen = true;
				}
				events.push(event);
				break;
			}
			default:
				// session_lost 翻成 waiting+interrupted（fold 内部）：后面的 closing 同样要补 resumed。
				if (event.kind === 'session_lost') waitingOpen = true;
				if (event.kind === 'started' || event.kind === 'resumed' || event.kind === 'reported' || event.kind === 'closed') {
					waitingOpen = false;
				}
				events.push(event);
		}
	}
	return { events, notes };
}

/** 逐行相等 = 翻译是恒等映射 = 已是新格式（幂等 skip 的判定）。 */
function sameLog(source, translated) {
	if (source.length !== translated.length) return false;
	return source.every((event, index) => JSON.stringify(event) === JSON.stringify(translated[index]));
}

/* ------------------------------ 主流程 ------------------------------ */

let entries = [];
try {
	entries = await readdir(tasksDir);
} catch (error) {
	if (error?.code === 'ENOENT') {
		console.log(`没有任务目录（${tasksDir}），无事可做。`);
		process.exit(0);
	}
	throw error;
}
const files = entries
	.filter((name) => name.endsWith('.jsonl') && TASK_ID_RE.test(name.slice(0, -'.jsonl'.length)))
	.filter((name) => !args.task || name === `${args.task}.jsonl`)
	.sort();

const ts = new Date().toISOString().replace(/[:.]/g, '-');
const backupDir = join(runtimeDir, `.migration-backup-${ts}`);

/* ---- 第一遍：全量读 + 翻译 + fold 校验。**一个 error 都不写**（备份目录也不建）。 ---- */
const plan = { changed: [], unchanged: 0, errors: [] };
for (const name of files) {
	const id = name.slice(0, -'.jsonl'.length);
	const path = join(tasksDir, name);
	let source;
	try {
		source = (await readFile(path, 'utf8'))
			.split('\n')
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line));
	} catch (error) {
		plan.errors.push(`${id}：读不出来（${error.message}）`);
		continue;
	}
	let translated;
	try {
		const result = translateEvents(source);
		// 用**新 fold** 验一遍：翻出来的序列必须能被新代码读（读不动 = 整批不写）。
		const view = foldTask(result.events);
		translated = { ...result, status: view.status };
	} catch (error) {
		plan.errors.push(`${id}：翻译失败（${error.message}）`);
		continue;
	}
	if (sameLog(source, translated.events)) {
		plan.unchanged += 1;
		continue;
	}
	const kinds = {};
	for (const event of translated.events) kinds[event.kind] = (kinds[event.kind] ?? 0) + 1;
	plan.changed.push({ id, name, path, translated, kinds });
	console.log(
		`[task] ${id}  事件 ${source.length} → ${translated.events.length} 条（${Object.entries(kinds)
			.map(([kind, count]) => `${kind}×${count}`)
			.join(' · ')}）  迁移后情形=${translated.status}`,
	);
	for (const note of translated.notes) {
		console.log(`        · ${note}`);
	}
}

console.log(
	`\n扫描 ${files.length} 个任务 · 需要迁移 ${plan.changed.length} · 已是新格式 ${plan.unchanged} · 错误 ${plan.errors.length}`,
);
for (const error of plan.errors) console.error(`  ✗ ${error}`);

if (plan.errors.length) {
	// 失败停：整批不写（备份也不建）——「不写半份」的判据就是这里。
	console.error('有任务翻译 / 校验失败：整批没有写盘（备份目录也没有建）。修好再跑。');
	process.exit(1);
}

if (!args.yes) {
	console.log('dry-run：没有写盘。确认无误后加 --yes 落盘（写前整批备份到 runtime/.migration-backup-<ts>/）。');
	process.exit(0);
}

/* ---- 第二遍：0 error 才走到这里——先整批备份，再逐个落盘。IO 失败立刻停手。 ---- */
let written = 0;
try {
	await mkdir(backupDir, { recursive: true });
	for (const item of plan.changed) {
		await copyFile(item.path, join(backupDir, item.name));
	}
	for (const item of plan.changed) {
		await writeFile(item.path, `${item.translated.events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
		written += 1;
	}
} catch (error) {
	console.error(`  ✗ 写盘失败（${error.message}）：已写 ${written}/${plan.changed.length}，停手；备份目录 ${backupDir} 里的原文可以整批拷回去。`);
	process.exit(1);
}
if (plan.changed.length) {
	console.log(`已写 ${written} 个任务（备份目录 ${backupDir}）。`);
} else {
	console.log('没有需要迁移的任务，没有写盘。');
}
process.exit(0);