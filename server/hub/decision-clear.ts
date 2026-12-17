/**
 * 「清除决策」的判定（= 留痕的「不回答」，不是隐藏本地卡片）。
 *
 * 为什么单独一个文件：这条规则要能被离线检查直接 import 对数，而 `decisions.ts`
 * 会拉 `node:fs`、`decisions-flow.ts` 会拉 spawn/task-store。这里**零 import**：
 * 规则是纯函数，事实（请求方任务状态 / waitingFor / 会话还在不在）由调用方查好再传进来。
 *
 * 只认 pending，且**只有请求方任务仍在 waiting 等答案才算活着**：
 *   1. 请求方任务已终态 / 记录丢失 → `task-ended`；
 *   2. 请求方会话已不在（查得到「不在」才算；查不到 = 待定，**不猜**）→ `session-gone`；
 *   3. 请求方任务不再 waiting 等这批答案（跑回 running / 等别的 / reported…）→ `stale`。
 *
 * 反向断言：活着的 pending 一条都不满足 —— 只能回答或转交，不许清除。
 * 清除不改任何任务状态、不唤醒任何任务（调用方 `clearDecisions` / ticker 只落盘）。
 */

export type DecisionClearCause = 'task-ended' | 'session-gone' | 'stale';

/** 判定要用到的事实。`null` 一律表示「不知道 / 没有」，与 `false` 区分开。 */
export interface DecisionClearFacts {
	/** 决策自己的状态：只有 `pending` 才谈得上清除。 */
	status: string;
	/** 请求方任务 id；主脑会话自己问的问题没有任务。 */
	taskId?: string | null;
	/** 请求方任务状态；`'missing'` = 有 taskId 但记录查不到；`null`/undefined = 不知道。 */
	taskStatus?: string | null;
	/** 请求方任务当前的 waitingFor；没有 / 查不到就是 null。 */
	taskWaitingFor?: { by?: string; action?: string; ref?: string } | null;
	/** 决策批次 id（核对请求方等待的 ref 是不是这一批）。 */
	batchId?: string | null;
	/** 请求方会话 id。 */
	sessionId?: string | null;
	/** 请求方会话是否还在；null = 查不到（不猜）。 */
	sessionAlive?: boolean | null;
}

function terminal(status: string | null | undefined): boolean {
	return status === 'done' || status === 'failed' || status === 'cancelled';
}

/** 因果顺序：任务结束 > 会话不在 > 任务不再等这批答案。 */
export function decisionClearCause(facts: DecisionClearFacts, _now = Date.now()): DecisionClearCause | null {
	if (facts.status !== 'pending') return null;
	if (facts.taskId) {
		// 事实还没查（单条 SSE 视图）：不知道就不敢清。
		if (facts.taskStatus === undefined || facts.taskStatus === null) return null;
		if (facts.taskStatus === 'missing' || terminal(facts.taskStatus)) return 'task-ended';
		if (facts.sessionAlive === false) return 'session-gone';
		if (facts.taskStatus !== 'waiting') return 'stale';
		if (facts.taskWaitingFor?.action !== 'answer') return 'stale';
		if (facts.batchId && facts.taskWaitingFor?.ref && facts.taskWaitingFor.ref !== facts.batchId) return 'stale';
		return null;
	}
	if (facts.sessionAlive === false) return 'session-gone';
	return null;
}

/** 卡片收起后那一行的后半句：必须说清「为什么可以清除」。 */
export const DECISION_CLEAR_LABELS: Record<DecisionClearCause, string> = {
	'task-ended': '请求方已结束',
	'session-gone': '请求方会话已不在',
	stale: '请求方已不在等待答案',
};

/** 收起后的一行摘要，例如「已清除 · 未回答 · 请求方已结束」。 */
export function decisionClearSummary(cause: DecisionClearCause): string {
	return `已清除 · 未回答 · ${DECISION_CLEAR_LABELS[cause]}`;
}

/** 落盘的理由：要具体到能看懂（谁、什么状态、什么时候），不能统一一句话。 */
export function decisionClearReason(cause: DecisionClearCause, facts: DecisionClearFacts): string {
	switch (cause) {
		case 'task-ended':
			return facts.taskStatus === 'missing'
				? `请求方任务 ${facts.taskId ?? '(未知)'} 已不存在`
				: `请求方任务 ${facts.taskId ?? '(未知)'} 已结束（${facts.taskStatus ?? '状态未知'}）`;
		case 'session-gone':
			return `请求方会话 ${facts.sessionId ?? '(未知)'} 已不在`;
		case 'stale':
			return `请求方任务 ${facts.taskId ?? '(未知)'} 当前是 ${facts.taskStatus ?? '未知'}，没有在等这批答案（${facts.batchId ?? '批次未知'}）`;
		default:
			return '请求方不会再回答';
	}
}
