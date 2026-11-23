/**
 * 中枢写进会话的提示词：任务首条消息。
 *
 * 放这里而不是 spawn.ts：它是**文案**，会随产品定位改（比如 P4 的验收/收尾流程），
 * 和派活/串行/超时的状态机没有关系。agents.ts 预览也要用同一份，不能各写一遍。
 */
import type { Task } from './task-store.ts';

type PromptTask = Pick<Task, 'id' | 'title' | 'goal'> &
	Partial<Pick<Task, 'delivery' | 'stage' | 'planId' | 'stepId'>>;

export function taskPrompt(task: PromptTask): string {
	const lines = [
		`任务 ${task.id}：${task.title}`,
		'',
		task.goal,
		'',
		'你是这个任务的执行者：只做这件事，不顺手扩大范围；需要人决定就停下来说明原因。',
	];

	if (task.planId && task.stepId) {
		lines.push(
			`计划：${task.planId} / ${task.stepId}。计划由主脑亲自回写，你不要改计划，也不要替主脑标记步骤完成。`,
		);
	}

	if (task.delivery === 'git' && task.stage === 'develop') {
		lines.push(
			'这是 git 开发步骤：在独立 worktree 里改代码、跑测试、commit；不要改 base，不要自己提 PR / 合并，PR 由合并步骤的执行者做。hub_report 写清 commit hash 和测试命令。',
		);
	} else if (task.delivery === 'git' && task.stage === 'merge') {
		lines.push(
			'这是合并步骤：在 base 共享目录操作。不要 checkout / 切换 base 当前分支；用 git push origin <开发分支> 推送已有分支。',
			'无冲突时：提 PR、合并 PR、用 git pull --ff-only 更新当前 base、跑合并后验证；不要改业务代码，不要新开 worktree。hub_report 写 PR URL、merge commit 和验证结果。',
			'遇到 PR 冲突 / push 被拒 / base 同步冲突：不要自己解业务冲突，不要动 base 工作区；立即 hub_report(outcome:\'blocked\', did:\'合并冲突：…\', evidence:[PR URL、冲突文件、开发分支])，让主脑回到开发步骤。',
		);
	} else if (task.delivery === 'git' && task.stage === 'cleanup') {
		lines.push(
			'这是清理步骤：只在合并成功后删除开发 worktree、清理本地/远端分支，并确认 base 干净；不要删未合并的现场。',
		);
	} else if (task.delivery === 'shared' && task.stage === 'develop') {
		lines.push(
			'这是 shared 开发步骤：直接改共享目录，写任务一次只有一个；没有 PR / 合并。hub_report 写清改了哪些文件、怎么验证。',
		);
	} else if (task.delivery === 'shared' && task.stage === 'cleanup') {
		lines.push('这是 shared 清理步骤：确认没有残留的排队写任务和临时文件，再把现场交回。');
	}

	lines.push(
		'收尾必须调用 hub_report：写下结论、做法、踩过的坑和用到的工具组合；不调用任务会一直停在 running。',
		'如果这次学到可复用的做法/坑，收尾前用 hub_memory 更新 MEMORY.md；它只对下一个班次生效。',
	);
	return lines.join('\n');
}
