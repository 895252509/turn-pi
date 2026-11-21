/**
 * 会话层与中枢的接线（唯一一处）。
 *
 * `chat` 不认识 `hub`，`hub` 也不认识 `chat`；两边各自的端口在这里对接，
 * 由 `index.ts`（生产）或检查脚本（测试）调用一次。
 *
 * 放在 engine 而不是 index：检查脚本也要用同一套接线，
 * 否则「测的接线」和「跑的接线」会各写一份，慢慢就不一样了。
 */
import {
	setInboxSummaryProvider,
	setMemoryDigestProvider,
	setSessionClaim,
	setTurnContextProvider,
	setWakeLimits,
} from './session.ts';
import { drainInbox, peekInbox, renderHubResults, renderInboxSummary, restoreInbox } from '../hub/inbox.ts';
import { readMemoryDigest } from '../hub/memory.ts';
import { HUB_LIMITS, taskClaim } from '../hub/task-store.ts';

/** 返回同一套函数，供检查脚本直接验证「内容 / 回滚」契约（生产只调用不取返回值）。 */
export function wireSessionContext() {
	// 归属：chat 按 sessionId 问「我领了哪个任务」，判定在 hub。
	setSessionClaim(taskClaim);

	// 上下文：内容在 hub（收件箱 / 记忆），时机在 chat（开轮、失败回滚、叫醒节流）。
	setTurnContextProvider(turnContext);
	setMemoryDigestProvider(memoryDigest);
	setInboxSummaryProvider(inboxSummary);
	setWakeLimits({
		minWakeInterval: HUB_LIMITS.minWakeInterval,
		wakeWindowMs: HUB_LIMITS.wakeWindowMs,
		maxWakesPerHour: HUB_LIMITS.maxWakesPerHour,
	});

	return { turnContext, memoryDigest, inboxSummary };
}

const turnContext = async (sessionId: string) => {
	const entries = await drainInbox(sessionId).catch(() => []);
	if (!entries.length) return null;
	return { text: renderHubResults(entries), rollback: () => restoreInbox(sessionId, entries) };
};

const memoryDigest = (agentId: string) => readMemoryDigest(agentId);

const inboxSummary = async (sessionId: string) => {
	const entries = await peekInbox(sessionId, 50);
	if (!entries.length) return null;
	return renderInboxSummary(entries.slice(-3), entries.length);
};
