#!/usr/bin/env node
/**
 * 回归检查：派活归属（P0b）—— `SpawnBinding` 判别联合 + 缺参一次报清 + 单卡恒 1。
 *
 *   node scripts/check-hub-plan-binding.mjs
 *
 * 守住的边界（改一条就在这里加一条）：
 *  ① `hub_spawn` 不带 `planId` → `E_PLAN_REQUIRED`，报文列出最近 3 个 active 计划（id + goal 摘要）；
 *  ② 带 `planId` 缺 `stepId` → `E_PLAN_STEP_REQUIRED`，报文列出该计划所有未终态步骤；
 *  ③ 只有一个候选步也**不**自动绑定（运行期不再推定，反向断言：仍然报错、不建任务）；
 *  ④ 委派（`delegateClosingWorker`）产出的子任务 `planId/stepId` **继承**父任务，不新建计划；
 *  ⑤ 派活前后 `runtime/hub/plans/` 文件数不变（adhoc 计划退役：spawn 不再建计划）；
 *  ⑥ `server/**` 里 `adhoc` 只剩读兼容 / 注释命中（白名单逐条核）；
 *  ⑦ 同卡已有 running → 再派同卡 → `E_LIMIT_AGENT-BUSY`，报文含三条出路（fork / queue:true / hub_roster）；
 *  ⑧ 不同卡并行仍允许（防把闸门做成「全局 1」）；
 *  ⑨ `queue: true` 是卡忙的显式出路：排队而不是报错，卡空出来后自动起；
 *  ⑩ 串行 pump 不把「卡忙的排队任务」提上来（否则单卡恒 1 会被队列绕过去）。
 *
 * 不建模型、不碰真 git / worktree：registry / workspace 都是假的。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-binding-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
mkdirSync(plansDir, { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));
const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubClosing = await import(join(root, 'server/hub/closing.ts'));
// import 即注册真委托入口：这里要验的就是「框架的委派怎么继承归属」。
await import(join(root, 'server/hub/accept.ts'));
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
		console.error('     ', error instanceof Error ? error.stack ?? error.message : String(error));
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

/* ------------------------------ 夹具 ------------------------------ */

const state = { git: false, kind: 'dir' };
const cards = {
	'agent-dev': { id: 'agent-dev', kind: 'domain', domain: 'ci', maxActive: 2, tools: ['read', 'bash', 'edit'] },
	'agent-dev2': { id: 'agent-dev2', kind: 'domain', domain: 'ci', maxActive: 2, tools: ['read', 'bash', 'edit'] },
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
	countAgents: async () => 3,
	workspaceInfo: (id) => ({ id: id ?? 'ws', kind: state.kind, readonly: false, root: '/tmp/ws' }),
	isGitWorkspace: async () => state.git,
	isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
	isApprovalPending: () => false,
	emit() {},
});

const caller = { sessionId: 'web-main', taskId: null, workspaceId: 'ws-shared' };
const spawnTool = createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' }).find(
	(item) => item.name === 'hub_spawn',
);

const planFiles = () => readdirSync(plansDir).filter((name) => name.endsWith('.json')).length;

const cleanup = async (id, sessionId = 'web-main') => {
	const task = await taskStore.getTask(id);
	if (task && !taskStore.isTerminal(task.status)) await hubSpawn.cancelTask(id, { sessionId }).catch(() => undefined);
};

/* ------------------------------ 用例 ------------------------------ */

// 这份计划是 ① 的候选池：报文必须自己列出「最近 3 个 active 计划」，不能只说「缺 planId」。
const candidatePlan = await planStore.createPlan({
	parentSessionId: 'web-main',
	goal: '把派活归属改成类型层必填（P0b 主线）',
	delivery: 'shared',
});

await ok('① hub_spawn 不带 planId → E_PLAN_REQUIRED，报文列出最近 3 个 active 计划', async () => {
	const error = await rejectionCode(
		() => spawnTool.execute('b1', { goal: 'x', agent: 'agent-read', delivery: 'shared', stage: 'develop' }),
		'E_PLAN_REQUIRED',
	);
	assert.match(error.message, new RegExp(candidatePlan.id), `报文要列候选计划 id：${error.message}`);
	assert.match(error.message, /最近 \d+ 个 active 计划/, error.message);
	assert.match(error.message, /派活归属改成类型层必填/, '报文要带 goal 摘要，不能只给 id');
	// 什么都没建：缺参是编译期 / 参数层的错，不该在库里留下一具半截任务。
	assert.equal(await taskStore.getTask('t-x'), undefined);
});

await ok('② 有 planId 没 stepId → E_PLAN_STEP_REQUIRED，报文列该计划所有未终态步骤', async () => {
	const error = await rejectionCode(
		() => spawnTool.execute('b2', { goal: 'x', agent: 'agent-read', delivery: 'shared', planId: candidatePlan.id }),
		'E_PLAN_STEP_REQUIRED',
	);
	for (const stepId of ['dispatch', 'develop', 'accept', 'cleanup']) {
		assert.match(error.message, new RegExp(stepId), `报文要列未终态步骤 ${stepId}：${error.message}`);
	}
	assert.match(error.message, /不再默认绑第一个/, '报文要说清旧行为已删：${error.message}');
});

await ok('③ 只有一个候选步也不自动绑定（反向断言：仍然报错、不建任务）', async () => {
	const single = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '只有一步的计划',
		delivery: 'shared',
		steps: [{ id: 'solo', title: '唯一的步骤', kind: 'develop', owner: 'worker' }],
	});
	const before = (await taskStore.listTasks({ limit: 500 })).length;
	const error = await rejectionCode(
		() => spawnTool.execute('b3', { goal: 'x', agent: 'agent-read', delivery: 'shared', planId: single.id }),
		'E_PLAN_STEP_REQUIRED',
	);
	assert.match(error.message, /solo/, `唯一候选也要列出来让人自己选：${error.message}`);
	assert.equal((await taskStore.listTasks({ limit: 500 })).length, before, '报错就不能建任务');
	// 显式给全才派活：这是「类型层必填」的正向对照。
	const bound = await hubSpawn.spawnTask(
		{ planId: single.id, stepId: 'solo' },
		{ goal: 'x', agent: 'agent-read', delivery: 'shared' },
		caller,
	);
	assert.equal(bound.planId, single.id);
	assert.equal(bound.stepId, 'solo');
	await cleanup(bound.taskId);
});

await ok('④ 委派继承父任务的 planId / stepId（不新建计划，也不丢归属）', async () => {
	// 委派只在 git 收尾里发生（`delegateClosingWorker` 传 intoWorktree + 不给 delivery），
	// 所以这一条必须用 git 工作区 + git 计划，否则先撞 E_NO_WORKTREE，测不到归属。
	state.git = true;
	state.kind = 'git';
	const before = planFiles();
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '收尾要委派', delivery: 'git' });
	const parent = await taskStore.createTask({
		goal: '父任务：收尾时会委托',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		workspaceId: 'ws-git',
		planId: plan.id,
		stepId: 'develop',
	});
	await taskStore.transition(parent.id, 'running', { sessionId: 's-parent' });
	await taskStore.transition(parent.id, 'reported', {
		result: { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] },
	});
	// 一个自己的收尾步骤：直接要执行者（真 delegate 由 accept.ts 注册在 closing 里）。
	const driver = await hubClosing.runClosing(parent.id, {
		steps: [
			{
				name: 'delegate',
				async run() {
					return { kind: 'needs-worker', goal: '只改冲突文件，改完 hub_report' };
				},
			},
		],
	});
	assert.equal(driver.waitingOn?.kind, 'worker', JSON.stringify(driver.waitingOn));
	const child = await taskStore.getTask(driver.waitingOn.ref);
	assert.ok(child, '要真派出子任务');
	assert.equal(child.planId, plan.id, '子任务继承父任务的 planId');
	assert.equal(child.stepId, 'develop', '子任务继承父任务的 stepId');
	assert.equal(planFiles(), before + 1, '委派不许新建计划：只多了这条用例自己 createPlan 的那一个');
	await cleanup(child.id);
	state.git = false;
	state.kind = 'dir';
});

await ok('⑤ 派活前后 runtime/hub/plans/ 文件数不变（spawn 不再建计划）', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '派活不改计划数', delivery: 'shared' });
	const boundBefore = planFiles();
	const bound = await hubSpawn.spawnTask(
		{ planId: plan.id, stepId: 'develop' },
		{ goal: '带归属的活', agent: 'agent-read', delivery: 'shared' },
		caller,
	);
	assert.equal(planFiles(), boundBefore, '带归属的派活不许写计划文件');
	await cleanup(bound.taskId);
	// direct 派活也不许补计划：没归属就是没归属，不再「自动建一个」。
	const direct = await hubSpawn.spawnTask(
		{ direct: true },
		{ goal: '没有归属的活', agent: 'agent-read2', delivery: 'shared' },
		{ sessionId: 'web-main', taskId: null, workspaceId: 'ws-direct' },
	).catch(async (error) => {
		// agent-read2 ≠ 只读卡：夹具里没有它，用 agent-read 换一个工作区重试。
		assert.equal(error?.code, 'E_CARD', `意外错误：${error?.code ?? error}`);
		return hubSpawn.spawnTask(
			{ direct: true },
			{ goal: '没有归属的活', agent: 'agent-read', delivery: 'shared' },
			{ sessionId: 'web-main', taskId: null, workspaceId: 'ws-direct' },
		);
	});
	const task = await taskStore.getTask(direct.taskId);
	assert.equal(task.planId, null, 'direct 派活就是没有归属（显式声明，不是兜底）');
	assert.equal(task.stepId, null);
	await cleanup(direct.taskId);
	assert.equal(planFiles(), boundBefore, '两次派活都不许动计划文件：计划数只由 hub_plan 改');
});

await ok('⑥ server/** 里 adhoc 只剩读兼容/注释命中（白名单逐条核）', async () => {
	let output = '';
	try {
		output = execFileSync('grep', ['-rn', 'adhoc', 'server/'], { cwd: root, encoding: 'utf8' });
	} catch (error) {
		// grep 无命中时退出码 1：那是最干净的结局。
		if (error?.status !== 1) throw error;
		output = '';
	}
	const hits = output.split('\n').filter(Boolean);
	// 白名单按**内容**判（不按行号：行号会漂，内容不会）：只允许两类
	//  - 注释行（读兼容说明）；
	//  - 读兼容的取值 / 显示：normalizePlan 认老字段、createPlan 新计划恒 false、老计划不许长大、hub_plan read 标一行。
	const allowed = [
		/^server\/hub\/plan-store\.ts:\d+:\s*(\*|\/\*|\/\/)/, // 注释（含 /** 单行 JSDoc）
		/^server\/hub\/plan-store\.ts:\d+:\s*adhoc: (raw\.adhoc === true|false|boolean;)/, // 读盘 / 新计划恒 false / 字段声明
		/^server\/hub\/plan-store\.ts:\d+:\s*adhocReason: /, // 同上的字段
		/^server\/hub\/plan-store\.ts:\d+:\s*if \(current\.adhoc\) \{/, // 老计划不许加步骤
		/^server\/hub\/plan-store\.ts:\d+:\s*`计划 \$\{id\} 是退役前的 adhoc 计划/, // 同上：报错文案
		/^server\/hub-tools\.ts:\d+:\s*(\*|\/\*|\/\/)/, // 注释（含 /** 单行 JSDoc）
		/^server\/hub-tools\.ts:\d+:\s*if \(plan\.adhoc\) lines\.push\(/, // hub_plan read 标一行（读兼容）
	];
	const bad = hits.filter((line) => !allowed.some((pattern) => pattern.test(line)));
	assert.deepEqual(bad, [], `只允许读兼容/注释命中，这些是新写入路径或没登记的命中：\n${bad.join('\n')}`);
	// 写入路径一条都不许剩（比白名单更硬的断言：名字级别的写入入口）。
	const store = readFileSync(join(root, 'server/hub/plan-store.ts'), 'utf8');
	const spawn = readFileSync(join(root, 'server/hub/spawn.ts'), 'utf8');
	const tools = readFileSync(join(root, 'server/hub-tools.ts'), 'utf8');
	for (const [name, source, patterns] of [
		['plan-store.ts', store, [/input\.adhoc/, /E_PLAN_ADHOC\b/, /template: 'adhoc'/]],
		['spawn.ts', spawn, [/createAdhocPlan/, /ADHOC_STEP_ID/, /ADHOC_REASON/, /adhoc/]],
		['hub-tools.ts', tools, [/createAdhocPlan/, /ADHOC_STEP_ID/, /result\.adhoc/]],
	]) {
		for (const pattern of patterns) {
			assert.ok(!pattern.test(source), `${name} 里不该再有写入路径 / 名字：${pattern}`);
		}
	}
});

await ok('⑦ 同卡已有 running 再派同卡 → E_LIMIT_AGENT-BUSY，报文给三条出路', async () => {
	state.git = true;
	state.kind = 'git';
	const first = await hubSpawn.spawnTask(
		{ direct: true },
		{ goal: '占住这张卡', agent: 'agent-dev', delivery: 'git', stage: 'develop' },
		caller,
	);
	assert.equal(first.status, 'running');
	const error = await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ direct: true },
				{ goal: '同卡再来一个', agent: 'agent-dev', delivery: 'git', stage: 'develop' },
				caller,
			),
		'E_LIMIT_AGENT-BUSY',
	);
	for (const keyword of ['fork', 'queue:true', 'hub_roster']) {
		assert.ok(error.message.includes(keyword), `报文缺「${keyword}」：${error.message}`);
	}
	assert.match(error.message, /单卡恒 1/, error.message);
	// 卡的 maxActive=2 也不放宽：上限在代码里，不在 CARD.md 里。
	assert.equal(cards['agent-dev'].maxActive, 2, '夹具故意把 maxActive 写成 2');
	await cleanup(first.taskId);
	state.git = false;
	state.kind = 'dir';
});

await ok('⑧ 不同卡并行仍然允许（闸门不是「全局 1」）', async () => {
	const a = await hubSpawn.spawnTask(
		{ direct: true },
		{ goal: '卡 A 的活', agent: 'agent-dev', delivery: 'shared' },
		{ sessionId: 'web-main', taskId: null, workspaceId: 'ws-a' },
	);
	const b = await hubSpawn.spawnTask(
		{ direct: true },
		{ goal: '卡 B 的活', agent: 'agent-dev2', delivery: 'shared' },
		{ sessionId: 'web-main', taskId: null, workspaceId: 'ws-b' },
	);
	assert.equal(a.status, 'running');
	assert.equal(b.status, 'running', '不同卡必须能同时跑：单卡 1 ≠ 全局 1');
	await cleanup(a.taskId);
	await cleanup(b.taskId);
});

await ok('⑨ queue:true 是卡忙的显式出路：排队 → 卡空后自动起', async () => {
	const first = await hubSpawn.spawnTask(
		{ direct: true },
		{ goal: '先占住卡', agent: 'agent-dev', delivery: 'shared' },
		{ sessionId: 'web-main', taskId: null, workspaceId: 'ws-q' },
	);
	const queued = await hubSpawn.spawnTask(
		{ direct: true },
		{ goal: '卡忙就排队', agent: 'agent-dev', delivery: 'shared', queue: true },
		{ sessionId: 'web-main', taskId: null, workspaceId: 'ws-q2' },
	);
	assert.equal(queued.queued, true, 'queue:true 要排队而不是报错');
	assert.equal((await taskStore.getTask(queued.taskId)).status, 'queued');
	assert.equal((await taskStore.getTask(queued.taskId)).isolation.blockedBy, first.taskId, '排队要说清在等谁');
	await cleanup(first.taskId);
	await new Promise((resolve) => setTimeout(resolve, 30));
	const promoted = await taskStore.getTask(queued.taskId);
	assert.equal(promoted.status, 'running', '卡空出来后排队任务要自动起');
	await cleanup(queued.taskId);
});

await ok('⑩ 串行 pump 不把「卡忙的排队任务」提上来（单卡恒 1 不被队列绕过）', async () => {
	const workspace = 'ws-serial-card';
	// A 占着这张卡的写槽（同卡），B 排在工作区锁后面：B 的卡那时是空的 → 进队列。
	const a = await hubSpawn.spawnTask(
		{ direct: true },
		{ goal: 'A 占写槽', agent: 'agent-dev', delivery: 'shared' },
		{ sessionId: 'web-main', taskId: null, workspaceId: workspace },
	);
	const b = await hubSpawn.spawnTask(
		{ direct: true },
		{ goal: 'B 排在工作区锁后面', agent: 'agent-dev2', delivery: 'shared' },
		{ sessionId: 'web-main', taskId: null, workspaceId: workspace },
	);
	assert.equal(b.queued, true, 'B 该因为工作区写锁排队');
	// C 把 B 那张卡占住（另一个工作区）→ 现在 B 「卡忙 + 排队」同时成立。
	const c = await hubSpawn.spawnTask(
		{ direct: true },
		{ goal: 'C 占住 B 的卡', agent: 'agent-dev2', delivery: 'shared' },
		{ sessionId: 'web-main', taskId: null, workspaceId: 'ws-other' },
	);
	assert.equal(c.status, 'running');
	// A 收尾 → 工作区写槽空出来 → pump 想提 B，但 B 的卡被 C 占着：必须留在队列、不能报错、不能起。
	await hubSpawn.reportTask(
		{ outcome: 'done', did: 'A 完', how: 'x', pitfalls: [], tools: [] },
		{ sessionId: a.sessionId, taskId: a.taskId },
	);
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal((await taskStore.getTask(b.taskId)).status, 'queued', '卡忙的排队任务不能提上来');
	// C 结束（卡空出来）→ 再 pump（生产里由心跳兜）→ B 才起。
	await cleanup(c.taskId);
	await hubSpawn.pumpSerialWorkspace(workspace);
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal((await taskStore.getTask(b.taskId)).status, 'running', '卡空出来后队列要接上');
	await cleanup(b.taskId);
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-plan-binding',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `\n${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
