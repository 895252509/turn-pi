/**
 * 前端耗时口径的唯一入口：墙钟（起跑 → 结束），**不再扣冻结**。
 *
 * 为什么单独一个文件：`HubView` 的「耗时」与服务端（`server/hub/metrics.ts` 的 `elapsedMs`）
 * 必须是同一套算法。P1 删掉了暂停计时（pausedMs / pausedAt）：等待段就是普通墙钟的一部分，
 * 「真正在跑的时间」由服务端按轮累计（usage.activeMs），前端不再自己算。
 *
 * 纯函数、零依赖：服务端回归脚本 `scripts/check-hub-state-truth.mjs` 直接 import 它对数。
 */

/** `elapsedMs` 需要的最小事实（`/api/hub` 下发的 HubTask 字段）。 */
export interface HubElapsedTask {
	createdAt: number;
	startedAt?: number | null;
	endedAt?: number | null;
}

/** 墙钟耗时（毫秒）：起跑（缺省 createdAt）→ 结束（没结束就是 now）。与服务端 `metrics.ts` 同式。 */
export function elapsedMs(task: HubElapsedTask, now = Date.now()): number {
	const started = task.startedAt ?? task.createdAt;
	const ended = task.endedAt ?? now;
	return Math.max(0, ended - started);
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