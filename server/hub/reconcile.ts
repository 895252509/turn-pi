/**
 * 计划 / 任务对账（只读）。
 *
 * 状态不落盘之后，步骤状态**本身就是**任务事实 + 判断算出来的（`plan-fold.ts`），
 * 所以「计划说 running、任务其实 done」这类差异在结构上就不存在了。剩下会对不上的只有三类：
 *
 *  1. **绑定断了**：步骤绑着任务 id，但任务记录查不到（被清理 / 手改过）——读的人要知道
 *     这个 id 现在没人认；
 *  2. **判断与事实打架**：这一步判了 accepted，但任务并不是 done（事实比判断强，生效值
 *     不会跟着变成 done，读的人得知道为什么卡在 awaiting_accept / running）；
 *  3. **历史账目不对**：已移除（软删）的步骤还绑着活任务，或计划已 close 但名下还有活任务。
 *
 * 这里不做自动修正（计划只有一个写者），只把差异摆出来。
 */
import type { HubPlan, PlanViewStep } from './plan-store.ts';
import { getTask, isTerminal } from './task-store.ts';

/** 一步的出入描述；没错就返回空数组。 */
async function stepDivergence(step: PlanViewStep): Promise<string[]> {
	const out: string[] = [];
	if (!step.taskIds.length) {
		// 没绑任务但判了 accepted 是正常的（dispatch / accept 这类主脑步骤）；
		// 有任务却查不到才是账对不上。
		return out;
	}
	for (const id of step.taskIds) {
		const task = await getTask(id).catch(() => undefined);
		if (!task) {
			out.push(`${step.id}：绑定的任务 ${id} 查不到（记录可能已清理）`);
			continue;
		}
		if (step.removed && !isTerminal(task.status)) {
			out.push(`${step.id}：步骤已移除（${step.removed.reason}），但任务 ${task.id} 还在 ${task.status}`);
		}
		if (step.acceptance.state === 'accepted' && !isTerminal(task.status) && task.status !== 'done') {
			out.push(`${step.id}：判了 accepted，但任务 ${task.id} 是 ${task.status}（事实比判断强，生效值不会变 done）`);
		}
	}
	return out;
}

/**
 * 整个计划的出入。返回给模型看的短句，控制在 8 条以内（多了说明根本没在对账）。
 * 只读任务记录，不改任何状态。
 */
export async function planDivergence(plan: HubPlan): Promise<string[]> {
	const out: string[] = [];
	for (const step of plan.steps) {
		out.push(...(await stepDivergence(step)));
		if (out.length >= 8) break;
	}
	if (plan.close && plan.close.outcome === 'done') {
		const live: string[] = [];
		for (const step of plan.steps) {
			for (const id of step.taskIds) {
				const task = await getTask(id).catch(() => undefined);
				if (task && !isTerminal(task.status)) live.push(`${task.id}(${task.status})`);
			}
		}
		if (live.length) out.push(`计划已按 done 关闭，但名下还有没收口的任务：${live.join('、')}`);
	}
	return out.slice(0, 8);
}
