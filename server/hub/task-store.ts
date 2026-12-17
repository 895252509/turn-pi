/**
 * 任务存储：`runtime/hub/tasks/<id>.jsonl`（事件日志，一行一条、只追加）+ 内存索引。
 *
 * 这里**只做四件事**：读事件 / 追加事件（原子 + fsync）/ 索引 / 分页与计数。
 * 状态推导一行都不写：`status` / `waitingFor` / 内部标记 / 用量
 * 全部由 `task-fold.ts` 现算。所以「记录值≠派生值，以派生为准」在本层不存在——没有记录值。
 *
 * 三条硬约束（`docs/known-issues.md「门禁对齐表 · 任务情形」`）：
 *  1. **只追加**：一行一条 JSON，`open('a') → write → fsync → close`；不「读整份 → 改 → 写回」。
 *  2. **合法性由 fold 判**：追加前先把「现有事件 + 这一条」丢给 `foldTask`；它抛 `E_EVENT_ORDER`
 *     就说明这个情形下不认识这条事件——不落盘。系统里没有第二张状态机白名单。
 *  3. **写侧只认意图**：`transition(id, 'running')` 这类调用把「想让它变成什么」翻译成具体事件
 *     （`waiting → resumed` / `running → waiting` / `waiting → reported` …，11 事件那张表），
 *     翻译表就在本文件，且只翻译、不判断合法性（判合法是 fold 的事）。
 *
 * 旧格式（`tasks/<id>.json`）由 `scripts/migrate-hub-tasks.mjs` 迁移，本层**只认 `.jsonl`**
 * （看到 `.json` 就吵一声并跳过：不猜、不兜底）。
 */
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { TASKS_DIR } from '../paths.ts';
import { recordMetric } from './metrics.ts';
import { appendTaskExperience } from './memory.ts';
import { abortMemoryCompaction } from './memory-compaction.ts';
import { unknownUsage, usageSnapshotFromStats } from './usage.ts';
import type { UsageSnapshot } from './usage.ts';
import { deps } from './contracts.ts';
import type { HubChat } from './contracts.ts';
import { emitTask } from './task-view.ts';
import { formatActiveMs, timerStateOf } from './timer.ts';
import { foldTask, hasFreshReport, inClosing, isTaskSituation, isTerminal, occupiesSlot, owes } from './task-fold.ts';
import type {
	CreatedEvent,
	Task,
	TaskEvent,
	TaskEventBy,
	TaskPatch,
	TaskSituation,
	TaskStage,
	TaskView,
} from './task-fold.ts';
import { forbiddenPatchKeys, parseTaskEvents, serializeTaskEvent } from './task-format.ts';
import { warner, writeAndSync } from './store-io.ts';
import { bindWorktreeSession, getWorktree } from '../worktrees.ts';
import { HUB_PAGE_DEFAULT, clip, hubError, isTaskId, newTaskId, pageLimit, pageOffset, positiveInt, serialQueue } from './util.ts';

/* ------------------------------ 类型面（对外形状不变） ------------------------------ */

/**
 * 旧的 `TaskStatus`：现在它是 fold 的**投影标签**（情形名），不落盘。
 * 名字保留是为了让既有 import 面（web / 回归 / 文案）继续能读；判逻辑请用
 * `isTerminal` / `occupiesSlot` / `owes` 这些问 fold 的函数，别再列字面量清单。
 */
export type TaskStatus = TaskSituation;
export type { TaskEvent, TaskEventBy, TaskPatch, TaskView } from './task-fold.ts';
export type {
	TaskDelivery,
	TaskEvidence,
	TaskHistoryEntry,
	TaskIsolation,
	TaskOutcome,
	TaskResult,
	TaskStage,
	TaskUsage,
	TaskWaitingFor,
	WaitingBy,
	IsolationMode,
	Task,
} from './task-fold.ts';
export {
	HISTORY_LIMIT,
	deriveTitle,
	isActive,
	awaitsAcceptance,
	hasFreshReport,
	isFrozen,
	inClosing,
	canCancel,
	isLive,
	isQueued,
	isTerminal,
	occupiesSlot,
	obligation,
	owes,
} from './task-fold.ts';

// 兼容旧的 import 面（spawn / budget / plan-tree / decisions-flow 都从这里取），实现只有 `timer.ts` 一份。
// P1 删暂停计时：`pausedMsOf` 已随模型删除，`activeMs` 只累计轮次。
export { activeMsOf, formatActiveMs, TIMER_STATE_LABELS, timerStateOf } from './timer.ts';
export type { TimerState } from './timer.ts';

/** 旧名字：状态值域就是情形值域（投影标签，不落盘）。 */
export function isTaskStatus(value: unknown): value is TaskStatus {
	return isTaskSituation(value);
}

/**
 * 上限默认值。都可被环境变量覆盖，但**没有关闭开关**：
 * 「能派活」和「能无限派活」是两件事，后者不该是默认。
 */
export const HUB_LIMITS = {
	// 2 层：主脑 → 执行者 → 收尾委托（merge 冲突时起一个同 worktree 的解冲突任务）。
	maxDepth: positiveInt(process.env.PI_HUB_MAX_DEPTH, 2),
	maxLive: positiveInt(process.env.PI_HUB_MAX_LIVE, 2),
	maxChildren: positiveInt(process.env.PI_HUB_MAX_CHILDREN, 5),
	maxAgents: positiveInt(process.env.PI_HUB_MAX_AGENTS, 50),
	/** 同一个任务最多被打回几次：超过还是不过，说明目标写错了，该换做法而不是再返修一轮。 */
	maxRejects: positiveInt(process.env.PI_HUB_MAX_REJECTS, 3),
	/** 自动叫醒：首条立即醒，之后 minWakeInterval 内合并；窗口内最多 maxWakesPerHour 次。 */
	minWakeInterval: positiveInt(process.env.PI_HUB_MIN_WAKE_MS, 2 * 60_000),
	wakeWindowMs: positiveInt(process.env.PI_HUB_WAKE_WINDOW_MS, 60 * 60_000),
	maxWakesPerHour: positiveInt(process.env.PI_HUB_MAX_WAKES_PER_HOUR, 30),
} as const;

/* ------------------------------ 索引 ------------------------------ */

function taskPath(id: string): string {
	return join(TASKS_DIR, `${id}.jsonl`);
}

/** 内存索引：一份任务 = 事件日志 + 行号 + fold 出来的视图。**没有第三份东西**。 */
interface StoredTask {
	events: TaskEvent[];
	/** 每条事件在 `.jsonl` 里的行号（与 events 同序）：`why` 靠它指回具体行。 */
	lines: number[];
	view: TaskView;
}

let index: Map<string, StoredTask> | null = null;
let loading: Promise<void> | null = null;
/** 同一毫秒建多个任务时，createdAt 必须严格递增：串行队列靠它排 FIFO。 */
let createdAtFloor = 0;
/** 串行写：并发 `hub_spawn` 不能把同一个文件写成半截，也不能两次读同一份旧日志。 */
const enqueueWrite = serialQueue();
const warnOnce = warner();

/** 扫目录重建索引。旧格式（平铺的 `<id>.json`）只吵一次，提示跑迁移，不猜着读。 */
export async function loadTasks(): Promise<void> {
	const next = new Map<string, StoredTask>();
	let entries: string[] = [];
	try {
		entries = await readdir(TASKS_DIR);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== 'ENOENT') warnOnce('读取任务目录失败', error);
	}
	for (const name of entries) {
		if (name.endsWith('.json')) {
			// 旧布局：`tasks/<id>.json`。新代码不读它——迁移脚本会翻成 `<id>.jsonl`。
			if (isTaskId(name.slice(0, -'.json'.length))) {
				warnOnce(
					`任务文件是旧格式：${name}`,
					'新布局是 tasks/<taskId>.jsonl（只追加事件）；先跑 node scripts/migrate-hub-tasks.mjs，本文件未加载',
				);
			}
			continue;
		}
		if (!name.endsWith('.jsonl')) continue;
		const id = name.slice(0, -'.jsonl'.length);
		if (!isTaskId(id)) continue;
		try {
			const parsed = parseTaskEvents(await readFile(taskPath(id), 'utf8'));
			if (!parsed) {
				warnOnce(`任务事件日志读不懂：${name}`, '有坏行 / 不认识的记录：先修盘上那一行，不要猜');
				continue;
			}
			const view = foldTask(parsed.events, { lines: parsed.lines });
			// 文件名的 id 与 created 事件里的 id 对不上 = 盘上被别人改过：不猜，跳过。
			if (view.id !== id) {
				warnOnce(`任务日志的 id 对不上：${name}`, `created 事件写的是 ${view.id || '(空)'}`);
				continue;
			}
			next.set(id, { events: parsed.events, lines: parsed.lines, view });
		} catch (error) {
			warnOnce(`任务读不出来：${name}`, error);
		}
	}
	index = next;
	createdAtFloor = 0;
	for (const stored of next.values()) createdAtFloor = Math.max(createdAtFloor, stored.view.createdAt);
	bySession.clear();
	for (const stored of next.values()) indexSession(stored.view);
}

export async function ensureLoaded(): Promise<void> {
	if (index) return;
	loading ??= loadTasks();
	await loading;
}

/** 迁移 / 测试改完盘上的形状后重载索引。 */
export async function reloadTasks(): Promise<void> {
	index = null;
	loading = null;
	await ensureLoaded();
}

/**
 * sessionId → taskId 的反查索引（内存形态）。索引是 derived state：
 * 只在 `loadTasks` / 追加事件时重建，查询不落盘、不缓存结果。
 */
const bySession = new Map<string, string>();

function indexSession(view: TaskView): void {
	for (const [sessionId, taskId] of bySession) {
		if (taskId === view.id && sessionId !== view.sessionId) bySession.delete(sessionId);
	}
	if (view.sessionId) bySession.set(view.sessionId, view.id);
}

/** 按会话反查任务；进程还没加载任务时返回 undefined（查询永不等 IO）。 */
export function taskForSession(sessionId: string): Task | undefined {
	if (!sessionId || !index) return undefined;
	const taskId = bySession.get(sessionId);
	return taskId ? index.get(taskId)?.view : undefined;
}

/**
 * 会话层要的事实：领了哪个任务、还活着吗，外加 fold 的等待语义与内部标记。
 * 归档保护与前端置灰都读这两个字段，**不再**传状态字面量清单（见 `chat/archive-guard.ts`）。
 */
export function taskClaim(sessionId: string): {
	taskId: string;
	status: string;
	live: boolean;
	waitingFor: TaskView['waitingFor'];
	closing: boolean;
	interrupted: boolean;
} | null {
	const task = taskForSession(sessionId);
	if (!task) return null;
	return {
		taskId: task.id,
		status: task.status,
		live: !isTerminal(task),
		waitingFor: task.waitingFor,
		closing: task.closing,
		interrupted: task.interrupted,
	};
}

/* ------------------------------ 写（只追加） ------------------------------ */

function storedOrThrow(id: string): StoredTask {
	const stored = index?.get(id);
	if (!stored) throw hubError('E_NOT_FOUND', `任务不存在：${id}`);
	return stored;
}

/**
 * `patched` 的能力边界：**只收非语义的补充 / 修正**。
 *
 * 语义事实（`status` / `closing` / `interrupted` / `closed` / `closedAt` / `sessionId`）
 * 写进来直接抛 `E_PATCH_FIELD`，**一行都不落盘**（不是写完再忽略：那样日志里会留假事实）。
 * `result`（交卷正文）不在禁收列表里：它只补内容、不推情形，见 `task-format.ts` 的 `TASK_PATCH_FORBIDDEN`。
 */
function assertPatchWritable(fields: unknown): void {
	const bad = forbiddenPatchKeys(fields);
	if (bad.length) {
		throw hubError(
			'E_PATCH_FIELD',
			`patched 不能写这些字段：${bad.join(' / ')}（语义事实只能由事件表达：情形走 started/froze/thawed/reported/closing/closed，会话归属走 started）`,
		);
	}
}

/**
 * 追加若干事件（**唯一写入口**）。
 *
 * 顺序：先校验 `patched` 的字段边界 + 把「现有 + 新事件」fold 一遍（判顺序、也算新视图）→
 * 通过才落盘 → 更新索引。
 * 落盘是 `open('a') → write → fsync → close`：一行一条，永不重写已有行。
 * 校验没过时抛 `E_PATCH_FIELD` / `E_TRANSITION`，**一行都不写**。
 */
export async function appendTaskEvents(id: string, events: readonly TaskEvent[]): Promise<TaskView> {
	await ensureLoaded();
	const stored = index!.get(id) ?? null;
	if (!stored && events[0]?.kind !== 'created') throw hubError('E_NOT_FOUND', `任务不存在：${id}`);
	if (!events.length) return storedOrThrow(id).view;
	const candidate = [...(stored?.events ?? []), ...events];
	for (const event of events) {
		if (event.kind === 'patched') assertPatchWritable(event.fields);
	}
	let view: TaskView;
	try {
		view = foldTask(candidate);
	} catch (error) {
		if ((error as { code?: string }).code === 'E_EVENT_ORDER') {
			throw hubError('E_TRANSITION', `任务 ${id} 的事件顺序讲不通（fold 拒绝）：${(error as Error).message}`);
		}
		throw error;
	}
	if (view.id !== id) throw hubError('E_EVENT_ORDER', `created 事件的 id（${view.id}）与文件名（${id}）不一致`);
	await enqueueWrite(async () => {
		await mkdir(TASKS_DIR, { recursive: true });
		await writeAndSync(taskPath(id), `${events.map((event) => serializeTaskEvent(event)).join('\n')}\n`, 'a');
	});
	const lastLine = stored?.lines.at(-1) ?? 0;
	const lines = [...(stored?.lines ?? []), ...events.map((_, i) => lastLine + i + 1)];
	index!.set(id, { events: candidate, lines, view });
	indexSession(view);
	return view;
}

/** 一条事件的入口（`transition` / `patchTask` 都走它，回到 `appendTaskEvents`）。 */
export async function appendTaskEvent(id: string, event: TaskEvent): Promise<TaskView> {
	return appendTaskEvents(id, [event]);
}

/** 整份事件日志（迁移对账 / 回放脚本用；读路径只用 fold 出来的视图）。 */
export async function getTaskEvents(id: string): Promise<readonly TaskEvent[]> {
	await ensureLoaded();
	return storedOrThrow(id).events;
}

/* ------------------------------ 写侧翻译：意图 → 事件 ------------------------------ */

/**
 * 写侧补丁面：跟旧 `Task` 的补丁一样，但**派生字段不接受**
 * （`status` / `history` / `endedAt` / `turnStartedAt` / `closing` / `interrupted`
 * 都是 fold 算的，写进来只会得到两份互相矛盾的口径）。
 *
 * `activeMs` / `pausedMs` 留了口子（迁移补记账、测试摆现场要用），但**正常路径不该传**：
 * 它们由 `turn` / `froze` / `thawed` 事件现算，直接写进来等于绕过记账。
 */
export type TaskTransitionPatch = Partial<
	Omit<
		Task,
		| 'v'
		| 'id'
		| 'status'
		| 'createdAt'
		| 'updatedAt'
		| 'history'
		| 'endedAt'
		| 'turnStartedAt'
		| 'closing'
		| 'interrupted'
		| 'why'
		| 'events'
	>
>;

/**
 * 写侧一律「忽略」的派生字段：视图内部量（行号、时间戳、history），传进来也没有意义。
 * 跟下面 `FORBIDDEN` 的区别：这些是「没意义」，它们是「不允许」——必须拒，不能静默落盘。
 */
const VIEW_ONLY_KEYS: readonly string[] = [
	'v',
	'id',
	'createdAt',
	'updatedAt',
	'history',
	'endedAt',
	'turnStartedAt',
	'closing',
	'interrupted',
	'events',
	'why',
];

/** 事件已经表达过的字段：不再重复写进 `patched`（否则同一件事两行）。 */
const CONSUMED_BY_EVENT: Partial<Record<TaskEvent['kind'], readonly string[]>> = {
	started: ['sessionId'],
	resumed: ['sessionId'],
	waiting: ['waitingFor'],
	reported: ['result'],
	closing: [],
	closed: [],
	session_lost: [],
};

/** 一份事件的公共头（`at` 由调用方给，不在这里取 now）。 */
function eventBase(now: number, meta: TransitionMeta): { at: number; by: TaskEventBy; ref?: string; reason?: string } {
	const by: TaskEventBy = meta.by ?? 'system';
	return {
		at: now,
		by,
		...(meta.ref ? { ref: clip(meta.ref, 200) } : {}),
		...(meta.reason ? { reason: clip(meta.reason, 500) } : {}),
	};
}

/**
 * `running` 这个意图在不同情形下是不同的事件：
 *  - `waiting` / `running` → `resumed`（暂停恢复 / 答案到达 / 重启续跑都是它；`ref` 记恢复来源）；
 *  - `reported`（打回重做）/ `queued`（首跑）→ `started`。
 */
function runningEvent(current: TaskView, patch: TaskTransitionPatch, now: number, meta: TransitionMeta): TaskEvent {
	const base = eventBase(now, meta);
	switch (current.status) {
		case 'waiting':
		case 'running':
			// 进程重启后原地接着跑：**没先写 `session_lost`**，事件就是 `resumed`。
			// 排队期被级联暂停的任务恢复时通过 patch 带新 sessionId（旧任务/常规恢复没有）。
			return { kind: 'resumed', ...base, ...lostMsField(meta), ...(patch.sessionId ? { sessionId: patch.sessionId } : {}) };
		default:
			return {
				kind: 'started',
				...base,
				...(patch.sessionId ? { sessionId: patch.sessionId } : {}),
			};
	}
}

/**
 * 意图 → 事件。**这是写侧唯一的翻译表**，它只说「想变成什么用哪个事件表达」，
 * 不说「允不允许」——允不允许由 fold 判（`appendTaskEvents` 里）。
 */
function stateEventFor(
	next: TransitionIntent,
	current: TaskView,
	patch: TaskTransitionPatch,
	now: number,
	meta: TransitionMeta,
): TaskEvent {
	const base = eventBase(now, meta);
	switch (next) {
		case 'running':
			return runningEvent(current, patch, now, meta);
		case 'waiting': {
			// 等待语义必带 `waitingFor`：补丁没给就用「在等的还是原来那个」，再没有就按「等主脑答」兜底。
			const waitingFor =
				patch.waitingFor ?? current.waitingFor ?? { by: 'main' as const, action: 'answer', ...(meta.ref ? { ref: clip(meta.ref, 200) } : {}) };
			return {
				kind: 'waiting',
				...base,
				waitingFor,
				...(waitingFor.ref ? { requestId: String(waitingFor.ref) } : {}),
			};
		}
		case 'reported': {
			const result = patch.result ?? current.result;
			return {
				kind: 'reported',
				...base,
				outcome: result?.outcome ?? 'done',
				did: result?.did ?? '',
				how: result?.how ?? '',
				pitfalls: result?.pitfalls ?? [],
				tools: result?.tools ?? [],
				evidence: result?.evidence ?? [],
				...(result?.lessons?.length ? { lessons: result.lessons } : {}),
				...(result?.cost ? { cost: result.cost } : {}),
				...(result?.warning ? { warning: result.warning } : {}),
				...(result?.late ? { late: true } : {}),
			};
		}
		case 'closing':
			// 收尾流水线：公开仍是 running，`closing` 事件置内部标记。
			return { kind: 'closing', ...base, stage: String(meta.stage ?? current.stage) };
		case 'session_lost':
			// `ref` 只在**真知道为什么**时写：`meta.ref` 显式给，或者 patch 的 error 里带着
			// `process-restart`（`sessionLost` 就是这么写的）。默认不写——`autoResumable`
			// 只认 `ref=process-restart`，凭空盖这个 ref 会让「被人为中断的任务」在重启时被拉起来。
			return {
				kind: 'session_lost',
				...base,
				ref: String(meta.ref ?? (/process-restart/i.test(String(patch.error ?? '')) ? 'process-restart' : '')),
			};
		case 'done':
		case 'failed':
		case 'cancelled':
			return { kind: 'closed', ...base, outcome: next };
		case 'queued':
			throw hubError('E_TRANSITION', 'queued 只在 created 事件里出现，不能迁回 queued');
		default:
			throw hubError('E_TRANSITION', `不认识的意图：${String(next)}`);
	}
}

/**
 * 把补丁拆成「事件已经表达的」+「剩下的纯字段」。
 * `usage` 单独走 `usage` 事件（它有专用字段与口径，不塞进 `patched`）。
 */
function leftoverPatch(
	event: TaskEvent,
	patch: TaskTransitionPatch,
): {
	patch: TaskPatch;
	usage?: {
		tokens: number | null;
		calls: number;
		input?: number | null;
		output?: number | null;
		cacheRead?: number | null;
		cacheWrite?: number | null;
	};
} {
	const consumed = new Set<string>([...VIEW_ONLY_KEYS, ...(CONSUMED_BY_EVENT[event.kind] ?? [])]);
	const rest: TaskPatch = {};
	let usage: ReturnType<typeof leftoverPatch>['usage'];
	for (const [key, value] of Object.entries(patch)) {
		if (key === 'usage') {
			const got = value as Task['usage'] | undefined;
			// `tokens: null` = 还没测到：事件里如实写 null，**不能**借 `Number(null) === 0` 写成 0。
			if (got && (got.tokens === null || Number.isFinite(Number(got.tokens)))) {
				usage = {
					tokens: got.tokens === null ? null : Number(got.tokens),
					calls: Math.max(0, Math.floor(Number(got.calls) || 0)),
					input: got.input ?? null,
					output: got.output ?? null,
					cacheRead: got.cacheRead ?? null,
					cacheWrite: got.cacheWrite ?? null,
				};
			}
			continue;
		}
		if (consumed.has(key)) continue;
		(rest as Record<string, unknown>)[key] = value;
	}
	return { patch: rest, ...(usage ? { usage } : {}) };
}

/* ------------------------------ 读 API ------------------------------ */

/**
 * 这棵 worktree 上还有哪些活任务（不含自己）。
 *
 * 为什么单独一个函数而不是 `listTasks()` 再过滤：`listTasks` 有 50 条上限，
 * 老任务会被截掉——而「树还有人用」恰恰可能是更早的父任务，漏判就会把现场删了。
 */
export async function activeTasksInWorktree(worktreeId: string, exceptId?: string): Promise<Task[]> {
	await ensureLoaded();
	return [...index!.values()]
		.map((stored) => stored.view)
		.filter(
			(task) => task.id !== exceptId && task.worktreeId === worktreeId && !isTerminal(task) && !task.interrupted,
		);
}

export interface CreateTaskInput {
	goal: string;
	title?: string;
	agent: string;
	parent: { sessionId: string; taskId?: string | null; agent?: string | null; domain?: string | null };
	/** 系统内部班次（定时记忆压缩）：默认不列、不占 maxLive、report 后 system 自动 accept。 */
	internal?: boolean;
	depth?: number;
	delivery?: Task['delivery'];
	deliveryExplicit?: boolean;
	stage?: TaskStage;
	planId?: string | null;
	stepId?: string | null;
	workspaceId?: string | null;
	worktreeId?: string | null;
	isolation?: Task['isolation'];
	now?: number;
}

/** 建任务 = 追加一条 `created` 事件（情形落在 queued：等系统起会话）。 */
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
	const created: CreatedEvent = {
		kind: 'created',
		// 版本标记：新代码建的日志一律带 `v: 2`——迁移脚本只跳过带它的文件，
		// 旧日志（无论 kind 名称）一律走旧格式翻译（复审四：不靠 kind 猜新旧）。
		v: 2,
		at: now,
		by: 'system',
		ref: 'created',
		id,
		goal: clip(goal, 4000),
		...(input.title?.trim() ? { title: clip(input.title, 120) } : {}),
		agent,
		parentSessionId,
		parent: {
			taskId: input.parent.taskId ?? null,
			agent: input.parent.agent?.trim() || null,
			domain: input.parent.domain?.trim() || null,
		},
		...(input.internal === true ? { internal: true } : {}),
		depth: Number.isInteger(input.depth) ? Number(input.depth) : 1,
		delivery: input.delivery ?? (input.worktreeId || input.isolation?.mode === 'worktree' ? 'git' : 'shared'),
		...(input.deliveryExplicit === true ? { deliveryExplicit: true } : {}),
		stage: input.stage ?? 'develop',
		...(input.planId ? { planId: input.planId } : {}),
		...(input.stepId ? { stepId: input.stepId } : {}),
		...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
		...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
		...(input.isolation ? { isolation: input.isolation } : {}),
	};
	return appendTaskEvent(id, created);
}

export async function getTask(id: string): Promise<Task | undefined> {
	if (!isTaskId(id)) return undefined;
	await ensureLoaded();
	return index!.get(id)?.view;
}

export interface ListTasksOptions {
	limit?: number;
	/** 跳过前多少条（清单 #9 后半的翻页）：缺省 0；负值 / 非数字按 0 读，不抛。 */
	offset?: number;
	status?: TaskStatus;
	/** 默认不列系统内部班次；启动对账 / 压缩扫描要看见它们时才传 true。 */
	includeInternal?: boolean;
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
		.map((stored) => stored.view)
		.filter((task) => (options.includeInternal || !task.internal) && (!options.status || task.status === options.status))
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
	for (const stored of index!.values()) {
		if (!options.includeInternal && stored.view.internal) continue;
		if (options.status && stored.view.status !== options.status) continue;
		count += 1;
	}
	return count;
}

/* ------------------------------ 状态迁移 ------------------------------ */

/**
 * `meta` 描述**是谁、因为什么**推进的（写进事件与 history）：默认 `by: 'system'`；
 * 主脑/人的显式动作必须给 `reason`（事实层不接受「只看到动作、不知道原因」）。
 */
export interface TransitionMeta {
	by?: TaskEventBy;
	ref?: string;
	reason?: string;
	/**
	 * 只用于 `closing` 事件：把这一条收尾推进的实际步骤名写进事件（等决策时绑定「哪一步在问」）。
	 * 缺省仍写任务的 stage（develop / merge / cleanup）。
	 */
	stage?: string;
	/**
	 * 这次重启**丢掉多少没结算的计时**（ms）：只写进 `resumed` 事件（`lostMs`），**不参与情形**。
	 * `null` = 不知道（计时器不可信 / 没有可信锚点），**不是 0**；口径见 `lostMsOf`。
	 */
	lostMs?: number | null;
}

/** `resumed` 才有的审计字段：`lostMs`（不知道 = `null`，坏值也不允许变成 0）。其余事件不带。 */
function lostMsField(meta: TransitionMeta): { lostMs?: number | null } {
	if (meta.lostMs === undefined) return {};
	const value = meta.lostMs;
	return { lostMs: typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null };
}

/**
 * 任务变更**整段**串行化（读 + 改 + 追加），不只串行写盘。
 *
 * 只串行写盘不够：两个并发变更会读到同一份 current，各自翻译出一条事件再追加，
 * 顺序就会乱（`history` 多出 / 少掉事件；`turn` 与 `running` 抢着写，一轮长任务跑完
 * `activeMs` 仍是 0）。所以队列要在 `ensureLoaded` 之前排：
 * 一次只让一个变更完成「读当前 → 翻译事件 → fold 校验 → 追加」。
 *
 * 注意：入队的这段里**不能**再 await 别的入队变更（会自己等自己）。
 */
const serialize = serialQueue();

/** 写侧意图：7 个公开状态 + 两个内部标记操作（`closing` / `session_lost` 有专属事件，不是状态）。 */
export type TransitionIntent = TaskStatus | 'closing' | 'session_lost';

/**
 * 改情形。`patch` 不能覆盖 id / status / createdAt / 派生的计时与 history / 内部标记。
 *
 * 翻译：`running` 由当前情形决定是 `started`（queued / reported 打回）还是 `resumed`（waiting / running）；
 * `waiting` 是一条 `waiting` 事件（必带 `waitingFor`）；`done|failed|cancelled` 是一条 `closed`；
 * `closing` / `session_lost` 是内部标记事件。合法性由 fold 判（不认识的组合抛 `E_TRANSITION`）。
 * 终态顺手写一行效率统计（`metrics.ts` 按 taskId 幂等）。
 */
export function transition(
	id: string,
	next: TransitionIntent,
	patch: TaskTransitionPatch = {},
	now = Date.now(),
	meta: TransitionMeta = {},
): Promise<Task> {
	return serialize(async () => {
		await ensureLoaded();
		const current = storedOrThrow(id).view;
		const by: TaskEventBy = meta.by ?? 'system';
		const reason = String(meta.reason ?? '').trim();
		if ((by === 'main' || by === 'user') && !reason) {
			throw hubError(
				'E_HISTORY_REASON',
				`主脑/人的状态迁移要写 reason（${current.status} → ${next}）：事实层不能只有动作、没有原因`,
			);
		}
		const event = stateEventFor(next, current, patch, now, meta);
		const leftover = leftoverPatch(event, patch);
		const events: TaskEvent[] = [event];
		if (leftover.usage) events.push({ kind: 'usage', at: now, by, ...leftover.usage });
		if (Object.keys(leftover.patch).length) {
			events.push({ kind: 'patched', at: now, by, fields: leftover.patch });
		}
		let view: TaskView;
		try {
			view = await appendTaskEvents(id, events);
		} catch (error) {
			// 顺序不合法时用「意图」的话术包一层：调用方问的是「能不能从 A 到 B」，
			// fold 说的是「这条事件在这个情形下讲不通」，两句都要给人看。
			if ((error as { code?: string }).code === 'E_TRANSITION') {
				throw hubError(
					'E_TRANSITION',
					`任务 ${id} 不能从 ${current.status} 变成 ${next}：${(error as Error).message}`,
				);
			}
			throw error;
		}
		// 终态写一行效率统计（`metrics.ts` 按 taskId 幂等）；统计写不进去不能挡住状态机。
		if (isTerminal(view)) {
			await recordMetric(view, now, { parentUsage: parentUsageOf(view, now) }).catch((error) =>
				warnOnce('写入效率统计失败', error),
			);
			// 岗位经验账本的服务端单写者（§D.2）：只有 accept→done 或 failed 终态落账；
			// cancelled 不写，internal（压缩）任务不写 lessons，reported 被打回/未验收也不写。
			// 按 (taskId,index) 幂等，重试不会写两遍；写失败不挡状态机（记 warn 下次批量重试）。
			if (view.internal) {
				// internal 任务（记忆压缩）失败 / 取消：还原旧 MEMORY.md、清掉待校验快照（不推进水位线）。
				if (view.status !== 'done') {
					await abortMemoryCompaction(view, `内部任务终态 ${view.status}`).catch((error) =>
						warnOnce('还原记忆压缩快照失败', error),
					);
				}
			} else if (view.status !== 'cancelled') {
				// 返工后旧报告可能还留在 view.result（审计事实）；它不属于这一轮终态的结果，不能落账。
				const ledgerView = view.resultFresh ? view : { ...view, result: null };
				await appendTaskExperience(ledgerView, now, view.status === 'failed' ? 'failed' : undefined).catch((error) =>
					warnOnce('写入岗位经验账本失败', error),
				);
			}
		}
		return view;
	});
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

/** 一轮开始：记起跑时间（`turn:start` 事件）。重复调用忽略（同一轮不会有两个）。 */
export async function startTurn(taskId: string, at = Date.now()): Promise<void> {
	await serialize(async () => {
		await ensureLoaded();
		const task = index!.get(taskId)?.view;
		if (!task || task.turnStartedAt) return;
		await appendTaskEvent(taskId, { kind: 'turn', phase: 'start', at, by: 'system' });
	});
}

/**
 * 结算当前这一轮：把 `turnStartedAt → at` 并进 activeMs，并清掉起跑时间。
 * `endTurn` 与「迁移进终态 / 冻结」共用这一份口径；没有在跑的轮次时 elapsed 记 0（幂等）。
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
 * 一轮结束（`turn:end` 事件）：把这一轮的时长并进 `activeMs`，顺手把 `timerAttached` 记成 true。
 * 没在跑就什么都不做，返回 `false`——调用方据此区分「结算成功」和「这一轮根本没记到」。
 */
export async function endTurn(taskId: string, at = Date.now()): Promise<boolean> {
	return serialize(async () => {
		await ensureLoaded();
		const task = index!.get(taskId)?.view;
		if (!task || !task.turnStartedAt) return false;
		await appendTaskEvent(taskId, { kind: 'turn', phase: 'end', at, by: 'system' });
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

/** 只改纯字段、不动情形；给 `waitingFor` / 提醒时间戳这类「不是状态迁移」的补齐用。 */
export async function patchTask(id: string, patch: TaskTransitionPatch): Promise<Task> {
	// 写侧拒收要挡在入口：禁字段（语义事实 / 已删模型字段）在 leftoverPatch 里会被静默丢掉，
	// 「丢掉」等于把假事实烂在调用方手里——直接抛 E_PATCH_FIELD，一行都不落盘。
	assertPatchWritable(patch);
	return serialize(async () => {
		await ensureLoaded();
		storedOrThrow(id);
		const now = Date.now();
		const leftover = leftoverPatch({ kind: 'patched', at: now, by: 'system', fields: {} }, patch);
		const events: TaskEvent[] = [];
		if (Object.keys(leftover.patch).length) {
			events.push({ kind: 'patched', at: now, by: 'system', fields: leftover.patch });
		}
		if (leftover.usage) events.push({ kind: 'usage', at: now, by: 'system', ...leftover.usage });
		if (!events.length) return index!.get(id)!.view;
		return appendTaskEvents(id, events);
	});
}

/* ------------------------------ 启动对账 ------------------------------ */

/**
 * 启动对账（**最后一步**）：先恢复，恢复不了才记「会话丢了」。
 *
 * 顺序是：`recoverInterruptedTasks()`（已交卷的补记账）→ `autoResumeInterrupted()`（没交卷的试续跑）
 * → 这里。所以同一轮启动里**能接回来的不会留下 `session_lost`**；这里只把剩下那些确实接不回来的
 * （会话打不开 / 没会话 / 开关关掉 / 槽满等补拉）落成 `session_lost`：内部标记 `interrupted=true`，
 * 对外 `waiting{by:'system', action:'resume'}`（见 `task-fold.ts` 的 `session_lost`）。
 *
 * `options.except` = 本轮已经续跑成功的 id：它们也是 `running`，但不能被再判成中断。
 */
export async function reconcileTasks(
	now = Date.now(),
	options: { except?: Iterable<string> } = {},
): Promise<{ interrupted: string[]; closing: string[] }> {
	await ensureLoaded();
	const except = new Set(options.except ?? []);
	const interrupted: string[] = [];
	const closing: string[] = [];
	for (const task of [...index!.values()].map((stored) => stored.view)) {
		// 本轮已经续跑起来的：它现在是 running，但不是「丢了的」。
		if (except.has(task.id)) continue;
		// 收尾中（P4-6）：没在等谁就接着跑，别让「验收后重启」永远停在 closing。
		// 正在等、但解除事实已经全部落盘（指定子任务已验收 done / 决策批次已全部答完）的，
		// 也交给收尾对账只推进一次；未答决策、未验收子任务、普通人工等待仍不动。
		if (inClosing(task)) {
			if (!task.waitingFor) {
				closing.push(task.id);
				continue;
			}
			const waiting = task.waitingFor;
			if (waiting.by === 'worker' && waiting.action === 'decide' && waiting.ref) {
				const reason = String(waiting.reason ?? '');
				const step = reason.startsWith('closing:') ? reason.slice('closing:'.length).trim() : '';
				const child = index!.get(waiting.ref)?.view;
				const delegation = task.closingPending?.delegation;
				const linked = !delegation || (delegation.step === step && delegation.childTaskId === waiting.ref);
				if (step && linked && child && child.status === 'done' && child.parent.taskId === task.id) {
					closing.push(task.id);
					continue;
				}
			}
			if (waiting.by === 'main' && waiting.action === 'answer' && waiting.ref) {
				const { batchRequests } = await import('./decisions.ts');
				const requests = await batchRequests(waiting.ref).catch(() => []);
				if (requests.length && requests.every((request) => request.status === 'answered')) {
					closing.push(task.id);
				}
			}
			continue;
		}
		// 已交卷待验收：worker 那边做完了，重启不该把它判成中断。
		if (owes(task, 'accept')) continue;
		if (task.status !== 'running' && task.status !== 'queued') continue;
		// 串行队列里排着的任务从没起过会话，重启后仍然有效：留着，等前一个跑完再提上来。
		if (task.status === 'queued' && task.isolation.blockedBy) continue;
		await sessionLost(task, now, '重启后没能自动续跑');
		interrupted.push(task.id);
	}
	return { interrupted, closing };
}

/**
 * 记一笔「会话丢了」：`session_lost` 事件（`interrupted=true` + `waitingFor{by:'system',action:'resume'}`）。
 *
 * 只在**确认接不回来**时调用（会话打不开 / 没会话 / 过期不再补记账 / 续跑失败）；
 * 能续跑成功的不许走这里（否则事件就在说谎）。停机时在飞的那一轮算不清跑了多久：
 * 丢掉这一段、保留已结算的 `activeMs`，并标 `timerAttached=false`（真的丢了，展示侧不能写「已量到」）。
 */
async function sessionLost(task: Task, now: number, reason: string): Promise<void> {
	const lostNote = task.turnStartedAt
		? `；丢掉一段未结算计时 ${formatActiveMs(Math.max(0, now - task.turnStartedAt))}（这段没算进 activeMs）`
		: '';
	if (lostNote) process.stderr.write(`[hub] 任务 ${task.id} 重启对账${lostNote}，已标「计时未挂上」\n`);
	await transition(
		task.id,
		'session_lost',
		{ timerAttached: false, error: 'process-restart' },
		now,
		{ by: 'system', ref: 'process-restart', reason: `${reason}${lostNote}` },
	);
}

/** 启动归一的结算结果：全是 id 列表，方便日志里直接写出来。 */
export interface StartupRecovery {
	/** 补记账成功（进程重启残留的 running / 旧的 interrupted → reported）。 */
	reported: string[];
	/** 过了时效：只打 `staleAt`，情形不动。 */
	stale: string[];
	/** 没有 report 正文（干到一半被打断）：这里不动，交给 `autoResumeInterrupted`。 */
	skipped: string[];
	/** 超过单次上限、这轮没处理的。 */
	deferred: string[];
	/** `PI_HUB_STARTUP_RECOVER=off`：这轮什么都没做。 */
	disabled: boolean;
}

/**
 * 启动归一（**第一步**）：被重启打断、但其实已经交过卷的任务只补记账（→ reported）。
 *
 * 候选有两种：旧数据里已经是 `interrupted` 的，以及进程重启后还停在 `running` 的。
 * 收尾中（`closing=true`）的任务不归这里：它们由 `reconcileTasks` 交给收尾对账，不能被补报或改 waiting。
 * 有旧报告但之后已经 `started`（打回/重开）的也不算「只差记账」——`resultFresh` 由 fold 按事件先后现算。
 * 这里**绝不唤醒会话**：不起 turn、不 hub_send、不发消息，只改情形；所以只把「只差记账」的
 * 置成 `reported`。三条门槛（都在调用时现读，不缓存成模块级常量）：
 *   - `PI_HUB_STARTUP_RECOVER`：`off` 关掉；缺省开（它只改盘上的情形，代价最小）；
 *   - `PI_HUB_STARTUP_RECOVER_STALE_MS`：`now - (endedAt ?? startedAt)` 超过它就只标 `staleAt`；
 *   - `PI_HUB_STARTUP_RECOVER_MAX`：单次最多处理几条，剩下的只记日志。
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
	const affected = [...index!.values()]
		.map((stored) => stored.view)
		// 被打断的任务现在是 `waiting + interrupted`；新流程里第一步跑在 `reconcileTasks` 之前，残留还是 running。
		// 收尾中（closing=true）的任务不归启动归一 / 自动续跑碰：由 reconcileTasks 交给收尾对账。
		.filter((task) => !inClosing(task))
		.filter((task) => task.status === 'running' || (task.status === 'waiting' && task.interrupted))
		.sort((a, b) => a.createdAt - b.createdAt);
	for (const task of affected) {
		if (!hasFreshReport(task)) {
			// 没交卷的归 `autoResumeInterrupted`（续跑），不在这里改情形。
			outcome.skipped.push(task.id);
			continue;
		}
		// interrupted 不是终态，`closed` 不会写 endedAt；退回 startedAt（再退 createdAt）。
		const ended = task.endedAt ?? task.startedAt ?? task.createdAt;
		if (now - ended > staleMs) {
			// 进程重启残留的 running：这里就是唯一会再判它的地方——过期不补记账，但也不能假装它还在跑。
			// 记一条 `session_lost`（欠 system 的 resume），再打 `staleAt`；旧数据已是 interrupted，不重复写。
			if (task.status === 'running') {
				await sessionLost(task, now, `重启打断：交卷已过期（>${formatActiveMs(staleMs)}），不再自动补记账（stale）`);
			}
			await patchTask(task.id, { staleAt: now });
			outcome.stale.push(task.id);
			continue;
		}
		if (outcome.reported.length >= max) {
			outcome.deferred.push(task.id);
			continue;
		}
		// 进程重启残留的 running：停机时在飞的那一轮算不清了，先按零时长结掉（不把停机算成在干活），
		// 再补记账；被打断的任务（waiting+interrupted）在 `session_lost` 时已经结过。
		if (task.status === 'running') await discardInFlightTurn(task);
		// 只改情形：`process-restart` 那条 ref 是旧原因，补记账后就不成立了（交卷正文保留）。
		await transition(task.id, 'reported', { error: null, waitingFor: null }, now);
		outcome.reported.push(task.id);
	}
	return outcome;
}

/* ------------------------- 启动自动续跑（K12） ------------------------- */

/**
 * 续跑时注入的那一句（**只有一句**）。
 *
 * 目标、判据、已经走到哪一步本来就在同一个会话文件里（`registry.open` 打开的就是它）。
 * 重述等于把已有上下文再说一遍，模型还得花一轮对齐「哪份是新的」。这里只告诉它
 * 「你不是被放弃了」，接着干就行。
 */
export const AUTO_RESUME_PROMPT = '服务重启了，继续执行。';

/** `autoResumeInterrupted` 的结果：全是 id 列表，启动日志直接写出来。 */
export interface AutoResumeOutcome {
	/** 本次判出的「被打断且没交卷」的任务（口径见 `autoResumable`）。 */
	interrupted: string[];
	/** 已经重开会话、注入那一句的（只写 `resumed`，不写 `session_lost`）。 */
	resumed: string[];
	/** 并发槽满：先留给对账落成 `interrupted`，等 pump 腾槽后补拉。 */
	deferred: string[];
	/** 选了但拉不起来（会话文件没了 / 打不开）：当场记 `session_lost`，欠 system 的 `resume`。 */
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
 * 被重启打断、且没交过卷：只看几个事实，不猜别的。
 *
 * 两种候选：
 *  - `running`：新流程里第一步（`recover` / `autoResume`）跑在 `reconcileTasks` 之前，
 *    进程重启的残留还是 running——它就是「干到一半被打断」；
 *  - `waiting + interrupted` 且末条 history 的 `ref === 'process-restart'`：槽满后被对账落了
 *    `session_lost` 的那条。手动取消 / 迁移出来的等待不是「被打断」，不能自作主张拉起来。
 * 本轮已交卷（`resultFresh` 且正文有内容）的归 `recoverInterruptedTasks`（补成 `reported`），这里不碰；
 * 返工/重开前的旧报告（`resultFresh=false`）不算，不能挡住续跑。收尾中也不在这里拉会话。
 */
function autoResumable(task: Task): boolean {
	// 收尾中的任务由收尾对账接管，不在这里拉会话。
	if (inClosing(task)) return false;
	// 只有本轮有效交卷才归启动补记账；返工/重开前的旧报告不能挡住正常续跑。
	if (hasFreshReport(task)) return false;
	if (task.status === 'running') return true;
	if (task.status !== 'waiting' || !task.interrupted) return false;
	return task.history.at(-1)?.ref === 'process-restart';
}

/** 还剩几个并发槽：与派活同一把尺子（`occupiesSlot` + `PI_HUB_MAX_LIVE`）。 */
function freeSlots(): number {
	const live = [...index!.values()].filter((stored) => occupiesSlot(stored.view)).length;
	return Math.max(0, HUB_LIMITS.maxLive - live);
}

/**
 * 给班次会话挂回轮次钩子（activeMs / 用量 / 暂停消化 / 没交卷提醒）。
 *
 * **所有「重开会话」的路径都走这里**（启动自动续跑、`hub_send` 续跑、暂停恢复、验收 /
 * 加额度 / 决策投递时重开的班次会话）：漏挂 = 那一轮在跑却没人记账。
 * 没注入 `attachTaskSession`（离线检查的假 deps）时不静默降级，把任务标成「计时未挂上」，
 * 让下一轮的人分得清「activeMs=0 是真 0」还是「根本没测到」。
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
 * 重启前那一轮：算不清跑了多久 → 按**零时长**结掉（不把停机时间算成干活）。
 * 不这样做的话 `turnStartedAt` 还挂着旧值：`startTurn` 会拒写新的起跑点，`endTurn` 又会把停机算进 `activeMs`。
 */
async function discardInFlightTurn(task: Task): Promise<void> {
	if (task.turnStartedAt === null) return;
	await serialize(async () => {
		await ensureLoaded();
		const current = index!.get(task.id)?.view;
		if (!current || current.turnStartedAt === null) return;
		await appendTaskEvents(task.id, [
			{
				kind: 'turn',
				phase: 'end',
				at: current.turnStartedAt,
				by: 'system',
				ref: 'process-restart',
				reason: '重启打断：这一轮没结算的时长已丢失（不把停机时间算成干活）',
			},
			// 和结账写在同一个 append：即使后面的续跑迁移失败，也不会留下「已量到」的假象。
			{ kind: 'patched', at: current.turnStartedAt, by: 'system', fields: { timerAttached: false } },
		]);
	});
}

/**
 * 这次重启**丢掉多少没结算的计时**（ms）：`resumed.lostMs` 的口径。
 *
 * **锚点 = fold 视图里的 `turnStartedAt`**（= 最近一条 `turn:start` 的 `at`），
 * `lostMs = 恢复时刻(now) - 锚点`。为什么是它：`activeMs` 只在 `turn:end` / `froze` / `closed` 结算，
 * 算式一律 `event.at - turnStartedAt`；重启时 `discardInFlightTurn` 把在飞的那一轮按**零时长**结掉，
 * 于是这一整段永久丢失。所以「丢了多少」就是「这一段从哪儿起算」——锚点只能是它，
 * 终点只能是恢复时刻（也就是 `resumed` 事件的 `at`）。
 * 不拿 `usage.at` 当锚点：用量事件不驱动计时（一轮里可以有好几条、结算才落盘），拿它会把损失算
 * **少**。
 *
 * 口径本身含停机时长（我们不知道进程具体在哪一刻死的）：所以它是**上界**，宁多说、不少说。
 *
 * 拿不到可信锚点就写 `null`（不知道），**绝不用 0 兜底**：
 *  - `running`（`turnStartedAt` 非空）：算得出来，就是 `now - turnStartedAt`（时钟倒退 → `null`）；
 *  - `measured` / `idle`：fold 自己证明停机时没有未结算的一轮，`0` 是真的（不是占位）；
 *  - `unhooked` / `unknown`（钩子没挂上 / 老任务没记计时状态）：不知道丢了多少 → `null`。
 *    `Number(null) === 0` 那一类坑会把「不知道」静默变成「没丢」，日后对账就查不出原因。
 */
function lostMsOf(task: Task, now: number): number | null {
	const state = timerStateOf(task);
	if (state === 'running') {
		const startedAt = task.turnStartedAt;
		if (startedAt === null) return null;
		const lost = now - startedAt;
		return lost < 0 ? null : Math.round(lost);
	}
	if (state === 'measured' || state === 'idle') return 0;
	return null;
}

/**
 * 拉起来一条：按 `sessionId` 重开会话 → 注入那一句 → `resumed` 事件（`ref=auto-resume`）。
 *
 * **先恢复、后记丢失**：能打开会话就不写 `session_lost`；打不开就抛出去，由调用方记丢失。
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
		// 先量「丢了多少」：`discardInFlightTurn` 会把在飞的那一轮按零时长结掉，之后就没人记得它了。
		const lostMs = lostMsOf(task, now);
		// domain 只是会话的默认上下文：读不到卡就用 general，不能因为读卡失败就续不了。
		const card = await readCard(task.agent).catch(() => undefined);
		const chat = await registry.open({
			clientId: `hub:auto-resume:${task.id}`,
			agentId: task.agent,
			domain: card?.domain?.trim() || 'general',
			sessionId,
		});
		wire(chat);
		// 恢复路径兜底：旧 worktree 记录可能缺计划归属；按任务事实补齐（不覆盖别的计划）。
		if (task.worktreeId && getWorktree(task.worktreeId)) {
			await bindWorktreeSession(
				task.worktreeId,
				task.sessionId ?? chat.sessionId,
				{ planId: task.planId ?? undefined, stepId: task.stepId ?? undefined, taskId: task.id },
				{ allowRebind: true },
			).catch((error) => {
				process.stderr.write(
					`[hub] 续跑补齐 worktree 归属失败 ${task.worktreeId}：${error instanceof Error ? error.message : String(error)}\n`,
				);
			});
		}
		// 重启前残留的那一轮先结掉（零时长 + 标计时不可信），否则 `startTurn` 不会写新的起跑点。
		await discardInFlightTurn(task);
		// 钩子必须挂在发话**之前**：`prompt` 同步就 emit `turn`，晚挂会漏掉这一轮的起跑时间。
		attachSessionHooks(task, chat);
		chat.prompt(AUTO_RESUME_PROMPT, 'prompt').catch((error) => {
			process.stderr.write(
				`[hub] 自动续跑发话失败 ${task.id}：${error instanceof Error ? error.message : String(error)}\n`,
			);
		});
		// `resumed`（by=system / reason=process-restart）：**不先写 `session_lost`**。
		// 带 `lostMs`：这次重启丢掉多少没结算的计时（不知道就 `null`，**不是 0**）。
		const running = await transition(task.id, 'running', { error: null }, now, {
			by: 'system',
			ref: 'auto-resume',
			reason: 'process-restart',
			lostMs,
		});
		process.stderr.write(
			`[hub] 自动续跑 ${task.id}：丢掉未结算计时 ${lostMs === null ? '未知（计时器不可信，写 null 不写 0）' : formatActiveMs(lostMs)}（不进 activeMs）\n`,
		);
		emitTask(running, 'resumed');
		return true;
	} finally {
		resuming.delete(task.id);
	}
}

/**
 * 续跑失败 = 会话打不开 / 起不来：**这时候才记「会话丢了」**，并落到明确欠账（system 的 resume）。
 * 已经在 `interrupted` 的（槽满后补拉失败）不重复写：那条 `session_lost` 已经在了。
 */
async function markResumeFailed(task: Task, now: number, error: unknown): Promise<void> {
	const current = index!.get(task.id)?.view;
	if (!current || isTerminal(current)) return;
	const why = error instanceof Error ? error.message : String(error);
	await sessionLost(current, now, `自动续跑失败（会话打不开 / 起不来）：${why}`);
}

/**
 * 重启核对轮：告诉**派活的那个会话**「刚重启、拉起来了几个」，一句话、不列任务。
 *
 * 只认 `parent.sessionId`（谁派的活谁被告知），**不看 `parent.agent`**：那个字段是派活会话的
 * `agentId`，主脑从 Hub 页开的会话记的是客户端 id，拿角色名当白名单会把主脑自己派的任务全滤掉。
 * 只在本次启动真判出被打断任务时才开；同一进程只开一次。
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
 * 启动自动续跑（**第二步**）：把「干到一半被重启打断」的任务拉起来接着跑（K12）。规则见 `autoResumable`。
 *
 * 成功 = `resumed`（by:system / reason:process-restart），**不写 `session_lost`**；
 * 失败当场记丢失（`markResumeFailed`）。槽满的先记 `deferred`（任务留给对账落成 interrupted），
 * 等 pump 腾槽后补拉。不加任何次数上限（用户明确说不要），但**必须尊重 `PI_HUB_MAX_LIVE`**。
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
		.map((stored) => stored.view)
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
			// 打不开就现在记丢失（明确欠账 system/resume）；不能让它继续假装在跑。
			await markResumeFailed(task, now, error).catch((writeError) => {
				process.stderr.write(
					`[hub] 自动续跑失败后记会话丢失也失败 ${task.id}：${writeError instanceof Error ? writeError.message : String(writeError)}\n`,
				);
			});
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
 * 只碰 `autoResumeInterrupted` 记下的 `deferred`，不重新扫盘：一次启动只判一遍。
 */
export async function retryDeferredResumes(now = Date.now()): Promise<string[]> {
	await ensureLoaded();
	if (!autoResumeEnabled()) {
		deferredResumes.clear();
		return [];
	}
	const resumed: string[] = [];
	for (const id of [...deferredResumes]) {
		const task = index!.get(id)?.view;
		// 期间被取消 / 又被主脑接手 / 已经交卷：从等待队列里摘掉。
		if (!task || !autoResumable(task)) {
			deferredResumes.delete(id);
			continue;
		}
		if (freeSlots() <= 0) break;
		try {
			if (await resumeInterrupted(task, now)) resumed.push(id);
		} catch (error) {
			// 补拉失败：任务已经是 interrupted（对账早记过 session_lost），不重复写。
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
		if (!index!.has(taskId)) return;
		await appendTaskEvent(taskId, { kind: 'patched', at: now, by: 'system', fields: { nudgedAt: now } });
	});
}

/**
 * 更新任务用量；不改情形，不校验顺序（它只是事实）。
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
		const task = index!.get(taskId)?.view;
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
		await appendTaskEvent(taskId, { kind: 'usage', at: Date.now(), by: 'system', ...next });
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
