/**
 * 记忆整合（S3c）：scheduler job + 攒批门槛 + 认领（.inflight）+ `done/` 清理。
 *
 * 设计稿：`docs/superpowers/specs/2026-12-09-card-memory-merge-design.md` §5 / §5.4 / §6 / §7。
 * 前置（都在 base 里）：S1 fork 复制父卡 MEMORY.md、S2 收尾差分归档（`incoming/<子卡>/`）、
 * S3a 版本树（`writeMemoryDoc(..., { reason: 'integration' })`）。
 *
 * 这个模块只做三件事，每件都可注入、可测：
 *  1. `runMemoryIntegrationScan`：扫「有 `incoming/` 的父卡」，过门槛（≥N 份 或 最老 > 24h）、
 *     过父卡空闲、过全局并发 ≤1，才起**一个**整合任务；起之前先对账 `.inflight` 认领标记；
 *  2. `createMemoryIntegrationJob`：把它挂到 scheduler 上 —— **默认关闭**（一次整合 = 一整个班次的
 *     token，自动开着等于把成本决定权交给定时器；开关由人打开）；
 *  3. `drainIncomingDone`：`incoming/done/` 里超过 7 天的真删（与 `TRASH_RETENTION_DAYS` 同参数，
 *     不另造旋钮），挂在启动对账上与 `drainTrash` 并排。
 *
 * **为什么要有 `.inflight`（设计稿 §5.4）**：`occupiesSlot` 只看得到任务表里的活任务，看不见
 * 两种中间态 ——「刚 spawn 还没落表」（这一瞬间父卡看起来空闲，下一跳会再起一个）和
 *「会话崩了但标记还在 / 任务停在 running」。`.inflight` 是会话自己的凭据（不是从任务表现算的
 * 结论），所以两种都能自愈：有标记就跳过挡住重复起；标记里的 taskId 已终态 / 不存在 /
 * 已超 TTL 就清掉重新排队。**安全侧**（返修）：标记读不出来 / 坏形状时当作「有认领」，
 * 不清不起（必改 3）；起会话前先抢 O_EXCL 并发锁挡住并发两跳（必改 2）；spawn 与认领
 * 确认拆成两个独立 try，认领写失败就立即结束这一跳并写 runtime 兜底标记（必改 1）。
 *
 * **为什么不机械合并**（设计稿 §4）：MEMORY.md 是语义对象、有 4096 硬上限、是能力层 ——
 * 合并交给模型（起一个「记忆整合」任务给父卡自己），这里只负责「什么时候起、怎么不重复起」。
 *
 * 依赖全部注入（`MemoryIntegrationDeps`）：任务表判活、卡忙不忙、起会话都是外面递进来的 ——
 * 回归脚本注入假实现，**绝不真起会跑模型的会话**（那会真的烧钱）。
 */
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AGENTS_DIR, REPO_ROOT, RUNTIME_DIR } from '../paths.ts';
// 注意：`agent/cards.ts` 只能**动态** import —— 静态 import 会接出一条环：
// tools → custom-tools → hub-tools → 本模块 → cards → tool-discovery → tools（strip-types 当场 TDZ 炸）。
// 保留天数用它导出的 TRASH_RETENTION_DAYS（同一个旋钮，不另造）；这里只取常量，晚一点拿没关系。
import type { JobDefinition, JobRunContext, JobRunResult } from '../scheduler.ts';

/** 认领标记文件名（藏在 `incoming/` 里；以 `.` 开头，候选项扫描天然排除它）。 */
export const INFLIGHT_FILE = '.inflight';
/** 整合成功后子目录搬去的地方（只搬不删：模型压缩太狠时还能回捞）。 */
export const INCOMING_DONE_DIR = 'done';
/**
 * 整合任务的标题前缀：`hub_memory` 的 `reason='integration'` 认它 ——
 * 版本树上的「整合」徽章（S3b）不能被随便一个会话冒领。
 */
export const MEMORY_INTEGRATION_TITLE_PREFIX = '记忆整合';
/** 攒批门槛默认值（设计稿 §9.1；job 字段可在页面上调，改的是配置不是代码）。 */
export const DEFAULT_MIN_PACKAGES = 3;
/** 最老一份的年龄门槛默认值（小时）。 */
export const DEFAULT_MAX_AGE_HOURS = 24;
/** job 间隔：每 6 小时一跳。 */
export const MEMORY_INTEGRATION_INTERVAL_MS = 6 * 60 * 60_000;
/**
 * 认领标记 TTL（小时）：标记年龄超过它且任务仍非终态 → 记 warn、按死处理（清标记重新排队）。
 * 默认 = 间隔 × 2：没有它，一个卡在 running / 长期排队的整合任务会让全局永久停摆，
 * 除了一行 skipped 没有任何信号（queued 任务不占槽，「父卡忙」也看不见它）。
 */
export const DEFAULT_CLAIM_TTL_HOURS = (MEMORY_INTEGRATION_INTERVAL_MS / 3_600_000) * 2;
/**
 * 系统起整合任务用的 caller 会话 id：`hub_memory` 的 `reason='integration'` 守卫认它。
 * **不认标题前缀** —— 标题是任务自己起的，任何会话 hub_spawn 时都能带一样的标题（冒领徽章）；
 * `parent.sessionId` 只有平台侧 spawn 能写。
 */
export const MEMORY_INTEGRATION_CALLER_SESSION = 'memory-integration';
/**
 * 并发锁（O_EXCL，`wx`）：runtime 级、跨进程有效。起会话**之前**先抢它，抢不到 =
 * 有另一跳（可能是另一个进程）正在起 —— 这一跳不起。挡住的是 scheduler active 看不见的
 * 窗口：重启交叠 / 两个 server 指同一 PI_RUNTIME_DIR / 同进程内的并发两跳。
 * 内容带 at（谁、何时抢的）；**不带 pid** —— 留一个不判活的字段只会让人误以为它能判活。
 * 残锁超锁 TTL 被下一跳偷走（必打 warn，不静默）。
 */
export const INTEGRATION_LOCK_FILE = join(RUNTIME_DIR, 'jobs', 'memory-integration.lock');
/**
 * 并发锁 TTL（毫秒）：只盖「正在起会话」那个窗口 —— spawn 再慢也是秒级，
 * **不复用认领标记的 TTL（12h）**：锁 TTL 太长 = 崩一次静默停摆 12h（审核建议 1）。
 */
export const INTEGRATION_LOCK_TTL_MS = 10 * 60_000;
/**
 * runtime 兜底认领标记：「会话已起、但 `.inflight` 认领写失败」时写它（尽力而为）——
 * 下一跳靠它知道「有个整合任务在跑却没认领」，不会再给同一张卡起。
 */
export const RUNTIME_CLAIM_FILE = join(RUNTIME_DIR, 'jobs', 'memory-integration-claim.json');

export interface IntegrationCandidate {
	/** 子目录名（= 子卡 id，S2 定的幂等键，不带 ts）。 */
	name: string;
	/** 目录 mtime（毫秒）：攒批门槛的「最老一份」按它算。 */
	mtimeMs: number;
}

export interface MemoryIntegrationDeps {
	/** 时钟（可注入）：24h 门槛与 `done/` 的 7 天判据都靠它测，不许真等。 */
	now?: () => number;
	/** 父卡忙不忙：有没有 `occupiesSlot` 的任务（running 或欠 answer）。 */
	cardBusy(agentId: string): Promise<boolean>;
	/** 认领标记里的 taskId 还活着吗：`alive` / `terminal` / `missing`（查不到也算死）。 */
	taskState(taskId: string): Promise<'alive' | 'terminal' | 'missing'>;
	/** 起一个整合任务（agent = 父卡自己），返回 taskId。测试注入假的 —— 绝不真跑模型。 */
	spawnIntegration(agentId: string, candidates: IntegrationCandidate[]): Promise<{ taskId: string }>;
	log?(message: string): void;
}

/* ------------------------------ 目录扫描 ------------------------------ */

/** 父卡的 `incoming/` 目录路径。 */
export function integrationIncomingDir(agentId: string): string {
	return join(AGENTS_DIR, agentId, 'incoming');
}

/** 所有「有 `incoming/` 目录」的卡（点目录不算；目录不存在 = 没有）。 */
export async function listIncomingParents(): Promise<string[]> {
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
			const info = await stat(join(AGENTS_DIR, name, 'incoming'));
			if (info.isDirectory()) out.push(name);
		} catch {
			/* 没有 incoming/：跳过 */
		}
	}
	return out.sort();
}

/**
 * 一张父卡的整合候选项：`incoming/` 下的**子目录**，排除 `done/`（已处理）与点开头的
 * （`.inflight` 认领标记等）。散文件不算候选（证据包一定是目录）。
 */
export async function listIntegrationCandidates(agentId: string): Promise<IntegrationCandidate[]> {
	const dir = integrationIncomingDir(agentId);
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return [];
	}
	const out: IntegrationCandidate[] = [];
	for (const name of names) {
		if (name.startsWith('.')) continue;
		if (name === INCOMING_DONE_DIR) continue;
		try {
			const info = await stat(join(dir, name));
			if (!info.isDirectory()) continue;
			out.push({ name, mtimeMs: info.mtimeMs });
		} catch {
			/* 单个目录 stat 失败不影响其余 */
		}
	}
	return out;
}

/* ------------------------------ 认领（.inflight） ------------------------------ */

export interface InflightMarker {
	taskId: string;
	/** 起会话的时刻（epoch ms）：TTL 判死靠它（超过 TTL 且非终态 → 按死处理）。 */
	at: number;
}

/**
 * `readInflight` 的判别结果。**安全侧**：除了 `ENOENT`（确实没有），其它一律当作「有认领」——
 * 标记读不出来（EACCES/EIO/EISDIR…）或读出来不是合法标记（空 / 坏 JSON / 缺 taskId /
 * taskId 非字符串）时，那个文件很可能对应一个**活着的会话**（模块自己写不出这些形状：
 * tmp + rename 原子替换；坏形状说明有外部动静），照起 = 重复起会话烧 token。
 */
export type InflightRead =
	| { kind: 'absent' }
	| { kind: 'claimed'; marker: InflightMarker }
	/** 读失败（非 ENOENT）：EACCES / EIO / 被占成目录……当作有认领。 */
	| { kind: 'unreadable'; error: string }
	/** 读出来了但不是合法标记（空文件 / 坏 JSON / 缺 taskId / taskId 非字符串）：也当作有认领。 */
	| { kind: 'corrupt'; detail: string };

/** 读认领标记。`ENOENT` = 确实没有；其它读错 / 坏内容 → 安全侧（当作有认领，调用方跳过一个周期）。 */
export async function readInflight(agentId: string): Promise<InflightRead> {
	let raw: string;
	try {
		raw = await readFile(join(integrationIncomingDir(agentId), INFLIGHT_FILE), 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'absent' };
		return { kind: 'unreadable', error: error instanceof Error ? error.message : String(error) };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { kind: 'corrupt', detail: '坏 JSON' };
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'corrupt', detail: '内容不是对象' };
	const obj = parsed as { taskId?: unknown; at?: unknown };
	if (typeof obj.taskId !== 'string' || !obj.taskId.trim()) return { kind: 'corrupt', detail: '缺 taskId / taskId 非字符串' };
	const at = Number(obj.at);
	return { kind: 'claimed', marker: { taskId: obj.taskId, at: Number.isFinite(at) && at > 0 ? at : 0 } };
}

/** 起会话后立刻写认领标记。tmp + rename 原子替换（tmp 名带随机后缀，防同毫秒并发撞名）。 */
export async function writeInflight(agentId: string, taskId: string, now: number): Promise<void> {
	const dir = integrationIncomingDir(agentId);
	await mkdir(dir, { recursive: true });
	const target = join(dir, INFLIGHT_FILE);
	// tmp 名单点开头（`.inflight.tmp-…`）：以前多拼了一个点，残留会长成 `..inflight.tmp-*`。
	const tmp = join(dir, `${INFLIGHT_FILE}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	await writeFile(tmp, `${JSON.stringify({ taskId, at: now })}\n`, 'utf8');
	await rename(tmp, target);
}

/** 清掉认领标记（taskId 已终态 / 已超 TTL）。删不掉也无所谓：下次对账再清。 */
export async function clearInflight(agentId: string): Promise<void> {
	await rm(join(integrationIncomingDir(agentId), INFLIGHT_FILE), { force: true });
}

/**
 * 起跳时顺手清掉超期的 `.inflight.tmp-*` 残留（rename 失败会留下；点开头，候选项扫描
 * 天然排除，但留着只会越积越多）。只清年龄 > TTL 的：正在写的 tmp 不能碰。
 */
async function sweepInflightTmp(agentId: string, now: number, ttlMs: number): Promise<void> {
	const dir = integrationIncomingDir(agentId);
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return;
	}
	const prefix = `${INFLIGHT_FILE}.tmp-`;
	for (const name of names) {
		if (!name.startsWith(prefix)) continue;
		try {
			const info = await stat(join(dir, name));
			if (now - info.mtimeMs > ttlMs) await rm(join(dir, name), { force: true });
		} catch {
			/* 单个失败不影响其余 */
		}
	}
}

/* --------------------- 并发锁（O_EXCL）与 runtime 兜底认领 --------------------- */

/**
 * 锁的年龄（毫秒）：优先按锁内容里的 `at`（写入方自己的时钟 —— 与读方的 `now` 同域，
 * 注入时钟的回归脚本也能对上）；解不出再回退 mtime。
 */
async function lockAgeMs(now: number): Promise<number> {
	try {
		const claimed = JSON.parse(await readFile(INTEGRATION_LOCK_FILE, 'utf8')) as { at?: unknown };
		if (typeof claimed?.at === 'number' && claimed.at > 0) return now - claimed.at;
	} catch {
		/* 读不出/解不出 → 回退 mtime */
	}
	try {
		return now - (await stat(INTEGRATION_LOCK_FILE)).mtimeMs;
	} catch {
		return Number.POSITIVE_INFINITY;
	}
}

/**
 * 起会话**之前**抢并发锁：`open(..., 'wx')`（O_EXCL）—— 文件系统保证同一时刻只有一个
 * 写者成功，跨进程有效。抢不到 = 有另一跳正在起（或锁路径根本用不了，安全侧同样不起）。
 * 残锁（年龄 > 锁 TTL，进程崩在 spawn 中间）**偷走重试一次，必打 warn**（不静默：
 * 偷锁意味着上一跳大概率崩了，该有人知道）。锁 TTL 用分钟级的 INTEGRATION_LOCK_TTL_MS，
 * 不用认领标记的 12h TTL。
 */
export async function acquireIntegrationLock(agentId: string, now: number): Promise<boolean> {
	await mkdir(dirname(INTEGRATION_LOCK_FILE), { recursive: true });
	const payload = `${JSON.stringify({ agent: agentId, at: now })}\n`;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			await writeFile(INTEGRATION_LOCK_FILE, payload, { flag: 'wx' });
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') return false;
			const ageMs = await lockAgeMs(now);
			if (ageMs <= INTEGRATION_LOCK_TTL_MS) return false; // 锁 TTL 内：有人在做，安全侧不起
			logError(
				`偷走残并发锁（上次写入在 ${Math.round(ageMs / 60_000)} 分钟前，超过锁 TTL ${Math.round(INTEGRATION_LOCK_TTL_MS / 60_000)} 分钟）—— 上一次「起会话」大概率崩在中途`,
			);
			try {
				await rm(INTEGRATION_LOCK_FILE, { force: true });
			} catch {
				return false;
			}
		}
	}
	return false;
}

/** 释放并发锁（spawn 结束——无论成败——都要放；删不掉也无所谓：TTL 会偷残锁）。 */
export async function releaseIntegrationLock(): Promise<void> {
	await rm(INTEGRATION_LOCK_FILE, { force: true });
}

export interface RuntimeClaim {
	agent: string;
	taskId: string;
	/** 起会话的时刻（epoch ms）：TTL 判死靠它。 */
	at: number;
}

/** 读 runtime 兜底认领标记。`corrupt` 非空 = 读不出来 / 形状不对 —— 安全侧，调用方跳过一个周期。 */
export async function readRuntimeClaim(): Promise<{ claim: RuntimeClaim | null; corrupt: string | null }> {
	let raw: string;
	try {
		raw = await readFile(RUNTIME_CLAIM_FILE, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { claim: null, corrupt: null };
		return { claim: null, corrupt: `读失败：${error instanceof Error ? error.message : String(error)}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { claim: null, corrupt: '坏 JSON' };
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { claim: null, corrupt: '内容不是对象' };
	const obj = parsed as { agent?: unknown; taskId?: unknown; at?: unknown };
	if (typeof obj.agent !== 'string' || !obj.agent.trim() || typeof obj.taskId !== 'string' || !obj.taskId.trim()) {
		return { claim: null, corrupt: '缺 agent / taskId' };
	}
	const at = Number(obj.at);
	return { claim: { agent: obj.agent, taskId: obj.taskId, at: Number.isFinite(at) && at > 0 ? at : 0 }, corrupt: null };
}

/** 写 runtime 兜底认领标记（「会话已起、认领写失败」时）。尽力而为：写失败也只是少一层兜底。 */
export async function writeRuntimeClaim(claim: RuntimeClaim): Promise<void> {
	await mkdir(dirname(RUNTIME_CLAIM_FILE), { recursive: true });
	await writeFile(RUNTIME_CLAIM_FILE, `${JSON.stringify(claim)}\n`, 'utf8');
}

/** 清 runtime 兜底认领标记（taskId 已终态 / 已超 TTL）。 */
export async function clearRuntimeClaim(): Promise<void> {
	await rm(RUNTIME_CLAIM_FILE, { force: true });
}

/**
 * 「现在有没有整合在跑 / 能不能起」的**唯一判据**（审核打回必修 1：两处各判一次，
 * 「能起」这个结论会在锁外面过期）。扫描里两处用同一个函数：dryRun 在锁外问一次；
 * 真起时**抢到锁之后在锁内再问一次** —— 两次之间可能另一跳已写完 .inflight，
 * 锁外那次「absent」就已作废。
 */
export type IntegrationBusyFind =
	| { kind: 'clear' }
	| { kind: 'busy'; agent: string; taskId: string }
	/** 有卡标记读不出来 / 坏形状：安全侧，当作有认领。 */
	| { kind: 'unsafe'; agent: string; detail: string };

export async function findIntegrationBusy(parents: string[], deps: MemoryIntegrationDeps): Promise<IntegrationBusyFind> {
	for (const agent of parents) {
		const read = await readInflight(agent);
		if (read.kind === 'absent') continue;
		if (read.kind === 'unreadable' || read.kind === 'corrupt') {
			return { kind: 'unsafe', agent, detail: read.kind === 'unreadable' ? `读失败：${read.error}` : read.detail };
		}
		let state: 'alive' | 'terminal' | 'missing';
		try {
			state = await deps.taskState(read.marker.taskId);
		} catch {
			state = 'missing';
		}
		if (state === 'alive') return { kind: 'busy', agent, taskId: read.marker.taskId };
	}
	return { kind: 'clear' };
}

/* ------------------------------ 门槛（纯函数） ------------------------------ */

export interface IntegrationGateOptions {
	/** 攒批门槛：候选项数 ≥ 这个数就起。 */
	minPackages: number;
	/** 年龄门槛（毫秒）：最老一份的 mtime 距今超过它就起。 */
	maxAgeMs: number;
}

export interface IntegrationGateDecision {
	pass: boolean;
	reason: string;
	/** 最老一份的 mtime（没有候选 → undefined）。 */
	oldestMtimeMs?: number;
}

/**
 * 攒批门槛（设计稿 §5.1）：候选项数 ≥ minPackages **或** 最老一份距今 > maxAgeMs。
 * 这是成本控制不是优化：每次整合 = 一次会话 = 一整个班次的 token。
 */
export function integrationGate(
	candidates: IntegrationCandidate[],
	now: number,
	options: IntegrationGateOptions,
): IntegrationGateDecision {
	if (!candidates.length) return { pass: false, reason: '没有候选项' };
	const oldestMtimeMs = candidates.reduce((min, item) => Math.min(min, item.mtimeMs), Number.POSITIVE_INFINITY);
	const ageHours = Math.floor((now - oldestMtimeMs) / 3_600_000);
	if (candidates.length >= options.minPackages) {
		return { pass: true, reason: `${candidates.length} 份 ≥ 攒批门槛 ${options.minPackages}`, oldestMtimeMs };
	}
	if (now - oldestMtimeMs > options.maxAgeMs) {
		return {
			pass: true,
			reason: `最老一份已 ${ageHours}h，超过年龄门槛 ${Math.floor(options.maxAgeMs / 3_600_000)}h`,
			oldestMtimeMs,
		};
	}
	return {
		pass: false,
		reason: `只有 ${candidates.length} 份（< ${options.minPackages}）且最老一份 ${ageHours}h（≤ ${Math.floor(options.maxAgeMs / 3_600_000)}h）`,
		oldestMtimeMs,
	};
}

/* ------------------------------ 一轮扫描 ------------------------------ */

export interface MemoryIntegrationScanResult {
	action: 'spawned' | 'would-spawn' | 'skipped';
	agent?: string;
	taskId?: string;
	reason?: string;
	/**
	 * 会话已起、但 `.inflight` 认领写失败（runtime 兜底标记已尽力写）。
	 * 这一跳必须立即结束（不再给任何卡起），否则就是审核实测 p1 的「同跳 2 起」。
	 */
	claimWriteFailed?: boolean;
	/** 这一跳清掉的死认领标记（taskId 已终态 / 不存在 / 已超 TTL）。 */
	clearedInflight: string[];
	/** 每张候选卡为什么没起（给人读 / 进 job 的 detail）。 */
	details: { agent: string; reason: string }[];
}

/**
 * 一跳：先对账认领标记，再按 FIFO（最老一份 mtime 升序）挑**第一张**过门槛且空闲的卡起会话。
 *
 * 顺序不能反（设计稿 §5.4）：全局并发 ≤1 的判定依赖 `.inflight` —— 先把死标记清掉，
 * 才不会把「上一单的残标记」当成「现在有整合在跑」而永久停摆。
 *
 * 起会话的三步（返修后，缺一不可）：
 *  1. **先抢 O_EXCL 并发锁**（跨进程挡住并发两跳给同一张卡起 2 个）；
 *  2. spawn 与认领确认是**两个独立的 try**：spawn 抛错 → 放锁、下一跳原样重跑；
 *     spawn 成功但认领写失败 → **立即结束这一跳**，结果带 taskId，另写 runtime 兜底标记；
 *  3. 认领标记带 TTL：超过 `claimTtlHours`（默认间隔 × 2）仍非终态 → warn + 按死处理。
 */
export async function runMemoryIntegrationScan(
	deps: MemoryIntegrationDeps,
	options: {
		minPackages: number;
		maxAgeHours: number;
		dryRun?: boolean;
		/** 认领标记 TTL（小时）；不传 = DEFAULT_CLAIM_TTL_HOURS（间隔 × 2）。 */
		claimTtlHours?: number;
	} = {
		minPackages: DEFAULT_MIN_PACKAGES,
		maxAgeHours: DEFAULT_MAX_AGE_HOURS,
	},
): Promise<MemoryIntegrationScanResult> {
	const now = (deps.now ?? Date.now)();
	const log = deps.log ?? (() => undefined);
	const ttlMs = Math.max(1, Math.floor(Number(options.claimTtlHours) > 0 ? Number(options.claimTtlHours) : DEFAULT_CLAIM_TTL_HOURS)) * 3_600_000;
	const clearedInflight: string[] = [];
	const details: { agent: string; reason: string }[] = [];

	// 第零步：runtime 兜底认领（上一跳「已起但认领写失败」的残局）。有它就没认领凭据可对，
	// 但任务可能活着 —— 查得到 taskId 就按活任务对待；读不出来则安全侧跳过这一跳。
	const runtime = await readRuntimeClaim();
	if (runtime.corrupt) {
		logError(`整合 runtime 兜底认领标记读不出来（${runtime.corrupt}）：${RUNTIME_CLAIM_FILE} —— 安全侧：这一跳不清不起`);
		return { action: 'skipped', reason: `runtime 兜底认领标记读不出来（${runtime.corrupt}）`, clearedInflight, details };
	}
	if (runtime.claim) {
		const claim = runtime.claim;
		let state: 'alive' | 'terminal' | 'missing';
		try {
			state = await deps.taskState(claim.taskId);
		} catch {
			state = 'missing';
		}
		const expired = claim.at > 0 && now - claim.at > ttlMs;
		if (state === 'alive' && !expired) {
			return {
				action: 'skipped',
				reason: `已有记忆整合在跑但没认领（runtime 兜底：${claim.agent} / ${claim.taskId}），全局最多 1 个`,
				clearedInflight,
				details,
			};
		}
		if (state === 'alive' && expired) {
			logError(
				`runtime 兜底的整合任务 ${claim.taskId}（${claim.agent}）已 ${Math.floor((now - claim.at) / 3_600_000)}h 未终态，超过认领 TTL（${Math.floor(ttlMs / 3_600_000)}h）—— 按死处理`,
			);
		}
		await clearRuntimeClaim().catch(() => undefined);
		log(`清掉 runtime 兜底认领标记（${claim.agent} / ${claim.taskId}，任务已 ${state}）`);
	}

	// 第一步：认领对账。每张有 incoming/ 的卡都看一眼 .inflight（顺手清超期 tmp 残留）。
	// 这里只**清死标记**，不算「有没有在跑」—— 那个判据只在 findIntegrationBusy 一处，
	// 且在抢到锁之后才问（审核打回必修 1：锁外算出的「能起」会在锁里过期）。
	const parents = await listIncomingParents();
	for (const agent of parents) {
		await sweepInflightTmp(agent, now, ttlMs);
		const read = await readInflight(agent);
		if (read.kind === 'absent') continue;
		if (read.kind === 'unreadable' || read.kind === 'corrupt') {
			// 安全侧（返修必改 3）：读不出来 / 坏标记 ≠ 没有认领。模块自己写不出这些形状，
			// 坏形状很可能对应一个活着的会话 —— 不清、不起，跳过一个周期等人看。
			const detail = read.kind === 'unreadable' ? `读失败：${read.error}` : read.detail;
			logError(`整合认领标记读不出来：${agent}（${detail}）—— 当作有认领，这一跳不清不起`);
			return {
				action: 'skipped',
				reason: `${agent} 的整合认领标记读不出来（${detail}）—— 安全侧：不清不起`,
				clearedInflight,
				details,
			};
		}
		const marker = read.marker;
		let state: 'alive' | 'terminal' | 'missing';
		try {
			state = await deps.taskState(marker.taskId);
		} catch {
			// 任务表读不到 ≠ 活着：按「查不到」处理，清标记重新排队（起不来时下一跳还会再试）。
			state = 'missing';
		}
		// TTL（返修附带）：超过 TTL 仍非终态 → 按死处理，防一个卡死/长期排队的任务永久停摆全局。
		const expired = marker.at > 0 && now - marker.at > ttlMs;
		if (state === 'alive') {
			if (expired) {
				logError(
					`${agent}：整合任务 ${marker.taskId} 已 ${Math.floor((now - marker.at) / 3_600_000)}h 未终态，超过认领 TTL（${Math.floor(ttlMs / 3_600_000)}h）—— 按死处理，清标记重新排队`,
				);
				await clearInflight(agent).catch(() => undefined);
				clearedInflight.push(agent);
			}
			continue;
		}
		await clearInflight(agent).catch(() => undefined);
		clearedInflight.push(agent);
		log(`${agent}：清掉死认领标记（taskId=${marker.taskId} 已 ${state}）`);
	}

	// 第二步：候选卡按「最老一份的 mtime」升序（FIFO），最新的留到下一轮。
	const cards: { agent: string; candidates: IntegrationCandidate[]; oldest: number }[] = [];
	for (const agent of parents) {
		const candidates = await listIntegrationCandidates(agent);
		if (!candidates.length) continue;
		cards.push({ agent, candidates, oldest: Math.min(...candidates.map((item) => item.mtimeMs)) });
	}
	cards.sort((a, b) => a.oldest - b.oldest);

	for (const card of cards) {
		const decision = integrationGate(card.candidates, now, {
			minPackages: Math.max(1, Math.floor(options.minPackages)),
			maxAgeMs: Math.max(0, options.maxAgeHours) * 3_600_000,
		});
		if (!decision.pass) {
			details.push({ agent: card.agent, reason: decision.reason });
			continue;
		}
		// 父卡空闲：有 occupiesSlot 的任务就不抢。判不出来（抛错）按「忙」处理 —— 不抢是安全侧。
		let cardBusy = true;
		try {
			cardBusy = await deps.cardBusy(card.agent);
		} catch {
			details.push({ agent: card.agent, reason: '父卡忙闲判不出来，这轮不抢' });
			continue;
		}
		if (cardBusy) {
			details.push({ agent: card.agent, reason: '父卡忙（有 occupiesSlot 的任务）' });
			continue;
		}
		if (options.dryRun) {
			// 干跑不落盘（不抢锁），但「将起」这个结论也要过同一判据，否则干跑会把
			// 「已有整合在跑」的卡报成 would-spawn。
			const dryBusy = await findIntegrationBusy(parents, deps);
			if (dryBusy.kind === 'busy') {
				return {
					action: 'skipped',
					reason: `已有记忆整合在跑（${dryBusy.agent} / ${dryBusy.taskId}），全局最多 1 个`,
					clearedInflight,
					details,
				};
			}
			if (dryBusy.kind === 'unsafe') {
				return {
					action: 'skipped',
					reason: `${dryBusy.agent} 的整合认领标记读不出来（${dryBusy.detail}）—— 安全侧：不清不起`,
					clearedInflight,
					details,
				};
			}
			return {
				action: 'would-spawn',
				agent: card.agent,
				reason: `干跑：将起记忆整合（${decision.reason}，${card.candidates.length} 份）`,
				clearedInflight,
				details,
			};
		}
		// 先抢并发锁再 spawn（返修必改 2）：O_EXCL 跨进程只放一个进去；抢不到 = 有人在做。
		const locked = await acquireIntegrationLock(card.agent, now);
		if (!locked) {
			return {
				action: 'skipped',
				reason: `并发锁被占（另一跳/另一进程可能正在起整合：${INTEGRATION_LOCK_FILE}），这一跳不起`,
				clearedInflight,
				details,
			};
		}
		// 【锁内重判，审核打回必修 1】抢到锁之后再问一次「能不能起」：锁外那次对账到
		// 抢到锁之间，另一跳可能已经写完 .inflight（不对称延迟下实测同卡 2 个）——
		// 锁外结论会过期，只有锁内重算的才是真的。同一判据函数，不另写一份。
		const busyFind = await findIntegrationBusy(parents, deps);
		if (busyFind.kind !== 'clear') {
			await releaseIntegrationLock().catch(() => undefined);
			const reason =
				busyFind.kind === 'busy'
					? `已有记忆整合在跑（${busyFind.agent} / ${busyFind.taskId}），全局最多 1 个`
					: `${busyFind.agent} 的整合认领标记读不出来（${busyFind.detail}）—— 安全侧：不清不起`;
			if (busyFind.kind === 'unsafe') logError(`锁内重判：${reason}`);
			return { action: 'skipped', reason, clearedInflight, details };
		}
		// 第一个独立 try：起会话。抛错 = 放锁、不动任何状态，下一跳原样重跑。
		let spawned: { taskId: string };
		try {
			spawned = await deps.spawnIntegration(card.agent, card.candidates);
		} catch (error) {
			await releaseIntegrationLock().catch(() => undefined);
			const message = error instanceof Error ? error.message : String(error);
			details.push({ agent: card.agent, reason: `起会话失败：${message}` });
			logError(`${card.agent}：起整合会话失败：${message}`);
			continue;
		}
		// 第二个独立 try：认领确认（返修必改 1）。spawn 已成功 —— 认领写失败时
		// **绝不能**继续给别的卡起（那是审核实测 p1 的「同跳 2 起」），也绝不能报「起会话失败」。
		try {
			await writeInflight(card.agent, spawned.taskId, now);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			try {
				await writeRuntimeClaim({ agent: card.agent, taskId: spawned.taskId, at: now });
			} catch (fallbackError) {
				logError(`runtime 兜底标记也写失败：${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`);
			}
			await releaseIntegrationLock().catch(() => undefined);
			logError(`${card.agent}：已起 ${spawned.taskId}，但认领写失败（${message}）—— 已写 runtime 兜底标记，这一跳立即结束`);
			return {
				action: 'spawned',
				agent: card.agent,
				taskId: spawned.taskId,
				claimWriteFailed: true,
				reason: `已起记忆整合任务 ${spawned.taskId}（${decision.reason}），但 .inflight 认领写失败（已写 runtime 兜底标记）`,
				clearedInflight,
				details: [...details, { agent: card.agent, reason: `已起 ${spawned.taskId}，但认领写失败（${message}）` }],
			};
		}
		await releaseIntegrationLock().catch(() => undefined);
		log(`${card.agent}：起了记忆整合任务 ${spawned.taskId}（${decision.reason}）`);
		return {
			action: 'spawned',
			agent: card.agent,
			taskId: spawned.taskId,
			reason: `起了记忆整合任务 ${spawned.taskId}（${decision.reason}）`,
			clearedInflight,
			details,
		};
	}
	return {
		action: 'skipped',
		reason: details.length ? details.map((item) => `${item.agent}：${item.reason}`).join('；') : '没有待整合的卡',
		clearedInflight,
		details,
	};
}

function logError(message: string): void {
	process.stderr.write(`[hub] memory-integration ${message}\n`);
}

/* ------------------------------ scheduler job ------------------------------ */

/**
 * 注册进 scheduler 的 job（`server/index.ts` 接线）。
 *
 * **`defaultEnabled: false` 是这一单最重要的一行**：一次整合 = 一整个班次的 token
 * （实测单班次 0.3M–5M）。能力上线，花钱的开关由人打开 —— 默认开着 = 静默烧钱的后台任务。
 * 手动跑一次走 scheduler 现成的 `runJob`（页面「立即运行」），不用新造入口。
 */
export function createMemoryIntegrationJob(deps: MemoryIntegrationDeps): JobDefinition {
	return {
		id: 'memory-integration',
		name: '记忆整合',
		description:
			'父卡 incoming/ 攒够（≥N 份或最老 >24h）且卡空闲时，起一个「记忆整合」班次把子卡经验合进自己的 MEMORY.md。默认关闭：一次整合 = 一整个班次的 token，开关由人打开。',
		defaultEnabled: false,
		defaultDryRun: false,
		defaultIntervalMs: MEMORY_INTEGRATION_INTERVAL_MS,
		fields: [
			{
				key: 'minPackages',
				label: '攒批门槛（份）',
				type: 'number',
				default: DEFAULT_MIN_PACKAGES,
				min: 1,
				max: 50,
				step: 1,
				unit: '份',
				hint: '待整合子目录数达到这个数就起（另一个门槛是「最老一份的年龄」）。调高更省 token，代价是 MEMORY.md 滞后。',
			},
			{
				key: 'maxAgeHours',
				label: '最老一份的年龄门槛（小时）',
				type: 'number',
				default: DEFAULT_MAX_AGE_HOURS,
				min: 1,
				max: 24 * 30,
				step: 1,
				unit: '小时',
				hint: '最老一份待整合记忆距今超过这个年龄就起（哪怕只有 1 份），保证经验不会无限期滞留。',
			},
			{
				key: 'claimTtlHours',
				label: '认领标记 TTL（小时）',
				type: 'number',
				default: DEFAULT_CLAIM_TTL_HOURS,
				min: 1,
				max: 24 * 30,
				step: 1,
				unit: '小时',
				hint: '认领标记超过这个年龄且任务仍未终态 → 记 warn 并按死处理（清标记重新排队）。默认 = 间隔 × 2，防一个卡死的整合任务永久停摆全局。',
			},
		],
		run: (ctx) => runMemoryIntegrationJob(deps, ctx),
	};
}

async function runMemoryIntegrationJob(deps: MemoryIntegrationDeps, ctx: JobRunContext): Promise<JobRunResult> {
	const result = await runMemoryIntegrationScan(deps, {
		minPackages: Number(ctx.config.minPackages ?? DEFAULT_MIN_PACKAGES),
		maxAgeHours: Number(ctx.config.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS),
		claimTtlHours: Number(ctx.config.claimTtlHours ?? DEFAULT_CLAIM_TTL_HOURS),
		dryRun: ctx.dryRun,
	});
	return { summary: `${result.action}：${result.reason ?? ''}`, detail: result };
}

/* ------------------------------ 整合任务的任务书 ------------------------------ */

/**
 * 整合任务的目标（goal）。纪律照设计稿 §6：成功才挪走原文、崩了不动 `incoming/`、
 * 冲突不许自行取舍、这一单不再产生新的待合并（防递归）。
 * 路径给绝对路径：会话的 cwd 可能是 worktree，而 `incoming/` 在 `AGENTS_DIR`（生产里是
 * `PI_RUNTIME_DIR`，跨 worktree 共享）。
 */
export function buildIntegrationGoal(agentId: string, packageNames: string[], incomingDir: string): string {
	return [
		`【记忆整合】给岗位 ${agentId} 做一单记忆整合：把子岗位归档的经验合进你自己的 MEMORY.md。`,
		'',
		`输入（都在 ${incomingDir}/ 下，用 read 逐个读，不要臆造内容）：`,
		...packageNames.map(
			(name) => `- ${incomingDir}/${name}/：MEMORY.md（与你那份的差分）、journal.jsonl（证据）、meta.json（来历）`,
		),
		'',
		'纪律：',
		`① 只把值得留下的**方法论**（可复用的做法 / 坑 / 工具组合）合进你自己的 MEMORY.md，不要流水账。`,
		`② 写法：hub_memory(op=write, reason="integration", note="吸收了 N 份：t-xxx,t-yyy")；` +
			'若本会话没有 hub_memory 工具，用 bash 调 node import 仓库里的 server/hub/memory.ts 的 writeMemoryDoc，meta 同样给 reason="integration"。',
		`   结果必须 ≤ 4096 字符（超了会被 E_MEMORY_LONG 拒绝）→ 先删过时条目再写。`,
		'③ 两份记忆互相矛盾时**不许自行取舍**：在 MEMORY.md 里留一行 `(冲突未决：A 说… / B 说…)`，并在交卷报告里点出来。',
		`④ 成功落盘后，把已经吸收的子目录**整个移到** ${incomingDir}/${INCOMING_DONE_DIR}/<原目录名>（mv，只搬不删：压缩太狠时还能回捞）。`,
		'   搬完后立刻记录整合时刻（done/ 的保留期按它算，不按归档时刻）：bash 跑',
		`   node --experimental-strip-types --no-warnings -e "import('${join(REPO_ROOT, 'server', 'hub', 'memory-integration.ts')}').then(m => m.markIncomingIntegrated('${agentId}', [${packageNames.map((name) => `'${name}'`).join(', ')}]))"`,
		'⑤ 崩了 / 被打断：**不要**动 incoming/（原文必须还在），下次重跑接着干。',
		'⑥ 你自己这一单不许再产生新的待合并（不 fork 临时卡、不给别的岗位派活）。',
		'收尾照常用 hub_report 交卷。',
	].join('\n');
}

/* ------------------------------ done/ 清理（启动对账） ------------------------------ */

/**
 * 把 `done/<name>/meta.json` 记上 `integratedAt`（整合搬进 done/ 的时刻，ISO）。
 * `drainIncomingDone` 的保留期优先按它算：`deliveredAt` 是**归档**时刻，归档很久后才
 * 整合的包若按归档时刻算年龄，一进 done/ 就可能被真删，回捞窗口≈0（返修附带 2）。
 * meta.json 不存在 / 坏了就新建一份（只带 integratedAt，不臆造其它字段）。
 */
export async function markIncomingIntegrated(agentId: string, names: string[], now: number = Date.now()): Promise<string[]> {
	const doneDir = join(integrationIncomingDir(agentId), INCOMING_DONE_DIR);
	const marked: string[] = [];
	for (const name of names) {
		const path = join(doneDir, name);
		let meta: Record<string, unknown> = {};
		try {
			const parsed = JSON.parse(await readFile(join(path, 'meta.json'), 'utf8'));
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
		} catch {
			/* 没有 meta / 坏了 → 新建一份只带 integratedAt 的 */
		}
		await writeFile(join(path, 'meta.json'), `${JSON.stringify({ ...meta, integratedAt: new Date(now).toISOString() }, null, 2)}\n`, 'utf8');
		marked.push(name);
	}
	return marked;
}

/**
 * `incoming/done/` 里超过保留期的**真删**（启动对账调，与 `drainTrash` 并排，设计稿 §6.4）。
 *
 * 年龄**优先认 `meta.json` 里的 `integratedAt`**（搬进 done/ 的时刻，由 `markIncomingIntegrated`
 * 记），没有才回退 `deliveredAt`（归档时刻）；两者都认不出就**不删** ——
 * 理由与 `agent/cards.ts` 的 `trashEntryAgeMs` 一致：整合会话是用 `mv` 把目录搬进 `done/` 的，
 * `rename` 不改 mtime，按 mtime 算等于「保留 7 天」对它失效，而它正是最该被保护的那类。
 * 保留天数用 `TRASH_RETENTION_DAYS` 同一个参数，不另造旋钮。
 */
export async function drainIncomingDone(
	maxAgeDays?: number,
	deps: { now?: () => number } = {},
): Promise<string[]> {
	const retention = maxAgeDays ?? (await import('../agent/cards.ts')).TRASH_RETENTION_DAYS;
	const now = (deps.now ?? Date.now)();
	const maxAgeMs = Math.max(0, retention) * 24 * 60 * 60 * 1000;
	const removed: string[] = [];
	for (const agent of await listIncomingParents()) {
		const doneDir = join(integrationIncomingDir(agent), INCOMING_DONE_DIR);
		let names: string[];
		try {
			names = await readdir(doneDir);
		} catch {
			continue;
		}
		for (const name of names) {
			if (name.startsWith('.')) continue;
			const path = join(doneDir, name);
			try {
				const info = await stat(path);
				if (!info.isDirectory()) continue;
				let deliveredAt = Number.NaN;
				let integratedAt = Number.NaN;
				try {
					const meta = JSON.parse(await readFile(join(path, 'meta.json'), 'utf8'));
					if (meta && typeof meta.deliveredAt === 'string') deliveredAt = Date.parse(meta.deliveredAt);
					if (meta && typeof meta.integratedAt === 'string') integratedAt = Date.parse(meta.integratedAt);
				} catch {
					/* 没有 meta → 算不出年龄 → 不删 */
				}
				// 优先按「搬进 done/ 的时刻」算年龄；没有 integratedAt 才回退归档时刻。
				const anchoredAt = Number.isFinite(integratedAt) ? integratedAt : deliveredAt;
				if (!Number.isFinite(anchoredAt)) continue;
				if (now - anchoredAt < maxAgeMs) continue;
				await rm(path, { recursive: true, force: true });
				removed.push(`${agent}/${INCOMING_DONE_DIR}/${name}`);
			} catch {
				/* 单个目录失败不影响其余 */
			}
		}
	}
	return removed;
}