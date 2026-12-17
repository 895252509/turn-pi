/**
 * 权限判定：一个纯函数 `can(principal, action, resource)`。
 *
 * 以前「谁能操作这个任务 / 计划 / 决策」散在 spawn / hub-tools / accept / plan-store 的各自比较里，
 * 每加一个入口都要重新抄一遍。这里只回答「该不该允许」，不做 IO、不读盘、不抛错：
 * 调用方自己查好资源事实（任务 / 计划 / 决策），把事实交给这个函数。
 *
 * 允许矩阵（spec §F）：
 *  - `main`：除普通任务 `accept` 外全部允许（问用户的决策除外：agent 身份不能代答 / 代转）；
 *  - `worker`：自己会话派生的任务（`task.parent.sessionId`：send / cancel / pause / accept /
 *    status）、自己当前执行的任务（`task.sessionId`：report / ask / status）、自己拥有的计划
 *    （`plan.ownerTaskId` 属于自己 task 或自己会话任务）、问/答/转交指向自己的决策；
 *    不能替别人问用户（`to=user`）；
 *  - `system`：只允许 `internal`（internal 任务与自动清理）；
 *  - 普通任务的 `accept`（hub_accept 通过与打回）只允许任务的直接派发会话（main 或 worker，
 *    `caller.sessionId === task.parent.sessionId`）；无归属、跨会话、跨级、自己验自己一律拒绝。
 *    internal 任务只走平台系统自动收尾，不走 hub_accept，普通 caller 不能冒充。
 */
import type { Task } from './task-store.ts';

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
export interface CanTask {
	id?: string | null;
	sessionId?: string | null;
	parent?: { sessionId?: string | null; taskId?: string | null } | null;
	/** 系统内部班次（如记忆压缩）：只走平台 system 自动收尾，不走 hub_accept。 */
	internal?: boolean;
	/** 班次当前任务所属计划归属（spawn 校验「在自己正在执行的 step 下派活」）。 */
	planId?: string | null;
	stepId?: string | null;
}

/** 计划资源（P3 显式清单）：归属只看 `ownerTaskId`。 */
export interface CanPlan {
	id?: string | null;
	ownerTaskId?: string | null;
}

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
	const ownerTaskId = plan.ownerTaskId ?? null;
	if (!ownerTaskId) return false;
	if (principal.taskId && ownerTaskId === principal.taskId) return true;
	if (
		ownerTask &&
		ownerTask.id === ownerTaskId &&
		ownerTask.sessionId &&
		ownerTask.sessionId === principal.sessionId
	) {
		return true;
	}
	return false;
}

/** 自己会话派生的任务（parent.sessionId）：派活者视角的操作。 */
function ownsDerivedTask(principal: Principal, task: CanTask): boolean {
	return Boolean(task.parent?.sessionId && task.parent.sessionId === principal.sessionId);
}

/** 自己当前正在执行的任务（task.sessionId）：执行者视角的操作。 */
function ownsCurrentTask(principal: Principal, task: CanTask): boolean {
	return Boolean(task.sessionId && task.sessionId === principal.sessionId);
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
	// 普通任务的验收（hub_accept 的通过 / 打回）：在 main 通配之前单独收敛。
	// 只认可信 caller 的 sessionId 与 task.parent.sessionId 直接相等；internal 任务走系统自动收尾，不能由普通 caller 接管。
	if (action === 'accept') {
		const task = resource.task;
		if (!task || task.internal === true) return false;
		if (principal.kind !== 'main' && principal.kind !== 'worker') return false;
		const callerSession = typeof principal.sessionId === 'string' ? principal.sessionId : '';
		const parentSession = typeof task.parent?.sessionId === 'string' ? task.parent.sessionId : '';
		if (!callerSession || !parentSession) return false;
		// 自己验自己：执行者会话不能验收自己正在执行的任务（即使畸形数据把 parent 指向自己）。
		if (task.sessionId && task.sessionId === callerSession) return false;
		return parentSession === callerSession;
	}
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

	if (action === 'ask') {
		if (to === 'user') return false;
		if (!task) return false;
		return ownsCurrentTask(principal, task);
	}

	if (action === 'forward') {
		if (to === 'user') return false;
		if (task) return ownsCurrentTask(principal, task);
		return false;
	}

	if (action === 'answer' || action === 'decide') {
		if (task) return ownsCurrentTask(principal, task);
		return false;
	}

	if (action === 'report') {
		if (!task) return false;
		return ownsCurrentTask(principal, task);
	}

	if (action === 'status') {
		if (!task) return false;
		return ownsDerivedTask(principal, task) || ownsCurrentTask(principal, task);
	}

	// 派活者视角的任务动作：send / cancel / pause
	if (task) return ownsDerivedTask(principal, task);
	return false;
}
