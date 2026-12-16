/**
 * 取消级联（P3 显式清单版）：任务取消 / 计划取消时，不让派生出来的活变成孤儿。
 *
 *  - `hub_cancel(task)`：取消该任务及其后代；递归关闭后代任务名下的活跃计划为 cancelled；
 *    计划 step 保留不动。
 *  - `hub_plan cancel step` / `close cancelled`：取消未终态任务并递归关闭子计划为 cancelled。
 *
 * 父子关系改由 `plan.ownerTaskId → 任务所属 (planId, stepId)` 推导，不再看 parentPlanId / createdBy。
 */
import { deps } from './contracts.ts';
import { listPlans, rawClosePlanCancelled } from './plan-store.ts';
import type { PlanClosedBy } from './plan-store.ts';
import { listTasks, transition } from './task-store.ts';
import type { Task } from './task-store.ts';
import { recordUnreportedAndMove } from './fork-merge.ts';
import { CANCELLED_DID } from './memory.ts';
import { isTerminal } from './task-store.ts';

function warn(message: string): void {
	process.stderr.write(`[hub] ${message}\n`);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export interface CascadeHooks {
	stopSession(sessionId: string, abort: boolean): Promise<void>;
}

export interface CascadeResult {
	plans: string[];
	tasks: number;
	skipped: number;
}

export function cancelCascadeEnabled(): boolean {
	return process.env.PI_HUB_CANCEL_CASCADE !== '0';
}

function defaultHooks(): CascadeHooks {
	return {
		stopSession: async (sessionId, abort) => {
			try {
				const { registry } = deps();
				const chat = registry.find(sessionId);
				if (!chat) return;
				if (abort && chat.busy) await chat.abort().catch(() => undefined);
				chat.setHubLocked?.(false);
			} catch {
				// 没 initHub 的测试环境：没有会话可停。
			}
		},
	};
}

export interface CascadeOptions {
	by?: PlanClosedBy;
	now?: number;
	hooks?: CascadeHooks;
	reasonRef?: string;
	/** 这些任务已经被取消（例如 hub_cancel 的根任务），不再重复落状态、不计入 tasks。 */
	skipCancelIds?: ReadonlySet<string>;
}

/**
 * 统一编排：从 seed 任务出发，沿「任务后代（parent.taskId）」和「任务名下的计划（ownerTaskId）」
 * 双向递归，直到没有新任务 / 计划。任务终态只写 cancelled；计划只写 closed=cancelled。
 */
export async function cascadeTasksAndPlans(
	seedTaskIds: readonly string[],
	reason: string,
	options: CascadeOptions = {},
): Promise<CascadeResult> {
	const result: CascadeResult = { plans: [], tasks: 0, skipped: 0 };
	if (!cancelCascadeEnabled()) return result;
	const hooks = options.hooks ?? defaultHooks();
	const by: PlanClosedBy = options.by ?? 'main';
	const now = options.now ?? Date.now();
	const reasonText = String(reason ?? '').trim() || '级联取消';
	const skipCancel = options.skipCancelIds ?? new Set<string>();

	const allTasks = await listTasks({ limit: 100_000 });
	const taskById = new Map(allTasks.map((task) => [task.id, task] as const));
	const childrenByParent = new Map<string, Task[]>();
	for (const task of allTasks) {
		const parentId = task.parent.taskId;
		if (!parentId) continue;
		const list = childrenByParent.get(parentId) ?? [];
		list.push(task);
		childrenByParent.set(parentId, list);
	}
	const plans = await listPlans({ limit: 100_000 });
	const planById = new Map(plans.map((plan) => [plan.id, plan] as const));

	const visitedTasks = new Set<string>();
	const visitedPlans = new Set<string>();
	const taskQueue: string[] = [...seedTaskIds];
	const planQueue: string[] = [];

	while (taskQueue.length || planQueue.length) {
		while (taskQueue.length) {
			const id = taskQueue.shift()!;
			if (visitedTasks.has(id)) continue;
			visitedTasks.add(id);
			const task = taskById.get(id);
			if (!task) continue;
			if (!isTerminal(task) && !skipCancel.has(id)) {
				try {
					if (task.sessionId) {
						await hooks.stopSession(task.sessionId, task.status === 'running').catch(() => undefined);
					}
					const cancelled = await transition(
						task.id,
						'cancelled',
						{ error: null },
						now,
						{
							by: 'system',
							ref: options.reasonRef ?? `cascade:${id}`,
							reason: reasonText,
						},
					);
					await recordUnreportedAndMove(cancelled, CANCELLED_DID).catch(() => undefined);
					result.tasks += 1;
				} catch (error) {
					warn(`级联取消 ${task.id} 失败（${task.status}）：${errorText(error)}`);
					result.skipped += 1;
				}
			} else if (isTerminal(task) && !skipCancel.has(id)) {
				result.skipped += 1;
			}
			for (const child of childrenByParent.get(task.id) ?? []) taskQueue.push(child.id);
			for (const plan of plans) {
				if (plan.ownerTaskId !== task.id) continue;
				if (!visitedPlans.has(plan.id)) planQueue.push(plan.id);
			}
		}
		while (planQueue.length) {
			const planId = planQueue.shift()!;
			if (visitedPlans.has(planId)) continue;
			visitedPlans.add(planId);
			const plan = planById.get(planId);
			if (!plan) continue;
			// 已经关闭的计划（例如 done）不碰它的任务；只有开着的计划才被级联关闭。
			if (plan.isClosed) continue;
			const changed = await rawClosePlanCancelled(planId, reasonText, by, now).catch((error) => {
				warn(`级联关闭计划 ${planId} 失败：${errorText(error)}`);
				return false;
			});
			if (!changed) continue;
			result.plans.push(planId);
			for (const task of allTasks) {
				if (task.planId === planId) taskQueue.push(task.id);
			}
		}
	}
	return result;
}

/**
 * 任务取消级联入口（`cancelTask` 调）：根任务已经落成 cancelled；
 * 这里处理后代的取消与后代任务名下活跃计划的递归关闭。
 */
export async function cascadeCancel(
	root: Task,
	reason: string,
	hooks: CascadeHooks,
): Promise<CascadeResult> {
	if (!cancelCascadeEnabled()) return { plans: [], tasks: 0, skipped: 0 };
	if (!root.id) return { plans: [], tasks: 0, skipped: 0 };
	return cascadeTasksAndPlans([root.id], reason, {
		hooks,
		by: 'main',
		reasonRef: `cascade:${root.id}`,
		skipCancelIds: new Set([root.id]),
	});
}
