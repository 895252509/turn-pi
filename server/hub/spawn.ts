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
	isActive,
	isFrozen,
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
import { activeMsOf, pausedMsOf } from './timer.ts';
import type {
	IsolationMode,
	Task,
	TaskBudget,
	TaskDelivery,
	TaskIsolation,
	TaskStage,
	TaskOutcome,
	TaskResult,
	TaskStatus,
	TaskUsage,
	TaskWaitingOn,
} from './task-store.ts';
import { bindWorktreeSession, getWorktree } from '../worktrees.ts';
import { getPlan, listPlans } from './plan-store.ts';
import type { HubPlan } from './plan-store.ts';
import { STEP_KINDS } from './plan-fold.ts';
import type { PlanStepKind } from './plan-fold.ts';
import { cascadeCancel } from './cascade.ts';
import type { CascadeResult } from './cascade.ts';
import { deps } from './contracts.ts';
import { emitTask, taskView } from './task-view.ts';
import { budgetEnforceEnabled, ensureExhaustedDecision, exhaustTask } from './budget.ts';
export { emitTask, taskView } from './task-view.ts';
export type { TaskView } from './task-view.ts';
import type { HubCard, HubChat } from './contracts.ts';
import { clip, hubError, positiveInt } from './util.ts';
import { taskPrompt } from './prompts.ts';
import type { PromptContext } from './prompts.ts';
import { handoffLines } from './handoff.ts';
import { randomBytes } from 'node:crypto';
import { CANCELLED_DID, SECRET_RE, appendMemoryEntry, memoryEvidence, memoryList, memoryText } from './memory.ts';
import { recordUnreportedAndMove } from './fork-merge.ts';
// 计量统一入口（K20）：`hub_status` / 越界报文 / 交卷快照都从这里取数，不再各自读 `task.usage`。
import { renderUsage, usageBreakdownOf, usageSnapshot } from './usage.ts';
import type { UsageSnapshot, UsageStatsLike } from './usage.ts';
import { commitTask } from './lifecycle.ts';
import { appendInbox, normalizeEvidence, upsertInboxEntry } from './inbox.ts';
import type { InboxEntry } from './inbox.ts';

/* ------------------------------ 纯判定 ------------------------------ */

/**
 * 单卡并发上限：**恒为 1**（P0b）。
 *
 * 不再读卡的 `maxActive`（只有 `maxActive = 0 = 不可激活` 还留着语义）：上限写在每张卡的 YAML 里，
 * 谁写个 2 就能把两个班次挤到一张卡上——上限不该是配置。要并行请 fork 一张临时卡
 * （fork / merge 生命周期尚未实现，判据见 `docs/plan_hub-card-fork-merge.md`）或换一张已有卡。
 */
const PER_CARD_CAP = 1;

export interface SpawnFacts {
	tasks: readonly Task[];
	parentSessionId: string;
	agent: string;
	/** 目标卡自己的 maxActive：**只用于 `maxActive = 0 = 不可激活`**，不再决定单卡并发（恒为 1）。 */
	agentMaxActive: number;
	depth: number;
	/** 这个任务只会排队、不起会话：不占全局并发额度。卡忙那道照查（见 `cardQueue`）。 */
	queueing?: boolean;
	/** 调用方显式 `queue: true`：卡忙时排队而不是报错（报文里的第二条出路）。 */
	cardQueue?: boolean;
}

export type SpawnDenial = { ok: false; code: 'depth' | 'live' | 'children' | 'agent-busy'; message: string };

/**
 * 卡忙报文：三条出路一次说清（fork / queue:true / 换卡），别让模型自己猜该等还是该换卡。
 * 和「工作区写锁忙」是两件事：后者排队（物理约束），前者必须显式选择。
 */
export function agentBusyMessage(agent: string, active: number): string {
	return (
		`岗位 ${agent} 已有 ${active} 个班次在跑（单卡恒 ${PER_CARD_CAP}，卡的 maxActive 不再放宽）：三条出路——` +
		'① fork 一张临时卡专门跑它（`fork:{from:<这张卡>}`，卡上最后一个任务收尾时自动把记忆合并回父卡）；' +
		'② 加 queue:true 显式排队，等这张卡空出来自动起；' +
		'③ hub_roster 换一张已有的卡'
	);
}

/**
 * 退役卡的派活报文：说清「它把活儿干完了、记忆在哪儿、下一单去哪儿」，不给「重试一下」的错路。
 * `mergedInto` 是父卡 id；老数据只有 `forkOf` 时退一步用它（同一个父卡）。
 *
 * 「记忆已经搬回父卡」这句现在由 `finalizeForkCard` 兜底：`retired` 只由它写，而它一定跑在
 * 搬家之后（`reconcileForkCards` 的偏序），所以看到 `retired` 就可以这么说。
 */
export function retiredMessage(card: HubCard): string {
	const parent = card.mergedInto ?? card.forkOf ?? null;
	return (
		`岗位 ${card.id} 已退役（retired）：它是临时卡，` +
		(parent ? `记忆已经合并回父卡 ${parent}` : '记忆已经合并回父卡') +
		'，不能再派活。' +
		(parent ? `要继续这个方向就去 hub_spawn agent:'${parent}'；` : '去 hub_roster 找它的父卡；') +
		'要并行请从父卡重新 fork 一张临时卡（不要复用退役卡）'
	);
}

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
	// 卡忙**始终**检查：工作区锁忙导致的排队（`queueing`）不能把「两个班次挤一张卡」变成合法。
	// `queue:true` 只是把「报错」换成「排队」，闸门本身一点不放宽。
	const sameAgent = live.filter((task) => task.agent === facts.agent).length;
	if (sameAgent >= PER_CARD_CAP && facts.cardQueue !== true) {
		return { ok: false, code: 'agent-busy', message: agentBusyMessage(facts.agent, sameAgent) };
	}
	return { ok: true };
}

/**
 * 等审批时**不算超时**：`cred_use` 挂着等人点，人睡一觉不该把任务判死。
 * 调用方传 `pendingApprovalSessionIds()` 的结果。
 */
export function isTaskTimedOut(
	task: Task,
	now = Date.now(),
	options: { approvalPending?: boolean } = {},
): boolean {
	if (task.exec !== 'running' || options.approvalPending) return false;
	// 只算模型真在跑的时间：等答案、等审批、停机都不该烧预算。
	return activeMsOf(task, now) > task.budget.maxMs;
}

/** 软预算：轮内停不了 provider 流，只能拦住下一次发话。 */
export function isTaskOverBudget(task: Task, extraTokens = 0): boolean {
	if (!task.budget.maxTokens) return false;
	return (task.usage.tokens ?? 0) + extraTokens > task.budget.maxTokens;
}

export interface SpawnCaller {
	sessionId: string;
	taskId: string | null;
	workspaceId: string | null;
	/** 派活者的卡 id / 领域；写进 parent，叫醒时用来重开父会话。 */
	agent?: string | null;
	domain?: string | null;
}

/**
 * 任务归属：`spawnTask` **只接收**归属，不再自己决定归属（P0b）。
 *
 *  - `{ planId, stepId }`：落在某个计划的某一步上（内部委派把父任务的这一对原样继承下去）；
 *  - `{ direct: true }`：显式声明「这次派活没有计划归属」（只有 agent 模块直开对话那一支用）。
 *
 * 「忘了传」是**类型错误**：运行期不再有「没给 planId 就自动建一个计划」的兜底。
 */
export type SpawnBinding = { planId: string; stepId: string } | { direct: true };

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
	/**
	 * 卡忙时排队而不是报错（默认 false = 当场报 `E_LIMIT_AGENT-BUSY` 并给三条出路）。
	 * 和 `allowShared` 不是一回事：`allowShared` 是无视工作区写锁，`queue` 是「等卡空出来」。
	 */
	queue?: boolean;
	/** 交付方式与流程位置；不传时按工作区/岗位自动判断，保持旧调用兼容。 */
	delivery?: TaskDelivery;
	stage?: TaskStage;
	budget?: Partial<TaskBudget>;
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
 * 步骤 kind ↔ 它能承载的任务 stage（`null` = 主脑自己的步骤，不接任务）。
 *
 * 为什么 review / investigate / verify / spike 都承载 `develop`：审核要动手跑命令（fetch 分支、
 * 在临时树里跑判据、读 diff、贴证据），它就是 **develop 形态**的任务，只是产出是结论不是代码；
 * 走 `merge` / `cleanup` 那两档 stage 才需要 base 共享目录和 git 权限。
 *
 * 旧的 `step.kind === stage` 逼出了「计划里写着 review，实际承载它的是一个叫 review-run 的
 * develop 假步骤」——计划和事实对不上，每审一轮还多一个假步骤。
 */
export const STEP_STAGE_ALLOWED: Record<PlanStepKind, TaskStage | null> = {
	dispatch: null,
	develop: 'develop',
	accept: null,
	merge: 'merge',
	cleanup: 'cleanup',
	review: 'develop',
	investigate: 'develop',
	verify: 'develop',
	spike: 'develop',
};

/**
 * kind ↔ stage 对照表的一句话版本：**由 `STEP_STAGE_ALLOWED` 派生，不手写**。
 *
 * 手写一份文案就等于偷偷多一份真相：改表不改文案没人红。分组顺序跟 `STEP_KINDS` 一致
 * （同一 stage 下的 kind 按值域顺序排），所以输出稳定、可以在回归里整串比对。
 */
export function stageTableText(): string {
	const byStage = new Map<TaskStage, PlanStepKind[]>();
	const unbound: PlanStepKind[] = [];
	for (const kind of STEP_KINDS) {
		const stage = STEP_STAGE_ALLOWED[kind];
		if (!stage) {
			unbound.push(kind);
			continue;
		}
		const list = byStage.get(stage);
		if (list) list.push(kind);
		else byStage.set(stage, [kind]);
	}
	const parts = [...byStage].map(([stage, kinds]) => `${kinds.join(' / ')} → stage=${stage}`);
	if (unbound.length) parts.push(`${unbound.join(' / ')} 由主脑自己做，不承载任务`);
	return parts.join('；');
}

/** `E_PLAN_STAGE` 的报文：先给这一步的可选值，再给整张对照表（表从 `STEP_STAGE_ALLOWED` 现算）。 */
function stageMismatchMessage(step: { id: string; kind: PlanStepKind }, stage: TaskStage): string {
	const allowed = STEP_STAGE_ALLOWED[step.kind];
	const allowedText = allowed ? `这一步的可选 stage：${allowed}` : '这一步由主脑自己执行，不承载任务（可选 stage：无）';
	return `步骤 ${step.id} 是 ${step.kind}，不能跑 ${stage} 任务：${allowedText}。kind ↔ stage 对照：${stageTableText()}`;
}

/**
 * 显式归属的校验，**不写计划、也不挑步骤**（P0b）：归属由调用方给，spawn 只核对它成立。
 *
 * 挑步骤以前是「默认绑第一个同 stage 未决步骤」——那是运行期推定：推错了任务照样跑，
 * 收尾时才发现绑错步。现在缺什么由 `resolveSpawnBinding` 一次报清，这里一步都不猜。
 */
async function validateSpawnBinding(
	binding: { planId: string; stepId: string },
	caller: SpawnCaller,
	facts: { delivery: TaskDelivery; stage: TaskStage },
): Promise<{ planId: string; stepId: string }> {
	const plan = await getPlan(binding.planId);
	if (!plan) throw hubError('E_PLAN_NOT_FOUND', `计划不存在：${binding.planId}`);
	if (plan.parentSessionId !== caller.sessionId) {
		throw hubError('E_FORBIDDEN', '只能绑定自己主脑会话的计划');
	}
	if (plan.close) {
		throw hubError(
			'E_PLAN_CLOSED',
			`计划 ${plan.id} 已关闭（${plan.close.outcome}）：不能往已关闭的计划派任务；要接着干请新开计划（supersedes 指过去）`,
		);
	}
	// 只拦终态（done / cancelled）；已关闭的更早一步按 `close` 拦，不在这里重复（:250）。
	// **blocked 必须放行**：`blocked` 是「计划还活着、只是卡住」，正是最该允许往里面派解阻塞任务的状态。
	// 步骤层本来就不拦 blocked 步（下面只拦 removed / done / skipped），计划层拦它等于多拦一层，
	// 会造出死锁：计划 blocked → 禁派活 → 产生不了 running 步 → `derivePlanStatus` 的 `&& !running` 永远成立。
	// 派进去后该步派生 running，计划就自动派生回 active，不需要谁去「解除 blocked」。
	if (plan.status === 'done' || plan.status === 'cancelled') {
		throw hubError('E_PLAN_STATE', `计划 ${plan.id} 已经是 ${plan.status}（终态），不能派新任务：要接着干请新开计划`);
	}
	if (plan.delivery !== facts.delivery) {
		throw hubError('E_PLAN_DELIVERY', `计划是 ${plan.delivery} 工作流，任务却是 ${facts.delivery}`);
	}
	const step = plan.steps.find((item) => item.id === binding.stepId);
	if (!step) throw hubError('E_PLAN_STEP_NOT_FOUND', `计划 ${plan.id} 没有步骤：${binding.stepId}`);
	// 不是「kind 等于 stage」：一个 kind 只承载一种 stage，但几种 kind 承载同一种 stage
	// （对照表见 `STEP_STAGE_ALLOWED`）。非法组合照样拒，报文要说清可选值。
	if (STEP_STAGE_ALLOWED[step.kind] !== facts.stage) {
		throw hubError('E_PLAN_STAGE', stageMismatchMessage(step, facts.stage));
	}
	// 已软删（P2）的步不再接收任务：它的判断 / 历史还在，但已经不在范围里了。
	if (step.removed) {
		throw hubError('E_PLAN_STEP_STATE', `步骤 ${step.id} 已被移除（${step.removed.reason}）：不能再往它派任务`);
	}
	if (step.status === 'done' || step.status === 'skipped') {
		// 不只说「不行」：终态步接不了活，得说清该往哪儿干（清单 #15，对齐 `:268` / `:98` 的写法）。
		// 注意这里**不能**建议 dropStep：已 done 的步删不了（`plan-store.ts` 报 `E_PLAN_STEP_DONE`），
		// 所以出路是「加新步承接」或「换一个还没终态的步」。
		throw hubError(
			'E_PLAN_STEP_STATE',
			`步骤 ${step.id} 已经是 ${step.status}，不能再派任务（这一步已收口，往里派活等于改写历史）；要接着干：` +
				`hub_plan update plan=${plan.id} step=${step.id} addStep={…} reason=… 加一步新的承接（已完成的步不能 dropStep），` +
				`或 hub_plan read plan=${plan.id} 看还有哪些未终态的步可以派`,
		);
	}
	return { planId: plan.id, stepId: step.id };
}

/** 计划里「未终态」的步骤（fold 出来的生效状态）：缺 stepId 时的候选清单。 */
async function openStepCandidates(plan: HubPlan): Promise<string[]> {
	return plan.steps.flatMap((step) => {
		if (step.status === 'done' || step.status === 'skipped') return [];
		return [`${step.id}（${step.kind} · ${step.status}）`];
	});
}

/**
 * 工具层参数 → 归属：**一次往返把缺的参数和候选说清**，绝不推定（P0b）。
 *
 *  - 没有 `planId`（又不声明 direct）→ `E_PLAN_REQUIRED`，报文列最近 3 个 active 计划；
 *  - 有 `planId` 没 `stepId` → `E_PLAN_STEP_REQUIRED`，报文列该计划所有未终态步骤；
 *  - 只有 `stepId` → `E_PLAN_STEP`（不知道是哪个计划）。
 *
 * 这里只读计划；能不能真绑由 `spawnTask` 的 `validateSpawnBinding` 再核一遍
 * （所有权 / 已关闭 / 交付方式 / stage，错误码沿用既有语义）。
 */
export async function resolveSpawnBinding(
	input: { planId?: string; stepId?: string },
	caller: SpawnCaller,
): Promise<SpawnBinding> {
	const planId = input.planId?.trim();
	const stepId = input.stepId?.trim();
	if (!planId) {
		if (stepId) throw hubError('E_PLAN_STEP', 'stepId 必须和 planId 一起给：只给 stepId 不知道绑到哪个计划');
		const plans = await listPlans({ parentSessionId: caller.sessionId, limit: 20 });
		const active = plans.filter((plan) => plan.status === 'active' && !plan.close).slice(0, 3);
		const listed = active.map((plan) => `${plan.id}（${clip(plan.goal.replace(/\s+/g, ' ').trim(), 60)}）`);
		throw hubError(
			'E_PLAN_REQUIRED',
			'派活必须写清归属：planId（+ stepId）没给，运行期不再自动建计划。' +
				(listed.length
					? `最近 ${listed.length} 个 active 计划：${listed.join('；')}`
					: '当前没有 active 计划：先 hub_plan create 再派活'),
		);
	}
	const plan = await getPlan(planId);
	if (!plan) throw hubError('E_PLAN_NOT_FOUND', `计划不存在：${planId}`);
	if (plan.close) {
		throw hubError(
			'E_PLAN_CLOSED',
			`计划 ${plan.id} 已关闭（${plan.close.outcome}）：不能往已关闭的计划派任务；要接着干请新开计划（supersedes 指过去）`,
		);
	}
	if (!stepId) {
		const open = await openStepCandidates(plan);
		throw hubError(
			'E_PLAN_STEP_REQUIRED',
			`计划 ${plan.id} 给了 planId 但没给 stepId（不再默认绑第一个未决步骤）：` +
				(open.length ? `未终态步骤：${open.join('；')}` : '这个计划没有未终态步骤'),
		);
	}
	return { planId: plan.id, stepId };
}

/**
 * 谁真占着工作区的串行写槽（K7）：只有「随时会接着写」的那几个状态。
 *
 *  - `running`：正在写；`waiting` / `blocked`：班次还在，一句 `hub_send` 就回 running；
 *  - **`paused` 不占槽**：冻结就是「这一轮停在这里等人」，再算它占着槽，槽就被永久钉死了
 *    —— 孙任务被冻时，主脑既不是派活者（`hub_send` / `hub_cancel` 都是 E_FORBIDDEN），
 *    谁也放不掉槽（实测 `t-mwyt6gmc-3c2a` 占着 `/workspace`）。
 *
 * 故意不直接用 `isLive`：那个判定回答的是「班次还在不在」（防重复派活，paused 必须是 true），
 * 跟「占不占写权」是两件事，合在一起写就必然出 K7。
 */
function holdsSerialSlot(task: Pick<Task, 'exec' | 'debt'>): boolean {
	return task.exec === 'running' || owes(task, 'answer', 'decide', 'fix');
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
	// 卡忙的排队任务不能被提上来：提上来就是把两个班次挤到同一张卡上（单卡恒 1，K18）。
	// 这里只**跳过**它、不报错，也不空转重试：pump 只在事件里跑（收尾 / 取消 / 超时 / 心跳），
	// 这张卡一空出来，下一次 pump 自然就把它提上去了——不会绕成死循环。
	const busyAgents = new Set(
		(await listTasks({ limit: 1000 })).filter((task) => occupiesSlot(task)).map((task) => task.agent),
	);
	// 共享目录的写任务必须按 FIFO：队首的卡忙就都别动（否则后来的会插队写同一棵树）。
	// 其余（worktree / 只读）各占各的目录，挑最早那个卡空着的提。
	const serialHead = scoped.find((task) => task.isolation.write && task.isolation.mode === 'shared');
	const next =
		serialHead && !busyAgents.has(serialHead.agent)
			? serialHead
			: scoped.find(
					(task) => !(task.isolation.write && task.isolation.mode === 'shared') && !busyAgents.has(task.agent),
				);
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
 * 超过上限就转 blocked 并在 `error` 留痕，等主脑 / 人决定，而不是逼 worker 报完成。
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

async function resumeAfterInterruptedTurn(task: Task, chat: HubChat, outcome: 'error' | 'aborted'): Promise<void> {
	const current = await getTask(task.id).catch(() => undefined);
	if (!current || current.status !== 'running') {
		resetInterruptedResume(task.id);
		return;
	}
	// 暂停请求优先：这一轮结束本来就要冻结，别用「继续工作」把暂停顶掉。
	if (current.pauseRequestedAt) return;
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
		const blocked = await transition(
			task.id,
			'blocked',
			{ error: reason },
			Date.now(),
			{ reason: `API 失败/异常中断自动续跑达上限 ${maxResumes} 次` },
		).catch(() => undefined);
		if (blocked) {
			emitTask(blocked, 'blocked');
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
			if (!latest || latest.status !== 'running' || latest.pauseRequestedAt) return;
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
	// 轮次结束：先结算这一轮，再消化暂停请求（安全点 = 这一轮的边界）。
	// 两步必须在同一个回调里串着做：分开注册时 endTurn 与 transition 会抢着写同一份快照。
	chat.on?.('settled', () => {
		void (async () => {
			const turned = sawTurn;
			sawTurn = false;
			const settled = await endTurn(task.id).catch(() => undefined);
			if (!turned && settled === false) {
				// 这一轮结束了却没有开着的轮次（`turn` 根本没记到）。
				// 终态 / 轮次边界冻结（`settlePause`）会在 `transition` 里先结算，那里 `endTurn`
				// 返回 false 是正常的，所以这两类不算「没测到」。
				const current = await getTask(task.id);
				if (current && !isTerminal(current)) {
					await markTimerUnhooked(task.id, 'settled 时 turn 一次都没记到（钩子没生效）').catch(() => undefined);
				}
			}
			await settlePause(task.id, { ref: 'turn-boundary' }).catch((error) => {
				process.stderr.write(
					`[hub] 暂停消化失败 ${task.id}：${error instanceof Error ? error.message : String(error)}\n`,
				);
			});
		})();
	});
	chat.on?.('settled', syncUsage);
	// 收尾兜底：模型可能直接答完就停，不调 hub_report。先提醒一次，再不行就交给人。
	// 只在**正常答完（completed）**且未收尾时催 hub_report；API 失败/异常中断（error/aborted）
	// 不是「忘了收尾」，走自动续跑（带退避与连续失败上限），不记 nudgedAt、不催报、不因此转 blocked。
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
				// 有暂停请求就别再催交卷了：这一次停顿是主脑要的，不是 worker 忘了收尾。
				if (current.pauseRequestedAt) return;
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
				// 提醒过还是没收尾：停在 blocked，让人在 Hub 里决定续跑还是取消。
				const blocked = await transition(task.id, 'blocked', { error: 'worker 未调用 hub_report' }).catch(
					() => undefined,
				);
				if (blocked) {
					emitTask(blocked, 'blocked');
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
 *  - 计划里这一步骤的验收判据（`step.criteria`：P3 起判断在 `step.acceptance`，判据在 `criteria`）；
 *  - 现场快照（`handoff.ts`，base / worktree / 上游的真实状态）。
 * 全部 best-effort：读不到就不注入，不能因为快照读不出来就派不出活。
 */
async function promptContext(task: Task): Promise<PromptContext> {
	const acceptance = await acceptanceOf(task).catch(() => undefined);
	const handoff = await handoffLines(task).catch(() => []);
	return {
		...(acceptance?.length ? { acceptance } : {}),
		...(handoff.length ? { handoff } : {}),
	};
}

async function acceptanceOf(task: Task): Promise<string[] | undefined> {
	if (!task.planId || !task.stepId) return undefined;
	const plan = await getPlan(task.planId).catch(() => undefined);
	return plan?.steps.find((step) => step.id === task.stepId)?.criteria;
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
	const mode: IsolationMode = reuseWorktree
		? 'worktree'
		: task.delivery === 'git' && task.stage === 'develop'
			? 'worktree'
			: 'shared';
	const isolation: TaskIsolation = {
		mode,
		reason: reuseWorktree ? `复用 worktree ${reuseWorktree}` : isolationReason(workspace, git, task.stage),
		write: wantsWrite,
		blockedBy: null,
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
		await bindWorktreeSession(chat.worktreeId, chat.sessionId, {
			planId: running.planId ?? undefined,
			stepId: running.stepId ?? undefined,
			taskId: running.id,
		}).catch((error) => {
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
	const context = await promptContext(running).catch((): PromptContext => ({}));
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
	const { readCard, listCards, forkCard, countAgents, patchCardMeta, workspaceInfo, isWriteTool, emit } = deps();

	let card: HubCard | undefined;
	if (input.fork) {
		if (input.agent) throw hubError('E_ARGS', 'agent 和 fork 只能二选一');
		// `description` 是 fork 的必填项：它是「为什么 fork、只做哪一件事」——没有它，临时卡
		// 会变成 roster 里一堆没人认识的岗位（fork 太便宜就会长草）。
		const description = String(input.fork.description ?? '').trim();
		if (!description) {
			throw hubError(
				'E_FORK',
				'fork 必须写 description：一句话说清「为什么 fork、只做哪一件事」（临时卡合并回父卡后，它就是这张卡的全部来历）',
			);
		}
		const from = String(input.fork.from ?? 'base').trim() || 'base';
		// `from` 从「只能是 base」放宽成任意已有卡：非 base 的 fork 出临时卡（`ephemeral`），
		// base 的 fork 出新岗位（`agent-cards.ts` 的口径：`base → domain` 永不合并回 base）。
		const parent = await readCard(from);
		// base 是内置原型：离线夹具里不落盘也要能 fork（旧行为不收紧）。
		if (!parent && from !== 'base') {
			throw hubError(
				'E_FORK',
				`未知岗位：${from}；先 hub_roster 看现有卡（按 domain / description 选），或从 base fork（fork:{from:'base', …}）`,
			);
		}
		if (parent?.retired) throw hubError('E_AGENT_RETIRED', retiredMessage(parent));
		// fork 深度限 1：父卡本身是临时卡（fork 出来的）就不能再 fork——临时工只做一件事，
		// 要更深的分化就改父卡或从 base 新建岗位（不会靠一层层 fork 长出一棵没人能管的树）。
		if (parent && (parent.ephemeral === true || parent.forkOf)) {
			throw hubError(
				'E_AGENT_FORK_DEPTH',
				`fork 深度限 1：${from} 本身就是 fork 出来的临时卡（forkOf=${parent.forkOf ?? '—'}），不能再 fork；` +
					'要做另一件事就把它合并回去（最后一个任务收尾会自动合），再从父卡 fork 一张新的',
			);
		}
		// 存活临时卡上限：`maxAgents=50` 太宽，没合的临时卡会默默堆成一堆。
		const liveEphemeral = (await listCards()).filter((item) => item.ephemeral === true && item.retired !== true).length;
		if (liveEphemeral >= HUB_LIMITS.maxEphemeral) {
			throw hubError(
				'E_AGENT_FORK_LIMIT',
				`存活临时卡已达上限（${HUB_LIMITS.maxEphemeral}）：先把手头的临时卡合并回去（最后一个任务收尾会自动合并），` +
					'或者继续用已有的卡；fork 不是并行的唯一办法',
			);
		}
		if ((await countAgents()) >= HUB_LIMITS.maxAgents) {
			throw hubError('E_AGENTS', `岗位总数已达上限（${HUB_LIMITS.maxAgents}），先合并或退役再 fork`);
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
				`未知岗位：${input.agent}；先 hub_roster 看现有卡（按 domain / description 选），` +
					'没有合适的再从 base fork（hub_spawn fork:{from:\'base\', …}）',
			);
		}
		// 退役的临时卡不能再派活：它已经把记忆合并回父卡，接着派只会把新的经验写进一张
		// 不会再被合并的卡里。报文指向父卡，不让人去「重启这张卡」。
		if (card.retired === true) throw hubError('E_AGENT_RETIRED', retiredMessage(card));
	}

	if (card.kind !== 'domain' && card.kind !== 'variant') {
		throw hubError('E_CARD', `${card.id} 是 ${card.kind}，不接任务（只有 domain / variant 能开班）`);
	}
	if (!(card.maxActive > 0)) {
		// 这是卡的配置，不是调用方参数：说清改哪里、或者换卡（清单 #15）。
		throw hubError(
			'E_CARD',
			`${card.id} 的 maxActive=0，不能开班：它的卡配置写着不可激活（runtime/agents/${card.id}/CARD.md 的 maxActive）；` +
				'要开班得把那张卡的 maxActive 改成 >0（或让主脑改），或者 hub_roster 换一张能开班的卡',
		);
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

	// 归属由调用方给（`SpawnBinding`）：spawn 只核对它成立，不挑步骤、也不建计划。
	// `{ direct: true }` = 明确声明没有计划归属（agent 模块直开对话那一支），任务 planId/stepId 留空。
	const bound = 'direct' in binding ? null : await validateSpawnBinding(binding, caller, { delivery, stage });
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
		// 卡忙（同一张卡已有 occupiesSlot 的任务）和「工作区写锁忙」是两件事：
		//  - 卡忙 → 当场报 E_LIMIT_AGENT-BUSY（报文给三条出路），除非调用方显式 queue:true；
		//  - 写锁忙 → 排队（物理约束，fork 也绕不过去，报文走 queued 分支）。
		const cardBusy = tasks.find((task) => occupiesSlot(task) && task.agent === card.id);
		const queueOnCard = Boolean(cardBusy) && input.queue === true;
		// 排队任务只占「每会话子数」，不占全局并发额度——它还没起会话。
		const limit = checkSpawnLimits({
			tasks,
			parentSessionId: caller.sessionId,
			agent: card.id,
			agentMaxActive: card.maxActive,
			depth,
			queueing: Boolean(blockedBy) || queueOnCard,
			cardQueue: input.queue === true,
		});
		if (!limit.ok) throw hubError(`E_LIMIT_${limit.code.toUpperCase()}`, limit.message);

		// 排队等谁：优先工作区写者（真的会挡住写盘），其次卡上那个班次（queue:true 才排队）。
		const waitFor = blockedBy ?? (queueOnCard ? cardBusy!.id : null);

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
			stage,
			planId: bound?.planId ?? null,
			stepId: bound?.stepId ?? null,
			workspaceId: workspace?.id ?? null,
			worktreeId: input.intoWorktree ?? null,
			isolation: {
				mode,
				reason: input.intoWorktree ? `复用 worktree ${input.intoWorktree}` : isolationReason(workspace, git, stage),
				write: wantsWrite,
				blockedBy: waitFor,
			},
			budget: input.budget,
		});

		// 临时卡落 `forkTaskId`：这个 id 建卡时还不知道（任务还没建），建完才能回写。
		// 写失败只记 stderr：卡上少了这个指针只是「查不到是哪一单 fork 的」，不该把派活卡死。
		if (card.ephemeral === true && patchCardMeta) {
			await patchCardMeta(card.id, { forkTaskId: task.id }).catch((error) => {
				process.stderr.write(
					`[hub] 临时卡 ${card.id} 写 forkTaskId 失败：${error instanceof Error ? error.message : String(error)}\n`,
				);
			});
		}

		if (waitFor) {
			await patchTask(task.id, {
				waitingOn: { kind: 'queue', ref: waitFor, owner: 'worker', since: Date.now() },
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
	caller: { sessionId: string },
): Promise<{ taskId: string; status: TaskStatus; mode: string }> {
	const { registry, wire } = deps();
	const task = await getTask(input.task);
	if (!task) throw hubError('E_NOT_FOUND', `任务不存在：${input.task}`);
	if (task.parent.sessionId !== caller.sessionId) throw hubError('E_FORBIDDEN', '只能给自己派出的班次发话');
	if (isTerminal(task)) throw hubError('E_TERMINAL', `任务已结束（${task.status}），不能再发话`);
	if (isTaskOverBudget(task) && budgetEnforceEnabled()) {
		throw hubError(
			'E_BUDGET',
			`任务 ${task.id} 已超出 token 预算（${renderUsage(usageSnapshot({ task }), { detail: true })}，上限 ${task.budget.maxTokens}），不能再发话：先用 hub_budget 加额度（或 wrap:true 只给收尾余量），然后再发话。`,
		);
	}
	const text = String(input.text ?? '').trim();
	if (!text) throw hubError('E_TEXT', '要发的内容不能为空');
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
	// 重开 / 复用的会话都挂回同一套轮次钩子：`hub_send` 续跑（interrupted / blocked）与
	// 暂停恢复的那一轮同样要记 activeMs；漏挂的会话会变成「在跑但没人记账」（activeMs 永远 0，
	// 而 `budget.ts` 又拿它判时间预算）。`prompt` 之前挂：`turn` 是同步 emit 的。
	attachSessionHooks(task, chat);

	const mode = input.mode ?? (chat.busy ? 'followUp' : 'prompt');
	let body = text;
	if (isFrozen(task)) {
		// 恢复：累加冻结时长，回到 running（会话不重开，模型上下文还在）。
		// 断点摘要由系统注入——主脑会漏、会写错，恢复后的第一句必须自己带上现场。
		// K7 的代价：paused 不占串行写槽，冻结期间同一工作区可能已经有别的写任务在跑。
		// 恢复前现查一次：真有人写着就报冲突、任务继续冻着（不改状态、不抢写），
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
		const reason = task.pauseReason?.trim() || '未说明';
		body = `${resumeBrief(task, now)}${text}`;
		// 冻结累计由 fold 从 `froze` / `thawed` 两行现算（不再由调用方传 pausedMs）：
		// 前端 `elapsed()` 读的是同一个值，两边不会各算一遍。
		await transition(
			task.id,
			'running',
			{
				pauseRequestedAt: null,
				pauseReason: null,
				waitingOn: null,
				error: null,
				result: null,
				nudgedAt: null,
			},
			now,
			{ ref: 'resume', reason: `恢复（暂停原因：${reason}）` },
		);
	} else if (owes(task, 'resume') || owes(task, 'decide', 'fix')) {
		// 续跑时清掉上一次的结论：它是「停在这里」的记录，不是这次的结果；
		// 同时重置收尾提醒，给 worker 一次重新收尾的机会。
		await transition(task.id, 'running', { error: null, result: null, nudgedAt: null });
	}
	chat.prompt(body, mode).catch(() => undefined);
	return { taskId: task.id, status: 'running', mode };
}

/* ------------------------------ 暂停（安全点冻结，P2d1） ------------------------------ */

export interface PauseInput {
	task: string;
	reason?: string;
}

/**
 * 回执状态（三态，**不是**状态机上的 `TaskStatus`）：只描述这一次 hub_pause 调用做了什么。
 *  - `pause-requested`：当场在跑 → 只写了请求，等这一轮结束（或超时）再冻结；
 *  - `paused`：当场没在跑 → 直接冻结（`ref=pause-request`）；
 *  - `already`：之前已经暂停 / 已经请求过 → 幂等返回，不重复注入、不改时间戳。
 */
export type PauseStatus = 'pause-requested' | 'paused' | 'already';

/**
 * `hub_pause` 的回执（K5）：调用方按字段判断「请求了没 / 冻了没 / 注入了没」，不用解析中文。
 * 两个时间戳一律取自任务 JSON 原值（`task-store.ts` 的 `pauseRequestedAt` / `pausedAt`），
 * 没有就是 `null` —— 别用 0 冒充（0 会被读成「1970 年冻过」）。
 */
export interface PauseResult {
	taskId: string;
	/** 回执三态：这一次调用做成了哪一件事（见 `PauseStatus`）。 */
	status: PauseStatus;
	/** 状态机上的任务状态（running / paused）：回执状态不能替代它。 */
	taskStatus: TaskStatus;
	/** true = 之前已经暂停 / 已经请求过（幂等：没重复注入、没重置超时）。 */
	already: boolean;
	/** 是否真的注入了「停止」指令（会话没在跑时直接冻结，不注入）。 */
	injected: boolean;
	/** 待消化的暂停请求时间戳；null = 没有未消化的请求。 */
	pauseRequestedAt: number | null;
	/** 真正冻结的时间戳；null = 当前不在冻结。 */
	pausedAt: number | null;
	/** 主脑给的暂停原因（任务 JSON 里的 `pauseReason`）；没写就省略。 */
	reason?: string;
}

/** 请求发出后这么久还没停稳 → abort（每次现读，测试能改）。 */
function pauseTimeoutMs(): number {
	return positiveInt(process.env.PI_HUB_PAUSE_TIMEOUT_MS, 120_000);
}

/** 一任务一个一次性定时器，不是新的常驻循环（ticker 已经够多了）。 */
const pauseTimers = new Map<string, NodeJS.Timeout>();

function clearPauseTimer(taskId: string): void {
	const timer = pauseTimers.get(taskId);
	if (timer) clearTimeout(timer);
	pauseTimers.delete(taskId);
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
	const at = task.pausedAt ?? now;
	const reason = task.pauseReason?.trim() || '未说明';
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
 * 系统消化暂停请求：running → paused。
 *
 * `ref` 说明停在哪一步：`turn-boundary`（这一轮正常结束，安全点）/ `pause-request`
 * （请求时本来就没在跑，直接冻结）/ `pause-timeout-abort`（等太久没停稳，abort 后冻结）。
 * 导出给「轮次结束」回调与测试用；状态只由这里写，主脑只写 `pauseRequestedAt`。
 */
export async function settlePause(taskId: string, meta: { ref: string; now?: number }): Promise<Task | null> {
	const now = meta.now ?? Date.now();
	clearPauseTimer(taskId);
	const task = await getTask(taskId);
	if (!task) return null;
	if (task.exec !== 'running' || !task.pauseRequestedAt) {
		// 5.1：请求还没消化任务就走了（worker 收到「停止」先 hub_report）。那一轮的边界不会再来，
		// 顺手清干净；不然 `done` 任务上永久挂着一个消化不掉的暂停请求。
		if (task.pauseRequestedAt) {
			await patchTask(taskId, { pauseRequestedAt: null, pauseReason: null }).catch(() => undefined);
		}
		return null;
	}
	const paused = await transition(
		taskId,
		'paused',
		{
			pauseRequestedAt: null,
			// 冻结后就不在等审批 / 等决策了：这些等待点属于「在跑」的那一轮，恢复后会重新对账。
			waitingOn: null,
		},
		now,
		{ ref: meta.ref },
	);
	emitTask(paused, 'paused');
	// 冻结必须腾出并发额度：paused 仍是 live，但不再占 maxLive；顺带推一下串行队列。
	// 全量扫（不只是自己的工作区）：`queue:true` 排下的任务可能在别的卡 / 别的目录等这张卡。
	void pumpQueuedSerial().catch(() => undefined);
	return paused;
}

/** 超时升级：到点还没停稳（`chat.busy` 仍为 true）就 abort，再落成 paused。 */
function schedulePauseTimeout(taskId: string): void {
	clearPauseTimer(taskId);
	const timer = setTimeout(() => {
		pauseTimers.delete(taskId);
		void (async () => {
			const task = await getTask(taskId).catch(() => undefined);
			if (!task || task.exec !== 'running' || !task.pauseRequestedAt) return;
			const chat = task.sessionId ? deps().registry.find(task.sessionId) : undefined;
			await chat?.abort().catch(() => undefined);
			await settlePause(taskId, { ref: 'pause-timeout-abort' }).catch((error) => {
				process.stderr.write(
					`[hub] 暂停超时升级失败 ${taskId}：${error instanceof Error ? error.message : String(error)}\n`,
				);
			});
		})();
	}, pauseTimeoutMs());
	timer.unref?.();
	pauseTimers.set(taskId, timer);
}

/**
 * 暂停 = 安全点冻结。语义定死的，别改：
 *  - 停在「当前工具调用返回后、下一次模型调用前」：**不 abort 正在进行的调用**（会留下半截产物）；
 *  - 会话不销毁：恢复用同一个 session，模型上下文还在；
 *  - 状态迁移仍由系统写：这里只写 `pauseRequestedAt` / `pauseReason`，`status` 还是 running。
 *
 * 只接受 running；paused 幂等返回「已经暂停」；queued 还没起会话（没东西可冻结）→ E_PAUSE_STATE，
 * 让主脑改用 hub_cancel。其它状态同样是 E_PAUSE_STATE。
 */
export async function pauseTask(input: PauseInput, caller: { sessionId: string }): Promise<PauseResult> {
	const { registry } = deps();
	const task = await getTask(input.task);
	if (!task) throw hubError('E_NOT_FOUND', `任务不存在：${input.task}`);
	if (task.parent.sessionId !== caller.sessionId) throw hubError('E_FORBIDDEN', '只能暂停自己派出的班次');
	if (isFrozen(task)) {
		// 已经冻着：幂等回执（status=already），时间戳原样带出，不重置、不重复注入。
		return pauseIdempotent(task);
	}
	if (isQueued(task)) {
		throw hubError(
			'E_PAUSE_STATE',
			`任务 ${task.id} 还没起会话（queued），没有可冻结的一轮；要放弃请用 hub_cancel。`,
		);
	}
	if (task.exec !== 'running') {
		throw hubError(
			'E_PAUSE_STATE',
			`任务 ${task.id} 当前是 ${task.status}，只有 running 能在安全点暂停（冻结后恢复用 hub_send）。`,
		);
	}
	if (task.pauseRequestedAt) {
		// 已经请求过、还在等这一轮停稳：幂等，不重复注入（重复 steer 会污染当前轮）。
		return pauseIdempotent(task);
	}
	const now = Date.now();
	const reason = clip(String(input.reason ?? '').trim(), 200) || null;
	// 只写请求，不改状态：改状态是系统消化的那一步。
	await patchTask(task.id, { pauseRequestedAt: now, pauseReason: reason });
	const chat = task.sessionId ? registry.find(task.sessionId) : undefined;
	if (!chat?.busy) {
		// 当前没在跑（两轮之间 / 会话不在内存）：不用等轮次边界，直接冻结。
		const frozen = await settlePause(task.id, { ref: 'pause-request', now });
		return {
			taskId: task.id,
			status: 'paused',
			taskStatus: frozen?.status ?? 'paused',
			already: false,
			injected: false,
			// 冻结后的原值：settlePause 清掉了请求标记、写上了 pausedAt。
			pauseRequestedAt: frozen?.pauseRequestedAt ?? null,
			pausedAt: frozen?.pausedAt ?? now,
			...(frozen?.pauseReason ? { reason: frozen.pauseReason } : {}),
		};
	}
	const stop =
		`主脑要求暂停（原因：${reason ?? '未说明'}）。立刻停止：不要再发起新的工具调用，` +
		'把已做完的部分和停在哪一步写清楚，结束本轮。';
	let injected = false;
	try {
		// steer = 插进当前轮，不 abort；中断正在进行的调用会留下半截产物。
		await sendToTask({ task: task.id, text: stop, mode: 'steer' }, caller);
		injected = true;
	} catch (error) {
		// 预算 / 文本等闸门不该把暂停卡死：仍然按超时升级处理（到点 abort）。
		process.stderr.write(
			`[hub] 暂停指令注入失败 ${task.id}：${error instanceof Error ? error.message : String(error)}\n`,
		);
	}
	schedulePauseTimeout(task.id);
	// 时间戳读回写入后的任务 JSON：回执里的是原值，不是这里的内存变量。
	const requested = await getTask(task.id);
	return {
		taskId: task.id,
		status: 'pause-requested',
		taskStatus: requested?.status ?? task.status,
		already: false,
		injected,
		pauseRequestedAt: requested?.pauseRequestedAt ?? now,
		pausedAt: requested?.pausedAt ?? null,
		...(requested?.pauseReason ? { reason: requested.pauseReason } : {}),
	};
}

/** 幂等回执（status=already）：时间戳全部取任务 JSON 原值，注入标记恒为 false（没有重复下发）。 */
function pauseIdempotent(task: Task): PauseResult {
	return {
		taskId: task.id,
		status: 'already',
		taskStatus: task.status,
		already: true,
		injected: false,
		pauseRequestedAt: task.pauseRequestedAt,
		pausedAt: task.pausedAt,
		...(task.pauseReason ? { reason: task.pauseReason } : {}),
	};
}

/** `cancelTask` 的返回：任务本身 + 级联统计（P2d2，可选字段，UI / 工具层用来显示「顺带停了几个」）。 */
export type CancelledTask = Task & { cascade?: CascadeResult };

/** 孤儿事实：两种成因分开记，文案各说各的（不给人留「父任务 id 是 null 但说父任务」的歧义）。 */
export type OrphanFacts =
	| {
			/** 派它的**任务**不会再被推进了。 */
			cause: 'parent-stopped';
			parentTaskId: string;
			parentStatus: TaskStatus | null;
	  }
	| {
			/** 派它的**会话**是同角色的另一个（`parent.taskId === null`）：没有父任务，会话自己没了。 */
			cause: 'session-only';
			parentTaskId: null;
			parentStatus: null;
			parentSessionId: string;
			parentAgent: string;
			taskId: string;
			taskStatus: TaskStatus;
	  };

/**
 * 主脑卡的 id：`server/agent-cards.ts` 固定用 `'main'` 解析 `runtime/mainAgent/CARD.md`。
 * 只有这个角色的会话之间可以互相收尸——执行岗位（`agent-docs` / `agent-turn-pi-core` …）
 * 各有自己的上级链路，跨会话派活仍按原规则（`E_FORBIDDEN`）。
 */
const ORCHESTRATOR_AGENT = 'main';

/**
 * 父任务「**不会再被推进**」的状态（K11 的孤儿判据）。
 *
 * 比 `isTerminal`（`done` / `failed` / `cancelled`，见 `task-store.ts` 的 `TERMINAL`）多算
 * **`interrupted`**：进程重启打断之后没人再推它，派活者会话也跟着没了——「A 崩了，B 谁管」
 * 恰恰是要堵的那个洞，所以不能只认终态（重启打断会记 `interrupted` + `ref=process-restart`，
 * 见 `docs/known-issues.md` 的 P12 / K10）。
 *
 * **`exhausted` 有意不算**：它还能被 `hub_budget` 加时推回 `running`，责任链没断；
 * 这时候提前把它的子任务判成孤儿，就等于在「爹可能又活过来」的时候放开取消权。
 * `reported` 同样不算：成果等着验收，人还要接着判。
 */
/**
 * 判据改成问 fold：落地了（`isTerminal`）或者被重启打断（欠 `resume`）都算「不会再被推进」。
 * 不再列状态字面量：`exhausted` / `reported` 天然不算（前者欠 `budget`、后者欠 `accept`）。
 */
function parentStopped(task: Task): boolean {
	return isTerminal(task) || owes(task, 'resume');
}

/**
 * 孤儿（K11）：派它的任务（或派它的那个**会话**）已经没了，可班次还活着。
 *
 * 现场一：主脑派 A，A 派 B；A `done` 收尾后 A 的会话结束，B 谁的话都不听——
 * `cancelTask` / `sendToTask` 都只认 `task.parent.sessionId`，主脑（不是 B 的派活者）
 * 对 B 只能吃 `E_FORBIDDEN`（实测 `t-mwyt6gmc-3c2a`）。
 *
 * 现场二（第三种形态）：**同一编排角色、不同会话**。`parent = { sessionId: '01a21c5e-…',
 * taskId: null, agent: 'main' }` —— 它不是孙任务，是另一个 `main` 会话（V1 实测时用
 * `POST /api/chat {agentId:'main'}` 造的驱动会话）派的活。那个会话结束后，任务同样谁也不管。
 *
 * 判据（只用盘上的事实，不猜）：
 *  - `parent.taskId` 非 `null`：这个班次是被某个**任务**派出去的，才会出现「爹先走了」；
 *    那个任务要么已经查不到（被清理 / 换过 runtime 目录），要么 `status` 在 `PARENT_STOPPED`
 *    里（`done` / `failed` / `cancelled` / `interrupted`）——父班次不会再动了，替它收尸的人也就没了；
 *  - `parent.taskId === null` 且 `parent.agent` 是**编排角色**（`main`）且 `parent.sessionId` 不是
 *    调用者：同角色的会话边界不跨人（`hub_cancel` 本来就只有编排卡能调），所以这种「会话直派、
 *    但派活会话不是本会话」的班次也算孤儿（成因 `session-only`）；
 *  - 其余 `parent.taskId === null`（本会话直派、或执行岗位自己的会话直派）**不算孤儿**：
 *    没有「派活者先走了」这条事实依据，守卫照旧（执行岗位的跨会话仍然 `E_FORBIDDEN`）。
 */
export async function orphanOf(task: Task, caller: { sessionId: string }): Promise<OrphanFacts | null> {
	const parentTaskId = task.parent.taskId;
	if (!parentTaskId) {
		// 第三种形态：没有父任务可查，只能从「谁派的」这条事实判——同一编排角色、不同会话。
		const parentAgent = task.parent.agent;
		const parentSessionId = task.parent.sessionId;
		if (parentAgent !== ORCHESTRATOR_AGENT) return null;
		if (!parentSessionId || parentSessionId === caller.sessionId) return null;
		return {
			cause: 'session-only',
			parentTaskId: null,
			parentStatus: null,
			parentSessionId,
			parentAgent,
			taskId: task.id,
			taskStatus: task.status,
		};
	}
	const parent = await getTask(parentTaskId).catch(() => undefined);
	if (parent && !parentStopped(parent)) return null;
	return { cause: 'parent-stopped', parentTaskId, parentStatus: parent?.status ?? null };
}

/** 孤儿的一句话提示（`hub_status` 单任务渲染用）：只说事实 + 给处置手段，不改任何状态。 */
export function orphanNote(orphan: OrphanFacts): string {
	if (orphan.cause === 'session-only') {
		// 这个形态**没有父任务**：说清了是「派活会话」，别让人去找一个不存在的 t-xxx。
		const sid = orphan.parentSessionId;
		const short = sid.length > 8 ? `${sid.slice(0, 8)}…` : sid;
		return `孤儿：派活会话 ${short} 不是本会话（同角色 ${orphan.parentAgent} 的另一个会话，任务 ${orphan.taskId} 已 ${orphan.taskStatus}），可以 hub_cancel 收尸`;
	}
	const parent = orphan.parentStatus ? `已 ${orphan.parentStatus}` : '已不存在';
	return `孤儿：父任务 ${orphan.parentTaskId} ${parent}（不归你管，但可以 hub_cancel 收尸）`;
}

/**
 * 取消：先 abort 再落状态；终态幂等返回，不重复写。
 *
 * 谁能取消：**自己派出的班次**，以及**孤儿**（K11，`orphanOf`）——派它的父任务不会再被推进
 * （`done` / `failed` / `cancelled` / `interrupted`，或已不在盘上），或者派它的会话是同角色的
 * 另一个 `main` 会话（`parent.taskId === null`，`session-only`），派活者会话跟着结束了，
 * 不收尸就没人能收。只放开取消：
 * `sendToTask` 仍然只认派活者（能收尸 ≠ 能接手指挥）。
 *
 * 落状态之后、pump 之前**级联取消**它派生出来的活（`cascade.ts`）：根任务被放弃时，
 * 它开出来的子计划里的班次不能变成孤儿继续烧钱。级联失败不回滚取消——根任务已经是
 * 终态，这里只是收拾残局，失败只写 stderr。
 */
export async function cancelTask(taskId: string, caller: { sessionId: string }): Promise<CancelledTask> {
	const { registry } = deps();
	const task = await getTask(taskId);
	if (!task) throw hubError('E_NOT_FOUND', `任务不存在：${taskId}`);
	if (task.parent.sessionId !== caller.sessionId && !(await orphanOf(task, caller))) {
		throw hubError(
			'E_FORBIDDEN',
			'只能取消自己派出的班次：这个班次不是本会话派出的，它的父任务还没结束，不归你管',
		);
	}
	if (isTerminal(task)) return task;
	// 取消会吞掉未结算的暂停：先把定时器收掉，别让超时升级再对一个已取消的任务动手。
	clearPauseTimer(task.id);
	const chat = task.sessionId ? registry.find(task.sessionId) : undefined;
	if (chat?.busy) await chat.abort().catch(() => undefined);
	const cancelled = await transition(task.id, 'cancelled', { error: null });
	chat?.setHubLocked?.(false);
	// 取消也是「收尾」：卡自己的 journal 先补一条（D10：没交卷也要有），再把整卡搬去父卡。
	// 兄弟任务各自走 `cascade.ts` 的同一条路；重复调用的幂等靠 `(taskId, outcome)`，不靠卡上的锚点。
	await recordUnreportedAndMove(cancelled, CANCELLED_DID);
	const cascade = await cascadeCancel(cancelled, 'hub_cancel', {
		stopSession: async (sessionId, abort) => {
			const target = registry.find(sessionId);
			if (!target) return;
			if (abort && target.busy) await target.abort().catch(() => undefined);
			target.setHubLocked?.(false);
		},
		clearPauseTimer,
	}).catch((error) => {
		process.stderr.write(
			`[hub] 任务 ${cancelled.id} 的取消级联失败：${error instanceof Error ? error.message : String(error)}\n`,
		);
		return undefined;
	});
	void pumpQueuedSerial().catch(() => undefined);
	return cascade ? { ...cancelled, cascade } : cancelled;
}

/**
 * 预算扫除：`cred_use` 挂着等审批时不算超时（人睡一觉不该把任务判死）。
 * **默认只记账**（`PI_HUB_BUDGET_ENFORCE=1` 才硬停）：越界写 `budgetFlags` + 首次越界发一条 inbox，
 * 不改状态、不 abort、不建卡。硬停模式维持旧行为：超时 / 超 token → `exhausted`
 * 并给用户建「加时 / 收尾 / 放弃」的决策卡；只 abort 不删会话，人还能打开看它跑到哪了。
 *
 * 顺带做两件「盘上有、状态里没有」的对账（每轮 60 秒）：
 *   1. 用量：模型只在一轮结束时才写 usage，跑的时候主脑在 `hub_status` 里看不到在烧多少；
 *      这里直接问 `chat.stats()`，让 token 预算变成真能生效的东西（而不是只拦下一次 hub_send）。
 *   2. 等审批：`cred_use` 挂着时任务仍是 `running`，主脑说不出「在等谁」——补 `waitingOn`。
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
		// 已经在等用户决定：只补建卡（建卡那次失败能自愈），不再重复停任务。
		if (owes(task, 'budget')) {
			await ensureExhaustedDecision(task).catch(() => undefined);
			continue;
		}
		const approvalPending = task.sessionId ? isApprovalPending(task.sessionId) : false;
		let current = await syncApprovalWait(task, approvalPending);
		current = await syncUsage(current, current.sessionId ? registry.find(current.sessionId) : undefined);
		const overTime = isTaskTimedOut(current, now, { approvalPending });
		// token 预算：软预算以前只能拦住「下一次 hub_send」，单轮长任务永远碰不到它。
		const overTokens = isTaskOverBudget(current);
		if (!overTime && !overTokens) continue;
		// 默认只记账（`PI_HUB_BUDGET_ENFORCE=1` 才硬停）：超预算不等于活该停下，
		// abort 掉正在产出的一轮代价比多烧几个 token 大得多。这里只把越界写进任务，
		// 首次越界给派活者一条 inbox —— 人想看的时候收件箱里有一句话，不用去翻日志。
		if (!budgetEnforceEnabled()) {
			await noteBudgetOverrun(current, { overTokens, overTime }, now).catch(() => undefined);
			continue;
		}
		if (overTokens && !overTime) {
			process.stderr.write(
				`[hub] 任务 ${current.id} 超出 token 预算（${renderUsage(usageSnapshot({ task: current }, now), { detail: true })} / 上限 ${current.budget.maxTokens}），停成 exhausted\n`,
			);
		}
		// 预算用尽不是失败：停成 exhausted，给用户一张「加时 / 收尾 / 放弃」的卡。
		const exhausted = await exhaustTask(current, now).catch(() => null);
		if (!exhausted) continue;
		void pumpQueuedSerial().catch(() => undefined);
		timedOut.push(current.id);
	}
	return timedOut;
}

/**
 * 只记账：预算越界时不动状态机、不 abort、不建卡，只写 `budgetFlags`。
 * 提示只发一次（`firstSeenAt` 已经存在就不再发）：sweep 每 60 秒一跳，重复提示就是刷屏。
 */
async function noteBudgetOverrun(
	task: Task,
	over: { overTokens: boolean; overTime: boolean },
	now = Date.now(),
): Promise<void> {
	const firstSeenAt = task.budgetFlags?.firstSeenAt ?? now;
	const alreadyNoticed = Boolean(task.budgetFlags?.firstSeenAt);
	await patchTask(task.id, {
		budgetFlags: {
			...(task.budgetFlags?.overTokens || over.overTokens ? { overTokens: true } : {}),
			...(task.budgetFlags?.overTimes || over.overTime ? { overTimes: true } : {}),
			firstSeenAt,
		},
	});
	if (alreadyNoticed) return;
	// 用量走统一入口（K20）：数字、四项明细、读取时刻一起给。
	// 这条报文只发一次（`firstSeenAt` 守卫，重复提示就是刷屏），所以它**天生是快照**：
	// 明写「首次越界那一刻」+ 指向 hub_status 看当前值，而不是让读的人把旧数字当现值。
	const snapshot = usageSnapshot({ task }, now);
	const used = snapshot.total == null ? '?' : String(Math.round(snapshot.total));
	const details = [
		over.overTokens ? `${used}/${task.budget.maxTokens} tokens` : '',
		over.overTime ? `${Math.round(activeMsOf(task, now) / 60_000)}/${Math.round(task.budget.maxMs / 60_000)} 分钟` : '',
	]
		.filter(Boolean)
		.join('、');
	await appendInbox(task.parent.sessionId, {
		v: 2,
		id: `msg-budget-flag-${task.id}`,
		kind: 'system',
		seq: 0,
		at: now,
		taskId: task.id,
		text: `任务「${clip(task.title || task.goal || task.id, 60)}」预算越界（${details}）：默认只记账、没停任务（PI_HUB_BUDGET_ENFORCE=1 才硬停）。要加额度用 hub_budget，要收尾用 hub_accept / hub_cancel。\n用量快照（首次越界那一刻，at=${snapshot.at}）：${renderUsage(snapshot, { detail: true })}。之后 token 还会涨，当前值以 hub_status 为准（同一个计量入口，带读取时刻）。`,
	}).catch(() => undefined);
}

/**
 * 等审批要能写进状态：`running` 但 `waitingOn=approval`，主脑的 hub_status / Hub 页
 * 才答得出「停在哪、为什么停、该谁动」。审批结束（点了 / 超时）把 waitingOn 清掉。
 * 只管 `running`：别把收尾等决策、等子任务的 waitingOn 误清。
 */
async function syncApprovalWait(task: Task, pending: boolean): Promise<Task> {
	if (task.exec !== 'running') return task;
	const waiting = task.waitingOn?.kind === 'approval';
	if (pending === waiting) return task;
	const patched = await patchTask(task.id, {
		waitingOn: pending ? { kind: 'approval', owner: 'user', since: task.waitingOn?.since ?? Date.now() } : null,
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
	if (task.exec !== 'running' || !chat) return task;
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
 * `reported`（等验收）、`blocked` / `interrupted`（等续跑）都是「停着但没人在看」的状态：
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
				: `停在 blocked（${task.error ?? '没写原因'}）`;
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
 * 需要跨模块的跳（如决策过期扫描）由调用方通过 `extraJobs` 注入。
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

export interface SayInput {
	text: string;
	notify?: 'later' | 'now';
	evidence?: unknown;
}

export interface SayResult {
	id: string;
	taskId: string;
	/** 命中了限频窗口，并被合并进上一条。 */
	merged: boolean;
	/** 实际生效的通知方式（`now` 配额用完会降级成 `later`）。 */
	notify: 'later' | 'now';
}

/** 每任务 1 条 / 窗口；窗口内的新内容合并进同一条（保留最新 + 计数）。 */
const sayWindows = new Map<string, { id: string; at: number; count: number }>();
/** `now` 配额：每任务最多叫醒父会话 N 次，用完自动降级成 later。 */
const nowUsed = new Map<string, number>();

/**
 * 执行者 → 派活者的非阻塞消息：进父会话 inbox，默认不叫醒。
 * 不写记忆、不动任务状态：它不是交卷。
 */
export async function sayToTask(
	input: SayInput,
	caller: { sessionId: string; taskId: string | null },
): Promise<SayResult> {
	const task = caller.taskId ? await getTask(caller.taskId) : undefined;
	if (!task) throw hubError('E_NO_TASK', '先有任务才能 hub_say：它只能发给派你活的会话');
	if (task.sessionId && task.sessionId !== caller.sessionId) {
		throw hubError('E_FORBIDDEN', '只能给自己的班次发消息');
	}
	const text = clip(String(input.text ?? '').trim(), 500);
	if (!text) throw hubError('E_TEXT', '要说的话不能为空');
	if (SECRET_RE.test(text)) throw hubError('E_SECRET', '消息里像是密钥，先删掉再发');
	const evidence = normalizeEvidence(input.evidence);
	const now = Date.now();
	const window = sayWindows.get(task.id);

	let entry: InboxEntry;
	let merged = false;
	if (window && now - window.at < HUB_LIMITS.sayMinInterval) {
		merged = true;
		window.count += 1;
		entry = {
			v: 2,
			id: window.id,
			kind: 'say',
			seq: 0,
			at: now,
			taskId: task.id,
			agent: task.agent,
			text,
			merged: window.count,
			...(evidence.length ? { evidence } : {}),
		};
		await upsertInboxEntry(task.parent.sessionId, entry);
	} else {
		entry = {
			v: 2,
			id: `msg-say-${now.toString(36)}-${randomBytes(2).toString('hex')}`,
			kind: 'say',
			seq: 0,
			at: now,
			taskId: task.id,
			agent: task.agent,
			text,
			...(evidence.length ? { evidence } : {}),
		};
		await appendInbox(task.parent.sessionId, entry);
		sayWindows.set(task.id, { id: entry.id, at: now, count: 1 });
	}

	let notify: 'later' | 'now' = input.notify === 'now' ? 'now' : 'later';
	if (notify === 'now') {
		const used = nowUsed.get(task.id) ?? 0;
		if (used >= HUB_LIMITS.nowQuota) notify = 'later';
		else nowUsed.set(task.id, used + 1);
	}
	if (notify === 'now') {
		void wakeSession(task.parent.sessionId, { agent: task.parent.agent, domain: task.parent.domain }).catch(
			() => undefined,
		);
	}
	return { id: entry.id, taskId: task.id, merged, notify };
}

export interface ReportInput {
	outcome?: TaskOutcome;
	did?: string;
	how?: string;
	pitfalls?: unknown;
	tools?: unknown;
	evidence?: unknown;
	cost?: { tokens?: number; ms?: number };
}

function normalizeReport(input: ReportInput): TaskResult {
	const outcomes: TaskOutcome[] = ['done', 'partial', 'blocked', 'failed'];
	const outcome = outcomes.includes(input.outcome as TaskOutcome) ? (input.outcome as TaskOutcome) : 'done';
	const result: TaskResult = {
		outcome,
		did: memoryText(input.did, 2000, '结论'),
		how: memoryText(input.how, 2000, '做法'),
		pitfalls: memoryList(input.pitfalls, 8, 200),
		tools: memoryList(input.tools, 20, 60),
		evidence: memoryEvidence(input.evidence),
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
	caller: { sessionId: string; taskId: string },
): Promise<{ taskId: string; status: TaskStatus; late?: boolean }> {
	const { registry, emit } = deps();
	const task = await getTask(caller.taskId);
	if (!task) throw hubError('E_NOT_FOUND', `任务不存在：${caller.taskId}`);
	if (task.sessionId !== caller.sessionId) throw hubError('E_FORBIDDEN', '只能给自己的班次收尾');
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

	// 交卷 ≠ 验收（P4-1）：done/partial 交给 `hub_accept` 决定是否收尾；
	// blocked/failed 是 worker 自己认输，仍然是终态。
	const status: TaskStatus =
		result.outcome === 'blocked' ? 'blocked' : result.outcome === 'failed' ? 'failed' : 'reported';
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
		// journal 按 taskId+outcome 去重，inbox 按 message id 去重，重试不会写两遍。
		beforeCommit: async () => {
			// 记忆只记「真正结束」的失败/阻塞；正常交卷的记忆在验收通过时写（P4-5），
			// 打回的稿子不该进岗位记忆。
			if (result.outcome === 'blocked' || result.outcome === 'failed') await appendMemoryEntry({
				v: 1,
				ts: now,
				taskId: task.id,
				agent: task.agent,
				workspaceId: task.workspaceId,
				outcome: result.outcome,
				did: result.did,
				how: result.how,
				pitfalls: result.pitfalls,
				tools: result.tools,
				evidence: result.evidence,
				...(result.cost ? { cost: result.cost } : {}),
			});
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
	return { taskId: next.id, status: next.status };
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
