/**
 * AgentHub 第一步：任务本体（落盘 / 状态机 / 启动对账 / 上限）。
 *
 * 为什么先有它：会话今天由浏览器建、浏览器看、浏览器关，班次没有主人。
 * 「谁派的、为哪件事、跑完没有」必须先有一个可重启后重建的落盘记录，
 * 后面的派活工具、记忆写回、Hub 面板才有东西可挂。
 *
 * 两条纪律：
 *  - **磁盘是真相**：`<runtime>/hub/tasks/<id>.json`；内存里的 Map 只是索引，
 *    启动时扫目录重建，进程没了也不丢任务。
 *  - **单写者**：只有这个模块写任务文件；写用 `.tmp` + rename，串行队列，
 *    避免并发写把 JSON 截成半截。
 *
 * 这里不 import `chat.ts` / SDK：`scripts/check-hub.mjs` 要在没有模型和凭据的
 * CI 里跑，也不该为了读一个任务文件把整个运行时拉起来。
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const RUNTIME_DIR = resolve(process.env.PI_RUNTIME_DIR ?? join(import.meta.dirname ?? '.', '..', 'runtime'));

/** 中枢运行态根；`.gitignore` 已整目录忽略。 */
export const HUB_DIR = resolve(process.env.PI_HUB_DIR ?? join(RUNTIME_DIR, 'hub'));
export const TASKS_DIR = join(HUB_DIR, 'tasks');
/** 离线投递（父会话不在跑时，结果先落这里）。第一步只建目录，S3 才写。 */
export const INBOX_DIR = join(HUB_DIR, 'inbox');

export type TaskStatus =
	| 'queued'
	| 'running'
	| 'blocked'
	| 'done'
	| 'failed'
	| 'cancelled'
	| 'interrupted';

export type TaskOutcome = 'done' | 'partial' | 'blocked' | 'failed';

export interface TaskBudget {
	maxMs: number;
	maxTokens: number;
}

export interface TaskUsage {
	/** 累计 token；null = 还没有可信数字（不要拿上下文占用冒充）。 */
	tokens: number | null;
	calls: number;
}

export interface TaskEvidence {
	kind: 'file' | 'cmd' | 'url' | 'session';
	ref: string;
}

/** 收尾自述；S3 由 `hub_report` 写入，S1 只保留结构。 */
export interface TaskResult {
	outcome: TaskOutcome;
	did: string;
	how: string;
	pitfalls: string[];
	tools: string[];
	evidence: TaskEvidence[];
	cost?: { tokens?: number; ms?: number };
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
	parent: { sessionId: string; taskId: string | null };
	depth: number;
	workspaceId: string | null;
	worktreeId: string | null;
	createdAt: number;
	startedAt: number | null;
	endedAt: number | null;
	budget: TaskBudget;
	usage: TaskUsage;
	result: TaskResult | null;
	/** 结果进收件箱的时间；null = 还没投递。 */
	inboxedAt: number | null;
	error: string | null;
}

function positiveInt(value: unknown, fallback: number): number {
	const number = Number(value);
	return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

/**
 * 上限默认值。都可被环境变量覆盖，但**没有关闭开关**：
 * 「能派活」和「能无限派活」是两件事，后者不该是默认。
 */
export const HUB_LIMITS = {
	maxDepth: positiveInt(process.env.PI_HUB_MAX_DEPTH, 1),
	maxLive: positiveInt(process.env.PI_HUB_MAX_LIVE, 2),
	maxChildren: positiveInt(process.env.PI_HUB_MAX_CHILDREN, 5),
	maxAgents: positiveInt(process.env.PI_HUB_MAX_AGENTS, 50),
	taskMaxMs: positiveInt(process.env.PI_HUB_TASK_MAX_MS, 30 * 60_000),
	taskMaxTokens: positiveInt(process.env.PI_HUB_TASK_MAX_TOKENS, 200_000),
} as const;

const STATUSES: readonly TaskStatus[] = [
	'queued',
	'running',
	'blocked',
	'done',
	'failed',
	'cancelled',
	'interrupted',
];

/** 终态：不可再变；任务文件保留，会话文件也保留。 */
const TERMINAL: readonly TaskStatus[] = ['done', 'failed', 'cancelled'];
/** 活班次：占并发额度。interrupted 不算 —— 进程已经没了。 */
const ACTIVE: readonly TaskStatus[] = ['queued', 'running', 'blocked'];

/** 只允许这些边；其余一律 E_TRANSITION（状态机写死，避免「顺手」跳状态）。 */
const TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
	queued: ['running', 'cancelled', 'interrupted'],
	running: ['done', 'blocked', 'failed', 'cancelled', 'interrupted'],
	blocked: ['running', 'cancelled', 'failed'],
	interrupted: ['running', 'cancelled'],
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

const TASK_ID_RE = /^t-[a-z0-9-]{4,40}$/;

/** 任务 id 会直接拼进文件路径，必须先过这道门。 */
export function isTaskId(value: unknown): value is string {
	return typeof value === 'string' && TASK_ID_RE.test(value);
}

export function newTaskId(now = Date.now()): string {
	return `t-${now.toString(36)}-${randomBytes(2).toString('hex')}`;
}

function clip(text: string, max: number): string {
	const trimmed = text.trim();
	return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/** 任务列表里的一行字：取目标第一行，截断；没有目标才用占位。 */
export function deriveTitle(goal: string): string {
	const first = String(goal ?? '')
		.split('\n')
		.map((line) => line.trim())
		.find(Boolean);
	return clip(first ?? '', 80) || '未命名任务';
}

function hubError(code: string, message: string): Error {
	return Object.assign(new Error(message), { code });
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
let writeQueue: Promise<void> = Promise.resolve();
const warned = new Set<string>();

function warnOnce(key: string, error: unknown): void {
	if (warned.has(key)) return;
	warned.add(key);
	process.stderr.write(`[hub] ${key}：${error instanceof Error ? error.message : String(error)}\n`);
}

function normalizeTask(raw: any, expectedId: string): Task | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	if (raw.id !== expectedId || !isTaskId(raw.id)) return undefined;
	if (!isTaskStatus(raw.status)) return undefined;
	const parent = raw.parent && typeof raw.parent === 'object' ? raw.parent : {};
	const parentSessionId = typeof parent.sessionId === 'string' ? parent.sessionId : '';
	if (!parentSessionId) return undefined;
	return {
		v: 1,
		id: raw.id,
		title: typeof raw.title === 'string' ? raw.title : deriveTitle(String(raw.goal ?? '')),
		goal: typeof raw.goal === 'string' ? raw.goal : '',
		status: raw.status,
		agent: typeof raw.agent === 'string' ? raw.agent : '',
		sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
		parent: {
			sessionId: parentSessionId,
			taskId: typeof parent.taskId === 'string' ? parent.taskId : null,
		},
		depth: Number.isInteger(raw.depth) ? raw.depth : 1,
		workspaceId: typeof raw.workspaceId === 'string' ? raw.workspaceId : null,
		worktreeId: typeof raw.worktreeId === 'string' ? raw.worktreeId : null,
		createdAt: Number(raw.createdAt) || Date.now(),
		startedAt: Number(raw.startedAt) || null,
		endedAt: Number(raw.endedAt) || null,
		budget: {
			maxMs: positiveInt(raw.budget?.maxMs, HUB_LIMITS.taskMaxMs),
			maxTokens: positiveInt(raw.budget?.maxTokens, HUB_LIMITS.taskMaxTokens),
		},
		usage: {
			tokens: Number.isFinite(raw.usage?.tokens) ? Number(raw.usage.tokens) : null,
			calls: Number(raw.usage?.calls) || 0,
		},
		result: raw.result && typeof raw.result === 'object' ? (raw.result as TaskResult) : null,
		inboxedAt: Number(raw.inboxedAt) || null,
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

async function saveTask(task: Task): Promise<Task> {
	const snapshot: Task = { ...task };
	await enqueueWrite(async () => {
		await mkdir(TASKS_DIR, { recursive: true });
		const tmp = `${taskPath(task.id)}.${process.pid}.tmp`;
		await writeFile(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
		await rename(tmp, taskPath(task.id));
	});
	index?.set(snapshot.id, snapshot);
	return snapshot;
}

/* ------------------------------ 读写 API ------------------------------ */

export interface CreateTaskInput {
	goal: string;
	title?: string;
	agent: string;
	parent: { sessionId: string; taskId?: string | null };
	depth?: number;
	workspaceId?: string | null;
	worktreeId?: string | null;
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
	const now = input.now ?? Date.now();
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
		parent: { sessionId: parentSessionId, taskId: input.parent.taskId ?? null },
		depth: Number.isInteger(input.depth) ? Number(input.depth) : 1,
		workspaceId: input.workspaceId ?? null,
		worktreeId: input.worktreeId ?? null,
		createdAt: now,
		startedAt: null,
		endedAt: null,
		budget: {
			maxMs: positiveInt(input.budget?.maxMs, HUB_LIMITS.taskMaxMs),
			maxTokens: positiveInt(input.budget?.maxTokens, HUB_LIMITS.taskMaxTokens),
		},
		usage: { tokens: null, calls: 0 },
		result: null,
		inboxedAt: null,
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
	status?: TaskStatus;
}

/** 新的在前；`/api/hub` 默认只取最近 50 条。 */
export async function listTasks(options: ListTasksOptions = {}): Promise<Task[]> {
	await ensureLoaded();
	const limit = positiveInt(options.limit, 50);
	return [...index!.values()]
		.filter((task) => !options.status || task.status === options.status)
		.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
		.slice(0, limit);
}

/**
 * 改状态。`patch` 不能覆盖 id / status / createdAt —— 那几个字段由状态机说了算。
 * 终态写 `endedAt`；回到 running（续跑）清掉 `endedAt`，任务重新算时间。
 */
export async function transition(
	id: string,
	next: TaskStatus,
	patch: Partial<Omit<Task, 'id' | 'status' | 'createdAt'>> = {},
	now = Date.now(),
): Promise<Task> {
	await ensureLoaded();
	const current = index!.get(id);
	if (!current) throw hubError('E_NOT_FOUND', `任务不存在：${id}`);
	assertTransition(current.status, next);
	const task: Task = {
		...current,
		...patch,
		id: current.id,
		status: next,
		createdAt: current.createdAt,
		startedAt: next === 'running' && !current.startedAt ? now : current.startedAt,
		endedAt: isTerminal(next) ? now : null,
	};
	return saveTask(task);
}

/** 进程退出/重启后对账：在跑的和还没起跑的都变成 interrupted，不猜它们有没有跑完。 */
export async function reconcileTasks(now = Date.now()): Promise<{ interrupted: string[] }> {
	await ensureLoaded();
	const interrupted: string[] = [];
	for (const task of [...index!.values()]) {
		if (task.status !== 'running' && task.status !== 'queued') continue;
		await transition(task.id, 'interrupted', { error: 'process-restart' }, now);
		interrupted.push(task.id);
	}
	return { interrupted };
}

/* ------------------------------ 纯判定 ------------------------------ */

export interface SpawnFacts {
	tasks: readonly Task[];
	parentSessionId: string;
	agent: string;
	/** 目标卡自己的 maxActive；本步第一次真正执行它。 */
	agentMaxActive: number;
	depth: number;
}

export type SpawnDenial = { ok: false; code: 'depth' | 'live' | 'children' | 'agent-busy'; message: string };

/** 派活前的上限检查；返回原因而不是布尔，UI/工具可以直接回给模型。 */
export function checkSpawnLimits(facts: SpawnFacts, limits = HUB_LIMITS): { ok: true } | SpawnDenial {
	if (facts.depth > limits.maxDepth) {
		return { ok: false, code: 'depth', message: `派活深度超过上限（${limits.maxDepth} 层）` };
	}
	const active = facts.tasks.filter((task) => isActive(task.status));
	if (active.length >= limits.maxLive) {
		return { ok: false, code: 'live', message: `同时在跑的班次已达上限（${limits.maxLive}）` };
	}
	const children = active.filter((task) => task.parent.sessionId === facts.parentSessionId).length;
	if (children >= limits.maxChildren) {
		return { ok: false, code: 'children', message: `这个会话派出的班次已达上限（${limits.maxChildren}）` };
	}
	const sameAgent = active.filter((task) => task.agent === facts.agent).length;
	const cap = Math.max(1, Math.floor(facts.agentMaxActive || 1));
	if (sameAgent >= cap) {
		return { ok: false, code: 'agent-busy', message: `岗位 ${facts.agent} 已有 ${sameAgent} 个班次（maxActive=${cap}）` };
	}
	return { ok: true };
}

/**
 * 等审批时**不算超时**：`cred_use` 挂着等人点，人睡一觉不该把任务判死。
 * 调用方传 `pendingApprovalSessionIds()` 的结果。
 */
export function isTaskTimedOut(
	task: Task,
	now = Date.now(),
	options: { approvalPending?: boolean } = {},
): boolean {
	if (task.status !== 'running' || options.approvalPending) return false;
	const startedAt = task.startedAt ?? task.createdAt;
	return now - startedAt > task.budget.maxMs;
}

/** 软预算：轮内停不了 provider 流，只能拦住下一次发话。 */
export function isTaskOverBudget(task: Task, extraTokens = 0): boolean {
	if (!task.budget.maxTokens) return false;
	return (task.usage.tokens ?? 0) + extraTokens > task.budget.maxTokens;
}
