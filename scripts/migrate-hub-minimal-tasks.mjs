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
 *   （补边）旧 closing 事件**不原样翻译**（新 fold 的 closing 是内部标记，置位后
 *            reported 被拒——旧模型却没有这条约束）。旧 closing 的两种归宿分开处理：
 *            ① 之后 closed(done)（或日志末尾还停在收尾里）→ 在 closed(done) 前 / 末尾
 *               合成 closing 标记（若此前翻出了 waiting，先补合成
 *               resumed{ref:'migrated-resume-for-closing'}）；
 *            ② 之后 blocked / session_lost / reported（旧 ALLOWED.closing 含
 *               blocked/session_lost = 离开收尾流水线）→ 标记直接丢弃；丢弃后的事件
 *               还要过**跳边**判定：只有新 fold 读得动的位置才发（见下）。
 *            这样旧合法边 reported→closing→blocked→unblocked→reported、
 *            blocked→closing→blocked→unblocked→reported、
 *            closing→session_lost→[resumed→]reported 都能翻成新 fold 认识的序列。
 *   （跳边）翻译器维护一个「已翻出的公开情形」（与新 fold 的 7 态同名），
 *            waiting / resumed / session_lost 只在新 fold 会接受的情形下发出，
 *            否则跳过并记 note。典型：旧 reported→closing→blocked 里，旧 blocked
 *            翻出的 waiting 在新 fold 的 reported 情形下不合法——这种「收尾流水线
 *            内部被 block 又解掉」的往返整段丢掉（信息量最低、且新模型里收尾
 *            是服务端推进的，不该再出现 worker 侧 blocked），最终的 reported 保留。
 *   budget_exhausted → waiting{by:'main', action:'decide', reason:'legacy-exhausted'}
 *   budget_granted   → resumed{ref:'budget-granted'}
 *   interrupted(=session_lost) / 终态 → 原样（session_lost 由 fold 翻成 waiting+interrupted；
 *                        done/failed/cancelled 原样）。closing **不原样翻**，见上面的补边说明。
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
	const args = { yes: false, backupDir: null, runtime: null, task: null, help: false };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--yes' || arg === '--write') args.yes = true;
		// dry-run 是默认行为；这两个 flag 只为把意图写明（spec §G.3 / 验收命令用显式 flag）。
		else if (arg === '--dry-run') args.yes = false;
		// 备份本来就是 --yes 写盘的固定动作（没有「不备份就写」的选项）；--backup 显式声明意图，
		// 可选带目录：--backup[=<dir>] 把整批原文备份到指定目录（相对路径按 runtime 目录解析）。
		else if (arg === '--backup') args.backupDir = '';
		else if (arg.startsWith('--backup=')) args.backupDir = arg.slice('--backup='.length);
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
		'用法：node scripts/migrate-hub-minimal-tasks.mjs [--dry-run|--yes] [--backup[=<dir>]] [--runtime <PI_RUNTIME_DIR>] [--task <taskId>]' +
			'\n  写盘前整批备份是固定行为（没有「不备份就写」的选项）；--backup 显式声明意图，--backup=<dir> 可指定备份目录。',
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
 * 旧模型才有的事件 kinds。**含任意一种 = 旧格式日志**：closing 的延迟翻译只对旧日志生效，
 * 新格式日志里的 closing 是生产代码写的真事件，必须原样保留（否则二次迁移不幂等）。
 */
const LEGACY_ONLY_KINDS = new Set([
	'froze',
	'thawed',
	'asked',
	'answered',
	'blocked',
	'unblocked',
	'budget_exhausted',
	'budget_granted',
]);

/**
 * 旧事件序列 → 新事件序列。**纯函数**：同样的输入永远得到同样的输出（幂等判定的基础）。
 *
 * 两轮判定（都失败才算翻译失败）：
 *   ① 先按**新格式**恒等翻译（只做必要的字段清理 + 缺标记防御性合成）；fold 能过就是新日志，
 *      产物与原文逐行相等 → 上层按「已是新格式」skip（幂等的关键）；
 *   ② 再按**旧格式**翻译（closing 延迟、补边合成）；fold 能过就用它。
 * 为什么要两轮：旧日志的 kind 可能恰好全是新模型也认识的（closing/session_lost/resumed/reported），
 * 光看 kind 分不清新旧；而「新 fold 读不动」正是旧日志的铁证。
 *
 * 返回 `{ events, notes }`；notes 是给人看的翻译说明（合成事件、删空 patch 等）。
 */
function translateOnce(source, legacy) {
	const events = [];
	const notes = [];
	/** 旧日志里见过 closing 事件（created/started 之后）；旧 closing 不原样翻，见头注释。 */
	let closingSeen = false;
	/** closingSeen 之后又 came blocked/session_lost/reported = 已离开收尾流水线（标记该丢）。 */
	let leftClosing = false;
	/**
	 * 当前是不是「翻译出来的等待」（froze/asked/blocked/budget_exhausted/session_lost 之后）。
	 * 旧模型里 waiting/blocked/exhausted 直接进 closing 是合法边；新 fold 的 waiting 不认
	 * closing——遇到就先补一条合成 resumed（和 closing.ts 的恢复路径同构：resume → closing）。
	 */
	let waitingOpen = false;
	/**
	 * 已翻出事件之后的公开情形（与新 fold 的 7 态同名）。跳边判定用：waiting / resumed /
	 * session_lost 只在新 fold 会接受的情形下发出，否则跳过并记 note（见头注释「跳边」）。
	 * 典型：旧 reported→closing→blocked→unblocked→reported（基线 ALLOWED 的 closing 含
	 * blocked）——旧 blocked 翻出的 waiting 在新 fold 的 reported 情形下不合法，整段丢。
	 */
	let situation = 'queued';
	const skip = (why) => notes.push(`${why} → 跳过（新 fold 的 ${situation} 情形不认这条）`);
	for (const event of source) {
		switch (event.kind) {
			case 'froze': {
				if (situation !== 'running') {
					skip('froze → waiting(send)');
					break;
				}
				events.push({
					kind: 'waiting',
					at: event.at,
					by: 'migrated',
					waitingFor: { by: 'main', action: 'send', ...(event.pauseReason ? { reason: String(event.pauseReason) } : {}) },
				});
				notes.push(`froze → waiting(send)${event.pauseReason ? `（原因：${event.pauseReason}）` : ''}`);
				situation = 'waiting';
				waitingOpen = true;
				break;
			}
			case 'thawed':
				if (situation !== 'waiting' && situation !== 'running') {
					skip('thawed → resumed');
					break;
				}
				events.push({ kind: 'resumed', at: event.at, by: 'migrated', ref: 'thawed' });
				notes.push('thawed → resumed');
				situation = 'running';
				waitingOpen = false;
				break;
			case 'asked': {
				if (situation !== 'running') {
					skip('asked → waiting(answer)');
					break;
				}
				const by = event.owedBy === 'user' ? 'user' : 'main';
				events.push({
					kind: 'waiting',
					at: event.at,
					by: 'migrated',
					...(event.requestId ? { requestId: String(event.requestId) } : {}),
					waitingFor: { by, action: 'answer', ...(event.requestId ? { ref: String(event.requestId) } : {}) },
				});
				notes.push(`asked → waiting(answer, ref=${event.requestId ?? '无'})`);
				situation = 'waiting';
				waitingOpen = true;
				break;
			}
			case 'answered':
				if (situation !== 'waiting' && situation !== 'running') {
					skip('answered → resumed');
					break;
				}
				events.push({ kind: 'resumed', at: event.at, by: 'migrated', ref: `answer:${event.requestId ?? '?'}` });
				notes.push(`answered → resumed（${event.requestId ?? '?'}）`);
				situation = 'running';
				waitingOpen = false;
				break;
			case 'blocked': {
				// 旧合法边：closing 状态里也能 blocked（旧 ALLOWED.closing 含 blocked）——
				// 那是离开收尾流水线：新模型里没有要清的标记（closing 延迟到真正需要时才合成）。
				if (legacy && closingSeen) leftClosing = true;
				if (situation !== 'running') {
					// 跳边：旧 reported/exhausted→closing→blocked 里，这条 waiting 翻不出来
					// （新 fold 的 reported/waiting 情形都不认 waiting）——整段丢，见头注释。
					skip('blocked → waiting(decide)');
					break;
				}
				const by = event.owedBy === 'main' ? 'main' : 'user';
				events.push({
					kind: 'waiting',
					at: event.at,
					by: 'migrated',
					waitingFor: { by, action: 'decide', ...(event.reason ? { reason: String(event.reason) } : {}) },
				});
				notes.push(`blocked → waiting(decide)${event.reason ? `（原因：${event.reason}）` : ''}`);
				situation = 'waiting';
				waitingOpen = true;
				break;
			}
			case 'unblocked':
				if (situation !== 'waiting' && situation !== 'running') {
					skip('unblocked → resumed');
					break;
				}
				events.push({ kind: 'resumed', at: event.at, by: 'migrated', ref: 'unblocked' });
				notes.push('unblocked → resumed');
				situation = 'running';
				waitingOpen = false;
				break;
			case 'budget_exhausted':
				if (situation !== 'running') {
					skip('budget_exhausted → waiting(decide)');
					break;
				}
				events.push({
					kind: 'waiting',
					at: event.at,
					by: 'migrated',
					waitingFor: { by: 'main', action: 'decide', reason: 'legacy-exhausted' },
				});
				notes.push('budget_exhausted → waiting(decide, legacy-exhausted)');
				situation = 'waiting';
				waitingOpen = true;
				break;
			case 'budget_granted':
				if (situation !== 'waiting' && situation !== 'running') {
					skip('budget_granted → resumed');
					break;
				}
				events.push({ kind: 'resumed', at: event.at, by: 'migrated', ref: 'budget-granted' });
				notes.push('budget_granted → resumed');
				situation = 'running';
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
				situation = 'queued';
				closingSeen = false;
				leftClosing = false;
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
				// 旧日志的 closing 事件**不原样翻译**：新 fold 里它是内部标记（置位后 reported 被拒），
				// 而旧模型没有这条约束。真正需要标记的只有两种归宿——closed(done)（下面合成）
				// 和日志末尾还停在收尾里（循环结束后补发）；中途 blocked/session_lost/reported
				// 说明离开了流水线，标记直接丢。
				// **新格式日志的 closing 是真事件，原样保留**（幂等：二次迁移不重写）。
				closingSeen = true;
				leftClosing = false;
				if (legacy) {
					notes.push('closing 事件不原样翻译（新模型是内部标记；需要时在 closed(done) / 日志末尾合成）');
					break;
				}
				events.push(event);
				break;
			case 'closed': {
				// 新 fold 拒绝没有验收的 done：done 前必须有一条 closing 标记。
				// 旧格式：closing 事件被延迟丢弃，done 前**总是**合成（waiting 在前时先补 resumed）——
				// 哪怕中途离开过流水线（blocked→closed(done) 这类旧合法边），done 也要有标记；
				// 新格式：真 closing 事件已在场（closingSeen），缺了才合成（防御，正常不会出现）。
				const markerMissing = legacy ? true : !closingSeen;
				if (event.outcome === 'done' && markerMissing) {
					if (waitingOpen) {
						events.push({ kind: 'resumed', at: Math.max(0, event.at - 1), by: 'migrated', ref: 'migrated-resume-for-closing' });
						notes.push('closed(done) 前补合成 resumed（旧模型允许 waiting/blocked/exhausted 直接进收尾）');
						events.push({ kind: 'closing', at: event.at, by: 'migrated', stage: 'merge', ref: 'migrated-done' });
					} else {
						events.push({ kind: 'closing', at: Math.max(0, event.at - 1), by: 'migrated', stage: 'merge', ref: 'migrated-done' });
					}
					notes.push('closed(done) 前补合成 closing（缺验收标记）');
				}
				events.push(event);
				situation = String(event.outcome ?? 'failed');
				closingSeen = false;
				leftClosing = false;
				waitingOpen = false;
				break;
			}
			default: {
				// 同 blocked：旧 closing 里 session_lost 合法（=离开收尾流水线），标记丢掉。
				if (legacy && closingSeen && ['session_lost', 'reported', 'resumed', 'started'].includes(event.kind)) {
					leftClosing = true;
				}
				if (event.kind === 'started') {
					events.push(event);
					situation = 'running';
					waitingOpen = false;
					break;
				}
				if (event.kind === 'resumed') {
					if (situation !== 'waiting' && situation !== 'running') {
						skip('resumed');
						break;
					}
					events.push(event);
					situation = 'running';
					waitingOpen = false;
					break;
				}
				if (event.kind === 'session_lost') {
					// 新 fold 的终态不认 session_lost（旧模型终态也不认，防御性跳边）。
					if (['done', 'failed', 'cancelled'].includes(situation)) {
						skip('session_lost');
						break;
					}
					events.push(event);
					// session_lost 翻成 waiting+interrupted（fold 内部）。
					situation = 'waiting';
					waitingOpen = true;
					break;
				}
				// reported / usage / turn / 其余：新 fold 任何情形都认（终态上是迟到交卷）。
				events.push(event);
				if (event.kind === 'reported' && !['done', 'failed', 'cancelled'].includes(situation)) situation = 'reported';
				break;
			}
		}
	}
	// 日志末尾还停在收尾流水线里（没落终态、也没离开）：补发 closing 标记，UI 才显示「收尾中」。
	// 只针对旧格式——新日志的 closing 事件本来就在场。
	if (legacy && closingSeen && !leftClosing) {
		const lastAt = events.length ? Number(events[events.length - 1].at) || 0 : 0;
		// 新 fold 只有 running / reported 情形认 closing：waiting 里要先 resumed（下面），
		// 终态里不补（正常到不了这——closed 会清 closingSeen）。
		if (!['running', 'reported'].includes(situation)) {
			notes.push(`日志末尾不补 closing（当前情形 ${situation} 不认收尾）`);
		} else if (waitingOpen) {
			events.push({ kind: 'resumed', at: lastAt + 1, by: 'migrated', ref: 'migrated-resume-for-closing' });
			notes.push('日志末尾补合成 resumed（还停在收尾流水线里）');
			events.push({ kind: 'closing', at: lastAt + 2, by: 'migrated', stage: 'merge', ref: 'migrated-closing-still-open' });
			notes.push('日志末尾补合成 closing（任务还停在收尾流水线里）');
		} else {
			events.push({ kind: 'closing', at: lastAt + 1, by: 'migrated', stage: 'merge', ref: 'migrated-closing-still-open' });
			notes.push('日志末尾补合成 closing（任务还停在收尾流水线里）');
		}
	}
	return { events, notes };
}

/** 两轮判定的外壳：先按新格式恒等翻译（fold 能过就用），再按旧格式翻译。 */
export function translateEvents(source) {
	const hasLegacyKind = source.some((event) => LEGACY_ONLY_KINDS.has(event.kind));
	const fresh = translateOnce(source, false);
	try {
		foldTask(fresh.events);
		return fresh;
	} catch (freshError) {
		const legacyOut = translateOnce(source, true);
		try {
			foldTask(legacyOut.events);
			return legacyOut;
		} catch (legacyError) {
			// 两轮都翻不动：有旧 kind 的日志报旧翻译的错，否则报恒等翻译的错（谁更接近真相报谁）。
			throw hasLegacyKind ? legacyError : freshError;
		}
	}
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
// --backup=<dir> 指定备份位置（相对路径按 runtime 解析）；缺省在 runtime 下开一个带时间戳的目录。
const backupDir = args.backupDir !== null ? resolve(runtimeDir, args.backupDir || `.migration-backup-${ts}`) : join(runtimeDir, `.migration-backup-${ts}`);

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
	// 没有要写的东西就不建备份目录（否则二次 --yes 会留一个空 .migration-backup-<ts>）。
	if (plan.changed.length) await mkdir(backupDir, { recursive: true });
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