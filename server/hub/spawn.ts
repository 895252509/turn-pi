/**
 * 派活、发话、取消、超时扫除、共享工作区串行队列。
 *
 * 只依赖 `contracts.ts`（会话形状）与 `task-store.ts`（状态机），不依赖 inbox/memory：
 * 收尾的写入顺序在 `reportTask` 的提交点里，不在这里。
 */
import {
	HUB_LIMITS,
	attachSessionHooks,
	createTask,
	endTurn,
	getTask,
	inClosing,
	isActive,
	isQueued,
	isTerminal,
	listTasks,
	markReportNudged,
	markSessionHooked,
	markTimerUnhooked,
	occupiesSlot,
	owes,
	patchTask,
	recordUsage,
	// 启动自动续跑（K12）：槽满没拉起来的，在这里补一次（收尾 / 取消 / 暂停都会腾出额度）。
	retryDeferredResumes,
	startTurn,
	transition,
} from './task-store.ts';
import type {
	IsolationMode,
	Task,
	TaskDelivery,
	TaskIsolation,
	TaskStage,
	TaskOutcome,
	TaskResult,
	TaskStatus,
	TaskUsage,
	TaskWaitingFor,
} from './task-store.ts';
import { bindWorktreeSession, getWorktree } from '../worktrees.ts';
import { createPlan, getPlan, isPlanClosing } from './plan-store.ts';
import type { HubPlan } from './plan-store.ts';
import { cascadeCancel } from './cascade.ts';
import type { CascadeResult } from './cascade.ts';
import { deps } from './contracts.ts';
import { emitTask, taskView } from './task-view.ts';
export { emitTask, taskView } from './task-view.ts';
export type { TaskView } from './task-view.ts';
import type { HubCard, HubChat } from './contracts.ts';
import { clip, hubError, positiveInt } from './util.ts';
import { can, principalOf } from './can.ts';
import type { CanCaller, PrincipalKind } from './can.ts';
import { taskPrompt } from './prompts.ts';
import type { PromptContext } from './prompts.ts';
import { handoffLines } from './handoff.ts';
import { PR_DELIVERY_SKILL, resolveApprovedSkill } from '../delivery-skill.ts';
import { memoryEvidence, memoryList, memoryText } from './memory.ts';
import { abortMemoryCompaction, finalizeMemoryCompaction } from './memory-compaction.ts';
// 计量统一入口（K20）：`hub_status` / 越界报文 / 交卷快照都从这里取数，不再各自读 `task.usage`。
import { renderUsage, usageBreakdownOf, usageSnapshot } from './usage.ts';
import type { UsageSnapshot, UsageStatsLike } from './usage.ts';
import { commitTask } from './lifecycle.ts';
import { appendInbox } from './inbox.ts';
import { clearRequest, listRequests, pendingDecisionsForTaskTree } from './decisions.ts';

/* ------------------------------ 纯判定 ------------------------------ */

export interface SpawnFacts {
	tasks: readonly Task[];
	parentSessionId: string;
	agent: string;
	depth: number;
	/** 这个任务只会排队、不起会话：不占全局并发额度。 */
	queueing?: boolean;
}

export type SpawnDenial = { ok: false; code: 'depth' | 'live' | 'children'; message: string };

/** 派活前的上限检查；返回原因而不是布尔，UI/工具可以直接回给模型。 */
export function checkSpawnLimits(facts: SpawnFacts, limits = HUB_LIMITS): { ok: true } | SpawnDenial {
	if (facts.depth > limits.maxDepth) {
		return { ok: false, code: 'depth', message: `派活深度超过上限（${limits.maxDepth} 层）` };
	}
	const live = facts.tasks.filter((task) => occupiesSlot(task));
	if (!facts.queueing && live.length >= limits.maxLive) {
		return { ok: false, code: 'live', message: `同时在跑的班次已达上限（${limits.maxLive}）` };
	}
	// 排队的也算「派出去了」：挡住无限堆积，但不像 running 那样占并发额度。
	const children = facts.tasks.filter(
		(task) => task.parent.sessionId === facts.parentSessionId && isActive(task),
	).length;
	if (children >= limits.maxChildren) {
		return { ok: false, code: 'children', message: `这个会话派出的班次已达上限（${limits.maxChildren}）` };
	}
	return { ok: true };
}

export interface SpawnCaller {
	sessionId: string;
	taskId: string | null;
	workspaceId: string | null;
	/** 派活者的卡 id / 领域；写进 parent，叫醒时用来重开父会话。 */
	agent?: string | null;
	domain?: string | null;
	/** 权限身份（main / worker / system）；缺省按 worker（旧调用都是会话自身）。 */
	kind?: PrincipalKind;
}

/**
 * 任务归属（P3 显式清单）：
 *  - `{ planId, stepId }`：显式落点（内部委派继承父任务同一对）；
 *  - `{ auto: true }`（兼容内部旧 `{ direct: true }`）：缺失归属时由 spawn 自动建
 *    `ownerTaskId=caller.taskId`（main 为 null）的最简计划并绑定。
 */
export type SpawnBinding = { planId: string; stepId: string } | { auto: true } | { direct: true };

export interface SpawnInput {
	goal: string;
	title?: string;
	agent?: string;
	fork?: { from?: string; name: string; domain: string; description: string; prompt: string };
	worktree?: boolean;
	/** 复用已有 worktree（收尾冲突处理）：不新建树，在原来的隔离目录里跑。 */
	intoWorktree?: string;
	/** 目标工作区；不给 = 跟派活者一样。给了就必须是 git 且非只读。 */
	workspaceId?: string;
	/** 共享目录也允许真并发：默认不开，开了后果自负。 */
	allowShared?: boolean;
	/** 系统内部班次（定时记忆压缩）：默认不列、不占 maxLive、report 后 system 自动 accept、不写 lessons。 */
	internal?: boolean;
	/** 交付方式与流程位置；不传时按工作区/岗位自动判断，保持旧调用兼容。 */
	delivery?: TaskDelivery;
	stage?: TaskStage;
	/** 内部收尾委托：任务建好、发出首条 prompt 之前把关联落盘（恢复时能复用同一子任务）。 */
	onCreated?: (task: Task) => Promise<void> | void;
}

export interface SpawnResult {
	taskId: string;
	/** 排队时还没有会话，给空串。 */
	sessionId: string;
	agent: string;
	status: TaskStatus;
	delivery: TaskDelivery;
	stage: TaskStage;
	planId: string | null;
	stepId: string | null;
	worktreeId: string | null;
	isolation: TaskIsolation;
	queued: boolean;
}

/** 紧凑视图：SSE / `/api/hub` / `hub_status` 共用，不把 goal 和 result 整段带出去。 */
/** 班次的首条消息：任务本身 + 收尾要求。预览靠它展示"派活时模型到底看到什么"。 */
function clipError(error: unknown): string {
	return clip(error instanceof Error ? error.message : String(error), 500);
}

/**
 * 派活：建任务 → 起班次 → 把目标发过去。
 *
 * 第一步消息**不 await**：一轮可能跑几分钟，工具调用不该把主脑卡在那里。
 * 起会话失败会把任务标 failed，不留「有个任务但没人跑」的半截。
 */
/** 实时判定：工作区此刻是不是 git。缓存里的 `kind` 会过期（用户刚初始化过仓库）。 */
async function workspaceIsGit(workspace: { id: string; kind: string } | undefined): Promise<boolean> {
	if (!workspace) return false;
	const probe = deps().isGitWorkspace;
	if (!probe) return workspace.kind === 'git';
	return probe(workspace.id).catch(() => workspace.kind === 'git');
}

function isolationReason(
	workspace: { id: string; kind: string } | undefined,
	git: boolean,
	stage: TaskStage = 'develop',
): string {
	if (!workspace) return '没有工作区：会话 cwd 不属于任何已登记工作区';
	if (git && stage === 'develop') return `git 工作区 ${workspace.id}：每个班次一个 worktree`;
	if (git) return `git 工作区 ${workspace.id}：${stage} 在 base 共享目录执行`;
	return `工作区 ${workspace.id} 不是 git 仓库（kind=${workspace.kind}），只能共享目录`;
}

/**
 * 显式归属校验：计划存在 / 未关闭 / 交付方式一致 / 步骤存在 / 未终结 / 有权派活。
 * 子计划关系由 ownerTaskId 推导；worker 可以派在自己拥有的计划，或自己当前执行的同一步骤下。
 */
async function validateSpawnBinding(
	binding: { planId: string; stepId: string },
	caller: SpawnCaller,
	facts: { delivery: TaskDelivery; stage: TaskStage },
): Promise<{ planId: string; stepId: string }> {
	const plan = await getPlan(binding.planId);
	if (!plan) throw hubError('E_PLAN_NOT_FOUND', `计划不存在：${binding.planId}`);
	if (plan.closed) {
		throw hubError(
			'E_PLAN_CLOSED',
			`计划 ${plan.id} 已关闭（${plan.closed.outcome}）：不能往已关闭的计划派任务；要接着干请新开计划（supersedes 指过去）`,
		);
	}
	if (isPlanClosing(plan.id)) {
		throw hubError('E_PLAN_CLOSING', `计划 ${plan.id} 正在关闭清理中，不能派新任务；完成后重试或新开计划`);
	}
	if (plan.delivery !== facts.delivery) {
		throw hubError('E_PLAN_DELIVERY', `计划是 ${plan.delivery} 工作流，任务却是 ${facts.delivery}`);
	}
	const step = plan.steps.find((item) => item.id === binding.stepId);
	if (!step) throw hubError('E_PLAN_STEP_NOT_FOUND', `计划 ${plan.id} 没有步骤：${binding.stepId}`);
	const principal = principalOf(caller, 'main');
	const ownerTask = plan.ownerTaskId ? await getTask(plan.ownerTaskId).catch(() => undefined) : undefined;
	const callerTask = caller.taskId ? await getTask(caller.taskId).catch(() => undefined) : undefined;
	const ownsPlan = can(principal, 'spawn', { plan, ownerTask: ownerTask ?? null });
	const currentStep = Boolean(
		callerTask && callerTask.planId === plan.id && callerTask.stepId === binding.stepId,
	);
	if (!ownsPlan && !currentStep) {
		throw hubError(
			'E_PLAN_FORBIDDEN',
			`无权在计划 ${plan.id} 的步骤 ${step.id} 上派活：只有计划所有者或正在执行该步骤的班次可以派`,
		);
	}
	if (step.status === 'done' || step.status === 'cancelled') {
		throw hubError(
			'E_PLAN_STEP_STATE',
			`步骤 ${step.id} 已经是 ${step.status}，不能再派任务；要接着干先 hub_plan reopen plan=${plan.id} step=${step.id}`,
		);
	}
	return { planId: plan.id, stepId: step.id };
}

/**
 * 工具层参数 → 归属：显式给了 `planId + stepId` 就用它；缺任意一个返回 `{ auto: true }`，
 * 由 `spawnTask` 自动建最简计划并绑定（ownerTaskId = caller.taskId / main null）。
 */
export async function resolveSpawnBinding(
	input: { planId?: string; stepId?: string },
	_caller: SpawnCaller,
): Promise<SpawnBinding> {
	const planId = input.planId?.trim();
	const stepId = input.stepId?.trim();
	if (planId && stepId) return { planId, stepId };
	return { auto: true };
}

/** 自动建最简计划：一步（id=work），ownerTaskId 按调用方身份（main null / 其余 caller.taskId）。 */
async function createAutoPlan(
	input: { goal: string; title?: string; delivery: TaskDelivery },
	caller: SpawnCaller,
): Promise<SpawnBinding> {
	const ownerTaskId = caller.kind === 'main' ? null : (caller.taskId ?? null);
	const plan = await createPlan({
		goal: input.goal || input.title || '自动计划',
		delivery: input.delivery,
		ownerTaskId,
		steps: [{ id: 'work', title: input.title?.trim() || '执行', owner: 'worker' }],
	});
	return { planId: plan.id, stepId: 'work' };
}

/**
 * 谁真占着工作区的串行写槽（K7）：**只由 `running` 持有**（P1 最小核心，spec §A.4）。
 *
 * 等待（`waiting`）不占槽：暂停 / 交棒 / 阻塞都是「这一轮停在这里等人」，再算它占着槽，
 * 槽就被永久钉死了（实测 `t-mwyt6gmc-3c2a` 占着 `/workspace`）。
 */
function holdsSerialSlot(task: Pick<Task, 'status'>): boolean {
	return task.status === 'running';
}

async function serialWriter(workspaceId: string | null, exceptId?: string): Promise<Task | undefined> {
	return (await listTasks({ limit: 1000 }))
		.filter((task) => task.id !== exceptId)
		.filter(
			(task) =>
				(task.workspaceId ?? null) === workspaceId && task.isolation.write && task.isolation.mode === 'shared',
		)
		.filter((task) => holdsSerialSlot(task))
		.sort((a, b) => a.createdAt - b.createdAt)[0];
}

/**
 * 按工作区串行的闸门：只保护「检查写者 → 建任务/起会话」这一段，不是给 spawn 加锁。
 *
 * 谁需要它：共享目录里的写任务（串行语义本身就要求一次一个）。
 * 谁不需要：worktree 任务（各自一棵树）、只读任务（不写盘）——它们走原路，并行不受影响。
 */
const workspaceGates = new Map<string, Promise<unknown>>();

function gateKey(workspaceId: string | null): string {
	return workspaceId ?? '__no_workspace__';
}

function withWorkspaceGate<T>(workspaceId: string | null, fn: () => Promise<T>): Promise<T> {
	const key = gateKey(workspaceId);
	const previous = workspaceGates.get(key) ?? Promise.resolve();
	const run = previous.then(fn);
	const tail = run.catch(() => undefined);
	workspaceGates.set(key, tail);
	void tail.then(() => {
		// 队列空了就把键删掉，别为一次性工作区留垃圾。
		if (workspaceGates.get(key) === tail) workspaceGates.delete(key);
	});
	return run;
}

/**
 * 串行队列：手里没在跑的写任务了，就把最早的排队任务提上来。返回被提上来的 taskId。
 *
 * report / 取消 / 超时 / ticker / 新派活都可能同时来推，全部走同一个工作区闸门，
 * 所以「同一个排队任务起两个会话」和「新任务插队」都不会发生。
 */
export function pumpSerialWorkspace(workspaceId: string | null): Promise<string | null> {
	// 顺带补一次「槽满没拉起来的」重启续跑（K12）：这里就是任务收尾腾槽的公共路径。
	void retryDeferredResumes().catch(() => undefined);
	return withWorkspaceGate(workspaceId, () => pumpOne(workspaceId)).catch(() => null);
}

/** 谁占着这个工作区的写权：在跑的写任务优先；没有的话，排队的第一个也算（FIFO，别插队）。 */
async function serialHolder(workspaceId: string | null): Promise<Task | undefined> {
	const scoped = (await listTasks({ limit: 1000 }))
		.filter(
			(task) =>
				(task.workspaceId ?? null) === workspaceId && task.isolation.write && task.isolation.mode === 'shared',
		)
		.sort((a, b) => a.createdAt - b.createdAt);
	return scoped.find((task) => holdsSerialSlot(task)) ?? scoped.find((task) => isQueued(task));
}

async function pumpOne(workspaceId: string | null): Promise<string | null> {
	if (await serialWriter(workspaceId)) return null;
	const scoped = (await listTasks({ limit: 1000 }))
		.filter((task) => (task.workspaceId ?? null) === workspaceId && isQueued(task))
		.sort((a, b) => a.createdAt - b.createdAt);
	if (!scoped.length) return null;
	// 共享目录的写任务必须按 FIFO：队首就是它（P1 删卡忙闸门后，提不上来的唯一原因是写锁还被人占着，
	// 而那种情况在上面的 `serialWriter` 已经挡掉了）。其余（worktree / 只读）各占各的目录。
	const serialHead = scoped.find((task) => task.isolation.write && task.isolation.mode === 'shared');
	const next = serialHead ?? scoped[0];
	if (!next) return null;
	// 读队列到起班之间它可能已经被取消/被别的 pump 提走：只认还在 queued 的，别把终态任务拉起来。
	if ((await getTask(next.id))?.status !== 'queued') return null;
	try {
		await launchTask(next.id);
		// 队列里剩下的人的 blockedBy 还指向上一个（可能已被取消）：改成真正的新队首，
		// 否则 UI/状态里会一直显示「等一个已经结束的任务」。
		await refreshQueueHeads(workspaceId, next.id).catch(() => undefined);
		return next.id;
	} catch (error) {
		// 只收拾还停在 queued 的那个：起班失败可能是「别人已经把它提上来了」或「刚被取消」，
		// 那时任务正在跑 / 已经终态，标 failed 等于把健康任务杀掉，也不该刷一条错误日志。
		const current = await getTask(next.id);
		if (current?.status !== 'queued') return null;
		await transition(next.id, 'failed', { error: clipError(error) }).catch(() => undefined);
		process.stderr.write(
			`[hub] 串行队列起班失败 ${next.id}：${error instanceof Error ? error.message : String(error)}\n`,
		);
		return null;
	}
}

/**
 * API 失败 / 异常中断后的自动续跑：同一任务会话再发一条「继续工作」。
 *
 * 只认本轮 `settled.outcome === 'error' | 'aborted'` 且任务仍在 running；不记 nudgedAt、
 * 不催 hub_report（那不是「忘了收尾」）。为了避免超时死循环：连续失败按指数退避，
 * 超过上限就转 waiting{by:'main', action:'decide'} 并在 `error` 留痕，等主脑 / 人决定，而不是逼 worker 报完成。
 */
const RESUME_AFTER_ERROR_PROMPT = '继续工作：上一轮因 API 失败或异常中断，请从中断处继续完成任务。';

interface InterruptedResumeState {
	/** 连续失败轮数（正常 completed 清零）。 */
	failures: number;
	timer: ReturnType<typeof setTimeout> | null;
}

const interruptedResumeStates = new Map<string, InterruptedResumeState>();

function resetInterruptedResume(taskId: string): void {
	const state = interruptedResumeStates.get(taskId);
	if (!state) return;
	if (state.timer) clearTimeout(state.timer);
	interruptedResumeStates.delete(taskId);
}

function cancelPendingInterruptedResume(taskId: string): void {
	const state = interruptedResumeStates.get(taskId);
	if (!state?.timer) return;
	clearTimeout(state.timer);
	state.timer = null;
}

function interruptedResumeLimits(): { maxResumes: number; baseDelayMs: number } {
	const maxRaw = Number(process.env.PI_HUB_ERROR_RESUME_MAX);
	const maxResumes = Number.isFinite(maxRaw) && maxRaw >= 1 ? Math.floor(maxRaw) : 3;
	const baseRaw = Number(process.env.PI_HUB_ERROR_RESUME_DELAY_MS);
	const baseDelayMs = Number.isFinite(baseRaw) && baseRaw >= 0 ? Math.floor(baseRaw) : 1000;
	return { maxResumes, baseDelayMs };
}

async function resumeAfterInterruptedTurn(
	task: Task,
	chat: HubChat,
	outcome: 'error' | 'aborted',
): Promise<void> {
	const current = await getTask(task.id).catch(() => undefined);
	if (!current || current.status !== 'running') {
		resetInterruptedResume(task.id);
		return;
	}
	let existing = interruptedResumeStates.get(task.id);
	if (!existing) {
		existing = { failures: 0, timer: null };
		interruptedResumeStates.set(task.id, existing);
	}
	const state = existing;
	if (state.timer) {
		clearTimeout(state.timer);
		state.timer = null;
	}
	state.failures += 1;
	const { maxResumes, baseDelayMs } = interruptedResumeLimits();
	if (state.failures > maxResumes) {
		const reason = `连续 ${state.failures} 轮因 API 失败/异常中断（${outcome}），自动续跑已达上限 ${maxResumes} 次，停止自动续跑，等主脑/人决定`;
		interruptedResumeStates.delete(task.id);
		process.stderr.write(`[hub] 任务 ${task.id} ${reason}\n`);
		const stopped = await transition(
			task.id,
			'waiting',
			{
				error: reason,
				waitingFor: { by: 'main', action: 'decide', reason: clip(reason, 200) },
			},
			Date.now(),
			{ by: 'system', ref: 'error-resume-limit', reason },
		).catch(() => undefined);
		if (stopped) {
			emitTask(stopped, 'waiting');
			await pumpQueuedSerial().catch(() => undefined);
		}
		return;
	}
	// 简单退避：第一次立即续跑；连续失败后按 base * 2^(n-2) 递增，最长 60s。
	const delayMs = state.failures <= 1 ? 0 : Math.min(60_000, baseDelayMs * 2 ** (state.failures - 2));
	const fire = () => {
		state.timer = null;
		void (async () => {
			if (interruptedResumeStates.get(task.id) !== state) return;
			const latest = await getTask(task.id).catch(() => undefined);
			if (!latest || latest.status !== 'running') return;
			void chat.prompt(RESUME_AFTER_ERROR_PROMPT, 'followUp').catch(() => undefined);
		})();
	};
	if (delayMs <= 0) {
		fire();
		return;
	}
	state.timer = setTimeout(fire, delayMs);
	state.timer.unref?.();
}

/**
 * 用量与收尾兜底：spawn、串行队列提上来的任务、以及启动自动续跑（K12）重开的会话共用。
 * 导出是为了让组合根把它注入成 `HubDeps.attachTaskSession`（中枢不能 import 这里）。
 *
 * 同一个 chat 只挂一次（登记在 `task-store.ts` 的 `markSessionHooked`）：`hub_send` / 验收 /
 * 加额度 也会走 `attachSessionHooks`，重复挂会把同一轮结算两次，也会把提醒发两遍。
 */
export function attachTaskLifecycle(task: Task, chat: HubChat): void {
	if (!markSessionHooked(chat)) return;
	// 钩子挂不上（会话形状不对）就不算「挂上了」：标成计时未挂，别让 activeMs 静默停在 0。
	if (typeof chat.on !== 'function') {
		void markTimerUnhooked(task.id, '会话没有 on()，轮次钩子挂不上').catch(() => undefined);
		return;
	}
	const syncUsage = () => {
		void recordSessionUsage(task.id, chat.stats?.()).catch(() => undefined);
	};
	// active time：turn 开始记起跑，settle 并入 activeMs（跟着用量一起落盘）。
	// `sawTurn` 只用来分辨「这一轮到底有没有人记到」：settled 来了但 turn 一次都没见过
	// = 计时没挂上（事件没送来 / 钩子没生效），这时不能把 activeMs 的 0 当成「没跑」。
	let sawTurn = false;
	chat.on?.('turn', ({ at }) => {
		sawTurn = true;
		// 新一轮都开始了，上一轮排着的「继续工作」定时器作废，别再补发一条。
		cancelPendingInterruptedResume(task.id);
		void startTurn(task.id, at).catch(() => undefined);
	});
	// 轮次结束：结算这一轮（`activeMs` 只累计轮次）。
	chat.on?.('settled', () => {
		void (async () => {
			const turned = sawTurn;
			sawTurn = false;
			const settled = await endTurn(task.id).catch(() => undefined);
			if (!turned && settled === false) {
				// 这一轮结束了却没有开着的轮次（`turn` 根本没记到）。
				// 终态 / 进入等待会在 `transition` 里先结算，那里 `endTurn`
				// 返回 false 是正常的，所以这两类不算「没测到」。
				const current = await getTask(task.id);
				if (current && !isTerminal(current)) {
					await markTimerUnhooked(task.id, 'settled 时 turn 一次都没记到（钩子没生效）').catch(() => undefined);
				}
			}
		})();
	});
	chat.on?.('settled', syncUsage);
	// 收尾兜底：模型可能直接答完就停，不调 hub_report。先提醒一次，再不行就交给人。
	// 只在**正常答完（completed）**且未收尾时催 hub_report；API 失败/异常中断（error/aborted）
	// 不是「忘了收尾」，走自动续跑（带退避与连续失败上限），不记 nudgedAt、不催报、不因此转 waiting。
	let settling = false;
	chat.on?.('settled', (payload) => {
		const outcome = payload?.outcome ?? 'completed';
		if (outcome === 'error' || outcome === 'aborted') {
			void resumeAfterInterruptedTurn(task, chat, outcome).catch(() => undefined);
			return;
		}
		// 正常答完一轮：连续失败计数清零，上一轮可能排着的续跑定时器作废。
		resetInterruptedResume(task.id);
		void (async () => {
			if (settling) return;
			settling = true;
			try {
				const current = await getTask(task.id);
				if (!current || current.status !== 'running') return;
				if (!current.nudgedAt) {
					await markReportNudged(task.id);
					await chat
						.prompt(
							'这个任务还没有收尾：请立即调用 hub_report，写下结论、做法、踩过的坑和用到的工具组合；不要再做别的。',
							'followUp',
						)
						.catch(() => undefined);
					return;
				}
				if (current.internal) {
					const failed = await transition(task.id, 'failed', { error: 'internal 任务未调用 hub_report' }).catch(() => undefined);
					if (failed) emitTask(failed, 'failed');
					return;
				}
				// 提醒过还是没收尾：转 waiting（等主脑决定续跑还是取消），别再烧 token。
				const waiting = await transition(
					task.id,
					'waiting',
					{ waitingFor: { by: 'main', action: 'decide', reason: 'worker 未调用 hub_report' } },
					Date.now(),
					{ reason: 'worker 未调用 hub_report：转等待，让人决定续跑还是取消' },
				).catch(() => undefined);
				if (waiting) {
					emitTask(waiting, 'waiting');
					await pumpQueuedSerial().catch(() => undefined);
				}
			} finally {
				settling = false;
			}
		})();
	});
	syncUsage();
}

/**
 * 派活提示词的补充内容。两样东西主脑以前只能手抄进 goal：
 *  - 计划里这一步骤的备注（显式清单 `step.note`）；
 *  - 现场快照（`handoff.ts`，base / worktree / 上游的真实状态）。
 * 全部 best-effort：读不到就不注入，不能因为快照读不出来就派不出活。
 */
/**
 * 只在真正属于代码交付的 Hub 任务上按需读取交付技能：普通聊天 / internal 压缩 / shared / 无关任务都不算。
 * 还要求派单时有明确的 git 交付信号（`deliveryExplicit`）：仅因 Git 工作区 + 写工具默认推断出的
 * git/develop 仍走原工作流，但不把纯文字等非交付任务自动当代码交付；不靠 goal 文本关键词猜。
 */
function isCodeDeliveryTask(task: Task): boolean {
	if (task.internal === true) return false;
	if (task.delivery !== 'git' || task.deliveryExplicit !== true) return false;
	return task.stage === 'develop' || task.stage === 'merge' || task.stage === 'cleanup';
}

function deliverySkillNotice(status: string, name: string, reason: string): string {
	const manual = `未自动注入正文；既有技能库与手动调用机制（如卡已钉住 ${name} 时的 /skill:${name}）保持不变。`;
	if (status === 'missing') return `交付技能 ${name} 缺失（${reason}）：${manual}`;
	if (status === 'modified') return `交付技能 ${name} 当前内容与审核哈希不一致（${reason}）：${manual}`;
	if (status === 'unreviewed') return `交付技能 ${name} 未审核（${reason}）：${manual}请让用户审核该版本。`;
	if (status === 'blocked') return `交付技能 ${name} 已禁用（${reason}）：${manual}`;
	if (status === 'manual-only') return `交付技能 ${name} 为手动限定（${reason}）：${manual}`;
	return `交付技能 ${name} 不可用（${reason}）：${manual}`;
}

async function deliverySkillContext(
	task: Task,
	card: HubCard,
): Promise<Pick<PromptContext, 'deliverySkill' | 'deliverySkillNotice'>> {
	if (!isCodeDeliveryTask(task)) return {};
	const ref = String(card.deliverySkill ?? '').trim();
	if (!ref) return {};
	// 卡级引用目前只认 pr-delivery；未知引用给出可区分提示，绝不擅自换别的技能。
	if (ref !== PR_DELIVERY_SKILL) {
		return {
			deliverySkillNotice: `卡引用的交付技能 ${ref} 不是受支持的 pr-delivery：未自动注入正文；既有手动机制保持不变。`,
		};
	}
	try {
		const resolved = await resolveApprovedSkill(ref);
		if (resolved.status === 'ready' && resolved.content && resolved.treeHash) {
			return {
				deliverySkill: {
					name: resolved.name,
					treeHash: resolved.treeHash,
					content: resolved.content,
				},
			};
		}
		return {
			deliverySkillNotice: deliverySkillNotice(resolved.status, resolved.name || ref, resolved.reason),
		};
	} catch (error) {
		return {
			deliverySkillNotice: deliverySkillNotice(
				'unavailable',
				ref,
				error instanceof Error ? error.message : String(error),
			),
		};
	}
}

async function promptContext(task: Task, card: HubCard): Promise<PromptContext> {
	const acceptance = await acceptanceOf(task).catch(() => undefined);
	const handoff = await handoffLines(task).catch(() => []);
	const delivery = await deliverySkillContext(task, card).catch(() => ({}));
	return {
		...(acceptance?.length ? { acceptance } : {}),
		...(handoff.length ? { handoff } : {}),
		...delivery,
	};
}

async function acceptanceOf(task: Task): Promise<string[] | undefined> {
	if (!task.planId || !task.stepId) return undefined;
	const plan = await getPlan(task.planId).catch(() => undefined);
	const note = plan?.steps.find((step) => step.id === task.stepId)?.note?.trim();
	return note ? [note] : undefined;
}

/** 把任务真正跑起来：建会话（必要时 worktree）、转 running、挂钩子、发首条消息。 */
async function launchTask(taskId: string, known?: HubCard): Promise<SpawnResult> {
	const { registry, wire, readCard, workspaceInfo, isWriteTool } = deps();
	const task = await getTask(taskId);
	if (!task) throw hubError('E_NOT_FOUND', `任务不存在：${taskId}`);
	const card = known ?? (await readCard(task.agent));
	if (!card) {
		await transition(task.id, 'failed', { error: `岗位不存在：${task.agent}` }).catch(() => undefined);
		throw hubError('E_CARD', `未知岗位：${task.agent}`);
	}

	const workspace = task.workspaceId ? workspaceInfo(task.workspaceId) : undefined;
	const git = await workspaceIsGit(workspace);
	const wantsWrite = card.tools.some((name) => isWriteTool(name));
	// 收尾冲突任务：复用派活者那棵树，不新建（否则冲突现场就没了）。
	const reuseWorktree = task.worktreeId ?? undefined;
	// 交付方式在派活时已经定死：开发任务在 worktree，合并/清理在 base。
	// 旧任务没有 delivery 字段，normalizeTask 会按 worktreeId 反推。
	const internal = task.internal === true;
	const mode: IsolationMode = internal
		? 'shared'
		: reuseWorktree
			? 'worktree'
			: task.delivery === 'git' && task.stage === 'develop'
				? 'worktree'
				: 'shared';
	const isolation: TaskIsolation = internal
		? { mode: 'shared', reason: 'internal 系统任务（不占 maxLive / 不占工作区写锁）', write: false, blockedBy: null }
		: {
				mode,
				reason: reuseWorktree ? `复用 worktree ${reuseWorktree}` : isolationReason(workspace, git, task.stage),
				write: wantsWrite,
				blockedBy: null,
			};

	const worktreeLink = {
		planId: task.planId ?? undefined,
		stepId: task.stepId ?? undefined,
		taskId: task.id,
	};
	let chat: HubChat;
	try {
		chat = await registry.start({
			clientId: `hub:${task.id}`,
			agentId: card.id,
			domain: card.domain || 'general',
			workspaceId: workspace?.id,
			worktree: mode === 'worktree' && !reuseWorktree ? {} : undefined,
			worktreeId: reuseWorktree,
			// 树与计划的归属通过独立字段传，保持 opts.worktree 既有形状（{}）不变。
			worktreeLink: mode === 'worktree' ? worktreeLink : undefined,
			card,
			hub: { taskId: task.id, parentSessionId: task.parent.sessionId, depth: task.depth },
		});
		wire(chat);
	} catch (error) {
		await transition(task.id, 'failed', { error: clipError(error) }).catch(() => undefined);
		throw error;
	}

	const running = await transition(task.id, 'running', {
		sessionId: chat.sessionId,
		worktreeId: chat.worktreeId ?? null,
		isolation,
	});
	// worktree 注册表记下计划归属（P1）：树 / 回填 / 审计都靠它反查，不猜。
	// 注册表里没有这棵树（测试桩 / 手工会话）就跳过：这不是派活的关键路径。
	if (chat.worktreeId && getWorktree(chat.worktreeId)) {
		await bindWorktreeSession(
			chat.worktreeId,
			chat.sessionId,
			{
				planId: running.planId ?? undefined,
				stepId: running.stepId ?? undefined,
				taskId: running.id,
			},
			{ allowRebind: true },
		).catch((error) => {
			process.stderr.write(
				`[hub] worktree 计划归属写入失败 ${chat.worktreeId}：${error instanceof Error ? error.message : String(error)}\n`,
			);
		});
	}
	emitTask(running, 'spawned');
	attachTaskLifecycle(running, chat);

	// 首条消息不 await（一轮可能跑几分钟）；但提示词要先补上验收判据和现场快照。
	// 上下文在返回前取：快照是几条 git 查询（几十毫秒），派活结果里看到的提示词
	// 必须就是 worker 真收到的那一版。
	const context = internal ? ({} as PromptContext) : await promptContext(running, card).catch((): PromptContext => ({}));
	chat.prompt(taskPrompt(running, context), 'prompt').catch(async (error) => {
		await transition(task.id, 'failed', { error: clipError(error) }).catch(() => undefined);
		emitTask((await getTask(task.id)) ?? running, 'failed');
	});

	return {
		taskId: task.id,
		sessionId: chat.sessionId,
		agent: card.id,
		status: 'running',
		delivery: running.delivery,
		stage: running.stage,
		planId: running.planId,
		stepId: running.stepId,
		worktreeId: chat.worktreeId ?? null,
		isolation,
		queued: false,
	};
}

/**
 * 派活：建任务 → 起班次 → 把目标发过去。
 *
 * 第一步消息**不 await**：一轮可能跑几分钟，工具调用不该把主脑卡在那里。
 * 起会话失败会把任务标 failed，不留「有个任务但没人跑」的半截。
 *
 * 隔离是**自证**的：`gitWorkspace` 实时查，返回值带 `isolation`。
 * 共享目录里的第二个写任务不报错，排队等前一个（串行），
 * 因为报错会逼主脑自己重试，而用户看不到原因。
 */
export async function spawnTask(
	binding: SpawnBinding,
	input: SpawnInput,
	caller: SpawnCaller,
): Promise<SpawnResult> {
	const { readCard, forkCard, countAgents, workspaceInfo, isWriteTool, emit } = deps();

	let card: HubCard | undefined;
	if (input.fork) {
		if (input.agent) throw hubError('E_ARGS', 'agent 和 fork 只能二选一');
		// `description` 是 fork 的必填项：一句话说清「为什么 fork、只做哪一件事」。
		const description = String(input.fork.description ?? '').trim();
		if (!description) {
			throw hubError('E_FORK', 'fork 必须写 description：一句话说清「为什么 fork、只做哪一件事」');
		}
		const from = String(input.fork.from ?? 'base').trim() || 'base';
		// `from` 可以是任意已有卡：一次性复制父卡配置并快照父卡 MEMORY.md，生成普通新卡。
		const parent = await readCard(from);
		// base 是内置原型：离线夹具里不落盘也要能 fork（旧行为不收紧）。
		if (!parent && from !== 'base') {
			throw hubError(
				'E_FORK',
				`未知岗位：${from}；先 hub_status roster:true 看现有卡（按 domain / description 选），或从 base fork（fork:{from:'base', …}）`,
			);
		}
		if ((await countAgents()) >= HUB_LIMITS.maxAgents) {
			throw hubError('E_AGENTS', `岗位总数已达上限（${HUB_LIMITS.maxAgents}），先清理不用的岗位再 fork`);
		}
		card = await forkCard({
			from,
			name: input.fork.name,
			domain: input.fork.domain,
			description,
			prompt: input.fork.prompt,
		});
	} else {
		if (!input.agent) throw hubError('E_ARGS', '要么指定 agent，要么 fork 一个新岗位');
		card = await readCard(input.agent);
		// 不只说「未知」：模型得知道下一步是去看卡（清单 #15，对齐 `agentBusyMessage` 的写法）。
		if (!card) {
			throw hubError(
				'E_CARD',
				`未知岗位：${input.agent}；先 hub_status roster:true 看现有卡（按 domain / description 选），` +
					'没有合适的再从 base fork（hub_spawn fork:{from:\'base\', …}）',
			);
		}
	}

	if (card.kind !== 'domain' && card.kind !== 'variant') {
		throw hubError('E_CARD', `${card.id} 是 ${card.kind}，不接任务（只有 domain / variant 能开班）`);
	}
	// 卡启停只看 status（active / inactive）：inactive 的卡不能开班。
	if (card.status === 'inactive') {
		throw hubError(
			'E_CARD',
			`${card.id} 已停用（status=inactive），不能开班：把 runtime/agents/${card.id}/CARD.md 的 status 改回 active（或让主脑改），` +
				'或者 hub_status roster:true 换一张能开班的卡',
		);
	}

	if (input.internal) {
		// 系统内部班次：跳过工作区/交付校验与 maxLive（不占并发额度、不进工作区写锁）。
		const task = await createTask({
			goal: input.goal,
			title: input.title,
			agent: card.id,
			parent: {
				sessionId: caller.sessionId,
				taskId: caller.taskId,
				agent: caller.agent?.trim() || null,
				domain: caller.domain?.trim() || null,
			},
			internal: true,
			depth: 1,
			delivery: 'shared',
			stage: 'develop',
			planId: null,
			stepId: null,
			isolation: { mode: 'shared', reason: 'internal 系统任务（不占 maxLive / 不占工作区写锁）', write: false, blockedBy: null },
		});
		return launchTask(task.id, card);
	}

	const callerTask = caller.taskId ? await getTask(caller.taskId) : undefined;
	const depth = callerTask ? callerTask.depth + 1 : 1;

	// 目标工作区：显式指定的必须存在、可写；是否 git 由 delivery 决定，别静默退化。
	const workspace = input.workspaceId
		? workspaceInfo(input.workspaceId)
		: workspaceInfo(caller.workspaceId ?? undefined);
	if (input.workspaceId && !workspace) throw hubError('E_WORKSPACE', `未知工作区：${input.workspaceId}`);

	const wantsWrite = card.tools.some((name) => isWriteTool(name));
	const git = await workspaceIsGit(workspace);
	const stage: TaskStage = input.stage ?? 'develop';
	if (stage !== 'develop' && stage !== 'merge' && stage !== 'cleanup') {
		throw hubError('E_STAGE', `未知任务阶段：${stage}；允许 develop / merge / cleanup`);
	}
	if (input.delivery !== undefined && input.delivery !== 'git' && input.delivery !== 'shared') {
		throw hubError('E_DELIVERY', `未知交付方式：${input.delivery}；允许 git / shared`);
	}
	// 不传 delivery 时保持旧行为：git + 写工具（或显式 worktree）才是 git 交付。
	const delivery: TaskDelivery =
		input.delivery ??
		(stage === 'merge' || stage === 'cleanup'
			? git
				? 'git'
				: 'shared'
			: git && (wantsWrite || input.worktree === true)
				? 'git'
				: 'shared');

	if (workspace?.readonly && wantsWrite) {
		throw hubError('E_READONLY', `只读工作区不能派写任务：${workspace.id} 里的写工具会被摘掉，worker 做不完`);
	}
	if (input.workspaceId && workspace?.readonly) {
		throw hubError('E_READONLY', `只读工作区不能作为派活目标：${workspace.id}`);
	}
	// 显式指定非 git 子工作区：只有明确说 shared 才允许；旧调用仍按 E_NO_WORKTREE 提醒。
	if (input.workspaceId && !git && input.delivery !== 'shared') {
		throw hubError(
			'E_NO_WORKTREE',
			`工作区 ${workspace?.id} 不是 git 仓库，派不进去：先跟用户确认要不要把它纳入 git，或显式 delivery:'shared' 走共享串行`,
		);
	}
	if (delivery === 'git' && !git) {
		throw hubError(
			'E_NO_WORKTREE',
			`${workspace ? `工作区 ${workspace.id}` : '当前目录'}不是 git 仓库，开不了 git 工作流：改用 delivery:'shared'，或先跟用户确认要不要建仓库`,
		);
	}
	if (input.worktree === true && !git) {
		throw hubError(
			'E_NO_WORKTREE',
			`${workspace ? `工作区 ${workspace.id}` : '当前目录'}不是 git 仓库，开不了 worktree：去掉 worktree，或先跟用户确认要不要建仓库`,
		);
	}
	if (delivery === 'shared' && stage === 'merge') {
		throw hubError('E_WORKFLOW', '非 git / shared 工作流没有合并步骤：PR 与 merge 只属于 git 交付');
	}
	if ((stage === 'merge' || stage === 'cleanup') && !wantsWrite) {
		throw hubError('E_WORKFLOW', `${stage} 需要能执行 git 的岗位（bash），只读岗位做不了`);
	}
	if (delivery === 'shared' && git && stage === 'develop' && wantsWrite) {
		throw hubError('E_WORKFLOW', 'git 工作区里的开发写任务必须走 delivery:git + worktree；shared 只用于只读或收尾操作');
	}
	if (input.worktree === true && delivery === 'shared') {
		throw hubError('E_WORKFLOW', 'delivery:shared 不能再开 worktree');
	}
	if (input.worktree === false && wantsWrite && git && stage === 'develop' && delivery === 'git') {
		throw hubError('E_WORKTREE', '有写工具的岗位必须在 worktree 里跑：去掉 worktree:false，或换只读岗位');
	}
	if (delivery === 'git' && stage === 'develop' && input.worktree === false) {
		throw hubError('E_WORKTREE', 'git 开发任务必须在 worktree 里跑：去掉 worktree:false');
	}
	if (input.intoWorktree && stage !== 'develop') {
		throw hubError('E_WORKFLOW', `${stage} 任务不能复用一个开发 worktree：合并/清理在 base 共享目录执行`);
	}
	if (delivery === 'git' && stage !== 'develop' && input.worktree === true) {
		throw hubError('E_WORKFLOW', `${stage} 任务在 base 共享目录执行，不要再开 worktree`);
	}
	if (input.intoWorktree) {
		const target = getWorktree(input.intoWorktree);
		if (!target) throw hubError('E_WORKTREE', `未知 worktree：${input.intoWorktree}`);
		if (target.state === 'removed' || target.state === 'missing') {
			throw hubError('E_WORKTREE', `worktree 不可用：${target.id}（${target.state}）`);
		}
		if (target.workspaceId !== (workspace?.id ?? target.workspaceId)) {
			throw hubError('E_WORKTREE', `worktree ${target.id} 属于工作区 ${target.workspaceId}，不是 ${workspace?.id}`);
		}
	}

	// 归属：显式 pair 校验后用；缺失（auto / 旧 direct）自动建最简单计划并绑定。
	const explicitBinding =
		'planId' in binding && binding.planId && 'stepId' in binding && binding.stepId ? binding : null;
	// 明确派单信号（已有参数/计划上下文）优先：不靠 goal 文本关键词猜。
	const explicitGitDelivery =
		delivery === 'git' &&
		(input.delivery === 'git' ||
			input.stage !== undefined ||
			input.worktree === true ||
			Boolean(input.intoWorktree) ||
			(explicitBinding
				? (await getPlan(explicitBinding.planId).catch(() => undefined))?.delivery === 'git'
				: false));
	const boundPair = explicitBinding ?? (await createAutoPlan({ goal: input.goal, title: input.title, delivery }, caller));
	const bound = await validateSpawnBinding(boundPair, caller, { delivery, stage });
	if (input.intoWorktree) {
		const target = getWorktree(input.intoWorktree);
		if (target?.planId && target.planId !== bound.planId) {
			throw hubError(
				'E_WORKTREE',
				`worktree ${target.id} 属于计划 ${target.planId}，不能被计划 ${bound.planId} 的任务覆盖关联`,
			);
		}
	}
	// 开发任务在 worktree；合并/清理在 base 共享目录；shared 交付永远不开树。
	const mode: IsolationMode = input.intoWorktree
		? 'worktree'
		: delivery === 'git' && stage === 'develop'
			? 'worktree'
			: 'shared';

	const runSpawn = async (): Promise<SpawnResult> => {
		// 共享目录的写权是独占的：在跑的写任务、或者还排着队的写任务，都算「有人占着」。
		// 后者是为了 FIFO —— 否则新任务会插到早就排队的任务前面。
		const holder = mode === 'shared' && wantsWrite && !input.allowShared ? await serialHolder(workspace?.id ?? null) : undefined;
		const blockedBy = holder ? holder.id : null;
		const tasks = await listTasks({ limit: 1000 });
		// 排队任务只占「每会话子数」，不占全局并发额度——它还没起会话。
		// P1：卡忙闸门（PER_CARD_CAP / E_LIMIT_AGENT-BUSY）已删——并发额度只由 maxLive + workspace 串行锁管。
		const limit = checkSpawnLimits({
			tasks,
			parentSessionId: caller.sessionId,
			agent: card.id,
			depth,
			queueing: Boolean(blockedBy),
		});
		if (!limit.ok) throw hubError(`E_LIMIT_${limit.code.toUpperCase()}`, limit.message);

		// 排队等谁：工作区写者（真的会挡住写盘）。
		const waitFor = blockedBy;

		const task = await createTask({
			goal: input.goal,
			title: input.title,
			agent: card.id,
			parent: {
				sessionId: caller.sessionId,
				taskId: caller.taskId,
				agent: caller.agent?.trim() || null,
				domain: caller.domain?.trim() || null,
			},
			depth,
			delivery,
			deliveryExplicit: explicitGitDelivery,
			stage,
			planId: bound.planId,
			stepId: bound.stepId,
			workspaceId: workspace?.id ?? null,
			worktreeId: input.intoWorktree ?? null,
			isolation: {
				mode,
				reason: input.intoWorktree ? `复用 worktree ${input.intoWorktree}` : isolationReason(workspace, git, stage),
				write: wantsWrite,
				blockedBy: waitFor,
			},
		});
		if (input.onCreated) {
			try {
				await input.onCreated(task);
			} catch (error) {
				// 关联落盘失败就不能起会话/发首条 prompt：否则恢复端不知道这次已经派过工。
				await transition(task.id, 'cancelled', { error: clipError(error) }).catch(() => undefined);
				throw error;
			}
		}

		if (waitFor) {
			await patchTask(task.id, {
				waitingFor: { by: 'worker', action: 'send', ref: waitFor },
			}).catch(() => undefined);
			emit('hub_task', { type: 'queued', task: taskView((await getTask(task.id)) ?? task) });
			return {
				taskId: task.id,
				sessionId: '',
				agent: card.id,
				status: 'queued',
				delivery: task.delivery,
				stage: task.stage,
				planId: task.planId,
				stepId: task.stepId,
				worktreeId: null,
				isolation: task.isolation,
				queued: true,
			};
		}
		return launchTask(task.id, card);
	};

	// 只有「共享目录 + 写任务」需要闸门；worktree 与只读任务直接跑，并行面一点不缩。
	const needsGate = mode === 'shared' && wantsWrite && !input.allowShared;
	return needsGate ? withWorkspaceGate(workspace?.id ?? null, runSpawn) : runSpawn();
}

export interface SendInput {
	task: string;
	text: string;
	mode?: 'prompt' | 'steer' | 'followUp';
}

/** 往自己派出的班次发话；忙时默认排队，不让模型撞「这一轮还没结束」。 */
export async function sendToTask(
	input: SendInput,
	caller: CanCaller,
): Promise<{ taskId: string; status: TaskStatus; mode: string }> {
	const { registry, wire } = deps();
	const task = await getTask(input.task);
	if (!task) throw hubError('E_NOT_FOUND', `任务不存在：${input.task}`);
	if (!can(principalOf(caller), 'send', { task })) throw hubError('E_FORBIDDEN', '只能给自己派出的班次发话');
	if (isTerminal(task)) throw hubError('E_TERMINAL', `任务已结束（${task.status}），不能再发话`);
	const text = String(input.text ?? '').trim();
	if (!text) throw hubError('E_TEXT', '要发的内容不能为空');
	// 等答案的任务不归 hub_send 管：答案走 hub_answer / hub_forward（spec §B#3 / §E）。
	if (task.status === 'waiting' && task.waitingFor?.action === 'answer') {
		throw hubError(
			'E_STATE',
			`任务 ${task.id} 在等决策答案（${task.waitingFor.ref ?? '无 ref'}）：请用 hub_answer / hub_forward 回答，不能用 hub_send 续跑。`,
		);
	}
	// 收尾中的等待（等子任务 / 人工处理 / 安全核对）不是暂停恢复：普通 hub_send 不能清等待，
	// 否则会把原报告 result 清空并绕过收尾守卫。普通任务的暂停恢复（waiting send）不受影响。
	if (inClosing(task) && task.status === 'waiting') {
		const waiting = task.waitingFor;
		const ordinaryPause = waiting?.by === 'main' && waiting?.action === 'send';
		if (!ordinaryPause) {
			const target = waiting?.by && waiting?.action
				? `（等 ${waiting.by} 的 ${waiting.action}${waiting.reason ? `：${waiting.reason}` : ''}）`
				: '';
			const next =
				waiting?.by === 'user' && waiting?.action === 'decide'
					? '人工处理后由直接派发会话用 hub_accept 重新验收'
					: waiting?.by === 'worker' && waiting?.action === 'decide'
						? '先验收指定的子任务（hub_accept），不能用 hub_send 续跑'
						: '按等待事项处理后再继续';
			throw hubError(
				'E_STATE',
				`任务 ${task.id} 正在收尾等待${target}：普通 hub_send 不能清除收尾等待或丢掉原报告；${next}。`,
			);
		}
	}
	// 排队期被级联暂停的任务还没有会话：恢复时重新起班（resumed 带新 sessionId），再补恢复消息。
	// 恢复前同样要现查共享写槽：waiting 不占槽，期间可能已有别的写任务在跑；被占就报冲突并
	// 保持 waiting（不改状态、不抢写），等写槽空了再恢复。
	if (task.status === 'waiting' && !task.sessionId) {
		if (task.isolation.write && task.isolation.mode === 'shared') {
			const holder = await serialWriter(task.workspaceId ?? null, task.id);
			if (holder) {
				throw hubError(
					'E_WORKSPACE_BUSY',
					`工作区 ${task.workspaceId ?? '（无）'} 上还有写任务 ${holder.id}（${holder.status}）在推进，先不恢复 ${task.id}：等它结束再 hub_send；要抢写就用 hub_cancel 它。`,
				);
			}
		}
		const launched = await launchTask(task.id);
		const resumed = (await getTask(task.id)) ?? task;
		const launchedChat = launched.sessionId ? registry.find(launched.sessionId) : undefined;
		if (launchedChat) {
			const now = Date.now();
			const body = `${resumeBrief(resumed, now)}${text}`;
			launchedChat.prompt(body, 'prompt').catch(() => undefined);
		}
		return { taskId: task.id, status: 'running', mode: 'prompt' };
	}
	let chat = task.sessionId ? registry.find(task.sessionId) : undefined;
	if (!chat && task.sessionId) {
		chat = await registry.open({
			clientId: `hub:${task.id}`,
			agentId: task.agent,
			domain: 'general',
			sessionId: task.sessionId,
		});
		wire(chat);
	}
	if (!chat) throw hubError('E_NO_SESSION', '任务还没有班次会话');
	// 重开 / 复用的会话都挂回同一套轮次钩子：`hub_send` 续跑的那一轮同样要记 activeMs；
	// 漏挂的会话会变成「在跑但没人记账」（activeMs 永远 0）。`prompt` 之前挂：`turn` 是同步 emit 的。
	attachSessionHooks(task, chat);

	const mode = input.mode ?? (chat.busy ? 'followUp' : 'prompt');
	let body = text;
	if (task.status === 'waiting') {
		// 恢复：回到 running（会话不重开，模型上下文还在）。
		// 断点摘要由系统注入——主脑会漏、会写错，恢复后的第一句必须自己带上现场。
		// K7 的代价：waiting 不占串行写槽，等待期间同一工作区可能已经有别的写任务在跑。
		// 恢复前现查一次：真有人写着就报冲突、任务继续等着（不改状态、不抢写），
		// 否则两个写任务会在同一个共享目录里同时改文件。
		if (task.isolation.write && task.isolation.mode === 'shared') {
			const holder = await serialWriter(task.workspaceId ?? null, task.id);
			if (holder) {
				throw hubError(
					'E_WORKSPACE_BUSY',
					`工作区 ${task.workspaceId ?? '（无）'} 上还有写任务 ${holder.id}（${holder.status}）在推进，先不恢复 ${task.id}：等它结束再 hub_send；要抢写就用 hub_cancel 它。`,
				);
			}
		}
		const now = Date.now();
		body = `${resumeBrief(task, now)}${text}`;
		// 续跑时清掉上一次的结论：它是「停在这里」的记录，不是这次的结果；
		// 同时重置收尾提醒，给 worker 一次重新收尾的机会。
		await transition(
			task.id,
			'running',
			{ error: null, result: null, nudgedAt: null },
			now,
			{ ref: 'resume', reason: `恢复（等待：${task.waitingFor ? `${task.waitingFor.by} 的 ${task.waitingFor.action}` : '未知'}）` },
		);
	}
	chat.prompt(body, mode).catch(() => undefined);
	return { taskId: task.id, status: 'running', mode };
}

/* ------------------------------ 暂停（P1：立即转 waiting） ------------------------------ */

export interface PauseInput {
	task: string;
	reason?: string;
}

/**
 * `hub_pause` 的回执（P1 新语义，spec §A.4 / §B#5）：暂停 = 立即 abort 当前轮并转
 * `waiting{by:'main', action:'send'}`。旧的三态回执（`PauseStatus` / 旧 `PauseResult` /
 * `settlePause` / 120s 超时 / turn-boundary）已随暂停计时模型一起删除——这里不是它们的
 * 复活：名字按 §B#5 的「新回执可改名」叫 `PauseReceipt`，形状只有
 * `{taskId, status:'waiting', waitingFor}`（P2 加工具层职责时再补 `cascade?`）。
 */
export interface PauseCascade {
	/** 被级联暂停的后代数（不含根任务）。 */
	tasks: number;
	/** 被级联暂停的后代 taskId（按发现顺序）。 */
	paused: string[];
	/** 看了但没动的后代数（已经 waiting / 终态 / 其它）。 */
	skipped: number;
}

export interface PauseReceipt {
	taskId: string;
	status: 'waiting';
	waitingFor: TaskWaitingFor;
	/** 有后代被级联暂停时给出（§A.4）；没有后代或都已是 waiting 时不带。 */
	cascade?: PauseCascade;
}

function humanTime(ms: number): string {
	const date = new Date(ms);
	const pad = (value: number) => String(value).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 恢复消息的断点摘要：末 3 条 history + 最后一次 report / decision 的标题与时间。
 * 由系统注入（不让主脑手写）：它看不到 worker 的 history，手写必漏。
 */
export function resumeBrief(task: Task, now = Date.now()): string {
	// 等待起点 = 最近一条进入 waiting 的 history（没有就用 updatedAt）。
	const waited = [...(task.history ?? [])].reverse().find((entry) => entry.s === 'waiting');
	const at = waited?.t ?? task.updatedAt ?? now;
	const reason = task.waitingFor?.reason?.trim() || '未说明';
	const history = (task.history ?? []).slice(-3).map((entry) => {
		const ref = entry.ref ? `(${entry.ref})` : '';
		return `${humanTime(entry.t)} ${entry.s}${ref}`;
	});
	const reversed = [...(task.history ?? [])].reverse();
	const lastReport = reversed.find((entry) => entry.s === 'reported' || String(entry.ref ?? '').startsWith('report'));
	const lastDecision = reversed.find((entry) => entry.by === 'main' || entry.by === 'user');
	const lines = [
		`【恢复】你在 ${humanTime(at)} 因「${reason}」暂停。`,
		`之前进度：${history.length ? history.join('；') : '（没有 history）'}。`,
	];
	if (lastReport) lines.push(`最后一次 report：${lastReport.ref ?? lastReport.s}（${humanTime(lastReport.t)}）。`);
	else if (lastDecision) lines.push(`最后一次 decision：${lastDecision.ref ?? lastDecision.s}（${humanTime(lastDecision.t)}）。`);
	lines.push('继续未完成的步骤，不要从头重做。');
	return `${lines.join('')}\n\n`;
}

/**
 * 暂停（P1 新语义）：running → `waiting{by:'main', action:'send'}`，**立即 abort 当前轮**
 * （保留会话与上下文，本轮 usage / 计时由轮次钩子结算）。
 *
 * 只接受 running；已经是「等主脑 send」的 waiting 幂等返回；queued 还没起会话
 * （没东西可停）→ E_PAUSE_STATE，让主脑改用 hub_cancel。其它状态同样是 E_PAUSE_STATE。
 *
 * 级联暂停（spec §A.4）：根任务暂停时 abort 其 running/queued 后代并全部转 waiting
 * （`waitingFor.ref = pausedBy=<根任务 id>`）；已是 waiting 的后代不动。恢复不自动级联。
 */
export async function pauseTask(input: PauseInput, caller: CanCaller): Promise<PauseReceipt> {
	const { registry } = deps();
	const task = await getTask(input.task);
	if (!task) throw hubError('E_NOT_FOUND', `任务不存在：${input.task}`);
	if (!can(principalOf(caller), 'pause', { task })) throw hubError('E_FORBIDDEN', '只能暂停自己派出的班次');
	if (task.status === 'waiting' && task.waitingFor?.by === 'main' && task.waitingFor?.action === 'send') {
		// 已经在等主脑恢复：幂等返回，不重复写事件。
		return { taskId: task.id, status: 'waiting', waitingFor: task.waitingFor };
	}
	if (task.status !== 'running') {
		throw hubError(
			'E_PAUSE_STATE',
			`任务 ${task.id} 当前是 ${task.status}${task.status === 'queued' ? '（还没起会话，要放弃请用 hub_cancel）' : ''}，只有 running 能暂停（恢复用 hub_send）。`,
		);
	}
	const reason = clip(String(input.reason ?? '').trim(), 200);
	// 立即 abort 当前轮（spec §A.4：不等安全点）；会话保留，模型上下文还在。
	const chat = task.sessionId ? registry.find(task.sessionId) : undefined;
	await chat?.abort?.().catch(() => undefined);
	const waitingFor: TaskWaitingFor = { by: 'main', action: 'send', ...(reason ? { reason } : {}) };
	const paused = await transition(
		task.id,
		'waiting',
		{ waitingFor },
		Date.now(),
		{ reason: reason || '主脑暂停' },
	);
	emitTask(paused, 'waiting');
	const cascade = await pauseDescendants(paused, reason);
	// 暂停必须腾出并发额度：waiting(send) 不再占 maxLive；顺带推一下串行队列。
	void pumpQueuedSerial().catch(() => undefined);
	return { taskId: task.id, status: 'waiting', waitingFor, ...(cascade ? { cascade } : {}) };
}

/**
 * 级联暂停后代：沿 `parent.taskId` 找到所有后代；只动 `running` / `queued` 的，
 * 已是 `waiting`（或 reported / 终态）的不动。`ref` 记 `pausedBy=<根任务 id>`。
 */
async function pauseDescendants(root: Task, reason: string): Promise<PauseCascade | undefined> {
	const { registry } = deps();
	const all = await listTasks({ limit: 1000 });
	const children = new Map<string, Task[]>();
	for (const item of all) {
		const parentId = item.parent.taskId;
		if (!parentId) continue;
		const bucket = children.get(parentId) ?? [];
		bucket.push(item);
		children.set(parentId, bucket);
	}
	const visited = new Set<string>([root.id]);
	const queue = [root.id];
	const descendants: Task[] = [];
	while (queue.length) {
		const current = queue.shift()!;
		for (const child of children.get(current) ?? []) {
			if (visited.has(child.id)) continue;
			visited.add(child.id);
			descendants.push(child);
			queue.push(child.id);
		}
	}
	const result: PauseCascade = { tasks: 0, paused: [], skipped: 0 };
	const ref = `pausedBy=${root.id}`;
	for (const descendant of descendants) {
		if (descendant.status !== 'running' && descendant.status !== 'queued') {
			result.skipped += 1;
			continue;
		}
		if (descendant.status === 'running') {
			const chat = descendant.sessionId ? registry.find(descendant.sessionId) : undefined;
			await chat?.abort?.().catch(() => undefined);
		}
		try {
			const waiting = await transition(
				descendant.id,
				'waiting',
				{
					waitingFor: {
						by: 'main',
						action: 'send',
						...(reason ? { reason } : {}),
						ref,
					},
				},
				Date.now(),
				{ by: 'system', ref, reason: `父任务 ${root.id} 暂停（级联）` },
			);
			emitTask(waiting, 'waiting');
			result.tasks += 1;
			result.paused.push(descendant.id);
		} catch {
			result.skipped += 1;
		}
	}
	return result.tasks || result.skipped ? result : undefined;
}

/** `cancelTask` 的返回：任务本身 + 级联统计（P2d2，可选字段，UI / 工具层用来显示「顺带停了几个」）。 */
export type CancelledTask = Task & { cascade?: CascadeResult };

/** 父任务还有未答子决策时不能收尾/验收（spec §E）：报错列出待答项。 */
async function pendingChildDecisions(taskId: string): Promise<string[]> {
	const [tasks, requests] = await Promise.all([
		listTasks({ limit: 1000 }),
		listRequests({ status: 'pending', limit: 200 }),
	]);
	return pendingDecisionsForTaskTree(taskId, tasks, requests).map((request) => `${request.id}（${request.question}）`);
}

/** 取消父任务时把它的 pending 决策一起清掉（级联取消子任务后也要清）。 */
async function clearPendingDecisionsForTree(rootId: string, reason: string): Promise<void> {
	const tasks = await listTasks({ limit: 1000 });
	const tree = new Set<string>([rootId]);
	let grew = true;
	while (grew) {
		grew = false;
		for (const task of tasks) {
			const parentId = task.parent.taskId;
			if (!parentId || tree.has(task.id) || !tree.has(parentId)) continue;
			tree.add(task.id);
			grew = true;
		}
	}
	// 级联取消按计划收集的任务可能不在 parent.taskId 链上：已经终态的请求方任务也一并清掉。
	for (const task of tasks) if (isTerminal(task)) tree.add(task.id);
	const requests = await listRequests({ status: 'pending', limit: 200 });
	for (const request of requests) {
		if (!request.from.taskId || !tree.has(request.from.taskId)) continue;
		await clearRequest(
			request.id,
			{ cause: 'task-ended', reason },
			{ sessionId: 'hub-cancel', kind: 'system' },
		).catch(() => undefined);
	}
}

/**
 * 取消：先 abort 再落状态；终态幂等返回，不重复写。
 *
 * 谁能取消：`can(principal, 'cancel', task)`——主脑全部；worker 只能取消自己派出的班次。
 * 孤儿清理由主脑的全局取消权 + 级联取消覆盖，不再单独维护孤儿判据。
 *
 * 落状态之后、pump 之前**级联取消**它派生出来的活（`cascade.ts`）：根任务被放弃时，
 * 它开出来的子计划里的班次不能变成孤儿继续烧钱。级联失败不回滚取消——根任务已经是
 * 终态，这里只是收拾残局，失败只写 stderr。
 */
export async function cancelTask(taskId: string, caller: CanCaller): Promise<CancelledTask> {
	const { registry } = deps();
	const task = await getTask(taskId);
	if (!task) throw hubError('E_NOT_FOUND', `任务不存在：${taskId}`);
	if (!can(principalOf(caller), 'cancel', { task })) {
		throw hubError('E_FORBIDDEN', '只能取消自己派出的班次：这个班次不是本会话派出的，不归你管');
	}
	if (isTerminal(task)) return task;
	const chat = task.sessionId ? registry.find(task.sessionId) : undefined;
	if (chat?.busy) await chat.abort().catch(() => undefined);
	const cancelled = await transition(task.id, 'cancelled', { error: null });
	chat?.setHubLocked?.(false);
	const cascade = await cascadeCancel(cancelled, 'hub_cancel', {
		stopSession: async (sessionId, abort) => {
			const target = registry.find(sessionId);
			if (!target) return;
			if (abort && target.busy) await target.abort().catch(() => undefined);
			target.setHubLocked?.(false);
		},
	}).catch((error) => {
		process.stderr.write(
			`[hub] 任务 ${cancelled.id} 的取消级联失败：${error instanceof Error ? error.message : String(error)}\n`,
		);
		return undefined;
	});
	await clearPendingDecisionsForTree(cancelled.id, `任务 ${cancelled.id} 已取消（${caller.sessionId}）`);
	void pumpQueuedSerial().catch(() => undefined);
	return cascade ? { ...cancelled, cascade } : cancelled;
}

/**
 * 心跳扫除（P1：预算扫除已删——预算模型随最小核心移除，spec §A.4）。
 * 现在每跳只做两件「盘上有、状态里没有」的对账：
 *   1. 用量：模型只在一轮结束时才写 usage，跑的时候主脑在 `hub_status` 里看不到在烧多少；
 *      这里直接问 `chat.stats()`，让用量变成真能看见的东西。
 *   2. 等审批：`cred_use` 挂着时任务仍是 `running`，主脑说不出「在等谁」——补 `waitingFor`。
 */
export async function sweepHubTimeouts(now = Date.now()): Promise<string[]> {
	const { registry, isApprovalPending } = deps();
	const timedOut: string[] = [];
	for (const task of await listTasks({ limit: 1000 })) {
		// 已终结的任务如果会话还开着，解锁让空闲回收重新生效（重开时会保守上锁）。
		if (isTerminal(task)) {
			if (task.sessionId) registry.find(task.sessionId)?.setHubLocked?.(false);
			continue;
		}
		const approvalPending = task.sessionId ? isApprovalPending(task.sessionId) : false;
		const current = await syncApprovalWait(task, approvalPending);
		await syncUsage(current, current.sessionId ? registry.find(current.sessionId) : undefined);
	}
	return timedOut;
}

/**
 * 等审批要能写进状态：`running` 但 `waitingFor{action:'decide', reason:'approval'}`，
 * 主脑的 hub_status / Hub 页才答得出「停在哪、为什么停、该谁动」。
 * 审批结束（点了 / 超时）把 waitingFor 清掉。只管 `running`：别把等待中的任务误清。
 */
async function syncApprovalWait(task: Task, pending: boolean): Promise<Task> {
	if (task.status !== 'running') return task;
	const waiting = task.waitingFor?.reason === 'approval';
	if (pending === waiting) return task;
	const patched = await patchTask(task.id, {
		waitingFor: pending ? { by: 'user', action: 'decide', reason: 'approval' } : null,
	}).catch(() => undefined);
	return patched ?? task;
}

/**
 * 把会话实时 stats 落进任务（K20）：**一次读、一次解释**，四项明细跟着总领一起写。
 * 没有可信数字就不写盘（返回的快照里 `total` 是 null，调用方自己决定要不要提示）。
 */
async function recordSessionUsage(
	taskId: string,
	stats: UsageStatsLike | null | undefined,
	now = Date.now(),
): Promise<UsageSnapshot> {
	const snapshot = usageSnapshot({ stats }, now);
	if (snapshot.total == null) return snapshot;
	await recordUsage(taskId, snapshot.total, Number(stats?.toolCalls), usageBreakdownOf(snapshot));
	return snapshot;
}

/**
 * 用量对账：`chat.stats()` 随时可调（不用等 settled），所以跑的过程中也能记账。
 * 写盘由 `recordUsage` 去重：数字没变就不落盘。
 */
async function syncUsage(task: Task, chat?: HubChat): Promise<Task> {
	if (task.status !== 'running' || !chat) return task;
	const snapshot = await recordSessionUsage(task.id, chat.stats?.()).catch(() => null);
	if (!snapshot || snapshot.total == null) return task;
	return (await getTask(task.id)) ?? task;
}

/** 等人推进的非终态状态：卡在这里久了就是「沉默」，要提醒。 */
/**
 * 等人推进的情形：等验收（`accept`）、挂住（`decide` / `fix`）、被重启打断（`resume`）。
 * 问 fold 的欠账，不列状态字面量——`exhausted`（欠 `budget`）不在这一档：它有决策卡在等人。
 */
function isAging(task: Task): boolean {
	return owes(task, 'accept', 'decide', 'fix', 'resume');
}
/** 满多久提醒。决策 aging 也是 30 分钟（`decisions-flow.ts`），两边保持一致。 */
export const TASK_AGING_MS = 30 * 60_000;
const agedTasks = new Set<string>();

/**
 * 任务 aging：决策有 aging，任务以前没有。
 *
 * `reported`（等验收）、`waiting`（等决定 / 等续跑）都是「停着但没人在看」的状态：
 * 主脑可能已经关了页面、也可能忘了这一单。这里在派活者收件箱里留一条 system 消息
 * （不叫醒），让它下一次发话时能看见。只提醒一次（内存去重；重启后再提醒一次可接受）。
 */
export async function ageTasks(now = Date.now()): Promise<string[]> {
	const nudged: string[] = [];
	for (const task of await listTasks({ limit: 1000 })) {
		if (!isAging(task)) continue;
		if (agedTasks.has(task.id)) continue;
		const since = task.endedAt ?? task.startedAt ?? task.createdAt;
		const waited = now - since;
		if (waited < TASK_AGING_MS) continue;
		// 长期进程里这个集合只增不减：任务多了就清一次（最多重复提醒一轮，无害）。
		if (agedTasks.size > 500) agedTasks.clear();
		agedTasks.add(task.id);
		const minutes = Math.round(waited / 60_000);
		const waiting = owes(task, 'accept')
			? '已经交卷，等你验收'
			: owes(task, 'resume')
				? '被重启打断，等续跑'
				: `停在等待（${task.error ?? '没写原因'}）`;
		await appendInbox(task.parent.sessionId, {
			v: 2,
			id: `msg-task-aging-${task.id}`,
			kind: 'system',
			seq: 0,
			at: now,
			taskId: task.id,
			agent: task.agent,
			text: `任务 ${task.id}（${task.agent}）${waiting}，已经 ${minutes} 分钟：hub_status 看现场，然后 accept / reject / hub_send 续跑 / hub_cancel。`,
		}).catch(() => undefined);
		nudged.push(task.id);
	}
	return nudged;
}

/** 队首换人后，把后面排队任务指向的「在等谁」更新掉。 */
async function refreshQueueHeads(workspaceId: string | null, holderId: string): Promise<void> {
	for (const task of await listTasks({ limit: 1000 })) {
		if (!isQueued(task)) continue;
		if ((task.workspaceId ?? null) !== workspaceId) continue;
		if (!task.isolation.write || task.isolation.mode !== 'shared') continue;
		if (task.isolation.blockedBy === holderId) continue;
		await patchTask(task.id, { isolation: { ...task.isolation, blockedBy: holderId } });
	}
}

/**
 * 兜底：排队任务该起却没起（重启、前一个被外部收掉、卡忙 `queue:true` 排下的）时，
 * 把每个有排队任务的工作区各推一次。卡忙的任务由 `pumpOne` 自己跳过（等卡空）。
 */
let sweepingQueues = false;

export async function pumpQueuedSerial(): Promise<string[]> {
	// 再入保护：pump 自己不会回头调这里，但收尾路径（report / cancel / pause / 超时 / 心跳）
	// 会同时来推，全量扫没必要叠着跑。
	if (sweepingQueues) return [];
	sweepingQueues = true;
	try {
		return await sweepQueues();
	} finally {
		sweepingQueues = false;
	}
}

async function sweepQueues(): Promise<string[]> {
	const queued = (await listTasks({ limit: 1000 })).filter((task) => isQueued(task));
	const started: string[] = [];
	for (const workspaceId of new Set(queued.map((task) => task.workspaceId ?? null))) {
		const id = await pumpSerialWorkspace(workspaceId).catch(() => null);
		if (id) started.push(id);
	}
	return started;
}

let ticker: NodeJS.Timeout | undefined;

/** 额外的一跳任务，由 `index.ts` 注入（本模块不能 import decisions-flow：那会成环）。 */
export interface HubTickJob {
	label: string;
	run: () => Promise<unknown>;
}

/**
 * 中枢心跳。默认只做本模块自己能做的事（超时扫除、串行队列补跑）；
 * 需要跨模块的跳（如决策自动清理 / aging）由调用方通过 `extraJobs` 注入。
 *
 * 2026-11-20 事故：这里曾经直接调用 `expireDecisions()` 却没 import（它在
 * decisions-flow.ts，而那个模块反过来 import 本模块，静态加 import 会成环）。
 * 于是启动 60 秒后第一次 tick 抛 ReferenceError，未捕获 → 整个进程退出，
 * `node --watch` 停在 "Waiting for file changes"，服务静默停摆。
 */
export function startHubTicker(intervalMs = 60_000, extraJobs: HubTickJob[] = []): void {
	if (ticker) return;
	ticker = setInterval(() => {
		void sweepHubTimeouts().catch((error) => {
			process.stderr.write(`[hub] 超时扫除失败：${error instanceof Error ? error.message : String(error)}\n`);
		});
		void pumpQueuedSerial().catch((error) => {
			process.stderr.write(`[hub] 串行队列补跑失败：${error instanceof Error ? error.message : String(error)}\n`);
		});
		for (const job of extraJobs) {
			// 回调抛同步异常（比如标识符不存在）时 Promise 链救不了，必须自己兜住。
			try {
				void Promise.resolve(job.run()).catch((error) => {
					process.stderr.write(
						`[hub] ${job.label}失败：${error instanceof Error ? error.message : String(error)}\n`,
					);
				});
			} catch (error) {
				process.stderr.write(
					`[hub] ${job.label}失败：${error instanceof Error ? error.message : String(error)}\n`,
				);
			}
		}
	}, intervalMs);
	ticker.unref?.();
}

export function stopHubTicker(): void {
	if (ticker) clearInterval(ticker);
	ticker = undefined;
}

export interface ReportInput {
	outcome?: TaskOutcome;
	did?: string;
	how?: string;
	pitfalls?: unknown;
	tools?: unknown;
	evidence?: unknown;
	lessons?: unknown;
	cost?: { tokens?: number; ms?: number };
}

function normalizeReport(input: ReportInput): TaskResult {
	const outcomes: TaskOutcome[] = ['done', 'partial', 'blocked', 'failed'];
	const outcome = outcomes.includes(input.outcome as TaskOutcome) ? (input.outcome as TaskOutcome) : 'done';
	const lessons = memoryList(input.lessons, 8, 2000);
	const result: TaskResult = {
		outcome,
		did: memoryText(input.did, 2000, '结论'),
		how: memoryText(input.how, 2000, '做法'),
		pitfalls: memoryList(input.pitfalls, 8, 200),
		tools: memoryList(input.tools, 20, 60),
		evidence: memoryEvidence(input.evidence),
		...(lessons.length ? { lessons } : {}),
	};
	if (!result.did) throw hubError('E_REPORT', 'did 不能为空：写清这次交付了什么');
	if (input.cost && (Number.isFinite(input.cost.tokens) || Number.isFinite(input.cost.ms))) {
		result.cost = {
			...(Number.isFinite(input.cost.tokens) ? { tokens: Number(input.cost.tokens) } : {}),
			...(Number.isFinite(input.cost.ms) ? { ms: Number(input.cost.ms) } : {}),
		};
	}
	return result;
}

function reportText(task: Task): string {
	const result = task.result;
	if (!result) return `[子任务 ${task.id} · ${task.agent} · ${task.status}]`;
	const lines = [`[子任务 ${task.id} · ${task.agent} · ${result.outcome}]`, `结论：${clip(result.did, 400)}`];
	if (result.how) lines.push(`做法：${clip(result.how, 300)}`);
	if (result.pitfalls.length) lines.push(`坑：${result.pitfalls.map((item) => clip(item, 80)).join('；')}`);
	if (result.evidence.length) lines.push(`证据：${result.evidence.slice(0, 4).map((item) => item.ref).join('；')}`);
	return lines.join('\n').slice(0, 800);
}

/** 记一次「已提醒收尾」；不改状态。 */
/**
 * 收尾：写记忆 → 改任务 → 进收件箱 → 解锁班次。
 *
 * 记忆先写：如果后面状态写失败，重试时按 taskId 去重，不会写两遍。
 * 不主动唤醒父会话（`followUp` 会替用户再花一轮，还容易形成自动循环）。
 */
export async function reportTask(
	input: ReportInput,
	caller: CanCaller & { taskId: string },
): Promise<{ taskId: string; status: TaskStatus; late?: boolean }> {
	const { registry, emit } = deps();
	const task = await getTask(caller.taskId);
	if (!task) throw hubError('E_NOT_FOUND', `任务不存在：${caller.taskId}`);
	if (!can(principalOf(caller), 'report', { task })) throw hubError('E_FORBIDDEN', '只能给自己的班次收尾');
	const result = normalizeReport(input);

	// 终态之后的迟到交卷（P4-1）：记下来、通知派活者，但不改状态。
	// 以前这里抛 E_TERMINAL，结果直接丢掉——人看到的还是取消前的旧结论。
	if (isTerminal(task)) {
		const late = await patchTask(task.id, {
			result: { ...(task.result ?? result), late: true },
		}).catch(() => undefined);
		await appendInbox(task.parent.sessionId, {
			v: 2,
			id: `msg-late-${task.id}-${Date.now()}`,
			kind: 'system',
			seq: 0,
			at: Date.now(),
			taskId: task.id,
			agent: task.agent,
			text: `迟到的交卷（任务已 ${task.status}）：${clip(result.did, 300)}`,
		}).catch(() => undefined);
		if (late) {
			emit('hub_task', { type: 'late_report', task: taskView(late) });
			return { taskId: late.id, status: late.status, late: true };
		}
		return { taskId: task.id, status: task.status, late: true };
	}

	const pendingChild = await pendingChildDecisions(task.id);
	if (pendingChild.length) {
		throw hubError(
			'E_STATE',
			`任务 ${task.id} 还有未答子决策：${pendingChild.join('、')}；先用 hub_answer / hub_forward 处理再收尾`,
		);
	}

	// 交卷 ≠ 验收（P4-1）：done/partial 交给 `hub_accept` 决定是否收尾；
	// failed 是 worker 自己认输（终态）；blocked 转 `waiting{by:'main', action:'decide'}`
	// （P1：等主脑决定续跑 / 收尾 / 取消，不再是公开状态）。
	const status: TaskStatus = result.outcome === 'failed' ? 'failed' : result.outcome === 'blocked' ? 'waiting' : 'reported';
	const now = Date.now();

	const chat = registry.find(caller.sessionId);
	// 交卷时把这一轮也结算掉：以前 turnStartedAt 一直挂着，activeMs 少算最后一轮，
	// 而且 reported / blocked 之后还在继续涨（activeMsOf 不看状态）。
	await endTurn(task.id, now).catch(() => undefined);
	const settled = (await getTask(task.id)) ?? task;
	const stats = chat?.stats?.();
	// 交卷快照也走统一入口（K20）：会话实时 stats 优先，没有就回退到盘上的任务用量。
	const snapshot = usageSnapshot({ stats, task: settled }, now);
	const breakdown = usageBreakdownOf(snapshot);
	const usage: TaskUsage =
		snapshot.total != null
			? {
					tokens: Math.round(snapshot.total),
					calls: Number(stats?.toolCalls) || settled.usage.calls,
					input: breakdown?.input ?? null,
					output: breakdown?.output ?? null,
					cacheRead: breakdown?.cacheRead ?? null,
					cacheWrite: breakdown?.cacheWrite ?? null,
				}
			: settled.usage;
	// 成本由平台自己填：worker 不传也有数，岗位记忆的 cost 字段才不会永远是空的。
	if (!result.cost && (usage.tokens != null || settled.activeMs > 0)) {
		result.cost = {
			...(usage.tokens != null ? { tokens: usage.tokens } : {}),
			...(settled.activeMs > 0 ? { ms: settled.activeMs } : {}),
		};
	}
	const preview: Task = { ...settled, status, result, endedAt: now, usage };

	const next = await commitTask({
		// 提交前必须成功的写入：失败时任务仍在 running，worker 可以重试。
		// inbox 按 message id 去重，重试不会写两遍。
		beforeCommit: async () => {
			// 经验账本不在这里写：只由 `transition` 在 accept→done / failed 终态单写者落账（§D.2）。
			await appendInbox(task.parent.sessionId, {
				v: 2,
				// report 用 task+outcome 拼 id：重投同一条时幂等，不会出现两份「done」。
				id: `msg-report-${task.id}-${result.outcome}`,
				kind: 'report',
				seq: 0,
				at: now,
				taskId: task.id,
				agent: task.agent,
				outcome: result.outcome,
				text: reportText(preview),
				evidence: result.evidence,
			});
		},
		commit: () =>
			transition(
				task.id,
				status,
				{
					result,
					error: result.outcome === 'failed' ? 'worker reported failure' : null,
					inboxedAt: now,
					usage,
					...(status === 'waiting'
						? { waitingFor: { by: 'main' as const, action: 'decide', reason: clip(result.did, 200) } }
						: {}),
				},
				now,
				// 交卷是干活那班的动作：事实层记 by=worker（系统自己迁移才是 system）。
				{ by: 'worker', ref: `report:${result.outcome}` },
			),
		// 提交后的通知：只记日志，不回滚（回滚会把已送达的报告再撤回）。
		afterCommit: (committed) => {
			chat?.setHubLocked?.(false);
			emit('hub_task', { type: 'reported', task: taskView(committed) });
			// 串行队列：这个写任务结束了，把同工作区排队最久的那个提上来。
			void pumpQueuedSerial().catch(() => undefined);
			// 叫醒是"顺手推一下"：不能阻塞 report，也不能因为父会话打不开就让收尾失败。
			void wakeSession(task.parent.sessionId, { agent: task.parent.agent, domain: task.parent.domain }).catch(
				(error) => {
					process.stderr.write(
						`[hub] 叫醒 ${task.parent.sessionId} 失败：${error instanceof Error ? error.message : String(error)}\n`,
					);
				},
			);
		},
	});
	if (next.internal) {
		return finishInternalReport(next, now, result);
	}
	return { taskId: next.id, status: next.status };
}

/**
 * internal 任务（系统内部班次）的收尾：
 *  - reported：校验压缩结果（hash / MEMORY.md）→ 成功推进水位线并 `system` 自动 accept → done；
 *    校验失败还原旧 MEMORY.md、任务落 failed（不推进水位线）；
 *  - blocked（waiting）：还原旧文件并落 failed（别停在那里等主脑）；
 *  - failed：`transition` 已还原旧文件，直接返回。
 */
async function finishInternalReport(
	task: Task,
	now: number,
	result: TaskResult,
): Promise<{ taskId: string; status: TaskStatus; late?: boolean }> {
	const emit = deps().emit;
	if (task.status === 'waiting') {
		await abortMemoryCompaction(task, 'internal 任务报告 blocked，放弃本轮');
		const failed = await transition(task.id, 'failed', { error: 'internal 任务报告 blocked', waitingFor: null });
		emit('hub_task', { type: 'failed', task: taskView(failed) });
		return { taskId: failed.id, status: failed.status };
	}
	if (task.status !== 'reported') return { taskId: task.id, status: task.status };
	const verdict = await finalizeMemoryCompaction(task, { now, success: result.outcome !== 'failed' });
	if (!verdict.ok) {
		const failed = await transition(
			task.id,
			'failed',
			{ error: `记忆压缩校验失败：${clip(verdict.reason ?? '未知原因', 300)}` },
			Date.now(),
			{ by: 'system', ref: 'memory-compaction:invalid' },
		);
		emit('hub_task', { type: 'failed', task: taskView(failed) });
		return { taskId: failed.id, status: failed.status };
	}
	try {
		const { runClosing } = await import('./closing.ts');
		const done = await runClosing(task.id, { historyBy: 'system' });
		return { taskId: done.id, status: done.status };
	} catch (error) {
		const failed = await transition(
			task.id,
			'failed',
			{ error: `internal 自动验收失败：${clip(error instanceof Error ? error.message : String(error), 300)}` },
			Date.now(),
			{ by: 'system', ref: 'memory-compaction:auto-accept' },
		);
		emit('hub_task', { type: 'failed', task: taskView(failed) });
		return { taskId: failed.id, status: failed.status };
	}
}

/**
 * 叫醒派活会话：在内存里就直接 wake；不在就按 parent.agent 重开一次再 wake。
 * 老任务没记 agent 时放弃自动叫醒——结果仍在 inbox，下次打开会话照常注入。
 */
export async function wakeSession(
	sessionId: string,
	info: { agent?: string | null; domain?: string | null; urgent?: boolean } = {},
): Promise<void> {
	const { registry, wire } = deps();
	let chat = registry.find(sessionId);
	if (!chat) {
		const agent = info.agent?.trim();
		if (!agent) return;
		chat = await registry.open({
			clientId: `hub:wake:${sessionId}`,
			agentId: agent,
			domain: info.domain?.trim() || 'general',
			sessionId,
		});
		wire(chat);
	}
	await chat.wake?.(info.urgent ? { urgent: true } : undefined);
}

/** 每个会话还剩几条没被排空的消息。消息是流：同一任务的两条 say 要算两条。 */
