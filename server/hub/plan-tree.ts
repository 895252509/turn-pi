/**
 * 计划树（只读）：把「父计划 → 步骤 → 子计划」拼成一棵能一眼看完的树。
 *
 * 组装是纯函数（`assemblePlanTree`），IO 只在 `readPlanTree` 里发生；这样测试不用起服务。
 * 树里每个状态都是**fold 出来的生效值**（`plan-fold.ts`），不另算一份、也没有「记录值」可比：
 * 计划 / 步骤的状态都只有这一个来源。
 *
 * 不写盘、不改任何状态：它只是观察窗口。
 */
import type { PlanClose, PlanContext, PlanCreatedBy, PlanStatus, PlanStepStatus } from './plan-fold.ts';
import type { HubPlan } from './plan-store.ts';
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
}

export interface PlanTreeStep {
	id: string;
	title: string;
	kind: HubPlan['steps'][number]['kind'];
	owner: HubPlan['steps'][number]['owner'];
	/** 生效状态（fold 出来的）。 */
	status: PlanStepStatus;
	tasks: PlanTreeTask[];
	/** 挂在这个步骤下的子计划。 */
	plans: PlanTreeNode[];
}

export interface PlanTreeNode {
	id: string;
	goal: string;
	/** 计划状态（fold 出来的：close.outcome 或每步生效值）。 */
	status: PlanStatus;
	parentPlanId: string | null;
	parentStepId: string | null;
	rootPlanId: string;
	createdBy: PlanCreatedBy | null;
	/** 终态（关了就是历史，只读）；`null` = 还活着。 */
	close: PlanClose | null;
	closed: boolean;
	/** 所有步骤都是终态但还没关：`[待关闭]`（只提示，不自动关）。 */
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

	const included = (plan: HubPlan): boolean => {
		if (options.includeDone) return true;
		// 关了的计划是历史：默认不进树，显式 includeDone=1 才给。
		if (plan.close) return false;
		return plan.status !== 'done';
	};

	const build = (plan: HubPlan, depth: number): PlanTreeNode | null => {
		if (depth > MAX_TREE_DEPTH || !included(plan)) return null;
		const nested = childrenOf.get(plan.id) ?? [];
		const children = nested.map((child) => build(child, depth + 1)).filter((node): node is PlanTreeNode => Boolean(node));
		const byStep = new Map<string, PlanTreeNode[]>();
		const orphans: PlanTreeNode[] = [];
		for (const child of children) {
			const stepId = byId.get(child.id)?.parentStepId ?? child.parentStepId;
			if (stepId && plan.steps.some((step) => step.id === stepId)) {
				const list = byStep.get(stepId) ?? [];
				list.push(child);
				byStep.set(stepId, list);
			} else {
				orphans.push(child);
			}
		}
		const steps: PlanTreeStep[] = plan.steps.map((step) => ({
			id: step.id,
			title: step.title,
			kind: step.kind,
			owner: step.owner,
			status: step.status,
			tasks: step.taskIds.map((id) => {
				const task = taskById.get(id);
				if (!task) return { id, agent: '', status: 'missing', tokens: null, worktreeId: null, activeMs: 0 };
				return task;
			}),
			plans: byStep.get(step.id) ?? [],
		}));
		return {
			id: plan.id,
			goal: plan.goal,
			status: plan.status,
			parentPlanId: plan.parentPlanId,
			parentStepId: plan.parentStepId,
			rootPlanId: plan.rootPlanId,
			createdBy: plan.createdBy,
			close: plan.close,
			closed: Boolean(plan.close),
			needsClose: plan.needsClose,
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
	};
}
