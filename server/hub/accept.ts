/**
 * 验收与收尾（P4-1 / P4-2 / P4-3 骨架）。
 *
 * 交卷（`hub_report`）只是把稿子递上来；**验收**才决定它算不算数：
 *
 *   reported ──accept──▶ closing ──pipeline──▶ done
 *       ▲                   │
 *       └──────reject───────┘（回 running，rejects++，反馈投递给 worker）
 *
 * 为什么收尾是显式操作而不是状态钩子：merge / 清理这些步骤有副作用，
 * 必须能重试、能续跑；状态钩子一旦失败就会把任务卡在半个终态（见 docs/known-issues.md「中枢语义 / 工具 / 状态机」）。
 *
 * 收尾流水线在 closing.ts：freeze → verify → merge → remove → memory → archive。
 * **只有 merge 成功才删 worktree**——没合过就删等于把活干丢了。
 */
import { deps } from './contracts.ts';
import type { HubChat } from './contracts.ts';
import { appendInbox } from './inbox.ts';
import { deliverInBackground } from './deliver.ts';
import { runClosing, setClosingDelegate } from './closing.ts';
import { setStepAcceptance } from './plan-store.ts';
import { emitTask } from './task-view.ts';
import {
	HUB_LIMITS,
	attachSessionHooks,
	awaitsAcceptance,
	getTask,
	inClosing,
	isTerminal,
	listTasks,
	patchTask,
	transition,
} from './task-store.ts';
import { spawnTask } from './spawn.ts';
import type { SpawnBinding } from './spawn.ts';
import type { Task } from './task-store.ts';
import { clip, hubError } from './util.ts';
import { listRequests, pendingDecisionsForTaskTree } from './decisions.ts';
import { can, principalOf } from './can.ts';
import type { CanCaller } from './can.ts';

async function openTaskChat(task: Task): Promise<HubChat | undefined> {
	const { registry, wire } = deps();
	if (!task.sessionId) return undefined;
	let chat = registry.find(task.sessionId);
	if (!chat) {
		try {
			chat = await registry.open({
				clientId: `hub:accept:${task.id}`,
				agentId: task.agent,
				domain: 'general',
				sessionId: task.sessionId,
			});
			wire(chat);
		} catch (error) {
			process.stderr.write(
				`[hub] 验收时打不开班次会话 ${task.sessionId}：${error instanceof Error ? error.message : String(error)}\n`,
			);
			return undefined;
		}
		// 重开的班次会话也要记账（activeMs / 用量）：验收后续跑的那一轮不能变成没人记账。
		attachSessionHooks(task, chat);
	}
	return chat;
}

function assertCanAccept(task: Task, caller: CanCaller): void {
	// 权限收敛到 can()：main 全部允许；worker 只能验收自己会话派生的任务（派活者视角）。
	if (!can(principalOf(caller), 'accept', { task })) {
		throw hubError('E_FORBIDDEN', '只有派活者能验收这个任务');
	}
}

/**
 * 子任务交卷并被验收后，把父任务从「等执行者」里放出来，接着跑它停下的那一步。
 *
 * 这就是 merge 冲突选「起一个解冲突任务」的闭环：子任务在同一个 worktree 里改完，
 * 父任务的 merge step 重跑一次——不需要任何 merge 专用状态。
 */
async function resumeParentOf(task: Task): Promise<void> {
	const parentId = task.parent.taskId;
	if (!parentId) return;
	const parent = await getTask(parentId);
	if (!parent || !inClosing(parent)) return;
	if (parent.waitingFor?.by !== 'worker' || parent.waitingFor.action !== 'decide' || parent.waitingFor.ref !== task.id) return;
	// 不先清 waitingFor：`reason: 'closing:<step>'` 是 runClosing 重跑那一步的依据
	// （P1 游标不落盘，只能从 waitingFor 里读）；resume 事件自己会把等待清掉。
	await runClosing(parent.id);
}

/**
 * 收尾需要执行者时：在同一个 worktree 里派一个子任务，交卷后父任务接着收尾。
 *
 * 归属**继承**父任务的 `planId` / `stepId`（P0b）：解冲突是这个步骤下的活，不是新的一支，
 * 更不该替主脑新建计划。父任务是退役前派下的、没有计划归属时才退成 `{ direct: true }`。
 */
async function delegateClosingWorker(input: { task: Task; step: string; goal: string; agent?: string }): Promise<{ taskId: string }> {
	const { task } = input;
	const binding: SpawnBinding =
		task.planId && task.stepId ? { planId: task.planId, stepId: task.stepId } : { direct: true };
	const result = await spawnTask(
		binding,
		{
			goal: input.goal,
			agent: input.agent ?? task.agent,
			intoWorktree: task.worktreeId ?? undefined,
			workspaceId: task.workspaceId ?? undefined,
		},
		{
			sessionId: task.parent.sessionId,
			taskId: task.id,
			workspaceId: task.workspaceId,
			agent: task.parent.agent,
			domain: task.parent.domain,
		},
	);
	return { taskId: result.taskId };
}

/** 恢复路径（决策答完）也要能委托：注册一次，驱动自己取。 */
setClosingDelegate(delegateClosingWorker);

async function assertNoPendingChildDecisions(task: Task): Promise<void> {
	const [tasks, requests] = await Promise.all([
		listTasks({ limit: 1000 }),
		listRequests({ status: 'pending', limit: 200 }),
	]);
	const pending = pendingDecisionsForTaskTree(task.id, tasks, requests);
	if (!pending.length) return;
	throw hubError(
		'E_STATE',
		`任务 ${task.id} 还有未答子决策：${pending.map((request) => `${request.id}（${request.question}）`).join('、')}；先用 hub_answer / hub_forward 处理再验收`,
	);
}

/** 验收通过：reported → closing → done。重复调用直接返回已完成的任务（幂等）。 */
export async function acceptTask(taskId: string, caller: CanCaller): Promise<Task> {
	const task = await getTask(taskId);
	if (!task) throw hubError('E_NOT_FOUND', `任务不存在：${taskId}`);
	assertCanAccept(task, caller);
	if (isTerminal(task)) return task;
	// 父任务有未答子决策时不能验收：先让主脑处理子决策（spec §E）。
	await assertNoPendingChildDecisions(task);
	// 已经在收尾（closing 标记）：接着跑流水线，幂等。
	if (inClosing(task)) return runClosing(task.id);
	// 能验收 ⇔ fold 说这笔账是「等验收」（`reported`；迁移期的 legacy-exhausted 也能直接验收）。
	if (!awaitsAcceptance(task)) {
		throw hubError('E_STATE', `任务在 ${task.status}，只有 reported 能验收`);
	}
	try {
		// 流水线自己负责 reported → closing、步骤游标、重试与终态（P4-3）。
		// 验收是主脑的动作：事实层（history）记 by=main + reason，判断层写 step.acceptance。
		const done = await runClosing(task.id, {
			delegate: delegateClosingWorker,
			historyBy: 'main',
			historyReason: `hub_accept：验收通过（${caller.sessionId}）`,
		});
		if (done.status === 'done') {
			await markStepAccepted(done);
			await resumeParentOf(done);
		}
		return done;
	} catch (error) {
		// 意外错误（磁盘、并发 accept）不落 failed：收尾可以重跑，任务还是 closing，
		// 再点一次验收 / 重启对账都能接着做。落 failed 是不可逆的，代价太大。
		const message = clip(error instanceof Error ? error.message : String(error), 300);
		const current = await getTask(task.id);
		if (current && inClosing(current)) {
			const patched = await patchTask(task.id, { error: `收尾失败：${message}` }).catch(() => undefined);
			if (patched) emitTask(patched, 'closing');
		}
		throw error;
	}
}

/**
 * 验收顺带写判断层：任务所属的 step 追加一条 `accepted` 判断（`by: 'main'`，
 * `plan-store.setStepAcceptance`）。状态不落盘：读的时候按判断 + 任务事实现算。
 *
 * 计划侧写失败**不能**把已经收完的任务打回去：任务是既成事实，判断可以补；
 * 这里只告警。没绑计划 / 计划已关闭也同样跳过。
 */
async function markStepAccepted(task: Task): Promise<void> {
	if (!task.planId || !task.stepId) return;
	try {
		await setStepAcceptance(task.planId, task.stepId, {
			state: 'accepted',
			by: 'main',
			reason: `hub_accept：任务 ${task.id} 验收通过`,
		});
	} catch (error) {
		process.stderr.write(
			`[hub] 写计划步骤判断失败（${task.planId}/${task.stepId}）：${error instanceof Error ? error.message : String(error)}\n`,
		);
	}
}

/** 打回重做：report 的稿子不进记忆，任务回 running，反馈投递给 worker。 */
export async function rejectTask(taskId: string, caller: CanCaller, note?: string): Promise<Task> {
	const task = await getTask(taskId);
	if (!task) throw hubError('E_NOT_FOUND', `任务不存在：${taskId}`);
	assertCanAccept(task, caller);
	if (task.status !== 'reported') {
		throw hubError('E_STATE', `任务在 ${task.status}，只有 reported 能打回`);
	}
	// 打回只认「已交卷、还没进收尾」。
	const reason = clip(String(note ?? '').trim() || '验收未通过，按原目标重做', 1_000);
	if ((task.rejects ?? 0) >= HUB_LIMITS.maxRejects) {
		// 打回是有成本的：每一轮都重新烧一次模型的上下文。到上限还不说「怎么办」，只会无限返修。
		throw hubError(
			'E_REJECT_LIMIT',
			`任务 ${task.id} 已经被打回 ${task.rejects} 次（上限 ${HUB_LIMITS.maxRejects}）：再打回只会再烧一轮。现在选一个：accept 收下当前版本 / hub_cancel 后把目标写清重派 / 用 hub_ask 让用户决定「按哪条判据继续」。`,
		);
	}
	const rejects = (task.rejects ?? 0) + 1;
	const running = await transition(task.id, 'running', { error: null, rejects });
	emitTask(running, 'resumed');
	const text = `验收未通过（第 ${rejects} 次打回）：${reason}\n按反馈改完再调用 hub_report，写清楚这次改了什么。`;
	const chat = await openTaskChat(task);
	if (!chat) {
		await appendInbox(task.parent.sessionId, {
			v: 2,
			id: `msg-reject-undelivered-${task.id}-${rejects}`,
			kind: 'system',
			seq: 0,
			at: Date.now(),
			taskId: task.id,
			text: `打回已记录，但班次会话打不开，任务回 running 等续跑。${text}`,
		}).catch(() => undefined);
		return running;
	}
	// 投递不 await：await 它 = 等 worker 把返修那一整轮跑完，主脑的 tool call 会挂几分钟。
	// deliver / prompt(steer|prompt) 的选择在 deliverInBackground 里。
	deliverInBackground(chat, text, '打回反馈', task.id);
	return running;
}
