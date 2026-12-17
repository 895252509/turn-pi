/**
 * 任务 fold：**事件日志 → 视图**。纯函数，零 IO、零 env。
 *
 * P1 最小核心（`docs/plan_hub-minimal.md` §A）之后的模型：
 *  - 存储只有一份：`runtime/hub/tasks/<taskId>.jsonl` —— 事件（谁在什么时候做了什么），一行一条、只追加；
 *  - **公开状态 7 个**：`queued / running / waiting / reported / done / failed / cancelled`；
 *  - `closing`（收尾流水线中）与 `interrupted`（重启待续跑）是**内部标记**：公开仍是 `running` / `waiting`；
 *  - 等待语义 = `waitingFor{by, action, reason?, ref?}`（旧的 debt/exec/outcome 三元组与 waitingOn 已删）；
 *  - 事件收敛为 **11 种**（§A.3）；append-only 日志不变。
 *
 * 状态、等待、内部标记、用量**一律不落盘**，每次读都从事件日志现算——只有 fold 的输出。
 *
 * 非法序列的判定也在这里：fold 遇到「这个情形下不认识的事件」直接抛 `E_EVENT_ORDER`，
 * 存储侧据此拒绝写入（`task-store.ts` 的 `appendTaskEvents` 先 fold 再落盘）。
 * 因此系统里**没有**「状态机白名单表」这种东西——表就是下面这句：事件顺序（`ALLOWED`）。
 */
import { clip, hubError, lineNumberAt, oneOf } from './util.ts';

/* ------------------------------------------------------------------ 枚举 */

/** 谁推进了这条事件：系统 / 干活的那班 / 主脑 / 人；`migrated` 只由迁移脚本翻译出来。 */
export type TaskEventBy = 'system' | 'worker' | 'main' | 'user' | 'migrated';

/** 落地结果（终态名 = 终态 outcome）。 */
export type TaskFinal = 'done' | 'failed' | 'cancelled';

/** 作业结论（worker 交卷时自述的那一栏，跟状态机无关）。 */
export type TaskOutcome = 'done' | 'partial' | 'blocked' | 'failed';

/**
 * 公开状态（7 个）。不落盘，由事件推出来；web / 回归 / 文案读它，判逻辑读
 * `waitingFor` / `closing` / `interrupted` 与 `isTerminal` 等问 fold 的函数。
 */
export const TASK_SITUATIONS = ['queued', 'running', 'waiting', 'reported', 'done', 'failed', 'cancelled'] as const;

export type TaskSituation = (typeof TASK_SITUATIONS)[number];

export function isTaskSituation(value: unknown): value is TaskSituation {
	return oneOf(TASK_SITUATIONS, value);
}

/** 终态清单：`done / failed / cancelled`。 */
export const TASK_FINAL_STATUSES: readonly TaskSituation[] = ['done', 'failed', 'cancelled'];

/** 谁该动手（§A.4）：主脑（send/answer/forward）、用户（决策）、执行者（等子任务/外部）、系统（续跑/收尾/对账）。 */
export type WaitingBy = 'main' | 'user' | 'system' | 'worker';

/**
 * 等待语义（§A.4）：非终态且「在等谁做什么」时的机器可读形式。
 * `action` 常用值：`send`（暂停恢复）/ `answer`（决策）/ `decide`（外部依赖/阻塞）/
 * `fix`（校验不过）/ `resume`（重启续跑）/ `merge` / `cleanup`（收尾）。
 */
export interface TaskWaitingFor {
	by: WaitingBy;
	action: string;
	reason?: string;
	ref?: string;
	/** 进入等待的时刻（fold 现算：产生这次等待的事件时间戳；UI 拿它算「已等多久」）。 */
	since?: number;
}

/* ------------------------------------------------------------------ 输入形状 */

/** 用量：`tokens` 为 null = 还没有可信数字（不拿上下文占用冒充）。 */
export interface TaskUsage {
	tokens: number | null;
	calls: number;
	input?: number | null;
	output?: number | null;
	cacheRead?: number | null;
	cacheWrite?: number | null;
}

export interface TaskEvidence {
	kind: 'file' | 'cmd' | 'url' | 'session';
	ref: string;
	line?: number;
	contains?: string;
}

/** 交卷正文（`hub_report` 写的那一份）。 */
export interface TaskResult {
	outcome: TaskOutcome;
	did: string;
	how: string;
	pitfalls: string[];
	tools: string[];
	evidence: TaskEvidence[];
	/** 经验候选（§D.2）：只在 accept→done / failed 终态由服务端落进 experience.jsonl。 */
	lessons?: string[];
	cost?: { tokens?: number; ms?: number };
	warning?: string;
	late?: boolean;
}

export type IsolationMode = 'worktree' | 'shared';
export type TaskDelivery = 'git' | 'shared';
export type TaskStage = 'develop' | 'merge' | 'cleanup';

/** 这个任务到底在哪儿跑、为什么。 */
export interface TaskIsolation {
	mode: IsolationMode;
	reason: string;
	write: boolean;
	blockedBy?: string | null;
}

/** 收尾里某一步尚未消费/已绑定的人选答复（跨决策批次、跨重启保留，只交给对应步骤）。 */
export interface ClosingPendingPick {
	optionIds: string[];
	text?: string;
	/** 这次选择来自哪一批决策（审计 / 区分过期答复，不靠选项名猜）。 */
	batchId?: string;
}

/** 收尾里一次进行中的委托：关联父任务、步骤与已建子任务，重启后据此复用而不重复派工。 */
export interface ClosingDelegation {
	/** 哪一步需要执行者。 */
	step: string;
	/** 本轮委派标识（父任务内唯一，防止把别的同树/同名任务当成这次委派）。 */
	id: string;
	/** 已创建的子任务 id；在子任务发出首条 prompt 之前落盘。 */
	childTaskId?: string | null;
}

/** 收尾等待的持久控制语义：步骤答复、人工处理标记、develop 的 merge 欠账依据。 */
export interface ClosingPending {
	/** 按收尾步骤名保存的选择；步骤真正跑过（abandon 例外保持幂等）后消费。 */
	picks: Record<string, ClosingPendingPick>;
	/** 某一步返回 blocked（人工处理）时的证据：步骤名 + 等人工时写下的原因。 */
	manual?: { step: string; reason?: string };
	/** develop 任务已因合法 merge 欠账把 merge 放进本次收尾，后续重跑不能悄悄裁掉。 */
	mergeRequired?: boolean;
	/** 进行中的收尾委托（未解除前重启复用 / 安全等待，不重复派发或继续合并删树）。 */
	delegation?: ClosingDelegation;
}

/**
 * 事件里能带的「非状态事实」：只收纯字段，不允许出现状态 / 时间线（那些是事件本身）。
 * `status` / `closing` / `interrupted` / `closed` / `closedAt` / `sessionId` 不在这里：
 * 写侧见到直接拒收（`task-format.ts` 的 `TASK_PATCH_FORBIDDEN`）。
 * 旧的 `budget` / `budgetFlags` / `pause*` / `waitingOn` 已随模型删除。
 */
export interface TaskPatch {
	title?: string;
	/** 派活者（会话 / 父任务 / 岗位）；`hub_spawn` 建任务时写，脏数据修复时也能改。 */
	parent?: { sessionId: string; taskId?: string | null; agent?: string | null; domain?: string | null };
	/** 计划归属（`hub_spawn` 建任务时写；测试 / 回填可以补绑）。 */
	planId?: string | null;
	stepId?: string | null;
	delivery?: TaskDelivery;
	stage?: TaskStage;
	error?: string | null;
	rejects?: number;
	nudgedAt?: number | null;
	inboxedAt?: number | null;
	staleAt?: number | null;
	timerAttached?: boolean | null;
	/** 老任务盘上没有 `timerAttached`；迁移时用它声明「这一单的计时状态是知道的 / 不知道的」。 */
	timerTracked?: boolean;
	isolation?: TaskIsolation;
	worktreeId?: string | null;
	/** 等待语义可以补写（例如把 action 从 decide 修成 send）；`closing` / `interrupted` 布尔只能由事件写。 */
	waitingFor?: TaskWaitingFor | null;
	result?: TaskResult | null;
	activeMs?: number;
	/** 迁移用：直接声明起点（旧文件里的 `startedAt`）。 */
	startedAt?: number | null;
	/** 收尾等待/选择的持久控制语义；不改情形，只给收尾驱动跨批次/重启使用。 */
	closingPending?: ClosingPending | null;
}

/* ------------------------------------------------------------------ 事件 */

interface EventBase {
	/** 事件时间（ms）。 */
	at: number;
	by: TaskEventBy;
	/** 「因为什么」（`process-restart` / `turn#12` / PR URL…）。 */
	ref?: string;
	/** 主脑 / 人的显式动作必须给原因。 */
	reason?: string;
}

/** 建任务：整份识别信息只在这里出现一次，后面的事件都只是「做了什么」。初始 `queued`。 */
export interface CreatedEvent extends EventBase {
	kind: 'created';
	/**
	 * 事件日志的**版本标记**：P1 起新代码建任务时写 `v: 2`（迁移脚本 `--yes` 重写时同样补写）。
	 * 迁移只跳过带 `v:2` 的文件——旧日志无论 kind 名称是否与新模型重合，一律走旧格式翻译，
	 * 不靠「翻译后 fold 能过」猜新旧（复审四的歧义修法）。与 `TaskView.v`（视图形状版本）无关。
	 */
	v?: number;
	/** 任务 id（= 文件名；fold 从这一行读出 id，不从文件名猜）。 */
	id: string;
	goal: string;
	title?: string;
	agent: string;
	parentSessionId: string;
	parent?: { taskId?: string | null; agent?: string | null; domain?: string | null };
	/** 系统内部班次（如定时记忆压缩）：默认不列出、不占 maxLive、report 后 system 自动 accept。 */
	internal?: boolean;
	depth?: number;
	delivery?: TaskDelivery;
	/** 派单显式声明了 git 交付信号；缺省/false = 仅按工作区与工具推断，不能当作代码交付注入交付技能。 */
	deliveryExplicit?: boolean;
	stage?: TaskStage;
	planId?: string | null;
	stepId?: string | null;
	workspaceId?: string | null;
	worktreeId?: string | null;
	isolation?: TaskIsolation;
	sessionId?: string | null;
}

/** 起跑（派活）：`queued→running` / 打回 `reported→running`。 */
export interface StartedEvent extends EventBase {
	kind: 'started';
	sessionId?: string | null;
}

/**
 * 进入等待（§A.2 / §A.3）：`running→waiting`，必带 `waitingFor`。
 * 旧 `froze`（暂停）/ `asked`（交棒）/ `blocked`（挂住）/ `budget_exhausted`（预算烧完）都收敛到这里。
 */
export interface WaitingEvent extends EventBase {
	kind: 'waiting';
	waitingFor: TaskWaitingFor;
	/** 关联的决策 / 请求 id（旧 `asked.requestId` 的归宿）。 */
	requestId?: string;
	evidence?: TaskEvidence[];
}

/**
 * 恢复（`waiting→running`）：`hub_send`（`action=send`）、答案到达（`action=answer`）、
 * 重启续跑、外部依赖解除。`ref` 记恢复来源；旧 `thawed/answered/unblocked/budget_granted/resumed` 都收敛到这里。
 *
 * `lostMs` = **这次重启丢掉多少没结算的计时**（ms，那一段没进 `activeMs`）。口径与锚点见
 * `server/hub/task-store.ts` 的 `lostMsOf`。两条写死：
 *  - **不进 facts、不参与投影**：它只是留给对账的审计值；fold 的 `case 'resumed'` 故意不碰它。
 *  - **不知道就 `null`，绝不写 0**：字段缺省 = 历史事件没记（同样按「不知道」读），不补写历史行。
 */
export interface ResumedEvent extends EventBase {
	kind: 'resumed';
	lostMs?: number | null;
	/** 排队期被级联暂停的任务恢复时会新建会话：`resumed` 带上新 sessionId（旧事件没有这个字段）。 */
	sessionId?: string | null;
}

/** 交卷（`hub_report`）。终态之后才到的记 `late`，不改结果。 */
export interface ReportedEvent extends EventBase {
	kind: 'reported';
	outcome?: TaskOutcome;
	did: string;
	how: string;
	pitfalls: string[];
	tools: string[];
	evidence: TaskEvidence[];
	cost?: { tokens?: number; ms?: number };
	lessons?: string[];
	warning?: string;
	late?: boolean;
}

/** 收尾流水线推进（每步一条）：置内部标记 `closing=true`，**公开仍是 `running`**。 */
export interface ClosingEvent extends EventBase {
	kind: 'closing';
	stage: TaskStage | string;
}

/** 落地（终态）。 */
export interface ClosedEvent extends EventBase {
	kind: 'closed';
	outcome: TaskFinal;
}

/**
 * 会话丢了（进程重启 / 会话文件没了）：置内部标记 `interrupted=true`，对外 `waiting`
 * （`waitingFor{by:'system', action:'resume'}`）。
 */
export interface SessionLostEvent extends EventBase {
	kind: 'session_lost';
	ref: string;
}

/**
 * 用量（事实，不是状态）。
 * `tokens: null` = 这一跳只测到了调用次数 / 明细，没有可信总数——**不能借 `Number(null) === 0`
 * 写成 0**（「没测到」和「测到 0」是两件事，metrics 的均值口径就靠这个区分）。
 */
export interface UsageEvent extends EventBase {
	kind: 'usage';
	tokens: number | null;
	calls: number;
	input?: number | null;
	output?: number | null;
	cacheRead?: number | null;
	cacheWrite?: number | null;
}

/** 一轮开始 / 结束（`activeMs` 的记账点；`activeMs` 只累计轮次）。 */
export interface TurnEvent extends EventBase {
	kind: 'turn';
	phase: 'start' | 'end';
}

/** 其它纯字段变更（提醒、收件箱、打回次数、隔离、等待语义修正…）。 */
export interface PatchedEvent extends EventBase {
	kind: 'patched';
	fields: TaskPatch;
}

export type TaskEvent =
	| CreatedEvent
	| StartedEvent
	| WaitingEvent
	| ResumedEvent
	| ReportedEvent
	| ClosingEvent
	| ClosedEvent
	| SessionLostEvent
	| UsageEvent
	| TurnEvent
	| PatchedEvent;

export type TaskEventKind = TaskEvent['kind'];

export const TASK_EVENT_KINDS: readonly TaskEventKind[] = [
	'created',
	'started',
	'waiting',
	'resumed',
	'reported',
	'closing',
	'closed',
	'session_lost',
	'usage',
	'turn',
	'patched',
];

export function isTaskEventKind(value: unknown): value is TaskEventKind {
	return oneOf(TASK_EVENT_KINDS, value);
}

/** 事实事件：不改变情形，随时可以追加（`usage` / `turn` / `patched`）。 */
export const FACT_EVENT_KINDS: readonly TaskEventKind[] = ['usage', 'turn', 'patched'];

/* ------------------------------------------------------------------ 顺序表 */

/**
 * 每个公开状态下**认识**的状态事件。表外的组合 = `E_EVENT_ORDER`（不猜、不静默忽略）。
 * 事实事件（`usage` / `turn` / `patched`）不在表里——它们不推情形，任何时候都能追加。
 *
 * 与旧 12 情形的差别：`paused/blocked/exhausted` 并入 `waiting`、`closing` 并入 `running`、
 * `interrupted` 并入 `waiting`（`closing.ts`/`decisions` 等调用点按 `waitingFor` / 内部标记细分）。
 */
const ALLOWED: Record<TaskSituation, readonly TaskEventKind[]> = {
	// 刚建好：等系统起会话；起身失败 / 建了没起就是 closed。
	// 级联暂停可以把还在排队的后代直接转 waiting（§A.4）；已 waiting 的后代不动。
	queued: ['started', 'waiting', 'session_lost', 'closed'],
	// 做着的：`waiting` = 暂停 / 交棒 / 阻塞；`resumed` = 进程重启后原地接着跑（能恢复就不先记 session_lost）。
	running: ['waiting', 'reported', 'closing', 'resumed', 'session_lost', 'closed'],
	// 等待中：恢复（resumed）、启动补记账成 reported、会话又丢一次、直接落地。
	waiting: ['resumed', 'reported', 'session_lost', 'closed'],
	// 已交卷：可重复交卷（最后一次为准）、可打回重做（started）、可收尾（closing）、可放弃。
	reported: ['reported', 'started', 'closing', 'session_lost', 'closed'],
	// 终态之后只认「迟到的交卷」（记下来但不改结果）与事实事件。
	done: ['reported'],
	failed: ['reported'],
	cancelled: ['reported'],
};

/** 当前情形下认识的状态事件（不含事实事件）。 */
export function allowedEvents(situation: TaskSituation): readonly TaskEventKind[] {
	return ALLOWED[situation];
}

/**
 * 落地（`closed`）能落成什么：**同一个「落地」事件，允许的结果跟情形有关**。
 *
 * - `done` 只从「收尾流水线在跑」（`running` 且 `closing=true`）来：没人验收过就写 done 都是假话
 *   （§A.2「仅 hub_accept 通过的收尾流水线」）；
 * - `failed` 从任何「活着的」情形都能来（建了没起就失败、等待中判死、交卷失败…）；
 * - `cancelled` 任何非终态都能来（§A.2「任意非终态 → 终态」）。
 */
const CLOSED_ALLOWED: Record<TaskSituation, readonly TaskFinal[]> = {
	queued: ['failed', 'cancelled'],
	running: ['done', 'failed', 'cancelled'],
	waiting: ['failed', 'cancelled'],
	reported: ['failed', 'cancelled'],
	done: [],
	failed: [],
	cancelled: [],
};

/** `closed(done)` 还要求收尾标记已置位（`closing` 事件先走）。 */
export interface EventContext {
	/** 当前内部标记 `closing`（决定 `closed(done)` 合不合法）。 */
	closing?: boolean;
}

/**
 * 顺序表里认不认识这个组合（存储侧拒绝写入前先用它给一句人话）。
 * `closed` 还要看落成什么（`CLOSED_ALLOWED`）与收尾标记：`done` 只从 `closing=true` 的 `running` 来。
 */
export function eventAllowed(situation: TaskSituation, kind: TaskEventKind, outcome?: string, ctx: EventContext = {}): boolean {
	if (FACT_EVENT_KINDS.includes(kind)) return true;
	if (!allowedEvents(situation).includes(kind)) return false;
	// 收尾流水线在跑（closing=true，公开状态 running）时不收 `reported`：
	// 交卷只能发生在验收之前；收尾中再交卷会造出「待验收 + 收尾中」的矛盾现场（旧 fold 的
	// ALLOWED.closing 也不含 reported）。终态后的迟到交卷不受影响（closed 已把标记清掉）。
	if (kind === 'reported' && ctx.closing === true) return false;
	if (kind === 'closed') {
		const final = outcome as TaskFinal;
		if (!CLOSED_ALLOWED[situation].includes(final)) return false;
		if (final === 'done' && ctx.closing !== true) return false;
	}
	return true;
}
/* ------------------------------------------------------------------ 视图 */

/** 依据行：一条事件在 `.jsonl` 里的位置 + 它决定了哪一维。 */
export interface TaskFactRef {
	/** 行号（1 起；空行不算）。 */
	event: number;
	kind: TaskEventKind;
	/** 这条事件决定了什么：`status`（情形）/ `outcome`（落地）。 */
	effect: string;
}

/** 审计视图：现在这个情形 / 落地由**哪几行**决定。 */
export interface TaskWhy {
	facts: TaskFactRef[];
	/** 一句话：谁欠谁什么、凭什么（人话，能直接贴进 read / UI）。 */
	summary: string;
}

/** history 的一条：一次情形变化（公开 7 状态之一）。 */
export interface TaskHistoryEntry {
	t: number;
	s: TaskSituation;
	by: TaskEventBy;
	ref?: string;
	reason?: string;
}

/** history 保留的条数上限：只留最近 20 条，但永远留着第 1 条（知道从哪来）。 */
export const HISTORY_LIMIT = 20;

/**
 * fold 的输出：一次读的全部信息（`/api/hub`、`hub_status`、计划进度共用）。
 *
 * 字段分三类，别混：
 *  1. **身份**（created 事件）：id / goal / agent / parent / planId / stepId / 隔离 …；
 *  2. **投影**（status / waitingFor / closing / interrupted / 计时）——全部现算，盘上没有；
 *  3. **事实**（usage / 结果 / 提醒）——由对应事件带上来。
 */
export interface TaskView {
	v: 1;
	id: string;
	title: string;
	goal: string;
	/** 公开状态（7 个）：由事件推出来，不落盘。 */
	status: TaskSituation;
	agent: string;
	sessionId: string | null;
	parent: { sessionId: string; taskId: string | null; agent: string | null; domain: string | null };
	/** 系统内部班次（定时记忆压缩）：默认 listTasks/hub_status 不列，不占 maxLive。 */
	internal: boolean;
	depth: number;
	delivery: TaskDelivery;
	deliveryExplicit: boolean;
	stage: TaskStage;
	planId: string | null;
	stepId: string | null;
	workspaceId: string | null;
	worktreeId: string | null;
	isolation: TaskIsolation;
	/** 在等谁做什么；null = 不在等（起跑前 / 在跑 / 已交卷 / 已落地）。 */
	waitingFor: TaskWaitingFor | null;
	/** 内部标记：收尾流水线中（公开仍是 `running`）。 */
	closing: boolean;
	/** 内部标记：被重启打断、待续跑（公开仍是 `waiting`，`waitingFor.by='system'`）。 */
	interrupted: boolean;
	/** 收尾等待的持久控制语义（旧日志缺省为空，不猜历史选择）。 */
	closingPending: ClosingPending;
	createdAt: number;
	updatedAt: number;
	/** 情形变化的时间线（最近 `HISTORY_LIMIT` 条，首条常驻）。 */
	history: TaskHistoryEntry[];
	startedAt: number | null;
	activeMs: number;
	turnStartedAt: number | null;
	timerAttached: boolean | null;
	timerTracked: boolean;
	endedAt: number | null;
	usage: TaskUsage;
	rejects: number;
	result: TaskResult | null;
	/** `result` 是不是本轮（最近一次 `started` 之后）的交卷；返工后旧报告保留为事实，但不算待验收。 */
	resultFresh: boolean;
	inboxedAt: number | null;
	nudgedAt: number | null;
	error: string | null;
	staleAt: number | null;
	/** 依据行：哪几条事件决定了当前情形 / 落地。 */
	why: TaskWhy;
	/** 日志里有几行有效事件（含事实事件）。 */
	events: number;
}

/** 对外名字：`Task` 就是 fold 出来的视图（读侧只有这一种形状）。 */
export type Task = TaskView;

/* ------------------------------------------------------------------ 派生标签 */

/** 任务列表里的一行字：取目标第一行，截断；没有目标才用占位。 */
export function deriveTitle(goal: string): string {
	const first = String(goal ?? '')
		.split('\n')
		.map((line) => line.trim())
		.find(Boolean);
	return clip(first ?? '', 80) || '未命名任务';
}

/** fold 视图里判据需要的最小事实（各处传整条 Task 即可）。 */
type FactInput = Pick<TaskView, 'status' | 'waitingFor' | 'closing' | 'interrupted'> & { internal?: boolean };

/** 落地了没有（终态）。**读这个，不要判 status 字面量清单。** */
export function isTerminal(task: Pick<TaskView, 'status'>): boolean {
	return TASK_FINAL_STATUSES.includes(task.status);
}

/** 冻结中：在等、且不是「等系统续跑」（会话与上下文都还在，只是不推进）。 */
export function isFrozen(task: FactInput): boolean {
	return task.status === 'waiting' && !task.interrupted;
}

/**
 * 占并发额度（`PI_HUB_MAX_LIVE`）：模型正在跑，或者「随时会被叫起来跑」（等答案）。
 * 与旧「running 或欠 answer」等价：暂停（send）/ 阻塞（decide）/ 续跑（resume）都不占。
 */
export function occupiesSlot(task: FactInput): boolean {
	if (task.internal) return false;
	if (task.status === 'running') return true;
	return task.status === 'waiting' && task.waitingFor?.action === 'answer';
}

/**
 * 「现在该谁动什么」的机器可读形式（旧 debt 的同义，但只有 waitingFor 一个来源）：
 *  - `running` 且收尾中 → 系统欠 `merge/cleanup`；
 *  - `running` → 执行者自己欠 `execute`；
 *  - `waiting` → `waitingFor.by` 欠 `waitingFor.action`；
 *  - `reported` → 直接派发会话欠 `accept`；
 *  - 其余（queued / 终态）→ null。
 */
export function obligation(task: FactInput): { owedBy: WaitingBy | 'executor' | 'dispatcher'; actions: string[] } | null {
	if (isTerminal(task)) return null;
	if (task.status === 'queued') return null;
	if (task.status === 'running') return task.closing ? { owedBy: 'system', actions: ['merge', 'cleanup'] } : { owedBy: 'executor', actions: ['execute'] };
	if (task.status === 'waiting') return task.waitingFor ? { owedBy: task.waitingFor.by, actions: [task.waitingFor.action] } : null;
	if (task.status === 'reported') return { owedBy: 'dispatcher', actions: ['accept'] };
	return null;
}

/** 「还在流程里、没落地」：queued / running / waiting（含被打断待续跑的）。 */
export function isActive(task: Pick<TaskView, 'status'>): boolean {
	return ['queued', 'running', 'waiting'].includes(task.status);
}

/** 班次还在（会话没销毁）：正在跑，或在等且不是「等系统续跑」（被打断的会话已经没了）。 */
export function isLive(task: FactInput): boolean {
	if (task.status === 'running') return true;
	return task.status === 'waiting' && !task.interrupted;
}

/**
 * 这笔动作现在是不是「该发生的」（消费方问「现在能动的是什么」用它，别自己列状态）。
 * `budget` 是已删语义的遗留别名：只匹配迁移期翻译出来的 `legacy-exhausted` 等待（P2 删预算时一并清）。
 */
export function owes(task: FactInput, ...actions: string[]): boolean {
	const owed = obligation(task);
	if (!owed) return false;
	const budgetAlias =
		actions.includes('budget') && task.status === 'waiting' && task.waitingFor?.reason === 'legacy-exhausted';
	return actions.some((action) => owed.actions.includes(action) || (action === 'budget' && budgetAlias));
}

/**
 * 能验收吗：成果在手上、还没落地 —— 等验收（`reported`，欠 `accept`）
 * 或者迁移期的旧预算烧完（`waitingFor.reason='legacy-exhausted'`，稿子可能已经交上来了）。
 */
export function awaitsAcceptance(task: FactInput): boolean {
	return task.status === 'reported' || owes(task, 'budget');
}

/** 手上有没有本轮有效的交卷正文：返工/重开前的旧 `result` 不算（启动补记账、自动续跑、落账都问它）。 */
export function hasFreshReport(task: Pick<TaskView, 'result' | 'resultFresh'>): boolean {
	return task.resultFresh === true && Boolean(task.result?.did?.trim());
}

/** 收尾流水线在跑（内部标记）：验收已经发生，推进它的是服务端，不是会话自己。 */
export function inClosing(task: Pick<TaskView, 'closing'>): boolean {
	return task.closing === true;
}

/** 还没起跑（等系统起会话）。 */
export function isQueued(task: Pick<TaskView, 'status'>): boolean {
	return task.status === 'queued';
}

/** 能取消吗：还没落地（§A.2「任意非终态 → 终态」；`reported` / 收尾中也能取消，级联各自处理）。 */
export function canCancel(task: Pick<TaskView, 'status'>): boolean {
	return !isTerminal(task);
}

/** 能发话续跑吗：还没落地，并且有会话可以唤醒。 */
export function canResume(task: Pick<TaskView, 'status' | 'sessionId'>): boolean {
	return !isTerminal(task) && Boolean(task.sessionId);
}

/** 能归档吗（会话视角）：还在跑 / 随时会续跑 / 等验收 —— 见 `chat/archive-guard.ts`。 */
export function blocksArchive(task: FactInput): boolean {
	if (task.status === 'running') return true;
	if (task.status === 'reported') return true;
	return task.status === 'waiting' && !task.interrupted;
}

/* ------------------------------------------------------------------ fold */

export interface FoldOptions {
	/** 每条事件在 `.jsonl` 里的行号（与 events 同序同长）；不给就按 1..n 兜底。 */
	lines?: readonly number[];
}

interface Draft extends TaskView {}

/** 情形变化 → history 条目。 */
function historyEntry(event: TaskEvent, situation: TaskSituation): TaskHistoryEntry {
	const entry: TaskHistoryEntry = { t: event.at, s: situation, by: event.by };
	if (event.ref) entry.ref = clip(event.ref, 200);
	if (event.reason) entry.reason = clip(event.reason, 500);
	return entry;
}

function trimHistory(history: readonly TaskHistoryEntry[]): TaskHistoryEntry[] {
	if (history.length <= HISTORY_LIMIT) return [...history];
	return [history[0], ...history.slice(history.length - (HISTORY_LIMIT - 1))];
}

/**
 * 把在飞的那一轮按事件时刻结掉（`activeMs` 只累计轮次）：有 `turn` 没结算就先并进 `activeMs`。
 * `froze`（旧暂停）就是这么结的；新模型里进入 `waiting` / 会话丢失 / 落地都走这同一份口径。
 */
function settleOpenTurn(draft: Draft, at: number): void {
	if (draft.turnStartedAt !== null) {
		draft.activeMs = Math.max(0, draft.activeMs) + Math.max(0, at - draft.turnStartedAt);
		draft.turnStartedAt = null;
	}
}

/**
 * 一条事件在 draft 上的效果。顺序：先判顺序，再改（判不过就抛，draft 不动）。
 * 事实事件（usage / turn / patched）也在这里处理：它们不进 history、不改情形。
 */
function applyEvent(draft: Draft, event: TaskEvent, line: number, facts: TaskFactRef[]): void {
	const before: { status: TaskSituation; terminal: boolean } = { status: draft.status, terminal: isTerminal(draft) };
	draft.updatedAt = Math.max(draft.updatedAt, event.at);
	const happen = (situation: TaskSituation): void => {
		draft.status = situation;
		draft.history = trimHistory([...draft.history, historyEntry(event, situation)]);
	};

	switch (event.kind) {
		case 'created': {
			// 只有第一行能是 created（fold 在入口检查），这里只补身份字段。
			break;
		}
		case 'started': {
			happen('running');
			// 起跑（首跑或打回重做）：旧的等待 / 内部标记 / 错误都清掉——这是一段新工作。
			draft.waitingFor = null;
			draft.closing = false;
			draft.interrupted = false;
			draft.error = null;
			// 返工 / 重开：旧报告仍留在 result 里当事实，但不再是本轮待验收的结果。
			draft.resultFresh = false;
			if (typeof event.sessionId === 'string') draft.sessionId = event.sessionId;
			if (draft.startedAt === null) draft.startedAt = event.at;
			break;
		}
		case 'resumed': {
			// `resumed` 可能是「重启后从 running 原地接着跑」（没先写 `session_lost`）：
			// 停机前那一轮由 store 在重开前按零时长结掉，这里不碰 `turnStartedAt`。
			// `resumed.lostMs` 也**故意不读**：它是审计值，不是情形依据（见 `ResumedEvent` 的注释）。
			happen('running');
			draft.waitingFor = null;
			draft.interrupted = false;
			if (typeof event.sessionId === 'string' && event.sessionId) draft.sessionId = event.sessionId;
			break;
		}
		case 'waiting': {
			// 等待是安全点：这一轮到这里就结束了（暂停立即 abort、交棒/阻塞本来就停在轮次边界）。
			settleOpenTurn(draft, event.at);
			happen('waiting');
			draft.waitingFor = {
				by: event.waitingFor.by,
				action: clip(String(event.waitingFor.action ?? ''), 60) || 'send',
				...(event.waitingFor.reason ? { reason: clip(event.waitingFor.reason, 200) } : {}),
				...(event.waitingFor.ref ? { ref: clip(event.waitingFor.ref, 200) } : {}),
				since: event.at,
			};
			draft.interrupted = false;
			// P1：`waitingFor.reason` 是「在等什么」（暂停原因 / legacy-exhausted 等），**不是** `error`：
			// 写进 error 会让暂停在 UI 里显成红字报错、还会覆盖原有 error。
			// 真要把等待原因记成错误的调用方（如 closing.ts 的 blocked）显式传 patch.error。
			break;
		}
		case 'reported': {
			const result: TaskResult = {
				outcome: event.outcome ?? 'done',
				did: event.did ?? '',
				how: event.how ?? '',
				pitfalls: [...(event.pitfalls ?? [])],
				tools: [...(event.tools ?? [])],
				evidence: [...(event.evidence ?? [])],
				...(event.lessons?.length ? { lessons: [...event.lessons] } : {}),
				...(event.cost ? { cost: event.cost } : {}),
				...(event.warning ? { warning: event.warning } : {}),
				...(event.late ? { late: true } : {}),
			};
			draft.result = result;
			draft.resultFresh = true;
			if (draft.status === 'done' || draft.status === 'failed' || draft.status === 'cancelled') {
				// 终态之后到的交卷：只记账，不改结果（`late` 标出来）。
				draft.result = { ...result, late: true };
				draft.history = trimHistory([...draft.history, historyEntry(event, draft.status)]);
				break;
			}
			happen('reported');
			draft.waitingFor = null;
			// 交卷了就不是「被打断」：interrupted 标记在这清（否则 plan-hints 会把它归回
			// interrupted 分组、canCancelTask 会被错误地置灰）。
			draft.interrupted = false;
			draft.error = event.ref === 'process-restart' ? draft.error : null;
			break;
		}
		case 'session_lost': {
			// 会话没了：停机前那一轮**丢掉不结算**（算不清跑了多久，与旧模型同口径；
			// 末尾的 turnStartedAt=null 就是丢弃动作，不走 settleOpenTurn）。
			happen('waiting');
			draft.interrupted = true;
			draft.waitingFor = { by: 'system', action: 'resume', ...(event.ref ? { ref: clip(event.ref, 200) } : {}), since: event.at };
			// `ref` 空 = 不知道为什么断的（人为中断 / 旧数据）：不往 `error` 里写空串。
			if (event.ref) draft.error = clip(event.ref, 200);
			draft.turnStartedAt = null;
			break;
		}
		case 'closing': {
			// 收尾流水线：公开仍是 `running`，只置内部标记；重复的 closing 只是流水线往下一步走。
			happen('running');
			draft.closing = true;
			draft.waitingFor = null;
			draft.interrupted = false;
			break;
		}
		case 'closed': {
			// 落地即终态：收尾标记一并清掉（流水线结束了，标记不该继续挂着）；
			// interrupted 同理（session_lost → reported → closed(cancelled) 后不该再显示「等续跑」）。
			draft.closing = false;
			draft.interrupted = false;
			happen(event.outcome);
			draft.endedAt = event.at;
			draft.waitingFor = null;
			// `reason` 是「为什么落地」的审计文字（history），**不是** `error`：error 只由显式补丁写。
			// 终态把在跑的那一轮结算掉（cancel / abort 走不到 turn 结束）。
			settleOpenTurn(draft, event.at);
			break;
		}
		case 'usage': {
			draft.usage = {
				tokens:
					event.tokens === null
						? null
						: Number.isFinite(Number(event.tokens))
							? Number(event.tokens)
							: draft.usage.tokens,
				calls: Math.max(0, Math.floor(Number(event.calls) || 0)),
				input: event.input ?? null,
				output: event.output ?? null,
				cacheRead: event.cacheRead ?? null,
				cacheWrite: event.cacheWrite ?? null,
			};
			break;
		}
		case 'turn': {
			if (event.phase === 'start') {
				draft.turnStartedAt = event.at;
			} else {
				if (draft.turnStartedAt !== null) {
					draft.activeMs = Math.max(0, draft.activeMs) + Math.max(0, event.at - draft.turnStartedAt);
				}
				draft.turnStartedAt = null;
				draft.timerAttached = true;
			}
			break;
		}
		case 'patched': {
			applyPatch(draft, event.fields);
			break;
		}
		default: {
			const never: never = event;
			throw hubError('E_EVENT_KIND', `不认识的事件：${JSON.stringify(never)}`);
		}
	}
	// 依据行：只有真改了情形 / 落地的事件才记（事实事件不参与）。
	const after = { status: draft.status, terminal: isTerminal(draft) };
	if (after.status !== before.status || after.terminal !== before.terminal) {
		const changed: string[] = ['status'];
		if (after.terminal !== before.terminal) changed.push('outcome');
		facts.push({ event: line, kind: event.kind, effect: changed.join('+') });
	}
}

/** `patched` 的字段直接盖到 draft 上：全是纯事实，不推情形。 */
function applyPatch(draft: Draft, fields: TaskPatch): void {
	if (fields.title !== undefined) draft.title = clip(String(fields.title), 120) || draft.title;
	if (fields.parent && typeof fields.parent.sessionId === 'string' && fields.parent.sessionId) {
		draft.parent = {
			sessionId: fields.parent.sessionId,
			taskId: fields.parent.taskId ?? null,
			agent: fields.parent.agent ?? null,
			domain: fields.parent.domain ?? null,
		};
	}
	if (fields.planId !== undefined) draft.planId = fields.planId === null ? null : clip(String(fields.planId), 40);
	if (fields.stepId !== undefined) draft.stepId = fields.stepId === null ? null : clip(String(fields.stepId), 40);
	if (fields.delivery !== undefined) draft.delivery = fields.delivery;
	if (fields.stage !== undefined) draft.stage = fields.stage;
	if (fields.error !== undefined) draft.error = fields.error === null ? null : clip(String(fields.error), 500);
	if (fields.rejects !== undefined) draft.rejects = Math.max(0, Math.floor(Number(fields.rejects) || 0));
	if (fields.nudgedAt !== undefined) draft.nudgedAt = fields.nudgedAt === null ? null : Number(fields.nudgedAt) || null;
	if (fields.inboxedAt !== undefined) draft.inboxedAt = fields.inboxedAt === null ? null : Number(fields.inboxedAt) || null;
	if (fields.staleAt !== undefined) draft.staleAt = fields.staleAt === null ? null : Number(fields.staleAt) || null;
	if (fields.timerAttached !== undefined) draft.timerAttached = fields.timerAttached;
	if (fields.timerTracked !== undefined) draft.timerTracked = Boolean(fields.timerTracked);
	if (fields.isolation) draft.isolation = { ...fields.isolation };
	if (fields.worktreeId !== undefined) draft.worktreeId = fields.worktreeId ?? null;
	if (fields.waitingFor !== undefined) draft.waitingFor = fields.waitingFor;
	if (fields.result !== undefined) {
		draft.result = fields.result;
		draft.resultFresh = fields.result !== null;
	}
	if (fields.activeMs !== undefined) draft.activeMs = Math.max(0, Number(fields.activeMs) || 0);
	if (fields.startedAt !== undefined) draft.startedAt = fields.startedAt === null ? null : Number(fields.startedAt) || null;
	if (fields.closingPending !== undefined) {
		const pending = fields.closingPending;
		draft.closingPending =
			pending === null
				? { picks: {} }
				: {
						picks: Object.fromEntries(
							Object.entries(pending.picks ?? {}).map(([step, pick]) => [
								step,
								{
									optionIds: [...(pick?.optionIds ?? [])],
									...(pick?.text ? { text: pick.text } : {}),
									...(pick?.batchId ? { batchId: pick.batchId } : {}),
								},
							]),
						),
						...(pending.manual?.step ? { manual: { ...pending.manual } } : {}),
						...(pending.mergeRequired === true ? { mergeRequired: true } : {}),
						...(pending.delegation?.step && pending.delegation?.id
							? {
									delegation: {
										step: pending.delegation.step,
										id: pending.delegation.id,
										...(pending.delegation.childTaskId ? { childTaskId: pending.delegation.childTaskId } : {}),
									},
								}
							: {}),
					};
	}
}

/** 一句人话：现在什么情形、在等谁什么、凭哪一行；落地了就说落地在哪儿。 */
function summaryOf(draft: Draft, facts: readonly TaskFactRef[]): string {
	const cited = facts.length ? facts.map((fact) => `${fact.kind}@${fact.event}`).join(' + ') : '没有任何状态事件';
	if (isTerminal(draft)) {
		const line = [...facts].reverse().find((fact) => fact.effect.includes('outcome'));
		return `已落地 ${draft.status}（事件 ${line ? `${line.kind}@${line.event}` : cited}，${draft.history.length} 条情形变化）`;
	}
	if (draft.status === 'reported') {
		// 待验收的起点是**本轮有效交卷**那条事件（打回后的 started 会另起一轮）；后续 usage / turn / patched
		// 只推进 updatedAt，不能把「自何时」往后拉。
		const reportedAt = [...draft.history].reverse().find((entry) => entry.s === 'reported')?.t ?? draft.updatedAt;
		return `情形 ${draft.status}：欠派发会话的 accept，自 ${new Date(reportedAt).toISOString()}（${cited}）`;
	}
	// closing 期间停下来等答案 / 等子任务时，真实等待优先于「系统自动推进」——closing 标记还在，
	// 但此刻不是系统在跑，而是等某方动作（例如 verify 失败等 main answer、merge 委托等 worker decide）。
	if (draft.waitingFor) {
		return `情形 ${draft.status}：等 ${draft.waitingFor.by} 的 ${draft.waitingFor.action}${draft.waitingFor.reason ? `（${draft.waitingFor.reason}）` : ''}（${cited}）`;
	}
	if (draft.closing) return `情形 ${draft.status}：收尾流水线中（系统推进 merge/cleanup，${cited}）`;
	if (draft.status === 'queued') return `情形 ${draft.status}：等系统起会话（${cited}）`;
	return `情形 ${draft.status}：${draft.status === 'running' ? '执行者干活中' : '不欠任何动作'}（${cited}）`;
}

/**
 * 纯 fold。同样的（事件日志）一定得出同样的视图：能重放、能测、能对账。
 *
 * 三条**故意**的规则：
 *  - 第一行必须是 `created`，否则抛 `E_EVENT_ORDER`（不猜、不兜底）；
 *  - 当前情形不认识的事件 → 抛 `E_EVENT_ORDER`（这就是「非法序列」的全部判定）；
 *  - 投影（status / waitingFor / closing / interrupted）只从事件来，别处不另算。
 */
export function foldTask(events: readonly TaskEvent[], options: FoldOptions = {}): TaskView {
	if (!events.length) throw hubError('E_EVENT_EMPTY', '任务事件日志是空的：连 created 都没有');
	const first = events[0];
	if (first.kind !== 'created') {
		throw hubError('E_EVENT_ORDER', `任务事件日志第一行必须是 created（实际 ${first.kind}@${first.at}）`);
	}
	const created = first;
	const draft: Draft = {
		v: 1,
		id: created.id,
		title: created.title?.trim() ? clip(created.title, 120) : deriveTitle(String(created.goal ?? '')),
		goal: clip(String(created.goal ?? ''), 4000),
		status: 'queued',
		agent: String(created.agent ?? ''),
		sessionId: typeof created.sessionId === 'string' ? created.sessionId : null,
		parent: {
			sessionId: String(created.parentSessionId ?? ''),
			taskId: created.parent?.taskId ?? null,
			agent: created.parent?.agent ?? null,
			domain: created.parent?.domain ?? null,
		},
		internal: created.internal === true,
		depth: Number.isInteger(created.depth) ? Number(created.depth) : 1,
		delivery: created.delivery ?? (created.worktreeId || created.isolation?.mode === 'worktree' ? 'git' : 'shared'),
		deliveryExplicit: created.deliveryExplicit === true,
		stage: created.stage ?? 'develop',
		planId: typeof created.planId === 'string' ? created.planId : null,
		stepId: typeof created.stepId === 'string' ? created.stepId : null,
		workspaceId: created.workspaceId ?? null,
		worktreeId: created.worktreeId ?? null,
		isolation: created.isolation ?? { mode: 'shared', reason: '未指定隔离', write: false, blockedBy: null },
		waitingFor: null,
		closing: false,
		interrupted: false,
		closingPending: { picks: {} },
		createdAt: created.at,
		updatedAt: created.at,
		history: [{ t: created.at, s: 'queued', by: created.by, ref: 'created' }],
		startedAt: null,
		activeMs: 0,
		turnStartedAt: null,
		timerAttached: null,
		timerTracked: true,
		endedAt: null,
		usage: { tokens: null, calls: 0, input: null, output: null, cacheRead: null, cacheWrite: null },
		rejects: 0,
		result: null,
		resultFresh: false,
		inboxedAt: null,
		nudgedAt: null,
		error: null,
		staleAt: null,
		why: { facts: [], summary: '' },
		events: events.length,
	};
	const facts: TaskFactRef[] = [];
	for (let i = 1; i < events.length; i += 1) {
		const event = events[i];
		const line = lineNumberAt(options.lines, i);
		const situation = draft.status;
		// 事实事件不推情形，任何时候都能追加；状态事件必须在这张情形表里。
		if (!eventAllowed(situation, event.kind, event.kind === 'closed' ? event.outcome : undefined, { closing: draft.closing })) {
			// `closed(done)` 被拒时把真正的原因说清楚（不是「不认识 closed」，是没验收标记）。
			if (event.kind === 'closed' && event.outcome === 'done' && draft.closing !== true) {
				throw hubError(
					'E_EVENT_ORDER',
					`任务事件顺序不认识（第 ${line} 行）：closed(done) 前没有收尾标记；` +
						`done 只能从「验收通过、收尾流水线在跑」来（先写一条 closing 事件）。修正日志或补一条正确的事件，不要硬写。`,
				);
			}
			if (event.kind === 'reported' && draft.closing === true) {
				throw hubError(
					'E_EVENT_ORDER',
					`任务事件顺序不认识（第 ${line} 行）：收尾流水线在跑时不能再交卷；` +
						`reported 只能发生在验收之前（收尾中要改口径就走验收打回，不是补交）。修正日志或补一条正确的事件，不要硬写。`,
				);
			}
			const allowed = allowedEvents(situation).join(' / ');
			throw hubError(
				'E_EVENT_ORDER',
				`任务事件顺序不认识（第 ${line} 行）：情形 ${situation} 不认识 ${event.kind}；` +
					`这个情形只认 ${allowed || '（终态，不可再变）'}。修正日志或补一条正确的事件，不要硬写。`,
			);
		}
		applyEvent(draft, event, line, facts);
	}
	draft.why = { facts, summary: summaryOf(draft, facts) };
	return draft;
}
