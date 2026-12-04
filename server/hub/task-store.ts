/**
 * 任务存储：`runtime/hub/tasks/<id>.json` + 内存索引 + 迁移表。
 *
 * 只做「存」和「状态机」，不做派活、收尾、通知。这样 spawn / report / sweep
 * 改起来互不牵连；提交点顺序在 `lifecycle.ts`，不在这里。
 */
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TASKS_DIR } from '../paths.ts';
import { recordMetric } from './metrics.ts';
// 计量统一入口（K20）：任务 / 会话 / metrics 的用量只在这一个模块里解释。
import { unknownUsage, usageSnapshotFromStats } from './usage.ts';
import type { UsageSnapshot } from './usage.ts';
// 自动续跑要重开会话，那是会话层的能力：走 `contracts.ts` 的注入点，不直接 import chat/agents
// （那会成环）；`task-view.ts` 只做纯派生，不反向 import 这里运行期符号，所以也不成环。
import { deps } from './contracts.ts';
import type { HubChat } from './contracts.ts';
import { emitTask } from './task-view.ts';
// 计时口径的唯一入口（清单 #2/#3/#12）：纯函数模块，metrics.ts 也 import 它，不成环。
import { formatActiveMs } from './timer.ts';
import { HUB_PAGE_DEFAULT, clip, hubError, isTaskId, newTaskId, pageLimit, pageOffset, positiveInt } from './util.ts';

// 兼容旧的 import 面（spawn / budget / plan-tree / decisions-flow 都从这里取），
// 实现只有 `timer.ts` 一份。
export { activeMsOf, formatActiveMs, pausedMsOf, TIMER_STATE_LABELS, timerStateOf } from './timer.ts';
export type { TimerState } from './timer.ts';

export type TaskStatus =
	| 'queued'
	| 'running'
	/**
	 * 安全点冻结（P2d1）：这一轮已经停稳，会话与模型上下文都还在，等主脑 `hub_send` 恢复。
	 * 冻结**必须腾出并发额度**（`occupiesSlot` = false），否则暂停等于白停；但班次还在，
	 * 所以 `isLive` = true（不许把同一个活再派一次）。
	 */
	| 'paused'
	| 'waiting'
	| 'blocked'
	/** 预算用尽：停在这里等用户决定（加时 / 收尾 / 放弃），不是失败。 */
	| 'exhausted'
	/** 已交卷，等验收（P4-1）：worker 认为做完了，但还没被接受。 */
	| 'reported'
	/** 验收通过、正在收尾（P4-2/P4-3）：merge / 清理 / 写记忆，幂等可续。 */
	| 'closing'
	| 'done'
	| 'failed'
	| 'cancelled'
	| 'interrupted';

export type TaskOutcome = 'done' | 'partial' | 'blocked' | 'failed';

/** 谁推进了这条迁移：系统 / 干活的那班 / 主脑 / 人；`migrated` 只由读旧数据时合成。 */
export type TaskHistoryBy = 'system' | 'worker' | 'main' | 'user' | 'migrated';

/**
 * 事实层（P3）：**状态迁移的唯一事实来源**。
 *
 * 一条 = 一次状态变化；`status` 只是它的只读投影（= 末条 `s`）。
 * 硬规则：**history 只由系统追加**，主脑/人的意见只能进计划步骤的 `acceptance`，永不进这里。
 * `ref` 记「因为什么」（`process-restart` / `turn#12` / PR URL…），`reason` 只在主脑/人的
 * 显式动作里必填——系统自己迁移不需要解释。
 */
export interface TaskHistoryEntry {
	t: number;
	s: TaskStatus;
	by: TaskHistoryBy;
	ref?: string;
	reason?: string;
}

/** history 保留的条数上限：只留最近 20 条，但永远留着第 1 条（知道从哪来）。 */
export const HISTORY_LIMIT = 20;

export interface TaskBudget {
	maxMs: number;
	maxTokens: number;
}

export interface TaskUsage {
	/** 累计 token；null = 还没有可信数字（不要拿上下文占用冒充）。 */
	tokens: number | null;
	calls: number;
	/**
	 * 四项明细（K20）：只有会话 stats 给出时才写，缺一项就是 null（不拿 0 冒充）。
	 * 写入口径见 `usage.ts`：四个都在时，它们的和一定等于 `tokens`；对不上就整组不写。
	 */
	input?: number | null;
	output?: number | null;
	cacheRead?: number | null;
	cacheWrite?: number | null;
}

/**
 * 预算越界记账（默认只记账、不停任务）：
 *   - `overTokens` / `overTimes`：越界过哪个维度（一旦越过就留着，不会因为下一跳没超而清掉）；
 *   - `firstSeenAt`：第一次发现越界的时间；它也当作「已经提示过派活者」的标记。
 * 旧任务没有这个字段：按 null 读，别在 UI 上留空白。
 */
export interface TaskBudgetFlags {
	overTokens?: boolean;
	overTimes?: boolean;
	firstSeenAt: number;
}

export interface TaskEvidence {
	kind: 'file' | 'cmd' | 'url' | 'session';
	ref: string;
	/** 文件类证据的行号（`ref` 里也可以直接写 `path:12`）。 */
	line?: number;
	/** 那一行应该包含的内容：收尾的 `evidence` 步骤据此机检（`closing.ts`）。 */
	contains?: string;
}

/** 收尾自述；S3 由 `hub_report` 写入，S1 只保留结构。 */
/** 收尾游标：只记「做到哪了」，步骤自己怎么实现不在这里。 */
export interface TaskClosing {
	/** 下一步要跑的步骤名；等于步骤表末尾之后表示只剩终态。 */
	step: string;
	/** 当前步骤已经重试几次（成功推进就清零）。 */
	retries: number;
	/** 步骤之间的交接数据（merge commit、冲突文件…）。 */
	data?: Record<string, unknown>;
}

export interface TaskResult {
	outcome: TaskOutcome;
	did: string;
	how: string;
	pitfalls: string[];
	tools: string[];
	evidence: TaskEvidence[];
	cost?: { tokens?: number; ms?: number };
	/**
	 * 平台加的提醒（worker 不填）：机检有出入但**没有拦住收尾**的事情。
	 * 目前只有证据核对（见 `closing.ts` 的 `evidenceStep`）：活已经干完，不该因为
	 * 一条证据对不上就把任务从 reported 掉进 blocked；提醒放这里，验收时看得见。
	 */
	warning?: string;
	/** 终态之后才到的交卷（P4-1）：记下来但不改状态。 */
	late?: boolean;
}

export type IsolationMode = 'worktree' | 'shared';

/** 交付方式：git = 开发在 worktree、合并走 PR；shared = 直接在共享目录串行写。 */
export type TaskDelivery = 'git' | 'shared';
/** 任务在五步流程里的位置；派活/验收是主脑步骤，不建 worker task。 */
export type TaskStage = 'develop' | 'merge' | 'cleanup';

/** 这个任务到底在哪儿跑、为什么；`hub_spawn` 的返回值、UI 与串行队列都读它。 */
export interface TaskIsolation {
	mode: IsolationMode;
	/** 自证：为什么开到了 worktree / 为什么只能 shared。 */
	reason: string;
	/** 岗位有写工具：决定要不要进同工作区的串行队列。 */
	write: boolean;
	/** shared + write 且前面还有写任务时，排队等它结束。 */
	blockedBy?: string | null;
}

/** 零号原则（docs/hub-lead-model.md §0）：非终态任务必须答得出「在等谁」。 */
export interface TaskWaitingOn {
	kind: 'decision' | 'approval' | 'user' | 'worker' | 'queue' | 'budget';
	ref?: string | null;
	owner: 'main' | 'user' | 'worker' | 'hub';
	since: number;
}

export interface Task {
	v: 1;
	id: string;
	title: string;
	goal: string;
	status: TaskStatus;
	/** 执行岗位（CARD id）。 */
	agent: string;
	/** 班次的 pi sessionId；起会话前是 null。 */
	sessionId: string | null;
	/** 派活者；agent/domain 用于父会话不在内存时重开它（叫醒）。 */
	parent: { sessionId: string; taskId: string | null; agent: string | null; domain: string | null };
	depth: number;
	/** 交付与流程位置：主脑派活时定，收尾/UI 都读它。 */
	delivery: TaskDelivery;
	stage: TaskStage;
	/** 绑定的计划步骤；只做追溯，计划状态仍由主脑通过 hub_plan 写。 */
	planId: string | null;
	stepId: string | null;
	workspaceId: string | null;
	worktreeId: string | null;
	/** 隔离实况：派活当时算出来的，不靠猜。 */
	isolation: TaskIsolation;
	/** 停在哪、为什么停、该谁动；null = 没在等。 */
	waitingOn: TaskWaitingOn | null;
	createdAt: number;
	/** 最后一次状态迁移的墙钟；旧任务没有这个字段时按 createdAt 读。 */
	updatedAt: number;
	/** 事实层：每次状态迁移一条，最近 `HISTORY_LIMIT` 条（首条常驻）；`status` 是它的投影。 */
	history: TaskHistoryEntry[];
	startedAt: number | null;
	/** 累计「真在跑」的毫秒：只算模型 turn 执行期间，等答案 / 等审批 / 停机都不算。 */
	activeMs: number;
	/** 当前 turn 起跑的墙钟；null = 没在跑（settle 清零，重启对账也清零）。 */
	turnStartedAt: number | null;
	/**
	 * 轮次计时有没有**真的量到**过：`true` = 至少结算过一轮；`false` = 钩子没挂上 / 这一轮没记到
	 * （这时 `activeMs` 的 0 是「没测到」，不是真 0）；`null` = 老任务，不知道。
	 */
	timerAttached: boolean | null;
	/**
	 * 盘上这条记录里**有没有** `timerAttached` 字段：`false` = 老任务（读到 null 不等于「没挂上」）。
	 * 新建任务显式写 `null`，所以 `timerTracked: true` 才算「知道这一单的计时状态」。
	 */
	timerTracked: boolean;
	endedAt: number | null;
	budget: TaskBudget;
	/** 预算越界记账；null = 没越界过。 */
	budgetFlags: TaskBudgetFlags | null;
	usage: TaskUsage;
	/** 暂停请求（系统消化前）：非 null = 主脑要求在这一轮结束前停，此时 `status` 仍是 running。 */
	pauseRequestedAt: number | null;
	/** 真正冻结的墙钟；null = 没在冻结。恢复时用它累加 `pausedMs`。 */
	pausedAt: number | null;
	/** 累计冻结毫秒：每次恢复时累加；旧任务读作 0。 */
	pausedMs: number;
	/** 主脑给的暂停原因；恢复摘要里原样带上。 */
	pauseReason: string | null;
	/** 被打回重做的次数（P4-2）；验收时用来判断是不是反复不过。 */
	rejects: number;
	/** 收尾流水线的游标（P4-3）：停在哪一步、重试了几次、步骤留下的数据。 */
	closing: TaskClosing | null;
	result: TaskResult | null;
	/** 结果进收件箱的时间；null = 还没投递。 */
	inboxedAt: number | null;
	/** 已经提醒过「你还没收尾」的时间；null = 没提醒过。 */
	nudgedAt: number | null;
	error: string | null;
	/**
	 * 启动归一发现「被重启打断、但也过了时效」的时间：**只打标记，不改状态**。
	 * 旧的打断是噪音，不值得在每次重启时复活；留着这个字段是为了以后查「为什么它没自愈」。
	 */
	staleAt?: number | null;
}

/**
 * 上限默认值。都可被环境变量覆盖，但**没有关闭开关**：
 * 「能派活」和「能无限派活」是两件事，后者不该是默认。
 */
export const HUB_LIMITS = {
	// 2 层：主脑 → 执行者 → 收尾委托（merge 冲突时起一个同 worktree 的解冲突任务）。
	// 再深就不批了：委托只该为「收尾必须有人动手」存在，不该变成无限套娃。
	maxDepth: positiveInt(process.env.PI_HUB_MAX_DEPTH, 2),
	maxLive: positiveInt(process.env.PI_HUB_MAX_LIVE, 2),
	maxChildren: positiveInt(process.env.PI_HUB_MAX_CHILDREN, 5),
	maxAgents: positiveInt(process.env.PI_HUB_MAX_AGENTS, 50),
	/** 同一个任务最多被打回几次：超过还是不过，说明目标写错了，该换做法而不是再返修一轮。 */
	maxRejects: positiveInt(process.env.PI_HUB_MAX_REJECTS, 3),
	taskMaxMs: positiveInt(process.env.PI_HUB_TASK_MAX_MS, 30 * 60_000),
	taskMaxTokens: positiveInt(process.env.PI_HUB_TASK_MAX_TOKENS, 200_000),
	/** 自动叫醒：首条立即醒，之后 minWakeInterval 内合并；窗口内最多 maxWakesPerHour 次。 */
	minWakeInterval: positiveInt(process.env.PI_HUB_MIN_WAKE_MS, 2 * 60_000),
	wakeWindowMs: positiveInt(process.env.PI_HUB_WAKE_WINDOW_MS, 60 * 60_000),
	maxWakesPerHour: positiveInt(process.env.PI_HUB_MAX_WAKES_PER_HOUR, 30),
	/** `hub_say` 的限频与 `now` 配额。 */
	sayMinInterval: positiveInt(process.env.PI_HUB_SAY_MIN_INTERVAL_MS, 2 * 60_000),
	nowQuota: positiveInt(process.env.PI_HUB_NOW_QUOTA, 5),
} as const;

const STATUSES: readonly TaskStatus[] = [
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
];

/** 终态：不可再变；任务文件保留，会话文件也保留。 */
const TERMINAL: readonly TaskStatus[] = ['done', 'failed', 'cancelled'];
/** 活班次（还会被推进）：interrupted 不算 —— 进程已经没了。paused 算：班次还在，只是冻着。 */
const ACTIVE: readonly TaskStatus[] = ['queued', 'running', 'paused', 'waiting', 'blocked', 'exhausted', 'closing'];

/**
 * 进这些状态时清掉暂停请求（5.1）：它们的共同点是「不在跑」——那一轮的边界永远不会来了，
 * 留着 `pauseRequestedAt` 就是一个永远消化不掉的请求（实测 `t-mwysx24m-e156` 的 `done` 任务）。
 * 比 `TERMINAL` 宽：`reported` / `exhausted` / `interrupted` 虽然还能被推回 running，
 * 但请求登记的是「停在那一次 running 的边界」，跨过这个边界就该作废。
 */
const PAUSE_SEALED: readonly TaskStatus[] = ['reported', 'done', 'cancelled', 'failed', 'exhausted', 'interrupted'];

/** 只允许这些边；其余一律 E_TRANSITION（状态机写死，避免「顺手」跳状态）。 */
const TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
	// queued → failed 必须留着：建任务之后、起会话之前失败（worktree 建不出来、岗位卡读不到、
	// prompt 发不出去）是真实存在的路径。缺这条边时，那些 `.catch(() => undefined)` 会把
	// E_TRANSITION 吞掉，任务永久停在 queued —— 磁盘上留下一个「有人派了活但没人跑」的僵尸。
	queued: ['running', 'failed', 'cancelled', 'interrupted'],
	// running → paused：暂停请求被系统在轮次边界（或超时 abort 后）消化；**不 abort 正在进行的调用**，
	// 否则会留下半截产物。状态只由系统写：主脑只写 pauseRequestedAt，改 status 是消化那一步的事。
	running: ['done', 'waiting', 'blocked', 'failed', 'cancelled', 'interrupted', 'exhausted', 'reported', 'paused'],
	// paused = 安全点冻结：会话与上下文都还在。
	// running：hub_send 恢复（累加 pausedMs，注入断点摘要）；
	// cancelled：主脑放弃；interrupted：进程重启打断（重启不自动继续，只是记下事实）；
	// failed：恢复时发现会话已经坏了（旧会话打不开、起不来），只能判死。
	paused: ['running', 'cancelled', 'failed', 'interrupted'],
	// exhausted = 等用户决定：加时回 running，放弃走 cancelled；也能被进程重启打断。
	// reported 必须留着：预算用尽不等于活没干完 —— worker 在烧完的那一轮里可能已经能交卷，
	// 缺这条边时 `hub_report` 直接撞 E_TRANSITION，只能靠人手动改盘。closing 同理（直接验收）。
	exhausted: ['running', 'reported', 'closing', 'cancelled', 'interrupted'],
	// reported = 交卷待验收：可重复交卷（最后一次为准），也可被打回重做。
	reported: ['reported', 'closing', 'running', 'cancelled', 'interrupted', 'failed'],
	// closing = 收尾流水线：每步幂等，重启后能接着做；失败就落到 failed。
	closing: ['closing', 'blocked', 'done', 'failed', 'cancelled', 'interrupted'],
	// waiting = 交棒中（有未结决策）：答案回来回 running，也能被取消/中断。
	waiting: ['running', 'cancelled', 'interrupted', 'failed'],
	blocked: ['running', 'closing', 'cancelled', 'failed'],
	// interrupted → reported：被重启打断、但已经交过卷的只需补记账（`recoverInterruptedTasks`，
	// 它只改状态、不唤醒会话）。
	// interrupted → running：**启动自动续跑**（`autoResumeInterrupted`，K12）——没交卷、末条
	// `ref=process-restart` 的，启动时重开会话注入一句「服务重启了，继续执行。」接着干。
	interrupted: ['running', 'cancelled', 'reported'],
	done: [],
	failed: [],
	cancelled: [],
};

export function isTaskStatus(value: unknown): value is TaskStatus {
	return typeof value === 'string' && (STATUSES as readonly string[]).includes(value);
}

export function isTerminal(status: TaskStatus): boolean {
	return TERMINAL.includes(status);
}

export function isActive(status: TaskStatus): boolean {
	return ACTIVE.includes(status);
}

/**
 * 班次还在（会话没有销毁，随时可能接着跑）：`queued` 只是排队，不该挤掉别人。
 * `paused` 算：冻结的是这一轮，不是任务本身——同一个活不许再派一次。
 */
export function isLive(status: TaskStatus): boolean {
	return status === 'running' || status === 'blocked' || status === 'paused';
}

/** 冻结中：会话与上下文都还在，只是不推进；恢复要等主脑 `hub_send`。 */
export function isFrozen(status: TaskStatus): boolean {
	return status === 'paused';
}

/**
 * 占并发额度（`PI_HUB_MAX_LIVE`）的状态。
 *
 * 只有「模型正在跑」和「随时会被叫起来跑」（waiting 等决策）算。
 * `blocked` / `exhausted` 不算：它们已经停了、等的是人，把额度记在它们头上会变成死锁——
 * 两个 blocked 就能吃光 maxLive=2，之后任何派活都是 E_LIMIT_LIVE，而人还不知道该点哪里。
 * `paused` 也不算：冻结语义就是「把额度让出来」，否则暂停之后还是派不出活，等于白停。
 */
export function occupiesSlot(status: TaskStatus): boolean {
	return status === 'running' || status === 'waiting';
}


/** 任务列表里的一行字：取目标第一行，截断；没有目标才用占位。 */
export function deriveTitle(goal: string): string {
	const first = String(goal ?? '')
		.split('\n')
		.map((line) => line.trim())
		.find(Boolean);
	return clip(first ?? '', 80) || '未命名任务';
}

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
	if (!TRANSITIONS[from].includes(to)) {
		const allowed = TRANSITIONS[from].length ? TRANSITIONS[from].join(' / ') : '（终态，不可再变）';
		throw hubError('E_TRANSITION', `任务状态不能从 ${from} 变成 ${to}；允许：${allowed}`);
	}
}

/* ------------------------------ 存储 ------------------------------ */

function taskPath(id: string): string {
	return join(TASKS_DIR, `${id}.json`);
}

let index: Map<string, Task> | null = null;
let loading: Promise<void> | null = null;
/** 同一毫秒建多个任务时，createdAt 必须严格递增：串行队列靠它排 FIFO。 */
let createdAtFloor = 0;
let writeQueue: Promise<void> = Promise.resolve();
const warned = new Set<string>();

function warnOnce(key: string, error: unknown): void {
	if (warned.has(key)) return;
	warned.add(key);
	process.stderr.write(`[hub] ${key}：${error instanceof Error ? error.message : String(error)}\n`);
}

function normalizeDelivery(raw: any): TaskDelivery {
	if (raw?.delivery === 'git' || raw?.delivery === 'shared') return raw.delivery;
	// 旧任务没有 delivery：有 worktree 就是 git，否则按共享目录处理。
	if (raw?.worktreeId || raw?.isolation?.mode === 'worktree') return 'git';
	return 'shared';
}

function normalizeStage(raw: any): TaskStage {
	if (raw?.stage === 'develop' || raw?.stage === 'merge' || raw?.stage === 'cleanup') return raw.stage;
	// merge / cleanup 是 git 专属；旧任务没有 stage 时按开发任务处理。
	return 'develop';
}

function normalizeIsolation(raw: any): TaskIsolation {
	const got = raw?.isolation && typeof raw.isolation === 'object' ? raw.isolation : undefined;
	if (got && (got.mode === 'worktree' || got.mode === 'shared')) {
		return {
			mode: got.mode,
			reason: clip(String(got.reason ?? ''), 200) || 'legacy',
			write: Boolean(got.write),
			blockedBy: typeof got.blockedBy === 'string' ? got.blockedBy : null,
		};
	}
	// 旧任务文件没有这个字段：按 worktreeId 反推，别在 UI 上留空白。
	const mode: IsolationMode = typeof raw?.worktreeId === 'string' && raw.worktreeId ? 'worktree' : 'shared';
	return { mode, reason: 'legacy：这个任务没有隔离记录', write: false, blockedBy: null };
}

function normalizeWaitingOn(raw: any): TaskWaitingOn | null {
	const got = raw?.waitingOn;
	if (!got || typeof got !== 'object') return null;
	const kinds: TaskWaitingOn['kind'][] = ['decision', 'approval', 'user', 'worker', 'queue', 'budget'];
	const owners: TaskWaitingOn['owner'][] = ['main', 'user', 'worker', 'hub'];
	if (!kinds.includes(got.kind) || !owners.includes(got.owner)) return null;
	return {
		kind: got.kind,
		ref: typeof got.ref === 'string' ? got.ref : null,
		owner: got.owner,
		since: Number(got.since) || Date.now(),
	};
}

const HISTORY_BY: readonly TaskHistoryBy[] = ['system', 'worker', 'main', 'user', 'migrated'];

/** 超出上限时丢最旧的，但首条常驻：出问题了得能回答「这个任务从哪来」。 */
function trimHistory(history: readonly TaskHistoryEntry[]): TaskHistoryEntry[] {
	if (history.length <= HISTORY_LIMIT) return [...history];
	return [history[0], ...history.slice(history.length - (HISTORY_LIMIT - 1))];
}

function normalizeHistoryEntry(raw: any, fallbackT: number): TaskHistoryEntry | undefined {
	if (!raw || typeof raw !== 'object' || !isTaskStatus(raw.s)) return undefined;
	const by = HISTORY_BY.includes(raw.by) ? (raw.by as TaskHistoryBy) : 'system';
	const entry: TaskHistoryEntry = { t: Number(raw.t) || fallbackT, s: raw.s, by };
	if (typeof raw.ref === 'string' && raw.ref.trim()) entry.ref = clip(raw.ref, 200);
	if (typeof raw.reason === 'string' && raw.reason.trim()) entry.reason = clip(raw.reason, 500);
	return entry;
}

/**
 * 事实层归一（P3）：
 *  - 有 history：校验并截断，`status` 一律取末条（两个字段永不打假）；末条跟顶层 status
 *    对不上（半截写入 / 手改过的盘）时补一条 `by: 'migrated'`，让投影回到盘上的事实；
 *  - 没 history（旧任务）：合成一条 `by: 'migrated'`，`t` 用 updatedAt ?? createdAt。
 */
function normalizeHistory(raw: any, status: TaskStatus, updatedAt: number): TaskHistoryEntry[] {
	const list = Array.isArray(raw?.history)
		? (raw.history
				.map((entry: unknown) => normalizeHistoryEntry(entry, updatedAt))
				.filter(Boolean) as TaskHistoryEntry[])
		: [];
	if (!list.length) return [{ t: updatedAt, s: status, by: 'migrated' }];
	const last = list[list.length - 1];
	if (last.s !== status) list.push({ t: Math.max(updatedAt, last.t), s: status, by: 'migrated' });
	return trimHistory(list);
}

function normalizeTask(raw: any, expectedId: string): Task | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	if (raw.id !== expectedId || !isTaskId(raw.id)) return undefined;
	if (!isTaskStatus(raw.status)) return undefined;
	const parent = raw.parent && typeof raw.parent === 'object' ? raw.parent : {};
	const parentSessionId = typeof parent.sessionId === 'string' ? parent.sessionId : '';
	if (!parentSessionId) return undefined;
	const createdAt = Number(raw.createdAt) || Date.now();
	const updatedAt =
		Number(raw.updatedAt) || Number(raw.endedAt) || Number(raw.startedAt) || createdAt;
	// 事实层先归一，`status` 再取它的投影（旧数据在这里补出 `by: 'migrated'` 的首条）。
	const history = normalizeHistory(raw, raw.status, updatedAt);
	return {
		v: 1,
		id: raw.id,
		title: typeof raw.title === 'string' ? raw.title : deriveTitle(String(raw.goal ?? '')),
		goal: typeof raw.goal === 'string' ? raw.goal : '',
		status: history[history.length - 1].s,
		agent: typeof raw.agent === 'string' ? raw.agent : '',
		sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
		parent: {
			sessionId: parentSessionId,
			taskId: typeof parent.taskId === 'string' ? parent.taskId : null,
			agent: typeof parent.agent === 'string' ? parent.agent : null,
			domain: typeof parent.domain === 'string' ? parent.domain : null,
		},
		depth: Number.isInteger(raw.depth) ? raw.depth : 1,
		delivery: normalizeDelivery(raw),
		stage: normalizeStage(raw),
		planId: typeof raw.planId === 'string' && /^p-[a-z0-9-]{4,40}$/.test(raw.planId) ? raw.planId : null,
		stepId: typeof raw.stepId === 'string' ? clip(raw.stepId, 40) : null,
		workspaceId: typeof raw.workspaceId === 'string' ? raw.workspaceId : null,
		worktreeId: typeof raw.worktreeId === 'string' ? raw.worktreeId : null,
		isolation: normalizeIsolation(raw),
		waitingOn: normalizeWaitingOn(raw),
		createdAt,
		updatedAt,
		history,
		startedAt: Number(raw.startedAt) || null,
		// 旧任务没有这两个字段：按「没跑过」补，别把历史任务的墙钟时间误算成 active。
		activeMs: Number.isFinite(raw.activeMs) && Number(raw.activeMs) > 0 ? Number(raw.activeMs) : 0,
		turnStartedAt: Number(raw.turnStartedAt) || null,
		// 旧任务没这个字段：读作 null（不知道），别替它断言「量到过 / 没量到」。
		timerAttached: raw.timerAttached === true ? true : raw.timerAttached === false ? false : null,
		// 字段在不在本身是事实：老任务没有它，读作 null 不能当成「新建任务还没跑」。
		timerTracked: Object.hasOwn(raw, 'timerAttached'),
		// 暂停字段（P2d1）：旧任务没这四个字段，按「没暂停过」读，别在 UI 上留空白。
		pauseRequestedAt: Number(raw.pauseRequestedAt) || null,
		pausedAt: Number(raw.pausedAt) || null,
		pausedMs: Number.isFinite(raw.pausedMs) && Number(raw.pausedMs) > 0 ? Number(raw.pausedMs) : 0,
		pauseReason: typeof raw.pauseReason === 'string' && raw.pauseReason.trim() ? clip(raw.pauseReason, 200) : null,
		endedAt: Number(raw.endedAt) || null,
		budget: {
			maxMs: positiveInt(raw.budget?.maxMs, HUB_LIMITS.taskMaxMs),
			maxTokens: positiveInt(raw.budget?.maxTokens, HUB_LIMITS.taskMaxTokens),
		},
		budgetFlags:
			raw.budgetFlags && typeof raw.budgetFlags === 'object' && Number(raw.budgetFlags.firstSeenAt)
				? {
						...(raw.budgetFlags.overTokens ? { overTokens: true } : {}),
						...(raw.budgetFlags.overTimes ? { overTimes: true } : {}),
						firstSeenAt: Number(raw.budgetFlags.firstSeenAt),
					}
				: null,
		usage: {
			tokens: Number.isFinite(raw.usage?.tokens) ? Number(raw.usage.tokens) : null,
			calls: Number(raw.usage?.calls) || 0,
			// 旧任务没有四项明细：读作 null（「没测到」），不要补 0。
			input: Number.isFinite(raw.usage?.input) ? Number(raw.usage.input) : null,
			output: Number.isFinite(raw.usage?.output) ? Number(raw.usage.output) : null,
			cacheRead: Number.isFinite(raw.usage?.cacheRead) ? Number(raw.usage.cacheRead) : null,
			cacheWrite: Number.isFinite(raw.usage?.cacheWrite) ? Number(raw.usage.cacheWrite) : null,
		},
		rejects: Number(raw.rejects) || 0,
		closing:
			raw.closing && typeof raw.closing === 'object' && typeof raw.closing.step === 'string'
				? {
						step: raw.closing.step,
						retries: Number(raw.closing.retries) || 0,
						...(raw.closing.data && typeof raw.closing.data === 'object' ? { data: raw.closing.data } : {}),
					}
				: null,
		result: raw.result && typeof raw.result === 'object' ? (raw.result as TaskResult) : null,
		inboxedAt: Number(raw.inboxedAt) || null,
		nudgedAt: Number(raw.nudgedAt) || null,
		error: typeof raw.error === 'string' ? raw.error : null,
	};
}

/** 扫目录重建索引；坏文件跳过并只吵一次，不让一条脏数据拖垮整个中枢。 */
export async function loadTasks(): Promise<void> {
	const next = new Map<string, Task>();
	let entries: string[] = [];
	try {
		entries = await readdir(TASKS_DIR);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== 'ENOENT') warnOnce('读取任务目录失败', error);
	}
	for (const name of entries) {
		if (!name.endsWith('.json')) continue;
		const id = name.slice(0, -'.json'.length);
		if (!isTaskId(id)) continue;
		try {
			const task = normalizeTask(JSON.parse(await readFile(join(TASKS_DIR, name), 'utf8')), id);
			if (task) next.set(task.id, task);
			else warnOnce(`任务格式不认识：${name}`, '已跳过');
		} catch (error) {
			warnOnce(`任务文件损坏：${name}`, error);
		}
	}
	index = next;
	createdAtFloor = 0;
	for (const task of next.values()) createdAtFloor = Math.max(createdAtFloor, task.createdAt);
	bySession.clear();
	for (const task of next.values()) indexSession(task);
}

/**
 * sessionId → taskId 的反查索引（内存形态）。
 *
 * 为什么要有它：会话层不该认识任务存储。它只问「我这个 session 属于哪个任务」，
 * 由 hub 回答（`taskClaim`）；反过来 hub 的工具也不再需要会话替它转交 taskId。
 * 索引是 derived state：只在 `loadTasks` / `saveTask` 时重建，查询不落盘、不缓存结果。
 */
const bySession = new Map<string, string>();

function indexSession(task: Task): void {
	for (const [sessionId, taskId] of bySession) {
		if (taskId === task.id && sessionId !== task.sessionId) bySession.delete(sessionId);
	}
	if (task.sessionId) bySession.set(task.sessionId, task.id);
}

/** 按会话反查任务；进程还没加载任务时返回 undefined（查询永不等 IO）。 */
export function taskForSession(sessionId: string): Task | undefined {
	if (!sessionId || !index) return undefined;
	const taskId = bySession.get(sessionId);
	return taskId ? index.get(taskId) : undefined;
}

/** 会话层要的唯一事实：这个会话领了哪个任务、任务还活着吗。 */
/**
 * 会话层要的事实：领了哪个任务、状态字符串（只用于展示）、还活着吗。
 * `status` 故意保留成 string：会话层不该 import 任务状态机。
 */
export function taskClaim(sessionId: string): { taskId: string; status: string; live: boolean } | null {
	const task = taskForSession(sessionId);
	if (!task) return null;
	return { taskId: task.id, status: task.status, live: !isTerminal(task.status) };
}

export async function ensureLoaded(): Promise<void> {
	if (index) return;
	loading ??= loadTasks();
	await loading;
}

/** 串行写：并发 `hub_spawn` 不能把同一个文件写成半截。 */
function enqueueWrite(work: () => Promise<void>): Promise<void> {
	const next = writeQueue.then(work, work);
	writeQueue = next.catch(() => undefined);
	return next;
}

export async function saveTask(task: Task): Promise<Task> {
	let snapshot: Task = { ...task, history: trimHistory(task.history ?? []) };
	// 不经过 `transition` 直接写 status 的路径也要留事实：末条对不上新状态就补一条。
	// （`transition` 自己会先追加，所以这里不会重复。）
	const previous = index?.get(task.id);
	const last = snapshot.history[snapshot.history.length - 1];
	if ((previous && previous.status !== snapshot.status) || !last) {
		if (!last || last.s !== snapshot.status) {
			snapshot = {
				...snapshot,
				history: trimHistory([
					...snapshot.history,
					{ t: Math.max(snapshot.updatedAt ?? 0, last?.t ?? 0), s: snapshot.status, by: 'system' },
				]),
			};
		}
	}
	const persisted = snapshot;
	await enqueueWrite(async () => {
		await mkdir(TASKS_DIR, { recursive: true });
		const tmp = `${taskPath(task.id)}.${process.pid}.tmp`;
		await writeFile(tmp, `${JSON.stringify(persisted, null, 2)}\n`, 'utf8');
		await rename(tmp, taskPath(task.id));
	});
	index?.set(persisted.id, persisted);
	if (index) indexSession(persisted);
	return persisted;
}

/* ------------------------------ 读写 API ------------------------------ */

/**
 * 这棵 worktree 上还有哪些活任务（不含自己）。
 *
 * 为什么单独一个函数而不是 `listTasks()` 再过滤：`listTasks` 有 50 条上限，
 * 老任务会被截掉——而「树还有人用」恰恰可能是更早的父任务，漏判就会把现场删了。
 */
export async function activeTasksInWorktree(worktreeId: string, exceptId?: string): Promise<Task[]> {
	await ensureLoaded();
	return [...index!.values()].filter(
		(task) => task.id !== exceptId && task.worktreeId === worktreeId && !isTerminal(task.status) && task.status !== 'interrupted',
	);
}

export interface CreateTaskInput {
	goal: string;
	title?: string;
	agent: string;
	parent: { sessionId: string; taskId?: string | null; agent?: string | null; domain?: string | null };
	depth?: number;
	delivery?: TaskDelivery;
	stage?: TaskStage;
	planId?: string | null;
	stepId?: string | null;
	workspaceId?: string | null;
	worktreeId?: string | null;
	isolation?: TaskIsolation;
	budget?: Partial<TaskBudget>;
	now?: number;
}

/** 建任务只写 `queued`；起会话是 S2 的事。 */
export async function createTask(input: CreateTaskInput): Promise<Task> {
	await ensureLoaded();
	const goal = String(input.goal ?? '').trim();
	if (!goal) throw hubError('E_GOAL', '任务目标不能为空');
	const agent = String(input.agent ?? '').trim();
	if (!agent) throw hubError('E_AGENT', '任务必须指定执行岗位');
	const parentSessionId = String(input.parent?.sessionId ?? '').trim();
	if (!parentSessionId) throw hubError('E_PARENT', '任务必须记录派活会话');
	const requested = input.now ?? Date.now();
	// 并发 createTask 常落在同一毫秒；只按 createdAt 排序时，后来的任务可能被排到前面。
	// 这里把落盘时间戳抬成严格递增，FIFO 不依赖随机 id。
	const now = Math.max(requested, createdAtFloor + 1);
	createdAtFloor = now;
	let id = newTaskId(now);
	for (let attempt = 0; index!.has(id) && attempt < 3; attempt += 1) id = newTaskId(now);
	if (index!.has(id)) throw hubError('E_DUP', `任务 id 冲突：${id}`);
	const task: Task = {
		v: 1,
		id,
		title: input.title?.trim() ? clip(input.title, 120) : deriveTitle(goal),
		goal: clip(goal, 4000),
		status: 'queued',
		agent,
		sessionId: null,
		parent: {
			sessionId: parentSessionId,
			taskId: input.parent.taskId ?? null,
			agent: input.parent.agent?.trim() || null,
			domain: input.parent.domain?.trim() || null,
		},
		depth: Number.isInteger(input.depth) ? Number(input.depth) : 1,
		delivery:
			input.delivery ??
			(input.worktreeId || input.isolation?.mode === 'worktree' ? 'git' : 'shared'),
		stage: input.stage ?? 'develop',
		planId: input.planId ?? null,
		stepId: input.stepId ?? null,
		workspaceId: input.workspaceId ?? null,
		worktreeId: input.worktreeId ?? null,
		isolation: input.isolation ?? { mode: 'shared', reason: '未指定隔离', write: false, blockedBy: null },
		waitingOn: null,
		createdAt: now,
		updatedAt: now,
		history: [{ t: now, s: 'queued', by: 'system', ref: 'created' }],
		startedAt: null,
		activeMs: 0,
		turnStartedAt: null,
		timerAttached: null,
		timerTracked: true,
		pauseRequestedAt: null,
		pausedAt: null,
		pausedMs: 0,
		pauseReason: null,
		endedAt: null,
		budget: {
			maxMs: positiveInt(input.budget?.maxMs, HUB_LIMITS.taskMaxMs),
			maxTokens: positiveInt(input.budget?.maxTokens, HUB_LIMITS.taskMaxTokens),
		},
		budgetFlags: null,
		usage: { tokens: null, calls: 0, input: null, output: null, cacheRead: null, cacheWrite: null },
		rejects: 0,
		closing: null,
		result: null,
		inboxedAt: null,
		nudgedAt: null,
		error: null,
	};
	return saveTask(task);
}

export async function getTask(id: string): Promise<Task | undefined> {
	if (!isTaskId(id)) return undefined;
	await ensureLoaded();
	return index!.get(id);
}

export interface ListTasksOptions {
	limit?: number;
	/** 跳过前多少条（清单 #9 后半的翻页）：缺省 0；负值 / 非数字按 0 读，不抛。 */
	offset?: number;
	status?: TaskStatus;
}

/**
 * 新的在前；`/api/hub` 默认只取最近 50 条（`HUB_PAGE_DEFAULT.tasks`），翻页走 `offset`。
 *
 * 分页在**存储层**做（排序后 `slice(offset, offset + limit)`）：不让 HTTP 层拿
 * `listTasks({limit: 100000})` 再自己切——那只是把「一次读全库」搬到内存里，翻页就白做了。
 */
export async function listTasks(options: ListTasksOptions = {}): Promise<Task[]> {
	await ensureLoaded();
	const limit = pageLimit(options.limit, HUB_PAGE_DEFAULT.tasks);
	const offset = pageOffset(options.offset);
	return [...index!.values()]
		.filter((task) => !options.status || task.status === options.status)
		.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
		.slice(offset, offset + limit);
}

/**
 * 全体计数（与 `listTasks` 同过滤口径，但**不截断**）：`/api/hub` 的「一共多少」用它（清单 #9）。
 *
 * 为什么要单独一个函数：`listTasks` 默认只给最近 50 条，读侧拿 `tasks.length` 当总数就是假的
 * （部署态 224 单会写成 50）。计数与分页共用同一个过滤条件，但不共用 limit。
 */
export async function countTasks(options: Omit<ListTasksOptions, 'limit' | 'offset'> = {}): Promise<number> {
	await ensureLoaded();
	let count = 0;
	for (const task of index!.values()) {
		if (options.status && task.status !== options.status) continue;
		count += 1;
	}
	return count;
}

/**
 * 改状态。`patch` 不能覆盖 id / status / createdAt —— 那几个字段由状态机说了算。
 * 终态写 `endedAt`；回到 running（续跑）清掉 `endedAt`，任务重新算时间。
 *
 * `meta` 描述**是谁、因为什么**推进的（写进事实层 history）：默认 `by: 'system'`；
 * 主脑/人的显式动作必须给 `reason`（事实层不接受「只看到动作、不知道原因」）。
 */
export interface TransitionMeta {
	by?: TaskHistoryBy;
	ref?: string;
	reason?: string;
}

let mutationQueue: Promise<unknown> = Promise.resolve();

/**
 * 任务变更**整段**串行化（读 + 改 + 写），不只串行写盘。
 *
 * 只串行写盘不够：两个并发变更会读到同一份 current，各自改自己的字段再整份写回，
 * 后写的把先写的盖掉。`history` 会凭空少事件；`turnStartedAt` 会被 `transition`
 * 清回 null（真实现场：启动自动续跑先挂钩子，`prompt` 同步 emit `turn` →
 * `startTurn` 写起跑时间，紧接着 `running` 迁移用还没看到它的快照写回，这一轮就丢了，
 * 一轮长任务跑完 `activeMs` 仍是 0）。所以队列要在 `ensureLoaded` 之前排：
 * 一次只让一个变更完成「读当前 → 改 → 落盘」。
 *
 * 注意：入队的这段里**不能**再 await 别的入队变更（会自己等自己）；`saveTask` 走的是
 * 另一条写队列（`writeQueue`），可以嵌套。
 */
function serialize<T>(run: () => Promise<T>): Promise<T> {
	const next = mutationQueue.then(run, run);
	mutationQueue = next.catch(() => undefined);
	return next;
}

/**
 * 状态迁移整段串行化。
 *
 * 只串行写盘不够：两个并发 `transition` 会读到同一份 current，各自追加一条 history，
 * 后写的把先写的盖掉——事件凭空消失。所以队列要在 `ensureLoaded` 之前排：
 * 一次只让一个迁移完成「读当前 → 追加事实 → 落盘」。
 */
export function transition(
	id: string,
	next: TaskStatus,
	patch: Partial<Omit<Task, 'id' | 'status' | 'createdAt'>> = {},
	now = Date.now(),
	meta: TransitionMeta = {},
): Promise<Task> {
	return serialize(() => transitionNow(id, next, patch, now, meta));
}

async function transitionNow(
	id: string,
	next: TaskStatus,
	patch: Partial<Omit<Task, 'id' | 'status' | 'createdAt'>> = {},
	now = Date.now(),
	meta: TransitionMeta = {},
): Promise<Task> {
	await ensureLoaded();
	const current = index!.get(id);
	if (!current) throw hubError('E_NOT_FOUND', `任务不存在：${id}`);
	assertTransition(current.status, next);
	const by: TaskHistoryBy = meta.by ?? 'system';
	const reason = String(meta.reason ?? '').trim();
	if ((by === 'main' || by === 'user') && !reason) {
		throw hubError(
			'E_HISTORY_REASON',
			`主脑/人的状态迁移要写 reason（${current.status} → ${next}）：事实层不能只有动作、没有原因`,
		);
	}
	// 从 error 里认得出来的原因进 ref：process-restart 是最常见的一类（重启打断）。
	const ref =
		meta.ref ?? (/process-restart/i.test(String(patch.error ?? '')) ? 'process-restart' : undefined);
	const entry: TaskHistoryEntry = {
		t: now,
		s: next,
		by,
		...(ref ? { ref: clip(ref, 200) } : {}),
		...(reason ? { reason: clip(reason, 500) } : {}),
	};
	const history = trimHistory([...(current.history ?? []), entry]);
	// 进终态时先把正在跑的这一轮结算掉：cancel / abort 走不到 turn-settled，漏了这里
	// activeMs 就停在 0，tokens/分钟 跟着失真。非终态迁移不动它（那一轮还在跑）。
	const settle = isTerminal(next) && current.turnStartedAt ? settleTurn(current, now) : null;
	// 离开 paused 却没回 running（取消 / 判死 / 重启打断）：把冻结段并进 pausedMs（5.2）。
	// 恢复（paused → running）由 `sendToTask` 自己算好随迁移传入，这里不重复累加，
	// 否则 `pausedMs` 会翻倍、`elapsedMs` 反而被扣穿。
	const thawed =
		current.status === 'paused' && next !== 'running' && current.pausedAt
			? {
					pausedMs: Math.max(0, (current.pausedMs ?? 0) + Math.max(0, now - current.pausedAt)),
					pausedAt: null,
				}
			: null;
	// 进收尾态顺手清掉暂停请求与原因（5.1）：不留「永远消化不了的暂停请求」。
	const sealed = PAUSE_SEALED.includes(next) ? { pauseRequestedAt: null, pauseReason: null } : null;
	const task: Task = {
		...current,
		...patch,
		id: current.id,
		status: next,
		createdAt: current.createdAt,
		updatedAt: now,
		history,
		startedAt: next === 'running' && !current.startedAt ? now : current.startedAt,
		endedAt: isTerminal(next) ? now : null,
		...(settle ?? {}),
		...(thawed ?? {}),
		...(sealed ?? {}),
	};
	const saved = await saveTask(task);
	// 终态写一行效率统计（`metrics.ts` 按 taskId 幂等）；统计写不进去不能挡住状态机。
	if (isTerminal(next))
		await recordMetric(saved, now, { parentUsage: parentUsageOf(saved, now) }).catch((error) =>
			warnOnce('写入效率统计失败', error),
		);
	return saved;
}

/**
 * 主脑（派活者）会话的用量（K3）：与 worker 班次**并列的单独一列**，不并进班次用量。
 * 取不到就显式 unknown + 原因（"没测到"不许写成 0）：派活者会话可能早就被回收、进程重启过、
 * 或者这是老任务（没记 parent.sessionId）。
 */
function parentUsageOf(task: Task, now: number): UsageSnapshot {
	const sessionId = task.parent.sessionId;
	if (!sessionId) return unknownUsage(now, '任务没记派活者会话（旧任务），取不到主脑用量');
	let chat: HubChat | undefined;
	try {
		chat = deps().registry.find(sessionId);
	} catch {
		return unknownUsage(now, '中枢未注入 registry（离线场景），取不到主脑用量');
	}
	if (!chat) return unknownUsage(now, '派活者会话不在内存（进程重启 / 已回收），stats 取不到');
	return usageSnapshotFromStats(chat.stats?.(), now);
}

/** 一轮开始：记起跑时间。重复调用忽略（同一轮不会有两个 turn 事件）。 */
export async function startTurn(taskId: string, at = Date.now()): Promise<void> {
	await serialize(async () => {
		await ensureLoaded();
		const task = index!.get(taskId);
		if (!task || task.turnStartedAt) return;
		await saveTask({ ...task, turnStartedAt: at });
	});
}

/**
 * 结算当前这一轮：把 `turnStartedAt → at` 并进 activeMs，并清掉起跑时间。
 * `endTurn` 与「迁移进终态」共用这一份口径；没有在跑的轮次时 elapsed 记 0（幂等）。
 * 导出来给「轮次边界冻结」用：那一步要把「结算这一轮 + running → paused」写成同一次迁移。
 */
export function settleTurn(
	task: Pick<Task, 'activeMs' | 'turnStartedAt'>,
	at: number,
): Pick<Task, 'activeMs' | 'turnStartedAt'> {
	const base = Math.max(0, task.activeMs ?? 0);
	const elapsed = task.turnStartedAt ? Math.max(0, at - task.turnStartedAt) : 0;
	return { activeMs: base + elapsed, turnStartedAt: null };
}

/**
 * 一轮结束：把这一轮的时长并进 `activeMs`，顺手把 `timerAttached` 记成 true（真的量到了）。
 * 没在跑就什么都不做，返回 `false`——调用方（`settled` 处理器）据此区分「结算成功」和
 * 「这一轮根本没记到」，后者要标成「计时未挂上」，不能让它静默变成 0。
 */
export async function endTurn(taskId: string, at = Date.now()): Promise<boolean> {
	return serialize(async () => {
		await ensureLoaded();
		const task = index!.get(taskId);
		if (!task || !task.turnStartedAt) return false;
		await saveTask({ ...task, ...settleTurn(task, at), timerAttached: true });
		return true;
	});
}

/**
 * 标「计时未挂上」：这个任务的 `activeMs` 不可信（0 = 没测到，不是真 0）。
 * 幂等：已经是 false 就不再写盘，也不重复刷日志。
 */
export async function markTimerUnhooked(taskId: string, reason: string): Promise<void> {
	const task = await getTask(taskId);
	if (!task || task.timerAttached === false) return;
	await patchTask(taskId, { timerAttached: false });
	process.stderr.write(`[hub] 任务 ${taskId} 计时未挂上（activeMs 的 0 是没测到）：${reason}\n`);
}

/** 只改字段、不动状态；给 waitingOn 这类「不是状态迁移」的补齐用。 */
export async function patchTask(
	id: string,
	patch: Partial<Omit<Task, 'id' | 'status' | 'createdAt'>>,
): Promise<Task> {
	return serialize(async () => {
		await ensureLoaded();
		const current = index!.get(id);
		if (!current) throw hubError('E_NOT_FOUND', `任务不存在：${id}`);
		return saveTask({ ...current, ...patch });
	});
}

/** 进程退出/重启后对账：在跑的和还没起跑的都变成 interrupted，不猜它们有没有跑完。 */
export async function reconcileTasks(now = Date.now()): Promise<{ interrupted: string[]; closing: string[] }> {
	await ensureLoaded();
	const interrupted: string[] = [];
	const closing: string[] = [];
	for (const task of [...index!.values()]) {
		// 收尾中（P4-6）：没在等谁就接着跑，别让「验收后重启」永远停在 closing。
		if (task.status === 'closing') {
			if (!task.waitingOn) closing.push(task.id);
			continue;
		}
		// 已交卷待验收：worker 那边做完了，重启不该把它判成中断。
		if (task.status === 'reported') continue;
		if (task.status !== 'running' && task.status !== 'queued') continue;
		// 串行队列里排着的任务从没起过会话，重启后仍然有效：留着，等前一个跑完再提上来。
		if (task.status === 'queued' && task.isolation.blockedBy) continue;
		// waiting 是「等答案」，答案在盘上，重启后照样能答 —— 不能判成中断。
		if (task.status === 'waiting') continue;
		// 停机时正在跑的那一轮没法算清跑了多久：丢掉这一段，保留已经结算的 activeMs，
		// 否则重启前的停机时间会被当成「在干活」。
		// 但同时要标 `timerAttached=false`：这一段真的丢了，展示侧不能继续写「已量到」
		// （清单 #5）。丢掉多少写进事实层 + stderr，让「每重启丢一段」可被看见。
		let lostNote = '';
		if (task.turnStartedAt) {
			const lostMs = Math.max(0, now - task.turnStartedAt);
			await patchTask(task.id, { turnStartedAt: null, timerAttached: false });
			lostNote = `；丢掉一段未结算计时 ${formatActiveMs(lostMs)}（这段没算进 activeMs）`;
			process.stderr.write(`[hub] 任务 ${task.id} 重启对账${lostNote}，已标「计时未挂上」\n`);
		}
		await transition(
			task.id,
			'interrupted',
			{ error: 'process-restart' },
			now,
			lostNote ? { reason: `重启打断：${lostNote.replace(/^；/, '')}` } : {},
		);
		interrupted.push(task.id);
	}
	return { interrupted, closing };
}

/** 启动归一的结算结果：全是 id 列表，方便日志里直接写出来。 */
export interface StartupRecovery {
	/** 补记账成功（interrupted → reported）。 */
	reported: string[];
	/** 过了时效：只打 `staleAt`，状态不动。 */
	stale: string[];
	/** 没有 report 正文（干到一半被打断）：这里不动，交给 `autoResumeInterrupted`。 */
	skipped: string[];
	/** 超过单次上限、这轮没处理的。 */
	deferred: string[];
	/** `PI_HUB_STARTUP_RECOVER=off`：这轮什么都没做。 */
	disabled: boolean;
}

/**
 * 启动归一：被重启打断、但其实已经交过卷的任务只补记账（interrupted → reported）。
 *
 * 为什么只做这一步：改 `server/**` 触发 node --watch 重启，正在跑的班次当场死掉，任务停在
 * `interrupted`。
 * 这里**绝不唤醒会话**：不起 turn、不 hub_send、不发消息，只改状态；所以只把「只差记账」的
 * 置成 `reported`。
 *
 * 三条门槛（都在调用时现读，不缓存成模块级常量）：
 *   - `PI_HUB_STARTUP_RECOVER`：`off` 关掉；缺省开（它只改盘上的状态，代价最小）；
 *   - `PI_HUB_STARTUP_RECOVER_STALE_MS`：`now - (endedAt ?? startedAt)` 超过它就只标 `staleAt`
 *     （旧的打断是噪音，不该在重启时复活）；
 *   - `PI_HUB_STARTUP_RECOVER_MAX`：单次最多处理几条，剩下的只记日志。
 *
 * 没有 report 正文的（`result.did` 为空）不归这里：那是「干到一半被打断」，由启动序列里紧跟着的
 * `autoResumeInterrupted` 重开会话接着跑（K12，用户 2026-11-28 明确要求自动续跑）。
 */
export async function recoverInterruptedTasks(now = Date.now()): Promise<StartupRecovery> {
	await ensureLoaded();
	const outcome: StartupRecovery = { reported: [], stale: [], skipped: [], deferred: [], disabled: false };
	if (String(process.env.PI_HUB_STARTUP_RECOVER ?? '').trim().toLowerCase() === 'off') {
		outcome.disabled = true;
		return outcome;
	}
	const max = positiveInt(process.env.PI_HUB_STARTUP_RECOVER_MAX, 3);
	const staleMs = positiveInt(process.env.PI_HUB_STARTUP_RECOVER_STALE_MS, 30 * 60_000);
	const interrupted = [...index!.values()]
		.filter((task) => task.status === 'interrupted')
		.sort((a, b) => a.createdAt - b.createdAt);
	for (const task of interrupted) {
		if (!task.result?.did?.trim()) {
			outcome.skipped.push(task.id);
			continue;
		}
		// interrupted 不是终态，`transition` 不会写 endedAt；退回 startedAt（再退 createdAt）。
		const ended = task.endedAt ?? task.startedAt ?? task.createdAt;
		if (now - ended > staleMs) {
			await patchTask(task.id, { staleAt: now });
			outcome.stale.push(task.id);
			continue;
		}
		if (outcome.reported.length >= max) {
			outcome.deferred.push(task.id);
			continue;
		}
		// 只改状态：error 是『process-restart』那条旧原因，补记账后就不成立了。
		await transition(task.id, 'reported', { error: null, waitingOn: null }, now);
		outcome.reported.push(task.id);
	}
	return outcome;
}

/* ------------------------- 启动自动续跑（K12） ------------------------- */

/**
 * 续跑时注入的那一句（**只有一句**）。
 *
 * 为什么不拼任务摘要、不重述目标与判据：目标、判据、已经走到哪一步本来就在同一个会话文件里
 * （`registry.open` 打开的就是它）。重述等于把已有上下文再说一遍，模型还得花一轮对齐「哪份是
 * 新的」。这里只告诉它「你不是被放弃了」，接着干就行。
 */
export const AUTO_RESUME_PROMPT = '服务重启了，继续执行。';

/** `autoResumeInterrupted` 的结果：全是 id 列表，启动日志直接写出来。 */
export interface AutoResumeOutcome {
	/** 本次判出的「被打断且没交卷」的任务（口径见 `autoResumable`）。 */
	interrupted: string[];
	/** 已经重开会话、注入那一句的。 */
	resumed: string[];
	/** 并发槽满：留在 `interrupted`，等 pump 腾槽后补拉。 */
	deferred: string[];
	/** 选了但拉不起来（会话文件没了 / 打不开）：留在 `interrupted`。 */
	failed: string[];
	/** `PI_HUB_AUTO_RESUME=off`：这轮什么都没做。 */
	disabled: boolean;
	/** 收到重启核对提示（一轮）的主脑会话。 */
	notified: string[];
}

/** 并发槽满、等腾槽再拉的（内存态：下次启动会重新判一遍，不需要写盘）。 */
const deferredResumes = new Set<string>();

/** 正在拉起的：pump 路径可能同时被多处推到，别对同一条重复发话（会拿到同一个 chat）。 */
const resuming = new Set<string>();

/** 核对轮只开一次：同一次启动已经告知过，就不再打扰。 */
let resumeNoticeSent = false;

/** 测试用：清掉「本次启动已发过核对提示」。生产只有启动序列调一次 `autoResumeInterrupted`，用不上。 */
export function resetResumeNotice(): void {
	resumeNoticeSent = false;
}

/** 开关：`off` 时完全回到旧行为（只判不拉）。每次调用现读，不缓存成模块级常量。 */
function autoResumeEnabled(): boolean {
	return String(process.env.PI_HUB_AUTO_RESUME ?? '')
		.trim()
		.toLowerCase() !== 'off';
}

/**
 * 被重启打断、且没交过卷：只看三个事实，不猜别的。
 *
 * `末条 history.ref === 'process-restart'` 是必需的：`reconcileTasks` 写的就是这个 ref，
 * 而 `hub_cancel` / 手动迁移出来的 `interrupted` 不是「被打断」，不能自作主张拉起来。
 * 已交卷（`result.did` 有正文）的归 `recoverInterruptedTasks`（补成 `reported`），这里不碰。
 */
function autoResumable(task: Task): boolean {
	if (task.status !== 'interrupted') return false;
	if (task.history.at(-1)?.ref !== 'process-restart') return false;
	return !task.result?.did?.trim();
}

/** 还剩几个并发槽：与派活同一把尺子（`occupiesSlot` + `PI_HUB_MAX_LIVE`）。 */
function freeSlots(): number {
	const live = [...index!.values()].filter((task) => occupiesSlot(task.status)).length;
	return Math.max(0, HUB_LIMITS.maxLive - live);
}

/**
 * 给班次会话挂回轮次钩子（activeMs / 用量 / 暂停消化 / 没交卷提醒）。
 *
 * **所有「重开会话」的路径都走这里**（启动自动续跑、`hub_send` 续跑、暂停恢复、验收 /
 * 加额度 / 决策投递时重开的班次会话）：漏挂 = 那一轮在跑却没人记账。
 * 没注入 `attachTaskSession`（离线检查的假 deps）时不静默降级，把任务标成「计时未挂上」，
 * 让下一轮的人分得清「activeMs=0 是真 0」还是「根本没测到」。
 *
 * 已经挂过的会话（`launchTask` 直接挂的就是同一套）不重复挂：重复会在同一轮结算两次，
 * 也会把「没交卷」提醒发两遍。
 */
export function attachSessionHooks(task: Task, chat: HubChat): void {
	if (hookedChats.has(chat)) return;
	const attach = deps().attachTaskSession;
	if (!attach) {
		void markTimerUnhooked(task.id, 'HubDeps.attachTaskSession 没注入').catch(() => undefined);
		return;
	}
	attach(task, chat);
}

/** 已挂过轮次钩子的会话；`WeakSet` 跟着会话对象回收，不用手工清。 */
const hookedChats = new WeakSet<object>();

/**
 * 登记「这个 chat 的轮次钩子已经挂上」，返回 false = 早就挂过、别重复挂。
 * 只给 `attachTaskLifecycle` 用（它是实现本体，不在 `HubDeps` 里）。
 */
export function markSessionHooked(chat: HubChat): boolean {
	if (hookedChats.has(chat)) return false;
	hookedChats.add(chat);
	return true;
}

/**
 * 拉起来一条：按 `sessionId` 重开会话 → 注入那一句 → `interrupted → running`（`ref=auto-resume`）。
 *
 * `prompt` **不 await**：它要挂到这一轮跑完（可能几分钟），启动序列不能被它拖住。
 */
async function resumeInterrupted(task: Task, now: number): Promise<boolean> {
	// pump 路径可能同时被多处推到：同一条正在拉就不再发一次话（否则同一个会话收到两遍）。
	if (resuming.has(task.id)) return false;
	resuming.add(task.id);
	try {
		const { registry, wire, readCard } = deps();
		const sessionId = task.sessionId;
		if (!sessionId) throw new Error('任务没有会话（从没起过，没法续跑）');
		// domain 只是会话的默认上下文：读不到卡就用 general，不能因为读卡失败就续不了。
		const card = await readCard(task.agent).catch(() => undefined);
		const chat = await registry.open({
			clientId: `hub:auto-resume:${task.id}`,
			agentId: task.agent,
			domain: card?.domain?.trim() || 'general',
			sessionId,
		});
		wire(chat);
		// 钩子必须挂在发话**之前**：`prompt` 同步就 emit `turn`，晚挂会漏掉这一轮的起跑时间。
		// 它和正常派活的班次是同一套（activeMs / 用量 / 暂停消化 / 没交卷提醒），不然续跑出来的
		// 任务会变成「在跑但没人记账」。
		attachSessionHooks(task, chat);
		chat.prompt(AUTO_RESUME_PROMPT, 'prompt').catch((error) => {
			process.stderr.write(
				`[hub] 自动续跑发话失败 ${task.id}：${error instanceof Error ? error.message : String(error)}\n`,
			);
		});
		// 先发话再迁移：会话都打不开的时候，任务必须留在 `interrupted`（不能说它又在跑了）。
		const running = await transition(task.id, 'running', { error: null }, now, { by: 'system', ref: 'auto-resume' });
		emitTask(running, 'resumed');
		return true;
	} finally {
		resuming.delete(task.id);
	}
}

/**
 * 重启核对轮：告诉**派活的那个会话**「刚重启、拉起来了几个」，一句话、不列任务。
 *
 * 只认 `parent.sessionId`（谁派的活谁被告知），**不看 `parent.agent`**：那个字段是派活会话的
 * `agentId`，主脑从 Hub 页开的会话记的是客户端 id（`web-d17d19a6` 这类，见
 * `docs/hub-known-issues.md` 的 P14），拿角色名当白名单会把主脑自己派的任务全滤掉——
 * 续跑成功了、提示却一条都发不出去（K12 实测现场）。
 *
 * 只在本次启动真判出被打断任务时才开；同一进程只开一次。
 * 会话打不开就算了（启动路径不能因为提示发不出去而失败）。
 */
async function notifyOrchestrators(
	candidates: readonly Task[],
	resumed: number,
	deferred: number,
): Promise<string[]> {
	if (resumeNoticeSent) return [];
	const parents = new Map<string, string | null>();
	for (const task of candidates) {
		const sessionId = task.parent.sessionId;
		// 没有派活会话、或派的会话就是它自己（脏数据）：「谁该被通知」无解，跳过。
		if (!sessionId || sessionId === task.sessionId) continue;
		// 同一个会话派了多条（重启打断的那种批量派活）：只发一条，domain 取最早那条记的。
		if (!parents.has(sessionId)) parents.set(sessionId, task.parent.domain);
	}
	if (!parents.size) return [];
	resumeNoticeSent = true;
	const { registry, wire } = deps();
	const text = `服务刚重启：${candidates.length} 个任务被打断，已自动续跑 ${resumed} 个，${deferred} 个等空位`;
	const notified: string[] = [];
	for (const [sessionId, domain] of parents) {
		try {
			const chat = await registry.open({
				clientId: `hub:resume-notice:${sessionId}`,
				// 已有会话的卡按 session entry 恢复（`Session.create`），`agentId` 只影响「没有模板 entry」
				// 的会话如何装载；能派活的就是主脑会话，所以这里写角色 id 不会改变它的卡。
				agentId: 'main',
				domain: domain?.trim() || 'general',
				sessionId,
			});
			wire(chat);
			// 同样不 await：这是一轮完整对话的开头，不能阻塞启动。
			chat.prompt(text, 'prompt').catch((error) => {
				process.stderr.write(
					`[hub] 重启核对提示发送失败 ${sessionId}：${error instanceof Error ? error.message : String(error)}\n`,
				);
			});
			notified.push(sessionId);
		} catch (error) {
			process.stderr.write(
				`[hub] 重启核对提示打不开派活会话 ${sessionId}：${error instanceof Error ? error.message : String(error)}\n`,
			);
		}
	}
	return notified;
}

/**
 * 启动自动续跑：把「干到一半被重启打断」的任务拉起来接着跑（K12）。
 *
 * 为什么改掉旧决定（`recoverInterruptedTasks` 只补记账、绝不唤醒）：用户 2026-11-28 明确要求
 * 「干到一半被打断的，启动时自动拉起来接着跑」。上下文本来就在会话里，续跑只是重开那个会话 +
 * 一句「继续」，不涉及「替主脑判断目标」的越权问题。
 *
 * 三条规则：
 *   - 只认「`interrupted` + 末条 `ref=process-restart` + 没交卷」（`autoResumable`）；
 *   - **不加任何配额 / 次数上限**（用户明确说不要），但**必须尊重 `PI_HUB_MAX_LIVE`**：
 *     槽满的记进 `deferred`，由 pump 路径（`retryDeferredResumes`）腾槽后补拉；
 *   - `PI_HUB_AUTO_RESUME=off` 时完全回到旧行为（只判不拉）。
 */
export async function autoResumeInterrupted(now = Date.now()): Promise<AutoResumeOutcome> {
	await ensureLoaded();
	const outcome: AutoResumeOutcome = {
		interrupted: [],
		resumed: [],
		deferred: [],
		failed: [],
		disabled: false,
		notified: [],
	};
	deferredResumes.clear();
	if (!autoResumeEnabled()) {
		outcome.disabled = true;
		return outcome;
	}
	const candidates = [...index!.values()]
		.filter(autoResumable)
		.sort((a, b) => a.createdAt - b.createdAt);
	outcome.interrupted = candidates.map((task) => task.id);
	for (const task of candidates) {
		// 并发槽满了就跳过：不在这里排队等，交给 pump 路径补一次（迟早会被拉起）。
		if (freeSlots() <= 0) {
			deferredResumes.add(task.id);
			outcome.deferred.push(task.id);
			continue;
		}
		try {
			if (await resumeInterrupted(task, now)) outcome.resumed.push(task.id);
		} catch (error) {
			outcome.failed.push(task.id);
			process.stderr.write(
				`[hub] 自动续跑失败 ${task.id}：${error instanceof Error ? error.message : String(error)}\n`,
			);
		}
	}
	outcome.notified = await notifyOrchestrators(candidates, outcome.resumed.length, outcome.deferred.length);
	return outcome;
}

/**
 * 腾槽后补一次（K12）：由 pump 路径（任务收尾 / 取消 / 暂停让出额度）调用。
 *
 * 只碰 `autoResumeInterrupted` 记下的 `deferred`，不重新扫盘：一次启动只判一遍，
 * 免得把主脑刚决定放弃的老打断又翻出来。返回这次真拉起来的 taskId。
 */
export async function retryDeferredResumes(now = Date.now()): Promise<string[]> {
	await ensureLoaded();
	if (!autoResumeEnabled()) {
		deferredResumes.clear();
		return [];
	}
	const resumed: string[] = [];
	for (const id of [...deferredResumes]) {
		const task = index!.get(id);
		// 期间被取消 / 又被主脑接手 / 已经交卷：从等待队列里摘掉。
		if (!task || !autoResumable(task)) {
			deferredResumes.delete(id);
			continue;
		}
		if (freeSlots() <= 0) break;
		try {
			if (await resumeInterrupted(task, now)) resumed.push(id);
		} catch (error) {
			process.stderr.write(
				`[hub] 自动续跑（补拉）失败 ${id}：${error instanceof Error ? error.message : String(error)}\n`,
			);
		}
		deferredResumes.delete(id);
	}
	return resumed;
}

export async function markReportNudged(taskId: string, now = Date.now()): Promise<void> {
	await serialize(async () => {
		await ensureLoaded();
		const task = index!.get(taskId);
		if (!task) return;
		await saveTask({ ...task, nudgedAt: now });
	});
}

/**
 * 更新任务用量；不改状态，不校验状态机（它只是事实，不是生命周期）。
 * 终态也更新：`settled` 往往在 `hub_report` 之后才到，用量不能因此丢掉。
 *
 * `breakdown` 是四项明细（K20）：**只有四个都给了、且加起来等于 total 才写**，
 * 否则四个一起写 null（「没测到」）。不拿 0 填缺项，也不让总和与明细互相矛盾。
 */
export async function recordUsage(
	taskId: string,
	tokens: number,
	calls = 0,
	breakdown?: { input?: number | null; output?: number | null; cacheRead?: number | null; cacheWrite?: number | null } | null,
): Promise<void> {
	if (!Number.isFinite(tokens) || tokens < 0) return;
	const total = Math.round(tokens);
	const parts = normalizedBreakdown(breakdown, total);
	await serialize(async () => {
		await ensureLoaded();
		const task = index!.get(taskId);
		if (!task) return;
		const next = {
			tokens: total,
			calls: Math.max(0, Math.floor(Number(calls)) || task.usage.calls),
			input: parts?.input ?? null,
			output: parts?.output ?? null,
			cacheRead: parts?.cacheRead ?? null,
			cacheWrite: parts?.cacheWrite ?? null,
		};
		if (
			task.usage.tokens === next.tokens &&
			task.usage.calls === next.calls &&
			(task.usage.input ?? null) === next.input &&
			(task.usage.output ?? null) === next.output &&
			(task.usage.cacheRead ?? null) === next.cacheRead &&
			(task.usage.cacheWrite ?? null) === next.cacheWrite
		)
			return;
		await saveTask({ ...task, usage: next });
	});
}

/** 四项明细自洽才收：缺项 / 非数字 / 加起来不等于 total 一律 null。 */
function normalizedBreakdown(
	breakdown: { input?: number | null; output?: number | null; cacheRead?: number | null; cacheWrite?: number | null } | null | undefined,
	total: number,
): { input: number; output: number; cacheRead: number; cacheWrite: number } | null {
	if (!breakdown) return null;
	const input = Number(breakdown.input);
	const output = Number(breakdown.output);
	const cacheRead = Number(breakdown.cacheRead);
	const cacheWrite = Number(breakdown.cacheWrite);
	if (![input, output, cacheRead, cacheWrite].every((value) => Number.isFinite(value) && value >= 0)) return null;
	if (input + output + cacheRead + cacheWrite !== total) return null;
	return { input, output, cacheRead, cacheWrite };
}
