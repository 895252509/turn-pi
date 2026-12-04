/**
 * 进度层（P3）：从任务的事实层（`task.history`）**投影**出「这一步到哪了」。
 *
 * 纯函数、不碰 IO：同样的 history 一定算出同样的 progress，能重放、能测。
 * 判定规则写死在这里，别在 UI / 工具里各写一份：
 *
 *  - `done` → `settled`（事实：干完了）；
 *  - `failed` → `failed`；
 *  - `cancelled` → 三种：取消前出现过 `reported`（人工收口）、或历史里出现过 merge 相关 ref
 *    （PR URL / merge commit）→ `cancelled-after-report`（被打断后收的口，不算失败）；
 *    其余 → `cancelled-bare`（压根没收口）；
 *  - 其余（running / reported / waiting / blocked / …）→ `active`。
 *
 * phase 只看事实：没任务 = `idle`，全 settled = `settled`，其余 = `active`。
 * **这里永远不返回 `ready`**：ready 是主脑对依赖的判断，任务事实推不出来（P1 起的约定）。
 *
 * 注意分工：progress 是**事实**，`judgments.jsonl` 里的 `acceptance` 是**判断**（读时由
 * `plan-fold.ts` 折成 `step.acceptance`）。
 * 事实说「干完了」，判断说「算不算过」，两个都不许冒充对方。
 */
import type { TaskHistoryEntry } from './task-store.ts';

export type OutcomeClass =
	| 'settled'
	| 'active'
	| 'cancelled-after-report'
	| 'cancelled-bare'
	| 'failed';

export type StepPhase = 'idle' | 'active' | 'settled';

export interface StepProgressCounts {
	done: number;
	failed: number;
	cancelledAfterReport: number;
	cancelledBare: number;
	running: number;
	awaitingAccept: number;
}

/** 进度层的任务行：只有事实，没有判断。 */
export interface StepTaskProgress {
	id: string;
	status: string;
	outcomeClass: OutcomeClass;
	lastAt: number;
}

export interface StepProgress {
	phase: StepPhase;
	counts: StepProgressCounts;
	tasks: StepTaskProgress[];
}

/**
 * 计划级快照。**不落盘**：`close` 只记「关的那一刻的判断」，进度是读时用这个纯函数重算的
 * （存一份快照就是又造一个「记录值」）。`/api/hub` 的 `progress` 计数也从这里来。
 */
export interface PlanProgress {
	phase: StepPhase;
	counts: StepProgressCounts;
	steps: { id: string; phase: StepPhase }[];
}

/** 进度层的输入形状：任务存储的 Task 直接能用；测试可以只给字段。 */
export interface ProgressTaskInput {
	id: string;
	status: string;
	history?: readonly TaskHistoryEntry[];
}

/** merge 相关痕迹：PR URL（`/pulls/12`）、`merge commit <sha>`、`PR #12`。 */
const MERGE_REF = /(\/pulls?\/\d+)|(merge commit\s+[0-9a-f]{7,40})|\bPR\s*#?\d+/i;

function emptyCounts(): StepProgressCounts {
	return { done: 0, failed: 0, cancelledAfterReport: 0, cancelledBare: 0, running: 0, awaitingAccept: 0 };
}

function lastAtOf(task: ProgressTaskInput): number {
	const history = task.history ?? [];
	const last = history[history.length - 1];
	return Number(last?.t) || 0;
}

/** 一条任务算哪一类。规则见文件头注释——写死、可测。 */
export function classifyOutcome(task: ProgressTaskInput): OutcomeClass {
	const history = task.history ?? [];
	if (task.status === 'failed') return 'failed';
	if (task.status === 'done') return 'settled';
	if (task.status === 'cancelled') {
		// 只看「取消之前」发生过什么：之后不会再有事件（cancelled 是终态）。
		const index = history.map((entry) => entry.s).lastIndexOf('cancelled');
		const before = index < 0 ? history : history.slice(0, index);
		if (before.some((entry) => entry.s === 'reported')) return 'cancelled-after-report';
		if (history.some((entry) => MERGE_REF.test(String(entry.ref ?? '')))) return 'cancelled-after-report';
		return 'cancelled-bare';
	}
	return 'active';
}

/** 从任务事实投影出这一步的进度（纯函数）。 */
export function stepProgress(tasks: readonly ProgressTaskInput[]): StepProgress {
	const counts = emptyCounts();
	const rows: StepTaskProgress[] = tasks.map((task) => {
		const outcomeClass = classifyOutcome(task);
		if (outcomeClass === 'settled') counts.done += 1;
		else if (outcomeClass === 'failed') counts.failed += 1;
		else if (outcomeClass === 'cancelled-after-report') counts.cancelledAfterReport += 1;
		else if (outcomeClass === 'cancelled-bare') counts.cancelledBare += 1;
		if (task.status === 'running') counts.running += 1;
		if (task.status === 'reported') counts.awaitingAccept += 1;
		return {
			id: task.id,
			status: task.status,
			outcomeClass,
			lastAt: lastAtOf(task),
		};
	});
	const phase: StepPhase = !rows.length ? 'idle' : rows.every((row) => row.outcomeClass === 'settled') ? 'settled' : 'active';
	return { phase, counts, tasks: rows };
}

/**
 * 计划级投影：把每步的事实汇总成一份快照。
 *
 * 没有任务的步骤（dispatch / accept 这类主脑步骤）自己有判断：`acceptance.state` 为
 * `accepted` / `waived` 时这一步算 settled（做完了 / 决定不做，都是终态），`rejected` 时算
 * active（有人否了，别当没发生）；`pending` 就是 idle（还没开始，也没有事实）。
 */
export function planProgress(
	steps: readonly {
		id: string;
		progress: StepProgress;
		acceptance?: { state: 'pending' | 'accepted' | 'rejected' | 'waived' };
	}[],
): PlanProgress {
	const counts = emptyCounts();
	const rows: { id: string; phase: StepPhase }[] = [];
	for (const step of steps) {
		for (const key of Object.keys(counts) as (keyof StepProgressCounts)[]) {
			counts[key] += step.progress.counts[key];
		}
		let phase = step.progress.phase;
		if (phase === 'idle' && step.acceptance) {
			if (step.acceptance.state === 'accepted' || step.acceptance.state === 'waived') phase = 'settled';
			else if (step.acceptance.state === 'rejected') phase = 'active';
		}
		rows.push({ id: step.id, phase });
	}
	const phase: StepPhase = !rows.length
		? 'idle'
		: rows.some((row) => row.phase === 'active')
			? 'active'
			: rows.every((row) => row.phase === 'settled')
				? 'settled'
				: 'idle';
	return { phase, counts, steps: rows };
}

/** 这一组任务最近一次事实变化的时间；给 `acceptance.basedOnT` 用（没任务记 0）。 */
export function latestFactT(tasks: readonly ProgressTaskInput[]): number {
	let latest = 0;
	for (const task of tasks) latest = Math.max(latest, lastAtOf(task));
	return latest;
}
