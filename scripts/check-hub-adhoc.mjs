#!/usr/bin/env node
/**
 * 回归检查：adhoc 计划**退役后的读兼容** + 计划所有权守卫。
 *
 *   node scripts/check-hub-adhoc.mjs
 *
 * P0b（`SpawnBinding` 判别联合 + 归属类型层必填）之后：
 *  - `hub_spawn` 不再自动建 adhoc 计划：没有 planId 就是 `E_PLAN_REQUIRED`（列候选，见
 *    `scripts/check-hub-plan-binding.mjs` 的 ①②③），这里只守「不再产生计划文件」这一条事实；
 *  - **读兼容**：退役前落盘的老计划还带 `adhoc: true` / `adhocReason`，读得出来、`hub_plan read`
 *    标得出来、照样拒「加步骤」（`E_PLAN_ADHOC_LOCKED`），判断 / 证据 / 关闭照旧；
 *  - 新计划恒 `adhoc: false`（`createPlan` 不再接受这个入参）；
 *  - 带已关闭的计划派活 → `E_PLAN_CLOSED`（沿用既有语义）；
 *  - **所有权守卫一个字没改**：带 `createdBy.taskId` 的班次只能在自己正在执行的步骤下开子计划，
 *    主脑 / 人不受限。这段是 K14 的现场，P0b 不碰它——只把「框架建计划」那条路拆掉。
 *
 * 不建模型、不碰真实 git / worktree：registry / workspace 都是假的。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-adhoc-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
mkdirSync(plansDir, { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));

/**
 * K19：`updatePlan` / `closePlan` 的 `rev` 必传——夹具跟工具调用方一样，写之前先「read」拿最新 rev。
 * 想显式测旧 / 错版本时在 input 里自带 `rev`（显式值优先）。
 */
const revOf = async (id) => (await planStore.getPlan(id)).rev;
const updatePlan = async (id, input) => planStore.updatePlan(id, { rev: await revOf(id), ...input });
const closePlan = async (id, input) => planStore.closePlan(id, { rev: await revOf(id), ...input });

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
const planFiles = () => readdirSync(plansDir).filter((name) => name.endsWith('.json')).length;

/** 关计划的前置是「每步都下了判断」：逐个判 accepted（develop 要证据），再关。 */
async function closeAllAccepted(planId, reason) {
	const plan = await planStore.getPlan(planId);
	for (const step of plan.steps) {
		await updatePlan(planId, { step: step.id, acceptance: 'accepted', evidence: [`${step.id} 已核对`] });
	}
	return closePlan(planId, { outcome: 'done', reason, by: 'main', actorSessionId: 'web-main' });
}

/** 把一份计划文件改成「退役前落盘的样子」：加回 `adhoc` / `adhocReason` / `template`，再从盘上重读。 */
function markAsLegacyAdhoc(plan, reason) {
	const path = join(plansDir, `${plan.id}.json`);
	const raw = JSON.parse(readFileSync(path, 'utf8'));
	const legacy = { ...raw, adhoc: true, adhocReason: reason, template: 'adhoc' };
	writeFileSync(path, `${JSON.stringify(legacy, null, 2)}\n`, 'utf8');
}

await ok('不自动建计划：hub_spawn 缺 planId 只报错，plans/ 里一个文件都不多', async () => {
	const spawnTool = createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' }).find(
		(item) => item.name === 'hub_spawn',
	);
	const before = planFiles();
	const error = await rejectionCode(
		() => spawnTool.execute('a1', { goal: '琐碎活', agent: 'agent-read', delivery: 'shared' }),
		'E_PLAN_REQUIRED',
	);
	assert.match(error.message, /不再自动建计划/, error.message);
	assert.equal(planFiles(), before, '缺归属不许兜底建计划');
});

await ok('读兼容：退役前的 adhoc 计划读得出来，hub_plan read 标「自动生成」', async () => {
	const legacy = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '退役前自动补的归属',
		delivery: 'shared',
		steps: [{ id: 'task', title: '开发（ad-hoc 派活）', kind: 'develop', owner: 'worker' }],
	});
	markAsLegacyAdhoc(legacy, 'hub_spawn 未指定 planId，自动建 adhoc 计划');
	await planStore.loadPlans();
	const reloaded = await planStore.getPlan(legacy.id);
	assert.equal(reloaded.adhoc, true, '读兼容：老字段要认');
	assert.equal(reloaded.adhocReason, 'hub_spawn 未指定 planId，自动建 adhoc 计划');
	assert.equal(reloaded.template, 'adhoc');

	const planTool = createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' }).find(
		(item) => item.name === 'hub_plan',
	);
	const text = (await planTool.execute('x', { op: 'read', plan: legacy.id })).content[0].text;
	assert.match(text, /自动生成（adhoc，已退役写法）：/, text);

	// 读兼容的锁还在：老 adhoc 计划不许长步骤（它与「主脑排的树」是两种东西）。
	const rejected = await rejectionCode(
		() => updatePlan(legacy.id, { steps: [{ title: '再长一步', kind: 'verify', owner: 'main' }] }),
		'E_PLAN_ADHOC_LOCKED',
	);
	assert.match(rejected.message, /不能加步骤/, rejected.message);
	assert.match(rejected.message, /supersedes/, rejected.message);
	assert.equal((await planStore.getPlan(legacy.id)).steps.length, 1, '被拒的追加不能留下半截步骤');
	// 判断 / 证据 / 关闭照旧（那些是判断与证据，不是结构）。
	await updatePlan(legacy.id, {
		step: 'task',
		acceptance: 'accepted',
		reason: '老 adhoc 任务已收口',
		note: '证据：t-xxx done',
	});
	const closed = await closePlan(legacy.id, {
		outcome: 'done',
		reason: '老 adhoc 任务已收口',
		by: 'main',
		actorSessionId: 'web-main',
	});
	assert.equal(closed.close?.outcome, 'done');
	assert.equal(closed.adhoc, true, '关掉之后 adhoc 标记还在（历史不改写）');
	assert.equal(planStore.planView(closed).closed, true);
});

await ok('新计划恒 adhoc:false：createPlan 不再接受这个入参（也不再产生 adhoc 计划）', async () => {
	const before = planFiles();
	const fresh = await planStore.createPlan({ parentSessionId: 'web-main', goal: '正常计划', delivery: 'shared' });
	assert.equal(fresh.adhoc, false, '新计划不是自动生成的');
	assert.equal(fresh.adhocReason, null);
	assert.equal(planFiles(), before + 1, '只有 createPlan 写计划文件');
	// 老调用方还传着 adhoc:true 也不该把它变成 adhoc 计划（入参已删，不再有写入路径）。
	const ignored = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '带着旧入参的新计划',
		delivery: 'shared',
		adhoc: true,
		adhocReason: '老代码还在传',
	});
	assert.equal(ignored.adhoc, false, 'adhoc 入参已退役：传了也不生效（不留隐形写入通道）');
	assert.equal(ignored.adhocReason, null);
});

await ok('带已关闭的计划派活：E_PLAN_CLOSED（spawn 真跑）', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '关掉之后不能派活', delivery: 'shared' });
	await closeAllAccepted(plan.id, '收口');
	const error = await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ planId: plan.id, stepId: 'develop' },
				{ goal: 'x', agent: 'agent-read', delivery: 'shared', stage: 'develop' },
				caller,
			),
		'E_PLAN_CLOSED',
	);
	assert.match(error.message, /已关闭/, error.message);
	// 缺 stepId 也一样：关闭判定在挑步骤之前（一次往返就该说清计划已关闭）。
	const noStep = await rejectionCode(
		() => hubSpawn.resolveSpawnBinding({ planId: plan.id }, caller),
		'E_PLAN_CLOSED',
	);
	assert.match(noStep.message, /新开计划/, noStep.message);
});

// ---- 计划所有权守卫（K14 现场）：一个字段两种语义 ----
//
// `createdBy.taskId` 只表示「班次**主动**排计划」：有值的班次只能在自己正在执行的步骤下开子计划。
// P0b 把「框架替琐碎任务补归属」那条路整条删掉了（adhoc 退役），所以这里只剩一种语义——守卫原样。
const sessionPlan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '班次自己的归属', delivery: 'shared' });
const sessionTask = await taskStore.createTask({
	goal: '带计划归属的班次',
	agent: 'agent-dev',
	parent: { sessionId: 'web-main' },
	workspaceId: 'ws-shared',
	planId: sessionPlan.id,
	stepId: 'develop',
});
const looseTask = await taskStore.createTask({
	goal: '没有计划归属的班次',
	agent: 'agent-dev',
	parent: { sessionId: 'web-main' },
	workspaceId: 'ws-shared',
});

await ok('反向：班次建计划、不在自己步骤下 → E_PLAN_FORBIDDEN', async () => {
	// 不在自己步骤下（顶层）——报文与守卫原样：两个字段都要对上。
	const topLevel = await rejectionCode(
		() =>
			planStore.createPlan({
				parentSessionId: 'web-main',
				goal: '班次想自己排计划',
				delivery: 'shared',
				createdBy: { sessionId: 's-session-owner', taskId: sessionTask.id, agent: 'agent-dev' },
			}),
		'E_PLAN_FORBIDDEN',
	);
	assert.equal(
		topLevel.message,
		`你只能在自己所在的步骤下开子计划（plan=${sessionPlan.id} step=develop），收到的是 plan=（空） step=（空）`,
	);
	// 指到别人的步骤同样不行（不是「有 parent 就放行」）。
	const other = await planStore.createPlan({ parentSessionId: 'web-main', goal: '别人的计划', delivery: 'shared' });
	const foreignStep = await rejectionCode(
		() =>
			planStore.createPlan({
				parentSessionId: 'web-main',
				goal: '挂到别人的步骤',
				delivery: 'shared',
				parentPlanId: other.id,
				parentStepId: 'develop',
				createdBy: { sessionId: 's-session-owner', taskId: sessionTask.id, agent: 'agent-dev' },
			}),
		'E_PLAN_FORBIDDEN',
	);
	assert.equal(
		foreignStep.message,
		`你只能在自己所在的步骤下开子计划（plan=${sessionPlan.id} step=develop），收到的是 plan=${other.id} step=develop`,
	);
	// 正向对照：在自己正在执行的步骤下开子计划仍然允许 —— 守卫没被拆掉。
	const child = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '自己步骤下的子计划',
		delivery: 'shared',
		parentPlanId: sessionPlan.id,
		parentStepId: 'develop',
		createdBy: { sessionId: 's-session-owner', taskId: sessionTask.id, agent: 'agent-dev' },
	});
	assert.equal(child.parentPlanId, sessionPlan.id);
	assert.equal(child.parentStepId, 'develop');
});

await ok('反向：班次没有计划归属建计划 → 仍 E_PLAN_FORBIDDEN（报文不变）', async () => {
	const error = await rejectionCode(
		() =>
			planStore.createPlan({
				parentSessionId: 'web-main',
				goal: '没归属还想排计划',
				delivery: 'shared',
				createdBy: { sessionId: 's-loose-owner', taskId: looseTask.id, agent: 'agent-dev' },
			}),
		'E_PLAN_FORBIDDEN',
	);
	assert.equal(
		error.message,
		`任务 ${looseTask.id} 没有计划归属（plan=空 step=空）：子计划必须挂在你正在执行的步骤下`,
	);
});

await ok('主脑（createdBy.taskId 为空）建子计划 / 顶层计划都不受限', async () => {
	const child = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '主脑拆出来的子计划',
		delivery: 'shared',
		parentPlanId: sessionPlan.id,
		parentStepId: 'develop',
		createdBy: { sessionId: 'web-main', taskId: null, agent: 'main' },
	});
	assert.equal(child.parentPlanId, sessionPlan.id);
	assert.equal(child.createdBy?.taskId, null);
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-adhoc',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `\n${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
