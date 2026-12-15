/**
 * 会话归属：这个 session 领了哪个任务（由 index 注入，实现在 hub）。
 *
 * 单独一个模块：会话本体（执行时要知道「我是不是班次」）和会话目录（列表要知道锁没锁）
 * 都要用它；放在任一文件里都会让另一边反向依赖。
 */
import type { TaskWaitingFor } from '../hub/task-fold.ts';

/**
 * fold 的公开投影：会话列表的归档保护 / 置灰读它们。
 * P1：exec / debt 投影已删——公开状态 + `waitingFor` + 内部布尔标记就是全部依据。
 */
export interface SessionClaimProjection {
	/** 公开状态（只用于展示，不 parse；7 状态之一）。 */
	status: string;
	/** 等待语义；null = 没在等。 */
	waitingFor: TaskWaitingFor | null;
	/** 内部标记：收尾流水线在跑。 */
	closing: boolean;
	/** 内部标记：被重启打断（等系统续跑）。 */
	interrupted: boolean;
}

export interface SessionClaim extends SessionClaimProjection {
	taskId: string;
	live: boolean;
}

let claimFn: (sessionId: string) => SessionClaim | null = () => null;

export function setSessionClaim(fn: (sessionId: string) => SessionClaim | null): void {
	claimFn = fn;
}

export function sessionClaimFor(sessionId: string): SessionClaim | null {
	return claimFn(sessionId);
}
