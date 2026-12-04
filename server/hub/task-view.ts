/**
 * 任务的对外视图与 SSE 广播（S7 顺带从 spawn.ts 抽出）。
 *
 * 为什么不留在 spawn.ts：预算超时（budget.ts）、决策流程（decisions-flow.ts）、
 * 收尾流水线都要发同一种 `hub_task` 事件；谁需要谁 import spawn 就会成环。
 * 视图是纯派生，放这里两边都能用。
 */
import { deps } from './contracts.ts';
// 计时口径从纯函数模块取：不反向 import task-store 的运行期符号（那会成环）。
import { activeMsOf } from './timer.ts';
import type { Task, TaskDelivery, TaskIsolation, TaskOutcome, TaskStage, TaskStatus, TaskUsage, TaskWaitingOn } from './task-store.ts';

export interface TaskView {
	id: string;
	title: string;
	status: TaskStatus;
	agent: string;
	sessionId: string | null;
	parent: { sessionId: string; taskId: string | null; agent: string | null; domain: string | null };
	depth: number;
	delivery: TaskDelivery;
	stage: TaskStage;
	planId: string | null;
	stepId: string | null;
	workspaceId: string | null;
	worktreeId: string | null;
	isolation: TaskIsolation;
	waitingOn: TaskWaitingOn | null;
	createdAt: number;
	startedAt: number | null;
	endedAt: number | null;
	usage: TaskUsage;
	outcome: TaskOutcome | null;
	error: string | null;
	/**
	 * 真正在跑的累计时长（P3-1）：UI 用它显示「已跑」，不是墙钟。
	 * 口径是 `activeMsOf`（已结算 + 当前在飞这一轮），与预算判定同源（清单 #3）。
	 */
	activeMs: number;
	/**
	 * 轮次计时有没有真的量到过：`false` = 没挂上 / 没记到（`activeMs` 的 0 是没测到）；
	 * `null` = 老任务不知道。新增字段，老前端忽略它不影响。
	 */
	timerAttached: boolean | null;
	/** 累计冻结毫秒（P2d1）：UI 用它把暂停那段从墙钟里扣掉；旧后端没有这个字段。 */
	pausedMs: number;
	/** 待消化的暂停请求时间戳（K5）：null = 没什么在等消化；原值，不是时长。 */
	pauseRequestedAt: number | null;
	/** 真正冻结的墙钟（K5）：null = 当前不在冻结；恢复时用它累加 `pausedMs`。 */
	pausedAt: number | null;
	budget: { maxMs: number; maxTokens: number };
	/** 被打回重做的次数（P4-2）。 */
	rejects: number;
	/** 收尾进度（P4-3）：停在哪一步、重试几次。 */
	closing: { step: string; retries: number } | null;
}

/** `now` 只在「当前在飞这一轮」进入 `activeMs` 时需要；不传就是现在（同一批视图共用一个时刻）。 */
export function taskView(task: Task, now = Date.now()): TaskView {
	return {
		id: task.id,
		title: task.title,
		status: task.status,
		agent: task.agent,
		sessionId: task.sessionId,
		parent: { ...task.parent },
		depth: task.depth,
		delivery: task.delivery,
		stage: task.stage,
		planId: task.planId,
		stepId: task.stepId,
		workspaceId: task.workspaceId,
		worktreeId: task.worktreeId,
		isolation: { ...task.isolation },
		waitingOn: task.waitingOn ? { ...task.waitingOn } : null,
		createdAt: task.createdAt,
		startedAt: task.startedAt,
		endedAt: task.endedAt,
		usage: { ...task.usage },
		outcome: task.result?.outcome ?? null,
		error: task.error,
		activeMs: activeMsOf(task, now),
		timerAttached: task.timerAttached ?? null,
		pausedMs: task.pausedMs ?? 0,
		pauseRequestedAt: task.pauseRequestedAt ?? null,
		pausedAt: task.pausedAt ?? null,
		budget: { ...task.budget },
		rejects: task.rejects ?? 0,
		closing: task.closing ? { step: task.closing.step, retries: task.closing.retries } : null,
	};
}


export function emitTask(task: Task, type: string): void {
	deps().emit('hub_task', { type, task: taskView(task) });
}


