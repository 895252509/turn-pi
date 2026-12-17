/**
 * 计划资源收集与关闭清理（P4 资源闭环）。
 *
 * 设计口径（与旧 plan-resources 静态账本的区别）：
 *  - 不落第二份资源账本：每次从现有权威记录现算——任务（task.planId/stepId/worktreeId/sessionId）、
 *    worktree 注册表（planId/stepId/taskId/sessionId + 旧记录反查）、会话事实（注入的 sessionFacts）；
 *  - 子计划关系仍由 `ownerTaskId → 任务所属 planId` 推导，递归收集；发现循环 / 重复直接拒绝；
 *  - 归属边界：子计划只负责自己任务的会话；父计划关闭时负责它拥有的 worktree 及树内残留会话；
 *    主脑 / 父派发会话（以及别的计划的会话）绝不误归档；
 *  - 关闭前先校验活跃任务 / busy 会话（任何模式都不删），正常树自动清理，异常树默认保留并抛
 *    E_PLAN_RESIDUE 列出全部异常；派活者显式 abnormal=backup / discard 才处理；
 *  - 所有动作幂等：已归档、已 removed、目录/分支已不存在都跳过；任何失败不写 closed。
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readlink, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { PLANS_DIR } from '../paths.ts';
import { getWorkspace } from '../workspaces.ts';
import { listWorktrees, removeWorktree } from '../worktrees.ts';
import { deps } from './contracts.ts';
import type { HubSessionFact } from './contracts.ts';
import { isTerminal, listTasks } from './task-store.ts';
import type { Task } from './task-store.ts';
import { hubError } from './util.ts';

const execFileAsync = promisify(execFile);

/* ------------------------------------------------------------------ 类型 */

export type PlanAbnormalMode = 'backup' | 'discard';

export interface PlanResourcePlan {
	id: string;
	ownerTaskId: string | null;
	closed: boolean;
	outcome: string | null;
	isRoot: boolean;
}

export interface PlanChildRelation {
	parentPlanId: string;
	planId: string;
	ownerTaskId: string;
	closed: boolean;
}

export interface PlanResourceTask {
	id: string;
	planId: string;
	stepId: string | null;
	status: string;
	terminal: boolean;
	sessionId: string | null;
	worktreeId: string | null;
	parentSessionId: string | null;
}

export interface PlanResourceWorktree {
	id: string;
	planId: string;
	stepId: string | null;
	taskId: string | null;
	sessionId: string | null;
	path: string;
	branch: string;
	state: string;
	workspaceId: string;
	relatedTaskIds: string[];
	source: 'planId' | 'task';
	links: { path: string; target: string }[];
	/** 全局引用扫描发现的冲突（别的计划/未归属任务、活跃会话等）：这类树任何模式都不删。 */
	conflicts: string[];
}

export interface PlanResourceSession {
	id: string;
	cwd: string | null;
	archived: boolean;
	busy: boolean;
	active: boolean;
	planId: string | null;
	sources: ('task' | 'worktree')[];
	taskIds: string[];
	protected: boolean;
	foreign: boolean;
}

export interface PlanResourceCollection {
	rootPlanId: string;
	plans: PlanResourcePlan[];
	children: PlanChildRelation[];
	tasks: PlanResourceTask[];
	worktrees: PlanResourceWorktree[];
	sessions: PlanResourceSession[];
	protectedSessions: string[];
	activeTasks: PlanResourceTask[];
	activeSessions: PlanResourceSession[];
	notes: string[];
}

export interface PlanResourceSummary {
	plans: string[];
	tasks: number;
	worktrees: string[];
	sessions: number;
	activeTasks: string[];
	activeSessions: string[];
	notes: string[];
}

export interface WorktreeCleanupItem {
	planId: string;
	worktreeId: string;
	path: string;
	branch: string;
	taskIds: string[];
	workspaceId: string;
	reasons: string[];
	normal: boolean;
	missing: boolean;
	actualBranch: string | null;
	branchExists: boolean;
	merged: boolean;
	clean: boolean;
	conflict?: boolean;
	removed?: boolean;
	backedUp?: string;
}

export interface PlanCleanupSummary {
	at: number;
	planId: string;
	outcome?: string;
	abnormal?: PlanAbnormalMode | null;
	cleaned: boolean;
	note?: string;
	resources?: PlanResourceSummary;
	sessions: {
		related: number;
		archived: string[];
		alreadyArchived: string[];
		protected: string[];
		busy: string[];
	};
	worktrees: {
		total: number;
		removed: string[];
		kept: string[];
		normal: string[];
		abnormal: string[];
		items: WorktreeCleanupItem[];
	};
	backups: string[];
	failures: { kind: string; id: string; message: string }[];
	residue: { planId: string; worktreeId: string; path: string; branch: string; reasons: string[]; taskIds: string[] }[];
	closed?: boolean;
	closedAt?: number;
}

/* ------------------------------------------------------------------ 小工具 */

function sha256(data: Buffer | string): string {
	return createHash('sha256').update(data).digest('hex');
}

function within(path: string, root: string): boolean {
	const r = resolve(root);
	const p = resolve(path);
	return p === r || p.startsWith(r + sep);
}

function statusWithoutLinkNoise(status: string, links: readonly { path: string }[]): string {
	if (!status || !links.length) return status;
	const linked = new Set(links.map((link) => link.path));
	return status
		.split('\n')
		.filter((line) => {
			if (!line.trim()) return false;
			const path = line.slice(3).trim().replace(/^"|"$/g, '');
			return !linked.has(path);
		})
		.join('\n');
}

async function gitText(cwd: string, args: string[], maxBuffer = 16 * 1024 * 1024): Promise<string> {
	const { stdout } = await execFileAsync('git', args, {
		cwd,
		timeout: 120_000,
		maxBuffer,
		env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
	});
	return String(stdout);
}

async function gitOk(cwd: string, args: string[]): Promise<boolean> {
	try {
		await gitText(cwd, args);
		return true;
	} catch {
		return false;
	}
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

/* ------------------------------------------------------------------ 只读收集 */

async function planStoreModule() {
	return import('./plan-store.ts');
}

function sortIds(values: Iterable<string>): string[] {
	return [...new Set(values)].filter(Boolean).sort();
}

/**
 * 从一个计划递归收集资源（纯只读，不写盘、不动 git）。
 *
 * options.actorSessionId：调用者自己的会话，永远不归档、也不当成残留；
 * 不注入 sessionFacts 的离线夹具跳过会话收集（兼容旧脚本）。
 */
export async function collectPlanResources(
	planId: string,
	options: { actorSessionId?: string | null } = {},
): Promise<PlanResourceCollection> {
	const planStore = await planStoreModule();
	const allPlans = await planStore.listPlans({ limit: 100_000 });
	const planById = new Map(allPlans.map((plan) => [plan.id, plan] as const));
	const root = planById.get(planId);
	if (!root) throw hubError('E_PLAN_NOT_FOUND', `计划不存在：${planId}`);
	const allTasks = await listTasks({ limit: 100_000, includeInternal: true });
	const taskById = new Map(allTasks.map((task) => [task.id, task] as const));
	const tasksByPlan = new Map<string, Task[]>();
	for (const task of allTasks) {
		if (!task.planId) continue;
		const list = tasksByPlan.get(task.planId) ?? [];
		list.push(task);
		tasksByPlan.set(task.planId, list);
	}
	const childByPlan = new Map<string, PlanResourcePlan[]>();
	for (const plan of allPlans) {
		if (!plan.ownerTaskId) continue;
		const ownerTask = taskById.get(plan.ownerTaskId);
		const parentId = ownerTask?.planId ?? null;
		if (!parentId || parentId === plan.id) continue;
		const parent = planById.get(parentId);
		if (!parent) continue;
		const list = childByPlan.get(parentId) ?? [];
		list.push({
			id: plan.id,
			ownerTaskId: plan.ownerTaskId,
			closed: Boolean(plan.closed),
			outcome: plan.closed?.outcome ?? null,
			isRoot: false,
		});
		childByPlan.set(parentId, list);
	}
	for (const list of childByPlan.values()) list.sort((a, b) => a.id.localeCompare(b.id));

	const plans: PlanResourcePlan[] = [];
	const children: PlanChildRelation[] = [];
	const stack = new Set<string>();
	const visited = new Set<string>();
	const walk = (id: string, parentId: string | null): void => {
		if (stack.has(id)) {
			throw hubError(
				'E_PLAN_RESOURCE_CYCLE',
				`子计划关系成环：${[...stack, id].join(' → ')}（检查 ownerTaskId → 任务 planId 的归属）`,
			);
		}
		if (visited.has(id)) {
			throw hubError('E_PLAN_RESOURCE_DUP', `子计划被重复挂在多个父计划下：${id}`);
		}
		const view = planById.get(id);
		if (!view) return;
		visited.add(id);
		stack.add(id);
		plans.push({
			id: view.id,
			ownerTaskId: view.ownerTaskId ?? null,
			closed: Boolean(view.closed),
			outcome: view.closed?.outcome ?? null,
			isRoot: id === planId,
		});
		for (const child of childByPlan.get(id) ?? []) {
			children.push({
				parentPlanId: id,
				planId: child.id,
				ownerTaskId: child.ownerTaskId,
				closed: child.closed,
			});
			walk(child.id, id);
		}
		stack.delete(id);
	};
	walk(planId, null);

	// 资源归属只纳入本计划 + 已终结后代计划；未关闭后代留给 close 的前置校验（E_PLAN_OPEN_CHILDREN）拦下。
	const scopePlanIds = new Set(plans.filter((plan) => plan.isRoot || plan.closed).map((plan) => plan.id));
	const notes: string[] = [];
	const tasks = allTasks
		.filter((task) => task.planId && scopePlanIds.has(task.planId))
		.sort((a, b) => a.id.localeCompare(b.id))
		.map((task) => ({
			id: task.id,
			planId: task.planId as string,
			stepId: task.stepId ?? null,
			status: task.status,
			terminal: isTerminal(task),
			sessionId: task.sessionId ?? null,
			worktreeId: task.worktreeId ?? null,
			parentSessionId: task.parent?.sessionId ?? null,
		}));
	const taskIdSet = new Set(tasks.map((task) => task.id));
	const taskByIdScoped = new Map(tasks.map((task) => [task.id, task] as const));

	// 会话事实：仅当注入 sessionFacts 时收集（离线旧夹具没有会话事实，保持兼容）。
	let sessionFacts: HubSessionFact[] = [];
	let hasSessionFacts = false;
	try {
		const injected = deps().sessionFacts;
		if (injected) {
			hasSessionFacts = true;
			sessionFacts = await injected();
		}
	} catch {
		hasSessionFacts = false;
	}
	const ownersBySession = new Map<string, Task[]>();
	for (const task of allTasks) {
		if (!task.sessionId) continue;
		const list = ownersBySession.get(task.sessionId) ?? [];
		list.push(task);
		ownersBySession.set(task.sessionId, list);
	}

	// worktree：先认注册表 planId（权威）；缺失时用 task.worktreeId / worktree.taskId 反查兜底。
	// 同时扫描全局任务/会话引用：旧数据可能让别的计划/活跃任务共享同一棵树，任何模式都不能误删。
	const worktrees: PlanResourceWorktree[] = [];
	const seenWorktrees = new Set<string>();
	for (const wt of listWorktrees()) {
		if (wt.state === 'removed') continue;
		let ownerPlanId: string | null = null;
		let source: 'planId' | 'task' = 'planId';
		if (wt.planId) {
			if (!scopePlanIds.has(wt.planId)) continue;
			ownerPlanId = wt.planId;
		} else {
			const candidatePlans = new Set<string>();
			for (const task of tasks) {
				if (task.worktreeId === wt.id || wt.taskId === task.id) candidatePlans.add(task.planId);
			}
			if (!candidatePlans.size) continue;
			if (candidatePlans.size > 1) {
				throw hubError(
					'E_PLAN_RESOURCE_DUP',
					`worktree ${wt.id} 同时被多个计划的任务引用却缺少 planId：${[...candidatePlans].sort().join('、')}`,
				);
			}
			ownerPlanId = [...candidatePlans][0];
			source = 'task';
		}
		if (!ownerPlanId) continue;
		if (seenWorktrees.has(wt.id)) {
			throw hubError('E_PLAN_RESOURCE_DUP', `worktree 记录重复：${wt.id}`);
		}
		seenWorktrees.add(wt.id);
		const relatedTaskIds = sortIds(
			tasks.filter((task) => task.worktreeId === wt.id || task.id === wt.taskId).map((task) => task.id),
		);
		const conflicts: string[] = [];
		const globalRefs = allTasks.filter((task) => task.worktreeId === wt.id || task.id === wt.taskId);
		const foreignTasks = globalRefs.filter((task) => !taskIdSet.has(task.id));
		if (foreignTasks.length) {
			const activeForeign = foreignTasks.filter((task) => !isTerminal(task));
			conflicts.push(
				`共享/旧数据 worktree 仍被其他计划或未归属任务引用：${foreignTasks
					.map((task) => `${task.id}(${task.status}${task.planId ? `,plan=${task.planId}` : ',plan=null'})`)
					.join('、')}${activeForeign.length ? `（其中未终态 ${activeForeign.length} 个）` : ''}`,
			);
		}
		if (hasSessionFacts) {
			for (const fact of sessionFacts) {
				const inTree = Boolean(fact.cwd && within(fact.cwd, wt.path));
				if (!inTree && fact.id !== wt.sessionId) continue;
				const owners = ownersBySession.get(fact.id) ?? [];
				const foreignOwners = owners.filter((task) => !taskIdSet.has(task.id));
				const activeForeignOwners = foreignOwners.filter((task) => !isTerminal(task));
				if (activeForeignOwners.length) {
					conflicts.push(
						`树内仍有其他计划/未归属的未终态任务会话 ${fact.id}（task=${activeForeignOwners
							.map((task) => `${task.id}(${task.status})`)
							.join('、')}）`,
					);
				} else if (fact.busy || fact.active) {
					conflicts.push(`树内仍有活跃/busy 会话 ${fact.id}`);
				}
			}
		}
		worktrees.push({
			id: wt.id,
			planId: ownerPlanId,
			stepId: wt.stepId ?? null,
			taskId: wt.taskId ?? null,
			sessionId: wt.sessionId ?? null,
			path: wt.path,
			branch: wt.branch,
			state: wt.state,
			workspaceId: wt.workspaceId,
			relatedTaskIds,
			source,
			links: (wt.links ?? []).map((link) => ({ path: link.path, target: link.target })),
			conflicts: sortIds(conflicts),
		});
	}
	worktrees.sort((a, b) => a.id.localeCompare(b.id));

	const sessions: PlanResourceSession[] = [];
	const protectedSessions = new Set<string>();
	const foreignTaskSessionIds = new Map<string, string[]>();
	for (const task of allTasks) {
		if (!task.sessionId) continue;
		const list = foreignTaskSessionIds.get(task.sessionId) ?? [];
		list.push(task.id);
		foreignTaskSessionIds.set(task.sessionId, list);
	}
	const scopedTaskSessionIds = new Set(tasks.filter((task) => task.sessionId).map((task) => task.sessionId as string));
	for (const task of tasks) {
		const parentSession = task.parentSessionId;
		if (parentSession && !scopedTaskSessionIds.has(parentSession)) protectedSessions.add(parentSession);
	}
	if (options.actorSessionId) protectedSessions.add(options.actorSessionId);

	if (hasSessionFacts) {
		const factById = new Map(sessionFacts.map((fact) => [fact.id, fact] as const));
		const factFor = (id: string, fallbackCwd?: string | null): HubSessionFact => {
			const found = factById.get(id);
			if (found) {
				if (!found.cwd && fallbackCwd) return { ...found, cwd: fallbackCwd };
				return found;
			}
			return { id, cwd: fallbackCwd ?? undefined, archived: false, busy: false };
		};
		// 每个会话的来源与归属
		const entries = new Map<string, { fact: HubSessionFact; planId: string | null; sources: Set<'task' | 'worktree'>; taskIds: Set<string> }>();
		const addEntry = (id: string, planId: string | null, source: 'task' | 'worktree', taskId?: string, cwd?: string | null) => {
			if (!id) return;
			if (protectedSessions.has(id)) return;
			// 别计划的班次会话：绝不误归档（即使 cwd 落在本计划的树里）。
			const allOwners = foreignTaskSessionIds.get(id) ?? [];
			const inScopeOwners = allOwners.filter((taskId) => taskIdSet.has(taskId));
			if (allOwners.length && !inScopeOwners.length) return;
			let entry = entries.get(id);
			if (!entry) {
				const fact = factFor(id, cwd);
				entry = { fact, planId, sources: new Set(), taskIds: new Set() };
				entries.set(id, entry);
			}
			if (entry.planId == null && planId) entry.planId = planId;
			entry.sources.add(source);
			if (taskId) entry.taskIds.add(taskId);
		};
		for (const task of tasks) {
			if (task.sessionId) addEntry(task.sessionId, task.planId, 'task', task.id);
		}
		for (const wt of worktrees) {
			if (wt.sessionId) addEntry(wt.sessionId, wt.planId, 'worktree', undefined, wt.path);
			// cwd 位于该计划自有 worktree 路径下的所有会话（历史残留也算）。
			for (const fact of sessionFacts) {
				if (!fact.cwd) continue;
				if (within(fact.cwd, wt.path)) addEntry(fact.id, wt.planId, 'worktree', undefined, wt.path);
			}
		}
		for (const [id, entry] of entries) {
			const owners = foreignTaskSessionIds.get(id) ?? [];
			const scopedOwners = owners.filter((taskId) => taskIdSet.has(taskId));
			const taskIds = scopedOwners.length ? scopedOwners : [...entry.taskIds];
			const nonTerminal = taskIds.some((taskId) => {
				const task = taskByIdScoped.get(taskId);
				return task ? !task.terminal : false;
			});
			const busy = Boolean(entry.fact.busy);
			const active = Boolean(entry.fact.active) || busy || nonTerminal;
			const planId = taskIds.length
				? taskByIdScoped.get(taskIds[0])?.planId ?? entry.planId
				: entry.planId;
			sessions.push({
				id,
				cwd: entry.fact.cwd ?? null,
				archived: Boolean(entry.fact.archived),
				busy,
				active,
				planId,
				sources: [...entry.sources].sort() as ('task' | 'worktree')[],
				taskIds: sortIds(taskIds),
				protected: false,
				foreign: false,
			});
		}
		sessions.sort((a, b) => a.id.localeCompare(b.id));
	}
	const activeTasks = tasks.filter((task) => !task.terminal);
	const activeSessions = sessions.filter(
		(session) =>
			session.busy ||
			session.active ||
			session.taskIds.some((taskId) => !taskByIdScoped.get(taskId)?.terminal),
	);
	return {
		rootPlanId: planId,
		plans,
		children,
		tasks,
		worktrees,
		sessions,
		protectedSessions: sortIds(protectedSessions),
		activeTasks,
		activeSessions,
		notes,
	};
}

export function summarizePlanResources(resources: PlanResourceCollection): PlanResourceSummary {
	return {
		plans: resources.plans.map((plan) => plan.id),
		tasks: resources.tasks.length,
		worktrees: resources.worktrees.map((worktree) => worktree.id),
		sessions: resources.sessions.length,
		activeTasks: resources.activeTasks.map((task) => task.id),
		activeSessions: resources.activeSessions.map((session) => session.id),
		notes: [...resources.notes],
	};
}

/* ------------------------------------------------------------------ 审计文件（plans/<id>/cleanup.json） */

function cleanupAuditPath(planId: string): string {
	return join(PLANS_DIR, planId, 'cleanup.json');
}

export async function writePlanCleanupAudit(planId: string, record: PlanCleanupSummary): Promise<string> {
	const file = cleanupAuditPath(planId);
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, JSON.stringify(record, null, 2) + '\n', 'utf8');
	return file;
}

export async function readPlanCleanupAudit(planId: string): Promise<PlanCleanupSummary | undefined> {
	try {
		const raw = JSON.parse(await readFile(cleanupAuditPath(planId), 'utf8'));
		return raw && typeof raw === 'object' ? (raw as PlanCleanupSummary) : undefined;
	} catch {
		return undefined;
	}
}

/* ------------------------------------------------------------------ worktree 事实判定 */

async function inspectWorktree(resource: PlanResourceWorktree): Promise<WorktreeCleanupItem> {
	const base: WorktreeCleanupItem = {
		planId: resource.planId,
		worktreeId: resource.id,
		path: resource.path,
		branch: resource.branch,
		taskIds: [...resource.relatedTaskIds],
		workspaceId: resource.workspaceId,
		reasons: [],
		normal: true,
		missing: false,
		actualBranch: null,
		branchExists: false,
		merged: false,
		clean: true,
		conflict: false,
	};
	if (resource.conflicts?.length) {
		base.conflict = true;
		base.normal = false;
		base.reasons.push(...resource.conflicts);
	}
	const workspace = getWorkspace(resource.workspaceId);
	if (!workspace) {
		base.normal = false;
		base.reasons.push(`工作区不存在（${resource.workspaceId}）`);
		return base;
	}
	const exists = await pathExists(resource.path);
	base.missing = !exists;
	const branchExists = await gitOk(workspace.root, ['show-ref', '--verify', '--quiet', `refs/heads/${resource.branch}`]);
	base.branchExists = branchExists;
	const safeBranch = resource.branch.startsWith('pi/');
	if (!safeBranch) {
		base.normal = false;
		base.reasons.push(`分支 ${resource.branch} 不是 worktree 自己的 pi 分支，不能安全删除`);
	}
	if (!exists) {
		if (!branchExists) {
			// 目录和本地分支都不在：没有可回收的东西，安全标 removed（幂等）。
			return base;
		}
		const merged = await gitOk(workspace.root, ['merge-base', '--is-ancestor', resource.branch, 'HEAD']);
		base.merged = merged;
		if (!merged) {
			base.normal = false;
			base.reasons.push(`目录缺失但本地分支 ${resource.branch} 未合并进工作区 HEAD（有独有提交）`);
		}
		return base;
	}
	const actualBranch = await gitText(resource.path, ['symbolic-ref', '--short', 'HEAD'])
		.then((out) => out.trim())
		.catch(() => null);
	base.actualBranch = actualBranch || null;
	if (!actualBranch) {
		base.normal = false;
		base.clean = false;
		base.reasons.push(`worktree 处于 detached HEAD（记录分支 ${resource.branch}）`);
	} else if (actualBranch !== resource.branch) {
		base.normal = false;
		base.reasons.push(`分支不匹配：注册表 ${resource.branch}，实际 ${actualBranch}`);
	}
	const rawStatus = await gitText(resource.path, ['status', '--porcelain']).catch((error) => {
		base.normal = false;
		base.clean = false;
		base.reasons.push(`读取 git status 失败：${error instanceof Error ? error.message : String(error)}`);
		return '';
	});
	const status = statusWithoutLinkNoise(rawStatus.trim(), resource.links);
	if (status) {
		base.normal = false;
		base.clean = false;
		const lines = status.split('\n').filter(Boolean);
		const untracked = lines.filter((line) => line.startsWith('??'));
		const dirty = lines.filter((line) => !line.startsWith('??'));
		const parts: string[] = [];
		if (dirty.length) parts.push(`未提交改动 ${dirty.length} 项`);
		if (untracked.length) parts.push(`未跟踪文件 ${untracked.length} 项`);
		base.reasons.push(`工作树不干净（${parts.join(' / ')}）：${lines.slice(0, 5).join(' | ')}`);
	}
	if (!branchExists) {
		base.normal = false;
		base.reasons.push(`本地分支 ${resource.branch} 不存在，无法确认已合并`);
	} else {
		const merged = await gitOk(workspace.root, ['merge-base', '--is-ancestor', resource.branch, 'HEAD']);
		base.merged = merged;
		if (!merged) {
			base.normal = false;
			base.reasons.push(`分支 ${resource.branch} 未合并进工作区 HEAD（有独有提交）`);
		}
	}
	if (base.reasons.length) base.normal = false;
	return base;
}

/* ------------------------------------------------------------------ 备份 */

interface BackupManifest {
	version: 1;
	planId: string;
	batch: string;
	createdAt: number;
	worktrees: {
		id: string;
		path: string;
		branch: string;
		actualBranch: string | null;
		reasons: string[];
		taskIds: string[];
		workspaceRoot: string;
		baseRef?: string;
		head?: string | null;
		headRef?: string | null;
		branches: string[];
		files: { path: string; sha256: string; size: number; type?: string; target?: string }[];
	}[];
}

async function copyUntracked(
	worktreePath: string,
	backupWorktreeDir: string,
	manifest: BackupManifest['worktrees'][number],
): Promise<void> {
	const raw = await gitText(worktreePath, ['ls-files', '--others', '--exclude-standard', '-z']);
	const paths = raw.split('\0').filter(Boolean);
	for (const rel of paths) {
		if (!rel || isAbsolute(rel) || rel.split('/').includes('..')) {
			throw new Error(`未跟踪文件路径不安全：${rel}`);
		}
		const source = join(worktreePath, rel);
		const dest = join(backupWorktreeDir, 'untracked', rel);
		const info = await lstat(source);
		await mkdir(dirname(dest), { recursive: true });
		if (info.isSymbolicLink()) {
			const target = await readlink(source);
			await symlink(target, dest);
			const manifestRel = `${manifest.id}/untracked/${rel}`;
			manifest.files.push({
				path: manifestRel,
				sha256: sha256(`symlink:${target}`),
				size: Buffer.byteLength(target),
				type: 'symlink',
				target,
			});
		} else {
			await copyFile(source, dest);
			const body = await readFile(dest);
			manifest.files.push({
				path: `${manifest.id}/untracked/${rel}`,
				sha256: sha256(body),
				size: body.length,
				type: 'file',
			});
		}
	}
}

async function backupAbnormalWorktrees(
	planId: string,
	items: WorktreeCleanupItem[],
	now: number,
): Promise<{ backupDir: string; manifestPath: string }> {
	const batch = `${new Date(now).toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
	const backupDir = join(PLANS_DIR, planId, 'cleanup-backup', batch);
	try {
		await mkdir(backupDir, { recursive: true });
	} catch (error) {
		const wrapped = new Error(`创建备份目录失败 ${backupDir}：${error instanceof Error ? error.message : String(error)}`);
		(wrapped as any).backupDir = backupDir;
		throw wrapped;
	}
	try {
		const manifest: BackupManifest = {
			version: 1,
			planId,
			batch,
			createdAt: now,
			worktrees: [],
		};
		for (const item of items) {
			const workspace = getWorkspace(item.workspaceId);
			if (!workspace) throw new Error(`worktree ${item.worktreeId} 所属工作区不存在：${item.workspaceId}`);
			const wtDir = join(backupDir, item.worktreeId);
			await mkdir(wtDir, { recursive: true });
			const resourceBranch = item.branch;
			const actualBranch = item.actualBranch;
			const branches = sortIds(
				[resourceBranch, actualBranch ?? ''].filter((branch) => {
					if (!branch) return false;
					if (branch === resourceBranch) return item.branchExists;
					return true;
				}),
			);
			const existingBranches: string[] = [];
			for (const branch of branches) {
				if (await gitOk(workspace.root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])) {
					existingBranches.push(branch);
				}
			}
			const treeExists = !item.missing && existsSync(item.path);
			const headCommit = treeExists
				? await gitText(item.path, ['rev-parse', 'HEAD'])
						.then((out) => out.trim())
						.catch(() => null)
				: null;
			if (!existingBranches.length && item.missing) {
				throw new Error(`worktree ${item.worktreeId} 目录缺失且没有可打包的本地分支`);
			}
			if (treeExists && !headCommit) {
				throw new Error(`worktree ${item.worktreeId} 读不到 HEAD，无法保证备份可恢复`);
			}
			const entry: BackupManifest['worktrees'][number] = {
				id: item.worktreeId,
				path: item.path,
				branch: resourceBranch,
				actualBranch,
				reasons: [...item.reasons],
				taskIds: [...item.taskIds],
				workspaceRoot: workspace.root,
				head: headCommit ?? null,
				headRef: null,
				branches: existingBranches,
				files: [],
			};
			// detached HEAD / 未在分支上的独有 HEAD 提交也要进 bundle：用临时 ref 指向 HEAD，
			// 打包后立即删临时 ref；校验 bundle list-heads 里该临时 ref 确实等于 HEAD commit。
			const tempRef = headCommit
				? `refs/turn-pi/cleanup-backup/${item.worktreeId}-${batch.replace(/[^A-Za-z0-9_-]/g, '_')}`
				: null;
			if (tempRef && headCommit) {
				await gitText(workspace.root, ['update-ref', tempRef, headCommit]);
				entry.headRef = tempRef;
			}
			try {
				const bundleRefs = [
					...existingBranches.map((branch) => `refs/heads/${branch}`),
					...(tempRef ? [tempRef] : []),
				];
				if (bundleRefs.length) {
					const bundleRel = `${item.worktreeId}/branch.bundle`;
					const bundleFile = join(backupDir, bundleRel);
					await gitText(workspace.root, ['bundle', 'create', bundleFile, ...bundleRefs]);
					await gitText(workspace.root, ['bundle', 'verify', bundleFile]);
					const headsRaw = await gitText(workspace.root, ['bundle', 'list-heads', bundleFile]);
					const heads = new Map<string, string>();
					for (const line of headsRaw.trim().split('\n').filter(Boolean)) {
						const [sha, ref] = line.trim().split(/\s+/);
						if (sha && ref) heads.set(ref, sha);
					}
					for (const branch of existingBranches) {
						const ref = `refs/heads/${branch}`;
						const tip = (await gitText(workspace.root, ['rev-parse', `refs/heads/${branch}`])).trim();
						if (heads.get(ref) !== tip) {
							throw new Error(`bundle 校验失败：${ref} tip 不在 bundle 中（bundle=${heads.get(ref) ?? '缺失'}，实际=${tip}）`);
						}
					}
					if (tempRef && headCommit) {
						if (heads.get(tempRef) !== headCommit) {
							throw new Error(
								`bundle 校验失败：HEAD ${headCommit} 未打入 bundle（bundle=${heads.get(tempRef) ?? '缺失'}）`,
							);
						}
					}
					const bundleBody = await readFile(bundleFile);
					entry.files.push({
						path: bundleRel,
						sha256: sha256(bundleBody),
						size: bundleBody.length,
						type: 'git-bundle',
					});
				}
				if (treeExists) {
					const statusText = await gitText(item.path, ['status', '--porcelain']);
					const statusRel = `${item.worktreeId}/status.txt`;
					await writeFile(join(backupDir, statusRel), statusText, 'utf8');
					entry.files.push({
						path: statusRel,
						sha256: sha256(statusText),
						size: Buffer.byteLength(statusText),
						type: 'status',
					});
					const patch = await gitText(item.path, ['diff', 'HEAD', '--binary'], 128 * 1024 * 1024);
					const patchRel = `${item.worktreeId}/tracked.patch`;
					await writeFile(join(backupDir, patchRel), patch, 'utf8');
					entry.files.push({
						path: patchRel,
						sha256: sha256(patch),
						size: Buffer.byteLength(patch),
						type: 'binary-patch',
					});
					await copyUntracked(item.path, wtDir, entry);
				}
			} finally {
				if (tempRef) await gitText(workspace.root, ['update-ref', '-d', tempRef]).catch(() => undefined);
			}
			manifest.worktrees.push(entry);
		}
		const manifestPath = join(backupDir, 'manifest.json');
		await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
		// 校验：逐文件哈希、bundle 再 verify、bundle 引用 tip 核对（含 detached HEAD 临时 ref）。
		for (const entry of manifest.worktrees) {
			const workspaceRoot = entry.workspaceRoot;
			for (const file of entry.files) {
				if (file.type === 'symlink') {
					const target = await readlink(join(backupDir, file.path));
					if (sha256(`symlink:${target}`) !== file.sha256) {
						throw new Error(`备份校验失败：${file.path} 符号链接目标哈希不一致`);
					}
					continue;
				}
				const body = await readFile(join(backupDir, file.path));
				if (sha256(body) !== file.sha256) {
					throw new Error(`备份校验失败：${file.path} 哈希不一致`);
				}
			}
			const bundleRel = `${entry.id}/branch.bundle`;
			if (entry.files.some((file) => file.path === bundleRel)) {
				const bundleFile = join(backupDir, bundleRel);
				await gitText(workspaceRoot, ['bundle', 'verify', bundleFile]);
				const headsRaw = await gitText(workspaceRoot, ['bundle', 'list-heads', bundleFile]);
				const heads = new Map<string, string>();
				for (const line of headsRaw.trim().split('\n').filter(Boolean)) {
					const [sha, ref] = line.trim().split(/\s+/);
					if (sha && ref) heads.set(ref, sha);
				}
				for (const branch of entry.branches) {
					const ref = `refs/heads/${branch}`;
					if (!heads.has(ref)) throw new Error(`备份校验失败：bundle 缺分支 ${ref}`);
				}
				if (entry.head) {
					const ref = entry.headRef ?? null;
					if (!ref || heads.get(ref) !== entry.head) {
						throw new Error(`备份校验失败：bundle 无法还原 HEAD ${entry.head}`);
					}
				}
			}
		}
		return { backupDir, manifestPath };
	} catch (error) {
		const wrapped = new Error(
			`备份失败（目录 ${backupDir}）：${error instanceof Error ? error.message : String(error)}`,
		);
		(wrapped as any).backupDir = backupDir;
		throw wrapped;
	}
}

/* ------------------------------------------------------------------ 关闭清理 */

function residueText(items: WorktreeCleanupItem[], failures: { kind: string; id: string; message: string }[], backups: string[]): string {
	const lines: string[] = [];
	for (const item of items) {
		lines.push(
			`- 计划 ${item.planId} · worktree ${item.worktreeId} · path=${item.path} · branch=${item.branch} · task=${item.taskIds.join(',') || '无'} · 原因：${item.reasons.join('；') || '异常'}`,
		);
	}
	for (const failure of failures) {
		lines.push(`- 失败（${failure.kind}）${failure.id}：${failure.message}`);
	}
	if (backups.length) lines.push(`备份路径：${backups.join('、')}`);
	return lines.join('\n');
}

export interface CleanupPlanResourcesOptions {
	outcome: string;
	reason: string;
	by: string;
	abnormal?: PlanAbnormalMode | null;
	actorSessionId?: string | null;
	now?: number;
}

/**
 * 计划关闭前的资源收口：校验活跃任务 / busy 会话 → 归档安全会话 → 清理正常 worktree →
 * 按 abnormal 处理异常 worktree。返回摘要；有残留 / 失败时抛 E_PLAN_RESIDUE（附 cleanup）。
 */
export async function cleanupPlanResources(planId: string, options: CleanupPlanResourcesOptions): Promise<PlanCleanupSummary> {
	const now = options.now ?? Date.now();
	const abnormalMode = options.abnormal ?? null;
	if (abnormalMode !== null && abnormalMode !== 'backup' && abnormalMode !== 'discard') {
		throw hubError('E_PLAN_CLOSE', `abnormal 只能是 backup 或 discard：收到 ${String(options.abnormal)}`);
	}
	const resources = await collectPlanResources(planId, { actorSessionId: options.actorSessionId ?? null });
	const summary: PlanCleanupSummary = {
		at: now,
		planId,
		outcome: options.outcome,
		abnormal: abnormalMode,
		cleaned: false,
		resources: summarizePlanResources(resources),
		sessions: {
			related: resources.sessions.length,
			archived: [],
			alreadyArchived: resources.sessions.filter((session) => session.archived).map((session) => session.id),
			protected: [...resources.protectedSessions],
			busy: resources.activeSessions.map((session) => session.id),
		},
		worktrees: {
			total: resources.worktrees.length,
			removed: [],
			kept: [],
			normal: [],
			abnormal: [],
			items: [],
		},
		backups: [],
		failures: [],
		residue: [],
	};

	// 1) 先校验活跃任务 / busy 会话：任何模式都不删、不归档。
	if (resources.activeTasks.length || resources.activeSessions.length) {
		const parts: string[] = [];
		if (resources.activeTasks.length) {
			parts.push(`未终态任务：${resources.activeTasks.map((task) => `${task.id}(${task.status})`).join('、')}`);
		}
		if (resources.activeSessions.length) {
			parts.push(
				`活跃/busy 会话：${resources.activeSessions.map((session) => `${session.id}${session.busy ? '(busy)' : ''}`).join('、')}`,
			);
		}
		summary.note = `拒绝关闭：${parts.join('；')}`;
		summary.failures.push({ kind: 'active', id: planId, message: parts.join('；') });
		try {
			await writePlanCleanupAudit(planId, summary);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			summary.failures.push({ kind: 'audit', id: planId, message });
			parts.push(`清理审计落盘失败：${message}`);
		}
		const error = hubError('E_PLAN_RESIDUE', `计划 ${planId} 还有活跃资源，不能关闭或删除：${parts.join('；')}`);
		(error as any).cleanup = summary;
		throw error;
	}

	// 2) 归档所有未归档且非 busy 的相关会话（幂等：已归档的跳过）。
	const archive = (() => {
		try {
			return deps().archiveSession;
		} catch {
			return undefined;
		}
	})();
	for (const session of resources.sessions) {
		if (session.archived) continue;
		if (session.busy || session.active) continue;
		if (!archive) {
			summary.failures.push({ kind: 'session', id: session.id, message: '未注入 archiveSession，无法归档会话' });
			continue;
		}
		try {
			await archive(session.id);
			summary.sessions.archived.push(session.id);
		} catch (error) {
			summary.failures.push({
				kind: 'session',
				id: session.id,
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}

	// 3) 逐棵判定 worktree 实际 git 状态。
	const items: WorktreeCleanupItem[] = [];
	for (const resource of resources.worktrees) {
		try {
			items.push(await inspectWorktree(resource));
		} catch (error) {
			items.push({
				planId: resource.planId,
				worktreeId: resource.id,
				path: resource.path,
				branch: resource.branch,
				taskIds: [...resource.relatedTaskIds],
				workspaceId: resource.workspaceId,
				reasons: [`检查失败：${error instanceof Error ? error.message : String(error)}`],
				normal: false,
				missing: false,
				actualBranch: null,
				branchExists: false,
				merged: false,
				clean: false,
				conflict: Boolean(resource.conflicts?.length),
			});
		}
	}
	summary.worktrees.items = items;
	summary.worktrees.normal = items.filter((item) => item.normal).map((item) => item.worktreeId);
	summary.worktrees.abnormal = items.filter((item) => !item.normal).map((item) => item.worktreeId);
	const conflictItems = items.filter((item) => item.conflict);
	const normalItems = items.filter((item) => !item.conflict && item.normal);
	const abnormalItems = items.filter((item) => !item.conflict && !item.normal);

	// 4) 正常树：先校验再清理（干净 + 已合并/缺失且无未合并分支），删除自己的 pi 分支。
	const cleanupFailedItems: WorktreeCleanupItem[] = [];
	for (const item of normalItems) {
		try {
			await removeWorktree(item.worktreeId, {
				force: false,
				allowMissing: true,
				deleteBranch: item.branchExists && item.branch.startsWith('pi/') ? 'merged' : false,
			});
			item.removed = true;
			summary.worktrees.removed.push(item.worktreeId);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			summary.failures.push({ kind: 'worktree', id: item.worktreeId, message });
			summary.worktrees.kept.push(item.worktreeId);
			item.reasons.push(`清理失败：${message}`);
			cleanupFailedItems.push(item);
		}
	}

	// 5) 异常树：默认保留并拒绝；backup 先完整备份并校验；discard 无备份强制清理。
	//    冲突树（仍被别的计划/未归属任务/活跃会话引用）任何模式都不删，只保留并报出。
	let residueItems: WorktreeCleanupItem[] = [...cleanupFailedItems, ...conflictItems];
	if (conflictItems.length) summary.worktrees.kept.push(...conflictItems.map((item) => item.worktreeId));
	if (abnormalItems.length) {
		if (!abnormalMode) {
			residueItems.push(...abnormalItems);
			summary.worktrees.kept.push(...abnormalItems.map((item) => item.worktreeId));
		} else if (abnormalMode === 'backup') {
			let backupOk = false;
			try {
				const backup = await backupAbnormalWorktrees(planId, abnormalItems, now);
				summary.backups.push(backup.backupDir);
				backupOk = true;
				for (const item of abnormalItems) item.backedUp = backup.backupDir;
			} catch (error) {
				const rawMessage = error instanceof Error ? error.message : String(error);
				const dir = (error as any)?.backupDir ? `（备份目录 ${String((error as any).backupDir)}）` : '';
				const message = rawMessage.includes('备份') ? rawMessage : `备份失败${dir}：${rawMessage}`;
				summary.failures.push({ kind: 'backup', id: planId, message });
			}
			if (backupOk) {
				for (const item of abnormalItems) {
					try {
						await removeWorktree(item.worktreeId, {
							force: true,
							allowMissing: true,
							deleteBranch: item.branchExists && item.branch.startsWith('pi/') ? 'force' : false,
						});
						item.removed = true;
						summary.worktrees.removed.push(item.worktreeId);
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						summary.failures.push({ kind: 'worktree', id: item.worktreeId, message });
						summary.worktrees.kept.push(item.worktreeId);
						item.reasons.push(`清理失败：${message}`);
						residueItems.push(item);
					}
				}
			} else {
				residueItems.push(...abnormalItems);
				summary.worktrees.kept.push(...abnormalItems.map((item) => item.worktreeId));
			}
		} else {
			for (const item of abnormalItems) {
				try {
					await removeWorktree(item.worktreeId, {
						force: true,
						allowMissing: true,
						deleteBranch: item.branchExists && item.branch.startsWith('pi/') ? 'force' : false,
					});
					item.removed = true;
					summary.worktrees.removed.push(item.worktreeId);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					summary.failures.push({ kind: 'worktree', id: item.worktreeId, message });
					summary.worktrees.kept.push(item.worktreeId);
					item.reasons.push(`清理失败：${message}`);
					residueItems.push(item);
				}
			}
		}
	}
	summary.residue = residueItems.map((item) => ({
		planId: item.planId,
		worktreeId: item.worktreeId,
		path: item.path,
		branch: item.branch,
		reasons: [...item.reasons],
		taskIds: [...item.taskIds],
	}));
	summary.cleaned = !summary.failures.length && !summary.residue.length;
	if (!summary.cleaned) {
		const conflictNote = conflictItems.length
			? '存在跨计划/共享树冲突：树仍被其他计划或活跃会话引用，任何模式都不会删除，需先处理引用方'
			: '';
		summary.note = [summary.residue.length
			? `异常 worktree 需要派活者决定：默认保留；可重试 hub_plan close abnormal=backup（先备份再删）或 abnormal=discard（无备份强制清理）`
			: '清理过程有失败项，未写 closed；修复后重试可继续（幂等）', conflictNote]
			.filter(Boolean)
			.join('；');
		try {
			await writePlanCleanupAudit(planId, summary);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			summary.failures.push({ kind: 'audit', id: planId, message });
		}
		const message =
			`计划 ${planId} 不能关闭：还有异常资源未清理（不写 closed，可重试）\n` +
			residueText(residueItems, summary.failures, summary.backups);
		const error = hubError('E_PLAN_RESIDUE', message);
		(error as any).cleanup = summary;
		throw error;
	}
	// 成功清理也必须先把审计侧车写成功；写失败同样阻止写 closed。
	try {
		await writePlanCleanupAudit(planId, summary);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		summary.failures.push({ kind: 'audit', id: planId, message });
		summary.cleaned = false;
		summary.note = `清理审计落盘失败，不写 closed：${message}`;
		const wrapped = hubError('E_PLAN_RESIDUE', `计划 ${planId} 清理审计落盘失败，不写 closed：${message}`);
		(wrapped as any).cleanup = summary;
		throw wrapped;
	}
	return summary;
}

/** 把最终 closed 状态补进审计文件（失败忽略，不影响已落盘的 close）。 */
export async function markPlanCleanupClosed(
	planId: string,
	summary: PlanCleanupSummary | undefined,
	now: number,
): Promise<void> {
	if (!summary) return;
	await writePlanCleanupAudit(planId, { ...summary, closed: true, closedAt: now });
}

/** blocked 只记录：只读收集资源摘要，不清理、不归档。 */
export async function summarizeBlockedPlanResources(
	planId: string,
	options: { actorSessionId?: string | null } = {},
): Promise<PlanCleanupSummary | undefined> {
	try {
		const resources = await collectPlanResources(planId, options);
		return {
			at: Date.now(),
			planId,
			outcome: 'blocked',
			abnormal: null,
			cleaned: false,
			note: 'blocked 只记录关闭，不清理资源；资源仍挂在计划名下',
			resources: summarizePlanResources(resources),
			sessions: {
				related: resources.sessions.length,
				archived: [],
				alreadyArchived: resources.sessions.filter((session) => session.archived).map((session) => session.id),
				protected: [...resources.protectedSessions],
				busy: resources.activeSessions.map((session) => session.id),
			},
			worktrees: {
				total: resources.worktrees.length,
				removed: [],
				kept: resources.worktrees.map((worktree) => worktree.id),
				normal: [],
				abnormal: [],
				items: [],
			},
			backups: [],
			failures: [],
			residue: [],
		};
	} catch {
		return undefined;
	}
}
