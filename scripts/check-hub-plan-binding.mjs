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
 *  ⑩ 串行 pump 不把「卡忙的排队任务」提上来（否则单卡恒 1 会被队列绕过去）；
 *  ⑪ 步骤 kind ↔ stage 不是一一相等：9 个 kind × 3 个 stage 全矩阵逐个走真实 spawn，
 *     review / investigate / verify / spike 步能承载 stage=develop 的任务（审核要动手跑命令，
 *     它就是 develop 形态）；非法组合仍拒且报文给可选值。报文的对照表**由表派生**：
 *     整串按字面钉死，删表里一对就红。
 *  ⑫ `docs/known-issues.md` 里那张 kind ↔ stage 表与 `STEP_STAGE_ALLOWED` 逐格一致（改表不改文档会红）。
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

/** 计划目录数（新布局：一份计划 = 一个目录，结构 + 判断日志都在里面）。 */
const planFiles = () => readdirSync(plansDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;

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

await ok('⑥ server/** 里不再有 adhoc：退役写法彻底删除（旧计划由迁移脚本丢标记）', async () => {
	let output = '';
	try {
		output = execFileSync('grep', ['-rn', 'adhoc', 'server/'], { cwd: root, encoding: 'utf8' });
	} catch (error) {
		// grep 无命中时退出码 1：那是最干净的结局。
		if (error?.status !== 1) throw error;
		output = '';
	}
	const hits = output.split('\n').filter(Boolean);
	// 只允许两类命中：
	//  - 注释里解释「为什么没有 adhoc 了」；
	//  - 旧格式识别清单（读到带 adhoc 的结构就跳过 — 这是**拒绝**，不是兼容 / 写入）。
	const allowed = [
		/^server\/hub\/plan-(store|format)\.ts:\d+:\s*(\*|\/\*|\/\/)/,
		/^server\/hub\/plan-format\.ts:\d+:const LEGACY_PLAN_MARKERS = /,
	];
	const bad = hits.filter((line) => !allowed.some((pattern) => pattern.test(line)));
	assert.deepEqual(bad, [], `adhoc 相关只允许出现在注释里：\n${bad.join('\n')}`);
	// 写入路径一条都不许剩（名字级别的硬断言）。
	const store = readFileSync(join(root, 'server/hub/plan-store.ts'), 'utf8') + readFileSync(join(root, 'server/hub/plan-format.ts'), 'utf8');
	const spawn = readFileSync(join(root, 'server/hub/spawn.ts'), 'utf8');
	const tools = readFileSync(join(root, 'server/hub-tools.ts'), 'utf8');
	for (const [name, source, patterns] of [
		['plan-store.ts', store, [/input\.adhoc/, /E_PLAN_ADHOC\b/, /template: 'adhoc'/, /adhoc: raw\.adhoc/]],
		['spawn.ts', spawn, [/createAdhocPlan/, /ADHOC_STEP_ID/, /ADHOC_REASON/, /adhoc/]],
		['hub-tools.ts', tools, [/createAdhocPlan/, /ADHOC_STEP_ID/, /result\.adhoc/, /plan\.adhoc/]],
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

await ok('⑪ 步骤 kind ↔ stage：表 / 报文 / 行为连着（9 kind × 3 stage 全矩阵）', async () => {
	state.git = true;
	state.kind = 'git';
	// 规则按字面钉在这里（**不从 `STEP_STAGE_ALLOWED` 现取**）：现取的话表改错了断言跟着错，
	// 就等于自己和自己对答案。三处一致性都从这份字面值出发：
	//   表（STEP_STAGE_ALLOWED） / 报文（由表派生，按字面比整串） / 文档（⑫ 解析 docs 表）
	const EXPECTED = {
		dispatch: null,
		develop: 'develop',
		accept: null,
		merge: 'merge',
		cleanup: 'cleanup',
		review: 'develop',
		investigate: 'develop',
		verify: 'develop',
		spike: 'develop',
	};
	const EXPECTED_TABLE_TEXT =
		'develop / review / investigate / verify / spike → stage=develop；merge → stage=merge；cleanup → stage=cleanup；dispatch / accept 由主脑自己做，不承载任务';
	// 报文里的对照表必须由表**派生**（`spawn.ts` 的 `stageTableText()`）：删表里一对、或改回手写字面量，这条就红。
	assert.equal(hubSpawn.stageTableText(), EXPECTED_TABLE_TEXT, '报文里的对照表要由表派生且内容 / 顺序不变');

	const plan = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '派活绑到审核步（计划里写着 review，就别再加一个 review-run 假步骤）',
		delivery: 'git',
		steps: [
			{ title: '派活', kind: 'dispatch', owner: 'main' },
			{ title: '开发', kind: 'develop', owner: 'worker' },
			{ title: '审核', kind: 'review', owner: 'worker', dependsOn: ['develop'] },
			{ title: '调查', kind: 'investigate', owner: 'worker' },
			{ title: '验收', kind: 'accept', owner: 'main' },
			{ title: '验证', kind: 'verify', owner: 'worker' },
			{ title: '探路', kind: 'spike', owner: 'worker' },
			{ title: '合并', kind: 'merge', owner: 'worker' },
			{ title: '清理', kind: 'cleanup', owner: 'main' },
		],
	});

	// 拒绝样例（review 步 + merge stage）：报文先给这一步的可选值，再给整张对照表。
	const before = (await taskStore.listTasks({ limit: 500 })).length;
	const error = await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ planId: plan.id, stepId: 'review' },
				{ goal: 'x', agent: 'agent-dev', delivery: 'git', stage: 'merge' },
				caller,
			),
		'E_PLAN_STAGE',
	);
	assert.match(error.message, /^步骤 review 是 review，不能跑 merge 任务：这一步的可选 stage：develop。kind ↔ stage 对照：/, error.message);
	assert.ok(error.message.includes(EXPECTED_TABLE_TEXT), `报文要带整张对照表：${error.message}`);
	assert.equal((await taskStore.listTasks({ limit: 500 })).length, before, '拒掉的组合不能留下半截任务');
	// 主脑自己的步骤：报文说「可选 stage：无」，表也一样在。
	const brainStep = await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ planId: plan.id, stepId: 'accept' },
				{ goal: 'x', agent: 'agent-dev', delivery: 'git', stage: 'develop' },
				caller,
			),
		'E_PLAN_STAGE',
	);
	assert.match(brainStep.message, /不承载任务（可选 stage：无）/, brainStep.message);
	assert.ok(brainStep.message.includes(EXPECTED_TABLE_TEXT), brainStep.message);

	// 全矩阵：每个 kind × 每个 stage 都真的走一遍 spawn。
	// 「允许」⇔ 派活成功，「不允许」⇔ E_PLAN_STAGE —— 表说了算，不是抽查两个 case。
	const kinds = ['dispatch', 'develop', 'accept', 'merge', 'cleanup', 'review', 'investigate', 'verify', 'spike'];
	const stages = ['develop', 'merge', 'cleanup'];
	assert.deepEqual(
		[...kinds].sort(),
		Object.keys(hubSpawn.STEP_STAGE_ALLOWED).sort(),
		'矩阵要覆盖表里的每个 kind（加 kind 必须同时扩矩阵）',
	);
	let allowed = 0;
	let rejected = 0;
	for (const kind of kinds) {
		for (const stage of stages) {
			const want = EXPECTED[kind] === stage;
			let spawned;
			try {
				spawned = await hubSpawn.spawnTask(
					{ planId: plan.id, stepId: kind },
					{ goal: `${kind} × ${stage}`, agent: 'agent-dev', delivery: 'git', stage },
					caller,
				);
			} catch (failure) {
				rejected += 1;
				assert.equal(
					want,
					false,
					`${kind} 步 × stage=${stage} 应该允许派活，实际被拒：${failure?.code} ${failure?.message}`,
				);
				assert.equal(failure?.code, 'E_PLAN_STAGE', `${kind} × ${stage} 期望 E_PLAN_STAGE，实际 ${failure?.code}`);
				assert.ok(failure.message.includes(`步骤 ${kind} 是 ${kind}`), `报文要点名步骤：${failure.message}`);
				const stageHint = EXPECTED[kind]
					? `这一步的可选 stage：${EXPECTED[kind]}`
					: '不承载任务（可选 stage：无）';
				assert.ok(failure.message.includes(stageHint), `${kind} × ${stage} 报文要给可选值：${failure.message}`);
				continue;
			}
			allowed += 1;
			assert.equal(want, true, `${kind} 步 × stage=${stage} 应该被拒，实际派活成功（${spawned.taskId}）`);
			assert.equal(spawned.stepId, kind);
			assert.equal(spawned.stage, stage);
			assert.equal(
				spawned.isolation.mode,
				stage === 'develop' ? 'worktree' : 'shared',
				`${kind} × ${stage} 的隔离方式不对`,
			);
			await cleanup(spawned.taskId);
		}
	}
	assert.equal(allowed, 7, '允许的只有 7 组：develop/review/investigate/verify/spike × develop + merge × merge + cleanup × cleanup');
	assert.equal(rejected, 20, '其余 20 组全拒');

	// 表本身也钉住：矩阵是「表 vs 行为」，这条是「表 vs 规则」。
	assert.deepEqual(hubSpawn.STEP_STAGE_ALLOWED, EXPECTED, 'STEP_STAGE_ALLOWED 与钉住的规则不一致');
});

await ok('⑫ docs/known-issues.md 的 kind ↔ stage 表与 STEP_STAGE_ALLOWED 逐格一致', async () => {
	// 表是规则、文档是给人看的说明：不钉住就会变成三份真相（今天恰好一致，明天改一处没人红）。
	const lines = readFileSync(join(root, 'docs/known-issues.md'), 'utf8').split('\n');
	const start = lines.findIndex((line) => line.includes('步骤 kind ↔ 允许的 stage'));
	assert.ok(start >= 0, 'docs/known-issues.md 里找不到「步骤 kind ↔ 允许的 stage」那张表');
	const rows = [];
	for (const line of lines.slice(start)) {
		const trimmed = line.trim();
		if (!trimmed.startsWith('|')) {
			if (rows.length) break; // 表格结束
			continue;
		}
		rows.push(trimmed);
	}
	assert.ok(rows.length >= 3, `表格至少要表头 + 分隔行 + 一行数据，实际 ${rows.length} 行`);
	const fromDoc = {};
	for (const row of rows) {
		const cells = row.split('|').slice(1, -1).map((cell) => cell.trim());
		if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue; // 分隔行
		const [kindCell, stageCell] = cells;
		if (kindCell === '步骤 kind') continue; // 表头
		const kinds = kindCell
			.split('/')
			.map((item) => item.replaceAll('`', '').trim())
			.filter(Boolean);
		assert.ok(kinds.length, `这一行没解析出 kind（格式变了？）：${row}`);
		// 「—（不承载任务）」= 这一格没有 stage
		const stage = stageCell.includes('不承载任务') ? null : stageCell.replaceAll('`', '').trim();
		for (const kind of kinds) {
			assert.equal(fromDoc[kind], undefined, `docs 表里 ${kind} 出现了两行`);
			fromDoc[kind] = stage;
		}
	}
	const expected = Object.fromEntries(
		Object.keys(hubSpawn.STEP_STAGE_ALLOWED).map((kind) => [kind, hubSpawn.STEP_STAGE_ALLOWED[kind]]),
	);
	assert.deepEqual(fromDoc, expected, 'docs/known-issues.md 的 kind ↔ stage 表与 STEP_STAGE_ALLOWED 不一致：改表要一起改文档');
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
