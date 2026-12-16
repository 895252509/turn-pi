#!/usr/bin/env node
/**
 * 回归检查：P3 显式清单后的「读侧出路 / 对账」——旧 blocked 派生与 plan-hints 已删。
 *
 *   node scripts/check-hub-blocked-hints.mjs
 *
 * 守住的边界：
 *  ① 步骤是 pending / 有 waiting 任务时仍可派活（不再派生 blocked 计划挡派活）；
 *  ② 步骤终态（done/cancelled）才拦派活，并给 hub_plan reopen 出路；
 *  ③ hub_plan read 渲染显式字段（taskIds / verify / note / doneAt / cancelledAt）；
 *  ④ 计划与任务对不上（步骤显式终态但名下任务还在跑）时 read 给出对账行；
 *  ⑤ 旧 plan-hints / waived / addStep / dropStep 文案不在 server/hub 里残留。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-hints-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
mkdirSync(plansDir, { recursive: true });
mkdirSync(join(hubDir, 'tasks'), { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;
process.env.PI_HUB_MAX_LIVE = '99';
process.env.PI_HUB_MAX_CHILDREN = '99';

const planStore = await import(join(root, 'server/hub/plan-store.ts'));
const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const { createHubTools } = await import(join(root, 'server/hub-tools.ts'));

const cards = {
	'agent-dev': { id: 'agent-dev', kind: 'domain', domain: 'ci', maxActive: 4, tools: ['read', 'bash', 'edit'] },
	'agent-read': { id: 'agent-read', kind: 'domain', domain: 'docs', maxActive: 4, tools: ['read'] },
};
const chats = [];
hubContracts.initHub({
	registry: {
		async start(options) {
			const chat = {
				id: `hub:${options.hub?.taskId ?? 'x'}`,
				sessionId: `s-${chats.length + 1}`,
				busy: false,
				async prompt() {},
				async abort() {},
				setHubLocked() {},
				on: () => () => {},
			};
			chats.push(chat);
			return chat;
		},
		async open() {
			return chats.at(-1);
		},
		find() {
			return undefined;
		},
	},
	wire() {},
	readCard: async (id) => cards[id],
	listCards: async () => Object.values(cards),
	forkCard: async () => cards['agent-dev'],
	countAgents: async () => 2,
	workspaceInfo: (id) => ({ id: id ?? 'ws', kind: 'dir', readonly: false, root: sandbox }),
	isGitWorkspace: async () => false,
	isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
	isApprovalPending: () => false,
	emit() {},
});

const caller = { sessionId: 'web-main', taskId: null, kind: 'main', workspaceId: 'ws' };
const toolOf = (sessionId = 'web-main', cardKind = 'orchestrator') =>
	createHubTools({ sessionId, cardKind, agentId: 'main' }).find((item) => item.name === 'hub_plan');
const readText = async (planId) => (await toolOf().execute('x', { op: 'read', plan: planId })).content[0].text;
const cleanup = async (id) => {
	const task = await taskStore.getTask(id);
	if (task && !taskStore.isTerminal(task.status)) await hubSpawn.cancelTask(id, { sessionId: 'web-main', kind: 'main' }).catch(() => undefined);
};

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
		console.error('     ', error instanceof Error ? error.stack ?? error.message : String(error));
	}
}
async function rejectionCode(fn, code) {
	try {
		await fn();
	} catch (error) {
		assert.equal(error?.code, code, `期望 ${code}，实际 ${error?.code ?? error}: ${error?.message ?? error}`);
		return error;
	}
	throw new Error(`期望抛 ${code}，实际成功`);
}

await ok('① 步骤有 waiting 任务（blocked 旧语义）仍可派新任务；不再有 E_PLAN_STATE 死锁', async () => {
	const plan = await planStore.createPlan({
		goal: '步骤有等待任务也能继续派',
		delivery: 'shared',
		steps: [{ id: 'develop', title: '开发', owner: 'worker' }],
	});
	const waiting = await taskStore.createTask({
		goal: '夹具：等用户决定',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId: plan.id,
		stepId: 'develop',
	});
	await taskStore.transition(waiting.id, 'running', {});
	await taskStore.transition(waiting.id, 'waiting', { waitingFor: { by: 'user', action: 'decide', reason: '等口径' } });
	const spawned = await hubSpawn.spawnTask(
		{ planId: plan.id, stepId: 'develop' },
		{ goal: '解阻塞：按 reason 改前提', agent: 'agent-read', delivery: 'shared' },
		caller,
	);
	assert.equal(spawned.planId, plan.id);
	const after = await planStore.getPlan(plan.id);
	const step = after.steps.find((item) => item.id === 'develop');
	assert.deepEqual(step.taskIds, [waiting.id, spawned.taskId].sort(), '两个任务都投影到同一步');
	assert.equal(step.status, 'pending', '步骤状态仍只看显式字段（不从任务派生 blocked）');
	assert.equal(after.status, 'active');
	await cleanup(spawned.taskId);
});

await ok('② 步骤终态才拦派活：E_PLAN_STEP_STATE 报文给 hub_plan reopen；cancelled 同', async () => {
	const plan = await planStore.createPlan({
		goal: '终态步拦截',
		delivery: 'shared',
		steps: [
			{ id: 'develop', title: '开发', owner: 'worker' },
			{ id: 'cleanup', title: '清理', owner: 'main' },
		],
	});
	await planStore.doneStep(plan.id, 'develop');
	await planStore.cancelStep(plan.id, 'cleanup');
	for (const step of ['develop', 'cleanup']) {
		const error = await rejectionCode(
			() => hubSpawn.spawnTask({ planId: plan.id, stepId: step }, { goal: '再派', agent: 'agent-read', delivery: 'shared' }, caller),
			'E_PLAN_STEP_STATE',
		);
		assert.match(error.message, /已经是 (done|cancelled)/, error.message);
		assert.match(error.message, new RegExp(`hub_plan reopen plan=${plan.id} step=${step}`), error.message);
	}
});

await ok('③ hub_plan read 渲染 taskIds / verify / note / doneAt / cancelledAt', async () => {
	const plan = await planStore.createPlan({
		goal: '读侧渲染',
		delivery: 'shared',
		steps: [{ id: 'work', title: '执行', owner: 'worker', verify: 'npm test', note: '先跑测试' }],
	});
	const task = await taskStore.createTask({
		goal: '夹具任务',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId: plan.id,
		stepId: 'work',
	});
	await taskStore.transition(task.id, 'running', {});
	const pendingText = await readText(plan.id);
	assert.match(pendingText, /\[pending\] work 执行/);
	assert.match(pendingText, new RegExp(`task=${task.id}`));
	assert.match(pendingText, /验证命令：npm test/);
	assert.match(pendingText, /备注：先跑测试/);
	await taskStore.transition(task.id, 'cancelled', {});
	await planStore.doneStep(plan.id, 'work');
	const doneText = await readText(plan.id);
	assert.match(doneText, /\[done\] work 执行/);
	assert.match(doneText, /doneAt：/);
	assert.doesNotMatch(doneText, /acceptance=waived|addStep=/, '不再有旧判断层文案');
	await planStore.cancelStep(plan.id, 'work', { reason: '复用测试' });
	const cancelText = await readText(plan.id);
	assert.match(cancelText, /\[cancelled\] work 执行/);
	assert.match(cancelText, /cancelledAt：/);
});

await ok('④ 计划与任务对不上：显式终态步骤名下还有在跑任务，read 给出对账行', async () => {
	const plan = await planStore.createPlan({
		goal: '对账夹具',
		delivery: 'shared',
		steps: [{ id: 'develop', title: '开发', owner: 'worker' }],
	});
	const task = await taskStore.createTask({
		goal: '还在跑的任务',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId: plan.id,
		stepId: 'develop',
	});
	await taskStore.transition(task.id, 'running', {});
	// 绕过 doneStep（它会拦活跃任务）直接改盘造不一致现场，重载后读侧必须摆出来。
	const file = join(plansDir, plan.id, 'plan.json');
	const raw = JSON.parse(readFileSync(file, 'utf8'));
	raw.steps[0].doneAt = Date.now();
	writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
	await planStore.reloadPlans();
	const text = await readText(plan.id);
	assert.match(text, /计划与任务对不上/, text);
	assert.match(text, new RegExp(`${task.id}.*running`), text);
	assert.match(text, /hub_plan update/, text);
	await taskStore.transition(task.id, 'cancelled', {});
});

await ok('⑤ 旧 plan-hints / waived / addStep / dropStep 残留清掉（server/hub 只留显式清单模型）', () => {
	const files = ['server/hub-tools.ts', 'server/hub/plan-store.ts', 'server/hub/plan-format.ts', 'server/hub/plan-fold.ts', 'server/hub/spawn.ts'];
	for (const name of files) {
		const source = readFileSync(join(root, name), 'utf8');
		for (const old of ['plan-hints', 'acceptance=waived', 'addStep', 'dropStep', 'E_PLAN_WAIVED', 'E_PLAN_ACCEPTANCE']) {
			assert.equal(source.includes(old), false, `${name} 不应残留旧文案/字段 ${old}`);
		}
	}
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-blocked-hints',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败：${failures.join('；')}` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
