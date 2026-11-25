/**
 * `hub-clean` / `check-hub-clean` 的共用核心（P2b）。
 *
 * 分两层，都是为了能被 fake 数据直接断言：
 *   - 纯函数：`collectPlanResources`（从注册表 + 任务文件收集计划归属的资源）、
 *     `planCleanup`（该不该删 / 删什么，一张动作清单）、`summarize`（JSON 摘要）；
 *   - 副作用：`gatherFacts`（git 查分支存在与是否已并入 base）、`applyCleanup`（按清单动手，
 *     删除函数由调用方注入 —— 测试里塞桩，绝不真删树、绝不真调 API）。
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
 *   - `branchMerged[branch]`: true / false / null（查不出来）；
 *   - `localBranch[branch]`: true / false / null；
 *   - `remoteBranch[branch]`: 'present' | 'absent' | 'unknown' | 'needs-credentials'。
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
		if (!includeRemote) {
			items.push({ ...remoteBase, plan: 'skip', code: SKIP.deferredPhase, reason: '--no-remote' });
		} else if (remote === 'absent') {
			items.push({ ...remoteBase, plan: 'skip', code: SKIP.alreadyClean, reason: '远端已无此分支' });
		} else if (remote === 'needs-credentials') {
			items.push({ ...remoteBase, plan: 'skip', code: SKIP.needsCredentials, reason: 'ls-remote 需要凭据/网络，未判定' });
		} else if (remote === 'present' && merged === true) {
			items.push({ ...remoteBase, plan: 'remove', code: 'remove', reason: '远端分支已在 base 里' });
		} else if (remote === 'present') {
			items.push({
				...remoteBase,
				plan: 'skip',
				code: merged === false ? SKIP.unmerged : SKIP.unknownBranch,
				reason: '远端分支未并入 base，留着',
			});
		} else {
			items.push({ ...remoteBase, plan: 'skip', code: SKIP.remoteUnknown, reason: '远端状态未知（ls-remote 没结论）' });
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
			if (deps.confirmMerged) {
				let stillMerged = false;
				try {
					stillMerged = (await deps.confirmMerged(item.branch)) === true;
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
				if (item.kind === 'local-branch') await deps.deleteLocalBranch(item.branch);
				else await deps.deleteRemoteBranch(item.branch);
				results.push({ ...item, status: 'deleted' });
			} catch (error) {
				results.push({ ...item, status: 'failed', detail: messageOf(error) });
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
	};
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

/** tip 是否已并入 base：true / false / null（查不出来）。 */
export async function isMergedInto(root, branch, baseHead) {
	if (!root || !branch || !baseHead) return null;
	const out = await git(root, ['merge-base', '--is-ancestor', branch, baseHead]);
	if (out.ok) return true;
	if (out.code === 1) return false;
	return null;
}

/** 三类事实一次查齐，喂给 `planCleanup`。 */
export async function gatherFacts({ root, branches = [], worktrees = [], remote = 'origin', baseRef = 'HEAD' } = {}) {
	const baseHead = await readBaseHead(root, baseRef);
	const branchMerged = {};
	const localBranch = {};
	const remoteBranch = {};
	const worktreeDirty = {};
	// 没配远端（纯本地仓库）时 ls-remote 会报 "does not appear to be a git repository"：
	// 那不是「查不出来」，是「没有远端可清」。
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
		branchMerged[branch] = await isMergedInto(root, branch, baseHead);
		const local = await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
		// exit 1 = 没有这个分支（正常），其它失败 = 查不出来。
		localBranch[branch] = local.ok ? Boolean(local.stdout) : local.code === 1 ? false : null;
		if (!root) remoteBranch[branch] = 'unknown';
		else if (!hasRemote) remoteBranch[branch] = 'absent'; // 没配远端：没东西可清
		else {
			const probe = await git(root, ['ls-remote', '--heads', remote, `refs/heads/${branch}`], 20_000);
			if (probe.ok) remoteBranch[branch] = probe.stdout ? 'present' : 'absent';
			else remoteBranch[branch] = looksLikeAuthFailure(probe.stderr) ? 'needs-credentials' : 'unknown';
		}
	}
	return { root: root ?? null, remote, baseHead, branchMerged, localBranch, remoteBranch, worktreeDirty };
}

function looksLikeAuthFailure(text) {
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

/** 远端分支删除（需要凭据；失败就是失败，别静默吞掉）。 */
export async function deleteRemoteBranch(root, branch, remote = 'origin') {
	const out = await git(root, ['push', remote, '--delete', branch], 60_000);
	if (!out.ok) throw new Error(out.stderr || 'git push --delete 失败');
	return out.stdout;
}
