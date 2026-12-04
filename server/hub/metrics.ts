/**
 * 效率统计（P5-1）：任务进终态时往 `HUB_DIR/metrics.jsonl` 追加一行。
 *
 * 三条约定的理由：
 *   - **只追加**：一行一个任务，写坏了只丢一行，不会像 `tasks/*.json` 那样一改就整份重写；
 *   - **按 taskId 幂等**：状态机可能把同一个任务推进终态两次（closing 重试、重复 accept），
 *     统计口径必须「一个任务一行」，否则均值会被人为放大；
 *   - **脏行跳过并计数**：盘上的历史数据可能被手改过，报表要能跑，还要能说出跳了几行。
 *
 * 只依赖 `paths.ts` 与 `task-store.ts` 的**类型**（type-only import）：
 * `task-store.ts` 反过来 import 本模块，运行期不能成环。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { HUB_DIR } from '../paths.ts';
import type { Task, TaskBudgetFlags, TaskDelivery, TaskStage, TaskStatus } from './task-store.ts';
// 计量统一入口（K20）：这里不自己解释 `task.usage`，四项明细 / 总领都从快照取。
import { usageKeyOf, usageSnapshotFromTask } from './usage.ts';
// 计时 / 冻结口径的唯一入口（清单 #3/#12）：纯函数模块，不反向 import 本文件。
import { activeMsOf, pausedMsOf } from './timer.ts';
import type { UsageKey, UsageSnapshot } from './usage.ts';

export const METRICS_FILE = join(HUB_DIR, 'metrics.jsonl');
export const METRICS_VERSION = 1;

/** 收尾步骤耗时（可选）：取自 `task.closing.data` 里留下的轨迹，取不到就省掉这个字段。 */
export interface ClosingStepMetric {
	step: string;
	ms: number;
}

/** 一行一个任务的效率记录。字段名进报表和 API，改名等于改口径，别顺手动。 */
export interface MetricRow {
	v: number;
	taskId: string;
	/** 执行岗位（CARD id）。 */
	agent: string;
	workspaceId: string | null;
	delivery: TaskDelivery;
	stage: TaskStage;
	planId: string | null;
	stepId: string | null;
	/** 沿 `parentPlanId` 链解析到顶：子计划的消耗归到这里；解析不出来时 = planId。 */
	rootPlanId: string | null;
	title: string;
	status: TaskStatus;
	depth: number;
	/** 会话累计 token；null = 没有可信数字（不要拿上下文占用冒充）。 */
	tokens: number | null;
	calls: number;
	/**
	 * 四项明细（K20）：与 `tokens` 同源，四个都在时加起来等于 `tokens`。
	 * 旧行没有这些字段：读作 null（「没测到」），不补 0、也不重写历史行。
	 */
	input: number | null;
	output: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	/**
	 * 记账键（接线，K20）：现在一律 `task:<id>`；将来按卡 roll-up 改成 `card:<agent>`，
	 * 聚合侧按前缀分组即可，不用加字段、也不用改历史行。旧行读作 `task:<taskId>`。
	 */
	usageKey: UsageKey;
	/**
	 * 主脑（派活者）会话的用量（K3）：**并列的一列，不并进 tokens**。
	 * null = 旧行没记；`source: 'unknown'` = 记了但取不到（原因在 `note`）。
	 */
	parentUsage: UsageSnapshot | null;
	/** 派活者会话 id：聚合主脑开销时按它去重（同一颗主脑带多单不能重复算）。 */
	parentSessionId: string | null;
	/** 模型真在跑的毫秒（等答案 / 等审批 / 停机都不算）。 */
	activeMs: number;
	/** 累计冻结（paused）毫秒（P2d1）；旧行没有这个字段，读作 0。 */
	pausedMs: number;
	/** 墙钟扣除冻结：`startedAt`（缺省 `createdAt`）→ `endedAt` 再减 `pausedMs`，永不为负。 */
	elapsedMs: number | null;
	/** 墙钟：createdAt → endedAt。 */
	wallMs: number | null;
	rejects: number;
	createdAt: number;
	endedAt: number | null;
	/** 只记账模式下越界过的维度；null = 没越界过。 */
	budgetFlags: TaskBudgetFlags | null;
	closingSteps?: ClosingStepMetric[];
}

/** 收尾轨迹：`closing.data.trace` / `closing.data.steps` 里如果有 `{ step, ms }` 就带上。 */
function closingStepsOf(task: Task): ClosingStepMetric[] | undefined {
	const data = task.closing?.data as Record<string, unknown> | undefined;
	const trace = data?.steps ?? data?.trace;
	if (!Array.isArray(trace)) return undefined;
	const steps: ClosingStepMetric[] = [];
	for (const item of trace) {
		if (!item || typeof item !== 'object') continue;
		const step = (item as any).step ?? (item as any).name;
		const ms = Number((item as any).ms ?? (item as any).tookMs);
		if (typeof step === 'string' && step && Number.isFinite(ms) && ms >= 0) steps.push({ step, ms: Math.round(ms) });
	}
	return steps.length ? steps : undefined;
}

/** 任务 → 一行。终态之外的调用由 `recordMetric` 挡掉。`rootPlanId` 由调用方解析好传进来（缺省 = 自己）。 */
export function rowFromTask(
	task: Task,
	now = Date.now(),
	rootPlanId: string | null = task.planId,
	parentUsage: UsageSnapshot | null = null,
): MetricRow {
	const endedAt = task.endedAt ?? now;
	const activeMs = activeMsOf(task, now);
	const pausedMs = pausedMsOf(task, now);
	// 暂停不该被算成「在干活」：墙钟（startedAt → endedAt）里扣掉冻结那段。
	const startedAt = task.startedAt ?? task.createdAt;
	const closingSteps = closingStepsOf(task);
	// 用量只从统一入口解释一次：四项明细要么全有、要么全是 null（见 `usage.ts`）。
	const usage = usageSnapshotFromTask(task, now);
	return {
		v: METRICS_VERSION,
		taskId: task.id,
		agent: task.agent,
		workspaceId: task.workspaceId,
		delivery: task.delivery,
		stage: task.stage,
		planId: task.planId,
		stepId: task.stepId,
		rootPlanId,
		title: task.title,
		status: task.status,
		depth: task.depth,
		tokens: usage.total,
		calls: Math.max(0, Math.floor(Number(task.usage.calls) || 0)),
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		usageKey: usageKeyOf({ taskId: task.id }),
		parentUsage,
		parentSessionId: task.parent.sessionId || null,
		activeMs,
		pausedMs,
		elapsedMs: Math.max(0, endedAt - startedAt - pausedMs),
		wallMs: endedAt >= task.createdAt ? endedAt - task.createdAt : null,
		rejects: Math.max(0, Math.floor(Number(task.rejects) || 0)),
		createdAt: task.createdAt,
		endedAt: task.endedAt ?? null,
		budgetFlags: task.budgetFlags ?? null,
		...(closingSteps ? { closingSteps } : {}),
	};
}

function parseRow(line: string): MetricRow | null {
	let raw: unknown;
	try {
		raw = JSON.parse(line);
	} catch {
		return null;
	}
	if (!raw || typeof raw !== 'object') return null;
	const row = raw as Partial<MetricRow>;
	if (typeof row.taskId !== 'string' || !row.taskId) return null;
	if (typeof row.status !== 'string') return null;
	return raw as MetricRow;
}

/** 已写过的 taskId：进程内按 taskId 去重，启动时从盘上重建。 */
let known: Set<string> | null = null;
let loading: Promise<void> | null = null;

async function ensureKnown(): Promise<void> {
	if (known) return;
	loading ??= (async () => {
		const next = new Set<string>();
		for (const line of (await readAllLines()).split('\n')) {
			const row = parseRow(line);
			if (row) next.add(row.taskId);
		}
		known = next;
	})().finally(() => {
		loading = null;
	});
	await loading;
}

async function readAllLines(): Promise<string> {
	try {
		return await readFile(METRICS_FILE, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
		throw error;
	}
}

/**
 * 根计划解析器：真正的实现是 `plan-store.ts` 的 `rootPlanIdFor`（同步读内存索引）。
 *
 * 这里用**动态 import**：`task-store.ts` 已经静态 import 本模块，本模块若再静态 import
 * `plan-store.ts`（它也 import task-store）就在运行期成环；动态 import 发生在调用时，
 * 那时三个模块都已初始化完，环就绕开了。拿不到就退化成「根 = 自己」。
 */
let planStorePromise: Promise<typeof import('./plan-store.ts') | null> | null = null;

async function rootPlanIdOf(planId: string | null): Promise<string | null> {
	if (!planId) return null;
	planStorePromise ??= import('./plan-store.ts')
		.then(async (mod) => {
			await mod.ensurePlansLoaded();
			return mod;
		})
		.catch(() => null);
	const mod = await planStorePromise;
	if (!mod) return null;
	try {
		return mod.rootPlanIdFor(planId);
	} catch {
		// 解析只是记账的加成，坏了不能挡住状态机。
		return null;
	}
}

/**
 * 终态任务记一行。返回 false = 不是终态或已经记过（幂等）。
 * 写盘失败抛出：调用方（`transition`）只记一条警告，不能让统计挡住状态机。
 */
export async function recordMetric(
	task: Task,
	now = Date.now(),
	options: { parentUsage?: UsageSnapshot } = {},
): Promise<boolean> {
	if (!isTerminalStatus(task.status)) return false;
	await ensureKnown();
	if (known!.has(task.id)) return false;
	// 先占位再写：并发两次终态迁移也只写一行。
	known!.add(task.id);
	try {
		const rootPlanId = await rootPlanIdOf(task.planId);
		await mkdir(dirname(METRICS_FILE), { recursive: true });
		const row = rowFromTask(task, now, rootPlanId ?? task.planId, options.parentUsage ?? null);
		await appendFile(METRICS_FILE, `${JSON.stringify(row)}\n`, 'utf8');
	} catch (error) {
		known!.delete(task.id);
		throw error;
	}
	return true;
}

function isTerminalStatus(status: TaskStatus): boolean {
	return status === 'done' || status === 'failed' || status === 'cancelled';
}

export interface ReadMetricsOptions {
	/** 只要 `endedAt ?? createdAt` 不早于这个时间的行（报表 `--days` 用）。 */
	since?: number;
}

/** 读全部行：坏行跳过并计数，不因为一条脏数据让报表跑不起来。 */
export async function readMetrics(options: ReadMetricsOptions = {}): Promise<{ rows: MetricRow[]; skipped: number }> {
	const rows: MetricRow[] = [];
	let skipped = 0;
	for (const line of (await readAllLines()).split('\n')) {
		const text = line.trim();
		if (!text) continue;
		const row = parseRow(text);
		if (!row) {
			skipped += 1;
			continue;
		}
		// 旧行没有 rootPlanId：读作「根 = 自己」（planId 也没有就是 null）。**不重写历史行**。
		if (typeof row.rootPlanId !== 'string' || !row.rootPlanId) row.rootPlanId = row.planId ?? null;
		// 旧行没有四项明细 / 记账键 / 主脑用量（K20 / K3）：读作 null / `task:<id>`，同样不重写历史行。
		for (const field of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
			const value = Number(row[field]);
			row[field] = Number.isFinite(value) && value >= 0 ? value : null;
		}
		if (typeof row.usageKey !== 'string' || !row.usageKey) row.usageKey = usageKeyOf({ taskId: row.taskId });
		if (!row.parentUsage || typeof row.parentUsage !== 'object') row.parentUsage = null;
		if (typeof row.parentSessionId !== 'string' || !row.parentSessionId) row.parentSessionId = null;
		// 旧行没有 pausedMs / elapsedMs（P2d1）：读作 0 / null，同样不重写历史行。
		if (!Number.isFinite(Number(row.pausedMs)) || Number(row.pausedMs) < 0) row.pausedMs = 0;
		if (!Number.isFinite(Number(row.elapsedMs))) row.elapsedMs = null;
		if (options.since != null && (row.endedAt ?? row.createdAt ?? 0) < options.since) continue;
		rows.push(row);
	}
	return { rows, skipped };
}

export interface MetricBucket {
	key: string;
	tasks: number;
	done: number;
	failed: number;
	cancelled: number;
	/** done / tasks；0 任务给 null，别填 0 骗人。 */
	successRate: number | null;
	/** 有 tokens 的行之和；一个可信数字都没有时 null。 */
	tokens: number | null;
	/** 只按有 tokens 的行平均（缺值不进分母）。 */
	tokensMean: number | null;
	/** calls 每行都有（0 也是事实），按全部行平均。 */
	callsMean: number | null;
	/** 只按 activeMs > 0 的行平均（0 / 缺值不进分母，那种行等于没测到）。 */
	activeMsMean: number | null;
	/** token 总和 / 这些行 active 分钟之和。 */
	tokensPerMinute: number | null;
	rejects: number;
}

export type MetricDimension = 'agent' | 'stage' | 'stepId' | 'planId' | 'rootPlanId';

export interface MetricsSummary {
	total: number;
	/**
	 * 主脑开销（K3）：与班次并列的单独一列，**不并进**下面任何 bucket 的 tokens。
	 * `tokens` 只算真有数字的**派活者会话**（同一会话带多单只算一次，取最新快照）；
	 * `unknown` = 没取到 / 旧行没记的行数，不会写成 0。
	 */
	parent: { tokens: number | null; unknown: number };
	agent: MetricBucket[];
	stage: MetricBucket[];
	stepId: MetricBucket[];
	planId: MetricBucket[];
	rootPlanId: MetricBucket[];
}

function dimKey(row: MetricRow, dim: MetricDimension): string {
	const value = row[dim];
	return typeof value === 'string' && value ? value : '（未填）';
}

function mean(sum: number, count: number): number | null {
	return count > 0 ? sum / count : null;
}

function bucketize(rows: readonly MetricRow[], dim: MetricDimension): MetricBucket[] {
	const groups = new Map<string, MetricRow[]>();
	for (const row of rows) {
		const key = dimKey(row, dim);
		const list = groups.get(key);
		if (list) list.push(row);
		else groups.set(key, [row]);
	}
	const buckets: MetricBucket[] = [];
	for (const [key, list] of groups) {
		let tokenSum = 0;
		let tokenRows = 0;
		let activeWithTokens = 0;
		let calls = 0;
		let activeMs = 0;
		let activeRows = 0;
		let rejects = 0;
		let done = 0;
		let failed = 0;
		let cancelled = 0;
		for (const row of list) {
			const tokens = Number.isFinite(row.tokens) ? Number(row.tokens) : null;
			const rowActive = Number.isFinite(row.activeMs) ? Number(row.activeMs) : 0;
			// activeMs = 0 是「没测到」（旧数据 / 还没结算），和缺值一样不进均值。
			const hasActive = rowActive > 0;
			const rowCalls = Number.isFinite(row.calls) ? Number(row.calls) : 0;
			if (tokens != null) {
				tokenSum += tokens;
				tokenRows += 1;
				activeWithTokens += rowActive;
			}
			calls += rowCalls;
			if (hasActive) {
				activeMs += rowActive;
				activeRows += 1;
			}
			rejects += Number.isFinite(row.rejects) ? Number(row.rejects) : 0;
			if (row.status === 'done') done += 1;
			else if (row.status === 'failed') failed += 1;
			else if (row.status === 'cancelled') cancelled += 1;
		}
		buckets.push({
			key,
			tasks: list.length,
			done,
			failed,
			cancelled,
			successRate: list.length ? done / list.length : null,
			tokens: tokenRows ? tokenSum : null,
			tokensMean: mean(tokenSum, tokenRows),
			callsMean: mean(calls, list.length),
			activeMsMean: mean(activeMs, activeRows),
			tokensPerMinute:
				tokenRows && activeWithTokens > 0 ? tokenSum / (activeWithTokens / 60_000) : null,
			rejects,
		});
	}
	// 任务多的在前；同量按 key 排，输出稳定（报表/JSON diff 才可读）。
	return buckets.sort((a, b) => b.tasks - a.tasks || a.key.localeCompare(b.key));
}

/**
 * 主脑开销单独一列：只加取到的，取不到的计数，不用 0 冒充。
 * 按**派活者会话**去重：同一颗主脑带了几十单，它的会话累计用量是同一个数，
 * 按行相加会翻几十倍。同一会话取 `parentUsage.at` 最新的那一行（累计值只会长）。
 */
function summarizeParentUsage(rows: readonly MetricRow[]): MetricsSummary['parent'] {
	const latest = new Map<string, { at: number; total: number }>();
	let unknown = 0;
	for (const row of rows) {
		const total = row.parentUsage?.total ?? null;
		if (total == null || !Number.isFinite(Number(total))) {
			unknown += 1;
			continue;
		}
		// 旧行没记会话 id：按行算（不合并），宁可分开也不冒充合并。
		const key = row.parentSessionId ?? `row:${row.taskId}`;
		const at = Number(row.parentUsage?.at) || 0;
		const prev = latest.get(key);
		if (!prev || at >= prev.at) latest.set(key, { at, total: Number(total) });
	}
	if (!latest.size) return { tokens: null, unknown };
	let sum = 0;
	for (const item of latest.values()) sum += item.total;
	return { tokens: sum, unknown };
}

/** 五维聚合：agent(CARD) / stage / stepId / planId / rootPlanId（子计划归到根）。 */
export function summarize(rows: readonly MetricRow[]): MetricsSummary {
	return {
		total: rows.length,
		parent: summarizeParentUsage(rows),
		agent: bucketize(rows, 'agent'),
		stage: bucketize(rows, 'stage'),
		stepId: bucketize(rows, 'stepId'),
		planId: bucketize(rows, 'planId'),
		rootPlanId: bucketize(rows, 'rootPlanId'),
	};
}
