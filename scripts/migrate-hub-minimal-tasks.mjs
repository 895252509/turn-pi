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
 *                      旧 blocked 把 reason 写进 error：新 waiting 不写 error，补一条
 *                      patched{error:旧 reason}（无 reason 则保留已有 error）。
 *   unblocked        → resumed{ref:'unblocked'}（旧 unblocked 清 error，补 patched{error:null}）
 *   （补边）旧 closing 事件**不原样翻译**（新 fold 的 closing 是内部标记，置位后
 *            reported 被拒——旧模型却没有这条约束）。旧 closing 的两种归宿分开处理：
 *            ① 之后 closed(done)（或日志末尾还停在收尾里）→ 在 closed(done) 前 / 末尾
 *               合成 closing 标记（若此前翻出了 waiting，先补合成
 *               resumed{ref:'migrated-resume-for-closing'}）；
 *            ② 之后 blocked / session_lost / reported（旧 ALLOWED.closing 含
 *               blocked/session_lost = 离开收尾流水线）→ 标记直接丢弃；事件本身
 *               还要过**跳边**判定：只有新 fold 读得动的位置才发（见下）。
 *            旧合法边 reported→closing→blocked 必须原样落成 waiting（保留责任 / reason /
 *            error，closing=false，不自动继续收尾）：新 fold 的 reported 不认 waiting，
 *            因此先补合成 started{ref:'migrated-leave-closing'} 离开待验收位再 waiting；
 *            waiting→closing→blocked（如 blocked→closing→blocked）则补合成
 *            resumed{ref:'migrated-rewait'} 再落新的 waiting，保留最新责任与原因。
 *            旧 closing 里的等待（closing.ts 用 patched.waitingOn 写入，可被后续 patched 清除或
 *            覆盖）按日志末尾最终有效值与最终 closing.step 迁移：保留 closing 内部标记与实际
 *            步骤，decision → waiting(main,answer,ref,at=since)，worker →
 *            waiting(worker,decide,ref,reason=closing:<step>,at=since)；已清 / 被覆盖的不复活；
 *            缺 kind/ref/since/有效 step 等无法可靠表达时整批写前失败并点名任务。
 *            这样旧合法边 reported→closing→blocked[→unblocked→reported]、
 *            blocked→closing→blocked→unblocked→reported、
 *            closing→session_lost→[resumed→]reported 都能翻成新 fold 认识的序列。
 *   （跳边）翻译器维护一个「已翻出的公开情形」（与新 fold 的 7 态同名），
 *            只在新 fold 会接受的情形下发出事件，否则跳过并记 note。
 *   budget_exhausted → waiting{by:'main', action:'decide', reason:'legacy-exhausted'}
 *   budget_granted   → resumed{ref:'budget-granted'}
 *   interrupted(=session_lost) / 终态 → 原样（session_lost 由 fold 翻成 waiting+interrupted；
 *                        done/failed/cancelled 原样）。closing **不原样翻**，见上面的补边说明。
 *   created          → 去掉 budget / budgetFlags 字段，补写版本标记 `v:2`，其余原样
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
 *  - **幂等靠版本标记，不靠 kind 名称猜新旧**：新代码建的 `created` 事件带 `v: 2`（迁移重写时补写）；
 *    只跳过 `created` 带 `v:2` 的文件（跳过前照旧 fold 验一遍：带标记却读不动 = 真损坏，记 error）；
 *    其余文件**无论 kind 名称是否与新模型重合**一律走旧格式翻译（第二遍跑 = 全部带 `v:2`，0 改动）。
 *    为什么不能再用「identity 翻译能过 fold = 新格式」：旧日志的 kind 可能恰好全是新模型也认识的
 *    （如 created,started,reported,closing,blocked,unblocked,reported），identity 路径会把它当新格式
 *    跳过，closing 残留、blocked 语义丢失（复审四）。
 */
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const { foldTask } = await import(join(root, 'server/hub/task-fold.ts'));

function parseArgs(argv) {
	const args = { yes: false, backupDir: null, runtime: null, task: null, help: false };
	const missing = (flag) => {
		console.error(`${flag} 需要一个非空值`);
		process.exit(2);
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--yes' || arg === '--write') args.yes = true;
		// dry-run 是默认行为；这两个 flag 只为把意图写明（spec §G.3 / 验收命令用显式 flag）。
		else if (arg === '--dry-run') args.yes = false;
		// 备份本来就是 --yes 写盘的固定动作（没有「不备份就写」的选项）；--backup 显式声明意图，
		// 可选带目录：--backup[=<dir>] 把整批原文备份到指定目录（相对路径按 runtime 目录解析）。
		else if (arg === '--backup') args.backupDir = '';
		else if (arg.startsWith('--backup=')) {
			const value = arg.slice('--backup='.length);
			if (!value) missing('--backup=<dir>');
			args.backupDir = value;
		} else if (arg === '--runtime') {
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
	console.log(
		'用法：node scripts/migrate-hub-minimal-tasks.mjs [--dry-run|--yes] [--backup[=<dir>]] [--runtime <PI_RUNTIME_DIR>] [--task <taskId>]' +
			'\n  写盘前整批备份是固定行为（没有「不备份就写」的选项）；--backup 显式声明意图，--backup=<dir> 可指定备份目录。',
	);
	process.exit(0);
}
const runtimeDir = resolve(args.runtime ?? process.env.PI_RUNTIME_DIR ?? join(root, 'runtime'));
// 显式 --runtime 是唯一目标：PI_HUB_DIR 等环境变量只能在未显式指定时兜底，不能把读/写/备份带偏。
const hubDir = args.runtime ? join(runtimeDir, 'hub') : process.env.PI_HUB_DIR ? resolve(process.env.PI_HUB_DIR) : join(runtimeDir, 'hub');
const tasksDir = join(hubDir, 'tasks');
const TASK_ID_RE = /^t-[a-z0-9-]{4,40}$/;
if (args.task && !TASK_ID_RE.test(args.task)) {
	console.error(`任务 id 不合法：${args.task}`);
	process.exit(2);
}

/**
 * 新格式的版本标记：`created` 事件上的 `v: 2`。只有两个地方会写它：
 *  - 新代码建任务（`server/hub/task-store.ts` 的 `createTask`）；
 *  - 本脚本 `--yes` 重写（翻译时在 `created` 上补写）。
 * 判定新旧只看它：带 `v:2` = 新格式（skip）；不带 = 旧日志，一律走旧格式翻译。
 */
const FORMAT_VERSION = 2;
const hasVersionMark = (events) => events[0]?.kind === 'created' && events[0].v === FORMAT_VERSION;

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

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** 旧 closing 游标上真正可用的步骤名：旧 fold 对缺 stage 的 closing 会写成字符串 'undefined'。 */
function legacyClosingStep(closing) {
	if (!isPlainObject(closing) || typeof closing.step !== 'string') return null;
	const step = closing.step.trim();
	if (!step || step === 'undefined') return null;
	return step;
}

/**
 * 旧 closing 里等决策 / 等子任务的 `waitingOn` → 新模型 `waitingFor`。
 * 不能可靠表达（缺 kind / ref / since、owner 对不上、缺实际步骤）就抛错，由调用方整批写前失败并点名。
 */
function legacyClosingWait(waitingOn, step) {
	if (!isPlainObject(waitingOn)) throw new Error('旧收尾等待 waitingOn 不是对象，无法可靠迁移');
	if (!step) throw new Error('旧收尾等待缺少有效的 closing.step，无法可靠迁移');
	const kind = waitingOn.kind;
	const ref = waitingOn.ref;
	if (!Number.isFinite(waitingOn.since) || waitingOn.since < 0) {
		throw new Error(`旧收尾等待 since=${JSON.stringify(waitingOn.since)} 无效，无法保留等待时间`);
	}
	if (typeof ref !== 'string' || !ref.trim()) {
		throw new Error(`旧收尾等待（${String(kind)}）缺少 ref，无法保留等待对象`);
	}
	const owner = waitingOn.owner;
	if (kind === 'decision') {
		if (owner !== undefined && owner !== null && owner !== 'main') {
			throw new Error(`旧收尾 decision 等待的 owner=${JSON.stringify(owner)} 不能可靠映射为 main/answer`);
		}
		return {
			kind,
			step,
			since: waitingOn.since,
			waitingFor: { by: 'main', action: 'answer', ref },
		};
	}
	if (kind === 'worker') {
		if (owner !== undefined && owner !== null && owner !== 'worker') {
			throw new Error(`旧收尾 worker 等待的 owner=${JSON.stringify(owner)} 不能可靠映射为 worker/decide`);
		}
		return {
			kind,
			step,
			since: waitingOn.since,
			waitingFor: { by: 'worker', action: 'decide', ref, reason: `closing:${step}` },
		};
	}
	throw new Error(`旧收尾等待 kind=${JSON.stringify(kind)} 不能可靠迁移（只认 decision / worker）`);
}

/**
 * 旧事件序列 → 新事件序列。**纯函数**：同样的输入永远得到同样的输出。
 * 只有旧格式日志会走到这里（新格式靠 `created.v === 2` 在上层 skip，见 `hasVersionMark`）。
 *
 * 返回 `{ events, notes }`；notes 是给人看的翻译说明（合成事件、删空 patch 等）。
 */
function translateEvents(source) {
	const events = [];
	const notes = [];
	/** 旧日志里见过 closing 事件（created/started 之后）；旧 closing 不原样翻，见头注释。 */
	let closingSeen = false;
	/** closingSeen 之后又 came blocked/session_lost/reported = 已离开收尾流水线（标记该丢）。 */
	let leftClosing = false;
	/** 旧 fold 里最终有效的收尾游标 / waitingOn（含 closing 清空、patched 清除与覆盖）。 */
	let legacyClosing = null;
	let legacyWaitingOn = null;
	/**
	 * 当前是不是「翻译出来的等待」（froze/asked/blocked/budget_exhausted/session_lost 之后）。
	 * 旧模型里 waiting/blocked/exhausted 直接进 closing 是合法边；新 fold 的 waiting 不认
	 * closing——遇到就先补一条合成 resumed（和 closing.ts 的恢复路径同构：resume → closing）。
	 */
	let waitingOpen = false;
	/**
	 * 已翻出事件之后的公开情形（与新 fold 的 7 态同名）。跳边判定用：事件只在新 fold
	 * 会接受的情形下发出，否则跳过并记 note（见头注释「跳边」）。reported→closing→blocked
	 * 这种旧合法边不再跳过，而是补合成 started / resumed 后保留 waiting 语义。
	 */
	let situation = 'queued';
	/** 当前翻译后视图里的 error（新 fold 只有 patched / session_lost / reported 会改它）；按旧 fold 口径同步。 */
	let errorNow = null;
	const pushError = (at, value) => {
		const next = value === null || value === undefined || value === '' ? null : String(value);
		events.push({ kind: 'patched', at: Number(at) || 0, by: 'migrated', fields: { error: next } });
		errorNow = next;
	};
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
				// 旧 fold 的 thawed 不清 error（冻结前的错还要给人看），新 resumed 也不清，保持。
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
				if (errorNow !== null) pushError(event.at, null);
				break;
			case 'blocked': {
				// 旧合法边：closing 状态里也能 blocked（旧 ALLOWED.closing 含 blocked）——
				// 那是离开收尾流水线：新模型里没有要清的标记（closing 延迟到真正需要时才合成）。
				if (closingSeen) leftClosing = true;
				const by = event.owedBy === 'main' ? 'main' : 'user';
				const reason = event.reason ? String(event.reason) : '';
				const previousError = errorNow;
				let startedCleared = false;
				if (situation === 'reported') {
					// 旧 reported→closing→blocked：新 fold 的 reported 不认 waiting。先补一条合成 started
					// 离开待验收（旧模型里 blocked 已经不在验收位 / 收尾流水线里），再落到 waiting。
					events.push({ kind: 'started', at: event.at, by: 'migrated', ref: 'migrated-leave-closing' });
					notes.push('reported→blocked：补合成 started（离开待验收位）后再落 waiting');
					situation = 'running';
					waitingOpen = false;
					errorNow = null;
					startedCleared = true;
				} else if (situation === 'waiting') {
					// 旧 waiting→closing→blocked（如 blocked→closing→blocked）：新 fold 的 waiting 不认等待叠加；
					// 先 resumed 回 running 再落新的 waiting，保留最新责任 / 原因。
					events.push({ kind: 'resumed', at: event.at, by: 'migrated', ref: 'migrated-rewait' });
					notes.push('waiting→blocked：补合成 resumed 后更新 waiting（保留最新责任与原因）');
					situation = 'running';
					waitingOpen = false;
				}
				if (situation !== 'running') {
					skip('blocked → waiting(decide)');
					break;
				}
				events.push({
					kind: 'waiting',
					at: event.at,
					by: 'migrated',
					waitingFor: { by, action: 'decide', ...(reason ? { reason } : {}) },
				});
				notes.push(`blocked → waiting(decide)${reason ? `（原因：${reason}）` : ''}`);
				situation = 'waiting';
				waitingOpen = true;
				// 旧 fold 的 blocked 把 reason 写进 error（没 reason 则保留原 error）；新 waiting 不写 error，补 patched。
				const desiredError = reason || previousError;
				if (startedCleared) {
					if (desiredError !== null) pushError(event.at, desiredError);
				} else if (reason && reason !== errorNow) {
					pushError(event.at, reason);
				}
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
				if (errorNow !== null) pushError(event.at, null);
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
				if (errorNow !== null) pushError(event.at, null);
				break;
			case 'created': {
				const next = { ...event, v: FORMAT_VERSION };
				let stripped = false;
				for (const field of REMOVED_CREATED_FIELDS) {
					if (field in next) {
						delete next[field];
						stripped = true;
					}
				}
				if (stripped) notes.push('created：去掉 budget / budgetFlags');
				if (event.v !== FORMAT_VERSION) notes.push(`created：补写版本标记 v:${FORMAT_VERSION}（下次迁移只认它，不再猜新旧）`);
				events.push(next);
				situation = 'queued';
				closingSeen = false;
				leftClosing = false;
				legacyClosing = null;
				legacyWaitingOn = null;
				waitingOpen = false;
				errorNow = null;
				break;
			}
			case 'patched': {
				const fields = event.fields && typeof event.fields === 'object' ? event.fields : {};
				// 先按旧 fold 口径记下最终有效的 closing 游标 / waitingOn，再删已删模型字段。
				// 这两步不能省：旧 closing.ts 的等待是 patchTask（patched.waitingOn），清除/覆盖也是 patched。
				if (Object.hasOwn(fields, 'closing')) {
					legacyClosing = fields.closing === null ? null : fields.closing;
				}
				if (Object.hasOwn(fields, 'waitingOn')) {
					legacyWaitingOn = fields.waitingOn ?? null;
				}
				const kept = Object.fromEntries(Object.entries(fields).filter(([key]) => !REMOVED_PATCH_FIELDS.has(key)));
				const removed = Object.keys(fields).filter((key) => REMOVED_PATCH_FIELDS.has(key));
				if (!Object.keys(kept).length) {
					notes.push(`patched（${removed.join('、')}）：字段全部是已删模型字段，事件删除`);
					break;
				}
				if (removed.length) notes.push(`patched：去掉 ${removed.join('、')}`);
				if (Object.hasOwn(kept, 'error')) errorNow = kept.error === null || kept.error === undefined ? null : String(kept.error);
				events.push({ ...event, fields: kept });
				break;
			}
			case 'closing':
				// 旧日志的 closing 事件**不原样翻译**：新 fold 里它是内部标记（置位后 reported 被拒），
				// 而旧模型没有这条约束。真正需要标记的只有两种归宿——closed(done)（下面合成）
				// 和日志末尾还停在收尾里（循环结束后补发）；中途 blocked/session_lost/reported
				// 说明离开了流水线，标记直接丢。（新格式日志轮不到这里：带 `v:2` 的在上层就 skip 了。）
				closingSeen = true;
				leftClosing = false;
				// 旧 fold：closing 事件重置游标（stage → step）、清空 waitingOn。
				legacyClosing = { step: event.stage === undefined || event.stage === null ? undefined : String(event.stage) };
				legacyWaitingOn = null;
				notes.push('closing 事件不原样翻译（新模型是内部标记；需要时在 closed(done) / 日志末尾合成）');
				break;
			case 'closed': {
				// 新 fold 拒绝没有验收的 done：done 前必须有一条 closing 标记。
				// closing 事件被延迟丢弃，done 前**总是**合成（waiting 在前时先补 resumed）——
				// 哪怕中途离开过流水线（blocked→closed(done) 这类旧合法边），done 也要有标记。
				if (event.outcome === 'done') {
					const doneStage = legacyClosingStep(legacyClosing) ?? 'merge';
					if (waitingOpen) {
						events.push({ kind: 'resumed', at: Math.max(0, event.at - 1), by: 'migrated', ref: 'migrated-resume-for-closing' });
						notes.push('closed(done) 前补合成 resumed（旧模型允许 waiting/blocked/exhausted 直接进收尾）');
						events.push({ kind: 'closing', at: event.at, by: 'migrated', stage: doneStage, ref: 'migrated-done' });
					} else {
						events.push({ kind: 'closing', at: Math.max(0, event.at - 1), by: 'migrated', stage: doneStage, ref: 'migrated-done' });
					}
					notes.push('closed(done) 前补合成 closing（缺验收标记）');
				}
				events.push(event);
				situation = String(event.outcome ?? 'failed');
				closingSeen = false;
				leftClosing = false;
				legacyWaitingOn = null;
				waitingOpen = false;
				break;
			}
			default: {
				// 同 blocked：旧 closing 里 session_lost 合法（=离开收尾流水线），标记丢掉。
				if (closingSeen && ['session_lost', 'reported', 'resumed', 'started'].includes(event.kind)) {
					leftClosing = true;
				}
				if (event.kind === 'started') {
					events.push(event);
					situation = 'running';
					waitingOpen = false;
					// 旧 fold 的 started 只在 ref=auto-resume 时清 error；新 started 一律清，非 auto-resume 时补回。
					if (event.ref === 'auto-resume') errorNow = null;
					else if (errorNow !== null) pushError(event.at, errorNow);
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
					if (errorNow !== null) pushError(event.at, null);
					break;
				}
				if (event.kind === 'session_lost') {
					// 新 fold 的终态不认 session_lost（旧模型终态也不认，防御性跳边）。
					if (['done', 'failed', 'cancelled'].includes(situation)) {
						skip('session_lost');
						break;
					}
					events.push(event);
					if (event.ref) errorNow = String(event.ref);
					// session_lost 翻成 waiting+interrupted（fold 内部）。
					situation = 'waiting';
					waitingOpen = true;
					break;
				}
				// reported / usage / turn / 其余：新 fold 任何情形都认（终态上是迟到交卷）。
				events.push(event);
				if (event.kind === 'reported' && !['done', 'failed', 'cancelled'].includes(situation)) {
					situation = 'reported';
					if (event.ref !== 'process-restart') errorNow = null;
					// reported 离开了 waiting 类情形：waitingOpen 立即清零——否则末尾补 closing 时
					// 会给已不在 waiting 的日志多补一条 resumed，新 fold 的 reported 情形不认它
					//（复审四：created,started,blocked,closing,session_lost,reported,closing 曾因此翻不动）。
					waitingOpen = false;
				}
				break;
			}
		}
	}
	// 日志末尾还停在收尾流水线里（没落终态、也没离开）：补发 closing 标记，UI 才显示「收尾中」。
	// 只针对旧格式——新日志的 closing 事件本来就在场。
	if (closingSeen && !leftClosing) {
		const lastAt = events.length ? Number(events[events.length - 1].at) || 0 : 0;
		// 新 fold 在 running / reported / waiting 情形下都能落到 closing：waiting 里要先补 resumed
		// （旧 blocked/exhausted → closing 这条合法边翻出来后停在 waiting；与 closing.ts 的恢复路径同构）。
		// 终态里不补（正常到不了这——closed 会清 closingSeen）。
		if (!['running', 'reported', 'waiting'].includes(situation)) {
			notes.push(`日志末尾不补 closing（当前情形 ${situation} 不认收尾）`);
		} else {
			const legacyStep = legacyClosingStep(legacyClosing);
			const stage = legacyStep ?? 'merge';
			let closeAt = lastAt + 1;
			if (waitingOpen) {
				events.push({ kind: 'resumed', at: closeAt, by: 'migrated', ref: 'migrated-resume-for-closing' });
				notes.push('日志末尾补合成 resumed（还停在收尾流水线里）');
				closeAt += 1;
			}
			// 旧 closing 里的等待（closing.ts 用 patched.waitingOn 表达）不是 blocked：最终有效值仍在
			// 就保留内部 closing 标记 + 实际步骤（closing.stage）+ 开账时间（waiting 事件 at = since）与 ref；
			// 中间清掉 / 覆盖过则以最后一次为准，已清的等待不复活。
			const legacyWait =
				legacyWaitingOn !== null && legacyWaitingOn !== undefined
					? legacyClosingWait(legacyWaitingOn, legacyStep)
					: null;
			events.push({ kind: 'closing', at: closeAt, by: 'migrated', stage, ref: 'migrated-closing-still-open' });
			notes.push('日志末尾补合成 closing（任务还停在收尾流水线里）');
			if (legacyWait) {
				events.push({ kind: 'waiting', at: legacyWait.since, by: 'migrated', waitingFor: legacyWait.waitingFor });
				notes.push(
					legacyWait.kind === 'decision'
						? `旧 closing 等决策 → waiting(main,answer,ref=${legacyWait.waitingFor.ref})，保留 since=${legacyWait.since}、步骤=${legacyWait.step}`
						: `旧 closing 等子任务 → waiting(worker,decide,ref=${legacyWait.waitingFor.ref},reason=${legacyWait.waitingFor.reason})，保留 since=${legacyWait.since}、步骤=${legacyWait.step}`,
				);
			}
		}
	}
	return { events, notes };
}

/* ------------------------------ 主流程 ------------------------------ */

let entries = [];
try {
	entries = await readdir(tasksDir);
} catch (error) {
	if (error?.code === 'ENOENT') {
		if (args.task) {
			console.error(`找不到任务 ${args.task}（${tasksDir} 不存在）`);
			process.exit(1);
		}
		console.log(`没有任务目录（${tasksDir}），无事可做。`);
		process.exit(0);
	}
	throw error;
}
const jsonlNames = entries.filter((name) => name.endsWith('.jsonl')).sort();
const preErrors = [];
for (const name of jsonlNames) {
	const id = name.slice(0, -'.jsonl'.length);
	if (!TASK_ID_RE.test(id)) preErrors.push(`${name}：任务文件名不合法（期望 t-[a-z0-9-]{4,40}.jsonl）`);
}
if (args.task && !jsonlNames.includes(`${args.task}.jsonl`)) {
	preErrors.push(`找不到任务 ${args.task}（${tasksDir} 中没有 ${args.task}.jsonl）`);
}
const files = jsonlNames
	.filter((name) => TASK_ID_RE.test(name.slice(0, -'.jsonl'.length)))
	.filter((name) => !args.task || name === `${args.task}.jsonl`)
	.sort();

const ts = new Date().toISOString().replace(/[:.]/g, '-');
// --backup=<dir> 指定备份位置（相对路径按 runtime 解析）；缺省在 runtime 下开一个带时间戳的目录。
const backupDir = args.backupDir !== null ? resolve(runtimeDir, args.backupDir || `.migration-backup-${ts}`) : join(runtimeDir, `.migration-backup-${ts}`);

/* ---- 第一遍：全量读 + 翻译 + fold 校验。**一个 error 都不写**（备份目录也不建）。 ---- */
const plan = { changed: [], unchanged: 0, errors: [...preErrors] };
for (const name of files) {
	const id = name.slice(0, -'.jsonl'.length);
	const path = join(tasksDir, name);
	let source;
	try {
		const text = await readFile(path, 'utf8');
		const lines = text.split('\n');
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
		plan.errors.push(`${id}：读不出来（${error.message}）`);
		continue;
	}
	if (!source.length) {
		plan.errors.push(`${id}：空日志（缺少 created 事件）`);
		continue;
	}
	const first = source[0];
	if (!first || typeof first !== 'object' || Array.isArray(first) || first.kind !== 'created') {
		plan.errors.push(`${id}：首条事件不是 created（无法校验 created.id）`);
		continue;
	}
	if (first.id !== id) {
		plan.errors.push(`${id}：created.id=${JSON.stringify(first.id ?? null)} 与文件名不一致`);
		continue;
	}
	// 版本标记判定新旧：`created` 带 `v:2` = 新代码写的（或迁移过的）日志，原样 skip；
	// 不带 = 旧日志，**无论 kind 名称是否与新模型重合**一律走旧格式翻译（不再用
	// 「identity 翻译能过 fold」猜——那条路会把 kind 恰好重合的旧日志当新格式跳过）。
	if (hasVersionMark(source)) {
		try {
			// skip 前照旧 fold 验一遍：带标记却读不动 = 真损坏（别静默放过坏日志）。
			foldTask(source);
		} catch (error) {
			plan.errors.push(`${id}：带 v:${FORMAT_VERSION} 标记但 fold 读不动（${error.message}）`);
			continue;
		}
		plan.unchanged += 1;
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