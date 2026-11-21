#!/usr/bin/env node
/**
 * 回归检查：worktree 合并原语（P4-4）。
 *
 *   node scripts/check-worktree-merge.mjs
 *
 * 真起一个临时 git 仓库当 workspace，不连服务、不碰真实工作区。锁三件事：
 *
 *   1. 干净合入：worktree 的提交真的进主工作区，且重复合并幂等；
 *   2. 冲突：**不 force**——返回冲突文件、主工作区恢复到合并前、worktree 保留；
 *   3. 未知/已删除的 worktree 直接报错，不猜。
 *
 * 退出码：断言失败 → 1。
 */
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'pi-wt-merge-'));
const serverDir = join(resolve(fileURLToPath(new URL('..', import.meta.url))), 'server');
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

const repo = join(root, 'repo');
mkdirSync(repo, { recursive: true });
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
writeFileSync(
	process.env.PI_WORKSPACES_FILE,
	JSON.stringify({
		version: 1,
		workspaces: [{ id: 'workspace', label: 'merge', root: repo, kind: 'git', source: 'config' }],
	}),
);

const hubContracts = await import(join(serverDir, 'hub/contracts.ts'));
const hubSpawn = await import(join(serverDir, 'hub/spawn.ts'));
const hubStore = await import(join(serverDir, 'hub/task-store.ts'));
const hubClosing = await import(join(serverDir, 'hub/closing.ts'));
const workspaces = await import(join(serverDir, 'workspaces.ts'));
await workspaces.initWorkspaces();
const worktrees = await import(join(serverDir, 'worktrees.ts'));
await worktrees.initWorktrees();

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

const commitIn = (dir, file, text, message) => {
	writeFileSync(join(dir, file), text);
	git(dir, ['add', '-A']);
	git(dir, ['commit', '-q', '-m', message]);
};

await ok('干净合入：提交进主工作区，重复合并幂等', async () => {
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'feature.txt', 'done\n', 'worktree change');
	const merged = await worktrees.mergeWorktree(worktree.id);
	if (merged.status !== 'merged') throw new Error(`期望 merged，实际 ${merged.status}`);
	if (merged.alreadyMerged) throw new Error('第一次合并不该是 alreadyMerged');
	if (!existsSync(join(repo, 'feature.txt'))) throw new Error('主工作区没有拿到 worktree 的文件');
	if (readFileSync(join(repo, 'feature.txt'), 'utf8') !== 'done\n') throw new Error('内容不对');

	const again = await worktrees.mergeWorktree(worktree.id);
	if (again.status !== 'merged' || !again.alreadyMerged) throw new Error('重复合并应为 alreadyMerged');
});

await ok('冲突：不 force，主工作区恢复原样，worktree 保留', async () => {
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	// 两边改同一行：worktree 里改，主工作区也改。
	commitIn(worktree.path, 'README.md', '# base\nworktree change\n', 'worktree edit');
	commitIn(repo, 'README.md', '# base\nmain change\n', 'main edit');
	const before = git(repo, ['rev-parse', 'HEAD']);

	const result = await worktrees.mergeWorktree(worktree.id);
	if (result.status !== 'conflict') throw new Error(`期望 conflict，实际 ${result.status}`);
	if (!result.files.includes('README.md')) throw new Error(`冲突文件不对：${JSON.stringify(result.files)}`);
	if (git(repo, ['rev-parse', 'HEAD']) !== before) throw new Error('冲突后主工作区不该前进（必须 abort）');
	if (readFileSync(join(repo, 'README.md'), 'utf8') !== '# base\nmain change\n') throw new Error('主工作区内容被改了');
	if (!existsSync(worktree.path)) throw new Error('worktree 不能被删：现场还在那里');
	if (git(repo, ['status', '--porcelain'])) throw new Error('主工作区应恢复干净');
});

await ok('冲突后选「起解冲突任务」：需要执行者，且带上冲突文件', async () => {
	// 造一个真冲突的 worktree。
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'README.md', '# base\n解决冲突任务\n', 'conflict setup');
	commitIn(repo, 'README.md', '# base\n主工作区又改了\n', 'main moves again');

	hubContracts.initHub({
		registry: { start: async () => undefined, open: async () => undefined, find: () => undefined },
		wire() {},
		readCard: async () => ({ id: 'agent-wt', kind: 'domain', maxActive: 2, tools: ['read', 'edit'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-wt', kind: 'domain', maxActive: 2, tools: ['read', 'edit'] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'workspace', kind: 'git', readonly: false, root: repo }),
		isWriteTool: () => true,
		isApprovalPending: () => false,
		emit() {},
	});

	const task = await hubStore.createTask({
		goal: '合并冲突',
		agent: 'agent-wt',
		parent: { sessionId: 'web-parent', taskId: null },
		workspaceId: 'workspace',
		worktreeId: worktree.id,
	});
	await hubStore.transition(task.id, 'running', { sessionId: 's-parent-task' });
	await hubStore.transition(task.id, 'reported', {
		result: { outcome: 'done', did: '做完了', how: '按计划', pitfalls: [], tools: [], evidence: [] },
	});

	// 第一步：merge 真冲突 → 挂决策卡，卡片里要有「起解冲突任务」这个选项。
	hubClosing.setClosingSteps(() => [hubClosing.mergeStep]);
	const delegated = [];
	hubClosing.setClosingDelegate(async (input) => {
		delegated.push(input);
		return { taskId: 't-conflict-child' };
	});
	try {
		const waiting = await hubClosing.runClosing(task.id);
		assert.equal(waiting.waitingOn?.kind, 'decision');
		const requests = await (await import(join(serverDir, 'hub/decisions.ts'))).batchRequests(waiting.waitingOn.ref);
		assert.ok(requests[0].options.some((option) => option.id === 'delegate'), '卡片要给出解冲突任务选项');
		assert.match(requests[0].question, /README\.md/, '冲突文件要写进问题');

		// 第二步：答「delegate」→ 驱动委托出去，父任务等执行者。
		const flow = await import(join(serverDir, 'hub/decisions-flow.ts'));
		await flow.answerDecisions({ ids: [requests[0].id], optionIds: ['delegate'] }, { sessionId: 'web-parent', kind: 'agent' });
		const after = await hubStore.getTask(task.id);
		assert.equal(delegated.length, 1, '要真的委托出去');
		assert.match(delegated[0].goal, /有冲突/);
		assert.match(delegated[0].goal, /README\.md/);
		assert.equal(after.waitingOn?.kind, 'worker');
		assert.equal(after.waitingOn.ref, 't-conflict-child');
		assert.equal(after.status, 'closing');
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
		hubClosing.setClosingDelegate(undefined);
	}
});

await ok('冻结：未提交改动落成一笔，幂等', async () => {
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	writeFileSync(join(worktree.path, 'wip.txt'), 'wip\n');
	const first = await worktrees.freezeWorktree(worktree.id, 'freeze test');
	assert.equal(first.dirty, true);
	assert.ok(first.commit);
	assert.equal(git(worktree.path, ['status', '--porcelain']), '', '冻结后工作区要干净');
	const second = await worktrees.freezeWorktree(worktree.id);
	assert.equal(second.dirty, false, '已经干净就不造空提交');
	assert.equal(second.commit, null);
});

await ok('清理：合过才删树；合并被放弃就保留现场', async () => {
	const merged = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(merged.path, 'clean.txt', 'x\n', 'clean change');
	const result = await worktrees.mergeWorktree(merged.id);
	assert.equal(result.status, 'merged');
	const task = await hubStore.createTask({
		goal: '清理已合并',
		agent: 'agent-wt',
		parent: { sessionId: 'web-parent', taskId: null },
		workspaceId: 'workspace',
		worktreeId: merged.id,
	});
	await hubStore.transition(task.id, 'running', { sessionId: 's-remove-1' });
	await hubStore.transition(task.id, 'reported', {
		result: { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] },
	});
	await hubClosing.runClosing(task.id, {
		steps: [hubClosing.removeStep],
		answer: undefined,
	});
	// 没走 merge 步骤 → data.mergeCommit 为空 → 应保留
	assert.equal((await hubStore.getTask(task.id)).closing.data?.remove, 'kept（未合并）');
	assert.ok(existsSync(merged.path), '没证据表明合过，就不能删树');

	const kept = await worktrees.createWorktree({ workspaceId: 'workspace' });
	const task2 = await hubStore.createTask({
		goal: '清理未合并',
		agent: 'agent-wt',
		parent: { sessionId: 'web-parent', taskId: null },
		workspaceId: 'workspace',
		worktreeId: kept.id,
	});
	await hubStore.transition(task2.id, 'running', { sessionId: 's-remove-2' });
	await hubStore.transition(task2.id, 'reported', {
		result: { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] },
	});
	// 先写一个 mergeCommit 再跑 remove：模拟真合过。
	await hubStore.patchTask(task2.id, { closing: { step: 'remove', retries: 0, data: { mergeCommit: 'deadbeef' } } });
	await hubStore.transition(task2.id, 'closing');
	await hubClosing.runClosing(task2.id, { steps: [hubClosing.removeStep] });
	assert.equal((await hubStore.getTask(task2.id)).closing.data?.remove, 'removed');
	assert.equal(existsSync(kept.path), false, '合过才删');
});

await ok('验证：默认跳过；配了命令就真跑，失败挂决策', async () => {
	const task = await hubStore.createTask({
		goal: '验证',
		agent: 'agent-wt',
		parent: { sessionId: 'web-parent', taskId: null },
		workspaceId: 'workspace',
	});
	await hubStore.transition(task.id, 'running', { sessionId: 's-verify' });
	await hubStore.transition(task.id, 'reported', {
		result: { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] },
	});
	delete process.env.PI_HUB_VERIFY_CMD;
	const skipped = await hubClosing.runClosing(task.id, { steps: [hubClosing.verifyStep] });
	assert.equal(skipped.closing.data?.verify, 'skipped');

	const task2 = await hubStore.createTask({
		goal: '验证失败',
		agent: 'agent-wt',
		parent: { sessionId: 'web-parent', taskId: null },
		workspaceId: 'workspace',
	});
	await hubStore.transition(task2.id, 'running', { sessionId: 's-verify-2' });
	await hubStore.transition(task2.id, 'reported', {
		result: { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] },
	});
	process.env.PI_HUB_VERIFY_CMD = 'exit 3';
	try {
		const waiting = await hubClosing.runClosing(task2.id, { steps: [hubClosing.verifyStep] });
		assert.equal(waiting.waitingOn?.kind, 'decision');
	} finally {
		delete process.env.PI_HUB_VERIFY_CMD;
	}
});

await ok('委派收尾：复用同一个 worktree，不新建树', async () => {
	// 收尾冲突时「起一个解冲突任务」必须落在同一棵树里，否则冲突现场就没了。
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	const started = [];
	let sessionSeq = 0;
	const makeChat = (options) => {
		const sessionId = `s-reuse-${++sessionSeq}`;
		return {
			id: `hub:${sessionId}`,
			sessionId,
			worktreeId: options.worktreeId ?? null,
			busy: false,
			async prompt() {},
			async abort() {},
			setHubLocked() {},
			stats: () => ({ usage: 0, toolCalls: 0 }),
		};
	};
	hubContracts.initHub({
		registry: {
			start: async (options) => {
				started.push(options);
				return makeChat(options);
			},
			open: async (options) => makeChat(options),
			find: () => undefined,
		},
		wire() {},
		readCard: async () => ({ id: 'agent-wt', kind: 'domain', domain: 'general', maxActive: 2, tools: ['read', 'edit'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-wt', kind: 'domain', maxActive: 2, tools: ['read', 'edit'] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'workspace', kind: 'git', readonly: false, root: repo }),
		isWriteTool: () => true,
		isApprovalPending: () => false,
		emit() {},
	});
	const before = worktrees.listWorktrees().length;
	const result = await hubSpawn.spawnTask(
		{ goal: '解冲突：README.md', agent: 'agent-wt', intoWorktree: worktree.id },
		{ sessionId: 'web-parent', taskId: null, workspaceId: 'workspace' },
	);
	assert.equal(result.isolation.mode, 'worktree');
	const task = await hubStore.getTask(result.taskId);
	assert.equal(task.worktreeId, worktree.id, '任务要挂到同一棵树');
	assert.equal(started.at(-1)?.worktreeId, worktree.id, '起会话时传的是复用 id 而不是新建');
	assert.equal(started.at(-1)?.worktree, undefined, '不能同时要求新建 worktree');
	assert.equal(worktrees.listWorktrees().length, before, '不该多出一棵树');
});

await ok('未知 worktree：直接报错', async () => {
	let threw = false;
	try {
		await worktrees.mergeWorktree('wt_not_exist');
	} catch {
		threw = true;
	}
	if (!threw) throw new Error('未知 worktree 应该抛错');
});

// 后台还有 fire-and-forget 的任务启动（委派出去的子任务），进程活着就可能落盘；
// 退出时再删临时目录，避免写队列撞上已删除的目录（会变成 unhandled 假红）。
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
if (failures.length) {
	console.error(`worktree-merge check: ${failures.length} 项失败`);
	process.exit(1);
}
console.log(`worktree-merge check: ok (${passed}/${passed})`);
