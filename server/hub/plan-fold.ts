/**
 * 计划 fold：结构 + 判断日志 + 任务事实 → 视图。**纯函数，零 IO、零 env**。
 *
 * 存储只有两份（见 `docs/hub-plan-storage.md`）：
 *  - `runtime/hub/plans/<planId>/plan.json` —— 结构（这一步**要干什么**：id/kind/title/owner/
 *    dependsOn/criteria/verify/note/removed + 计划的归属与上下文）；
 *  - `runtime/hub/plans/<planId>/judgments.jsonl` —— 判断（**谁在什么时候说了什么**，只追加）。
 *
 * 这里没有第三种东西：步骤状态、验收结论、计划状态、关闭快照**一律不落盘**，
 * 每次读都从这两份 + 任务事实（`task.planId` / `task.stepId` / `task.status` / `task.history`）现算。
 * 因此系统里不存在「记录值 / 派生值」两套口径——只有一份：fold 的输出。
 *
 * 三层输入的分工（别互相冒充）：
 *  1. 结构：人对这一步的定义（判据、验证命令、依赖、备注）；
 *  2. 判断：人对这一步的结论（accepted / rejected / waived + reason + evidence）；
 *  3. 事实：任务状态机跑出来的东西（status / history）。
 *
 * 判定规则写死在这里，`hub_plan read`、`/api/hub`、tree、对账共用同一套，别在别处再写一份。
 */
import { derivePlanStatus, deriveStepStatus, planNeedsClose, stepTaskIds, taskSideIndex } from './plan-derive.ts';
import type { TaskStatusLookup } from './plan-derive.ts';
import { stepProgress } from './plan-progress.ts';
import type { StepPhase, StepProgress } from './plan-progress.ts';
import type { TaskHistoryEntry } from './task-store.ts';

/* ------------------------------------------------------------------ 枚举与校验 */

export type PlanDelivery = 'git' | 'shared';
export type PlanStatus = 'active' | 'done' | 'blocked' | 'cancelled';
/** 关闭时给的**判断**（跟「关那一刻的事实」分开留痕：事实不落盘，见文件头）。 */
export type PlanOutcome = 'done' | 'blocked' | 'cancelled';
/** 谁关的：主脑 / 人 / 干活的那班（worker 只能关自己的子计划）。 */
export type PlanClosedBy = 'main' | 'user' | 'worker';
/**
 * 步骤生效状态。**不落盘**，由 `stepStatusOf` 从（判断 + 任务事实）算出。
 *
 * `ready` 保留在枚举里但没有生产者：ready 是主脑对依赖的判断（依赖满足了没有），
 * 任务事实推不出来，硬造一个 ready 只会让「可以开工」变成假信号（P1 起的约定）。
 */
export type PlanStepStatus = 'pending' | 'ready' | 'running' | 'awaiting_accept' | 'done' | 'blocked' | 'skipped';
export type PlanStepKind =
	| 'dispatch'
	| 'develop'
	| 'accept'
	| 'merge'
	| 'cleanup'
	| 'review'
	| 'investigate'
	| 'verify'
	| 'spike';
export type PlanStepOwner = 'main' | 'worker' | 'system';
/** 判断层的结论：pending = 没人下过判断（默认）；rejected / waived 必须写 reason。 */
export type PlanStepAcceptanceState = 'pending' | 'accepted' | 'rejected' | 'waived';
/** 判断值（`pending` 不是判断，只是「还没判」）。 */
export type PlanStepJudgmentValue = 'accepted' | 'rejected' | 'waived';
/**
 * 谁下的判断。`main` / `user` 是人；`system` 是按事实自动记的（例如资源账已空 → cleanup 步跳过），
 * `migrated` = 迁移脚本从旧格式翻译出来的（底下没有人在这一刻按过手印，读的人要能看出来）。
 * `worker` 只在 `close` 里出现（子计划由干活的班次自己关），步骤判断不收它。
 */
export type PlanJudgmentBy = 'main' | 'user' | 'worker' | 'system' | 'migrated';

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

export function isPlanStepStatus(value: unknown): value is PlanStepStatus {
	return typeof value === 'string' && (STEP_STATUSES as readonly string[]).includes(value);
}

export function isPlanStepKind(value: unknown): value is PlanStepKind {
	return typeof value === 'string' && (STEP_KINDS as readonly string[]).includes(value);
}

export function isPlanStepOwner(value: unknown): value is PlanStepOwner {
	return typeof value === 'string' && (STEP_OWNERS as readonly string[]).includes(value);
}

export function isPlanStepJudgmentValue(value: unknown): value is PlanStepJudgmentValue {
	return value === 'accepted' || value === 'rejected' || value === 'waived';
}

/* ------------------------------------------------------------------ 结构（plan.json） */

/** 软删记录：步骤不物理删除，只写「什么时候、为什么移除」；判断日志一条不少。 */
export interface PlanStepRemoved {
	at: number;
	/** 必填：移除这一步的理由。 */
	reason: string;
}

/** 结构里的一步：**只有定义，没有状态**。 */
export interface PlanStepStructure {
	id: string;
	kind: PlanStepKind;
	title: string;
	owner: PlanStepOwner;
	/** 依赖的步骤 id（本计划内）。 */
	dependsOn: string[];
	/** 判据列表：这一步「怎么算过」（创建时给；跟判断无关）。 */
	criteria: string[];
	/** 这一步的验证命令（跑在 worktree / base 里）；空 = 不验证。 */
	verify: string;
	/**
	 * 主脑对这一步的说明（不是判断、不参与派生）。
	 * 放在结构里而不是判断里：判断是「结论」，note 是「交代」，两者生命周期不同——
	 * 结论只能追加，交代可以改（级联取消要往上写一条说明，不能为此编一条判断）。
	 */
	note: string;
	/** 软删（dropStep）：有值 = 这一步已不在范围内；判断记录原样保留。 */
	removed?: PlanStepRemoved;
}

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
 * `plan.json`：计划的结构。字段只有两类——「这一步要干什么」和「这个计划归谁、在哪儿跑」。
 * 状态类的东西一个都没有（`rev` 是乐观锁版本号，不是状态）。
 */
export interface PlanStructure {
	v: 1;
	id: string;
	/** 计划的主人（主脑会话）。 */
	parentSessionId: string;
	goal: string;
	delivery: PlanDelivery;
	/** 子计划：父计划 / 父步骤；null = 顶层。 */
	parentPlanId: string | null;
	parentStepId: string | null;
	/** 接替哪个**已关闭**的计划（历史链接，不是子计划：树里不当子节点）。 */
	supersedesPlanId: string | null;
	createdAt: number;
	updatedAt: number;
	createdBy: PlanCreatedBy | null;
	context: PlanContext | null;
	/** 模板名（如 `git` / `shared` / 自定义）；null = 没记。 */
	template: string | null;
	/** 树根 id：创建时算好存下（只用来过滤树，查询走 `rootPlanIdFor` 的父链）。 */
	rootPlanId: string;
	/** 乐观锁版本号：每次写盘 +1；对不上报 `E_PLAN_STALE`。 */
	rev: number;
	/** 「已完成未关闭」提示只提一次的去重标记（绝不据此自动关闭）。 */
	nudgeAt: number | null;
	steps: PlanStepStructure[];
}

/* ------------------------------------------------------------------ 判断（judgments.jsonl） */

/** 判断日志的公共字段。 */
interface JudgmentBase {
	/** 写这条判断时的计划 rev（审计用；由 store 统一盖）。 */
	rev: number;
	/** 下判断的时间（ms）。 */
	at: number;
	by: PlanJudgmentBy;
}

/**
 * 对某一步的判断：过没过 / 做不做。
 * `waived` = 决定不做（第三态，必须带 reason）；`rejected` = 打回（必须说清要改什么）。
 * `evidence` 是**这条判断**的依据（commit / 命令 / PR），不再是步上的独立字段。
 */
export interface AcceptanceJudgment extends JudgmentBase {
	kind: 'acceptance';
	step: string;
	value: PlanStepJudgmentValue;
	reason?: string;
	evidence?: string[];
}

/** 结构判断：加一步 / 软删一步（`plan.json` 里的结构变了，必须有一条说明为什么）。 */
export interface StructureJudgment extends JudgmentBase {
	kind: 'structure';
	op: 'add' | 'drop';
	/** 变更的步骤 id（加的是**生成后**的 id，读的人不用再猜）。 */
	step: string;
	reason: string;
}

/**
 * 关闭判断：这个计划算什么结果。
 * 关那一刻的事实（进度快照、清理明细）**不在这里**——进度随时可以重算，清理明细单独一条
 * `cleanup` 判断（那是「动作做了哪些」的记录，不是状态）。
 */
export interface CloseJudgment extends JudgmentBase {
	kind: 'close';
	outcome: PlanOutcome;
	reason: string;
	evidence?: string[];
	/** 资源还在但决定不清：写理由（跟步骤 waived 同一条规矩）。 */
	resourcesWaived?: string;
}

/** 清理账里的一条资源（事实：删了什么 / 跳过什么 / 卡在哪）。 */
export interface CleanupItem {
	kind: string;
	target: string;
	branch: string | null;
	tip: string | null;
	state: string;
	code: string | null;
	reason: string;
}

/** 清理账（跟 `plan-resources.ts` 的 `PlanCleanupSnapshot` 同构，但不依赖它的运行时）。 */
export interface PlanCleanup {
	baseHead: string | null;
	removed: CleanupItem[];
	skipped: CleanupItem[];
	blocked: CleanupItem[];
}

/** 清理判断：close 承担清理，那一刻删了什么 / 跳过什么 / 卡在哪。 */
export interface CleanupJudgment extends JudgmentBase {
	kind: 'cleanup';
	ledger: PlanCleanup;
}

export type PlanJudgment = AcceptanceJudgment | StructureJudgment | CloseJudgment | CleanupJudgment;

/* ------------------------------------------------------------------ 事实（任务） */

/**
 * fold 的任务事实输入（`task-store` 的 Task 结构上就能用）。
 * 归属只看任务自己记的 `planId` + `stepId`：`hub_spawn` 写的就是这一份，计划侧不再存第二份。
 */
export interface PlanTaskFact {
	id: string;
	status: string;
	planId?: string | null;
	stepId?: string | null;
	history?: readonly TaskHistoryEntry[];
}

/* ------------------------------------------------------------------ 视图 */

/** 生效判断：日志的最后一条 + 一共判过几次（日志本身永远留着）。 */
export interface EffectiveAcceptance {
	/** 当前判断：pending = 没人下过判断。 */
	state: PlanStepAcceptanceState;
	/** 最后一条判断（append-only 日志的末条）；没有日志 = null。 */
	last: AcceptanceJudgment | null;
	/** 一共下过几次判断。 */
	count: number;
	/** 末条判断的作者 / 时间 / 理由 / 依据（没有日志时全是空值，不编）。 */
	by: PlanJudgmentBy | null;
	at: number | null;
	reason?: string;
	evidence: string[];
}

/**
 * 依据行：一条判断在 `judgments.jsonl` 里的位置（1-based）+ 它为什么参与。
 * **这是「历史是唯一真相」的可验证形式**：任何状态都能指回具体几行，而不是「算出来的」。
 */
export interface JudgmentRef {
	/** `judgments.jsonl` 的行号（1 起；空行不算）。 */
	line: number;
	kind: PlanJudgment['kind'];
	at: number;
	by: PlanJudgmentBy;
	/** 这一步 / 这个计划相关的那一句话（判断值、结构动作、关闭结果）。 */
	summary: string;
}

/** 一条事实依据：这一步名下的任务现在什么状态（事实层，不是判断）。 */
export interface FactRef {
	taskId: string;
	status: string;
}

/** 一步（或计划）当前状态的依据：判断行 + 任务事实 + 一句结论。 */
export interface StatusWhy {
	/** 参与的判断行（按日志顺序；末条 = 当前生效判断）。没有 = 这一维没有依据。 */
	judgments: JudgmentRef[];
	/** 事实依据（任务状态）；没有任务 = 空数组。 */
	facts: FactRef[];
	/** 一句话：状态由什么决定（人话，能直接贴进 read / UI）。 */
	summary: string;
}

/** 视图里的一步：结构字段 + fold 出来的生效状态 / 判断 / 任务 / 进度。 */
export interface PlanViewStep extends PlanStepStructure {
	/** 生效状态：`stepStatusOf` 算出来的，**不是**记录值。 */
	status: PlanStepStatus;
	/** 判断投影（日志末条 + 条数）。 */
	acceptance: EffectiveAcceptance;
	/** 这一步的全部判断（append-only）。 */
	judgments: AcceptanceJudgment[];
	/** 绑定的任务 id（任务侧归属，排好序）；空 = 没有任务。 */
	taskIds: string[];
	/** 进度层：这几个任务 history 的投影（`plan-progress.ts`），不是状态。 */
	progress: StepProgress;
	/**
	 * 审计视图：这一步现在这个状态的**依据行**（哪些 judgment 参与、最后一条是谁 / 何时 / 为什么）
	 * + 任务事实。前端可以先只渲染末条，但数据必须给全。
	 */
	why: StatusWhy;
}

/** 关闭的投影：判断（outcome / reason / evidence / 豁免）+ 清理账。 */
export interface PlanClose {
	outcome: PlanOutcome;
	reason: string;
	evidence: string[];
	/** 资源还在但决定不清的理由（没豁免 → undefined）。 */
	resourcesWaived?: string;
	by: PlanJudgmentBy;
	at: number;
	/** 清理账（关的那一刻做了什么）；老计划 / 没清理过 → null。 */
	cleanup: PlanCleanup | null;
}

/** fold 的输出：一次读的全部信息（`/api/hub`、`hub_plan read`、tree 共用）。 */
export interface PlanView {
	v: 1;
	id: string;
	parentSessionId: string;
	goal: string;
	delivery: PlanDelivery;
	/** 计划状态：有 close 就是 close.outcome，否则按每步生效状态派生。 */
	status: PlanStatus;
	steps: PlanViewStep[];
	createdAt: number;
	updatedAt: number;
	/** 终态；`null` = 还活着。活着随便改，关了只读。 */
	close: PlanClose | null;
	/** 关了没有（= `close !== null`）：展示用，免得每个调用方自己判。 */
	closed: boolean;
	supersedesPlanId: string | null;
	parentPlanId: string | null;
	parentStepId: string | null;
	rootPlanId: string;
	createdBy: PlanCreatedBy | null;
	context: PlanContext | null;
	template: string | null;
	rev: number;
	nudgeAt: number | null;
	/** 结构判断（加 / 软删步），派生自日志；read 按它显示「结构变更」。 */
	structureLog: StructureJudgment[];
	/** 完成度（已移除的步不进分母）。 */
	progress: { done: number; total: number };
	/** 所有步都是终态但还没关：只提示，绝不自动关。 */
	needsClose: boolean;
	/** 计划级依据：`close` / `cleanup` 那两行（没关就是空）。 */
	why: StatusWhy;
}

export function isPlanClosed(plan: { close: PlanClose | null }): boolean {
	return Boolean(plan.close);
}

/* ------------------------------------------------------------------ 判断 → 生效值 */

/**
 * 生效判断（**对外唯一口径**）：判断日志里这一步的最后一条；没有日志 = pending。
 *
 * 判断只追加，所以「当前判断」永远是末条；撤回判断 = 再追加一条，旧条目保留（账本不可改）。
 */
export function effectiveAcceptance(
	judgments: readonly PlanJudgment[],
	stepId: string,
): EffectiveAcceptance {
	let last: AcceptanceJudgment | null = null;
	let count = 0;
	for (const judgment of judgments) {
		if (judgment.kind !== 'acceptance' || judgment.step !== stepId) continue;
		last = judgment;
		count += 1;
	}
	if (!last) {
		return { state: 'pending', last: null, count: 0, by: null, at: null, evidence: [] };
	}
	return {
		state: last.value,
		last,
		count,
		by: last.by,
		at: last.at,
		...(last.reason ? { reason: last.reason } : {}),
		evidence: [...(last.evidence ?? [])],
	};
}

/**
 * 一步的生效状态 = 判断 + 任务事实（规则在 `plan-derive.ts`，这里只把两个输入对齐）。
 * 传 `ids` 而不是步骤对象：任务集合的口径只有一份（`taskSideIndex`），别在这里再筛一遍。
 */
export function stepStatusOf(
	step: Pick<PlanStepStructure, 'removed'>,
	acceptance: PlanStepAcceptanceState,
	ids: readonly string[],
	statuses: TaskStatusLookup,
): PlanStepStatus {
	return deriveStepStatus(step, acceptance, ids, statuses);
}

/** 计划级 phase（事实口径）：全 settled = settled，有 active = active，没步 = idle。 */
export function derivedPhase(steps: readonly { status: PlanStepStatus }[]): StepPhase {
	if (!steps.length) return 'idle';
	if (steps.some((step) => step.status === 'running' || step.status === 'awaiting_accept')) return 'active';
	if (steps.every((step) => step.status === 'done' || step.status === 'skipped')) return 'settled';
	if (steps.some((step) => step.status === 'blocked')) return 'active';
	return 'idle';
}

/** 计划状态：关了以 close.outcome 为准（历史不可改），否则按每步生效状态派生。 */
export function derivedStatus(steps: readonly PlanStepStatus[], close: CloseJudgment | null): PlanStatus {
	if (close) return close.outcome;
	return derivePlanStatus(steps);
}

const STEP_STATUS_RANK: Record<PlanStepStatus, number> = {
	blocked: 0,
	running: 1,
	awaiting_accept: 2,
	pending: 3,
	ready: 4,
	done: 5,
	skipped: 6,
};

/** 给展示用：先摆需要人动的（blocked / running / 待验收），再摆完事的。 */
export function stepStatusRank(status: PlanStepStatus): number {
	return STEP_STATUS_RANK[status];
}

/* ------------------------------------------------------------------ fold */

/** fold 的输入：结构 + 整份判断日志 + 任务事实（**全部**任务，这里自己按 planId/stepId 筛）。 */
export interface FoldInput {
	structure: PlanStructure;
	judgments: readonly PlanJudgment[];
	tasks: readonly PlanTaskFact[];
	/**
	 * 每条判断在 `judgments.jsonl` 里的行号（与 `judgments` 同序、同长）。
	 * 给了就能让 `why` 指回具体行（「历史是唯一真相」的可验证形式）；不给就按 1..n 兜底
	 * （纯函数测试 / 手工构造的场景不需要真文件）。
	 */
	judgmentLines?: readonly number[];
}

/** 判断行号：给了就用调用方给的，没给就按数组下标 +1（纯测试兜底）。 */
function lineOf(input: FoldInput, index: number): number {
	const line = input.judgmentLines?.[index];
	return Number.isFinite(Number(line)) && Number(line) > 0 ? Number(line) : index + 1;
}

/** 一条判断「说了什么」——审计视图里给人看的一句话（不编，只摘记录里的原文）。 */
function judgmentSummary(judgment: PlanJudgment): string {
	if (judgment.kind === 'acceptance') {
		const reason = judgment.reason ? `：${judgment.reason}` : '';
		const evidence = judgment.evidence?.length ? `（证据 ${judgment.evidence.length} 条）` : '';
		return `acceptance=${judgment.value}${reason}${evidence}`;
	}
	if (judgment.kind === 'structure') return `structure ${judgment.op === 'add' ? '+' : '-'} ${judgment.step}：${judgment.reason}`;
	if (judgment.kind === 'close') return `close=${judgment.outcome}：${judgment.reason}`;
	return `cleanup：removed ${judgment.ledger.removed.length} / skipped ${judgment.ledger.skipped.length} / blocked ${judgment.ledger.blocked.length}`;
}

function refOf(input: FoldInput, index: number): JudgmentRef {
	const judgment = input.judgments[index];
	return {
		line: lineOf(input, index),
		kind: judgment.kind,
		at: judgment.at,
		by: judgment.by,
		summary: judgmentSummary(judgment),
	};
}


/**
 * 一句话解释「为什么是现在这个状态」：判断行 + 事实，按 `deriveStepStatus` 的优先级说人话。
 * 不猜：没有判断就写「没有判断」，没有任务就写「没有任务」。
 */
function explainStep(
	status: PlanStepStatus,
	step: PlanStepStructure,
	judgment: PlanStepAcceptanceState,
	basis: readonly JudgmentRef[],
	facts: readonly FactRef[],
): string {
	const last = [...basis].reverse().find((ref) => ref.kind === 'acceptance');
	const tail = last ? `最后一条 judgments.jsonl:${last.line}（${last.summary} · by ${last.by}）` : '没有任何 acceptance 判断';
	const factText = facts.length
		? `任务 ${facts.map((fact) => `${fact.taskId}=${fact.status}`).join('、')}`
		: '没有绑定任务';
	const removed = step.removed ? `；已软删（${step.removed.reason}）` : '';
	return `生效 ${status}${removed}：${tail}；${factText}`;
}

/**
 * 纯 fold。同样的（结构 + 日志 + 任务事实）一定得出同样的视图：能重放、能测、能对账。
 *
 * 注意几件**故意**的事：
 *  - `close` / `cleanup` 只认日志，不认任何快照字段（存快照 = 又一套「记录值」）；
 *  - 已移除（软删）的步仍然出现在 `steps` 里（带 `removed`），但生效值是 `skipped`、
 *    不进完成度分母、不参与 close 的「每步都有终态判断」检查；
 *  - 任务 id 只从任务侧来（`task.planId` + `task.stepId`），计划侧没有第二份绑定。
 */
export function foldPlan(input: FoldInput): PlanView {
	const { structure, judgments, tasks } = input;
	const byId = new Map<string, PlanTaskFact>();
	for (const task of tasks) byId.set(task.id, task);
	const statuses: TaskStatusLookup = new Map();
	for (const task of tasks) statuses.set(task.id, task.status);
	// 任务侧扫描：只收任务自己记着归属的（planId + 本计划里存在的 stepId）。
	const index = taskSideIndex(structure, tasks);

	const steps: PlanViewStep[] = structure.steps.map((step) => {
		const ids = stepTaskIds(step.id, index);
		const acceptance = effectiveAcceptance(judgments, step.id);
		const bound = ids.map((id) => byId.get(id)).filter((task): task is PlanTaskFact => Boolean(task));
		const facts: FactRef[] = bound.map((task) => ({ taskId: task.id, status: task.status }));
		// 这一步的依据行：所有针对它的 acceptance + 加 / 删它的 structure（按日志顺序）。
		const basis: JudgmentRef[] = [];
		for (let i = 0; i < judgments.length; i += 1) {
			const judgment = judgments[i];
			const touches =
				(judgment.kind === 'acceptance' && judgment.step === step.id) ||
				(judgment.kind === 'structure' && judgment.step === step.id);
			if (touches) basis.push(refOf(input, i));
		}
		const status = stepStatusOf(step, acceptance.state, ids, statuses);
		return {
			...step,
			status,
			acceptance,
			judgments: judgments.filter(
				(judgment): judgment is AcceptanceJudgment =>
					judgment.kind === 'acceptance' && judgment.step === step.id,
			),
			taskIds: ids,
			progress: stepProgress(bound),
			why: {
				judgments: basis,
				facts,
				summary: explainStep(status, step, acceptance.state, basis, facts),
			},
		};
	});

	const closeJudgment =
		[...judgments].reverse().find((judgment): judgment is CloseJudgment => judgment.kind === 'close') ?? null;
	const cleanupJudgment =
		[...judgments].reverse().find((judgment): judgment is CleanupJudgment => judgment.kind === 'cleanup') ??
		null;
	const close: PlanClose | null = closeJudgment
		? {
				outcome: closeJudgment.outcome,
				reason: closeJudgment.reason,
				evidence: [...(closeJudgment.evidence ?? [])],
				...(closeJudgment.resourcesWaived ? { resourcesWaived: closeJudgment.resourcesWaived } : {}),
				by: closeJudgment.by,
				at: closeJudgment.at,
				cleanup: cleanupJudgment ? cleanupJudgment.ledger : null,
			}
		: null;

	// 计划级依据：close / cleanup 那两行（没关就是空数组）。计划状态本身由这两条 + 每步生效值决定。
	const planBasis: JudgmentRef[] = [];
	for (let i = 0; i < judgments.length; i += 1) {
		if (judgments[i].kind === 'close' || judgments[i].kind === 'cleanup') planBasis.push(refOf(input, i));
	}
	const allStatuses = steps.map((step) => step.status);
	const live = steps.filter((step) => !step.removed);
	const done = live.filter((step) => step.status === 'done' || step.status === 'skipped').length;
	return {
		v: 1,
		id: structure.id,
		parentSessionId: structure.parentSessionId,
		goal: structure.goal,
		delivery: structure.delivery,
		status: derivedStatus(allStatuses, closeJudgment),
		steps,
		createdAt: structure.createdAt,
		updatedAt: structure.updatedAt,
		close,
		closed: Boolean(close),
		supersedesPlanId: structure.supersedesPlanId,
		parentPlanId: structure.parentPlanId,
		parentStepId: structure.parentStepId,
		rootPlanId: structure.rootPlanId,
		createdBy: structure.createdBy,
		context: structure.context,
		template: structure.template,
		rev: structure.rev,
		nudgeAt: structure.nudgeAt,
		structureLog: judgments.filter(
			(judgment): judgment is StructureJudgment => judgment.kind === 'structure',
		),
		progress: { done, total: live.length },
		needsClose: !close && planNeedsClose(allStatuses),
		why: {
			judgments: planBasis,
			facts: steps.flatMap((step) => step.why.facts),
			summary: planBasis.length
				? `计划状态 ${derivedStatus(allStatuses, closeJudgment)}：${planBasis
						.map((ref) => `judgments.jsonl:${ref.line}（${ref.summary}）`)
						.join(' + ')}`
				: `计划状态 ${derivedStatus(allStatuses, closeJudgment)}：没关（按每步生效值 ${allStatuses.join('/') || '无步'}）`,
		},
	};
}
