#!/usr/bin/env node
/**
 * 回归检查：闸门类错误必须给下一步（清单 #15）。
 *
 *   node scripts/check-hub-gate-messages.mjs
 *
 * 守住的边界：
 *  ① 步骤已终态（done）再派活 → E_PLAN_STEP_STATE，报文点名步骤并给 `hub_plan reopen plan=… step=…` 出路；
 *  ② 计划已关闭再改（update/done/close）→ E_PLAN_CLOSED，报文给「新开计划 + supersedes」这条路；
 *  ③ 未知岗位 → 先 `hub_status roster:true`（真实注册工具名）；
 *  ④ `status=inactive` → 说清这是卡的配置（CARD.md）、该找谁改，或 hub_status roster:true 换卡；
 *  ⑤ 四条报文里出现的 `hub_*` 都是 hub-tools.ts 真实注册的工具名；⑥ 闸门本身没拆（错误码仍在）。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-gate-messages-'));
const hubDir = join(sandbox, 'hub');
mkdirSync(join(hubDir, 'plans'), { recursive: true });
mkdirSync(join(hubDir, 'tasks'), { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;

const planStore = await import(join(root, 'server/hub/plan-store.ts'));
const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const { createHubTools } = await import(join(root, 'server/hub-tools.ts'));

const cards = {
	'agent-dev': { id: 'agent-dev', kind: 'domain', domain: 'ci', status: 'active', tools: ['read', 'bash'] },
	// status=inactive = 停用：卡自己的配置，跟调用方参数无关。
	'agent-off': { id: 'agent-off', kind: 'domain', domain: 'docs', status: 'inactive', tools: ['read'] },
};
hubContracts.initHub({
	registry: {
		async start() {
			return { id: 'hub:x', sessionId: 's-x', busy: false, async prompt() {}, async abort() {}, setHubLocked() {}, on: () => () => {} };
		},
		async open() {},
		find() {
			return undefined;
		},
	},
	wire() {},
	readCard: async (id) => cards[id],
	listCards: async () => Object.values(cards),
	forkCard: async () => cards['agent-dev'],
	countAgents: async () => 2,
	workspaceInfo: (id) => ({ id: id ?? 'ws', kind: 'dir', readonly: false, root: '/tmp/ws' }),
	isGitWorkspace: async () => false,
	isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
	isApprovalPending: () => false,
	emit() {},
});

const caller = { sessionId: 'web-main', taskId: null, kind: 'main', workspaceId: 'ws' };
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
async function rejection(fn, code) {
	try {
		await fn();
	} catch (error) {
		assert.equal(error?.code, code, `期望 ${code}，实际 ${error?.code ?? error}`);
		return error;
	}
	throw new Error(`期望抛 ${code}，实际成功`);
}

async function makeGateFixtures() {
	const plan = await planStore.createPlan({
		goal: '闸门报文',
		delivery: 'shared',
		steps: [{ id: 'develop', title: '开发', owner: 'worker' }],
	});
	const task = await taskStore.createTask({
		goal: '夹具：这一步已经做完',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		workspaceId: 'ws',
		planId: plan.id,
		stepId: 'develop',
	});
	await taskStore.transition(task.id, 'running', {});
	await taskStore.transition(task.id, 'cancelled', {});
	await planStore.doneStep(plan.id, 'develop');
	const closed = await planStore.createPlan({
		goal: '已关闭计划',
		delivery: 'shared',
		steps: [{ id: 'develop', title: '开发', owner: 'worker' }],
	});
	await planStore.cancelStep(closed.id, 'develop');
	await planStore.closePlan(closed.id, { outcome: 'cancelled', reason: '收口' });
	return { donePlan: plan, closedPlan: closed };
}

await ok('① 步骤已 done 再派活 → E_PLAN_STEP_STATE，报文给 hub_plan reopen 出路', async () => {
	const { donePlan } = await makeGateFixtures();
	const error = await rejection(
		() =>
			hubSpawn.spawnTask(
				{ planId: donePlan.id, stepId: 'develop' },
				{ goal: '往已收口的步再派一个', agent: 'agent-dev', delivery: 'shared' },
				caller,
			),
		'E_PLAN_STEP_STATE',
	);
	assert.match(error.message, /已经是 done/, error.message);
	assert.match(error.message, /hub_plan reopen plan=[\w-]+ step=develop/, `要给出重开的动作：${error.message}`);
});

await ok('② 计划已关闭再改 → E_PLAN_CLOSED，报文给「新开计划 + supersedes」这条路', async () => {
	const { closedPlan } = await makeGateFixtures();
	for (const run of [
		() => planStore.updatePlan(closedPlan.id, { step: 'develop', note: '事后改' }),
		() => planStore.doneStep(closedPlan.id, 'develop'),
		() => planStore.closePlan(closedPlan.id, { outcome: 'done', reason: '再关' }),
	]) {
		const error = await rejection(run, 'E_PLAN_CLOSED');
		assert.match(error.message, /关闭后.*只读/, error.message);
		assert.match(error.message, /新开计划/, `要说清「要接着干就新开计划」：${error.message}`);
		assert.match(error.message, /supersedes/i, `还要说清新计划怎么接上旧的（supersedes）：${error.message}`);
	}
});

await ok('③ 未知岗位 → 先 hub_status roster:true 看有哪些卡', async () => {
	const error = await rejection(
		() => hubSpawn.spawnTask({ auto: true }, { goal: '派给不存在的卡', agent: 'no-such-card' }, caller),
		'E_CARD',
	);
	assert.match(error.message, /未知岗位：no-such-card/, error.message);
	assert.match(error.message, /hub_status roster:true/, `要给出「先看有哪些卡」这个动作：${error.message}`);
});

await ok('④ status=inactive → 说清这是卡的配置（CARD.md）、该找谁改', async () => {
	const error = await rejection(
		() => hubSpawn.spawnTask({ auto: true }, { goal: '派给已停用的卡', agent: 'agent-off' }, caller),
		'E_CARD',
	);
	assert.match(error.message, /status=inactive/, error.message);
	assert.match(error.message, /CARD\.md/, `要指出配置在哪：${error.message}`);
	assert.match(error.message, /hub_status roster:true/, `或者换一张卡：${error.message}`);
});

await ok('⑤ 四条报文里出现的 hub_* 都是真实注册的工具名', async () => {
	const names = new Set(createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' }).map((item) => item.name));
	const { donePlan, closedPlan } = await makeGateFixtures();
	const texts = [];
	const collect = async (fn, code) => texts.push((await rejection(fn, code)).message);
	await collect(
		() => hubSpawn.spawnTask({ planId: donePlan.id, stepId: 'develop' }, { goal: 'x', agent: 'agent-dev', delivery: 'shared' }, caller),
		'E_PLAN_STEP_STATE',
	);
	await collect(() => planStore.updatePlan(closedPlan.id, { step: 'develop', note: 'x' }), 'E_PLAN_CLOSED');
	await collect(() => hubSpawn.spawnTask({ auto: true }, { goal: 'x', agent: 'no-such-card' }, caller), 'E_CARD');
	await collect(() => hubSpawn.spawnTask({ auto: true }, { goal: 'x', agent: 'agent-off' }, caller), 'E_CARD');
	const mentioned = new Set();
	for (const text of texts) for (const token of text.match(/hub_[a-z_]+/g) ?? []) mentioned.add(token);
	for (const action of ['hub_plan', 'hub_status']) {
		assert.ok(mentioned.has(action), `报文里缺动作 ${action}：${[...mentioned].join(',')}`);
	}
	for (const token of mentioned) assert.ok(names.has(token), `报文里提到了不存在的工具：${token}`);
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-gate-messages',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败：${failures.join('；')}` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
