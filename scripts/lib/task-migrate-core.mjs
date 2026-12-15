#!/usr/bin/env node
/**
 * 任务迁移的**翻译核心**（纯函数，不写盘）：旧 `tasks/<id>.json` → 事件行数组。
 *
 * 为什么单独一个文件：`scripts/migrate-hub-tasks.mjs`（真迁移）与
 * `scripts/hub-task-fold-replay.mjs`（真实语料回放）必须用**同一份**翻译，
 * 否则「回放通过」和「迁移后读出来的」就是两件事。
 *
 * 纪律（`docs/known-issues.md（原 docs/hub-task-storage.md）` §4）：
 *  - **只翻译盘上已有的记录**，不凭空造事件：`status` → 等价事件，`history[]` 逐条翻，
 *    原 `t` / `by` / `ref` / `reason` 一律保留；
 *  - 合成出来的事件（从 `status` / `pausedAt` / `result` 翻出来的）记 `by: 'migrated'`，
 *    读的人能看出「这一刻底下没有人在按手印」；
 *  - 翻译完先 `foldTask` 一遍：顺序讲不通就**整份不收**（不写半份、不留兼容层）；
 *  - 迁移不丢历史：`history[]` 一条不少（被旧代码截到 20 条的，就只翻这 20 条，这在盘上是事实）。
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 旧的 12 个状态标签（迁移只认这些；认不出就停）。 */
export const OLD_STATUSES = [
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

/** 目标状态 → 事件 kind（跟 `task-store.ts` 的写侧翻译表同一份语义）。 */
const BY_TARGET = {
	paused: 'froze',
	waiting: 'asked',
	exhausted: 'budget_exhausted',
	reported: 'reported',
	blocked: 'blocked',
	closing: 'closing',
	interrupted: 'session_lost',
	done: 'closed',
	failed: 'closed',
	cancelled: 'closed',
};

/** `running` 这个目标在不同情形下是不同的事件。 */
const BY_SITUATION = {
	paused: 'thawed',
	waiting: 'answered',
	exhausted: 'budget_granted',
	blocked: 'unblocked',
	interrupted: 'resumed',
};

function clip(value, max) {
	return String(value ?? '').slice(0, max);
}

function maybeText(value, max) {
	if (typeof value !== 'string') return undefined;
	const text = clip(value, max);
	return text.trim() ? text : undefined;
}

/** `null` / 缺字段是「没测到」，不能借 `Number(null) === 0` 变成 0。 */
function numOrNull(value) {
	if (value === null || value === undefined || value === '') return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function stringList(value, max, itemMax) {
	if (!Array.isArray(value)) return [];
	return value
		.map((item) => clip(item, itemMax))
		.filter((item) => item.trim())
		.slice(0, max);
}

function baseOf(entry, fallbackAt, by = 'migrated') {
	const at = Number(entry?.t) || fallbackAt;
	const out = { at, by: entry?.by && entry.by !== 'migrated' ? entry.by : by };
	const ref = maybeText(entry?.ref, 200);
	const reason = maybeText(entry?.reason, 500);
	if (ref) out.ref = ref;
	if (reason) out.reason = reason;
	return out;
}

function resultOf(raw) {
	const result = raw?.result;
	if (!result || typeof result !== 'object') return undefined;
	const outcomes = ['done', 'partial', 'blocked', 'failed'];
	const out = {
		outcome: outcomes.includes(result.outcome) ? result.outcome : 'done',
		did: clip(result.did, 20_000),
		how: clip(result.how, 20_000),
		pitfalls: stringList(result.pitfalls, 50, 2000),
		tools: stringList(result.tools, 50, 40),
		evidence: (Array.isArray(result.evidence) ? result.evidence : [])
			.filter((item) => item && typeof item === 'object' && String(item.ref ?? '').trim())
			.map((item) => ({
				kind: ['file', 'cmd', 'url', 'session'].includes(item.kind) ? item.kind : 'file',
				ref: clip(item.ref, 500),
				...(Number.isFinite(Number(item.line)) && Number(item.line) > 0 ? { line: Math.floor(Number(item.line)) } : {}),
				...(maybeText(item.contains, 200) ? { contains: clip(item.contains, 200) } : {}),
			})),
	};
	if (result.cost && typeof result.cost === 'object') {
		const cost = {};
		if (Number.isFinite(Number(result.cost.tokens))) cost.tokens = Number(result.cost.tokens);
		if (Number.isFinite(Number(result.cost.ms))) cost.ms = Number(result.cost.ms);
		if (Object.keys(cost).length) out.cost = cost;
	}
	if (maybeText(result.warning, 2000)) out.warning = clip(result.warning, 2000);
	if (result.late === true) out.late = true;
	return out;
}

/**
 * 旧任务记录 → `{ events, notes }`。
 *
 * 顺序：`created` → `history[]` 逐条 → （在跑的那一轮）`turn:start` → 一条 `patched`（纯事实）+ `usage`。
 * `status` 与 `history` 末条对不上时（旧代码允许这种半截状态）补一条 `by:'migrated'` 的事件，
 * 并把这件事记进 `notes`——不静默改事实。
 */
export async function translateTask(raw, options = {}) {
	const { foldTask, eventAllowed } = await import(
		pathToFileURL(join(options.root ?? process.cwd(), 'server/hub/task-fold.ts')).href
	);
	const notes = [];
	const id = String(raw?.id ?? '');
	if (!/^t-[a-z0-9-]{4,40}$/.test(id)) throw new Error(`任务 id 不合法：${id}`);
	if (!raw?.parent || typeof raw.parent.sessionId !== 'string' || !raw.parent.sessionId) {
		throw new Error('没有 parent.sessionId：不知道该记谁派的活');
	}
	const createdAt = Number(raw.createdAt) || Number(raw.updatedAt) || Date.now();
	const events = [];
	const history = Array.isArray(raw.history) ? raw.history.filter((entry) => entry && OLD_STATUSES.includes(entry.s)) : [];

	const created = {
		kind: 'created',
		at: createdAt,
		by: OLD_STATUSES.includes(history[0]?.by) || history[0]?.by === 'system' || history[0]?.by === 'worker' || history[0]?.by === 'main' || history[0]?.by === 'user' ? history[0].by : 'migrated',
		ref: 'created',
		id,
		goal: clip(raw.goal, 4000) || '（旧记录没有目标）',
		...(maybeText(raw.title, 120) ? { title: clip(raw.title, 120) } : {}),
		agent: typeof raw.agent === 'string' ? raw.agent : '',
		parentSessionId: raw.parent.sessionId,
		parent: {
			taskId: typeof raw.parent.taskId === 'string' ? raw.parent.taskId : null,
			agent: typeof raw.parent.agent === 'string' ? raw.parent.agent : null,
			domain: typeof raw.parent.domain === 'string' ? raw.parent.domain : null,
		},
		...(Number.isInteger(raw.depth) ? { depth: raw.depth } : {}),
		...(raw.delivery === 'git' || raw.delivery === 'shared' ? { delivery: raw.delivery } : {}),
		...(raw.stage === 'develop' || raw.stage === 'merge' || raw.stage === 'cleanup' ? { stage: raw.stage } : {}),
		...(typeof raw.planId === 'string' ? { planId: raw.planId } : {}),
		...(typeof raw.stepId === 'string' ? { stepId: raw.stepId } : {}),
		...(typeof raw.workspaceId === 'string' ? { workspaceId: raw.workspaceId } : {}),
		...(typeof raw.worktreeId === 'string' ? { worktreeId: raw.worktreeId } : {}),
		...(raw.isolation && typeof raw.isolation === 'object' ? { isolation: raw.isolation } : {}),
		...(raw.budget && typeof raw.budget === 'object' ? { budget: { ...raw.budget } } : {}),
		...(typeof raw.sessionId === 'string' ? { sessionId: raw.sessionId } : {}),
	};
	events.push(created);
	let situation = 'queued';
	const current = () => situation;
	const push = (event) => {
		events.push(event);
		const view = foldTask(events);
		situation = view.status;
	};

	const result = resultOf(raw);
	const waitingOn = raw.waitingOn && typeof raw.waitingOn === 'object' ? raw.waitingOn : undefined;

	/** 一条旧状态 → 等价事件（讲不通就返回 undefined，由调用方记 note）。 */
	const eventFor = (target, entry, fallbackAt) => {
		const kind = target === 'running' ? (BY_SITUATION[current()] ?? 'started') : BY_TARGET[target];
		if (!kind) return undefined;
		if (!eventAllowed(current(), kind, kind === 'closed' ? target : undefined)) return undefined;
		const base = baseOf(entry, fallbackAt);
		switch (kind) {
			case 'started':
				return { kind, ...base, ...(typeof raw.sessionId === 'string' ? { sessionId: raw.sessionId } : {}) };
			case 'thawed':
				return { kind, ...base, via: 'hub_send' };
			case 'resumed':
			case 'unblocked':
				return { kind, ...base };
			case 'answered': {
				const ref = waitingOn?.ref ?? entry?.ref ?? '';
				return { kind, ...base, requestId: String(ref) };
			}
			case 'budget_granted':
				return { kind, ...base, maxTokens: Math.max(0, Math.round(Number(raw.budget?.maxTokens) || 0)) };
			case 'froze': {
				const at = Number(raw.pausedAt) || base.at;
				return {
					kind,
					...base,
					at,
					...(maybeText(raw.pauseReason, 200) ? { pauseReason: clip(raw.pauseReason, 200) } : {}),
				};
			}
			case 'asked':
				return {
					kind,
					...base,
					requestId: String(waitingOn?.ref ?? entry?.ref ?? ''),
					...(waitingOn?.owner === 'user' ? { owedBy: 'user' } : { owedBy: 'main' }),
					...(waitingOn ? { waitingOn } : {}),
				};
			case 'budget_exhausted':
				return {
					kind,
					...base,
					tokens: Number.isFinite(Number(raw.usage?.tokens)) ? Number(raw.usage.tokens) : null,
					limit: Math.max(0, Math.round(Number(raw.budget?.maxTokens) || 0)),
				};
			case 'reported':
				return {
					kind,
					...base,
					outcome: result?.outcome ?? 'done',
					did: result?.did ?? '',
					how: result?.how ?? '',
					pitfalls: result?.pitfalls ?? [],
					tools: result?.tools ?? [],
					evidence: result?.evidence ?? [],
					...(result?.cost ? { cost: result.cost } : {}),
					...(result?.warning ? { warning: result.warning } : {}),
					...(result?.late ? { late: true } : {}),
				};
			case 'blocked':
				return {
					kind,
					...base,
					reason: clip(entry?.reason ?? raw.error ?? '', 500),
					...(waitingOn?.owner === 'user' || waitingOn?.owner === 'main' ? { owedBy: waitingOn.owner } : {}),
					...(waitingOn ? { waitingOn } : {}),
				};
			case 'closing':
				return { kind, ...base, stage: String(raw.closing?.step ?? raw.stage ?? 'merge') };
			case 'session_lost':
				return { kind, ...base, ref: entry?.ref ?? 'process-restart' };
			case 'closed':
				return { kind, ...base, at: Number(raw.endedAt) || base.at, outcome: target };
			default:
				return undefined;
		}
	};

	// 0) 旧记录里 `startedAt` 是**已经发生的事实**（会话真的起过），但 history 可能被截断成只剩
	//    `reported` 一条（P3 之前的老任务就是这样）。翻译它，否则 `queued → reported` 讲不通。
	//    只在 history 里**没有** running 时才补：有 running 的话那条自己会翻成 `started`。
	if (Number(raw.startedAt) && !history.some((entry) => entry.s === 'running')) {
		const started = eventFor('running', undefined, Number(raw.startedAt));
		if (started) {
			push(started);
			notes.push(`history 里没有 running，但记录里有 startedAt：补了一条 started（by:'migrated'）`);
		}
	}

	// 1) history 逐条翻译（保留原 t / by / ref / reason）。
	for (const entry of history) {
		// history 第一条通常是 queued（created 已经表达了），目标状态与当前一致就跳过。
		if (entry.s === current() && entry.s !== 'reported' && entry.s !== 'closing') continue;
		const event = eventFor(entry.s, entry, createdAt);
		if (!event) {
			notes.push(`history 里 ${entry.s}@${entry.t} 在这个顺序下没有等价事件，已跳过（原记录：${entry.ref ?? '无 ref'}）`);
			continue;
		}
		push(event);
	}

	// 2) 顶层 status 与 history 末条对不上：补一条（旧代码的 normalize 会这么干过，这里如实补）。
	const status = OLD_STATUSES.includes(raw.status) ? raw.status : undefined;
	if (!status) throw new Error(`顶层 status 不认识：${raw.status}`);
	if (status !== current()) {
		const event = eventFor(status, undefined, Number(raw.updatedAt) || createdAt);
		if (!event) {
			throw new Error(`顶层 status=${status} 与 history 推出来的 ${current()} 对不上，且没有等价事件：不猜，先人工核对这份记录`);
		}
		push(event);
		notes.push(`顶层 status=${status} 与 history 末条（${current()}）不一致：补了一条 by:'migrated' 的事件`);
	}

	// 3) 在跑的那一轮（`turnStartedAt`）：用 `turn:start` 表达，别的字段表达不了它。
	if (Number(raw.turnStartedAt)) {
		events.push({ kind: 'turn', at: Number(raw.turnStartedAt), by: 'migrated', phase: 'start' });
	}

	// 4) 纯事实字段（状态 / 时间线之外的所有东西）。
	const facts = {};
	const put = (key, value, test = (v) => v !== undefined) => {
		if (test(value)) facts[key] = value;
	};
	put('error', raw.error === null ? null : (maybeText(raw.error, 500) ?? undefined));
	put('rejects', Number.isFinite(Number(raw.rejects)) && Number(raw.rejects) > 0 ? Math.floor(Number(raw.rejects)) : undefined);
	put('nudgedAt', Number(raw.nudgedAt) || undefined);
	put('inboxedAt', Number(raw.inboxedAt) || undefined);
	put('staleAt', Number(raw.staleAt) || undefined);
	put('timerAttached', raw.timerAttached === true || raw.timerAttached === false ? raw.timerAttached : undefined);
	put('timerTracked', Object.hasOwn(raw, 'timerAttached') ? true : false);
	put('pauseRequestedAt', Number(raw.pauseRequestedAt) || undefined);
	put('pauseReason', maybeText(raw.pauseReason, 200));
	put('budget', raw.budget && typeof raw.budget === 'object' ? { ...raw.budget } : undefined);
	put('budgetFlags', raw.budgetFlags && typeof raw.budgetFlags === 'object' ? raw.budgetFlags : undefined);
	put('isolation', raw.isolation && typeof raw.isolation === 'object' ? raw.isolation : undefined);
	put('worktreeId', typeof raw.worktreeId === 'string' ? raw.worktreeId : undefined);
	put('waitingOn', waitingOn);
	put('closing', raw.closing && typeof raw.closing === 'object' ? raw.closing : undefined);
	put('startedAt', Number(raw.startedAt) || undefined);
	// `result` 只在事件没带它的时候补（reported 事件已经带了）。
	if (result && !events.some((event) => event.kind === 'reported')) facts.result = result;
	// `pausedMs`：只有 history 里没有 froze/thawed（被截断）时才用旧值，否则以 fold 现算的为准。
	const hasPauseEvents = events.some((event) => event.kind === 'froze' || event.kind === 'thawed');
	const foldNow = foldTask(events);
	if (!hasPauseEvents && Number(raw.pausedMs) > 0) facts.pausedMs = Number(raw.pausedMs);
	if (Number(raw.activeMs) > 0) facts.activeMs = Number(raw.activeMs);
	if (foldNow.pausedMs !== Number(raw.pausedMs) && hasPauseEvents && Number(raw.pausedMs) > 0) {
		notes.push(`pausedMs 以事件现算为准（旧值 ${Number(raw.pausedMs)}，现算 ${foldNow.pausedMs}）`);
	}
	if (Object.keys(facts).length) {
		events.push({ kind: 'patched', at: Math.max(Number(raw.updatedAt) || createdAt, foldNow.updatedAt), by: 'migrated', fields: facts });
	}
	// `usage.tokens === null` = 还没测到：**不写 usage 事件**（写了就是 `tokens:0`，把「没测到」变成「测到 0」）。
	if (raw.usage && typeof raw.usage === 'object' && numOrNull(raw.usage.tokens) !== null) {
		events.push({
			kind: 'usage',
			at: Math.max(Number(raw.updatedAt) || createdAt, foldNow.updatedAt),
			by: 'migrated',
			tokens: numOrNull(raw.usage.tokens),
			calls: Math.max(0, Math.floor(Number(raw.usage.calls) || 0)),
			input: numOrNull(raw.usage.input),
			output: numOrNull(raw.usage.output),
			cacheRead: numOrNull(raw.usage.cacheRead),
			cacheWrite: numOrNull(raw.usage.cacheWrite),
		});
	}

	// 5) 最后再 fold 一遍：顺序讲不通就整份不收（不写半份日志）。
	const view = foldTask(events);
	if (view.status !== status) {
		throw new Error(`翻译后的情形（${view.status}）与旧 status（${status}）不一致：停下来核对，不要写盘`);
	}
	return { events, view, notes };
}
