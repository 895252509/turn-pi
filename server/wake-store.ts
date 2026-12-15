/**
 * 预约唤醒的记录层：`runtime/wakes/<sessionId>.json`。
 *
 * 为什么必须落盘：这个工具存在的前提就是「进程马上要被重启」——内存里的 setTimeout
 * 会和调用它的那个进程一起死。落盘之后，新进程开机只要把记录读回来。
 *
 * 为什么磁盘之外还有一份内存索引：写记录的是工具（`custom-tools.ts`），读记录的是
 * 调度器（`engine/wakeme.ts`），两者在同一个进程里但互不相识。索引只在这里维护，
 * 两边都走这里，就不会出现「刚预约的那条调度器看不见」这种只在重启后才暴露的 bug。
 *
 * 不是队列：一个会话一条，再预约就覆盖——模型改三个文件不该醒三次。
 * 也不认多实例：同一 runtime 起两个进程时后写的赢，文档里写明（`docs/known-issues.md「技能库 / 联网搜索 / 预约唤醒 / 健康检查 / 发布与重构」`）。
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
// `hub/util.ts` 只有词法工具（id 正则 + clip），不拉状态机；engine 侧的 runtime 图可以放心用它。
import { SAFE_SESSION_ID, clip } from './hub/util.ts';
import { WAKES_DIR } from './paths.ts';
import { SECRET_RE } from './secrets.ts';

export interface WakeRecord {
	v: 1;
	id: string;
	/** 文件名就是它；也是投递时的目标会话。 */
	sessionId: string;
	/** 重启后按它 reopen 会话（没有就退回 `web-<id8>` + general）。 */
	agent?: string;
	domain?: string;
	/** 到点后注入本会话的提示词。 */
	prompt: string;
	createdAt: number;
	/** epoch ms；早于它的 sweep 会投递。 */
	dueAt: number;
	/** 预约时所在进程。投递时和当前进程比对，判断「到底重启了没有」。 */
	bootId: string;
	attempts: number;
	lastError?: string;
}

export const WAKE_LIMITS = {
	/** 延迟下限：比服务重启本身还短没有意义，也挡住「立刻醒我」这种误用。 */
	minDelayMs: 10_000,
	maxDelayMs: 3_600_000,
	maxPromptChars: 2_000,
	/** 投递失败（open 会话 / prompt 抛错）后的重试间隔与次数。 */
	retryDelayMs: 30_000,
	maxAttempts: 5,
	/** 过期太久还没送出去的记录直接丢：半夜叫醒比这条便条丢了更糟。 */
	staleMs: 24 * 60 * 60_000,
} as const;

/** 进程身份：每次启动都不同，用来回答「这条便条跨过重启了吗」。 */
const BOOT_ID = `b-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;

export function currentBootId(): string {
	return BOOT_ID;
}

function wakeError(code: string, message: string): Error & { code: string } {
	return Object.assign(new Error(message), { code });
}

function wakeFile(sessionId: string): string | undefined {
	if (!SAFE_SESSION_ID.test(sessionId)) return undefined;
	return join(WAKES_DIR, `${sessionId}.json`);
}

function firingFile(sessionId: string): string | undefined {
	if (!SAFE_SESSION_ID.test(sessionId)) return undefined;
	return join(WAKES_DIR, `${sessionId}.firing`);
}

/** 磁盘是真相，这里是它的索引（`sessionId → record`）。 */
const index = new Map<string, WakeRecord>();

/** 开机时清掉的残骸计数（日志用）：认领中 / 写了一半的文件。 */
let cleanedArtifacts = 0;

function normalizeRecord(raw: any): WakeRecord | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : '';
	if (!SAFE_SESSION_ID.test(sessionId)) return undefined;
	if (typeof raw.prompt !== 'string' || !raw.prompt.trim()) return undefined;
	if (!Number.isFinite(raw.dueAt)) return undefined;
	const record: WakeRecord = {
		v: 1,
		id: typeof raw.id === 'string' && raw.id ? raw.id : `wake-${sessionId}`,
		sessionId,
		prompt: clip(raw.prompt, WAKE_LIMITS.maxPromptChars),
		createdAt: Number.isFinite(raw.createdAt) ? Number(raw.createdAt) : Number(raw.dueAt),
		dueAt: Number(raw.dueAt),
		bootId: typeof raw.bootId === 'string' && raw.bootId ? raw.bootId : 'unknown',
		attempts: Number.isFinite(raw.attempts) ? Math.max(0, Math.trunc(Number(raw.attempts))) : 0,
	};
	if (typeof raw.agent === 'string' && raw.agent.trim()) record.agent = raw.agent.trim();
	if (typeof raw.domain === 'string' && raw.domain.trim()) record.domain = raw.domain.trim();
	if (typeof raw.lastError === 'string' && raw.lastError) record.lastError = clip(raw.lastError, 300);
	return record;
}

async function readRecordFile(file: string, now: number): Promise<WakeRecord | undefined> {
	let raw: string;
	try {
		raw = await readFile(file, 'utf8');
	} catch {
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		parsed = undefined;
	}
	const record = normalizeRecord(parsed);
	// 坏记录 / 过期记录当场清掉：否则每 5 秒重试一次，日志会被它刷满。
	if (!record || record.attempts >= WAKE_LIMITS.maxAttempts || record.dueAt + WAKE_LIMITS.staleMs < now) {
		await unlink(file).catch(() => undefined);
		return undefined;
	}
	return record;
}

/** 原子写：`.tmp` + rename，避免读到写了一半的 JSON。 */
async function writeRecord(record: WakeRecord): Promise<void> {
	const file = wakeFile(record.sessionId);
	if (!file) throw wakeError('E_SESSION', `会话 id 不合法，不能写唤醒记录：${record.sessionId}`);
	await mkdir(WAKES_DIR, { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	await writeFile(tmp, `${JSON.stringify(record)}\n`, 'utf8');
	await rename(tmp, file);
}

/** 开机（或检查脚本）用：把磁盘上的记录读回索引，返回还剩多少条。 */
export async function initWakeStore(now = Date.now()): Promise<number> {
	index.clear();
	cleanedArtifacts = 0;
	let names: string[] = [];
	try {
		names = await readdir(WAKES_DIR);
	} catch {
		return 0;
	}
	for (const name of names) {
		// 认领之后进程就退了：无法判断便条送没送到。丢掉并留一行日志——
		// 重复唤醒会把「改完继续」变成「再改一次」，比丢一条贵。
		// （所以投递是 at-most-once：宁可少叫一次，也不要叫两次。）
		if (name.endsWith('.firing') || name.endsWith('.tmp')) {
			await unlink(join(WAKES_DIR, name)).catch(() => undefined);
			cleanedArtifacts += 1;
			continue;
		}
		// 只认 `.json`：上面两类是投递中间态，不是待投递记录。
		if (!name.endsWith('.json')) continue;
		const record = await readRecordFile(join(WAKES_DIR, name), now);
		if (record) index.set(record.sessionId, record);
	}
	if (cleanedArtifacts) {
		process.stderr.write(`[wake] 清理 ${cleanedArtifacts} 个残骸文件（认领后进程退出 / 写了一半）\n`);
	}
	return index.size;
}

export function getWake(sessionId: string): WakeRecord | undefined {
	return index.get(sessionId);
}

/** 到点的记录（按到期时间排）。调用方决定投递顺序。 */
export function dueWakes(now = Date.now()): WakeRecord[] {
	return [...index.values()].filter((record) => record.dueAt <= now).sort((a, b) => a.dueAt - b.dueAt);
}

export interface ScheduleWakeInput {
	sessionId: string;
	agent?: string;
	domain?: string;
	delaySeconds: number;
	prompt: string;
}

export interface ScheduleWakeResult {
	record: WakeRecord;
	/** 覆盖了同一会话上一条预约。 */
	replaced: boolean;
}

/**
 * 预约一条唤醒（工具执行时调用）。延迟 clamp 到 `[10s, 1h]`：
 * 比重启短是误用，比 1 小时长就该用别的手段而不是一个便条。
 */
export async function scheduleWake(
	input: ScheduleWakeInput,
	now = Date.now(),
): Promise<ScheduleWakeResult> {
	const sessionId = String(input.sessionId ?? '').trim();
	if (!SAFE_SESSION_ID.test(sessionId)) throw wakeError('E_SESSION', `会话 id 不合法：${sessionId}`);
	const prompt = clip(String(input.prompt ?? ''), WAKE_LIMITS.maxPromptChars);
	if (!prompt) throw wakeError('E_PROMPT', 'prompt 不能为空：写清重启后要做什么、怎么验收');
	if (SECRET_RE.test(prompt)) {
		throw wakeError('E_SECRET', 'prompt 里像是密钥。这条记录会落盘，先删掉密钥再预约');
	}
	const seconds = Number(input.delaySeconds);
	if (!Number.isFinite(seconds)) throw wakeError('E_DELAY', 'delaySeconds 必须是数字（秒）');
	const delayMs = Math.min(
		WAKE_LIMITS.maxDelayMs,
		Math.max(WAKE_LIMITS.minDelayMs, Math.round(seconds * 1000)),
	);

	const replaced = index.has(sessionId) || (await hasRecordFile(sessionId));
	const record: WakeRecord = {
		v: 1,
		id: `wake-${now.toString(36)}-${randomBytes(2).toString('hex')}`,
		sessionId,
		prompt,
		createdAt: now,
		dueAt: now + delayMs,
		bootId: currentBootId(),
		attempts: 0,
	};
	if (input.agent?.trim()) record.agent = input.agent.trim();
	if (input.domain?.trim()) record.domain = input.domain.trim();
	await writeRecord(record);
	index.set(sessionId, record);
	return { record, replaced };
}

async function hasRecordFile(sessionId: string): Promise<boolean> {
	const file = wakeFile(sessionId);
	if (!file) return false;
	try {
		await readFile(file, 'utf8');
		return true;
	} catch {
		return false;
	}
}

/**
 * 认领：`<sessionId>.json` → `<sessionId>.firing`。
 *
 * 用 rename 而不是「读出来再删」：同一 runtime 只有一个进程，但 5 秒一轮的 sweep
 * 可能重入（上一轮还卡在 open 会话上）。rename 是原子的，抢不到就是已经有人在送。
 */
export async function claimWake(record: WakeRecord): Promise<boolean> {
	const from = wakeFile(record.sessionId);
	const to = firingFile(record.sessionId);
	if (!from || !to) return false;
	try {
		await rename(from, to);
	} catch {
		index.delete(record.sessionId);
		return false;
	}
	index.delete(record.sessionId);
	return true;
}

/** 投递成功：认领文件删掉，索引里也不再有它。 */
export async function finishWake(record: WakeRecord): Promise<void> {
	index.delete(record.sessionId);
	const firing = firingFile(record.sessionId);
	if (firing) await unlink(firing).catch(() => undefined);
}

/** 投递失败：次数 +1，退避后重试；用完次数就丢，并返回 'dropped'。 */
export async function releaseWake(
	record: WakeRecord,
	error: string,
	now = Date.now(),
): Promise<'retry' | 'dropped'> {
	const firing = firingFile(record.sessionId);
	const attempts = record.attempts + 1;
	if (attempts >= WAKE_LIMITS.maxAttempts) {
		if (firing) await unlink(firing).catch(() => undefined);
		return 'dropped';
	}
	const next: WakeRecord = {
		...record,
		attempts,
		lastError: clip(error, 300),
		dueAt: now + WAKE_LIMITS.retryDelayMs,
	};
	// 先写回再删认领文件：中途崩了最多多送一次便条，不会丢。
	await writeRecord(next).catch(() => undefined);
	if (firing) await unlink(firing).catch(() => undefined);
	index.set(next.sessionId, next);
	return 'retry';
}

/** 主动丢弃（班次会话、会话已不存在等，重试没有意义）。 */
export async function dropWake(record: WakeRecord): Promise<void> {
	index.delete(record.sessionId);
	for (const file of [wakeFile(record.sessionId), firingFile(record.sessionId)]) {
		if (file) await unlink(file).catch(() => undefined);
	}
}
