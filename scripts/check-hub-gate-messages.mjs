#!/usr/bin/env node
/**
 * 回归检查：闸门类错误必须给下一步（清单 #15）。
 *
 *   node scripts/check-hub-gate-messages.mjs
 *
 * 为什么：四个闸门（步骤已终态 / 计划已关闭 / 未知岗位 / `status=inactive`）以前只说「不行」，
 * 模型收到这类报文只能猜——实跑里就是白跑一轮。做得好的样本在同一个文件里：
 * `server/hub/spawn.ts:268`（终态计划 → 新开计划 + supersedes）与 `:98` 的 `agentBusyMessage`
 * （fork / queue / hub_status roster:true 三条出路）。这里逐条断言报文里**真的写了出路**，
 * 而不只是「有个错误码」：错误码一直是对的，缺的是动作。
 *
 * 守住的边界：
 *  ① 步骤已终态（done）→ 报文说清「要接着干怎么办」（addStep 新步 / read 看其它步）；
 *  ② 计划已关闭（`setStepAcceptance`）→ 报文给「新开计划 + supersedes」这条路；
 *  ③ 未知岗位 → 先 `hub_status roster:true`（真实注册的工具名）；
 *  ④ `status=inactive` → 说清这是卡的配置（CARD.md）、该找谁改；
 *  ⑤ 四条报文里出现的 `hub_*` 都是 `hub-tools.ts` 里真实注册的工具名（不许编一个不存在的动作）；
 *  ⑥ 反向：闸门本身没被拆掉（四条都仍然抛原来的错误码）。
 *
 * 不建模型、不碰真 git / worktree：registry / 卡片 / workspace 都是假的。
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

/* ------------------------------ 夹具 ------------------------------ */

const cards = {
	'agent-dev': { id: 'agent-dev', kind: 'domain', domain: 'ci', status: 'active', tools: ['read', 'bash'] },
	// status=inactive = 停用：卡自己的配置，跟调用方参数无关。
	'agent-off': { id: 'agent-off', kind: 'domain', domain: 'docs', status: 'inactive', tools: ['read'] },
};
const registry = {
	async start() {
		return {
			id: 'hub:x',
			sessionId: 's-x',
			busy: false,
			async prompt() {},
			async abort() {},
			setHubLocked() {},
			on() {
				return () => {};
			},
		};
	},
	async open() {
		return undefined;
	},
	find() {
		return undefined;
	},
};

hubContracts.initHub({
	registry,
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

const caller = { sessionId: 'web-main', taskId: null, workspaceId: 'ws' };
const revOf = async (id) => (await planStore.getPlan(id)).rev;
const updatePlan = async (id, input) => planStore.updatePlan(id, { rev: await revOf(id), ...input });
const closePlan = async (id, input) => planStore.closePlan(id, { rev: await revOf(id), ...input });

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

/* ------------------------------ ① 步骤已终态 ------------------------------ */

await ok('① 步骤已 done 再派活 → 报文说清要接着干怎么办（不是只说「不行」）', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '终态步的出路', delivery: 'shared' });
	const task = await taskStore.createTask({
		goal: '夹具：这一步已经做完',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		workspaceId: 'ws',
		planId: plan.id,
		stepId: 'develop',
	});
	await taskStore.transition(task.id, 'running', {});
	await taskStore.transition(task.id, 'closing', {});
	await taskStore.transition(task.id, 'done', {});
	// 判断 accepted + 事实全 done → 派生 done，`syncProjection` 把记录值也写成 done（闸门读的是记录值）。
	await updatePlan(plan.id, { step: 'develop', acceptance: 'accepted', reason: '这一步已经收口', note: '收口' });
	assert.equal((await planStore.getPlan(plan.id)).steps.find((step) => step.id === 'develop').status, 'done', '夹具：步骤记录值必须是 done');

	const error = await rejection(
		() =>
			hubSpawn.spawnTask(
				{ planId: plan.id, stepId: 'develop' },
				{ goal: '往已收口的步再派一个', agent: 'agent-dev', delivery: 'shared' },
				caller,
			),
		'E_PLAN_STEP_STATE',
	);
	// 出路：done 的步不能 dropStep（plan-store 报 E_PLAN_STEP_DONE），所以给的是 addStep 新步 + read 看候选。
	assert.match(error.message, /已经是 done/, error.message);
	assert.match(error.message, /hub_plan update plan=[\w-]+ step=develop addStep=/, `要给出「加新步承接」这条路：${error.message}`);
	assert.match(error.message, /reason=/, `改结构必须带 reason，报文要写明：${error.message}`);
	assert.match(error.message, /hub_plan read/, `或者先看清楚有哪些步可派：${error.message}`);
});

/* ------------------------------ ② 计划已关闭 ------------------------------ */

await ok('② 计划已关闭再追加判断 → 报文给「新开计划 + supersedes」这条路', async () => {
	const plan = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '关闭后的判断',
		delivery: 'shared',
		steps: [{ id: 'develop', title: '开发', kind: 'develop', owner: 'worker' }],
	});
	await updatePlan(plan.id, { step: 'develop', acceptance: 'waived', reason: '这次不做了' });
	await closePlan(plan.id, { outcome: 'done', reason: '范围取消，计划收口', by: 'main', actorSessionId: 'web-main' });

	const error = await rejection(
		() => planStore.setStepAcceptance(plan.id, 'develop', { state: 'accepted', reason: '事后想加一条判断' }),
		'E_PLAN_CLOSED',
	);
	assert.match(error.message, /关闭后一律只读/, error.message);
	assert.match(error.message, /新开计划/, `要说清「要接着干就新开计划」：${error.message}`);
	assert.match(error.message, /supersedes/i, `还要说清新计划怎么接上旧的（supersedes）：${error.message}`);
});

/* ------------------------------ ③ 未知岗位 ------------------------------ */

await ok('③ 未知岗位 → 先 hub_status roster:true 看有哪些卡', async () => {
	const error = await rejection(
		() => hubSpawn.spawnTask({ direct: true }, { goal: '派给不存在的卡', agent: 'no-such-card' }, caller),
		'E_CARD',
	);
	assert.match(error.message, /未知岗位：no-such-card/, error.message);
	assert.match(error.message, /hub_status roster:true/, `要给出「先看有哪些卡」这个动作：${error.message}`);
});

/* ------------------------------ ④ status=inactive ------------------------------ */

await ok('④ status=inactive → 说清这是卡的配置（CARD.md）、该找谁改', async () => {
	const error = await rejection(
		() => hubSpawn.spawnTask({ direct: true }, { goal: '派给已停用的卡', agent: 'agent-off' }, caller),
		'E_CARD',
	);
	assert.match(error.message, /status=inactive/, error.message);
	assert.match(error.message, /CARD\.md/, `要指出配置在哪：${error.message}`);
	assert.match(error.message, /hub_status roster:true/, `或者换一张卡：${error.message}`);
});

/* ------------------------------ ⑤ 报文里的动作名都是真的 ------------------------------ */

await ok('⑤ 四条报文里出现的 hub_* 都是真实注册的工具名', async () => {
	const names = new Set(createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' }).map((item) => item.name));
	const texts = [];
	const collect = async (fn, code) => texts.push((await rejection(fn, code)).message);
	// 重新造一遍四条报文（夹具独立，互不影响）。
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '动作名核对', delivery: 'shared' });
	const task = await taskStore.createTask({
		goal: '夹具：动作名核对',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		workspaceId: 'ws',
		planId: plan.id,
		stepId: 'develop',
	});
	await taskStore.transition(task.id, 'running', {});
	await taskStore.transition(task.id, 'closing', {});
	await taskStore.transition(task.id, 'done', {});
	await updatePlan(plan.id, { step: 'develop', acceptance: 'accepted', reason: '收口', note: '收口' });
	await collect(
		() => hubSpawn.spawnTask({ planId: plan.id, stepId: 'develop' }, { goal: 'x', agent: 'agent-dev', delivery: 'shared' }, caller),
		'E_PLAN_STEP_STATE',
	);
	const closed = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '动作名核对（关闭）',
		delivery: 'shared',
		steps: [{ id: 'develop', title: '开发', kind: 'develop', owner: 'worker' }],
	});
	await updatePlan(closed.id, { step: 'develop', acceptance: 'waived', reason: '不做' });
	await closePlan(closed.id, { outcome: 'done', reason: '收口', by: 'main', actorSessionId: 'web-main' });
	await collect(() => planStore.setStepAcceptance(closed.id, 'develop', { state: 'accepted' }), 'E_PLAN_CLOSED');
	await collect(() => hubSpawn.spawnTask({ direct: true }, { goal: 'x', agent: 'no-such-card' }, caller), 'E_CARD');
	await collect(() => hubSpawn.spawnTask({ direct: true }, { goal: 'x', agent: 'agent-off' }, caller), 'E_CARD');

	const mentioned = new Set();
	for (const text of texts) for (const token of text.match(/hub_[a-z_]+/g) ?? []) mentioned.add(token);
	// 每条出路的核心动作都得提到（否则「一个都不提」也能过）。
	for (const action of ['hub_plan', 'hub_status', 'hub_spawn']) {
		assert.ok(mentioned.has(action), `四条报文里缺动作 ${action}：${[...mentioned].join(',')}`);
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
