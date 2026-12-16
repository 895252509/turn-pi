/**
 * 岗位记忆定时压缩（P4b · `docs/plan_hub-minimal.md` §D.3）。
 *
 * 触发门槛（按卡扫描 `experience.jsonl` 的水位线后未压缩尾部）：
 *  - 未压缩条数 ≥ `minEntries`（默认 20）**或**最老一条距今 > `maxAgeHours`（默认 24h）；
 *  - 且距上次成功压缩 > `cooldownHours`（默认 6h）。
 * 触发后在目标卡上派一个 **internal** 班次（`spawnTask`，system 身份、默认不列出、不占 maxLive、
 * report 后 system 自动 accept、不写 lessons）。压缩任务只允许改 `memory/MEMORY.md`；
 * 服务端在派活前快照旧 `MEMORY.md` 与卡目录其它文件的 hash，成功才推进水位线
 * `state.json.compactedThrough`；校验失败把旧文件还原、不推进，下轮重试。
 *
 * 依赖全部注入（`MemoryCompactionDeps`）：回归脚本注入假 spawn/时钟，绝不真起会跑模型的会话。
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { AGENTS_DIR, HUB_DIR } from '../paths.ts';
import {
	EXPERIENCE_FILE,
	MEMORY_DOC_FILE,
	experienceFile,
	memoryDocFile,
	normalizeMemoryDocBody,
	readMemoryEntries,
	readMemoryState,
	restoreMemoryDoc,
	uncompactedTail,
	writeMemoryState,
	type ExperienceEntry,
} from './memory.ts';
import type { JobDefinition, JobRunContext, JobRunResult } from '../scheduler.ts';
import { clip } from './util.ts';

/** internal 班次的 parent.sessionId：system 身份（只有平台侧 spawn 能写）。 */
export const MEMORY_COMPACTION_CALLER_SESSION = 'system';
export const MEMORY_COMPACTION_TITLE_PREFIX = '记忆压缩';
export const MEMORY_COMPACTION_INTERVAL_MS = 6 * 60 * 60_000;

export const DEFAULT_COMPACT_MIN_ENTRIES = 20;
export const DEFAULT_COMPACT_MAX_AGE_HOURS = 24;
export const DEFAULT_COMPACT_COOLDOWN_HOURS = 6;

function envInt(name: string, fallback: number): number {
	const raw = Number(process.env[name]);
	return Number.isInteger(raw) && raw > 0 ? raw : fallback;
}

function envNum(name: string, fallback: number): number {
	const raw = Number(process.env[name]);
	return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/** job 字段默认值：环境变量可调（`PI_HUB_MEMORY_COMPACT*`），默认 20 条 / 24h / 6h。 */
export function defaultCompactionThresholds(): {
	minEntries: number;
	maxAgeHours: number;
	cooldownHours: number;
} {
	return {
		minEntries: envInt('PI_HUB_MEMORY_COMPACT_MIN_ENTRIES', DEFAULT_COMPACT_MIN_ENTRIES),
		maxAgeHours: envNum('PI_HUB_MEMORY_COMPACT_MAX_AGE_HOURS', DEFAULT_COMPACT_MAX_AGE_HOURS),
		cooldownHours: envNum('PI_HUB_MEMORY_COMPACT_COOLDOWN_HOURS', DEFAULT_COMPACT_COOLDOWN_HOURS),
	};
}

/* ------------------------------ 待压缩快照（服务端私有状态） ------------------------------ */

export interface CompactionPending {
	v: 1;
	agentId: string;
	taskId: string | null;
	startedAt: number;
	/** 成功时水位线要推进到的条目数（= 派活时 experience 的总条数）。 */
	targetThrough: number;
	/** 快照时卡目录里除 `memory/MEMORY.md` 以外所有文件的整体 hash。 */
	baselineHash: string;
	/** 压缩前的 MEMORY.md 原始正文；没有这个文件 = null。 */
	previousDoc: string | null;
}

function pendingDir(): string {
	return join(HUB_DIR, 'memory-compaction');
}

export function pendingCompactionFile(agentId: string): string {
	return join(pendingDir(), `${agentId}.json`);
}

export async function readPendingCompaction(agentId: string): Promise<CompactionPending | null> {
	try {
		const raw = JSON.parse(await readFile(pendingCompactionFile(agentId), 'utf8'));
		if (!raw || typeof raw !== 'object' || raw.agentId !== agentId) return null;
		return raw as CompactionPending;
	} catch {
		return null;
	}
}

async function writePendingCompaction(pending: CompactionPending): Promise<void> {
	await mkdir(pendingDir(), { recursive: true });
	const file = pendingCompactionFile(pending.agentId);
	const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	await writeFile(tmp, `${JSON.stringify(pending, null, 2)}\n`, 'utf8');
	await rename(tmp, file);
}

export async function clearPendingCompaction(agentId: string): Promise<void> {
	await unlink(pendingCompactionFile(agentId)).catch((error) => {
		if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
	});
}

/* ------------------------------ hash 校验（只允许改 memory/MEMORY.md） ------------------------------ */

/** 卡目录下所有文件（相对路径 → sha256），跳过 `memory/MEMORY.md` 本身。 */
async function hashAgentFiles(root: string, base: string, out: Record<string, string>): Promise<void> {
	let entries: import('node:fs').Dirent[];
	try {
		entries = await readdir(root, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
		throw error;
	}
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		const abs = join(root, entry.name);
		const rel = relative(base, abs).split(sep).join('/');
		if (entry.isDirectory()) {
			await hashAgentFiles(abs, base, out);
		} else if (entry.isFile()) {
			if (rel === `memory/${MEMORY_DOC_FILE}`) continue;
			const bytes = await readFile(abs);
			out[rel] = createHash('sha256').update(bytes).digest('hex');
		}
	}
}

/** 目标卡目录里“除 memory/MEMORY.md 以外”的稳定指纹；任何其它文件增删改都会变。 */
export async function agentGuardHash(agentId: string): Promise<string> {
	const root = join(AGENTS_DIR, agentId);
	const files: Record<string, string> = {};
	await hashAgentFiles(root, root, files);
	return createHash('sha256').update(JSON.stringify(files)).digest('hex');
}

/* ------------------------------ 扫描与门槛 ------------------------------ */

export interface CompactionCandidate {
	agent: string;
	entries: ExperienceEntry[];
	uncompacted: ExperienceEntry[];
	oldestAt: number | null;
}

export interface MemoryCompactionDeps {
	now?: () => number;
	/** 候选卡列表（默认扫 AGENTS_DIR 下带 memory/experience.jsonl 的目录）。 */
	listAgents?: () => Promise<string[]>;
	/** 这张卡现在适合起压缩吗（实际接线里过滤 inactive / 非岗位）；默认 true。 */
	agentEligible?: (agentId: string) => Promise<boolean>;
	/** 这张卡此刻是不是已有 active 的 internal 压缩任务（防重复）。 */
	isBusy?: (agentId: string) => Promise<boolean>;
	/** 起 internal 任务；返回 taskId。测试注入假实现 —— 绝不真跑模型。 */
	spawnCompaction: (agentId: string, goal: string) => Promise<{ taskId: string }>;
	log?(message: string): void;
}

export interface MemoryCompactionScanOptions {
	minEntries: number;
	maxAgeHours: number;
	cooldownHours: number;
	dryRun?: boolean;
}

export interface MemoryCompactionScanResult {
	action: 'spawned' | 'would-spawn' | 'skipped';
	agent?: string;
	taskId?: string;
	reason?: string;
	details: { agent: string; reason: string }[];
}

/** 默认候选：`AGENTS_DIR/<id>/memory/experience.jsonl` 存在即可（点目录跳过）。 */
export async function listCompactionAgents(): Promise<string[]> {
	let names: string[];
	try {
		names = await readdir(AGENTS_DIR);
	} catch {
		return [];
	}
	const out: string[] = [];
	for (const name of names) {
		if (name.startsWith('.')) continue;
		try {
			const info = await (await import('node:fs/promises')).stat(join(AGENTS_DIR, name, 'memory', EXPERIENCE_FILE));
			if (info.isFile()) out.push(name);
		} catch {
			/* 没有经验账本：跳过 */
		}
	}
	return out.sort();
}

/** 单卡门槛判定（纯函数，易测）：条数 ≥ minEntries 或最老一条距今 > maxAgeHours。 */
export function compactionDue(
	uncompacted: readonly ExperienceEntry[],
	now: number,
	options: { minEntries: number; maxAgeHours: number },
): { pass: boolean; reason: string; oldestAt: number | null } {
	if (!uncompacted.length) return { pass: false, reason: '没有未压缩经验', oldestAt: null };
	const aged = uncompacted.map((entry) => Number(entry.at)).filter((at) => Number.isFinite(at) && at > 0);
	const oldestAt = aged.length ? Math.min(...aged) : null;
	const maxAgeMs = Math.max(0, options.maxAgeHours) * 3_600_000;
	const count = uncompacted.length;
	const minEntries = Math.max(1, Math.floor(options.minEntries));
	if (count >= minEntries) {
		return { pass: true, reason: `${count} 条 ≥ 条数门槛 ${minEntries}`, oldestAt };
	}
	if (oldestAt !== null && now - oldestAt > maxAgeMs) {
		const hours = Math.floor((now - oldestAt) / 3_600_000);
		return { pass: true, reason: `最老一条已 ${hours}h，超过年龄门槛 ${options.maxAgeHours}h`, oldestAt };
	}
	const ageText = oldestAt === null ? '未知' : `${Math.floor((now - oldestAt) / 3_600_000)}h`;
	return {
		pass: false,
		reason: `只有 ${count} 条（< ${minEntries}）且最老 ${ageText}（≤ ${options.maxAgeHours}h）`,
		oldestAt,
	};
}

/** 压缩任务的任务书：只允许改 MEMORY.md；自己读账本尾部并按门槛写 ≤4096 字符。 */
export function buildCompactionGoal(
	agentId: string,
	options: { fromIndex: number; toIndex: number; targetThrough: number; count: number; oldestAt: number | null },
): string {
	const levelLine = options.oldestAt
		? `这次要压缩 ${options.count} 条未压缩经验（第 ${options.fromIndex + 1}–${options.toIndex} 条，最老一条 ${new Date(options.oldestAt).toISOString().slice(0, 10)}）。`
		: `这次要压缩 ${options.count} 条未压缩经验（第 ${options.fromIndex + 1}–${options.toIndex} 条）。`;
	return [
		`【${MEMORY_COMPACTION_TITLE_PREFIX}】给岗位 ${agentId} 压缩工作记忆：把未压缩的任务经验合进你的 MEMORY.md。`,
		'',
		`输入（只读）：`,
		`- 现有 MEMORY.md：${memoryDocFile(agentId)}（不存在 = 还没有）`,
		`- 经验账本：${experienceFile(agentId)}（只读；只看第 ${options.fromIndex + 1}–${options.toIndex} 条，共 ${options.count} 条未压缩）`,
		levelLine,
		'',
		'纪律：',
		`① 只允许修改一个文件：${memoryDocFile(agentId)}。卡目录里其它任何文件（experience.jsonl / state.json / CARD.md / 其它文件）必须保持逐字节不变——服务端会做 hash 校验，改了任何一个就判失败并还原旧 MEMORY.md。`,
		`② 重写 MEMORY.md 为可复用的方法论（做法 / 坑 / 工具组合 / 偏好），不要写流水账；不能为空，最多 4096 字符（超了会被拒绝），不能包含密钥/令牌。`,
		`③ 读账本第 ${options.fromIndex + 1}–${options.toIndex} 条，把它们值得留下的经验压进 MEMORY.md；已有的有效内容保留或改写，过时条目删掉。`,
		'④ 不要修改其它岗位的记忆，不要写新的经验账本条目（不要写 lessons）；做完照常调用 hub_report 交卷。',
	].join('\n');
}

/**
 * 一跳扫描：按「最老一条的时间」升序（FIFO）挑第一张过门槛、未在冷却期、卡空闲且没有待压缩
 * 快照的卡，起一个 internal 压缩任务就返回（一次只起一张卡，避免一跳烧多个班次）。
 */
export async function runMemoryCompactionScan(
	deps: MemoryCompactionDeps,
	options: Partial<MemoryCompactionScanOptions> = {},
): Promise<MemoryCompactionScanResult> {
	const defaults = defaultCompactionThresholds();
	const thresholds = {
		minEntries: options.minEntries ?? defaults.minEntries,
		maxAgeHours: options.maxAgeHours ?? defaults.maxAgeHours,
		cooldownHours: options.cooldownHours ?? defaults.cooldownHours,
	};
	const now = (deps.now ?? Date.now)();
	const log = deps.log ?? (() => undefined);
	const details: { agent: string; reason: string }[] = [];
	const agents = await (deps.listAgents ?? listCompactionAgents)();
	const candidates: { agent: string; entries: ExperienceEntry[]; uncompacted: ExperienceEntry[]; oldestAt: number | null; reason: string }[] = [];

	for (const agent of agents) {
		if (deps.agentEligible && !(await deps.agentEligible(agent).catch(() => false))) {
			details.push({ agent, reason: '不是可压缩的岗位（inactive / 非岗位）' });
			continue;
		}
		const [entries, state] = await Promise.all([readMemoryEntries(agent), readMemoryState(agent)]);
		const uncompacted = uncompactedTail(entries, state.compactedThrough);
		if (!uncompacted.length) {
			details.push({ agent, reason: '没有未压缩经验' });
			continue;
		}
		const cooldownMs = Math.max(0, thresholds.cooldownHours) * 3_600_000;
		if (state.lastCompactedAt != null && now - state.lastCompactedAt <= cooldownMs) {
			const hours = Math.floor((now - state.lastCompactedAt) / 3_600_000);
			details.push({ agent, reason: `距上次压缩才 ${hours}h（≤ ${thresholds.cooldownHours}h 冷却期）` });
			continue;
		}
		const due = compactionDue(uncompacted, now, { minEntries: thresholds.minEntries, maxAgeHours: thresholds.maxAgeHours });
		if (!due.pass) {
			details.push({ agent, reason: due.reason });
			continue;
		}
		if (await readPendingCompaction(agent)) {
			details.push({ agent, reason: '已有待校验的压缩快照（上一单未收尾）' });
			continue;
		}
		if (deps.isBusy && (await deps.isBusy(agent).catch(() => true))) {
			details.push({ agent, reason: '这张卡已有 active 的压缩任务' });
			continue;
		}
		candidates.push({ agent, entries, uncompacted, oldestAt: due.oldestAt, reason: due.reason });
	}

	// FIFO：最老一条更老的先压；没有时间戳的放最后。
	candidates.sort((a, b) => (a.oldestAt ?? Number.POSITIVE_INFINITY) - (b.oldestAt ?? Number.POSITIVE_INFINITY));
	for (const card of candidates) {
		if (options.dryRun) {
			return {
				action: 'would-spawn',
				agent: card.agent,
				reason: `干跑：将起记忆压缩（${card.reason}）`,
				details,
			};
		}
		const previousDoc = await readRawMemoryDoc(card.agent);
		const baselineHash = await agentGuardHash(card.agent);
		const pending: CompactionPending = {
			v: 1,
			agentId: card.agent,
			taskId: null,
			startedAt: now,
			targetThrough: card.entries.length,
			baselineHash,
			previousDoc,
		};
		await writePendingCompaction(pending);
		const fromIndex = card.entries.length - card.uncompacted.length;
		const goal = buildCompactionGoal(card.agent, {
			fromIndex,
			toIndex: card.entries.length - 1,
			targetThrough: card.entries.length,
			count: card.uncompacted.length,
			oldestAt: card.oldestAt,
		});
		let spawned: { taskId: string };
		try {
			spawned = await deps.spawnCompaction(card.agent, goal);
		} catch (error) {
			await clearPendingCompaction(card.agent).catch(() => undefined);
			const message = error instanceof Error ? error.message : String(error);
			details.push({ agent: card.agent, reason: `起 internal 班次失败：${message}` });
			log(`${card.agent}：起压缩任务失败：${message}`);
			continue;
		}
		await writePendingCompaction({ ...pending, taskId: spawned.taskId });
		log(`${card.agent}：起了记忆压缩任务 ${spawned.taskId}（${card.reason}）`);
		return {
			action: 'spawned',
			agent: card.agent,
			taskId: spawned.taskId,
			reason: `起了记忆压缩任务 ${spawned.taskId}（${card.reason}）`,
			details,
		};
	}

	return {
		action: 'skipped',
		reason: details.length ? details.map((item) => `${item.agent}：${item.reason}`).join('；') : '没有待压缩的卡',
		details,
	};
}

async function readRawMemoryDoc(agentId: string): Promise<string | null> {
	try {
		return await readFile(memoryDocFile(agentId), 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
		throw error;
	}
}

/* ------------------------------ 校验 / 水位线 / 失败还原 ------------------------------ */

export interface CompactionFinalizeResult {
	ok: boolean;
	agentId: string;
	reason?: string;
	compactedThrough?: number;
}

/**
 * 收尾校验（单写者）：成功 → 推进 `compactedThrough` 与 `lastCompactedAt`；
 * 失败 → 还原旧 MEMORY.md、不推进、清掉待校验快照（下轮重试）。
 * `success=false` 表示 worker 自己报告失败 / 被中断：同样还原旧文件。
 */
export async function finalizeMemoryCompaction(
	task: { id: string; agent: string },
	options: { now?: number; success?: boolean } = {},
): Promise<CompactionFinalizeResult> {
	const now = options.now ?? Date.now();
	const agentId = task.agent;
	const pending = await readPendingCompaction(agentId);
	if (!pending) return { ok: false, agentId, reason: '没有待校验的压缩快照' };
	if (pending.taskId && pending.taskId !== task.id) {
		return { ok: false, agentId, reason: `压缩快照属于任务 ${pending.taskId}，不是 ${task.id}` };
	}
	const restore = async (reason: string): Promise<CompactionFinalizeResult> => {
		await restoreMemoryDoc(agentId, pending.previousDoc === null ? null : Buffer.from(pending.previousDoc, 'utf8')).catch(() => undefined);
		await clearPendingCompaction(agentId).catch(() => undefined);
		return { ok: false, agentId, reason };
	};
	if (options.success === false) return restore('压缩任务未成功交卷');
	const currentHash = await agentGuardHash(agentId);
	if (currentHash !== pending.baselineHash) {
		return restore('压缩任务改动了 memory/MEMORY.md 以外的文件（hash 校验失败）');
	}
	const raw = await readRawMemoryDoc(agentId);
	if (raw === null) return restore('压缩任务没有写出 memory/MEMORY.md');
	try {
		normalizeMemoryDocBody(raw);
	} catch (error) {
		return restore(`MEMORY.md 校验失败：${error instanceof Error ? error.message : String(error)}`);
	}
	const state = await readMemoryState(agentId);
	const compactedThrough = Math.max(state.compactedThrough, pending.targetThrough);
	await writeMemoryState(agentId, { compactedThrough, lastCompactedAt: now });
	await clearPendingCompaction(agentId);
	return { ok: true, agentId, compactedThrough };
}

/** 内部任务在非 done 终态（失败 / 取消 / 起不来）时还原旧文件并清掉快照。 */
export async function abortMemoryCompaction(
	task: { id: string; agent: string },
	reason = '压缩任务未完成',
): Promise<boolean> {
	const pending = await readPendingCompaction(task.agent);
	if (!pending) return false;
	if (pending.taskId && pending.taskId !== task.id) return false;
	await restoreMemoryDoc(task.agent, pending.previousDoc === null ? null : Buffer.from(pending.previousDoc, 'utf8')).catch(() => undefined);
	await clearPendingCompaction(task.agent).catch(() => undefined);
	process.stderr.write(`[hub] 记忆压缩 ${task.id}（${task.agent}）已还原旧 MEMORY.md：${reason}\n`);
	return true;
}

/* ------------------------------ scheduler job ------------------------------ */

export function createMemoryCompactionJob(deps: MemoryCompactionDeps): JobDefinition {
	const thresholds = defaultCompactionThresholds();
	return {
		id: 'memory-compaction',
		name: '记忆压缩',
		description:
			'按卡扫描 experience.jsonl：未压缩 ≥N 条或最老 >24h、且距上次 >6h 时，在目标卡上派一个 internal 班次重写 MEMORY.md（只允许改 memory/MEMORY.md，成功才推进水位线）。默认开启。',
		defaultEnabled: process.env.PI_HUB_MEMORY_COMPACT !== '0',
		defaultDryRun: false,
		defaultIntervalMs: envInt('PI_HUB_MEMORY_COMPACT_INTERVAL_MS', MEMORY_COMPACTION_INTERVAL_MS),
		fields: [
			{
				key: 'minEntries',
				label: '未压缩条数门槛（条）',
				type: 'number',
				default: thresholds.minEntries,
				min: 1,
				max: 200,
				step: 1,
				unit: '条',
				hint: '水位线之后的未压缩经验达到这个条数就触发压缩。',
			},
			{
				key: 'maxAgeHours',
				label: '最老一条的年龄门槛（小时）',
				type: 'number',
				default: thresholds.maxAgeHours,
				min: 1,
				max: 24 * 30,
				step: 1,
				unit: '小时',
				hint: '最老一条未压缩经验距今超过这个年龄就触发（哪怕条数不够）。',
			},
			{
				key: 'cooldownHours',
				label: '距上次压缩冷却（小时）',
				type: 'number',
				default: thresholds.cooldownHours,
				min: 1,
				max: 24 * 30,
				step: 1,
				unit: '小时',
				hint: '上次成功压缩后至少隔这么久才会再压一次。',
			},
		],
		run: (ctx) => runMemoryCompactionJob(deps, ctx),
	};
}

async function runMemoryCompactionJob(deps: MemoryCompactionDeps, ctx: JobRunContext): Promise<JobRunResult> {
	const thresholds = defaultCompactionThresholds();
	const result = await runMemoryCompactionScan(deps, {
		minEntries: Number(ctx.config.minEntries ?? thresholds.minEntries),
		maxAgeHours: Number(ctx.config.maxAgeHours ?? thresholds.maxAgeHours),
		cooldownHours: Number(ctx.config.cooldownHours ?? thresholds.cooldownHours),
		dryRun: ctx.dryRun,
	});
	return { summary: `${result.action}：${clip(result.reason ?? '', 300)}`, detail: result };
}
