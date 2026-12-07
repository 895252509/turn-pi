/**
 * 任务事件格式层（纯函数，不碰 IO）：一行事件 JSON 的**归一**（严格）与**序列化**。
 *
 * 为什么单独一层：`task-store.ts` 只该管「读 / 追加 / 原子写 / 索引 / 分页」。
 * 「一行长什么样、哪些字段收、坏行怎么办」放这里，好处是它能被单独测
 * （`scripts/check-hub-task-fold.mjs` 守着 fold 层不碰 IO、format 层不碰 IO）。
 *
 * 纪律（跟 `plan-format.ts` 对齐）：
 *  - **只认新格式**：一行里出现不认识的 `kind`、缺 `at` / `by` → 整份日志不收
 *    （不静默丢一行：丢了就是改历史）；
 *  - `patched` 只收白名单里的纯事实字段（状态 / 时间线只能由事件本身表达）；
 *  - 序列化只写事件字段，顺序固定，便于 diff。
 */
import type {
	TaskEvent,
	TaskEventBy,
	TaskEventKind,
	TaskEvidence,
	TaskIsolation,
	TaskPatch,
	TaskResult,
	TaskWaitingOn,
} from './task-fold.ts';
import { isTaskEventKind } from './task-fold.ts';
import { clip, isTaskId, oneOf, parseJsonLines } from './util.ts';

const EVENT_BY: readonly TaskEventBy[] = ['system', 'worker', 'main', 'user', 'migrated'];

export function isTaskEventBy(value: unknown): value is TaskEventBy {
	return oneOf(EVENT_BY, value);
}

/** `patched` 能带的字段：状态 / 计时时间线不在这里（那是事件本身的事）。 */
const PATCH_FIELDS = [
	'title',
	'parent',
	'planId',
	'stepId',
	'delivery',
	'stage',
	'error',
	'rejects',
	'nudgedAt',
	'inboxedAt',
	'staleAt',
	'timerAttached',
	'timerTracked',
	'pauseRequestedAt',
	'pauseReason',
	'budget',
	'budgetFlags',
	'isolation',
	'worktreeId',
	'waitingOn',
	'closing',
	'result',
	'activeMs',
	'pausedMs',
	'startedAt',
] as const;

/**
 * `patched` **写侧**拒收的字段（`task-store.ts` 的 `appendTaskEvents` 见到就抛 `E_PATCH_FIELD`，**一行都不落盘**）。
 *
 * 两类：
 *  1. **语义事实**：`status` / `outcome` / `debt` / `exec`（情形与落地）/ `closed` / `closedAt`（落地这件事本身）
 *     —— 只能由 `started` / `froze` / `thawed` / `reported` / `closing` / `closed` 这些事件表达；
 *  2. **身份越权**：`sessionId`（会话归属走 `started` 事件；`patched` 改它 = 悄悄换一个班次去续跑）。
 *
 * 为什么是「拒收」而不是「读的时候丢掉」：丢掉会把假事实留在日志里——下一个人照样读到
 * 「这条 `patched` 写了 status」，而日志是唯一真相，里面不许出现自己都说不通的字段。
 */
export const TASK_PATCH_FORBIDDEN: readonly string[] = [
	'status',
	'outcome',
	'debt',
	'exec',
	'closed',
	'closedAt',
	'sessionId',
];

/**
 * `result`（交卷正文）是唯一允许进 `patched` 的「正文」字段：它只补内容、不推情形，
 * 而且历史上只能靠它补两种形态——`exhausted + 正文`（预算烧完但稿子在手上）、
 * `interrupted + 正文`（交过卷又被打断）；首次交卷仍然走 `reported`（带 `by` 与 `ref`，`why` 能引用）。
 * 因此**不把它放进禁收列表**；回归里用反向断言钉住「它改不动情形」。
 */

/** 一份 `patched.fields` 里被禁的键（空数组 = 通过）。写侧用它决定「收还是不收」。 */
export function forbiddenPatchKeys(fields: unknown): string[] {
	if (!fields || typeof fields !== 'object') return [];
	return Object.keys(fields).filter((key) => TASK_PATCH_FORBIDDEN.includes(key));
}

function num(value: unknown): number | undefined {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function numOrNull(value: unknown): number | null {
	if (value === null || value === undefined) return null;
	const parsed = num(value);
	return parsed === undefined ? null : parsed;
}

function optionalNum(value: unknown): number | null | undefined {
	if (value === null) return null;
	const parsed = num(value);
	return parsed;
}

function strings(value: unknown, itemMax: number): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((item) => typeof item === 'string' && item.trim())
		.map((item) => clip(String(item), itemMax));
}

function evidenceList(value: unknown): TaskEvidence[] {
	if (!Array.isArray(value)) return [];
	const kinds: TaskEvidence['kind'][] = ['file', 'cmd', 'url', 'session'];
	const out: TaskEvidence[] = [];
	for (const raw of value) {
		if (!raw || typeof raw !== 'object') continue;
		const item = raw as Record<string, unknown>;
		const kind = kinds.includes(item.kind as TaskEvidence['kind']) ? (item.kind as TaskEvidence['kind']) : 'file';
		const ref = typeof item.ref === 'string' ? clip(item.ref, 500) : '';
		if (!ref) continue;
		const entry: TaskEvidence = { kind, ref };
		if (Number.isFinite(Number(item.line)) && Number(item.line) > 0) entry.line = Math.floor(Number(item.line));
		if (typeof item.contains === 'string' && item.contains.trim()) entry.contains = clip(item.contains, 200);
		out.push(entry);
	}
	return out;
}

function isolationOf(raw: unknown): TaskIsolation | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const got = raw as Record<string, unknown>;
	if (got.mode !== 'worktree' && got.mode !== 'shared') return undefined;
	return {
		mode: got.mode,
		reason: clip(String(got.reason ?? ''), 200) || 'legacy',
		write: Boolean(got.write),
		blockedBy: typeof got.blockedBy === 'string' ? got.blockedBy : null,
	};
}

function waitingOf(raw: unknown): TaskWaitingOn | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const got = raw as Record<string, unknown>;
	const kinds: TaskWaitingOn['kind'][] = ['decision', 'approval', 'user', 'worker', 'queue', 'budget'];
	const owners: TaskWaitingOn['owner'][] = ['main', 'user', 'worker', 'hub'];
	if (!kinds.includes(got.kind as TaskWaitingOn['kind'])) return undefined;
	const owner = owners.includes(got.owner as TaskWaitingOn['owner']) ? (got.owner as TaskWaitingOn['owner']) : 'main';
	return {
		kind: got.kind as TaskWaitingOn['kind'],
		ref: typeof got.ref === 'string' ? clip(got.ref, 200) : null,
		owner,
		since: num(got.since) ?? 0,
	};
}

function resultOf(raw: unknown): TaskResult | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const got = raw as Record<string, unknown>;
	const outcomes: TaskResult['outcome'][] = ['done', 'partial', 'blocked', 'failed'];
	const outcome = outcomes.includes(got.outcome as TaskResult['outcome'])
		? (got.outcome as TaskResult['outcome'])
		: 'done';
	const result: TaskResult = {
		outcome,
		did: clip(String(got.did ?? ''), 20_000),
		how: clip(String(got.how ?? ''), 20_000),
		pitfalls: strings(got.pitfalls, 2000),
		tools: strings(got.tools, 40),
		evidence: evidenceList(got.evidence),
	};
	if (got.cost && typeof got.cost === 'object') {
		const cost = got.cost as Record<string, unknown>;
		const entry: { tokens?: number; ms?: number } = {};
		if (Number.isFinite(Number(cost.tokens))) entry.tokens = Number(cost.tokens);
		if (Number.isFinite(Number(cost.ms))) entry.ms = Number(cost.ms);
		if (Object.keys(entry).length) result.cost = entry;
	}
	if (typeof got.warning === 'string' && got.warning.trim()) result.warning = clip(got.warning, 2000);
	if (got.late === true) result.late = true;
	return result;
}

/**
 * `patched` 的字段：白名单外的键**静默丢掉**（它们要么是事件本身，要么是脏数据）。
 *
 * 读侧兼容历史行（迁移把终态任务的交卷正文写进过 `patched.result`）；
 * **写侧**另有一道更严的关：`TASK_PATCH_FORBIDDEN` 里的字段见到就抛，不入盘。
 */
export function normalizePatch(raw: unknown): TaskPatch | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const got = raw as Record<string, unknown>;
	const patch: TaskPatch = {};
	if (typeof got.title === 'string') patch.title = clip(got.title, 120);
	const parent = got.parent && typeof got.parent === 'object' ? (got.parent as Record<string, unknown>) : null;
	if (parent && typeof parent.sessionId === 'string' && parent.sessionId) {
		patch.parent = {
			sessionId: parent.sessionId,
			taskId: typeof parent.taskId === 'string' ? parent.taskId : null,
			agent: typeof parent.agent === 'string' ? parent.agent : null,
			domain: typeof parent.domain === 'string' ? parent.domain : null,
		};
	}
	if ('planId' in got) patch.planId = typeof got.planId === 'string' ? clip(got.planId, 40) : null;
	if ('stepId' in got) patch.stepId = typeof got.stepId === 'string' ? clip(got.stepId, 40) : null;
	if (got.delivery === 'git' || got.delivery === 'shared') patch.delivery = got.delivery;
	if (got.stage === 'develop' || got.stage === 'merge' || got.stage === 'cleanup') patch.stage = got.stage;
	if (got.error === null || typeof got.error === 'string') patch.error = got.error === null ? null : clip(got.error, 500);
	if (Number.isFinite(Number(got.rejects))) patch.rejects = Math.max(0, Math.floor(Number(got.rejects)));
	if ('nudgedAt' in got) patch.nudgedAt = optionalNum(got.nudgedAt) ?? null;
	if ('inboxedAt' in got) patch.inboxedAt = optionalNum(got.inboxedAt) ?? null;
	if ('staleAt' in got) patch.staleAt = optionalNum(got.staleAt) ?? null;
	if (got.timerAttached === true || got.timerAttached === false || got.timerAttached === null)
		patch.timerAttached = got.timerAttached;
	if (typeof got.timerTracked === 'boolean') patch.timerTracked = got.timerTracked;
	if ('pauseRequestedAt' in got) patch.pauseRequestedAt = optionalNum(got.pauseRequestedAt) ?? null;
	if (got.pauseReason === null || typeof got.pauseReason === 'string')
		patch.pauseReason = got.pauseReason === null ? null : clip(got.pauseReason, 200);
	if (got.budget && typeof got.budget === 'object') {
		const budget = got.budget as Record<string, unknown>;
		const entry: { maxMs?: number; maxTokens?: number } = {};
		if (Number.isFinite(Number(budget.maxMs))) entry.maxMs = Math.max(1, Math.round(Number(budget.maxMs)));
		if (Number.isFinite(Number(budget.maxTokens))) entry.maxTokens = Math.max(1, Math.round(Number(budget.maxTokens)));
		if (Object.keys(entry).length) patch.budget = entry as TaskPatch['budget'];
	}
	if (got.budgetFlags === null) patch.budgetFlags = null;
	else if (got.budgetFlags && typeof got.budgetFlags === 'object') {
		const flags = got.budgetFlags as Record<string, unknown>;
		if (Number.isFinite(Number(flags.firstSeenAt))) {
			patch.budgetFlags = {
				...(flags.overTokens ? { overTokens: true } : {}),
				...(flags.overTimes ? { overTimes: true } : {}),
				firstSeenAt: Number(flags.firstSeenAt),
			};
		}
	}
	const isolation = isolationOf(got.isolation);
	if (isolation) patch.isolation = isolation;
	if ('worktreeId' in got) patch.worktreeId = typeof got.worktreeId === 'string' ? got.worktreeId : null;
	if ('waitingOn' in got)
		patch.waitingOn = got.waitingOn === null ? null : (waitingOf(got.waitingOn) ?? null);
	if ('closing' in got) {
		const raw = got.closing;
		if (raw === null) patch.closing = null;
		else if (raw && typeof raw === 'object') {
			const cursor = raw as Record<string, unknown>;
			if (typeof cursor.step === 'string' && cursor.step.trim()) {
				patch.closing = {
					step: clip(cursor.step, 60),
					retries: Math.max(0, Math.floor(Number(cursor.retries) || 0)),
					...(cursor.data && typeof cursor.data === 'object' ? { data: cursor.data as Record<string, unknown> } : {}),
				};
			}
		}
	}
	if ('result' in got) patch.result = got.result === null ? null : (resultOf(got.result) ?? null);
	if (Number.isFinite(Number(got.activeMs))) patch.activeMs = Math.max(0, Number(got.activeMs));
	if (Number.isFinite(Number(got.pausedMs))) patch.pausedMs = Math.max(0, Number(got.pausedMs));
	if ('startedAt' in got) patch.startedAt = optionalNum(got.startedAt) ?? null;
	// `sessionId` 不在这里：它走 `started` 事件（写侧见到会拒收，见 `TASK_PATCH_FORBIDDEN`）。
	return Object.keys(patch).length ? patch : undefined;
}

/** 一行事件的归一。不认识 = `undefined`（调用方决定吵一声还是停）。 */
export function normalizeTaskEvent(raw: unknown): TaskEvent | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const got = raw as Record<string, any>;
	if (!isTaskEventKind(got.kind)) return undefined;
	const at = num(got.at);
	if (at === undefined) return undefined;
	const by = isTaskEventBy(got.by) ? got.by : undefined;
	if (!by) return undefined;
	const base = { at, by, ...(typeof got.ref === 'string' && got.ref.trim() ? { ref: clip(got.ref, 200) } : {}), ...(typeof got.reason === 'string' && got.reason.trim() ? { reason: clip(got.reason, 500) } : {}) };
	const kind = got.kind as TaskEventKind;
	switch (kind) {
		case 'created': {
			const goal = clip(String(got.goal ?? ''), 4000);
			if (!goal.trim()) return undefined;
			if (!isTaskId(got.id)) return undefined;
			const parentSessionId = String(got.parentSessionId ?? '');
			if (!parentSessionId.trim()) return undefined;
			const parent = got.parent && typeof got.parent === 'object' ? got.parent : {};
			const isolation = isolationOf(got.isolation);
			return {
				kind,
				...base,
				id: got.id,
				goal,
				...(typeof got.title === 'string' && got.title.trim() ? { title: clip(got.title, 120) } : {}),
				agent: String(got.agent ?? ''),
				parentSessionId,
				parent: {
					taskId: typeof parent.taskId === 'string' ? parent.taskId : null,
					agent: typeof parent.agent === 'string' ? parent.agent : null,
					domain: typeof parent.domain === 'string' ? parent.domain : null,
				},
				...(Number.isInteger(got.depth) ? { depth: Number(got.depth) } : {}),
				...(got.delivery === 'git' || got.delivery === 'shared' ? { delivery: got.delivery } : {}),
				...(got.stage === 'develop' || got.stage === 'merge' || got.stage === 'cleanup' ? { stage: got.stage } : {}),
				...(typeof got.planId === 'string' ? { planId: got.planId } : {}),
				...(typeof got.stepId === 'string' ? { stepId: clip(got.stepId, 40) } : {}),
				...(typeof got.workspaceId === 'string' ? { workspaceId: got.workspaceId } : {}),
				...(typeof got.worktreeId === 'string' ? { worktreeId: got.worktreeId } : {}),
				...(isolation ? { isolation } : {}),
				...(got.budget && typeof got.budget === 'object'
					? {
							budget: {
								...(Number.isFinite(Number(got.budget.maxMs)) ? { maxMs: Number(got.budget.maxMs) } : {}),
								...(Number.isFinite(Number(got.budget.maxTokens)) ? { maxTokens: Number(got.budget.maxTokens) } : {}),
							},
						}
					: {}),
				...(typeof got.sessionId === 'string' ? { sessionId: got.sessionId } : {}),
			};
		}
		case 'started':
			return { kind, ...base, ...(typeof got.sessionId === 'string' ? { sessionId: got.sessionId } : {}) };
		case 'froze':
			return {
				kind,
				...base,
				...(typeof got.pauseReason === 'string' ? { pauseReason: clip(got.pauseReason, 200) } : {}),
			};
		case 'thawed':
			return { kind, ...base, via: String(got.via ?? 'hub_send') };
		case 'asked': {
			const waitingOn = waitingOf(got.waitingOn);
			return {
				kind,
				...base,
				requestId: String(got.requestId ?? ''),
				...(got.owedBy === 'user' || got.owedBy === 'main' ? { owedBy: got.owedBy } : {}),
				...(waitingOn ? { waitingOn } : {}),
			};
		}
		case 'answered':
			return { kind, ...base, requestId: String(got.requestId ?? '') };
		case 'budget_exhausted':
			return {
				kind,
				...base,
				tokens: optionalNum(got.tokens) ?? null,
				limit: Math.max(0, Math.round(Number(got.limit) || 0)),
			};
		case 'budget_granted':
			return { kind, ...base, maxTokens: Math.max(0, Math.round(Number(got.maxTokens) || 0)) };
		case 'reported': {
			const result = resultOf({ ...got, outcome: got.outcome });
			if (!result) return undefined;
			return {
				kind,
				...base,
				outcome: result.outcome,
				did: result.did,
				how: result.how,
				pitfalls: result.pitfalls,
				tools: result.tools,
				evidence: result.evidence,
				...(result.cost ? { cost: result.cost } : {}),
				...(result.warning ? { warning: result.warning } : {}),
				...(result.late ? { late: true } : {}),
			};
		}
		case 'blocked': {
			const waitingOn = waitingOf(got.waitingOn);
			return {
				kind,
				...base,
				reason: clip(String(got.reason ?? got.error ?? ''), 500),
				...(got.owedBy === 'user' || got.owedBy === 'main' ? { owedBy: got.owedBy } : {}),
				...(Array.isArray(got.actions) ? { actions: strings(got.actions, 40) } : {}),
				...(waitingOn ? { waitingOn } : {}),
			};
		}
		case 'unblocked':
			return { kind, ...base };
		case 'session_lost':
			return { kind, ...base, ref: String(got.ref ?? 'process-restart') };
		case 'resumed': {
			// `lostMs`：这次重启没结算进 `activeMs` 的时长（语义见 `task-fold.ts` 的 `ResumedEvent`）。
			// 只收「有限非负数」；`null` = 不知道；缺省 = 历史事件没记（不当 0 读）。
			// 坏值（负数 / 字符串 / NaN）落成 `null`（**不知道**），绝不走 `Number(x) || 0` 变成 0——
			// 0 会声称「这一轮没丢时间」，而日志里根本没有这个数。
			const raw = got.lostMs;
			const lostMs = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : null;
			return { kind, ...base, ...(raw === undefined ? {} : { lostMs }) };
		}
		case 'closing':
			return { kind, ...base, stage: String(got.stage ?? 'merge') };
		case 'closed': {
			if (got.outcome !== 'done' && got.outcome !== 'failed' && got.outcome !== 'cancelled') return undefined;
			return { kind, ...base, outcome: got.outcome };
		}
		case 'usage':
			return {
				kind,
				...base,
				tokens: numOrNull(got.tokens),
				calls: Math.max(0, Math.floor(Number(got.calls) || 0)),
				input: optionalNum(got.input) ?? null,
				output: optionalNum(got.output) ?? null,
				cacheRead: optionalNum(got.cacheRead) ?? null,
				cacheWrite: optionalNum(got.cacheWrite) ?? null,
			};
		case 'turn':
			if (got.phase !== 'start' && got.phase !== 'end') return undefined;
			return { kind, ...base, phase: got.phase };
		case 'patched': {
			const fields = normalizePatch(got.fields);
			if (!fields) return undefined;
			return { kind, ...base, fields };
		}
		default:
			return undefined;
	}
}

/**
 * 整份日志的归一。**一行坏就整份不收**（`undefined`）：静默丢一行 = 改历史，
 * 而历史是唯一真相。调用方（store）吵一声并跳过这个任务，提示跑迁移 / 修那一行。
 */
export function parseTaskEvents(raw: string): { events: TaskEvent[]; lines: number[] } | undefined {
	const parsed = parseJsonLines(raw, normalizeTaskEvent);
	// 空日志（连 created 都没有）同样不收：没有第一行就没有任务。
	if (!parsed || !parsed.items.length) return undefined;
	return { events: parsed.items, lines: parsed.lines };
}

/** 一行事件的字节：字段顺序由归一定下来，同一份事件永远序列化成同一行。 */
export function serializeTaskEvent(event: TaskEvent): string {
	return JSON.stringify(event);
}

/** `patched` 白名单（回归脚本用：确保没有状态 / 时间线混进 `patched`）。 */
export const TASK_PATCH_FIELDS: readonly string[] = PATCH_FIELDS;