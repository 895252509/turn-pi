/**
 * 预算用尽（P3-2）：running → exhausted，并给用户一张决策卡。
 *
 * 为什么不是 `failed`：预算用尽是**待决策**，不是终点。任务还活着、会话还能续跑，
 * 只是模型不能再烧时间了；人可能愿意加时，也可能让它直接收尾。
 *
 * 三条约定：
 *   - 只对 `running` 生效（sweep 每跳都调，幂等）；
 *   - 决策卡只建一次：`waitingOn.ref` 记 batchId，pending 就不重建；
 *   - 建卡失败不吞任务：状态已经是 exhausted，下一跳 sweep 会补建（`ensureExhaustedDecision`）。
 */
import { deps } from './contracts.ts';
import { askBatch, batchRequests } from './decisions.ts';
import { emitTask } from './task-view.ts';
import { patchTask, transition } from './task-store.ts';
import type { Task } from './task-store.ts';
import { clip } from './util.ts';

/** 加时一次给多少：沿用任务默认预算（默认 30 分钟）。 */
export const BUDGET_EXTEND_MS = 30 * 60_000;

export const BUDGET_OPTIONS = [
	{ id: 'extend', label: '加时 30 分钟', hint: '按 active time 重新算；等答案期间不烧预算' },
	{ id: 'wrap', label: '立刻收尾', hint: '要求 worker 马上调用 hub_report，不再做别的' },
	{ id: 'abandon', label: '放弃这个任务', hint: '取消任务，不再续跑' },
] as const;

export type BudgetChoice = (typeof BUDGET_OPTIONS)[number]['id'];

/** 预算用尽：停任务、解锁会话、建决策卡。返回 null 表示状态不适用或已被别人推进。 */
export async function exhaustTask(task: Task, now = Date.now()): Promise<{ batchId: string; ids: string[] } | null> {
	if (task.status !== 'running') return null;
	const { registry } = deps();
	const chat = task.sessionId ? registry.find(task.sessionId) : undefined;
	// 先把这一轮停掉：预算已经用尽，继续跑就是超支。
	if (chat?.busy) await chat.abort().catch(() => undefined);
	const exhausted = await transition(
		task.id,
		'exhausted',
		{ error: 'budget', waitingOn: { kind: 'budget', owner: 'user', since: now } },
		now,
	).catch(() => undefined);
	if (!exhausted) return null;
	chat?.setHubLocked?.(false);
	return ensureExhaustedDecision(exhausted);
}

/**
 * 补建/确认决策卡。sweep 每跳都会调：`exhausted` 但卡没建成的任务能自愈，
 * 已经 pending 的不会重复建（否则用户会看到一堆一样的卡）。
 */
export async function ensureExhaustedDecision(task: Task): Promise<{ batchId: string; ids: string[] } | null> {
	if (task.status !== 'exhausted') return null;
	const ref = task.waitingOn?.kind === 'budget' ? task.waitingOn.ref : null;
	if (ref) {
		// ref 存的是 batchId（不是 request id）：整批还在就不重建，答完了交给决策流程恢复。
		const existing = await batchRequests(ref).catch(() => []);
		if (existing.length) return null;
	}
	const minutes = Math.max(0, Math.round((task.activeMs ?? 0) / 60_000));
	const tokens = task.usage.tokens;
	// 两种超支要分清楚：时间到了和 token 到了，用户的下一步不一样。
	const over = tokens != null && tokens > task.budget.maxTokens
		? `已用 ${tokens} tokens（上限 ${task.budget.maxTokens}）`
		: `已跑 ${minutes} 分钟（上限 ${Math.round(task.budget.maxMs / 60_000)} 分钟）`;
	const asked = await askBatch(
		{
			to: 'user',
			questions: [
				{
					question: clip(`任务「${task.title || task.goal || task.id}」预算用尽（${over}）。怎么处理？`, 300),
					details: 'active time 只算模型真正在跑的时长；等答案、等审批、停机都不计。token 是会话累计值，由 60 秒心跳对账。',
					options: BUDGET_OPTIONS.map((option) => ({ ...option })),
				},
			],
		},
		{
			sessionId: task.sessionId ?? `task-${task.id}`,
			taskId: task.id,
			agent: task.agent,
			depth: task.depth,
			parentSessionId: task.parent.sessionId,
		},
	);
	const linked = await patchTask(task.id, {
		waitingOn: { kind: 'budget', ref: asked.batchId, owner: 'user', since: Date.now() },
	});
	emitTask(linked, 'exhausted');
	return { batchId: asked.batchId, ids: asked.requests.map((request) => request.id) };
}

/** 从已落定的决策里取用户选了什么；没选（自由作答）按「收尾」处理，最保守。 */
export function budgetChoice(optionIds: readonly string[] | undefined): BudgetChoice {
	const first = optionIds?.[0];
	return first === 'extend' || first === 'abandon' ? first : 'wrap';
}
