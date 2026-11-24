/**
 * 预算用尽（P3-2）：running → exhausted，并给用户一张决策卡。
 *
 * 为什么不是 `failed`：预算用尽是**待决策**，不是终点。任务还活着、会话还能续跑，
 * 只是模型不能再烧时间了；人可能愿意加时，也可能让它直接收尾。
 *
 * 三条约定：
 *   - 只对 `running` 生效（sweep 每跳都调，幂等）；
 *   - 决策卡只建一次：`waitingOn.ref` 记 batchId，pending 就不重建；
 *   - 建卡失败不吞任务：状态已经是 exhausted，下一跳 sweep 会补建（`ensureExhaustedDecision`）。
 */
import { deps } from './contracts.ts';
import { askBatch, batchRequests } from './decisions.ts';
import { emitTask } from './task-view.ts';
import { activeMsOf, patchTask, transition } from './task-store.ts';
import type { Task, TaskBudget } from './task-store.ts';
import { clip } from './util.ts';

/** 加时一次给多少：沿用任务默认预算（默认 30 分钟）。 */
export const BUDGET_EXTEND_MS = 30 * 60_000;
/** token 超支加预算一次给多少：一次给够，别让人为了同一单连点几次。 */
export const BUDGET_EXTEND_TOKENS = 200_000;
/** 收尾余量：够 worker 把 hub_report 跑完，但不够它再做别的。 */
export const WRAP_GRACE_MS = 2 * 60_000;
export const WRAP_GRACE_TOKENS = 20_000;

export const BUDGET_OPTIONS = [
	{ id: 'extend', label: '加时 30 分钟', hint: '按 active time 重新算；等答案期间不烧预算' },
	{ id: 'wrap', label: '立刻收尾', hint: '要求 worker 马上调用 hub_report，不再做别的' },
	{ id: 'abandon', label: '放弃这个任务', hint: '取消任务，不再续跑' },
] as const;

export type BudgetChoice = (typeof BUDGET_OPTIONS)[number]['id'];

/**
 * 这次超的是哪个维度。卡正文、选项、答案加什么，全部从这一个函数派生：
 * 以前正文判 token、选项却是静态常量，于是 token 超支的卡上也写「加时 30 分钟」，
 * 点了加时 `maxTokens` 没变，下一跳 sweep 又把它停回 exhausted（空操作）。
 *
 * `kind` 只给「主维度」（token 优先：token 超了加分钟治不好），
 * 两个都超时要都加，所以 `overTokens` / `overTime` 分开留。
 */
export interface BudgetOverrun {
	kind: 'tokens' | 'time';
	overTokens: boolean;
	overTime: boolean;
	tokens: number | null;
	maxTokens: number;
	activeMs: number;
	minutes: number;
	maxMs: number;
}

export function budgetOverrun(task: Task, now = Date.now()): BudgetOverrun {
	const tokens = task.usage.tokens ?? null;
	const maxTokens = task.budget.maxTokens;
	// 跟 isTaskOverBudget 同一判据：没设 token 预算（0）就是不管 tokens。
	const overTokens = maxTokens > 0 && tokens != null && tokens > maxTokens;
	const activeMs = activeMsOf(task, now);
	const overTime = activeMs > task.budget.maxMs;
	return {
		kind: overTokens ? 'tokens' : 'time',
		overTokens,
		overTime,
		tokens,
		maxTokens,
		activeMs,
		minutes: Math.max(0, Math.round(activeMs / 60_000)),
		maxMs: task.budget.maxMs,
	};
}

/** 给人看的 token 数：200000 → `200k tokens`。 */
function tokensLabel(tokens: number): string {
	return tokens >= 1_000 ? `${Math.round(tokens / 1_000)}k tokens` : `${tokens} tokens`;
}

/** 按这次超的维度给选项：id 不变（web 端和已存的决策都按 id 认），只换文案。 */
export function budgetOptions(over: BudgetOverrun): readonly { id: BudgetChoice; label: string; hint: string }[] {
	const extend: { id: BudgetChoice; label: string; hint: string } =
		over.kind === 'tokens'
			? {
				id: 'extend',
				label: `加预算 ${tokensLabel(BUDGET_EXTEND_TOKENS)}`,
				hint: `token 上限从 ${tokensLabel(over.maxTokens)} 提到 ${tokensLabel(over.tokens === null ? over.maxTokens + BUDGET_EXTEND_TOKENS : over.tokens + BUDGET_EXTEND_TOKENS)}；token 是会话累计值`,
			}
			: {
				id: 'extend',
				label: `加时 ${Math.round(BUDGET_EXTEND_MS / 60_000)} 分钟`,
				hint: '按 active time 重新算；等答案期间不烧预算',
			};
	const wrap: { id: BudgetChoice; label: string; hint: string } =
		over.kind === 'tokens'
			? { id: 'wrap', label: '立刻收尾', hint: `要求 worker 马上调用 hub_report，不再做别的（留 ${tokensLabel(WRAP_GRACE_TOKENS)} 余量跑完收尾）` }
			: { id: 'wrap', label: '立刻收尾', hint: `要求 worker 马上调用 hub_report，不再做别的（留 ${Math.round(WRAP_GRACE_MS / 60_000)} 分钟余量跑完收尾）` };
	const abandon: { id: BudgetChoice; label: string; hint: string } = { id: 'abandon', label: '放弃这个任务', hint: '取消任务，不再续跑' };
	return [extend, wrap, abandon];
}

/** 恢复时加了什么。`summary` 是投递话术里的一句话，别再无条件写「加时 30 分钟」。 */
export interface BudgetGrant {
	budget: TaskBudget;
	/** 这次给的可用 token（不是上限涨幅：超支多时上限会跳得比它多）。 */
	addedTokens: number;
	addedMs: number;
	summary: string;
}

/**
 * 按超支维度算加什么：
 *   - extend：token 超支加 `BUDGET_EXTEND_TOKENS`，时间超支加 `BUDGET_EXTEND_MS`，都超就都加；
 *   - wrap：只加够跑完 hub_report 的余量，语义仍是「只准收尾、不许再做别的」。
 * token 从**当前用量**往上给（用量已超上限时只 += 常量，加完还是超，下一跳 sweep 立刻又停）：
 * 365041 / 上限 200000 加 200k 才真的还有 200k 可烧，上限变成 565041。
 */
export function grantedBudget(task: Task, choice: 'extend' | 'wrap', now = Date.now()): BudgetGrant {
	const over = budgetOverrun(task, now);
	const extend = choice === 'extend';
	const budget = { ...task.budget };
	const grantTokens = extend ? BUDGET_EXTEND_TOKENS : WRAP_GRACE_TOKENS;
	const grantMs = extend ? BUDGET_EXTEND_MS : WRAP_GRACE_MS;
	let addedTokens = 0;
	let addedMs = 0;
	if (over.overTokens) {
		budget.maxTokens = Math.max(over.maxTokens, over.tokens ?? 0) + grantTokens;
		addedTokens = grantTokens;
	}
	if (over.overTime) {
		budget.maxMs = over.maxMs + grantMs;
		addedMs = grantMs;
	}
	const parts: string[] = [];
	if (addedTokens) parts.push(`${extend ? '加' : '留'} ${tokensLabel(addedTokens)}`);
	if (addedMs) parts.push(`${extend ? '加时' : '留'} ${Math.round(addedMs / 60_000)} 分钟`);
	return { budget, addedTokens, addedMs, summary: parts.join('、') };
}

/** 预算用尽：停任务、解锁会话、建决策卡。返回 null 表示状态不适用或已被别人推进。 */
export async function exhaustTask(task: Task, now = Date.now()): Promise<{ batchId: string; ids: string[] } | null> {
	if (task.status !== 'running') return null;
	const { registry } = deps();
	const chat = task.sessionId ? registry.find(task.sessionId) : undefined;
	// 先把这一轮停掉：预算已经用尽，继续跑就是超支。
	if (chat?.busy) await chat.abort().catch(() => undefined);
	const exhausted = await transition(
		task.id,
		'exhausted',
		{ error: 'budget', waitingOn: { kind: 'budget', owner: 'user', since: now } },
		now,
	).catch(() => undefined);
	if (!exhausted) return null;
	chat?.setHubLocked?.(false);
	return ensureExhaustedDecision(exhausted);
}

/**
 * 补建/确认决策卡。sweep 每跳都会调：`exhausted` 但卡没建成的任务能自愈，
 * 已经 pending 的不会重复建（否则用户会看到一堆一样的卡）。
 */
export async function ensureExhaustedDecision(task: Task): Promise<{ batchId: string; ids: string[] } | null> {
	if (task.status !== 'exhausted') return null;
	const ref = task.waitingOn?.kind === 'budget' ? task.waitingOn.ref : null;
	if (ref) {
		// ref 存的是 batchId（不是 request id）：整批还在就不重建，答完了交给决策流程恢复。
		const existing = await batchRequests(ref).catch(() => []);
		if (existing.length) return null;
	}
	// 两种超支要分清楚：时间到了和 token 到了，用户的下一步不一样。
	// 正文和选项都从 budgetOverrun 派生，别两处各判一次（判歪了就是一张骗人的卡）。
	const over = budgetOverrun(task);
	const what = over.kind === 'tokens'
		? `已用 ${over.tokens} tokens（上限 ${over.maxTokens}）`
		: `已跑 ${over.minutes} 分钟（上限 ${Math.round(over.maxMs / 60_000)} 分钟）`;
	const options = budgetOptions(over);
	const asked = await askBatch(
		{
			to: 'user',
			questions: [
				{
					question: clip(`任务「${task.title || task.goal || task.id}」预算用尽（${what}）。怎么处理？`, 300),
					details: 'active time 只算模型真正在跑的时长；等答案、等审批、停机都不计。token 是会话累计值，由 60 秒心跳对账。',
					options: options.map((option) => ({ ...option })),
				},
			],
		},
		{
			sessionId: task.sessionId ?? `task-${task.id}`,
			taskId: task.id,
			agent: task.agent,
			depth: task.depth,
			parentSessionId: task.parent.sessionId,
		},
	);
	const linked = await patchTask(task.id, {
		waitingOn: { kind: 'budget', ref: asked.batchId, owner: 'user', since: Date.now() },
	});
	emitTask(linked, 'exhausted');
	return { batchId: asked.batchId, ids: asked.requests.map((request) => request.id) };
}

/** 从已落定的决策里取用户选了什么；没选（自由作答）按「收尾」处理，最保守。 */
export function budgetChoice(optionIds: readonly string[] | undefined): BudgetChoice {
	const first = optionIds?.[0];
	return first === 'extend' || first === 'abandon' ? first : 'wrap';
}
