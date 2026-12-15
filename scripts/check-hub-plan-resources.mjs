#!/usr/bin/env node
/**
 * 回归检查：P4 —— `hub_plan close` 承担清理（资源账 + 内建清理 + 资源豁免）。
 *
 *   node scripts/check-hub-plan-resources.mjs
 *
 * 守住的边界（对应 K16「计划 done 了树还挂着」）：
 *  - close 先派生该计划名下的资源账（worktree / 本地分支 / 远端分支 / 残留会话）：
 *    非空且没 `resourcesWaived` 就不能关（`E_PLAN_RESOURCES`，逐条列树 / 分支 + tip + 为什么还在）；
 *  - `dryRun` 只报账：会删 / 会跳过 / 为什么跳过，一项都不动，计划也不关；
 *  - close 内建清理：已并入 base 的树 + 分支删掉，结果落 `close.cleanup` 快照（removed / skipped / blocked）；
 *  - 未并入 / 脏树 / 缺凭据一律不动手，**close 仍然被拒**（不能「删不掉就算成功」）；
 *  - `resourcesWaived` 必须写 reason；有 reason 才放行，并落一条计划级判断（read 里可见）；
 *  - 老 plan 的 cleanup 步：资源已空 → 按事实自动 `skipped`（不需要人下判断）；
 *  - 三种 outcome 一视同仁：`cancelled` 的 close 也要清账。
 *
 * 全程在 mkdtemp 沙箱里：假 worktrees.json / 假 git 事实 / 假删除函数；只有 ③ 用
 * `/tmp` 下的真 git 仓库 + 真 worktree 跑一次端到端（绝不碰本仓库 / 本运行时的注册表）。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-resources-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
const tasksDir = join(hubDir, 'tasks');
const sessionsDir = join(sandbox, 'sessions');
const worktreesFile = join(sandbox, 'worktrees.json');
const workspacesFile = join(sandbox, 'workspaces.json');
const wsRoot = join(sandbox, 'ws');
mkdirSync(plansDir, { recursive: true });
mkdirSync(tasksDir, { recursive: true });
mkdirSync(sessionsDir, { recursive: true });

// 全部路径在 import 之前定好：worktrees.ts / workspaces.ts / paths.ts 的常量都是模块级。
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;
process.env.PI_WORKTREES_FILE = worktreesFile;
process.env.PI_WORKSPACES_FILE = workspacesFile;
process.env.PI_WORKTREE_ROOT = join(sandbox, 'worktrees');
process.env.PI_SESSION_DIR = sessionsDir;
process.env.PI_WORKSPACE = wsRoot;
process.env.PI_WORKSPACE_DISCOVER = 'none';
process.env.PI_HUB_MAX_LIVE = '9';
process.env.PI_HUB_MAX_CHILDREN = '9';

const { execFileSync: execGit } = { execFileSync };
const git = (args, cwd = wsRoot) => execGit('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
function initRepo() {
	mkdirSync(wsRoot, { recursive: true });
	git(['init', '-q']);
	git(['config', 'user.email', 'fixture@example.com']);
	git(['config', 'user.name', 'fixture']);
	git(['commit', '-q', '--allow-empty', '-m', 'base']);
	return git(['rev-parse', 'HEAD']);
}
const baseHead = initRepo();

const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));

/**
 * K19：`updatePlan` / `closePlan` 的 `rev` 必传——夹具跟工具调用方一样，写之前先「read」拿最新 rev。
 * 想显式测旧 / 错版本时在 input 里自带 `rev`（显式值优先）。
 */
const revOf = async (id) => (await planStore.getPlan(id)).rev;
const updatePlan = async (id, input) => planStore.updatePlan(id, { rev: await revOf(id), ...input });
const closePlan = async (id, input) => planStore.closePlan(id, { rev: await revOf(id), ...input });

const derive = await import(join(root, 'server/hub/plan-derive.ts'));
const workspaces = await import(join(root, 'server/workspaces.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const { createHubTools } = await import(join(root, 'server/hub-tools.ts'));

await workspaces.initWorkspaces();

// hub_plan read 的夹具：只为了拿到工具结果文本（不建模型、不起会话）。
hubContracts.initHub({
	registry: {
		async start() {
			throw new Error('这个测试不应该真起会话');
		},
		async open() {},
		find() {
			return undefined;
		},
	},
	wire() {},
	readCard: async (id) => ({ id, kind: 'domain', domain: 'ci', maxActive: 2, tools: ['read', 'bash', 'edit'] }),
	listCards: async () => [],
	forkCard: async () => undefined,
	countAgents: async () => 0,
	workspaceInfo: (id) => ({ id: id ?? 'workspace', kind: 'git', readonly: false, root: wsRoot }),
	isGitWorkspace: async () => true,
	isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
	isApprovalPending: () => false,
	emit() {},
});
const planTool = (
	await import(join(root, 'server/hub-tools.ts'))
).createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' }).find(
	(item) => item.name === 'hub_plan',
);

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
		console.error('     ', error instanceof Error ? error.message : error);
	}
}
async function rejectionCode(fn, code) {
	try {
		await fn();
	} catch (error) {
		if (code) assert.equal(error.code, code, `期望 ${code}，实际 ${error.code}：${error.message}`);
		return error;
	}
	assert.fail(`期望被拒（${code ?? '任意'}），实际成功了`);
}

/* ------------------------------------------------------------------ 夹具 */

const TREE_ID = 'wt_aaaaaaaa';
const BRANCH = 'pi/turn-pi/aaaaaaaa';
const TIP = 'c'.repeat(40);

const tree = (extra = {}) => ({
	id: TREE_ID,
	workspaceId: 'workspace',
	path: join(sandbox, 'wts', TREE_ID),
	branch: BRANCH,
	baseRef: 'HEAD',
	baseCommit: baseHead,
	state: 'ready',
	createdAt: '2026-01-01T00:00:00.000Z',
	lastUsedAt: '2026-01-01T00:00:00.000Z',
	...extra,
});

function writeRegistry(list) {
	writeFileSync(worktreesFile, JSON.stringify({ version: 1, worktrees: list }), 'utf8');
}

async function makePlan(goal, delivery = 'git') {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal, delivery });
	for (const step of plan.steps) {
		await updatePlan(plan.id, { step: step.id, acceptance: 'accepted', evidence: ['夹具核对'], note: '夹具' });
	}
	return planStore.getPlan(plan.id);
}

/** 假的资源事实 + 删除动作：一条都不跑真 git，只有 ③ 例外。 */
function fakeDeps({ worktrees = [tree()], merged = true, dirty = false, remote = 'absent', removeFails = false } = {}) {
	const list = worktrees.map((item) => ({ ...item }));
	const facts = {
		root: wsRoot,
		remote: 'origin',
		baseHead,
		branchTip: Object.fromEntries(list.map((item) => [item.branch, TIP])),
		branchMerged: Object.fromEntries(list.map((item) => [item.branch, merged])),
		localBranch: Object.fromEntries(list.map((item) => [item.branch, true])),
		remoteBranch: Object.fromEntries(list.map((item) => [item.branch, remote])),
		remoteMerged: Object.fromEntries(list.map((item) => [item.branch, remote === 'present' ? merged : null])),
		remoteTip: Object.fromEntries(list.map((item) => [item.branch, remote === 'present' ? TIP : null])),
		remoteDetail: {},
		worktreeDirty: Object.fromEntries(list.map((item) => [item.id, dirty])),
	};
	const calls = { remove: [], local: [], remote: [] };
	return {
		calls,
		facts,
		// 注册表条目删掉了也不会消失（state=removed）：分支事实还要靠它反查，别在这里过滤。
		readWorktrees: async () => list,
		removeViaApi: async (id) => {
			calls.remove.push(id);
			if (removeFails) throw new Error('API 返回的 worktree.state=missing，不是 removed');
			const item = list.find((one) => one.id === id);
			if (!item) throw new Error(`未知 worktree：${id}`);
			item.state = 'removed';
			item.removedAt = '2026-01-02T00:00:00.000Z';
			return { state: 'removed', removedAt: item.removedAt };
		},
		deleteLocalBranch: async (branch) => {
			calls.local.push(branch);
			facts.localBranch[branch] = false;
		},
		deleteRemoteBranch: async (branch) => {
			calls.remote.push(branch);
			facts.remoteBranch[branch] = 'absent';
		},
		confirmMerged: async () => merged,
	};
}

async function bindTask(planId, stepId, extra = {}) {
	const task = await taskStore.createTask({
		goal: '开发夹具',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId,
		stepId,
		...extra,
	});
	await taskStore.transition(task.id, 'running', { by: 'system', reason: '夹具起跑' });
	// P1：done 只能从收尾标记置位后落地（先 closing 再 done）。
	await taskStore.transition(task.id, 'closing', {});
	await taskStore.transition(task.id, 'done', { by: 'system', reason: '夹具收口' });
	return task;
}

/* ------------------------------------------------------------------ 用例 */

await ok('① 有活树：close 被拒 E_PLAN_RESOURCES，报文含树 id、tip 与为什么还在', async () => {
	const deps = fakeDeps({ removeFails: true });
	const plan = await makePlan('资源账：活树挡住关闭');
	const task = await bindTask(plan.id, 'develop', { worktreeId: TREE_ID });
	writeRegistry([tree({ planId: plan.id, taskId: task.id })]);
	const error = await rejectionCode(
		() => closePlan(plan.id, { outcome: 'done', reason: '想收口', by: 'main', actorSessionId: 'web-main', resourceDeps: deps }),
		'E_PLAN_RESOURCES',
	);
	assert.match(error.message, new RegExp(TREE_ID), error.message);
	assert.match(error.message, new RegExp(TIP), '报文要带树 / 分支的 tip');
	assert.match(error.message, /state=ready/, error.message);
	assert.match(error.message, /resourcesWaived/, '要给「决定不清」这条出路');
	assert.match(error.message, /hub-clean/, '要给「先跑清理」这条出路');
	assert.equal((await planStore.getPlan(plan.id)).close, null, '被拒的 close 不能落盘');
	writeRegistry([]);
});

await ok('② dryRun：只报账（planned），目录还在、一项都没删、计划没关', async () => {
	const path = join(sandbox, 'wts', TREE_ID);
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, 'keep.txt'), 'keep', 'utf8');
	const deps = fakeDeps();
	const plan = await makePlan('dry-run 只报账');
	const task = await bindTask(plan.id, 'develop', { worktreeId: TREE_ID });
	writeRegistry([tree({ planId: plan.id, taskId: task.id, path })]);
	const error = await rejectionCode(() =>
		closePlan(plan.id, { outcome: 'done', reason: '先看账', by: 'main', actorSessionId: 'web-main', dryRun: true, resourceDeps: deps }),
	);
	assert.match(error.message, /dry-run/, error.message);
	assert.match(error.message, /planned/, error.message);
	assert.match(error.message, new RegExp(TREE_ID), error.message);
	assert.equal(existsSync(join(path, 'keep.txt')), true, 'dry-run 不删任何东西');
	assert.deepEqual(deps.calls, { remove: [], local: [], remote: [] }, 'dry-run 不调用任何删除');
	assert.equal((await planStore.getPlan(plan.id)).close, null, 'dry-run 不关计划');
	rmSync(path, { recursive: true, force: true });
	writeRegistry([]);
});

await ok('③ 执行 close（真 git 夹具）：树 / 分支进 removed，close 记录带 cleanup 快照', async () => {
	const path = join(sandbox, 'wts', TREE_ID);
	const branch = BRANCH;
	mkdirSync(join(sandbox, 'wts'), { recursive: true });
	git(['worktree', 'add', '-q', '-b', branch, path, 'HEAD']);
	writeRegistry([tree({ path, branch })]);
	const plan = await makePlan('close 内建清理（真 git）');
	const task = await bindTask(plan.id, 'develop', { worktreeId: TREE_ID });
	// 归属：树的 taskId + 任务 worktreeId 两条路都指到本计划（三条路里的两条）。
	const registry = JSON.parse(readFileSync(worktreesFile, 'utf8'));
	registry.worktrees[0].taskId = task.id;
	writeRegistry(registry.worktrees);

	// bindTask 没给 step 判断：close 前把每步判过（develop 要证据）。
	const closed = await closePlan(plan.id, {
		outcome: 'done',
		reason: '真夹具：树 / 分支都删了',
		by: 'main',
		actorSessionId: 'web-main',
	});
	assert.equal(existsSync(path), false, 'worktree 目录应已删除');
	assert.throws(() => git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]), /.*/, '本地分支应已删除');
	const snapshot = closed.close.cleanup;
	assert.ok(snapshot, 'close 记录必须有 cleanup 快照');
	assert.ok(snapshot.removed.length >= 2, `removed 至少含树 + 本地分支：${JSON.stringify(snapshot.removed)}`);
	assert.ok(snapshot.removed.some((item) => item.kind === 'worktree' && item.target === TREE_ID));
	assert.ok(snapshot.removed.some((item) => item.kind === 'local-branch' && item.branch === branch));
	assert.deepEqual(snapshot.blocked, [], '没有删不掉的东西');
	const text = (await planTool.execute('x', { op: 'read', plan: plan.id })).content[0].text;
	assert.match(text, /清理账：removed [1-9]/, text);
	// close 只落两条判断（cleanup + close），没有进度快照。
	const judgments = readFileSync(join(plansDir, plan.id, 'judgments.jsonl'), 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	assert.deepEqual(judgments.slice(-2).map((entry) => entry.kind), ['cleanup', 'close']);
	// 幂等：再 close 一次是只读（E_PLAN_CLOSED），不会重复删。
	await rejectionCode(
		() => closePlan(plan.id, { outcome: 'done', reason: '再关一次', by: 'main', actorSessionId: 'web-main' }),
		'E_PLAN_CLOSED',
	);
});

await ok('④ 未并入 base 的树：不动手，close 仍被拒（不能删不掉就算成功）', async () => {
	const deps = fakeDeps({ merged: false });
	const plan = await makePlan('未并入的树');
	const task = await bindTask(plan.id, 'develop', { worktreeId: TREE_ID });
	writeRegistry([tree({ planId: plan.id, taskId: task.id })]);
	const error = await rejectionCode(
		() => closePlan(plan.id, { outcome: 'done', reason: '想收口', by: 'main', actorSessionId: 'web-main', resourceDeps: deps }),
		'E_PLAN_RESOURCES',
	);
	assert.match(error.message, /unmerged/, error.message);
	assert.match(error.message, new RegExp(TREE_ID), error.message);
	assert.deepEqual(deps.calls.remove, [], '未并入不许删树');
	assert.deepEqual(deps.calls.local, [], '未并入不许删分支');
	writeRegistry([]);
});

await ok('⑤ 脏树：拒绝删除并说明原因（未提交改动），close 仍被拒', async () => {
	const deps = fakeDeps({ dirty: true });
	const plan = await makePlan('脏树');
	const task = await bindTask(plan.id, 'develop', { worktreeId: TREE_ID });
	writeRegistry([tree({ planId: plan.id, taskId: task.id })]);
	const error = await rejectionCode(
		() => closePlan(plan.id, { outcome: 'done', reason: '想收口', by: 'main', actorSessionId: 'web-main', resourceDeps: deps }),
		'E_PLAN_RESOURCES',
	);
	assert.match(error.message, /dirty/, error.message);
	assert.match(error.message, /未提交改动/, error.message);
	assert.deepEqual(deps.calls.remove, [], '脏树不许 force 删');
	writeRegistry([]);
});

await ok('⑥ resourcesWaived 没 reason：报错（跟步骤 waived 同一条规矩）', async () => {
	const deps = fakeDeps();
	const plan = await makePlan('豁免必须写理由');
	const task = await bindTask(plan.id, 'develop', { worktreeId: TREE_ID });
	writeRegistry([tree({ planId: plan.id, taskId: task.id })]);
	const error = await rejectionCode(
		() =>
			closePlan(plan.id, {
				outcome: 'done',
				reason: '想收口',
				by: 'main',
				actorSessionId: 'web-main',
				resourcesWaived: { reason: '   ' },
				resourceDeps: deps,
			}),
		'E_PLAN_WAIVED_REASON',
	);
	assert.match(error.message, /reason/, error.message);
	assert.equal((await planStore.getPlan(plan.id)).close, null, '校验失败不落盘');
	writeRegistry([]);
});

await ok('⑦ resourcesWaived + reason：close 通过，read 里能看到这条计划级判断', async () => {
	const deps = fakeDeps({ merged: false });
	const plan = await makePlan('决定不清资源');
	const task = await bindTask(plan.id, 'develop', { worktreeId: TREE_ID });
	writeRegistry([tree({ planId: plan.id, taskId: task.id })]);
	const closed = await closePlan(plan.id, {
		outcome: 'done',
		reason: '树留给下一个计划',
		by: 'main',
		actorSessionId: 'web-main',
		resourcesWaived: { reason: '树留给下一个计划接着用' },
		resourceDeps: deps,
	});
	assert.equal(closed.close.outcome, 'done');
	// 豁免落在 close 判断里（不再有「计划级 judgments」这个第二本账）。
	assert.equal(closed.close.resourcesWaived, '树留给下一个计划接着用');
	const lines = readFileSync(join(plansDir, plan.id, 'judgments.jsonl'), 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	const closeJudgment = lines.at(-1);
	assert.equal(closeJudgment.kind, 'close');
	assert.equal(closeJudgment.resourcesWaived, '树留给下一个计划接着用');
	assert.deepEqual(closed.close.cleanup.removed, [], '豁免时一项都不删');
	assert.ok(closed.close.cleanup.skipped.length >= 1, '豁免要落 skipped 账');
	const text = (await planTool.execute('x', { op: 'read', plan: plan.id })).content[0].text;
	assert.match(text, /主脑决定不清资源（理由：树留给下一个计划接着用/, text);
	assert.deepEqual(deps.calls.remove, [], '豁免不允许顺手删');
	writeRegistry([]);
});

await ok('⑧ 老 cleanup 步：资源已空 → 按事实自动 skipped（不写判断也能 close）', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: 'cleanup 步自动跳过', delivery: 'git' });
	for (const step of plan.steps) {
		if (step.kind === 'cleanup') continue; // 故意不判 cleanup
		await updatePlan(plan.id, { step: step.id, acceptance: 'accepted', evidence: ['夹具核对'], note: '夹具' });
	}
	writeRegistry([]);
	const closed = await closePlan(plan.id, {
		outcome: 'done',
		reason: '资源已空，cleanup 无事可做',
		by: 'main',
		actorSessionId: 'web-main',
	});
	const cleanup = closed.steps.find((step) => step.id === 'cleanup');
	assert.equal(cleanup.acceptance.state, 'waived', '系统按事实记一条 waived');
	assert.equal(cleanup.acceptance.by, 'system', '不是人下的判断');
	assert.equal(cleanup.status, 'skipped', '生效状态是 skipped');
});

await ok('⑨ cancelled 的 close 同样清账（不是只有 done 才清）', async () => {
	const deps = fakeDeps();
	const plan = await makePlan('放弃也要收摊');
	const task = await bindTask(plan.id, 'develop', { worktreeId: TREE_ID });
	writeRegistry([tree({ planId: plan.id, taskId: task.id })]);
	const closed = await closePlan(plan.id, {
		outcome: 'cancelled',
		reason: '不做了，但树要收',
		by: 'main',
		actorSessionId: 'web-main',
		resourceDeps: deps,
	});
	assert.equal(closed.close.outcome, 'cancelled');
	assert.ok(closed.close.cleanup.removed.some((item) => item.kind === 'worktree'), 'cancelled 也要删树');
	assert.ok(closed.close.cleanup.removed.some((item) => item.kind === 'local-branch'), 'cancelled 也要删分支');
	assert.equal(deps.calls.remove.length, 1);
	writeRegistry([]);
});

await ok('⑩ cleanup 步待判 + 资源非空：报 E_PLAN_RESOURCES（不是逼人先判 cleanup）', async () => {
	const deps = fakeDeps({ merged: false });
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '资源非空走 ④', delivery: 'git' });
	for (const step of plan.steps) {
		if (step.kind === 'cleanup') continue; // cleanup 故意留 pending
		await updatePlan(plan.id, { step: step.id, acceptance: 'accepted', evidence: ['夹具核对'], note: '夹具' });
	}
	const task = await bindTask(plan.id, 'develop', { worktreeId: TREE_ID });
	writeRegistry([tree({ planId: plan.id, taskId: task.id })]);
	const error = await rejectionCode(
		() => closePlan(plan.id, { outcome: 'done', reason: '想收口', by: 'main', actorSessionId: 'web-main', resourceDeps: deps }),
		'E_PLAN_RESOURCES',
	);
	assert.match(error.message, /unmerged/, error.message);
	assert.doesNotMatch(error.message, /E_PLAN_ACCEPTANCE/, error.message);
	writeRegistry([]);
});

await ok('⑪ 残留会话：cancelled 任务的会话归档进 archive/（只 move，不挡 close）', async () => {
	const plan = await makePlan('会话归档', 'shared');
	const task = await taskStore.createTask({
		goal: '被取消的班次',
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		planId: plan.id,
		stepId: 'develop',
	});
	// 夹具：给任务补一个会话（`patched` 不能改绑会话归属，只能走 `started` 事件）。
	const withSession = await taskStore.transition(task.id, 'running', { sessionId: 's-fixture-1', by: 'system', reason: '夹具' });
	await taskStore.transition(withSession.id, 'cancelled', { by: 'system', reason: '夹具取消' });
	const stamp = '2026-01-05T00-00-00-000Z';
	for (const suffix of ['', '.calls.ndjson', '.payloads']) {
		writeFileSync(join(sessionsDir, `${stamp}_s-fixture-1.jsonl${suffix}`), '{}', 'utf8');
	}
	writeRegistry([]);
	const closed = await closePlan(plan.id, {
		outcome: 'cancelled',
		reason: '放弃，但会话要归档',
		by: 'main',
		actorSessionId: 'web-main',
	});
	assert.ok(
		closed.close.cleanup.removed.some((item) => item.kind === 'session' && item.target === 's-fixture-1'),
		'归档要记进 removed 快照',
	);
	assert.equal(existsSync(join(sessionsDir, `${stamp}_s-fixture-1.jsonl`)), false, '根目录不该再有会话文件');
	assert.equal(existsSync(join(sessionsDir, 'archive', '2026-01', `${stamp}_s-fixture-1.jsonl`)), true, '归档到 archive/2026-01');
});

await ok('⑫ 远端缺凭据：落 blocked[].needs-credentials（不是静默跳过），close 仍被拒并提示 cred_use', async () => {
	const credentialError = 'fatal: could not read Username for \'https://gitea.example\': terminal prompts disabled';
	const withCredsFailure = () => {
		const deps = fakeDeps({ remote: 'present' });
		// 真实失败时远端分支不会消失：先抛，别改事实。
		deps.deleteRemoteBranch = async () => {
			throw new Error(credentialError);
		};
		return deps;
	};
	const plan = await makePlan('远端缺凭据');
	const task = await bindTask(plan.id, 'develop', { worktreeId: TREE_ID });
	writeRegistry([tree({ planId: plan.id, taskId: task.id })]);

	// 直接跑清理：快照里必须是 blocked + needs-credentials，而不是静默 skipped。
	const resourceCore = await import(join(root, 'server/hub/plan-resources.ts'));
	const deps = withCredsFailure();
	const tasks = await taskStore.listTasks({ limit: 1000 });
	const ledger = await resourceCore.loadPlanResourceLedger({ planId: plan.id, plan, tasks, deps });
	const result = await resourceCore.cleanupPlanResources({ planId: plan.id, plan, tasks, ledger, deps });
	const blocked = result.snapshot.blocked.filter((item) => item.kind === 'remote-branch');
	assert.equal(blocked.length, 1, `远端缺凭据要进 blocked：${JSON.stringify(result.snapshot)}`);
	assert.equal(blocked[0].code, 'skipped-needs-credentials');
	assert.ok(result.remaining.some((item) => item.kind === 'remote-branch'), '远端还在 → remaining 非空 → close 必须被拒');

	// 再 close 一遍（新夹具）：仍然是 E_PLAN_RESOURCES，报文提示 cred_use。
	const fresh = withCredsFailure();
	const error = await rejectionCode(
		() => closePlan(plan.id, { outcome: 'done', reason: '想收口', by: 'main', actorSessionId: 'web-main', resourceDeps: fresh }),
		'E_PLAN_RESOURCES',
	);
	assert.match(error.message, /remote-skip/, error.message);
	assert.match(error.message, /cred_use/, error.message);
	writeRegistry([]);
});

/* ------------------------------------------------------------------ 收尾 */

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败：`);
	for (const name of failures) console.error(' -', name);
}

await reportGate({
	name: 'check-hub-plan-resources',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `\n${passed} 项通过：close 承担清理（资源账 / dryRun / 快照 / 豁免 / cleanup 步 / cancelled）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过：close 承担清理（资源账 / dryRun / 快照 / 豁免 / cleanup 步 / cancelled）` },
});
