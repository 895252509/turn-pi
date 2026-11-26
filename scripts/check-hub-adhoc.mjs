#!/usr/bin/env node
/**
 * 回归检查：ad-hoc 计划（hub_spawn 强制依赖）—— 琐碎任务也必须挂在某个计划上。
 *
 *   node scripts/check-hub-adhoc.mjs
 *
 * 守住的边界：
 *  - `hub_spawn` 不带 `planId` 不硬拒，而是自动建 ad-hoc 计划：`adhoc: true` + `adhocReason`（结构化字段），
 *    单步 `id=task` / kind 跟 stage 对齐 / `taskIds` 含新任务，任务 `planId/stepId` 指回来；
 *  - ad-hoc 计划落盘后重新加载仍是 adhoc（不是只在 goal 文案里写一句）；
 *  - 带已关闭计划派活 → `E_PLAN_CLOSED`（沿用既有语义）；
 *  - 带 planId 缺 stepId → 绑第一个「同 stage + 判断未决定」的步骤；没有就报 `E_PLAN_STEP` 并列出候选；
 *  - ad-hoc 计划走既有 close 前置（判断已下 + 无 running）、能正常关闭。
 *
 * 不建模型、不碰真实 git / worktree：registry / workspace 都是假的。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-adhoc-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
mkdirSync(plansDir, { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));
const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubAccept = await import(join(root, 'server/hub/accept.ts'));
const { createHubTools } = await import(join(root, 'server/hub-tools.ts'));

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

async function rejectionCode(fn, code) {
	try {
		await fn();
	} catch (error) {
		assert.equal(error?.code, code, `期望 ${code}，实际 ${error?.code ?? error}`);
		return error;
	}
	throw new Error(`期望抛 ${code}，实际成功`);
}

const state = { git: false, kind: 'dir' };
const cards = {
	'agent-dev': { id: 'agent-dev', kind: 'domain', domain: 'ci', maxActive: 2, tools: ['read', 'bash', 'edit'] },
	'agent-read': { id: 'agent-read', kind: 'domain', domain: 'docs', maxActive: 2, tools: ['read'] },
};
const chats = [];
const registry = {
	async start(options) {
		const chat = {
			id: `hub:${options.hub?.taskId ?? 'x'}`,
			sessionId: `s-${chats.length + 1}`,
			busy: false,
			worktreeId: options.worktree ? 'wt-1' : undefined,
			async prompt() {},
			async abort() {},
			setHubLocked() {},
			on() {
				return () => {};
			},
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
};

hubContracts.initHub({
	registry,
	wire() {},
	readCard: async (id) => cards[id],
	listCards: async () => Object.values(cards),
	forkCard: async () => cards['agent-dev'],
	countAgents: async () => 2,
	workspaceInfo: (id) => ({ id: id ?? 'ws', kind: state.kind, readonly: false, root: '/tmp/ws' }),
	isGitWorkspace: async () => state.git,
	isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
	isApprovalPending: () => false,
	emit() {},
});

const caller = { sessionId: 'web-main', taskId: null, workspaceId: 'ws-shared' };
const cleanup = async (id) => {
	const task = await taskStore.getTask(id);
	if (task && !taskStore.isTerminal(task.status)) await hubSpawn.cancelTask(id, { sessionId: caller.sessionId });
};

let adhocTaskId = null;
let adhocPlanId = null;

await ok('无 planId 派活：自动建 adhoc 计划，任务与计划互相指向', async () => {
	const result = await hubSpawn.spawnTask(
		{
			goal: '跑个报表：统计本周派了几次活，写成 md 放在 docs/ 下',
			agent: 'agent-read',
			workspaceId: 'ws-shared',
			delivery: 'shared',
			stage: 'develop',
		},
		caller,
	);
	adhocTaskId = result.taskId;
	adhocPlanId = result.planId;
	assert.equal(result.adhoc, true, '返回值自证：这次派活自动建了 adhoc 计划');
	assert.ok(result.planId, '任务必须落在某个计划上（无主任务从此不存在）');
	assert.equal(result.stepId, 'task', 'ad-hoc 计划的步骤 id 固定 task');

	const plan = await planStore.getPlan(result.planId);
	assert.ok(plan, '计划真的落盘了');
	assert.equal(plan.adhoc, true, 'adhoc 是结构化字段');
	assert.equal(typeof plan.adhocReason, 'string');
	assert.match(plan.adhocReason, /未指定 planId/, plan.adhocReason);
	assert.notEqual(plan.adhocReason, plan.goal, '理由不能只靠 goal 文案冒充');
	assert.equal(plan.delivery, 'shared');
	assert.equal(plan.parentSessionId, 'web-main');
	assert.equal(plan.createdBy.sessionId, 'web-main', 'createdBy 记派活的主脑会话');
	assert.equal(plan.context.workspaceId, 'ws-shared');

	assert.equal(plan.steps.length, 1, 'ad-hoc 计划只有一步');
	const step = plan.steps[0];
	assert.equal(step.id, 'task');
	assert.equal(step.kind, 'develop', 'step kind 跟任务 stage 对齐');
	assert.equal(step.owner, 'worker');
	assert.deepEqual(step.taskIds, [result.taskId], 'taskIds 含这个新任务');

	const task = await taskStore.getTask(result.taskId);
	assert.equal(task.planId, plan.id, '任务指回 adhoc 计划');
	assert.equal(task.stepId, 'task');

	// 落盘的是字段，不是「读的时候现编」。
	const onDisk = JSON.parse(readFileSync(join(plansDir, `${plan.id}.json`), 'utf8'));
	assert.equal(onDisk.adhoc, true);
	assert.equal(onDisk.adhocReason, plan.adhocReason);

	// hub_plan read 里能看出它是自动生成的（不然主脑会以为是自己排的计划）。
	const planTool = createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' }).find(
		(item) => item.name === 'hub_plan',
	);
	const text = (await planTool.execute('x', { op: 'read', plan: plan.id })).content[0].text;
	assert.match(text, /自动生成（adhoc）：/, text);
});

await ok('ad-hoc 计划能正常 close：报告 → 验收 → 关闭（走既有前置）', async () => {
	await hubSpawn.reportTask(
		{ outcome: 'done', did: '报表写好了', how: 'read + bash', pitfalls: [], tools: ['read'] },
		{ sessionId: chats[0].sessionId, taskId: adhocTaskId },
	);
	// 判断还没下时不能关（既有前置，ad-hoc 没有特殊通道）。
	const blocked = await rejectionCode(
		() => planStore.closePlan(adhocPlanId, { outcome: 'done', reason: '报表已出', by: 'main', actorSessionId: 'web-main' }),
		'E_PLAN_ACCEPTANCE',
	);
	assert.match(blocked.message, /task/, blocked.message);
	// develop 类步骤判 accepted 要可核对的东西（既有规则，ad-hoc 没有豁免）。
	await planStore.updatePlan(adhocPlanId, { step: 'task', acceptance: 'accepted', evidence: ['docs/report.md 已生成'] });
	await hubAccept.acceptTask(adhocTaskId, { sessionId: 'web-main' });
	const closed = await planStore.closePlan(adhocPlanId, {
		outcome: 'done',
		reason: '报表已出并验收',
		by: 'main',
		actorSessionId: 'web-main',
	});
	assert.equal(closed.close.outcome, 'done');
	assert.equal(closed.adhoc, true, '关掉之后 adhoc 标记还在（历史不改写）');
	assert.equal(planStore.planView(closed).closed, true);
});

await ok('带已关闭的计划派活：E_PLAN_CLOSED', async () => {
	const error = await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ goal: 'x', agent: 'agent-read', delivery: 'shared', stage: 'develop', planId: adhocPlanId, stepId: 'task' },
				caller,
			),
		'E_PLAN_CLOSED',
	);
	assert.match(error.message, /已关闭/, error.message);
	// 只给 planId 也一样：关闭判定在挑步骤之前。
	await rejectionCode(
		() => hubSpawn.spawnTask({ goal: 'x', agent: 'agent-read', delivery: 'shared', stage: 'develop', planId: adhocPlanId }, caller),
		'E_PLAN_CLOSED',
	);
});

await ok('带 planId 缺 stepId：绑第一个判断未决定的 develop 步', async () => {
	state.git = true;
	state.kind = 'git';
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '缺 stepId', delivery: 'git' });
	const result = await hubSpawn.spawnTask({ goal: 'x', agent: 'agent-dev', delivery: 'git', planId: plan.id }, caller);
	assert.equal(result.planId, plan.id);
	assert.equal(result.stepId, 'develop', '默认绑第一个未决的 develop 步');
	assert.notEqual(result.adhoc, true, '显式给了 planId 就不是 adhoc');
	// spawn 只写任务，不改计划（计划只有一个写者）。
	const after = await planStore.getPlan(plan.id);
	assert.deepEqual(after.steps.find((step) => step.id === 'develop').taskIds, [], 'spawn 不替主脑写 taskIds');
	await cleanup(result.taskId);
	state.git = false;
	state.kind = 'dir';
});

await ok('带 planId 缺 stepId 且没有可绑步骤：E_PLAN_STEP 并列出候选', async () => {
	state.git = true;
	state.kind = 'git';
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '没有可绑步骤', delivery: 'git' });
	// develop 的判断已经下了（accepted）：不能猜，宁可报错。
	await planStore.updatePlan(plan.id, { step: 'develop', acceptance: 'accepted', evidence: ['diff 已核对'] });
	const error = await rejectionCode(
		() => hubSpawn.spawnTask({ goal: 'x', agent: 'agent-dev', delivery: 'git', planId: plan.id }, caller),
		'E_PLAN_STEP',
	);
	assert.match(error.message, /没有可自动绑定的 develop 步骤/, error.message);
	assert.match(error.message, /可选：.*develop/, `报文要列出候选 step id：${error.message}`);
	assert.match(error.message, /判断 accepted/, '报文要说清为什么不能绑');
	// 只给 stepId 不给 planId 仍然拒绝（不知道是哪个计划）。
	await rejectionCode(
		() => hubSpawn.spawnTask({ goal: 'x', agent: 'agent-dev', delivery: 'git', stepId: 'develop' }, caller),
		'E_PLAN_STEP',
	);
	state.git = false;
	state.kind = 'dir';
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
	process.exit(1);
}
console.log(`\n${passed} 项通过`);
