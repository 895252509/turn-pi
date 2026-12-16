/**
 * 计划 / 任务对账（只读）：显式清单之后步骤状态不再派生，剩下会对不上的只有：
 *  - 步骤绑定的任务查不到（被清理 / 手改过）；
 *  - 步骤已 done / cancelled 但名下还有非终态任务；
 *  - 计划已 close done 但还有非终态任务或未关闭子计划。
 * 这里不做自动修正，只把差异摆出来给 hub_plan read 用。
 */
import type { HubPlan, PlanViewStep } from './plan-store.ts';
import { getTask, isTerminal } from './task-store.ts';

async function stepDivergence(step: PlanViewStep): Promise<string[]> {
	const out: string[] = [];
	for (const id of step.taskIds) {
		const task = await getTask(id).catch(() => undefined);
		if (!task) {
			out.push(`${step.id}：绑定的任务 ${id} 查不到（记录可能已清理）`);
			continue;
		}
		if (step.status !== 'pending' && !isTerminal(task)) {
			out.push(`${step.id}：步骤已 ${step.status}，但任务 ${task.id} 还在 ${task.status}`);
		}
	}
	return out;
}

export async function planDivergence(plan: HubPlan): Promise<string[]> {
	const out: string[] = [];
	for (const step of plan.steps) {
		out.push(...(await stepDivergence(step)));
		if (out.length >= 8) break;
	}
	if (plan.closed?.outcome === 'done') {
		const live: string[] = [];
		for (const step of plan.steps) {
			for (const id of step.taskIds) {
				const task = await getTask(id).catch(() => undefined);
				if (task && !isTerminal(task)) live.push(`${task.id}(${task.status})`);
			}
		}
		if (live.length) out.push(`计划已按 done 关闭，但名下还有没收口的任务：${live.join('、')}`);
		const openChildren = plan.children.filter((child) => !child.closed).map((child) => child.planId);
		if (openChildren.length) out.push(`计划已按 done 关闭，但还有活跃子计划：${openChildren.join('、')}`);
	}
	return out.slice(0, 8);
}
