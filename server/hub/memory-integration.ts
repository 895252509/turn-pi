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
 * 结论），所以两种都能自愈：有标记就跳过挡住重复起；标记里的 taskId 已终态 / 不存在就清掉重新排队。
 *
 * **为什么不机械合并**（设计稿 §4）：MEMORY.md 是语义对象、有 4096 硬上限、是能力层 ——
 * 合并交给模型（起一个「记忆整合」任务给父卡自己），这里只负责「什么时候起、怎么不重复起」。
 *
 * 依赖全部注入（`MemoryIntegrationDeps`）：任务表判活、卡忙不忙、起会话都是外面递进来的 ——
 * 回归脚本注入假实现，**绝不真起会跑模型的会话**（那会真的烧钱）。
 */
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AGENTS_DIR } from '../paths.ts';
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
	/** 起会话的时刻（epoch ms）：只用来人读排查，不参与判活。 */
	at: number;
}

/** 读认领标记；不存在 / 坏 JSON / 缺 taskId → `null`（坏标记按「没有」处理，下次自愈）。 */
export async function readInflight(agentId: string): Promise<InflightMarker | null> {
	try {
		const raw = JSON.parse(await readFile(join(integrationIncomingDir(agentId), INFLIGHT_FILE), 'utf8'));
		if (raw && typeof raw.taskId === 'string' && raw.taskId.trim()) {
			return { taskId: raw.taskId, at: Number(raw.at) || 0 };
		}
	} catch {
		/* 没有标记或读坏了 */
	}
	return null;
}

/** 起会话后立刻写认领标记。tmp + rename 原子替换（tmp 名带随机后缀，防同毫秒并发撞名）。 */
export async function writeInflight(agentId: string, taskId: string, now: number): Promise<void> {
	const dir = integrationIncomingDir(agentId);
	await mkdir(dir, { recursive: true });
	const target = join(dir, INFLIGHT_FILE);
	const tmp = join(dir, `.${INFLIGHT_FILE}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	await writeFile(tmp, `${JSON.stringify({ taskId, at: now })}\n`, 'utf8');
	await rename(tmp, target);
}

/** 清掉认领标记（taskId 已终态 / 不存在 / 标记坏了）。删不掉也无所谓：下次对账再清。 */
export async function clearInflight(agentId: string): Promise<void> {
	await rm(join(integrationIncomingDir(agentId), INFLIGHT_FILE), { force: true });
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
	/** 这一跳清掉的死认领标记（taskId 已终态 / 不存在 / 标记坏了）。 */
	clearedInflight: string[];
	/** 每张候选卡为什么没起（给人读 / 进 job 的 detail）。 */
	details: { agent: string; reason: string }[];
}

/**
 * 一跳：先对账认领标记，再按 FIFO（最老一份 mtime 升序）挑**第一张**过门槛且空闲的卡起会话。
 *
 * 顺序不能反（设计稿 §5.4）：全局并发 ≤1 的判定依赖 `.inflight` —— 先把死标记清掉，
 * 才不会把「上一单的残标记」当成「现在有整合在跑」而永久停摆。
 */
export async function runMemoryIntegrationScan(
	deps: MemoryIntegrationDeps,
	options: { minPackages: number; maxAgeHours: number; dryRun?: boolean } = {
		minPackages: DEFAULT_MIN_PACKAGES,
		maxAgeHours: DEFAULT_MAX_AGE_HOURS,
	},
): Promise<MemoryIntegrationScanResult> {
	const now = (deps.now ?? Date.now)();
	const log = deps.log ?? (() => undefined);
	const clearedInflight: string[] = [];
	const details: { agent: string; reason: string }[] = [];

	// 第一步：认领对账。每张有 incoming/ 的卡都看一眼 .inflight。
	const parents = await listIncomingParents();
	let busy: { agent: string; taskId: string } | null = null;
	for (const agent of parents) {
		const marker = await readInflight(agent);
		if (!marker) continue;
		let state: 'alive' | 'terminal' | 'missing';
		try {
			state = await deps.taskState(marker.taskId);
		} catch {
			// 任务表读不到 ≠ 活着：按「查不到」处理，清标记重新排队（起不来时下一跳还会再试）。
			state = 'missing';
		}
		if (state === 'alive') {
			if (!busy) busy = { agent, taskId: marker.taskId };
			continue;
		}
		await clearInflight(agent).catch(() => undefined);
		clearedInflight.push(agent);
		log(`${agent}：清掉死认领标记（taskId=${marker.taskId} 已 ${state}）`);
	}
	// 全局并发 ≤1（跨所有卡）：已有整合会话在跑，这一跳什么都不起。
	if (busy) {
		return {
			action: 'skipped',
			reason: `已有记忆整合在跑（${busy.agent} / ${busy.taskId}），全局最多 1 个`,
			clearedInflight,
			details,
		};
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
			return {
				action: 'would-spawn',
				agent: card.agent,
				reason: `干跑：将起记忆整合（${decision.reason}，${card.candidates.length} 份）`,
				clearedInflight,
				details,
			};
		}
		try {
			const spawned = await deps.spawnIntegration(card.agent, card.candidates);
			// 起会话成功后**立刻**写认领标记（挡住下一跳重复起；见文件头「为什么要有 .inflight」）。
			await writeInflight(card.agent, spawned.taskId, now);
			log(`${card.agent}：起了记忆整合任务 ${spawned.taskId}（${decision.reason}）`);
			return {
				action: 'spawned',
				agent: card.agent,
				taskId: spawned.taskId,
				reason: `起了记忆整合任务 ${spawned.taskId}（${decision.reason}）`,
				clearedInflight,
				details,
			};
		} catch (error) {
			// 起会话失败：**不写标记、不动 incoming/** —— 不留半截状态，下一跳原样重跑。
			const message = error instanceof Error ? error.message : String(error);
			details.push({ agent: card.agent, reason: `起会话失败：${message}` });
			logError(`${card.agent}：起整合会话失败：${message}`);
		}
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
		],
		run: (ctx) => runMemoryIntegrationJob(deps, ctx),
	};
}

async function runMemoryIntegrationJob(deps: MemoryIntegrationDeps, ctx: JobRunContext): Promise<JobRunResult> {
	const result = await runMemoryIntegrationScan(deps, {
		minPackages: Number(ctx.config.minPackages ?? DEFAULT_MIN_PACKAGES),
		maxAgeHours: Number(ctx.config.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS),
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
		'⑤ 崩了 / 被打断：**不要**动 incoming/（原文必须还在），下次重跑接着干。',
		'⑥ 你自己这一单不许再产生新的待合并（不 fork 临时卡、不给别的岗位派活）。',
		'收尾照常用 hub_report 交卷。',
	].join('\n');
}

/* ------------------------------ done/ 清理（启动对账） ------------------------------ */

/**
 * `incoming/done/` 里超过保留期的**真删**（启动对账调，与 `drainTrash` 并排，设计稿 §6.4）。
 *
 * 年龄只认 `meta.json` 里记录的 `deliveredAt`；认不出（没有 meta / 字段坏了）就**不删** ——
 * 理由与 `agent/cards.ts` 的 `trashEntryAgeMs` 一致：整合会话是用 `mv` 把目录搬进 `done/` 的，
 * `rename` 不改 mtime，按 mtime 算等于「保留 7 天」对它失效，而它正是最该被保护的那类。
 * 保留天数用 `TRASH_RETENTION_DAYS` 同一个参数，不另造旋钮。
 *
 * 注意（与初稿的已知差异，见设计稿 §7 后的实现记录）：`deliveredAt` 是**归档**时刻不是
 * **搬进 done/** 的时刻 —— 归档很久后才整合的包，一进 `done/` 就可能被清掉，回捞窗口偏短。
 * 要修的话修法是「搬进 done/ 时记一个时刻」，而不是回头去看 mtime。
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
				try {
					const meta = JSON.parse(await readFile(join(path, 'meta.json'), 'utf8'));
					if (meta && typeof meta.deliveredAt === 'string') deliveredAt = Date.parse(meta.deliveredAt);
				} catch {
					/* 没有 meta → 算不出年龄 → 不删 */
				}
				if (!Number.isFinite(deliveredAt)) continue;
				if (now - deliveredAt < maxAgeMs) continue;
				await rm(path, { recursive: true, force: true });
				removed.push(`${agent}/${INCOMING_DONE_DIR}/${name}`);
			} catch {
				/* 单个目录失败不影响其余 */
			}
		}
	}
	return removed;
}