/**
 * 决策请求（`hub_ask` / `hub_answer` / `hub_forward`）的存储与状态机。
 *
 * 为什么单独一个文件：决策是「问答」，任务状态是「状态机」，消息是「流」——三件事
 * 各有各的落盘与校验。这里只管问答本身，不 import `hub.ts`（否则形成环，离线检查也会
 * 被拖起整个运行时）。
 *
 * 三条纪律：
 *  - **一题一条**：批量只是信封（共享 `batchId`）；路由、TTL、默认值、转发全是逐题属性。
 *  - **磁盘是真相**：`<runtime>/hub/decisions/<id>.json`，`.tmp` + rename 写。
 *  - **answer 三件套**：`optionIds` 与 `text` 至少一个有效；`text` 永不改写，`textBy` 留出处。
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { SECRET_RE } from '../secrets.ts';

export { DECISIONS_DIR } from '../paths.ts';
import { DECISIONS_DIR } from '../paths.ts';

export type DecisionTo = 'parent' | 'user' | `session:${string}`;
export type DecisionStatus = 'pending' | 'answered' | 'deferred' | 'expired' | 'stale';

export interface DecisionOption {
	id: string;
	label: string;
	hint?: string;
}

export interface DecisionAnswer {
	optionIds: string[];
	/** 补充约束 / 自由作答。永不改写、永不摘要。 */
	text?: string;
	textBy?: 'user' | 'agent' | 'auto';
}

export interface DecisionPathStep {
	sessionId: string;
	agent?: string | null;
	at: number;
	note?: string;
}

export interface DecisionEvidence {
	kind: 'file' | 'cmd' | 'url' | 'session';
	ref: string;
	note?: string;
}

/**
 * 清除记录（留痕）：清除 = 「不回答」，不是隐藏卡片。
 *
 * 为什么单独一个字段而不是只写 `path`：`path` 是转交流水，`note` 是自由文本；
 * 要回答「这条是谁、因为什么、什么时候清掉的」，结构化字段才查得动（脚本 / 页面 / 审计）。
 * `status` 仍然是 `deferred` —— 所有「还在等答案」的读侧都按 pending 过滤，清掉的卡不再复现。
 */
export interface DecisionClearRecord {
	at: number;
	cause: 'expired' | 'task-ended' | 'session-gone' | 'requester-retracted';
	reason: string;
	by: { kind: 'user' | 'agent' | 'script'; sessionId: string };
}

export interface DecisionRequest {
	v: 1;
	id: string;
	batchId: string;
	from: { sessionId: string; taskId: string | null; agent: string | null; depth: number };
	to: DecisionTo;
	/** `to` 解析出来的会话；`to:'user'` 时是 null。 */
	toSessionId: string | null;
	question: string;
	details?: string;
	options: DecisionOption[];
	multi: boolean;
	defaultOptionId?: string;
	expiresAt?: number;
	status: DecisionStatus;
	answer?: DecisionAnswer;
	answeredBy?: { kind: 'user' | 'agent' | 'auto'; sessionId?: string; at: number };
	path: DecisionPathStep[];
	evidence?: DecisionEvidence[];
	createdAt: number;
	updatedAt: number;
	/** aging 提醒过的时刻（P3-4）：一张卡只提醒一次。 */
	nudgedAt?: number;
	/** 清除（= 留痕的「不回答」）：有值就说明这条不是被回答掉的。 */
	cleared?: DecisionClearRecord;
}

/* ------------------------------ 常量与校验 ------------------------------ */

export const DECISION_LIMITS = {
	questionsPerBatch: 4,
	optionsPerQuestion: 6,
	questionChars: 300,
	detailsChars: 2000,
	optionLabelChars: 80,
	answerTextChars: 2000,
	evidence: 8,
	noteChars: 500,
} as const;

const ID_RE = /^req-[a-z0-9-]{4,40}$/;

function fail(code: string, message: string): Error {
	return Object.assign(new Error(message), { code });
}

function clip(text: string, max: number): string {
	const trimmed = text.trim();
	return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/** 模型/用户写进决策的任何一段文字都要过这一关：限长 + 剥控制字符 + 疑似密钥。 */
function safeText(value: unknown, max: number, field: string): string {
	const raw = String(value ?? '')
		// 控制字符（保留换行与制表）会让卡片渲染错位，也会污染审计记录。
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
		.trim();
	const text = clip(raw, max);
	if (SECRET_RE.test(text)) throw fail('E_SECRET', `${field}里像是密钥，先删掉再提交`);
	return text;
}

function normalizeEvidence(raw: unknown): DecisionEvidence[] {
	if (!Array.isArray(raw)) return [];
	const kinds: DecisionEvidence['kind'][] = ['file', 'cmd', 'url', 'session'];
	const out: DecisionEvidence[] = [];
	for (const item of raw.slice(0, DECISION_LIMITS.evidence)) {
		if (!item || typeof item !== 'object') continue;
		const kind = kinds.includes((item as any).kind) ? ((item as any).kind as DecisionEvidence['kind']) : undefined;
		const ref = safeText((item as any).ref, 200, '证据');
		if (!kind || !ref) continue;
		const note = safeText((item as any).note, 120, '证据说明');
		out.push({ kind, ref, ...(note ? { note } : {}) });
	}
	return out;
}

export interface AskQuestionInput {
	question: string;
	details?: string;
	options?: { id?: string; label: string; hint?: string }[];
	multi?: boolean;
	defaultOptionId?: string;
}

export interface AskBatchInput {
	to?: DecisionTo;
	questions: AskQuestionInput[];
	expiresAt?: number;
	evidence?: unknown;
}

export interface AskCaller {
	sessionId: string;
	taskId: string | null;
	agent?: string | null;
	depth?: number;
	/** 派活者的会话：`to:'parent'` 时答案回这里；转发时也用它。 */
	parentSessionId?: string | null;
}

function normalizeQuestions(questions: AskQuestionInput[]): {
	question: string;
	details?: string;
	options: DecisionOption[];
	multi: boolean;
	defaultOptionId?: string;
}[] {
	if (!Array.isArray(questions) || !questions.length) throw fail('E_QUESTION', '至少要有一个问题');
	if (questions.length > DECISION_LIMITS.questionsPerBatch) {
		throw fail('E_QUESTION', `一次最多问 ${DECISION_LIMITS.questionsPerBatch} 题；再多请拆成两次交棒`);
	}
	return questions.map((raw, index) => {
		const question = safeText(raw?.question, DECISION_LIMITS.questionChars, `第 ${index + 1} 题`);
		if (!question) throw fail('E_QUESTION', `第 ${index + 1} 题的问题是空的`);
		const details = raw?.details ? safeText(raw.details, DECISION_LIMITS.detailsChars, `第 ${index + 1} 题说明`) : '';
		const rawOptions = Array.isArray(raw?.options) ? raw.options : [];
		if (rawOptions.length > DECISION_LIMITS.optionsPerQuestion) {
			throw fail('E_OPTION', `第 ${index + 1} 题最多 ${DECISION_LIMITS.optionsPerQuestion} 个选项`);
		}
		const options: DecisionOption[] = rawOptions.map((option, position) => {
			const label = safeText(option?.label, DECISION_LIMITS.optionLabelChars, `第 ${index + 1} 题选项`);
			if (!label) throw fail('E_OPTION', `第 ${index + 1} 题第 ${position + 1} 个选项没写 label`);
			const id = String(option?.id ?? '').trim() || `o${position + 1}`;
			if (!/^[A-Za-z0-9._-]{1,32}$/.test(id)) throw fail('E_OPTION', `选项 id 只能用字母数字 ._-：${id}`);
			const hint = option?.hint ? safeText(option.hint, DECISION_LIMITS.optionLabelChars, `第 ${index + 1} 题选项说明`) : '';
			return { id, label, ...(hint ? { hint } : {}) };
		});
		const ids = new Set(options.map((option) => option.id));
		if (ids.size !== options.length) throw fail('E_OPTION', `第 ${index + 1} 题的选项 id 有重复`);
		const defaultOptionId = raw?.defaultOptionId ? String(raw.defaultOptionId) : undefined;
		if (defaultOptionId && !ids.has(defaultOptionId)) {
			throw fail('E_OPTION', `第 ${index + 1} 题的 defaultOptionId 不在选项里`);
		}
		return {
			question,
			...(details ? { details } : {}),
			options,
			multi: raw?.multi === true,
			...(defaultOptionId ? { defaultOptionId } : {}),
		};
	});
}

/* ------------------------------ 落盘 ------------------------------ */

let writeQueue: Promise<void> = Promise.resolve();

function enqueueWrite(work: () => Promise<void>): Promise<void> {
	const run = writeQueue.then(work, work);
	writeQueue = run.catch(() => undefined);
	return run;
}

function requestPath(id: string): string {
	return join(DECISIONS_DIR, `${id}.json`);
}

function newId(prefix: 'req' | 'batch'): string {
	return `${prefix}-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
}

function isRequestId(value: unknown): value is string {
	return typeof value === 'string' && ID_RE.test(value);
}

async function save(request: DecisionRequest): Promise<DecisionRequest> {
	const snapshot: DecisionRequest = { ...request, updatedAt: Date.now() };
	await enqueueWrite(async () => {
		await mkdir(DECISIONS_DIR, { recursive: true });
		const tmp = `${requestPath(request.id)}.${process.pid}.tmp`;
		await writeFile(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
		await rename(tmp, requestPath(request.id));
	});
	return snapshot;
}

/** 磁盘上的清除记录：字段缺一个就整段丢掉（宁可不显示留痕，也不显示半条）。 */
function normalizeClear(raw: any): DecisionClearRecord | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const causes = ['expired', 'task-ended', 'session-gone', 'requester-retracted'];
	if (!causes.includes(raw.cause)) return undefined;
	const by = raw.by && typeof raw.by === 'object' ? raw.by : {};
	const kinds = ['user', 'agent', 'script'];
	return {
		at: Number(raw.at) || 0,
		cause: raw.cause,
		reason: String(raw.reason ?? ''),
		by: {
			kind: kinds.includes(by.kind) ? by.kind : 'script',
			sessionId: typeof by.sessionId === 'string' ? by.sessionId : '',
		},
	};
}

function normalizeRequest(raw: any): DecisionRequest | undefined {
	if (!raw || typeof raw !== 'object' || !isRequestId(raw.id)) return undefined;
	const from = raw.from && typeof raw.from === 'object' ? raw.from : {};
	if (typeof from.sessionId !== 'string') return undefined;
	const status: DecisionStatus[] = ['pending', 'answered', 'deferred', 'expired', 'stale'];
	if (!status.includes(raw.status)) return undefined;
	const cleared = normalizeClear(raw.cleared);
	return {
		v: 1,
		id: raw.id,
		batchId: typeof raw.batchId === 'string' ? raw.batchId : `batch-${raw.id}`,
		from: {
			sessionId: from.sessionId,
			taskId: typeof from.taskId === 'string' ? from.taskId : null,
			agent: typeof from.agent === 'string' ? from.agent : null,
			depth: Number.isFinite(from.depth) ? Number(from.depth) : 1,
		},
		to: raw.to === 'parent' || raw.to === 'user' || String(raw.to).startsWith('session:') ? raw.to : 'parent',
		toSessionId: typeof raw.toSessionId === 'string' ? raw.toSessionId : null,
		question: String(raw.question ?? ''),
		...(raw.details ? { details: String(raw.details) } : {}),
		options: Array.isArray(raw.options)
			? raw.options
					.filter((option: any) => option && typeof option.id === 'string' && typeof option.label === 'string')
					.map((option: any) => ({ id: option.id, label: option.label, ...(option.hint ? { hint: option.hint } : {}) }))
			: [],
		multi: raw.multi === true,
		...(raw.defaultOptionId ? { defaultOptionId: String(raw.defaultOptionId) } : {}),
		...(Number.isFinite(raw.expiresAt) ? { expiresAt: Number(raw.expiresAt) } : {}),
		status: raw.status,
		...(raw.answer && typeof raw.answer === 'object'
			? {
					answer: {
						optionIds: Array.isArray(raw.answer.optionIds) ? raw.answer.optionIds.map(String) : [],
						...(raw.answer.text ? { text: String(raw.answer.text) } : {}),
						...(raw.answer.textBy ? { textBy: raw.answer.textBy } : {}),
					},
				}
			: {}),
		...(raw.answeredBy && typeof raw.answeredBy === 'object'
			? {
					answeredBy: {
						kind: raw.answeredBy.kind === 'user' || raw.answeredBy.kind === 'auto' ? raw.answeredBy.kind : 'agent',
						...(raw.answeredBy.sessionId ? { sessionId: String(raw.answeredBy.sessionId) } : {}),
						at: Number(raw.answeredBy.at) || 0,
					},
				}
			: {}),
		path: Array.isArray(raw.path)
			? raw.path
					.filter((step: any) => step && typeof step.sessionId === 'string')
					.map((step: any) => ({
						sessionId: step.sessionId,
						...(step.agent ? { agent: String(step.agent) } : {}),
						at: Number(step.at) || 0,
						...(step.note ? { note: String(step.note) } : {}),
					}))
			: [],
		...(Array.isArray(raw.evidence) ? { evidence: normalizeEvidence(raw.evidence) } : {}),
		createdAt: Number(raw.createdAt) || Date.now(),
		updatedAt: Number(raw.updatedAt) || Number(raw.createdAt) || Date.now(),
		...(Number(raw.nudgedAt) ? { nudgedAt: Number(raw.nudgedAt) } : {}),
		...(cleared ? { cleared } : {}),
	};
}

/** 建一批：一题一条 request，共享 batchId。 */
export async function askBatch(
	input: AskBatchInput,
	caller: AskCaller,
): Promise<{ batchId: string; requests: DecisionRequest[] }> {
	const questions = normalizeQuestions(input.questions);
	const to: DecisionTo = input.to === 'user' ? 'user' : input.to && String(input.to).startsWith('session:') ? input.to : 'parent';
	let toSessionId: string | null = null;
	if (to === 'parent') {
		toSessionId = caller.parentSessionId ?? null;
		if (!toSessionId) throw fail('E_NO_PARENT', '这个会话没有派活者，问不上去：用 to:"user" 直接问用户');
	} else if (to !== 'user') {
		toSessionId = to.slice('session:'.length);
	}
	const expiresAt = Number(input.expiresAt);
	if (input.expiresAt != null && (!Number.isFinite(expiresAt) || expiresAt <= Date.now())) {
		throw fail('E_EXPIRES', 'expiresAt 必须是未来的时间戳（毫秒）');
	}
	const batchId = newId('batch');
	const evidence = normalizeEvidence(input.evidence);
	const now = Date.now();
	const requests = await Promise.all(
		questions.map((question, index) =>
			save({
				v: 1,
				id: newId('req'),
				batchId,
				from: {
					sessionId: caller.sessionId,
					taskId: caller.taskId,
					agent: caller.agent ?? null,
					depth: caller.depth ?? 1,
				},
				to,
				toSessionId,
				question: question.question,
				...(question.details ? { details: question.details } : {}),
				options: question.options,
				multi: question.multi,
				...(question.defaultOptionId ? { defaultOptionId: question.defaultOptionId } : {}),
				...(input.expiresAt != null ? { expiresAt } : {}),
				status: 'pending',
				path: [],
				...(evidence.length ? { evidence } : {}),
				createdAt: now + index,
				updatedAt: now + index,
			}),
		),
	);
	return { batchId, requests };
}

export async function getRequest(id: string): Promise<DecisionRequest | undefined> {
	if (!isRequestId(id)) return undefined;
	try {
		return normalizeRequest(JSON.parse(await readFile(requestPath(id), 'utf8')));
	} catch {
		return undefined;
	}
}

export interface ListOptions {
	status?: DecisionStatus;
	batchId?: string;
	taskId?: string;
	toSessionId?: string;
	limit?: number;
}

export async function listRequests(options: ListOptions = {}): Promise<DecisionRequest[]> {
	let names: string[] = [];
	try {
		names = await readdir(DECISIONS_DIR);
	} catch {
		return [];
	}
	const requests: DecisionRequest[] = [];
	for (const name of names) {
		if (!name.endsWith('.json')) continue;
		const request = await getRequest(name.slice(0, -'.json'.length));
		if (!request) continue;
		if (options.status && request.status !== options.status) continue;
		if (options.batchId && request.batchId !== options.batchId) continue;
		if (options.taskId && request.from.taskId !== options.taskId) continue;
		if (options.toSessionId && request.toSessionId !== options.toSessionId) continue;
		requests.push(request);
	}
	return requests
		.sort((a, b) => b.createdAt - a.createdAt)
		.slice(0, Math.max(1, Math.min(200, options.limit ?? 50)));
}

export async function batchRequests(batchId: string): Promise<DecisionRequest[]> {
	const requests = await listRequests({ batchId, limit: 200 });
	return requests.sort((a, b) => a.createdAt - b.createdAt);
}

/* ------------------------------ 状态迁移 ------------------------------ */

function assertPending(request: DecisionRequest, action: string): void {
	if (request.status !== 'pending') {
		throw fail('E_DECISION_STATE', `这条决策已经是 ${request.status}，不能再 ${action}`);
	}
}

/** ACL：只有 `to` 指向的会话（或用户通道）能答/转发。 */
export function assertCanAnswer(
	request: DecisionRequest,
	caller: { sessionId: string; kind?: 'user' | 'agent' | 'auto' },
): void {
	if (caller.kind === 'user' || caller.kind === 'auto') return;
	if (request.to === 'user' && caller.kind !== 'user') {
		throw fail('E_FORBIDDEN', '这条决策是问用户的，agent 只能 hub_forward，不能代答');
	}
	if (request.toSessionId && request.toSessionId !== caller.sessionId) {
		throw fail('E_FORBIDDEN', '这条决策不是问你的：只能答 to 指向的那个会话');
	}
}

export function normalizeAnswer(
	request: DecisionRequest,
	input: { optionIds?: unknown; text?: unknown },
): DecisionAnswer {
	const known = new Set(request.options.map((option) => option.id));
	const optionIds = Array.isArray(input.optionIds) ? input.optionIds.map(String) : [];
	const unknown = optionIds.filter((id) => !known.has(id));
	if (unknown.length) throw fail('E_OPTION', `选项不存在：${unknown.join('、')}`);
	if (!request.multi && optionIds.length > 1) throw fail('E_OPTION', '这道题是单选：只能给一个选项');
	const text = input.text == null ? '' : safeText(input.text, DECISION_LIMITS.answerTextChars, '回答');
	if (!optionIds.length && !text) throw fail('E_ANSWER', '要么选一个选项，要么写一句回答；都不给就显式 defer');
	return {
		optionIds,
		...(text ? { text } : {}),
		textBy: 'agent',
	};
}

/** 记一次 aging 提醒（P3-4）：只改标记，不动状态与答案。 */
export async function markRequestNudged(id: string, at = Date.now()): Promise<DecisionRequest | undefined> {
	const request = await getRequest(id);
	if (!request || request.nudgedAt) return request;
	return save({ ...request, nudgedAt: at, updatedAt: Date.now() });
}

export async function answerRequest(
	id: string,
	input: { optionIds?: unknown; text?: unknown; defer?: boolean },
	by: { sessionId: string; kind: 'user' | 'agent' | 'auto'; agent?: string | null },
): Promise<DecisionRequest> {
	const request = await getRequest(id);
	if (!request) throw fail('E_NOT_FOUND', `决策不存在：${id}`);
	assertCanAnswer(request, by);
	assertPending(request, input.defer ? 'defer' : 'answer');

	if (input.defer) {
		return save({
			...request,
			status: 'deferred',
			path: [...request.path, { sessionId: by.sessionId, ...(by.agent ? { agent: by.agent } : {}), at: Date.now(), note: 'defer：不决定' }],
		});
	}

	const answer = normalizeAnswer(request, input);
	return save({
		...request,
		status: 'answered',
		answer: { ...answer, textBy: by.kind === 'user' ? 'user' : by.kind === 'auto' ? 'auto' : 'agent' },
		answeredBy: { kind: by.kind, ...(by.kind === 'agent' ? { sessionId: by.sessionId } : {}), at: Date.now() },
	});
}

/**
 * 清除 = 留痕的「不回答」：状态落 `deferred`（所有「还在等」的读侧都不再返回它），
 * 另外记一条结构化的 `cleared`（谁 / 因为什么 / 什么时候）+ 一条 `path`。
 *
 * **只落盘**：不改任何任务状态、不唤醒任何会话（答案投递是 `answerDecisions` 的事，这里不碰）。
 * 资格（过期 / 任务终态 / 会话不在）由调用方用 `decision-clear.ts` 判好再进来；
 * 本函数只保证「这条现在还是 pending，且清完不会再被清一次」。
 */
export async function clearRequest(
	id: string,
	input: { cause: DecisionClearRecord['cause']; reason: string },
	by: { sessionId: string; kind: 'user' | 'agent' | 'script' },
): Promise<DecisionRequest> {
	const request = await getRequest(id);
	if (!request) throw fail('E_NOT_FOUND', `决策不存在：${id}`);
	assertPending(request, '清除');
	const at = Date.now();
	const reason = safeText(input.reason, DECISION_LIMITS.noteChars, '清除理由');
	return save({
		...request,
		status: 'deferred',
		cleared: { at, cause: input.cause, reason, by: { kind: by.kind, sessionId: by.sessionId } },
		path: [...request.path, { sessionId: by.sessionId, at, note: `清除（不回答）：${reason}` }],
	});
}

/** 原样上浮：不换 id、记 path、可加 note、可收窄选项（不可新增）。 */
export async function forwardRequest(
	id: string,
	input: { to?: DecisionTo; note?: string; optionIds?: string[] },
	by: { sessionId: string; kind: 'user' | 'agent'; agent?: string | null; parentSessionId?: string | null },
): Promise<DecisionRequest> {
	const request = await getRequest(id);
	if (!request) throw fail('E_NOT_FOUND', `决策不存在：${id}`);
	assertCanAnswer(request, by);
	assertPending(request, 'forward');

	const to: DecisionTo = input.to === 'user' ? 'user' : input.to === 'parent' || !input.to ? 'parent' : input.to;
	let toSessionId: string | null = null;
	if (to === 'parent') {
		toSessionId = by.parentSessionId ?? null;
		if (!toSessionId) throw fail('E_NO_PARENT', '这个会话没有派活者：用 to:"user" 上浮给用户');
	} else if (to !== 'user') {
		toSessionId = to.slice('session:'.length);
	}

	let options = request.options;
	if (Array.isArray(input.optionIds) && input.optionIds.length) {
		const wanted = new Set(input.optionIds.map(String));
		const kept = request.options.filter((option) => wanted.has(option.id));
		if (!kept.length) throw fail('E_OPTION', '收窄后的选项一个都不剩');
		// 只能减，不能加：不在原选项里的 id 直接忽略，不报错也不创造新选项。
		options = kept;
	}
	if (request.defaultOptionId && !options.some((option) => option.id === request.defaultOptionId)) {
		// 默认值被收窄掉了：宁可不猜，也不拿一个不存在的选项自动应答。
	}

	const note = input.note ? safeText(input.note, DECISION_LIMITS.noteChars, '转发说明') : '';
	return save({
		...request,
		to,
		toSessionId,
		options,
		path: [
			...request.path,
			{ sessionId: by.sessionId, ...(by.agent ? { agent: by.agent } : {}), at: Date.now(), ...(note ? { note } : {}) },
		],
	});
}

/**
 * 关掉一批还没人答的卡：主脑用 `hub_budget` 自己把额度加了，这张卡就不再需要答案。
 *
 * 标 `deferred` 而不是 `stale`：`stale` 的语义是「过期了但没人答，沉默不等于同意」，
 * 会继续挂在页面上等人处理；`deferred` 才是「这条不用答了」。两种状态都不会再触发恢复——
 * 决策流程只在任务仍是 `exhausted` 时才走 `resumeExhausted`（decisions-flow），
 * 所以调用方必须先 transition 成 `running` 再关卡，顺序反了就会二次加预算。
 */
export async function closeBatch(
	batchId: string,
	by: { sessionId: string; note?: string },
): Promise<DecisionRequest[]> {
	const requests = await batchRequests(batchId);
	const closed: DecisionRequest[] = [];
	for (const request of requests) {
		if (request.status !== 'pending') continue;
		closed.push(
			await save({
				...request,
				status: 'deferred',
				path: [
					...request.path,
					{ sessionId: by.sessionId, at: Date.now(), note: by.note ?? '已由主脑直接处理，不再需要答案' },
				],
			}),
		);
	}
	return closed;
}

/** 到点的请求：有默认值按默认答（textBy=auto），没有就标 stale —— 沉默不等于同意。 */
export async function expireDue(now = Date.now()): Promise<DecisionRequest[]> {
	const pending = await listRequests({ status: 'pending', limit: 200 });
	const changed: DecisionRequest[] = [];
	for (const request of pending) {
		if (!request.expiresAt || request.expiresAt > now) continue;
		if (request.defaultOptionId && request.options.some((option) => option.id === request.defaultOptionId)) {
			changed.push(
				await save({
					...request,
					status: 'answered',
					answer: { optionIds: [request.defaultOptionId], textBy: 'auto' },
					answeredBy: { kind: 'auto', at: now },
				}),
			);
		} else {
			changed.push(await save({ ...request, status: 'stale' }));
		}
	}
	return changed;
}

/** 这一批是不是都落定了（没有 pending 就算）。 */
export function batchSettled(requests: readonly DecisionRequest[]): boolean {
	return requests.length > 0 && requests.every((request) => request.status !== 'pending');
}

/** 交棒回来的正文：包在 <decision> 里，并说清「这是回答，不是新任务」。 */
export function renderDecisionResume(requests: readonly DecisionRequest[]): string {
	const lines = requests.map((request, index) => {
		const answer = request.answer;
		const picked = answer?.optionIds
			.map((id) => request.options.find((option) => option.id === id)?.label ?? id)
			.filter(Boolean);
		const status =
			request.status === 'answered'
				? [picked?.length ? picked.join('、') : '', answer?.text ? `补充：${answer.text}` : '']
						.filter(Boolean)
						.join('；')
				: request.status === 'deferred'
					? '对方选择暂不决定（defer）'
					: request.status === 'stale'
						? '过期且没有默认值（stale）：不要自己假设答案'
						: '已过期';
		const by = request.answeredBy?.kind === 'auto' ? '（按默认值自动回答）' : '';
		return `${index + 1}. ${request.question}\n   → ${status}${by}`;
	});
	return [
		'<decision>',
		'这是对你问题的回答，不是新任务。按回答继续原来的任务，不要扩大范围。',
		...lines,
		'</decision>',
	].join('\n');
}
