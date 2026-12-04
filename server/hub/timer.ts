/**
 * 计时口径的唯一入口：`activeMs`、冻结累计、四态。
 *
 * 为什么单独一个文件：同一件事今天有四个消费面——展示（`decisions-flow.ts` 的
 * `hub_status` 文字、`task-view.ts` 的 `/api/hub` 视图、`plan-tree.ts` 的计划进度）、
 * 预算判定（`budget.ts` / `spawn.ts`）、效率统计（`metrics.ts`）、前端（`HubView`）。
 * 每处各写一遍公式，就会出现「同一单两个数字」（清单 #3）和「冻结期间耗时继续涨」（#12）。
 * 放这里还有一个硬约束：`task-store.ts` 与 `metrics.ts` 在运行期互相引用，
 * 只有不 import 任何运行期模块的纯函数才能被两边同时使用。
 */

import type { Task } from './task-store.ts';

/** `activeMsOf` 需要的最小事实；`decisions-flow` / `task-view` 直接传整条 Task 也行。 */
export type ActiveMsFacts = Pick<Task, 'activeMs' | 'turnStartedAt'>;

/** `pausedMsOf` 需要的最小事实。 */
export type PausedMsFacts = Pick<Task, 'pausedMs' | 'pausedAt'>;

/** 当前累计 active 时间：已结算 + 这一轮正在跑的部分（预算判定与展示**同一口径**）。 */
export function activeMsOf(task: ActiveMsFacts, now = Date.now()): number {
	const base = Math.max(0, Number(task.activeMs) || 0);
	const inFlight = task.turnStartedAt ? Math.max(0, now - task.turnStartedAt) : 0;
	return base + inFlight;
}

/**
 * 累计冻结毫秒：已恢复的 `pausedMs` + 正在冻结的那一段（`now - pausedAt`）。
 *
 * 服务端恢复摘要（`spawn.ts`）与前端 `elapsed()` 都用它：`pausedAt` 只在恢复时并进
 * `pausedMs`，只扣 `pausedMs` 会让冻结期间「耗时」继续涨（清单 #12）。
 */
export function pausedMsOf(task: PausedMsFacts, now = Date.now()): number {
	const settled = Math.max(0, Number(task.pausedMs) || 0);
	const frozen = task.pausedAt != null ? Math.max(0, now - task.pausedAt) : 0;
	return settled + frozen;
}

/**
 * 计时四态（清单 #2）。`timerAttached` 一个字段说不清四种现场，必须连着起跑时间读：
 *
 *   - `running`   这一轮正在跑（`turnStartedAt` 非空，还没结算）；
 *   - `measured`  至少结算过一轮（`timerAttached === true`）；
 *   - `unhooked`  钩子没挂上 / 这一轮没记到（`timerAttached === false`）；
 *   - `idle`      从没起跑过（新建任务显式写 `null`，且没有 `startedAt` / `activeMs`）；
 *   - `unknown`   老任务盘上没有 `timerAttached` 字段（`timerTracked === false`），不硬猜。
 *
 * 顺序有意义：正在跑的这一轮还没结算，`timerAttached` 还是上一轮的旧值，先认 `running`。
 */
export type TimerState = 'idle' | 'running' | 'measured' | 'unhooked' | 'unknown';

export type TimerFacts = Pick<Task, 'activeMs' | 'turnStartedAt' | 'timerAttached' | 'timerTracked' | 'startedAt'>;

export function timerStateOf(task: TimerFacts): TimerState {
	if (task.turnStartedAt != null) return 'running';
	if (task.timerAttached === true) return 'measured';
	if (task.timerAttached === false) return 'unhooked';
	// 这里只剩 `timerAttached === null`：新建任务明确写 null，老任务盘上没有这个键。
	if (task.timerTracked === false) return 'unknown';
	if (task.startedAt == null && !(Number(task.activeMs) > 0)) return 'idle';
	return 'unknown';
}

/** 四态的文案（`hub_status` 的 `计时=` 用它；逐字，不要各处再拼一遍）。 */
export const TIMER_STATE_LABELS: Record<TimerState, string> = {
	idle: '未开始',
	running: '计时中',
	measured: '已量到',
	unhooked: '未挂上',
	unknown: '未知（旧任务没记）',
};

/**
 * 时长的展示格式（`activeMs` / 这一轮）：不足 1 分钟写秒，别四舍五入成 `0m`。
 * 修前 `decisions-flow` 对 0 直接不显示、前端写「最少 1 分钟」，两处都不说真话。
 */
export function formatActiveMs(ms: number): string {
	const safe = Math.max(0, Math.round(Number(ms) || 0));
	if (safe < 60_000) return `${Math.round(safe / 1000)}s`;
	if (safe < 3_600_000) return `${Math.round(safe / 60_000)}m`;
	return `${(safe / 3_600_000).toFixed(1)}h`;
}
