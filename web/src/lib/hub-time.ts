/**
 * 前端耗时口径的唯一入口：墙钟减去冻结，**含正在冻结的那一段**。
 *
 * 为什么单独一个文件：`HubView` 的「耗时」与服务端恢复摘要
 * （`server/hub/spawn.ts` 的 `pausedMsOf` = `pausedMs + (now - pausedAt)`）必须是同一套算法。
 * 修前这里只扣已累计的 `pausedMs`，`pausedAt` 那段还没并进去，于是冻结 2 小时的班次
 * 在页面上显示「已跑 2h+」，暂停越久数字越离谱（清单 #12）。
 *
 * 纯函数、零依赖：服务端回归脚本 `scripts/check-hub-state-truth.mjs` 直接 import 它对数。
 */

/** `elapsedMs` 需要的最小事实（`/api/hub` 下发的 HubTask 字段）。 */
export interface HubElapsedTask {
	createdAt: number;
	startedAt?: number | null;
	endedAt?: number | null;
	/** 已恢复的冻结累计毫秒。 */
	pausedMs?: number;
	/** 正在冻结的墙钟；null / 缺省 = 当前没在冻结。 */
	pausedAt?: number | null;
}

/** 累计冻结毫秒：已恢复的 + 正在冻结的那一段（与服务端 `pausedMsOf` 同式）。 */
export function pausedTotalMs(task: HubElapsedTask, now = Date.now()): number {
	const settled = Math.max(0, task.pausedMs ?? 0);
	const frozen = task.pausedAt != null ? Math.max(0, now - task.pausedAt) : 0;
	return settled + frozen;
}

/** 墙钟耗时（毫秒）：起跑（缺省 createdAt）→ 结束（没结束就是 now），再扣掉冻结。 */
export function elapsedMs(task: HubElapsedTask, now = Date.now()): number {
	const started = task.startedAt ?? task.createdAt;
	const ended = task.endedAt ?? now;
	return Math.max(0, ended - started - pausedTotalMs(task, now));
}

/** 时长展示：不足 1 分钟写秒（与服务端 `formatActiveMs` 同一档位），别四舍五入成 0m。 */
export function formatDuration(ms: number): string {
	const safe = Math.max(0, Math.round(Number(ms) || 0));
	if (safe < 60_000) return `${Math.round(safe / 1000)}s`;
	if (safe < 3_600_000) return `${Math.round(safe / 60_000)}m`;
	return `${(safe / 3_600_000).toFixed(1)}h`;
}

/** 任务行上的「耗时」文案。 */
export function elapsed(task: HubElapsedTask, now = Date.now()): string {
	return formatDuration(elapsedMs(task, now));
}
