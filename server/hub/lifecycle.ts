/**
 * 任务提交点：`beforeCommit` → `commit` → `afterCommit`。
 *
 * 为什么不是 `onEnter(status)`：`reportTask` 的顺序是行为的一部分。
 * 记忆与 inbox 必须在 `transition(终态)` 之前写成功——否则 inbox 写失败时任务已是终态，
 * 重试被 E_TERMINAL 拒绝，父会话永远收不到报告。而 `failed` 也可能来自 sweep，
 * 不能只看目标状态决定要不要写岗位记忆。
 *
 * 三段语义：
 *   beforeCommit  必须成功；失败 = 不提交，调用方可以原样重试（写入按 id 幂等）
 *   commit        状态迁移；失败 = 可重试（前置写入已幂等）
 *   afterCommit   通知（解锁 / emit / pump / wake）；失败只记日志，不回滚
 */
export interface CommitPhases<T> {
	beforeCommit?(): Promise<void>;
	commit(): Promise<T>;
	afterCommit?(committed: T): void;
}

export async function commitTask<T>(phases: CommitPhases<T>): Promise<T> {
	await phases.beforeCommit?.();
	const committed = await phases.commit();
	try {
		phases.afterCommit?.(committed);
	} catch (error) {
		process.stderr.write(
			`[hub] 提交后通知失败（不影响已提交状态）：${error instanceof Error ? error.message : String(error)}\n`,
		);
	}
	return committed;
}
