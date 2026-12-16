/**
 * 权限判定：一个纯函数 `can(principal, action, resource)`。
 *
 * 以前「谁能操作这个任务 / 计划 / 决策」散在 spawn / hub-tools / decisions 的各自比较里，
 * 每加一个入口都要重新抄一遍。这里只回答「该不该允许」，不做 IO、不读盘、不抛错：
 * 调用方自己查好资源事实（任务 / 计划 / 决策），把事实交给这个函数。
 *
 * 允许矩阵（spec §F）：
 *  - `main`：全部允许；
 *  - `worker`：自己会话派生的任务（`task.parent.sessionId`）、自己当前执行的任务
 *    （`task.sessionId`）、自己拥有的计划（`ownerTaskId` / 现有 `createdBy` / `parentSessionId`
 *    属于自己会话的等价字段）、问/答/转交指向自己的决策；不能替别人问用户（`to=user`）；
 *  - `system`：只允许 `internal`（internal 任务与自动清理）。
 */
import type { Task } from './task-store.ts';
import type { PlanView } from './plan-store.ts';

export type PrincipalKind = 'main' | 'worker' | 'system';

export interface Principal {
	kind: PrincipalKind;
	sessionId?: string | null;
	taskId?: string | null;
	agent?: string | null;
}

/** 调用方常只带 sessionId；缺 kind 时按 worker（旧守卫都是「会话自己」的口径）。 */
export interface CanCaller {
	sessionId: string;
	kind?: PrincipalKind;
	taskId?: string | null;
	agent?: string | null;
}

export type CanAction =
	| 'spawn'
	| 'status'
	| 'send'
	| 'cancel'
	| 'pause'
	| 'report'
	| 'accept'
	| 'plan'
	| 'ask'
	| 'answer'
	| 'forward'
	| 'decide'
	| 'internal';

/** 任务资源：直接收 Task，也收结构相同的子集（测试 / 过滤时不用造整份任务）。 */
export type CanTask = Pick<Task, 'id' | 'sessionId' | 'parent'> | {
	id?: string | null;
	sessionId?: string | null;
	parent?: { sessionId?: string | null; taskId?: string | null } | null;
};

/** 计划资源：兼容现有 PlanView，也预留 spec §F 的 `ownerTaskId`。 */
export type CanPlan =
	| Pick<PlanView, 'id' | 'parentSessionId' | 'createdBy'>
	| {
			id?: string | null;
			ownerTaskId?: string | null;
			parentSessionId?: string | null;
			createdBy?: { sessionId?: string | null; taskId?: string | null; agent?: string | null } | null;
	  };

export interface CanDecision {
	to?: string | null;
	toSessionId?: string | null;
	from?: { sessionId?: string | null; taskId?: string | null } | null;
}

export interface CanResource {
	task?: CanTask | null;
	plan?: CanPlan | null;
	decision?: CanDecision | null;
	/** 计划归属任务（`plan.ownerTaskId` 对应任务）：调用方查得到时一并给，纯函数不查盘。 */
	ownerTask?: CanTask | null;
	/** 路由目标（ask / forward）：worker 只能 to=parent，main 才可 to=user。 */
	to?: 'parent' | 'user' | null;
}

export function principalOf(caller: CanCaller, fallback: PrincipalKind = 'worker'): Principal {
	const kind = caller.kind ?? fallback;
	return {
		kind,
		sessionId: caller.sessionId,
		taskId: caller.taskId ?? null,
		agent: caller.agent ?? null,
	};
}

function ownsPlan(principal: Principal, plan: CanPlan, ownerTask?: CanTask | null): boolean {
	const ownerTaskId = (plan as { ownerTaskId?: string | null }).ownerTaskId ?? null;
	if (ownerTaskId) {
		if (principal.taskId && ownerTaskId === principal.taskId) return true;
		if (
			ownerTask &&
			ownerTask.id === ownerTaskId &&
			ownerTask.sessionId &&
			ownerTask.sessionId === principal.sessionId
		) {
			return true;
		}
		// ownerTaskId 是别的任务的：不能再靠旧字段兜底（否则「属于自己会话任务」这条会被绕过）。
		return false;
	}
	const createdBy = plan.createdBy ?? null;
	if (createdBy?.taskId && principal.taskId && createdBy.taskId === principal.taskId) return true;
	if (createdBy?.sessionId && createdBy.sessionId === principal.sessionId) return true;
	if (plan.parentSessionId && plan.parentSessionId === principal.sessionId) return true;
	return false;
}

function ownsTask(principal: Principal, task: CanTask): boolean {
	if (task.sessionId && task.sessionId === principal.sessionId) return true;
	if (task.parent?.sessionId && task.parent.sessionId === principal.sessionId) return true;
	return false;
}

function canDecision(principal: Principal, decision: CanDecision): boolean {
	// 问用户的决策 agent 不能代答 / 代转：只有用户通道（调用方在 can 之前按 kind 放行）能处理。
	if (decision.to === 'user') return false;
	if (decision.toSessionId && decision.toSessionId !== principal.sessionId) return false;
	return true;
}

export function can(principal: Principal, action: CanAction, resource: CanResource = {}): boolean {
	// 问用户的决策只能由用户通道回答 / 转交，agent 身份（含主脑会话）一律不能代答。
	if (resource.decision?.to === 'user' && (action === 'answer' || action === 'forward')) return false;
	if (principal.kind === 'main') return true;
	if (principal.kind === 'system') return action === 'internal';

	// worker：internal 一律不做；其余按资源归属判。
	if (action === 'internal') return false;

	const { task, plan, decision, ownerTask, to } = resource;

	if (action === 'spawn' || action === 'plan') {
		if (!plan) return false;
		return ownsPlan(principal, plan, ownerTask);
	}

	// 决策资源优先：answer / decide / forward 都是对某张决策的 ACL。
	if (decision && (action === 'answer' || action === 'decide' || action === 'forward')) {
		return canDecision(principal, decision);
	}

	if (action === 'ask' || action === 'forward') {
		if (to === 'user') return false;
		if (!task) return false;
		return ownsTask(principal, task);
	}

	if (action === 'answer' || action === 'decide') {
		if (task) return ownsTask(principal, task);
		return false;
	}

	// 任务动作：status / send / cancel / pause / report / accept
	if (task) return ownsTask(principal, task);
	return false;
}
