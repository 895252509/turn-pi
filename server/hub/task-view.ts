/**
 * 任务的对外视图与 SSE 广播（S7 顺带从 spawn.ts 抽出）。
 *
 * 为什么不留在 spawn.ts：预算超时（budget.ts）、决策流程（decisions-flow.ts）、
 * 收尾流水线都要发同一种 `hub_task` 事件；谁需要谁 import spawn 就会成环。
 * 视图是纯派生，放这里两边都能用。
 */
import { deps } from './contracts.ts';
import type { Task, TaskIsolation, TaskOutcome, TaskStatus, TaskUsage, TaskWaitingOn } from './task-store.ts';

export interface TaskView {
	id: string;
	title: string;
	status: TaskStatus;
	agent: string;
	sessionId: string | null;
	parent: { sessionId: string; taskId: string | null; agent: string | null; domain: string | null };
	depth: number;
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
}

export function taskView(task: Task): TaskView {
	return {
		id: task.id,
		title: task.title,
		status: task.status,
		agent: task.agent,
		sessionId: task.sessionId,
		parent: { ...task.parent },
		depth: task.depth,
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
	};
}


export function emitTask(task: Task, type: string): void {
	deps().emit('hub_task', { type, task: taskView(task) });
}


