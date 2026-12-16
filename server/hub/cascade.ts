/**
 * 取消级联（P2d2）：主脑取消一个任务时，**它派生出来的活不能变成孤儿在后台继续烧钱**。
 *
 * 三段，全是**一次性同步逻辑**（不建轮询、不留后台任务）：
 *  1. 收集：从被取消的任务 `T` 出发，找「`parentPlanId != null` 且 `createdBy.taskId === T.id`」的计划，
 *     再沿这些计划下的任务递归（visited 防环、深度上限、workspace 隔离）；
 *  2. 取消：只动还在推进的活（queued / running / waiting / blocked / exhausted / paused）；
 *     `reported` **一律不动**——活已经干完，取消等于把成果扔掉，只记一条 warn；
 *  3. 通知：计划 note（**不改 status**）+ 父会话一条收件箱汇总（按消息 id 去重）。
 *
 * 判断不在这里：**子计划不自动 close**。关闭是人的判断（P1.5），系统只在收件箱里提醒一句
 * 「子计划未自动关闭，请判断是否 close」——替人下结论等于把「这件事算不算完」写进事实层。
 *
 * 开关：`PI_HUB_CANCEL_CASCADE=0` 关掉（默认开），关掉时只取消根任务，行为回到 P2d2 之前。
 */
import { appendInbox } from './inbox.ts';
import { defaultMaxDepth, getPlan, isPlanClosed, listPlans, updatePlan } from './plan-store.ts';
import type { HubPlan } from './plan-store.ts';
import { listTasks, transition } from './task-store.ts';
import { CANCELLED_DID, appendUnreportedMemoryEntry } from './memory.ts';
import { inClosing, isTerminal, owes } from './task-store.ts';
import type { Task, TaskStatus } from './task-store.ts';
import { clip } from './util.ts';

/** 级联取消也给卡自己的经验账本补一条占位条目；失败只写 stderr，不阻断级联。 */
async function recordUnreportedEntry(task: Task, did: string): Promise<void> {
	try {
		await appendUnreportedMemoryEntry(task, did);
	} catch (error) {
		process.stderr.write(
			`[hub] 任务 ${task.id} 的取消条目没写进 ${task.agent} 的 journal：${error instanceof Error ? error.message : String(error)}\n`,
		);
	}
}

/**
 * 能级联取消吗：还没落地，且不在「取消会打架」的三件事上——
 * 等验收（`reported`，成果在手）、收尾流水线中（`closing` 标记）、被重启打断等续跑（`resume`）。
 * 与旧 `CANCELLABLE`（queued/running/waiting/blocked/exhausted/paused）同一口径。
 */
function cancellable(task: Task): boolean {
	if (isTerminal(task)) return false;
	if (inClosing(task)) return false;
	return !owes(task, 'accept', 'resume');
}

/** 级联要碰的会话 / 定时器；由 `spawn.ts` 注入（这个模块不依赖会话注册表）。 */
export interface CascadeHooks {
	/**
	 * 收拾会话：`abort=true` 时先停掉正在跑的这一轮（**这是取消，不是暂停**，abort 是对的），
	 * 然后解锁空闲回收。会话找不到就什么都不做。
	 */
	stopSession(sessionId: string, abort: boolean): Promise<void>;
}

/** 级联统计：给 `cancelTask` 的返回值与 `hub_cancel` 的回执文案用。 */
export interface CascadeResult {
	/** 真的被级联取消的计划 id（至少有一个任务被取消）。 */
	plans: string[];
	/** 被级联取消的任务数（不含根任务本身）。 */
	tasks: number;
	/** 看了但没动的任务数：reported / 终态 / 跨 workspace / 深度超限 / 迁移被拒。 */
	skipped: number;
}

/** 开关每次现读（测试要能改）；只有显式 `0` 才关，写错值不悄悄关掉级联。 */
export function cancelCascadeEnabled(): boolean {
	return process.env.PI_HUB_CANCEL_CASCADE !== '0';
}

function warn(message: string): void {
	process.stderr.write(`[hub] ${message}\n`);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 从 `root` 出发级联取消失控的派生任务。**不抛**：级联是收拾残局，
 * 它失败不能让「根任务已被取消」这个事实回滚；失败只写 stderr。
 */
export async function cascadeCancel(root: Task, reason: string, hooks: CascadeHooks): Promise<CascadeResult> {
	const result: CascadeResult = { plans: [], tasks: 0, skipped: 0 };
	if (!cancelCascadeEnabled()) return result;
	if (!root.id) return result;

	const workspace = root.workspaceId ?? null;
	const maxDepth = defaultMaxDepth();
	const allTasks = await listTasks({ limit: 1000 });
	// planId → 这个计划名下的任务（一次读盘，递归里不再各查一遍）。
	const tasksOfPlan = new Map<string, Task[]>();
	for (const task of allTasks) {
		if (!task.planId) continue;
		const bucket = tasksOfPlan.get(task.planId) ?? [];
		bucket.push(task);
		tasksOfPlan.set(task.planId, bucket);
	}
	const plans = await listPlans({ limit: 1000 });
	const planById = new Map(plans.map((plan) => [plan.id, plan] as const));
	const sameWorkspace = (task: Task) => (task.workspaceId ?? null) === workspace;
	/**
	 * 计划本身没有 `workspaceId`：看它下面的任务。**一个任务都没有时放行**——
	 * 它烧不了钱，放进来只是为了让它的子计划（可能挂在别的任务上）也能被找到。
	 */
	const planInWorkspace = (plan: HubPlan) => {
		const own = tasksOfPlan.get(plan.id) ?? [];
		return !own.length || own.some(sameWorkspace);
	};

	// ---- 1. 收集 ----
	const found: HubPlan[] = [];
	const visited = new Set<string>();
	/** 父计划 id → 因深度上限没处理的子计划（note 里要写清「级联停在哪里」）。 */
	const depthStopped = new Map<string, string[]>();
	const queue: Array<{ planId: string; depth: number; parentPlanId: string | null }> = [];
	for (const plan of plans) {
		if (!plan.parentPlanId) continue;
		if (plan.createdBy?.taskId !== root.id) continue;
		queue.push({ planId: plan.id, depth: 1, parentPlanId: plan.parentPlanId });
	}
	while (queue.length) {
		const item = queue.shift()!;
		// 环保护：A 的子计划 → B，B 的子计划 → A 时走回已访问的计划就停（不抛、不死循环）。
		if (visited.has(item.planId)) continue;
		visited.add(item.planId);
		const plan = planById.get(item.planId);
		if (!plan) continue;
		if (item.depth > maxDepth) {
			// 超限不抛：记账 + 让父计划的 note 说清停在哪，剩下的交给主脑判断。
			result.skipped += (tasksOfPlan.get(plan.id) ?? []).length;
			if (item.parentPlanId) {
				const stopped = depthStopped.get(item.parentPlanId) ?? [];
				stopped.push(plan.id);
				depthStopped.set(item.parentPlanId, stopped);
			}
			continue;
		}
		if (!planInWorkspace(plan)) {
			result.skipped += (tasksOfPlan.get(plan.id) ?? []).length;
			continue;
		}
		found.push(plan);
		// 递归：这张计划下的任务如果又派生了计划，也算这次级联的（按 workspace 隔离）。
		for (const task of tasksOfPlan.get(plan.id) ?? []) {
			for (const child of plans) {
				if (!child.parentPlanId || child.createdBy?.taskId !== task.id) continue;
				queue.push({ planId: child.id, depth: item.depth + 1, parentPlanId: plan.id });
			}
		}
	}

	// ---- 2. 取消 ----
	/** 计划 id → 已取消任务按状态的计数（收件箱正文要按状态分类）。 */
	const cancelledCounts = new Map<string, Map<TaskStatus, number>>();
	/** 计划 id → 已取消任务 id（note 里点名，便于回查）。 */
	const cancelledIds = new Map<string, string[]>();
	for (const plan of found) {
		const counts = new Map<TaskStatus, number>();
		const ids: string[] = [];
		for (const task of tasksOfPlan.get(plan.id) ?? []) {
			if (task.planId !== plan.id) continue;
			if (!sameWorkspace(task)) {
				result.skipped += 1;
				continue;
			}
			if (!cancellable(task)) {
				if (owes(task, 'accept')) {
					// 活已经干完了：取消等于把成果扔掉。不动，只提醒——验收时人来决定。
					warn(`任务 ${task.id} 已交卷待验收（reported）：级联不取消（上游任务 ${root.id} 已取消），请验收时判断；计划 ${plan.id} 不会自动关闭`);
				}
				result.skipped += 1;
				continue;
			}
			try {
				if (task.sessionId) {
					// running 先把这一轮停掉；其它状态只解锁（没在跑的会话 abort 是空动作）。
					await hooks
						.stopSession(task.sessionId, task.status === 'running')
						.catch(() => undefined);
				}
				const cancelledTask = await transition(task.id, 'cancelled', { error: null }, Date.now(), {
					by: 'system',
					ref: `cascade:${root.id}`,
					reason: `上游任务 ${root.id} 已取消（${reason}）`,
				});
				// 级联也是取消收尾：卡自己的 journal 先补一条。不抛、不阻断级联。
				await recordUnreportedEntry(cancelledTask, CANCELLED_DID);
			} catch (error) {
				// 某个状态没有到 cancelled 的边 / 盘上被别处改过：记 warn 继续，别让整次级联失败。
				warn(`级联取消 ${task.id} 失败（${task.status}）：${errorText(error)}`);
				result.skipped += 1;
				continue;
			}
			result.tasks += 1;
			counts.set(task.status, (counts.get(task.status) ?? 0) + 1);
			ids.push(task.id);
		}
		if (ids.length) {
			cancelledCounts.set(plan.id, counts);
			cancelledIds.set(plan.id, ids);
		}
	}

	// ---- 3. 子计划：只写 note + 收件箱，不改 status、不 close ----
	const now = Date.now();
	for (const plan of found) {
		const counts = cancelledCounts.get(plan.id);
		const total = counts ? [...counts.values()].reduce((sum, value) => sum + value, 0) : 0;
		const stopped = depthStopped.get(plan.id) ?? [];
		if (!total && !stopped.length) continue;
		if (total) result.plans.push(plan.id);
		await notePlanCascade(plan, { root, reason, total, ids: cancelledIds.get(plan.id) ?? [], stopped, maxDepth });
		await notifyParentCascade(plan, { root, reason, counts, total, stopped, maxDepth, now });
	}
	return result;
}

/**
 * 计划 note：写在这张计划**绑定了被取消任务**的那个步骤上（没有就写第一步）。
 *
 * 为什么用 `updatePlan({ step, note })`：计划没有独立的 note 字段，note 是步骤级的（结构里的说明）；
 * 只写 note 不动判断层——状态是读时算的，级联不改判断。
 * 同一个根任务只写一次（marker 去重），重复调用不会把 note 越叠越长。
 */
async function notePlanCascade(
	plan: HubPlan,
	context: { root: Task; reason: string; total: number; ids: string[]; stopped: string[]; maxDepth: number },
): Promise<void> {
	const marker = `[cancel-cascade:${context.root.id}]`;
	// K19 起 `updatePlan` 的 `rev` 必传：写之前重读一次（`hub_plan read` 的程序等价物），
	// 别拿 `listPlans` 的那份快照去写——它可能已经被别人的写入超过，旧 rev 只会报 E_PLAN_STALE。
	const fresh = (await getPlan(plan.id).catch(() => undefined)) ?? plan;
	if (fresh.steps.some((step) => step.note.includes(marker))) return;
	if (isPlanClosed(fresh)) {
		warn(`计划 ${plan.id} 已关闭（只读）：级联 note 不写`);
		return;
	}
	const step =
		fresh.steps.find((item) => item.taskIds.some((id) => context.ids.includes(id))) ?? fresh.steps[0];
	if (!step) return;
	const lines = [
		`${marker} 上游任务 ${context.root.id} 已取消（${context.reason}），其下 ${context.total} 个任务已级联取消`,
		context.ids.length ? `（任务：${context.ids.slice(0, 6).join('、')}${context.ids.length > 6 ? '…' : ''}）` : '',
		context.stopped.length
			? `级联在深度上限 ${context.maxDepth} 处停下：未处理的衍生计划 ${context.stopped.join('、')}`
			: '',
		'子计划未自动关闭：是否 close 请自己判断（关闭是判断，不是系统动作）。',
	].filter(Boolean);
	try {
		await updatePlan(fresh.id, {
			step: step.id,
			note: clip([step.note.trim(), ...lines].filter(Boolean).join('\n'), 1000),
			rev: fresh.rev,
		});
	} catch (error) {
		warn(`计划 ${plan.id} 的级联 note 没写进去：${errorText(error)}`);
	}
}

/**
 * 父会话收件箱：一条 `system` 消息，id 固定为 `msg-cancel-cascade-<根任务>-<计划>`。
 * `appendInbox` 按 id 去重，所以重复调用不会刷屏；发不出去只写 stderr，不能让取消失败。
 */
async function notifyParentCascade(
	plan: HubPlan,
	context: {
		root: Task;
		reason: string;
		counts: Map<TaskStatus, number> | undefined;
		total: number;
		stopped: string[];
		maxDepth: number;
		now: number;
	},
): Promise<void> {
	const breakdown = context.counts?.size
		? [...context.counts.entries()].map(([status, value]) => `${status} ${value}`).join('、')
		: '无';
	const text = [
		`上游任务 ${context.root.id} 已取消（${context.reason}）：计划 ${plan.id} 下 ${context.total} 个任务已级联取消（${breakdown}）`,
		context.stopped.length
			? `级联在深度上限 ${context.maxDepth} 处停下，未处理的衍生计划：${context.stopped.join('、')}`
			: '',
		'子计划未自动关闭（关闭是判断，系统不替人下判断）：请看过现场后决定是否 close。',
	]
		.filter(Boolean)
		.join('。');
	try {
		await appendInbox(plan.parentSessionId || context.root.parent.sessionId, {
			v: 2,
			id: `msg-cancel-cascade-${context.root.id}-${plan.id}`,
			kind: 'system',
			seq: 0,
			at: context.now,
			taskId: context.root.id,
			text: clip(text, 600),
		});
	} catch (error) {
		warn(`级联汇总没发出去（计划 ${plan.id}）：${errorText(error)}`);
	}
}
