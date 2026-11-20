/**
 * 验收与收尾（P4-1 / P4-2 / P4-3 骨架）。
 *
 * 交卷（`hub_report`）只是把稿子递上来；**验收**才决定它算不算数：
 *
 *   reported ──accept──▶ closing ──pipeline──▶ done
 *       ▲                   │
 *       └──────reject───────┘（回 running，rejects++，反馈投递给 worker）
 *
 * 为什么收尾是显式操作而不是状态钩子：merge / 清理这些步骤有副作用，
 * 必须能重试、能续跑；状态钩子一旦失败就会把任务卡在半个终态（见 hub-decisions.md §3.3）。
 *
 * 现在流水线只有两步（写记忆 → done）：freeze / verify / merge 要等 P4-3/P4-4。
 * 因此**不删 worktree**——没有 merge 就删，等于把活干的活丢了。
 */
import { deps } from './contracts.ts';
import type { HubChat } from './contracts.ts';
import { appendInbox } from './inbox.ts';
import { runClosing } from './closing.ts';
import { emitTask } from './task-view.ts';
import { getTask, transition } from './task-store.ts';
import type { Task } from './task-store.ts';
import { clip, hubError } from './util.ts';

async function openTaskChat(task: Task): Promise<HubChat | undefined> {
	const { registry, wire } = deps();
	if (!task.sessionId) return undefined;
	let chat = registry.find(task.sessionId);
	if (!chat) {
		try {
			chat = await registry.open({
				clientId: `hub:accept:${task.id}`,
				agentId: task.agent,
				domain: 'general',
				sessionId: task.sessionId,
			});
			wire(chat);
		} catch (error) {
			process.stderr.write(
				`[hub] 验收时打不开班次会话 ${task.sessionId}：${error instanceof Error ? error.message : String(error)}\n`,
			);
			return undefined;
		}
	}
	return chat;
}

function assertParent(task: Task, caller: { sessionId: string }): void {
	if (task.parent.sessionId !== caller.sessionId) {
		throw hubError('E_FORBIDDEN', '只有派活者能验收这个任务');
	}
}

/** 验收通过：reported → closing → done。重复调用直接返回已完成的任务（幂等）。 */
export async function acceptTask(taskId: string, caller: { sessionId: string }): Promise<Task> {
	const task = await getTask(taskId);
	if (!task) throw hubError('E_NOT_FOUND', `任务不存在：${taskId}`);
	assertParent(task, caller);
	if (task.status === 'done') return task;
	if (task.status === 'closing') return runClosing(task.id);
	if (task.status !== 'reported') {
		throw hubError('E_STATE', `任务在 ${task.status}，只有 reported 能验收`);
	}
	try {
		// 流水线自己负责 reported → closing、步骤游标、重试与终态（P4-3）。
		return await runClosing(task.id);
	} catch (error) {
		const failed = await transition(task.id, 'failed', {
			error: `收尾失败：${clip(error instanceof Error ? error.message : String(error), 300)}`,
		}).catch(() => undefined);
		if (failed) emitTask(failed, 'failed');
		throw error;
	}
}

/** 打回重做：report 的稿子不进记忆，任务回 running，反馈投递给 worker。 */
export async function rejectTask(taskId: string, caller: { sessionId: string }, note?: string): Promise<Task> {
	const task = await getTask(taskId);
	if (!task) throw hubError('E_NOT_FOUND', `任务不存在：${taskId}`);
	assertParent(task, caller);
	if (task.status !== 'reported') {
		throw hubError('E_STATE', `任务在 ${task.status}，只有 reported 能打回`);
	}
	const reason = clip(String(note ?? '').trim() || '验收未通过，按原目标重做', 1_000);
	const rejects = (task.rejects ?? 0) + 1;
	const running = await transition(task.id, 'running', { error: null, waitingOn: null, rejects });
	emitTask(running, 'resumed');
	const text = `验收未通过（第 ${rejects} 次打回）：${reason}\n按反馈改完再调用 hub_report，写清楚这次改了什么。`;
	const chat = await openTaskChat(task);
	if (!chat) {
		await appendInbox(task.parent.sessionId, {
			v: 2,
			id: `msg-reject-undelivered-${task.id}-${rejects}`,
			kind: 'system',
			seq: 0,
			at: Date.now(),
			taskId: task.id,
			text: `打回已记录，但班次会话打不开，任务回 running 等续跑。${text}`,
		}).catch(() => undefined);
		return running;
	}
	if (chat.deliver) {
		await chat.deliver(text).catch((error) => {
			process.stderr.write(
				`[hub] 打回反馈投递失败：${error instanceof Error ? error.message : String(error)}\n`,
			);
		});
	} else {
		await chat.prompt(text, chat.busy ? 'steer' : 'prompt').catch(() => undefined);
	}
	return running;
}
