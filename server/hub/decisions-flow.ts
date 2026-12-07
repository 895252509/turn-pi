/**
 * 目录与决策编排：`hub_roster` 的视图、`hub_ask/answer/forward` 的落定与投递。
 *
 * 存储与状态机在 `hub/decisions.ts`；这里只做「把落定的答案送回 origin」这一层编排，
 * 所以它依赖 spawn 的 `wakeSession` 与 task-store，而不反过来。
 */
import type { Task, TaskOutcome } from './task-store.ts';
import {
	HUB_LIMITS,
	attachSessionHooks,
	getTask,
	inClosing,
	isActive,
	isTerminal,
	listTasks,
	owes,
	patchTask,
	transition,
} from './task-store.ts';
import { readdir } from 'node:fs/promises';
import { SESSION_DIR } from '../paths.ts';
// 计时四态 / 活动时长走纯函数入口（清单 #2/#3），不在渲染里各拼一套。
import { TIMER_STATE_LABELS, activeMsOf, formatActiveMs, timerStateOf } from './timer.ts';
import { clip, hubError } from './util.ts';
// 计量统一入口（K20）：`hub_status` 不再自己读 `task.usage.tokens`。
import { renderUsage, renderUsageGroup, usageSnapshot } from './usage.ts';
import { deps } from './contracts.ts';
import type { HubChat } from './contracts.ts';
import { readMemoryEntries } from './memory.ts';
import { appendInbox } from './inbox.ts';
import { emitTask, taskView, wakeSession } from './spawn.ts';
import { budgetChoice, grantedBudget } from './budget.ts';
import { runClosing } from './closing.ts';
import {
	DECISIONS_DIR,
	assertCanAnswer,
	batchRequests,
	batchSettled,
	expireDue,
	forwardRequest,
	answerRequest,
	getRequest,
	markRequestNudged,
	listRequests,
	normalizeAnswer,
	renderDecisionResume,
	askBatch,
	clearRequest,
} from './decisions.ts';
import type {
	DecisionClearRecord,
	DecisionRequest,
	DecisionStatus,
} from './decisions.ts';
// 清除资格是纯函数（零 import）：事实在这里查，规则在那边。
import {
	decisionClearCause,
	decisionClearReason,
	decisionClearSummary,
} from './decision-clear.ts';
import type { DecisionClearCause, DecisionClearFacts } from './decision-clear.ts';

/* ------------------------------ 查询与目录（S4） ------------------------------ */

export interface RosterEntry {
	id: string;
	kind: string;
	domain: string;
	description: string;
	maxActive: number;
	tools: number;
	/** 能不能接任务（domain/variant 且 maxActive>0 且未退役）。主脑/原型会带 false。 */
	spawnable: boolean;
	active: number;
	/**
	 * `active` 用的是 `isActive`（还在流程里、没落地：queued/running/paused/waiting/blocked/
	 * exhausted/closing），**不是**限流用的 `occupiesSlot`（只看 running 与欠 answer 的）。
	 * 两个数不一样是故意的：roster 回答「这张卡上还有几个活」，闸门回答「还能不能再塞一个」。
	 */
	lastMemory: { taskId: string; outcome: TaskOutcome; did: string; at: number } | null;
	/** 临时卡（fork 出来的）：`ephemeral` + `forkOf` 让 roster 能标「临时（fork of 父卡）」。 */
	ephemeral: boolean;
	forkOf: string | null;
	/** 已合并退役：卡留在 roster 可查，但派活报 `E_AGENT_RETIRED`。 */
	retired: boolean;
	mergedInto: string | null;
	mergedAt: string | null;
	/** 这张卡上最近一单的工作分钟数（`activeMsOf`，与预算/展示同一把尺子）；没有任务 = null。 */
	workMinutes: number | null;
}

/** 团队目录：卡 + 最近一条记忆 + 在岗数。读盘但不建会话，Hub 面板和 hub_roster 共用。 */
export async function roster(query = ''): Promise<RosterEntry[]> {
	const { listCards } = deps();
	const cards = await listCards();
	const tasks = await listTasks({ limit: 1000 });
	const active = tasks.filter((task) => isActive(task));
	const needle = query.trim().toLowerCase();
	const entries: RosterEntry[] = [];
	for (const card of cards) {
		if (card.kind === 'environment' || card.kind === 'base') continue;
		const haystack = `${card.id} ${card.kind} ${card.domain ?? ''} ${(card as any).description ?? ''}`.toLowerCase();
		if (needle && !haystack.includes(needle)) continue;
		const memories = await readMemoryEntries(card.id);
		const last = memories.at(-1);
		// 工作分钟数取这张卡上最近的一单：临时卡就一个任务，已合并的卡也只需要一个能回看的数字。
		const latest = tasks
			.filter((task) => task.agent === card.id)
			.sort((a, b) => b.createdAt - a.createdAt)[0];
		entries.push({
			id: card.id,
			kind: card.kind,
			domain: card.domain ?? '',
			description: String((card as any).description ?? ''),
			maxActive: card.maxActive,
			tools: card.tools.length,
			spawnable:
				(card.kind === 'domain' || card.kind === 'variant') && card.maxActive > 0 && card.retired !== true,
			active: active.filter((task) => task.agent === card.id).length,
			lastMemory: last
				? { taskId: last.taskId, outcome: last.outcome, did: last.did, at: last.ts }
				: null,
			ephemeral: card.ephemeral === true,
			forkOf: card.forkOf ?? null,
			retired: card.retired === true,
			mergedInto: card.mergedInto ?? null,
			mergedAt: card.mergedAt ?? null,
			workMinutes: latest ? Math.max(0, Math.round(activeMsOf(latest) / 60_000)) : null,
		});
	}
	// 能派活的先、已退役的**排最后但不隐藏**（设计要「留在 roster 可查」）。
	return entries.sort(
		(a, b) =>
			Number(b.spawnable) - Number(a.spawnable) ||
			Number(a.retired) - Number(b.retired) ||
			a.id.localeCompare(b.id),
	);
}

/** 只看有没有，不消费；叫醒前先探一下，避免为空的 inbox 起一轮。 */
/* ------------------------------ 决策（P2） ------------------------------ */

/**
 * 「清除」的资格与事实。服务端是唯一权威：只有它查得到请求方任务状态和会话还在不在。
 * 前端只负责「eligible 才画按钮」，不自己拼规则（旧后端没这个字段 → 不画，安全默认）。
 */
export interface DecisionClearView {
	eligible: boolean;
	cause: DecisionClearCause | null;
	/** 收起后那一行：「已清除 · 未回答 · 请求方已结束」；没资格时为 null。 */
	summary: string | null;
	/** 落盘理由（带任务 id / 状态 / 过期时间），给测试与审计看。 */
	reason: string | null;
	/** 事实：请求方任务状态；null = 没有关联任务或查不到。 */
	taskStatus: string | null;
	/** 事实：请求方会话还在吗；null = 查不到（待定）。 */
	sessionAlive: boolean | null;
}

export interface DecisionView {
	id: string;
	batchId: string;
	to: string;
	question: string;
	details?: string;
	options: { id: string; label: string; hint?: string }[];
	multi: boolean;
	defaultOptionId?: string;
	expiresAt?: number;
	status: DecisionStatus;
	from: { taskId: string | null; agent: string | null; sessionId: string };
	path: { sessionId: string; agent?: string | null; at: number; note?: string }[];
	answer?: { optionIds: string[]; text?: string; textBy?: string };
	/** 清除留痕（已清除的卡才有；见 `decisions.ts` 的 `DecisionClearRecord`）。 */
	cleared?: DecisionClearRecord;
	/** 能不能清除 + 为什么。只有 pending 可能 eligible。 */
	clear: DecisionClearView;
	createdAt: number;
	/** 已经等了多久（pending 才算；给列表排序和卡片文案用，P3-4）。 */
	waitedMs: number;
}

/**
 * 单条视图。`facts` 不给时只算「时间上能确定」的那一条（过期）：
 * 任务 / 会话的 IO 由 `listDecisionViews` / `clearDecisions` 查好再传，
 * 免得 SSE 推一条新卡也去扫目录。
 */
export function decisionView(request: DecisionRequest, facts?: DecisionClearFacts): DecisionView {
	const clearFacts: DecisionClearFacts = {
		status: request.status,
		expiresAt: request.expiresAt ?? null,
		taskId: request.from.taskId,
		sessionId: request.from.sessionId,
		...(facts ?? {}),
	};
	const cause = decisionClearCause(clearFacts);
	return {
		id: request.id,
		batchId: request.batchId,
		to: request.to,
		question: request.question,
		...(request.details ? { details: request.details } : {}),
		options: request.options.map((option) => ({ ...option })),
		multi: request.multi,
		...(request.defaultOptionId ? { defaultOptionId: request.defaultOptionId } : {}),
		...(request.expiresAt ? { expiresAt: request.expiresAt } : {}),
		status: request.status,
		from: { taskId: request.from.taskId, agent: request.from.agent, sessionId: request.from.sessionId },
		path: request.path.map((step) => ({ ...step })),
		...(request.answer ? { answer: { ...request.answer } } : {}),
		...(request.cleared ? { cleared: { ...request.cleared, by: { ...request.cleared.by } } } : {}),
		clear: {
			eligible: cause !== null,
			cause,
			summary: cause ? decisionClearSummary(cause) : null,
			reason: cause ? decisionClearReason(cause, clearFacts) : null,
			taskStatus: clearFacts.taskStatus ?? null,
			sessionAlive: clearFacts.sessionAlive ?? null,
		},
		createdAt: request.createdAt,
		waitedMs: request.status === 'pending' ? Math.max(0, Date.now() - request.createdAt) : 0,
	};
}

/** 会话目录扫描的缓存：10 秒内复用一份文件名清单（一次 readdir，不 stat 每个文件）。 */
const SESSION_SCAN_TTL_MS = 10_000;
let sessionNamesCache: { at: number; names: string[] } | null = null;

async function sessionFileNames(): Promise<string[] | null> {
	const now = Date.now();
	if (sessionNamesCache && now - sessionNamesCache.at < SESSION_SCAN_TTL_MS) return sessionNamesCache.names;
	try {
		const names = await readdir(SESSION_DIR);
		sessionNamesCache = { at: now, names };
		return names;
	} catch {
		// 目录读不到 = 不知道，不是「会话全没了」；宁可不给清除，也不误删一张活卡。
		return null;
	}
}

/**
 * 请求方会话还在不在：会话文件名为 `<时间戳>_<sessionId>.jsonl`。
 * 返回 `null` = 判不了（目录空 / 读不到 / 没 id）—— 对应需求里的「待定」，不当成 false。
 */
function sessionAliveFrom(names: string[] | null, sessionId: string | null | undefined): boolean | null {
	if (!names || !names.length || !sessionId) return null;
	return names.some((name) => name === `${sessionId}.jsonl` || name.endsWith(`_${sessionId}.jsonl`));
}

/** 一条决策的清除事实：请求方任务状态 + 会话是否还在。 */
async function clearFactsFor(request: DecisionRequest): Promise<DecisionClearFacts> {
	const task = request.from.taskId ? await getTask(request.from.taskId) : undefined;
	const names = request.status === 'pending' ? await sessionFileNames() : null;
	return {
		status: request.status,
		expiresAt: request.expiresAt ?? null,
		taskId: request.from.taskId,
		taskStatus: task?.status ?? null,
		// 任务记录查不到 ≠ 任务结束了：不知道就不给清除。
		taskTerminal: request.from.taskId ? (task ? isTerminal(task) : null) : null,
		sessionId: request.from.sessionId,
		sessionAlive: sessionAliveFrom(names, request.from.sessionId),
	};
}

/**
 * 决策列表（P3-4）：**等最久的排最前**。
 *
 * 以前按创建时间倒序，等于把卡住的往下压；而卡住的才是需要人处理的。
 * pending 之间按创建升序，其余按创建降序；`limit` 先放宽到 200 再切，避免老的那些被丢掉。
 *
 * pending 还要带上「能不能清除」：活着的卡不画清除按钮（只能回答或转交）。
 */
export async function listDecisionViews(options: { status?: DecisionStatus; limit?: number } = {}): Promise<DecisionView[]> {
	const requests = await listRequests({ status: options.status, limit: 200 });
	const ordered = requests.sort((a, b) => {
		const aPending = a.status === 'pending';
		const bPending = b.status === 'pending';
		if (aPending !== bPending) return aPending ? -1 : 1;
		return aPending ? a.createdAt - b.createdAt : b.createdAt - a.createdAt;
	});
	const page = ordered.slice(0, Math.max(1, options.limit ?? 50));
	return Promise.all(
		page.map(async (request) => (request.status === 'pending' ? decisionView(request, await clearFactsFor(request)) : decisionView(request))),
	);
}

async function openTaskChat(task: Task): Promise<HubChat | undefined> {
	const { registry, wire } = deps();
	if (!task.sessionId) return undefined;
	let chat = registry.find(task.sessionId);
	if (!chat) {
		try {
			chat = await registry.open({
				clientId: `hub:${task.id}`,
				agentId: task.agent,
				domain: 'general',
				sessionId: task.sessionId,
			});
			wire(chat);
		} catch (error) {
			process.stderr.write(
				`[hub] 打不开班次会话 ${task.sessionId}：${error instanceof Error ? error.message : String(error)}\n`,
			);
			return undefined;
		}
		// 重开的班次会话也要记账（activeMs / 用量）：决策投递后跑的那一轮不能变成没人记账。
		attachSessionHooks(task, chat);
	}
	return chat;
}

/**
 * 能不能把球交回去：每一条都必须是 answered / deferred。
 * `stale` 不行——过期且没有默认值就是「没人答」，沉默不等于同意，任务继续等。
 */
function batchReadyToResume(requests: readonly DecisionRequest[]): boolean {
	return requests.length > 0 && requests.every((request) => request.status === 'answered' || request.status === 'deferred');
}

/**
 * 预算决策回来了（任务在 exhausted）：三条路都能接着走。
 *
 * - 加时：把 budget 加上去，回 running，续跑；
 * - 收尾：回 running，但只让它 hub_report，不再做别的；
 * - 放弃：直接 cancelled，并给派活者一条系统消息。
 *
 * 不写成决策钩子：这里是**显式操作**的提交效果（docs/hub-decisions.md §3.3）。
 */
async function resumeExhausted(task: Task, requests: readonly DecisionRequest[]): Promise<void> {
	const choice = budgetChoice(requests[0].answer?.optionIds);
	if (choice === 'abandon') {
		const cancelled = await transition(task.id, 'cancelled', { error: 'budget', waitingOn: null }).catch(() => undefined);
		if (!cancelled) return;
		emitTask(cancelled, 'cancelled');
		const chat = await openTaskChat(task);
		chat?.setHubLocked?.(false);
		await chat?.abort?.().catch(() => undefined);
		await appendInbox(task.parent.sessionId, {
			v: 2,
			id: `msg-budget-abandon-${task.id}`,
			kind: 'system',
			seq: 0,
			at: Date.now(),
			taskId: task.id,
			agent: task.agent,
			text: `任务「${task.title || task.id}」预算用尽，用户选择放弃。`,
		}).catch(() => undefined);
		return;
	}
	// 加什么由 budget.ts 按「这次超的是哪个维度」决定，这里不再自己算 maxMs（token 超支加分钟是空操作）。
	// wrap 也加一点余量：不加的话 worker 还没跑完 hub_report，下一跳 sweep 又把它停回 exhausted。
	const grant = grantedBudget(task, choice === 'extend' ? 'extend' : 'wrap');
	const resumed = await transition(task.id, 'running', { error: null, waitingOn: null, budget: grant.budget }).catch(() => undefined);
	if (!resumed) return;
	emitTask(resumed, 'resumed');
	const chat = await openTaskChat(task);
	chat?.setAwaitingDecision?.(false);
	// 话术说清实际加了什么：不能无条件再说「加时 30 分钟」。
	const text =
		choice === 'extend'
			? `预算已${grant.summary}（token 上限 ${grant.budget.maxTokens}，时间上限 ${Math.round(grant.budget.maxMs / 60_000)} 分钟；只算真正在跑的 active time）。继续这个任务。`
			: `预算已用尽：立刻调用 hub_report 收尾，写下结论、做法、踩过的坑和用到的工具组合；不要再做别的。` +
				(grant.summary
					? `（只${grant.summary}的收尾余量：token 上限 ${grant.budget.maxTokens}，时间上限 ${Math.round(grant.budget.maxMs / 60_000)} 分钟，刚好够跑完这一轮）`
					: '');
	if (!chat) {
		await appendInbox(task.parent.sessionId, {
			v: 2,
			id: `msg-budget-resume-${task.id}`,
			kind: 'system',
			seq: 0,
			at: Date.now(),
			taskId: task.id,
			agent: task.agent,
			text: `预算决策已回，但班次会话打不开：任务回 running 等续跑。${text}`,
		}).catch(() => undefined);
		return;
	}
	if (chat.deliver) {
		await chat.deliver(text).catch((error) => {
			process.stderr.write(`[hub] 预算决策投递失败：${error instanceof Error ? error.message : String(error)}\n`);
		});
	} else {
		await chat.prompt(text, chat.busy ? 'steer' : 'prompt').catch(() => undefined);
	}
}

/** 一批都能交回去了才投递；只 resume 一次（状态守卫在 waiting → running）。 */
async function deliverBatch(requests: readonly DecisionRequest[]): Promise<void> {
	const taskId = requests[0]?.from.taskId;
	if (!taskId) return;
	const task = await getTask(taskId);
	if (!task) return;
	// path 上每一层收一份副本：不转述、不改写。
	for (const request of requests) {
		for (const step of request.path) {
			if (step.sessionId === task.sessionId) continue;
			await appendInbox(step.sessionId, {
				v: 2,
				id: `msg-answer-${request.id}`,
				kind: 'answer',
				seq: 0,
				at: Date.now(),
				taskId: task.id,
				agent: task.agent,
				text: `决策已回：${request.question}`,
			}).catch(() => undefined);
		}
	}
	if (!owes(task, 'answer')) return;
	const resumed = await transition(task.id, 'running', { error: null, waitingOn: null });
	emitTask(resumed, 'resumed');
	const chat = await openTaskChat(task);
	chat?.setAwaitingDecision?.(false);
	const text = renderDecisionResume(requests);
	if (!chat) {
		await appendInbox(task.parent.sessionId, {
			v: 2,
			id: `msg-resume-failed-${requests[0].batchId}`,
			kind: 'system',
			seq: 0,
			at: Date.now(),
			taskId: task.id,
			text: `决策已回，但班次会话打不开，任务停在 running 等续跑：${clip(text, 400)}`,
		}).catch(() => undefined);
		return;
	}
	if (chat.deliver) {
		await chat.deliver(text).catch((error) => {
			process.stderr.write(`[hub] 投递决策失败：${error instanceof Error ? error.message : String(error)}\n`);
		});
	} else {
		await chat.prompt(text, chat.busy ? 'steer' : 'prompt').catch(() => undefined);
	}
}

/** 把一段话送到某个会话：内存里没有就按 agent 重开（主脑就是这样被唤醒的）。 */
async function deliverToSession(sessionId: string, agent: string | null, text: string): Promise<void> {
	const { registry, wire } = deps();
	let chat = registry.find(sessionId);
	if (!chat) {
		if (!agent) {
			process.stderr.write(`[hub] 决策答复送不到 ${sessionId}：会话不在内存，也没记 agent\n`);
			return;
		}
		try {
			chat = await registry.open({
				clientId: `hub:decision:${sessionId}`,
				agentId: agent,
				domain: 'general',
				sessionId,
			});
			wire(chat);
		} catch (error) {
			process.stderr.write(
				`[hub] 决策答复送不到 ${sessionId}：${error instanceof Error ? error.message : String(error)}\n`,
			);
			return;
		}
	}
	chat.setAwaitingDecision?.(false);
	if (chat.deliver) await chat.deliver(text);
	else await chat.prompt(text, chat.busy ? 'steer' : 'prompt');
}

export interface AskInput {
	to?: 'parent' | 'user';
	questions: {
		question: string;
		details?: string;
		options?: { id?: string; label: string; hint?: string }[];
		multi?: boolean;
		defaultOptionId?: string;
	}[];
	expiresAt?: number;
	evidence?: unknown;
}

/**
 * 交棒：建决策 → 任务 waiting → 本轮工具闸门关闭。
 * 有派活者的会话默认问派活者（`to:'parent'`）；没有派活者（主脑）直接问用户。
 */
export async function askDecisions(
	input: AskInput,
	caller: { sessionId: string; taskId: string | null },
): Promise<{ batchId: string; ids: string[]; to: string }> {
	const { registry } = deps();
	const task = caller.taskId ? await getTask(caller.taskId) : undefined;
	if (caller.taskId && !task) throw hubError('E_NOT_FOUND', `任务不存在：${caller.taskId}`);
	if (task && task.sessionId && task.sessionId !== caller.sessionId) {
		throw hubError('E_FORBIDDEN', '只能替自己的班次提问');
	}
	if (task && task.exec !== 'running') {
		throw hubError('E_STATE', `任务在 ${task.status}，现在不能提问（只有 running 能交棒）`);
	}
	const to = task ? (input.to ?? 'parent') : 'user';
	const { batchId, requests } = await askBatch(
		{ to, questions: input.questions, expiresAt: input.expiresAt, evidence: input.evidence },
		{
			sessionId: caller.sessionId,
			taskId: caller.taskId,
			agent: task?.agent ?? null,
			depth: task?.depth ?? 1,
			parentSessionId: task?.parent.sessionId ?? null,
		},
	);
	if (task) {
		const waiting = await transition(task.id, 'waiting', {
			waitingOn: {
				kind: 'decision',
				ref: batchId,
				owner: requests[0].toSessionId ? 'main' : 'user',
				since: Date.now(),
			},
		});
		emitTask(waiting, 'waiting');
		registry.find(caller.sessionId)?.setAwaitingDecision?.(true);
	}
	const target = requests[0].toSessionId;
	const head = requests[0].question;
	if (target) {
		await appendInbox(target, {
			v: 2,
			id: `msg-ask-${batchId}`,
			kind: 'ask',
			seq: 0,
			at: Date.now(),
			taskId: task?.id,
			agent: task?.agent,
			text:
				requests.length === 1
					? `「${task?.agent ?? '执行者'}」等你决定：${head}（用 hub_answer 回答，答不了就 hub_forward）`
					: `「${task?.agent ?? '执行者'}」等你决定 ${requests.length} 题：${head} 等（用 hub_answer 回答）`,
		}).catch(() => undefined);
		void wakeSession(target, {
			agent: task?.parent.agent ?? null,
			domain: task?.parent.domain ?? null,
			urgent: true,
		}).catch(() => undefined);
	}
	deps().emit('hub_decision', { type: 'asked', batchId, to: requests[0].to, requests: requests.map(decisionView) });
	return { batchId, ids: requests.map((request) => request.id), to: requests[0].to };
}

export interface AnswerInput {
	ids: string[];
	optionIds?: string[];
	text?: string;
	defer?: boolean;
	/** 'user' = 用户通道（非模型），不受会话 ACL 限制。 */
	kind?: 'user' | 'agent';
}

/** 回答：逐题 ACLL 校验 → 落定 → 一批全落定才投递回 origin。 */
export async function answerDecisions(
	input: AnswerInput,
	caller: { sessionId: string; kind?: 'user' | 'agent' },
): Promise<{ ids: string[]; batches: string[] }> {
	if (!Array.isArray(input.ids) || !input.ids.length) throw hubError('E_ARGS', '要给出要回答的决策 id');
	const kind = caller.kind ?? 'agent';
	const answered: DecisionRequest[] = [];
	for (const id of input.ids) {
		answered.push(
			await answerRequest(
				id,
				{ optionIds: input.optionIds, text: input.text, defer: input.defer },
				{ sessionId: caller.sessionId, kind },
			),
		);
	}
	const batches = new Set(answered.map((request) => request.batchId));
	for (const batchId of batches) {
		const requests = await batchRequests(batchId);
		if (!batchReadyToResume(requests)) continue;
		if (requests[0].from.taskId) {
			// 预算是「人替任务做的决定」：任务在 exhausted，不是等待交棒，走自己的恢复路径。
			const task = await getTask(requests[0].from.taskId);
			// 问 fold 的欠账：`exhausted` 欠 `budget`（人替它决定），`closing` 欠 `merge`/`cleanup`。
			if (task && owes(task, 'budget')) await resumeExhausted(task, requests);
			else if (task && inClosing(task)) {
				// 收尾步骤问的问题：答案落定后清掉等待，重跑同一步（P4-3）。
				await patchTask(task.id, { waitingOn: null });
				await runClosing(task.id, { answer: requests[0].answer });
			} else await deliverBatch(requests);
		} else {
			// 没有任务的会话（主脑）问的问题：答案直接开它新一轮。
			await deliverToSession(requests[0].from.sessionId, requests[0].from.agent, renderDecisionResume(requests));
		}
	}
	return { ids: answered.map((request) => request.id), batches: [...batches] };
}

/**
 * 清除（= 留痕的「不回答」）：只对**过期 / 请求方任务已终态 / 请求方会话已不在**的 pending 开放。
 *
 * 三条纪律：
 *   - 活着的 pending 一律拒绝（`E_NOT_CLEARABLE`）：只能回答或转交，不许把问题抹掉；
 *   - 只落盘：不改任务状态、不投递、不唤醒 —— 也不 emit `hub_decision`
 *     （emit 会让页面立刻重拉快照，把刚收起的那行摘要抹掉）；
 *   - 资格在这里**重算**，不信任前端传来的 cause：前端只决定「画不画按钮」。
 */
export async function clearDecisions(
	input: { ids: string[] },
	caller: { sessionId: string; kind?: 'user' | 'agent' },
): Promise<{ ids: string[]; causes: Record<string, DecisionClearCause> }> {
	if (!Array.isArray(input.ids) || !input.ids.length) throw hubError('E_ARGS', '要给出要清除的决策 id');
	const kind = caller.kind ?? 'user';
	const ids: string[] = [];
	const causes: Record<string, DecisionClearCause> = {};
	for (const id of input.ids) {
		const request = await getRequest(id);
		if (!request) throw hubError('E_NOT_FOUND', `决策不存在：${id}`);
		// 先看状态再看资格：已落定的卡说「不能再清除」，比「还有人在等」准确。
		if (request.status !== 'pending') {
			throw hubError('E_DECISION_STATE', `这条决策已经是 ${request.status}，不能再清除`);
		}
		const facts = await clearFactsFor(request);
		const cause = decisionClearCause(facts);
		if (!cause) {
			const who = facts.taskStatus
				? `请求方任务 ${facts.taskId} 还在 ${facts.taskStatus}`
				: '请求方还在等这张卡';
			throw hubError('E_NOT_CLEARABLE', `这条决策不能清除：${who}。只能回答或转交`);
		}
		await clearRequest(id, { cause, reason: decisionClearReason(cause, facts) }, { sessionId: caller.sessionId, kind });
		ids.push(id);
		causes[id] = cause;
	}
	return { ids, causes };
}

/** 转发：原样上浮（不换 id、记 path、可收窄）；没派活者的会话（主脑）直接给用户。 */
export async function forwardDecisions(
	input: { ids: string[]; to?: 'parent' | 'user'; note?: string; optionIds?: string[] },
	caller: { sessionId: string; taskId: string | null; agent?: string | null },
): Promise<{ ids: string[]; to: string }> {
	if (!Array.isArray(input.ids) || !input.ids.length) throw hubError('E_ARGS', '要给出要转发的决策 id');
	const task = caller.taskId ? await getTask(caller.taskId) : undefined;
	const parentSessionId = task?.parent.sessionId ?? null;
	const to = input.to ?? (parentSessionId ? 'parent' : 'user');
	const forwarded: DecisionRequest[] = [];
	for (const id of input.ids) {
		forwarded.push(
			await forwardRequest(
				id,
				{ to, note: input.note, optionIds: input.optionIds },
				{ sessionId: caller.sessionId, kind: 'agent', agent: caller.agent ?? null, parentSessionId },
			),
		);
	}
	const target = forwarded[0].toSessionId;
	if (target) {
		await appendInbox(target, {
			v: 2,
			id: `msg-forward-${forwarded[0].batchId}-${target}`,
			kind: 'ask',
			seq: 0,
			at: Date.now(),
			agent: caller.agent ?? null,
			text: `转上来一个决策：${forwarded[0].question}（用 hub_answer 回答，答不了就 hub_forward）`,
		}).catch(() => undefined);
		void wakeSession(target, { agent: null, domain: null, urgent: true }).catch(() => undefined);
	}
	deps().emit('hub_decision', { type: 'forwarded', ids: forwarded.map((request) => request.id), to });
	return { ids: forwarded.map((request) => request.id), to };
}

/** 过期扫描（ticker）：有默认值自动答，没有标 stale；落定的批次投递回 origin。 */
/**
 * 决策 aging（P3-4）：挂满 30 分钟还没答，就在派活者的收件箱里放一条 system 消息。
 *
 * 为什么需要：决策没有 `expiresAt` 就永远 pending，而列表又按新到旧排——
 * 卡住的会悄悄沉底，任务停在 `waiting` 谁也不知道。这条提醒不叫醒、只落收件箱：
 * 它是一条提醒，不是新指令。
 *
 * 一张卡只提醒一次（`nudgedAt` 幂等）；同一批里只要有一条提醒过就整批跳过。
 */
export const DECISION_AGING_MS = 30 * 60_000;

export async function ageDecisions(now = Date.now()): Promise<string[]> {
	const pending = await listRequests({ status: 'pending', limit: 200 });
	const batches = new Map<string, DecisionRequest[]>();
	for (const request of pending) {
		const list = batches.get(request.batchId) ?? [];
		list.push(request);
		batches.set(request.batchId, list);
	}
	const nudged: string[] = [];
	for (const [batchId, requests] of batches) {
		if (requests.every((request) => request.nudgedAt)) continue;
		const oldest = Math.min(...requests.map((request) => request.createdAt));
		const waited = now - oldest;
		if (waited < DECISION_AGING_MS) continue;
		const taskId = requests[0].from.taskId;
		const task = taskId ? await getTask(taskId).catch(() => undefined) : undefined;
		// 派活者优先；没有任务（主脑直接问用户）就退回收件人。
		const target = task?.parent.sessionId ?? requests[0].toSessionId;
		const minutes = Math.round(waited / 60_000);
		if (target) {
			await appendInbox(target, {
				v: 2,
				id: `msg-aging-${batchId}`,
				kind: 'system',
				seq: 0,
				at: now,
				...(taskId ? { taskId } : {}),
				...(task ? { agent: task.agent } : {}),
				text: `${task ? `任务「${task.title || task.id}」` : '一个会话'}的决策已经等了 ${minutes} 分钟还没答：${clip(requests[0].question, 120)}\n自己答、转发给用户，或者取消任务都行；不处理它会一直停在等待。`,
			}).catch(() => undefined);
		}
		for (const request of requests) await markRequestNudged(request.id, now).catch(() => undefined);
		nudged.push(batchId);
	}
	return nudged;
}

export async function expireDecisions(now = Date.now()): Promise<string[]> {
	const changed = await expireDue(now);
	if (!changed.length) return [];
	const delivered = new Set<string>();
	for (const request of changed) {
		if (delivered.has(request.batchId)) continue;
		const requests = await batchRequests(request.batchId);
		if (!batchReadyToResume(requests)) continue;
		delivered.add(request.batchId);
		if (requests[0].from.taskId) await deliverBatch(requests);
		else await deliverToSession(requests[0].from.sessionId, requests[0].from.agent, renderDecisionResume(requests));
	}
	return changed.map((request) => request.id);
}

/** waitingOn 的一句人话：谁在挡着、挡在什么上。 */
function waitingWho(waiting: Task['waitingOn']): string {
	if (!waiting) return '?';
	const { kind, owner, ref } = waiting;
	if (kind === 'approval') return '审批（要在前台点）';
	if (kind === 'queue') return ref ? `${ref} 收尾` : '前一个写任务';
	if (kind === 'decision') return owner === 'user' ? '用户决策' : '派活者决策';
	if (kind === 'budget') return '用户定预算';
	if (kind === 'worker') return ref ? `执行者 ${ref}` : '执行者';
	return owner === 'user' ? '用户' : owner === 'main' ? '派活者' : 'hub';
}

/**
 * `hub_status` 的文字视图：任务多的时候只回最近 20 条。
 * `detail: true`（hub_status 查单个任务）= 连暂停的**原值**时间戳一起给，
 * 没有就是 `null`：调用方要能直接判断「请求了没 / 冻了没」，不用拿 `pausedMs` 汇总去猜（K5）。
 * `notes`（按任务 id）= 额外多渲染一行，目前只有孤儿提示（K11）：**只是展示**，
 * 不据此改状态、也不加字段。
 *
 * 一组任务（K20 接线）：传一个列表就一次读完。`at` = 这一组的读取时刻，所有行共用；
 * 超过一条时末尾多一行合计（单项时不变）。帮 fork 卡 roll-up 留的口就在这里。
 */
export function renderStatus(
	tasks: readonly Task[],
	options: {
		detail?: boolean;
		notes?: ReadonlyMap<string, string>;
		/** 这一组的读取时刻（毫秒）；不给就是现在。一次列表只读一次。 */
		at?: number;
		/** 多任务时是否给合计行；默认「多于一个就给」，单项保持老行为。 */
		rollup?: boolean;
	} = {},
): string {
	if (!tasks.length) return '还没有任务。';
	// 默认行为照旧（列表）；单个任务查询才展开时间戳原值，20 行列表不被撑肿。
	const detail = options.detail ?? tasks.length === 1;
	// 计量快照一批读完：同一时刻对同一任务，两处输出逐位相同（K20）。
	const at = options.at ?? Date.now();
	const usages = new Map(tasks.map((task) => [task.id, usageSnapshot({ task }, at)]));
	const lines = tasks
		.slice(0, 20)
		.map((task) => {
			const parts = [`${task.id} · ${task.status} · ${task.agent}`];
			// 隔离实况 + 在等谁：状态是「等的」却看不出在等什么，就是零号原则要防的那种静默。
			parts.push(task.isolation.mode === 'worktree' ? 'worktree' : 'shared');
			parts.push(`${task.delivery}/${task.stage}`);
			if (task.worktreeId) parts.push(`worktree=${task.worktreeId}`);
			if (task.planId && task.stepId) parts.push(`计划 ${task.planId}/${task.stepId}`);
			// waitingOn 对**所有非终态**都要说：blocked（等人决定）、exhausted（等预算）、
			// closing（等子任务/决策）、running+approval（等人点审批）都是「停着但没人知道在等谁」。
			if (task.waitingOn) parts.push(`等${waitingWho(task.waitingOn)}`);
			// activeMs 才是「真在跑」的时长；墙钟会把等人、等审批一起算进去（上次那个 108 分钟就是墙钟）。
			// 口径和预算判定同源（`activeMsOf`：已结算 + 当前在飞这一轮），不是盘上已结算的那一段；
			// 同一单在 `hub_status` / TaskView / 预算报文里必须是同一个数字（清单 #3）。
			// 但 0 有两种：真的没跑、和「计时没挂上」（钩子没挂 / turn 没记到）。后者必须显式说出来，
			// 不然下一轮的人会把「没测到」当成「没花时间」（`budget.ts` 就是拿它判时间预算的）。
			const timer = timerStateOf(task);
			const activeMs = activeMsOf(task, at);
			if (timer === 'unhooked') parts.push('计时未挂上（activeMs 不可信）');
			else if (activeMs > 0) parts.push(`活动 ${formatActiveMs(activeMs)}`);
			const snapshot = usages.get(task.id) ?? usageSnapshot({ task }, at);
			// 列表模式只说总领（老样子）；detail 模式给四项明细 + 读取时刻 + 来源，
			// 没测到时明写「用量未知」而不是默默不显示（静默的 0 就是上一轮踩过的坑）。
			if (detail || snapshot.total != null) parts.push(renderUsage(snapshot, { detail }));
			if (task.rejects) parts.push(`打回 ${task.rejects} 次`);
			// 四态（清单 #2）：正在跑的这一轮 / 量到过 / 没挂上 / 从没起跑；老任务说「未知」。
			// `计时中` 带上这一轮已跑多久（要的是「它还在推进」，不是「它在故障」）。
			if (detail) {
				const label = TIMER_STATE_LABELS[timer];
				parts.push(
					timer === 'running'
						? `计时=${label}（这一轮 ${formatActiveMs(Math.max(0, at - (task.turnStartedAt ?? at)))}）`
						: `计时=${label}`,
				);
			}
			// 暂停的两个时间戳：detail 模式一律给（null 就是 null），列表模式只在真有值时提示。
			if (detail || task.pauseRequestedAt || task.pausedAt) {
				if (detail) {
					parts.push(`pauseRequestedAt=${task.pauseRequestedAt ?? 'null'}`, `pausedAt=${task.pausedAt ?? 'null'}`);
				} else {
					if (task.pauseRequestedAt) parts.push(`暂停请求 ${task.pauseRequestedAt}`);
					if (task.pausedAt) parts.push(`冻结自 ${task.pausedAt}`);
				}
			}
			if (task.closing) parts.push(`收尾在 ${task.closing.step}`);
			if (task.error) parts.push(`错误：${clip(task.error, 120)}`);
			const line = `- ${parts.join(' · ')}  ${clip(task.title, 80)}`;
			// 额外提示（目前只有孤儿，K11）：一行，跟在任务行后面，不参与状态判断。
			const extra = options.notes?.get(task.id);
			const note = extra ? `\n  ${extra}` : '';
			if (!task.result) return `${line}${note}`;
			// warning 是平台加的提醒（机检有出入但没拦收尾），别埋在结果里没人看。
			const warning = task.result.warning ? `\n  警告：${clip(task.result.warning, 160)}` : '';
			return `${line}${note}\n  结论：${clip(task.result.did, 120)}${warning}`;
		})
		.join('\n');
	// 一组任务的合计（K20 接线）：单项时不给，保持 `hub_status <id>` 的老输出。
	const rollup = options.rollup ?? tasks.length > 1;
	if (!rollup) return lines;
	return `${lines}\n- ${renderUsageGroup([...usages.values()], at, `本页 ${tasks.length} 单合计`)}`;
}

export function renderRoster(entries: readonly RosterEntry[]): string {
	if (!entries.length) return '没有岗位。先从 base fork 一个。';
	// 已合并退役的卡**不隐藏**（还能回查它干过什么），但排到最后并显式标 `retired`。
	const live = entries.filter((entry) => !entry.retired);
	const retired = entries.filter((entry) => entry.retired);
	const lines = [...live.slice(0, 20), ...retired.slice(0, 10)].map((entry) => {
		const parts = [`${entry.id} · ${entry.kind} · ${entry.domain || 'general'}`];
		parts.push(entry.spawnable ? `${entry.tools} 工具` : '不可派活');
		if (entry.retired) {
			// 「已合并 → 父卡」= 这个岗位的活儿去哪了；没有 `mergedInto`（老数据）退回 `forkOf`。
			parts.push(`retired · 已合并 → ${entry.mergedInto ?? entry.forkOf ?? '父卡'}`);
		} else if (entry.ephemeral) {
			parts.push(`临时（fork of ${entry.forkOf ?? '父卡'}，${entry.workMinutes ?? 0} 分钟）`);
		}
		if (entry.active) parts.push(`在岗 ${entry.active}`);
		const memory = entry.lastMemory ? `最近：${clip(entry.lastMemory.did, 100)}` : '还没有记忆';
		return `- ${parts.join(' · ')}  ${entry.description || '（无描述）'}  ${memory}`;
	});
	const hiddenLive = Math.max(0, live.length - 20);
	const hiddenRetired = Math.max(0, retired.length - 10);
	if (hiddenLive || hiddenRetired) {
		lines.push(`（还有 ${hiddenLive} 张在岗卡、${hiddenRetired} 张 retired 卡未列出）`);
	}
	return lines.join('\n');
}
