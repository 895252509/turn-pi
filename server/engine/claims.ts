/**
 * 会话归属：这个 session 领了哪个任务（由 index 注入，实现在 hub）。
 *
 * 单独一个模块：会话本体（执行时要知道「我是不是班次」）和会话目录（列表要知道锁没锁）
 * 都要用它；放在任一文件里都会让另一边反向依赖。
 */
/** fold 的两个投影（`task-fold.ts` 的 TaskView）：会话列表的归档保护 / 置灰读它们。 */
export interface SessionClaimProjection {
	/** `none` / `running` / `frozen`。 */
	exec: string;
	/** 欠谁什么；null = 不欠。 */
	debt: { owedBy: string; actions: string[] } | null;
}

export interface SessionClaim extends SessionClaimProjection {
	taskId: string;
	/** 只用于展示，不 parse。 */
	status: string;
	live: boolean;
}

let claimFn: (sessionId: string) => SessionClaim | null = () => null;

export function setSessionClaim(fn: (sessionId: string) => SessionClaim | null): void {
	claimFn = fn;
}

export function sessionClaimFor(sessionId: string): SessionClaim | null {
	return claimFn(sessionId);
}
