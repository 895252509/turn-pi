#!/usr/bin/env node
/**
 * 回归检查：合入时机（反向用例）——develop 不合入、merge 步才合入。
 *
 *   node scripts/check-e2e-merge-timing.mjs
 *
 * 为什么需要它：`server/hub/closing.ts:511` 对 `delivery==='git' && stage==='develop'` 的任务
 * 把 merge 步从默认收尾里过滤掉（合并是独立步骤）。`check-e2e` 要真模型、240s 起，日常门禁跑不动；
 * 这条用真 git 仓库 + 真收尾流水线（不连模型）把同一个判据锁住，并且**从两边反向**证明它不是
 * 「看见 advance 就放过」：
 *
 *   ① develop 验收 → base 里没有改动、worktree 保留（判据通过）；
 *   ② merge 步验收 → base 里出现改动、worktree 回收（判据通过）；
 *   ③ 假 merge 步：只写 mergeCommit 不真 merge（步骤 advance 了，树也删了）→ 判据必须报「没合入」；
 *   ④ develop 验收就合入（相当于 511 的过滤被删掉）→ 判据必须报「不该出现这份改动」。
 *
 * 判据只有一份：`scripts/lib/merge-timing.mjs`，`check-e2e` 用的也是它。
 *
 * 退出码：任何一项失败 → 1。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';
import { assertMergeTiming, mergeTimingProblems } from './lib/merge-timing.mjs';

const root = mkdtempSync(join(tmpdir(), 'pi-e2e-merge-timing-'));
const repo = join(root, 'repo');
mkdirSync(repo, { recursive: true });

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
writeFileSync(join(repo, 'README.md'), '# base\n');
git(repo, ['init', '-q', '-b', 'main']);
git(repo, ['config', 'user.email', 'check@example.com']);
git(repo, ['config', 'user.name', 'check']);
git(repo, ['add', '-A']);
git(repo, ['commit', '-q', '-m', 'init']);

process.env.PI_RUNTIME_DIR = join(root, 'runtime');
process.env.PI_WORKSPACES_FILE = join(root, 'workspaces.json');
process.env.PI_WORKSPACE = repo;
process.env.PI_WORKSPACE_DISCOVER = 'none';
process.env.PI_MCP = '0';
writeFileSync(
	process.env.PI_WORKSPACES_FILE,
	JSON.stringify({
		version: 1,
		workspaces: [{ id: 'workspace', label: 'merge-timing', root: repo, kind: 'git', source: 'config' }],
	}),
);

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const serverDir = join(repoRoot, 'server');
const hubContracts = await import(join(serverDir, 'hub/contracts.ts'));
const hubStore = await import(join(serverDir, 'hub/task-store.ts'));
const hubClosing = await import(join(serverDir, 'hub/closing.ts'));
const hubAccept = await import(join(serverDir, 'hub/accept.ts'));
const workspaces = await import(join(serverDir, 'workspaces.ts'));
const worktrees = await import(join(serverDir, 'worktrees.ts'));
await workspaces.initWorkspaces();
await worktrees.initWorktrees();

hubContracts.initHub({
	registry: { start: async () => undefined, open: async () => undefined, find: () => undefined },
	wire() {},
	readCard: async () => ({ id: 'agent-merge', kind: 'domain', maxActive: 2, tools: ['read', 'bash'] }),
	listCards: async () => [],
	forkCard: async () => ({ id: 'agent-merge', kind: 'domain', maxActive: 2, tools: [] }),
	countAgents: async () => 1,
	workspaceInfo: () => ({ id: 'workspace', kind: 'git', readonly: false, root: repo }),
	isWriteTool: () => true,
	isApprovalPending: () => false,
	emit() {},
	archiveSession: async () => undefined,
});

const parent = { sessionId: 'web-parent', taskId: null };
const failures = [];
let passed = 0;

async function ok(name, fn) {
	try {
		await fn();
		passed += 1;
		console.log(`ok  : ${name}`);
	} catch (error) {
		failures.push(`${name} —— ${error instanceof Error ? error.message : String(error)}`);
		console.error(`FAIL: ${name}`);
		console.error(`      ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** 新建一棵 worktree，并在里面提交一个产物文件（merge 只看提交，不看工作区）。 */
async function worktreeWith(file) {
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	writeFileSync(join(worktree.path, file), 'hello e2e\n');
	git(worktree.path, ['add', '-A']);
	git(worktree.path, ['commit', '-q', '-m', `add ${file}`]);
	return worktree;
}

async function reportedTask({ goal, worktreeId, stage, sessionId }) {
	const task = await hubStore.createTask({
		goal,
		agent: 'agent-merge',
		parent,
		workspaceId: 'workspace',
		delivery: 'git',
		stage,
		worktreeId,
	});
	await hubStore.transition(task.id, 'running', { sessionId });
	await hubStore.transition(task.id, 'reported', {
		result: { outcome: 'done', did: '改了文件', how: 'commit', pitfalls: [], tools: [], evidence: [] },
	});
	return task;
}

/** 观察事实：base 里有没有产物、worktree 注册表与目录的现状。 */
function facts(stage, worktree, file) {
	return {
		stage,
		baseHas: existsSync(join(repo, file)),
		worktreeRemoved: worktrees.getWorktree(worktree.id)?.state === 'removed',
		worktreeExists: existsSync(worktree.path),
	};
}

/* ---------------------------------- ① develop 验收 → 不合入，worktree 保留 */

await ok('① develop 步验收：base 没有改动、worktree 保留（kept（未合并））', async () => {
	const worktree = await worktreeWith('develop.txt');
	const task = await reportedTask({ goal: '开发', worktreeId: worktree.id, stage: 'develop', sessionId: 's-develop-1' });
	const done = await hubAccept.acceptTask(task.id, { sessionId: parent.sessionId });
	assert.equal(done.status, 'done');
	assert.equal(done.closing?.data?.remove, 'kept（未合并）', `worktree 不该被删：${JSON.stringify(done.closing?.data)}`);
	const observed = facts('develop', worktree, 'develop.txt');
	assert.equal(observed.baseHas, false, 'develop 验收后 base 里不该有产物');
	assert.equal(observed.worktreeRemoved, false, 'develop 验收后 worktree 不该是 removed');
	assertMergeTiming(observed, 'develop 步验收');
});

/* ---------------------------------------- ② merge 步验收 → 真合入并回收 */

await ok('② merge 步验收：base 出现改动、worktree 回收', async () => {
	const worktree = await worktreeWith('merge.txt');
	const task = await reportedTask({ goal: '合并', worktreeId: worktree.id, stage: 'merge', sessionId: 's-merge-1' });
	const done = await hubAccept.acceptTask(task.id, { sessionId: parent.sessionId });
	assert.equal(done.status, 'done');
	assert.equal(done.closing?.data?.remove, 'removed', `合过之后 worktree 要回收：${JSON.stringify(done.closing?.data)}`);
	const observed = facts('merge', worktree, 'merge.txt');
	assert.equal(observed.baseHas, true, 'merge 步验收后 base 里必须有产物');
	assert.equal(observed.worktreeRemoved, true, 'merge 步验收后 worktree 应该 removed');
	assertMergeTiming(observed, 'merge 步验收');
});

/* --------------- ③ 反向：假 merge 步只写 mergeCommit 不 merge → 判据必须报 */

await ok('③ 假 merge 步（advance 了但没合入）→ 判据报「没合入」', async () => {
	const worktree = await worktreeWith('fake-merge.txt');
	const task = await reportedTask({ goal: '假装合并', worktreeId: worktree.id, stage: 'merge', sessionId: 's-merge-fake' });
	// 这就是「看见 advance 就放过」会漏掉的真坏：步骤说自己合了、树也被删了，base 里却没有东西。
	const fakeMerge = {
		name: 'merge',
		async run() {
			return { kind: 'done', data: { mergeCommit: 'deadbeef' } };
		},
	};
	const done = await hubClosing.runClosing(task.id, { steps: [fakeMerge, hubClosing.removeStep] });
	assert.equal(done.status, 'done', '假步骤也会把任务推到 done —— 所以判据不能只看状态');
	const observed = facts('merge', worktree, 'fake-merge.txt');
	assert.equal(observed.baseHas, false, '这个场景本来就没合入');
	assert.equal(observed.worktreeRemoved, true, 'mergeCommit 被写进 data，remove 步会真删树（所以只看 advance 会连删树一起放过）');
	const problems = mergeTimingProblems(observed);
	assert.ok(
		problems.some((item) => /advance ≠ 真的合了/.test(item)),
		`必须报「步骤 advance ≠ 真的合了」，实际：${JSON.stringify(problems)}`,
	);
	let threw = false;
	try {
		assertMergeTiming(observed, 'merge 步验收');
	} catch {
		threw = true;
	}
	assert.ok(threw, 'assertMergeTiming 必须抛（否则 check-e2e 会假绿）');
});

/* --------------- ④ 反向：develop 验收就合入（511 的过滤失效）→ 判据必须报 */

await ok('④ develop 验收就合入（过滤失效）→ 判据报「不该出现这份改动」', async () => {
	const worktree = await worktreeWith('early-merge.txt');
	const task = await reportedTask({ goal: '开发但被提前合并', worktreeId: worktree.id, stage: 'develop', sessionId: 's-develop-early' });
	// 显式给默认步骤表：runClosing 只对「默认表 + git/develop」过滤 merge 步（closing.ts:508-512），
	// 显式传入时 usingDefaultSteps=false、不过滤 —— 这正好模拟 511 的过滤被删掉后的行为：develop 验收就合入。
	const done = await hubClosing.runClosing(task.id, { steps: hubClosing.DEFAULT_CLOSING_STEPS });
	assert.equal(done.status, 'done');
	const observed = facts('develop', worktree, 'early-merge.txt');
	assert.equal(observed.baseHas, true, '这个场景模拟的是 develop 验收就合入');
	const problems = mergeTimingProblems(observed);
	assert.ok(
		problems.some((item) => /不该出现这份改动/.test(item)),
		`必须报「develop 不该合入」，实际：${JSON.stringify(problems)}`,
	);
	let threw = false;
	try {
		assertMergeTiming(observed, 'develop 步验收');
	} catch {
		threw = true;
	}
	assert.ok(threw, 'assertMergeTiming 必须抛（否则 check-e2e 会假绿）');
});

/* ---------------- ⑤ 锁住接线：check-e2e 用的就是这份判据（别退回到「accept 就合入」） */

await ok('⑤ check-e2e 真的用这份判据（develop / merge 两处都断言）', async () => {
	const source = readFileSync(join(repoRoot, 'scripts', 'check-e2e.mjs'), 'utf8');
	assert.ok(source.includes("from './lib/merge-timing.mjs'"), 'check-e2e 必须用共享判据，不能自己写一份');
	const calls = source.match(/assertMergeTiming\(/g) ?? [];
	assert.equal(calls.length, 2, `develop 与 merge 两处都要断言，实际 ${calls.length} 处`);
	assert.ok(!/合入之后主仓库应该有 e2e\.txt/.test(source), '旧的「accept 就合入」断言必须已经删掉');
});

rmSync(root, { recursive: true, force: true });

if (failures.length) console.error(`\nmerge-timing check: ${failures.length} 项失败`);
const okLine = `merge-timing check: ok (${passed}/${passed})`;
if (!failures.length) console.log(`\n${okLine}`);

await reportGate({
	name: 'check-e2e-merge-timing',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : okLine,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : okLine },
});
