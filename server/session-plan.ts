/**
 * 会话计划（session plan）：`plan` 工具的状态层。
 *
 * 和 `hub_plan` 无关：那是主脑给班次派活的检查清单（任务状态机 + 判断层，`server/hub/`），
 * 这里是会话自己的一份轻量计划——一个会话同时最多一个激活计划，只有模型能改。
 *
 * 落盘走 session JSONL 的 custom entry（`session-plan`，见 `chat/session-meta.ts`）：
 * 每次变更追加一条**完整快照**，读的时候取最后一条。这样计划天然会话内有效、
 * 重开自动恢复，不用新建 store。内存里再留一份按 sessionId 的缓存，
 * 避免每次工具调用都扫一遍会话文件。
 */

import { randomBytes } from 'node:crypto';
import { readSessionEntries } from './chat/session-meta.ts';

export type PlanItemStatus = 'pending' | 'done' | 'cancelled';
export type PlanStatus = 'active' | 'completed';

export interface PlanItem {
	id: string;
	title: string;
	body?: string;
	status: PlanItemStatus;
}

export interface Plan {
	v: 1;
	id: string;
	title: string;
	status: PlanStatus;
	items: PlanItem[];
	createdAt: number;
	updatedAt: number;
}

export const PLAN_LIMITS = {
	maxTitleChars: 200,
	maxBodyChars: 4_000,
	/** 单次 update 最多改多少项：不是能力上限，是防手滑把整份计划刷爆。 */
	maxUpdatesPerCall: 200,
	/** 单次 create / insert 最多带多少项；总量不限（分几次插），限制只防一次性灌爆上下文。 */
	maxItemsPerCall: 100,
} as const;

const ITEM_STATUSES = new Set<PlanItemStatus>(['pending', 'done', 'cancelled']);

/** 读不懂的计划版本只报一次：/api/plan 每次请求都会 parse，不能每次都刷日志。 */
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

/** 把任意来源（工具参数 / 会话文件）的数据收成合法 Plan；不合法返回 null。 */
export function parsePlan(raw: unknown): Plan | null {
	if (!raw || typeof raw !== 'object') return null;
	const candidate = raw as Record<string, unknown>;
	if (candidate.v !== 1) {
		// 版本号不认识 = 读不懂，不能静默当「没有计划」：日志里留一句，升级路径上能查到。
		const version = String(candidate.v);
		if (candidate.v != null && !warnedVersions.has(version)) {
			warnedVersions.add(version);
			process.stderr.write(`[session-plan] 读到不认识的计划版本 v=${version}，按无计划处理\n`);
		}
		return null;
	}
	const title = clipText(candidate.title, PLAN_LIMITS.maxTitleChars);
	if (!title) return null;
	const items = Array.isArray(candidate.items)
		? candidate.items.flatMap((item) => {
				if (!item || typeof item !== 'object') return [];
				const record = item as Record<string, unknown>;
				const itemTitle = clipText(record.title, PLAN_LIMITS.maxTitleChars);
				if (!itemTitle) return [];
				const status = ITEM_STATUSES.has(record.status as PlanItemStatus)
					? (record.status as PlanItemStatus)
					: 'pending';
				const body = clipMultiline(record.body, PLAN_LIMITS.maxBodyChars);
				return [{ id: String(record.id ?? newItemId()), title: itemTitle, body, status }];
			})
		: [];
	return {
		v: 1,
		id: String(candidate.id ?? newPlanId()),
		title,
		status: candidate.status === 'completed' ? 'completed' : 'active',
		items,
		createdAt: Number(candidate.createdAt) || Date.now(),
		updatedAt: Number(candidate.updatedAt) || Date.now(),
	};
}

/** 从会话文件读回当前计划：最后一条 `session-plan` custom entry；没有 / 文件不在 = null。 */
export async function readSessionPlanFile(path: string): Promise<Plan | null> {
	let entries: any[];
	try {
		entries = await readSessionEntries(path);
	} catch (error) {
		// 文件不存在（会话已删 / 快照索引过期）：当作没有计划，不报错。
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
		throw error;
	}
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type === 'custom' && entry.customType === 'session-plan') return parsePlan(entry.data);
	}
	return null;
}

/* ------------------------------ 内存缓存 ------------------------------ */

const cache = new Map<string, Plan | null>();

/** 取当前计划：先查缓存；没有缓存就从会话文件灌一次（含「确实没有计划」的 null）。 */
export async function loadPlan(sessionId: string, sessionPath?: string): Promise<Plan | null> {
	if (cache.has(sessionId)) return cache.get(sessionId) ?? null;
	let plan: Plan | null = null;
	if (sessionPath) {
		try {
			plan = await readSessionPlanFile(sessionPath);
		} catch {
			plan = null;
		}
	}
	cache.set(sessionId, plan);
	return plan;
}

/** 计划变更后更新缓存（调用方负责先落盘）。 */
export function setPlanCache(sessionId: string, plan: Plan | null): void {
	cache.set(sessionId, plan);
}

/** 会话关闭 / 测试收尾时清缓存，防止跨进程生命周期泄漏。 */
export function clearPlanCache(sessionId?: string): void {
	if (sessionId === undefined) cache.clear();
	else cache.delete(sessionId);
}

/* ------------------------------ 动作 ------------------------------ */

function newPlanId(): string {
	return `plan-${randomBytes(3).toString('hex')}`;
}

function newItemId(existing?: Set<string>): string {
	let id = '';
	do {
		id = `it-${randomBytes(2).toString('hex')}`;
	} while (existing?.has(id));
	existing?.add(id);
	return id;
}

export interface PlanActionResult {
	/** 变更后的计划；`changed=false` 时是入参原样（可能是 null）。 */
	plan: Plan | null;
	changed: boolean;
	text: string;
}

const STATUS_MARK: Record<PlanItemStatus, string> = { pending: ' ', done: 'x', cancelled: '-' };

function renderItems(items: PlanItem[], startIndex = 1): string {
	return items
		.map((item, offset) => {
			const index = startIndex + offset;
			const lines = [`  ${index}. [${STATUS_MARK[item.status]}] ${item.id}  ${item.title}`];
			if (item.body) lines.push(`      ${item.body.replace(/\n/g, '\n      ')}`);
			return lines.join('\n');
		})
		.join('\n');
}

function counts(items: PlanItem[]): { done: number; cancelled: number; pending: number } {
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

export function renderPlan(plan: Plan | null): string {
	if (!plan) return '本会话还没有计划。多步骤任务开工前用 plan action=create 建一个。';
	const { done, cancelled, pending } = counts(plan.items);
	const stateText = plan.status === 'completed' ? '已完成' : '进行中';
	const head = `计划「${plan.title}」 · ${stateText} · ${done}/${plan.items.length} 项完成` +
		(cancelled ? ` · ${cancelled} 项取消` : '') +
		(pending && plan.status === 'active' ? ` · ${pending} 项待办` : '');
	if (!plan.items.length) return `${head}\n（还没有计划项，用 plan action=insert 加）`;
	return `${head}\n${renderItems(plan.items)}`;
}

/** 拒绝文案里带上当前计划，省得模型再 read 一次。 */
function reject(text: string, plan: Plan | null): PlanActionResult {
	return { plan, changed: false, text: `${text}\n\n${renderPlan(plan)}` };
}

function normalizeNewItems(raw: unknown, taken: Set<string>): PlanItem[] {
	if (!Array.isArray(raw) || raw.length === 0) return [];
	if (raw.length > PLAN_LIMITS.maxItemsPerCall)
		throw new Error(`一次最多带 ${PLAN_LIMITS.maxItemsPerCall} 项（总量不限，分几次插）`);
	return raw.flatMap((item) => {
		if (!item || typeof item !== 'object') return [];
		const record = item as Record<string, unknown>;
		const title = clipText(record.title, PLAN_LIMITS.maxTitleChars);
		if (!title) return [];
		return [{ id: newItemId(taken), title, body: clipMultiline(record.body, PLAN_LIMITS.maxBodyChars), status: 'pending' as const }];
	});
}

/**
 * 执行一次 plan 动作。参数不合法抛错（工具层会标红）；
 * 语义拒绝（如「已有激活计划」）不抛，走 text 让模型自己纠正。
 */
export function runPlanAction(params: any, current: Plan | null): PlanActionResult {
	const action = String(params?.action ?? '').trim();
	switch (action) {
		case 'create': {
			const title = clipText(params?.title, PLAN_LIMITS.maxTitleChars);
			if (!title) throw new Error('create 需要 title');
			if (current && current.status === 'active')
				return reject(`本会话已有进行中的计划，不能同时激活两个。继续用它，或先 complete 再建新计划。`, current);
			const taken = new Set<string>();
			const plan: Plan = {
				v: 1,
				id: newPlanId(),
				title,
				status: 'active',
				items: normalizeNewItems(params?.items, taken),
				createdAt: Date.now(),
				updatedAt: Date.now(),
			};
			return { plan, changed: true, text: `已创建计划。${renderPlan(plan)}` };
		}
		case 'read':
			return { plan: current, changed: false, text: renderPlan(current) };
		case 'insert': {
			if (!current) throw new Error('还没有计划：先 action=create');
			if (current.status === 'completed') return reject('计划已完成，不能再插入计划项；要开新的就 create。', current);
			const taken = new Set(current.items.map((item) => item.id));
			const incoming = normalizeNewItems(params?.items, taken);
			if (!incoming.length) throw new Error('insert 需要非空的 items（{title, body?}）');
			const indexRaw = Number(params?.index);
			// 注意 `== null`：模型传 `index: null` 是「没传」，不能让它被 Number(null)=0 夹到队首。
			const index =
				params?.index == null || !Number.isFinite(indexRaw)
					? current.items.length
					: Math.max(0, Math.min(current.items.length, Math.trunc(indexRaw)));
			const plan: Plan = {
				...current,
				items: [...current.items.slice(0, index), ...incoming, ...current.items.slice(index)],
				updatedAt: Date.now(),
			};
			return { plan, changed: true, text: `已插入 ${incoming.length} 项。${renderPlan(plan)}` };
		}
		case 'update': {
			if (!current) throw new Error('还没有计划：先 action=create');
			if (current.status === 'completed') return reject('计划已完成，不能再改项；要开新的就 create。', current);
			const updates = Array.isArray(params?.updates) ? params.updates : [];
			if (!updates.length) throw new Error('update 需要 updates: [{id, status}]');
			if (updates.length > PLAN_LIMITS.maxUpdatesPerCall)
				throw new Error(`一次最多改 ${PLAN_LIMITS.maxUpdatesPerCall} 项`);
			const byId = new Map(current.items.map((item) => [item.id, item]));
			const missing: string[] = [];
			let applied = 0;
			const items = current.items.map((item) => {
				const hit = updates.find(
					(update) => update && typeof update === 'object' && String((update as any).id ?? '') === item.id,
				) as { status?: unknown } | undefined;
				if (!hit) return item;
				const status = String(hit.status ?? '');
				if (!ITEM_STATUSES.has(status as PlanItemStatus)) {
					missing.push(`${item.id}: 状态 "${status}" 不合法`);
					return item;
				}
				// 已经是这个状态：不算改动，也不白落一条快照。
				if (item.status === status) return item;
				applied += 1;
				return { ...item, status: status as PlanItemStatus };
			});
			for (const update of updates) {
				const id = String((update as any)?.id ?? '');
				if (id && !byId.has(id)) missing.push(`${id}: 找不到这个计划项`);
			}
			if (!applied) {
				// 区分「参数错了」（抛）和「都已是该状态」（正常返回，不改计划）。
				if (missing.length) throw new Error(`没有改动任何项。${missing.join('；')}`);
				return { plan: current, changed: false, text: `这些项已经是目标状态，没有改动。\n\n${renderPlan(current)}` };
			}
			const plan: Plan = { ...current, items, updatedAt: Date.now() };
			const notes = missing.length ? `\n未应用的改动：${missing.join('；')}` : '';
			return { plan, changed: true, text: `已更新 ${applied} 项。${notes}\n\n${renderPlan(plan)}` };
		}
		case 'complete': {
			if (!current) throw new Error('还没有计划：先 action=create');
			if (current.status === 'completed') return reject('计划已经是完成状态。', current);
			const plan: Plan = { ...current, status: 'completed', updatedAt: Date.now() };
			const { pending, cancelled } = counts(plan.items);
			const left =
				pending || cancelled
					? `还剩 ${pending} 项待办、${cancelled} 项取消——确认不用再收拾了。`
					: '所有项都已收尾。';
			return { plan, changed: true, text: `计划已标记完成。${left}\n\n${renderPlan(plan)}` };
		}
		default:
			throw new Error('action 只能是 create / read / insert / update / complete');
	}
}
