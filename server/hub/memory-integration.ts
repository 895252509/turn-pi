/**
 * 记忆整合（S3c）：scheduler job + 攒批门槛 + 父卡空闲（**唯一的并发判据**）+ `done/` 清理。
 *
 * 设计稿：`docs/superpowers/specs/2026-12-09-card-memory-merge-design.md` §5 / §5.4 / §6 / §7。
 * 前置（都在 base 里）：S1 fork 复制父卡 MEMORY.md、S2 收尾差分归档（`incoming/<子卡>/`）、
 * S3a 版本树（`writeMemoryDoc(..., { reason: 'integration' })`）。
 *
 * 这个模块只做三件事，每件都可注入、可测：
 *  1. `runMemoryIntegrationScan`：扫「有 `incoming/` 的父卡」，按「最老一份的时间」升序（FIFO）
 *     挑**一张**过门槛（≥N 份 或 最老 > 24h）且**父卡空闲**的卡，起一个整合任务就返回；
 *  2. `createMemoryIntegrationJob`：把它挂到 scheduler 上 —— **默认关闭**（一次整合 = 一整个班次的
 *     token，自动开着等于把成本决定权交给定时器；开关由人打开）；
 *  3. `drainIncomingDone`：`incoming/done/` 里超过 7 天的真删（与 `TRASH_RETENTION_DAYS` 同参数，
 *     不另造旋钮），挂在启动对账上与 `drainTrash` 并排。
 *
 * ## 为什么不需要认领与锁（这一条是这一单的重点，给下一个人看）
 *
 * 平台已经有一条不变量：**单卡恒 1** —— 同一张卡同时只能跑 1 个班次，要并发就 fork 出
 * a1 / a2。而整合任务的 agent **就是父卡自己**，于是：
 *
 * ```
 * 「父卡此刻没有活任务（running / 欠 answer）」  ⟺  「没有别的整合在跑」
 * ```
 *
 * 也就是说 `occupiesSlot` 那一条判据**已经**把「同一张卡不会有两个整合」表达完了。
 * 在它上面再加一层守卫，不是加安全，是给一个已经存在的约束配一套会自己坏掉的机制：
 *
 * | 曾经的机制 | 为什么多余 | 它自己带来的新故障源 |
 * |---|---|---|
 * | `incoming/.inflight` 认领文件（含 TTL、坏形状安全侧、tmp 残留清扫） | 单卡恒 1 已经把同一张卡串行化了 | 标记没清 → 这张卡被一个死 taskId 永久挡住；坏标记/读错 → 又得决定「照起还是不清」 |
 * | `runtime/jobs/*.lock` 并发锁（O_EXCL） | 挡住的是「同卡两起」，而那件事不会发生 | 锁没释放 → 全局永久停摆，只有一行 skipped 没有任何信号 |
 * | 锁 TTL / 锁龄判活 / 偷残锁 warn | 纯粹是为了修「锁没释放」才需要的东西 | 锁龄跨时钟域（注入时钟 vs mtime）误判残锁，把别人正在做的偷走 |
 * | `runtime/jobs/memory-integration-claim.json` 兜底标记 | 「认领写失败」这个状态本身就不存在了 | 同上：又一个会停摆的全局文件 |
 *
 * 所以：**「父卡空闲」是唯一的并发判据**，不再有第二种真相。删掉这一整套之后，
 * 模块里没有需要回收的状态，也就没有「回收失败」这类故障 —— 崩了什么都不用清，
 * 下一跳重算一遍即可。
 *
 * **为什么不机械合并**（设计稿 §4）：MEMORY.md 是语义对象、有 4096 硬上限、是能力层 ——
 * 合并交给模型（起一个「记忆整合」任务给父卡自己），这里只负责「什么时候起、一次起几张」。
 *
 * 依赖全部注入（`MemoryIntegrationDeps`）：任务表判活、起会话都是外面递进来的 ——
 * 回归脚本注入假实现，**绝不真起会跑模型的会话**（那会真的烧钱）。
 */
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AGENTS_DIR, REPO_ROOT } from '../paths.ts';
// 注意：`agent/cards.ts` 只能**动态** import —— 静态 import 会接出一条环：
// tools → custom-tools → hub-tools → 本模块 → cards → tool-discovery → tools（strip-types 当场 TDZ 炸）。
// 保留天数用它导出的 TRASH_RETENTION_DAYS（同一个旋钮，不另造）；这里只取常量，晚一点拿没关系。
import type { JobDefinition, JobRunContext, JobRunResult } from '../scheduler.ts';

/** 整合成功后子目录搬去的地方（只搬不删：模型压缩太狠时还能回捞）。 */
export const INCOMING_DONE_DIR = 'done';
/**
 * 整合任务的标题前缀：给人看是「这是整合班次」；**徽章守卫不认它**（见下面
 * `MEMORY_INTEGRATION_CALLER_SESSION`）—— 标题是任务自己起的，冒领得逞。
 */
export const MEMORY_INTEGRATION_TITLE_PREFIX = '记忆整合';
/** 攒批门槛默认值（设计稿 §9.1；job 字段可在页面上调，改的是配置不是代码）。 */
export const DEFAULT_MIN_PACKAGES = 3;
/** 最老一份的年龄门槛默认值（小时）。 */
export const DEFAULT_MAX_AGE_HOURS = 24;
/** job 间隔：每 6 小时一跳。 */
export const MEMORY_INTEGRATION_INTERVAL_MS = 6 * 60 * 60_000;
/**
 * 系统起整合任务用的 caller 会话 id：`hub_memory` 的 `reason='integration'` 守卫认它。
 * **不认标题前缀** —— 标题是任务自己起的，任何会话 hub_spawn 时都能带一样的标题（冒领徽章）；
 * `parent.sessionId` 只有平台侧 spawn 能写。
 */
export const MEMORY_INTEGRATION_CALLER_SESSION = 'memory-integration';

export interface IntegrationCandidate {
	/** 子目录名（= 子卡 id，S2 定的幂等键，不带 ts）。 */
	name: string;
	/** 目录 mtime（毫秒）：攒批门槛的「最老一份」与 FIFO 顺序都按它算。 */
	mtimeMs: number;
}

export interface MemoryIntegrationDeps {
	/** 时钟（可注入）：24h 门槛与 `done/` 的 7 天判据都靠它测，不许真等。 */
	now?: () => number;
	/**
	 * 父卡忙不忙：有没有 `occupiesSlot` 的任务（running 或欠 answer），
	 * **加上**「同卡还排着一个整合任务」（`queuedIntegrationOnCard`）。
	 * **这是唯一的并发判据** —— 单卡恒 1 + 整合任务的 agent 就是父卡自己，
	 * 所以「父卡此刻没有活任务」等价于「没有别的整合在跑」（见文件头）。
	 */
	cardBusy(agentId: string): Promise<boolean>;
	/** 起一个整合任务（agent = 父卡自己），返回 taskId。测试注入假的 —— 绝不真跑模型。 */
	spawnIntegration(agentId: string, candidates: IntegrationCandidate[]): Promise<{ taskId: string }>;
	log?(message: string): void;
}

/* ---------------------- 并发判据的边界（queued） ---------------------- */

/** 任务表里够用的最小事实（`Task` 结构上满足）。 */
export interface QueuedTaskLike {
	agent?: string | null;
	status?: string | null;
	parent?: { sessionId?: string | null } | null;
}

/**
 * 同卡有没有**排着队**的整合任务（设计稿 §5.4 的边界，2026-12-11 复审补）。
 *
 * `occupiesSlot` 只认 running / 欠 answer，**不认 queued**；而整合任务自己就是 `queue: true`
 * 派出去的（`server/index.ts`）：spawn 时撞上工作区写锁（`blockedBy`）或卡刚好变忙 → 任务落成
 * queued → 下一跳（6h 后）父卡看起来仍然空闲 → 同一张卡再起一个整合。
 * 后果是**多烧一个班次**（第二个起跑时 `incoming/` 大概率已被搬空，等于空跑一轮），不丢数据。
 *
 * 认据用 `parent.sessionId === 'memory-integration'`，**不认标题前缀**（与 §11.5 的徽章守卫同一条
 * 理由：标题是任务自己起的，冒领得逞）。判错的方向在安全侧：误判成忙只是这一轮跳过。
 *
 * 这**不是第二套状态**：没有认领文件、没有锁、没有 TTL —— 它只是把「父卡空闲」这一个判据
 * 看全一点（§5.4 末尾）。
 */
export function queuedIntegrationOnCard(tasks: readonly QueuedTaskLike[], agentId: string): boolean {
	return tasks.some(
		(task) =>
			task.agent === agentId && task.status === 'queued' && task.parent?.sessionId === MEMORY_INTEGRATION_CALLER_SESSION,
	);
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
 * 隐藏项（历史遗留的零散文件）。散文件不算候选（证据包一定是目录）。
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
	/** 每张候选卡为什么没起（给人读 / 进 job 的 detail）。 */
	details: { agent: string; reason: string }[];
}

/**
 * 一跳：按「最老一份的 mtime」升序（FIFO）挑**第一张**过门槛且父卡空闲的卡，起一个整合任务
 * 就 **return**（一次 job 只处理一张卡：整合是压缩，不是打包；最新的留到下一轮）。
 *
 * 两条判据，缺一不可：
 *  1. 攒批门槛（成本）：≥N 份 或 最老一份 > 24h；
 *  2. **父卡空闲**（并发）：`cardBusy` 唯一判据，理由见文件头「为什么不需要认领与锁」。
 *     判不出来（抛错）按「忙」处理 —— 不抢是安全侧。
 *
 * 没有别的全局状态要读写：崩在 spawn 里也不留半截标记，下一跳原样重算即可。
 */
export async function runMemoryIntegrationScan(
	deps: MemoryIntegrationDeps,
	options: {
		minPackages: number;
		maxAgeHours: number;
		dryRun?: boolean;
	} = {
		minPackages: DEFAULT_MIN_PACKAGES,
		maxAgeHours: DEFAULT_MAX_AGE_HOURS,
	},
): Promise<MemoryIntegrationScanResult> {
	const now = (deps.now ?? Date.now)();
	const log = deps.log ?? (() => undefined);
	const details: { agent: string; reason: string }[] = [];

	// 候选卡按「最老一份的 mtime」升序（FIFO），最新的留到下一轮。
	const parents = await listIncomingParents();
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
		// 父卡空闲（唯一并发判据）。判不出来（抛错）按「忙」处理 —— 不抢是安全侧。
		let cardBusy = true;
		try {
			cardBusy = await deps.cardBusy(card.agent);
		} catch {
			details.push({ agent: card.agent, reason: '父卡忙闲判不出来，这轮不抢' });
			continue;
		}
		if (cardBusy) {
			details.push({ agent: card.agent, reason: '父卡忙（有 occupiesSlot 的任务，或同卡还排着队的整合任务）' });
			continue;
		}
		if (options.dryRun) {
			// 干跑只回答「将起哪一张」，不落盘、不起会话。
			return {
				action: 'would-spawn',
				agent: card.agent,
				reason: `干跑：将起记忆整合（${decision.reason}，${card.candidates.length} 份）`,
				details,
			};
		}
		let spawned: { taskId: string };
		try {
			spawned = await deps.spawnIntegration(card.agent, card.candidates);
		} catch (error) {
			// 起不动：不动 `incoming/`，下一跳原样重跑（没有别的状态要回滚）。
			const message = error instanceof Error ? error.message : String(error);
			details.push({ agent: card.agent, reason: `起会话失败：${message}` });
			logError(`${card.agent}：起整合会话失败：${message}`);
			continue;
		}
		log(`${card.agent}：起了记忆整合任务 ${spawned.taskId}（${decision.reason}）`);
		return {
			action: 'spawned',
			agent: card.agent,
			taskId: spawned.taskId,
			reason: `起了记忆整合任务 ${spawned.taskId}（${decision.reason}）`,
			details,
		};
	}
	return {
		action: 'skipped',
		reason: details.length ? details.map((item) => `${item.agent}：${item.reason}`).join('；') : '没有待整合的卡',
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
 * 整合的包若按归档时刻算年龄，一进 done/ 就可能被真删，回捞窗口≈0。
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