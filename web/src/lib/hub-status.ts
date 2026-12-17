/**
 * 中枢页的标签表与纯派生（0.3.0 清单 #8 #10 #11 #13 #14）。
 *
 * 为什么单独一个文件：这些判断要能被 `scripts/check-web-hub-ui.mjs` 直接 import 对数，
 * 而不是只能靠读 JSX 文本猜。**零依赖**：不 import 任何模块（node 22 剥类型后直接可跑）。
 *
 * 真相在服务端：这 7 个名字是 fold 的**公开状态**（`server/hub/task-fold.ts` 的
 * `TASK_SITUATIONS`），**不落盘**。`closing` / `interrupted` 是内部布尔标记（不是状态词）：
 *  - **状态词只说「停在哪」，不说「该谁动手」**；「等谁」由 `waitingFor.by` 算
 *    （`web/src/lib/hub-debt.ts` 的 `debtLabel`，任务徽标读它）；
 *  - 页面不许按这里的词猜归属，也不许拿词当分支键（`scripts/check-web-hub-debt.mjs` 有反向断言）。
 *
 * 这里少一个值，页面上就会出现生英文的状态 —— 回归脚本会拿服务端的状态值域逐值比对。
 */

/**
 * 公开状态 → 中文状态词：必须覆盖服务端 `TASK_SITUATIONS` 的**全部** 7 个值。
 *
 * 旧模型的 paused / blocked / exhausted / closing / interrupted 都收敛进了 `waiting` +
 * `waitingFor`（或内部标记）；细分文案由 `hub-debt.ts` 的 `debtLabel` 按 `waitingFor` 给。
 */
export const TASK_STATUS_LABELS: Record<string, string> = {
	// 等系统起会话：没有会话可动。
	queued: '排队',
	// 干活的那班该动手（收尾中的任务公开状态也是 running，徽标由 closing 标记细分）。
	running: '在跑',
	// 等某方发话：细分为 等恢复(send) / 等答案(answer) / 等决定(decide) / 等补齐(fix) / 等系统续跑(interrupted)。
	waiting: '等待中',
	// 已交卷待验收：等直接派发会话验收（也不许归档，见 archiveBlockingTask）。
	reported: '待验收',
	// 落地：不欠任何人。
	done: '完成',
	failed: '失败',
	cancelled: '已取消',
};

/**
 * 服务端出现前端还不认识的**新**状态时的兜底：只写中文，不把机器 token 直接放到屏幕上
 * （原文放进 `statusHint` 的 title，给排查的人看）。
 */
export const UNKNOWN_STATUS_LABEL = '未识别状态';

export function statusLabel(status: string | null | undefined): string {
	if (!status) return '状态未知';
	return TASK_STATUS_LABELS[status] ?? UNKNOWN_STATUS_LABEL;
}

/** 未知状态的原文：只在 `title` 里出现，正文仍然是一句中文。 */
export function statusHint(status: string | null | undefined): string | undefined {
	if (!status || TASK_STATUS_LABELS[status]) return undefined;
	return `服务端返回的状态：${status}（前端还没有标签）`;
}

/** `waitingFor` 的形状（服务端 `server/hub/task-fold.ts` 的 `TaskWaitingFor`；字段全可缺省以防旧快照）。 */
export interface HubWaitingFor {
	by?: string;
	action?: string;
	reason?: string | null;
	ref?: string | null;
	/** 进入等待的时刻（服务端 fold 现算）；UI 拿它算「已等多久」。 */
	since?: number | null;
}

/** `waitingFor.by` → 中文主语；不认识的 by 说不认识，不猜。 */
function waitingBy(by: string): string {
	switch (by) {
		case 'main':
			return '主脑';
		case 'user':
			return '你';
		case 'system':
			return '系统';
		case 'worker':
			return '执行者';
		case '':
			return '未知对象';
		default:
			return `未知对象（${by}）`;
	}
}

/**
 * `waitingFor` 的一句中文（清单 #10）：既说「等谁」也说「等什么」，
 * 未知 action / by 都有兜底 —— 不能让这一格变成空白或生英文。
 *
 * 与 `hub-debt.ts` 的分工：`waitingLabel` 说「等谁 · 在等什么」（细节），
 * `debtLabel` 说「该谁动手」（归属 + 下一步）。两者都由服务端下发，不互相推导。
 * `reason` 由组件的 `waitingLine` 拼进同一行；纯函数只负责 who + action。
 */
export function waitingLabel(waiting: HubWaitingFor | null | undefined): string | null {
	if (!waiting) return null;
	const action = String(waiting.action ?? '');
	const who = waitingBy(String(waiting.by ?? ''));
	switch (action) {
		case 'send':
			return `等${who}恢复（hub_send 一句就能续）`;
		case 'answer':
			return `等${who}答题`;
		case 'decide':
			return `等${who}决定`;
		case 'fix':
			return `等${who}补齐材料`;
		case 'resume':
			return '等系统续跑';
		case 'merge':
			return '等收尾合并';
		case 'cleanup':
			return '等收尾清理';
		default:
			if (action) return `未知等待原因（${action}）`;
			return waiting.by ? `等${who}` : '等待中（未知原因）';
	}
}

/** 首屏三态（清单 #8）：`snapshot` 还没到 ≠ 没有数据。 */
export type HubLoadState = 'loading' | 'error' | 'ready';

/** 有错误就报错；没快照就是「正在读取」；有快照才是「读完了，可以按空/非空渲染」。 */
export function hubLoadState(snapshot: unknown, error: string | null): HubLoadState {
	if (error) return 'error';
	if (snapshot == null) return 'loading';
	return 'ready';
}

/** 首屏 / 刷新时的加载文案：**不能**和空状态共用（「还没有任务」是结论，不是过程）。 */
export const HUB_LOADING_TEXT = '正在读取中枢状态…';

/**
 * 收件箱列表的行数（清单 #13）：审批 + 有结果的任务。
 *
 * 徽标必须数「列表里真有的行」，否则会出现「徽标 3、列表里一条都找不到」。
 * `unread` 是**未读消息条数**（`countInbox`），那些消息在父会话里读，不属于这个列表，
 * 所以它只作为一句说明出现在收件箱里，不进徽标。
 */
export function inboxEntryCount(input: {
	approvals: readonly unknown[];
	tasks: readonly { final?: string | null }[];
}): number {
	return input.approvals.length + input.tasks.filter((task) => Boolean(task.final)).length;
}

/** 决策批次里能算出来的事实：总数 / 待答 / 已答。**只来自这次响应**，不跨请求猜。 */
export interface DecisionBatchCounts {
	total: number;
	pending: number;
	answered: number;
	/** 响应里真的有已答的题（`/api/hub` 目前只给 pending，所以正常恒为 false）。 */
	partial: boolean;
}

export function decisionBatchCounts(batch: readonly { status?: string | null }[]): DecisionBatchCounts {
	const total = batch.length;
	const pending = batch.filter((item) => item.status === 'pending').length;
	return { total, pending, answered: total - pending, partial: pending < total };
}

/**
 * 批次标题（清单 #14）：不写「已答 x/N」，除非响应里真有已答的题。
 * 只有 pending 时说明的是「全部待答」—— 这是能诚实验证的话，而不是恒为 0 的假数字。
 */
export function decisionBatchHeadline(counts: DecisionBatchCounts): string {
	if (counts.total <= 1) return `${counts.total} 题`;
	if (!counts.partial) return `${counts.total} 题 · 全部待答`;
	return `${counts.total} 题 · 待答 ${counts.pending} 题`;
}

/** 部分已答时才提「已提交的部分不会被重复发送」；全部待答时这句话没有意义。 */
export function decisionBatchPartialNote(counts: DecisionBatchCounts): string | null {
	return counts.partial ? '已提交的部分不会被重复发送' : null;
}

/**
 * 有「续跑」入口吗：还没落地、有会话，并且当前确实停在可恢复的等待（`waitingFor.action !== 'answer'`）。
 *
 * 新模型（spec §B#3）：`waiting` 且 `action=answer` 的任务只能走 `hub_answer` /
 * `hub_forward`，`hub_send` 会直接拒绝 `E_STATE`；running / reported / queued 也不需要
 * 「续跑」按钮。旧服务没给 `status`（只有 final/sessionId）时不猜，不显示入口。
 */
export function canResumeTask(task: {
	status?: string | null;
	waitingFor?: HubWaitingFor | null;
	/** 服务端 fold 的落地结果（`TaskView.final`）；null = 还没落地。 */
	final?: string | null;
	sessionId?: string | null;
}): boolean {
	if (task.final || !task.sessionId) return false;
	if (task.status !== 'waiting') return false;
	return task.waitingFor?.action !== 'answer';
}

/**
 * 有「暂停」入口吗：只有 `running` 能暂停（`hub_pause` 立即 abort 当前轮并转
 * `waiting{by:'main', action:'send'}`；收尾流水线在跑时不打断）。与服务端
 * `server/hub/spawn.ts` 的 `pauseTask` 同口径。
 */
export function canPauseTask(task: {
	status?: string | null;
	closing?: boolean | null;
	final?: string | null;
}): boolean {
	if (task.final) return false;
	if (task.closing === true) return false;
	return task.status === 'running';
}

/**
 * 能取消吗：还没落地即可；收尾流水线在跑（closing）或等系统续跑（interrupted）时取消会和
 * 服务端动作打架，置灰。与 `server/hub/task-fold.ts` 的 `canCancel` 同一口径（服务端是唯一真相）。
 */
export function canCancelTask(task: {
	/** 服务端 fold 的落地结果（`TaskView.final`）；null = 还没落地。 */
	final?: string | null;
	closing?: boolean | null;
	interrupted?: boolean | null;
}): boolean {
	if (task.final) return false;
	if (task.closing === true || task.interrupted === true) return false;
	return true;
}

/** 显式清单步骤的展示状态：未开始 / 进行中 / 完成 / 已取消。 */
export type PlanChecklistStatus = 'todo' | 'doing' | 'done' | 'cancelled';

/** 步骤状态词：显式清单的四个展示档位。 */
export const PLAN_STEP_STATUS_LABELS: Record<PlanChecklistStatus, string> = {
	todo: '未开始',
	doing: '进行中',
	done: '完成',
	cancelled: '已取消',
};

/** 判定步骤展示状态需要的最小输入（P3 显式清单：doneAt / cancelledAt + 任务侧事实）。 */
export interface PlanStepChecklistInput {
	doneAt?: number | null;
	cancelledAt?: number | null;
	taskIds?: readonly string[];
	/**
	 * 服务端计划投影给出的完整步骤活动事实（全量任务算，不受任务分页影响）；
	 * 缺省（旧后端）时才回落到当前页的 `linkedTasks`。
	 */
	activeTaskIds?: readonly string[];
}

/** 步骤上任务事实的最小形状（TaskView 的两栏：公开状态 + fold 落地结果）。 */
export interface PlanStepTaskFact {
	status?: string | null;
	final?: string | null;
}

const TERMINAL_STEP_TASK_STATUSES = new Set(['done', 'failed', 'cancelled']);

function isActiveTaskFact(task: PlanStepTaskFact | null | undefined): boolean {
	if (!task) return false;
	if (task.final) return false;
	if (task.status && TERMINAL_STEP_TASK_STATUSES.has(task.status)) return false;
	return Boolean(task.status);
}

/**
 * 步骤展示状态：`doneAt` → 完成，`cancelledAt` → 已取消（显式终态永远优先）；
 * 否则看这一步是否有仍在活动（未落地）的任务——服务端投影的 `activeTaskIds` 是全量事实，
 * 不依赖当前已加载的任务页；旧后端缺这个字段时才回落到 `linkedTasks`。
 * 没有绑定 / 已经全是终态但还没显式 done 的就是「未开始」。不再读旧的派生状态或判断日志。
 */
export function planStepStatus(
	step: PlanStepChecklistInput | null | undefined,
	linkedTasks: readonly PlanStepTaskFact[] = [],
): PlanChecklistStatus {
	if (!step) return 'todo';
	if (step.doneAt) return 'done';
	if (step.cancelledAt) return 'cancelled';
	const active = Array.isArray(step.activeTaskIds)
		? step.activeTaskIds.length > 0
		: linkedTasks.some(isActiveTaskFact);
	return active ? 'doing' : 'todo';
}

/** 步骤状态的中文词；未知值不把机器 token 直接放屏。 */
export function planStepStatusLabel(status: string | null | undefined): string {
	return status && status in PLAN_STEP_STATUS_LABELS
		? PLAN_STEP_STATUS_LABELS[status as PlanChecklistStatus]
		: '未识别状态';
}

/** fold 的任务公开形状（服务端 `taskClaim` / `TaskView` 原样下发的字段）。 */
export interface HubTaskProjection {
	status?: string | null;
	waitingFor?: HubWaitingFor | null;
	closing?: boolean | null;
	interrupted?: boolean | null;
}

/**
 * 归档保护的**本地半边**（真相在 `server/chat/archive-guard.ts`）。
 *
 * 为什么前端也要判一次：归档按钮不该让人点了才发现不行 —— 已知「会自行续跑 / 还没落地」的
 * 事实直接置灰并给说明。判定读的是**服务端 fold 的公开状态 + waitingFor**：
 *   - `running`：在跑（收尾中也算）；
 *   - `waiting + answer`（答了就续跑）或 `waiting + send`（可恢复的暂停）；
 *   - `reported`：已交卷待验收。
 * 队列里有没有插话**只有服务端知道**（列表快照不带队列），那一条点了会拿到 409。
 *
 * **只拦，不给一键出路**（用户决定）：本地也不渲染「取消任务 / 验收后归档」按钮。
 */
export function archiveBlockingTask(task: HubTaskProjection | null | undefined): string | null {
	if (!task) return null;
	if (task.status === 'running') return '运行中';
	if (task.status === 'reported') return '已交卷待验收';
	if (task.status !== 'waiting') return null;
	const action = task.waitingFor?.action;
	// 与服务端 `chat/archive-guard.ts` 同序：交棒中 → 可恢复的暂停 → 等验收。
	// 等 decide/fix 或等系统续跑的不在这一档：不答 / 不续它就自己不动。
	if (action === 'answer') return '等决策（答了就续跑）';
	if (action === 'send' && task.interrupted !== true) return '已暂停（可恢复）';
	return null;
}

/**
 * 禁归档的原因（null = 本地看没有拦路的事实，交给服务端最终判）。
 *
 * 文案要与服务端的 `archiveBlock.error` 同口径：**说清原因与归属**（班次会话由中枢的任务状态决定）。
 */
export function archiveBlockedHint(input: {
	busy?: boolean | null;
	/** 服务端给的公开状态与等待语义；没有任务就不传。 */
	task?: HubTaskProjection | null;
}): string | null {
	if (input.busy) return '这一轮还在运行，结束或取消任务后再归档';
	if (!input.task) return null;
	const why = archiveBlockingTask(input.task);
	if (!why) return null;
	return `这是班次会话（任务${why}），会话状态由中枢的任务状态决定；要让主脑先结束或取消该任务再归档`;
}