/**
 * 计划资源账（P4）：`hub_plan close` 的前置条件与内建清理。
 *
 * **不落第二份注册表**（K16 的结论）：计划名下的资源全部现算——
 *   - 树 / 分支从 `runtime/worktrees.json` + `runtime/hub/tasks/*.json` 派生，三条归属路径
 *     （`worktree.planId` / 任务 `worktreeId` 反查 / `worktree.taskId` 归该计划任务）；
 *   - 每棵树现算 `tip`（`git rev-parse`）、`merged`（`git merge-base --is-ancestor <tip> <base>`）、
 *     `dirty`（`git status --porcelain`）；
 *   - 远端分支只认 `git ls-remote` 的真实 tip：本地 `refs/remotes/<remote>/<branch>` 是缓存，
 *     远端删掉后它还在、也可能停在旧 commit（P2c 的实战 bug）。
 *
 * 这一层同时是 `scripts/hub-clean-core.mjs` 的实现来源：脚本 import 这里的函数，**不保留第二份**。
 * 两边口径（归属三条路、远端现查、脏树不删、已并入才删 —— 例外：cancelled / failed 任务的
 * 产物按放弃处理，未并入也删）必须一样，否则又是「两份真相不同步」。
 *
 * 约定（见 docs/known-issues.md「清理 / 取消级联 / 会话归档 / 暂停矩阵 / 主脑工作模式 / playbook」）：
 *   - worktree 只能走 `removeWorktree()`（服务内）/ `POST /api/worktrees/remove`（CLI），
 *     因为注册表要在当次更新；裸 `git worktree remove` 会留下幽灵条目；
 *   - 先在事实层面自证「已并入 base」才动手，同一件事不重复删（幂等）；
 *   - 会话只归档到 `archive/<YYYY-MM>/`，**只 move、绝不删**；只动 cancelled/failed 任务的会话；
 *   - 两种模式口径不混：`--plan` 管计划名下的树 / 分支 / 会话；工作区模式只管无主历史账
 *     （planId 为空）的会话，不碰任何树与分支。
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { SESSION_DIR } from '../paths.ts';
import { getWorkspace } from '../workspaces.ts';
import { removeWorktree, worktreesFile } from '../worktrees.ts';

const execFileAsync = promisify(execFile);

/** 动作类型。顺序即执行顺序骨架（worktree → 本地分支 → 远端分支 → 会话）。 */
export const ACTION_KINDS = ['worktree', 'local-branch', 'remote-branch', 'session'];

/** 跳过的原因码；`--dry-run` 与报告都直接用它，别在别处再编一套字符串。 */
export const SKIP: Record<string, string> = {
	alreadyClean: 'already-clean',
	unmerged: 'unmerged',
	unknownBase: 'unknown-base',
	unknownBranch: 'unknown-branch',
	needsCredentials: 'skipped-needs-credentials',
	dirtyWorktree: 'dirty-worktree',
	remoteUnknown: 'remote-unknown',
	deferredPhase: 'deferred-phase',
	blockedByWorktree: 'blocked-by-worktree',
	alreadyArchived: 'already-archived',
	noSession: 'no-session',
};

/** 会话可以归档的任务状态：只有这两种是「已收场、不会再用这条会话」。 */
export const ARCHIVABLE_STATUSES = ['cancelled', 'failed'];

/**
 * 「产物按放弃处理」的文案：cancelled / failed 任务名下未并入 base 的树 / 分支也一律删。
 *
 * 「未并入 base」原本被当作「可能还有用」的证据，但对已取消的任务这个推断不成立 ——
 * 取消本身就是「不要了」的信号。原来的规则把两件事混在一起：① 内容是否已在 base；
 * ② 这份产物还有没有人要。② 由任务状态回答，不该再让人去猜（见 docs/known-issues.md「清理 / 取消级联 / 会话归档 / 暂停矩阵 / 主脑工作模式 / playbook」
 * 「已取消 / 失败任务的产物」）。
 */
export const ABANDONED_REASON_LABEL: Record<string, string> = {
	cancelled: '任务已取消，产物按放弃处理',
	failed: '任务已失败，产物按放弃处理',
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
export function collectPlanResources({ planId, workspaceId = null, tasks = [], worktrees = [] }: any = {}) {
	const notes: string[] = [];
	const planTasks = (tasks ?? []).filter((task: any) => task && task.planId === planId);
	const planTaskIds = new Set(planTasks.map((task: any) => task.id));
	const taskByWorktree = new Map<string, any>();
	for (const task of planTasks) {
		if (typeof task.worktreeId === 'string' && task.worktreeId) taskByWorktree.set(task.worktreeId, task);
	}
	const seen = new Set<string>();
	const trees: any[] = [];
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
		tasks: planTasks.map((task: any) => ({
			id: task.id,
			status: task.status,
			worktreeId: task.worktreeId ?? null,
			planId: task.planId ?? null,
			sessionId: typeof task.sessionId === 'string' && task.sessionId ? task.sessionId : null,
			endedAt: typeof task.endedAt === 'number' ? task.endedAt : null,
			updatedAt: typeof task.updatedAt === 'number' ? task.updatedAt : null,
		})),
		notes,
	};
}

/**
 * 纯决策：把资源 + 事实翻译成动作清单。
 *
 * `facts` 全部由 `gatherFacts` 查好：
 *   - `baseHead`: 工作区 HEAD（判定的 base 当前 tip），查不到就是 null；
 *   - `branchTip[branch]`: 本地 `refs/heads/<branch>` 的 tip；
 *   - `branchMerged[branch]`: true / false / null —— 本地分支是否已并入 base；
 *   - `localBranch[branch]`: true / false / null；
 *   - `remoteBranch[branch]`: 'present' | 'absent' | 'unknown' | 'needs-credentials'；
 *   - `remoteMerged[branch]`: true / false / null —— **ls-remote 的真实 tip** 是否已并入 base；
 *   - `remoteTip[branch]`: ls-remote 拿到的 tip（判不出来的就是 null）。
 *
 * 远端分支的「已合并」只认 `remoteMerged`：`branchMerged` 是本地分支的事，
 * 两者混用正是 P2c 修掉的那个 bug。
 *
 * 每项：`{ kind, target, branch, plan: 'remove'|'skip'|'archive', code, reason, tip }`。
 * `plan: 'skip'` 的项也要出现在结果里 —— 报告要能回答「为什么没动」。
 *
 * `sessions` 是 `gatherSessionFacts` 的结果（会话三件套在哪）；不给就只记一条「没有会话要归档」。
 * 它单独走一条事实链：git 查不到会话文件，所以不塞进 `gatherFacts`。
 *
 * 放弃口径：未并入 base + 任务状态 ∈ {cancelled, failed} → 动作是 `remove` 而不是 `skip`
 * （产物已被放弃，不再留给人猜）；running / reported / queued 等活任务的未并入分支照旧 skip。
 */
export function planCleanup({ resources, facts = {}, includeRemote = true, sessions = null }: any = {}) {
	const items: any[] = [];
	const branches = new Map<string, any>();
	const baseHead = facts.baseHead ?? null;

	// 放弃口径的任务状态可达性：resources.tasks 里已带 status（collectPlanResources 的既有字段），
	// 按「树.taskId → 任务」与「任务.worktreeId → 树」两条归属反查，查不到就当活任务（保守：维持 skip）。
	const statusByTaskId = new Map<string, string>();
	const statusByWorktreeId = new Map<string, string>();
	for (const task of resources?.tasks ?? []) {
		if (!task || typeof task.status !== 'string') continue;
		if (typeof task.id === 'string' && task.id) statusByTaskId.set(task.id, task.status);
		if (typeof task.worktreeId === 'string' && task.worktreeId) statusByWorktreeId.set(task.worktreeId, task.status);
	}
	const abandonedOf = (worktree: any): string | null => {
		const status =
			(typeof worktree?.taskId === 'string' && statusByTaskId.get(worktree.taskId)) ||
			(typeof worktree?.id === 'string' && statusByWorktreeId.get(worktree.id)) ||
			null;
		return status && ARCHIVABLE_STATUSES.includes(status) ? status : null;
	};
	// cancelled / failed 名下未并入的资源 → remove；reason 必带「放弃处理」与 tip sha。
	const abandonDecision = (worktree: any, tip: string | null) => {
		const status = abandonedOf(worktree);
		if (!status) return null;
		return {
			taskStatus: status,
			plan: 'remove' as const,
			code: 'remove',
			reason: `${ABANDONED_REASON_LABEL[status]}；tip=${tip ?? '未知'}`,
		};
	};

	for (const worktree of resources?.worktrees ?? []) {
		const merged = worktree.branch ? facts.branchMerged?.[worktree.branch] ?? null : null;
		if (worktree.branch) branches.set(worktree.branch, worktree);
		const base = {
			kind: 'worktree',
			target: worktree.id,
			branch: worktree.branch || null,
			tip: worktree.branch ? facts.branchTip?.[worktree.branch] ?? null : null,
		};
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
			const abandon = abandonDecision(worktree, base.tip);
			if (abandon) items.push({ ...base, ...abandon });
			else items.push({ ...base, plan: 'skip', code: SKIP.unmerged, reason: `分支未并入 base ${baseHead.slice(0, 8)}` });
		} else {
			items.push({ ...base, plan: 'skip', code: SKIP.unknownBranch, reason: 'merge-base 判定失败（git 报错），不敢删树' });
		}
	}

	for (const [branch, worktree] of branches) {
		const base = {
			kind: 'local-branch',
			target: branch,
			branch,
			tip: facts.branchTip?.[branch] ?? null,
			worktreeId: worktree.id,
		};
		const exists = facts.localBranch?.[branch];
		const merged = facts.branchMerged?.[branch] ?? null;
		if (exists === false) {
			items.push({ ...base, plan: 'skip', code: SKIP.alreadyClean, reason: '本地分支已不存在' });
		} else if (exists == null) {
			items.push({ ...base, plan: 'skip', code: SKIP.unknownBranch, reason: 'git 查不到本地分支（工作区不可用？）' });
		} else if (merged !== true) {
			// 放弃口径只在「明确未并入」时生效；merge-base 判不出来（null）保守照旧 skip。
			const abandon = merged === false ? abandonDecision(worktree, facts.branchTip?.[branch] ?? null) : null;
			if (abandon) {
				items.push({ ...base, ...abandon });
			} else {
				items.push({
					...base,
					plan: 'skip',
					code: merged === false ? SKIP.unmerged : SKIP.unknownBranch,
					reason: merged === false ? '分支未并入 base，留着' : 'merge-base 判定失败，留着',
				});
			}
		} else {
			items.push({ ...base, plan: 'remove', code: 'remove', reason: 'tip 已并入 base' });
		}

		const remoteBase = { kind: 'remote-branch', target: `origin/${branch}`, branch, tip: facts.remoteTip?.[branch] ?? null };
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
			// 没凭据仍然是 skip，但不留给人猜：写清待删的是哪个分支、tip 是什么（远端查不到就用本地 tip）。
			const localTip = facts.branchTip?.[branch] ?? null;
			items.push({
				...remoteBase,
				plan: 'skip',
				code: SKIP.needsCredentials,
				reason: `${CREDENTIAL_REASON}；待判定删除的分支 ${branch}（本地 tip=${localTip ?? '未知'}，远端 tip 查不到）`,
			});
		} else if (remote === 'present' && remoteMerged === true) {
			items.push({ ...remoteBase, plan: 'remove', code: 'remove', reason: `远端 tip ${tipLabel} 已并入 base` });
		} else if (remote === 'present') {
			const abandon = remoteMerged === false ? abandonDecision(worktree, tip) : null;
			if (abandon) {
				items.push({ ...remoteBase, ...abandon, reason: `${abandon.reason}（远端 tip ${tipLabel} 未并入 base）` });
			} else {
				items.push({
					...remoteBase,
					plan: 'skip',
					code: remoteMerged === false ? SKIP.unmerged : SKIP.unknownBranch,
					reason: remoteMerged === false ? `远端 tip ${tipLabel} 未并入 base，留着` : `远端 tip ${tipLabel} 判定不了是否已并入，留着`,
				});
			}
		} else {
			items.push({
				...remoteBase,
				plan: 'skip',
				code: SKIP.remoteUnknown,
				reason: '远端状态未知（ls-remote 没结论）',
			});
		}
	}

	// 会话：只归档 cancelled/failed 任务的三件套（`planSessionArchive`），不看别的状态。
	items.push(
		...planSessionArchive({
			planId: resources?.planId ?? null,
			workspaceId: resources?.workspaceId ?? null,
			sessions,
		}),
	);

	// `mode` 一路带下去：摘要要能区分「计划名下的账」与「无主历史账」。
	return { planId: resources?.planId ?? null, mode: resources?.mode ?? 'plan', baseHead, items };
}

/**
 * 无主任务：**没有 planId** 的 cancelled/failed 任务（计划名下的账归 `--plan` 模式，别抢）。
 *
 * workspaceId 认定：等于 `--workspace` 的算本工作区；`null` 视为本工作区（workspaceId 字段
 * 是后加的，旧任务没有它，但它们都在 turn-pi 里跑）；明确是别的 workspace 的一律不算。
 */
export function isOrphanTask(task: any, workspaceId: string | null = null): boolean {
	if (!task || task.planId) return false;
	const ws = task.workspaceId ?? null;
	if (!workspaceId) return true;
	return ws === null || ws === workspaceId;
}

/**
 * 工作区模式的资源：只收集「无主」的 cancelled/failed 任务，**不做任何 git 侧动作**。
 *
 * 两条路径口径分工（见 docs/known-issues.md「清理 / 取消级联 / 会话归档 / 暂停矩阵 / 主脑工作模式 / playbook」）：`--plan` 管计划名下的树 / 分支 / 会话，
 * 工作区模式只管无主历史账（planId 为空）的会话归档。所以这里 `worktrees: []`：
 * 工作区级的活树该由各自的计划或人处理，不能借「无主」名义删树。
 *
 * 带 planId 的 cancelled/failed 任务故意不进来，只在 notes 里点名 —— 那是 `--plan` 的职责。
 */
export function collectWorkspaceResources({ workspaceId = null, tasks = [] }: any = {}) {
	const notes: string[] = [];
	const picked: any[] = [];
	const planned: string[] = [];
	const foreign: string[] = [];
	for (const task of tasks ?? []) {
		if (!task || !ARCHIVABLE_STATUSES.includes(task.status)) continue;
		if (task.planId) {
			planned.push(task.id);
			continue;
		}
		if (!isOrphanTask(task, workspaceId)) {
			foreign.push(`${task.id}(workspaceId=${task.workspaceId})`);
			continue;
		}
		picked.push({
			id: task.id,
			status: task.status,
			worktreeId: task.worktreeId ?? null,
			planId: null,
			sessionId: typeof task.sessionId === 'string' && task.sessionId ? task.sessionId : null,
			endedAt: typeof task.endedAt === 'number' ? task.endedAt : null,
			updatedAt: typeof task.updatedAt === 'number' ? task.updatedAt : null,
		});
	}
	if (planned.length) {
		notes.push(
			`跳过 ${planned.length} 个带 planId 的 cancelled/failed 任务（${planned.join('、')}）：` +
				'计划名下的账归 --plan 模式，工作区模式不碰',
		);
	}
	if (foreign.length) {
		notes.push(`跳过 ${foreign.length} 个别的 workspace 的无主任务（${foreign.join('、')}）：不是 --workspace ${workspaceId ?? '-'}`);
	}
	return { mode: 'workspace', planId: null, workspaceId, worktrees: [], tasks: picked, notes };
}

/* ------------------------------------------------------------ 会话归档（决策层） */

/**
 * 会话三件套在文件名里的形状：`<ISO时间戳>_<sessionId>.jsonl[.calls.ndjson|.payloads]`。
 * 后缀拼在 `.jsonl` 后面，所以只认这三种，别的名字一律不碰（`.session-snapshots.json` 就靠这个排除）。
 */
export const SESSION_SUFFIXES = ['', '.calls.ndjson', '.payloads'];

/** 文件名前缀是会话起始时间（`2026-11-17T03-38-00-078Z`）：月份直接从前 7 个字符读。 */
export function monthOfSessionBase(base: any): string | null {
	const match = /^(\d{4}-\d{2})-\d{2}T/.exec(typeof base === 'string' ? base : '');
	return match ? match[1] : null;
}

/** 把一批文件名按会话归组：`base -> 三件套里实际存在的那些`。纯函数。 */
export function groupSessionObjects(names: any[] = [], sessionId: string | null = null): Map<string, string[]> {
	const out = new Map<string, string[]>();
	if (!sessionId) return out;
	const needle = `_${sessionId}.jsonl`;
	for (const name of names ?? []) {
		if (typeof name !== 'string') continue;
		const at = name.indexOf(needle);
		if (at <= 0) continue;
		const rest = name.slice(at + needle.length);
		if (!SESSION_SUFFIXES.includes(rest)) continue;
		const base = name.slice(0, at);
		const list = out.get(base) ?? [];
		list.push(name);
		out.set(base, list);
	}
	return out;
}

/**
 * 一条会话的三态判定（纯函数）：
 *   - `root`：根目录里还有对象 → 该归档（`files` **只**列根目录的那些，archive 里已有的不重列）；
 *   - `archived`：根目录没了、archive/ 里有 → `skip(already-archived)`；
 *   - `none`：两处都没有（或任务根本没有 sessionId）→ `skip(no-session)`。
 */
export function sessionState({ sessionId = null, rootNames = [], archiveNames = [] }: any = {}) {
	if (!sessionId) {
		return { state: 'none', reason: '任务没有 sessionId（从未起过会话）', files: [], bases: [], month: null };
	}
	const inRoot = groupSessionObjects(rootNames, sessionId);
	const archived = groupSessionObjects(archiveNames, sessionId);
	if (inRoot.size) {
		const bases = [...inRoot.keys()].sort();
		const files = [...inRoot.values()].flat().sort();
		return {
			state: 'root',
			reason: `${files.length} 个对象还在会话根目录`,
			files,
			bases,
			month: monthOfSessionBase(bases[bases.length - 1]),
		};
	}
	if (archived.size) {
		const bases = [...archived.keys()].sort();
		const files = [...archived.values()].flat().sort();
		return {
			state: 'archived',
			reason: `${files.length} 个对象已在 archive/`,
			files,
			bases,
			month: monthOfSessionBase(bases[bases.length - 1]),
		};
	}
	return { state: 'none', reason: '会话文件不存在（根与 archive/ 都没有）', files: [], bases: [], month: null };
}

/**
 * 从计划资源里挑出「会话可能该归档」的任务：**只有 cancelled / failed**。
 * done / reported / running / awaiting_accept 一律不进来 —— 它们可能还要回看会话。
 * 同一 sessionId 只出一项（重名不重复移动）。
 */
export function collectSessionTargets(resources: any) {
	const seen = new Set<string>();
	const targets: any[] = [];
	for (const task of resources?.tasks ?? []) {
		if (!task || !ARCHIVABLE_STATUSES.includes(task.status)) continue;
		const sessionId = typeof task.sessionId === 'string' && task.sessionId ? task.sessionId : null;
		const key = sessionId ?? `task:${task.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		targets.push({
			taskId: task.id,
			sessionId,
			status: task.status,
			endedAt: task.endedAt ?? null,
			updatedAt: task.updatedAt ?? null,
		});
	}
	return targets;
}

/** 目录列表（只读）：不存在就返回空数组，不抛。`{ name, isDir }` 形状便于区分 archive 的月份目录。 */
export function listDirEntries(dir: any) {
	try {
		return readdirSync(dir, { withFileTypes: true }).map((entry) => ({ name: entry.name, isDir: entry.isDirectory() }));
	} catch {
		return [];
	}
}

function monthOfTask(target: any) {
	const stamp = target?.endedAt ?? target?.updatedAt ?? null;
	if (typeof stamp !== 'number' || !Number.isFinite(stamp)) return null;
	try {
		return new Date(stamp).toISOString().slice(0, 7);
	} catch {
		return null;
	}
}

/**
 * 会话事实：根目录有哪些对象、archive/<YYYY-MM>/ 下有哪些对象。
 * 只读；`deps.listDir` 可注入（测试缝假目录，绝不碰真会话目录）。
 */
export async function gatherSessionFacts({ targets = [], root = null, deps = {} }: any = {}) {
	const d = { listDir: listDirEntries, now: () => Date.now(), ...deps };
	const at = (dir: any): any[] => {
		if (!dir) return [];
		return (d.listDir(dir) ?? []).map((entry: any) =>
			typeof entry === 'string' ? { name: entry, isDir: false } : entry,
		);
	};
	const rootEntries = at(root);
	const rootNames = rootEntries.map((entry) => entry.name);
	const archiveRoot = root ? join(root, 'archive') : null;
	const months: string[] = [];
	const archiveNames: string[] = [];
	for (const entry of at(archiveRoot)) {
		if (!entry.isDir) continue;
		months.push(entry.name);
		for (const one of at(join(archiveRoot, entry.name))) archiveNames.push(one.name);
	}
	const nowMonth = new Date(d.now()).toISOString().slice(0, 7);
	const entries: any[] = [];
	for (const target of targets) {
		const state = sessionState({ sessionId: target.sessionId, rootNames, archiveNames });
		// 归档到「会话起始时间」那个月；文件名读不出来才退回任务结束时间 / 当前月。
		entries.push({ ...target, ...state, month: state.month ?? monthOfTask(target) ?? nowMonth });
	}
	return { root, months, rootNames, archiveNames, entries };
}

/**
 * 纯决策：一条会话一项。`archive` 是唯一会动手的动作（move，不删）。
 */
export function planSessionArchive({ planId = null, workspaceId = null, sessions = null, entries = null }: any = {}) {
	const list = entries ?? sessions?.entries ?? [];
	if (!list.length) {
		return [
			{
				kind: 'session',
				target: planId ?? workspaceId,
				branch: null,
				plan: 'skip',
				code: SKIP.noSession,
				reason: planId
					? '本计划没有 cancelled/failed 任务，没有会话要归档'
					: '本工作区没有无主的 cancelled/failed 任务，没有会话要归档',
			},
		];
	}
	return list.map((entry: any) => {
		const base = {
			kind: 'session',
			target: entry.sessionId ?? entry.taskId,
			branch: null,
			taskId: entry.taskId,
			sessionId: entry.sessionId ?? null,
			status: entry.status,
		};
		if (entry.state === 'archived') {
			return {
				...base,
				plan: 'skip',
				code: SKIP.alreadyArchived,
				files: entry.files ?? [],
				reason: `任务 ${entry.taskId} 已 ${entry.status}：会话已在 archive/，不重复动`,
			};
		}
		if (entry.state === 'none') {
			return {
				...base,
				plan: 'skip',
				code: SKIP.noSession,
				files: [],
				reason: `任务 ${entry.taskId} 已 ${entry.status}：${entry.reason ?? '会话文件不存在'}`,
			};
		}
		return {
			...base,
			plan: 'archive',
			code: 'archive',
			month: entry.month,
			files: entry.files ?? [],
			reason: `任务 ${entry.taskId} 已 ${entry.status}：${(entry.files ?? []).length} 个对象在根目录，归档到 archive/${entry.month}`,
		};
	});
}

/**
 * 真动手：把三件套 `rename` 到 `archive/<YYYY-MM>/`（同设备 rename，不拷贝、不删）。
 * 目标已有同名对象就**跳过**（绝不覆盖），所以重跑不会搬第二遍。
 * `deps` 的 listDir / moveFile / ensureDir 都可注入。
 */
export async function archiveSessionObjects({ root, item, deps = {} }: any = {}) {
	if (!root) throw new Error('缺少会话根目录');
	if (!item?.month) throw new Error(`会话 ${item?.sessionId ?? '-'} 没有归档月份`);
	const d = {
		listDir: (dir: any) => listDirEntries(dir).map((entry) => entry.name),
		moveFile: async (from: string, to: string) => renameSync(from, to),
		ensureDir: (dir: string) => mkdirSync(dir, { recursive: true }),
		...deps,
	};
	const destDir = join(root, 'archive', item.month);
	const existing = new Set((await d.listDir(destDir)) ?? []);
	const moved: string[] = [];
	const skipped: string[] = [];
	for (const name of item.files ?? []) {
		if (existing.has(name)) {
			skipped.push(name);
			continue;
		}
		await d.ensureDir(destDir);
		await d.moveFile(join(root, name), join(destDir, name));
		moved.push(name);
	}
	return { destDir, moved, skipped };
}

/** 按清单动手。所有副作用通过 `deps` 注入，测试里换成桩。 */
export async function applyCleanup(plan: any, deps: any = {}) {
	const dryRun = deps.dryRun === true;
	const results: any[] = [];
	let worktreeFailed = false;

	for (const item of plan.items ?? []) {
		if (item.plan !== 'remove' && !(item.kind === 'session' && item.plan === 'archive')) {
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
		if (item.kind === 'session') {
			// 只 move、绝不删；目标已有同名对象就跳过（幂等：第二遍不会搬第二遍）。
			if (!deps.archiveSession) {
				results.push({ ...item, status: 'failed', detail: '没有注入 archiveSession，不做隐式移动' });
				continue;
			}
			try {
				const out = await deps.archiveSession(item);
				const moved = Array.isArray(out?.moved) ? out.moved : [];
				const duplicated = Array.isArray(out?.skipped) ? out.skipped : [];
				const detail = `${moved.length} 个对象 → ${out?.destDir ?? '-'}${duplicated.length ? `；已存在跳过 ${duplicated.length}` : ''}`;
				results.push(
					moved.length
						? { ...item, status: 'archived', files: moved, detail }
						: { ...item, status: 'skipped', code: SKIP.alreadyArchived, detail },
				);
			} catch (error) {
				results.push({ ...item, status: 'failed', detail: messageOf(error) });
			}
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
			// 例外：cancelled / failed 任务的资源按「产物放弃」判的 remove —— 它们本来就不在 base 里，
			// 再复核「已并入」会让这条口径永远走不到删除那一步。
			const isAbandonRemove = item.taskStatus != null && ARCHIVABLE_STATUSES.includes(item.taskStatus);
			if (deps.confirmMerged && !isAbandonRemove) {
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

	return { planId: plan.planId ?? null, mode: plan.mode ?? 'plan', baseHead: plan.baseHead ?? null, results };
}

/** JSON 摘要：`changed` 为空 = 这一遍什么都没动（幂等）。 */
export function summarize(report: any) {
	const changed = (report.results ?? []).filter(
		(item: any) => item.status === 'removed' || item.status === 'deleted' || item.status === 'archived',
	);
	const failed = (report.results ?? []).filter((item: any) => item.status === 'failed');
	const blocked = (report.results ?? []).filter((item: any) => item.status === 'blocked');
	const skipped = (report.results ?? []).filter((item: any) => item.status === 'skipped');
	const planned = (report.results ?? []).filter((item: any) => item.status === 'planned');
	return {
		mode: report.mode ?? 'plan',
		planId: report.planId ?? null,
		baseHead: report.baseHead ?? null,
		changed: changed.map(pick),
		planned: planned.map(pick),
		skipped: skipped.map(pick),
		failed: failed.map((item: any) => ({ ...pick(item), detail: item.detail ?? null })),
		blocked: blocked.map(pick),
	};
}

/** 退出码：有「该删但删不掉」（失败 / 树脏需要人看）→ 2，其余 0。 */
export function cleanupExitCode(summary: any): number {
	return (summary.failed?.length ?? 0) + (summary.blocked?.length ?? 0) > 0 ? 2 : 0;
}

function pick(item: any) {
	return {
		kind: item.kind,
		target: item.target,
		branch: item.branch ?? null,
		tip: item.tip ?? null,
		code: item.code ?? item.status ?? null,
		...(item.taskId ? { taskId: item.taskId } : {}),
		...(item.files?.length ? { files: item.files } : {}),
		...(item.reason ? { reason: item.reason } : {}),
		...(item.warning ? { warning: item.warning } : {}),
	};
}

/** tracking ref 清理：没注入就当没做，失败只告警（远端已经删掉了，这步是收尾）。 */
async function pruneRemoteTracking(deps: any, branch: string): Promise<string | null> {
	if (!deps.pruneTrackingRef) return null;
	try {
		const out = await deps.pruneTrackingRef(branch);
		if (out === false || out?.ok === false) return `本地 tracking ref 未清理：${out?.detail ?? '原因未知'}`;
		return null;
	} catch (error) {
		return `本地 tracking ref 未清理：${messageOf(error)}`;
	}
}

function messageOf(error: any): string {
	return error instanceof Error ? error.message : String(error);
}

/* ---------------------------------------------------------------- git 事实层 */

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };

/** git 的唯一执行点（`cwd` 必须显式给）：返回 stdout / stderr / 退出码，从不抛。 */
export async function git(cwd: string, args: string[], timeout = 15_000) {
	if (!cwd) return { ok: false, stdout: '', stderr: '没有工作区根目录', code: null };
	try {
		const { stdout, stderr } = await execFileAsync('git', ['-C', cwd, ...args], {
			env: GIT_ENV,
			timeout,
			maxBuffer: 4 * 1024 * 1024,
		});
		return { ok: true, stdout: stdout.trim(), stderr: stderr.trim(), code: 0 };
	} catch (error: any) {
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
export async function readBaseHead(root: string | null, baseRef = 'HEAD'): Promise<string | null> {
	if (!root) return null;
	const out = await git(root, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]);
	return out.ok && out.stdout ? out.stdout : null;
}

/**
 * `<commit>` 是否已并入 base：true / false / null（查不出来）。
 * 传入的必须是能直接解析的具体 commit（tip 或 `refs/heads/<branch>`）：
 * 传裸分支名时 git 会回退到 `refs/remotes/...` 缓存，那就又回到 P2c 的错数据源了。
 */
export async function mergeBaseIsAncestor(
	root: string | null,
	commit: string | null,
	baseHead: string | null,
): Promise<boolean | null> {
	if (!root || !commit || !baseHead) return null;
	const out = await git(root, ['merge-base', '--is-ancestor', commit, baseHead]);
	if (out.ok) return true;
	if (out.code === 1) return false;
	return null;
}

/** 远端分支的存在性与真实 tip：`git ls-remote`（网络查询，权威来源）。 */
export async function lsRemote(root: string | null, remote = 'origin', branch: string) {
	if (!root) return { status: 'unknown', tip: null, detail: '没有工作区根目录' };
	const out = await git(root, ['ls-remote', '--heads', remote, `refs/heads/${branch}`], 20_000);
	if (!out.ok) {
		return looksLikeCredentialError(out.stderr)
			? { status: 'needs-credentials', tip: null, detail: out.stderr }
			: { status: 'unknown', tip: null, detail: out.stderr || 'git ls-remote 失败' };
	}
	// 看输出、不看退出码：没有这一行 = 远端没有这个分支。
	const line = out.stdout
		.split('\n')
		.map((item) => item.trim())
		.find(Boolean);
	if (!line) return { status: 'absent', tip: null, detail: null };
	return { status: 'present', tip: line.split(/\s+/)[0] || null, detail: null };
}

/** 把远端分支拉到本地，好让 `merge-base` 认得 ls-remote 拿到的那个 commit。 */
export async function fetchBranch(root: string | null, remote = 'origin', branch: string) {
	if (!root) return { ok: false, detail: '没有工作区根目录' };
	const out = await git(root, ['fetch', '--no-tags', '--quiet', remote, `refs/heads/${branch}`], 60_000);
	return { ok: out.ok, detail: out.ok ? null : out.stderr || 'git fetch 失败' };
}

/** 删掉本地 tracking ref：远端分支删掉后它依然在，不清理会让不变量永远报残留。 */
export async function pruneTrackingRef(root: string | null, remote = 'origin', branch: string) {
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
export async function probeRemoteBranch({ root, remote = 'origin', branch, baseHead = null, deps = {} }: any = {}) {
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
}: any = {}) {
	const baseHead = await readBaseHead(root, baseRef);
	const branchMerged: Record<string, boolean | null> = {};
	const branchTip: Record<string, string | null> = {};
	const localBranch: Record<string, boolean | null> = {};
	const remoteBranch: Record<string, string> = {};
	const remoteMerged: Record<string, boolean | null> = {};
	const remoteTip: Record<string, string | null> = {};
	const remoteDetail: Record<string, string> = {};
	const worktreeDirty: Record<string, boolean | null> = {};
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
		branchTip[branch] = local.ok && local.stdout ? local.stdout : null;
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
		branchTip,
		localBranch,
		remoteBranch,
		remoteMerged,
		remoteTip,
		remoteDetail,
		worktreeDirty,
	};
}

/** 凭据类失败的特征串：ls-remote / fetch / push 的说法不一样，统一认这一组。 */
export function looksLikeCredentialError(text: any): boolean {
	return /permission denied|authentication|could not read Username|could not read Password|terminal prompts disabled|access denied|repository .* not found/i.test(
		text ?? '',
	);
}

/** 本地分支删除（只在本进程判过「已并入」之后调用）。 */
export async function deleteLocalBranch(root: string | null, branch: string) {
	if (!root) throw new Error('没有工作区根目录');
	const out = await git(root, ['branch', '-D', branch]);
	if (!out.ok) throw new Error(out.stderr || 'git branch -D 失败');
	return out.stdout;
}

/** 远端分支删除（需要凭据；无凭据时抛错，由调用方记 skipped-needs-credentials，绝不静默跳过）。 */
export async function deleteRemoteBranch(root: string | null, branch: string, remote = 'origin') {
	if (!root) throw new Error('没有工作区根目录');
	const out = await git(root, ['push', remote, '--delete', branch], 60_000);
	if (!out.ok) throw new Error(out.stderr || 'git push --delete 失败');
	return out.stdout;
}

/* ------------------------------------------------------- close 的资源账 / 清理 */

/** close 报告里的资源状态标签：ready = 已并入、可删；其余是「为什么还在」。 */
export type PlanResourceState = 'ready' | 'unmerged' | 'dirty' | 'remote-skip' | 'clean';

/** 一条资源的现状（快照用；不含处理函数）。 */
export interface PlanResourceItem {
	kind: string;
	target: string;
	branch: string | null;
	tip: string | null;
	state: PlanResourceState;
	code: string | null;
	reason: string;
}

/** 清理账：close 落成一条 `cleanup` 判断（事实：关的那一刻删了什么 / 跳过什么 / 卡在哪）。 */
export interface PlanCleanupSnapshot {
	baseHead: string | null;
	removed: PlanResourceItem[];
	skipped: PlanResourceItem[];
	blocked: PlanResourceItem[];
}

/** 资源账：`resources` 是归属事实，`items` 是决策清单，`blocking` 是「还不能关」的那些。 */
export interface PlanResourceLedger {
	planId: string;
	root: string | null;
	baseHead: string | null;
	resources: any;
	facts: any;
	plan: any;
	items: PlanResourceItem[];
	blocking: PlanResourceItem[];
	sessions: any;
}

/** 测试缝：生产不传；check 脚本用假 git / 假目录替换掉真实副作用。 */
export interface PlanResourceDeps {
	readWorktrees?: () => Promise<any[]>;
	/** 直接给现成的事实（测试缝：不跑 git / 不联网）。生产不传。 */
	facts?: any;
	workspaceRoot?: (workspaceId: string | null) => string | null;
	sessionRoot?: string;
	remote?: string;
	removeViaApi?: (id: string) => Promise<any>;
	deleteLocalBranch?: (branch: string) => Promise<any>;
	deleteRemoteBranch?: (branch: string) => Promise<any>;
	confirmMerged?: (item: any) => Promise<boolean>;
	pruneTrackingRef?: (branch: string) => Promise<any>;
	archiveSession?: (item: any) => Promise<any>;
	listDir?: (dir: string) => any;
}

/** 读注册表（只读，不改内存里的注册表）：close 的资源账永远从盘上的事实派生。 */
export async function readWorktreeRegistry(file = worktreesFile()): Promise<any[]> {
	try {
		const raw = JSON.parse(await readFile(file, 'utf8'));
		return Array.isArray(raw?.worktrees) ? raw.worktrees : [];
	} catch {
		return [];
	}
}

/**
 * 这条资源为什么还挡着 close：
 *  - 还要删 / 还要归档 → 挡；
 *  - 明确的「删不掉 / 判不了」（未并入、脏、缺凭据、远端未知、工作区不可用、被树挡住）→ 挡；
 *  - `already-clean` / `already-archived` / `no-session` / `--no-remote` → 不挡（没什么可做）。
 */
export function isBlockingResource(item: any): boolean {
	if (!item) return false;
	if (item.plan === 'remove' || item.plan === 'archive') return true;
	if (item.plan !== 'skip') return true;
	return [
		SKIP.unmerged,
		SKIP.dirtyWorktree,
		SKIP.needsCredentials,
		SKIP.remoteUnknown,
		SKIP.unknownBase,
		SKIP.unknownBranch,
		SKIP.blockedByWorktree,
	].includes(item.code);
}

/** 状态标签：ready / unmerged / dirty / remote-skip（clean = 已经没什么可做的）。 */
export function resourceStateOf(item: any): PlanResourceState {
	if (!item) return 'clean';
	if (item.kind === 'worktree' && item.code === SKIP.dirtyWorktree) return 'dirty';
	if (item.code === SKIP.needsCredentials || item.code === SKIP.remoteUnknown) return 'remote-skip';
	if (item.plan === 'remove' || item.plan === 'archive') return 'ready';
	if (item.code === SKIP.alreadyClean || item.code === SKIP.alreadyArchived || item.code === SKIP.noSession) {
		return 'clean';
	}
	if (item.code === SKIP.deferredPhase) return 'clean';
	return 'unmerged';
}

function toItem(item: any): PlanResourceItem {
	return {
		kind: item.kind,
		target: item.target,
		branch: item.branch ?? null,
		tip: item.tip ?? null,
		state: resourceStateOf(item),
		code: item.code ?? null,
		reason: item.reason ?? item.detail ?? '',
	};
}

/**
 * 派生一个计划名下的资源账（只读；不发删除动作，但会查 git / ls-remote）。
 *
 * `plan` 是 HubPlan（只读 context / workspaceId）；`tasks` 由调用方给（close 已经读好了任务表）。
 * root 的取法：计划 context 的 workspaceId → 第一棵树的 workspaceId → null。
 * 取不到 root 时事实全部是 unknown（`planCleanup` 会保守地挡住删除），绝不猜成已合并。
 */
export async function loadPlanResourceLedger({ planId, plan = null, tasks = [], deps = {} }: any = {}): Promise<PlanResourceLedger> {
	const d = deps as PlanResourceDeps;
	const worktrees = d.readWorktrees ? await d.readWorktrees() : await readWorktreeRegistry();
	const resources = collectPlanResources({ planId, tasks, worktrees });
	const rootOf = d.workspaceRoot ?? ((id: string | null) => (id ? getWorkspace(id)?.root ?? null : null));
	const root =
		rootOf(resources.worktrees[0]?.workspaceId ?? null) ?? rootOf(plan?.context?.workspaceId ?? null) ?? null;
	const remote = d.remote ?? 'origin';
	const branches = [...new Set(resources.worktrees.map((tree: any) => tree.branch).filter(Boolean))] as string[];
	const facts = d.facts ?? (await gatherFacts({ root, branches, worktrees: resources.worktrees, remote }));
	const sessionRoot = d.sessionRoot ?? SESSION_DIR;
	const sessions = await gatherSessionFacts({
		targets: collectSessionTargets(resources),
		root: sessionRoot,
		deps: d.listDir ? { listDir: d.listDir } : {},
	});
	const planClean = planCleanup({ resources, facts, sessions });
	const items = planClean.items.map(toItem);
	const blocking = planClean.items.filter(isBlockingResource).map(toItem);
	return {
		planId,
		root,
		baseHead: facts.baseHead ?? null,
		resources,
		facts,
		plan: planClean,
		items,
		blocking,
		sessions,
	};
}

/** 一行资源：`worktree wt_x（branch）state=ready tip <sha>`。错误报文与 dry-run 共用。 */
export function resourceItemText(item: PlanResourceItem): string {
	const branch = item.branch ? `（${item.branch}）` : '';
	const tip = item.tip ? ` tip ${item.tip}` : '';
	const reason = item.reason ? `：${item.reason}` : '';
	return `${item.kind} ${item.target}${branch} state=${item.state}${tip}${reason}`;
}

/**
 * `E_PLAN_RESOURCES` 的报文：逐条列出还在的资源 + 两条出路。
 * `applied` 是刚才那一遍清理的结果（让读者知道「哪些已经删了、还差什么」）。
 */
export function resourceErrorText(ledger: PlanResourceLedger, applied: any = null): string {
	const lines = [`计划 ${ledger.planId} 名下的资源还没清（${ledger.blocking.length} 项挡着 close）：`];
	for (const item of ledger.blocking) lines.push(`- ${resourceItemText(item)}`);
	if (applied?.failed?.length) {
		lines.push(
			`刚才的清理失败：${applied.failed
				.map((item: any) => `${item.target}（${item.detail ?? item.reason ?? '原因未知'}）`)
				.join('、')}`,
		);
	}
	const removed = (applied?.changed ?? []).length;
	if (removed) lines.push(`刚才已清掉 ${removed} 项（重跑 close 会接着判）。`);
	if (ledger.blocking.some((item) => item.code === SKIP.needsCredentials)) {
		lines.push('远端分支缺凭据：先 cred_use 拿租约（PI_CRED_LEASE + credential.helper），或先跑下面的清理脚本；close 不会裸 push。');
	}
	lines.push(
		`出路：① 先跑清理（node scripts/hub-clean.mjs --workspace <id> --plan ${ledger.planId} --yes）；` +
			`② 决定不清就 close 时带 resourcesWaived:{reason:"…"}`,
	);
	if (ledger.resources.notes?.length) lines.push(...ledger.resources.notes);
	return lines.join('\n');
}

/** `dryRun` 的报文：会删什么 / 会跳过什么 / 为什么跳过（不动手、不关计划）。 */
export function resourceDryRunText(ledger: PlanResourceLedger): string {
	const planned = ledger.items.filter((item) => item.state === 'ready');
	const skipped = ledger.items.filter((item) => item.state !== 'ready' && item.state !== 'clean');
	const lines = ['dry-run（只报账，没删任何东西，计划也没关）'];
	lines.push(planned.length ? `planned（会删 ${planned.length} 项）：` : 'planned（会删）：无');
	for (const item of planned) lines.push(`- ${resourceItemText(item)}`);
	lines.push(skipped.length ? `会跳过 ${skipped.length} 项：` : '会跳过：无');
	for (const item of skipped) lines.push(`- ${resourceItemText(item)}`);
	return lines.join('\n');
}

/** `applyCleanup` 的结果 → close 记录里的快照（只留事实，不留函数）。 */
export function cleanupSnapshotFrom(result: any, ledger: PlanResourceLedger): PlanCleanupSnapshot {
	const tipBy = new Map<string, string | null>();
	for (const item of ledger.items) tipBy.set(`${item.kind}:${item.target}`, item.tip);
	const withTip = (item: any): PlanResourceItem => ({
		kind: item.kind,
		target: item.target,
		branch: item.branch ?? null,
		tip: item.tip ?? tipBy.get(`${item.kind}:${item.target}`) ?? null,
		state: item.status === 'removed' || item.status === 'deleted' || item.status === 'archived'
			? 'ready'
			: item.status === 'planned'
				? 'ready'
				: resourceStateOf(item),
		code: item.code ?? item.status ?? null,
		reason: item.reason ?? item.detail ?? '',
	});
	const results = result?.results ?? [];
	const needsCredentials = (item: any) => item.code === SKIP.needsCredentials;
	return {
		baseHead: result?.baseHead ?? ledger.baseHead,
		removed: results
			.filter((item: any) => ['removed', 'deleted', 'archived'].includes(item.status))
			.map(withTip),
		// 缺凭据不是「跳过」：它挡着 close，按 blocked 记（`needs-credentials`），报文里提示先 cred_use。
		skipped: results
			.filter((item: any) => item.status === 'skipped' && !needsCredentials(item))
			.map(withTip),
		blocked: results
			.filter((item: any) => item.status === 'failed' || item.status === 'blocked' || needsCredentials(item))
			.map((item: any) => ({ ...withTip(item), reason: item.reason ?? item.detail ?? '删不掉' })),
	};
}

/**
 * 执行 close 的清理（worktree → 本地分支 → 远端分支 → 会话），并重新派生一遍资源账。
 *
 * - `waivedReason`：决定不清资源 —— 一项都不动，全部记 skipped（和步骤 waived 同一语义）；
 * - `dryRun`：只走 `planned`，不删除、不移动；
 * - 其余：能删的删掉，删不掉 / 判不了的留在 `remaining` 里，由调用方用 `resourceErrorText` 拒绝 close。
 *
 * 「不能删不掉就算成功」：`remaining` 非空时 close 必须被拒（调用方负责）。
 */
export async function cleanupPlanResources({
	planId,
	plan = null,
	tasks = [],
	ledger,
	waivedReason = null,
	dryRun = false,
	deps = {},
}: any = {}): Promise<{ snapshot: PlanCleanupSnapshot; remaining: PlanResourceItem[]; after: PlanResourceLedger | null }> {
	const d = deps as PlanResourceDeps;
	if (waivedReason) {
		const reason = `resourcesWaived：主脑决定不清资源（${waivedReason}）`;
		const skip = (item: PlanResourceItem) => ({ ...item, reason });
		return {
			snapshot: {
				baseHead: ledger.baseHead,
				removed: [],
				skipped: ledger.items.filter((item) => item.state !== 'clean').map(skip),
				blocked: [],
			},
			remaining: [],
			after: null,
		};
	}
	const root = ledger.root;
	const remote = d.remote ?? 'origin';
	const callDeps = {
		dryRun,
		removeViaApi: d.removeViaApi ?? ((id: string) => removeWorktree(id)),
		deleteLocalBranch: d.deleteLocalBranch ?? ((branch: string) => deleteLocalBranch(root, branch)),
		deleteRemoteBranch: d.deleteRemoteBranch ?? ((branch: string) => deleteRemoteBranch(root, branch, remote)),
		pruneTrackingRef: d.pruneTrackingRef ?? ((branch: string) => pruneTrackingRef(root, remote, branch)),
		confirmMerged:
			d.confirmMerged ??
			(async (item: any) => {
				if (item.kind === 'local-branch') {
					return (await mergeBaseIsAncestor(root, `refs/heads/${item.branch}`, ledger.baseHead)) === true;
				}
				const probe = await probeRemoteBranch({ root, remote, branch: item.branch, baseHead: ledger.baseHead });
				return probe.status === 'present' ? probe.merged === true : false;
			}),
		archiveSession:
			d.archiveSession ??
			((item: any) => archiveSessionObjects({ root: d.sessionRoot ?? SESSION_DIR, item })),
	};
	const result = await applyCleanup(ledger.plan, callDeps);
	const snapshot = cleanupSnapshotFrom(result, ledger);
	if (dryRun) return { snapshot, remaining: ledger.blocking, after: null };
	const after = await loadPlanResourceLedger({ planId, plan, tasks, deps });
	// 重派生看到的是「资源还在」的事实；把刚才为什么没删掉叠回去，报文才能回答
	// 「为什么还在」（远端缺凭据 → remote-skip，而不是看起来 ready 却没删）。
	const failed = new Map<string, any>();
	for (const item of result.results ?? []) {
		if (item.status === 'failed' || item.code === SKIP.needsCredentials) {
			failed.set(`${item.kind}:${item.target}`, item);
		}
	}
	const remaining = after.blocking.map((item) => {
		const hit = failed.get(`${item.kind}:${item.target}`);
		if (!hit) return item;
		return {
			...item,
			state: hit.code === SKIP.needsCredentials ? ('remote-skip' as const) : item.state,
			code: hit.code ?? hit.status ?? item.code,
			reason: hit.detail ?? hit.reason ?? item.reason,
		};
	});
	return { snapshot, remaining, after };
}
