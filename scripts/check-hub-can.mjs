#!/usr/bin/env node
/**
 * 回归检查：`can(principal, action, resource)` 权限矩阵（P2c / spec §F）。
 *
 *   node scripts/check-hub-can.mjs
 *
 * 锁住：
 *  - main 除普通任务 accept 外全部允许；system 只允许 internal；
 *  - worker 可操作自己派生的任务（parent.sessionId）/ 当前执行任务（sessionId）/ 自己拥有的计划
 *    （ownerTaskId / createdBy / parentSessionId 等价字段）；
 *  - 普通任务 accept 只允许直接派发会话（main 或领任务的 worker）：
 *    拒绝无归属 / 跨会话 / 跨级 / 自己验自己 / internal 任务冒充；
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

await ok('main：除普通任务 accept 外全部动作允许', () => {
	const actions = ['spawn', 'status', 'send', 'cancel', 'pause', 'report', 'plan', 'ask', 'answer', 'forward', 'decide', 'internal'];
	for (const action of actions) {
		assert.equal(can(main, action, { task: foreign, plan: foreignPlan }), true, `main 应允许 ${action}`);
	}
	assert.equal(can(main, 'cancel', { task: foreign }), true);
	assert.equal(can(main, 'forward', { decision: ownDecision }), true);
	assert.equal(can(main, 'accept', { task: foreign }), false, 'main 不能验收不是自己派发的任务');
});

await ok('system：只允许 internal', () => {
	const actions = ['spawn', 'status', 'send', 'cancel', 'pause', 'report', 'accept', 'plan', 'ask', 'answer', 'forward', 'decide'];
	for (const action of actions) {
		assert.equal(can(system, action, { task: current, plan: ownPlan }), false, `system 不许 ${action}`);
	}
	assert.equal(can(system, 'internal', { task: foreign }), true);
});

await ok('accept：只有直接派发会话可验收（main A 派 B、B 派 C；拒绝无归属/跨会话/跨级/自验/internal）', () => {
	// A（主脑 web-main）派 B；B（worker 会话 s-worker）派 C。
	const taskB = { id: 't-b', sessionId: 's-b', parent: { sessionId: 'web-main', taskId: null } };
	const taskC = { id: 't-c', sessionId: 's-c', parent: { sessionId: 's-worker', taskId: 't-current' } };
	const orphan = { id: 't-orphan', sessionId: 's-orphan', parent: { sessionId: null, taskId: null } };
	const noParent = { id: 't-no-parent', sessionId: 's-no-parent' };
	const selfParent = { id: 't-self', sessionId: 's-self', parent: { sessionId: 's-self', taskId: 't-self' } };
	const internalTask = { id: 't-internal', sessionId: 's-internal', parent: { sessionId: 'system', taskId: null }, internal: true };
	// 正向：A 可验 B，B 可验 C。
	assert.equal(can(main, 'accept', { task: taskB }), true, 'A 主脑可验自己派的 B');
	assert.equal(can(worker, 'accept', { task: taskC }), true, 'B worker 可验自己派的 C');
	// 跨级：A 不能验 C。
	assert.equal(can(main, 'accept', { task: taskC }), false, 'A 不能越级验 C');
	assert.equal(can(worker, 'accept', { task: taskB }), false, 'B 不能验 A 派的 B');
	// 跨会话：另一主脑 / 同卡不同会话不能验。
	assert.equal(can({ kind: 'main', sessionId: 'web-other' }, 'accept', { task: taskB }), false, '另一主脑不能验 B');
	assert.equal(can({ kind: 'worker', sessionId: 's-other-worker' }, 'accept', { task: taskC }), false, '同卡不同会话不能验 C');
	// 无归属 / 自己验自己 / internal 冒充。
	assert.equal(can(main, 'accept', { task: orphan }), false, '无归属任务不能验');
	assert.equal(can(worker, 'accept', { task: noParent }), false, '没有 parent 的任务不能验');
	assert.equal(can({ kind: 'worker', sessionId: 's-self' }, 'accept', { task: selfParent }), false, '自己不能验自己');
	assert.equal(can({ kind: 'worker', sessionId: 's-b' }, 'accept', { task: taskB }), false, '执行者不能验自己正在执行的任务');
	assert.equal(can(main, 'accept', { task: internalTask }), false, '普通 main 不能接管 internal 任务');
	assert.equal(can({ kind: 'worker', sessionId: 'system' }, 'accept', { task: internalTask }), false, '普通 caller 不能冒充 internal 系统通路');
	assert.equal(can(system, 'accept', { task: internalTask }), false, 'system 仍只允许 internal，不走 accept');
	// 其他动作权限不受影响（main 通配仍然成立）。
	assert.equal(can(main, 'cancel', { task: taskC }), true, 'main 的 cancel 不被验收收窄影响');
	assert.equal(can(main, 'send', { task: taskC }), true, 'main 的 send 不被验收收窄影响');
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

await ok('worker：计划归属（P3 只认 ownerTaskId）', () => {
	assert.equal(can(worker, 'plan', { plan: ownPlan }), true);
	assert.equal(can(worker, 'plan', { plan: legacyPlan }), false, '没有 ownerTaskId 的旧计划 worker 不再靠父会话兜底');
	assert.equal(can(worker, 'plan', { plan: foreignPlan }), false);
	assert.equal(can(worker, 'spawn', { plan: ownPlan }), true);
	assert.equal(can(worker, 'spawn', { plan: foreignPlan }), false);
	// ownerTaskId 指别的任务时不能靠旧字段兜底绕过
	assert.equal(can(worker, 'plan', { plan: { ownerTaskId: 't-foreign', createdBy: { sessionId: 's-worker' } } }), false);
	// 查得到 ownerTask 时按它的 sessionId 判归属（ownerTaskId 属于自己的会话任务）
	assert.equal(
		can(worker, 'plan', {
			plan: { ownerTaskId: 't-owned-by-session' },
			ownerTask: { id: 't-owned-by-session', sessionId: 's-worker' },
		}),
		true,
	);
	// 新建计划：worker 必须把 ownerTaskId 设成自己的 task.id
	const draft = { id: null, ownerTaskId: 't-current' };
	assert.equal(can(worker, 'plan', { plan: draft }), true);
	assert.equal(can(worker, 'plan', { plan: { id: null, ownerTaskId: null } }), false, 'worker 不能建 ownerTaskId=null 的主脑计划');
	assert.equal(can(worker, 'plan', { plan: { id: null, ownerTaskId: 't-foreign' } }), false, 'worker 不能替别的任务建计划');
	assert.equal(can({ kind: 'worker', sessionId: 's-worker', taskId: null }, 'plan', { plan: draft }), false, '没有 taskId 的 worker 不能建计划');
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
