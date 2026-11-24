/**
 * 计划 / 任务对账（只读）。
 *
 * 计划是主脑亲手写的检查清单，任务是状态机跑的；两者是**两套真相**——这是有意的
 * （计划只有一个写者，工具不替主脑改计划）。代价是它们会对不上：step 写着
 * `awaiting_accept`，任务其实早就 `running` 了；step 标了 `done`，任务还在跑。
 * 以前这种偏差只能靠主脑每次 `hub_status` + `hub_plan read` 自己心算，算漏了
 * Hub 页上就会留着一张「4/5」的假进度。
 *
 * 这里不做自动修正（那会破坏「计划只有一个写者」），只把差异摆出来。
 */
import type { HubPlan, HubPlanStep } from './plan-store.ts';
import { getTask, isTerminal } from './task-store.ts';
import type { TaskStatus } from './task-store.ts';

const EXPECTED: Partial<Record<HubPlanStep['status'], (status: TaskStatus) => boolean>> = {
	// 每种 step 状态「正常应该看到」的任务状态；返回 false 就是出入。
	pending: () => true,
	ready: () => true,
	running: (status) => status === 'queued' || status === 'running' || status === 'waiting',
	awaiting_accept: (status) => status === 'reported',
	done: (status) => isTerminal(status),
	blocked: (status) => status !== 'done',
	skipped: () => true,
};

/** 一个步骤的出入描述；没错就返回空数组。 */
async function stepDivergence(step: HubPlanStep): Promise<string[]> {
	if (!step.taskId) {
		return step.status === 'running' || step.status === 'awaiting_accept'
			? [`${step.id}：标了 ${step.status} 但没有绑定任务`]
			: [];
	}
	const task = await getTask(step.taskId).catch(() => undefined);
	if (!task) return [`${step.id}：绑定的任务 ${step.taskId} 不存在`];
	const expected = EXPECTED[step.status];
	if (expected && !expected(task.status)) {
		return [`${step.id}：计划说 ${step.status}，任务 ${task.id} 实际是 ${task.status}`];
	}
	return [];
}

/**
 * 整个计划的出入。返回给模型看的短句，控制在 8 条以内（多了说明根本没在对账）。
 */
export async function planDivergence(plan: HubPlan): Promise<string[]> {
	const out: string[] = [];
	for (const step of plan.steps) {
		out.push(...(await stepDivergence(step)));
		if (out.length >= 8) break;
	}
	if (plan.status === 'done' && plan.steps.some((step) => !isTerminalStep(step))) {
		out.push('计划标了 done，但还有步骤没结束');
	}
	return out.slice(0, 8);
}

function isTerminalStep(step: HubPlanStep): boolean {
	return step.status === 'done' || step.status === 'skipped';
}
