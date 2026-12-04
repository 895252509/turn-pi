/**
 * 中枢页的标签表与纯派生（0.3.0 清单 #8 #10 #11 #13 #14）。
 *
 * 为什么单独一个文件：这些判断要能被 `scripts/check-web-hub-ui.mjs` 直接 import 对数，
 * 而不是只能靠读 JSX 文本猜。**零依赖**：不 import 任何模块（node 22 剥类型后直接可跑）。
 *
 * 真相在服务端：`TaskStatus` 是 `server/hub/task-store.ts` 的那个联合类型。
 * 这里少一个值，页面上就会出现生英文的状态 —— 回归脚本会拿源码里的联合类型逐值比对。
 */

/** 任务状态 → 中文标签：必须覆盖服务端 `TaskStatus` 的**全部**值。 */
export const TASK_STATUS_LABELS: Record<string, string> = {
	queued: '排队',
	running: '在跑',
	// 安全点冻结（P2d1）：会话与模型上下文都还在，等主脑 `hub_send` 恢复（清单 #11）。
	paused: '已暂停',
	waiting: '等决策',
	blocked: '等决定',
	// 预算用尽：等人选「加时 / 收尾 / 放弃」，不是失败。
	exhausted: '预算用尽',
	reported: '待验收',
	closing: '收尾中',
	done: '完成',
	failed: '失败',
	cancelled: '已取消',
	interrupted: '已中断',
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

/** `waitingOn` 的形状（服务端 `server/hub/task-store.ts` 的 `TaskWaitingOn`）。 */
export interface HubWaitingOn {
	kind: string;
	ref?: string | null;
	owner?: string | null;
	since?: number | null;
}

/**
 * `waitingOn` 的一句中文（清单 #10）：口径照 `server/hub/decisions-flow.ts` 的 `waitingWho`，
 * 但未知 kind 有兜底 —— 不能让「在等谁」这一格变成空白或生英文。
 */
export function waitingLabel(waiting: HubWaitingOn | null | undefined): string | null {
	if (!waiting) return null;
	const ref = waiting.ref ?? null;
	const owner = String(waiting.owner ?? '');
	switch (waiting.kind) {
		case 'approval':
			return '审批（要在前台点）';
		case 'queue':
			return ref ? `${ref} 收尾` : '前一个写任务';
		case 'decision':
			return owner === 'user' ? '用户决策' : '派活者决策';
		case 'budget':
			return '用户定预算';
		case 'worker':
			return ref ? `执行者 ${ref}` : '执行者';
		case 'user':
			return '用户';
		default:
			break;
	}
	if (owner === 'user') return '用户';
	if (owner === 'main') return '派活者';
	if (owner === 'hub') return '中枢';
	if (owner === 'worker') return '执行者';
	return waiting.kind ? `未知等待原因（${waiting.kind}）` : '未知等待原因';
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
	tasks: readonly { outcome?: string | null }[];
}): number {
	return input.approvals.length + input.tasks.filter((task) => Boolean(task.outcome)).length;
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
 * 有「续跑」入口吗：还没落地（`outcome` 为空）并且有会话可以唤醒。
 * 问服务端 fold 的投影，不再列状态字面量（`interrupted` / `blocked` / `paused` 都天然满足）。
 */
export function canResumeTask(task: {
	/** 服务端 fold 的落地结果（`TaskView.final`）；null = 还没落地。 */
	final?: string | null;
	sessionId?: string | null;
}): boolean {
	return !task.final && Boolean(task.sessionId);
}

/**
 * 能取消吗：还没落地，且欠的不是「收尾 / 验收 / 重启续跑」这三件取消会打架的事。
 * 与 `server/hub/task-fold.ts` 的 `canCancel` 同一口径（服务端是唯一真相，这里只是按钮的置灰）。
 */
export function canCancelTask(task: {
	/** 服务端 fold 的落地结果（`TaskView.final`）；null = 还没落地。 */
	final?: string | null;
	debt?: { owedBy?: string | null; actions?: readonly string[] | null } | null;
}): boolean {
	if (task.final) return false;
	const actions = task.debt?.actions ?? [];
	return !actions.some((action) => ['accept', 'merge', 'cleanup', 'resume'].includes(action));
}

/** fold 的任务投影（服务端 `taskClaim` / `TaskView` 原样下发的那三个字段）。 */
export interface HubTaskProjection {
	exec?: string | null;
	debt?: { owedBy?: string | null; actions?: readonly string[] | null } | null;
}

/**
 * 归档保护的**本地半边**（真相在 `server/chat/archive-guard.ts`）。
 *
 * 为什么前端也要判一次：归档按钮不该让人点了才发现不行 —— 已知「会自行续跑 / 还没落地」的
 * 事实直接置灰并给说明。判定读的是**服务端 fold 的投影**（`exec` / `debt`），不是状态清单：
 *   - `exec` 不是 `none`：在跑 / 冻结着；
 *   - 欠着 `answer`（答了就续跑）或 `accept`（已交卷待验收）。
 * 队列里有没有插话**只有服务端知道**（列表快照不带队列），那一条点了会拿到 409。
 *
 * **只拦，不给一键出路**（用户决定）：本地也不渲染「取消任务 / 验收后归档」按钮。
 */
export function archiveBlockingTask(task: HubTaskProjection | null | undefined): string | null {
	if (!task) return null;
	if (task.exec === 'running') return '运行中';
	const actions = task.debt?.actions ?? [];
	// 与服务端 `chat/archive-guard.ts` 同序：交棒中 → 可恢复的冻结 → 等验收。
	// `exhausted` 也是冻结，但它欠的是 `budget`（不加时自己不会动），所以不在「可恢复」这一档。
	if (actions.includes('answer')) return '等决策（答了就续跑）';
	if (actions.includes('send')) return '已暂停（可恢复）';
	if (actions.includes('accept')) return '已交卷待验收';
	return null;
}

/**
 * 禁归档的原因（null = 本地看没有拦路的事实，交给服务端最终判）。
 *
 * 文案要与服务端的 `archiveBlock.error` 同口径：**说清原因与归属**（班次会话由中枢的任务状态决定）。
 */
export function archiveBlockedHint(input: {
	busy?: boolean | null;
	/** 服务端给的 fold 投影；没有任务就不传。 */
	task?: HubTaskProjection | null;
}): string | null {
	if (input.busy) return '这一轮还在运行，结束或取消任务后再归档';
	if (!input.task) return null;
	const why = archiveBlockingTask(input.task);
	if (!why) return null;
	return `这是班次会话（任务${why}），会话状态由中枢的任务状态决定；要让主脑先结束或取消该任务再归档`;
}
