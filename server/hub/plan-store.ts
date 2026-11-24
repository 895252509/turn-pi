/**
 * 计划存储：`runtime/hub/plans/<id>.json` + 内存索引。
 *
 * 计划是**主脑的检查清单**，不是任务状态机：
 *  - 只有主脑通过 `hub_plan` 显式写入；
 *  - spawn / accept / reject / cancel / closing 都不自动改它；
 *  - 一个计划是扁平的，不做树、不做多计划调度。
 *
 * 这样「计划到哪了」只有一个写者。工具顺手改状态看起来省事，实际上会让
 * Hub 上看到的计划跟主脑脑子里的计划对不上，而且出了问题不知道该信谁。
 */
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PLANS_DIR } from '../paths.ts';
import { clip, hubError, isPlanId, isTaskId, newPlanId, positiveInt } from './util.ts';

export type PlanDelivery = 'git' | 'shared';
export type PlanStatus = 'active' | 'done' | 'blocked' | 'cancelled';
export type PlanStepStatus = 'pending' | 'ready' | 'running' | 'awaiting_accept' | 'done' | 'blocked' | 'skipped';
export type PlanStepKind = 'dispatch' | 'develop' | 'accept' | 'merge' | 'cleanup';
export type PlanStepOwner = 'main' | 'worker' | 'system';

export interface HubPlanStep {
	id: string;
	title: string;
	kind: PlanStepKind;
	owner: PlanStepOwner;
	status: PlanStepStatus;
	taskId: string | null;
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
}

const DELIVERIES: readonly PlanDelivery[] = ['git', 'shared'];
const PLAN_STATUSES: readonly PlanStatus[] = ['active', 'done', 'blocked', 'cancelled'];
const STEP_STATUSES: readonly PlanStepStatus[] = [
	'pending',
	'ready',
	'running',
	'awaiting_accept',
	'done',
	'blocked',
	'skipped',
];
const STEP_KINDS: readonly PlanStepKind[] = ['dispatch', 'develop', 'accept', 'merge', 'cleanup'];
const STEP_OWNERS: readonly PlanStepOwner[] = ['main', 'worker', 'system'];

export function isPlanDelivery(value: unknown): value is PlanDelivery {
	return typeof value === 'string' && (DELIVERIES as readonly string[]).includes(value);
}

export function isPlanStatus(value: unknown): value is PlanStatus {
	return typeof value === 'string' && (PLAN_STATUSES as readonly string[]).includes(value);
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
export const PLAN_TEMPLATES: Record<PlanDelivery, readonly Omit<HubPlanStep, 'id' | 'status' | 'taskId' | 'evidence' | 'note' | 'verify'>[]> = {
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
}

export interface PlanView extends Omit<HubPlan, 'steps'> {
	steps: HubPlanStep[];
	progress: { done: number; total: number };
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

function normalizeStep(raw: any, fallbackId: string): HubPlanStep | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	if (!isPlanStepKind(raw.kind)) return undefined;
	if (!isPlanStepStatus(raw.status)) return undefined;
	const owner = isPlanStepOwner(raw.owner) ? raw.owner : raw.kind === 'develop' || raw.kind === 'merge' ? 'worker' : 'main';
	const id = typeof raw.id === 'string' && /^[a-z0-9-]{1,30}$/.test(raw.id) ? raw.id : fallbackId;
	return {
		id,
		title: clip(String(raw.title ?? raw.kind), 80) || String(raw.kind),
		kind: raw.kind,
		owner,
		status: raw.status,
		taskId: isTaskId(raw.taskId) ? raw.taskId : null,
		dependsOn: stringList(raw.dependsOn, 10, 30),
		acceptance: stringList(raw.acceptance, 10, 200),
		evidence: stringList(raw.evidence, 20, 300),
		verify: clip(String(raw.verify ?? ''), 500),
		note: clip(String(raw.note ?? ''), 1000),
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
	const snapshot: HubPlan = { ...plan, steps: plan.steps.map((step) => ({ ...step })) };
	await enqueueWrite(async () => {
		await mkdir(PLANS_DIR, { recursive: true });
		const tmp = `${planPath(plan.id)}.${process.pid}.tmp`;
		await writeFile(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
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
	return delivery === 'git' ? STEP_KINDS : ['dispatch', 'develop', 'accept', 'cleanup'];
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

/**
 * 主脑显式更新。计划状态由「步骤都完成」推导，但这个推导只在主脑调用
 * `hub_plan update` 时发生——不是状态钩子，也不是工具副作用。
 */
export async function updatePlan(id: string, input: UpdatePlanInput): Promise<HubPlan> {
	await ensurePlansLoaded();
	const current = index!.get(id);
	if (!current) throw hubError('E_PLAN_NOT_FOUND', `计划不存在：${id}`);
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
			step.taskId = input.taskId;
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

export function planView(plan: HubPlan): PlanView {
	const done = plan.steps.filter((step) => step.status === 'done' || step.status === 'skipped').length;
	return {
		...plan,
		steps: plan.steps.map((step) => ({
			...step,
			dependsOn: [...step.dependsOn],
			acceptance: [...step.acceptance],
			evidence: [...step.evidence],
		})),
		progress: { done, total: plan.steps.length },
	};
}

export async function listPlanViews(options: ListPlansOptions = {}): Promise<PlanView[]> {
	return (await listPlans(options)).map(planView);
}
