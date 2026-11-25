/**
 * 计划派生状态（纯函数，不碰 IO）。
 *
 * 「计划到哪了」以前只有一个来源：主脑手写的 `step.status`。P1 起多了一个**派生值**——
 * 直接看这一步绑定的任务状态算出来。两边并排显示，谁跟谁对不上必须看得见：
 *  - 记录值：`hub_plan update` 写进去的（本阶段仍是唯一写入口）；
 *  - 派生值：任务状态算出来的（不写盘、不覆盖记录值）。
 *
 * override 是「人/主脑明确要盖掉派生值」的唯一通道：必须带 `reason`（为什么盖）和
 * `basedOn`（盖的是哪一版输入）。输入签名一变，override 自动失效，但**记录不删**，
 * 输出里标 `overrideStale: true`——删掉就没人知道曾经有人盖过。
 */
import type { HubPlan, HubPlanStep, PlanStatus, PlanStepStatus } from './plan-store.ts';

/** 派生只看这两件事：这一步绑了哪些任务、这些任务现在什么状态。 */
export interface DeriveStep {
	taskIds?: string[];
	/** 兼容旧数据：只有单个 taskId 时按一个元素读。 */
	taskId?: string | null;
	status?: PlanStepStatus;
	/** `owner=main` 的步骤（dispatch / accept）没有任务，靠「证据 + 显式写过的状态」算完成。 */
	evidence?: string[];
	override?: HubPlanStep['override'];
}

/** 任务 id → 任务状态。找不到的 id 由 `inputSignature` 记成 `missing`。 */
export type TaskStatusLookup = Map<string, string>;

/** in-flight：还在跑 / 在排队 / 在收尾。 */
const RUNNING = new Set(['queued', 'running', 'waiting', 'closing']);
/** 停住了：等决策 / 等加时 / 被重启打断。都算 blocked，不是 done。 */
const STOPPED = new Set(['blocked', 'exhausted', 'interrupted']);
/** 终态且没做成。 */
const FAILED = new Set(['cancelled', 'failed']);

export function taskStatusMap(tasks: Iterable<{ id: string; status: string }>): TaskStatusLookup {
	const map = new Map<string, string>();
	for (const task of tasks) map.set(task.id, task.status);
	return map;
}

function idsOf(step: DeriveStep): string[] {
	if (Array.isArray(step.taskIds)) return step.taskIds;
	return step.taskId ? [step.taskId] : [];
}

/**
 * 输入签名：**写死的算法**，保证任何时候都能复现。
 * `taskIds.map(id => id + ':' + status).sort().join(',')`
 * 任务换了、状态变了、少了一个，签名都不一样；空步骤签名是空串。
 */
export function inputSignature(taskIds: readonly string[], statuses: TaskStatusLookup): string {
	return taskIds
		.map((id) => `${id}:${statuses.get(id) ?? 'missing'}`)
		.sort()
		.join(',');
}

/**
 * 步骤派生值。优先级按「最需要人动」排：
 * 全 done → done；有 reported → awaiting_accept；有在跑 → running；
 * 有停住 → blocked；有失败/取消 → blocked；没任务 → pending。
 *
 * 注意：**派生值永远不返回 `ready`**。ready 是主脑的判断（依赖满足了没有），
 * 任务状态推不出来，硬造一个 ready 只会让「可以开工」变成假信号。
 *
 * `taskIds` 为空的步骤（`owner=main` 的 dispatch / accept）以前恒为 pending，导致
 * git 计划永远派生不出 done。现在：**有证据 + 状态被显式写过**（不是 pending）才算 done；
 * 光把状态写成 done、不附任何可核对的东西，仍然派生 pending——派生值不替主脑站台。
 */
export function deriveStepStatus(step: DeriveStep, statuses: TaskStatusLookup): PlanStepStatus {
	const ids = idsOf(step);
	if (!ids.length) {
		const recorded = step.status ?? 'pending';
		const hasEvidence = Array.isArray(step.evidence) && step.evidence.length > 0;
		return hasEvidence && recorded !== 'pending' ? 'done' : 'pending';
	}
	const states = ids.map((id) => statuses.get(id) ?? 'missing');
	if (states.every((status) => status === 'done')) return 'done';
	if (states.some((status) => status === 'reported')) return 'awaiting_accept';
	if (states.some((status) => RUNNING.has(status))) return 'running';
	if (states.some((status) => STOPPED.has(status))) return 'blocked';
	if (states.some((status) => FAILED.has(status))) return 'blocked';
	return 'pending';
}

/** 计划派生值：全 done（含 skipped）→ done；有 blocked 且没有 running → blocked；否则 active。 */
export function derivePlanStatus(steps: readonly PlanStepStatus[]): PlanStatus {
	if (!steps.length) return 'active';
	if (steps.every((status) => status === 'done' || status === 'skipped')) return 'done';
	if (steps.some((status) => status === 'blocked') && !steps.some((status) => status === 'running')) {
		return 'blocked';
	}
	return 'active';
}

/**
 * 「已完成未关闭」：所有步骤生效值都是 done/skipped，但计划还没 close。
 * 只用于**提示**（read / tree 里的 `[待关闭]`、启动时的一次收件箱汇总）：
 * 关闭永远是显式动作，这里不给任何自动关闭的入口。
 */
export function planNeedsClose(steps: readonly PlanStepStatus[]): boolean {
	return steps.length > 0 && steps.every((status) => status === 'done' || status === 'skipped');
}

export interface EffectiveStepStatus {
	/** 生效值：override 命中就是 override.status，否则是派生值。 */
	status: PlanStepStatus;
	/** 计划文件里手写的值。 */
	recorded: PlanStepStatus;
	/** 任务状态算出来的值。 */
	derived: PlanStepStatus;
	/** 有 override 但 basedOn 跟当前输入签名对不上。 */
	overrideStale: boolean;
	/** 当前输入签名（覆盖判定与审计都用它）。 */
	signature: string;
}

/**
 * 生效状态。override 命中条件只有一个：`override.basedOn === 当前输入签名`。
 * 不命中就回落到派生值，并标 `overrideStale`——记录留着，方便问「谁什么时候盖过、为什么失效了」。
 */
export function effectiveStepStatus(step: DeriveStep, statuses: TaskStatusLookup): EffectiveStepStatus {
	const signature = inputSignature(idsOf(step), statuses);
	const derived = deriveStepStatus(step, statuses);
	const recorded = step.status ?? 'pending';
	const override = step.override;
	if (!override) return { status: derived, recorded, derived, overrideStale: false, signature };
	if (override.basedOn === signature) {
		return { status: override.status, recorded, derived, overrideStale: false, signature };
	}
	return { status: derived, recorded, derived, overrideStale: true, signature };
}

export interface PlanDerivedStatus {
	/** 计划生效状态（按每步的生效值算）。 */
	status: PlanStatus;
	/** 计划手写状态。 */
	recorded: PlanStatus;
	/** 按每步派生值算出来的计划状态（不受 override 影响）。 */
	derived: PlanStatus;
	steps: Map<string, EffectiveStepStatus>;
}

/** 一个计划的所有派生结果；`read` 的并排显示与 tree API 共用。 */
export function planDerivedStatus(plan: HubPlan, statuses: TaskStatusLookup): PlanDerivedStatus {
	const steps = new Map<string, EffectiveStepStatus>();
	for (const step of plan.steps) steps.set(step.id, effectiveStepStatus(step, statuses));
	const effective = [...steps.values()].map((item) => item.status);
	const derived = plan.steps.map((step) => deriveStepStatus(step, statuses));
	return {
		status: derivePlanStatus(effective),
		recorded: plan.status,
		derived: derivePlanStatus(derived),
		steps,
	};
}
