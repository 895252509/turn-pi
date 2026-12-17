#!/usr/bin/env node
/**
 * P3b 最小计划迁移：旧 `plan.json` + `judgments.jsonl`（判断日志时代）→ 新显式清单。
 *
 *   node scripts/migrate-hub-minimal-plans.mjs                      # dry-run（默认）：只打印会发生什么
 *   node scripts/migrate-hub-minimal-plans.mjs --dry-run            # 显式 dry-run（= 默认）
 *   node scripts/migrate-hub-minimal-plans.mjs --yes                # 真落盘（写前整批备份；--backup 可显式声明）
 *   node scripts/migrate-hub-minimal-plans.mjs --runtime <dir>      # 指定 runtime 根
 *   node scripts/migrate-hub-minimal-plans.mjs --plan p-xxxx        # 只迁一个计划
 *
 * 翻译表（docs/plan_hub-minimal.md §G.2）：
 *   acceptance accepted（最后一条生效） → step.doneAt = judgment.at；note 追加 `[judgment] accepted: reason`
 *   acceptance waived                    → step.cancelledAt = judgment.at；note 追加 `waived: reason`
 *   acceptance rejected                  → 不置终态；note 追加 `rejected: reason`
 *   structure op=add/drop                → 合并进 steps（drop 的步保留 cancelledAt + note 记移除理由）
 *   close outcome/reason/evidence        → plan.closed = {outcome,reason,at,by}；cleanup 记录并入 note
 *   旧字段 parentPlanId/parentStepId/rootPlanId/createdBy → 丢弃；
 *     ownerTaskId 由旧绑定推导：createdBy.taskId（worker 子计划）原样保留，否则 null
 *   rev / judgments / acceptance / waived / kind / criteria / removed / status / 旧模板上下文 → 丢弃
 *
 * 纪律：
 *  - **默认 dry-run**（`--dry-run` 显式声明同义）；`--yes` 才写盘；
 *  - **两遍式**：第一遍全量读 + 翻译 + 用当前 `normalizeStructure` 校验；**有一个 error 就整批不写**
 *    （备份目录也不建）；第二遍才备份 + 落盘——「混合失败整批不写」；
 *  - 写前备份：`plans/<id>/{plan.json,judgments.jsonl}` 原文复制到
 *    `runtime/.migration-backup-<ts>/plans/<id>/`，再覆盖 `plan.json` 并删除 `judgments.jsonl`；
 *  - **幂等**：已经是显式清单（能被当前 `normalizeStructure` 读动）的计划直接 skip，再跑一次 0 改动。
 */
import { copyFile, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const { normalizeStructure } = await import(join(root, 'server/hub/plan-format.ts'));

function parseArgs(argv) {
	const args = { yes: false, backupDir: null, runtime: null, plan: null, help: false };
	const missing = (flag) => {
		console.error(`${flag} 需要一个非空值`);
		process.exit(2);
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--yes' || arg === '--write') args.yes = true;
		else if (arg === '--dry-run') args.yes = false;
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
		} else if (arg === '--plan') {
			const value = argv[++i];
			if (value === undefined || value === '' || value.startsWith('--')) missing('--plan');
			args.plan = value;
		} else if (arg.startsWith('--plan=')) {
			const value = arg.slice('--plan='.length);
			if (!value) missing('--plan');
			args.plan = value;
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
		'用法：node scripts/migrate-hub-minimal-plans.mjs [--dry-run|--yes] [--backup[=<dir>]] [--runtime <PI_RUNTIME_DIR>] [--plan <planId>]' +
			'\n  写盘前整批备份是固定行为（没有「不备份就写」的选项）；--backup 显式声明意图，--backup=<dir> 可指定备份目录。',
	);
	process.exit(0);
}
const runtimeDir = resolve(args.runtime ?? process.env.PI_RUNTIME_DIR ?? join(root, 'runtime'));
const hubDir = args.runtime
	? join(runtimeDir, 'hub')
	: process.env.PI_HUB_DIR
		? resolve(process.env.PI_HUB_DIR)
		: join(runtimeDir, 'hub');
const plansDir = join(hubDir, 'plans');
const PLAN_ID_RE = /^p-[a-z0-9-]{4,40}$/;
const TASK_ID_RE = /^t-[a-z0-9-]{4,40}$/;
const STEP_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;

function clip(value, max) {
	return String(value ?? '').trim().slice(0, max);
}

function stringList(value, max, itemMax) {
	if (!Array.isArray(value)) return [];
	return value
		.map((item) => clip(item, itemMax))
		.filter(Boolean)
		.slice(0, max);
}

function isNewFormat(raw, id) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
	return Boolean(normalizeStructure(raw, id));
}

function appendNote(note, line) {
	const existing = String(note ?? '').trim();
	const next = String(line ?? '').trim();
	if (!next) return clip(existing, 1000);
	return clip(existing ? `${existing}\n${next}` : next, 1000);
}

function judgmentLine(value, reason) {
	const text = clip(reason, 500);
	if (value === 'accepted') return text ? `[judgment] accepted: ${text}` : '[judgment] accepted';
	if (value === 'waived') return text ? `waived: ${text}` : 'waived';
	if (value === 'rejected') return text ? `rejected: ${text}` : 'rejected';
	return '';
}

function cleanupLine(ledger) {
	if (!ledger || typeof ledger !== 'object') return 'cleanup 记录：旧日志有 cleanup 判断但缺 ledger';
	const count = (value) => (Array.isArray(value) ? value.length : 0);
	const items = (value) =>
		(Array.isArray(value) ? value : [])
			.filter((item) => item && typeof item === 'object')
			.map((item) => `${String(item.kind ?? 'resource')}:${String(item.target ?? '')}${item.reason ? `(${clip(item.reason, 120)})` : ''}`)
			.slice(0, 8);
	const removed = items(ledger.removed);
	const skipped = items(ledger.skipped);
	const blocked = items(ledger.blocked);
	const parts = [`removed ${count(ledger.removed)}`, `skipped ${count(ledger.skipped)}`, `blocked ${count(ledger.blocked)}`];
	if (ledger.baseHead) parts.push(`baseHead=${clip(ledger.baseHead, 80)}`);
	const detail = [...removed, ...skipped, ...blocked];
	return `cleanup 记录：${parts.join(' / ')}${detail.length ? `（${detail.join('；')}）` : ''}`;
}

/**
 * 旧 plan.json + judgments.jsonl → 新显式清单（纯函数，不写盘）。
 * 任何形状不对都抛错：上层会整批不写。
 */
function translate(raw, judgments, id, updatedAt) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('plan.json 不是对象');
	if (raw.id !== undefined && raw.id !== id) throw new Error(`plan.json 的 id=${raw.id} 与目录名 ${id} 不一致`);
	if (raw.delivery !== 'git' && raw.delivery !== 'shared') throw new Error(`未知 delivery：${String(raw.delivery)}`);
	if (!Array.isArray(raw.steps) || !raw.steps.length) throw new Error('旧计划没有 steps 数组');
	const createdAt = Number(raw.createdAt) || updatedAt;
	const timeFallback = Number(raw.updatedAt) || createdAt;
	const createdBy = raw.createdBy && typeof raw.createdBy === 'object' ? raw.createdBy : null;
	const rawTaskId = createdBy?.taskId;
	const ownerTaskId = typeof rawTaskId === 'string' && TASK_ID_RE.test(rawTaskId) ? rawTaskId : null;
	const notes = [];

	const usedIds = new Set();
	const steps = [];
	const byId = new Map();
	const removedIds = new Set();
	(raw.steps || []).forEach((step, index) => {
		if (!step || typeof step !== 'object' || Array.isArray(step)) throw new Error(`第 ${index + 1} 步不是对象`);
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
			step.owner === 'main' || step.owner === 'worker' || step.owner === 'system'
				? step.owner
				: kind === 'develop' || kind === 'merge'
					? 'worker'
					: 'main';
		const title = clip(String(step.title ?? kind ?? stepId), 80) || stepId;
		const item = {
			id: stepId,
			title,
			owner,
			verify: clip(String(step.verify ?? ''), 500),
			dependsOn: stringList(step.dependsOn, 10, 30),
			note: clip(String(step.note ?? ''), 1000),
			doneAt: null,
			cancelledAt: null,
		};
		// 旧软删记录（step.removed）：先记下，等结构判断处理完再定终态。
		if (step.removed && typeof step.removed === 'object') {
			item.cancelledAt = Number(step.removed.at) || timeFallback;
			item.note = appendNote(item.note, `移除理由：${clip(step.removed.reason ?? '', 500)}`);
			removedIds.add(stepId);
		}
		steps.push(item);
		byId.set(stepId, item);
	});

	const ensureStep = (stepId, reason, op) => {
		let target = byId.get(stepId);
		if (target) return target;
		// 旧结构判断点名了一个当前 steps 里没有的步：补成最小步骤，别把变更记录丢掉。
		target = {
			id: stepId,
			title: stepId,
			owner: 'worker',
			verify: '',
			dependsOn: [],
			note: op === 'add' ? `新增步骤：${clip(reason, 500)}` : `已移除：${clip(reason, 500)}`,
			doneAt: null,
			cancelledAt: op === 'drop' ? Number(timeFallback) || timeFallback : null,
		};
		steps.push(target);
		byId.set(stepId, target);
		usedIds.add(stepId);
		notes.push(`${stepId} 只出现在 structure 判断里，补成最小步骤`);
		return target;
	};

	// 按时间稳定排序，保持日志顺序（同一 at 保留原序）。
	const ordered = judgments
		.map((judgment, index) => ({ judgment, index }))
		.sort((a, b) => (Number(a.judgment.at) || 0) - (Number(b.judgment.at) || 0) || a.index - b.index);

	const lastAcceptance = new Map();
	let dropped = new Set();
	let closeJudgment = null;
	let cleanupJudgment = null;

	for (const { judgment } of ordered) {
		if (!judgment || typeof judgment !== 'object') throw new Error('judgments.jsonl 有非对象行');
		const kind = judgment.kind;
		if (kind === 'acceptance') {
			if (typeof judgment.step !== 'string' || !judgment.step) throw new Error('acceptance 判断缺少 step');
			if (!['accepted', 'rejected', 'waived'].includes(judgment.value)) {
				throw new Error(`acceptance 判断 value 不合法：${String(judgment.value)}`);
			}
			const target = ensureStep(judgment.step, '', 'add');
			const at = Number(judgment.at) || timeFallback;
			target.note = appendNote(target.note, judgmentLine(judgment.value, judgment.reason));
			lastAcceptance.set(target.id, { value: judgment.value, at });
			continue;
		}
		if (kind === 'structure') {
			if (judgment.op !== 'add' && judgment.op !== 'drop') throw new Error(`structure 判断 op 不合法：${String(judgment.op)}`);
			if (typeof judgment.step !== 'string' || !judgment.step) throw new Error('structure 判断缺少 step');
			const target = ensureStep(judgment.step, judgment.reason, judgment.op);
			const at = Number(judgment.at) || timeFallback;
			if (judgment.op === 'drop') {
				target.cancelledAt = at;
				target.note = appendNote(target.note, `[structure] drop: ${clip(judgment.reason ?? '', 500)}`);
				dropped.add(target.id);
			} else if (target.title === target.id && target.note === `新增步骤：${clip(judgment.reason ?? '', 500)}`) {
				// 没在 steps 里出现过的 add：标题/备注已在上面的最小步骤里写下。
			}
			continue;
		}
		if (kind === 'close') closeJudgment = judgment;
		else if (kind === 'cleanup') cleanupJudgment = judgment;
		else throw new Error(`不认识的判断类型：${String(kind)}`);
	}

	// 生效判断：最后一条 acceptance 决定 doneAt / cancelledAt（旧模模型末条生效）。
	for (const [stepId, decision] of lastAcceptance) {
		const target = byId.get(stepId);
		if (!target) continue;
		// 结构上已移除 / 已 drop 的步保持 cancelledAt，不被后来的 acceptance 改回 done。
		if (dropped.has(stepId) || removedIds.has(stepId)) continue;
		if (decision.value === 'accepted') {
			target.doneAt = decision.at;
			target.cancelledAt = null;
		} else if (decision.value === 'waived') {
			target.cancelledAt = decision.at;
			target.doneAt = null;
		} else {
			target.doneAt = null;
			target.cancelledAt = null;
		}
	}

	// 结构移除的步永远不算 done（新 fold 先看 doneAt）。
	for (const item of steps) {
		if (dropped.has(item.id) || removedIds.has(item.id)) item.doneAt = null;
	}

	let closed = null;
	if (closeJudgment) {
		const outcome = closeJudgment.outcome;
		if (outcome !== 'done' && outcome !== 'blocked' && outcome !== 'cancelled') {
			throw new Error(`close outcome 不合法：${String(outcome)}`);
		}
		const reason = clip(closeJudgment.reason ?? '', 1000);
		if (!reason) throw new Error('close 判断缺少 reason');
		const at = Number(closeJudgment.at) || timeFallback;
		const by = closeJudgment.by === 'user' || closeJudgment.by === 'worker' ? closeJudgment.by : 'main';
		closed = { outcome, reason, at, by };
	}

	if (cleanupJudgment) {
		const cleanup = cleanupLine(cleanupJudgment.ledger);
		const target = byId.get('cleanup') ?? steps[steps.length - 1];
		if (target) target.note = appendNote(target.note, cleanup);
		notes.push('cleanup 记录并入 cleanup 步骤的 note');
	}

	if (closeJudgment) {
		if (closeJudgment.evidence && Array.isArray(closeJudgment.evidence) && closeJudgment.evidence.length && !cleanupJudgment) {
			const target = byId.get('cleanup') ?? steps[steps.length - 1];
			if (target) target.note = appendNote(target.note, `close 依据：${stringList(closeJudgment.evidence, 20, 300).join('；')}`);
		}
	}

	// 旧字段丢弃说明（便于 dry-run 人类核对）。
	for (const field of ['parentPlanId', 'parentStepId', 'rootPlanId', 'createdBy', 'rev', 'nudgeAt', 'context', 'template']) {
		if (field in raw) notes.push(`丢字段 ${field}${field === 'createdBy' && ownerTaskId ? `（ownerTaskId=${ownerTaskId}）` : ''}`);
	}
	if (raw.createdBy?.taskId && !ownerTaskId) notes.push(`createdBy.taskId 不合法，ownerTaskId 置 null`);

	const structure = {
		id,
		goal: clip(String(raw.goal ?? ''), 4000),
		ownerTaskId,
		delivery: raw.delivery,
		steps,
		closed,
		supersedesPlanId: typeof raw.supersedesPlanId === 'string' && PLAN_ID_RE.test(raw.supersedesPlanId) ? raw.supersedesPlanId : null,
		createdAt,
		updatedAt: timeFallback,
	};
	const normalized = normalizeStructure(structure, id);
	if (!normalized) throw new Error('翻译结果仍不符合新显式清单（normalizeStructure 拒绝）');
	return { structure: normalized, notes };
}

function stamp() {
	return new Date().toISOString().replace(/[:.]/g, '-');
}

let entries = [];
try {
	entries = await readdir(plansDir, { withFileTypes: true });
} catch (error) {
	if (error?.code === 'ENOENT') {
		console.log(`没有计划目录（${plansDir}），无事可做。`);
		process.exit(0);
	}
	throw error;
}
const ids = entries
	.filter((entry) => entry.isDirectory() && PLAN_ID_RE.test(entry.name))
	.map((entry) => entry.name)
	.filter((id) => !args.plan || id === args.plan)
	.sort();

const ts = stamp();
const backupDir =
	args.backupDir !== null ? resolve(runtimeDir, args.backupDir || `.migration-backup-${ts}`) : join(runtimeDir, `.migration-backup-${ts}`);

/* ---- 第一遍：全量读 + 翻译 + 新格式校验。一个 error 都不写（备份目录也不建）。 ---- */
const plan = { changed: [], unchanged: 0, errors: [] };
for (const id of ids) {
	const dir = join(plansDir, id);
	const planPath = join(dir, 'plan.json');
	const judgmentsPath = join(dir, 'judgments.jsonl');
	let raw;
	try {
		raw = JSON.parse(await readFile(planPath, 'utf8'));
	} catch (error) {
		plan.errors.push(`${id}：plan.json 读不出来（${error.message}）`);
		continue;
	}
	if (isNewFormat(raw, id)) {
		plan.unchanged += 1;
		continue;
	}
	let judgments = [];
	try {
		let text = '';
		try {
			text = await readFile(judgmentsPath, 'utf8');
		} catch (error) {
			if (error?.code !== 'ENOENT') throw error;
		}
		judgments = text
			.split('\n')
			.map((line) => line.trim())
			.filter(Boolean)
			.map((line, index) => {
				try {
					return JSON.parse(line);
				} catch (error) {
					throw new Error(`judgments.jsonl 第 ${index + 1} 行不是 JSON（${error.message}）`);
				}
			});
	} catch (error) {
		plan.errors.push(`${id}：判断日志读不出来（${error.message}）`);
		continue;
	}
	try {
		const translated = translate(raw, judgments, id, Date.now());
		const doneAt = translated.structure.steps.filter((step) => step.doneAt).length;
		const cancelledAt = translated.structure.steps.filter((step) => step.cancelledAt).length;
		plan.changed.push({ id, planPath, judgmentsPath, translated, hasJudgments: judgments.length > 0 });
		console.log(
			`[plan] ${id}  步骤 ${translated.structure.steps.length} 个（done ${doneAt} / cancelled ${cancelledAt}） · ` +
				`close=${translated.structure.closed ? translated.structure.closed.outcome : '—'} · ` +
				`ownerTaskId=${translated.structure.ownerTaskId ?? 'null'} · 判断 ${judgments.length} 条`,
		);
		for (const note of translated.notes) console.log(`        · ${note}`);
	} catch (error) {
		plan.errors.push(`${id}：翻译失败（${error.message}）`);
	}
}

console.log(
	`\n扫描 ${ids.length} 个计划 · 需要迁移 ${plan.changed.length} · 已是新格式 ${plan.unchanged} · 错误 ${plan.errors.length}`,
);
for (const error of plan.errors) console.error(`  ✗ ${error}`);
if (plan.errors.length) {
	console.error('有旧计划翻译 / 校验失败：整批没有写盘（备份目录也没有建）。修好再跑。');
	process.exit(1);
}

if (!args.yes) {
	console.log('dry-run：没有写盘。确认无误后加 --yes 落盘（写前整批备份到 runtime/.migration-backup-<ts>/）。');
	process.exit(0);
}

/* ---- 第二遍：0 error 才走到这里——先整批备份，再逐个落盘。IO 失败立刻停手。 ---- */
let written = 0;
try {
	if (plan.changed.length) await mkdir(join(backupDir, 'plans'), { recursive: true });
	for (const item of plan.changed) {
		const targetDir = join(backupDir, 'plans', item.id);
		await mkdir(targetDir, { recursive: true });
		await copyFile(item.planPath, join(targetDir, 'plan.json'));
		try {
			await copyFile(item.judgmentsPath, join(targetDir, 'judgments.jsonl'));
		} catch (error) {
			if (error?.code !== 'ENOENT') throw error;
		}
	}
	for (const item of plan.changed) {
		const tmp = `${item.planPath}.${process.pid}.tmp`;
		await writeFile(tmp, `${JSON.stringify(item.translated.structure, null, 2)}\n`, 'utf8');
		await rename(tmp, item.planPath);
		try {
			await unlink(item.judgmentsPath);
		} catch (error) {
			if (error?.code !== 'ENOENT') throw error;
		}
		written += 1;
	}
} catch (error) {
	console.error(
		`  ✗ 写盘失败（${error.message}）：已写 ${written}/${plan.changed.length}，停手；备份目录 ${backupDir} 里的原文可以整批拷回去。`,
	);
	process.exit(1);
}
if (plan.changed.length) {
	console.log(`已写 ${written} 个计划（备份目录 ${backupDir}）。`);
} else {
	console.log('没有需要迁移的计划，没有写盘。');
}
process.exit(0);
