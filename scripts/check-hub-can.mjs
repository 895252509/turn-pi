#!/usr/bin/env node
/**
 * 回归检查：`can(principal, action, resource)` 权限矩阵（P2c / spec §F）。
 *
 *   node scripts/check-hub-can.mjs
 *
 * 锁住：
 *  - main 全部允许；system 只允许 internal；
 *  - worker 可操作自己派生的任务（parent.sessionId）/ 当前执行任务（sessionId）/ 自己拥有的计划
 *    （ownerTaskId / createdBy / parentSessionId 等价字段）；
 *  - 决策：worker ask/forward 不能 to=user；answer/forward 只认 to 指向自己的决策，
 *    问用户的决策 agent 不能代答；
 *  - 缺 kind 的调用方按 worker 处理（旧守卫口径）。
 */
import assert from 'node:assert/strict';
import { reportGate } from './lib/gate.mjs';

const { can, principalOf } = await import(new URL('../server/hub/can.ts', import.meta.url));

const failures = [];
let passed = 0;
function ok(name, fn) {
	try {
		fn();
		passed += 1;
		console.log('ok  :', name);
	} catch (error) {
		failures.push(name);
		console.error('FAIL:', name);
		console.error('     ', error instanceof Error ? error.message : String(error));
	}
}

const main = { kind: 'main', sessionId: 'web-main' };
const system = { kind: 'system', sessionId: 'hub-system' };
const worker = { kind: 'worker', sessionId: 's-worker', taskId: 't-current' };

const spawned = { id: 't-child', sessionId: 's-child', parent: { sessionId: 's-worker', taskId: 't-current' } };
const current = { id: 't-current', sessionId: 's-worker', parent: { sessionId: 'web-main', taskId: null } };
const foreign = { id: 't-foreign', sessionId: 's-other', parent: { sessionId: 's-other-worker', taskId: null } };
const ownPlan = {
	id: 'p-own',
	ownerTaskId: 't-current',
	parentSessionId: 's-worker',
	createdBy: { sessionId: 's-worker', taskId: 't-current', agent: 'agent-x' },
};
const legacyPlan = {
	id: 'p-legacy',
	parentSessionId: 's-worker',
	createdBy: { sessionId: 's-worker', taskId: null, agent: null },
};
const foreignPlan = {
	id: 'p-foreign',
	ownerTaskId: 't-foreign',
	parentSessionId: 's-other-worker',
	createdBy: { sessionId: 's-other-worker', taskId: 't-foreign', agent: 'agent-x' },
};
const ownDecision = { to: 'parent', toSessionId: 's-worker', from: { sessionId: 's-child', taskId: 't-child' } };
const foreignDecision = { to: 'parent', toSessionId: 's-other', from: { sessionId: 's-other', taskId: 't-foreign' } };
const userDecision = { to: 'user', toSessionId: null, from: { sessionId: 's-child', taskId: 't-child' } };

await ok('main：全部动作允许', () => {
	const actions = ['spawn', 'status', 'send', 'cancel', 'pause', 'report', 'accept', 'plan', 'ask', 'answer', 'forward', 'decide', 'internal'];
	for (const action of actions) {
		assert.equal(can(main, action, { task: foreign, plan: foreignPlan }), true, `main 应允许 ${action}`);
	}
	assert.equal(can(main, 'cancel', { task: foreign }), true);
	assert.equal(can(main, 'forward', { decision: ownDecision }), true);
});

await ok('system：只允许 internal', () => {
	const actions = ['spawn', 'status', 'send', 'cancel', 'pause', 'report', 'accept', 'plan', 'ask', 'answer', 'forward', 'decide'];
	for (const action of actions) {
		assert.equal(can(system, action, { task: current, plan: ownPlan }), false, `system 不许 ${action}`);
	}
	assert.equal(can(system, 'internal', { task: foreign }), true);
});

await ok('worker：自己派生的任务 / 当前执行的任务可操作，别人的不行', () => {
	// 派活者视角（parent.sessionId）：send / cancel / pause / accept；status 两边都能看。
	for (const action of ['status', 'send', 'cancel', 'pause', 'accept']) {
		assert.equal(can(worker, action, { task: spawned }), true, `spawned 允许 ${action}`);
		assert.equal(can(worker, action, { task: foreign }), false, `foreign 拒绝 ${action}`);
	}
	assert.equal(can(worker, 'status', { task: current }), true, '当前任务也能看自己的状态');
	// 执行者视角（task.sessionId）：report / ask / status；不能对自己的任务做派活者动作。
	for (const action of ['send', 'cancel', 'pause', 'accept']) {
		assert.equal(can(worker, action, { task: current }), false, `current 拒绝派活者动作 ${action}`);
	}
	assert.equal(can(worker, 'status', { task: foreign }), false);
	assert.equal(can(worker, 'report', { task: current }), true);
	assert.equal(can(worker, 'report', { task: spawned }), false, '派活者不能替执行者交卷');
	assert.equal(can(worker, 'report', { task: foreign }), false);
	assert.equal(can(worker, 'ask', { task: current }), true);
	assert.equal(can(worker, 'ask', { task: spawned }), false);
	assert.equal(can(worker, 'ask', { task: foreign }), false);
	assert.equal(can(worker, 'internal', { task: current }), false);
});

await ok('worker：计划归属（ownerTaskId / createdBy / parentSessionId 等价字段）', () => {
	assert.equal(can(worker, 'plan', { plan: ownPlan }), true);
	assert.equal(can(worker, 'plan', { plan: legacyPlan }), true);
	assert.equal(can(worker, 'plan', { plan: foreignPlan }), false);
	assert.equal(can(worker, 'spawn', { plan: ownPlan }), true);
	assert.equal(can(worker, 'spawn', { plan: foreignPlan }), false);
	// ownerTaskId 指别的任务时不能靠 parentSessionId 兜底绕过
	assert.equal(
		can(worker, 'plan', { plan: { ownerTaskId: 't-foreign', parentSessionId: 's-worker' } }),
		false,
	);
	// 查得到 ownerTask 时按它的 sessionId 判归属
	assert.equal(
		can(worker, 'plan', {
			plan: { ownerTaskId: 't-owned-by-session', parentSessionId: 's-other' },
			ownerTask: { id: 't-owned-by-session', sessionId: 's-worker' },
		}),
		true,
	);
	// 新建计划（id 为空）：班次必须给出 createdBy.taskId 且挂在自己正在执行的 (planId, stepId) 下。
	const draft = {
		id: null,
		parentSessionId: 's-worker',
		parentPlanId: 'p-parent',
		parentStepId: 'develop',
		createdBy: { sessionId: 's-worker', taskId: 't-current', agent: 'agent-x' },
	};
	const boundTask = { id: 't-current', sessionId: 's-worker', parent: { sessionId: 'web-main' }, planId: 'p-parent', stepId: 'develop' };
	assert.equal(can(worker, 'plan', { plan: draft, ownerTask: boundTask }), true);
	assert.equal(
		can(worker, 'plan', { plan: { ...draft, parentStepId: 'merge' }, ownerTask: boundTask }),
		false,
		'不在自己正在执行的步骤下不能建子计划',
	);
	assert.equal(
		can(worker, 'plan', { plan: draft, ownerTask: { ...boundTask, planId: null, stepId: null } }),
		false,
		'任务没有计划归属不能建子计划',
	);
	assert.equal(can(worker, 'plan', { plan: draft, ownerTask: null }), false, '查不到归属任务不能建子计划');
	assert.equal(
		can(worker, 'plan', {
			plan: { ...draft, createdBy: { sessionId: 's-worker', taskId: null, agent: null } },
			ownerTask: null,
		}),
		false,
		'班次没有任务归属不能凭同会话建顶层计划',
	);
	// 已有计划（有 id）：createdBy.taskId 的建计划会话 / 归属会话仍能读改关。
	const existingPlan = {
		id: 'p-child',
		parentSessionId: 's-worker',
		parentPlanId: 'p-parent',
		parentStepId: 'develop',
		createdBy: { sessionId: 's-worker', taskId: 't-current', agent: 'agent-x' },
	};
	assert.equal(can({ kind: 'worker', sessionId: 's-worker', taskId: null }, 'plan', { plan: existingPlan }), true);
	assert.equal(can(worker, 'plan', { plan: existingPlan }), true);
	assert.equal(can({ kind: 'worker', sessionId: 's-other' }, 'plan', { plan: existingPlan }), false);
});

await ok('worker：决策路由与 ACL（P2b 行为不回退）', () => {
	assert.equal(can(worker, 'ask', { task: current, to: 'parent' }), true);
	assert.equal(can(worker, 'ask', { task: current, to: 'user' }), false, 'worker ask 不能直问用户');
	assert.equal(can(worker, 'forward', { task: current, to: 'user' }), false, 'worker forward 不能直给用户');
	assert.equal(can(worker, 'answer', { decision: ownDecision }), true);
	assert.equal(can(worker, 'answer', { decision: foreignDecision }), false);
	assert.equal(can(worker, 'forward', { decision: ownDecision }), true);
	assert.equal(can(worker, 'answer', { decision: userDecision }), false, '问用户的决策 agent 不能代答');
	assert.equal(can(worker, 'forward', { decision: userDecision }), false, '问用户的决策 agent 不能代转');
	assert.equal(can(main, 'answer', { decision: userDecision }), false, '主脑会话也不能代用户答');
	assert.equal(can(main, 'ask', { task: current, to: 'user' }), true, '主脑可 to=user');
});

await ok('principalOf：缺 kind 按 worker；显式 kind 原样保留', () => {
	assert.equal(principalOf({ sessionId: 's-x' }).kind, 'worker');
	assert.equal(principalOf({ sessionId: 's-x', kind: 'main' }).kind, 'main');
	assert.equal(principalOf({ sessionId: 's-x', taskId: 't-1' }).taskId, 't-1');
});

if (failures.length) {
	console.error(`hub-can check: ${failures.length} 项失败`);
}

await reportGate({
	name: 'check-hub-can',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `hub-can check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `hub-can check: ok (${passed}/${passed})` },
});
