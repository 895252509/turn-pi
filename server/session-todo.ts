/**
 * 会话待办（session todo）：`todo` 工具的状态层。
 *
 * 和 `hub_plan` 无关：那是主脑给班次派活的检查清单（任务状态机 + 判断层，`server/hub/`），
 * 这里是会话自己的一份轻量待办——一个会话同时最多一个激活待办，只有模型能改。
 *
 * 落盘走 session JSONL 的 custom entry（`session-todo`，见 `chat/session-meta.ts`）：
 * 每次变更追加一条**完整快照**，读的时候取最后一条。这样待办天然会话内有效、
 * 重开自动恢复，不用新建 store。内存里再留一份按 sessionId 的缓存，
 * 避免每次工具调用都扫一遍会话文件。
 */

import { randomBytes } from 'node:crypto';
import { readSessionEntries } from './chat/session-meta.ts';

export type TodoItemStatus = 'pending' | 'done' | 'cancelled';
export type TodoStatus = 'active' | 'completed';

export interface TodoItem {
	id: string;
	title: string;
	body?: string;
	status: TodoItemStatus;
}

export interface Todo {
	v: 1;
	id: string;
	title: string;
	status: TodoStatus;
	items: TodoItem[];
	createdAt: number;
	updatedAt: number;
}

export const TODO_LIMITS = {
	maxTitleChars: 200,
	maxBodyChars: 4_000,
	/** 单次 update 最多改多少项：不是能力上限，是防手滑把整份待办刷爆。 */
	maxUpdatesPerCall: 200,
	/** 单次 create / insert 最多带多少项；总量不限（分几次插），限制只防一次性灌爆上下文。 */
	maxItemsPerCall: 100,
} as const;

const ITEM_STATUSES = new Set<TodoItemStatus>(['pending', 'done', 'cancelled']);

/** 读不懂的待办版本只报一次：/api/todo 每次请求都会 parse，不能每次都刷日志。 */
const warnedVersions = new Set<string>();

/* ------------------------------ 解析与校验 ------------------------------ */

function clipText(value: unknown, max: number): string {
	return String(value ?? '')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, max);
}

function clipMultiline(value: unknown, max: number): string | undefined {
	const text = String(value ?? '').trim();
	return text ? text.slice(0, max) : undefined;
}

/** 把任意来源（工具参数 / 会话文件）的数据收成合法 Todo；不合法返回 null。 */
export function parseTodo(raw: unknown): Todo | null {
	if (!raw || typeof raw !== 'object') return null;
	const candidate = raw as Record<string, unknown>;
	if (candidate.v !== 1) {
		// 版本号不认识 = 读不懂，不能静默当「没有待办」：日志里留一句，升级路径上能查到。
		const version = String(candidate.v);
		if (candidate.v != null && !warnedVersions.has(version)) {
			warnedVersions.add(version);
			process.stderr.write(`[session-todo] 读到不认识的待办版本 v=${version}，按无待办处理\n`);
		}
		return null;
	}
	const title = clipText(candidate.title, TODO_LIMITS.maxTitleChars);
	if (!title) return null;
	const items = Array.isArray(candidate.items)
		? candidate.items.flatMap((item) => {
				if (!item || typeof item !== 'object') return [];
				const record = item as Record<string, unknown>;
				const itemTitle = clipText(record.title, TODO_LIMITS.maxTitleChars);
				if (!itemTitle) return [];
				const status = ITEM_STATUSES.has(record.status as TodoItemStatus)
					? (record.status as TodoItemStatus)
					: 'pending';
				const body = clipMultiline(record.body, TODO_LIMITS.maxBodyChars);
				return [{ id: String(record.id ?? newItemId()), title: itemTitle, body, status }];
			})
		: [];
	return {
		v: 1,
		id: String(candidate.id ?? newTodoId()),
		title,
		status: candidate.status === 'completed' ? 'completed' : 'active',
		items,
		createdAt: Number(candidate.createdAt) || Date.now(),
		updatedAt: Number(candidate.updatedAt) || Date.now(),
	};
}

/** 从会话文件读回当前待办：最后一条 `session-todo` custom entry；没有 / 文件不在 = null。 */
export async function readSessionTodoFile(path: string): Promise<Todo | null> {
	let entries: any[];
	try {
		entries = await readSessionEntries(path);
	} catch (error) {
		// 文件不存在（会话已删 / 快照索引过期）：当作没有待办，不报错。
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
		throw error;
	}
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type === 'custom' && entry.customType === 'session-todo') return parseTodo(entry.data);
	}
	return null;
}

/* ------------------------------ 内存缓存 ------------------------------ */

const cache = new Map<string, Todo | null>();

/** 取当前待办：先查缓存；没有缓存就从会话文件灌一次（含「确实没有待办」的 null）。 */
export async function loadTodo(sessionId: string, sessionPath?: string): Promise<Todo | null> {
	if (cache.has(sessionId)) return cache.get(sessionId) ?? null;
	let todo: Todo | null = null;
	if (sessionPath) {
		try {
			todo = await readSessionTodoFile(sessionPath);
		} catch {
			todo = null;
		}
	}
	cache.set(sessionId, todo);
	return todo;
}

/** 待办变更后更新缓存（调用方负责先落盘）。 */
export function setTodoCache(sessionId: string, todo: Todo | null): void {
	cache.set(sessionId, todo);
}

/** 会话关闭 / 测试收尾时清缓存，防止跨进程生命周期泄漏。 */
export function clearTodoCache(sessionId?: string): void {
	if (sessionId === undefined) cache.clear();
	else cache.delete(sessionId);
}

/* ------------------------------ 动作 ------------------------------ */

function newTodoId(): string {
	return `todo-${randomBytes(3).toString('hex')}`;
}

function newItemId(existing?: Set<string>): string {
	let id = '';
	do {
		id = `it-${randomBytes(2).toString('hex')}`;
	} while (existing?.has(id));
	existing?.add(id);
	return id;
}

export interface TodoActionResult {
	/** 变更后的待办；`changed=false` 时是入参原样（可能是 null）。 */
	todo: Todo | null;
	changed: boolean;
	text: string;
}

const STATUS_MARK: Record<TodoItemStatus, string> = { pending: ' ', done: 'x', cancelled: '-' };

function renderItems(items: TodoItem[], startIndex = 1): string {
	return items
		.map((item, offset) => {
			const index = startIndex + offset;
			const lines = [`  ${index}. [${STATUS_MARK[item.status]}] ${item.id}  ${item.title}`];
			if (item.body) lines.push(`      ${item.body.replace(/\n/g, '\n      ')}`);
			return lines.join('\n');
		})
		.join('\n');
}

function counts(items: TodoItem[]): { done: number; cancelled: number; pending: number } {
	let done = 0;
	let cancelled = 0;
	let pending = 0;
	for (const item of items) {
		if (item.status === 'done') done += 1;
		else if (item.status === 'cancelled') cancelled += 1;
		else pending += 1;
	}
	return { done, cancelled, pending };
}

export function renderTodo(todo: Todo | null): string {
	if (!todo) return '本会话还没有待办。多步骤任务开工前用 todo action=create 建一个。';
	const { done, cancelled, pending } = counts(todo.items);
	const stateText = todo.status === 'completed' ? '已完成' : '进行中';
	const head = `待办「${todo.title}」 · ${stateText} · ${done}/${todo.items.length} 项完成` +
		(cancelled ? ` · ${cancelled} 项取消` : '') +
		(pending && todo.status === 'active' ? ` · ${pending} 项待办` : '');
	if (!todo.items.length) return `${head}\n（还没有待办项，用 todo action=insert 加）`;
	return `${head}\n${renderItems(todo.items)}`;
}

/**
 * read 的文案：已完成的清单还在会话文件里，但它**不是**进行中的待办。
 * 不说清楚的话，模型（尤其上下文压缩后）会把它当成没干完的活接着干。
 */
function describeCurrent(todo: Todo | null): string {
	if (!todo || todo.status !== 'completed') return renderTodo(todo);
	return `本会话没有进行中的待办：下面这份是已经关闭的历史清单。要接着干活就 action=create 开一份新的。\n\n${renderTodo(todo)}`;
}

/** 拒绝文案里带上当前待办，省得模型再 read 一次。 */
function reject(text: string, todo: Todo | null): TodoActionResult {
	return { todo, changed: false, text: `${text}\n\n${renderTodo(todo)}` };
}

function normalizeNewItems(raw: unknown, taken: Set<string>): TodoItem[] {
	if (!Array.isArray(raw) || raw.length === 0) return [];
	if (raw.length > TODO_LIMITS.maxItemsPerCall)
		throw new Error(`一次最多带 ${TODO_LIMITS.maxItemsPerCall} 项（总量不限，分几次插）`);
	return raw.flatMap((item) => {
		if (!item || typeof item !== 'object') return [];
		const record = item as Record<string, unknown>;
		const title = clipText(record.title, TODO_LIMITS.maxTitleChars);
		if (!title) return [];
		return [{ id: newItemId(taken), title, body: clipMultiline(record.body, TODO_LIMITS.maxBodyChars), status: 'pending' as const }];
	});
}

/**
 * 执行一次 todo 动作。参数不合法抛错（工具层会标红）；
 * 语义拒绝（如「已有激活待办」）不抛，走 text 让模型自己纠正。
 */
export function runTodoAction(params: any, current: Todo | null): TodoActionResult {
	const action = String(params?.action ?? '').trim();
	switch (action) {
		case 'create': {
			const title = clipText(params?.title, TODO_LIMITS.maxTitleChars);
			if (!title) throw new Error('create 需要 title');
			if (current && current.status === 'active')
				return reject(`本会话已有进行中的待办，不能同时激活两个。继续用它，或先 complete 再建新待办。`, current);
			const taken = new Set<string>();
			const todo: Todo = {
				v: 1,
				id: newTodoId(),
				title,
				status: 'active',
				items: normalizeNewItems(params?.items, taken),
				createdAt: Date.now(),
				updatedAt: Date.now(),
			};
			return { todo, changed: true, text: `已创建待办。${renderTodo(todo)}` };
		}
		case 'read':
			return { todo: current, changed: false, text: describeCurrent(current) };
		case 'insert': {
			if (!current) throw new Error('还没有待办：先 action=create');
			if (current.status === 'completed') return reject('待办已完成，不能再插入待办项；要开新的就 create。', current);
			const taken = new Set(current.items.map((item) => item.id));
			const incoming = normalizeNewItems(params?.items, taken);
			if (!incoming.length) throw new Error('insert 需要非空的 items（{title, body?}）');
			const indexRaw = Number(params?.index);
			// 注意 `== null`：模型传 `index: null` 是「没传」，不能让它被 Number(null)=0 夹到队首。
			const hasIndex = params?.index != null && Number.isFinite(indexRaw);
			const wanted = hasIndex ? Math.trunc(indexRaw) : current.items.length;
			const index = hasIndex ? Math.max(0, Math.min(current.items.length, wanted)) : current.items.length;
			const todo: Todo = {
				...current,
				items: [...current.items.slice(0, index), ...incoming, ...current.items.slice(index)],
				updatedAt: Date.now(),
			};
			// 夹过位置就得说一声：静默 clamp 会让调用方以为插到了中间那个位置。
			const clampNote =
				wanted === index
					? ''
					: `（index ${wanted} 超出 0–${current.items.length} 的范围，已${index === 0 ? '插到最前' : '追加到末尾'}）`;
			return { todo, changed: true, text: `已插入 ${incoming.length} 项${clampNote}。${renderTodo(todo)}` };
		}
		case 'update': {
			if (!current) throw new Error('还没有待办：先 action=create');
			if (current.status === 'completed') return reject('待办已完成，不能再改项；要开新的就 create。', current);
			const updates = Array.isArray(params?.updates) ? params.updates : [];
			if (!updates.length) throw new Error('update 需要 updates: [{id, status}]');
			if (updates.length > TODO_LIMITS.maxUpdatesPerCall)
				throw new Error(`一次最多改 ${TODO_LIMITS.maxUpdatesPerCall} 项`);
			const byId = new Map(current.items.map((item) => [item.id, item]));
			const missing: string[] = [];
			let applied = 0;
			const items = current.items.map((item) => {
				const hit = updates.find(
					(update) => update && typeof update === 'object' && String((update as any).id ?? '') === item.id,
				) as { status?: unknown } | undefined;
				if (!hit) return item;
				const status = String(hit.status ?? '');
				if (!ITEM_STATUSES.has(status as TodoItemStatus)) {
					missing.push(`${item.id}: 状态 "${status}" 不合法`);
					return item;
				}
				// 已经是这个状态：不算改动，也不白落一条快照。
				if (item.status === status) return item;
				applied += 1;
				return { ...item, status: status as TodoItemStatus };
			});
			for (const update of updates) {
				const id = String((update as any)?.id ?? '');
				if (id && !byId.has(id)) missing.push(`${id}: 找不到这个待办项`);
			}
			if (!applied) {
				// 区分「参数错了」（抛）和「都已是该状态」（正常返回，不改待办）。
				if (missing.length) throw new Error(`没有改动任何项。${missing.join('；')}`);
				return { todo: current, changed: false, text: `这些项已经是目标状态，没有改动。\n\n${renderTodo(current)}` };
			}
			const todo: Todo = { ...current, items, updatedAt: Date.now() };
			const notes = missing.length ? `\n未应用的改动：${missing.join('；')}` : '';
			return { todo, changed: true, text: `已更新 ${applied} 项。${notes}\n\n${renderTodo(todo)}` };
		}
		case 'complete': {
			if (!current) throw new Error('还没有待办：先 action=create');
			if (current.status === 'completed') return reject('待办已经是完成状态。', current);
			const todo: Todo = { ...current, status: 'completed', updatedAt: Date.now() };
			const { pending, cancelled } = counts(todo.items);
			const left =
				pending || cancelled
					? `还剩 ${pending} 项待办、${cancelled} 项取消——确认不用再收拾了。`
					: '所有项都已收尾。';
			return { todo, changed: true, text: `待办已标记完成。${left}\n\n${renderTodo(todo)}` };
		}
		default:
			throw new Error('action 只能是 create / read / insert / update / complete');
	}
}
