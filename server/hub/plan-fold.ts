/**
 * 计划视图层（P3 显式清单）：`plan.json` 就是唯一真相，状态只看 `doneAt` / `cancelledAt`。
 *
 * 不再有 judgments.jsonl、rev、派生步骤状态：步骤做没做完由显式字段回答；
 * 这里只把「任务侧归属（`task.planId` + `task.stepId`）」投影成 `taskIds`，
 * 供读侧展示、done/close 检查与对账共用。纯函数、零 IO。
 */
import type { TaskHistoryEntry } from './task-store.ts';
import type { PlanCleanupSummary } from './plan-resources.ts';

export type PlanDelivery = 'git' | 'shared';
export type PlanOutcome = 'done' | 'blocked' | 'cancelled';
export type PlanClosedBy = 'main' | 'user' | 'worker';
export type PlanStepOwner = 'main' | 'worker' | 'system';
export type PlanStatus = 'active' | 'done' | 'blocked' | 'cancelled';
export type PlanStepStatus = 'pending' | 'done' | 'cancelled';

const DELIVERIES: readonly PlanDelivery[] = ['git', 'shared'];
const OUTCOMES: readonly PlanOutcome[] = ['done', 'blocked', 'cancelled'];
const OWNERS: readonly PlanStepOwner[] = ['main', 'worker', 'system'];

export function isPlanDelivery(value: unknown): value is PlanDelivery {
	return typeof value === 'string' && (DELIVERIES as readonly string[]).includes(value);
}

export function isPlanOutcome(value: unknown): value is PlanOutcome {
	return typeof value === 'string' && (OUTCOMES as readonly string[]).includes(value);
}

export function isPlanStepOwner(value: unknown): value is PlanStepOwner {
	return typeof value === 'string' && (OWNERS as readonly string[]).includes(value);
}

/** 一步：显式清单字段。`doneAt` / `cancelledAt` 有值即终态，空值即未终态。 */
export interface PlanStep {
	id: string;
	title: string;
	owner: PlanStepOwner;
	verify: string;
	dependsOn: string[];
	note: string;
	doneAt: number | null;
	cancelledAt: number | null;
}

export interface PlanClosed {
	outcome: PlanOutcome;
	reason: string;
	at: number;
	by: PlanClosedBy;
}

/** `plan.json` 的结构（规范字段顺序）。 */
export interface PlanStructure {
	id: string;
	goal: string;
	ownerTaskId: string | null;
	delivery: PlanDelivery;
	steps: PlanStep[];
	closed: PlanClosed | null;
	supersedesPlanId: string | null;
	createdAt: number;
	updatedAt: number;
}

/** 子计划引用：由 `ownerTaskId → 任务所属 (planId, stepId)` 推导，不落盘。 */
export interface PlanChildRef {
	planId: string;
	ownerTaskId: string;
	/** 拥有子计划的任务挂在哪一步（查不到任务就是 null）。 */
	stepId: string | null;
	closed: boolean;
}

export interface PlanViewStep extends PlanStep {
	status: PlanStepStatus;
	/** 任务侧归属（`task.planId` + `task.stepId`），排好序。 */
	taskIds: string[];
	/**
	 * 这一步上仍在活动（未落地：非 done/failed/cancelled）的任务 id，完整投影自全部任务，
	 * 不受任务列表分页影响；是 `taskIds` 的子集。页面展示状态以 `doneAt`/`cancelledAt` 优先，
	 * 未显式终结时看这里是否有活动任务。
	 */
	activeTaskIds: string[];
}

export interface PlanView extends PlanStructure {
	status: PlanStatus;
	/** 向后兼容旧读侧字段名：与 `closed` 同值（null = 未关闭）。 */
	close: PlanClosed | null;
	isClosed: boolean;
	steps: PlanViewStep[];
	progress: { done: number; total: number };
	needsClose: boolean;
	children: PlanChildRef[];
	/** 关闭/清理审计摘要（侧车 plans/<id>/cleanup.json；不写进 plan.json，旧数据缺省即无）。 */
	cleanup?: PlanCleanupSummary;
}

export function isPlanClosed(plan: { closed?: PlanClosed | null; close?: PlanClosed | null }): boolean {
	return Boolean(plan.closed ?? plan.close);
}

export function planStepStatus(step: Pick<PlanStep, 'doneAt' | 'cancelledAt'>): PlanStepStatus {
	if (step.doneAt) return 'done';
	if (step.cancelledAt) return 'cancelled';
	return 'pending';
}

export function isStepTerminal(step: Pick<PlanStep, 'doneAt' | 'cancelledAt'>): boolean {
	return Boolean(step.doneAt || step.cancelledAt);
}

export interface PlanTaskFact {
	id: string;
	status: string;
	/** fold 的落地结果；有值即终态（正常与 status 的三种终态同步）。 */
	final?: string | null;
	planId?: string | null;
	stepId?: string | null;
	history?: readonly TaskHistoryEntry[];
}

const TERMINAL_TASK_STATUSES = new Set(['done', 'failed', 'cancelled']);

function isActiveTaskFact(task: PlanTaskFact): boolean {
	if (!task || !task.status) return false;
	if (task.final) return false;
	return !TERMINAL_TASK_STATUSES.has(task.status);
}

export interface FoldInput {
	structure: PlanStructure;
	tasks: readonly PlanTaskFact[];
	children?: readonly PlanChildRef[];
}

/** 纯投影：结构 + 任务事实 → 视图。状态只看 `doneAt` / `cancelledAt`，不派生别的步骤状态。 */
export function foldPlan(input: FoldInput): PlanView {
	const { structure, tasks } = input;
	const byStep = new Map<string, string[]>();
	const activeByStep = new Map<string, string[]>();
	for (const step of structure.steps) {
		byStep.set(step.id, []);
		activeByStep.set(step.id, []);
	}
	for (const task of tasks) {
		if (task.planId !== structure.id || !task.stepId) continue;
		const bucket = byStep.get(task.stepId);
		if (!bucket) continue;
		bucket.push(task.id);
		if (isActiveTaskFact(task)) activeByStep.get(task.stepId)!.push(task.id);
	}
	for (const bucket of byStep.values()) bucket.sort();
	for (const bucket of activeByStep.values()) bucket.sort();
	const steps: PlanViewStep[] = structure.steps.map((step) => ({
		...step,
		dependsOn: [...step.dependsOn],
		status: planStepStatus(step),
		taskIds: byStep.get(step.id) ?? [],
		activeTaskIds: activeByStep.get(step.id) ?? [],
	}));
	const live = steps.length;
	const done = steps.filter((step) => step.status === 'done').length;
	const total = live;
	const closed = structure.closed;
	const status: PlanStatus = closed ? closed.outcome : 'active';
	return {
		...structure,
		ownerTaskId: structure.ownerTaskId,
		steps,
		closed,
		close: closed,
		status,
		isClosed: Boolean(closed),
		progress: { done, total },
		needsClose: !closed && total > 0 && steps.every((step) => isStepTerminal(step)),
		children: [...(input.children ?? [])],
	};
}
