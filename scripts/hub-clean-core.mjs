/**
 * `hub-clean` / `check-hub-clean` 的共用核心（P2b；P4 起实现搬到 server 侧）。
 *
 * P4 起**唯一实现**在 `server/hub/plan-resources.ts`：`hub_plan close` 与这里的 CLI 用的是
 * 同一份资源账 / 清理逻辑（归属三条路、远端现查、脏树不删、已并入才删 —— 例外：
 * cancelled / failed 任务的产物按放弃处理，未并入也删）。本文件只保留
 * CLI 专属的 `removeViaApi` 并 re-export，**不要在这里再写第二份**——
 * 两份实现不同步正是 K16 / P2c 反复踩的坑。
 *
 * 约定（见 docs/known-issues.md「清理 / 取消级联 / 会话归档 / 暂停矩阵 / 主脑工作模式 / playbook」）：
 *   - worktree 只能走 `POST /api/worktrees/remove`，因为注册表要在当次更新；
 *     裸 `git worktree remove` 会留下幽灵条目；
 *   - 先在事实层面自证「已并入 base」才动手，同一件事不重复删（幂等）；
 *   - 会话只归档到 archive/<YYYY-MM>/，**只 move、绝不删**；只动 cancelled/failed 任务的会话，
 *     done / reported / running / awaiting_accept 的一律不碰；
 *   - 两种模式口径不混：`--plan` 管计划名下的树 / 分支 / 会话；工作区模式只管无主历史账
 *     （planId 为空）的会话，不碰任何树与分支。
 */
export {
	ACTION_KINDS,
	ARCHIVABLE_STATUSES,
	CREDENTIAL_REASON,
	SESSION_SUFFIXES,
	SKIP,
	applyCleanup,
	archiveSessionObjects,
	cleanupExitCode,
	collectPlanResources,
	collectSessionTargets,
	collectWorkspaceResources,
	deleteLocalBranch,
	deleteRemoteBranch,
	fetchBranch,
	gatherFacts,
	gatherSessionFacts,
	git,
	groupSessionObjects,
	isOrphanTask,
	listDirEntries,
	looksLikeCredentialError,
	lsRemote,
	mergeBaseIsAncestor,
	monthOfSessionBase,
	planCleanup,
	planSessionArchive,
	probeRemoteBranch,
	pruneTrackingRef,
	readBaseHead,
	sessionState,
	summarize,
} from '../server/hub/plan-resources.ts';

/**
 * 走 API 删树：`POST /api/worktrees/remove`。
 *
 * 必须走这条路：`removeWorktree()` 会在**当次**把注册表更新成 removed，
 * 裸 `git worktree remove` 只动磁盘，注册表留下幽灵条目。
 */
export async function removeViaApi(
	id,
	{ baseUrl, token, fetchImpl = globalThis.fetch, timeoutMs = 15_000 } = {},
) {
	if (!baseUrl) throw new Error('缺少 API 地址（--port / PI_PORT）');
	if (!token) throw new Error('缺少访问令牌（PI_ACCESS_TOKEN 或 --token-file）');
	const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/api/worktrees/remove`, {
		method: 'POST',
		headers: { cookie: `pi_access=${token}`, 'content-type': 'application/json' },
		body: JSON.stringify({ id, force: true }),
		signal: AbortSignal.timeout(timeoutMs),
	});
	const text = await res.text();
	let body = null;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		body = null;
	}
	if (!res.ok) throw new Error(`API ${res.status}：${body?.error ?? text.slice(0, 200)}`);
	if (!body?.ok || !body?.worktree) throw new Error(`API 返回不完整：${text.slice(0, 200)}`);
	return body.worktree;
}
