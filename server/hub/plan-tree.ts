/**
 * 计划树（只读）：把「父计划 → 步骤 → 子计划」拼成一棵能一眼看完的树。
 *
 * 组装是纯函数（`assemblePlanTree`），IO 只在 `readPlanTree` 里发生；这样测试不用起服务。
 * 树里每个状态都是**派生值**（另附 `recordedStatus`），因为主脑手写的状态和任务现实
 * 经常差一截——树是给人看「到底到哪了」的，不是给主脑记账。
 *
 * 不写盘、不改任何状态：P1 阶段它只是观察窗口（P2 才讨论强制依赖）。
 */
import { planDerivedStatus, planNeedsClose, stepTaskIds, taskSideIndex } from './plan-derive.ts';
import type { PlanClose, PlanContext, HubPlan, HubPlanStep, PlanCreatedBy, PlanStatus, PlanStepStatus } from './plan-store.ts';
import { listPlans } from './plan-store.ts';
import { activeMsOf, listTasks } from './task-store.ts';
import type { Task } from './task-store.ts';

export interface PlanTreeTask {
	id: string;
	agent: string;
	status: string;
	/** 累计 token；null = 还没有可信数字。 */
	tokens: number | null;
	worktreeId: string | null;
	activeMs: number;
	/** 任务侧归属（`hub_spawn` 带 planId/stepId 时只写这里）：显式 taskIds 为空时靠它认领。 */
	planId?: string | null;
	stepId?: string | null;
}

export interface PlanTreeStep {
	id: string;
	title: string;
	kind: HubPlanStep['kind'];
	owner: HubPlanStep['owner'];
	/** 生效状态（override 命中就用 override，否则派生）。 */
	status: PlanStepStatus;
	/** 计划文件里手写的状态。 */
	recordedStatus: PlanStepStatus;
	/** 任务状态算出来的状态（不受 override 影响）。 */
	derivedStatus: PlanStepStatus;
	overrideStale: boolean;
	tasks: PlanTreeTask[];
	/** 挂在这个步骤下的子计划。 */
	plans: PlanTreeNode[];
}

export interface PlanTreeNode {
	id: string;
	goal: string;
	/** 派生状态（按每步生效值算）。 */
	status: PlanStatus;
	recordedStatus: PlanStatus;
	parentPlanId: string | null;
	parentStepId: string | null;
	rootPlanId: string;
	createdBy: PlanCreatedBy | null;
	/** 终态（关了就是历史，只读）；`null` = 还活着。 */
	close: PlanClose | null;
	closed: boolean;
	/** 所有步骤生效值都是 done/skipped 但还没关：`[待关闭]`（只提示，不自动关）。 */
	needsClose: boolean;
	/** 历史链接：本计划接替了哪些已关闭的计划（不是子节点，不进父子递归）。 */
	history: string[];
	/** 上下文摘要：树里不铺全量字段，只说清「在哪儿、基于哪个 commit、能多深」。 */
	context: Pick<PlanContext, 'workspaceId' | 'delivery' | 'baseCommit' | 'isolation' | 'depth' | 'maxFanout'> | null;
	steps: PlanTreeStep[];
	/** 挂不回任何步骤的子计划（缺 parentStepId / 步骤已被删）——不丢，放在这里。 */
	plans: PlanTreeNode[];
}

export interface PlanTree {
	plans: PlanTreeNode[];
}

export interface AssembleTreeOptions {
	/** 只看这棵树（含它自己的子计划）。 */
	rootPlanId?: string;
	/** 默认不输出派生为 done 的计划；显式要才给。 */
	includeDone?: boolean;
}

/** 组装用得到的最小任务形状（fake 数据直接喂，不碰状态机）。 */
export type TreeTaskInput = PlanTreeTask;

const MAX_TREE_DEPTH = 20;

/**
 * 纯组装。父子关系只看 `parentPlanId` / `parentStepId`，不看 rootPlanId 递归：
 * rootPlanId 是创建时存下的快照，这里只用来过滤。
 */
export function assemblePlanTree(
	plans: readonly HubPlan[],
	tasks: readonly TreeTaskInput[],
	options: AssembleTreeOptions = {},
): PlanTree {
	const byId = new Map(plans.map((plan) => [plan.id, plan]));
	const taskById = new Map(tasks.map((task) => [task.id, task]));
	const statuses = new Map(tasks.map((task) => [task.id, task.status]));

	const sorted = [...plans].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
	const childrenOf = new Map<string, HubPlan[]>();
	const roots: HubPlan[] = [];
	for (const plan of sorted) {
		const parent = plan.parentPlanId ? byId.get(plan.parentPlanId) : undefined;
		if (!parent) {
			roots.push(plan);
			continue;
		}
		const list = childrenOf.get(parent.id) ?? [];
		list.push(plan);
		childrenOf.set(parent.id, list);
	}

	// 步骤的任务集合：显式 taskIds 优先，空则回落任务侧扫描（与 read / 派生同一口径）。
	// 每个计划算一次就记下来：过滤（included）与组装（build）必须看同一份。
	const indexByPlan = new Map<string, ReturnType<typeof taskSideIndex>>();
	const stepIndexOf = (plan: HubPlan) => {
		let index = indexByPlan.get(plan.id);
		if (!index) {
			index = taskSideIndex(plan, tasks);
			indexByPlan.set(plan.id, index);
		}
		return index;
	};

	const included = (plan: HubPlan): boolean => {
		if (options.includeDone) return true;
		// 关了的计划是历史：默认不进树，显式 includeDone=1 才给。
		if (plan.close) return false;
		const derived = planDerivedStatus(plan, statuses, stepIndexOf(plan));
		return derived.status !== 'done';
	};

	const build = (plan: HubPlan, depth: number): PlanTreeNode | null => {
		if (depth > MAX_TREE_DEPTH || !included(plan)) return null;
		const stepIds = stepIndexOf(plan);
		const derived = planDerivedStatus(plan, statuses, stepIds);
		const nested = childrenOf.get(plan.id) ?? [];
		const children = nested.map((child) => build(child, depth + 1)).filter((node): node is PlanTreeNode => Boolean(node));
		const byStep = new Map<string, PlanTreeNode[]>();
		const orphans: PlanTreeNode[] = [];
		for (const child of children) {
			const childPlan = byId.get(child.id);
			const stepId = childPlan?.parentStepId ?? child.parentStepId;
			if (stepId && plan.steps.some((step) => step.id === stepId)) {
				const list = byStep.get(stepId) ?? [];
				list.push(child);
				byStep.set(stepId, list);
			} else {
				orphans.push(child);
			}
		}
		const steps: PlanTreeStep[] = plan.steps.map((step) => {
			const effective = derived.steps.get(step.id);
			return {
				id: step.id,
				title: step.title,
				kind: step.kind,
				owner: step.owner,
				status: effective?.status ?? 'pending',
				recordedStatus: step.status,
				derivedStatus: effective?.derived ?? 'pending',
				overrideStale: effective?.overrideStale ?? false,
				tasks: stepTaskIds(step, stepIds).map((id) => {
					const task = taskById.get(id);
					if (!task) return { id, agent: '', status: 'missing', tokens: null, worktreeId: null, activeMs: 0 };
					return task;
				}),
				plans: byStep.get(step.id) ?? [],
			};
		});
		return {
			id: plan.id,
			goal: plan.goal,
			status: derived.status,
			recordedStatus: derived.recorded,
			parentPlanId: plan.parentPlanId,
			parentStepId: plan.parentStepId,
			rootPlanId: plan.rootPlanId,
			createdBy: plan.createdBy,
			close: plan.close,
			closed: Boolean(plan.close),
			needsClose:
				!plan.close && planNeedsClose([...derived.steps.values()].map((item) => item.status)),
			history: plan.supersedesPlanId ? [plan.supersedesPlanId] : [],
			context: plan.context
				? {
						workspaceId: plan.context.workspaceId,
						delivery: plan.context.delivery,
						baseCommit: plan.context.baseCommit,
						isolation: plan.context.isolation,
						depth: plan.context.depth,
						maxFanout: plan.context.maxFanout,
					}
				: null,
			steps,
			plans: orphans,
		};
	};

	const requested = options.rootPlanId ? byId.get(options.rootPlanId) : undefined;
	if (options.rootPlanId && !requested) return { plans: [] };
	const top = requested ? [requested] : roots;
	return {
		plans: top.map((plan) => build(plan, 0)).filter((node): node is PlanTreeNode => Boolean(node)),
	};
}

/**
 * 读盘组装。只读：`listPlans` / `listTasks` 都不改状态。
 * 默认最多 500 个计划、1000 个任务——树是给人看的，不是分页接口。
 */
export async function readPlanTree(options: AssembleTreeOptions = {}): Promise<PlanTree> {
	const now = Date.now();
	const [plans, tasks] = await Promise.all([listPlans({ limit: 500 }), listTasks({ limit: 1000 })]);
	return assemblePlanTree(plans, tasks.map((task) => taskOf(task, now)), { ...options });
}

function taskOf(task: Task, now: number): PlanTreeTask {
	return {
		id: task.id,
		agent: task.agent,
		status: task.status,
		tokens: task.usage?.tokens ?? null,
		worktreeId: task.worktreeId,
		activeMs: activeMsOf(task, now),
		planId: task.planId,
		stepId: task.stepId,
	};
}
