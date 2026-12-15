/**
 * 计量统一入口（K20）：同一单任务的用量**只允许从这一个函数读**。
 *
 * 病根不是两套公式，而是两处各自读字段、各自冻结在不同时刻：`hub_status` 每次读当前值，
 * 「预算越界」报文只在首次越界发一次、数字冻在那一刻——同一单差 5~13 倍就是这么来的。
 * 现在所有展示都走 `usageSnapshot()`，返回值自带 `at`（读取时刻）与 `source`（数据从哪来），
 * 同一时刻对同一任务调用两次，输出逐位相同；不同时刻允许不同，但都带 `at`，读的人能自己对齐。
 *
 * 三条口径：
 *   - **四项明细 + 总**：`input / output / cacheRead / cacheWrite` 与 `total` 一起给。
 *     SDK 的 `getSessionStats().tokens.total = input + output + cacheRead + cacheWrite`
 *     （`node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js`），
 *     所以「四项之和 = total」是硬约束：明细对不上 total 时一律当作没有明细，不展示自相矛盾的数字。
 *   - **没测到 = null，不是 0**：没有可信数字时 `total` 是 null，渲染成「用量未知」；
 *     全省成 0 的话「没测到」和「真的一 token 没花」就分不开了。
 *   - **不混加**：主脑（派活者）的开销与 worker 班次是并列的两列（K3），聚合只按同一来源相加。
 *
 * 这里只做纯计算，不读盘、不碰 deps：读任务 JSON 的地方把 `task` 传进来，读会话的地方把
 * `chat.stats()` 传进来，同一份数字只在这一个函数里被解释一次。
 *
 * 阶段归属（P1 复审第 7 条）：spec §A.4 的 **`PI_HUB_WARN_TOKENS` 软提醒**（累计用量达阀时
 * 往父会话收件箱写一条 system 提醒，去重键 msg-warn-tokens-<taskId>）归 P2：它要读写
 * 收件箱（碰 deps / IO），与本文件「纯计算、不读盘」的纪律相反；P1 只保留统计口径不动。
 */
import type { Task } from './task-store.ts';

/** 这次数字是从哪儿读来的。`aggregate` = 由多份快照加出来的（一组任务的合计）。 */
export type UsageSource = 'task' | 'session' | 'metrics' | 'aggregate' | 'unknown';

export interface UsageBreakdown {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/**
 * 一次计量快照。`total` / 四项明细都可以是 null（没测到），但**只要明细非空就一定与 total 自洽**。
 */
export interface UsageSnapshot {
	total: number | null;
	input: number | null;
	output: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	/** 读取时刻（毫秒）。同一时刻的两次调用输出逐位相同；不同时刻允许不同，但都带它。 */
	at: number;
	source: UsageSource;
	/** 为什么是未知（只有 `source === 'unknown'` 时给）：别让读的人自己猜。 */
	note?: string;
}

/** 会话 stats 的形状（`HubChat.stats()`）：旧实现只给数字，新实现给 SDK 的 totals 对象。 */
export interface UsageStatsLike {
	usage?: number | { total?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
	toolCalls?: number;
}

function finite(value: unknown): number | null {
	const number = Number(value);
	return Number.isFinite(number) && number >= 0 ? number : null;
}

function snapshot(
	fields: UsageBreakdown & { total: number | null },
	at: number,
	source: UsageSource,
): UsageSnapshot {
	return {
		total: fields.total,
		input: fields.input,
		output: fields.output,
		cacheRead: fields.cacheRead,
		cacheWrite: fields.cacheWrite,
		at,
		source,
	};
}

/** 没测到：全是 null + 一句为什么。**不要**在这里填 0。 */
export function unknownUsage(at: number, note: string): UsageSnapshot {
	return {
		total: null,
		input: null,
		output: null,
		cacheRead: null,
		cacheWrite: null,
		at,
		source: 'unknown',
		note,
	};
}

/** 会话 stats → 快照。`stats` 缺席 / 没有 usage = 未知，不是 0。 */
export function usageSnapshotFromStats(
	stats: UsageStatsLike | null | undefined,
	at = Date.now(),
): UsageSnapshot {
	const usage = stats?.usage;
	if (usage == null) return unknownUsage(at, '会话没有 stats().usage（还没跑到一轮 / 钩子没挂上）');
	if (typeof usage === 'number') {
		const total = finite(usage);
		if (total == null) return unknownUsage(at, '会话 stats().usage 不是有效数字');
		// 只给了总数：明细是「没测到」，不要拿 0 填满四项。
		return snapshot({ total, input: null, output: null, cacheRead: null, cacheWrite: null }, at, 'session');
	}
	const total = finite(usage.total);
	if (total == null) return unknownUsage(at, '会话 stats().usage.total 不是有效数字');
	return breakdownSnapshot(total, usage, at, 'session');
}

/**
 * 四项明细 + 总：明细缺失、或加出来跟 total 不一致时一律当作没有明细。
 * 「不一致」不是错误数据源，是**两种口径混在同一条记录里**（例如总数是数字、明细是旧值），
 * 这时候展示明细只会让读的人算出第三个数字。
 */
function breakdownSnapshot(
	total: number,
	usage: { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown },
	at: number,
	source: UsageSource,
): UsageSnapshot {
	const input = finite(usage.input);
	const output = finite(usage.output);
	const cacheRead = finite(usage.cacheRead);
	const cacheWrite = finite(usage.cacheWrite);
	if (input == null || output == null || cacheRead == null || cacheWrite == null) {
		return snapshot({ total, input: null, output: null, cacheRead: null, cacheWrite: null }, at, source);
	}
	if (input + output + cacheRead + cacheWrite !== total) {
		return snapshot({ total, input: null, output: null, cacheRead: null, cacheWrite: null }, at, source);
	}
	return snapshot({ total, input, output, cacheRead, cacheWrite }, at, source);
}

/** 任务 JSON 的 `usage` 块 → 快照。盘上有什么就是什么：旧任务没有明细，就明写「明细未知」。 */
export function usageSnapshotFromTask(
	task: Pick<Task, 'usage'> | null | undefined,
	at = Date.now(),
): UsageSnapshot {
	const usage = task?.usage;
	const total = usage?.tokens ?? null;
	if (total == null || !Number.isFinite(total)) {
		return unknownUsage(at, '任务 JSON 的 usage.tokens 还是 null（这一单没有可信数字）');
	}
	return breakdownSnapshot(
		Number(total),
		{ input: usage?.input, output: usage?.output, cacheRead: usage?.cacheRead, cacheWrite: usage?.cacheWrite },
		at,
		'task',
	);
}

/** 从 metrics 行读（终态之后的追溯）：老行没有明细，同样明写未知。 */
export function usageSnapshotFromMetric(
	row: { tokens?: number | null; input?: number | null; output?: number | null; cacheRead?: number | null; cacheWrite?: number | null } | null | undefined,
	at = Date.now(),
): UsageSnapshot {
	const total = row?.tokens ?? null;
	if (total == null || !Number.isFinite(Number(total))) return unknownUsage(at, 'metrics 行没有 tokens');
	return breakdownSnapshot(
		Number(total),
		{ input: row?.input, output: row?.output, cacheRead: row?.cacheRead, cacheWrite: row?.cacheWrite },
		at,
		'metrics',
	);
}

/**
 * **唯一入口**：按优先级取一份快照 —— 会话实时 stats > 任务 JSON > metrics 行。
 *
 * 只看调用方给了哪些源：同一处代码（`hub_status` / 越界报文 / 交卷快照）都从这儿拿数，
 * 不再各自读 `task.usage.tokens`。`at` 由调用方给（一组任务传同一个 `at` = 同一次读取），
 * 这样「同一时刻两处输出逐位相同」是可以被断言的事实，而不是巧合。
 */
export function usageSnapshot(
	input: { task?: Pick<Task, 'usage'> | null; stats?: UsageStatsLike | null; metric?: Parameters<typeof usageSnapshotFromMetric>[0] },
	at = Date.now(),
): UsageSnapshot {
	if (input.stats !== undefined) {
		const fromStats = usageSnapshotFromStats(input.stats, at);
		if (fromStats.total != null) return fromStats;
	}
	if (input.task !== undefined) {
		const fromTask = usageSnapshotFromTask(input.task, at);
		if (fromTask.total != null) return fromTask;
	}
	if (input.metric !== undefined) return usageSnapshotFromMetric(input.metric, at);
	if (input.stats !== undefined) return usageSnapshotFromStats(input.stats, at);
	if (input.task !== undefined) return usageSnapshotFromTask(input.task, at);
	return unknownUsage(at, '没有给任何数据源');
}

/** 明细四项（都测到时才给），写盘用；对不上 total 时返回 null（口径见文件头）。 */
export function usageBreakdownOf(snapshot: UsageSnapshot): UsageBreakdown | null {
	const { total, input, output, cacheRead, cacheWrite } = snapshot;
	if (total == null || input == null || output == null || cacheRead == null || cacheWrite == null) return null;
	if (input + output + cacheRead + cacheWrite !== total) return null;
	return { input, output, cacheRead, cacheWrite };
}

/**
 * 一组快照 → 一份合计（展示层的「一个任务列表」聚合）。
 * 只在**同一来源**里相加：worker 班次与主脑开销不要混加（K3）。
 * 一个可信数字都没有时 `total` 是 null；明细只有全员都测到才给，否则 null。
 */
export function aggregateUsage(snapshots: readonly UsageSnapshot[], at = Date.now()): UsageSnapshot {
	const known = snapshots.filter((item) => item.total != null);
	if (!known.length) {
		return unknownUsage(at, `这组 ${snapshots.length} 个任务都没有可信用量`);
	}
	const total = known.reduce((sum, item) => sum + (item.total ?? 0), 0);
	const breakdowns = known.map((item) => usageBreakdownOf(item));
	if (breakdowns.every((item) => item != null)) {
		const sum = breakdowns.reduce(
			(acc, item) => ({
				input: acc.input + item!.input,
				output: acc.output + item!.output,
				cacheRead: acc.cacheRead + item!.cacheRead,
				cacheWrite: acc.cacheWrite + item!.cacheWrite,
			}),
			{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		);
		return snapshot({ total, ...sum }, at, 'aggregate');
	}
	return snapshot({ total, input: null, output: null, cacheRead: null, cacheWrite: null }, at, 'aggregate');
}

/**
 * 渲染一份快照。`detail: false` 只给总领（列表视图用，保持老样子）；
 * `detail: true` 加四项明细 + 读取时刻 + 来源（`hub_status` 单任务 / 越界报文用）。
 */
export function renderUsage(snapshot: UsageSnapshot, options: { detail?: boolean } = {}): string {
	if (snapshot.total == null) {
		const why = snapshot.note ? `：${snapshot.note}` : '';
		return options.detail ? `用量未知（${snapshot.source}${why}）` : '用量未知';
	}
	const total = `${Math.round(snapshot.total)} tokens`;
	if (!options.detail) return total;
	const breakdown = usageBreakdownOf(snapshot);
	const items =
		breakdown == null
			? '四项明细未知'
			: `input ${breakdown.input} / output ${breakdown.output} / cacheRead ${breakdown.cacheRead} / cacheWrite ${breakdown.cacheWrite}`;
	return `${total}（${items}）· 读取时刻 ${snapshot.at} · 来源 ${snapshot.source}`;
}

/**
 * 一组快照 → 一行合计（展示层的「一组任务」聚合，K20 接线）。
 * 只说已知的合计与未测到的条数：没测到的不当 0 加进去。
 */
export function renderUsageGroup(
	snapshots: readonly UsageSnapshot[],
	at = Date.now(),
	label = '合计',
): string {
	const known = snapshots.filter((item) => item.total != null).length;
	const unknown = snapshots.length - known;
	if (!known) return `${label}：${snapshots.length} 单都未测到用量`;
	const scope = known === snapshots.length ? `${known} 单` : `${known} 单已测到、${unknown} 单未测到`;
	return `${label}（${scope}）：${renderUsage(aggregateUsage(snapshots, at), { detail: true })}`;
}

/* ------------------------------ 记账键（接线） ------------------------------ */

/**
 * 记账键：现在一个任务一个键（`task:<id>`），结构上留出「按卡聚合」的位置
 * （`card:<agent card id>`）——将来 fork 卡要 roll-up 时，聚合侧按前缀分组就行，
 * 不用再加一套字段、也不用改历史行。
 */
export type UsageKey = `task:${string}` | `card:${string}`;

/** `{ taskId }` → `task:<id>`；`{ cardId }` → `card:<id>`（后者现在没人写，是给 fork 卡留的口）。 */
export function usageKeyOf(scope: { taskId: string } | { cardId: string }): UsageKey {
	if ('cardId' in scope) return `card:${scope.cardId}`;
	return `task:${scope.taskId}`;
}
