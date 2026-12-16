import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { MobileModuleStrip } from '@/components/MobileModuleStrip';
import { useIsMobile } from '@/hooks/use-mobile';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api';
import { elapsed, formatDuration } from '@/lib/hub-time';
import {
	HUB_PAGE_DEFAULT,
	HUB_PAGE_MAX,
	hasMore,
	loadedBadge,
	mergeById,
	nextLoaded,
	pageWindows,
} from '@/lib/hub-paging';
import type { HubListPage } from '@/lib/hub-paging';
import {
	HUB_LOADING_TEXT,
	PLAN_STEP_STATUS_LABELS,
	canCancelTask,
	canPauseTask,
	canResumeTask,
	decisionBatchCounts,
	decisionBatchHeadline,
	hubLoadState,
	inboxEntryCount,
	planStepStatus,
	statusHint,
	waitingLabel,
} from '@/lib/hub-status';
import type { PlanChecklistStatus } from '@/lib/hub-status';
import { debtLabel, debtTooltip } from '@/lib/hub-debt';
import {
	planStatusTone,
	planStepTone,
	taskTone,
	withTone,
} from '@/lib/hub-tone';
import { useStore } from '@/lib/store';

/** `/api/hub` 的形状；字段与 server/hub.ts 的 TaskView / RosterEntry 对齐。 */
interface HubTask {
	id: string;
	title: string;
	status: string;
	agent: string;
	sessionId: string | null;
	parent: { sessionId: string; taskId: string | null };
	depth: number;
	createdAt: number;
	startedAt: number | null;
	endedAt: number | null;
	usage: { tokens: number | null; calls: number };
	/** 活干得怎么样（worker 自述）；判「结束没结束」用下面的 `final`。 */
	outcome: string | null;
	/** fold 的落地结果（服务端现算，不落盘）；null = 还没落地。 */
	final?: 'done' | 'failed' | 'cancelled' | null;
	error: string | null;
	busy: boolean;
	approvalPending: boolean;
	/**
	 * 在等谁做什么（0.3.0 清单 #10）：服务端 `TaskView.waitingFor` 下发（P1 的 7 状态模型）。
	 * 旧后端没有这个字段 → 缺省 `undefined`（不渲染，而不是渲染成「没在等」）。
	 */
	waitingFor?: { by: string; action: string; reason?: string; ref?: string; since?: number } | null;
	/**
	 * 真正在跑的累计时长（P3-1）：服务端 `activeMsOf` 的口径（已结算 + 当前在飞这一轮）；
	 * 0/缺省 = 还没跑过。
	 */
	activeMs?: number;
	/** 被打回重做的次数（P4-2）。 */
	rejects?: number;
	/** 内部标记：收尾流水线中（公开状态仍是 running）。 */
	closing?: boolean | null;
	/** 内部标记：被重启打断、等系统续跑（公开状态仍是 waiting）。 */
	interrupted?: boolean | null;
	delivery?: 'git' | 'shared';
	stage?: 'develop' | 'merge' | 'cleanup';
	planId?: string | null;
	stepId?: string | null;
	workspaceId?: string | null;
	worktreeId?: string | null;
	isolation?: { mode: 'worktree' | 'shared'; reason: string; write: boolean; blockedBy?: string | null };
}

/** 显式清单步骤（`server/hub/plan-fold.ts` 的 PlanViewStep）：只认新格式。 */
interface HubPlanStep {
	id: string;
	title: string;
	owner?: 'main' | 'worker' | 'system' | string;
	/** 验收收尾时在 worktree/base 跑的校验命令；空 = 不校验。 */
	verify?: string;
	dependsOn?: string[];
	note?: string;
	/** 显式终态时间：有值即终结（done / cancelled 二选一）。 */
	doneAt?: number | null;
	cancelledAt?: number | null;
	/** 服务端投影的步骤终态（pending / done / cancelled）；页面展示以 doneAt / cancelledAt + 任务事实为准。 */
	status?: 'pending' | 'done' | 'cancelled';
	/** 任务侧归属：`task.planId + task.stepId` 投影出的任务 id（排好序）。 */
	taskIds?: string[];
	/** 服务端投影的完整步骤活动事实（未落地任务 id，不受任务分页影响）。 */
	activeTaskIds?: string[];
}

/** 子计划引用：由 ownerTaskId → 任务所属 (planId, stepId) 推导，不落盘。 */
interface HubPlanChild {
	planId: string;
	ownerTaskId: string;
	stepId: string | null;
	closed: boolean;
}

/** 关闭记录：closed={outcome,reason,at,by}；关闭后只读。 */
interface HubPlanClosed {
	outcome: 'done' | 'blocked' | 'cancelled';
	reason: string;
	at: number;
	by: string;
}

/** 计划视图（`server/hub/plan-store.ts` 的 PlanView，P3 显式清单）。 */
interface HubPlan {
	id: string;
	goal: string;
	/** main 建的为 null；worker 建 / 自动建的是自己的 task.id。 */
	ownerTaskId?: string | null;
	delivery: 'git' | 'shared';
	steps?: HubPlanStep[];
	createdAt: number;
	updatedAt: number;
	status?: 'active' | 'done' | 'blocked' | 'cancelled';
	progress?: { done: number; total: number };
	/** 终态；null = 未关闭。关闭后只读。 */
	closed?: HubPlanClosed | null;
	/** create 时接替的已关闭计划 id。 */
	supersedesPlanId?: string | null;
	/** 所有步骤已终结但还没 close（不会自动关）。 */
	needsClose?: boolean;
	children?: HubPlanChild[];
}

interface HubAgent {
	id: string;
	kind: string;
	domain: string;
	description: string;
	tools: number;
	spawnable: boolean;
	active: number;
	lastMemory?: { taskId: string; outcome: string; did: string; at: number } | null;
}

interface HubApproval {
	requestId: string;
	taskId: string;
	agent: string;
	sessionId: string;
	reason: string;
	scopes: string[];
	expiresAt: number;
	credential?: { name: string; label: string };
}

interface HubDecision {
	id: string;
	batchId: string;
	to: string;
	question: string;
	details?: string;
	options: { id: string; label: string; hint?: string }[];
	multi: boolean;
	/** 推荐默认项：只作推荐展示，不自动生效（spec §E）。 */
	defaultOptionId?: string;
	status: string;
	from: { taskId: string | null; agent: string | null; sessionId: string };
	path: { sessionId: string; note?: string }[];
	createdAt: number;
	/** 已经等了多久（pending 才有；P3-4）。 */
	waitedMs?: number;
}

interface HubSnapshot {
	tasks: HubTask[];
	decisions?: HubDecision[];
	plans?: HubPlan[];
	agents: HubAgent[];
	unread: number;
	unreadBySession?: Record<string, number>;
	approvals: HubApproval[];
	limits: Record<string, number>;
	/**
	 * 列表读数（清单 #9）：`listed` = 这一页给了多少、`total` = 一共多少、`offset` = 从第几条开始。
	 * 旧后端没这个字段 → 读数写「共 —」，**不写 0**。
	 */
	totals?: {
		tasks: HubListPage;
		plans: HubListPage;
	};
}

const PLAN_STATUS_LABELS: Record<string, string> = {
	active: '进行中',
	done: '完成',
	blocked: '阻塞',
	cancelled: '已取消',
};

const PLAN_OWNER_LABELS: Record<string, string> = {
	main: '主脑',
	worker: '执行者',
	system: '系统',
};

const CLOSED_BY_LABELS: Record<string, string> = {
	main: '主脑',
	user: '人',
	worker: '执行者',
	system: '系统',
};

const PLAN_STAGE_LABELS: Record<string, string> = {
	develop: '开发',
	merge: '合并',
	cleanup: '清理',
};

const OUTCOME_LABELS: Record<string, string> = {
	done: '完成',
	partial: '部分完成',
	blocked: '等决定',
	failed: '失败',
};

function when(at: number): string {
	const ms = Date.now() - at;
	if (ms < 60_000) return '刚刚';
	if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟前`;
	if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)} 小时前`;
	return new Date(at).toISOString().slice(0, 10);
}

/**
 * 任务行上的「在等谁、等了多久」（清单 #10）：`waitingFor` 由服务端下发。
 * 旧后端没有这个字段（`undefined`）或没在等（`null`）→ 返回 null，整行不渲染。
 */
function waitingLine(waiting: HubTask['waitingFor'], now = Date.now()): string | null {
	const label = waitingLabel(waiting);
	if (!label) return null;
	const reason = waiting?.reason?.trim();
	const since = waiting?.since ?? null;
	const waitedMs = since ? Math.max(0, now - since) : 0;
	// 不足 1 分钟不说：这行每 10 秒刷一次，写「已等 3s」只是噪声。
	const waited = waitedMs >= 60_000 ? ` · 已等 ${formatDuration(waitedMs)}` : '';
	const why = reason ? ` · 原因：${reason}` : '';
	return `${label}${why}${waited}`;
}

/** 收件箱结果行：worker 自述 outcome 优先，落地结果 final 兜底（done / failed / cancelled）。 */
function resultLabel(task: HubTask): string {
	if (task.outcome && OUTCOME_LABELS[task.outcome]) return OUTCOME_LABELS[task.outcome];
	if (task.final === 'done') return '完成';
	if (task.final === 'failed') return '失败';
	if (task.final === 'cancelled') return '已取消';
	return task.outcome ?? task.final ?? '';
}

/** `/api/hub` 的分页查询串：一个页窗 = 一次请求。 */
function hubWindowUrl(tasks: { offset: number; limit: number }, plans: { offset: number; limit: number }): string {
	return `/api/hub?taskLimit=${tasks.limit}&taskOffset=${tasks.offset}&planLimit=${plans.limit}&planOffset=${plans.offset}`;
}

/**
 * 合并多页之后的读数：`listed` 必须是**界面上真有的行数**（不是某一页的条数），
 * `offset` 归 0（合并后的窗口从第 0 条开始），`truncated` = 合并完还有更多。
 * 服务端没给 `total`（旧后端 / 字段缺失）时整段返回 undefined：标题写「共 —」，不编 0。
 */
function mergedTotals(
	totals: HubSnapshot['totals'],
	tasks: number,
	plans: number,
): HubSnapshot['totals'] {
	const merge = (page: HubListPage | undefined, listed: number): HubListPage | null => {
		if (!page) return null;
		const total = Number(page.total);
		if (!Number.isFinite(total) || total < 0) return null;
		return { listed, total: Math.max(listed, total), truncated: listed < total, offset: 0 };
	};
	const mergedTasks = merge(totals?.tasks, tasks);
	const mergedPlans = merge(totals?.plans, plans);
	return mergedTasks && mergedPlans ? { tasks: mergedTasks, plans: mergedPlans } : undefined;
}

/**
 * 按「已加载多少行」拉一份快照（清单 #9 后半）。
 *
 * 为什么不一次要 `?taskLimit=<已加载>`：服务端单页有硬上限（任务 200 / 计划 100），
 * 超出的部分会被夹掉——翻到底就永远差那几行，必须按 `offset` 分窗取。
 * `tasks` / `plans` 一律走 `mergeById`：页窗之间会因为新插入的行而重叠，`concat` 会出重影。
 * 首屏（50 / 20）只发一个请求，开销与改动前一样。
 */
async function fetchHub(wanted: { tasks: number; plans: number }): Promise<HubSnapshot> {
	const empty = { offset: 0, limit: 0 };
	const taskWindows = pageWindows(wanted.tasks, HUB_PAGE_MAX.tasks);
	const planWindows = pageWindows(wanted.plans, HUB_PAGE_MAX.plans);
	const rounds = Math.max(taskWindows.length, planWindows.length);
	// 第一个页窗的那份快照提供 agents / decisions / unread 等「与分页无关」的字段。
	const first = await api<HubSnapshot>(hubWindowUrl(taskWindows[0] ?? empty, planWindows[0] ?? empty));
	let tasks = mergeById([], first.tasks ?? []);
	let plans = mergeById([], first.plans ?? []);
	for (let index = 1; index < rounds; index += 1) {
		const page = await api<HubSnapshot>(hubWindowUrl(taskWindows[index] ?? empty, planWindows[index] ?? empty));
		tasks = mergeById(tasks, page.tasks ?? []);
		plans = mergeById(plans, page.plans ?? []);
	}
	return { ...first, tasks, plans, totals: mergedTotals(first.totals, tasks.length, plans.length) };
}

/**
 * 中枢面板：团队 / 任务 / 收件箱。
 *
 * 状态自己拉、自己订阅 `hub` 频道，不进主 store：这个页面只读中枢，
 * 不参与对话流；把两套状态混在一起会让「切走再回来」变成两次真相。
 */
export function HubView() {
	const isMobile = useIsMobile();
	const [snapshot, setSnapshot] = useState<HubSnapshot | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busyId, setBusyId] = useState<string | null>(null);
	/** 决策卡上每题当前的选择与补充输入：reqId -> { optionIds, text }。 */
	const [draft, setDraft] = useState<Record<string, { optionIds: string[]; text: string }>>({});
	/** 每道题的「转交」草稿：note + 推荐默认项（defaultOptionId 只作推荐，不自动当选）。 */
	const [forwardDrafts, setForwardDrafts] = useState<
		Record<string, { open: boolean; note: string; defaultOptionId: string }>
	>({});
	/** 任务 / 计划 / 团队 / 决策 / 收件箱分 tab，别把五块内容堆成一列。 */
	const [tab, setTab] = useState<'tasks' | 'plans' | 'team' | 'decisions' | 'inbox'>('tasks');
	const mounted = useRef(true);
	/**
	 * 已加载条数（清单 #9 后半）：`/api/hub` 是整包快照，每 10 秒轮询 + SSE 都会整套替换。
	 * 所以「翻到第几页」不能只存在快照里（下次刷新就掉回 50）——放在 ref 里，
	 * 每次 refresh 都按它**重新请求**整个已加载窗口；那些行也就跟着一起刷新，不会是陈旧副本。
	 */
	const loadedRef = useRef({ tasks: HUB_PAGE_DEFAULT.tasks, plans: HUB_PAGE_DEFAULT.plans });
	/** 请求序号：晚到的旧请求不许把已经翻到的页盖回第一页（"已加载"只增不减）。 */
	const requestSeq = useRef(0);
	const showToast = useStore((s) => s.showToast);
	const openSession = useStore((s) => s.openSession);
	const setView = useStore((s) => s.setView);

	const refresh = useCallback(async () => {
		const seq = ++requestSeq.current;
		try {
			const next = await fetchHub(loadedRef.current);
			if (!mounted.current || seq !== requestSeq.current) return;
			setSnapshot(next);
			setError(null);
		} catch (failure) {
			if (mounted.current) setError(failure instanceof Error ? failure.message : String(failure));
		}
	}, []);

	/**
	 * 「加载更多」：把本地已加载条数加一页，然后整包重拉。
	 * 不拼接两次响应里的行（重拉已经把整段窗口带回来了），因此不会因为两次请求重叠而出重影；
	 * 多页窗口的合并去重在 `fetchHub` + `mergeById` 里做。
	 * 已加载条数是 ref，轮询 / SSE 刷新都按它取，**不会被冲回 50 / 20**。
	 */
	const loadMore = async (kind: 'tasks' | 'plans') => {
		const target = nextLoaded(loadedRef.current[kind], snapshot?.totals?.[kind], HUB_PAGE_DEFAULT[kind]);
		if (target <= loadedRef.current[kind]) return;
		setBusyId(`more-${kind}`);
		loadedRef.current = { ...loadedRef.current, [kind]: target };
		try {
			await refresh();
		} finally {
			setBusyId(null);
		}
	};

	useEffect(() => {
		mounted.current = true;
		void refresh();
		const timer = setInterval(() => void refresh(), 10_000);
		let stream: EventSource | null = null;
		try {
			stream = new EventSource('/api/events?sessionId=hub');
			const onEvent = () => void refresh();
			stream.addEventListener('hub_task', onEvent);
			stream.addEventListener('hub_message', onEvent);
			stream.addEventListener('hub_decision', onEvent);
			stream.addEventListener('hub_plan', onEvent);
			stream.addEventListener('credential_request', onEvent);
		} catch {
			/* 没有 EventSource 时靠轮询 */
		}
		return () => {
			mounted.current = false;
			clearInterval(timer);
			stream?.close();
		};
	}, [refresh]);

	const act = async (id: string, work: () => Promise<unknown>, done: string) => {
		setBusyId(id);
		try {
			await work();
			showToast(done);
			await refresh();
		} catch (failure) {
			showToast(failure instanceof Error ? failure.message : String(failure));
		} finally {
			setBusyId(null);
		}
	};

	/** 转交：带上 note 和推荐默认项（defaultOptionId），原样上浮给用户/派活者。 */
	const forwardDecision = async (decision: HubDecision) => {
		const draft = forwardDrafts[decision.id];
		if (!draft) return;
		setBusyId(`forward-${decision.id}`);
		try {
			await api('/api/hub/decision', {
				ids: [decision.id],
				forward: true,
				...(draft.note.trim() ? { note: draft.note.trim() } : {}),
				...(draft.defaultOptionId ? { defaultOptionId: draft.defaultOptionId } : {}),
			});
			setForwardDrafts((previous) => {
				const next = { ...previous };
				delete next[decision.id];
				return next;
			});
			showToast('已转交');
			await refresh();
		} catch (failure) {
			showToast(failure instanceof Error ? failure.message : String(failure));
		} finally {
			setBusyId(null);
		}
	};

	const tasks = snapshot?.tasks ?? [];
	const unreadBySession = snapshot?.unreadBySession ?? {};
	const agents = snapshot?.agents ?? [];
	const approvals = snapshot?.approvals ?? [];
	const reported = tasks.filter((task) => Boolean(task.final));
	/** `null` = 还没读到（不是 0）：首屏 / 请求失败时不把「不知道」画成「没有」。 */
	const unread = snapshot?.unread ?? null;
	/** 收件箱徽标 = 列表里真有的行数（清单 #13）。`unread` 是消息条数，不进这个数。 */
	const inboxEntries = inboxEntryCount({ approvals, tasks: reported });
	// 首屏三态（清单 #8）：`snapshot === null && !error` 是「还在读」，不是「没有任务」。
	const loadState = hubLoadState(snapshot, error);
	const loading = loadState === 'loading';
	/** 拿到过快照才算「有结论」；首屏失败时不许把「不知道」画成「没有」。 */
	const settled = snapshot !== null;
	/** 还没结论时的头注：正在读 / 读取失败（错误条在顶部）。 */
	const pendingHint = loading ? HUB_LOADING_TEXT : '读取失败，见上方错误';
	/** 决策 tab 只显示活着的 pending；旧死决策（answered / cleared / …）自动消失。 */
	const decisions = (snapshot?.decisions ?? []).filter((item) => item.status === 'pending');
	const plans = snapshot?.plans ?? [];
	const totals = snapshot?.totals;
	const planGroups = plans.reduce<Record<string, HubPlan[]>>((groups, plan) => {
		const key = plan.ownerTaskId ? `归属任务 ${plan.ownerTaskId}` : '主脑计划';
		(groups[key] ??= []).push(plan);
		return groups;
	}, {});
	const taskById = new Map(tasks.map((task) => [task.id, task]));
	const decisionBatches = decisions.reduce<Record<string, HubDecision[]>>((groups, decision) => {
		(groups[decision.batchId] ??= []).push(decision);
		return groups;
	}, {});

	return (
		<main className="module-view" id="module-hub">
			{isMobile ? <MobileModuleStrip /> : null}
			<div className="hub-view">
				<header className="hub-head">
					<div>
						<h1>中枢</h1>
						<p>团队、任务和收件箱。派活由主脑发起，这里负责看住它。</p>
					</div>
					<Button variant="unstyled" className="ghost" onClick={() => void refresh()} disabled={busyId === 'refresh'}>
						<RefreshCw aria-hidden="true" />
						刷新
					</Button>
				</header>

				{error ? <div className="hub-error">{error}</div> : null}
				{/* 首屏 / 刷新：快照还没到 ≠ 没有任务（清单 #8）；文案不与空状态共用。 */}
				{loading ? <div className="hub-loading">{HUB_LOADING_TEXT}</div> : null}

				<nav className="hub-tabs" role="tablist" aria-label="中枢分区">
					{(
						[
							['tasks', '任务', tasks.length],
							['plans', '计划', plans.length],
							['team', '团队', agents.length],
							['decisions', '决策', decisions.filter((item) => item.status === 'pending').length],
							// 与收件箱列表同一个口径（清单 #13）：数列表里的行，不数父会话里的未读消息。
							['inbox', '收件箱', inboxEntries],
						] as const
					).map(([key, label, count]) => (
						<button
							key={key}
							type="button"
							role="tab"
							aria-selected={tab === key}
							className={`hub-tab${tab === key ? ' is-active' : ''}`}
							onClick={() => setTab(key)}
						>
							{label}
							{count ? <span className="hub-badge">{count}</span> : null}
						</button>
					))}
				</nav>

				<section className="hub-section" aria-labelledby="hub-inbox-title" style={{ display: tab === 'inbox' ? undefined : 'none' }}>
					<div className="hub-section-head">
						<h2 id="hub-inbox-title">收件箱</h2>
						{!settled ? (
							<span className="hub-muted">{pendingHint}</span>
						) : inboxEntries ? (
							<span className="hub-badge">{inboxEntries}</span>
						) : (
							<span className="hub-muted">没有待处理</span>
						)}
					</div>
					{/* 未读消息不在这个列表里（它们属于父会话）：单独一句说清楚，不进徽标（清单 #13）。 */}
					{unread ? (
						<span className="hub-muted" title="这些是父会话里还没读的消息，不在下面这个列表里">
							父会话还有 {unread} 条未读消息（在父会话里读）
						</span>
					) : null}
					{approvals.map((approval) => (
						<div className="hub-row hub-approval" key={approval.requestId}>
							<div className="hub-row-main">
								<strong>{approval.credential?.label || approval.credential?.name || '凭据请求'}</strong>
								<span className="hub-muted">
									{approval.agent} · {approval.reason}
								</span>
							</div>
							<div className="hub-actions">
								<Button
									variant="unstyled"
									className="primary"
									disabled={busyId === approval.requestId}
									onClick={() =>
										void act(
											approval.requestId,
											() => api('/api/credentials/decision', { requestId: approval.requestId, decision: 'approve' }),
											'已批准',
										)
									}
								>
									批准
								</Button>
								<Button
									variant="unstyled"
									className="ghost danger"
									disabled={busyId === approval.requestId}
									onClick={() =>
										void act(
											approval.requestId,
											() => api('/api/credentials/decision', { requestId: approval.requestId, decision: 'deny' }),
											'已拒绝',
										)
									}
								>
									拒绝
								</Button>
							</div>
						</div>
					))}
					{reported.length ? (
						reported.map((task) => (
							<div className="hub-row" key={`result-${task.id}`}>
								<div className="hub-row-main">
									<strong>
										{task.title}
										{unreadBySession[task.parent.sessionId] ? (
											<span className="hub-badge" title="父会话还没读的消息">
												{unreadBySession[task.parent.sessionId]}
											</span>
										) : null}
									</strong>
									<span className="hub-muted">
										{task.agent} · {resultLabel(task)} · {when(task.endedAt ?? task.createdAt)}
									</span>
								</div>
								<div className="hub-actions">
									{task.sessionId ? (
										<Button variant="unstyled" className="ghost" onClick={() => void openSession(task.sessionId!)}>
											打开会话
										</Button>
									) : null}
								</div>
							</div>
						))
					) : !approvals.length && settled ? (
						<div className="hub-empty">子任务的结果会先落在这里；父会话下次发话时会自动带上。</div>
					) : null}
				</section>

				<section className="hub-section" aria-labelledby="hub-decide-title" style={{ display: tab === 'decisions' ? undefined : 'none' }}>
					<div className="hub-section-head">
						<h2 id="hub-decide-title">等你决定</h2>
						{!settled ? (
							<span className="hub-muted">{pendingHint}</span>
						) : decisions.length ? (
							<span className="hub-badge">{decisions.length}</span>
						) : (
							<span className="hub-muted">没有待答的决策</span>
						)}
					</div>
					{Object.entries(decisionBatches).map(([batchId, batch]) => {
						// 决策 tab 只显示活着的 pending（死决策在上面的过滤里已经消失）。
						const pending = batch.filter((item) => item.status === 'pending');
						// 清单 #14：这里只有 pending，不许写「已答 x/N」（恒为 0 的假数字）。
						const counts = decisionBatchCounts(pending);
						const headline = decisionBatchHeadline(counts);
						const target = pending[0].to === 'user' ? '等你拍板' : '等派活者';
						const waited = pending.length ? Math.round((pending[0].waitedMs ?? 0) / 60_000) : 0;
						const waitedLabel = pending.length && waited >= 1 ? ` · 已等 ${waited} 分钟` : '';
						return (
							<article className="hub-decision" key={batchId}>
								<header className="hub-decision-head">
									<div className="hub-decision-title">
										<strong>{pending[0].from.agent || '执行者'}</strong>
										<span className="hub-muted">
											{headline} · {target}
											{waitedLabel}
										</span>
									</div>
									{pending[0].from.taskId ? <code className="hub-decision-task">{pending[0].from.taskId}</code> : null}
								</header>
								<ol className="hub-decision-list">
									{pending.map((decision, index) => {
										const current = draft[decision.id] ?? { optionIds: [], text: '' };
										const forward = forwardDrafts[decision.id];
										const notes = (decision.path ?? []).filter((step) => step.note?.trim());
										const recommendedLabel = decision.defaultOptionId
											? decision.options.find((option) => option.id === decision.defaultOptionId)?.label ??
												decision.defaultOptionId
											: null;
										return (
											<li className="hub-decision-item" key={decision.id}>
												<div className="hub-decision-q">
													{batch.length > 1 ? <span className="hub-decision-index">{index + 1}</span> : null}
													<span>{decision.question}</span>
												</div>
												{decision.details ? <p className="hub-decision-details">{decision.details}</p> : null}
												{notes.map((step, noteIndex) => (
													<p className="hub-decision-note" key={`${step.sessionId}-${noteIndex}`}>
														转交说明：{step.note}
													</p>
												))}
												{recommendedLabel ? (
													<p className="hub-decision-default">推荐默认项：{recommendedLabel}（仅推荐，不会自动作答）</p>
												) : null}
												{decision.options.length ? (
													<div className="hub-choices" role="group" aria-label={decision.question}>
														{decision.options.map((option) => {
															const picked = current.optionIds.includes(option.id);
															const recommended = decision.defaultOptionId === option.id;
															return (
																<Button
																	variant="unstyled"
																	key={option.id}
																	className={`hub-choice ${picked ? 'primary' : 'ghost'}${recommended ? ' is-recommended' : ''}`}
																	title={option.hint ?? ''}
																	aria-pressed={picked}
																	data-recommended={recommended ? '1' : undefined}
																	onClick={() =>
																		setDraft((previous) => {
																			const base = previous[decision.id] ?? { optionIds: [], text: '' };
																			const optionIds = decision.multi
																				? base.optionIds.includes(option.id)
																					? base.optionIds.filter((id) => id !== option.id)
																					: [...base.optionIds, option.id]
																				: [option.id];
																			return { ...previous, [decision.id]: { ...base, optionIds } };
																		})
																	}
																>
																	{option.label}
																	{recommended ? <span className="hub-recommend">推荐</span> : null}
																</Button>
															);
														})}
													</div>
												) : null}
												<Input
													className="hub-decision-input"
													placeholder={decision.options.length ? '补充一句（可留空；与选项冲突时以文字为准）' : '写你的回答'}
													value={current.text}
													onChange={(event) =>
														setDraft((previous) => ({
															...previous,
															[decision.id]: {
																...(previous[decision.id] ?? { optionIds: [] }),
																text: event.target.value,
															},
														}))
													}
												/>
												<div className="hub-decision-forward">
													<Button
														variant="unstyled"
														className="ghost"
														aria-expanded={Boolean(forward?.open)}
														onClick={() =>
															setForwardDrafts((previous) => {
																const existing = previous[decision.id];
																return {
																	...previous,
																	[decision.id]: {
																		open: !existing?.open,
																		note: existing?.note ?? '',
																		defaultOptionId:
																			existing?.defaultOptionId ?? decision.defaultOptionId ?? '',
																	},
																};
															})
														}
													>
														转交
													</Button>
													{forward?.open ? (
														<div className="hub-decision-forward-form">
															<Input
																className="hub-decision-forward-note"
																placeholder="转交说明（note，可选）"
																value={forward.note}
																onChange={(event) =>
																	setForwardDrafts((previous) => ({
																		...previous,
																		[decision.id]: { ...forward, note: event.target.value },
																	}))
																}
															/>
															{decision.options.length ? (
																<select
																	className="field-input hub-decision-forward-select"
																	aria-label="推荐默认选项"
																	value={forward.defaultOptionId}
																	onChange={(event) =>
																		setForwardDrafts((previous) => ({
																			...previous,
																			[decision.id]: { ...forward, defaultOptionId: event.target.value },
																		}))
																	}
																>
																	<option value="">不指定推荐默认项</option>
																	{decision.options.map((option) => (
																		<option key={option.id} value={option.id}>
																			{option.label}
																		</option>
																	))}
																</select>
															) : null}
															<Button
																variant="unstyled"
																className="primary hub-decision-forward-submit"
																disabled={busyId === `forward-${decision.id}`}
																onClick={() => void forwardDecision(decision)}
															>
																确认转交
															</Button>
														</div>
													) : null}
												</div>
											</li>
										);
									})}
								</ol>
								<footer className="hub-decision-foot">
									<span className="hub-muted">{pending.length} 题待答</span>
									<div className="hub-actions">
										<Button
											variant="unstyled"
											className="primary"
											disabled={busyId === batchId || !pending.length}
											onClick={() => {
												// 一批一起答：每题独立提交，落定后只触发一次投递。
												void act(
													batchId,
													async () => {
														for (const decision of pending) {
															await api('/api/hub/decision', {
																id: decision.id,
																optionIds: draft[decision.id]?.optionIds ?? [],
																text: draft[decision.id]?.text ?? '',
															});
														}
													},
													'已提交',
												);
											}}
										>
											提交
										</Button>
									</div>
								</footer>
							</article>
						);
					})}
				</section>

				<section
					className="hub-section"
					aria-labelledby="hub-plans-title"
					style={{ display: tab === 'plans' ? undefined : 'none' }}
				>
					<div className="hub-section-head">
						<h2 id="hub-plans-title">计划</h2>
						{/* 读没读到（清单 #8）优先于读数：没读到就不许报个数。读到过再走 #9 的总数 / 截断口径。 */}
						<span className="hub-muted">
							{!settled
								? pendingHint
								: plans.length || totals?.plans.truncated
									? loadedBadge(totals?.plans, plans.length, '个计划')
									: '主脑还没建计划'}
						</span>
					</div>
					{plans.length ? (
						Object.entries(planGroups).map(([sessionId, sessionPlans]) => (
							<div className="hub-plan-group" key={sessionId}>
								<div className="hub-plan-group-head">
									<strong>主脑会话 {sessionId}</strong>
									<span className="hub-muted">{sessionPlans.length} 个计划</span>
								</div>
								{sessionPlans.map((plan) => {
									const steps = plan.steps ?? [];
									const progress = plan.progress ?? {
										done: steps.filter((step) => Boolean(step.doneAt)).length,
										total: steps.length,
									};
									const closed = plan.closed ?? null;
									const children = plan.children ?? [];
									return (
										<article className={`hub-plan status-${plan.status ?? 'unknown'}`} key={plan.id}>
											<header className="hub-plan-head">
												<div className="hub-plan-title">
													<strong>{plan.goal}</strong>
													<span className="hub-muted">
														{plan.id} · {plan.delivery === 'git' ? 'git 交付' : 'shared 交付'} ·{' '}
														{plan.ownerTaskId ? `归属任务 ${plan.ownerTaskId}` : '主脑计划'} · 更新{' '}
														{when(plan.updatedAt)}
													</span>
													{plan.supersedesPlanId ? (
														<span className="hub-plan-step-meta">接替已关闭计划：{plan.supersedesPlanId}</span>
													) : null}
												</div>
												<span className="hub-plan-progress">
													<span className={withTone('hub-status', planStatusTone(plan.status))}>
														{plan.status ? PLAN_STATUS_LABELS[plan.status] ?? plan.status : '未定'}
													</span>
													<span className="hub-muted">
														{progress.done}/{progress.total}
													</span>
													{closed ? (
														<span className="hub-muted">
															已关闭（{PLAN_STATUS_LABELS[closed.outcome] ?? closed.outcome}）
														</span>
													) : null}
												</span>
											</header>
											{closed ? (
												<div className="hub-plan-close">
													<div className="hub-plan-close-head">
														<span className="hub-plan-close-tag">已关闭</span>
														<span className={withTone('hub-status', planStatusTone(closed.outcome))}>
															{PLAN_STATUS_LABELS[closed.outcome] ?? closed.outcome}
														</span>
														<span className="hub-plan-step-meta">
															由 {CLOSED_BY_LABELS[closed.by] ?? closed.by} · {when(closed.at)}
														</span>
													</div>
													{closed.reason ? <span className="hub-plan-step-meta">关闭理由：{closed.reason}</span> : null}
												</div>
											) : null}
											{plan.needsClose ? (
												<div className="hub-plan-flags">
													<span className="hub-plan-flag">
														所有步骤已终结、计划还没关闭：hub_plan close plan={plan.id} outcome=done reason=…（不会自动关）
													</span>
												</div>
											) : null}
											{children.length ? (
												<div className="hub-plan-children">
													<span className="hub-plan-block-title">子计划（{children.length}）</span>
													{children.map((child) => (
														<span className="hub-plan-step-meta" key={child.planId}>
															<code className="hub-decision-task">{child.planId}</code>（step={child.stepId ?? '?'} ·{' '}
															{child.closed ? '已关闭' : '活跃'}）
														</span>
													))}
												</div>
											) : null}
											<ol className="hub-plan-steps">
												{steps.map((step) => {
													const taskIds = step.taskIds ?? [];
													const linkedTasks = taskIds
														.map((id) => taskById.get(id))
														.filter((task): task is HubTask => Boolean(task));
													// 状态以服务端全量活动事实为准（doneAt/cancelledAt 优先），不拿当前页任务猜。
													const stepStatus: PlanChecklistStatus = planStepStatus(step, linkedTasks);
													const finishedAt = step.doneAt ?? step.cancelledAt ?? null;
													const ownerLabel = PLAN_OWNER_LABELS[step.owner ?? ''] ?? step.owner ?? '';
													const finishedLabel = finishedAt
														? `${stepStatus === 'cancelled' ? '取消于' : '完成于'} ${when(finishedAt)}`
														: '';
													return (
														<li className={`hub-plan-step status-${stepStatus}`} key={step.id}>
															<span className="hub-plan-dot" aria-hidden="true" />
															<div className="hub-plan-step-main">
																<div className="hub-plan-step-title">
																	<strong>{step.title}</strong>
																	<code className="hub-decision-task">{step.id}</code>
																	<span className="hub-muted">
																		{[ownerLabel, finishedLabel].filter(Boolean).join(' · ')}
																	</span>
																	<span className={withTone('hub-status', planStepTone(stepStatus))}>
																		{PLAN_STEP_STATUS_LABELS[stepStatus]}
																	</span>
																</div>
																{step.verify ? (
																	<span className="hub-plan-step-meta">校验命令：{step.verify}</span>
																) : null}
																{step.dependsOn?.length ? (
																	<span className="hub-plan-step-meta">依赖：{step.dependsOn.join('、')}</span>
																) : null}
																{step.note ? (
																	<span className="hub-plan-step-meta">备注：{step.note}</span>
																) : null}
																{taskIds.length ? (
																	<span className="hub-plan-step-meta">
																		步骤任务：
																		{taskIds.map((id, index) => {
																			const linked = taskById.get(id);
																			const linkedDebt = linked
																				? debtLabel({
																					status: linked.status,
																					waitingFor: linked.waitingFor,
																					closing: linked.closing,
																					interrupted: linked.interrupted,
																					final: linked.final,
																				})
																				: null;
																			return (
																				<span className="hub-plan-step-task" key={`${id}-${index}`}>
																					{index ? '、' : ''}
																					<code className="hub-decision-task">{id}</code>
																					{linkedDebt ? (
																						<span className="hub-muted" title={debtTooltip(linkedDebt)}>
																							（{linkedDebt.word}{linkedDebt.who ? ` · ${linkedDebt.who}` : ''}）
																						</span>
																					) : null}
																					{linked?.sessionId ? (
																						<Button
																							variant="unstyled"
																							className="ghost"
																							onClick={() => void openSession(linked.sessionId!)}
																						>
																							打开会话
																						</Button>
																					) : null}
																				</span>
																			);
																		})}
																	</span>
																) : (
																	<span className="hub-plan-step-meta">步骤任务：无</span>
																)}
															</div>
														</li>
													);
												})}
											</ol>
										</article>
									);
								})}
							</div>
						))
					) : settled ? (
						<div className="hub-empty">还没有计划。主脑派活前会建一张，之后每个步骤的进展都回写到这里。</div>
					) : null}
					{/* 清单 #9 后半：还有没加载的就给一个入口；到底了（listed + offset >= total）按钮自己消失。 */}
					{settled && hasMore(totals?.plans, plans.length) ? (
						<div className="hub-actions">
							<Button
								variant="unstyled"
								className="ghost"
								disabled={busyId === 'more-plans'}
								onClick={() => void loadMore('plans')}
							>
								{busyId === 'more-plans' ? '加载中…' : '加载更多计划'}
							</Button>
						</div>
					) : null}
				</section>

				<section className="hub-section" aria-labelledby="hub-tasks-title" style={{ display: tab === 'tasks' ? undefined : 'none' }}>
					<div className="hub-section-head">
						<h2 id="hub-tasks-title">任务</h2>
						{/* 同上：先分「读到没有」，再谈「一共多少 / 有没有截断」。 */}
						<span className="hub-muted">{!settled ? pendingHint : loadedBadge(totals?.tasks, tasks.length, '条')}</span>
					</div>
					{tasks.length ? (
						tasks.map((task) => {
							const waiting = waitingLine(task.waitingFor);
							// 「等谁」来自 fold 的 waitingFor.by（不是状态词）：缺字段时 label 就是未知，不猜。
							const label = debtLabel({
								status: task.status,
								waitingFor: task.waitingFor,
								closing: task.closing,
								interrupted: task.interrupted,
								final: task.final,
							});
							// 列表行空间紧：徽标只写 word · who；title 里带全（含下一步）。
							const labelTitle = [debtTooltip(label), statusHint(task.status)].filter(Boolean).join('；');
							return (
								<div className={`hub-row hub-task status-${task.status}`} key={task.id}>
									<div className="hub-row-main">
										<strong>
											{task.title}
											{unreadBySession[task.parent.sessionId] ? (
												<span className="hub-badge" title="父会话还没读的消息">
													{unreadBySession[task.parent.sessionId]}
												</span>
											) : null}
										</strong>
										<span className="hub-muted">
											<span className={withTone('hub-status', taskTone(task))} title={labelTitle}>
												{label.word}
											</span>
											{label.who ? (
												<span className="hub-status-who" title={labelTitle}>
													· {label.who}
												</span>
											) : null}
											{task.agent} · {elapsed(task)}
											{task.usage.tokens != null ? ` · ${task.usage.tokens} tokens` : ''}
											{task.busy ? ' · 生成中' : ''}
											{task.approvalPending ? ' · 等审批' : ''}
											{task.isolation?.mode === 'shared' ? ' · 共享目录' : ''}
											{task.delivery ? ` · ${task.delivery === 'git' ? 'git' : 'shared'}/${PLAN_STAGE_LABELS[task.stage ?? ''] ?? task.stage}` : ''}
											{task.activeMs ? ` · 已跑 ${formatDuration(task.activeMs)}` : ''}
											{task.rejects ? ` · 打回 ${task.rejects} 次` : ''}
										</span>
										{/* 清单 #10：服务端下发的「在等谁、为什么停」得真的出现在这一行上。 */}
										{waiting ? <span className="hub-muted">{waiting}</span> : null}
										{task.closing && !task.waitingFor ? (
											<span className="hub-muted">收尾中（合并与清理自动跑）</span>
										) : null}
										{task.status === 'queued' && task.isolation?.blockedBy ? (
											<span className="hub-muted">排队：等 {task.isolation.blockedBy} 收尾</span>
										) : null}
										{task.isolation?.mode === 'shared' ? (
											<span className="hub-muted">非 git 工作区：写任务一次一个（{task.isolation.reason}）</span>
										) : null}
										{task.error ? <span className="hub-error-text">{task.error}</span> : null}
									</div>
									<div className="hub-actions">
										{task.sessionId ? (
											<Button variant="unstyled" className="ghost" onClick={() => void openSession(task.sessionId!)}>
												打开会话
											</Button>
										) : null}
										{canPauseTask(task) ? (
											<Button
												variant="unstyled"
												className="ghost"
												title="立即中止当前轮并转 waiting（waitingFor: main 的 send）"
												disabled={busyId === task.id}
												onClick={() => void act(task.id, () => api('/api/hub/pause', { id: task.id }), '已暂停')}
											>
												暂停
											</Button>
										) : null}
										{canResumeTask(task) ? (
											<Button
												variant="unstyled"
												className="primary"
												disabled={busyId === task.id}
												onClick={() => void act(task.id, () => api('/api/hub/resume', { id: task.id }), '已续跑')}
											>
												续跑
											</Button>
										) : null}
										{canCancelTask(task) ? (
											<Button
												variant="unstyled"
												className="ghost danger"
												disabled={busyId === task.id}
												onClick={() => void act(task.id, () => api('/api/hub/cancel', { id: task.id }), '已取消')}
											>
												取消
											</Button>
										) : null}
									</div>
								</div>
							);
						})
					) : settled ? (
						<div className="hub-empty">还没有任务。在主脑对话里让它派活，这里就会出现。</div>
					) : null}
					{/* 同上：翻到底就不再显示（不用置灰——置灰的按钮让人一直想点）。 */}
					{settled && hasMore(totals?.tasks, tasks.length) ? (
						<div className="hub-actions">
							<Button
								variant="unstyled"
								className="ghost"
								disabled={busyId === 'more-tasks'}
								onClick={() => void loadMore('tasks')}
							>
								{busyId === 'more-tasks' ? '加载中…' : '加载更多任务'}
							</Button>
						</div>
					) : null}
				</section>

				<section className="hub-section" aria-labelledby="hub-team-title" style={{ display: tab === 'team' ? undefined : 'none' }}>
					<div className="hub-section-head">
						<h2 id="hub-team-title">团队</h2>
						<Button variant="unstyled" className="ghost" onClick={() => setView('agents')}>
							管理岗位
						</Button>
					</div>
					{agents.length ? (
						agents.map((agent) => (
							<div className="hub-row" key={agent.id}>
								<div className="hub-row-main">
									<strong>{agent.id}</strong>
									<span className="hub-muted">
										{agent.kind} · {agent.domain || 'general'} · {agent.spawnable ? `${agent.tools} 工具` : '不可派活'}
										{agent.active ? ` · 在岗 ${agent.active}` : ''}
									</span>
									<span className="hub-muted">{agent.description || '（无描述）'}</span>
									<span className="hub-memory">
										{agent.lastMemory
											? `最近：${agent.lastMemory.did}（${when(agent.lastMemory.at)}）`
											: '还没有记忆'}
									</span>
								</div>
							</div>
						))
					) : settled ? (
						<div className="hub-empty">还没有岗位。先从 base fork 一个。</div>
					) : null}
				</section>
			</div>
		</main>
	);
}
