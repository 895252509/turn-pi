/**
 * 计划存储：`runtime/hub/plans/<planId>/plan.json`（结构）+ `judgments.jsonl`（判断）。
 *
 * 计划是**主脑的检查清单**，不是任务状态机：
 *  - 只有主脑通过 `hub_plan` 显式写入；
 *  - spawn / accept / reject / cancel / closing 都不自动改结构；
 *  - 计划可以挂子计划（`parentPlanId` / `parentStepId`），但**每个步骤只由本计划的主脑写**；
 *    子计划是另一份计划，有自己的主脑会话，不共享写权。
 *
 * 这里**只做四件事**：读结构 / 追加判断 / 原子写 + rev 乐观锁 / 列表分页。
 * 状态推导一行都不写：`status` / `acceptance` / `close` / 进度全部由 `plan-fold.ts` 现算。
 * 所以「记录值≠派生值，以派生为准」这句话在本层不存在——没有记录值。
 *
 * 布局与回滚见 `docs/hub-plan-storage.md`；旧格式由 `scripts/migrate-hub-plans.mjs` 迁移，
 * 本层**只认新格式**（读到旧格式就吵一声并跳过：不猜、不兜底）。
 */
import { mkdir, open, readFile, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { PLANS_DIR } from '../paths.ts';
import { effectiveAcceptance, foldPlan } from './plan-fold.ts';
import { isPlanDelivery, isPlanOutcome, isPlanStepKind, isPlanStepOwner } from './plan-fold.ts';
import type {
	AcceptanceJudgment,
	CleanupJudgment,
	CloseJudgment,
	PlanClosedBy,
	PlanContext,
	PlanCreatedBy,
	PlanDelivery,
	PlanJudgment,
	PlanOutcome,
	PlanStatus,
	PlanStepAcceptanceState,
	PlanStepKind,
	PlanStepOwner,
	PlanStepStructure,
	PlanStructure,
	PlanView,
	StructureJudgment,
} from './plan-fold.ts';
import type { PlanCleanup } from './plan-fold.ts';
import { planNeedsClose } from './plan-derive.ts';
import {
	buildAcceptance,
	buildAddedStep,
	normalizeContext,
	normalizeCreatedBy,
	stringList,
	buildSteps,
	defaultMaxFanout,
	normalizeStructure,
	parseJudgments,
	serializeStructure,
} from './plan-format.ts';
import type { PlanStepInput } from './plan-format.ts';
import type { StepProgress } from './plan-progress.ts';
import { getTask, isTerminal, listTasks, owes } from './task-store.ts';
import type { Task } from './task-store.ts';
import { appendInbox } from './inbox.ts';
import { cleanupPlanResources, loadPlanResourceLedger, resourceDryRunText, resourceErrorText } from './plan-resources.ts';
import { HUB_PAGE_DEFAULT, clip, hubError, isPlanId, isTaskId, newPlanId, pageLimit, pageOffset, positiveInt } from './util.ts';

export {
	isPlanDelivery,
	isPlanOutcome,
	isPlanStatus,
	isPlanStepKind,
	isPlanStepOwner,
	isPlanStepStatus,
	isPlanStepJudgmentValue,
} from './plan-fold.ts';
export { effectiveAcceptance, foldPlan, isPlanClosed } from './plan-fold.ts';
export { PLAN_TEMPLATES } from './plan-format.ts';
export type { PlanStepInput } from './plan-format.ts';
export type {
	AcceptanceJudgment,
	CleanupItem,
	CleanupJudgment,
	CloseJudgment,
	EffectiveAcceptance,
	PlanCleanup,
	PlanClose,
	PlanClosedBy,
	PlanContext,
	PlanCreatedBy,
	PlanDelivery,
	PlanJudgment,
	PlanJudgmentBy,
	PlanOutcome,
	PlanStatus,
	PlanStepAcceptanceState,
	PlanStepKind,
	PlanStepOwner,
	PlanStepRemoved,
	PlanStepStatus,
	PlanStepStructure,
	PlanStructure,
	PlanView,
	PlanViewStep,
	StructureJudgment,
} from './plan-fold.ts';

/**
 * 读侧的统一形状（历史名字）。它**就是** fold 的输出：
 * 每一步的 `status` / `acceptance` / `taskIds` / `progress` 都是现算的，盘上没有对应字段。
 */
export type HubPlan = PlanView;

/* ------------------------------------------------------------------ 输入 */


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
	step?: string;
	/** 已停用：传了就报 `E_PLAN_DERIVED`（状态由判断 + 任务事实算出来）。 */
	status?: unknown;
	/** 已停用：计划状态也是派生的（每步生效值 / close），传了就报 `E_PLAN_DERIVED`。 */
	planStatus?: unknown;
	/** 已停用：override 是「盖掉派生值」的旧通道，新模型没有可盖的值，报 `E_PLAN_OVERRIDE`。 */
	override?: unknown;
	/**
	 * 已停用：任务归属只由 `hub_spawn` 写在任务侧（`task.planId` / `task.stepId`），
	 * 计划侧不再存第二份绑定，传了就报 `E_PLAN_TASK`。
	 */
	taskId?: unknown;
	/** 判断层：这一步过没过 / 做不做。`rejected` / `waived` 必须给 reason。 */
	acceptance?: Exclude<PlanStepAcceptanceState, 'pending'>;
	/** 判断的理由（rejected / waived 必填；accepted 建议写）。 */
	reason?: string;
	/** 谁下的判断；默认 main。 */
	acceptanceBy?: 'main' | 'user';
	/** 判断的依据（commit / 命令 / PR）；只能跟着判断一起写。 */
	evidence?: string[];
	/** 步的说明（结构字段，不是判断）：可以单独改。 */
	note?: string;
	/** 判据列表（结构字段）。 */
	criteria?: string[];
	verify?: string;
	/**
	 * 加一步（工具入口）：**必须带 `reason`**（写一条 `structure` 判断）。
	 * 加到「各步都 done/skipped」的计划 = 重新打开范围：派生值会从 done 回到 active。
	 * 校验：kind 合法、id 不与已有步（含已移除步）冲突、`dependsOn` 只能指向已存在的步、title 非空，
	 * 违规一律 `E_PLAN_STRUCTURE`。
	 */
	addStep?: PlanStepInput;
	/**
	 * 软删一步：**必须带 `reason`**；步上写 `removed`，判断一条不少。
	 * 有活任务（非终态）→ `E_PLAN_STEP_BUSY`；已 `done`（派生值）→ `E_PLAN_STEP_DONE`。
	 */
	dropStep?: string;
	/**
	 * 乐观锁：**必传**（K19）——与盘上 rev 对比，不符报 `E_PLAN_STALE`，缺了报 `E_PLAN_REV_REQUIRED`。
	 * 「不带就跳过校验」等于给并发写开后门：4 个并行 update 各读同一份快照，最后落盘的赢、其余静默丢。
	 */
	rev: number;
}

export interface ClosePlanInput {
	outcome: PlanOutcome;
	reason: string;
	evidence?: unknown;
	/** 谁在关；默认 main。worker 只能关自己的子计划。 */
	by?: PlanClosedBy;
	/** 谁在调：`by=worker` / `by=main` 时用它判「是不是自己的计划」。 */
	actorSessionId?: string | null;
	/** 乐观锁：**必传**，与 `update` 同一把锁。 */
	rev: number;
	now?: number;
	/** 只报账不动手：列出会删 / 会跳过什么，不删任何东西、也不关计划。 */
	dryRun?: boolean;
	/** 资源还在但决定不清：必须写 reason（落进 close 判断）。 */
	resourcesWaived?: { reason?: string } | null;
	/** 测试缝：替换资源账 / 删除动作（生产不传）。 */
	resourceDeps?: any;
}

export interface ListPlansOptions {
	parentSessionId?: string;
	limit?: number;
	/** 跳过前多少个计划：缺省 0；负值 / 非数字按 0 读，不抛。 */
	offset?: number;
}

/* ------------------------------------------------------------------ 布局 */

function planDir(id: string): string {
	return join(PLANS_DIR, id);
}

function structurePath(id: string): string {
	return join(planDir(id), 'plan.json');
}

function judgmentsPath(id: string): string {
	return join(planDir(id), 'judgments.jsonl');
}

/** 内存索引：一份计划 = 结构 + 判断（判断在盘上是逐行 JSON）。 */
interface StoredPlan {
	structure: PlanStructure;
	judgments: PlanJudgment[];
	/** 每条判断在 `judgments.jsonl` 里的行号（与 `judgments` 同序）：`why` 靠它指回具体行。 */
	lines: number[];
}

let index: Map<string, StoredPlan> | null = null;
let loading: Promise<void> | null = null;
let writeQueue: Promise<void> = Promise.resolve();
const warned = new Set<string>();

function warnOnce(key: string, error: unknown): void {
	if (warned.has(key)) return;
	warned.add(key);
	process.stderr.write(`[hub] ${key}：${error instanceof Error ? error.message : String(error)}\n`);
}

/* ------------------------------------------------------------------ 加载 / 索引 */

/** 扫目录重建索引。旧格式（平铺的 `<id>.json`）只吵一次，提示跑迁移，不猜着读。 */
export async function loadPlans(): Promise<void> {
	const next = new Map<string, StoredPlan>();
	let entries: string[] = [];
	try {
		entries = await readdir(PLANS_DIR);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== 'ENOENT') warnOnce('读取计划目录失败', error);
	}
	for (const name of entries) {
		if (name.endsWith('.json')) {
			// 旧布局：`plans/<id>.json`。新代码不读它——迁移脚本会搬进 `plans/<id>/plan.json`。
			if (isPlanId(name.slice(0, -'.json'.length))) {
				warnOnce(
					`计划文件是旧格式：${name}`,
					'新布局是 plans/<planId>/{plan.json,judgments.jsonl}；先跑 node scripts/migrate-hub-plans.mjs，本文件未加载',
				);
			}
			continue;
		}
		if (!isPlanId(name)) continue;
		const id = name;
		try {
			const structure = normalizeStructure(JSON.parse(await readFile(structurePath(id), 'utf8')), id);
			if (!structure) {
				warnOnce(
					`计划结构读不懂：${id}`,
					'只认新格式（结构里不许有 status / acceptance / close / structureLog）；跑脚本迁移',
				);
				continue;
			}
			let judgments: PlanJudgment[] = [];
			let lines: number[] = [];
			try {
				const parsed = parseJudgments(await readFile(judgmentsPath(id), 'utf8'));
				if (parsed === undefined) {
					warnOnce(`计划 ${id} 的判断日志读不懂`, '有坏行 / 不认识的记录：先修盘上这一行，不要猜');
					continue;
				}
				judgments = parsed.judgments;
				lines = parsed.lines;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				// 没有 judgments.jsonl = 还没人下过判断（新建计划的常态）。
				if (code !== 'ENOENT') {
					warnOnce(`计划判断日志读不出来：${id}`, error);
					continue;
				}
			}
			next.set(id, { structure, judgments, lines });
		} catch (error) {
			warnOnce(`计划读不出来：${id}`, error);
		}
	}
	index = next;
}

export async function ensurePlansLoaded(): Promise<void> {
	if (index) return;
	loading ??= loadPlans();
	await loading;
}

/** 迁移 / 测试改完盘上的形状后重载索引。 */
export async function reloadPlans(): Promise<void> {
	index = null;
	loading = null;
	await ensurePlansLoaded();
}

/** 沿 `parentPlanId` 链解析顶层计划 id——**同步、只读内存索引**（效率统计记账用）。 */
export function rootPlanIdFor(planId: string): string | null {
	if (!isPlanId(planId) || !index) return null;
	let current = planId;
	const visited = new Set<string>([planId]);
	for (let hops = 0; hops < maxRootHops(); hops += 1) {
		const plan = index.get(current);
		// 起点就不认识 → null；父链中间那段不认识 → 按记录到的那个父 id 归（比退回自己更接近真相）。
		if (!plan) return current === planId ? null : current;
		const parentId = plan.structure.parentPlanId;
		if (!parentId) return current;
		if (visited.has(parentId)) return current;
		visited.add(parentId);
		current = parentId;
	}
	return current;
}

/** 父链解析的深度硬上限：跟 `defaultMaxDepth()` 同量级，只兜脏数据，不是业务限制。 */
function maxRootHops(): number {
	return Math.max(8, defaultMaxDepth() * 4);
}

/** 计划树的硬上限；env 每次调用现读（测试要能改）。导出给取消级联用同一个口径。 */
export function defaultMaxDepth(): number {
	return positiveInt(process.env.PI_HUB_PLAN_MAX_DEPTH, 2);
}

function storedOrThrow(id: string): StoredPlan {
	const stored = index?.get(id);
	if (!stored) throw hubError('E_PLAN_NOT_FOUND', `计划不存在：${id}`);
	return stored;
}

function hasCloseJudgment(judgments: readonly PlanJudgment[]): boolean {
	return judgments.some((judgment) => judgment.kind === 'close');
}

/* ------------------------------------------------------------------ 写（原子 + rev） */

function enqueueWrite(work: () => Promise<void>): Promise<void> {
	const next = writeQueue.then(work, work);
	writeQueue = next.catch(() => undefined);
	return next;
}

/** 追加判断时调用方给的形状：rev 由 store 统一盖（它就是「这次写入的版本号」）。 */
export type NewJudgment =
	| Omit<AcceptanceJudgment, 'rev'>
	| Omit<StructureJudgment, 'rev'>
	| Omit<CloseJudgment, 'rev'>
	| Omit<CleanupJudgment, 'rev'>;


/**
 * 落盘：**先追加判断，再原子换结构**。`expectedRev` 是调用方声明的基版本。
 *
 * 乐观锁的校验在 update / close 入口做一次，但「读快照 → 改 → 落盘」之间还有 await，
 * 同一份 rev 可能被别的调用先写掉。所以真正不可绕过的校验必须在**串行化的写队列里**再做一次：
 * 进队列时内存索引的 rev 已经变了 → 抛 `E_PLAN_STALE`（不是静默覆盖）。
 *
 * 顺序说明：判断是账本（append-only、丢了不可重建），所以先落判断；结构写失败最多留下一条
 * 「rev 比盘上多一」的判断记录（审计上看得出，不影响读），反过来则会把判断静默丢掉。
 */
async function commit(
	structure: PlanStructure,
	append: readonly NewJudgment[],
	expectedRev?: number,
): Promise<PlanStructure> {
	const rev = structure.rev + 1;
	const appended = append.map((entry) => ({ ...entry, rev }) as PlanJudgment);
	const next: PlanStructure = { ...structure, rev, updatedAt: Date.now() };
	const before = index?.get(structure.id);
	const nextLines = [
		...(before?.lines ?? []),
		...appended.map((_, i) => (before?.lines.at(-1) ?? 0) + i + 1),
	];
	await enqueueWrite(async () => {
		if (expectedRev !== undefined) {
			const live = index?.get(structure.id);
			if (live && Math.trunc(Number(live.structure.rev)) !== Math.trunc(expectedRev)) {
				throw hubError(
					'E_PLAN_STALE',
					`计划 ${structure.id} 已被其他写入改过（你给的 rev=${Math.trunc(expectedRev)}，磁盘 rev=${live.structure.rev}）；` +
						'这次写入没落盘，先 hub_plan read 拿最新 rev 再改',
				);
			}
		}
		await mkdir(planDir(structure.id), { recursive: true });
		if (appended.length) {
			// **原子追加**：一行一条、只 open('a') + write + fsync，不「读整份→改→写回」
			// （后者正是 K19 丢更新的根源；历史文件永远只追加）。
			const handle = await open(judgmentsPath(structure.id), 'a');
			try {
				await handle.write(`${appended.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
				await handle.sync();
			} finally {
				await handle.close();
			}
		}
		// 结构是**文档**（会被编辑），所以整份写 + 原子换；同样 fsync 之后再 rename。
		const file = structurePath(structure.id);
		const tmp = `${file}.${process.pid}.tmp`;
		const handle = await open(tmp, 'w');
		try {
			await handle.write(serializeStructure(next));
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(tmp, file);
	});
	index?.set(structure.id, {
		structure: next,
		judgments: [...(index.get(structure.id)?.judgments ?? []), ...appended],
		lines: nextLines,
	});
	return next;
}

function assertRev(plan: PlanStructure, rev: number | undefined | null): number {
	if (rev === undefined || rev === null) {
		throw hubError(
			'E_PLAN_REV_REQUIRED',
			`改计划必须带 rev（乐观锁）：计划 ${plan.id} 当前 rev=${plan.rev}；` +
				`先 hub_plan read plan=${plan.id} 拿最新 rev 再改（不带 rev 视为「不知道自己在改哪一版」，会静默覆盖别人的写入）`,
		);
	}
	if (!Number.isFinite(Number(rev))) {
		throw hubError('E_PLAN_STALE', `rev 必须是数字；计划 ${plan.id} 当前 rev=${plan.rev}`);
	}
	const expected = Math.trunc(Number(rev));
	if (expected !== plan.rev) {
		throw hubError(
			'E_PLAN_STALE',
			`计划 ${plan.id} 已被其他写入改过（磁盘 rev=${plan.rev}，你给的 rev=${expected}）；先 hub_plan read 拿最新 rev 再改`,
		);
	}
	return expected;
}

/* ------------------------------------------------------------------ 建计划 */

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
	const createdBy: PlanCreatedBy | null = input.createdBy
		? normalizeCreatedBy(input.createdBy)
		: { sessionId: parentSessionId, taskId: null, agent: null };
	// 所有权：班次在开计划时 `createdBy.taskId` 有值（主脑 / 人没有），它只能在自己**正在执行的步骤**下开子计划。
	// 先把授权判掉再看目标：否则「拿别的计划去建」会先撞深度 / 扇出，报文指错方向。
	if (createdBy?.taskId) {
		const ownTask = await getTask(createdBy.taskId);
		const ownPlanId = ownTask?.planId ?? null;
		const ownStepId = ownTask?.stepId ?? null;
		if (!ownPlanId || !ownStepId) {
			throw hubError(
				'E_PLAN_FORBIDDEN',
				`任务 ${createdBy.taskId} 没有计划归属（plan=${ownPlanId ?? '空'} step=${ownStepId ?? '空'}）：` +
					'子计划必须挂在你正在执行的步骤下',
			);
		}
		if (parentPlanId !== ownPlanId || parentStepId !== ownStepId) {
			throw hubError(
				'E_PLAN_FORBIDDEN',
				`你只能在自己所在的步骤下开子计划（plan=${ownPlanId} step=${ownStepId}），` +
					`收到的是 plan=${parentPlanId ?? '（空）'} step=${parentStepId ?? '（空）'}`,
			);
		}
	}
	const parent = parentPlanId ? index!.get(parentPlanId) : undefined;
	if (parentPlanId && !parent) throw hubError('E_PLAN_PARENT', `父计划不存在：${parentPlanId}`);
	// 关闭后一律只读：不许再挂子计划（计划不是可生长的树，要接着干请新开计划）。
	if (parent && hasCloseJudgment(parent.judgments)) {
		throw hubError(
			'E_PLAN_CLOSED',
			`父计划 ${parent.structure.id} 已关闭：不能再挂子计划；要接着干请新开计划并 supersedes 指过去`,
		);
	}
	// supersedesPlanId 只是历史链接：目标必须存在且已关闭，建新计划接替它。
	const supersedesPlanId = input.supersedesPlanId ? String(input.supersedesPlanId).trim() : null;
	if (supersedesPlanId) {
		if (!isPlanId(supersedesPlanId)) throw hubError('E_PLAN_SUPERSEDES', `supersedes 的目标 id 不合法：${supersedesPlanId}`);
		const target = index!.get(supersedesPlanId);
		if (!target) throw hubError('E_PLAN_SUPERSEDES', `supersedes 的目标计划不存在：${supersedesPlanId}`);
		if (!hasCloseJudgment(target.judgments)) {
			throw hubError(
				'E_PLAN_SUPERSEDES',
				`supersedes 的目标计划 ${supersedesPlanId} 还没关闭；旧计划没关就不算「接着干」，先 hub_plan close 它`,
			);
		}
	}
	if (parent && parentStepId && !parent.structure.steps.some((step) => step.id === parentStepId)) {
		throw hubError('E_PLAN_PARENT', `父计划 ${parent.structure.id} 没有步骤：${parentStepId}`);
	}
	// 深度上限只从 env 读（`PlanContext` 里没有 maxDepth 这个字段，别再拿它当第二份配置）。
	const maxDepth = defaultMaxDepth();
	const depth = parent ? (parent.structure.context?.depth ?? 0) + 1 : 0;
	if (depth > maxDepth) {
		throw hubError('E_PLAN_DEPTH', `计划树太深（${depth} > ${maxDepth}）；子计划不该无限套娃`);
	}
	const maxFanout = parent?.structure.context?.maxFanout ?? defaultMaxFanout();
	if (parent) {
		const children = [...index!.values()].filter((plan) => plan.structure.parentPlanId === parent.structure.id).length;
		if (children >= maxFanout) {
			throw hubError('E_PLAN_FANOUT', `父计划 ${parent.structure.id} 的子计划已达上限（${maxFanout}）`);
		}
	}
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
				: parent?.structure.context?.isolation ?? (input.delivery === 'git' ? 'worktree' : 'shared'),
		allowedAgents: given?.allowedAgents ?? [],
		depth,
		maxFanout,
		credentialScopes: given?.credentialScopes ?? [],
	};
	const structure: PlanStructure = {
		v: 1,
		id,
		parentSessionId,
		goal: clip(goal, 4000),
		delivery: input.delivery,
		parentPlanId,
		parentStepId,
		supersedesPlanId,
		createdAt: now,
		updatedAt: now,
		createdBy,
		context,
		template: input.template ? clip(input.template, 80) : input.delivery,
		rootPlanId: parent ? parent.structure.rootPlanId : id,
		// commit 会 +1：新建的计划落到盘上是 rev 1。
		rev: 0,
		nudgeAt: null,
		steps: buildSteps(input.delivery, input.steps),
	};
	// 先占位（并发 createPlan 会在 commit 里看到 id 已存在）。
	index!.set(id, { structure, judgments: [], lines: [] });
	let saved: PlanStructure;
	try {
		saved = await commit(structure, []);
	} catch (error) {
		index!.delete(id);
		throw error;
	}
	// 子计划建好后给父计划的主脑留一条汇总：**不是决策卡**，不阻塞、不需要回应。
	if (parent) await announceChildPlan(saved, parent.structure);
	return foldStored({ structure: saved, judgments: [], lines: [] }, await planTasks());
}

/**
 * 子计划建好后，给**父计划的主脑会话**发一条收件箱汇总（`kind: 'system'`）。
 *
 * 不建决策卡：建子计划是「告诉你名下多了一棵树」，不是「等用户拍板」。
 * 发不出去只记日志——计划已经落盘，收件箱坏了不能把创建变成失败。
 */
async function announceChildPlan(plan: PlanStructure, parent: PlanStructure): Promise<void> {
	const siblings = [...index!.values()].filter(
		(item) => item.structure.parentPlanId === parent.id && item.structure.id !== plan.id,
	).length;
	const goal = clip(plan.goal.replace(/\s+/g, ' ').trim(), 120);
	const who = plan.createdBy?.agent || plan.createdBy?.sessionId || '未知';
	try {
		await appendInbox(parent.parentSessionId, {
			v: 2,
			id: `msg-plan-child-${plan.id}`,
			kind: 'system',
			seq: 0,
			at: plan.createdAt,
			text:
				`子计划 ${plan.id} 由 ${who} 在 ${plan.parentStepId ?? '（未标步骤）'} 下创建：${goal}` +
				` · ${plan.steps.length} 步 · 父计划还有 ${siblings} 个子计划（${parent.id}）`,
			...(plan.createdBy?.agent ? { agent: plan.createdBy.agent } : {}),
		});
	} catch (error) {
		process.stderr.write(
			`[hub] 子计划 ${plan.id} 的收件箱汇总没发出去：${error instanceof Error ? error.message : String(error)}\n`,
		);
	}
}

/* ------------------------------------------------------------------ 读 */

/** 读一遍任务表（计划 fold 的第三份输入）。任务少的时候就是一次内存索引读。 */
async function planTasks(): Promise<readonly Task[]> {
	return listTasks({ limit: 1000 }).catch(() => [] as Task[]);
}

/** commit 之后的索引快照（行号也已经记好，`why` 立刻能指回刚写的行）。 */
function storedAfter(structure: PlanStructure): StoredPlan {
	return index!.get(structure.id) ?? { structure, judgments: [], lines: [] };
}

function foldStored(stored: StoredPlan, tasks: readonly Task[]): HubPlan {
	return foldPlan({
		structure: stored.structure,
		judgments: stored.judgments,
		tasks,
		// 行号是「历史是唯一真相」的定位器：`why` 必须能指回 judgments.jsonl 的具体行。
		judgmentLines: stored.lines,
	});
}

/** 一个计划（含派生状态）。需要任务事实，所以是 async。 */
export async function getPlan(id: string): Promise<HubPlan | undefined> {
	if (!isPlanId(id)) return undefined;
	await ensurePlansLoaded();
	const stored = index!.get(id);
	if (!stored) return undefined;
	return foldStored(stored, await planTasks());
}

/** 结构 + 判断（写路径 / 迁移 / 测试用；不 fold）。 */
export async function getPlanStructure(
	id: string,
): Promise<{ structure: PlanStructure; judgments: PlanJudgment[] } | undefined> {
	if (!isPlanId(id)) return undefined;
	await ensurePlansLoaded();
	const stored = index!.get(id);
	return stored ? { structure: stored.structure, judgments: [...stored.judgments] } : undefined;
}

/**
 * 新的在前；计划多的时候 Hub 只取最近 20 个（`HUB_PAGE_DEFAULT.plans`），翻页走 `offset`。
 * 分页在存储层做（排序后直接 slice），不把全量交给调用方再切。
 */
export async function listPlans(options: ListPlansOptions = {}): Promise<HubPlan[]> {
	await ensurePlansLoaded();
	const limit = pageLimit(options.limit, HUB_PAGE_DEFAULT.plans);
	const offset = pageOffset(options.offset);
	const picked = [...index!.values()]
		.filter((plan) => !options.parentSessionId || plan.structure.parentSessionId === options.parentSessionId)
		.sort(
			(a, b) =>
				b.structure.updatedAt - a.structure.updatedAt ||
				b.structure.createdAt - a.structure.createdAt ||
				b.structure.id.localeCompare(a.structure.id),
		)
		.slice(offset, offset + limit);
	if (!picked.length) return [];
	const tasks = await planTasks();
	return picked.map((stored) => foldStored(stored, tasks));
}

/** `listPlans` 的别名：读侧现在只有一种形状（fold 的输出），保留旧名字给调用方。 */
export const listPlanViews = listPlans;

/** 全体计数（与 `listPlans` 同过滤口径，但**不截断**）：`/api/hub` 的「一共多少」用它。 */
export async function countPlans(options: Omit<ListPlansOptions, 'limit' | 'offset'> = {}): Promise<number> {
	await ensurePlansLoaded();
	let count = 0;
	for (const plan of index!.values()) {
		if (options.parentSessionId && plan.structure.parentSessionId !== options.parentSessionId) continue;
		count += 1;
	}
	return count;
}

/** 每步的进度投影（`hub_plan read` 把 done / 跑 / 待验收计数摆出来）。fold 已经算过，这里只是索引成表。 */
export async function planStepProgress(plan: HubPlan): Promise<Map<string, StepProgress>> {
	const out = new Map<string, StepProgress>();
	for (const step of plan.steps) out.set(step.id, step.progress);
	return out;
}

/** 计划绑定的任务事实（读路径共用）：任务表 + 状态表。 */
export interface PlanTaskFacts {
	tasks: Map<string, Task>;
	statuses: Map<string, string>;
}

/** 把计划名下的任务读成一张表（`hub_plan read` 的卡点提示 / 对账用）。 */
export async function planTaskFacts(plan: HubPlan): Promise<PlanTaskFacts> {
	const tasks = new Map<string, Task>();
	const statuses = new Map<string, string>();
	for (const step of plan.steps) {
		for (const id of step.taskIds) {
			const task = await getTask(id).catch(() => undefined);
			if (!task) continue;
			tasks.set(task.id, task);
			statuses.set(task.id, task.status);
		}
	}
	return { tasks, statuses };
}

/** 「全完成但没关」：只给提示用（不自动关）。 */
export function planIsClosable(plan: HubPlan): boolean {
	return !plan.close && planNeedsClose(plan.steps.map((step) => step.status));
}

/** 验收工具用的入口（`hub_accept`）：只追加目标 step 的判断，不碰别的字段。 */
export async function setStepAcceptance(
	planId: string,
	stepId: string,
	input: { state: 'accepted' | 'rejected'; by?: 'main' | 'user'; reason?: string; evidence?: string[]; now?: number },
): Promise<HubPlan> {
	await ensurePlansLoaded();
	const stored = storedOrThrow(planId);
	if (hasCloseJudgment(stored.judgments)) {
		// 不只说「只读」：主脑得知道接着干该走哪条路。
		throw hubError(
			'E_PLAN_CLOSED',
			`计划 ${planId} 已关闭；关闭后一律只读（判断不能再追加）：要接着干请新开计划并用 supersedesPlanId 指过来；` +
				`要回看当时的结论用 hub_plan read plan=${planId}（close 判断 + cleanup 账都还在）`,
		);
	}
	const step = stored.structure.steps.find((item) => item.id === stepId);
	if (!step) throw hubError('E_PLAN_STEP_NOT_FOUND', `计划 ${planId} 没有步骤：${stepId}`);
	const now = input.now ?? Date.now();
	const judgment = buildAcceptance(input.state, step, { reason: input.reason, acceptanceBy: input.by, evidence: input.evidence }, now);
	const structure = await commit(stored.structure, [judgment]);
	return foldStored(storedAfter(structure), await planTasks());
}

/**
 * 主脑显式更新。步骤状态 / 计划状态**不能手写**：它们由判断 + 任务事实算出来。
 *
 * 关闭后一律只读（E_PLAN_CLOSED）：终态是历史，改历史等于让两个人对同一段过去各说一套。
 */
export async function updatePlan(id: string, input: UpdatePlanInput): Promise<HubPlan> {
	await ensurePlansLoaded();
	const stored = storedOrThrow(id);
	if (hasCloseJudgment(stored.judgments)) {
		throw hubError('E_PLAN_CLOSED', `计划 ${id} 已关闭；关闭后一律只读（含 note / acceptance / verify）。要接着干请新开计划`);
	}
	// 状态是派生的：手写会变成两个真相，一开始就不接受。
	if (input.status !== undefined || input.planStatus !== undefined) {
		throw hubError(
			'E_PLAN_DERIVED',
			'状态不可手写：步骤状态由判断（acceptance）+ 任务事实决定，计划状态由每步生效值 / close 决定。' +
				'要表达「这一步过没过」用 acceptance=accepted|rejected|waived（配 reason / evidence）。',
		);
	}
	if (input.override !== undefined) {
		throw hubError(
			'E_PLAN_OVERRIDE',
			'override 已停用：新模型没有「记录值」可盖，判断请用 acceptance=accepted|rejected|waived。',
		);
	}
	if (input.taskId !== undefined) {
		throw hubError(
			'E_PLAN_TASK',
			'计划不再绑定任务：任务归属只由 hub_spawn 写在任务侧（task.planId / task.stepId）；' +
				'要绑任务请 hub_spawn plan=… step=…。',
		);
	}
	// rev 必传（K19）：返回声明的基版本，落盘前在写队列里再核一次。
	const expectedRev = assertRev(stored.structure, input.rev);
	const now = Date.now();
	const judgments: NewJudgment[] = [];
	let steps = stored.structure.steps.map((step) => ({ ...step, dependsOn: [...step.dependsOn], criteria: [...step.criteria] }));
	const view = foldStored(stored, await planTasks());
	const stepView = (stepId: string) => view.steps.find((item) => item.id === stepId);

	// 结构变更：`addStep` / `dropStep` 走同一个写入口（rev 锁 / 已关闭都在上面判过了）。
	// reason 必填：加步到「全 done 未关闭」的计划 = 重新打开范围；软删也要说清为什么。
	if (input.addStep !== undefined || input.dropStep !== undefined) {
		const reason = clip(String(input.reason ?? ''), 500);
		if (!reason.trim()) {
			throw hubError(
				'E_PLAN_STRUCTURE',
				`改计划结构必须写 reason（${input.addStep !== undefined ? 'addStep' : 'dropStep'}）：` +
					'加 / 删步骤都会记一条 structure 判断，说不清为什么就不许改',
			);
		}
		const by: 'main' | 'user' = input.acceptanceBy === 'user' ? 'user' : 'main';
		if (input.addStep !== undefined) {
			// 新 id 不得与已有步（含已移除步）冲突；dependsOn 只能指向已存在的步。违规 → E_PLAN_STRUCTURE。
			const added = buildAddedStep(stored.structure.delivery, input.addStep, steps.map((step) => step.id));
			steps = [...steps, added];
			judgments.push({ kind: 'structure', op: 'add', step: added.id, reason, at: now, by });
		}
		if (input.dropStep !== undefined) {
			const stepId = String(input.dropStep).trim();
			const target = steps.find((item) => item.id === stepId);
			if (!target) throw hubError('E_PLAN_STEP_NOT_FOUND', `计划 ${id} 没有步骤：${stepId}`);
			if (target.removed) {
				throw hubError('E_PLAN_STRUCTURE', `步骤 ${stepId} 已移除（${target.removed.reason}）；不能重复移除`);
			}
			// 做完的步不能删：删了就等于改写历史（判断日志还在，但「这一步存在过」被抹掉）。
			if (stepView(stepId)?.status === 'done') {
				throw hubError(
					'E_PLAN_STEP_DONE',
					`步骤 ${stepId} 已经 done（派生值）：做完的步不能删；要表达「后面不做了」请用 acceptance=waived`,
				);
			}
			// 活任务还在路上：删了就等于把它从计划里丢掉（任务本身还在跑）。
			const live: Task[] = [];
			for (const taskId of stepView(stepId)?.taskIds ?? []) {
				const task = await getTask(taskId).catch(() => undefined);
				if (task && !isTerminal(task)) live.push(task);
			}
			if (live.length) {
				throw hubError(
					'E_PLAN_STEP_BUSY',
					`步骤 ${stepId} 还有没收口的任务：${live.map((task) => `${task.id}(${task.status})`).join('、')}；` +
						'先等它收口（hub_accept / hub_cancel）再 dropStep',
				);
			}
			// 软删：只写 removed，判断 / 历史全部保留（关不掉账本）。
			steps = steps.map((step) => (step.id === stepId ? { ...step, removed: { at: now, reason } } : step));
			judgments.push({ kind: 'structure', op: 'drop', step: stepId, reason, at: now, by });
		}
	}

	if (input.step) {
		const step = steps.find((item) => item.id === input.step);
		if (!step) throw hubError('E_PLAN_STEP_NOT_FOUND', `计划 ${id} 没有步骤：${input.step}`);
		const patch: Partial<PlanStepStructure> = {};
		if (input.note !== undefined) patch.note = clip(String(input.note), 1000);
		if (input.criteria !== undefined) patch.criteria = stringList(input.criteria, 10, 200);
		if (input.verify !== undefined) patch.verify = clip(String(input.verify), 500);
		if (input.acceptance !== undefined) {
			const state = input.acceptance;
			if (state !== 'accepted' && state !== 'rejected' && state !== 'waived') {
				throw hubError(
					'E_PLAN_ACCEPTANCE',
					`acceptance 只能是 accepted / rejected / waived：收到 ${String(input.acceptance)}`,
				);
			}
			judgments.push(
				buildAcceptance(
					state,
					{ ...step, note: patch.note ?? step.note },
					{ reason: input.reason, acceptanceBy: input.acceptanceBy, evidence: input.evidence, note: patch.note },
					now,
				),
			);
		} else if (input.evidence !== undefined) {
			throw hubError(
				'E_PLAN_EVIDENCE',
				'evidence 是「这条判断的依据」，只能跟判断一起写：' +
					`hub_plan update plan=${id} step=${step.id} acceptance=accepted reason=… evidence=[…]`,
			);
		}
		if (Object.keys(patch).length) {
			steps = steps.map((item) => (item.id === step.id ? { ...item, ...patch } : item));
		}
	} else if (
		input.note !== undefined ||
		input.criteria !== undefined ||
		input.acceptance !== undefined ||
		input.evidence !== undefined ||
		input.verify !== undefined
	) {
		throw hubError('E_PLAN_STEP', '更新步骤字段时必须给 step');
	}

	const structure = await commit({ ...stored.structure, steps }, judgments, expectedRev);
	return foldStored(storedAfter(structure), await planTasks());
}

/* ------------------------------------------------------------------ 关计划 */

/**
 * 关计划（P1.5）：显式动作，不自动发生。
 *
 * 不满足就拒绝，而不是「顺手帮你关」：
 *  - 已经关了 → `E_PLAN_CLOSED`（关了就是历史）；
 *  - 子计划还有没终态的 → `E_PLAN_OPEN_CHILDREN`；
 *  - worker 关父（顶层）计划 / 关别人的子计划 → `E_PLAN_FORBIDDEN`。
 *
 * 关的那一刻**只落两条判断**：`close`（outcome / reason / evidence / 豁免）与 `cleanup`（做了哪些清理）。
 * 不落进度快照：进度随时可从（结构 + 判断 + 任务事实）重算，存一份就是又造一个「记录值」。
 *
 * close **承担清理**：先派生该计划名下的资源账（`plan-resources.ts`），
 *  - 资源已空（或豁免）→ cleanup 步按事实记一条 `waived`（by: system）；
 *  - 非空 → 能删的删掉（worktree / 已并入的本地 + 远端分支 / 会话归档），删不掉的仍然拒绝关闭
 *    （`E_PLAN_RESOURCES`，逐条列树 / 分支与原因）；
 *  - 清什么落 `cleanup` 判断；`dryRun` 只报账不动手。
 */
export async function closePlan(id: string, input: ClosePlanInput): Promise<HubPlan> {
	await ensurePlansLoaded();
	const stored = storedOrThrow(id);
	if (hasCloseJudgment(stored.judgments)) {
		throw hubError('E_PLAN_CLOSED', `计划 ${id} 已经关闭；关闭后只读，要接着干请新开计划并 supersedes 指过去`);
	}
	const expectedRev = assertRev(stored.structure, input.rev);
	if (!isPlanOutcome(input.outcome)) {
		throw hubError('E_PLAN_CLOSE', `关闭计划要给 outcome（done / blocked / cancelled）：收到 ${String(input.outcome)}`);
	}
	const reason = clip(String(input.reason ?? ''), 1000);
	if (!reason.trim()) {
		throw hubError('E_PLAN_CLOSE', '关闭计划要写 reason（为什么算 done/blocked/cancelled，靠什么判断的）');
	}
	const by: PlanClosedBy = input.by === 'user' ? 'user' : input.by === 'worker' ? 'worker' : 'main';
	const actor = String(input.actorSessionId ?? '').trim();
	if (by === 'worker') {
		// worker 只能关自己的子计划：父（顶层）计划没有别人替它收口的余地。
		if (!stored.structure.parentPlanId) {
			throw hubError('E_PLAN_FORBIDDEN', `worker 只能关自己的子计划：${id} 是顶层计划，关它由它的主脑或人来做`);
		}
		if (!actor || stored.structure.parentSessionId !== actor) {
			throw hubError('E_PLAN_FORBIDDEN', `worker 只能关自己的子计划：${id} 属于会话 ${stored.structure.parentSessionId}`);
		}
	} else if (by === 'main' && actor && stored.structure.parentSessionId !== actor) {
		throw hubError('E_PLAN_FORBIDDEN', `只能关自己主脑会话的计划：${id} 属于 ${stored.structure.parentSessionId}`);
	}
	const now = input.now ?? Date.now();
	// 资源不清的豁免：跟步骤 waived 同一条规矩 —— 决定不做必须说为什么。
	const waiverInput = input.resourcesWaived ?? null;
	const waivedReason = waiverInput ? clip(String(waiverInput.reason ?? ''), 500) : '';
	if (waiverInput && !waivedReason.trim()) {
		throw hubError(
			'E_PLAN_WAIVED_REASON',
			'resourcesWaived 必须写 reason：决定不清资源要说为什么（跟步骤 waived 同一条规矩），例如 "树留给下一个计划接着用"',
		);
	}
	const tasks = await planTasks();
	const current = foldStored(stored, tasks);
	// 资源账（P4）：close 承担清理。先派生 —— cleanup 步的「跳过」是**事实**（资源已空），
	// 不需要人再下一条判断；资源非空且没豁免才走 ④。
	const allTasks = await listTasks({ limit: 100_000 });
	const ledger = await loadPlanResourceLedger({ planId: id, plan: current, tasks: allTasks, deps: input.resourceDeps });
	const judgments: NewJudgment[] = [];
	const settledForClose = ledger.blocking.length === 0 || Boolean(waivedReason);
	/** cleanup 步按事实记一条 waived：生效状态变 skipped，不需要人再下判断。 */
	const skipCleanupSteps = (text: string) => {
		for (const step of stored.structure.steps) {
			if (step.kind !== 'cleanup') continue;
			// 已移除的步不参与 close：不补判断（补判断等于给已移除的步续命）。
			if (step.removed) continue;
			if (effectiveAcceptance(stored.judgments, step.id).state !== 'pending') continue;
			judgments.push({ kind: 'acceptance', step: step.id, value: 'waived', by: 'system', reason: text, at: now });
		}
	};
	if (settledForClose) {
		skipCleanupSteps(
			waivedReason
				? `资源账不挡 close（${waivedReason}）：cleanup 步按事实跳过`
				: '资源账已空：cleanup 步按事实跳过（系统按事实记录，不需要人下判断）',
		);
	}
	// `dryRun`：只报账。删什么 / 跳过什么 / 为什么跳过都摆出来，但不删、不关。
	if (input.dryRun) throw hubError('E_PLAN_CLOSE_DRYRUN', resourceDryRunText(ledger));
	// ① 关计划 = 每个 step 都有**终态判断**（accepted / rejected / waived）：计划级 pending 等于「没人说它过没过」。
	// cleanup 步**不参与**这条：它的完成条件就是资源账（④）；已移除的步也不参与。
	const drafted: PlanJudgment[] = [
		...stored.judgments,
		...judgments.map((entry) => ({ ...entry, rev: stored.structure.rev + 1 }) as PlanJudgment),
	];
	const pending = stored.structure.steps.filter(
		(step) => !step.removed && step.kind !== 'cleanup' && effectiveAcceptance(drafted, step.id).state === 'pending',
	);
	if (pending.length) {
		throw hubError(
			'E_PLAN_ACCEPTANCE',
			`还有步骤没下判断（acceptance=pending）：${pending.map((step) => step.id).join('、')}；` +
				`逐个 hub_plan update step=<id> acceptance=accepted|rejected|waived（rejected / waived 要写 reason）再关计划 ${id}`,
		);
	}
	// ② 事实层还开着就不能关：稿子还在路上，收口等于把它丢了。
	// 「开着」= 没落地且不是已经停死的那种（问 fold 的 `outcome` / `debt`，不列状态字面量）：
	// 在跑 / 交棒中 / 等验收 / 收尾中 / 被打断（还要续跑）都算。
	const openTasks = [...current.steps.flatMap((step) => step.taskIds)].flatMap((taskId) => {
		const task = allTasks.find((item) => item.id === taskId);
		if (!task) return [];
		if (isTerminal(task)) return [];
		return owes(task, 'execute', 'answer', 'accept', 'merge', 'cleanup', 'resume')
			? [`${task.id}(${task.status})`]
			: [];
	});
	if (openTasks.length) {
		throw hubError(
			'E_PLAN_OPEN_TASKS',
			`还有任务在跑 / 待验收：${openTasks.join('、')}；先等它收口（hub_accept / hub_cancel）再关计划 ${id}`,
		);
	}
	// ③ 子计划还没终态的不能越过。
	const openChildren = [...index!.values()].filter(
		(plan) => plan.structure.parentPlanId === id && !hasCloseJudgment(plan.judgments),
	);
	if (openChildren.length) {
		throw hubError(
			'E_PLAN_OPEN_CHILDREN',
			`子计划还没终态：${openChildren.map((plan) => plan.structure.id).join('、')}；先关子计划（或它们自己关）再关父计划 ${id}`,
		);
	}
	// ④ 资源账 + 清理：免清理就走空账；否则能删的删掉，删不掉 / 判不了的一律拒绝关闭
	// （不能「删不掉就算成功」）。三种 outcome 一视同仁：放弃也要收摊。
	let cleanup: PlanCleanup;
	if (waivedReason) {
		const result = await cleanupPlanResources({
			planId: id,
			plan: current,
			tasks: allTasks,
			ledger,
			waivedReason,
			deps: input.resourceDeps,
		});
		cleanup = result.snapshot;
	} else if (ledger.blocking.length) {
		const result = await cleanupPlanResources({ planId: id, plan: current, tasks: allTasks, ledger, deps: input.resourceDeps });
		cleanup = result.snapshot;
		if (result.remaining.length) {
			const applied = { changed: cleanup.removed, failed: cleanup.blocked };
			// 用 remaining（已叠上「刚才为什么没删掉」）而不是原始账：报文要回答「为什么还在」。
			const report = { ...(result.after ?? ledger), blocking: result.remaining };
			throw hubError('E_PLAN_RESOURCES', resourceErrorText(report, applied));
		}
		// 资源是 close 自己清空的：cleanup 步同样按事实跳过（不是人下的判断）。
		skipCleanupSteps('close 已清空资源账：cleanup 步按事实跳过（系统按事实记录，不需要人下判断）');
	} else {
		cleanup = { baseHead: ledger.baseHead, removed: [], skipped: [], blocked: [] };
	}
	judgments.push({ kind: 'cleanup', ledger: cleanup, by, at: now });
	const evidence = stringList(input.evidence, 20, 300);
	judgments.push({
		kind: 'close',
		outcome: input.outcome,
		reason,
		by,
		at: now,
		...(evidence.length ? { evidence } : {}),
		...(waivedReason ? { resourcesWaived: waivedReason } : {}),
	});
	const structure = await commit(stored.structure, judgments, expectedRev);
	return foldStored(storedAfter(structure), await planTasks());
}

/* ------------------------------------------------------------------ 提示 */

/**
 * 「已完成未关闭」提示：启动时扫一次，在派活者收件箱留一条，**只提一次**
 * （`nudgeAt` 去重，跟任务的 `nudgedAt` 一个写法）。
 *
 * 绝不自动关闭：`outcome` 是判断，服务没有这个判断能力。
 * 返回本轮提醒到的计划 id（测试与启动日志都用它）。
 */
export async function nudgeClosablePlans(now = Date.now()): Promise<string[]> {
	await ensurePlansLoaded();
	const tasks = await planTasks();
	const nudged: string[] = [];
	for (const stored of [...index!.values()]) {
		if (hasCloseJudgment(stored.judgments) || stored.structure.nudgeAt) continue;
		const view = foldStored(stored, tasks);
		if (!planIsClosable(view)) continue;
		await appendInbox(stored.structure.parentSessionId, {
			v: 2,
			id: `msg-plan-closable-${view.id}`,
			kind: 'system',
			seq: 0,
			at: now,
			text:
				`计划 ${view.id} 的步骤已全部完成，但还没关闭（不会自动关）：` +
				`确定完成后 hub_plan close plan=${view.id} outcome=done reason=...；` +
				'关闭后只读，要接着干请新开计划并 supersedesPlanId 指过去。',
		}).catch(() => undefined);
		// 只改 nudgeAt，不动别的：提示不是状态变化。
		await commit({ ...stored.structure, nudgeAt: now }, []);
		nudged.push(view.id);
	}
	return nudged;
}

/** 计划状态（读侧展示用；它就是 fold 的那个值，留个显式入口给调用方）。 */
export function statusOf(plan: HubPlan): PlanStatus {
	return plan.status;
}
