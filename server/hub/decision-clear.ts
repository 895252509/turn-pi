/**
 * 「清除决策」的判定（= 留痕的「不回答」，不是隐藏本地卡片）。
 *
 * 为什么单独一个文件：这条规则要能被离线检查直接 import 对数，而 `decisions.ts`
 * 会拉 `node:fs`、`decisions-flow.ts` 会拉 spawn/task-store。这里**零 import**：
 * 规则是纯函数，事实（任务状态 / 会话还在不在）由调用方查好再传进来。
 *
 * 三条可清除的条件（满足任一，`status` 必须是 `pending`）：
 *   1. `expiresAt` 已过；
 *   2. 请求方任务已终态（done / failed / cancelled）；
 *   3. 请求方会话已不在（查得到「不在」才算；查不到 = 待定，**不猜**）。
 *
 * 反向断言：活着的 pending 一条都不满足 —— 只能回答或转交，不许清除。
 * 清除不改任何任务状态、不唤醒任何任务（调用方 `clearDecisions` 只落盘）。
 */

export type DecisionClearCause = 'expired' | 'task-ended' | 'session-gone';

/** 判定要用到的事实。`null` 一律表示「不知道」，与 `false` 区分开。 */
export interface DecisionClearFacts {
	/** 决策自己的状态：只有 `pending` 才谈得上清除。 */
	status: string;
	/** 毫秒时间戳；没有截止时间 = null。 */
	expiresAt?: number | null;
	/** 请求方任务 id；主脑会话自己问的问题没有任务。 */
	taskId?: string | null;
	/** 请求方任务状态；null = 没有任务或查不到。 */
	taskStatus?: string | null;
	/** 请求方任务是否终态；null = 查不到（不猜）。 */
	taskTerminal?: boolean | null;
	/** 请求方会话 id。 */
	sessionId?: string | null;
	/** 请求方会话是否还在；null = 查不到（不猜）。 */
	sessionAlive?: boolean | null;
}

/** 因果顺序：过期是客观时间，任务终态是客观状态，会话不在要依赖目录扫描。 */
export function decisionClearCause(facts: DecisionClearFacts, now = Date.now()): DecisionClearCause | null {
	if (facts.status !== 'pending') return null;
	const expiresAt = Number(facts.expiresAt ?? 0);
	if (Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= now) return 'expired';
	if (facts.taskTerminal === true) return 'task-ended';
	if (facts.sessionAlive === false) return 'session-gone';
	return null;
}

/** 卡片收起后那一行的后半句：必须说清「为什么可以清除」。 */
export const DECISION_CLEAR_LABELS: Record<DecisionClearCause, string> = {
	expired: '请求已过期',
	'task-ended': '请求方已结束',
	'session-gone': '请求方会话已不在',
};

/** 收起后的一行摘要，例如「已清除 · 未回答 · 请求方已结束」。 */
export function decisionClearSummary(cause: DecisionClearCause): string {
	return `已清除 · 未回答 · ${DECISION_CLEAR_LABELS[cause]}`;
}

/** 落盘的理由：要具体到能看懂（谁、什么状态、什么时候），不能统一一句话。 */
export function decisionClearReason(cause: DecisionClearCause, facts: DecisionClearFacts): string {
	switch (cause) {
		case 'expired': {
			const at = Number(facts.expiresAt ?? 0);
			return at > 0 ? `请求已过期（expiresAt ${new Date(at).toISOString()}）` : '请求已过期';
		}
		case 'task-ended':
			return `请求方任务 ${facts.taskId ?? '(未知)'} 已结束（${facts.taskStatus ?? '状态未知'}）`;
		case 'session-gone':
			return `请求方会话 ${facts.sessionId ?? '(未知)'} 已不在`;
		default:
			return '请求方不会再回答';
	}
}
