/**
 * 计划存储（P3a 显式清单）：`runtime/hub/plans/<planId>/plan.json` 一份文档就是全部真相。
 *
 *  - 没有 judgments.jsonl、没有 rev 乐观锁：服务端单写者串行队列（enqueueWrite）保证不丢更新；
 *  - 没有派生步骤状态：步骤终态只看 `doneAt` / `cancelledAt` 是否为空；
 *  - 子计划关系由 `ownerTaskId → 任务所属 (planId, stepId)` 推导，不存 parentPlanId / rootPlanId；
 *  - 权限统一走 `can()`（main 全部；worker 只能操作 ownerTaskId 属于自己会话任务的计划）。
 */
import { mkdir, readFile, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { PLANS_DIR } from '../paths.ts';
import { foldPlan, isPlanDelivery, isPlanOutcome, isPlanStepOwner, isStepTerminal, planStepStatus } from './plan-fold.ts';
import type {
	PlanChildRef,
	PlanClosedBy,
	PlanDelivery,
	PlanOutcome,
	PlanStatus,
	PlanStep,
	PlanStructure,
	PlanTaskFact,
	PlanView,
} from './plan-fold.ts';
import {
	buildSteps,
	normalizeStructure,
	serializeStructure,
	stringList,
	validateStepDependencies,
} from './plan-format.ts';
import type { PlanStepInput } from './plan-format.ts';
import { warner, writeAndSync } from './store-io.ts';
import { getTask, isTerminal, listTasks } from './task-store.ts';
import type { Task } from './task-store.ts';
import { appendInbox } from './inbox.ts';
import { HUB_PAGE_DEFAULT, clip, hubError, isPlanId, isTaskId, newPlanId, pageLimit, pageOffset, serialQueue } from './util.ts';
import { can, principalOf } from './can.ts';
import type { CanCaller } from './can.ts';
import {
	cleanupPlanResources,
	collectPlanResources,
	readPlanCleanupAudit,
	summarizeBlockedPlanResources,
	writePlanCleanupAudit,
} from './plan-resources.ts';
import type { PlanAbnormalMode, PlanCleanupSummary } from './plan-resources.ts';

export {
	isPlanDelivery,
	isPlanOutcome,
	isPlanStepOwner,
	isPlanClosed,
	planStepStatus,
	isStepTerminal,
} from './plan-fold.ts';
export { PLAN_TEMPLATES } from './plan-format.ts';
export type { PlanStepInput } from './plan-format.ts';
export type {
	PlanChildRef,
	PlanClosed,
	PlanClosedBy,
	PlanDelivery,
	PlanOutcome,
	PlanStatus,
	PlanStep,
	PlanStructure,
	PlanView,
	PlanViewStep,
} from './plan-fold.ts';

export type HubPlan = PlanView;

/* ------------------------------------------------------------------ 输入 */

export interface CreatePlanInput {
	goal: string;
	delivery?: PlanDelivery;
	/** main 建为 null；worker 建/自动建为自己的 task.id。 */
	ownerTaskId?: string | null;
	steps?: PlanStepInput[];
	supersedesPlanId?: string | null;
	now?: number;
	/** 调用方身份（给了就按 can() 校验；内部/测试可省略 = main）。 */
	actor?: CanCaller | null;
}

export interface UpdatePlanInput {
	goal?: string;
	delivery?: PlanDelivery;
	ownerTaskId?: string | null;
	/** 显式整表写 steps（保留同 id 步骤的 doneAt / cancelledAt）。 */
	steps?: PlanStepInput[];
	/** 单步修改（note / verify / dependsOn / owner / title）。 */
	step?: string;
	title?: string;
	owner?: unknown;
	verify?: string;
	dependsOn?: string[];
	note?: string;
	actor?: CanCaller | null;
}

export interface StepActionInput {
	reason?: string;
	by?: PlanClosedBy;
	actorSessionId?: string | null;
	actor?: CanCaller | null;
	now?: number;
}

export interface ClosePlanInput {
	outcome: PlanOutcome;
	reason: string;
	by?: PlanClosedBy;
	actorSessionId?: string | null;
	actor?: CanCaller | null;
	now?: number;
	/** 异常 worktree 的处置：backup=先完整备份并校验再删；discard=无备份强制清理；缺省拒绝并列全。 */
	abnormal?: PlanAbnormalMode | null;
}

export interface ListPlansOptions {
	ownerTaskId?: string | null;
	limit?: number;
	offset?: number;
}

/* ------------------------------------------------------------------ 布局 / 索引 */

function planDir(id: string): string {
	return join(PLANS_DIR, id);
}

function structurePath(id: string): string {
	return join(planDir(id), 'plan.json');
}

let index: Map<string, PlanStructure> | null = null;
let loading: Promise<void> | null = null;
const enqueueWrite = serialQueue();
const closeQueue = serialQueue();
/** 正在关闭清理中的计划：并发 spawn 必须被挡住，免得清理快照和新建任务赛跑。 */
const closingPlans = new Set<string>();
const warnOnce = warner();

export function isPlanClosing(id: string): boolean {
	return closingPlans.has(id);
}

function withCleanup(view: HubPlan, cleanup: PlanCleanupSummary | undefined): HubPlan {
	return cleanup ? { ...view, cleanup } : view;
}

export async function loadPlans(): Promise<void> {
	const next = new Map<string, PlanStructure>();
	let entries: string[] = [];
	try {
		entries = await readdir(PLANS_DIR);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== 'ENOENT') warnOnce('读取计划目录失败', error);
	}
	for (const name of entries) {
		if (name.endsWith('.json')) {
			if (isPlanId(name.slice(0, -'.json'.length))) {
				warnOnce(
					`计划文件是旧格式：${name}`,
					'新布局是 plans/<planId>/plan.json（显式清单）；先跑迁移脚本，本文件未加载',
				);
			}
			continue;
		}
		if (!isPlanId(name)) continue;
		try {
			const structure = normalizeStructure(JSON.parse(await readFile(structurePath(name), 'utf8')), name);
			if (!structure) {
				warnOnce(`计划读不懂：${name}`, '只认显式清单格式（steps[doneAt/cancelledAt] + closed）；跑迁移脚本');
				continue;
			}
			next.set(name, structure);
		} catch (error) {
			warnOnce(`计划读不出来：${name}`, error);
		}
	}
	index = next;
}

export async function ensurePlansLoaded(): Promise<void> {
	if (index) return;
	loading ??= loadPlans();
	await loading;
}

export async function reloadPlans(): Promise<void> {
	index = null;
	loading = null;
	await ensurePlansLoaded();
}

/** 沿 ownerTaskId → 任务所属 planId 解析顶层计划（子计划消耗归到根）。 */
export async function rootPlanIdFor(planId: string): Promise<string | null> {
	await ensurePlansLoaded();
	if (!isPlanId(planId)) return null;
	let current = planId;
	const visited = new Set<string>([planId]);
	for (let hops = 0; hops < 32; hops += 1) {
		const plan = index!.get(current);
		if (!plan) return current === planId ? null : current;
		if (!plan.ownerTaskId) return current;
		const owner = await getTask(plan.ownerTaskId).catch(() => undefined);
		const parentPlanId = owner?.planId ?? null;
		// 任务所属计划就是自己（自动建计划绑定自己的任务）或没有归属：根就是自己。
		if (!parentPlanId || parentPlanId === current) return current;
		if (visited.has(parentPlanId)) return current;
		visited.add(parentPlanId);
		current = parentPlanId;
	}
	return current;
}

function storedOrThrow(id: string): PlanStructure {
	const found = index?.get(id);
	if (!found) throw hubError('E_PLAN_NOT_FOUND', `计划不存在：${id}`);
	return found;
}

/* ------------------------------------------------------------------ 权限 */

async function ownerTaskOf(plan: Pick<PlanStructure, 'ownerTaskId'>): Promise<Task | undefined> {
	return plan.ownerTaskId ? getTask(plan.ownerTaskId).catch(() => undefined) : undefined;
}

/** 子计划挂在 ownerTask 所属计划下：父计划正在 close 清理时禁止新建子计划（避免并发插队）。 */
async function assertOwnerPlanNotClosing(ownerTaskId: string | null): Promise<void> {
	if (!ownerTaskId) return;
	const ownerTask = await getTask(ownerTaskId).catch(() => undefined);
	const parentPlanId = ownerTask?.planId ?? null;
	if (parentPlanId && closingPlans.has(parentPlanId)) {
		throw hubError(
			'E_PLAN_CLOSING',
			`任务 ${ownerTaskId} 所属计划 ${parentPlanId} 正在关闭清理中，不能新建子计划；等关闭完成后再建或新开计划`,
		);
	}
}

async function assertPlanAccess(
	plan: Pick<PlanStructure, 'id' | 'ownerTaskId'>,
	actor?: CanCaller | null,
): Promise<void> {
	if (!actor) return;
	const ownerTask = await ownerTaskOf(plan);
	const planResource = { id: plan.id, ownerTaskId: plan.ownerTaskId ?? null };
	if (!can(principalOf(actor), 'plan', { plan: planResource, ownerTask: ownerTask ?? null })) {
		throw hubError(
			'E_PLAN_FORBIDDEN',
			`无权操作计划 ${plan.id}：main 可管所有计划；worker 只能操作 ownerTaskId 属于自己会话任务的计划`,
		);
	}
}

/* ------------------------------------------------------------------ 写（原子、单写者串行） */

async function writePlan(structure: PlanStructure): Promise<void> {
	await mkdir(planDir(structure.id), { recursive: true });
	const file = structurePath(structure.id);
	const tmp = `${file}.${process.pid}.tmp`;
	await writeAndSync(tmp, serializeStructure(structure), 'w');
	await rename(tmp, file);
}

/**
 * 在串行队列里做「读最新 → 改 → 原子写 → 更新索引」，调用方不能把 read-modify-write
 * 拆到队列外（否则并发两次写会互相覆盖）。`fn` 可以 await（比如查任务事实）。
 */
async function mutatePlan(
	id: string,
	fn: (stored: PlanStructure) => Promise<PlanStructure> | PlanStructure,
	actor?: CanCaller | null,
	options: { allowClosing?: boolean } = {},
): Promise<PlanStructure> {
	await ensurePlansLoaded();
	return enqueueWrite(async () => {
		const stored = storedOrThrow(id);
		await assertPlanAccess(stored, actor);
		// close 校验/清理期间禁止任何步骤或结构写入，避免把已 done 步骤改回未终结后仍写 closed。
		if (closingPlans.has(id) && !options.allowClosing) {
			throw hubError('E_PLAN_CLOSING', `计划 ${id} 正在关闭清理中，不能更新步骤/结构；关闭完成后再操作或新开计划`);
		}
		const next = await fn(stored);
		const stamped: PlanStructure = { ...next, updatedAt: Date.now() };
		await writePlan(stamped);
		index!.set(id, stamped);
		return stamped;
	});
}

/* ------------------------------------------------------------------ 读辅助 */

async function planTasks(): Promise<Task[]> {
	return listTasks({ limit: 100_000 }).catch(() => [] as Task[]);
}

function openStepOf(step: PlanStep): boolean {
	return !isStepTerminal(step);
}

function tasksOnStep(tasks: readonly Task[], planId: string, stepId: string): Task[] {
	return tasks.filter((task) => task.planId === planId && task.stepId === stepId);
}

function tasksInPlan(tasks: readonly Task[], planId: string): Task[] {
	return tasks.filter((task) => task.planId === planId);
}

function childPlansOf(structure: PlanStructure, allPlans: Iterable<PlanStructure>, tasks: readonly Task[]): PlanChildRef[] {
	const bound = tasksInPlan(tasks, structure.id);
	const byId = new Map(bound.map((task) => [task.id, task] as const));
	const children: PlanChildRef[] = [];
	for (const plan of allPlans) {
		if (plan.id === structure.id || !plan.ownerTaskId) continue;
		if (!byId.has(plan.ownerTaskId)) continue;
		children.push({
			planId: plan.id,
			ownerTaskId: plan.ownerTaskId,
			stepId: byId.get(plan.ownerTaskId)?.stepId ?? null,
			closed: Boolean(plan.closed),
		});
	}
	return children.sort((a, b) => a.planId.localeCompare(b.planId));
}

function activeChildPlans(structure: PlanStructure, allPlans: Iterable<PlanStructure>, tasks: readonly Task[]): PlanChildRef[] {
	return childPlansOf(structure, allPlans, tasks).filter((child) => !child.closed);
}

function foldStored(structure: PlanStructure, tasks: readonly Task[]): PlanView {
	const allPlans = index ? [...index.values()] : [structure];
	return foldPlan({
		structure,
		tasks: tasks as PlanTaskFact[],
		children: childPlansOf(structure, allPlans, tasks),
	});
}

/* ------------------------------------------------------------------ 建计划 */

export async function createPlan(input: CreatePlanInput): Promise<HubPlan> {
	await ensurePlansLoaded();
	const goal = String(input.goal ?? '').trim();
	if (!goal) throw hubError('E_PLAN_GOAL', '计划目标不能为空');
	const delivery = input.delivery ?? 'shared';
	if (!isPlanDelivery(delivery)) throw hubError('E_PLAN_DELIVERY', `未知交付方式：${input.delivery}`);
	let ownerTaskId: string | null = input.ownerTaskId === undefined ? null : input.ownerTaskId;
	if (ownerTaskId !== null && !isTaskId(ownerTaskId)) {
		throw hubError('E_PLAN_OWNER', `ownerTaskId 不合法：${String(ownerTaskId)}`);
	}
	const actor = input.actor ?? null;
	if (actor) {
		const principal = principalOf(actor);
		// main 建为 null；worker 建/自动建只能是自己的 task.id。
		if (principal.kind === 'main') ownerTaskId = null;
		else if (!ownerTaskId || ownerTaskId !== (actor.taskId ?? null)) {
			throw hubError('E_PLAN_FORBIDDEN', 'worker 建计划必须把 ownerTaskId 设为自己的 task.id');
		}
		const ownerTask = ownerTaskId ? await ownerTaskOf({ ownerTaskId }) : undefined;
		if (!can(principal, 'plan', { plan: { id: null, ownerTaskId }, ownerTask: ownerTask ?? null })) {
			throw hubError('E_PLAN_FORBIDDEN', '无权创建这个计划');
		}
	}
	const now = input.now ?? Date.now();
	const supersedesPlanId = input.supersedesPlanId ? String(input.supersedesPlanId).trim() : null;
	if (supersedesPlanId) {
		if (!isPlanId(supersedesPlanId)) throw hubError('E_PLAN_SUPERSEDES', `supersedes 的目标 id 不合法：${supersedesPlanId}`);
		const target = index!.get(supersedesPlanId);
		if (!target) throw hubError('E_PLAN_SUPERSEDES', `supersedes 的目标计划不存在：${supersedesPlanId}`);
		if (!target.closed) {
			throw hubError('E_PLAN_SUPERSEDES', `supersedes 的目标计划 ${supersedesPlanId} 还没关闭；先 hub_plan close 它`);
		}
	}
	await assertOwnerPlanNotClosing(ownerTaskId);
	const steps = buildSteps(delivery, input.steps);
	return enqueueWrite(async () => {
		await assertOwnerPlanNotClosing(ownerTaskId);
		let id = newPlanId(now);
		for (let attempt = 0; index!.has(id) && attempt < 3; attempt += 1) id = newPlanId(now);
		if (index!.has(id)) throw hubError('E_DUP', `计划 id 冲突：${id}`);
		const structure: PlanStructure = {
			id,
			goal: clip(goal, 4000),
			ownerTaskId,
			delivery,
			steps,
			closed: null,
			supersedesPlanId,
			createdAt: now,
			updatedAt: now,
		};
		await writePlan(structure);
		index!.set(id, structure);
		return foldStored(structure, await planTasks());
	});
}

/* ------------------------------------------------------------------ 读 */

export async function getPlan(id: string): Promise<HubPlan | undefined> {
	if (!isPlanId(id)) return undefined;
	await ensurePlansLoaded();
	const stored = index!.get(id);
	if (!stored) return undefined;
	const view = foldStored(stored, await planTasks());
	return withCleanup(view, await readPlanCleanupAudit(id).catch(() => undefined));
}

export async function getPlanStructure(id: string): Promise<PlanStructure | undefined> {
	if (!isPlanId(id)) return undefined;
	await ensurePlansLoaded();
	return index!.get(id);
}

export async function listPlans(options: ListPlansOptions = {}): Promise<HubPlan[]> {
	await ensurePlansLoaded();
	const limit = pageLimit(options.limit, HUB_PAGE_DEFAULT.plans);
	const offset = pageOffset(options.offset);
	const picked = [...index!.values()]
		.filter((plan) => options.ownerTaskId === undefined || plan.ownerTaskId === options.ownerTaskId)
		.sort(
			(a, b) =>
				b.updatedAt - a.updatedAt ||
				b.createdAt - a.createdAt ||
				b.id.localeCompare(a.id),
		)
		.slice(offset, offset + limit);
	if (!picked.length) return [];
	const tasks = await planTasks();
	const allPlans = [...index!.values()];
	return Promise.all(
		picked.map(async (structure) =>
			withCleanup(
				foldPlan({
					structure,
					tasks: tasks as PlanTaskFact[],
					children: childPlansOf(structure, allPlans, tasks),
				}),
				await readPlanCleanupAudit(structure.id).catch(() => undefined),
			),
		),
	);
}

export const listPlanViews = listPlans;

export async function countPlans(options: Omit<ListPlansOptions, 'limit' | 'offset'> = {}): Promise<number> {
	await ensurePlansLoaded();
	let count = 0;
	for (const plan of index!.values()) {
		if (options.ownerTaskId !== undefined && plan.ownerTaskId !== options.ownerTaskId) continue;
		count += 1;
	}
	return count;
}

export function planIsClosable(plan: HubPlan): boolean {
	return plan.needsClose;
}

/* ------------------------------------------------------------------ 更新 */

export async function updatePlan(id: string, input: UpdatePlanInput): Promise<HubPlan> {
	const saved = await mutatePlan(
		id,
		async (stored) => {
			if (stored.closed) {
				throw hubError('E_PLAN_CLOSED', `计划 ${id} 已关闭；关闭后一律只读。要接着干请用 hub_plan create supersedes=${id} 新开计划`);
			}
			let next: PlanStructure = { ...stored };
			if (input.goal !== undefined) {
				const goal = clip(String(input.goal ?? ''), 4000);
				if (!goal) throw hubError('E_PLAN_GOAL', '计划目标不能为空');
				next = { ...next, goal };
			}
			if (input.delivery !== undefined) {
				if (!isPlanDelivery(input.delivery)) throw hubError('E_PLAN_DELIVERY', `未知交付方式：${input.delivery}`);
				next = { ...next, delivery: input.delivery };
			}
			if (input.ownerTaskId !== undefined) {
				const ownerTaskId = input.ownerTaskId === null ? null : input.ownerTaskId;
				if (ownerTaskId !== null && !isTaskId(ownerTaskId)) {
					throw hubError('E_PLAN_OWNER', `ownerTaskId 不合法：${String(ownerTaskId)}`);
				}
				if (ownerTaskId !== stored.ownerTaskId) await assertOwnerPlanNotClosing(ownerTaskId);
				next = { ...next, ownerTaskId };
			}
			if (input.steps !== undefined) {
				const previous = new Map(stored.steps.map((step) => [step.id, step] as const));
				const built = buildSteps(next.delivery, input.steps);
				const steps = built.map((step) => {
					const old = previous.get(step.id);
					return old ? { ...step, doneAt: old.doneAt, cancelledAt: old.cancelledAt } : step;
				});
				validateStepDependencies(steps);
				next = { ...next, steps };
			}
			const hasStepPatch =
				input.title !== undefined ||
				input.owner !== undefined ||
				input.verify !== undefined ||
				input.dependsOn !== undefined ||
				input.note !== undefined;
			if (input.step !== undefined) {
				const stepId = String(input.step).trim();
				const target = next.steps.find((step) => step.id === stepId);
				if (!target) throw hubError('E_PLAN_STEP_NOT_FOUND', `计划 ${id} 没有步骤：${stepId}`);
				if (hasStepPatch) {
					const patched: PlanStep = { ...target };
					if (input.title !== undefined) {
						const title = clip(String(input.title), 80);
						if (!title) throw hubError('E_PLAN_STEP', `步骤 ${stepId} 缺少标题`);
						patched.title = title;
					}
					if (input.owner !== undefined) {
						if (!isPlanStepOwner(input.owner)) throw hubError('E_PLAN_STEP', `步骤 ${stepId} 的 owner 不合法：${String(input.owner)}`);
						patched.owner = input.owner;
					}
					if (input.verify !== undefined) patched.verify = clip(String(input.verify), 500);
					if (input.dependsOn !== undefined) patched.dependsOn = stringList(input.dependsOn, 10, 30);
					if (input.note !== undefined) patched.note = clip(String(input.note), 1000);
					const steps = next.steps.map((step) => (step.id === stepId ? patched : step));
					validateStepDependencies(steps);
					next = { ...next, steps };
				}
			} else if (hasStepPatch) {
				throw hubError('E_PLAN_STEP', '更新步骤字段时必须给 step');
			}
			return next;
		},
		input.actor,
	);
	return foldStored(saved, await planTasks());
}

/* ------------------------------------------------------------------ 步骤显式动作 */

export async function doneStep(planId: string, stepId: string, input: StepActionInput = {}): Promise<HubPlan> {
	const now = input.now ?? Date.now();
	const saved = await mutatePlan(
		planId,
		async (stored) => {
			if (stored.closed) {
				throw hubError('E_PLAN_CLOSED', `计划 ${planId} 已关闭；关闭后一律只读。要接着干请用 hub_plan create supersedes=${planId} 新开计划`);
			}
			const step = stored.steps.find((item) => item.id === stepId);
			if (!step) throw hubError('E_PLAN_STEP_NOT_FOUND', `计划 ${planId} 没有步骤：${stepId}`);
			const tasks = await planTasks();
			const bound = tasksOnStep(tasks, planId, stepId);
			const activeTasks = bound.filter((task) => !isTerminal(task));
			const allPlans = index ? [...index.values()] : [stored];
			const openChildren = activeChildPlans(stored, allPlans, bound);
			if (activeTasks.length || openChildren.length) {
				const parts: string[] = [];
				if (activeTasks.length) {
					parts.push(`活跃子任务：${activeTasks.map((task) => `${task.id}(${task.status})`).join('、')}`);
				}
				if (openChildren.length) {
					parts.push(`活跃子计划：${openChildren.map((child) => child.planId).join('、')}`);
				}
				throw hubError('E_PLAN_STEP_BUSY', `步骤 ${stepId} 还不能 done：${parts.join('；')}`);
			}
			const steps = stored.steps.map((item) =>
				item.id === stepId ? { ...item, doneAt: now, cancelledAt: null } : item,
			);
			return { ...stored, steps };
		},
		input.actor,
	);
	return foldStored(saved, await planTasks());
}

export async function reopenStep(planId: string, stepId: string, input: StepActionInput = {}): Promise<HubPlan> {
	const saved = await mutatePlan(
		planId,
		(stored) => {
			if (stored.closed) {
				throw hubError('E_PLAN_CLOSED', `计划 ${planId} 已关闭；关闭后一律只读。要接着干请用 hub_plan create supersedes=${planId} 新开计划`);
			}
			const step = stored.steps.find((item) => item.id === stepId);
			if (!step) throw hubError('E_PLAN_STEP_NOT_FOUND', `计划 ${planId} 没有步骤：${stepId}`);
			const steps = stored.steps.map((item) =>
				item.id === stepId ? { ...item, doneAt: null, cancelledAt: null } : item,
			);
			return { ...stored, steps };
		},
		input.actor,
	);
	return foldStored(saved, await planTasks());
}

export async function cancelStep(planId: string, stepId: string, input: StepActionInput = {}): Promise<HubPlan> {
	const now = input.now ?? Date.now();
	const saved = await mutatePlan(
		planId,
		(stored) => {
			if (stored.closed) {
				throw hubError('E_PLAN_CLOSED', `计划 ${planId} 已关闭；关闭后一律只读。要接着干请用 hub_plan create supersedes=${planId} 新开计划`);
			}
			const step = stored.steps.find((item) => item.id === stepId);
			if (!step) throw hubError('E_PLAN_STEP_NOT_FOUND', `计划 ${planId} 没有步骤：${stepId}`);
			const steps = stored.steps.map((item) =>
				item.id === stepId ? { ...item, doneAt: null, cancelledAt: now } : item,
			);
			return { ...stored, steps };
		},
		input.actor,
	);
	// 取消该 step 上所有未终态任务（各自走级联）+ 递归关闭子计划为 cancelled。
	const tasks = await planTasks();
	const stepTasks = tasksOnStep(tasks, planId, stepId).map((task) => task.id);
	const reason = clip(String(input.reason ?? ''), 500) || `计划 ${planId} 步骤 ${stepId} 已取消`;
	if (stepTasks.length) {
		const { cascadeTasksAndPlans } = await import('./cascade.ts');
		await cascadeTasksAndPlans(stepTasks, reason, {
			by: input.by ?? 'main',
			now,
		}).catch((error) => {
			process.stderr.write(
				`[hub] 取消步骤 ${planId}/${stepId} 的级联失败：${error instanceof Error ? error.message : String(error)}\n`,
			);
		});
	}
	const final = (await getPlan(planId)) ?? foldStored(saved, tasks);
	return final;
}

/* ------------------------------------------------------------------ 关计划 */

export function closePlan(id: string, input: ClosePlanInput): Promise<HubPlan> {
	return closeQueue(() => closePlanInner(id, input));
}

async function closePlanInner(id: string, input: ClosePlanInput): Promise<HubPlan> {
	const outcome = input.outcome;
	if (!isPlanOutcome(outcome)) {
		throw hubError('E_PLAN_CLOSE', `关闭计划要给 outcome（done / blocked / cancelled）：收到 ${String(input.outcome)}`);
	}
	const reason = clip(String(input.reason ?? ''), 1000);
	if (!reason) {
		throw hubError('E_PLAN_CLOSE', '关闭计划要写 reason（为什么算 done/blocked/cancelled）');
	}
	const by: PlanClosedBy = input.by === 'user' ? 'user' : input.by === 'worker' ? 'worker' : 'main';
	const now = input.now ?? Date.now();
	const abnormal: PlanAbnormalMode | null =
		input.abnormal === undefined || input.abnormal === null
			? null
			: input.abnormal === 'backup' || input.abnormal === 'discard'
				? input.abnormal
				: (() => {
						throw hubError('E_PLAN_CLOSE', `abnormal 只能是 backup 或 discard：收到 ${String(input.abnormal)}`);
					})();
	await ensurePlansLoaded();
	const current = storedOrThrow(id);
	await assertPlanAccess(current, input.actor);
	if (current.closed) {
		throw hubError('E_PLAN_CLOSED', `计划 ${id} 已经关闭；关闭后只读，要接着干请新开计划并 supersedes 指过去`);
	}
	closingPlans.add(id);
	try {
		let summary: PlanCleanupSummary | undefined;
		/**
		 * 最终提交：所有复核与最终审计（closed:true）都放进 mutatePlan 的 enqueueWrite 锁内，
		 * 复核/审计失败不写 plan.closed；若审计已写 closed:true 但 plan.json 写盘失败，回滚审计标记。
		 */
		const commitClosed = async (
			revalidate?: (stored: PlanStructure) => Promise<void> | void,
		): Promise<HubPlan> => {
			const finalSummary = summary ? { ...summary, closed: true, closedAt: now } : undefined;
			let auditWritten = false;
			try {
				const saved = await mutatePlan(
					id,
					async (stored) => {
						if (stored.closed) {
							throw hubError('E_PLAN_CLOSED', `计划 ${id} 已经关闭；关闭后只读，要接着干请新开计划并 supersedes 指过去`);
						}
						if (revalidate) await revalidate(stored);
						if (finalSummary) {
							try {
								await writePlanCleanupAudit(id, finalSummary);
							} catch (error) {
								throw hubError(
									'E_PLAN_RESIDUE',
									`计划 ${id} 清理审计落盘失败，不写 closed：${error instanceof Error ? error.message : String(error)}`,
								);
							}
							auditWritten = true;
						}
						return { ...stored, closed: { outcome, reason, at: now, by } };
					},
					input.actor,
					{ allowClosing: true },
				);
				const view = foldStored(saved, await planTasks());
				return withCleanup(view, finalSummary);
			} catch (error) {
				if (auditWritten && summary) {
					const rollback: PlanCleanupSummary = { ...summary, closed: false, closedAt: undefined };
					await writePlanCleanupAudit(id, rollback).catch((rollbackError) => {
						process.stderr.write(
							`[hub] 回滚计划 ${id} cleanup.json 的 closed 标记失败：${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}\n`,
						);
					});
				}
				throw error;
			}
		};
		if (outcome === 'blocked') {
			// blocked 保持「只记录」语义：不清理、不归档；返回里说明未清理的资源。
			summary = await summarizeBlockedPlanResources(id, { actorSessionId: input.actorSessionId ?? null });
			return await commitClosed();
		}
		if (outcome === 'done') {
			const pending = current.steps.filter((step) => openStepOf(step));
			if (pending.length) {
				throw hubError(
					'E_PLAN_CLOSE',
					`还有步骤没终结（done 或 cancelled）：${pending.map((step) => step.id).join('、')}；先 hub_plan done/cancel 再 close`,
				);
			}
			// 递归拒绝未关闭后代计划（只查直接子是旧行为，孙计划也会把父计划钉死）。
			const resources = await collectPlanResources(id, { actorSessionId: input.actorSessionId ?? null });
			const openDescendants = resources.plans.filter((plan) => !plan.isRoot && !plan.closed);
			if (openDescendants.length) {
				const children = new Map(resources.children.map((child) => [child.planId, child] as const));
				throw hubError(
					'E_PLAN_OPEN_CHILDREN',
					`还有活跃子计划未关闭（含后代）：${openDescendants
						.map((plan) => {
							const relation = children.get(plan.id);
							const parent = resources.children.find((child) => child.planId === plan.id)?.parentPlanId;
							return `${plan.id}（parent=${parent ?? '?'} · ownerTask=${relation?.ownerTaskId ?? plan.ownerTaskId ?? '?'}）`;
						})
						.join('、')}`,
				);
			}
			summary = await cleanupPlanResources(id, {
				outcome,
				reason,
				by,
				abnormal,
				actorSessionId: input.actorSessionId ?? null,
				now,
			});
			return await commitClosed(async (stored) => {
				// 锁内最终复查：步骤操作/更新可能已在 close 校验与清理期间排队；绝不允许
				// 「reopened step doneAt=null 且 closed=true」或带活跃任务/未关闭后代写入 closed。
				const pendingNow = stored.steps.filter((step) => openStepOf(step));
				if (pendingNow.length) {
					throw hubError(
						'E_PLAN_CLOSE',
						`关闭前步骤被改回未终结：${pendingNow.map((step) => step.id).join('、')}；重新终结后再 close`,
					);
				}
				const recheck = await collectPlanResources(id, { actorSessionId: input.actorSessionId ?? null });
				const openDesc = recheck.plans.filter((plan) => !plan.isRoot && !plan.closed);
				if (openDesc.length) {
					throw hubError(
						'E_PLAN_OPEN_CHILDREN',
						`关闭前出现未关闭后代计划：${openDesc.map((plan) => plan.id).join('、')}`,
					);
				}
				if (recheck.activeTasks.length || recheck.activeSessions.length) {
					const parts: string[] = [];
					if (recheck.activeTasks.length) {
						parts.push(`未终态任务：${recheck.activeTasks.map((task) => `${task.id}(${task.status})`).join('、')}`);
					}
					if (recheck.activeSessions.length) {
						parts.push(`活跃会话：${recheck.activeSessions.map((session) => session.id).join('、')}`);
					}
					throw hubError('E_PLAN_RESIDUE', `关闭前复核发现活跃资源，不写 closed：${parts.join('；')}`);
				}
			});
		}
		if (outcome === 'cancelled') {
			// 先按现有语义级联取消未终态任务 / 子计划，再做资源收口后关闭。
			const tasks = await planTasks();
			const boundIds = tasksInPlan(tasks, id).map((task) => task.id);
			let cascadeError: Error | undefined;
			if (boundIds.length) {
				const { cascadeTasksAndPlans } = await import('./cascade.ts');
				await cascadeTasksAndPlans(boundIds, reason, { by, now }).catch((error) => {
					cascadeError = error instanceof Error ? error : new Error(String(error));
				});
			}
			// 级联失败/被禁用/子计划关闭失败都不可静默：清理前必须确认后代全关且无未终态任务，
			// 否则不清理危险资源、不写 closed。
			const precheck = await collectPlanResources(id, { actorSessionId: input.actorSessionId ?? null });
			const openDescendants = precheck.plans.filter((plan) => !plan.isRoot && !plan.closed);
			const allTasks = await planTasks();
			const treePlanIds = new Set(precheck.plans.map((plan) => plan.id));
			const activeTreeTasks = allTasks.filter(
				(task) => task.planId && treePlanIds.has(task.planId) && !isTerminal(task),
			);
			if (cascadeError || openDescendants.length || activeTreeTasks.length) {
				const parts: string[] = [];
				if (cascadeError) parts.push(`级联执行失败：${cascadeError.message}`);
				if (openDescendants.length) {
					parts.push(`未关闭后代计划：${openDescendants.map((plan) => plan.id).join('、')}`);
				}
				if (activeTreeTasks.length) {
					parts.push(`未终态任务：${activeTreeTasks.map((task) => `${task.id}(${task.status})`).join('、')}`);
				}
				throw hubError(
					'E_PLAN_RESIDUE',
					`计划 ${id} 取消级联未完成，拒绝清理/关闭：${parts.join('；')}`,
				);
			}
			summary = await cleanupPlanResources(id, {
				outcome,
				reason,
				by,
				abnormal,
				actorSessionId: input.actorSessionId ?? null,
				now,
			});
			return await commitClosed(async () => {
				const recheck = await collectPlanResources(id, { actorSessionId: input.actorSessionId ?? null });
				const openDesc = recheck.plans.filter((plan) => !plan.isRoot && !plan.closed);
				if (openDesc.length) {
					throw hubError(
						'E_PLAN_OPEN_CHILDREN',
						`关闭前出现未关闭后代计划：${openDesc.map((plan) => plan.id).join('、')}`,
					);
				}
				if (recheck.activeTasks.length || recheck.activeSessions.length) {
					const parts: string[] = [];
					if (recheck.activeTasks.length) {
						parts.push(`未终态任务：${recheck.activeTasks.map((task) => `${task.id}(${task.status})`).join('、')}`);
					}
					if (recheck.activeSessions.length) {
						parts.push(`活跃会话：${recheck.activeSessions.map((session) => session.id).join('、')}`);
					}
					throw hubError('E_PLAN_RESIDUE', `关闭前复核发现活跃资源，不写 closed：${parts.join('；')}`);
				}
			});
		}
		throw hubError('E_PLAN_CLOSE', `未知关闭结果：${String(outcome)}`);
	} finally {
		closingPlans.delete(id);
	}
}

/**
 * 级联关闭子计划：只写 `closed={outcome:'cancelled'}`，不做权限 / reason 校验、不递归触发任务级联
 * （由 `cascade.ts` 统一编排任务与计划的递归，避免互相调用死循环）。返回是否真的改了状态。
 */
export async function rawClosePlanCancelled(
	planId: string,
	reason: string,
	by: PlanClosedBy = 'main',
	now = Date.now(),
): Promise<boolean> {
	await ensurePlansLoaded();
	return enqueueWrite(async () => {
		const stored = index?.get(planId);
		if (!stored || stored.closed) return false;
		// 正在 close 清理中的计划不接受并发 raw 关闭（父计划 cancelled 自己的级联只关子计划，子计划不在 closingPlans）。
		if (closingPlans.has(planId)) return false;
		const text = clip(String(reason ?? ''), 1000) || '级联取消';
		const next: PlanStructure = {
			...stored,
			closed: { outcome: 'cancelled', reason: text, at: now, by },
			updatedAt: Date.now(),
		};
		await writePlan(next);
		index!.set(planId, next);
		return true;
	});
}

/* ------------------------------------------------------------------ 提示 */

const nudgedPlans = new Set<string>();

export async function nudgeClosablePlans(now = Date.now()): Promise<string[]> {
	await ensurePlansLoaded();
	const tasks = await planTasks();
	const nudged: string[] = [];
	for (const stored of [...index!.values()]) {
		if (stored.closed || nudgedPlans.has(stored.id)) continue;
		const view = foldStored(stored, tasks);
		if (!planIsClosable(view)) continue;
		// 收件人：计划绑定任务的派活会话；查不到就不发（不写盘、不改计划）。
		const bound = tasksInPlan(tasks, stored.id);
		const ownerTask = stored.ownerTaskId ? tasks.find((task) => task.id === stored.ownerTaskId) : undefined;
		const sessionId = bound[0]?.parent.sessionId ?? ownerTask?.parent.sessionId;
		if (!sessionId) continue;
		await appendInbox(sessionId, {
			v: 2,
			id: `msg-plan-closable-${view.id}`,
			kind: 'system',
			seq: 0,
			at: now,
			text:
				`计划 ${view.id} 的步骤已全部终结，但还没关闭（不会自动关）：` +
				`确定完成后 hub_plan close plan=${view.id} outcome=done reason=...`,
		}).catch(() => undefined);
		nudgedPlans.add(view.id);
		nudged.push(view.id);
	}
	return nudged;
}
