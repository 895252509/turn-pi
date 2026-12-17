#!/usr/bin/env node
/**
 * 回归检查：计划资源动态收集 + hub_plan close 资源闭环（P4）。
 *
 *   node scripts/check-hub-plan-resources.mjs
 *
 * 用真实临时 git 仓库 / 临时 runtime / 假会话依赖覆盖：
 *  - 创建 / 复用 worktree 时计划归属（planId/stepId/taskId/sessionId）写全；
 *  - 从 plan + 已关闭后代收集 tasks / worktrees / sessions，按 cwd 找残留会话且不串计划；
 *  - done 正常清理：干净已合并树删除目录+本地 pi 分支、注册表 removed、会话归档、关闭明文摘要；
 *  - 未合并/脏/未跟踪默认 E_PLAN_RESIDUE 保留现场；backup 先完整备份并校验再删；discard 无备份强删；
 *  - 目录缺失：无分支安全 removed；有未合并分支算异常/可备份；
 *  - 活跃任务 / busy 会话在 backup/discard 下仍拒绝且不删；
 *  - 子计划未关闭拒绝、已关闭后代资源被父计划递归清理；主脑/父派发/别计划会话不误归档；
 *  - 归档失败不写 closed，重试幂等（已 removed 的树跳过，剩下会话归档后关闭）。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-plan-resources-'));
const runtimeDir = join(sandbox, 'runtime');
const hubDir = join(runtimeDir, 'hub');
const plansDir = join(hubDir, 'plans');
const repo = join(sandbox, 'repo');
mkdirSync(plansDir, { recursive: true });
mkdirSync(join(hubDir, 'tasks'), { recursive: true });
mkdirSync(repo, { recursive: true });
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const gitStatus = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
writeFileSync(join(repo, 'README.md'), '# base\n');
writeFileSync(join(repo, '.gitignore'), 'ignored.log\nnode_modules/\n');
git(repo, ['init', '-q', '-b', 'main']);
git(repo, ['config', 'user.email', 'check@example.com']);
git(repo, ['config', 'user.name', 'check']);
git(repo, ['add', '-A']);
git(repo, ['commit', '-q', '-m', 'init']);

process.env.PI_RUNTIME_DIR = runtimeDir;
process.env.PI_HUB_DIR = hubDir;
process.env.PI_WORKSPACES_FILE = join(sandbox, 'workspaces.json');
process.env.PI_WORKTREES_FILE = join(runtimeDir, 'worktrees.json');
process.env.PI_WORKSPACE = repo;
process.env.PI_WORKSPACE_DISCOVER = 'none';
process.env.PI_HUB_MAX_LIVE = '99';
process.env.PI_HUB_MAX_CHILDREN = '99';
process.env.PI_HUB_MAX_DEPTH = '20';
writeFileSync(
	process.env.PI_WORKSPACES_FILE,
	JSON.stringify({
		version: 1,
		workspaces: [{ id: 'workspace', label: 'resources', root: repo, kind: 'git', source: 'config' }],
	}),
);

const contracts = await import(join(root, 'server/hub/contracts.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));
const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const spawn = await import(join(root, 'server/hub/spawn.ts'));
const planResources = await import(join(root, 'server/hub/plan-resources.ts'));
const worktrees = await import(join(root, 'server/worktrees.ts'));
const workspaces = await import(join(root, 'server/workspaces.ts'));
const { createHubTools } = await import(join(root, 'server/hub-tools.ts'));
await workspaces.initWorkspaces();
await worktrees.initWorktrees();

const cards = {
	'agent-dev': { id: 'agent-dev', kind: 'domain', domain: 'ci', tools: ['read', 'bash', 'edit', 'write'] },
};
const registryStarts = [];
let sessionState = [];
let archived = new Set();
let archiveShouldFail = false;
let archiveCalls = [];
let archiveHook = null;
let sequence = 0;
contracts.initHub({
	registry: {
		async start(options) {
			const chat = {
				id: `hub:${options.hub?.taskId ?? 'x'}`,
				sessionId: options.worktreeId ? `s-reuse-${++sequence}` : `s-new-${++sequence}`,
				busy: false,
				worktreeId: options.worktreeId,
				async prompt() {},
				async abort() {},
				setHubLocked() {},
				on: () => () => {},
			};
			registryStarts.push({ options, chat });
			return chat;
		},
		async open() {
			return undefined;
		},
		find() {
			return undefined;
		},
	},
	wire() {},
	readCard: async (id) => cards[id],
	listCards: async () => Object.values(cards),
	forkCard: async () => cards['agent-dev'],
	countAgents: async () => 1,
	workspaceInfo: (id) => ({ id: id ?? 'workspace', kind: 'git', readonly: false, root: repo }),
	isGitWorkspace: async () => true,
	isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
	isApprovalPending: () => false,
	sessionFacts: async () =>
		sessionState.map((fact) => ({
			...fact,
			archived: Boolean(fact.archived) || archived.has(fact.id),
		})),
	archiveSession: async (sessionId) => {
		archiveCalls.push(sessionId);
		if (archiveHook) await archiveHook(sessionId);
		if (archiveShouldFail && sessionId === 's-fail-archive') throw new Error('模拟归档失败');
		archived.add(sessionId);
		return { sessionId, archived: true };
	},
	emit() {},
});

const failures = [];
let passed = 0;
async function ok(name, fn) {
	resetSessions();
	archiveShouldFail = false;
	archiveCalls = [];
	archiveHook = null;
	try {
		await fn();
		passed += 1;
		console.log('ok  :', name);
	} catch (error) {
		failures.push(name);
		console.error('FAIL:', name);
		console.error('     ', error instanceof Error ? error.stack || error.message : String(error));
	} finally {
		archiveHook = null;
		archiveShouldFail = false;
	}
}
async function rejectionCode(fn, code) {
	try {
		await fn();
	} catch (error) {
		assert.equal(error?.code, code, `期望 ${code}，实际 ${error?.code ?? error}：${error?.message ?? error}`);
		return error;
	}
	throw new Error(`期望抛 ${code}，实际成功`);
}
function resetSessions(list = []) {
	sessionState = list.map((fact) => ({ ...fact }));
	archived = new Set();
}
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const branchExists = (branch) => gitStatus(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0;
const filesIn = (dir) =>
	!existsSync(dir)
		? []
		: readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
				entry.isDirectory() ? filesIn(join(dir, entry.name)).map((item) => join(entry.name, item)) : [entry.name],
			);

async function makePlan(goal = '资源计划', steps = null) {
	return planStore.createPlan({
		goal,
		delivery: 'git',
		steps: steps ?? [
			{ id: 'setup', title: '准备', owner: 'worker' },
			{ id: 'develop', title: '开发', owner: 'worker' },
			{ id: 'cleanup', title: '清理', owner: 'main' },
		],
	});
}
async function finishPlanSteps(planId, done = ['setup', 'develop'], cancelled = ['cleanup']) {
	for (const stepId of done) await planStore.doneStep(planId, stepId);
	for (const stepId of cancelled) await planStore.cancelStep(planId, stepId, { reason: '清理步骤留到最后' });
}
async function makeTask({ planId, stepId = 'develop', sessionId = null, parentSession = 'web-main', worktreeId = null, terminal = 'cancelled' }) {
	const task = await taskStore.createTask({
		goal: '资源任务',
		agent: 'agent-dev',
		parent: { sessionId: parentSession },
		planId,
		stepId,
		workspaceId: 'workspace',
		worktreeId,
	});
	await taskStore.transition(task.id, 'running', sessionId ? { sessionId } : {});
	if (terminal === 'cancelled') await taskStore.transition(task.id, 'cancelled', { error: null });
	else if (terminal === 'failed') await taskStore.transition(task.id, 'failed', { error: '模拟失败' });
	else if (terminal === 'done') {
		await taskStore.transition(task.id, 'reported', {
			result: { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] },
		});
		await taskStore.transition(task.id, 'closing', {});
		await taskStore.transition(task.id, 'done', {});
	}
	return (await taskStore.getTask(task.id)) ?? task;
}
function commitIn(dir, rel, content, message) {
	writeFileSync(join(dir, rel), content);
	git(dir, ['add', '-A']);
	git(dir, ['commit', '-q', '-m', message]);
}
const planTool = (sessionId = 'web-main') =>
	createHubTools({ sessionId, cardKind: 'orchestrator', workspaceId: 'workspace', agentId: 'main', domain: 'general' }).find(
		(item) => item.name === 'hub_plan',
	);

/* ------------------------------------------------------------------ ① 关联齐全 */

await ok('① 创建 worktree（新树/复用树）一次性写全 planId/stepId/taskId/sessionId；跨计划复用被拒', async () => {
	const plan = await makePlan('关联计划');
	const task = await makeTask({ planId: plan.id, stepId: 'develop', terminal: null });
	const wt = await worktrees.createWorktree({
		workspaceId: 'workspace',
		planId: plan.id,
		stepId: 'develop',
		taskId: task.id,
		sessionId: 's-task-atomic',
	});
	const stored = worktrees.getWorktree(wt.id);
	assert.equal(stored.planId, plan.id);
	assert.equal(stored.stepId, 'develop');
	assert.equal(stored.taskId, task.id);
	assert.equal(stored.sessionId, 's-task-atomic');

	const before = worktrees.listWorktrees().length;
	const spawned = await spawn.spawnTask(
		{ planId: plan.id, stepId: 'develop' },
		{ goal: '新树任务关联', agent: 'agent-dev', delivery: 'git', stage: 'develop' },
		{ sessionId: 'web-main', taskId: null, kind: 'main', workspaceId: 'workspace' },
	);
	const opts = registryStarts.at(-1)?.options;
	assert.equal(worktrees.listWorktrees().length, before, '测试夹具 registry 不真建树');
	assert.deepEqual(opts.worktree, {}, 'worktree 选项形状保持 {}');
	assert.equal(opts.worktreeLink?.planId, plan.id, 'start 选项带 planId');
	assert.equal(opts.worktreeLink?.stepId, 'develop');
	assert.equal(opts.worktreeLink?.taskId, spawned.taskId);
	await spawn.cancelTask(spawned.taskId, { sessionId: 'web-main', kind: 'main' });

	// 复用树：spawn 必须把关联传给 start，不依赖事后 best-effort bind。
	const reused = await worktrees.createWorktree({ workspaceId: 'workspace' });
	const reusedResult = await spawn.spawnTask(
		{ planId: plan.id, stepId: 'develop' },
		{ goal: '复用树关联', agent: 'agent-dev', delivery: 'git', stage: 'develop', intoWorktree: reused.id },
		{ sessionId: 'web-main', taskId: null, kind: 'main', workspaceId: 'workspace' },
	);
	const reOpts = registryStarts.at(-1)?.options;
	assert.equal(reOpts.worktree, undefined);
	assert.equal(reOpts.worktreeId, reused.id);
	assert.equal(reOpts.worktreeLink?.planId, plan.id);
	assert.equal(reOpts.worktreeLink?.stepId, 'develop');
	assert.equal(reOpts.worktreeLink?.taskId, reusedResult.taskId);
	await spawn.cancelTask(reusedResult.taskId, { sessionId: 'web-main', kind: 'main' });

	// bindWorktreeSession allowRebind 更新复用树归属，但拒绝把别的计划的树改绑到本计划。
	const bound = await worktrees.bindWorktreeSession(
		reused.id,
		's-reused-owner',
		{ planId: plan.id, stepId: 'develop', taskId: reusedResult.taskId },
		{ allowRebind: true },
	);
	assert.equal(bound.planId, plan.id);
	assert.equal(bound.sessionId, 's-reused-owner');
	const otherPlan = await makePlan('另一个计划');
	await assert.rejects(
		() => worktrees.bindWorktreeSession(reused.id, 's-x', { planId: otherPlan.id }, { allowRebind: true }),
		/属于计划/,
	);
	// 跨计划 intoWorktree 直接拒绝，不覆盖原计划归属。
	await rejectionCode(
		() =>
			spawn.spawnTask(
				{ planId: otherPlan.id, stepId: 'develop' },
				{ goal: '跨计划复用', agent: 'agent-dev', delivery: 'git', stage: 'develop', intoWorktree: reused.id },
				{ sessionId: 'web-main', taskId: null, kind: 'main', workspaceId: 'workspace' },
			),
		'E_WORKTREE',
	);
	await worktrees.removeWorktree(wt.id, { force: true });
	await worktrees.removeWorktree(reused.id, { force: true });
});

await ok('② 动态收集：按 planId / 旧记录 task 反查 worktree + task/worktree/cwd 会话，排除别计划与主脑父会话；拒绝循环', async () => {
	const plan = await makePlan('收集计划');
	const other = await makePlan('别的计划');
	const task = await makeTask({ planId: plan.id, sessionId: 's-plan-task', terminal: 'cancelled' });
	const otherTask = await makeTask({ planId: other.id, sessionId: 's-other-task', terminal: 'cancelled' });
	const wt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan.id, stepId: 'develop', taskId: task.id, sessionId: 's-wt-owner' });
	// 旧记录：worktree 没有 planId，靠 task.worktreeId 反查归属。
	const oldWt = await worktrees.createWorktree({ workspaceId: 'workspace' });
	await taskStore.patchTask(task.id, { worktreeId: oldWt.id });
	resetSessions([
		{ id: 'web-main', cwd: repo },
		{ id: 's-plan-task', cwd: repo },
		{ id: 's-wt-owner', cwd: wt.path },
		{ id: 's-residual', cwd: join(wt.path, 'sub') },
		{ id: 's-old-residual', cwd: oldWt.path },
		{ id: 's-other-task', cwd: wt.path }, // 别计划会话即使 cwd 在树里也不能归档
	]);
	const resources = await planResources.collectPlanResources(plan.id, { actorSessionId: 'web-main' });
	assert.deepEqual(resources.plans.map((p) => p.id), [plan.id]);
	assert.equal(resources.tasks.some((item) => item.id === task.id), true);
	assert.equal(resources.tasks.some((item) => item.id === otherTask.id), false, '不串计划任务');
	assert.ok(resources.worktrees.some((item) => item.id === wt.id && item.source === 'planId'));
	assert.ok(resources.worktrees.some((item) => item.id === oldWt.id && item.source === 'task'), '旧记录 task.worktreeId 反查');
	const sessionIds = resources.sessions.map((item) => item.id);
	for (const id of ['s-plan-task', 's-wt-owner', 's-residual', 's-old-residual']) {
		assert.ok(sessionIds.includes(id), `应收录 ${id}：${JSON.stringify(sessionIds)}`);
	}
	assert.equal(sessionIds.includes('web-main'), false, '主脑会话不收录');
	assert.equal(sessionIds.includes('s-other-task'), false, '别计划班次会话不收录');
	assert.ok(resources.protectedSessions.includes('web-main'));
	assert.ok(resources.protectedSessions.includes('s-other-task') === false);

	// 循环：pA.ownerTaskId=taskB（属于 pB），pB.ownerTaskId=taskA（属于 pA）。
	const pA = await makePlan('环 A');
	const pB = await makePlan('环 B');
	const tA = await makeTask({ planId: pA.id, terminal: 'cancelled' });
	const tB = await makeTask({ planId: pB.id, terminal: 'cancelled' });
	await planStore.updatePlan(pA.id, { ownerTaskId: tB.id });
	await planStore.updatePlan(pB.id, { ownerTaskId: tA.id });
	await rejectionCode(() => planResources.collectPlanResources(pA.id), 'E_PLAN_RESOURCE_CYCLE');

	await worktrees.removeWorktree(wt.id, { force: true });
	await worktrees.removeWorktree(oldWt.id, { force: true });
});

/* ------------------------------------------------------------------ ③ done 正常清理 */

await ok('③ done 正常清理：干净已合并树删目录/注册表 removed/本地 pi 分支删除 + 全部相关会话归档 + 明文摘要', async () => {
	const plan = await makePlan('正常清理');
	const other = await makePlan('别计划');
	const task1 = await makeTask({ planId: plan.id, sessionId: 's-failed-1', terminal: 'failed' });
	const task2 = await makeTask({ planId: plan.id, sessionId: 's-cancelled-2', terminal: 'cancelled' });
	const otherTask = await makeTask({ planId: other.id, sessionId: 's-foreign', terminal: 'cancelled' });
	const wt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan.id, stepId: 'develop', taskId: task1.id, sessionId: 's-failed-1' });
	commitIn(wt.path, 'feature.txt', 'ok\n', '正常开发提交');
	const merged = await worktrees.mergeWorktree(wt.id);
	assert.equal(merged.status, 'merged');
	const wtPath = wt.path;
	const branch = wt.branch;
	await finishPlanSteps(plan.id);
	resetSessions([
		{ id: 'web-main', cwd: repo },
		{ id: 's-failed-1', cwd: wtPath },
		{ id: 's-cancelled-2', cwd: repo },
		{ id: 's-history', cwd: wtPath },
		{ id: 's-foreign', cwd: wtPath },
	]);
	const text = (await planTool().execute('close-normal', { op: 'close', plan: plan.id, outcome: 'done', reason: '全部完成' })).content[0].text;
	assert.match(text, /已关闭计划/);
	assert.match(text, /清理摘要/);
	assert.match(text, /归档会话 3 个/);
	assert.match(text, /删除 worktree 1 个/);
	assert.match(text, /保留 worktree 0 个/);
	assert.match(text, /备份路径：无/);
	const view = await planStore.getPlan(plan.id);
	assert.equal(view.closed.outcome, 'done');
	assert.equal(view.cleanup?.cleaned, true);
	assert.equal(existsSync(wtPath), false, '目录删除');
	assert.equal(worktrees.getWorktree(wt.id).state, 'removed', '注册表标 removed');
	assert.equal(branchExists(branch), false, '本地 pi 分支删除');
	assert.equal(archived.has('s-failed-1'), true, 'failed 任务会话归档');
	assert.equal(archived.has('s-cancelled-2'), true, 'cancelled 任务会话归档');
	assert.equal(archived.has('s-history'), true, 'worktree cwd 下历史会话归档');
	assert.equal(archived.has('web-main'), false, '主脑会话不归档');
	assert.equal(archived.has('s-foreign'), false, '别计划会话不归档');
	const rawPlan = JSON.parse(readFileSync(join(plansDir, plan.id, 'plan.json'), 'utf8'));
	assert.deepEqual(Object.keys(rawPlan.closed).sort(), ['at', 'by', 'outcome', 'reason'], 'plan.json closed 仍最小 schema');
	assert.equal(existsSync(join(plansDir, plan.id, 'cleanup.json')), true, '审计侧车可读');
});

/* ------------------------------------------------------------------ ④ 异常 worktree */

await ok('④ 未合并独有提交 + 脏/未跟踪：默认 E_PLAN_RESIDUE 保留现场；backup 先校验备份再删并可回读', async () => {
	const plan = await makePlan('异常备份');
	const task = await makeTask({ planId: plan.id, sessionId: 's-abnormal', terminal: 'cancelled' });
	const wt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan.id, stepId: 'develop', taskId: task.id, sessionId: 's-abnormal' });
	commitIn(wt.path, 'unique.txt', 'unique commit\n', '独有提交');
	// tracked 改动（二进制）+ 未跟踪文件 + 被忽略的 node_modules/ignored.log（不该进备份）
	writeFileSync(join(wt.path, 'blob.bin'), Buffer.from([0, 1, 2, 255, 10, 13]));
	git(wt.path, ['add', 'blob.bin']);
	writeFileSync(join(wt.path, 'README.md'), '# base\nedited\n');
	writeFileSync(join(wt.path, 'untracked.txt'), 'keep me\n');
	writeFileSync(join(wt.path, 'ignored.log'), 'ignored\n');
	mkdirSync(join(wt.path, 'node_modules', 'pkg'), { recursive: true });
	writeFileSync(join(wt.path, 'node_modules', 'pkg', 'index.js'), 'ignored dependency\n');
	await finishPlanSteps(plan.id);
	resetSessions([
		{ id: 'web-main', cwd: repo },
		{ id: 's-abnormal', cwd: wt.path },
	]);
	const error = await rejectionCode(
		() => planStore.closePlan(plan.id, { outcome: 'done', reason: '想关', actorSessionId: 'web-main' }),
		'E_PLAN_RESIDUE',
	);
	for (const piece of [plan.id, wt.id, wt.path, wt.branch, task.id, '未合并', '不干净']) {
		assert.ok(error.message.includes(piece), `错误里要列出 ${piece}：${error.message}`);
	}
	assert.equal((await planStore.getPlan(plan.id)).closed, null, '默认拒绝不写 closed');
	assert.equal(existsSync(wt.path), true, '异常树不删');
	assert.equal(existsSync(join(wt.path, 'untracked.txt')), true, '未跟踪文件还在');
	assert.equal(branchExists(wt.branch), true, '本地分支还在');
	const headBefore = git(wt.path, ['rev-parse', 'HEAD']);

	const closed = await planStore.closePlan(plan.id, { outcome: 'done', reason: '备份后清理', abnormal: 'backup', actorSessionId: 'web-main' });
	assert.equal(closed.closed.outcome, 'done');
	const backupDirs = closed.cleanup.backups;
	assert.equal(backupDirs.length, 1);
	const backupDir = backupDirs[0];
	assert.equal(backupDir.startsWith(join(plansDir, plan.id, 'cleanup-backup')), true, `备份在计划安全目录：${backupDir}`);
	assert.equal(existsSync(backupDir), true);
	assert.equal(existsSync(wt.path), false, '备份校验后删除树');
	assert.equal(branchExists(wt.branch), false, '备份后删除本地分支');
	// manifest / sha256 / bundle / patch / untracked 可回读
	const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8'));
	assert.equal(manifest.worktrees.length, 1);
	const entry = manifest.worktrees[0];
	assert.equal(entry.id, wt.id);
	assert.ok(entry.branches.includes(wt.branch));
	for (const file of entry.files) {
		if (file.type === 'symlink') continue;
		assert.equal(sha256(join(backupDir, file.path)), file.sha256, `manifest sha256 对上：${file.path}`);
	}
	const bundleFile = join(backupDir, wt.id, 'branch.bundle');
	const verify = gitStatus(repo, ['bundle', 'verify', bundleFile]);
	assert.equal(verify.status, 0, verify.stderr || verify.stdout);
	const heads = git(repo, ['bundle', 'list-heads', bundleFile]);
	assert.ok(heads.includes(`refs/heads/${wt.branch}`) && heads.includes(headBefore), `bundle 含分支全部提交：${heads}`);
	const patch = readFileSync(join(backupDir, wt.id, 'tracked.patch'), 'utf8');
	assert.match(patch, /GIT binary patch/, 'staged 二进制改动在 patch 里');
	assert.match(patch, /edited/, 'unstaged tracked 改动在 patch 里');
	assert.equal(readFileSync(join(backupDir, wt.id, 'untracked', 'untracked.txt'), 'utf8'), 'keep me\n');
	assert.equal(existsSync(join(backupDir, wt.id, 'untracked', 'ignored.log')), false, '忽略文件不打包');
	assert.equal(existsSync(join(backupDir, wt.id, 'untracked', 'node_modules')), false, 'node_modules 不打包');
	const view = await planStore.getPlan(plan.id);
	assert.equal(view.cleanup?.backups[0], backupDir);
});

await ok('⑤ discard：明确授权无备份强制清理脏树/未跟踪 + 删分支并关闭', async () => {
	const plan = await makePlan('异常丢弃');
	const task = await makeTask({ planId: plan.id, sessionId: 's-discard', terminal: 'cancelled' });
	const wt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan.id, stepId: 'develop', taskId: task.id, sessionId: 's-discard' });
	writeFileSync(join(wt.path, 'dirty.txt'), '未跟踪丢弃\n');
	writeFileSync(join(wt.path, 'README.md'), '# base\n丢弃改动\n');
	await finishPlanSteps(plan.id);
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-discard', cwd: wt.path }]);
	await rejectionCode(
		() => planStore.closePlan(plan.id, { outcome: 'done', reason: '先默认', actorSessionId: 'web-main' }),
		'E_PLAN_RESIDUE',
	);
	assert.equal(existsSync(join(wt.path, 'dirty.txt')), true, '默认不删');
	const closed = await planStore.closePlan(plan.id, { outcome: 'done', reason: '明确丢弃', abnormal: 'discard', actorSessionId: 'web-main' });
	assert.equal(closed.closed.outcome, 'done');
	assert.equal(existsSync(wt.path), false);
	assert.equal(branchExists(wt.branch), false);
	assert.equal(closed.cleanup.backups.length, 0, 'discard 不产生备份');
	assert.equal(existsSync(join(plansDir, plan.id, 'cleanup-backup')), false);
	assert.equal(archived.has('s-discard'), true);
});

await ok('⑥ 正常树先清、异常树保留并一次列全；目录缺失未合并算异常/可备份；缺失且无分支安全 removed', async () => {
	const plan = await makePlan('混合清理');
	const task = await makeTask({ planId: plan.id, sessionId: 's-mix', terminal: 'cancelled' });
	const normal = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan.id, stepId: 'develop', taskId: task.id });
	commitIn(normal.path, 'normal.txt', 'clean\n', 'clean commit');
	assert.equal((await worktrees.mergeWorktree(normal.id)).status, 'merged');
	const dirty = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan.id, stepId: 'develop', taskId: task.id });
	writeFileSync(join(dirty.path, 'dirty.txt'), 'x\n');
	await finishPlanSteps(plan.id);
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-mix', cwd: normal.path }]);
	const err = await rejectionCode(
		() => planStore.closePlan(plan.id, { outcome: 'done', reason: '混着关', actorSessionId: 'web-main' }),
		'E_PLAN_RESIDUE',
	);
	assert.equal(existsSync(normal.path), false, '正常树先清');
	assert.equal(branchExists(normal.branch), false, '正常树分支已删');
	assert.equal(existsSync(dirty.path), true, '异常树保留');
	assert.equal(err.message.includes(dirty.id), true);
	assert.equal((await planStore.getPlan(plan.id)).closed, null);
	const closed = await planStore.closePlan(plan.id, { outcome: 'done', reason: '备份清理', abnormal: 'backup', actorSessionId: 'web-main' });
	assert.equal(closed.closed.outcome, 'done');
	assert.equal(existsSync(dirty.path), false);
	assert.equal(closed.cleanup.worktrees.removed.includes(dirty.id), true);

	// 目录缺失但分支有未合并提交 → 算异常；backup 可打包分支并删。
	const plan2 = await makePlan('缺失树未合并');
	const task2 = await makeTask({ planId: plan2.id, sessionId: 's-missing', terminal: 'cancelled' });
	const missing = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan2.id, stepId: 'develop', taskId: task2.id });
	commitIn(missing.path, 'missing-unique.txt', 'unique\n', 'missing branch commit');
	const missingHead = git(missing.path, ['rev-parse', 'HEAD']);
	rmSync(missing.path, { recursive: true, force: true });
	await finishPlanSteps(plan2.id);
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-missing', cwd: repo }]);
	const err2 = await rejectionCode(
		() => planStore.closePlan(plan2.id, { outcome: 'done', reason: '关', actorSessionId: 'web-main' }),
		'E_PLAN_RESIDUE',
	);
	assert.match(err2.message, /目录缺失/);
	assert.match(err2.message, /未合并/);
	const closed2 = await planStore.closePlan(plan2.id, { outcome: 'done', reason: '备份', abnormal: 'backup', actorSessionId: 'web-main' });
	assert.equal(closed2.closed.outcome, 'done');
	assert.equal(branchExists(missing.branch), false);
	const heads = git(repo, ['bundle', 'list-heads', join(closed2.cleanup.backups[0], missing.id, 'branch.bundle')]);
	assert.ok(heads.includes(missingHead), '缺失树的未合并分支提交进了 bundle');

	// 目录缺失且分支也没了 → 安全标 removed，正常关闭。
	const plan3 = await makePlan('缺失无分支');
	const task3 = await makeTask({ planId: plan3.id, sessionId: 's-gone', terminal: 'cancelled' });
	const gone = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan3.id, stepId: 'develop', taskId: task3.id });
	rmSync(gone.path, { recursive: true, force: true });
	git(repo, ['worktree', 'prune']);
	git(repo, ['branch', '-D', gone.branch]);
	await finishPlanSteps(plan3.id);
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-gone', cwd: repo }]);
	const closed3 = await planStore.closePlan(plan3.id, { outcome: 'done', reason: '清掉', actorSessionId: 'web-main' });
	assert.equal(closed3.closed.outcome, 'done');
	assert.equal(worktrees.getWorktree(gone.id).state, 'removed');
});

/* ------------------------------------------------------------------ ⑦ 活跃 / busy */

await ok('⑦ 未终态任务 / busy 会话：backup 与 discard 都拒绝且不删、不归档、不写 closed', async () => {
	const plan = await makePlan('活跃任务');
	const task = await makeTask({ planId: plan.id, stepId: 'ghost', sessionId: 's-active', terminal: null });
	const wt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan.id, stepId: 'develop', taskId: task.id, sessionId: 's-active' });
	writeFileSync(join(wt.path, 'dirty.txt'), 'x\n');
	await finishPlanSteps(plan.id);
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-active', cwd: wt.path }]);
	for (const abnormal of ['backup', 'discard', undefined]) {
		const err = await rejectionCode(
			() => planStore.closePlan(plan.id, { outcome: 'done', reason: '想删', abnormal, actorSessionId: 'web-main' }),
			'E_PLAN_RESIDUE',
		);
		assert.match(err.message, new RegExp(task.id));
	}
	assert.equal(existsSync(join(wt.path, 'dirty.txt')), true);
	assert.equal(archived.has('s-active'), false);
	assert.equal((await planStore.getPlan(plan.id)).closed, null);
	assert.equal(existsSync(join(plansDir, plan.id, 'cleanup-backup')), false);

	const plan2 = await makePlan('busy 会话');
	const task2 = await makeTask({ planId: plan2.id, sessionId: 's-busy', terminal: 'cancelled' });
	const wt2 = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan2.id, stepId: 'develop', taskId: task2.id, sessionId: 's-busy' });
	writeFileSync(join(wt2.path, 'dirty.txt'), 'x\n');
	await finishPlanSteps(plan2.id);
	resetSessions([
		{ id: 'web-main', cwd: repo },
		{ id: 's-busy', cwd: wt2.path, busy: true },
	]);
	for (const abnormal of ['backup', 'discard']) {
		const err = await rejectionCode(
			() => planStore.closePlan(plan2.id, { outcome: 'done', reason: '想删', abnormal, actorSessionId: 'web-main' }),
			'E_PLAN_RESIDUE',
		);
		assert.match(err.message, /s-busy/);
		assert.match(err.message, /busy/);
	}
	assert.equal(existsSync(join(wt2.path, 'dirty.txt')), true);
	assert.equal(archived.has('s-busy'), false, 'busy 会话不自动归档');
	assert.equal((await planStore.getPlan(plan2.id)).closed, null);
});

/* ------------------------------------------------------------------ ⑧ 子计划 */

await ok('⑧ 子计划：未关闭拒绝 done；已关闭（blocked）后代资源被父计划递归清理；不误归档主脑/别计划会话', async () => {
	const parent = await makePlan('父计划');
	const ownerTask = await makeTask({ planId: parent.id, sessionId: 's-parent-task', terminal: 'cancelled' });
	await finishPlanSteps(parent.id);
	const child = await planStore.createPlan({
		goal: '子计划',
		delivery: 'git',
		ownerTaskId: ownerTask.id,
		steps: [{ id: 'work', title: '子工作', owner: 'worker' }],
	});
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-parent-task', cwd: repo }]);
	const openErr = await rejectionCode(
		() => planStore.closePlan(parent.id, { outcome: 'done', reason: '父关', actorSessionId: 'web-main' }),
		'E_PLAN_OPEN_CHILDREN',
	);
	assert.ok(openErr.message.includes(child.id), openErr.message);

	// 子计划 blocked 关闭（只记录不清理），留下自己的任务会话与 worktree。
	const childTask = await makeTask({ planId: child.id, stepId: 'work', sessionId: 's-child-task', terminal: 'cancelled' });
	const childWt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: child.id, stepId: 'work', taskId: childTask.id, sessionId: 's-child-task' });
	await planStore.closePlan(child.id, { outcome: 'blocked', reason: '先记录', actorSessionId: 'web-main' });
	assert.equal(existsSync(childWt.path), true, 'blocked 不清理');
	const other = await makePlan('别计划');
	const otherTask = await makeTask({ planId: other.id, sessionId: 's-unrelated', terminal: 'cancelled' });
	const parentWt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: parent.id, stepId: 'develop', taskId: ownerTask.id, sessionId: 's-parent-task' });
	commitIn(parentWt.path, 'p.txt', 'p\n', 'parent commit');
	await worktrees.mergeWorktree(parentWt.id);
	resetSessions([
		{ id: 'web-main', cwd: repo },
		{ id: 's-parent-task', cwd: parentWt.path },
		{ id: 's-child-task', cwd: childWt.path },
		{ id: 's-child-history', cwd: childWt.path },
		{ id: 's-unrelated', cwd: parentWt.path },
	]);
	const closed = await planStore.closePlan(parent.id, { outcome: 'done', reason: '父收口', actorSessionId: 'web-main' });
	assert.equal(closed.closed.outcome, 'done');
	assert.equal(existsSync(parentWt.path), false, '父树清理');
	assert.equal(existsSync(childWt.path), false, '已关闭后代计划的树被父递归清理');
	assert.equal(branchExists(parentWt.branch), false);
	assert.equal(branchExists(childWt.branch), false);
	assert.equal(archived.has('s-parent-task'), true);
	assert.equal(archived.has('s-child-task'), true);
	assert.equal(archived.has('s-child-history'), true);
	assert.equal(archived.has('web-main'), false, '主脑不归档');
	assert.equal(archived.has('s-unrelated'), false, '别计划会话不归档');
	assert.ok(otherTask);
});

/* ------------------------------------------------------------------ ⑨ 失败不写 closed + 重试幂等 */

await ok('⑨ 归档失败不写 closed（正常树已清）；重试跳过已 removed 资源继续归档并成功关闭', async () => {
	const plan = await makePlan('失败重试');
	const task = await makeTask({ planId: plan.id, sessionId: 's-fail-archive', terminal: 'cancelled' });
	const wt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan.id, stepId: 'develop', taskId: task.id, sessionId: 's-fail-archive' });
	commitIn(wt.path, 'f.txt', 'f\n', 'commit');
	await worktrees.mergeWorktree(wt.id);
	await finishPlanSteps(plan.id);
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-fail-archive', cwd: wt.path }]);
	archiveShouldFail = true;
	const err = await rejectionCode(
		() => planStore.closePlan(plan.id, { outcome: 'done', reason: '第一次', actorSessionId: 'web-main' }),
		'E_PLAN_RESIDUE',
	);
	assert.match(err.message, /s-fail-archive/);
	assert.equal((await planStore.getPlan(plan.id)).closed, null, '失败不写 closed');
	assert.equal(existsSync(wt.path), false, '正常树已先清（部分成功保留）');
	assert.equal(worktrees.getWorktree(wt.id).state, 'removed');
	assert.equal(archived.has('s-fail-archive'), false);
	archiveShouldFail = false;
	const closed = await planStore.closePlan(plan.id, { outcome: 'done', reason: '重试', actorSessionId: 'web-main' });
	assert.equal(closed.closed.outcome, 'done');
	assert.equal(archived.has('s-fail-archive'), true);
	assert.equal(closed.cleanup.worktrees.removed.length, 0, '重试跳过已 removed 的树');
	assert.equal(closed.cleanup.sessions.archived.includes('s-fail-archive'), true);
});

/* ------------------------------------------------------------------ ⑩ blocked 只记录但说明未清理资源 */

await ok('⑩ cancelled 先级联取消再清理资源；分支不匹配默认判异常并保留现场；工具 schema 声明 abnormal', async () => {
	const plan = await makePlan('取消清理');
	const running = await makeTask({ planId: plan.id, sessionId: 's-cancel-running', terminal: null });
	const wt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan.id, stepId: 'develop', taskId: running.id, sessionId: 's-cancel-running' });
	commitIn(wt.path, 'cancel.txt', 'canceled\n', 'commit');
	await worktrees.mergeWorktree(wt.id);
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-cancel-running', cwd: wt.path }]);
	const closed = await planStore.closePlan(plan.id, { outcome: 'cancelled', reason: '整体取消', actorSessionId: 'web-main' });
	assert.equal(closed.closed.outcome, 'cancelled');
	assert.equal((await taskStore.getTask(running.id)).status, 'cancelled');
	assert.equal(existsSync(wt.path), false, '取消后同样清理正常树');
	assert.equal(branchExists(wt.branch), false);
	assert.equal(archived.has('s-cancel-running'), true, '取消任务的会话也归档');
	assert.equal(closed.cleanup?.cleaned, true);

	// 分支不匹配：记录分支与实际 HEAD 不一致 → 异常；默认拒绝并保留树。
	const plan2 = await makePlan('分支不匹配');
	const task2 = await makeTask({ planId: plan2.id, stepId: 'develop', sessionId: 's-mismatch', terminal: 'cancelled' });
	const mismatch = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan2.id, stepId: 'develop', taskId: task2.id });
	git(mismatch.path, ['checkout', '-q', '-b', `pi/workspace/other-${Date.now().toString(36)}`]);
	await finishPlanSteps(plan2.id);
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-mismatch', cwd: repo }]);
	const err = await rejectionCode(
		() => planStore.closePlan(plan2.id, { outcome: 'done', reason: '想关', actorSessionId: 'web-main' }),
		'E_PLAN_RESIDUE',
	);
	assert.match(err.message, /分支不匹配/);
	assert.equal(existsSync(mismatch.path), true);
	assert.equal((await planStore.getPlan(plan2.id)).closed, null);
	// 清理现场：discard 强删，避免影响后续用例。
	await planStore.closePlan(plan2.id, { outcome: 'done', reason: '丢弃', abnormal: 'discard', actorSessionId: 'web-main' });

	const schema = planTool().parameters.properties.abnormal;
	assert.ok(schema, 'hub_plan schema 必须声明 abnormal');
	const literals = (schema.anyOf ?? []).map((item) => item.const).sort();
	assert.deepEqual(literals, ['backup', 'discard']);
	assert.equal(planTool().parameters.properties.abnormal.optional === true || !(planTool().parameters.required ?? []).includes('abnormal'), true);
});

await ok('⑪ blocked 维持只记录语义，返回说明未清理资源且不删树/不归档', async () => {
	const plan = await makePlan('阻塞只记录');
	const task = await makeTask({ planId: plan.id, sessionId: 's-blocked', terminal: 'cancelled' });
	const wt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan.id, stepId: 'develop', taskId: task.id, sessionId: 's-blocked' });
	writeFileSync(join(wt.path, 'dirty.txt'), 'x\n');
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-blocked', cwd: wt.path }]);
	const view = await planStore.closePlan(plan.id, { outcome: 'blocked', reason: '等外部条件', actorSessionId: 'web-main' });
	assert.equal(view.closed.outcome, 'blocked');
	assert.equal(view.cleanup?.cleaned, false);
	assert.equal(view.cleanup?.worktrees.kept.includes(wt.id), true);
	assert.equal(existsSync(join(wt.path, 'dirty.txt')), true);
	assert.equal(archived.has('s-blocked'), false);
	const text = (await planTool().execute('read-blocked', { op: 'read', plan: plan.id })).content[0].text;
	assert.match(text, /未清理资源/);
});


/* ------------------------------------------------------------------ ⑫ 复审返修：竞态 / detached / bind 污染 / 跨计划共享 / 级联失败 / 审计写失败 */

await ok('⑫ close 清理期间步骤操作被拒（E_PLAN_CLOSING）且最终关闭时步骤仍终结（并发竞态反例）', async () => {
	const plan = await makePlan('关闭竞态');
	const task = await makeTask({ planId: plan.id, sessionId: 's-race', terminal: 'cancelled' });
	const wt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan.id, stepId: 'develop', taskId: task.id, sessionId: 's-race' });
	await finishPlanSteps(plan.id);
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-race', cwd: wt.path }]);
	let releaseArchive;
	let signalEntered;
	const release = new Promise((resolveRelease) => {
		releaseArchive = resolveRelease;
	});
	const entered = new Promise((resolveEntered) => {
		signalEntered = resolveEntered;
	});
	archiveHook = async (sessionId) => {
		if (sessionId !== 's-race') return;
		signalEntered();
		await release;
	};
	const closing = planStore.closePlan(plan.id, { outcome: 'done', reason: '正常关闭', actorSessionId: 'web-main' });
	await entered;
	await rejectionCode(() => planStore.reopenStep(plan.id, 'develop'), 'E_PLAN_CLOSING');
	await rejectionCode(() => planStore.doneStep(plan.id, 'develop'), 'E_PLAN_CLOSING');
	await rejectionCode(() => planStore.updatePlan(plan.id, { goal: '清理中偷改' }), 'E_PLAN_CLOSING');
	await rejectionCode(() => planStore.cancelStep(plan.id, 'setup'), 'E_PLAN_CLOSING');
	releaseArchive();
	const closed = await closing;
	assert.equal(closed.closed.outcome, 'done');
	assert.ok(closed.steps.find((step) => step.id === 'develop').doneAt > 0, '关闭后步骤仍是 done（不得 reopened 且 closed）');
	assert.equal(closed.steps.some((step) => step.doneAt === null && step.cancelledAt !== null), true, '只有 cleanup 是 cancelled');
	assert.equal(closed.steps.find((step) => step.id === 'setup').doneAt !== null, true);
});

await ok('⑬ detached HEAD 异常树 backup：HEAD 提交用临时 ref 打入 bundle、可还原，临时 ref 清理干净', async () => {
	const plan = await makePlan('detached 备份');
	const task = await makeTask({ planId: plan.id, sessionId: 's-detached', terminal: 'cancelled' });
	const wt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan.id, stepId: 'develop', taskId: task.id, sessionId: 's-detached' });
	// 分支停在 base；在 detached HEAD 上提交一个分支看不到的独有提交。
	git(wt.path, ['checkout', '-q', '--detach', 'HEAD']);
	commitIn(wt.path, 'detached-only.txt', 'detached unique\n', 'detached unique commit');
	const detachedHead = git(wt.path, ['rev-parse', 'HEAD']);
	assert.notEqual(detachedHead, git(repo, ['rev-parse', wt.branch]), '独有提交不在原分支上');
	await finishPlanSteps(plan.id);
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-detached', cwd: wt.path }]);
	const err = await rejectionCode(
		() => planStore.closePlan(plan.id, { outcome: 'done', reason: '想关', actorSessionId: 'web-main' }),
		'E_PLAN_RESIDUE',
	);
	assert.match(err.message, /detached HEAD/);
	assert.equal(existsSync(wt.path), true);
	const closed = await planStore.closePlan(plan.id, { outcome: 'done', reason: '备份', abnormal: 'backup', actorSessionId: 'web-main' });
	assert.equal(closed.closed.outcome, 'done');
	const backupDir = closed.cleanup.backups[0];
	const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8'));
	const entry = manifest.worktrees[0];
	assert.equal(entry.head, detachedHead, 'manifest 记录 detached HEAD');
	assert.ok(entry.headRef && entry.headRef.startsWith('refs/turn-pi/cleanup-backup/'), `manifest 记录临时 ref：${entry.headRef}`);
	const bundleFile = join(backupDir, wt.id, 'branch.bundle');
	const heads = git(repo, ['bundle', 'list-heads', bundleFile]);
	assert.ok(heads.includes(`${detachedHead} ${entry.headRef}`), `bundle 含 detached HEAD 临时 ref：${heads}`);
	assert.equal(gitStatus(repo, ['show-ref', '--verify', '--quiet', entry.headRef]).status !== 0, true, '临时 ref 不残留');
	// 从 bundle 真还原该 commit 到全新裸仓库。
	const bare = join(sandbox, `bare-detached-${Date.now().toString(36)}`);
	mkdirSync(bare, { recursive: true });
	git(bare, ['init', '-q', '--bare']);
	git(bare, ['fetch', '-q', bundleFile, `${entry.headRef}:refs/restore/head`]);
	assert.equal(gitStatus(bare, ['cat-file', '-e', `${detachedHead}^{commit}`]).status, 0, '可从 bundle 还原 detached HEAD commit');
	assert.equal(existsSync(wt.path), false);
	assert.equal(branchExists(wt.branch), false);
});

await ok('⑭ bindWorktreeSession 任何失败都不污染内存/磁盘/collect：跨计划拒绝 + save() 失败', async () => {
	const planA = await makePlan('绑定 A');
	const planB = await makePlan('绑定 B');
	const taskA = await makeTask({ planId: planA.id, sessionId: 's-bind-owner', terminal: 'cancelled' });
	const wt = await worktrees.createWorktree({
		workspaceId: 'workspace',
		planId: planA.id,
		stepId: 'develop',
		taskId: taskA.id,
		sessionId: 's-bind-owner',
	});
	const worktreesFile = process.env.PI_WORKTREES_FILE;
	const readRecord = () =>
		JSON.parse(readFileSync(worktreesFile, 'utf8')).worktrees.find((item) => item.id === wt.id);
	const before = readRecord();
	assert.equal(before.sessionId, 's-bind-owner');
	// 跨计划拒绝：使用独有会话名（不被任何任务引用），真正验证不会因 worktree.sessionId 污染而被 collect 收走。
	const crossForeign = `s-bind-foreign-cross-${Date.now().toString(36)}`;
	let failed = null;
	try {
		await worktrees.bindWorktreeSession(wt.id, crossForeign, { planId: planB.id, taskId: taskA.id }, { allowRebind: true });
	} catch (error) {
		failed = error;
	}
	assert.ok(failed, '跨计划改绑必须拒绝');
	assert.match(failed.message, /属于计划/);
	assert.equal(worktrees.getWorktree(wt.id).sessionId, 's-bind-owner', '内存 sessionId 不变');
	assert.equal(worktrees.getWorktree(wt.id).planId, planA.id);
	assert.equal(readRecord().sessionId, 's-bind-owner', '磁盘 sessionId 不变');

	// save() 失败（worktrees.json 换成目录）：内存/磁盘/后续 touch/collect 都不变。
	const saveForeign = `s-bind-foreign-save-${Date.now().toString(36)}`;
	const originalDisk = readFileSync(worktreesFile, 'utf8');
	rmSync(worktreesFile, { force: true });
	mkdirSync(worktreesFile, { recursive: true });
	try {
		let saveErr = null;
		try {
			await worktrees.bindWorktreeSession(
				wt.id,
				saveForeign,
				{ planId: planA.id, stepId: 'develop', taskId: taskA.id },
				{ allowRebind: true },
			);
		} catch (error) {
			saveErr = error;
		}
		assert.ok(saveErr, 'save 失败必须抛错');
		const inMem = worktrees.getWorktree(wt.id);
		assert.equal(inMem.sessionId, 's-bind-owner', 'save 失败后内存 sessionId 未污染');
		assert.equal(inMem.planId, planA.id);
		assert.equal(inMem.stepId, 'develop');
		assert.equal(inMem.taskId, taskA.id);
		await worktrees.touchWorktree(wt.id);
		assert.equal(worktrees.getWorktree(wt.id).sessionId, 's-bind-owner', 'touch 后内存 sessionId 仍未污染');
		resetSessions([
			{ id: 'web-main', cwd: repo },
			{ id: 's-bind-owner', cwd: wt.path },
			{ id: crossForeign, cwd: repo },
			{ id: saveForeign, cwd: repo },
		]);
		const resources = await planResources.collectPlanResources(planA.id, { actorSessionId: 'web-main' });
		const ids = resources.sessions.map((session) => session.id);
		assert.equal(ids.includes('s-bind-owner'), true);
		assert.equal(ids.includes(crossForeign), false, '跨计划拒绝后不收集外来会话');
		assert.equal(ids.includes(saveForeign), false, 'save 失败后内存不污染，不收集外来会话');
	} finally {
		rmSync(worktreesFile, { recursive: true, force: true });
		writeFileSync(worktreesFile, originalDisk);
	}
	const afterRestore = readRecord();
	assert.equal(afterRestore.sessionId, 's-bind-owner', '恢复磁盘后记录仍是原会话');
	assert.equal(afterRestore.planId, planA.id);
	await worktrees.removeWorktree(wt.id, { force: true });
});

await ok('⑮ 旧数据跨计划共享 worktree：别的计划 active 任务/活跃会话仍在用时不删，任何 abnormal 模式都报冲突并保留', async () => {
	const planA = await makePlan('共享旧计划 A');
	const planB = await makePlan('共享旧计划 B');
	const taskA = await makeTask({ planId: planA.id, sessionId: 's-share-a', terminal: 'cancelled' });
	const taskB = await makeTask({ planId: planB.id, stepId: 'develop', sessionId: 's-share-b', terminal: null });
	const wt = await worktrees.createWorktree({
		workspaceId: 'workspace',
		planId: planA.id,
		stepId: 'develop',
		taskId: taskA.id,
		sessionId: 's-share-a',
	});
	// 旧数据形态：plan B 的任务也引用同一棵树（跨计划 intoWorktree 历史遗留）。
	await taskStore.patchTask(taskB.id, { worktreeId: wt.id });
	commitIn(wt.path, 'shared.txt', 'shared\n', 'shared commit');
	await worktrees.mergeWorktree(wt.id);
	await finishPlanSteps(planA.id);
	resetSessions([
		{ id: 'web-main', cwd: repo },
		{ id: 's-share-a', cwd: wt.path },
		{ id: 's-share-b', cwd: wt.path },
	]);
	for (const abnormal of [undefined, 'backup', 'discard']) {
		const err = await rejectionCode(
			() => planStore.closePlan(planA.id, { outcome: 'done', reason: '想关 A', abnormal, actorSessionId: 'web-main' }),
			'E_PLAN_RESIDUE',
		);
		assert.ok(err.message.includes(wt.id), err.message);
		assert.ok(err.message.includes(taskB.id), `错误要列出其他计划任务 ${taskB.id}：${err.message}`);
		assert.match(err.message, /其他计划|未终态/);
		assert.equal(existsSync(wt.path), true, `abnormal=${abnormal ?? '默认'} 不得删共享树`);
		assert.equal(branchExists(wt.branch), true, '共享分支不得删');
		assert.equal((await planStore.getPlan(planA.id)).closed, null);
	}
	assert.equal((await taskStore.getTask(taskB.id)).status, 'running');
	// 活跃会话守卫：只剩其他计划终态任务但树内存在 busy 会话，也不能删。
	await taskStore.transition(taskB.id, 'cancelled', { error: null });
	resetSessions([
		{ id: 'web-main', cwd: repo },
		{ id: 's-share-a', cwd: wt.path },
		{ id: 's-share-busy', cwd: wt.path, busy: true },
	]);
	const busyErr = await rejectionCode(
		() => planStore.closePlan(planA.id, { outcome: 'done', reason: '再关 A', abnormal: 'discard', actorSessionId: 'web-main' }),
		'E_PLAN_RESIDUE',
	);
	assert.match(busyErr.message, /活跃\/busy 会话|s-share-busy/);
	assert.equal(existsSync(wt.path), true);
	// 清理现场，避免影响后续计数。
	await worktrees.removeWorktree(wt.id, { force: true });
});

await ok('⑯ cancelled close 级联失败（被禁用）不清理不写 closed；恢复后重试正常关闭并清理', async () => {
	const parent = await makePlan('级联失败父');
	const task = await makeTask({ planId: parent.id, stepId: 'develop', sessionId: 's-cascade', terminal: null });
	const child = await planStore.createPlan({
		goal: '级联失败子',
		delivery: 'git',
		ownerTaskId: task.id,
		steps: [{ id: 'work', title: '子活', owner: 'worker' }],
	});
	const wt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: parent.id, stepId: 'develop', taskId: task.id, sessionId: 's-cascade' });
	commitIn(wt.path, 'cascade.txt', 'cascade\n', 'cascade commit');
	await worktrees.mergeWorktree(wt.id);
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-cascade', cwd: wt.path }]);
	process.env.PI_HUB_CANCEL_CASCADE = '0';
	try {
		const err = await rejectionCode(
			() => planStore.closePlan(parent.id, { outcome: 'cancelled', reason: '取消', actorSessionId: 'web-main' }),
			'E_PLAN_RESIDUE',
		);
		assert.ok(err.message.includes(child.id), err.message);
		assert.ok(err.message.includes(task.id), err.message);
		assert.match(err.message, /未关闭后代计划|未终态任务/);
		assert.equal((await planStore.getPlan(parent.id)).closed, null, '级联未完成不得写 closed');
		assert.equal((await planStore.getPlan(child.id)).closed, null, '子计划也不能被静默留下后关父');
		assert.equal((await taskStore.getTask(task.id)).status, 'running', '级联禁用时任务仍 running');
		assert.equal(existsSync(wt.path), true, '前置校验失败不得清理危险资源');
		assert.equal(branchExists(wt.branch), true);
		assert.equal(archived.has('s-cascade'), false);
	} finally {
		delete process.env.PI_HUB_CANCEL_CASCADE;
	}
	const closed = await planStore.closePlan(parent.id, { outcome: 'cancelled', reason: '取消重试', actorSessionId: 'web-main' });
	assert.equal(closed.closed.outcome, 'cancelled');
	assert.equal((await planStore.getPlan(child.id)).closed.outcome, 'cancelled');
	assert.equal((await taskStore.getTask(task.id)).status, 'cancelled');
	assert.equal(existsSync(wt.path), false);
	assert.equal(branchExists(wt.branch), false);
	assert.equal(archived.has('s-cascade'), true);
});

await ok('⑰ cleanup.json 审计落盘失败阻止写 closed（done）；修复路径后重试幂等关闭', async () => {
	const plan = await makePlan('审计写失败');
	const task = await makeTask({ planId: plan.id, sessionId: 's-audit', terminal: 'cancelled' });
	const wt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan.id, stepId: 'develop', taskId: task.id, sessionId: 's-audit' });
	commitIn(wt.path, 'audit.txt', 'audit\n', 'audit commit');
	await worktrees.mergeWorktree(wt.id);
	await finishPlanSteps(plan.id);
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-audit', cwd: wt.path }]);
	const auditPath = join(plansDir, plan.id, 'cleanup.json');
	mkdirSync(auditPath, { recursive: true });
	const err = await rejectionCode(
		() => planStore.closePlan(plan.id, { outcome: 'done', reason: '想关闭', actorSessionId: 'web-main' }),
		'E_PLAN_RESIDUE',
	);
	assert.match(err.message, /审计|cleanup\.json/);
	assert.equal((await planStore.getPlan(plan.id)).closed, null, '审计写失败不得写 closed');
	assert.equal(existsSync(auditPath), true, 'cleanup.json 目录仍在（模拟写失败现场）');
	assert.equal((await planStore.getPlan(plan.id)).cleanup, undefined, '审计读不出来（仍是坏目录）');
	rmSync(auditPath, { recursive: true, force: true });
	const closed = await planStore.closePlan(plan.id, { outcome: 'done', reason: '重试关闭', actorSessionId: 'web-main' });
	assert.equal(closed.closed.outcome, 'done');
	assert.equal(existsSync(auditPath), true);
	const audit = JSON.parse(readFileSync(auditPath, 'utf8'));
	assert.equal(audit.closed, true);
	assert.equal(audit.cleaned, true);
	assert.equal(archived.has('s-audit'), true);

	// blocked 的审计写失败同样阻止写 closed。
	const plan2 = await makePlan('blocked 审计写失败');
	const audit2 = join(plansDir, plan2.id, 'cleanup.json');
	mkdirSync(audit2, { recursive: true });
	await assert.rejects(
		() => planStore.closePlan(plan2.id, { outcome: 'blocked', reason: '等外部', actorSessionId: 'web-main' }),
		/cleanup\.json|EISDIR|directory|目录/i,
	);
	assert.equal((await planStore.getPlan(plan2.id)).closed, null);
});

await ok('⑱ 最终锁内复核失败（并发出现开放子计划）：不写 closed 且 cleanup.json 不谎报 closed:true', async () => {
	const parent = await makePlan('最终复核失败');
	const ownerTask = await makeTask({ planId: parent.id, sessionId: 's-final-recheck', terminal: 'cancelled' });
	const wt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: parent.id, stepId: 'develop', taskId: ownerTask.id, sessionId: 's-final-recheck' });
	commitIn(wt.path, 'recheck.txt', 'recheck\n', 'recheck commit');
	await worktrees.mergeWorktree(wt.id);
	await finishPlanSteps(parent.id);
	// 先建一个无关草稿计划（不是 parent 的子计划），清理期间把它改成 parent 的开放子计划。
	const draft = await planStore.createPlan({
		goal: '并发子计划草稿',
		delivery: 'git',
		ownerTaskId: null,
		steps: [{ id: 'work', title: '子活', owner: 'worker' }],
	});
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-final-recheck', cwd: wt.path }]);
	let injected = false;
	archiveHook = async (sessionId) => {
		if (sessionId !== 's-final-recheck' || injected) return;
		injected = true;
		const file = join(plansDir, draft.id, 'plan.json');
		const raw = JSON.parse(readFileSync(file, 'utf8'));
		raw.ownerTaskId = ownerTask.id;
		writeFileSync(file, JSON.stringify(raw, null, 2) + '\n');
		await planStore.reloadPlans();
	};
	const err = await rejectionCode(
		() => planStore.closePlan(parent.id, { outcome: 'done', reason: '关闭', actorSessionId: 'web-main' }),
		'E_PLAN_OPEN_CHILDREN',
	);
	assert.ok(err.message.includes(draft.id), err.message);
	assert.equal((await planStore.getPlan(parent.id)).closed, null, '最终复核失败不得写 closed');
	assert.equal((await planStore.getPlan(draft.id)).closed, null);
	const auditPath = join(plansDir, parent.id, 'cleanup.json');
	assert.equal(existsSync(auditPath), true, '清理摘要已写（可审计）');
	const audit = JSON.parse(readFileSync(auditPath, 'utf8'));
	assert.notEqual(audit.closed, true, '最终复核失败不得在 cleanup.json 谎报 closed:true');
	assert.equal(audit.closed === true, false);
});

await ok('⑲ closing 锁覆盖 rawClosePlanCancelled 与 createPlan 子计划；释放后原 close 正常关闭', async () => {
	const plan = await makePlan('关闭锁覆盖');
	const ownerTask = await makeTask({ planId: plan.id, sessionId: 's-close-lock', terminal: 'cancelled' });
	const wt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan.id, stepId: 'develop', taskId: ownerTask.id, sessionId: 's-close-lock' });
	commitIn(wt.path, 'lock.txt', 'lock\n', 'lock commit');
	await worktrees.mergeWorktree(wt.id);
	await finishPlanSteps(plan.id);
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-close-lock', cwd: wt.path }]);
	let releaseArchive;
	let signalEntered;
	const release = new Promise((resolveRelease) => {
		releaseArchive = resolveRelease;
	});
	const entered = new Promise((resolveEntered) => {
		signalEntered = resolveEntered;
	});
	archiveHook = async (sessionId) => {
		if (sessionId !== 's-close-lock') return;
		signalEntered();
		await release;
	};
	const closing = planStore.closePlan(plan.id, { outcome: 'done', reason: '正常关闭', actorSessionId: 'web-main' });
	await entered;
	assert.equal(await planStore.rawClosePlanCancelled(plan.id, '并发级联取消'), false, 'closing 中 rawClose 不得改计划');
	assert.equal((await planStore.getPlan(plan.id)).closed, null);
	const plansBefore = (await planStore.listPlans({ limit: 1000 })).length;
	const createErr = await rejectionCode(
		() =>
			planStore.createPlan({
				goal: '并发子计划',
				delivery: 'git',
				ownerTaskId: ownerTask.id,
				steps: [{ id: 'work', title: '子活', owner: 'worker' }],
			}),
		'E_PLAN_CLOSING',
	);
	assert.match(createErr.message, /正在关闭/);
	assert.equal((await planStore.listPlans({ limit: 1000 })).length, plansBefore, 'closing 中不能插入子计划');
	releaseArchive();
	const closed = await closing;
	assert.equal(closed.closed.outcome, 'done');
	assert.equal(archived.has('s-close-lock'), true);
	const audit = JSON.parse(readFileSync(join(plansDir, plan.id, 'cleanup.json'), 'utf8'));
	assert.equal(audit.closed, true);
});

await ok('⑳ 最终审计 closed:true 后 plan.json 写失败：回滚审计不留假关闭；修复后重试成功', async () => {
	const plan = await makePlan('写盘失败回滚');
	const task = await makeTask({ planId: plan.id, sessionId: 's-planwrite-fail', terminal: 'cancelled' });
	const wt = await worktrees.createWorktree({ workspaceId: 'workspace', planId: plan.id, stepId: 'develop', taskId: task.id, sessionId: 's-planwrite-fail' });
	commitIn(wt.path, 'rollback.txt', 'rollback\n', 'rollback commit');
	await worktrees.mergeWorktree(wt.id);
	await finishPlanSteps(plan.id);
	resetSessions([{ id: 'web-main', cwd: repo }, { id: 's-planwrite-fail', cwd: wt.path }]);
	const planJson = join(plansDir, plan.id, 'plan.json');
	const planBackup = join(plansDir, plan.id, 'plan.json.test-backup');
	let sabotaged = false;
	archiveHook = async (sessionId) => {
		if (sessionId !== 's-planwrite-fail' || sabotaged) return;
		sabotaged = true;
		renameSync(planJson, planBackup);
		mkdirSync(planJson, { recursive: true });
	};
	let writeErr = null;
	try {
		await planStore.closePlan(plan.id, { outcome: 'done', reason: '关闭', actorSessionId: 'web-main' });
	} catch (error) {
		writeErr = error;
	}
	assert.ok(writeErr, 'plan.json 写失败必须抛错');
	assert.equal((await planStore.getPlan(plan.id)).closed, null, 'plan 未写 closed');
	const audit = JSON.parse(readFileSync(join(plansDir, plan.id, 'cleanup.json'), 'utf8'));
	assert.notEqual(audit.closed, true, 'plan.json 写失败后必须回滚审计 closed 标记');
	assert.equal(audit.closed, false);
	rmSync(planJson, { recursive: true, force: true });
	renameSync(planBackup, planJson);
	const closed = await planStore.closePlan(plan.id, { outcome: 'done', reason: '重试关闭', actorSessionId: 'web-main' });
	assert.equal(closed.closed.outcome, 'done');
	const audit2 = JSON.parse(readFileSync(join(plansDir, plan.id, 'cleanup.json'), 'utf8'));
	assert.equal(audit2.closed, true);
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-plan-resources',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
