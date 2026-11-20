/**
 * 收尾流水线（P4-3）。
 *
 * 一个任务验收通过后要走若干步：freeze → verify → merge → remove → memory → archive。
 * 关键设计：**步骤只回答「做完了 / 失败 / 需要谁」，不认识状态机**。
 *
 *   done            → 记下交接数据，继续下一步
 *   failed          → 可重试就重试，超过次数落 failed
 *   needs-decision  → 挂 `waitingOn: decision` + 建卡，等人答完**重跑这一步**
 *   needs-worker    → 委托一个子任务（同一个 worktree），挂 `waitingOn: worker`，交卷后重跑
 *
 * 为什么不是状态钩子：merge、删 worktree 都有副作用，必须能重试、能续跑；
 * 钩子失败一次就会把任务卡在半个终态（见 hub-decisions.md §3.3）。
 *
 * 为什么不是通用插件框架：步骤表是固定数组。要的只是「同一流程装不同步骤」，
 * 不是「步骤可以来自任何地方」。
 */
import { deps } from './contracts.ts';
import { askBatch } from './decisions.ts';
import { appendMemoryEntry } from './memory.ts';
import { emitTask } from './task-view.ts';
import { getTask, patchTask, transition } from './task-store.ts';
import type { Task } from './task-store.ts';
import { clip, hubError } from './util.ts';

export type StepOutcome =
	| { kind: 'done'; data?: Record<string, unknown> }
	| { kind: 'failed'; error: string; retryable?: boolean }
	| {
			kind: 'needs-decision';
			question: string;
			details?: string;
			options: { id: string; label: string; hint?: string }[];
	  }
	| { kind: 'needs-worker'; goal: string; agent?: string };

export interface ClosingContext {
	task: Task;
	step: string;
	/** 前面步骤留下的交接数据（只读拷贝）。 */
	data: Record<string, unknown>;
	/** 写交接数据；下一步能读到。 */
	setData(patch: Record<string, unknown>): Promise<void>;
}

export interface ClosingStep {
	name: string;
	run(ctx: ClosingContext): Promise<StepOutcome>;
}

/** 一个步骤最多重试几次；超过就落 failed，别无限重试掩盖问题。 */
export const MAX_STEP_RETRIES = 2;

export interface ClosingOptions {
	steps: ClosingStep[];
	/** `needs-worker` 的落点：默认由 accept.ts 起一个同 worktree 的子任务。 */
	delegate?: (input: { task: Task; step: string; goal: string; agent?: string }) => Promise<{ taskId: string }>;
}

/** 交卷那一版进岗位记忆；打回过的稿子不会走到这里。 */
export const memoryStep: ClosingStep = {
	name: 'memory',
	async run({ task }) {
		if (!task.result) return { kind: 'done' };
		await appendMemoryEntry({
			v: 1,
			ts: Date.now(),
			taskId: task.id,
			agent: task.agent,
			workspaceId: task.workspaceId,
			outcome: task.result.outcome,
			did: task.result.did,
			how: task.result.how,
			pitfalls: task.result.pitfalls,
			tools: task.result.tools,
			evidence: task.result.evidence,
			...(task.result.cost ? { cost: task.result.cost } : {}),
		}).catch(() => undefined);
		return { kind: 'done' };
	},
};

export const DEFAULT_CLOSING_STEPS: ClosingStep[] = [memoryStep];

/**
 * 步骤表是**应用配置**，不是每次调用传进来的参数：决策答完、子任务交卷后要「重跑同一步」，
 * 那些恢复路径拿不到当初调用者的参数。所以默认表用注入的方式给（检查脚本会临时换掉它）。
 */
let stepsProvider: () => ClosingStep[] = () => DEFAULT_CLOSING_STEPS;

export function setClosingSteps(provider: () => ClosingStep[]): void {
	stepsProvider = provider;
}

export function closingSteps(): ClosingStep[] {
	return stepsProvider();
}

function nextStepName(steps: readonly ClosingStep[], current: string): string {
	const index = steps.findIndex((step) => step.name === current);
	if (index === -1) return steps[0]?.name ?? 'done';
	return steps[index + 1]?.name ?? 'done';
}

/**
 * 跑收尾。幂等：已在 done 直接返回；从游标处接着跑（重启也成立）。
 *
 * `steps` 由调用方给——生产用 `DEFAULT_CLOSING_STEPS`，检查用假步骤证明机制不是 merge 形状。
 */
export async function runClosing(taskId: string, options: Partial<ClosingOptions> = {}): Promise<Task> {
	const steps = options.steps ?? stepsProvider();
	if (!steps.length) throw hubError('E_ARGS', '收尾步骤不能为空');
	let task = await getTask(taskId);
	if (!task) throw hubError('E_NOT_FOUND', `任务不存在：${taskId}`);
	if (task.status === 'done') return task;
	if (task.status === 'reported') {
		task = await transition(task.id, 'closing', {
			waitingOn: null,
			closing: { step: steps[0].name, retries: 0 },
		});
		emitTask(task, 'closing');
	}
	if (task.status !== 'closing') throw hubError('E_STATE', `任务在 ${task.status}，不能在收尾`);

	for (;;) {
		const cursor = task.closing ?? { step: steps[0].name, retries: 0 };
		const index = steps.findIndex((step) => step.name === cursor.step);

		// `done` 是游标的终点（不是步骤名）；步骤名不认识（旧版本步骤表）→ 从头重跑，步骤按约定必须幂等。
		if (cursor.step === 'done') break;
		if (index === -1) {
			task = await patchTask(task.id, { closing: { step: steps[0].name, retries: 0, ...(cursor.data ? { data: cursor.data } : {}) } });
			continue;
		}

		const step = steps[index];
		const data: Record<string, unknown> = { ...(cursor.data ?? {}) };
		const ctx: ClosingContext = {
			task,
			step: step.name,
			data,
			async setData(patch) {
				Object.assign(data, patch);
				task = await patchTask(task.id, { closing: { ...cursor, data: { ...data } } });
			},
		};

		const outcome = await step.run(ctx);
		if (outcome.kind === 'done') {
			task = await patchTask(task.id, {
				closing: {
					step: nextStepName(steps, step.name),
					retries: 0,
					...(Object.keys(data).length || outcome.data ? { data: { ...data, ...(outcome.data ?? {}) } } : {}),
				},
			});
			continue;
		}

		if (outcome.kind === 'failed') {
			const retries = cursor.retries + 1;
			if (outcome.retryable !== false && retries <= MAX_STEP_RETRIES) {
				task = await patchTask(task.id, { closing: { ...cursor, retries } });
				continue;
			}
			const failed = await transition(task.id, 'failed', { error: clip(outcome.error, 500) });
			emitTask(failed, 'failed');
			return failed;
		}

		if (outcome.kind === 'needs-decision') {
			const { registry } = deps();
			const asked = await askBatch(
				{
					to: 'parent',
					questions: [
						{
							question: clip(outcome.question, 300),
							...(outcome.details ? { details: outcome.details } : {}),
							options: outcome.options,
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
			const waiting = await patchTask(task.id, {
				waitingOn: { kind: 'decision', ref: asked.batchId, owner: 'main', since: Date.now() },
			});
			emitTask(waiting, 'waiting');
			return waiting;
		}

		// needs-worker：委托出去，父任务等它交卷后重跑同一步。
		if (!options.delegate) {
			const failed = await transition(task.id, 'failed', { error: '收尾需要执行者，但没有可用的委托入口' });
			emitTask(failed, 'failed');
			return failed;
		}
		const child = await options.delegate({ task, step: step.name, goal: outcome.goal, agent: outcome.agent });
		const waiting = await patchTask(task.id, {
			waitingOn: { kind: 'worker', ref: child.taskId, owner: 'worker', since: Date.now() },
		});
		emitTask(waiting, 'waiting');
		return waiting;
	}

	const done = await transition(task.id, 'done', { waitingOn: null, endedAt: Date.now() });
	emitTask(done, 'done');
	return done;
}
