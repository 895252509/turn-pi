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
import type { HubChat } from './contracts.ts';
import { askBatch, batchRequests, closeBatch } from './decisions.ts';
import { appendInbox } from './inbox.ts';
import { emitTask } from './task-view.ts';
import { activeMsOf, attachSessionHooks, getTask, patchTask, transition } from './task-store.ts';
import type { Task, TaskBudget, TaskStatus } from './task-store.ts';
import { clip, hubError } from './util.ts';

/**
 * 预算是否硬停（`1` / `true`）。**默认关**：预算只记账，不停任务。
 *
 * 每次都现读 env，不在模块加载时冻成常量：测试靠 set/unset 切换两条路径，
 * 现网重启不必为了改这个开关再改代码。
 */
export function budgetEnforceEnabled(): boolean {
	const flag = String(process.env.PI_HUB_BUDGET_ENFORCE ?? '').trim().toLowerCase();
	return flag === '1' || flag === 'true';
}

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

/* --------------------- 主脑协商额度（hub_budget，P3-6） --------------------- */

/**
 * 为什么要这个工具：决策卡是问**用户**的，一张卡要等一个人点；主脑明明知道「这单还要跑
 * 20 分钟把测试跑完」，却只能停下来等人。`hub_budget` 让主脑自己给额度，同时负责三件
 * 收尾的事：把任务从 `exhausted` 拉回 `running`、关掉那张已经没人会答的卡、
 * 把「加了多少 / 原上限 / 已用 / 原因」写进自己的收件箱。
 *
 * 额度公式统一走 `max(当前上限, 已用) + 加量`：用量已经超上限时只 += 常量等于空操作，
 * 下一跳 sweep 立刻又把它停回 exhausted。纯算法复用 `grantedBudget`（wrap 收尾余量）。
 */
export interface BudgetInput {
	task: string;
	addTokens?: number;
	addMs?: number;
	setTokens?: number;
	setMs?: number;
	wrap?: boolean;
	message?: string;
	reason?: string;
}

export interface BudgetOutcome {
	taskId: string;
	status: TaskStatus;
	budget: { maxTokens: number; maxMs: number };
	usage: { tokens: number | null; activeMs: number };
	note: string;
}

/** 班次会话：不在内存就打开（照 accept.ts / decisions-flow 的写法，投递失败不吞额度）。 */
async function openTaskChat(task: Task): Promise<HubChat | undefined> {
	const { registry, wire } = deps();
	if (!task.sessionId) return undefined;
	let chat = registry.find(task.sessionId);
	if (!chat) {
		try {
			chat = await registry.open({
				clientId: `hub:budget:${task.id}`,
				agentId: task.agent,
				domain: 'general',
				sessionId: task.sessionId,
			});
			wire(chat);
		} catch (error) {
			process.stderr.write(
				`[hub] 加额度时打不开班次会话 ${task.sessionId}：${error instanceof Error ? error.message : String(error)}\n`,
			);
			return undefined;
		}
		// 重开的班次会话也要记账：加额度后的那一轮不能变成「在跑但没人记账」。
		attachSessionHooks(task, chat);
	}
	return chat;
}

function minutes(ms: number): number {
	return Math.round(ms / 60_000);
}

/**
 * 主脑直接调额度。只有派活者能调，只对 `running` / `exhausted` 生效。
 *
 * 顺序是有意义的：**先** `transition` 回 running，**再**关决策卡。反过来的话，
 * 恰好答在「关卡」和「transition」之间的那一次仍会走 `resumeExhausted`，等于加两笔。
 */
export async function budgetTask(
	input: BudgetInput,
	caller: { sessionId: string },
	now = Date.now(),
): Promise<BudgetOutcome> {
	const taskId = String(input.task ?? '').trim();
	const task = await getTask(taskId);
	if (!task) throw hubError('E_NOT_FOUND', `任务不存在：${taskId}`);
	// 预算是主脑的钱：别人的任务、执行岗位自己，都不能动。
	if (task.parent.sessionId !== caller.sessionId) {
		throw hubError('E_FORBIDDEN', '只有派活者能给这个任务加额度');
	}
	if (task.status !== 'running' && task.status !== 'exhausted') {
		throw hubError('E_STATE', `任务在 ${task.status}，只有 running / exhausted 能调预算`);
	}

	const tokens = task.usage.tokens ?? null;
	const activeMs = activeMsOf(task, now);
	const before: TaskBudget = { ...task.budget };
	const notes: string[] = [];
	let budget: TaskBudget = { ...task.budget };

	// wrap：只给「够跑完 hub_report」的余量，语义仍是「只准收尾、不许再做别的」。
	if (input.wrap) {
		const grant = grantedBudget(task, 'wrap');
		budget = grant.budget;
		notes.push(grant.summary ? `只留收尾余量（${grant.summary}）` : '只留收尾余量');
	}
	const addTokens = Math.max(0, Math.floor(Number(input.addTokens) || 0));
	const addMs = Math.max(0, Math.floor(Number(input.addMs) || 0));
	if (addTokens) {
		budget.maxTokens = Math.max(budget.maxTokens, tokens ?? 0) + addTokens;
		notes.push(`+${addTokens} tokens`);
	}
	if (addMs) {
		budget.maxMs = Math.max(budget.maxMs, activeMs) + addMs;
		notes.push(`+${minutes(addMs)} 分钟`);
	}
	const setTokens = Math.floor(Number(input.setTokens));
	if (Number.isFinite(setTokens) && setTokens > 0) {
		budget.maxTokens = Math.max(setTokens, tokens ?? 0);
		notes.push(
			tokens != null && setTokens < tokens
				? `token 上限设为 ${budget.maxTokens}（${setTokens} 低于已用 ${tokens}，自动抬到已用量）`
				: `token 上限设为 ${budget.maxTokens}`,
		);
	}
	const setMs = Math.floor(Number(input.setMs));
	if (Number.isFinite(setMs) && setMs > 0) {
		budget.maxMs = Math.max(setMs, activeMs);
		notes.push(
			setMs < activeMs
				? `时间上限设为 ${minutes(budget.maxMs)} 分钟（${minutes(setMs)} 低于已跑，自动抬到已跑量）`
				: `时间上限设为 ${minutes(budget.maxMs)} 分钟`,
		);
	}

	const changed = budget.maxTokens !== before.maxTokens || budget.maxMs !== before.maxMs;
	let current = task;
	if (task.status === 'exhausted') {
		// 这一手就是并发闸门：running 没有自环边，别人（决策流程 / 另一个 hub_budget）抢先了
		// 就在这里抛 E_TRANSITION，绝不会第二次加额度。
		current = await transition(task.id, 'running', {
			error: null,
			waitingOn: null,
			...(changed ? { budget } : {}),
		});
		// 卡在 transition 之后关（见函数注释），标 deferred：它不需要答案了，也不 resume。
		if (task.waitingOn?.kind === 'budget' && task.waitingOn.ref) {
			await closeBatch(task.waitingOn.ref, {
				sessionId: caller.sessionId,
				note: '主脑已用 hub_budget 直接加额度，这张卡不再需要答案',
			}).catch(() => []);
		}
	} else if (changed) {
		current = await patchTask(task.id, { budget });
	}

	const summary = notes.join('、') || '未改额度';
	const reason = clip(String(input.reason ?? '').trim(), 200);
	if (changed || task.status === 'exhausted') {
		emitTask(current, 'budget');
	}
	// 自己的账自己记：主脑不该靠 hub_status 反推「我加了多少、原来是多少」。
	await appendInbox(task.parent.sessionId, {
		v: 2,
		id: `msg-budget-${task.id}-${now}`,
		kind: 'system',
		seq: 0,
		at: now,
		taskId: task.id,
		agent: task.agent,
		text: clip(
			`任务 ${task.id} 预算已调：${summary}。` +
				`token 上限 ${before.maxTokens || '不限'} → ${current.budget.maxTokens || '不限'}（已用 ${tokens ?? '未知'}），` +
				`时间上限 ${minutes(before.maxMs)} → ${minutes(current.budget.maxMs)} 分钟（已跑 ${minutes(activeMs)}）。` +
				`状态：${task.status} → ${current.status}。${reason ? `原因：${reason}` : ''}`,
			800,
		),
	}).catch(() => undefined);

	// 顺带把话带给 worker：加额度通常都配一句「接着干什么」。
	// 这条路径不走 sendToTask，所以不会被 isTaskOverBudget 拦住（刚加完额度就该能发）。
	const message = String(input.message ?? '').trim();
	if (message) {
		const chat = await openTaskChat(current);
		if (!chat) {
			await appendInbox(task.parent.sessionId, {
				v: 2,
				id: `msg-budget-undelivered-${task.id}-${now}`,
				kind: 'system',
				seq: 0,
				at: now,
				taskId: task.id,
				agent: task.agent,
				text: clip(`额度已加，但班次会话打不开，话没带到：${message}`, 800),
			}).catch(() => undefined);
		} else if (chat.deliver) {
			await chat.deliver(message).catch((error) => {
				process.stderr.write(`[hub] 加额度附言投递失败：${error instanceof Error ? error.message : String(error)}\n`);
			});
		} else {
			await chat.prompt(message, chat.busy ? 'steer' : 'prompt').catch(() => undefined);
		}
	}

	return {
		taskId: task.id,
		status: current.status,
		budget: { maxTokens: current.budget.maxTokens, maxMs: current.budget.maxMs },
		usage: { tokens, activeMs },
		note: summary,
	};
}
