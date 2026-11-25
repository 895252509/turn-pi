/**
 * `hub-clean` / `check-hub-clean` 的共用核心（P2b）。
 *
 * 分两层，都是为了能被 fake 数据直接断言：
 *   - 纯函数：`collectPlanResources`（从注册表 + 任务文件收集计划归属的资源）、
 *     `planCleanup`（该不该删 / 删什么，一张动作清单）、`summarize`（JSON 摘要）；
 *   - 副作用：`gatherFacts`（git 查分支存在与是否已并入 base）、`applyCleanup`（按清单动手，
 *     删除函数由调用方注入 —— 测试里塞桩，绝不真删树、绝不真调 API）。
 *
 * 远端事实一律以 `git ls-remote` 为准（P2c）：本地 `refs/remotes/<remote>/<branch>` 只是缓存，
 * 远端分支删掉后它还在、也可能停在旧 commit，用它判断「远端已合并」会误判 unmerged。
 *
 * 约定（见 docs/hub-clean.md）：
 *   - worktree 只能走 `POST /api/worktrees/remove`，因为注册表要在当次更新；
 *     裸 `git worktree remove` 会留下幽灵条目；
 *   - 先在事实层面自证「已并入 base」才动手，同一件事不重复删（幂等）；
 *   - 会话清理不在 P2b 范围，清单里显式留一条 skip 说明原因。
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** 动作类型。顺序即执行顺序骨架（worktree → 本地分支 → 远端分支）。 */
export const ACTION_KINDS = ['worktree', 'local-branch', 'remote-branch', 'session'];

/** 跳过的原因码；`--dry-run` 与报告都直接用它，别在别处再编一套字符串。 */
export const SKIP = {
	alreadyClean: 'already-clean',
	unmerged: 'unmerged',
	unknownBase: 'unknown-base',
	unknownBranch: 'unknown-branch',
	needsCredentials: 'skipped-needs-credentials',
	dirtyWorktree: 'dirty-worktree',
	remoteUnknown: 'remote-unknown',
	deferredPhase: 'deferred-phase',
	blockedByWorktree: 'blocked-by-worktree',
};

/** 无凭据时的统一提示：不裸 push、不静默跳过、也不算 success。 */
export const CREDENTIAL_REASON =
	'需要 git 凭据（ls-remote / push 都被拒）：先 cred_use 拿租约，再以 PI_CRED_LEASE + PI_BASE_URL 配 ' +
	"credential.helper='!node scripts/git-credential-pi.mjs' 重跑；本脚本不会裸 push";

/**
 * 收集一个计划名下的资源。
 *
 * 归属判定三条路（P1.5 起的树有 planId；旧树靠任务反查）：
 *   1. `worktree.planId === planId`；
 *   2. 计划的某个任务 `worktreeId` 指向这棵树；
 *   3. 树的 `taskId` 是计划下的任务（注册表补写归属时先落的字段）。
 */
export function collectPlanResources({ planId, workspaceId = null, tasks = [], worktrees = [] } = {}) {
	const notes = [];
	const planTasks = (tasks ?? []).filter((task) => task && task.planId === planId);
	const planTaskIds = new Set(planTasks.map((task) => task.id));
	const taskByWorktree = new Map();
	for (const task of planTasks) {
		if (typeof task.worktreeId === 'string' && task.worktreeId) taskByWorktree.set(task.worktreeId, task);
	}
	const seen = new Set();
	const trees = [];
	for (const worktree of worktrees ?? []) {
		if (!worktree || typeof worktree.id !== 'string') continue;
		const byPlan = worktree.planId === planId;
		const byTask = taskByWorktree.has(worktree.id) || (worktree.taskId && planTaskIds.has(worktree.taskId));
		if (!byPlan && !byTask) continue;
		if (seen.has(worktree.id)) continue;
		if (workspaceId && worktree.workspaceId !== workspaceId) {
			notes.push(`跳过 ${worktree.id}：workspaceId=${worktree.workspaceId}，不是 --workspace ${workspaceId}`);
			continue;
		}
		seen.add(worktree.id);
		trees.push({
			id: worktree.id,
			branch: typeof worktree.branch === 'string' ? worktree.branch : '',
			state: typeof worktree.state === 'string' ? worktree.state : 'ready',
			path: worktree.path ?? null,
			workspaceId: worktree.workspaceId ?? null,
			planId: worktree.planId ?? null,
			taskId: worktree.taskId ?? null,
			sessionId: worktree.sessionId ?? null,
			sources: [byPlan ? 'planId' : null, byTask ? 'task' : null].filter(Boolean),
		});
	}
	return {
		planId,
		workspaceId,
		worktrees: trees,
		tasks: planTasks.map((task) => ({ id: task.id, status: task.status, worktreeId: task.worktreeId ?? null })),
		notes,
	};
}

/**
 * 纯决策：把资源 + 事实翻译成动作清单。
 *
 * `facts` 全部由 `gatherFacts` 查好：
 *   - `baseHead`: 工作区 HEAD（判定的 base 当前 tip），查不到就是 null；
 *   - `branchMerged[branch]`: true / false / null —— 本地 `refs/heads/<branch>` 是否已并入 base；
 *   - `localBranch[branch]`: true / false / null；
 *   - `remoteBranch[branch]`: 'present' | 'absent' | 'unknown' | 'needs-credentials'；
 *   - `remoteMerged[branch]`: true / false / null —— **ls-remote 的真实 tip** 是否已并入 base；
 *   - `remoteTip[branch]`: ls-remote 拿到的 tip（判不出来的就是 null）。
 *
 * 远端分支的「已合并」只认 `remoteMerged`：`branchMerged` 是本地分支的事，
 * 两者混用正是 P2c 修掉的那个 bug。
 *
 * 每项：`{ kind, target, branch, plan: 'remove'|'skip', code, reason }`。
 * `plan: 'skip'` 的项也要出现在结果里 —— 报告要能回答「为什么没删」。
 */
export function planCleanup({ resources, facts = {}, includeRemote = true } = {}) {
	const items = [];
	const branches = new Map();
	const baseHead = facts.baseHead ?? null;

	for (const worktree of resources?.worktrees ?? []) {
		const merged = worktree.branch ? facts.branchMerged?.[worktree.branch] ?? null : null;
		if (worktree.branch) branches.set(worktree.branch, worktree);
		const base = { kind: 'worktree', target: worktree.id, branch: worktree.branch || null };
		if (worktree.state === 'removed') {
			items.push({ ...base, plan: 'skip', code: SKIP.alreadyClean, reason: '注册表条目已是 removed' });
		} else if (!worktree.branch) {
			items.push({ ...base, plan: 'skip', code: SKIP.unknownBranch, reason: '注册表条目没有 branch 字段，无法自证已并入' });
		} else if (facts.worktreeDirty?.[worktree.id] === true) {
			// force 删树会丢掉未提交的改动：宁可停下来让人看一眼，也不替人决定。
			items.push({ ...base, plan: 'skip', code: SKIP.dirtyWorktree, reason: '树里有未提交改动，force 删会丢数据' });
		} else if (!baseHead) {
			items.push({ ...base, plan: 'skip', code: SKIP.unknownBase, reason: '工作区 HEAD 查不到，不敢删树' });
		} else if (merged === true) {
			items.push({ ...base, plan: 'remove', code: 'remove', reason: `tip 已并入 base ${baseHead.slice(0, 8)}` });
		} else if (merged === false) {
			items.push({ ...base, plan: 'skip', code: SKIP.unmerged, reason: `分支未并入 base ${baseHead.slice(0, 8)}` });
		} else {
			items.push({ ...base, plan: 'skip', code: SKIP.unknownBranch, reason: 'merge-base 判定失败（git 报错），不敢删树' });
		}
	}

	for (const [branch, worktree] of branches) {
		const base = { kind: 'local-branch', target: branch, branch, worktreeId: worktree.id };
		const exists = facts.localBranch?.[branch];
		const merged = facts.branchMerged?.[branch] ?? null;
		if (exists === false) {
			items.push({ ...base, plan: 'skip', code: SKIP.alreadyClean, reason: '本地分支已不存在' });
		} else if (exists == null) {
			items.push({ ...base, plan: 'skip', code: SKIP.unknownBranch, reason: 'git 查不到本地分支（工作区不可用？）' });
		} else if (merged !== true) {
			items.push({
				...base,
				plan: 'skip',
				code: merged === false ? SKIP.unmerged : SKIP.unknownBranch,
				reason: merged === false ? '分支未并入 base，留着' : 'merge-base 判定失败，留着',
			});
		} else {
			items.push({ ...base, plan: 'remove', code: 'remove', reason: 'tip 已并入 base' });
		}

		const remoteBase = { kind: 'remote-branch', target: `origin/${branch}`, branch };
		const remote = facts.remoteBranch?.[branch];
		// 远端用 ls-remote 的真实 tip 判合并，不看本地 refs/remotes（那是缓存，会陈旧）。
		const remoteMerged = facts.remoteMerged?.[branch] ?? null;
		const tip = typeof facts.remoteTip?.[branch] === 'string' ? facts.remoteTip[branch] : null;
		const tipLabel = tip ? tip.slice(0, 8) : 'tip 未知';
		if (!includeRemote) {
			items.push({ ...remoteBase, plan: 'skip', code: SKIP.deferredPhase, reason: '--no-remote' });
		} else if (remote === 'absent') {
			items.push({ ...remoteBase, plan: 'skip', code: SKIP.alreadyClean, reason: '远端已无此分支' });
		} else if (remote === 'needs-credentials') {
			items.push({ ...remoteBase, plan: 'skip', code: SKIP.needsCredentials, reason: CREDENTIAL_REASON });
		} else if (remote === 'present' && remoteMerged === true) {
			items.push({ ...remoteBase, plan: 'remove', code: 'remove', reason: `远端 tip ${tipLabel} 已并入 base` });
		} else if (remote === 'present') {
			items.push({
				...remoteBase,
				plan: 'skip',
				code: remoteMerged === false ? SKIP.unmerged : SKIP.unknownBranch,
				reason: remoteMerged === false ? `远端 tip ${tipLabel} 未并入 base，留着` : `远端 tip ${tipLabel} 判定不了是否已并入，留着`,
			});
		} else {
			items.push({
				...remoteBase,
				plan: 'skip',
				code: SKIP.remoteUnknown,
				reason: '远端状态未知（ls-remote 没结论）',
			});
		}
	}

	// 会话：P2b 不做。逐会话判定归属（谁是这条计划、谁还在跑）是另一套逻辑，
	// 顺手删会打断正在跑/等待验收的会话，留给后续阶段。
	items.push({
		kind: 'session',
		target: resources?.planId ?? null,
		branch: null,
		plan: 'skip',
		code: SKIP.deferredPhase,
		reason: 'P2b 不含会话清理：需要逐会话判定归属与活跃状态',
	});

	return { planId: resources?.planId ?? null, baseHead, items };
}

/** 按清单动手。所有副作用通过 `deps` 注入，测试里换成桩。 */
export async function applyCleanup(plan, deps = {}) {
	const dryRun = deps.dryRun === true;
	const results = [];
	let worktreeFailed = false;

	for (const item of plan.items ?? []) {
		if (item.plan !== 'remove') {
			const status = item.code === SKIP.dirtyWorktree ? 'blocked' : 'skipped';
			// 树还在（有未提交改动）：它的分支也不能动。
			if (item.kind === 'worktree' && item.code === SKIP.dirtyWorktree) worktreeFailed = true;
			results.push({ ...item, status });
			continue;
		}
		if (dryRun) {
			results.push({ ...item, status: 'planned' });
			continue;
		}
		if (item.kind === 'worktree') {
			try {
				const worktree = await deps.removeViaApi(item.target);
				if (worktree?.state !== 'removed') {
					throw new Error(`API 返回的 worktree.state=${worktree?.state ?? '缺失'}，不是 removed`);
				}
				results.push({ ...item, status: 'removed', detail: worktree.removedAt ?? null });
			} catch (error) {
				worktreeFailed = true;
				results.push({ ...item, status: 'failed', detail: messageOf(error) });
			}
			continue;
		}
		if (item.kind === 'local-branch' || item.kind === 'remote-branch') {
			// 动手前再自证一次：判定与动手之间 git 状态可能变了。
			// `confirmMerged` 收到整条 item：远端要现查 ls-remote，本地看 refs/heads。
			if (deps.confirmMerged) {
				let stillMerged = false;
				try {
					stillMerged = (await deps.confirmMerged(item)) === true;
				} catch (error) {
					results.push({ ...item, status: 'failed', detail: `复核失败：${messageOf(error)}` });
					continue;
				}
				if (!stillMerged) {
					results.push({ ...item, status: 'skipped', code: SKIP.unmerged, reason: '动手前复核：已不在 base 里' });
					continue;
				}
			}
			if (worktreeFailed) {
				// 树没删掉时分支先留着：树可能还要接着用，删了分支反而更难收拾。
				results.push({ ...item, status: 'skipped', code: SKIP.blockedByWorktree, reason: 'worktree 没删掉，分支先留着' });
				continue;
			}
			try {
				if (item.kind === 'local-branch') {
					await deps.deleteLocalBranch(item.branch);
					results.push({ ...item, status: 'deleted' });
				} else {
					await deps.deleteRemoteBranch(item.branch);
					// 远端删成功后本地 tracking ref（refs/remotes/<remote>/<branch>）不会自己消失：
					// 不清掉它，check-hub-clean 的不变量永远报残留。失败只告警，不影响这次的结论。
					const warning = await pruneRemoteTracking(deps, item.branch);
					results.push({ ...item, status: 'deleted', ...(warning ? { warning } : {}) });
				}
			} catch (error) {
				const detail = messageOf(error);
				if (item.kind === 'remote-branch' && looksLikeCredentialError(detail)) {
					// 无凭据：既不是成功也不是 error，明确记 skipped-needs-credentials。
					results.push({ ...item, status: 'skipped', code: SKIP.needsCredentials, reason: CREDENTIAL_REASON });
					continue;
				}
				results.push({ ...item, status: 'failed', detail });
			}
			continue;
		}
		results.push({ ...item, status: 'skipped', code: SKIP.deferredPhase });
	}

	return { planId: plan.planId ?? null, baseHead: plan.baseHead ?? null, results };
}

/** JSON 摘要：`changed` 为空 = 这一遍什么都没动（幂等）。 */
export function summarize(report) {
	const changed = (report.results ?? []).filter((item) => item.status === 'removed' || item.status === 'deleted');
	const failed = (report.results ?? []).filter((item) => item.status === 'failed');
	const blocked = (report.results ?? []).filter((item) => item.status === 'blocked');
	const skipped = (report.results ?? []).filter((item) => item.status === 'skipped');
	const planned = (report.results ?? []).filter((item) => item.status === 'planned');
	return {
		planId: report.planId ?? null,
		baseHead: report.baseHead ?? null,
		changed: changed.map(pick),
		planned: planned.map(pick),
		skipped: skipped.map(pick),
		failed: failed.map((item) => ({ ...pick(item), detail: item.detail ?? null })),
		blocked: blocked.map(pick),
	};
}

/** 退出码：有「该删但删不掉」（失败 / 树脏需要人看）→ 2，其余 0。 */
export function cleanupExitCode(summary) {
	return (summary.failed?.length ?? 0) + (summary.blocked?.length ?? 0) > 0 ? 2 : 0;
}

function pick(item) {
	return {
		kind: item.kind,
		target: item.target,
		branch: item.branch ?? null,
		code: item.code ?? item.status ?? null,
		...(item.reason ? { reason: item.reason } : {}),
		...(item.warning ? { warning: item.warning } : {}),
	};
}

/** tracking ref 清理：没注入就当没做，失败只告警（远端已经删掉了，这步是收尾）。 */
async function pruneRemoteTracking(deps, branch) {
	if (!deps.pruneTrackingRef) return null;
	try {
		const out = await deps.pruneTrackingRef(branch);
		if (out === false || out?.ok === false) return `本地 tracking ref 未清理：${out?.detail ?? '原因未知'}`;
		return null;
	} catch (error) {
		return `本地 tracking ref 未清理：${messageOf(error)}`;
	}
}

function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}

/* ---------------------------------------------------------------- git 事实层 */

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };

async function git(cwd, args, timeout = 15_000) {
	try {
		const { stdout, stderr } = await execFileAsync('git', ['-C', cwd, ...args], {
			env: GIT_ENV,
			timeout,
			maxBuffer: 4 * 1024 * 1024,
		});
		return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
	} catch (error) {
		return {
			ok: false,
			stdout: String(error?.stdout ?? '').trim(),
			stderr: String(error?.stderr ?? error?.message ?? '').trim(),
			code: typeof error?.code === 'number' ? error.code : null,
			timedOut: error?.killed === true || error?.signal === 'SIGTERM',
		};
	}
}

/** base 当前 tip（判定「已并入 base」的基准）。 */
export async function readBaseHead(root, baseRef = 'HEAD') {
	if (!root) return null;
	const out = await git(root, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]);
	return out.ok && out.stdout ? out.stdout : null;
}

/**
 * `<commit>` 是否已并入 base：true / false / null（查不出来）。
 * 传入的必须是能直接解析的具体 commit（tip 或 `refs/heads/<branch>`）：
 * 传裸分支名时 git 会回退到 `refs/remotes/...` 缓存，那就又回到 P2c 的错数据源了。
 */
export async function mergeBaseIsAncestor(root, commit, baseHead) {
	if (!root || !commit || !baseHead) return null;
	const out = await git(root, ['merge-base', '--is-ancestor', commit, baseHead]);
	if (out.ok) return true;
	if (out.code === 1) return false;
	return null;
}

/** 远端分支的存在性与真实 tip：`git ls-remote`（网络查询，权威来源）。 */
export async function lsRemote(root, remote, branch) {
	if (!root) return { status: 'unknown', tip: null, detail: '没有工作区根目录' };
	const out = await git(root, ['ls-remote', '--heads', remote, `refs/heads/${branch}`], 20_000);
	if (!out.ok) {
		return looksLikeCredentialError(out.stderr)
			? { status: 'needs-credentials', tip: null, detail: out.stderr }
			: { status: 'unknown', tip: null, detail: out.stderr || 'git ls-remote 失败' };
	}
	const line = out.stdout
		.split('\n')
		.map((item) => item.trim())
		.find(Boolean);
	// 没有这一行 = 远端没有这个分支。
	if (!line) return { status: 'absent', tip: null, detail: null };
	return { status: 'present', tip: line.split(/\s+/)[0] || null, detail: null };
}

/** 把远端分支拉到本地，好让 `merge-base` 认得 ls-remote 拿到的那个 commit。 */
export async function fetchBranch(root, remote, branch) {
	if (!root) return { ok: false, detail: '没有工作区根目录' };
	const out = await git(root, ['fetch', '--no-tags', '--quiet', remote, `refs/heads/${branch}`], 60_000);
	return { ok: out.ok, detail: out.ok ? null : out.stderr || 'git fetch 失败' };
}

/** 删掉本地 tracking ref：远端分支删掉后它依然在，不清理会让不变量永远报残留。 */
export async function pruneTrackingRef(root, remote, branch) {
	if (!root) return { ok: false, detail: '没有工作区根目录' };
	const out = await git(root, ['update-ref', '-d', `refs/remotes/${remote}/${branch}`]);
	return { ok: out.ok, detail: out.ok ? null : out.stderr || 'git update-ref -d 失败' };
}

/**
 * 单个远端分支的事实：存在性 + 真实 tip + 「tip 已并入 base」。
 *
 * 顺序本身就是 P2c 的修复点：ls-remote 拿 tip → 本地认不得这个 commit 就先 fetch
 * → 对 tip 做 merge-base。绝不拿本地 `refs/remotes/<remote>/<branch>` 当依据。
 * 依赖注入（`deps`）为的是测试：全部换成桩，不联网、不真 push。
 */
export async function probeRemoteBranch({ root, remote = 'origin', branch, baseHead = null, deps = {} } = {}) {
	const d = { lsRemote, mergeBaseIsAncestor, fetchBranch, ...deps };
	const probe = await d.lsRemote(root, remote, branch);
	const status = probe?.status ?? 'unknown';
	if (status !== 'present') {
		return { status, tip: probe?.tip ?? null, merged: null, detail: probe?.detail ?? null };
	}
	const tip = probe.tip ?? null;
	if (!tip || !baseHead) return { status: 'present', tip, merged: null, detail: '没有 base tip，判定不了' };
	let merged = await d.mergeBaseIsAncestor(root, tip, baseHead);
	if (merged == null) {
		const fetched = await d.fetchBranch(root, remote, branch);
		if (!fetched?.ok) {
			// 拉不下来就不知道合没合：凭据问题单记一档，其余算 unknown，绝不猜成已合并。
			const detail = `commit ${String(tip).slice(0, 8)} 本地没有，fetch 失败：${fetched?.detail ?? '原因未知'}`;
			return {
				status: looksLikeCredentialError(fetched?.detail) ? 'needs-credentials' : 'unknown',
				tip,
				merged: null,
				detail,
			};
		}
		merged = await d.mergeBaseIsAncestor(root, tip, baseHead);
	}
	return { status: 'present', tip, merged, detail: null };
}

/** 事实一次查齐，喂给 `planCleanup`。`deps` 只影响远端三项（ls-remote / merge-base / fetch）。 */
export async function gatherFacts({
	root,
	branches = [],
	worktrees = [],
	remote = 'origin',
	baseRef = 'HEAD',
	deps = {},
} = {}) {
	const baseHead = await readBaseHead(root, baseRef);
	const branchMerged = {};
	const localBranch = {};
	const remoteBranch = {};
	const remoteMerged = {};
	const remoteTip = {};
	const remoteDetail = {};
	const worktreeDirty = {};
	const remotes = root ? await git(root, ['remote']) : { ok: false, stdout: '' };
	const hasRemote = Boolean(remotes.ok && remotes.stdout.split('\n').map((name) => name.trim()).includes(remote));
	for (const worktree of worktrees) {
		if (!worktree?.id) continue;
		if (!worktree.path || !existsSync(worktree.path)) worktreeDirty[worktree.id] = null;
		else {
			const status = await git(worktree.path, ['status', '--porcelain']);
			worktreeDirty[worktree.id] = status.ok ? Boolean(status.stdout) : null;
		}
	}
	for (const branch of branches) {
		// 本地只认 refs/heads/<branch>：裸分支名会回退到 refs/remotes 缓存。
		branchMerged[branch] = await mergeBaseIsAncestor(root, `refs/heads/${branch}`, baseHead);
		const local = await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
		// exit 1 = 没有这个分支（正常），其它失败 = 查不出来。
		localBranch[branch] = local.ok ? Boolean(local.stdout) : local.code === 1 ? false : null;
		if (!root) {
			remoteBranch[branch] = 'unknown';
			remoteMerged[branch] = null;
			remoteTip[branch] = null;
		} else if (!hasRemote) {
			// 没配远端：没东西可清。
			remoteBranch[branch] = 'absent';
			remoteMerged[branch] = null;
			remoteTip[branch] = null;
		} else {
			const probed = await probeRemoteBranch({ root, remote, branch, baseHead, deps });
			remoteBranch[branch] = probed.status;
			remoteMerged[branch] = probed.merged;
			remoteTip[branch] = probed.tip;
			if (probed.detail) remoteDetail[branch] = probed.detail;
		}
	}
	return {
		root: root ?? null,
		remote,
		baseHead,
		branchMerged,
		localBranch,
		remoteBranch,
		remoteMerged,
		remoteTip,
		remoteDetail,
		worktreeDirty,
	};
}

/** 凭据类失败的特征串：ls-remote / fetch / push 的说法不一样，统一认这一组。 */
export function looksLikeCredentialError(text) {
	return /permission denied|authentication|could not read Username|could not read Password|terminal prompts disabled|access denied|repository .* not found/i.test(
		text ?? '',
	);
}

/**
 * 走 API 删树：`POST /api/worktrees/remove`。
 *
 * 必须走这条路：`removeWorktree()` 会在**当次**把注册表更新成 removed，
 * 裸 `git worktree remove` 只动磁盘，注册表留下幽灵条目。
 */
export async function removeViaApi(id, { baseUrl, token, fetchImpl = globalThis.fetch, timeoutMs = 15_000 } = {}) {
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

/** 本地分支删除（只在本进程判过「已并入」之后调用）。 */
export async function deleteLocalBranch(root, branch) {
	const out = await git(root, ['branch', '-D', branch]);
	if (!out.ok) throw new Error(out.stderr || 'git branch -D 失败');
	return out.stdout;
}

/** 远端分支删除（需要凭据；无凭据时抛错，由调用方记 skipped-needs-credentials，绝不静默跳过）。 */
export async function deleteRemoteBranch(root, branch, remote = 'origin') {
	const out = await git(root, ['push', remote, '--delete', branch], 60_000);
	if (!out.ok) throw new Error(out.stderr || 'git push --delete 失败');
	return out.stdout;
}
