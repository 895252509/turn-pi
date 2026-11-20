/**
 * 中枢写进会话的提示词：任务首条消息。
 *
 * 放这里而不是 spawn.ts：它是**文案**，会随产品定位改（比如 P4 的验收/收尾流程），
 * 和派活/串行/超时的状态机没有关系。agents.ts 预览也要用同一份，不能各写一遍。
 */
import type { Task } from './task-store.ts';

export function taskPrompt(task: Pick<Task, 'id' | 'title' | 'goal'>): string {
	return [
		`任务 ${task.id}：${task.title}`,
		'',
		task.goal,
		'',
		'你是这个任务的执行者：只做这件事，不顺手扩大范围；需要人决定就停下来说明原因。',
		'收尾必须调用 hub_report：写下结论、做法、踩过的坑和用到的工具组合；不调用任务会一直停在 running。',
		'如果这次学到可复用的做法/坑，收尾前用 hub_memory 更新 MEMORY.md；它只对下一个班次生效。',
	].join('\n');
}
