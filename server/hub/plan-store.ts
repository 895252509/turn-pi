/**
 * 计划存储：`runtime/hub/plans/<id>.json` + 内存索引。
 *
 * 计划是**主脑的检查清单**，不是任务状态机：
 *  - 只有主脑通过 `hub_plan` 显式写入；
 *  - spawn / accept / reject / cancel / closing 都不自动改它；
 *  - 计划可以挂子计划（`parentPlanId` / `parentStepId`），但**每个步骤只由本计划的主脑写**；
 *    子计划是另一份计划，有自己的主脑会话，不共享写权。
 *
 * 这样「计划到哪了」只有一个写者。工具顺手改状态看起来省事，实际上会让
 * Hub 上看到的计划跟主脑脑子里的计划对不上，而且出了问题不知道该信谁。
 *
 * P1 起 `rootPlanId` / `createdBy` / `context` / `override` 只是**记录 + 派生**：
 * 树和派生状态见 `plan-derive.ts` / `plan-tree.ts`，写入路径不变（`hub_plan update` 仍能手写）。
 *
 * P1.5 起计划有**终态**（`close`）：关闭是显式动作（`closePlan`），关闭后一律只读；
 * 计划不是可生长的树——要接着干请新开计划并 `supersedesPlanId` 指过来，没有「复活」。
 */
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PLANS_DIR } from '../paths.ts';
import { planDerivedStatus, planNeedsClose } from './plan-derive.ts';
import type { TaskStatusLookup } from './plan-derive.ts';
import { appendInbox } from './inbox.ts';
import { getTask } from './task-store.ts';
import { clip, hubError, isPlanId, isTaskId, newPlanId, positiveInt } from './util.ts';

export type PlanDelivery = 'git' | 'shared';
export type PlanStatus = 'active' | 'done' | 'blocked' | 'cancelled';
/** 关闭时给的**判断**（跟 `derivedAtClose` 的事实分开留痕）。 */
export type PlanOutcome = 'done' | 'blocked' | 'cancelled';
/** 谁关的：主脑 / 人 / 干活的那班（worker 只能关自己的子计划）。 */
export type PlanClosedBy = 'main' | 'user' | 'worker';
export type PlanStepStatus = 'pending' | 'ready' | 'running' | 'awaiting_accept' | 'done' | 'blocked' | 'skipped';
export type PlanStepKind =
	| 'dispatch'
	| 'develop'
	| 'accept'
	| 'merge'
	| 'cleanup'
	// P1 新增：不是新的工作流，只是「这一步在干什么」；模板仍是数据（PLAN_TEMPLATES）。
	| 'review'
	| 'investigate'
	| 'verify'
	| 'spike';
export type PlanStepOwner = 'main' | 'worker' | 'system';

/** 谁创建了这个计划；子计划由 worker 主动建时记的是 worker 的会话。 */
export interface PlanCreatedBy {
	sessionId: string;
	taskId: string | null;
	agent: string | null;
}

/**
 * 计划的执行上下文快照。`baseCommit` 是**创建时的快照**，读的时候绝不去 `git rev-parse`：
 * 否则「这个计划基于哪个 commit」会随 base 漂移，回填/审计都对不上。
 */
export interface PlanContext {
	workspaceId: string | null;
	delivery: PlanDelivery;
	baseRef: string;
	baseCommit: string | null;
	isolation: 'worktree' | 'shared';
	allowedAgents: string[];
	/** 本计划在树里的深度（顶层 = 0）。 */
	depth: number;
	/** 本计划最多挂多少个子计划。 */
	maxFanout: number;
	credentialScopes: string[];
}

/**
 * 派生值的覆盖记录。
 *  - `basedOn` 是写 override 那一刻的输入签名（`plan-derive.ts` 的 `inputSignature`）；
 *  - 输入一变（任务换了 / 状态变了）签名就对不上，override 自动失效（记录保留，供审计）。
 */
export interface PlanStepOverride {
	status: PlanStepStatus;
	reason: string;
	basedOn: string;
	by: string | null;
	at: number;
}

export interface HubPlanStep {
	id: string;
	title: string;
	kind: PlanStepKind;
	owner: PlanStepOwner;
	status: PlanStepStatus;
	/**
	 * 兼容字段：= `taskIds[0]`。旧计划只写了单个 `taskId`，读的时候映射成 `taskIds`；
	 * 写盘只写 `taskIds`（见 `savePlan` 的 strip）。新代码请用 `taskIds`。
	 */
	taskId: string | null;
	/** 这一步绑定的全部任务；扇出（一个 step 派多个任务）靠它。 */
	taskIds: string[];
	/** 派生值的覆盖；失效后不删除，只标 `overrideStale`。 */
	override?: PlanStepOverride;
	dependsOn: string[];
	acceptance: string[];
	evidence: string[];
	/**
	 * 这一步的验证命令（跑在 worktree / base 里）；空 = 不验证。
	 * 比全局 `PI_HUB_VERIFY_CMD` 细一层：文档任务和要跑测试的仓库不该共用一条命令。
	 */
	verify: string;
	note: string;
}

/**
 * 计划终态。`outcome` 是**判断**（主脑/人决定这件事算什么结果），
 * `derivedAtClose` 是**事实**（关的那一刻派生值是多少）——两个都要留，别互相冒充。
 */
export interface PlanClose {
	outcome: PlanOutcome;
	reason: string;
	evidence: string[];
	derivedAtClose: PlanStatus;
	by: PlanClosedBy;
	at: number;
}

export interface HubPlan {
	v: 1;
	id: string;
	parentSessionId: string;
	goal: string;
	delivery: PlanDelivery;
	status: PlanStatus;
	steps: HubPlanStep[];
	createdAt: number;
	updatedAt: number;
	/** 终态；`null` = 还活着。活着随便改，关了只读。 */
	close: PlanClose | null;
	/** 接替哪个**已关闭**的计划（历史链接，不是子计划：树里不当子节点）。 */
	supersedesPlanId: string | null;
	/** 乐观锁版本号：每次写盘 +1；`hub_plan update` 带 `rev` 时对不上就报 E_PLAN_STALE。 */
	rev: number;
	/** 「已完成未关闭」提示只提一次的去重标记（绝不据此自动关闭）。 */
	nudgeAt: number | null;
	/** 子计划：父计划 / 父步骤；null = 顶层。 */
	parentPlanId: string | null;
	parentStepId: string | null;
	/** 树根 id：创建时算好存下，查询不递归。旧计划加载时默认 = 自己。 */
	rootPlanId: string;
	/** 旧计划没有这个字段：读作 null。 */
	createdBy: PlanCreatedBy | null;
	/** 旧计划没有这个字段：读作 null（不要用读时的现场冒充快照）。 */
	context: PlanContext | null;
	/** 模板名（如 `git` / `shared` / 自定义）；null = 没记。 */
	template: string | null;
}

const DELIVERIES: readonly PlanDelivery[] = ['git', 'shared'];
const PLAN_STATUSES: readonly PlanStatus[] = ['active', 'done', 'blocked', 'cancelled'];
const PLAN_OUTCOMES: readonly PlanOutcome[] = ['done', 'blocked', 'cancelled'];
const STEP_STATUSES: readonly PlanStepStatus[] = [
	'pending',
	'ready',
	'running',
	'awaiting_accept',
	'done',
	'blocked',
	'skipped',
];
const STEP_KINDS: readonly PlanStepKind[] = [
	'dispatch',
	'develop',
	'accept',
	'merge',
	'cleanup',
	'review',
	'investigate',
	'verify',
	'spike',
];
const STEP_OWNERS: readonly PlanStepOwner[] = ['main', 'worker', 'system'];

export function isPlanDelivery(value: unknown): value is PlanDelivery {
	return typeof value === 'string' && (DELIVERIES as readonly string[]).includes(value);
}

export function isPlanStatus(value: unknown): value is PlanStatus {
	return typeof value === 'string' && (PLAN_STATUSES as readonly string[]).includes(value);
}

export function isPlanOutcome(value: unknown): value is PlanOutcome {
	return typeof value === 'string' && (PLAN_OUTCOMES as readonly string[]).includes(value);
}

/** 关了没有。判断一律走它，别各处自己 `plan.close !== null`。 */
export function isPlanClosed(plan: HubPlan): boolean {
	return Boolean(plan.close);
}

export function isPlanStepStatus(value: unknown): value is PlanStepStatus {
	return typeof value === 'string' && (STEP_STATUSES as readonly string[]).includes(value);
}

export function isPlanStepKind(value: unknown): value is PlanStepKind {
	return typeof value === 'string' && (STEP_KINDS as readonly string[]).includes(value);
}

export function isPlanStepOwner(value: unknown): value is PlanStepOwner {
	return typeof value === 'string' && (STEP_OWNERS as readonly string[]).includes(value);
}

/** 固定工作流模板。PR、测试都在对应步骤里，不是单独一步。 */
export const PLAN_TEMPLATES: Record<
	PlanDelivery,
	readonly Omit<HubPlanStep, 'id' | 'status' | 'taskId' | 'taskIds' | 'override' | 'evidence' | 'note' | 'verify'>[]
> = {
	git: [
		{
			title: '派活',
			kind: 'dispatch',
			owner: 'main',
			dependsOn: [],
			acceptance: ['工作区与隔离方式已确定', '开发任务已启动'],
		},
		{
			title: '开发',
			kind: 'develop',
			owner: 'worker',
			dependsOn: ['dispatch'],
			acceptance: ['代码已提交，测试结果可核对', '改动只在 worktree 分支'],
		},
		{
			title: '验收',
			kind: 'accept',
			owner: 'main',
			dependsOn: ['develop'],
			acceptance: ['主脑核对证据并接受'],
		},
		{
			title: '合并',
			kind: 'merge',
			owner: 'worker',
			dependsOn: ['accept'],
			acceptance: ['分支已 push', 'PR 已合并', 'base 已同步', '合并后验证通过'],
		},
		{
			title: '清理',
			kind: 'cleanup',
			owner: 'main',
			dependsOn: ['merge'],
			acceptance: ['开发 worktree 已删除', '本地/远端分支已清理', 'base 工作区干净'],
		},
	],
	shared: [
		{
			title: '派活',
			kind: 'dispatch',
			owner: 'main',
			dependsOn: [],
			acceptance: ['工作区已确定', '写任务按串行队列启动'],
		},
		{
			title: '开发',
			kind: 'develop',
			owner: 'worker',
			dependsOn: ['dispatch'],
			acceptance: ['改动已写入共享目录', '没有并发写者'],
		},
		{
			title: '验收',
			kind: 'accept',
			owner: 'main',
			dependsOn: ['develop'],
			acceptance: ['主脑核对证据并接受'],
		},
		{
			title: '清理',
			kind: 'cleanup',
			owner: 'main',
			dependsOn: ['accept'],
			acceptance: ['没有残留的排队写任务', '现场可交给用户'],
		},
	],
};

export interface PlanStepInput {
	title: string;
	kind: PlanStepKind;
	owner?: PlanStepOwner;
	dependsOn?: string[];
	acceptance?: string[];
	verify?: string;
}

export interface CreatePlanInput {
	parentSessionId: string;
	goal: string;
	delivery: PlanDelivery;
	/** 不给就用固定模板；给了就按给的步骤走。 */
	steps?: PlanStepInput[];
	now?: number;
	/** 挂到父计划的某个步骤下；两边要么都给，要么都不给。 */
	parentPlanId?: string | null;
	parentStepId?: string | null;
	/** 谁建的；不给就记 parentSessionId。 */
	createdBy?: PlanCreatedBy | null;
	/** 上下文快照；只补调用方给的字段，`baseCommit` 不会被现取 HEAD 覆盖。 */
	context?: Partial<PlanContext> | null;
	template?: string | null;
	/** 接替哪个已关闭的计划（历史链接，不建父子关系）。 */
	supersedesPlanId?: string | null;
}

export interface UpdatePlanInput {
	planStatus?: PlanStatus;
	step?: string;
	status?: PlanStepStatus;
	/** 绑定任务；null = 解绑。 */
	taskId?: string | null;
	evidence?: string[];
	note?: string;
	acceptance?: string[];
	verify?: string;
	/** 乐观锁：带了就与磁盘 rev 对比，不符报 E_PLAN_STALE；不带保持旧行为。 */
	rev?: number;
}

export interface ClosePlanInput {
	outcome: PlanOutcome;
	reason: string;
	evidence?: unknown;
	/** 谁在关；默认 main。worker 只能关自己的子计划。 */
	by?: PlanClosedBy;
	/** 谁在调：`by=worker` / `by=main` 时用它判「是不是自己的计划」。 */
	actorSessionId?: string | null;
	rev?: number;
	now?: number;
}

export interface PlanView extends Omit<HubPlan, 'steps'> {
	steps: HubPlanStep[];
	progress: { done: number; total: number };
	/** 关了没有（= `close !== null`）：展示用，免得每个调用方自己判。 */
	closed: boolean;
}

function planPath(id: string): string {
	return join(PLANS_DIR, `${id}.json`);
}

let index: Map<string, HubPlan> | null = null;
let loading: Promise<void> | null = null;
let writeQueue: Promise<void> = Promise.resolve();
const warned = new Set<string>();

function warnOnce(key: string, error: unknown): void {
	if (warned.has(key)) return;
	warned.add(key);
	process.stderr.write(`[hub] ${key}：${error instanceof Error ? error.message : String(error)}\n`);
}

function stringList(value: unknown, max: number, itemMax: number): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.map((item) => clip(String(item ?? ''), itemMax))
		.filter(Boolean)
		.slice(0, max);
}

function normalizeOverride(raw: any): PlanStepOverride | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	if (!isPlanStepStatus(raw.status)) return undefined;
	// 没有 reason / basedOn 的 override 不能算 override：说不清为什么盖、盖的是哪版输入。
	const reason = clip(String(raw.reason ?? ''), 300);
	const basedOn = String(raw.basedOn ?? '');
	if (!reason || !basedOn) return undefined;
	return {
		status: raw.status,
		reason,
		basedOn,
		by: typeof raw.by === 'string' && raw.by ? raw.by : null,
		at: Number(raw.at) || 0,
	};
}

function normalizeStep(raw: any, fallbackId: string): HubPlanStep | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	if (!isPlanStepKind(raw.kind)) return undefined;
	if (!isPlanStepStatus(raw.status)) return undefined;
	const owner = isPlanStepOwner(raw.owner) ? raw.owner : raw.kind === 'develop' || raw.kind === 'merge' ? 'worker' : 'main';
	const id = typeof raw.id === 'string' && /^[a-z0-9-]{1,30}$/.test(raw.id) ? raw.id : fallbackId;
	// 旧数据只有单个 taskId：读的时候映射成 taskIds，写盘只写 taskIds。
	const taskIds = Array.isArray(raw.taskIds)
		? raw.taskIds.filter((item: unknown) => isTaskId(item)).slice(0, 20)
		: [];
	if (!taskIds.length && isTaskId(raw.taskId)) taskIds.push(raw.taskId);
	return {
		id,
		title: clip(String(raw.title ?? raw.kind), 80) || String(raw.kind),
		kind: raw.kind,
		owner,
		status: raw.status,
		taskId: taskIds[0] ?? null,
		taskIds,
		override: normalizeOverride(raw.override),
		dependsOn: stringList(raw.dependsOn, 10, 30),
		acceptance: stringList(raw.acceptance, 10, 200),
		evidence: stringList(raw.evidence, 20, 300),
		verify: clip(String(raw.verify ?? ''), 500),
		note: clip(String(raw.note ?? ''), 1000),
	};
}

function normalizeCreatedBy(raw: any): PlanCreatedBy | null {
	if (!raw || typeof raw !== 'object') return null;
	const sessionId = String(raw.sessionId ?? '').trim();
	if (!sessionId) return null;
	return {
		sessionId,
		taskId: isTaskId(raw.taskId) ? raw.taskId : null,
		agent: typeof raw.agent === 'string' && raw.agent ? raw.agent : null,
	};
}

function normalizeContext(raw: any, delivery: PlanDelivery): PlanContext | null {
	if (!raw || typeof raw !== 'object') return null;
	return {
		workspaceId: typeof raw.workspaceId === 'string' && raw.workspaceId ? raw.workspaceId : null,
		// 旧数据可能连 delivery 都没写进 context：用计划的 delivery 兜底。
		delivery: isPlanDelivery(raw.delivery) ? raw.delivery : delivery,
		baseRef: String(raw.baseRef ?? 'HEAD') || 'HEAD',
		baseCommit: typeof raw.baseCommit === 'string' && raw.baseCommit ? raw.baseCommit : null,
		isolation: raw.isolation === 'worktree' ? 'worktree' : 'shared',
		allowedAgents: stringList(raw.allowedAgents, 20, 60),
		depth: Math.max(0, Number(raw.depth) || 0),
		maxFanout: positiveInt(raw.maxFanout, defaultMaxFanout()),
		credentialScopes: stringList(raw.credentialScopes, 20, 80),
	};
}

/** 计划树的硬上限；env 每次调用现读（测试要能改）。 */
function defaultMaxDepth(): number {
	return positiveInt(process.env.PI_HUB_PLAN_MAX_DEPTH, 2);
}

function defaultMaxFanout(): number {
	return positiveInt(process.env.PI_HUB_PLAN_MAX_FANOUT, 4);
}

function normalizeClose(raw: any): PlanClose | null {
	if (!raw || typeof raw !== 'object') return null;
	if (!isPlanOutcome(raw.outcome)) return null;
	return {
		outcome: raw.outcome,
		reason: clip(String(raw.reason ?? ''), 1000),
		evidence: stringList(raw.evidence, 20, 300),
		// 旧记录缺 derivedAtClose 时给 active：宁可标「未知」也不要编一个 done。
		derivedAtClose: isPlanStatus(raw.derivedAtClose) ? raw.derivedAtClose : 'active',
		by: raw.by === 'user' || raw.by === 'worker' ? raw.by : 'main',
		at: Number(raw.at) || 0,
	};
}

function normalizePlan(raw: any, expectedId: string): HubPlan | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	if (raw.id !== expectedId || !isPlanId(raw.id)) return undefined;
	if (!isPlanDelivery(raw.delivery) || !isPlanStatus(raw.status)) return undefined;
	const parentSessionId = String(raw.parentSessionId ?? '').trim();
	if (!parentSessionId) return undefined;
	const steps = Array.isArray(raw.steps)
		? raw.steps.map((step: unknown, index: number) => normalizeStep(step, `step-${index + 1}`)).filter(Boolean)
		: [];
	if (!steps.length) return undefined;
	return {
		v: 1,
		id: raw.id,
		parentSessionId,
		goal: clip(String(raw.goal ?? ''), 4000),
		delivery: raw.delivery,
		status: raw.status,
		steps: steps as HubPlanStep[],
		createdAt: Number(raw.createdAt) || Date.now(),
		updatedAt: Number(raw.updatedAt) || Number(raw.createdAt) || Date.now(),
		close: normalizeClose(raw.close),
		supersedesPlanId: isPlanId(raw.supersedesPlanId) ? raw.supersedesPlanId : null,
		rev: Number.isFinite(Number(raw.rev)) && Number(raw.rev) >= 1 ? Math.trunc(Number(raw.rev)) : 1,
		nudgeAt: Number(raw.nudgeAt) || null,
		parentPlanId: isPlanId(raw.parentPlanId) ? raw.parentPlanId : null,
		parentStepId: typeof raw.parentStepId === 'string' && raw.parentStepId ? raw.parentStepId : null,
		// 旧计划没存 rootPlanId：按「自己就是根」读（回填脚本会把有父的修正掉）。
		rootPlanId: isPlanId(raw.rootPlanId) ? raw.rootPlanId : raw.id,
		createdBy: normalizeCreatedBy(raw.createdBy),
		context: normalizeContext(raw.context, raw.delivery),
		template: typeof raw.template === 'string' && raw.template ? clip(raw.template, 80) : null,
	};
}

/** 扫目录重建索引；坏文件只吵一次。 */
export async function loadPlans(): Promise<void> {
	const next = new Map<string, HubPlan>();
	let entries: string[] = [];
	try {
		entries = await readdir(PLANS_DIR);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== 'ENOENT') warnOnce('读取计划目录失败', error);
	}
	for (const name of entries) {
		if (!name.endsWith('.json')) continue;
		const id = name.slice(0, -'.json'.length);
		if (!isPlanId(id)) continue;
		try {
			const plan = normalizePlan(JSON.parse(await readFile(join(PLANS_DIR, name), 'utf8')), id);
			if (plan) next.set(plan.id, plan);
			else warnOnce(`计划格式不认识：${name}`, '已跳过');
		} catch (error) {
			warnOnce(`计划文件损坏：${name}`, error);
		}
	}
	index = next;
}

export async function ensurePlansLoaded(): Promise<void> {
	if (index) return;
	loading ??= loadPlans();
	await loading;
}

function enqueueWrite(work: () => Promise<void>): Promise<void> {
	const next = writeQueue.then(work, work);
	writeQueue = next.catch(() => undefined);
	return next;
}

async function savePlan(plan: HubPlan): Promise<HubPlan> {
	const snapshot: HubPlan = {
		...plan,
		// 每次写盘 rev +1：乐观锁靠它判断「你读到的版本是不是已经被别人改过」。
		rev: Number.isFinite(plan.rev) ? Math.trunc(plan.rev) + 1 : 1,
		steps: plan.steps.map((step) => ({ ...step, taskIds: [...step.taskIds] })),
	};
	// 写盘只写 taskIds；taskId 是读旧数据时的兼容字段，不再落盘。
	const persisted = {
		...snapshot,
		steps: snapshot.steps.map((step) => {
			const { taskId: _legacy, ...rest } = step;
			return rest;
		}),
	};
	await enqueueWrite(async () => {
		await mkdir(PLANS_DIR, { recursive: true });
		const tmp = `${planPath(plan.id)}.${process.pid}.tmp`;
		await writeFile(tmp, `${JSON.stringify(persisted, null, 2)}\n`, 'utf8');
		await rename(tmp, planPath(plan.id));
	});
	index?.set(snapshot.id, snapshot);
	return snapshot;
}

function uniqueStepId(kind: PlanStepKind, used: Set<string>): string {
	if (!used.has(kind)) {
		used.add(kind);
		return kind;
	}
	for (let number = 2; number < 100; number += 1) {
		const id = `${kind}-${number}`;
		if (!used.has(id)) {
			used.add(id);
			return id;
		}
	}
	throw hubError('E_PLAN', `步骤 id 冲突：${kind}`);
}

function allowedKinds(delivery: PlanDelivery): readonly PlanStepKind[] {
	// shared 不跑 PR：只排掉 merge；review / investigate / verify / spike 两种交付都需要。
	return delivery === 'git' ? STEP_KINDS : STEP_KINDS.filter((kind) => kind !== 'merge');
}

function buildSteps(delivery: PlanDelivery, provided?: PlanStepInput[]): HubPlanStep[] {
	const source = provided?.length
		? provided
		: PLAN_TEMPLATES[delivery].map((step) => ({
				title: step.title,
				kind: step.kind,
				owner: step.owner,
				dependsOn: step.dependsOn,
				acceptance: step.acceptance,
				verify: step.verify,
			}));
	const allowed = allowedKinds(delivery);
	const used = new Set<string>();
	const steps = source.map((raw, index) => {
		if (!isPlanStepKind(raw.kind)) throw hubError('E_PLAN_STEP', `第 ${index + 1} 步的 kind 不认识`);
		if (!allowed.includes(raw.kind)) {
			throw hubError('E_PLAN_DELIVERY', `${delivery} 计划不能有 ${raw.kind} 步骤`);
		}
		const title = clip(String(raw.title ?? ''), 80);
		if (!title) throw hubError('E_PLAN_STEP', `第 ${index + 1} 步缺少标题`);
		return {
			id: uniqueStepId(raw.kind, used),
			title,
			kind: raw.kind,
			owner: isPlanStepOwner(raw.owner)
				? raw.owner
				: raw.kind === 'develop' || raw.kind === 'merge'
					? 'worker'
					: 'main',
			status: 'pending' as const,
			taskId: null,
			taskIds: [],
			dependsOn: stringList(raw.dependsOn, 10, 30),
			acceptance: stringList(raw.acceptance, 10, 200),
			evidence: [],
			verify: clip(String(raw.verify ?? ''), 500),
			note: '',
		};
	});
	const ids = new Set(steps.map((step) => step.id));
	for (const step of steps) {
		for (const dependency of step.dependsOn) {
			if (!ids.has(dependency)) {
				throw hubError('E_PLAN_STEP', `步骤 ${step.id} 依赖不存在的步骤：${dependency}`);
			}
		}
	}
	return steps;
}

/** 只有主脑会调用；这里不校验身份（工具层已经挡过一次）。 */
export async function createPlan(input: CreatePlanInput): Promise<HubPlan> {
	await ensurePlansLoaded();
	const goal = String(input.goal ?? '').trim();
	if (!goal) throw hubError('E_PLAN_GOAL', '计划目标不能为空');
	const parentSessionId = String(input.parentSessionId ?? '').trim();
	if (!parentSessionId) throw hubError('E_PLAN_PARENT', '计划必须记录主脑会话');
	if (!isPlanDelivery(input.delivery)) throw hubError('E_PLAN_DELIVERY', `未知交付方式：${input.delivery}`);
	const now = input.now ?? Date.now();
	let id = newPlanId(now);
	for (let attempt = 0; index!.has(id) && attempt < 3; attempt += 1) id = newPlanId(now);
	if (index!.has(id)) throw hubError('E_DUP', `计划 id 冲突：${id}`);
	// 子计划：不审批，但要有上限（深度 / 同一父计划的扇出）；上限值存在父计划的 context 里。
	const parentPlanId = input.parentPlanId ? String(input.parentPlanId).trim() : null;
	const parentStepId = input.parentStepId ? String(input.parentStepId).trim() : null;
	if (parentPlanId && !parentStepId) throw hubError('E_PLAN_PARENT', '子计划要指明父步骤（parentStepId）');
	if (parentStepId && !parentPlanId) throw hubError('E_PLAN_PARENT', 'parentStepId 需要同时给 parentPlanId');
	if (parentPlanId && !isPlanId(parentPlanId)) throw hubError('E_PLAN_PARENT', `父计划 id 不合法：${parentPlanId}`);
	const parent = parentPlanId ? index!.get(parentPlanId) : undefined;
	if (parentPlanId && !parent) throw hubError('E_PLAN_PARENT', `父计划不存在：${parentPlanId}`);
	// 关闭后一律只读：不许再挂子计划（计划不是可生长的树，要接着干请新开计划）。
	if (parent && isPlanClosed(parent)) {
		throw hubError(
			'E_PLAN_CLOSED',
			`父计划 ${parent.id} 已关闭（${parent.close?.outcome}）：不能再挂子计划；要接着干请新开计划并 supersedes 指过去`,
		);
	}
	// supersedesPlanId 只是历史链接：目标必须存在且已关闭，建新计划接替它。
	const supersedesPlanId = input.supersedesPlanId ? String(input.supersedesPlanId).trim() : null;
	if (supersedesPlanId) {
		if (!isPlanId(supersedesPlanId)) throw hubError('E_PLAN_SUPERSEDES', `supersedes 的目标 id 不合法：${supersedesPlanId}`);
		const target = index!.get(supersedesPlanId);
		if (!target) throw hubError('E_PLAN_SUPERSEDES', `supersedes 的目标计划不存在：${supersedesPlanId}`);
		if (!isPlanClosed(target)) {
			throw hubError(
				'E_PLAN_SUPERSEDES',
				`supersedes 的目标计划 ${supersedesPlanId} 还没关闭；旧计划没关就不算「接着干」，先 hub_plan close 它`,
			);
		}
	}
	if (parent && parentStepId && !parent.steps.some((step) => step.id === parentStepId)) {
		throw hubError('E_PLAN_PARENT', `父计划 ${parent.id} 没有步骤：${parentStepId}`);
	}
	const maxDepth = parent?.context?.maxDepth ?? defaultMaxDepth();
	const depth = parent ? (parent.context?.depth ?? 0) + 1 : 0;
	if (depth > maxDepth) {
		throw hubError('E_PLAN_DEPTH', `计划树太深（${depth} > ${maxDepth}）；子计划不该无限套娃`);
	}
	const maxFanout = parent?.context?.maxFanout ?? defaultMaxFanout();
	if (parent) {
		const children = [...index!.values()].filter((plan) => plan.parentPlanId === parent.id).length;
		if (children >= maxFanout) {
			throw hubError('E_PLAN_FANOUT', `父计划 ${parent.id} 的子计划已达上限（${maxFanout}）`);
		}
	}
	const createdBy: PlanCreatedBy | null = input.createdBy
		? normalizeCreatedBy(input.createdBy)
		: { sessionId: parentSessionId, taskId: null, agent: null };
	// 调用方给什么就记什么（过一遍 normalize 做校验/截断）；没给的字段用安全默认。
	const given = normalizeContext(input.context, input.delivery);
	const context: PlanContext = {
		workspaceId: given?.workspaceId ?? null,
		delivery: input.delivery,
		baseRef: given?.baseRef ?? 'HEAD',
		// baseCommit 是快照：调用方不给就记 null，**不在这里现取 HEAD**。
		baseCommit: given?.baseCommit ?? null,
		isolation:
			given?.isolation === 'worktree' || input.context?.isolation === 'worktree'
				? 'worktree'
				: parent?.context?.isolation ?? (input.delivery === 'git' ? 'worktree' : 'shared'),
		allowedAgents: given?.allowedAgents ?? [],
		depth,
		maxFanout,
		credentialScopes: given?.credentialScopes ?? [],
	};
	const plan: HubPlan = {
		v: 1,
		id,
		parentSessionId,
		goal: clip(goal, 4000),
		delivery: input.delivery,
		status: 'active',
		steps: buildSteps(input.delivery, input.steps),
		createdAt: now,
		updatedAt: now,
		close: null,
		supersedesPlanId,
		// savePlan 会 +1：新建的计划落到盘上是 rev 1。
		rev: 0,
		nudgeAt: null,
		parentPlanId,
		parentStepId,
		rootPlanId: parent ? parent.rootPlanId : id,
		createdBy,
		context,
		template: input.template ? clip(input.template, 80) : input.delivery,
	};
	return savePlan(plan);
}

export async function getPlan(id: string): Promise<HubPlan | undefined> {
	if (!isPlanId(id)) return undefined;
	await ensurePlansLoaded();
	return index!.get(id);
}

export interface ListPlansOptions {
	parentSessionId?: string;
	limit?: number;
}

/** 新的在前；计划多的时候 Hub 只取最近 20 个。 */
export async function listPlans(options: ListPlansOptions = {}): Promise<HubPlan[]> {
	await ensurePlansLoaded();
	const limit = positiveInt(options.limit, 20);
	return [...index!.values()]
		.filter((plan) => !options.parentSessionId || plan.parentSessionId === options.parentSessionId)
		.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || b.id.localeCompare(a.id))
		.slice(0, limit);
}

function recomputeStatus(plan: HubPlan): PlanStatus {
	if (plan.status === 'cancelled') return 'cancelled';
	const open = plan.steps.filter((step) => step.status !== 'done' && step.status !== 'skipped');
	if (!open.length) return 'done';
	// 有步骤正在进行（或已交卷待验收）时，计划仍是 active：
	// 合并冲突把 merge 标 blocked，不会把正在解冲突的 develop 一起冻住。
	if (open.some((step) => step.status === 'running' || step.status === 'ready' || step.status === 'awaiting_accept')) {
		return 'active';
	}
	if (open.some((step) => step.status === 'blocked')) return 'blocked';
	return 'active';
}

/** 乐观锁：带了 rev 就必须与当前一致（不带保持旧行为，兼容老调用方）。 */
function assertRev(plan: HubPlan, rev: number | undefined): void {
	if (rev === undefined || rev === null) return;
	if (!Number.isFinite(Number(rev))) {
		throw hubError('E_PLAN_STALE', `rev 必须是数字；计划 ${plan.id} 当前 rev=${plan.rev}`);
	}
	if (Math.trunc(Number(rev)) !== plan.rev) {
		throw hubError(
			'E_PLAN_STALE',
			`计划 ${plan.id} 已被其他写入改过（磁盘 rev=${plan.rev}，你给的 rev=${Number(rev)}）；先 hub_plan read 拿最新 rev 再改`,
		);
	}
}

/**
 * 主脑显式更新。计划状态由「步骤都完成」推导，但这个推导只在主脑调用
 * `hub_plan update` 时发生——不是状态钩子，也不是工具副作用。
 *
 * 关闭后一律只读（E_PLAN_CLOSED）：终态是历史，改历史等于让两个人对同一段过去各说一套。
 */
export async function updatePlan(id: string, input: UpdatePlanInput): Promise<HubPlan> {
	await ensurePlansLoaded();
	const current = index!.get(id);
	if (!current) throw hubError('E_PLAN_NOT_FOUND', `计划不存在：${id}`);
	if (isPlanClosed(current)) {
		throw hubError(
			'E_PLAN_CLOSED',
			`计划 ${id} 已关闭（${current.close?.outcome}）；关闭后一律只读（含 note / acceptance / verify）。要接着干请新开计划`,
		);
	}
	assertRev(current, input.rev);
	const now = Date.now();
	const plan: HubPlan = { ...current, steps: current.steps.map((step) => ({ ...step })) };

	if (input.planStatus !== undefined) {
		if (!isPlanStatus(input.planStatus)) throw hubError('E_PLAN_STATUS', `未知计划状态：${input.planStatus}`);
		plan.status = input.planStatus;
	}
	if (input.step) {
		const step = plan.steps.find((item) => item.id === input.step);
		if (!step) throw hubError('E_PLAN_STEP_NOT_FOUND', `计划 ${id} 没有步骤：${input.step}`);
		if (input.status !== undefined) {
			if (!isPlanStepStatus(input.status)) throw hubError('E_PLAN_STEP_STATUS', `未知步骤状态：${input.status}`);
			step.status = input.status;
		}
		if (input.taskId !== undefined) {
			if (input.taskId !== null && !isTaskId(input.taskId)) throw hubError('E_PLAN_TASK', `任务 id 不合法：${input.taskId}`);
			// 写入只写 taskIds；taskId 是兼容视图（= taskIds[0]）。
			step.taskIds = input.taskId ? [input.taskId] : [];
			step.taskId = step.taskIds[0] ?? null;
		}
		if (input.evidence !== undefined) step.evidence = stringList(input.evidence, 20, 300);
		if (input.note !== undefined) step.note = clip(String(input.note), 1000);
		if (input.acceptance !== undefined) step.acceptance = stringList(input.acceptance, 10, 200);
		if (input.verify !== undefined) step.verify = clip(String(input.verify), 500);
		// 「done 要带证据」以前只是 guideline 里的一句话。真产出物（develop / merge）标 done
		// 却不留任何可核对的痕迹，等于把验收责任丢给下一个人。派活 / 验收这类主脑步骤不强制。
		if (
			step.status === 'done' &&
			(step.kind === 'develop' || step.kind === 'merge') &&
			!step.evidence.length &&
			!step.note.trim()
		) {
			throw hubError(
				'E_PLAN_EVIDENCE',
				`步骤 ${step.id}（${step.kind}）标 done 要给证据（commit / 命令 / PR / merge commit）；至少写一条 note，没有可核对的东西就不要算完成`,
			);
		}
	} else if (
		input.status !== undefined ||
		input.taskId !== undefined ||
		input.evidence !== undefined ||
		input.note !== undefined ||
		input.acceptance !== undefined ||
		input.verify !== undefined
	) {
		throw hubError('E_PLAN_STEP', '更新步骤字段时必须给 step');
	}
	if (input.planStatus === undefined) plan.status = recomputeStatus(plan);
	plan.updatedAt = now;
	return savePlan(plan);
}

/** 计划绑定的任务状态：派生值的唯一输入（`read` 与 `close` 共用）。 */
export async function planTaskStatuses(plan: HubPlan): Promise<TaskStatusLookup> {
	const statuses: TaskStatusLookup = new Map();
	for (const step of plan.steps) {
		for (const id of step.taskIds) {
			const task = await getTask(id).catch(() => undefined);
			if (task) statuses.set(task.id, task.status);
		}
	}
	return statuses;
}

/** 当前派生值（需要读任务）。关计划时把它当**事实**记下。 */
export async function currentDerivedStatus(plan: HubPlan): Promise<PlanStatus> {
	const statuses = await planTaskStatuses(plan);
	return planDerivedStatus(plan, statuses).status;
}

/**
 * 关计划（P1.5）：显式动作，不自动发生。
 *
 * 不满足就拒绝，而不是「顺手帮你关」：
 *  - 已经关了 → `E_PLAN_CLOSED`（关了就是历史）；
 *  - 子计划还有没终态的 → `E_PLAN_OPEN_CHILDREN`（父计划不能越过它）；
 *  - worker 关父（顶层）计划 / 关别人的子计划 → `E_PLAN_FORBIDDEN`（只能关自己的子计划）。
 *
 * `outcome` 是判断，`derivedAtClose` 是关那一刻的事实，两个都落盘。
 */
export async function closePlan(id: string, input: ClosePlanInput): Promise<HubPlan> {
	await ensurePlansLoaded();
	const current = index!.get(id);
	if (!current) throw hubError('E_PLAN_NOT_FOUND', `计划不存在：${id}`);
	if (isPlanClosed(current)) {
		throw hubError(
			'E_PLAN_CLOSED',
			`计划 ${id} 已经关闭（${current.close?.outcome}）；关闭后只读，要接着干请新开计划并 supersedes 指过去`,
		);
	}
	assertRev(current, input.rev);
	if (!isPlanOutcome(input.outcome)) {
		throw hubError('E_PLAN_CLOSE', `关闭计划要给 outcome（done / blocked / cancelled）：收到 ${String(input.outcome)}`);
	}
	const reason = clip(String(input.reason ?? ''), 1000);
	if (!reason.trim()) {
		throw hubError('E_PLAN_CLOSE', `关闭计划要写 reason（为什么算 done/blocked/cancelled，靠什么判断的）`);
	}
	const by: PlanClosedBy = input.by === 'user' ? 'user' : input.by === 'worker' ? 'worker' : 'main';
	const actor = String(input.actorSessionId ?? '').trim();
	if (by === 'worker') {
		// worker 只能关自己的子计划：父（顶层）计划没有别人替它收口的余地。
		if (!current.parentPlanId) {
			throw hubError(
				'E_PLAN_FORBIDDEN',
				`worker 只能关自己的子计划：${id} 是顶层计划，关它由它的主脑或人来做`,
			);
		}
		if (!actor || current.parentSessionId !== actor) {
			throw hubError('E_PLAN_FORBIDDEN', `worker 只能关自己的子计划：${id} 属于会话 ${current.parentSessionId}`);
		}
	} else if (by === 'main' && actor && current.parentSessionId !== actor) {
		throw hubError('E_PLAN_FORBIDDEN', `只能关自己主脑会话的计划：${id} 属于 ${current.parentSessionId}`);
	}
	const openChildren = [...index!.values()].filter((plan) => plan.parentPlanId === id && !isPlanClosed(plan));
	if (openChildren.length) {
		throw hubError(
			'E_PLAN_OPEN_CHILDREN',
			`子计划还没终态：${openChildren.map((plan) => plan.id).join('、')}；先关子计划（或它们自己关）再关父计划 ${id}`,
		);
	}
	const now = input.now ?? Date.now();
	const derivedAtClose = await currentDerivedStatus(current);
	return savePlan({
		...current,
		steps: current.steps.map((step) => ({ ...step })),
		close: {
			outcome: input.outcome,
			reason,
			evidence: stringList(input.evidence, 20, 300),
			derivedAtClose,
			by,
			at: now,
		},
		updatedAt: now,
	});
}

/**
 * 「已完成未关闭」提示：启动时扫一次，在派活者收件箱留一条，**只提一次**
 * （`plan.nudgeAt` 去重，跟任务的 `nudgedAt` 一个写法）。
 *
 * 绝不自动关闭：`outcome` 是判断，服务没有这个判断能力。
 * 返回本轮提醒到的计划 id（测试与启动日志都用它）。
 */
export async function nudgeClosablePlans(now = Date.now()): Promise<string[]> {
	await ensurePlansLoaded();
	const nudged: string[] = [];
	for (const plan of [...index!.values()]) {
		if (isPlanClosed(plan) || plan.nudgeAt) continue;
		const statuses = await planTaskStatuses(plan);
		const derived = planDerivedStatus(plan, statuses);
		if (!planNeedsClose([...derived.steps.values()].map((item) => item.status))) continue;
		await appendInbox(plan.parentSessionId, {
			v: 2,
			id: `msg-plan-closable-${plan.id}`,
			kind: 'system',
			seq: 0,
			at: now,
			text:
				`计划 ${plan.id} 的步骤已全部完成，但还没关闭（不会自动关）：` +
				`确定完成后 hub_plan close plan=${plan.id} outcome=done reason=...；` +
				`关闭后只读，要接着干请新开计划并 supersedesPlanId 指过去。`,
		}).catch(() => undefined);
		// 只改 nudgeAt，不动 updatedAt / status：提示不是状态变化。
		await savePlan({ ...plan, steps: plan.steps.map((step) => ({ ...step })), nudgeAt: now });
		nudged.push(plan.id);
	}
	return nudged;
}

export function planView(plan: HubPlan): PlanView {
	const done = plan.steps.filter((step) => step.status === 'done' || step.status === 'skipped').length;
	return {
		...plan,
		steps: plan.steps.map((step) => ({
			...step,
			taskIds: [...step.taskIds],
			...(step.override ? { override: { ...step.override } } : {}),
			dependsOn: [...step.dependsOn],
			acceptance: [...step.acceptance],
			evidence: [...step.evidence],
		})),
		progress: { done, total: plan.steps.length },
		closed: isPlanClosed(plan),
	};
}

export async function listPlanViews(options: ListPlansOptions = {}): Promise<PlanView[]> {
	return (await listPlans(options)).map(planView);
}
