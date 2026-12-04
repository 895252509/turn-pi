/**
 * 计划派生状态（纯函数，不碰 IO）。
 *
 * P3 起状态分三层：事实（task.history）→ 进度（`plan-progress.ts`）→ 判断
 * （`step.judgments` 的最后一条，投影到 `step.acceptance`）。这里的派生值 = 进度 + 判断，**主脑不能再手写 `step.status`**
 * （`hub_plan update status` 报 `E_PLAN_DERIVED`）。
 *
 * override 是 P1 留下的「盖掉派生值」通道：P3 起**只读兼容**，不再接受新写入
 * （新判断走 acceptance）。旧 override 的输入签名一变就失效，但**记录不删**，
 * 输出里标 `overrideStale: true`——删掉就没人知道曾经有人盖过。
 *
 * 这一步绑了哪些任务：读侧走 `stepTaskIds`（唯一口径）——`taskIds` 非空以它为准，
 * 为空则回落任务侧扫描（`task.planId` + `task.stepId`，`hub_spawn` 只写任务不写计划）。
 * 派生 / 进度 / tree / 对账四处共用这一份，别各写一遍。
 */
import type { HubPlan, HubPlanStep, PlanStatus, PlanStepStatus } from './plan-store.ts';

/**
 * 派生只看这两件事：这一步绑了哪些任务、这些任务现在什么状态；再加一个**判断**
 * （`acceptance.state`，P3 起；它是 `judgments` 最后一条的投影）。记录值 `status` 只是展示用的投影，不再参与派生。
 */
export interface DeriveStep {
	/** 步骤 id：只有任务侧扫描（`step.taskIds` 为空）才用到。 */
	id?: string;
	taskIds?: string[];
	/** 兼容旧数据：只有单个 taskId 时按一个元素读。 */
	taskId?: string | null;
	/** 记录值（= 上一次写入时的投影）；不参与派生，`effectiveStepStatus` 拿它做对照。 */
	status?: PlanStepStatus;
	/** 判断层：过没过 / 做不做。没给 = pending（谁都没下判断）。
	 * `waived` = 决定不做：生效状态派生 `skipped`（只要这一步没有活任务）。 */
	acceptance?: { state: 'pending' | 'accepted' | 'rejected' | 'waived' };
	/** 软删（P2）：有值 = 这一步已被 dropStep 移除。移除的步派生 `skipped`（不参与「计划是否全完成」）。 */
	removed?: unknown;
	evidence?: string[];
	override?: HubPlanStep['override'];
}

/** 任务 id → 任务状态。找不到的 id 由 `inputSignature` 记成 `missing`。 */
export type TaskStatusLookup = Map<string, string>;

/** in-flight：还在跑 / 在排队 / 在收尾。 */
const RUNNING = new Set(['queued', 'running', 'waiting', 'closing']);
/** 停住了：等决策 / 等加时 / 被重启打断 / 被暂停冻结。都算 blocked，不是 done。 */
const STOPPED = new Set(['blocked', 'exhausted', 'interrupted', 'paused']);
/**
 * 「停住」的唯一口径（派生 `blocked` 的来源）。
 *
 * 导出的理由：读侧提示（`hub-tools.ts` 的 `hub_plan read`）要在**派生不是 blocked** 的步里
 * 也认出停住的任务（清单 #6：同一步里既有 running 又有 exhausted / interrupted 时，
 * `deriveStepStatus` 先判 running，提示就一条都出不来）。两处各写一份 Set 迟早对不上。
 */
export function isStoppedStatus(status: string): boolean {
	return STOPPED.has(status);
}
/** 终态且没做成。 */
const FAILED = new Set(['cancelled', 'failed']);

export function taskStatusMap(tasks: Iterable<{ id: string; status: string }>): TaskStatusLookup {
	const map = new Map<string, string>();
	for (const task of tasks) map.set(task.id, task.status);
	return map;
}

/**
 * 任务侧扫描索引：`stepId` → 任务 id。
 *
 * 只收**任务自己记着归属**的任务（`task.planId` + `task.stepId`）：`hub_spawn` 带
 * `planId`/`stepId` 时只写任务，不写计划（计划只由主脑和 ad-hoc 路径写），
 * 所以「真计划」的步骤经常 `taskIds` 为空而任务早就在跑。
 */
export type StepTaskIndex = Map<string, readonly string[]>;

/** 建扫描索引的最小任务形状（`planId`/`stepId` 缺一个就不算归属）。 */
export interface BoundTaskRef {
	id: string;
	planId?: string | null;
	stepId?: string | null;
}

/**
 * 任务侧扫描。**显式 `taskIds` 里的任务不算进来**：显式写了就以它为准，
 * 同一件事不能两头都算（否则一个任务会在两个步骤里各计一次）。
 */
export function taskSideIndex(
	plan: { id: string; steps: readonly DeriveStep[] },
	tasks: Iterable<BoundTaskRef>,
): StepTaskIndex {
	const explicit = new Set<string>();
	const stepIds = new Set<string>();
	for (const step of plan.steps) {
		if (step.id) stepIds.add(step.id);
		for (const id of step.taskIds ?? []) explicit.add(id);
	}
	const index: StepTaskIndex = new Map();
	for (const task of tasks) {
		if (task.planId !== plan.id || !task.stepId || !stepIds.has(task.stepId)) continue;
		if (explicit.has(task.id)) continue;
		const list = index.get(task.stepId);
		if (list) (list as string[]).push(task.id);
		else index.set(task.stepId, [task.id]);
	}
	for (const list of index.values()) (list as string[]).sort();
	return index;
}

/**
 * 一步的任务集合（**读侧唯一口径**，派生 / 进度 / tree / 对账都走它）：
 *  - `taskIds` 非空 → 以它为准（显式写了就是显式说了「这一步就这些任务」）；
 *  - 空 → 回落任务侧扫描（`task.planId === plan.id && task.stepId === step.id`）；
 *  - 旧数据只有单个 `taskId` → 按一个元素读。
 */
export function stepTaskIds(step: DeriveStep, index?: StepTaskIndex): string[] {
	if (Array.isArray(step.taskIds) && step.taskIds.length) return step.taskIds;
	if (step.taskId) return [step.taskId];
	const scanned = step.id ? index?.get(step.id) : undefined;
	return scanned ? [...scanned] : [];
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
 * 步骤派生值 = 事实（任务状态） + 判断（acceptance）。优先级按「最需要人动」排：
 *  - 判断是 `waived`（决定不做）且没有活任务 → `skipped`（**waived 是判断，skipped 是生效状态**，
 *    这样 `derivePlanStatus` / `planNeedsClose` 自然把它当终态，计划能收口）；
 *  - 绑了任务：全 done → accepted 才是 done，rejected 是 blocked，没判断是 awaiting_accept；
 *    有 reported → awaiting_accept；有在跑 → running；有停住 / 失败 / 取消 → blocked；
 *  - 没任务（`owner=main` 的 dispatch / accept 这类）：只看判断，accepted → done、
 *    rejected → blocked、pending → pending。
 *
 * 注意：**派生值永远不返回 `ready`**。ready 是主脑对依赖的判断（依赖满足了没有），
 * 任务事实推不出来，硬造一个 ready 只会让「可以开工」变成假信号。
 *
 * 事实比判断强：任务还在跑时，谁判 accepted 都不能把它变成 done——那是把没干完的活写进历史。
 */
export function deriveStepStatus(
	step: DeriveStep,
	statuses: TaskStatusLookup,
	index?: StepTaskIndex,
): PlanStepStatus {
	// 已移除（软删，P2）：这一步已经不在范围内了 → 生效 `skipped`（终态，不卡 derivePlanStatus / close）。
	// 判断日志原样留着（账本不可改），只是不再参与「计划完成了吗」。
	if (step.removed) return 'skipped';
	const judgment = step.acceptance?.state ?? 'pending';
	const ids = stepTaskIds(step, index);
	const states = ids.map((id) => statuses.get(id) ?? 'missing');
	// waived = 决定不做：没有活任务（在跑 / 待验收）时生效成 skipped。
	// 事实比判断强：活任务还在跑就等它收口，不能把没干完的活写成 skipped。
	if (judgment === 'waived' && !states.some((status) => RUNNING.has(status) || status === 'reported')) {
		return 'skipped';
	}
	if (!ids.length) {
		if (judgment === 'accepted') return 'done';
		if (judgment === 'rejected') return 'blocked';
		return 'pending';
	}
	if (states.every((status) => status === 'done')) {
		if (judgment === 'accepted') return 'done';
		if (judgment === 'rejected') return 'blocked';
		return 'awaiting_accept';
	}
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
export function effectiveStepStatus(
	step: DeriveStep,
	statuses: TaskStatusLookup,
	index?: StepTaskIndex,
): EffectiveStepStatus {
	const signature = inputSignature(stepTaskIds(step, index), statuses);
	const derived = deriveStepStatus(step, statuses, index);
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

/**
 * 一个计划的所有派生结果；`read` 的并排显示与 tree API 共用。
 *
 * `index` 是任务侧扫描结果（`taskSideIndex`）：不给就只看 `step.taskIds`——
 * 读路径一定要给，否则 `taskIds` 为空的步骤会一直派生成 pending。
 */
export function planDerivedStatus(
	plan: HubPlan,
	statuses: TaskStatusLookup,
	index?: StepTaskIndex,
): PlanDerivedStatus {
	const steps = new Map<string, EffectiveStepStatus>();
	for (const step of plan.steps) steps.set(step.id, effectiveStepStatus(step, statuses, index));
	const effective = [...steps.values()].map((item) => item.status);
	const derived = plan.steps.map((step) => deriveStepStatus(step, statuses, index));
	return {
		status: derivePlanStatus(effective),
		recorded: plan.status,
		derived: derivePlanStatus(derived),
		steps,
	};
}
