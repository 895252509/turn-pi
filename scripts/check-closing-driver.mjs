#!/usr/bin/env node
/**
 * 回归检查：收尾流水线驱动（P4-3）——用**假步骤**验证，不碰 git、不碰模型。
 *
 *   node scripts/check-closing-driver.mjs
 *
 * 为什么要先测驱动：如果驱动只对 merge 成立，冲突处理就会变成特例分支。
 * 这里所有步骤都是假的，断言的是「四种结果各自走通」：
 *
 *   done            → 继续下一步，交接数据能传给下一步
 *   failed          → 可重试就重试，超过次数落 failed；不可重试立刻失败
 *   needs-decision  → 转 waiting（waitingFor{action:'answer'}）+ 建卡；答案回来重跑**同一步**
 *   needs-worker    → 委托出去并挂 waitingFor{by:'worker'}
 *
 * 另外锁重启：P1 起收尾游标不落盘（closing 是布尔标记），重启后从头重跑（步骤必须幂等）。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-closing-'));
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_MCP = '0';
mkdirSync(process.env.PI_RUNTIME_DIR, { recursive: true });

const hubClosing = await import(join(root, 'server/hub/closing.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubDecisions = await import(join(root, 'server/hub/decisions.ts'));
const hubFlow = await import(join(root, 'server/hub/decisions-flow.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));

const failures = [];
let passed = 0;
async function ok(name, fn) {
	try {
		await fn();
		passed += 1;
		console.log('ok  :', name);
	} catch (error) {
		failures.push(name);
		console.error('FAIL:', name);
		console.error('     ', error instanceof Error ? error.message : String(error));
	}
}

hubContracts.initHub({
	registry: { start: async () => undefined, open: async () => undefined, find: () => undefined },
	wire() {},
	readCard: async () => ({ id: 'agent-closing', kind: 'domain', tools: ['read'] }),
	listCards: async () => [],
	forkCard: async () => ({ id: 'agent-x', kind: 'domain', tools: [] }),
	countAgents: async () => 1,
	workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
	isWriteTool: () => false,
	isApprovalPending: () => false,
	emit() {},
});

async function reportedTask(goal = '收尾测试') {
	const task = await hubStore.createTask({ goal, agent: 'agent-closing', parent: { sessionId: 'web-parent', taskId: null } });
	await hubStore.transition(task.id, 'running', { sessionId: `s-${task.id}` });
	await hubStore.transition(task.id, 'reported', {
		result: { outcome: 'done', did: '做完了', how: '按计划', pitfalls: [], tools: [], evidence: [] },
	});
	return hubStore.getTask(task.id);
}

/** 按名字排的假步骤；每个都能自定义行为。 */
function step(name, run) {
	return { name, run };
}

await ok('按顺序跑，setData 能传给下一步', async () => {
	const order = [];
	const steps = [
		step('a', async (ctx) => {
			order.push('a');
			await ctx.setData({ note: 'from-a' });
			return { kind: 'done' };
		}),
		step('b', async (ctx) => {
			order.push(`b:${ctx.data.note}`);
			return { kind: 'done', data: { done: true } };
		}),
	];
	const task = await reportedTask('顺序');
	const done = await hubClosing.runClosing(task.id, { steps });
	assert.equal(done.status, 'done');
	assert.deepEqual(order, ['a', 'b:from-a']);
	// P1：收尾游标（步骤 / 交接数据 / 重试计数）不再落盘——`closing` 只是布尔标记，
	// data 是单次调用内的内存量。传参能力靠 order 锁住，不再从任务上读 closing.data。
});

await ok('可重试的失败：重试后成功，游标回到 0', async () => {
	let calls = 0;
	const steps = [
		step('flaky', async () => {
			calls += 1;
			if (calls < 3) return { kind: 'failed', error: '临时故障', retryable: true };
			return { kind: 'done' };
		}),
	];
	const task = await reportedTask('重试');
	const done = await hubClosing.runClosing(task.id, { steps });
	assert.equal(calls, 3);
	assert.equal(done.status, 'done');
	// P1：重试计数是 runClosing 内的局部游标（不落盘）：清零语义由「最终 done」体现。
});

await ok('不可重试的失败：立刻落 failed', async () => {
	let calls = 0;
	const steps = [
		step('hard', async () => {
			calls += 1;
			return { kind: 'failed', error: '配置错误', retryable: false };
		}),
	];
	const task = await reportedTask('硬失败');
	const failed = await hubClosing.runClosing(task.id, { steps });
	assert.equal(calls, 1);
	assert.equal(failed.status, 'failed');
	assert.match(failed.error, /配置错误/);
});

await ok('重试超过上限：落 failed，不无限重试', async () => {
	let calls = 0;
	const steps = [
		step('always', async () => {
			calls += 1;
			return { kind: 'failed', error: '一直失败' };
		}),
	];
	const task = await reportedTask('超限');
	const failed = await hubClosing.runClosing(task.id, { steps });
	assert.equal(calls, hubClosing.MAX_STEP_RETRIES + 1);
	assert.equal(failed.status, 'failed');
});

await ok('needs-decision：挂 waitingOn + 建卡，答完重跑同一步', async () => {
	let calls = 0;
	const steps = [
		step('ask', async () => {
			calls += 1;
			if (calls === 1) {
				return {
					kind: 'needs-decision',
					question: '两个分支都改了同一处，保留哪边？',
					options: [{ id: 'ours', label: '保留我们的' }, { id: 'theirs', label: '保留他们的' }],
				};
			}
			return { kind: 'done' };
		}),
	];
	const task = await reportedTask('问一下');
	// 恢复路径（决策答完）要能重跑同一步，所以步骤表走注入而不是入参。
	hubClosing.setClosingSteps(() => steps);
	try {
		const waiting = await hubClosing.runClosing(task.id);
	// P1：等决策 = 公开 waiting + waitingFor{by:'main',action:'answer',ref:批次}（不再是 closing 情形 + waitingOn）。
	assert.equal(waiting.status, 'waiting');
	assert.equal(waiting.waitingFor?.action, 'answer');
	assert.equal(waiting.waitingFor?.by, 'main');
	const requests = await hubDecisions.batchRequests(waiting.waitingFor.ref);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].to, 'parent');

		await hubFlow.answerDecisions({ ids: [requests[0].id], optionIds: ['ours'] }, { sessionId: 'web-parent', kind: 'agent' });
		assert.equal(calls, 2, '答案回来要重跑同一步');
		assert.equal((await hubStore.getTask(task.id)).status, 'done');
		assert.equal((await hubStore.getTask(task.id)).waitingFor, null);
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}
});

await ok('答案带给重跑的步骤：步骤能按人选的路走', async () => {
	const seen = [];
	const steps = [
		step('ask', async (ctx) => {
			seen.push(ctx.answer?.optionIds?.[0] ?? null);
			if (!ctx.answer) {
				return { kind: 'needs-decision', question: '怎么合？', options: [{ id: 'manual', label: '人工' }, { id: 'retry', label: '重试' }] };
			}
			if (ctx.answer.optionIds[0] === 'manual') return { kind: 'blocked', reason: 'merge 冲突待人工处理' };
			return { kind: 'done' };
		}),
	];
	const task = await reportedTask('答案');
	hubClosing.setClosingSteps(() => steps);
	try {
		const waiting = await hubClosing.runClosing(task.id);
		const requests = await hubDecisions.batchRequests(waiting.waitingFor.ref);
		await hubFlow.answerDecisions({ ids: [requests[0].id], optionIds: ['manual'] }, { sessionId: 'web-parent', kind: 'agent' });
		const after = await hubStore.getTask(task.id);
		assert.deepEqual(seen, [null, 'manual'], '第一次没有答案，重跑时要带上');
		// P1：步骤报 blocked = 等外部（用户）决定 → waiting + waitingFor{by:'user',action:'decide'}。
		assert.equal(after.status, 'waiting');
		assert.equal(after.waitingFor?.by, 'user');
		assert.equal(after.waitingFor?.action, 'decide');
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}
});

await ok('收尾决策绑定批次+实际发问步骤：merge 的 abandon 保树跳过合并，不把 verify 判 failed', async () => {
	const seen = { verify: [], merge: [] };
	const steps = [
		step('verify', async (ctx) => {
			seen.verify.push(ctx.answer?.optionIds?.[0] ?? null);
			// 若答案被错误地交给 verify，它会把 merge 的 abandon 当成验证放弃而判 failed。
			if (ctx.answer?.optionIds?.[0] === 'abandon') return { kind: 'failed', error: 'verify 误吃了 merge 的答案', retryable: false };
			return { kind: 'done', data: { verify: 'passed' } };
		}),
		step('merge', async (ctx) => {
			seen.merge.push(ctx.answer?.optionIds?.[0] ?? null);
			if (!ctx.answer) {
				return {
					kind: 'needs-decision',
					question: '合并冲突：怎么处理？',
					options: [
						{ id: 'delegate', label: '委托' },
						{ id: 'manual', label: '人工' },
						{ id: 'abandon', label: '放弃合并（保树）' },
						{ id: 'retry', label: '重试' },
					],
				};
			}
			if (ctx.answer.optionIds[0] === 'abandon') return { kind: 'done', data: { merge: 'skipped' } };
			if (ctx.answer.optionIds[0] === 'manual') return { kind: 'blocked', reason: 'merge 冲突待人工处理' };
			return { kind: 'done' };
		}),
	];
	const task = await reportedTask('合并放弃绑定');
	hubClosing.setClosingSteps(() => steps);
	try {
		const waiting = await hubClosing.runClosing(task.id);
		assert.equal(waiting.status, 'waiting');
		const events = await hubStore.getTaskEvents(task.id);
		assert.equal(events.filter((event) => event.kind === 'closing').at(-1)?.stage, 'merge', '实际发问步骤写进 closing 事件');
		const requests = await hubDecisions.batchRequests(waiting.waitingFor.ref);
		await hubFlow.answerDecisions({ ids: [requests[0].id], optionIds: ['abandon'] }, { sessionId: 'web-parent', kind: 'agent' });
		const after = await hubStore.getTask(task.id);
		assert.equal(after.status, 'done', 'merge 的 abandon 应保树跳过合并，任务正常收尾');
		assert.deepEqual(seen.merge, [null, 'abandon']);
		assert.deepEqual(seen.verify, [null, null], 'verify 重放时不能拿到 merge 的答案');
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}
});

await ok('收尾决策重名 manual：答案只给发问步骤，verify 的 manual 仍按 verify 语义处理', async () => {
	const seen = { verify: [], merge: [] };
	const steps = [
		step('verify', async (ctx) => {
			seen.verify.push(ctx.answer?.optionIds?.[0] ?? null);
			if (ctx.answer?.optionIds?.[0] === 'manual') return { kind: 'blocked', reason: '验证未通过，等人工处理' };
			return { kind: 'done' };
		}),
		step('merge', async (ctx) => {
			seen.merge.push(ctx.answer?.optionIds?.[0] ?? null);
			if (!ctx.answer) {
				return {
					kind: 'needs-decision',
					question: '合并冲突',
					options: [{ id: 'manual', label: '保树人工处理' }, { id: 'abandon', label: '放弃合并' }],
				};
			}
			if (ctx.answer.optionIds[0] === 'manual') return { kind: 'blocked', reason: 'merge 冲突待人工处理' };
			return { kind: 'done' };
		}),
	];
	const task = await reportedTask('重名 manual');
	hubClosing.setClosingSteps(() => steps);
	try {
		const waiting = await hubClosing.runClosing(task.id);
		const requests = await hubDecisions.batchRequests(waiting.waitingFor.ref);
		await hubFlow.answerDecisions({ ids: [requests[0].id], optionIds: ['manual'] }, { sessionId: 'web-parent', kind: 'agent' });
		const after = await hubStore.getTask(task.id);
		assert.equal(after.status, 'waiting');
		assert.equal(after.waitingFor?.by, 'user');
		assert.equal(after.waitingFor?.reason, 'merge 冲突待人工处理', '应走 merge 的 blocked，而不是 verify 的同名 manual');
		assert.deepEqual(seen.verify, [null, null]);
		assert.deepEqual(seen.merge, [null, 'manual']);
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}
});

await ok('verify 自己的 abandon 正常：绑定到 verify 时按验证放弃落 failed', async () => {
	const steps = [
		step('verify', async (ctx) => {
			if (!ctx.answer) {
				return {
					kind: 'needs-decision',
					question: '验证命令失败',
					options: [{ id: 'retry', label: '重来' }, { id: 'abandon', label: '放弃任务' }],
				};
			}
			if (ctx.answer.optionIds[0] === 'abandon') return { kind: 'failed', error: '验证未通过，按用户选择放弃', retryable: false };
			return { kind: 'done' };
		}),
	];
	const task = await reportedTask('verify 放弃');
	hubClosing.setClosingSteps(() => steps);
	try {
		const waiting = await hubClosing.runClosing(task.id);
		const requests = await hubDecisions.batchRequests(waiting.waitingFor.ref);
		await hubFlow.answerDecisions({ ids: [requests[0].id], optionIds: ['abandon'] }, { sessionId: 'web-parent', kind: 'agent' });
		const after = await hubStore.getTask(task.id);
		assert.equal(after.status, 'failed');
		assert.match(after.error ?? '', /按用户选择放弃/);
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}
});

await ok('收尾决策批次或步骤不明：保持等待，不提前消费答案、不跑步骤', async () => {
	let ran = 0;
	const steps = [
		step('freeze', async () => {
			ran += 1;
			return { kind: 'done' };
		}),
	];
	const task = await reportedTask('找不到步骤');
	// 造现场：closing 事件 stage 是任务 stage（develop），不等于任何收尾步骤名。
	await hubStore.transition(task.id, 'closing', {});
	const asked = await hubDecisions.askBatch(
		{ to: 'parent', questions: [{ question: '怎么处理？', options: [{ id: 'abandon', label: '放弃' }] }] },
		{ sessionId: `s-${task.id}`, taskId: task.id, agent: task.agent, depth: task.depth, parentSessionId: 'web-parent' },
	);
	await hubStore.transition(task.id, 'waiting', { waitingFor: { by: 'main', action: 'answer', ref: asked.batchId } });
	const beforeEvents = (await hubStore.getTaskEvents(task.id)).length;
	hubClosing.setClosingSteps(() => steps);
	try {
		await hubFlow.answerDecisions({ ids: [asked.requests[0].id], optionIds: ['abandon'] }, { sessionId: 'web-parent', kind: 'agent' });
		const after = await hubStore.getTask(task.id);
		assert.equal(after.status, 'waiting', '步骤不明不能解除等待');
		assert.equal(after.waitingFor?.ref, asked.batchId, '原批次等待保持不变');
		assert.equal(ran, 0, '不明绑定不能跑任何步骤');
		assert.equal((await hubStore.getTaskEvents(task.id)).length, beforeEvents, '不明绑定不写任务事件');
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}

	// 批次不匹配：任务等批次 A，答复的是同一任务的另一批 B，不能解除 A。
	const task2 = await reportedTask('错批次');
	const steps2 = [
		step('ask', async (ctx) => {
			if (!ctx.answer) {
				return {
					kind: 'needs-decision',
					question: 'A',
					options: [{ id: 'yes', label: '是' }],
				};
			}
			ran += 1;
			return { kind: 'done' };
		}),
	];
	hubClosing.setClosingSteps(() => steps2);
	try {
		const waiting = await hubClosing.runClosing(task2.id);
		const wrong = await hubDecisions.askBatch(
			{ to: 'parent', questions: [{ question: 'B', options: [{ id: 'yes', label: '是' }] }] },
			{ sessionId: `s-${task2.id}`, taskId: task2.id, agent: task2.agent, depth: task2.depth, parentSessionId: 'web-parent' },
		);
		const before2 = await hubStore.getTaskEvents(task2.id);
		await hubFlow.answerDecisions({ ids: [wrong.requests[0].id], optionIds: ['yes'] }, { sessionId: 'web-parent', kind: 'agent' });
		const after2 = await hubStore.getTask(task2.id);
		assert.equal(after2.status, 'waiting');
		assert.equal(after2.waitingFor?.ref, waiting.waitingFor.ref, '不能拿另一批的答案解除当前批次');
		assert.equal(ran, 0);
		assert.equal((await hubStore.getTaskEvents(task2.id)).length, before2.length);
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}
});

await ok('merge 步骤：没有 worktree 时直接放行', async () => {
	const task = await reportedTask('无 worktree');
	const done = await hubClosing.runClosing(task.id, { steps: [hubClosing.mergeStep] });
	assert.equal(done.status, 'done', '没有 worktree 的 merge 直接放行（no-worktree 数据不再落盘，放行看终态）');
});

await ok('needs-worker：委托出去并挂 waitingOn: worker', async () => {
	const delegated = [];
	const steps = [
		step('delegate', async () => ({ kind: 'needs-worker', goal: '解冲突：a.ts', agent: 'agent-closing' })),
	];
	const task = await reportedTask('委托');
	const waiting = await hubClosing.runClosing(task.id, {
		steps,
		delegate: async (input) => {
			delegated.push(input);
			return { taskId: 't-child-0001' };
		},
	});
	assert.equal(delegated.length, 1);
	assert.equal(delegated[0].step, 'delegate');
	assert.match(delegated[0].goal, /解冲突/);
	// P1：等子任务 = waitingFor{by:'worker',action:'decide',ref:子任务 id}。
	assert.equal(waiting.status, 'waiting');
	assert.equal(waiting.waitingFor?.by, 'worker');
	assert.equal(waiting.waitingFor?.ref, 't-child-0001');
});

await ok('重启续跑：游标不落盘，从头重跑（步骤按约定幂等）', async () => {
	const ran = [];
	const steps = [
		step('first', async () => {
			ran.push('first');
			return { kind: 'done' };
		}),
		step('second', async () => {
			ran.push('second');
			return { kind: 'done' };
		}),
	];
	const task = await reportedTask('续跑');
	// P1：收尾游标改为布尔标记——重启后恢复不知道「跑到哪一步」，从头重跑整条流水线。
	// 这是规格（§A.2）的明确取舍：步骤必须幂等，换来的是不用维护落盘游标。
	const closing = await hubStore.transition(task.id, 'closing', {});
	assert.equal(closing.status, 'running', 'closing 是内部标记，公开情形仍是 running');
	assert.equal(closing.closing, true);
	const done = await hubClosing.runClosing(task.id, { steps });
	assert.deepEqual(ran, ['first', 'second'], '从头重跑（幂等约定）');
	assert.equal(done.status, 'done');
});

await ok('不认识的游标：从头重跑（步骤按约定幂等）', async () => {
	const ran = [];
	const steps = [
		step('only', async () => {
			ran.push('only');
			return { kind: 'done' };
		}),
	];
	const task = await reportedTask('旧游标');
	await hubStore.transition(task.id, 'closing', {});
	const done = await hubClosing.runClosing(task.id, { steps });
	assert.deepEqual(ran, ['only']);
	assert.equal(done.status, 'done');
});

await ok('重启对账：closing 没在等谁要接着跑，reported 不判中断', async () => {
	const task = await reportedTask('重启续做');
	await hubStore.transition(task.id, 'closing', {});
	const waiting = await reportedTask('收尾等人');
	await hubStore.transition(waiting.id, 'closing', {});
	await hubStore.patchTask(waiting.id, { waitingFor: { by: 'main', action: 'answer', ref: 'batch-await' } });
	const reported = await reportedTask('待验收');
	const { interrupted, closing } = await hubStore.reconcileTasks();
	assert.equal(interrupted.includes(task.id), false, '收尾中的任务不是中断');
	assert.equal(interrupted.includes(reported.id), false, '待验收的任务不是中断');
	assert.ok(closing.includes(task.id), '没在等谁的收尾任务要续做');
	assert.equal(closing.includes(waiting.id), false, '在等决策的先别动，等人答');
});

await ok('重启续做：从游标跑完并落 done', async () => {
	const task = await reportedTask('续做完成');
	await hubStore.transition(task.id, 'closing', {});
	hubClosing.setClosingSteps(() => [hubClosing.memoryStep]);
	try {
		await hubClosing.runClosing(task.id);
		assert.equal((await hubStore.getTask(task.id)).status, 'done');
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}
});

await ok('步骤抛异常：和 failed 走同一条重试路，不绕过游标', async () => {
	const task = await reportedTask('抛异常');
	let calls = 0;
	const steps = [
		step('boom', async () => {
			calls += 1;
			throw new Error('磁盘没了');
		}),
	];
	const failed = await hubClosing.runClosing(task.id, { steps });
	assert.equal(failed.status, 'failed');
	assert.match(failed.error, /磁盘没了/);
	assert.equal(calls, 3, 'MAX_STEP_RETRIES=2 → 首次 + 2 次重试');
});

await ok('默认步骤表：冻结在合并前，清理在合并后，归档最后', async () => {
	const names = hubClosing.DEFAULT_CLOSING_STEPS.map((step) => step.name);
	assert.deepEqual(names, ['freeze', 'verify', 'evidence', 'merge', 'remove', 'memory', 'archive']);
	assert.ok(names.indexOf('evidence') < names.indexOf('merge'), '证据要赶在合并前核：worktree 还在，改错行不用重走合并');
	assert.ok(names.indexOf('freeze') < names.indexOf('merge'), '未提交改动必须先冻结才合');
	assert.ok(names.indexOf('remove') > names.indexOf('merge'), '没合过不能删树');
	assert.equal(names[names.length - 1], 'archive', '归档是最后一件事');
	assert.equal(new Set(names).size, names.length, '步骤名要唯一（游标按名字认）');
});

await ok('不在收尾状态：拒绝执行', async () => {
	const task = await reportedTask('状态不对');
	await hubStore.transition(task.id, 'cancelled');
	await assert.rejects(() => hubClosing.runClosing(task.id, { steps: [] }), /收尾步骤不能为空/);
	await assert.rejects(() => hubClosing.runClosing(task.id, { steps: [step('x', async () => ({ kind: 'done' }))] }), /不能在收尾/);
});

rmSync(dir, { recursive: true, force: true });
if (failures.length) {
	console.error(`closing-driver check: ${failures.length} 项失败`);
}

await reportGate({
	name: 'check-closing-driver',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `closing-driver check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `closing-driver check: ok (${passed}/${passed})` },
});
