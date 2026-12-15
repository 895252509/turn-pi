/**
 * 任务 fold：**事件日志 → 视图**。纯函数，零 IO、零 env。
 *
 * 存储只有一份（见 `docs/known-issues.md（原 docs/hub-task-storage.md）`）：
 *  - `runtime/hub/tasks/<taskId>.jsonl` —— 事件（**谁在什么时候做了什么**），一行一条、只追加。
 *
 * 这里没有第二种东西：状态、冻结、预算欠账、收尾游标、用量**一律不落盘**，
 * 每次读都从事件日志现算。所以「记录值 / 派生值」两套口径在本层不存在——只有 fold 的输出。
 *
 * 三个正交的结果（别再合成一个字符串）：
 *  - `debt`：现在**欠谁一个动作**（零号原则：非终态任务必须答得出「在等谁」）；
 *  - `exec`：执行态（`none` / `running` / `frozen`）；
 *  - `outcome`：落地结果（`done` / `failed` / `cancelled`；null = 还没落地）。
 *
 * `status` 是**投影标签**（由这三者算出的旧名字，给展示与既有回归读），**不落盘**；
 * 唯一真相是事件行。改这个文件里的表 = 改任务侧的全部语义，别在别处再写一份。
 *
 * 非法序列的判定也在这里：fold 遇到「这个情形下不认识的事件」直接抛 `E_EVENT_ORDER`，
 * 存储侧据此拒绝写入（`task-store.ts` 的 `appendTaskEvent` 先 fold 再落盘）。
 * 因此系统里**没有**「状态机白名单表」这种东西——表就是上面这句：事件顺序。
 */
import { clip, hubError, lineNumberAt, oneOf } from './util.ts';

/* ------------------------------------------------------------------ 枚举 */

/** 谁推进了这条事件：系统 / 干活的那班 / 主脑 / 人；`migrated` 只由迁移脚本翻译出来。 */
export type TaskEventBy = 'system' | 'worker' | 'main' | 'user' | 'migrated';

/** 执行态：没有人在跑 / 正在跑 / 安全点冻结（会话与上下文都还在）。 */
export type TaskExec = 'none' | 'running' | 'frozen';

/** 落地结果（终态）。 */
export type TaskFinal = 'done' | 'failed' | 'cancelled';

/** 欠谁一个动作。`executor` = 干活的那班自己该动手（不是等人）。 */
export type TaskDebtOwner = 'main' | 'user' | 'budget' | 'system' | 'executor';

/** 一笔欠账：谁欠的、欠什么、从什么时候开始欠。 */
export interface TaskDebt {
	owedBy: TaskDebtOwner;
	/** 具体动作（`execute` / `answer` / `send` / `budget` / `accept` / `merge` / `cleanup` / `resume` / `decide` / `fix`）。 */
	actions: string[];
	/**
	 * **开账时刻**（ms）：开启这笔欠账的那条事件的 `at`。
	 *
	 * 它回答「这件事从什么时候开始欠着」，**不回答「上次重启是什么时候」**：
	 * `usage` / `patched` / `turn` 这类事实事件不改债，一次成功的重启续跑（`resumed`）也不重开账，
	 * 所以 `since` 不会被重启次数推着往前走。只有「欠谁 / 欠什么」真的换了才刷新（见 `nextDebt`）。
	 */
	since: number;
}

/** 作业结论（worker 交卷时自述的那一栏，跟状态机无关）。 */
export type TaskOutcome = 'done' | 'partial' | 'blocked' | 'failed';

/**
 * 情形名 = **旧状态的投影标签**。不落盘，由事件推出来。
 *
 * 名字沿用旧 `TaskStatus`（web / 回归 / 文案都在读），但语义现在是 fold 的中间结果：
 * 一个情形 ↔ 一组 (debt, exec, outcome)，映射表见 `TASK_SITUATION_SHAPE`。
 * 值域只写这一处：`TaskSituation` 由这个数组推出，不再手写一份联合类型。
 */
export const TASK_SITUATIONS = [
	'queued',
	'running',
	'paused',
	'waiting',
	'blocked',
	'exhausted',
	'reported',
	'closing',
	'done',
	'failed',
	'cancelled',
	'interrupted',
] as const;

export type TaskSituation = (typeof TASK_SITUATIONS)[number];

export function isTaskSituation(value: unknown): value is TaskSituation {
	return oneOf(TASK_SITUATIONS, value);
}

/** 一个情形的形状：exec / 谁欠 / 欠什么 / 是否落地。挂在情形上的默认值，事件可以细化。 */
export interface SituationShape {
	exec: TaskExec;
	owedBy: TaskDebtOwner | null;
	actions: readonly string[];
	outcome: TaskFinal | null;
}

/**
 * **全域映射表**：每个情形 ↔ 它的 (debt, exec, outcome)。
 * `docs/known-issues.md（原 docs/hub-task-storage.md）` §2 是同一张表（改一处必须改另一处，回归脚本会对表）。
 */
export const TASK_SITUATION_SHAPE: Record<TaskSituation, SituationShape> = {
	// 等系统起会话：没有欠账，也没人在跑。
	queued: { exec: 'none', owedBy: null, actions: [], outcome: null },
	// 干活的那班该动手：正在跑。
	running: { exec: 'running', owedBy: 'executor', actions: ['execute'], outcome: null },
	// 安全点冻结：会话还在，等主脑（`hub_send`）恢复。
	paused: { exec: 'frozen', owedBy: 'main', actions: ['send'], outcome: null },
	// 交棒中：答案一到就续跑；欠的人由事件定（计划/人 → main，用户决策 → user）。
	waiting: { exec: 'frozen', owedBy: 'main', actions: ['answer'], outcome: null },
	// 挂住等外部：等谁由事件定（默认人）。
	blocked: { exec: 'none', owedBy: 'user', actions: ['decide'], outcome: null },
	// 预算烧完：等用户决定加时 / 收尾 / 放弃。
	exhausted: { exec: 'frozen', owedBy: 'budget', actions: ['budget'], outcome: null },
	// 已交卷待验收：归主脑（也不许归档，见 `chat/archive-guard.ts`）。
	reported: { exec: 'none', owedBy: 'main', actions: ['accept'], outcome: null },
	// 验收通过、收尾流水线在跑：归系统（merge / 清理），不是会话自己起一轮。
	closing: { exec: 'none', owedBy: 'system', actions: ['merge'], outcome: null },
	// 被重启打断：会话没了，归系统（自动续跑或补记账）。
	interrupted: { exec: 'none', owedBy: 'system', actions: ['resume'], outcome: null },
	done: { exec: 'none', owedBy: null, actions: [], outcome: 'done' },
	failed: { exec: 'none', owedBy: null, actions: [], outcome: 'failed' },
	cancelled: { exec: 'none', owedBy: null, actions: [], outcome: 'cancelled' },
};

/* ------------------------------------------------------------------ 输入形状 */

/** 预算：跟旧任务文件同形（收尾/UI 都读它）。 */
export interface TaskBudget {
	maxMs: number;
	maxTokens: number;
}

/** 用量：`tokens` 为 null = 还没有可信数字（不拿上下文占用冒充）。 */
export interface TaskUsage {
	tokens: number | null;
	calls: number;
	input?: number | null;
	output?: number | null;
	cacheRead?: number | null;
	cacheWrite?: number | null;
}

/** 预算越界记账（默认只记账、不停任务）。 */
export interface TaskBudgetFlags {
	overTokens?: boolean;
	overTimes?: boolean;
	firstSeenAt: number;
}

export interface TaskEvidence {
	kind: 'file' | 'cmd' | 'url' | 'session';
	ref: string;
	line?: number;
	contains?: string;
}

/** 收尾游标：只记「做到哪了」，步骤自己怎么实现不在这里。 */
export interface TaskClosing {
	step: string;
	retries: number;
	data?: Record<string, unknown>;
}

/** 交卷正文（`hub_report` 写的那一份）。 */
export interface TaskResult {
	outcome: TaskOutcome;
	did: string;
	how: string;
	pitfalls: string[];
	tools: string[];
	evidence: TaskEvidence[];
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

/** 零号原则：非终态任务必须答得出「在等谁」。 */
export interface TaskWaitingOn {
	kind: 'decision' | 'approval' | 'user' | 'worker' | 'queue' | 'budget';
	ref?: string | null;
	owner: 'main' | 'user' | 'worker' | 'hub';
	since: number;
}

/**
 * 事件里能带的「非状态事实」：只收纯字段，不允许出现状态 / 时间线（那些是事件本身）。
 * `status` / `outcome` / `debt` / `exec` / `closed` / `closedAt` / `sessionId` 不在这里：
 * 写侧见到直接拒收（`task-format.ts` 的 `TASK_PATCH_FORBIDDEN`）。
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
	pauseRequestedAt?: number | null;
	pauseReason?: string | null;
	budget?: TaskBudget;
	budgetFlags?: TaskBudgetFlags | null;
	isolation?: TaskIsolation;
	worktreeId?: string | null;
	waitingOn?: TaskWaitingOn | null;
	closing?: TaskClosing | null;
	result?: TaskResult | null;
	activeMs?: number;
	pausedMs?: number;
	/** 迁移用：直接声明起点（旧文件里的 `startedAt`）。 */
	startedAt?: number | null;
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

/** 建任务：整份识别信息只在这里出现一次，后面的事件都只是「做了什么」。 */
export interface CreatedEvent extends EventBase {
	kind: 'created';
	/** 任务 id（= 文件名；fold 从这一行读出 id，不从文件名猜）。 */
	id: string;
	goal: string;
	title?: string;
	agent: string;
	parentSessionId: string;
	parent?: { taskId?: string | null; agent?: string | null; domain?: string | null };
	depth?: number;
	delivery?: TaskDelivery;
	stage?: TaskStage;
	planId?: string | null;
	stepId?: string | null;
	workspaceId?: string | null;
	worktreeId?: string | null;
	isolation?: TaskIsolation;
	budget?: Partial<TaskBudget>;
	sessionId?: string | null;
}

/** 起跑（派活）。 */
export interface StartedEvent extends EventBase {
	kind: 'started';
	sessionId?: string | null;
}

/** 安全点冻结（暂停被消化）。 */
export interface FrozeEvent extends EventBase {
	kind: 'froze';
	/** 主脑给的暂停原因；恢复摘要里原样带上。 */
	pauseReason?: string | null;
}

/** 恢复（`hub_send`）。 */
export interface ThawedEvent extends EventBase {
	kind: 'thawed';
	via: 'hub_send' | 'auto' | string;
}

/** 交棒：有未结决策 / 审批，等答案。 */
export interface AskedEvent extends EventBase {
	kind: 'asked';
	requestId: string;
	/** 欠谁答案：默认 main（计划/主脑的决策），用户决策是 user。 */
	owedBy?: 'main' | 'user';
	waitingOn?: TaskWaitingOn;
}

/** 答案回来，续跑。 */
export interface AnsweredEvent extends EventBase {
	kind: 'answered';
	requestId: string;
}

/** 预算用尽。 */
export interface BudgetExhaustedEvent extends EventBase {
	kind: 'budget_exhausted';
	tokens: number | null;
	limit: number;
}

/** 加时。 */
export interface BudgetGrantedEvent extends EventBase {
	kind: 'budget_granted';
	maxTokens: number;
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
	warning?: string;
	late?: boolean;
}

/** 挂住：验收 / 机检没过、等外部。 */
export interface BlockedEvent extends EventBase {
	kind: 'blocked';
	reason: string;
	owedBy?: 'user' | 'main';
	actions?: string[];
	waitingOn?: TaskWaitingOn;
}

/** 解挂（接着干）。 */
export interface UnblockedEvent extends EventBase {
	kind: 'unblocked';
}

/** 会话丢了（进程重启 / 会话文件没了）：`interrupted` 的来源。 */
export interface SessionLostEvent extends EventBase {
	kind: 'session_lost';
	ref: string;
}

/**
 * 重启自动续跑。
 *
 * `lostMs` = **这次重启丢掉多少没结算的计时**（ms，那一段没进 `activeMs`）。口径与锚点见
 * `server/hub/task-store.ts` 的 `lostMsOf`，一句话：`恢复时刻 - 最近一条 turn:start 的 at`
 * （`activeMs` 的结算算式就是 `event.at - turnStartedAt`，重启把在飞的那一轮按零时长结掉，丢的就是这一段）。
 *
 * 两条写死：
 *  - **不进 `facts`、不参与投影**：`why` 回答「为什么欠着」，而重启不改变谁欠谁（`resumed` 不重开账），
 *    所以 `debt` / `exec` / `outcome` / `why` 一个都不读它——fold 的 `case 'resumed'` 故意不碰这个字段。
 *    它只是留给对账的审计值：日后发现 `activeMs` 少算了，日志里答得出「为什么少」。
 *  - **不知道就 `null`，绝不写 0**：`0` 是「这一轮没丢时间」的断言，而我们只是不知道；
 *    只有 fold 能证明停机时没有未结算的一轮（`timerStateOf` 的 `measured` / `idle`）才写 0。
 *    字段缺省 = 历史事件没记（同样按「不知道」读），不补写历史行。
 */
export interface ResumedEvent extends EventBase {
	kind: 'resumed';
	lostMs?: number | null;
}

/** 收尾流水线推进（每步一条）。 */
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

/** 一轮开始 / 结束（`activeMs` 的记账点）。 */
export interface TurnEvent extends EventBase {
	kind: 'turn';
	phase: 'start' | 'end';
}

/** 其它纯字段变更（提醒、收件箱、打回次数、隔离、收尾游标…）。 */
export interface PatchedEvent extends EventBase {
	kind: 'patched';
	fields: TaskPatch;
}

export type TaskEvent =
	| CreatedEvent
	| StartedEvent
	| FrozeEvent
	| ThawedEvent
	| AskedEvent
	| AnsweredEvent
	| BudgetExhaustedEvent
	| BudgetGrantedEvent
	| ReportedEvent
	| BlockedEvent
	| UnblockedEvent
	| SessionLostEvent
	| ResumedEvent
	| ClosingEvent
	| ClosedEvent
	| UsageEvent
	| TurnEvent
	| PatchedEvent;

export type TaskEventKind = TaskEvent['kind'];

export const TASK_EVENT_KINDS: readonly TaskEventKind[] = [
	'created',
	'started',
	'froze',
	'thawed',
	'asked',
	'answered',
	'budget_exhausted',
	'budget_granted',
	'reported',
	'blocked',
	'unblocked',
	'session_lost',
	'resumed',
	'closing',
	'closed',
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
 * 每个情形下**认识**的状态事件。表外的组合 = `E_EVENT_ORDER`（不猜、不静默忽略）。
 *
 * 这张表就是原来的 `TRANSITIONS`（状态机白名单）搬到这里的结果：它不再是「允许改 status」的
 * 许可表，而是「这些事件在当前情形下讲得通吗」。事实事件（`usage` / `turn` / `patched`）不在表里
 * ——它们不推情形，任何时候都能追加。
 */
const ALLOWED: Record<TaskSituation, readonly TaskEventKind[]> = {
	// 刚建好：等系统起会话；起身失败 / 建了没起就是 closed。
	queued: ['started', 'session_lost', 'closed'],
	// 做着的：`resumed` = 进程重启后原地接着跑（能恢复就不先记 `session_lost`）。
	running: ['froze', 'asked', 'reported', 'blocked', 'budget_exhausted', 'resumed', 'session_lost', 'closed'],
	paused: ['thawed', 'session_lost', 'closed'],
	waiting: ['answered', 'session_lost', 'closed'],
	// 挂住的能解挂、能直接进收尾（验收）、能放弃；`interrupted` 不认（那时会话早就没了）。
	blocked: ['unblocked', 'closing', 'closed'],
	exhausted: ['budget_granted', 'reported', 'closing', 'session_lost', 'closed'],
	// 已交卷：可重复交卷（最后一次为准）、可打回重做（`started`）、可收尾、可放弃。
	reported: ['reported', 'started', 'closing', 'session_lost', 'closed'],
	interrupted: ['resumed', 'reported', 'closed'],
	closing: ['closing', 'blocked', 'closed', 'session_lost'],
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
 * - `done` 只从「有人在跑」（`running`）或「收尾流水线」（`closing`）来：没人跑过 / 还没验收就
 *   写 done 都是假话（旧状态机同一条边）；
 * - `failed` 从任何「活着的」情形都能来（建了没起就失败、冻结中判死、交卷失败…）；
 * - `cancelled` 比 `failed` 更宽：被重启打断的也能放弃（旧 `interrupted → cancelled`）。
 */
const CLOSED_ALLOWED: Record<TaskSituation, readonly TaskFinal[]> = {
	queued: ['failed', 'cancelled'],
	running: ['done', 'failed', 'cancelled'],
	paused: ['failed', 'cancelled'],
	waiting: ['failed', 'cancelled'],
	blocked: ['failed', 'cancelled'],
	exhausted: ['cancelled'],
	reported: ['failed', 'cancelled'],
	closing: ['done', 'failed', 'cancelled'],
	interrupted: ['cancelled'],
	done: [],
	failed: [],
	cancelled: [],
};

/**
 * 顺序表里认不认识这个组合（存储侧拒绝写入前先用它给一句人话）。
 * `closed` 还要看落成什么（`CLOSED_ALLOWED`）：同一个情形不是随便什么结果都能落。
 */
export function eventAllowed(situation: TaskSituation, kind: TaskEventKind, outcome?: string): boolean {
	if (FACT_EVENT_KINDS.includes(kind)) return true;
	if (!allowedEvents(situation).includes(kind)) return false;
	if (kind === 'closed') return CLOSED_ALLOWED[situation].includes(outcome as TaskFinal);
	return true;
}

/* ------------------------------------------------------------------ 视图 */

/** 依据行：一条事件在 `.jsonl` 里的位置 + 它决定了哪一维。 */
export interface TaskFactRef {
	/** 行号（1 起；空行不算）。 */
	event: number;
	kind: TaskEventKind;
	/** 这条事件决定了什么：`debt` / `exec` / `outcome`（可能同时）。 */
	effect: string;
}

/** 审计视图：现在这个 debt / exec / outcome 由**哪几行**决定。 */
export interface TaskWhy {
	facts: TaskFactRef[];
	/** 一句话：谁欠谁什么、凭什么（人话，能直接贴进 read / UI）。 */
	summary: string;
}

/** history 的一条：一次情形变化（旧 `TaskHistoryEntry` 的同形投影）。 */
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
 *  2. **投影**（debt / exec / outcome / status / history / 计时）——全部现算，盘上没有；
 *  3. **事实**（usage / 结果 / 收尾游标 / 提醒）——由对应事件带上来。
 */
export interface TaskView {
	v: 1;
	id: string;
	title: string;
	goal: string;
	/**
	 * **投影标签**（= `situation`，旧 `TaskStatus` 的同名值）：由 (debt, exec, outcome) 算出，
	 * 不落盘。展示 / 回归可以读它；判逻辑请读 `debt` / `exec` / `outcome`。
	 */
	status: TaskSituation;
	agent: string;
	sessionId: string | null;
	parent: { sessionId: string; taskId: string | null; agent: string | null; domain: string | null };
	depth: number;
	delivery: TaskDelivery;
	stage: TaskStage;
	planId: string | null;
	stepId: string | null;
	workspaceId: string | null;
	worktreeId: string | null;
	isolation: TaskIsolation;
	waitingOn: TaskWaitingOn | null;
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
	budget: TaskBudget;
	budgetFlags: TaskBudgetFlags | null;
	usage: TaskUsage;
	pauseRequestedAt: number | null;
	pausedAt: number | null;
	pausedMs: number;
	pauseReason: string | null;
	rejects: number;
	closing: TaskClosing | null;
	result: TaskResult | null;
	inboxedAt: number | null;
	nudgedAt: number | null;
	error: string | null;
	staleAt: number | null;
	/** 欠谁一个动作；null = 不欠（还在起跑前 / 已落地）。 */
	debt: TaskDebt | null;
	/** 执行态。 */
	exec: TaskExec;
	/** 落地结果；null = 还没落地。 */
	outcome: TaskFinal | null;
	/** 依据行：哪几条事件决定了当前 debt / exec / outcome。 */
	why: TaskWhy;
	/** 日志里有几行有效事件（含事实事件）。 */
	events: number;
}

/** 对外名字：`Task` 就是 fold 出来的视图（读侧只有这一种形状）。 */
export type Task = TaskView;

/* ------------------------------------------------------------------ 派生标签 */

/** 从情形名回读它的形状（映射表的唯一读入口）。 */
export function situationShape(situation: TaskSituation): SituationShape {
	return TASK_SITUATION_SHAPE[situation];
}

/** 任务列表里的一行字：取目标第一行，截断；没有目标才用占位。 */
export function deriveTitle(goal: string): string {
	const first = String(goal ?? '')
		.split('\n')
		.map((line) => line.trim())
		.find(Boolean);
	return clip(first ?? '', 80) || '未命名任务';
}

/* ------------------------------------------------------------------ 判据 */

/**
 * 判据的输入：**fold 的视图**（服务端一律传整个任务）。
 *
 * 也接受一个情形名字符串（`'paused'`）：那是投影标签，离线脚本 / 回归夹具手里只有它。
 * 两个入口走的是**同一张映射表**（`TASK_SITUATION_SHAPE`），所以「问 fold」只有一份答案；
 * 服务端代码里不该出现 `isTerminal(task.status)` 这种写法（它就是旧的状态白名单）。
 */
export type TaskFactInput =
	| TaskSituation
	| (Pick<TaskView, 'exec' | 'debt' | 'outcome'> & { status?: TaskSituation });

interface TaskFacts {
	exec: TaskExec;
	debt: TaskDebt | null;
	outcome: TaskFinal | null;
	status: TaskSituation | null;
}

function factsOf(task: TaskFactInput): TaskFacts {
	if (typeof task === 'string') {
		const shape = situationShape(task);
		return {
			status: task,
			exec: shape.exec,
			outcome: shape.outcome,
			debt: shape.owedBy ? { owedBy: shape.owedBy, actions: [...shape.actions], since: 0 } : null,
		};
	}
	return {
		status: task.status ?? null,
		exec: task.exec,
		debt: task.debt,
		outcome: task.outcome,
	};
}

/** 落地了没有（= 有 outcome）。**读这个，不要判 status 字面量。** */
export function isTerminal(task: TaskFactInput): boolean {
	return factsOf(task).outcome !== null;
}

/** 冻结中：会话与上下文都还在，只是不推进。 */
export function isFrozen(task: TaskFactInput): boolean {
	return factsOf(task).exec === 'frozen';
}

/**
 * 占并发额度（`PI_HUB_MAX_LIVE`）：模型正在跑，或者「随时会被叫起来跑」（等决策）。
 * 用 debt/exec 表达，跟旧 `running || waiting` 等价（`waiting` 的欠账就是 `answer`）。
 */
export function occupiesSlot(task: TaskFactInput): boolean {
	const facts = factsOf(task);
	return facts.exec === 'running' || Boolean(facts.debt?.actions.includes('answer'));
}

/**
 * 「还在流程里、没落地」：旧 `ACTIVE` 的同义（不含 `reported` / `interrupted` —— 前者等验收、
 * 后者等系统，都不算有人在推进）。情形表本身就是那张表，这里不另写一份。
 */
const FLOWING: readonly TaskSituation[] = ['queued', 'running', 'paused', 'waiting', 'blocked', 'exhausted', 'closing'];

export function isActive(task: TaskFactInput): boolean {
	const status = factsOf(task).status;
	return Boolean(status && FLOWING.includes(status));
}

/** 班次还在（会话没销毁）：运行时 `running` / 冻结 `paused` / 挂住 `blocked`。 */
const SESSION_ALIVE: readonly TaskSituation[] = ['running', 'paused', 'blocked'];

export function isLive(task: TaskFactInput): boolean {
	const status = factsOf(task).status;
	return Boolean(status && SESSION_ALIVE.includes(status));
}

/** 这笔欠账是不是这几种动作之一（消费方问「现在能动的是什么」用它，别自己列状态）。 */
export function owes(task: Pick<TaskView, 'debt'>, ...actions: string[]): boolean {
	const owed = task.debt?.actions ?? [];
	return actions.some((action) => owed.includes(action));
}

/**
 * 能验收吗：成果在手上、还没落地 —— 等验收（`reported`，欠 `accept`）**或者**预算烧完
 * （`exhausted`，欠 `budget`，但那一轮可能已经把稿子交上来了）。`accept.ts` 与读侧提示共用这一条，
 * 不各自列 `reported / exhausted` 两个字面量。
 */
export function awaitsAcceptance(task: Pick<TaskView, 'debt'>): boolean {
	return owes(task, 'accept', 'budget');
}

/** 收尾流水线在跑（欠 `merge` / `cleanup`）：验收已经发生，推进它的是服务端，不是会话自己。 */
export function inClosing(task: Pick<TaskView, 'debt'>): boolean {
	return owes(task, 'merge', 'cleanup');
}

/**
 * 还没起跑（等系统起会话）：没落地、没人在跑、也不欠任何动作。
 * 语义取自 (outcome, exec, debt)，不是字面量清单。
 */
export function isQueued(task: TaskFactInput): boolean {
	const facts = factsOf(task);
	return facts.outcome === null && facts.exec === 'none' && facts.debt === null;
}

/**
 * 能取消吗：还没落地，且欠的不是「收尾 / 验收 / 重启续跑」这几件**取消会打架**的事。
 * 旧 `CANCELLABLE` 的直接改写（`queued` 没有欠账 → 也允许）。
 */
export function canCancel(task: Pick<TaskView, 'outcome' | 'debt'>): boolean {
	if (task.outcome !== null) return false;
	const actions = task.debt?.actions ?? [];
	return !actions.some((action) => ['accept', 'merge', 'cleanup', 'resume'].includes(action));
}

/** 能发话续跑吗：还没落地，并且有会话可以唤醒。 */
export function canResume(task: Pick<TaskView, 'outcome' | 'sessionId'>): boolean {
	return task.outcome === null && Boolean(task.sessionId);
}

/** 能归档吗（会话视角）：还在跑 / 随时会续跑 / 等验收 —— 见 `chat/archive-guard.ts`。 */
export function blocksArchive(task: Pick<TaskView, 'exec' | 'debt'>): boolean {
	if (task.exec !== 'none') return true;
	return owes(task, 'answer', 'accept');
}

/* ------------------------------------------------------------------ fold */

export interface FoldOptions {
	/** 每条事件在 `.jsonl` 里的行号（与 events 同序同长）；不给就按 1..n 兜底。 */
	lines?: readonly number[];
}

interface Draft extends TaskView {}

/** 情形 → 旧标签同名的 history 条目。 */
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

/** 事件带来的欠账（情形默认值 + 事件里更具体的那部分）；`since` 由 `nextDebt` 定。 */
function debtOf(event: TaskEvent, situation: TaskSituation): TaskDebt | null {
	const shape = situationShape(situation);
	if (!shape.owedBy) return null;
	// 事件能细化「欠谁 / 欠什么」：交棒看 owner，挂住看运维者，收尾看 stage。
	let owedBy: TaskDebtOwner = shape.owedBy;
	let actions: string[] = [...shape.actions];
	if (event.kind === 'asked') {
		const owner = event.owedBy ?? event.waitingOn?.owner;
		if (owner === 'user') owedBy = 'user';
		else if (owner === 'main' || owner === 'hub' || owner === 'worker') owedBy = 'main';
	}
	if (event.kind === 'blocked') {
		if (event.owedBy) owedBy = event.owedBy;
		if (event.actions?.length) actions = [...event.actions];
	}
	if (event.kind === 'closing') {
		// 收尾流水线里的每一步都是「系统该动手」：只有清理那一步叫 `cleanup`，其余（merge / 记忆 / 归档…）
		// 一律归 `merge`——`inClosing()` 与 UI 只关心「这是收尾」，不需要认识每个步骤名。
		actions = [event.stage === 'cleanup' ? 'cleanup' : 'merge'];
	}
	return { owedBy, actions, since: event.at };
}

/** 两笔欠账是不是「同一笔」（欠谁、欠什么；不看 `since`）。 */
function sameObligation(a: TaskDebt, b: TaskDebt): boolean {
	return a.owedBy === b.owedBy && a.actions.length === b.actions.length && a.actions.every((action, i) => action === b.actions[i]);
}

/**
 * `debt.since` = **开账时刻**（不是「上次重启」）。
 *
 * - 欠的人 / 欠的事变了 = 开了一笔新账 → `since` 就是这条事件的 `at`；
 * - 没变 = 同一笔账，沿用旧 `since`（连对象一起沿用：`why.facts` 不把「什么都没改」的事件记成依据）；
 * - 两个例外**不算**新账：`resumed`（进程重启后接着干同一件事，账没换人）与
 *   `closing → closing`（同一条收尾流水线往下一步走）。
 *
 * 事实事件（`usage` / `patched` / `turn`）根本不进这里（它们不推情形），所以刷不动 `since`。
 */
function nextDebt(
	previous: TaskDebt | null,
	next: TaskDebt | null,
	kind: TaskEventKind,
	previousSituation: TaskSituation,
): TaskDebt | null {
	if (!next) return null;
	if (!previous) return next;
	if (sameObligation(previous, next)) return previous;
	const continues = kind === 'resumed' || (kind === 'closing' && previousSituation === 'closing');
	return continues ? { ...next, since: previous.since } : next;
}

/**
 * 一条事件在 draft 上的效果。顺序：先判顺序，再改（判不过就抛，draft 不动）。
 * 事实事件（usage / turn / patched）也在这里处理：它们不进 history、不改情形。
 */
function applyEvent(draft: Draft, event: TaskEvent, line: number, facts: TaskFactRef[]): void {
	const before: { exec: TaskExec; debt: TaskDebt | null; outcome: TaskFinal | null } = {
		exec: draft.exec,
		debt: draft.debt,
		outcome: draft.outcome,
	};
	draft.updatedAt = Math.max(draft.updatedAt, event.at);
	const happen = (situation: TaskSituation): void => {
		const previousSituation = draft.status;
		// 离开冻结（不是恢复）时把这一段并进 pausedMs；恢复也一样，只是同时回 running。
		if (draft.pausedAt !== null && situation !== 'paused') {
			draft.pausedMs = Math.max(0, draft.pausedMs + Math.max(0, event.at - draft.pausedAt));
			draft.pausedAt = null;
		}
		draft.status = situation;
		const shape = situationShape(situation);
		draft.exec = shape.exec;
		draft.outcome = shape.outcome;
		draft.debt = nextDebt(draft.debt, debtOf(event, situation), event.kind, previousSituation);
		if (shape.exec === 'running' && draft.startedAt === null) draft.startedAt = event.at;
		if (shape.exec === 'frozen' && situation === 'paused') draft.pausedAt = event.at;
		// 进终态 / 进冻结 / 等答案时，暂停请求都要作废：那一轮的边界永远不会来了。
		if (situation !== 'running') {
			draft.pauseRequestedAt = null;
			if (situation !== 'paused') draft.pauseReason = null;
		}
		draft.history = trimHistory([...draft.history, historyEntry(event, situation)]);
	};

	switch (event.kind) {
		case 'created': {
			// 只有第一行能是 created（fold 在入口检查），这里只补身份字段。
			break;
		}
		case 'started':
		case 'resumed':
		case 'answered':
		case 'unblocked':
		case 'budget_granted':
		case 'thawed': {
			// `resumed` 可能是「重启后从 running 原地接着跑」（没先写 `session_lost`）：
			// 停机前那一轮由 store 在重开前按零时长结掉，这里不碰 `turnStartedAt`
			// （续跑的 prompt 会同步写一条新的 turn:start，不能被折叠回去）。
			// `resumed.lostMs` 也**故意不读**：它是审计值，不是情形依据（见 `ResumedEvent` 的注释）。
			happen('running');
			// 这一组只差在附带事实：`thawed`（暂停恢复）不清 error（冻结前那条错还要给人看），
			// `started` 只在重启续跑（`ref=auto-resume`）时清，其余一律清掉。
			if (event.kind !== 'thawed' && (event.kind !== 'started' || event.ref === 'auto-resume')) draft.error = null;
			if (event.kind === 'started' && typeof event.sessionId === 'string') draft.sessionId = event.sessionId;
			if (event.kind === 'budget_granted')
				draft.budget = { ...draft.budget, maxTokens: Math.max(0, Math.round(Number(event.maxTokens) || 0)) };
			break;
		}
		case 'froze': {
			// 冻结是安全点：这一轮到这里就结束了。旧代码由调用方 `settleTurn` 补这一段，
			// 现在 fold 自己结算（有 `turn` 没结算就先并进 activeMs，再清掉起跑时间）。
			if (draft.turnStartedAt !== null) {
				draft.activeMs = Math.max(0, draft.activeMs) + Math.max(0, event.at - draft.turnStartedAt);
				draft.turnStartedAt = null;
			}
			happen('paused');
			// 事件没带原因就保留原来的（`hub_pause` 先 patch 原因、再在轮次边界冻；不要在这一步抹掉）。
			if (event.pauseReason !== undefined) draft.pauseReason = event.pauseReason;
			break;
		}
		case 'asked': {
			happen('waiting');
			draft.waitingOn = event.waitingOn ?? {
				kind: 'decision',
				ref: event.requestId,
				owner: event.owedBy === 'user' ? 'user' : 'main',
				since: event.at,
			};
			break;
		}
		case 'budget_exhausted': {
			happen('exhausted');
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
				...(event.cost ? { cost: event.cost } : {}),
				...(event.warning ? { warning: event.warning } : {}),
				...(event.late ? { late: true } : {}),
			};
			draft.result = result;
			if (draft.outcome !== null) {
				// 终态之后到的交卷：只记账，不改结果（`late` 标出来）。
				draft.result = { ...result, late: true };
				draft.history = trimHistory([...draft.history, historyEntry(event, draft.status)]);
				if (event.ref === 'process-restart') draft.error = draft.error ?? null;
				break;
			}
			happen('reported');
			draft.error = event.ref === 'process-restart' ? draft.error : null;
			break;
		}
		case 'blocked': {
			happen('blocked');
			if (event.reason) draft.error = clip(event.reason, 500);
			if (event.waitingOn) draft.waitingOn = event.waitingOn;
			break;
		}
		case 'session_lost': {
			happen('interrupted');
			// `ref` 空 = 不知道为什么断的（人为中断 / 旧数据）：不往 `error` 里写空串。
			if (event.ref) draft.error = clip(event.ref, 200);
			draft.turnStartedAt = null;
			break;
		}
		case 'closing': {
			happen('closing');
			draft.closing = {
				step: String(event.stage),
				retries: 0,
				...(draft.closing?.data ? { data: { ...draft.closing.data } } : {}),
			};
			draft.waitingOn = null;
			break;
		}
		case 'closed': {
			happen(event.outcome);
			draft.endedAt = event.at;
			draft.waitingOn = null;
			// `reason` 是「为什么落地」的审计文字（history），**不是** `error`：error 只由显式补丁写。
			// 终态把在跑的那一轮结算掉（cancel / abort 走不到 turn 结束）。
			if (draft.turnStartedAt !== null) {
				draft.activeMs = Math.max(0, draft.activeMs) + Math.max(0, event.at - draft.turnStartedAt);
				draft.turnStartedAt = null;
			}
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
	// 依据行：只有真改了哪一维的事件才记（事实事件不参与）。
	if (draft.exec !== before.exec || draft.debt !== before.debt || draft.outcome !== before.outcome) {
		const changed: string[] = [];
		if (draft.debt !== before.debt) changed.push('debt');
		if (draft.exec !== before.exec) changed.push('exec');
		if (draft.outcome !== before.outcome) changed.push('outcome');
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
	if (fields.pauseRequestedAt !== undefined)
		draft.pauseRequestedAt = fields.pauseRequestedAt === null ? null : Number(fields.pauseRequestedAt) || null;
	if (fields.pauseReason !== undefined)
		draft.pauseReason = fields.pauseReason === null ? null : clip(String(fields.pauseReason), 200) || null;
	if (fields.budget) draft.budget = { ...draft.budget, ...fields.budget };
	if (fields.budgetFlags !== undefined) draft.budgetFlags = fields.budgetFlags;
	if (fields.isolation) draft.isolation = { ...fields.isolation };
	if (fields.worktreeId !== undefined) draft.worktreeId = fields.worktreeId ?? null;
	if (fields.waitingOn !== undefined) draft.waitingOn = fields.waitingOn;
	if (fields.closing !== undefined)
		draft.closing = fields.closing === null ? null : { ...fields.closing, data: { ...(fields.closing.data ?? {}) } };
	if (fields.result !== undefined) draft.result = fields.result;
	if (fields.activeMs !== undefined) draft.activeMs = Math.max(0, Number(fields.activeMs) || 0);
	if (fields.pausedMs !== undefined) draft.pausedMs = Math.max(0, Number(fields.pausedMs) || 0);
	if (fields.startedAt !== undefined) draft.startedAt = fields.startedAt === null ? null : Number(fields.startedAt) || null;
}

/** 一句人话：谁欠谁什么、凭哪一行；落地了就说落地在哪儿。 */
function summaryOf(draft: Draft, facts: readonly TaskFactRef[]): string {
	const cited = facts.length ? facts.map((fact) => `${fact.kind}@${fact.event}`).join(' + ') : '没有任何状态事件';
	if (draft.outcome) {
		const line = [...facts].reverse().find((fact) => fact.effect.includes('outcome'));
		return `已落地 ${draft.outcome}（事件 ${line ? `${line.kind}@${line.event}` : cited}，${draft.history.length} 条情形变化）`;
	}
	if (!draft.debt) return `情形 ${draft.status}：不欠任何动作（${cited}）`;
	const actions = draft.debt.actions.join('/');
	return `情形 ${draft.status}：欠 ${draft.debt.owedBy} 的 ${actions}，自 ${new Date(draft.debt.since).toISOString()}（${cited}）`;
}

/**
 * 纯 fold。同样的（事件日志）一定得出同样的视图：能重放、能测、能对账。
 *
 * 三条**故意**的规则：
 *  - 第一行必须是 `created`，否则抛 `E_EVENT_ORDER`（不猜、不兜底）；
 *  - 当前情形不认识的事件 → 抛 `E_EVENT_ORDER`（这就是「非法序列」的全部判定）；
 *  - `debt` / `exec` / `outcome` 只从情形表来（`TASK_SITUATION_SHAPE`），别处不另算。
 */
export function foldTask(events: readonly TaskEvent[], options: FoldOptions = {}): TaskView {
	if (!events.length) throw hubError('E_EVENT_EMPTY', '任务事件日志是空的：连 created 都没有');
	const first = events[0];
	if (first.kind !== 'created') {
		throw hubError('E_EVENT_ORDER', `任务事件日志第一行必须是 created（实际 ${first.kind}@${first.at}）`);
	}
	const created = first;
	const shape = situationShape('queued');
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
		depth: Number.isInteger(created.depth) ? Number(created.depth) : 1,
		delivery: created.delivery ?? (created.worktreeId || created.isolation?.mode === 'worktree' ? 'git' : 'shared'),
		stage: created.stage ?? 'develop',
		planId: typeof created.planId === 'string' ? created.planId : null,
		stepId: typeof created.stepId === 'string' ? created.stepId : null,
		workspaceId: created.workspaceId ?? null,
		worktreeId: created.worktreeId ?? null,
		isolation: created.isolation ?? { mode: 'shared', reason: '未指定隔离', write: false, blockedBy: null },
		waitingOn: null,
		createdAt: created.at,
		updatedAt: created.at,
		history: [{ t: created.at, s: 'queued', by: created.by, ref: 'created' }],
		startedAt: null,
		activeMs: 0,
		turnStartedAt: null,
		timerAttached: null,
		timerTracked: true,
		endedAt: null,
		budget: {
			maxMs: Math.max(1, Math.round(Number(created.budget?.maxMs) || 0)) || 30 * 60_000,
			maxTokens: Math.max(1, Math.round(Number(created.budget?.maxTokens) || 0)) || 200_000,
		},		budgetFlags: null,
		usage: { tokens: null, calls: 0, input: null, output: null, cacheRead: null, cacheWrite: null },
		pauseRequestedAt: null,
		pausedAt: null,
		pausedMs: 0,
		pauseReason: null,
		rejects: 0,
		closing: null,
		result: null,
		inboxedAt: null,
		nudgedAt: null,
		error: null,
		staleAt: null,
		debt: null,
		exec: shape.exec,
		outcome: shape.outcome,
		why: { facts: [], summary: '' },
		events: events.length,
	};
	const facts: TaskFactRef[] = [];
	for (let i = 1; i < events.length; i += 1) {
		const event = events[i];
		const line = lineNumberAt(options.lines, i);
		const situation = draft.status;
		// 事实事件不推情形，任何时候都能追加；状态事件必须在这张情形表里。
		if (!eventAllowed(situation, event.kind, event.kind === 'closed' ? event.outcome : undefined)) {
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

/** 视图的 `status` 与 (debt, exec, outcome) 自洽吗（回归脚本用；不参与运行时判定）。 */
export function viewIsConsistent(view: Pick<TaskView, 'status' | 'exec' | 'debt' | 'outcome'>): boolean {
	const shape = situationShape(view.status);
	if (shape.exec !== view.exec) return false;
	if (shape.outcome !== view.outcome) return false;
	if (!shape.owedBy) return view.debt === null;
	if (!view.debt) return false;
	return shape.actions.includes(view.debt.actions[0]) || view.status === 'blocked' || view.status === 'closing';
}
