/**
 * 任务的对外视图与 SSE 广播（S7 顺带从 spawn.ts 抽出）。
 *
 * 为什么不留在 spawn.ts：决策流程（decisions-flow.ts）、收尾流水线都要发同一种 `hub_task`
 * 事件；谁需要谁 import spawn 就会成环。视图是纯派生，放这里两边都能用。
 *
 * P1 最小核心：视图跟着 fold 的新模型走——公开 7 状态 + `waitingFor` + `closing` / `interrupted`
 * 内部标记 + `final`（落地结果）；旧的 debt / exec / outcome 判定语义 / budget / paused* /
 * waitingOn 字段全部删除（`outcome` 只剩「worker 交卷自述」这一栏，`final` 是 fold 现算的落地）。
 */
import { deps } from './contracts.ts';
// 计时口径从纯函数模块取：不反向 import task-store 的运行期符号（那会成环）。
import { activeMsOf } from './timer.ts';
import type {
	Task,
	TaskDelivery,
	TaskIsolation,
	TaskOutcome,
	TaskStage,
	TaskStatus,
	TaskUsage,
	TaskWaitingFor,
} from './task-store.ts';

export interface TaskView {
	id: string;
	title: string;
	status: TaskStatus;
	agent: string;
	sessionId: string | null;
	parent: { sessionId: string; taskId: string | null; agent: string | null; domain: string | null };
	internal: boolean;
	depth: number;
	delivery: TaskDelivery;
	stage: TaskStage;
	planId: string | null;
	stepId: string | null;
	workspaceId: string | null;
	worktreeId: string | null;
	isolation: TaskIsolation;
	/** 在等谁做什么（fold 的 `waitingFor`）；null = 不在等。 */
	waitingFor: TaskWaitingFor | null;
	createdAt: number;
	startedAt: number | null;
	endedAt: number | null;
	usage: TaskUsage;
	/** 活干得怎么样（worker 交卷时自述的那一栏）；**不是**落地结果，别拿它判「结束没结束」。 */
	outcome: TaskOutcome | null;
	/**
	 * fold 的落地结果（`done` / `failed` / `cancelled`）；null = 还没落地。判「结束没结束」读它。
	 */
	final: 'done' | 'failed' | 'cancelled' | null;
	/** 内部标记：收尾流水线中（公开仍是 `running`）。 */
	closing: boolean;
	/** 内部标记：被重启打断、待续跑（公开仍是 `waiting`）。 */
	interrupted: boolean;
	/** 依据行：哪几条事件决定了当前情形 / 落地（`event` 是 `.jsonl` 的行号）。 */
	why: { facts: { event: number; kind: string; effect: string }[]; summary: string };
	error: string | null;
	/**
	 * 真正在跑的累计时长：UI 用它显示「已跑」，不是墙钟。
	 * 口径是 `activeMsOf`（已结算 + 当前在飞这一轮）；P1 起 `activeMs` 只累计轮次。
	 */
	activeMs: number;
	/**
	 * 轮次计时有没有真的量到过：`false` = 没挂上 / 没记到（`activeMs` 的 0 是没测到）；
	 * `null` = 老任务不知道。新增字段，老前端忽略它不影响。
	 */
	timerAttached: boolean | null;
	/** 被打回重做的次数。 */
	rejects: number;
}

/** `now` 只在「当前在飞这一轮」进入 `activeMs` 时需要；不传就是现在（同一批视图共用一个时刻）。 */
export function taskView(task: Task, now = Date.now()): TaskView {
	const final = task.status === 'done' || task.status === 'failed' || task.status === 'cancelled' ? task.status : null;
	return {
		id: task.id,
		title: task.title,
		status: task.status,
		agent: task.agent,
		sessionId: task.sessionId,
		parent: { ...task.parent },
		internal: task.internal === true,
		depth: task.depth,
		delivery: task.delivery,
		stage: task.stage,
		planId: task.planId,
		stepId: task.stepId,
		workspaceId: task.workspaceId,
		worktreeId: task.worktreeId,
		isolation: { ...task.isolation },
		waitingFor: task.waitingFor ? { ...task.waitingFor } : null,
		createdAt: task.createdAt,
		startedAt: task.startedAt,
		endedAt: task.endedAt,
		usage: { ...task.usage },
		outcome: task.result?.outcome ?? null,
		final,
		closing: task.closing,
		interrupted: task.interrupted,
		why: { facts: task.why.facts.map((fact) => ({ ...fact })), summary: task.why.summary },
		error: task.error,
		activeMs: activeMsOf(task, now),
		timerAttached: task.timerAttached ?? null,
		rejects: task.rejects ?? 0,
	};
}


export function emitTask(task: Task, type: string): void {
	deps().emit('hub_task', { type, task: taskView(task) });
}