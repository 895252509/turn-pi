/**
 * 会话归属：这个 session 领了哪个任务（由 index 注入，实现在 hub）。
 *
 * 单独一个模块：会话本体（执行时要知道「我是不是班次」）和会话目录（列表要知道锁没锁）
 * 都要用它；放在任一文件里都会让另一边反向依赖。
 */
export interface SessionClaim {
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
