/**
 * 计划派生规则（纯函数，不碰 IO）。
 *
 * 状态分三层，**一层都不落盘**：
 *  事实（`task.status` / `task.history`）→ 进度（`plan-progress.ts`）→ 判断（`judgments.jsonl`，
 *  见 `plan-fold.ts` 的 `effectiveAcceptance`）。这里的派生值 = 判断 + 任务事实。
 *
 * 这一层只回答两个问题：
 *  1. 这一步绑了哪些任务？（`taskSideIndex` / `stepTaskIds`，读侧唯一口径）
 *  2. 这些任务 + 这条判断 → 这一步现在什么状态？（`deriveStepStatus`）
 *
 * 绑定的唯一来源是**任务自己记的归属**（`task.planId` + `task.stepId`，`hub_spawn` 写的）：
 * 计划侧不再存 `taskIds`，同一件事只有一份真相，不会出现「计划说绑 A、任务说属于 B」。
 */
import type { PlanStepAcceptanceState, PlanStepStatus } from './plan-fold.ts';

/** 任务 id → 任务状态。找不到的 id 记 `missing`（调用方自己决定怎么展示）。 */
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
 * `planId`/`stepId` 时写的就是这里，计划侧没有第二份绑定。
 */
export type StepTaskIndex = Map<string, readonly string[]>;

/** 建扫描索引的最小任务形状（`planId`/`stepId` 缺一个就不算归属）。 */
export interface BoundTaskRef {
	id: string;
	planId?: string | null;
	stepId?: string | null;
}

/**
 * 任务侧扫描。`stepId` 不在本计划的步骤表里（步骤被删 / 脏数据）不算归属：
 * 读侧不能凭空造出一个不存在的步骤。
 */
export function taskSideIndex(
	plan: { id: string; steps: readonly { id: string }[] },
	tasks: Iterable<BoundTaskRef>,
): StepTaskIndex {
	const stepIds = new Set<string>();
	for (const step of plan.steps) stepIds.add(step.id);
	const index: StepTaskIndex = new Map();
	for (const task of tasks) {
		if (task.planId !== plan.id || !task.stepId || !stepIds.has(task.stepId)) continue;
		const list = index.get(task.stepId);
		if (list) (list as string[]).push(task.id);
		else index.set(task.stepId, [task.id]);
	}
	for (const list of index.values()) (list as string[]).sort();
	return index;
}

/** 一步绑定的任务 id（读侧唯一口径）；没有扫描索引 = 没有任务。 */
export function stepTaskIds(stepId: string, index?: StepTaskIndex): string[] {
	const scanned = index?.get(stepId);
	return scanned ? [...scanned] : [];
}

/**
 * 步骤生效状态 = 判断 + 任务事实。优先级按「最需要人动」排：
 *  - 已移除（软删）：生效 `skipped`（终态，不卡计划状态 / close），判断原样留着；
 *  - 判断是 `waived`（决定不做）且没有活任务 → `skipped`
 *    （**waived 是判断，skipped 是生效状态**，这样计划能收口）；
 *  - 绑了任务：全 done → 判 accepted 才是 done，rejected 是 blocked，没判断是 awaiting_accept；
 *    有 reported → awaiting_accept；有在跑 → running；有停住 / 失败 / 取消 → blocked；
 *  - 没任务（`owner=main` 的 dispatch / accept 这类）：只看判断，accepted → done、
 *    rejected → blocked、pending → pending。
 *
 * 事实比判断强：任务还在跑时，谁判 accepted 都不能把它变成 done——那是把没干完的活写进历史。
 */
export function deriveStepStatus(
	step: { removed?: unknown },
	judgment: PlanStepAcceptanceState,
	ids: readonly string[],
	statuses: TaskStatusLookup,
): PlanStepStatus {
	if (step.removed) return 'skipped';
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

/** 计划状态（没 close 时）：全 done（含 skipped）→ done；有 blocked 且没有 running → blocked；否则 active。 */
export function derivePlanStatus(steps: readonly PlanStepStatus[]): 'active' | 'done' | 'blocked' {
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
