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
import { deriveStepStatus, planDerivedStatus, planNeedsClose, stepTaskIds, taskSideIndex } from './plan-derive.ts';
import type { StepTaskIndex, TaskStatusLookup } from './plan-derive.ts';
import { getTask, isTerminal, listTasks } from './task-store.ts';
import type { Task } from './task-store.ts';
import { planProgress, latestFactT, stepProgress } from './plan-progress.ts';
import type { PlanProgress, StepProgressCounts, StepProgress } from './plan-progress.ts';
import { appendInbox } from './inbox.ts';
import {
	cleanupPlanResources,
	loadPlanResourceLedger,
	resourceDryRunText,
	resourceErrorText,
} from './plan-resources.ts';
import type { PlanCleanupSnapshot } from './plan-resources.ts';
import { HUB_PAGE_DEFAULT, clip, hubError, isPlanId, isTaskId, newPlanId, pageLimit, pageOffset, positiveInt } from './util.ts';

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

/** 判断层的结论：pending = 没人下过判断（默认）；rejected / waived 必须写 reason。 */
export type PlanStepAcceptanceState = 'pending' | 'accepted' | 'rejected' | 'waived';

/**
 * 判断日志的一条。**append-only**：判断只能追加，不能改写 / 删除；
 * 撤回判断 = 再追加一条新判断（第一条原文永远留着）。
 */
export type PlanStepJudgmentValue = 'accepted' | 'rejected' | 'waived';

export interface JudgmentEntry {
	/** 下判断的时间（ms）。 */
	at: number;
	/** 判断值。`waived` = 决定不做（第三态，必须带 reason）。 */
	value: PlanStepJudgmentValue;
	/** 谁下的判断；`migrated` = 老计划读时补的记录，`system` = 按事实自动补的（不是人下的判断）。 */
	by: 'main' | 'user' | 'migrated' | 'system';
	/** rejected / waived 必填：到底要改什么 / 为什么不做。 */
	reason?: string;
	/** 可核对的引用（commit / 命令 / PR）。 */
	ref?: string;
	/** 写这条判断时的计划 rev（审计用）。 */
	rev: number;
}

/**
 * 判断层（P3）：这一步**过没过**，只由主脑 / 人下判断。
 *
 * 跟进度层分工：`step.progress` 说事实（干完没），这里说判断（算不算过）。
 * `basedOnT` 是下判断时的历史末条时间戳——以后事实变了，能一眼看出判断基于哪一版事实。
 *
 * **这是投影列，不是真相**：真相是 `step.judgments`（append-only 日志），
 * 这里只是最后一条判断的投影，唯一写入口是 `appendJudgment()`。
 */
export interface PlanStepAcceptance {
	state: PlanStepAcceptanceState;
	by: 'main' | 'user' | 'migrated' | 'system';
	at: number;
	/** 下判断时这一步名下任务 history 的最新 t（没任务记 0）。 */
	basedOnT: number;
	/** rejected / waived 必填：到底要改什么 / 为什么不做。 */
	reason?: string;
	evidence: string[];
}

/**
 * 派生值的覆盖记录。
 *  - `basedOn` 是写 override 那一刻的输入签名（`plan-derive.ts` 的 `inputSignature`）；
 *  - 输入一变（任务换了 / 状态变了）签名就对不上，override 自动失效（记录保留，供审计）。
 *
 * P3 起**只读兼容**：`hub_plan update` 不再接受 override 写入（判断请走 `acceptance`）。
 */
export interface PlanStepOverride {
	status: PlanStepStatus;
	reason: string;
	basedOn: string;
	by: string | null;
	at: number;
}

/**
 * 软删记录（P2）：步骤不物理删除，只标一声「什么时候、谁、为什么移除」。
 * `judgments` / `evidence` 全部留着——物理删掉判断记录等于改账本。
 */
export interface PlanStepRemoved {
	at: number;
	by: 'main' | 'user';
	/** 必填：移除这一步的理由（写进结构日志的是同一条）。 */
	reason: string;
}

/** 结构变更日志的一条（P2）：append-only，加 / 软删步骤都记。 */
export interface PlanStructureLogEntry {
	at: number;
	by: 'main' | 'user';
	op: 'add' | 'drop';
	/** 变更的步骤 id（加的是**生成后**的 id，读的人不用再猜）。 */
	step: string;
	reason: string;
	/** 写这条日志时的计划 rev（审计用）。 */
	rev: number;
}

export interface HubPlanStep {
	id: string;
	title: string;
	kind: PlanStepKind;
	owner: PlanStepOwner;
	/**
	 * 状态投影：**只读**，由「事实（任务 history 投影）+ 判断（acceptance）」算出来。
	 * `hub_plan update status` 从 P3 起一律报 `E_PLAN_DERIVED`。
	 */
	status: PlanStepStatus;
	/**
	 * 兼容字段：= `taskIds[0]`。旧计划只写了单个 `taskId`，读的时候映射成 `taskIds`；
	 * 写盘只写 `taskIds`（见 `savePlan` 的 strip）。新代码请用 `taskIds`。
	 */
	taskId: string | null;
	/** 这一步绑定的全部任务；扇出（一个 step 派多个任务）靠它。 */
	taskIds: string[];
	/** 派生值的覆盖；失效后不删除，只标 `overrideStale`。P3 起只读兼容，不再接受新写入。 */
	override?: PlanStepOverride;
	/**
	 * 软删记录（P2）：有值 = 这一步已被 `dropStep` 移除。
	 * 不参与派生（生效值按 `skipped` 算）、不参与 close 的「每步都有终态判断」检查；
	 * `judgments` / `evidence` 原样保留。
	 */
	removed?: PlanStepRemoved;
	dependsOn: string[];
	/**
	 * 判据列表：这一步「怎么算过」的验收条件（创建时给）。
	 * 旧计划把它存在 `acceptance` 里（字符串数组）——读的时候搬到这里，写盘只写 `criteria`。
	 */
	criteria: string[];
	/**
	 * 判断日志（append-only）：判过几次全在这里，最后一条 = 当前判断。
	 * 只能通过 `appendJudgment()` 追加；`acceptance` 是它的投影，不要单独写。
	 */
	judgments: JudgmentEntry[];
	/** 判断层投影：= `judgments` 最后一条（不是真相，见 `PlanStepAcceptance`）。 */
	acceptance: PlanStepAcceptance;
	evidence: string[];
	/**
	 * 这一步的验证命令（跑在 worktree / base 里）；空 = 不验证。
	 * 比全局 `PI_HUB_VERIFY_CMD` 细一层：文档任务和要跑测试的仓库不该共用一条命令。
	 */
	verify: string;
	note: string;
}

/**
 * 计划级判断（P4）：跟步骤判断同一套 append-only 语义，只追加、不改写。
 * 目前只有一种：`resources-waived` = 资源还在，但主脑决定**不清**（必须写 reason）。
 */
export type PlanJudgmentKind = 'resources-waived';

export interface PlanJudgmentEntry {
	at: number;
	kind: PlanJudgmentKind;
	value: 'waived';
	by: PlanClosedBy | 'system';
	/** 必填：为什么不清资源。 */
	reason: string;
	/** 写这条判断时的计划 rev（审计用）。 */
	rev: number;
}

/**
 * 计划终态。`outcome` 是**判断**（主脑/人决定这件事算什么结果），
 * `derivedAtClose` / `cleanup` 是**事实**（关的那一刻的进度快照 / 清理快照）。
 * 都要留，别互相冒充；旧记录里的字符串形式按 legacy 读。
 */
export interface PlanClose {
	outcome: PlanOutcome;
	reason: string;
	evidence: string[];
	derivedAtClose: PlanProgress;
	/**
	 * 清理快照（P4）：close 承担清理，关的那一刻删了什么 / 跳过什么 / 卡在哪。
	 * **事实、不是任务**（跟 `derivedAtClose` 同一性质）；老记录没有这个字段 → null。
	 */
	cleanup: PlanCleanupSnapshot | null;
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
	/** 乐观锁版本号：每次写盘 +1；`hub_plan update` / `close` 的 `rev` 对不上就报 E_PLAN_STALE。 */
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
	/** 计划级判断（append-only）：资源不清的豁免等；老计划没有 → 空数组。 */
	judgments: PlanJudgmentEntry[];
	/** 结构变更日志（P2，append-only）：加 / 软删步骤各记一条；老计划没有 → 空数组。 */
	structureLog: PlanStructureLogEntry[];
	/**
	 * **只读兼容**：P0b 起 adhoc 计划退役（`hub_spawn` 必须显式给归属），新计划恒为 `false`。
	 * 退役前落盘的老计划里还带着 `true`，读的时候原样带出来给 `hub_plan read` 标一行。
	 */
	adhoc: boolean;
	/** 只读兼容：老计划里为什么自动建；`adhoc=false` 读作 null。新计划恒 `null`。 */
	adhocReason: string | null;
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
/** 显式步骤 id 的字符集（会出现在工具报文 / 任务字段里，只用小写 + 数字 + 连字符）。 */
const STEP_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;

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
	readonly Omit<
		HubPlanStep,
		'id' | 'status' | 'taskId' | 'taskIds' | 'override' | 'evidence' | 'note' | 'verify' | 'judgments' | 'acceptance'
	>[]
> = {
	git: [
		{
			title: '派活',
			kind: 'dispatch',
			owner: 'main',
			dependsOn: [],
			criteria: ['工作区与隔离方式已确定', '开发任务已启动'],
		},
		{
			title: '开发',
			kind: 'develop',
			owner: 'worker',
			dependsOn: ['dispatch'],
			criteria: ['代码已提交，测试结果可核对', '改动只在 worktree 分支'],
		},
		{
			title: '验收',
			kind: 'accept',
			owner: 'main',
			dependsOn: ['develop'],
			criteria: ['主脑核对证据并接受'],
		},
		{
			title: '合并',
			kind: 'merge',
			owner: 'worker',
			dependsOn: ['accept'],
			criteria: ['分支已 push', 'PR 已合并', 'base 已同步', '合并后验证通过'],
		},
		{
			title: '清理',
			kind: 'cleanup',
			owner: 'main',
			dependsOn: ['merge'],
			criteria: ['开发 worktree 已删除', '本地/远端分支已清理', 'base 工作区干净'],
		},
	],
	shared: [
		{
			title: '派活',
			kind: 'dispatch',
			owner: 'main',
			dependsOn: [],
			criteria: ['工作区已确定', '写任务按串行队列启动'],
		},
		{
			title: '开发',
			kind: 'develop',
			owner: 'worker',
			dependsOn: ['dispatch'],
			criteria: ['改动已写入共享目录', '没有并发写者'],
		},
		{
			title: '验收',
			kind: 'accept',
			owner: 'main',
			dependsOn: ['develop'],
			criteria: ['主脑核对证据并接受'],
		},
		{
			title: '清理',
			kind: 'cleanup',
			owner: 'main',
			dependsOn: ['accept'],
			criteria: ['没有残留的排队写任务', '现场可交给用户'],
		},
	],
};

export interface PlanStepInput {
	/** 固定步骤 id（可选，如 ad-hoc 计划的 `task`）；不给就按 kind 取 `develop` / `develop-2`。 */
	id?: string;
	title: string;
	kind: PlanStepKind;
	owner?: PlanStepOwner;
	dependsOn?: string[];
	/** 判据列表（怎么算过）；**不是**判断层——判断是 `hub_plan update acceptance=...`。 */
	acceptance?: string[];
	/** 新名字：跟存储字段对齐；两个名字等价，同时给时以 `criteria` 为准。 */
	criteria?: string[];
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
	/** 已停用：传了就报 `E_PLAN_DERIVED`（状态由事实投影 + acceptance 决定）。 */
	status?: PlanStepStatus;
	/** 判断层：这一步过没过 / 做不做。`rejected` / `waived` 必须给 reason。 */
	acceptance?: Exclude<PlanStepAcceptanceState, 'pending'>;
	/** 判断的理由（rejected / waived 必填；accepted 建议写）。 */
	reason?: string;
	/** 谁下的判断；默认 main。 */
	acceptanceBy?: 'main' | 'user';
	/** 绑定任务；null = 解绑。 */
	taskId?: string | null;
	evidence?: string[];
	note?: string;
	/** 判据列表（旧名字也是这个；P3 起 `acceptance` 是判断，判据用 criteria 写）。 */
	criteria?: string[];
	verify?: string;
	/**
	 * 追加步骤（旧的结构增长通道，仅程序入口）：**只读兼容老的 adhoc 计划**（退役前自动补的归属）一律拒
	 * `E_PLAN_ADHOC_LOCKED`；正式计划可以追加，新 id 不得与已有步骤冲突，`dependsOn` 可以指向已有步骤。
	 * 工具入口是 `addStep`（带 `reason`、记结构日志）。
	 */
	steps?: PlanStepInput[];
	/**
	 * 加一步（P2 工具入口）：**必须带 `reason`**（写进 `structureLog`）。
	 * 加到「各步都 done/skipped」的计划 = 重新打开范围：派生值会从 done 回到 active。
	 * 校验：kind 合法、id 不与已有步（含已移除步）冲突、`dependsOn` 只能指向已存在的步、title 非空，
	 * 违规一律 `E_PLAN_STRUCTURE`；id 省略时按 kind 自动生成（`<kind>` / `<kind>-2` …）。
	 */
	addStep?: PlanStepInput;
	/**
	 * 软删一步（P2 工具入口）：**必须带 `reason`**；步上写 `removed`，`judgments` 一条不少。
	 * 有活任务（非终态）→ `E_PLAN_STEP_BUSY`；已 `done`（派生值）→ `E_PLAN_STEP_DONE`。
	 */
	dropStep?: string;
	/** 已停用：override 只保留读取兼容，传了就报 `E_PLAN_OVERRIDE`。 */
	override?: unknown;
	/**
	 * 乐观锁：**必传**（K19）——与磁盘 rev 对比，不符报 `E_PLAN_STALE`，缺了报 `E_PLAN_REV_REQUIRED`。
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
	/** 乐观锁：**必传**，与 `update` 同一把锁（缺失 → `E_PLAN_REV_REQUIRED`，不符 → `E_PLAN_STALE`）。 */
	rev: number;
	now?: number;
	/** 只报账不动手：列出会删 / 会跳过什么，不删任何东西、也不关计划。 */
	dryRun?: boolean;
	/** 资源还在但决定不清：必须写 reason，落一条计划级判断（append-only）。 */
	resourcesWaived?: { reason?: string } | null;
	/** 测试缝：替换资源账 / 删除动作（生产不传）。 */
	resourceDeps?: any;
}

/** 视图里的步骤：原字段 + 一层**读时投影**（不落盘）。 */
export interface PlanViewStep extends HubPlanStep {
	/**
	 * 进度层：由该 step `taskIds` 的任务 history 投影（`plan-progress.ts` 的 `stepProgress`），
	 * **不是**记录状态。没任务 / 老数据没有 history / 任务已删 → 降级成 `idle`。
	 */
	progress: StepProgress;
}

export interface PlanView extends Omit<HubPlan, 'steps'> {
	steps: PlanViewStep[];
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

/** 软删记录归一：没有理由的「移除」不能算数（说不清为什么就不是决定）。 */
function normalizeRemoved(raw: any): PlanStepRemoved | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const reason = clip(String(raw.reason ?? ''), 500);
	if (!reason) return undefined;
	return { at: Number(raw.at) || 0, by: raw.by === 'user' ? 'user' : 'main', reason };
}

/** 结构日志归一（P2，append-only）：只收认识的结构，坏条目丢掉、不编。 */
function normalizeStructureLog(raw: any): PlanStructureLogEntry[] {
	if (!Array.isArray(raw)) return [];
	const out: PlanStructureLogEntry[] = [];
	for (const item of raw) {
		if (!item || typeof item !== 'object') continue;
		if (item.op !== 'add' && item.op !== 'drop') continue;
		if (typeof item.step !== 'string' || !item.step) continue;
		out.push({
			at: Number(item.at) || 0,
			by: item.by === 'user' ? 'user' : 'main',
			op: item.op,
			step: item.step,
			reason: clip(String(item.reason ?? ''), 500),
			rev: Number.isFinite(Number(item.rev)) ? Math.max(1, Math.trunc(Number(item.rev))) : 1,
		});
		if (out.length >= 100) break;
	}
	return out;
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

function normalizeAcceptanceState(value: unknown): PlanStepAcceptanceState | undefined {
	if (value === 'pending' || value === 'accepted' || value === 'rejected' || value === 'waived') return value;
	return undefined;
}

function isJudgmentValue(value: unknown): value is PlanStepJudgmentValue {
	return value === 'accepted' || value === 'rejected' || value === 'waived';
}

/**
 * 判断日志归一：只收认识的结构，坏条目丢掉（不编判断）。
 * `by` 只认 main / user / migrated；`migrated` 是迁移补的记录（读时补，或上次落盘时带下来的）。
 */
function normalizeJudgments(raw: any): JudgmentEntry[] {
	if (!Array.isArray(raw)) return [];
	const out: JudgmentEntry[] = [];
	for (const item of raw) {
		if (!item || typeof item !== 'object' || !isJudgmentValue(item.value)) continue;
		const by =
			item.by === 'user'
				? 'user'
				: item.by === 'migrated'
					? 'migrated'
					: item.by === 'system'
						? 'system'
						: 'main';
		const reason = clip(String(item.reason ?? ''), 500);
		const ref = clip(String(item.ref ?? ''), 300);
		out.push({
			at: Number(item.at) || 0,
			value: item.value,
			by,
			...(reason ? { reason } : {}),
			...(ref ? { ref } : {}),
			rev: Number.isFinite(Number(item.rev)) ? Math.max(1, Math.trunc(Number(item.rev))) : 1,
		});
		if (out.length >= 200) break;
	}
	return out;
}

/**
 * 判断层归一。旧计划的 `step.acceptance` 是**判据字符串数组**（P3 之前就这个含义）：
 * 数组 → 当判据读（`criteria`），判断层给默认 `pending`（`by: 'migrated'`）。
 */
function normalizeAcceptance(raw: any, createdAt: number): PlanStepAcceptance {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return { state: 'pending', by: 'migrated', at: createdAt, basedOnT: 0, evidence: [] };
	}
	const state = normalizeAcceptanceState(raw.state) ?? 'pending';
	const by =
		raw.by === 'user' ? 'user' : raw.by === 'main' ? 'main' : raw.by === 'system' ? 'system' : 'migrated';
	const reason = clip(String(raw.reason ?? ''), 500);
	return {
		state,
		by,
		at: Number(raw.at) || createdAt,
		basedOnT: Number(raw.basedOnT) || 0,
		...(reason ? { reason } : {}),
		evidence: stringList(raw.evidence, 20, 300),
	};
}

function normalizeStep(raw: any, fallbackId: string, createdAt: number, fallbackAt: number, planRev: number): HubPlanStep | undefined {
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
	// 旧计划把判据存在 acceptance（字符串数组）：搬进 criteria，写盘只写 criteria。
	const criteria = stringList(Array.isArray(raw.acceptance) ? raw.acceptance : raw.criteria, 10, 200);
	let acceptance = normalizeAcceptance(raw.acceptance, fallbackAt);
	// 判断日志（append-only）：老计划没有 → 读时归一补一条 by='migrated'（不批量改盘）。
	// 下一次写入自然落新形态；补的 at 用「该步 / 计划的 updatedAt」，没有就用创建时间。
	const judgments = normalizeJudgments(raw.judgments);
	if (!judgments.length && acceptance.state !== 'pending') {
		judgments.push({
			// 迁移补的 at：用「该步 / 计划的 updatedAt」，没有就用 close / created 时间（不拿老 acceptance 的 at 冒充）。
			at: fallbackAt,
			value: acceptance.state,
			by: 'migrated',
			...(acceptance.reason ? { reason: acceptance.reason } : {}),
			rev: Math.max(1, planRev),
		});
	} else if (judgments.length) {
		// acceptance 只是投影：盘上的值落后时，state 跟最后一条判断走；
		// by/at/basedOnT/evidence 是写判断那一刻的元数据，保留盘上的值（迁移条目 by=migrated 不覆盖真实作者）。
		acceptance = { ...acceptance, state: judgments[judgments.length - 1].value };
	}
	const removed = normalizeRemoved(raw.removed);
	return {
		id,
		title: clip(String(raw.title ?? raw.kind), 80) || String(raw.kind),
		kind: raw.kind,
		owner,
		status: raw.status,
		taskId: taskIds[0] ?? null,
		taskIds,
		override: normalizeOverride(raw.override),
		// 软删（P2）：有值 = 已移除；没有理由的移除读作「没移除」（见 normalizeRemoved）。
		...(removed ? { removed } : {}),
		dependsOn: stringList(raw.dependsOn, 10, 30),
		criteria,
		judgments,
		acceptance,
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

/** 计划树的硬上限；env 每次调用现读（测试要能改）。导出给取消级联（P2d2）用同一个口径。 */
export function defaultMaxDepth(): number {
	return positiveInt(process.env.PI_HUB_PLAN_MAX_DEPTH, 2);
}

function defaultMaxFanout(): number {
	return positiveInt(process.env.PI_HUB_PLAN_MAX_FANOUT, 4);
}

function normalizePlanProgress(raw: any): PlanProgress {
	if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
		const counts: StepProgressCounts = {
			done: Number(raw.counts?.done) || 0,
			failed: Number(raw.counts?.failed) || 0,
			cancelledAfterReport: Number(raw.counts?.cancelledAfterReport) || 0,
			cancelledBare: Number(raw.counts?.cancelledBare) || 0,
			running: Number(raw.counts?.running) || 0,
			awaitingAccept: Number(raw.counts?.awaitingAccept) || 0,
		};
		const phase = raw.phase === 'active' || raw.phase === 'settled' ? raw.phase : 'idle';
		const steps = Array.isArray(raw.steps)
			? raw.steps
					.filter((step: any) => typeof step?.id === 'string')
					.map((step: any) => ({
						id: step.id,
						phase: step.phase === 'active' || step.phase === 'settled' ? step.phase : ('idle' as const),
					}))
			: [];
		return { phase, counts, steps };
	}
	// 旧记录（P3 之前）是计划状态字符串：只能折成等价 phase，counts 没有就不编。
	const legacy = isPlanStatus(raw) ? raw : null;
	return {
		phase: legacy === 'done' ? 'settled' : legacy ? 'active' : 'idle',
		counts: { done: 0, failed: 0, cancelledAfterReport: 0, cancelledBare: 0, running: 0, awaitingAccept: 0 },
		steps: [],
	};
}

/** 计划级判断归一（P4，append-only）：只认 `resources-waived`，坏条目丢掉、不编。 */
function normalizePlanJudgments(raw: any): PlanJudgmentEntry[] {
	if (!Array.isArray(raw)) return [];
	const out: PlanJudgmentEntry[] = [];
	for (const item of raw) {
		if (!item || typeof item !== 'object' || item.kind !== 'resources-waived') continue;
		out.push({
			at: Number(item.at) || 0,
			kind: 'resources-waived',
			value: 'waived',
			by:
				item.by === 'user' || item.by === 'worker' || item.by === 'system' ? item.by : 'main',
			reason: clip(String(item.reason ?? ''), 500),
			rev: Number.isFinite(Number(item.rev)) ? Math.max(1, Math.trunc(Number(item.rev))) : 1,
		});
		if (out.length >= 50) break;
	}
	return out;
}

/** 清理快照归一：只留事实字段，坏条目丢掉（老记录没有 close.cleanup → null）。 */
function normalizeCleanupSnapshot(raw: any): PlanCleanupSnapshot | null {
	if (!raw || typeof raw !== 'object') return null;
	const list = (value: any) =>
		(Array.isArray(value) ? value : [])
			.filter((item: any) => item && typeof item === 'object' && typeof item.kind === 'string')
			.slice(0, 100)
			.map((item: any) => ({
				kind: item.kind,
				target: String(item.target ?? ''),
				branch: typeof item.branch === 'string' ? item.branch : null,
				tip: typeof item.tip === 'string' ? item.tip : null,
				state: item.state === 'unmerged' || item.state === 'dirty' || item.state === 'remote-skip'
					? item.state
					: item.state === 'clean'
						? 'clean'
						: 'ready',
				code: typeof item.code === 'string' ? item.code : null,
				reason: clip(String(item.reason ?? ''), 300),
			}));
	return {
		baseHead: typeof raw.baseHead === 'string' ? raw.baseHead : null,
		removed: list(raw.removed),
		skipped: list(raw.skipped),
		blocked: list(raw.blocked),
	};
}

function normalizeClose(raw: any): PlanClose | null {
	if (!raw || typeof raw !== 'object') return null;
	if (!isPlanOutcome(raw.outcome)) return null;
	return {
		outcome: raw.outcome,
		reason: clip(String(raw.reason ?? ''), 1000),
		evidence: stringList(raw.evidence, 20, 300),
		// P3 起是进度快照；旧记录是计划状态字符串 → 折成等价快照（不编 counts）。
		derivedAtClose: normalizePlanProgress(raw.derivedAtClose),
		by: raw.by === 'user' || raw.by === 'worker' ? raw.by : 'main',
		at: Number(raw.at) || 0,
		cleanup: normalizeCleanupSnapshot(raw.cleanup),
	};
}

/**
 * 生效判断（**对外输出唯一口径**）：判断日志的最后一条；没有日志则退回投影列 / pending。
 *
 * `hub_plan read`、close 前置检查、判断摘要都走它：`acceptance` 是投影列，老数据 / 手工构造
 * 的计划里可能只有它而没有 `judgments`，读的时候以日志为真相。
 */
export interface EffectiveAcceptance {
	/** 当前判断：pending = 没人下过判断。 */
	state: PlanStepAcceptanceState;
	/** 最后一条判断（append-only 日志的末条）；没有日志 = null。 */
	last: JudgmentEntry | null;
	/** 一共下过几次判断（含迁移补的那条）。 */
	count: number;
}

export function effectiveAcceptance(plan: HubPlan, stepId: string): EffectiveAcceptance {
	const step = plan.steps.find((item) => item.id === stepId);
	if (!step) return { state: 'pending', last: null, count: 0 };
	const judgments = step.judgments ?? [];
	if (!judgments.length) return { state: step.acceptance?.state ?? 'pending', last: null, count: 0 };
	const last = judgments[judgments.length - 1];
	return { state: last.value, last, count: judgments.length };
}

function normalizePlan(raw: any, expectedId: string): HubPlan | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	if (raw.id !== expectedId || !isPlanId(raw.id)) return undefined;
	if (!isPlanDelivery(raw.delivery) || !isPlanStatus(raw.status)) return undefined;
	const parentSessionId = String(raw.parentSessionId ?? '').trim();
	if (!parentSessionId) return undefined;
	const createdAt = Number(raw.createdAt) || Date.now();
	// 迁移补的判断用「计划 updatedAt」当 at；没有就用 close.at / createdAt。
	const closeAt = raw.close && typeof raw.close === 'object' ? Number(raw.close.at) || 0 : 0;
	const fallbackAt = Number(raw.updatedAt) || closeAt || createdAt;
	const planRev = Number.isFinite(Number(raw.rev)) && Number(raw.rev) >= 1 ? Math.trunc(Number(raw.rev)) : 1;
	const steps = Array.isArray(raw.steps)
		? raw.steps
				.map((step: unknown, index: number) =>
					normalizeStep(step, `step-${index + 1}`, createdAt, fallbackAt, planRev),
				)
				.filter(Boolean)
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
		createdAt,
		updatedAt: Number(raw.updatedAt) || createdAt,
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
		// 计划级判断（P4，append-only）：老计划没有 → 空数组（读兼容，不批量改盘）。
		judgments: normalizePlanJudgments(raw.judgments),
		// 结构日志（P2，append-only）：老计划没有 → 空数组。
		structureLog: normalizeStructureLog(raw.structureLog),
		// 旧计划没有这两个字段：读作「不是自动生成的」。
		adhoc: raw.adhoc === true,
		adhocReason: raw.adhoc === true && typeof raw.adhocReason === 'string' ? clip(raw.adhocReason, 200) || null : null,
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

/**
 * 沿 `parentPlanId` 链解析顶层计划 id——**同步、只读内存索引**（效率统计记账用）。
 *
 * 为什么不用存下的 `plan.rootPlanId`：那是创建时的快照，回填脚本 / 手改过父链之后就对不上了；
 * 记账要的是「现在这条链的顶」，所以真走一遍父链。
 *
 * 三条保护（脏数据不能把报表拖死）：
 *  - 索引没加载 / 计划不存在 → `null`，调用方自己退回「根 = 自己」（`planId`）；
 *  - 环（A→B→A、自己指自己）→ visited 命中就停在当前节点，不抛、不死循环；
 *  - 深度上限与 `defaultMaxDepth()` 同量级（树本来就很浅），超限停在能到的最外层。
 *
 * 关闭状态**不参与**判断：关闭只写 `close`，父子关系一直在。
 */
export function rootPlanIdFor(planId: string): string | null {
	if (!isPlanId(planId) || !index) return null;
	let current = planId;
	const visited = new Set<string>([planId]);
	for (let hops = 0; hops < maxRootHops(); hops += 1) {
		const plan = index.get(current);
		// 起点就不认识 → null；父链中间那段不认识 → 按记录到的那个父 id 归（比退回自己更接近真相）。
		if (!plan) return current === planId ? null : current;
		const parentId = plan.parentPlanId;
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

function enqueueWrite(work: () => Promise<void>): Promise<void> {
	const next = writeQueue.then(work, work);
	writeQueue = next.catch(() => undefined);
	return next;
}

/**
 * 落盘。`expectedRev`（可选）是调用方**声明的基版本**：
 *
 * 乐观锁的校验在 `updatePlan` / `closePlan` 入口做一次，但「读快照 → 改 → 落盘」之间还有 await，
 * 同一份 rev 可能被别的调用先写掉。所以真正不可绕过的校验必须在**串行化的写队列里**再做一次：
 * 进队列时内存索引的 rev 已经变了 → 抛 `E_PLAN_STALE`（不是静默覆盖）。
 * 没有这一步，「rev 必传」只能拦「没带 rev」，拦不住「4 个带同一个 rev 的并发写」（K19 现场）。
 */
async function savePlan(plan: HubPlan, expectedRev?: number): Promise<HubPlan> {
	const snapshot: HubPlan = {
		...plan,
		// 每次写盘 rev +1：乐观锁靠它判断「你读到的版本是不是已经被别人改过」。
		rev: Number.isFinite(plan.rev) ? Math.trunc(plan.rev) + 1 : 1,
		steps: plan.steps.map((step) => ({
			...step,
			taskIds: [...step.taskIds],
			judgments: step.judgments.map((entry) => ({ ...entry })),
		})),
		// 计划级判断也是 append-only 日志：写盘时复制一份，别把内存里的数组交给磁盘快照。
		judgments: (plan.judgments ?? []).map((entry) => ({ ...entry })),
		// 结构日志同理（P2）。
		structureLog: (plan.structureLog ?? []).map((entry) => ({ ...entry })),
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
		// 读-改-写的竞态窗口：同一份 rev 的并发写只能有一个进到这里，其余在这里被拒。
		if (expectedRev !== undefined) {
			const live = index?.get(plan.id);
			if (live && Math.trunc(Number(live.rev)) !== Math.trunc(expectedRev)) {
				throw hubError(
					'E_PLAN_STALE',
					`计划 ${plan.id} 已被其他写入改过（你给的 rev=${Math.trunc(expectedRev)}，磁盘 rev=${live.rev}）；` +
						'这次写入没落盘，先 hub_plan read 拿最新 rev 再改',
				);
			}
		}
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

/**
 * 造步骤（新建 / 追加共用）。`existingIds` 是目标计划已有的步骤 id：
 * 追加时既要避开 id 冲突，也允许新步骤 `dependsOn` 指向已有步骤。
 */
function buildSteps(
	delivery: PlanDelivery,
	provided?: PlanStepInput[],
	createdAt = Date.now(),
	existingIds: readonly string[] = [],
): HubPlanStep[] {
	const source = provided?.length
		? provided
		: PLAN_TEMPLATES[delivery].map((step) => ({
				title: step.title,
				kind: step.kind,
				owner: step.owner,
				dependsOn: step.dependsOn,
				criteria: step.criteria,
				verify: step.verify,
			}));
	const allowed = allowedKinds(delivery);
	const used = new Set<string>(existingIds);
	const steps = source.map((raw, index) => {
		if (!isPlanStepKind(raw.kind)) throw hubError('E_PLAN_STEP', `第 ${index + 1} 步的 kind 不认识`);
		if (!allowed.includes(raw.kind)) {
			throw hubError('E_PLAN_DELIVERY', `${delivery} 计划不能有 ${raw.kind} 步骤`);
		}
		const title = clip(String(raw.title ?? ''), 80);
		if (!title) throw hubError('E_PLAN_STEP', `第 ${index + 1} 步缺少标题`);
		// 显式 id 只做校验，不参与 kind 去重（ad-hoc 计划要一个认得出的固定 id）。
		const explicitId = raw.id === undefined ? '' : String(raw.id).trim();
		if (explicitId) {
			if (!STEP_ID_RE.test(explicitId)) throw hubError('E_PLAN_STEP', `第 ${index + 1} 步的 id 不合法：${explicitId}`);
			if (used.has(explicitId)) throw hubError('E_PLAN_STEP', `步骤 id 冲突：${explicitId}`);
			used.add(explicitId);
		}
		return {
			id: explicitId || uniqueStepId(raw.kind, used),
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
			criteria: stringList(raw.criteria ?? raw.acceptance, 10, 200),
			// 判断日志新建时为空：新建计划里谁都没下过判断。
			judgments: [],
			// 判断层默认 pending：新建计划里谁都没下过判断（判断是主脑逐条写的，不是建时编的）。
			acceptance: { state: 'pending' as const, by: 'main' as const, at: createdAt, basedOnT: 0, evidence: [] },
			evidence: [],
			verify: clip(String(raw.verify ?? ''), 500),
			note: '',
		};
	});
	const ids = new Set<string>([...existingIds, ...steps.map((step) => step.id)]);
	for (const step of steps) {
		for (const dependency of step.dependsOn) {
			if (!ids.has(dependency)) {
				throw hubError('E_PLAN_STEP', `步骤 ${step.id} 依赖不存在的步骤：${dependency}`);
			}
		}
	}
	return steps;
}

/**
 * 结构增长用的单步构造（P2）：复用 `buildSteps`（同一套 kind / id / title / dependsOn 校验），
 * 但错误码统一成 `E_PLAN_STRUCTURE`——结构变更的拒码只有一个。
 *
 * `existingIds` 含**已移除**步骤的 id：软删保留历史，新步也不该把老 id 抢回去（否则 read 里两条同 id）。
 */
function buildAddedStep(
	delivery: PlanDelivery,
	raw: PlanStepInput,
	now: number,
	existingIds: readonly string[],
): HubPlanStep {
	try {
		const [step] = buildSteps(delivery, [raw], now, existingIds);
		return step;
	} catch (error) {
		const code = (error as { code?: string }).code;
		if (code === 'E_PLAN_STEP' || code === 'E_PLAN_DELIVERY') {
			throw hubError('E_PLAN_STRUCTURE', `不能加这一步：${(error as Error).message}`);
		}
		throw error;
	}
}

/**
 * 建计划。工具层还挡了一层身份（只有主脑能调 `hub_plan create`），这里只补**所有权**：
 * 带 `createdBy.taskId` 的班次只能在自己正在执行的步骤下开子计划（`E_PLAN_FORBIDDEN`）；
 * 主脑 / 人（`taskId` 为空）不受这条限制：既能建顶层，也能给任意未关闭的父计划挂子计划。
 *
 * `createdBy.taskId` 只表达「班次**主动**排计划」：主脑 / 人（`taskId` 为空）不受这条限制。
 * P0b 起运行期不再自动建计划（adhoc 退役），所以这里只剩这一种语义，不再需要区分「框架补的归属」。
 */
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
		steps: buildSteps(input.delivery, input.steps, now),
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
		// 计划级判断（P4）：新计划从空日志开始，只有 close 时决定不清资源才会追加。
		judgments: [],
		// 结构日志（P2）：新计划没有结构变更。
		structureLog: [],
		// adhoc 已退役：新计划一律不是自动生成的（老计划靠 `normalizePlan` 读兼容）。
		adhoc: false,
		adhocReason: null,
	};
	const saved = await savePlan(plan);
	// 子计划建好后给父计划的主脑留一条汇总：**不是决策卡**，不阻塞、不需要回应。
	if (parent) await announceChildPlan(saved, parent);
	return saved;
}

/**
 * 子计划建好后，给**父计划的主脑会话**发一条收件箱汇总（`kind: 'system'`）。
 *
 * 不建决策卡：建子计划是「告诉你名下多了一棵树」，不是「等用户拍板」。
 * 发不出去只记日志——计划已经落盘，收件箱坏了不能把创建变成失败。
 */
async function announceChildPlan(plan: HubPlan, parent: HubPlan): Promise<void> {
	const siblings = [...index!.values()].filter(
		(item) => item.parentPlanId === parent.id && item.id !== plan.id,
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

export async function getPlan(id: string): Promise<HubPlan | undefined> {
	if (!isPlanId(id)) return undefined;
	await ensurePlansLoaded();
	return index!.get(id);
}

export interface ListPlansOptions {
	parentSessionId?: string;
	limit?: number;
	/** 跳过前多少个计划（清单 #9 后半的翻页）：缺省 0；负值 / 非数字按 0 读，不抛。 */
	offset?: number;
}

/**
 * 新的在前；计划多的时候 Hub 只取最近 20 个（`HUB_PAGE_DEFAULT.plans`），翻页走 `offset`。
 * 分页与 `listTasks` 一样放在存储层：排序后直接 `slice`，不把全量交给调用方再切。
 */
export async function listPlans(options: ListPlansOptions = {}): Promise<HubPlan[]> {
	await ensurePlansLoaded();
	const limit = pageLimit(options.limit, HUB_PAGE_DEFAULT.plans);
	const offset = pageOffset(options.offset);
	return [...index!.values()]
		.filter((plan) => !options.parentSessionId || plan.parentSessionId === options.parentSessionId)
		.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || b.id.localeCompare(a.id))
		.slice(offset, offset + limit);
}

/**
 * 全体计数（与 `listPlans` 同过滤口径，但**不截断**）：`/api/hub` 的「一共多少」用它（清单 #9）。
 * 计划列表默认只给最近 20 个，读侧拿 `plans.length` 当总数会把 89 个计划写成 20 个。
 */
export async function countPlans(options: Omit<ListPlansOptions, 'limit' | 'offset'> = {}): Promise<number> {
	await ensurePlansLoaded();
	let count = 0;
	for (const plan of index!.values()) {
		if (options.parentSessionId && plan.parentSessionId !== options.parentSessionId) continue;
		count += 1;
	}
	return count;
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
 * 乐观锁（K19 起 `rev` **必传**）：返回这次写入声明的基版本，供落盘前再校验一次。
 *
 * 缺失不再「跳过校验」：那就是并发丢更新的入口——调用方各读同一份快照、各写各的，
 * 最后落盘的那份赢，其余连错误都收不到（现场 4 个并行 update 只有 1 个落盘）。
 * 所以缺 `rev` 直接拒，并把出路写进报文：先 `hub_plan read` 拿最新 rev 再改。
 */
function assertRev(plan: HubPlan, rev: number | undefined | null): number {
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

/**
 * 计划状态是**投影**：步骤生效状态推出来的（`recomputeStatus` 只在写入时刷一次）。
 *
 * 步骤自己也是投影：`status = 事实（任务 history → plan-progress）+ 判断（step.acceptance）`。
 * 所以每次写盘前都拿最新任务事实重算一遍，`recorded` 与 `derived` 不各说一套。
 */
async function syncProjection(plan: HubPlan): Promise<HubPlan> {
	const facts = await planTaskFacts(plan);
	for (const step of plan.steps) {
		step.status = deriveStepStatus(step, facts.statuses, facts.stepIds);
	}
	plan.status = recomputeStatus(plan);
	return plan;
}

/** 这一步名下任务（读侧统一口径：显式 `taskIds` 优先，空则回落任务侧扫描）。 */
async function tasksOfStep(plan: HubPlan, step: HubPlanStep): Promise<Task[]> {
	const facts = await planTaskFacts(plan);
	const tasks: Task[] = [];
	for (const id of stepTaskIds(step, facts.stepIds)) {
		const task = facts.tasks.get(id);
		if (task) tasks.push(task);
	}
	return tasks;
}

/** 一次读好的任务表（`id` → 任务）：进度投影的输入，去重后每个任务只查一遍。 */
export type TaskLookup = Map<string, Task>;

/**
 * 计划的任务事实（**读路径唯一入口**）：任务表 + 每步任务集合 + 状态表。
 *
 * 为什么要三份一起给：步骤的任务集合是「显式 `taskIds` ∪ 任务侧扫描」，
 * 派生（需要 id）、进度（需要任务）、树与对账（需要同一份 id）必须对齐，
 * 各写一份迟早会出现「同一任务同时 running 和 pending」。
 */
export interface PlanTaskFacts {
	/** `id` → 任务（显式 taskIds + 任务侧扫描到的）。 */
	tasks: TaskLookup;
	/** 每步的任务集合（`stepTaskIds` 的口径）。 */
	stepIds: StepTaskIndex;
	/** 上面所有任务的状态：派生的唯一输入。 */
	statuses: TaskStatusLookup;
}

/** 从任务表建任务侧扫描索引（纯计算，不碰盘）。 */
function factsOf(plan: HubPlan, tasks: TaskLookup): PlanTaskFacts {
	const stepIds = taskSideIndex(plan, [...tasks.values()]);
	const statuses: TaskStatusLookup = new Map();
	for (const step of plan.steps) {
		for (const id of stepTaskIds(step, stepIds)) {
			const task = tasks.get(id);
			if (task) statuses.set(task.id, task.status);
		}
	}
	return { tasks, stepIds, statuses };
}

/** 读一个计划的任务事实（`planTaskLookup` 一次读好任务）。 */
export async function planTaskFacts(plan: HubPlan): Promise<PlanTaskFacts> {
	return factsOf(plan, await planTaskLookup([plan]));
}

/**
 * 把计划依赖的任务一次读成 map（读路径共用）。
 *
 * 两笔来源缺一不可：
 *  - 任务侧：`task.planId` + `task.stepId`（`hub_spawn` 带 planId/stepId 时只写这里，计划上没痕迹）；
 *  - 计划侧：`step.taskIds`（主脑手绑的 / ad-hoc 计划写的）。
 *
 * 投影是纯函数，IO 只发生在这里：`/api/hub` 一次要吐几十个计划，
 * 让每个 step 各查一遍就是 N+1。缺的任务不放进来，投影按「没任务」降级。
 * 任务侧扫描走内存索引一次读（1000 上限，与 plan-tree 同口径：树是给人看的，不是分页接口）。
 */
export async function planTaskLookup(plans: readonly HubPlan[]): Promise<TaskLookup> {
	const out: TaskLookup = new Map();
	const planIds = new Set(plans.map((plan) => plan.id));
	const all = await listTasks({ limit: 1000 }).catch(() => [] as Task[]);
	for (const task of all) {
		if (task.planId && task.stepId && planIds.has(task.planId)) out.set(task.id, task);
	}
	for (const plan of plans) {
		for (const step of plan.steps) {
			for (const id of step.taskIds) {
				if (out.has(id)) continue;
				const task = await getTask(id).catch(() => undefined);
				if (task) out.set(task.id, task);
			}
		}
	}
	return out;
}

/** 一步的进度投影（纯函数 `stepProgress`）：没有可用任务事实 → `idle`。 */
function stepProgressOf(step: HubPlanStep, facts: PlanTaskFacts): StepProgress {
	const rows: Task[] = [];
	for (const id of stepTaskIds(step, facts.stepIds)) {
		const task = facts.tasks.get(id);
		if (task) rows.push(task);
	}
	return stepProgress(rows);
}

/** 计划级进度快照：`close.derivedAtClose` 的值必须来自它（不许手填）。 */
async function progressOfPlan(plan: HubPlan): Promise<PlanProgress> {
	const facts = await planTaskFacts(plan);
	const rows = plan.steps.map((step) => ({
		id: step.id,
		progress: stepProgressOf(step, facts),
		acceptance: step.acceptance,
	}));
	return planProgress(rows);
}

/**
 * 判断层**唯一写入口**：追加一条判断日志，并把 `acceptance` 重算成它的投影。
 *
 * 只能追加（append-only）：撤回判断 = 再调一次写一条新判断，绝不改写 / 删除旧条目。
 * `planRev` 是**本次写入后的计划 rev**（`savePlan` 会 +1），只做审计，不参与判断。
 */
export function appendJudgment(
	step: HubPlanStep,
	acceptance: PlanStepAcceptance,
	planRev: number,
	ref?: string,
): JudgmentEntry {
	const entry: JudgmentEntry = {
		at: acceptance.at,
		value: acceptance.state as PlanStepJudgmentValue,
		by: acceptance.by,
		...(acceptance.reason ? { reason: acceptance.reason } : {}),
		...(ref ? { ref } : {}),
		rev: Math.max(1, Math.trunc(planRev)),
	};
	step.judgments.push(entry);
	// acceptance 只是投影：永远 = 最后一条判断。
	step.acceptance = { ...acceptance, evidence: [...acceptance.evidence] };
	return entry;
}

/**
 * 判断层落库。rejected / waived 必写 reason（rejected 不说 = 「你不行，但我不说为什么」；
 * waived 不说 = 「这件事不做了」却没人知道为什么）；develop / merge 判 accepted 要有可核对的东西
 * （旧规则 `E_PLAN_EVIDENCE` 的延伸）。
 */
function buildAcceptance(
	state: Exclude<PlanStepAcceptanceState, 'pending'>,
	step: HubPlanStep,
	input: { reason?: string; acceptanceBy?: 'main' | 'user' },
	now: number,
	tasks: readonly Task[],
): PlanStepAcceptance {
	const reason = clip(String(input.reason ?? ''), 500);
	if (state === 'rejected' && !reason.trim()) {
		throw hubError('E_PLAN_ACCEPTANCE', `步骤 ${step.id} 判 rejected 要写 reason（到底要改什么）`);
	}
	if (state === 'waived' && !reason.trim()) {
		throw hubError('E_PLAN_WAIVED_REASON', `步骤 ${step.id} 判 waived 必须说明为什么不做（reason）`);
	}
	if (
		state === 'accepted' &&
		(step.kind === 'develop' || step.kind === 'merge') &&
		!step.evidence.length &&
		!step.note.trim()
	) {
		throw hubError(
			'E_PLAN_EVIDENCE',
			`步骤 ${step.id}（${step.kind}）判 accepted 要给证据（commit / 命令 / PR / merge commit）；至少写一条 note，没有可核对的东西就不要算过`,
		);
	}
	return {
		state,
		by: input.acceptanceBy === 'user' ? 'user' : 'main',
		at: now,
		// 判断基于哪一版事实：取这一名下任务 history 的最新 t。
		basedOnT: latestFactT(tasks),
		...(reason.trim() ? { reason } : {}),
		evidence: [...step.evidence],
	};
}

/** 验收工具用的入口（`hub_accept`）：只写目标 step 的判断，不碰别的字段。 */
export async function setStepAcceptance(
	planId: string,
	stepId: string,
	input: { state: 'accepted' | 'rejected'; by?: 'main' | 'user'; reason?: string; now?: number },
): Promise<HubPlan> {
	await ensurePlansLoaded();
	const current = index!.get(planId);
	if (!current) throw hubError('E_PLAN_NOT_FOUND', `计划不存在：${planId}`);
	if (isPlanClosed(current)) {
		// 不只说「只读」：主脑得知道接着干该走哪条路（清单 #15）。判断日志在已关闭的计划上不能再追加，
		// 但旧记录全留着（read 看得到 close / 判断 / 证据）——新计划用 supersedesPlanId 指过来。
		throw hubError(
			'E_PLAN_CLOSED',
			`计划 ${planId} 已关闭；关闭后一律只读（判断不能再追加）：要接着干请新开计划并用 supersedesPlanId 指过来；` +
				`要回看当时的结论用 hub_plan read plan=${planId}（close 里有 derivedAtClose 与 cleanup 快照）`,
		);
	}
	const now = input.now ?? Date.now();
	const plan: HubPlan = {
		...current,
		steps: current.steps.map((step) => ({
			...step,
			taskIds: [...step.taskIds],
			criteria: [...step.criteria],
			judgments: step.judgments.map((entry) => ({ ...entry })),
			acceptance: { ...step.acceptance, evidence: [...step.acceptance.evidence] },
		})),
	};
	const step = plan.steps.find((item) => item.id === stepId);
	if (!step) throw hubError('E_PLAN_STEP_NOT_FOUND', `计划 ${planId} 没有步骤：${stepId}`);
	// 判断只能追加：acceptance 是投影，由 appendJudgment 一并写。
	appendJudgment(step, buildAcceptance(input.state, step, input, now, await tasksOfStep(plan, step)), plan.rev + 1);
	plan.updatedAt = now;
	return savePlan(await syncProjection(plan));
}

/**
 * 主脑显式更新。步骤状态**不能手写**了（P3）：它由事实投影 + 判断（acceptance）算出来。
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
	// 状态是投影：手写会变成两个真相（主脑记一个、任务事实一个），一开始就不接受。
	if (input.status !== undefined) {
		throw hubError(
			'E_PLAN_DERIVED',
			`步骤状态不可手写：它由事实投影（任务 history → progress）+ 判断（acceptance）决定。` +
				`要表达「这一步过没过」用 acceptance=accepted|rejected（配 reason / evidence）；要绑任务用 taskId。`,
		);
	}
	if (input.override !== undefined) {
		throw hubError(
			'E_PLAN_OVERRIDE',
			`override 已停用（P3）：旧记录保留读取兼容，但不再接受新写入；判断请用 acceptance=accepted|rejected。`,
		);
	}
	// rev 必传（K19）：返回声明的基版本，落盘前在写队列里再核一次。
	const expectedRev = assertRev(current, input.rev);
	const now = Date.now();
	const plan: HubPlan = {
		...current,
		steps: current.steps.map((step) => ({
			...step,
			taskIds: [...step.taskIds],
			criteria: [...step.criteria],
			judgments: step.judgments.map((entry) => ({ ...entry })),
			acceptance: { ...step.acceptance, evidence: [...step.acceptance.evidence] },
		})),
		// 结构日志 append-only：先拷一份，追加时不动内存里的旧数组。
		structureLog: [...(current.structureLog ?? [])],
	};

	// 结构变更（P2）：`addStep` / `dropStep` 走同一个写入口（rev 锁 / 已关闭 / 所有权都在上面判过了）。
	// reason 必填：加步到「全 done 未关闭」的计划 = 重新打开范围；软删也要说清为什么。
	if (input.addStep !== undefined || input.dropStep !== undefined) {
		if (current.adhoc) {
			throw hubError(
				'E_PLAN_ADHOC_LOCKED',
				`计划 ${id} 是退役前的 adhoc 计划（自动补的归属），不能改结构：要长大请新建正式计划（可用 supersedes 指向它）`,
			);
		}
		const reason = clip(String(input.reason ?? ''), 500);
		if (!reason.trim()) {
			throw hubError(
				'E_PLAN_STRUCTURE',
				`改计划结构必须写 reason（${input.addStep !== undefined ? 'addStep' : 'dropStep'}）：` +
					'加 / 删步骤都会记进结构日志，说不清为什么就不许改',
			);
		}
		const by: 'main' | 'user' = input.acceptanceBy === 'user' ? 'user' : 'main';
		if (input.addStep !== undefined) {
			// 新 id 不得与已有步（含已移除步）冲突；dependsOn 只能指向已存在的步。违规 → E_PLAN_STRUCTURE。
			const added = buildAddedStep(
				current.delivery,
				input.addStep,
				now,
				plan.steps.map((step) => step.id),
			);
			plan.steps.push(added);
			plan.structureLog.push({ at: now, by, op: 'add', step: added.id, reason, rev: plan.rev + 1 });
		}
		if (input.dropStep !== undefined) {
			const stepId = String(input.dropStep).trim();
			const target = plan.steps.find((item) => item.id === stepId);
			if (!target) throw hubError('E_PLAN_STEP_NOT_FOUND', `计划 ${id} 没有步骤：${stepId}`);
			if (target.removed) {
				throw hubError('E_PLAN_STRUCTURE', `步骤 ${stepId} 已移除（${target.removed.reason}）；不能重复移除`);
			}
			const facts = await planTaskFacts(plan);
			// 做完的步不能删：删了就等于改写历史（判断日志还在，但「这一步存在过」被抹掉）。
			if (deriveStepStatus(target, facts.statuses, facts.stepIds) === 'done') {
				throw hubError(
					'E_PLAN_STEP_DONE',
					`步骤 ${stepId} 已经 done（派生值）：做完的步不能删；要表达「后面不做了」请用 acceptance=waived`,
				);
			}
			// 活任务还在路上：删了就等于把它从计划里丢掉（任务本身还在跑）。
			const live = stepTaskIds(target, facts.stepIds)
				.map((taskId) => facts.tasks.get(taskId))
				.filter((task): task is Task => Boolean(task))
				.filter((task) => !isTerminal(task.status));
			if (live.length) {
				throw hubError(
					'E_PLAN_STEP_BUSY',
					`步骤 ${stepId} 还有没收口的任务：${live.map((task) => `${task.id}(${task.status})`).join('、')}；` +
						'先等它收口（hub_accept / hub_cancel）再 dropStep',
				);
			}
			// 软删：只写 removed，judgments / evidence / 历史全部保留（关不掉账本）。
			target.removed = { at: now, by, reason };
			plan.structureLog.push({ at: now, by, op: 'drop', step: target.id, reason, rev: plan.rev + 1 });
		}
	}

	// 加 step 是**结构增长**：只读兼容退役前的 adhoc 计划——它是自动补的归属，不是主脑排的树，一律不长
	// （关闭 / 判断 / 证据照旧）。P0b 起不再产生新的 adhoc 计划，这条只剩读兼容。
	if (input.steps !== undefined) {
		if (current.adhoc) {
			throw hubError(
				'E_PLAN_ADHOC_LOCKED',
				`计划 ${id} 是退役前的 adhoc 计划（自动补的归属），不能加步骤：要长大请新建正式计划（可用 supersedes 指向它）`,
			);
		}
		if (!Array.isArray(input.steps) || !input.steps.length) {
			throw hubError('E_PLAN_STEP', '追加步骤不能为空');
		}
		plan.steps.push(...buildSteps(current.delivery, input.steps, now, current.steps.map((step) => step.id)));
	}
	if (input.planStatus !== undefined) {
		if (!isPlanStatus(input.planStatus)) throw hubError('E_PLAN_STATUS', `未知计划状态：${input.planStatus}`);
		plan.status = input.planStatus;
	}
	if (input.step) {
		const step = plan.steps.find((item) => item.id === input.step);
		if (!step) throw hubError('E_PLAN_STEP_NOT_FOUND', `计划 ${id} 没有步骤：${input.step}`);
		if (input.taskId !== undefined) {
			if (input.taskId !== null && !isTaskId(input.taskId)) throw hubError('E_PLAN_TASK', `任务 id 不合法：${input.taskId}`);
			// 写入只写 taskIds；taskId 是兼容视图（= taskIds[0]）。
			step.taskIds = input.taskId ? [input.taskId] : [];
			step.taskId = step.taskIds[0] ?? null;
		}
		if (input.evidence !== undefined) step.evidence = stringList(input.evidence, 20, 300);
		if (input.note !== undefined) step.note = clip(String(input.note), 1000);
		if (input.criteria !== undefined) step.criteria = stringList(input.criteria, 10, 200);
		if (input.verify !== undefined) step.verify = clip(String(input.verify), 500);
		if (input.acceptance !== undefined) {
			const state = normalizeAcceptanceState(input.acceptance);
			if (state !== 'accepted' && state !== 'rejected' && state !== 'waived') {
				throw hubError(
					'E_PLAN_ACCEPTANCE',
					`acceptance 只能是 accepted / rejected / waived：收到 ${String(input.acceptance)}`,
				);
			}
			// 判断只能追加：acceptance 是投影，由 appendJudgment 一并写。
			appendJudgment(step, buildAcceptance(state, step, input, now, await tasksOfStep(plan, step)), plan.rev + 1);
		}
	} else if (
		input.taskId !== undefined ||
		input.evidence !== undefined ||
		input.note !== undefined ||
		input.criteria !== undefined ||
		input.acceptance !== undefined ||
		input.verify !== undefined
	) {
		throw hubError('E_PLAN_STEP', '更新步骤字段时必须给 step');
	}
	plan.updatedAt = now;
	const synced = await syncProjection(plan);
	// 计划级手写状态是旧通道（P3 只管步骤）：显式写了就以它为准，其余时候一律投影。
	if (input.planStatus !== undefined) synced.status = input.planStatus;
	return savePlan(synced, expectedRev);
}

/** 每步的进度投影（读路径用：`hub_plan read` 把 done / 跑 / 待验收计数摆出来）。 */
export async function planStepProgress(plan: HubPlan): Promise<Map<string, StepProgress>> {
	const facts = await planTaskFacts(plan);
	const out = new Map<string, StepProgress>();
	for (const step of plan.steps) out.set(step.id, stepProgressOf(step, facts));
	return out;
}

/** 计划绑定的任务状态：派生值的唯一输入（`read` 与 `close` 共用）。 */
export async function planTaskStatuses(plan: HubPlan): Promise<TaskStatusLookup> {
	return (await planTaskFacts(plan)).statuses;
}

/** 当前派生值（需要读任务）。关计划时把它当**事实**记下。 */
export async function currentDerivedStatus(plan: HubPlan): Promise<PlanStatus> {
	const facts = await planTaskFacts(plan);
	return planDerivedStatus(plan, facts.statuses, facts.stepIds).status;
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
 *
 * P4 起 close **承担清理**：先派生该计划名下的资源账（`plan-resources.ts`），
 *  - 资源已空（或 `resourcesWaived`）→ cleanup 步按事实自动 skipped；
 *  - 非空 → 能删的删掉（worktree / 已并入的本地 + 远端分支 / 会话归档），
 *    删不掉或判不了的仍然拒绝关闭（`E_PLAN_RESOURCES`，逐条列树 / 分支与原因）；
 *  - 清什么落 `close.cleanup` 快照（事实，不是任务）；`dryRun` 只报账不动手。
 * 三种 outcome（done / blocked / cancelled）一视同仁：放弃也要收摊。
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
	// rev 必传（K19）：close 与 update 同一把锁，落盘前在写队列里再核一次。
	const expectedRev = assertRev(current, input.rev);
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
	const now = input.now ?? Date.now();
	// 资源不清的豁免（P4）：跟步骤 waived 同一条规矩 —— 决定不做必须说为什么。
	const waiverInput = input.resourcesWaived ?? null;
	const waivedReason = waiverInput ? clip(String(waiverInput.reason ?? ''), 500) : '';
	if (waiverInput && !waivedReason.trim()) {
		throw hubError(
			'E_PLAN_WAIVED_REASON',
			`resourcesWaived 必须写 reason：决定不清资源要说为什么（跟步骤 waived 同一条规矩），例如 "树留给下一个计划接着用"`,
		);
	}
	// 资源账（P4）：close 承担清理。先派生 —— cleanup 步的「跳过」是**事实**（资源已空），
	// 不需要人再下一条判断；资源非空且没豁免才走 ④。
	const tasks = await listTasks({ limit: 100_000 });
	const ledger = await loadPlanResourceLedger({ planId: id, plan: current, tasks, deps: input.resourceDeps });
	const steps = current.steps.map((step) => ({
		...step,
		taskIds: [...step.taskIds],
		criteria: [...step.criteria],
		judgments: step.judgments.map((entry) => ({ ...entry })),
		acceptance: { ...step.acceptance, evidence: [...step.acceptance.evidence] },
	}));
	const settledForClose = ledger.blocking.length === 0 || Boolean(waivedReason);
	/** cleanup 步按事实记一条 waived：生效状态变 skipped，不需要人再下判断。 */
	const skipCleanupSteps = (reason: string) => {
		for (const step of steps) {
			if (step.kind !== 'cleanup') continue;
			// 已移除的步不参与 close：不补判断（补判断等于给已移除的步续命）。
			if (step.removed) continue;
			const draft = { ...current, steps };
			if (effectiveAcceptance(draft, step.id).state !== 'pending') continue;
			appendJudgment(
				step,
				{ state: 'waived', by: 'system', at: now, basedOnT: 0, reason, evidence: [] },
				current.rev + 1,
			);
		}
	};
	if (settledForClose) {
		skipCleanupSteps(
			waivedReason
				? `资源账不挡 close（${waivedReason}）：cleanup 步按事实跳过`
				: '资源账已空：cleanup 步按事实跳过（系统按事实记录，不需要人下判断）',
		);
	}
	const draft: HubPlan = { ...current, steps };
	// `dryRun`：只报账。删什么 / 跳过什么 / 为什么跳过都摆出来，但不删、不关。
	if (input.dryRun) throw hubError('E_PLAN_CLOSE_DRYRUN', resourceDryRunText(ledger));
	// ① 关计划 = 每个 step 都有**终态判断**（accepted / rejected / waived）：计划级 pending 等于「没人说它过没过」。
	// 判断以 append-only 日志为真相：走 `effectiveAcceptance`，不要直接读投影列。
	// cleanup 步**不参与**这条：它的完成条件就是资源账（④），资源非空时该报 E_PLAN_RESOURCES 而不是逼人下判断。
	// 已移除（软删）的步也不参与：它已经不在范围内了，历史判断原样留着。
	const pending = steps.filter(
		(step) => !step.removed && step.kind !== 'cleanup' && effectiveAcceptance(draft, step.id).state === 'pending',
	);
	if (pending.length) {
		throw hubError(
			'E_PLAN_ACCEPTANCE',
			`还有步骤没下判断（acceptance=pending）：${pending.map((step) => step.id).join('、')}；` +
				`逐个 hub_plan update step=<id> acceptance=accepted|rejected|waived（rejected / waived 要写 reason）再关计划 ${id}`,
		);
	}
	// ② 事实层还开着（running / reported）就不能关：稿子还在路上，收口等于把它丢了。
	const statuses = await planTaskStatuses(current);
	const openTasks = [...statuses.entries()].filter(([, status]) => status === 'running' || status === 'reported');
	if (openTasks.length) {
		throw hubError(
			'E_PLAN_OPEN_TASKS',
			`还有任务在跑 / 待验收：${openTasks.map(([taskId, status]) => `${taskId}(${status})`).join('、')}；先等它收口（hub_accept / hub_cancel）再关计划 ${id}`,
		);
	}
	// ③ 子计划还没终态的不能越过。
	const openChildren = [...index!.values()].filter((plan) => plan.parentPlanId === id && !isPlanClosed(plan));
	if (openChildren.length) {
		throw hubError(
			'E_PLAN_OPEN_CHILDREN',
			`子计划还没终态：${openChildren.map((plan) => plan.id).join('、')}；先关子计划（或它们自己关）再关父计划 ${id}`,
		);
	}
	// ④ 资源账 + 清理：免清理就走 skip 快照；否则能删的删掉，删不掉 / 判不了的一律拒绝关闭
	// （不能「删不掉就算成功」）。三种 outcome 一视同仁：放弃也要收摊。
	let cleanup: PlanCleanupSnapshot;
	const planJudgments: PlanJudgmentEntry[] = (current.judgments ?? []).map((entry) => ({ ...entry }));
	if (waivedReason) {
		const result = await cleanupPlanResources({
			planId: id,
			plan: current,
			tasks,
			ledger,
			waivedReason,
			deps: input.resourceDeps,
		});
		cleanup = result.snapshot;
		planJudgments.push({
			at: now,
			kind: 'resources-waived',
			value: 'waived',
			by,
			reason: waivedReason,
			rev: current.rev + 1,
		});
	} else if (ledger.blocking.length) {
		const result = await cleanupPlanResources({ planId: id, plan: current, tasks, ledger, deps: input.resourceDeps });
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
	// 事实快照必须来自进度层投影（`plan-progress.ts`），不许手填、也不许拿记录状态冒充。
	// 用 `draft`：cleanup 步按事实记的 waived 也要算进去，否则关闭那一刻的进度会停在 idle。
	const derivedAtClose = await progressOfPlan(draft);
	return savePlan(
		{
			...current,
			steps,
			judgments: planJudgments,
			close: {
				outcome: input.outcome,
				reason,
				evidence: stringList(input.evidence, 20, 300),
				derivedAtClose,
				cleanup,
				by,
				at: now,
			},
			updatedAt: now,
		},
		expectedRev,
	);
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
		const facts = await planTaskFacts(plan);
		const derived = planDerivedStatus(plan, facts.statuses, facts.stepIds);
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

/**
 * 视图投影。`step.progress` 由 `plan-progress.ts` 从任务 history 投影，`step.acceptance` 是持久字段；
 * `/api/hub`、`hub_plan read`、tree API 必须用**同一套**投影，别在视图里另写一份算法。
 *
 * `tasks` 传一次读好的任务表（`planTaskLookup`）：不传就按「没有任务」降级成 `idle`——
 * 同步调用点（SSE 事件）不因此去查盘。传了的话，每步的任务集合仍走 `stepTaskIds`：
 * 显式 `taskIds` 优先，空则用任务表里的 `planId`/`stepId` 扫描结果。
 */
export function planView(plan: HubPlan, tasks: TaskLookup = new Map()): PlanView {
	// 已移除（软删）的步不进完成度分母：它已经不在范围内了（历史仍在 steps 里，带 removed）。
	const live = plan.steps.filter((step) => !step.removed);
	const done = live.filter((step) => step.status === 'done' || step.status === 'skipped').length;
	const facts = factsOf(plan, tasks);
	return {
		...plan,
		structureLog: (plan.structureLog ?? []).map((entry) => ({ ...entry })),
		steps: plan.steps.map((step) => ({
			...step,
			taskIds: [...step.taskIds],
			...(step.override ? { override: { ...step.override } } : {}),
			dependsOn: [...step.dependsOn],
			criteria: [...step.criteria],
			judgments: step.judgments.map((entry) => ({ ...entry })),
			acceptance: { ...step.acceptance, evidence: [...step.acceptance.evidence] },
			...(step.removed ? { removed: { ...step.removed } } : {}),
			evidence: [...step.evidence],
			progress: stepProgressOf(step, facts),
		})),
		progress: { done, total: live.length },
		closed: isPlanClosed(plan),
	};
}

export async function listPlanViews(options: ListPlansOptions = {}): Promise<PlanView[]> {
	const plans = await listPlans(options);
	// 任务只读一遍：每个 step 各查一遍是 N+1（/api/hub 一次吐几十个计划）。
	const tasks = await planTaskLookup(plans);
	return plans.map((plan) => planView(plan, tasks));
}
