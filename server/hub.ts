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
import {
	answerRequest,
	askBatch,
	batchRequests,
	expireDue,
	forwardRequest,
	listRequests,
	renderDecisionResume,
	type DecisionRequest,
	type DecisionStatus,
} from './hub/decisions.ts';
import { appendFile, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export { AGENTS_DIR, HUB_DIR, INBOX_DIR, TASKS_DIR } from './paths.ts';
import { AGENTS_DIR, HUB_DIR, INBOX_DIR, TASKS_DIR } from './paths.ts';
import { clip, hubError, isTaskId, newTaskId, positiveInt, SAFE_SESSION_ID } from './hub/util.ts';
import { commitTask } from './hub/lifecycle.ts';
export { commitTask } from './hub/lifecycle.ts';
import {
	appendInbox,
	upsertInboxEntry,
	normalizeEvidence,
	initInbox,
} from './hub/inbox.ts';
export * from './hub/inbox.ts';
import {
	MEMORY_DOC_MAX,
	appendMemoryEntry,
	clearMemoryDoc,
	normalizeMemoryEntry,
	readMemoryBrief,
	readMemoryDigest,
	readMemoryDoc,
	readMemoryEntries,
	writeMemoryDoc,
	memoryText,
	memoryList,
	memoryEvidence,
	SECRET_RE,
} from './hub/memory.ts';
export * from './hub/memory.ts';
export { isTaskId, newTaskId } from './hub/util.ts';
import { deps, initHub } from './hub/contracts.ts';
import { emitTask, taskView, wakeSession } from './hub/spawn.ts';
export * from './hub/spawn.ts';
export * from './hub/contracts.ts';
import {
	HUB_LIMITS,
	assertTransition,
	createTask,
	deriveTitle,
	getTask,
	isActive,
	isLive,
	isTaskStatus,
	isTerminal,
	listTasks,
	loadTasks,
	reconcileTasks,
	markReportNudged,
	patchTask,
	recordUsage,
	saveTask,
	transition,
} from './hub/task-store.ts';
import type { Task, TaskStatus } from './hub/task-store.ts';
export * from './hub/task-store.ts';

/* ------------------------------ 查询与目录（S4） ------------------------------ */

export interface RosterEntry {
	id: string;
	kind: string;
	domain: string;
	description: string;
	maxActive: number;
	tools: number;
	/** 能不能接任务（domain/variant 且 maxActive>0）。主脑/原型会带 false。 */
	spawnable: boolean;
	active: number;
	lastMemory: { taskId: string; outcome: TaskOutcome; did: string; at: number } | null;
}

/** 团队目录：卡 + 最近一条记忆 + 在岗数。读盘但不建会话，Hub 面板和 hub_roster 共用。 */
export async function roster(query = ''): Promise<RosterEntry[]> {
	const { listCards } = deps();
	const cards = await listCards();
	const active = (await listTasks({ limit: 1000 })).filter((task) => isActive(task.status));
	const needle = query.trim().toLowerCase();
	const entries: RosterEntry[] = [];
	for (const card of cards) {
		if (card.kind === 'environment' || card.kind === 'base') continue;
		const haystack = `${card.id} ${card.kind} ${card.domain ?? ''} ${(card as any).description ?? ''}`.toLowerCase();
		if (needle && !haystack.includes(needle)) continue;
		const memories = await readMemoryEntries(card.id);
		const last = memories.at(-1);
		entries.push({
			id: card.id,
			kind: card.kind,
			domain: card.domain ?? '',
			description: String((card as any).description ?? ''),
			maxActive: card.maxActive,
			tools: card.tools.length,
			spawnable: (card.kind === 'domain' || card.kind === 'variant') && card.maxActive > 0,
			active: active.filter((task) => task.agent === card.id).length,
			lastMemory: last
				? { taskId: last.taskId, outcome: last.outcome, did: last.did, at: last.ts }
				: null,
		});
	}
	return entries.sort((a, b) => Number(b.spawnable) - Number(a.spawnable) || a.id.localeCompare(b.id));
}

/** 只看有没有，不消费；叫醒前先探一下，避免为空的 inbox 起一轮。 */
/* ------------------------------ 决策（P2） ------------------------------ */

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
	createdAt: number;
}

export function decisionView(request: DecisionRequest): DecisionView {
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
		createdAt: request.createdAt,
	};
}

export async function listDecisionViews(options: { status?: DecisionStatus; limit?: number } = {}): Promise<DecisionView[]> {
	return (await listRequests({ status: options.status, limit: options.limit ?? 50 })).map(decisionView);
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
	if (task.status !== 'waiting') return;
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
	if (task && task.status !== 'running') {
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
			await deliverBatch(requests);
		} else {
			// 没有任务的会话（主脑）问的问题：答案直接开它新一轮。
			await deliverToSession(requests[0].from.sessionId, requests[0].from.agent, renderDecisionResume(requests));
		}
	}
	return { ids: answered.map((request) => request.id), batches: [...batches] };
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

/** `hub_status` 的文字视图：任务多的时候只回最近 20 条。 */
export function renderStatus(tasks: readonly Task[]): string {
	if (!tasks.length) return '还没有任务。';
	return tasks
		.slice(0, 20)
		.map((task) => {
			const parts = [`${task.id} · ${task.status} · ${task.agent}`];
			// 隔离实况 + 在等谁：状态是「等的」却看不出在等什么，就是零号原则要防的那种静默。
			parts.push(task.isolation.mode === 'worktree' ? 'worktree' : 'shared');
			if (task.status === 'queued' && task.isolation.blockedBy) parts.push(`等 ${task.isolation.blockedBy} 收尾`);
			if (task.status === 'waiting' && task.waitingOn) {
				parts.push(`等${task.waitingOn.owner === 'user' ? '用户' : task.waitingOn.owner === 'main' ? '派活者' : task.waitingOn.kind === 'decision' ? '决策' : task.waitingOn.kind}`);
			}
			if (task.startedAt) parts.push(`${Math.round((Date.now() - task.startedAt) / 60000)}m`);
			if (task.usage.tokens != null) parts.push(`${task.usage.tokens} tokens`);
			if (task.error) parts.push(`错误：${clip(task.error, 120)}`);
			const line = `- ${parts.join(' · ')}  ${clip(task.title, 80)}`;
			return task.result ? `${line}\n  结论：${clip(task.result.did, 120)}` : line;
		})
		.join('\n');
}

export function renderRoster(entries: readonly RosterEntry[]): string {
	if (!entries.length) return '没有岗位。先从 base fork 一个。';
	return entries
		.slice(0, 20)
		.map((entry) => {
			const parts = [`${entry.id} · ${entry.kind} · ${entry.domain || 'general'}`];
			parts.push(entry.spawnable ? `${entry.tools} 工具` : '不可派活');
			if (entry.active) parts.push(`在岗 ${entry.active}`);
			const memory = entry.lastMemory ? `最近：${clip(entry.lastMemory.did, 100)}` : '还没有记忆';
			return `- ${parts.join(' · ')}  ${entry.description || '（无描述）'}  ${memory}`;
		})
		.join('\n');
}
