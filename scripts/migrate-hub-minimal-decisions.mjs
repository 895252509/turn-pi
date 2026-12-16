#!/usr/bin/env node
/**
 * P2/P3 最小核心迁移：旧决策文件形状归一 + 旧 pending 自动 clear。
 *
 *   node scripts/migrate-hub-minimal-decisions.mjs                    # dry-run（默认）
 *   node scripts/migrate-hub-minimal-decisions.mjs --dry-run          # 显式 dry-run（= 默认）
 *   node scripts/migrate-hub-minimal-decisions.mjs --yes              # 真落盘（写前整批备份）
 *   node scripts/migrate-hub-minimal-decisions.mjs --runtime <dir>
 *   node scripts/migrate-hub-minimal-decisions.mjs --backup[=<dir>]
 *
 * 迁移内容（docs/plan_hub-minimal.md §E）：
 *  - 旧形状归一：只留当前 `DecisionRequest` 字段，删 `expiresAt` / `defer` / 顶层 `optionIds` / `retract`；
 *    `to` 只留 `parent|user`；状态收敛到 `pending|answered|cleared`（deferred/expired/stale → cleared）；
 *    旧 cleared.cause（expired / requester-retracted）归到 `stale`；
 *  - 三条历史 pending 决策（§E 点名）自动 clear 并写入结构化 cleared 原因：
 *      req-mxid1vqu-d7e1 / req-mxhejh6g-f021 / req-mxiks5jl-ff16。
 *
 * 纪律：默认 dry-run；`--yes` 才写；两遍式（全量校验失败整批不写、不建备份）；
 * 写前备份到 runtime/.migration-backup-<ts>/hub/decisions/<id>.json；幂等二次 0 变更。
 */
import { copyFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseArgs(argv) {
	const args = { yes: false, backupDir: null, runtime: null, help: false };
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
		'用法：node scripts/migrate-hub-minimal-decisions.mjs [--dry-run|--yes] [--backup[=<dir>]] [--runtime <PI_RUNTIME_DIR>]',
	);
	process.exit(0);
}

const runtimeDir = resolve(args.runtime ?? process.env.PI_RUNTIME_DIR ?? join(root, 'runtime'));
const hubDir = args.runtime
	? join(runtimeDir, 'hub')
	: process.env.PI_HUB_DIR
		? resolve(process.env.PI_HUB_DIR)
		: join(runtimeDir, 'hub');
const decisionsDir = args.runtime
	? join(hubDir, 'decisions')
	: process.env.PI_HUB_DECISIONS_DIR
		? resolve(process.env.PI_HUB_DECISIONS_DIR)
		: join(hubDir, 'decisions');
const ts = new Date().toISOString().replace(/[:.]/g, '-');
const backupDir =
	args.backupDir !== null ? resolve(runtimeDir, args.backupDir || `.migration-backup-${ts}`) : join(runtimeDir, `.migration-backup-${ts}`);

const REQUEST_ID_RE = /^req-[a-z0-9-]{4,40}$/;
const AUTO_CLEAR_IDS = new Set(['req-mxid1vqu-d7e1', 'req-mxhejh6g-f021', 'req-mxiks5jl-ff16']);
const LEGACY_STATUSES = ['pending', 'answered', 'deferred', 'expired', 'stale', 'cleared'];
const LEGACY_TOP_FIELDS = ['expiresAt', 'defer', 'optionIds', 'retract'];

function clip(value, max) {
	const text = String(value ?? '').trim();
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function finitePositive(value) {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? n : null;
}

function normalizeClear(raw, fallbackAt, fallbackReason) {
	if (!raw || typeof raw !== 'object') return null;
	const causes = ['task-ended', 'session-gone', 'stale'];
	const cause = causes.includes(raw.cause) ? raw.cause : 'stale';
	const by = raw.by && typeof raw.by === 'object' ? raw.by : {};
	const kinds = ['user', 'agent', 'script', 'system'];
	return {
		at: finitePositive(raw.at) ?? fallbackAt,
		cause,
		reason: clip(raw.reason ?? fallbackReason ?? '', 500),
		by: {
			kind: kinds.includes(by.kind) ? by.kind : 'script',
			sessionId: typeof by.sessionId === 'string' ? by.sessionId : '',
		},
	};
}

function normalizeDecision(raw, id) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('不是对象');
	if (typeof raw.id !== 'string' || !REQUEST_ID_RE.test(raw.id)) throw new Error(`id 不合法：${String(raw.id)}`);
	if (raw.id !== id) throw new Error(`id=${raw.id} 与文件名 ${id} 不一致`);
	if (!raw.from || typeof raw.from !== 'object' || typeof raw.from.sessionId !== 'string') {
		throw new Error('缺少 from.sessionId');
	}
	if (!LEGACY_STATUSES.includes(raw.status)) throw new Error(`未知 status：${String(raw.status)}`);

	const removed = LEGACY_TOP_FIELDS.filter((field) => field in raw);
	const baseAt = finitePositive(raw.updatedAt) ?? finitePositive(raw.createdAt) ?? 1;
	const createdAt = finitePositive(raw.createdAt) ?? baseAt;
	const updatedAt = finitePositive(raw.updatedAt) ?? createdAt;
	const statusIn = raw.status === 'pending' || raw.status === 'answered' || raw.status === 'cleared' ? raw.status : 'cleared';

	let status = statusIn;
	let cleared = null;
	if (statusIn === 'cleared') {
		const legacyReason =
			raw.status === 'deferred'
				? '旧状态 deferred 收敛为 cleared（迁移）'
				: raw.status === 'expired'
					? '旧状态 expired 收敛为 cleared（迁移）'
					: raw.status === 'stale'
						? '旧状态 stale 收敛为 cleared（迁移）'
						: '旧决策清除记录归一（迁移）';
		cleared = normalizeClear(raw.cleared, updatedAt, legacyReason);
	} else if (statusIn === 'pending' && AUTO_CLEAR_IDS.has(id)) {
		status = 'cleared';
		cleared = {
			at: updatedAt,
			cause: 'stale',
			reason: '旧 pending 决策由 P3 迁移自动 clear（docs/plan_hub-minimal.md §E）',
			by: { kind: 'script', sessionId: 'script:migrate-hub-minimal-decisions' },
		};
	}

	const from = raw.from;
	const to = raw.to === 'user' ? 'user' : 'parent';
	const options = Array.isArray(raw.options)
		? raw.options
				.filter((option) => option && typeof option === 'object' && typeof option.id === 'string' && typeof option.label === 'string')
				.map((option) => ({
					id: option.id,
					label: option.label,
					...(option.hint ? { hint: String(option.hint) } : {}),
				}))
		: [];
	let path = Array.isArray(raw.path)
		? raw.path
				.filter((step) => step && typeof step === 'object' && typeof step.sessionId === 'string')
				.map((step) => ({
					sessionId: step.sessionId,
					...(step.agent ? { agent: String(step.agent) } : {}),
					at: Number(step.at) || 0,
					...(step.note ? { note: String(step.note) } : {}),
				}))
		: [];
	if (cleared && !raw.cleared) {
		path = [
			...path,
			{
				sessionId: cleared.by.sessionId || 'script:migrate-hub-minimal-decisions',
				at: cleared.at,
				note: `清除（不回答）：${cleared.reason}`,
			},
		];
	}

	const out = {
		v: 1,
		id,
		batchId: typeof raw.batchId === 'string' ? raw.batchId : `batch-${id}`,
		from: {
			sessionId: from.sessionId,
			taskId: typeof from.taskId === 'string' ? from.taskId : null,
			agent: typeof from.agent === 'string' ? from.agent : null,
			depth: Number.isFinite(Number(from.depth)) ? Number(from.depth) : 1,
		},
		to,
		toSessionId: typeof raw.toSessionId === 'string' ? raw.toSessionId : null,
		question: String(raw.question ?? ''),
		...(raw.details ? { details: String(raw.details) } : {}),
		options,
		multi: raw.multi === true,
		...(raw.defaultOptionId ? { defaultOptionId: String(raw.defaultOptionId) } : {}),
		status,
	};
	if (raw.answer && typeof raw.answer === 'object') {
		out.answer = {
			optionIds: Array.isArray(raw.answer.optionIds) ? raw.answer.optionIds.map(String) : [],
			...(raw.answer.text ? { text: String(raw.answer.text) } : {}),
			...(raw.answer.textBy ? { textBy: String(raw.answer.textBy) } : {}),
		};
	}
	if (raw.answeredBy && typeof raw.answeredBy === 'object') {
		out.answeredBy = {
			kind: raw.answeredBy.kind === 'user' || raw.answeredBy.kind === 'auto' ? raw.answeredBy.kind : 'agent',
			...(raw.answeredBy.sessionId ? { sessionId: String(raw.answeredBy.sessionId) } : {}),
			at: Number(raw.answeredBy.at) || 0,
		};
	}
	out.path = path;
	if (Array.isArray(raw.evidence)) {
		const kinds = ['file', 'cmd', 'url', 'session'];
		out.evidence = raw.evidence
			.filter((item) => item && typeof item === 'object' && kinds.includes(item.kind) && typeof item.ref === 'string')
			.map((item) => ({
				kind: item.kind,
				ref: item.ref,
				...(item.note ? { note: String(item.note) } : {}),
			}));
	}
	out.createdAt = createdAt;
	out.updatedAt = updatedAt;
	if (finitePositive(raw.nudgedAt)) out.nudgedAt = Number(raw.nudgedAt);
	if (cleared) out.cleared = cleared;
	return { decision: out, removed, statusIn, statusOut: status };
}

/** 语义比较：对象键顺序不算变化，多余字段算。 */
function canonical(value) {
	if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
	if (value && typeof value === 'object') {
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
			.join(',')}}`;
	}
	return JSON.stringify(value ?? null);
}

let names = [];
try {
	names = (await readdir(decisionsDir)).filter((name) => name.endsWith('.json')).sort();
} catch (error) {
	if (error?.code === 'ENOENT') {
		console.log(`没有决策目录（${decisionsDir}），无事可做。`);
		process.exit(0);
	}
	throw error;
}

const plan = { changed: [], unchanged: 0, errors: [] };
for (const name of names) {
	const id = name.slice(0, -'.json'.length);
	const path = join(decisionsDir, name);
	let raw;
	let text;
	try {
		text = await readFile(path, 'utf8');
		raw = JSON.parse(text);
	} catch (error) {
		plan.errors.push(`${id}：读不出来（${error.message}）`);
		continue;
	}
	try {
		const normalized = normalizeDecision(raw, id);
		if (canonical(normalized.decision) === canonical(raw)) {
			plan.unchanged += 1;
			continue;
		}
		plan.changed.push({ id, path, normalized });
		const statusText =
			normalized.statusIn !== normalized.statusOut
				? `${normalized.statusIn} → ${normalized.statusOut}`
				: normalized.statusOut;
		console.log(
			`[decision] ${id}  ${statusText}` +
				(normalized.removed.length ? ` · 删字段 ${normalized.removed.join('、')}` : '') +
				(normalized.decision.cleared && !raw.cleared ? ` · 写 cleared：${normalized.decision.cleared.reason}` : '') +
				(normalized.statusIn !== normalized.statusOut && raw.cleared ? ' · 旧 cleared 归一' : ''),
		);
	} catch (error) {
		plan.errors.push(`${id}：形状不合法（${error.message}）`);
	}
}

console.log(
	`\n扫描 ${names.length} 条决策 · 需要迁移 ${plan.changed.length} · 已是新形状 ${plan.unchanged} · 错误 ${plan.errors.length}`,
);
for (const error of plan.errors) console.error(`  ✗ ${error}`);
if (plan.errors.length) {
	console.error('有决策文件校验失败：整批没有写盘（备份目录也没有建）。修好再跑。');
	process.exit(1);
}

if (!args.yes) {
	console.log('dry-run：没有写盘。确认无误后加 --yes 落盘（写前整批备份到 runtime/.migration-backup-<ts>/）。');
	process.exit(0);
}

if (!plan.changed.length) {
	console.log('没有需要迁移的决策，没有写盘。');
	process.exit(0);
}

let written = 0;
try {
	await mkdir(backupDir, { recursive: true });
	for (const item of plan.changed) {
		const rel = relative(runtimeDir, item.path);
		const to = join(backupDir, rel);
		await mkdir(dirname(to), { recursive: true });
		await copyFile(item.path, to);
	}
	for (const item of plan.changed) {
		const tmp = `${item.path}.${process.pid}.tmp`;
		await writeFile(tmp, `${JSON.stringify(item.normalized.decision, null, 2)}\n`, 'utf8');
		await rename(tmp, item.path);
		written += 1;
	}
} catch (error) {
	console.error(`  ✗ 写盘失败（${error.message}）：已写 ${written}/${plan.changed.length}，停手；备份目录 ${backupDir} 里的原文可以整批拷回去。`);
	process.exit(1);
}
console.log(`已写 ${written} 条决策（备份目录 ${backupDir}）。`);
process.exit(0);
