/**
 * 合入时机判据：develop 步验收**不合入** base，merge 步验收才合入。
 *
 * 为什么单独抽出来：`server/hub/closing.ts:511` 对 `delivery==='git' && stage==='develop'`
 * 的任务把 merge 步从默认收尾里过滤掉（合并是独立步骤）。这条行为以前没有回归锁，
 * `check-e2e` 还在断言「accept 时自动合入」，于是门禁一直红。
 *
 * 判据只看**主工作区里有没有那份改动**，不看 `closing.data.mergeCommit`：
 * 步骤「advance」不等于真的合了 —— 一个只写 mergeCommit 不 merge 的假 merge 步
 * 也能让任务走到 done，那正是这里要拦的。
 *
 * 调用方（`check-e2e` 与反向用例）传进来的是**观察到的**事实，不是期望：
 *   - `stage`：验收的这个任务处在哪个阶段（develop / merge）；
 *   - `baseHas`：主工作区里现在有没有开发步的产物；
 *   - `worktreeRemoved`：注册表里那棵 worktree 是不是 removed；
 *   - `worktreeExists`：目录还在不在（removed 之后目录也没了）。
 *
 * 返回问题列表；空数组 = 合入时机正确。
 */
export function mergeTimingProblems({ stage, baseHas, worktreeRemoved, worktreeExists }) {
	const problems = [];
	if (stage === 'develop') {
		if (baseHas) {
			problems.push('develop 步验收后 base 里不该出现这份改动：merge 是独立步骤（closing.ts:511 会过滤掉 merge 步）');
		}
		if (worktreeRemoved || !worktreeExists) {
			problems.push('develop 步验收后 worktree 必须保留：没合过就删等于把活干没了（closing.ts:374 remove 步 kept（未合并））');
		}
	} else if (stage === 'merge') {
		if (!baseHas) {
			problems.push('merge 步验收后 base 里必须有这份改动：步骤 advance ≠ 真的合了');
		}
		if (!worktreeRemoved) {
			problems.push('merge 步验收后 worktree 应该被回收（合过才删）');
		}
	} else {
		problems.push(`未知 stage：${stage}；只认 develop / merge`);
	}
	return problems;
}

/** 抛错版：check-e2e 与反向用例都用它，判据只有一份。 */
export function assertMergeTiming(facts, label) {
	const problems = mergeTimingProblems(facts);
	if (problems.length) throw new Error(`${label}：${problems.join('；')}`);
}
