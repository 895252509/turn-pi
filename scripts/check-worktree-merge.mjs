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
import { execFileSync, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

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
// 本脚本串行跑十几个用例，前面的任务（waiting 中的父任务等）会占并发槽；
// P1 后「同时在跑」的上限只剩 maxLive（PER_CARD_CAP / maxEphemeral 已删），这里把它抬高，
// 免得用例互相撞 E_LIMIT_LIVE（限流本身由 check-hub 钉，不在这里重复验）。
process.env.PI_HUB_MAX_LIVE = '16';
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
const hubPlans = await import(join(serverDir, 'hub/plan-store.ts'));

/** P3 显式清单：没有 rev 锁，单写者串行；夹具直接用 store 入口。 */
const updatePlan = (id, input) => hubPlans.updatePlan(id, input);
const { renderStatus } = await import(join(serverDir, 'hub/decisions-flow.ts'));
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

await ok('技术冲突默认委托解冲突：不创建用户决策，直接等同 worktree 执行者并带冲突文件', async () => {
	// 造一个真冲突的 worktree。
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'README.md', '# base\n解决冲突任务\n', 'conflict setup');
	commitIn(repo, 'README.md', '# base\n主工作区又改了\n', 'main moves again');

	hubContracts.initHub({
		registry: { start: async () => undefined, open: async () => undefined, find: () => undefined },
		wire() {},
		readCard: async () => ({ id: 'agent-wt', kind: 'domain', tools: ['read', 'edit'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-wt', kind: 'domain', tools: ['read', 'edit'] }),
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

	hubClosing.setClosingSteps(() => [hubClosing.mergeStep]);
	const delegated = [];
	hubClosing.setClosingDelegate(async (input) => {
		delegated.push(input);
		return { taskId: 't-conflict-child' };
	});
	try {
		const waiting = await hubClosing.runClosing(task.id, { steps: [hubClosing.mergeStep] });
		// 技术冲突不再挂用户决策卡：默认直接委托同 worktree 的执行者解冲突。
		assert.equal(waiting.status, 'waiting');
		assert.equal(waiting.waitingFor?.by, 'worker');
		assert.equal(waiting.waitingFor?.action, 'decide');
		assert.equal(waiting.waitingFor?.ref, 't-conflict-child');
		assert.equal(waiting.waitingFor?.reason, 'closing:merge');
		assert.equal(delegated.length, 1, '技术冲突默认委托一次');
		assert.match(delegated[0].goal, /有冲突/);
		assert.match(delegated[0].goal, /README\.md/);
		const hubDecisions = await import(join(serverDir, 'hub/decisions.ts'));
		const requests = await hubDecisions.listRequests({ taskId: task.id, limit: 200 });
		assert.deepEqual(requests, [], '技术冲突不创建用户决策卡');

		// 等子任务时普通 hub_send 不能清等待或丢报告。
		const before = await hubStore.getTask(task.id);
		const beforeEvents = (await hubStore.getTaskEvents(task.id)).length;
		const sendError = await hubSpawn.sendToTask({ task: task.id, text: 'progress?' }, { sessionId: 'web-parent', kind: 'main' })
			.then(() => null)
			.catch((error) => error);
		assert.equal(sendError?.code, 'E_STATE', '收尾等子任务不能被 hub_send 清除');
		const after = await hubStore.getTask(task.id);
		assert.equal(after.status, 'waiting');
		assert.deepEqual(after.waitingFor, before.waitingFor);
		assert.equal(after.result?.did, before.result?.did, '原报告不能被普通发话清掉');
		assert.equal((await hubStore.getTaskEvents(task.id)).length, beforeEvents, '被拒的 send 不写事件');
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
	// 没走 merge 步骤 → 本次调用的 handoff 里没有 mergeCommit → 保留（P1：游标数据不落盘，断行为）。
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
	// 真合过：mergeStep + removeStep 在**同一次**收尾里跑（handoff 数据只在一次调用内传递，
	// P1 起游标不落盘）——merge 把「合过」的证据交给 remove，行为上就是「合过才删」。
	const done2 = await hubClosing.runClosing(task2.id, { steps: [hubClosing.mergeStep, hubClosing.removeStep] });
	assert.equal(done2.status, 'done');
	assert.equal(existsSync(kept.path), false, '合过才删');
});

await ok('合入熔断：PI_HUB_CLOSING_MERGE=off 时只冻结记账，不合并不删', async () => {
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	writeFileSync(join(worktree.path, 'frozen.txt'), 'x\n');
	const task = await hubStore.createTask({
		goal: '熔断',
		agent: 'agent-wt',
		parent: { sessionId: 'web-parent', taskId: null },
		workspaceId: 'workspace',
		worktreeId: worktree.id,
	});
	await hubStore.transition(task.id, 'running', { sessionId: 's-breaker' });
	await hubStore.transition(task.id, 'reported', {
		result: { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] },
	});
	process.env.PI_HUB_CLOSING_MERGE = 'off';
	try {
		// 显式给步骤表：这个用例验证的是 mergeStep 的熔断，不是 develop 的默认收尾过滤。
		const done = await hubClosing.runClosing(task.id, { steps: hubClosing.DEFAULT_CLOSING_STEPS });
		assert.equal(done.status, 'done');
		// P1：mergeStep 的 `skipped` 只活在一次调用的 handoff 里（游标不落盘）——断行为：
		// 没合（主工作区没动）、没删（现场在）、冻结提交在分支上。
		assert.match(git(worktree.path, ['log', '--oneline', '-1']), /hub: freeze/, '冻结提交在分支上');
		assert.equal(git(repo, ['status', '--porcelain']).trim(), '', '主工作区没被合并');
		assert.ok(existsSync(worktree.path), '熔断时保留现场');
	} finally {
		delete process.env.PI_HUB_CLOSING_MERGE;
	}
});

await ok('develop 的默认收尾不自动 merge：worktree 保留，主工作区不变', async () => {
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'develop-only.txt', 'x\n', 'develop change');
	const task = await hubStore.createTask({
		goal: '只开发，不合并',
		agent: 'agent-wt',
		parent: { sessionId: 'web-parent', taskId: null },
		workspaceId: 'workspace',
		worktreeId: worktree.id,
	});
	assert.equal(task.delivery, 'git');
	assert.equal(task.stage, 'develop');
	await hubStore.transition(task.id, 'running', { sessionId: 's-develop-only' });
	await hubStore.transition(task.id, 'reported', {
		result: { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] },
	});
	const done = await hubClosing.runClosing(task.id);
	assert.equal(done.status, 'done');
	assert.equal(existsSync(join(repo, 'develop-only.txt')), false, 'develop 收尾不能合进 base');
	assert.ok(existsSync(worktree.path), '未合并的 worktree 必须保留');
	// merge 没跑（P1：handoff 不落盘，断行为）：base 的日志里不该出现 worktree 那笔提交。
	assert.doesNotMatch(git(repo, ['log', '--oneline', '-20']), /develop change/, '默认步骤里不该跑 merge');
});

await ok('共享 worktree：子任务收尾不删父任务还要用的树', async () => {
	// 委托解冲突时子任务和父任务共用一棵树；子任务先验收，不能把现场删掉，
	// 否则父任务重跑 merge 只会拿到「worktree 已删除」。
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'shared.txt', 'x\n', 'shared change');
	const parent = await hubStore.createTask({
		goal: '父任务',
		agent: 'agent-wt',
		parent: { sessionId: 'web-parent', taskId: null },
		workspaceId: 'workspace',
		worktreeId: worktree.id,
	});
	await hubStore.transition(parent.id, 'running', { sessionId: 's-shared-parent' });
	await hubStore.transition(parent.id, 'reported', {
		result: { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] },
	});
	await hubStore.transition(parent.id, 'closing');

	const child = await hubStore.createTask({
		goal: '子任务（解冲突）',
		agent: 'agent-wt',
		parent: { sessionId: 'web-parent', taskId: parent.id },
		workspaceId: 'workspace',
		worktreeId: worktree.id,
	});
	await hubStore.transition(child.id, 'running', { sessionId: 's-shared-child' });
	await hubStore.transition(child.id, 'reported', {
		result: { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] },
	});

	const merged = await worktrees.mergeWorktree(worktree.id);
	assert.equal(merged.status, 'merged');
	// P1：handoff 只在一次收尾调用内传递——用包装步骤把「合过」的证据（mergeCommit）
	// 交给**真的** removeStep（判「共享给谁 / 删不删」的还是生产代码）。
	const removeWithProof = (data) => [{ name: 'remove', async run(ctx) { return hubClosing.removeStep.run({ ...ctx, data }); } }];
	const afterChild = await hubClosing.runClosing(child.id, { steps: removeWithProof({ mergeCommit: merged.commit }) });
	assert.equal(afterChild.status, 'done');
	assert.ok(existsSync(worktree.path), '父任务还活着，不能删树（共享给父任务）');

	// 父任务收尾完之后，树才该被回收（收尾是对终态任务的最后一步，子任务已经 done，
	// 所以另起一个还在 closing 的任务来跑同一个 remove 步骤）。
	await hubStore.transition(parent.id, 'done'); // closing 标记已置位（上面 transition('closing')），直接落 done
	const reclaimer = await hubStore.createTask({
		goal: '回收者',
		agent: 'agent-wt',
		parent: { sessionId: 'web-parent', taskId: null },
		workspaceId: 'workspace',
		worktreeId: worktree.id,
	});
	await hubStore.transition(reclaimer.id, 'running', { sessionId: 's-shared-reclaim' });
	await hubStore.transition(reclaimer.id, 'reported', {
		result: { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] },
	});
	await hubClosing.runClosing(reclaimer.id, { steps: removeWithProof({ mergeCommit: merged.commit }) });
	assert.equal(existsSync(worktree.path), false, '没人再用了才删');
});

await ok('验证：步骤没写 verify 就跳过；写了命令就真跑，失败挂决策（不读旧 env 兜底）', async () => {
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
	// 没绑定计划步骤（也没写 verify）→ 直接跳过收尾，走完流水线到 done。
	const skipped = await hubClosing.runClosing(task.id, { steps: [hubClosing.verifyStep] });
	assert.equal(skipped.status, 'done');

	const plan = await hubPlans.createPlan({
		goal: '验证失败夹具',
		delivery: 'shared',
		steps: [{ id: 'work', title: '干活', owner: 'worker', verify: 'exit 3' }],
	});
	const task2 = await hubStore.createTask({
		goal: '验证失败',
		agent: 'agent-wt',
		parent: { sessionId: 'web-parent', taskId: null },
		workspaceId: 'workspace',
		planId: plan.id,
		stepId: 'work',
	});
	await hubStore.transition(task2.id, 'running', { sessionId: 's-verify-2' });
	await hubStore.transition(task2.id, 'reported', {
		result: { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] },
	});
	const waiting = await hubClosing.runClosing(task2.id, { steps: [hubClosing.verifyStep] });
	// 验证失败 → 挂决策等回答（公开 waiting + waitingFor{action:answer}）。
	assert.equal(waiting.status, 'waiting');
	assert.equal(waiting.waitingFor?.action, 'answer');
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
		readCard: async () => ({ id: 'agent-wt', kind: 'domain', domain: 'general', tools: ['read', 'edit'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-wt', kind: 'domain', tools: ['read', 'edit'] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'workspace', kind: 'git', readonly: false, root: repo }),
		isWriteTool: () => true,
		isApprovalPending: () => false,
		emit() {},
	});
	const before = worktrees.listWorktrees().length;
	const result = await hubSpawn.spawnTask(
		// 解冲突任务不挂计划：显式声明 direct（P0b 起缺归属是类型错误）。
		{ direct: true },
		{ goal: '解冲突：README.md', agent: 'agent-wt', intoWorktree: worktree.id },
		{ sessionId: 'web-parent', taskId: null, workspaceId: 'workspace' },
	);
	assert.equal(result.isolation.mode, 'worktree');
	const task = await hubStore.getTask(result.taskId);
	assert.equal(task.worktreeId, worktree.id, '任务要挂到同一棵树');
	assert.equal(started.at(-1)?.worktreeId, worktree.id, '起会话时传的是复用 id 而不是新建');
	assert.equal(started.at(-1)?.worktree, undefined, '不能同时要求新建 worktree');
	assert.equal(worktrees.listWorktrees().length, before, '不该多出一棵树');
	// 收掉真任务：单卡恒 1（P0b），留着 running 会让后面同卡的派活撞 E_LIMIT_AGENT-BUSY。
	await hubSpawn.cancelTask(result.taskId, { sessionId: 'web-parent' });
});

await ok('整条闭环：冲突 → 委托 → 子任务解冲突 → 父任务接着收尾（真 git）', async () => {
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'README.md', '# base\nworktree 版本\n', 'worktree side');
	commitIn(repo, 'README.md', '# base\n主工作区版本\n', 'main side');

	const archived = [];
	let sessionSeq = 0;
	const makeChat = () => {
		const sessionId = `s-loop-${++sessionSeq}`;
		return {
			id: `hub:${sessionId}`,
			sessionId,
			worktreeId: worktree.id,
			busy: false,
			async prompt() {},
			async abort() {},
			setHubLocked() {},
			stats: () => ({ usage: 0, toolCalls: 0 }),
		};
	};
	hubContracts.initHub({
		registry: { start: async () => makeChat(), open: async () => makeChat(), find: () => undefined },
		wire() {},
		readCard: async () => ({ id: 'agent-wt', kind: 'domain', domain: 'general', tools: ['read', 'edit'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-wt', kind: 'domain', tools: ['read', 'edit'] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'workspace', kind: 'git', readonly: false, root: repo }),
		isGitWorkspace: async () => true,
		isWriteTool: () => true,
		isApprovalPending: () => false,
		archiveSession: async (sessionId) => {
			archived.push(sessionId);
		},
		emit() {},
	});

	const parent = await hubStore.createTask({
		goal: '父任务（要合并）',
		agent: 'agent-wt',
		parent: { sessionId: 'web-parent', taskId: null },
		workspaceId: 'workspace',
		worktreeId: worktree.id,
	});
	await hubStore.transition(parent.id, 'running', { sessionId: 's-parent-loop' });
	await hubStore.transition(parent.id, 'reported', {
		result: { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] },
	});

	// 技术冲突 → 默认委托（不建用户决策）→ 真起子任务（同一棵树）。
	hubClosing.setClosingDelegate(async (input) => {
		// 委派要继承父任务的归属（accept.ts 的 delegateClosingWorker 就是这样做的）：
		// 父任务没有归属（退役前派下的）才退成 direct。
		const binding =
			input.task.planId && input.task.stepId
				? { planId: input.task.planId, stepId: input.task.stepId }
				: { direct: true };
		const spawned = await hubSpawn.spawnTask(
			binding,
			{ goal: input.goal, agent: input.agent ?? 'agent-wt', intoWorktree: input.task.worktreeId ?? undefined, workspaceId: 'workspace' },
			{ sessionId: input.task.parent.sessionId, taskId: input.task.id, workspaceId: 'workspace' },
		);
		return { taskId: spawned.taskId };
	});
	try {
		const waiting = await hubClosing.runClosing(parent.id, { steps: [hubClosing.mergeStep] });
		assert.equal(waiting.status, 'waiting');
		assert.equal(waiting.waitingFor?.by, 'worker');
		assert.equal(waiting.waitingFor?.action, 'decide');
		assert.equal(waiting.waitingFor?.reason, 'closing:merge');
		const hubDecisions = await import(join(serverDir, 'hub/decisions.ts'));
		assert.deepEqual(await hubDecisions.listRequests({ taskId: parent.id, limit: 200 }), [], '技术冲突不创建用户决策');
		const childId = waiting.waitingFor?.ref;
		assert.ok(childId, '要派出去子任务');
		const child = await hubStore.getTask(childId);
		assert.equal(child.worktreeId, worktree.id, '子任务落在同一棵树');

		// 子任务解冲突：真跑时 worker 必须把主分支合进这棵树再解（只在树上改不够），
		// 这里照样做一遍，冲突解决后由收尾的 freeze 落盘。
		try {
			execFileSync('git', ['merge', 'main'], { cwd: worktree.path, stdio: 'ignore' });
		} catch {
			// 预期冲突：下面解决它
		}
		writeFileSync(join(worktree.path, 'README.md'), '# base\n两边都要\n');
		await hubStore.transition(child.id, 'reported', {
			result: { outcome: 'done', did: '解冲突', how: '保留两边', pitfalls: [], tools: [], evidence: [] },
		});

		const hubAccept = await import(join(serverDir, 'hub/accept.ts'));
		const childDone = await hubAccept.acceptTask(child.id, { sessionId: 'web-parent' });
		assert.equal(childDone.status, 'done', '子任务收尾完成');

		const parentAfter = await hubStore.getTask(parent.id);
		assert.equal(parentAfter.status, 'done', '父任务被放出来并跑完收尾');
		assert.equal(parentAfter.waitingFor, null);
		assert.match(readFileSync(join(repo, 'README.md'), 'utf8'), /两边都要/, '冲突解决结果进了主工作区');
		assert.equal(existsSync(worktree.path), false, '最后一步才回收 worktree');
		assert.ok(archived.includes(child.sessionId), '子任务会话要归档');
		assert.ok(archived.includes('s-parent-loop'), '父任务会话也要归档');
	} finally {
		hubClosing.setClosingDelegate(undefined);
	}
});

await ok('真实技术委派闭环（accept 生产委托 + spawnTask 同树）：指定子验收后父自动合并回收，重入不重派', async () => {
	const { archived, starts, prompts } = initHubForSpawnDelegation();
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'README.md', '# base\nworktree 版本\n', 'delegation worktree side');
	commitIn(repo, 'README.md', '# base\n主工作区版本\n', 'delegation main side');
	const headBefore = git(repo, ['rev-parse', 'HEAD']);

	const parent = await hubStore.createTask({
		goal: '父任务委派闭环',
		agent: 'agent-wt',
		parent: { sessionId: 'web-parent', taskId: null, agent: 'main' },
		workspaceId: 'workspace',
		worktreeId: worktree.id,
		delivery: 'git',
		stage: 'merge',
	});
	await hubStore.transition(parent.id, 'running', { sessionId: `s-${parent.id}` });
	await hubStore.transition(parent.id, 'reported', {
		result: { outcome: 'done', did: '父稿', how: 'h', pitfalls: [], tools: [], evidence: [] },
	});
	const hubAccept = await import(join(serverDir, 'hub/accept.ts'));
	const waiting = await hubAccept.acceptTask(parent.id, { sessionId: 'web-parent', kind: 'main' });
	assert.equal(waiting.status, 'waiting');
	assert.equal(waiting.waitingFor?.by, 'worker');
	assert.equal(waiting.waitingFor?.action, 'decide');
	assert.equal(waiting.waitingFor?.reason, 'closing:merge');
	const childId = waiting.waitingFor?.ref;
	assert.ok(childId, '技术冲突要真实派出指定子任务');
	assert.equal(starts.length, 1);
	assert.equal(prompts.length, 1, '子任务收到首条 prompt');
	const child = await hubStore.getTask(childId);
	assert.equal(child.worktreeId, worktree.id, '子任务复用同一棵树');
	assert.equal(child.parent.taskId, parent.id);
	assert.equal(child.parent.sessionId, 'web-parent');
	assert.deepEqual(
		{ step: waiting.closingPending?.delegation?.step, childTaskId: waiting.closingPending?.delegation?.childTaskId },
		{ step: 'merge', childTaskId: childId },
		'委托关联落盘指定步骤与子任务 id',
	);

	// 子任务按真实提示把 main 合进树里并解决冲突，再交卷、由直接派发会话验收。
	assert.equal(spawnSync('git', ['merge', '--no-edit', 'main'], { cwd: worktree.path }).status, 1);
	writeFileSync(join(worktree.path, 'README.md'), '# base\n两边都要\n');
	commitIn(worktree.path, 'README.md', '# base\n两边都要\n', 'resolve delegation conflict');
	await hubStore.transition(child.id, 'reported', {
		result: { outcome: 'done', did: '解冲突', how: '保留两边', pitfalls: [], tools: [], evidence: [] },
	});
	const childDone = await hubAccept.acceptTask(child.id, { sessionId: 'web-parent', kind: 'main' });
	assert.equal(childDone.status, 'done');
	const parentDone = await hubStore.getTask(parent.id);
	assert.equal(parentDone.status, 'done', '子任务验收后父任务自动解除等待并完成收尾');
	assert.equal(parentDone.waitingFor, null);
	assert.equal(parentDone.closingPending?.delegation, undefined, '解除后委托关联被消费');
	assert.ok(git(repo, ['rev-parse', 'HEAD']) !== headBefore);
	assert.match(readFileSync(join(repo, 'README.md'), 'utf8'), /两边都要/);
	assert.equal(existsSync(worktree.path), false, '合并后回收树');
	assert.equal(archived.filter((sessionId) => sessionId === child.sessionId).length, 1);
	assert.equal(archived.filter((sessionId) => sessionId === `s-${parent.id}`).length, 1);

	// 重入验收/重复核对不重复派工、归档或推进。
	const eventsAfter = (await hubStore.getTaskEvents(parent.id)).length;
	await hubAccept.acceptTask(child.id, { sessionId: 'web-parent', kind: 'main' });
	await hubAccept.acceptTask(parent.id, { sessionId: 'web-parent', kind: 'main' });
	assert.equal(starts.length, 1, '重入不再派第二个子任务');
	assert.equal((await hubStore.getTaskEvents(parent.id)).length, eventsAfter, '重入不再写父事件');
	assert.equal(archived.length, 2, '重入不重复归档');
});

await ok('manual 凭据落盘前缀（真实 Git）：冷恢复先补人工等待保树，直接派发会话显式重验才合并回收', async () => {
	const { archived } = initHubForSpawnDelegation();
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'manual-prefix.txt', 'feature\n', 'manual prefix feature');
	commitIn(repo, 'main-prefix.txt', 'main\n', 'manual prefix main');
	const headBefore = git(repo, ['rev-parse', 'HEAD']);
	const parent = await reportedWorktreeTask('manual 落盘前缀', worktree.id, { stage: 'merge' });
	await hubStore.transition(parent.id, 'closing', {}, Date.now(), { stage: 'merge' });
	await hubStore.patchTask(parent.id, {
		closingPending: {
			picks: { verify: { optionIds: ['retry'], batchId: 'batch-keep' } },
			manual: { step: 'merge', reason: 'merge 冲突待人工处理；worktree 保留，处理完再验收' },
		},
	});
	const prefix = await hubStore.getTask(parent.id);
	assert.equal(prefix.status, 'running');
	assert.equal(prefix.closing, true);
	assert.equal(prefix.waitingFor, null);

	const restored = await hubClosing.runClosing(parent.id);
	assert.equal(restored.status, 'waiting');
	assert.equal(restored.waitingFor?.by, 'user');
	assert.equal(restored.waitingFor?.action, 'decide');
	assert.equal(restored.waitingFor?.reason, prefix.closingPending?.manual?.reason);
	assert.deepEqual(restored.closingPending?.picks?.verify?.optionIds, ['retry'], '人工等待恢复不丢其他步骤选择');
	assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore, '未获显式重验前主工作区不动');
	assert.equal(existsSync(worktree.path), true, '人工等待未解除前树保留');
	assert.equal(
		spawnSync('git', ['merge-base', '--is-ancestor', worktree.branch, 'HEAD'], { cwd: repo }).status,
		1,
		'分支未合入主工作区',
	);
	assert.equal(existsSync(join(repo, 'manual-prefix.txt')), false);
	assert.equal(archived.length, 0);

	// 只有直接派发会话显式重新验收才解除 manual 并真正走合并/回收。
	const hubAccept = await import(join(serverDir, 'hub/accept.ts'));
	const done = await hubAccept.acceptTask(parent.id, { sessionId: 'web-parent', kind: 'main' });
	assert.equal(done.status, 'done');
	assert.equal(done.closingPending?.manual, undefined, '显式重验后 manual 标记被消费');
	assert.equal(existsSync(join(repo, 'manual-prefix.txt')), true, '合并结果进主工作区');
	assert.equal(existsSync(worktree.path), false, '合并后才回收树');
	assert.equal(archived.filter((sessionId) => sessionId === `s-${parent.id}`).length, 1);
});

await ok('techmanual 闭环：委派子验证失败选 manual，直接重验子 done 后父自动恢复并完成（不额外验父）', async () => {
	const { archived, starts } = initHubForSpawnDelegation();
	const verifyMarker = join(root, 'techmanual-verify.ok');
	rmSync(verifyMarker, { force: true });
	writeFileSync(verifyMarker, 'ok\n');
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'README.md', '# base\nchild manual wt\n', 'techmanual worktree side');
	commitIn(repo, 'README.md', '# base\nchild manual main\n', 'techmanual main side');
	const plan = await hubPlans.createPlan({
		goal: 'techmanual verify plan',
		delivery: 'git',
		steps: [{ id: 'merge', title: 'merge', owner: 'worker', verify: `test -f ${JSON.stringify(verifyMarker)}` }],
	});
	const parent = await reportedWorktreeTask('techmanual 父任务', worktree.id, {
		planId: plan.id,
		stepId: 'merge',
		stage: 'merge',
	});
	const hubAccept = await import(join(serverDir, 'hub/accept.ts'));
	const hubDecisions = await import(join(serverDir, 'hub/decisions.ts'));
	const flow = await import(join(serverDir, 'hub/decisions-flow.ts'));
	const parentWait = await hubAccept.acceptTask(parent.id, { sessionId: 'web-parent', kind: 'main' });
	assert.equal(parentWait.status, 'waiting');
	assert.equal(parentWait.waitingFor?.by, 'worker');
	assert.equal(parentWait.waitingFor?.reason, 'closing:merge');
	const childId = parentWait.waitingFor?.ref;
	assert.ok(childId);
	assert.equal(starts.length, 1);
	const child = await hubStore.getTask(childId);
	assert.equal(child.worktreeId, worktree.id);
	assert.equal(child.planId, plan.id);
	assert.equal(child.stepId, 'merge');

	// 子任务先把冲突解决在共享树上（把 main 合进 worktree 再合两边）。
	assert.equal(spawnSync('git', ['merge', '--no-edit', 'main'], { cwd: worktree.path }).status, 1);
	writeFileSync(join(worktree.path, 'README.md'), '# base\n两边都保留\n');
	commitIn(worktree.path, 'README.md', '# base\n两边都保留\n', 'child resolve conflict');
	rmSync(verifyMarker, { force: true });
	await hubStore.transition(child.id, 'reported', {
		result: { outcome: 'done', did: '子解冲突', how: 'h', pitfalls: [], tools: [], evidence: [] },
	});
	const childVerifyWait = await hubAccept.acceptTask(child.id, { sessionId: 'web-parent', kind: 'main' });
	assert.equal(childVerifyWait.status, 'waiting');
	assert.equal(childVerifyWait.waitingFor?.action, 'answer');
	const [verifyRequest] = await hubDecisions.batchRequests(childVerifyWait.waitingFor.ref);
	assert.ok(verifyRequest?.options?.some((option) => option.id === 'manual'));
	await flow.answerDecisions({ ids: [verifyRequest.id], optionIds: ['manual'] }, { sessionId: 'web-parent', kind: 'user', role: 'main' });
	const childManual = await hubStore.getTask(child.id);
	assert.equal(childManual.status, 'waiting');
	assert.equal(childManual.waitingFor?.by, 'user');
	assert.equal(childManual.waitingFor?.action, 'decide');
	assert.match(childManual.waitingFor?.reason ?? '', /验证未通过，等人工处理/);
	const parentStillWait = await hubStore.getTask(parent.id);
	assert.equal(parentStillWait.status, 'waiting');
	assert.equal(parentStillWait.waitingFor?.ref, child.id);

	// 修好验证条件后由直接派发会话显式重验子任务：子 done 后父自动解除等待、合并回收。
	writeFileSync(verifyMarker, 'ok\n');
	const childDone = await hubAccept.acceptTask(child.id, { sessionId: 'web-parent', kind: 'main' });
	assert.equal(childDone.status, 'done');
	assert.equal(childDone.closingPending?.manual, undefined);
	const parentDone = await hubStore.getTask(parent.id);
	assert.equal(parentDone.status, 'done', '子任务 manual 重验成功出口必须放行指定父等待，不能等额外验父/重启');
	assert.equal(parentDone.waitingFor, null);
	assert.equal(parentDone.closingPending?.delegation, undefined);
	assert.match(readFileSync(join(repo, 'README.md'), 'utf8'), /两边都保留/);
	assert.equal(existsSync(worktree.path), false, '父任务完成后回收树');
	assert.equal(starts.length, 1, '全程没有重复派工');
	assert.equal(archived.filter((sessionId) => sessionId === child.sessionId).length, 1);
	assert.equal(archived.filter((sessionId) => sessionId === `s-${parent.id}`).length, 1);

	// 重入验子/验父不再推进会重复归档或改事件。
	const parentEvents = (await hubStore.getTaskEvents(parent.id)).length;
	const childEvents = (await hubStore.getTaskEvents(child.id)).length;
	await hubAccept.acceptTask(child.id, { sessionId: 'web-parent', kind: 'main' });
	await hubAccept.acceptTask(parent.id, { sessionId: 'web-parent', kind: 'main' });
	assert.equal((await hubStore.getTaskEvents(child.id)).length, childEvents);
	assert.equal((await hubStore.getTaskEvents(parent.id)).length, parentEvents);
	assert.equal(archived.length, 2);
});

await ok('合并冲突回退：冲突任务显式挂回 develop 步，步骤终态只看显式 doneAt/cancelledAt', async () => {
	const plan = await hubPlans.createPlan({ goal: '冲突回退', delivery: 'git' });
	// P3 显式清单：步骤状态只看显式时间字段；spawn 不改计划结构（只写任务归属）。
	await hubPlans.updatePlan(plan.id, { step: 'develop', note: '回退解冲突' });

	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	// 这个用例需要 registry 把 intoWorktree 原样回显；上面的闭环用例为了模拟
	// 「解冲突子任务和父任务共用一棵树」把 worktreeId 写死了。
	hubContracts.initHub({
		registry: {
			start: async (options) => ({
				id: 'hub:conflict',
				sessionId: 's-conflict-reopen',
				worktreeId: options.worktreeId ?? null,
				busy: false,
				async prompt() {},
				async abort() {},
				setHubLocked() {},
				on() {
					return () => {};
				},
			}),
			open: async () => {
				throw new Error('不应重开');
			},
			find: () => undefined,
		},
		wire() {},
		readCard: async () => ({ id: 'agent-wt', kind: 'domain', tools: ['read', 'edit'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-wt', kind: 'domain', tools: ['read', 'edit'] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'workspace', kind: 'git', readonly: false, root: repo }),
		isGitWorkspace: async () => true,
		isWriteTool: () => true,
		isApprovalPending: () => false,
		emit() {},
	});
	const result = await hubSpawn.spawnTask(
		{ planId: plan.id, stepId: 'develop' },
		{
			goal: '把 base 合进当前分支，解冲突，跑测试并 commit',
			agent: 'agent-wt',
			delivery: 'git',
			stage: 'develop',
			intoWorktree: worktree.id,
		},
		{ sessionId: 'web-parent', taskId: null, workspaceId: 'workspace' },
	);
	assert.equal(result.isolation.mode, 'worktree');
	assert.equal(result.worktreeId, worktree.id);
	const task = await hubStore.getTask(result.taskId);
	assert.equal(task.worktreeId, worktree.id, '冲突任务要落在原开发树');
	assert.equal(task.stage, 'develop');
	assert.equal(task.planId, plan.id);
	assert.equal(task.stepId, 'develop', '挂回 develop 步：改任务归属，不改计划状态');
	assert.match(renderStatus([task]), new RegExp(`worktree=${worktree.id}`));
	// spawn 只写任务，不写计划（计划只有一个写者）：读的时候只投影任务归属，
	// 步骤状态仍由显式 doneAt/cancelledAt 回答（pending）。
	const reloaded = await hubPlans.getPlan(plan.id);
	const step = reloaded.steps.find((item) => item.id === 'develop');
	assert.deepEqual(step.taskIds, [result.taskId], '归属在任务侧，读时投影到这一步');
	assert.equal(step.status, 'pending', '没写 doneAt/cancelledAt 就是 pending（不从任务派生）');
	assert.equal(reloaded.status, 'active');
	assert.equal(step.note, '回退解冲突');
	// merge 冲突只记 note；develop 的显式动作仍可独立写 doneAt。
	const noted = await updatePlan(plan.id, { step: 'merge', note: 'PR 冲突：重开 develop 解冲突' });
	assert.equal(noted.steps.find((item) => item.id === 'merge').status, 'pending');
	assert.match(noted.steps.find((item) => item.id === 'merge').note, /PR 冲突/);
	const done = await hubPlans.cancelStep(plan.id, 'develop', { reason: '换方案' });
	assert.equal(done.steps.find((item) => item.id === 'develop').status, 'cancelled');
	await hubSpawn.cancelTask(result.taskId, { sessionId: 'web-parent' }).catch(() => undefined);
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

/* ------------------------- P7 收尾中途断点恢复（it-0431） ------------------------- */

const sourceRoot = resolve(serverDir, '..');
const runtimeDir = process.env.PI_RUNTIME_DIR;
const tasksDir = join(runtimeDir, 'hub', 'tasks');
const worktreesFile = join(runtimeDir, 'worktrees.json');
const archiveLogFile = join(root, 'archive-reentry.log');

/** 独立进程用的最小 hub deps：只记归档调用（写 archiveLogFile），不碰真实会话。 */
function childHubInitSnippet(archiveLogPath) {
	return `
const { appendFileSync } = await import('node:fs');
const hubContracts = await import(${JSON.stringify(join(sourceRoot, 'server/hub/contracts.ts'))});
hubContracts.initHub({
  registry: {
    start: async () => { throw new Error('不应起新会话'); },
    open: async () => { throw new Error('不应重开会话'); },
    find: () => undefined,
  },
  wire() {},
  readCard: async () => ({ id: 'agent-wt', kind: 'domain', tools: ['read', 'edit'] }),
  listCards: async () => [],
  forkCard: async () => ({ id: 'agent-wt', kind: 'domain', tools: ['read', 'edit'] }),
  countAgents: async () => 1,
  workspaceInfo: () => ({ id: 'workspace', kind: 'git', readonly: false, root: ${JSON.stringify(repo)} }),
  isGitWorkspace: async () => true,
  isWriteTool: () => true,
  isApprovalPending: () => false,
  archiveSession: async (sessionId) => {
    if (${JSON.stringify(archiveLogPath)}) appendFileSync(${JSON.stringify(archiveLogPath)}, sessionId + '\\n');
    return { sessionId, archived: true };
  },
  emit() {},
});
`;
}

function writeChildScript() {
	const scriptPath = join(root, 'recovery-child.mjs');
	const imports = `
const hubStore = await import(${JSON.stringify(join(sourceRoot, 'server/hub/task-store.ts'))});
const hubClosing = await import(${JSON.stringify(join(sourceRoot, 'server/hub/closing.ts'))});
const workspaces = await import(${JSON.stringify(join(sourceRoot, 'server/workspaces.ts'))});
const worktrees = await import(${JSON.stringify(join(sourceRoot, 'server/worktrees.ts'))});
`;
	const body = `
const payload = JSON.parse(process.argv[2]);
${imports}
${childHubInitSnippet(archiveLogFile)}
await workspaces.initWorkspaces();
await worktrees.initWorktrees();
if (payload.mode === 'crash') {
  const steps = hubClosing.DEFAULT_CLOSING_STEPS.map((step) =>
    step.name === 'archive'
      ? {
          name: 'archive',
          async run(ctx) {
            if (payload.afterArchive) await hubContracts.deps().archiveSession?.(ctx.task.sessionId);
            process.exit(77); // 模拟 remove/archive 之后、closed 写入前进程死掉
          },
        }
      : step,
  );
  await hubClosing.runClosing(payload.taskId, { steps });
  process.exit(2);
}
if (payload.mode === 'crash-entry') {
  // 模拟验收写入 closing 标记后、任何收尾步骤开始前进程死掉（早于 freeze/verify）。
  await hubStore.transition(payload.taskId, 'closing', {});
  process.exit(77);
}
if (payload.mode === 'startup') {
  const recovered = await hubStore.recoverInterruptedTasks();
  const auto = await hubStore.autoResumeInterrupted();
  const reconciled = await hubStore.reconcileTasks(undefined, { except: auto.resumed });
  for (const id of reconciled.closing) await hubClosing.runClosing(id);
  const task = await hubStore.getTask(payload.taskId);
  const events = await hubStore.getTaskEvents(payload.taskId);
  console.log('RESULT ' + JSON.stringify({
    reported: recovered.reported,
    stale: recovered.stale,
    resumed: auto.resumed,
    closing: reconciled.closing,
    interrupted: reconciled.interrupted,
    status: task.status,
    closingFlag: task.closing,
    error: task.error,
    waitingFor: task.waitingFor,
    events: events.length,
    kinds: events.map((event) => event.kind),
  }));
  process.exit(0);
}
process.exit(2);
`;
	writeFileSync(scriptPath, body, 'utf8');
	return scriptPath;
}

function runRecoveryChild(scriptPath, payload) {
	const result = spawnSync(process.execPath, [scriptPath, JSON.stringify(payload)], {
		encoding: 'utf8',
		env: { ...process.env, PI_RUNTIME_DIR: runtimeDir },
	});
	return {
		status: result.status,
		stdout: result.stdout ?? '',
		stderr: result.stderr ?? '',
	};
}

function parseChildResult(result, label) {
	const line = result.stdout
		.split('\n')
		.map((item) => item.trim())
		.find((item) => item.startsWith('RESULT '));
	assert.ok(line, `${label} 没有输出 RESULT：${result.stdout}${result.stderr}`);
	return JSON.parse(line.slice('RESULT '.length));
}

function initHubForRecovery() {
	const archived = [];
	hubContracts.initHub({
		registry: { start: async () => undefined, open: async () => undefined, find: () => undefined },
		wire() {},
		readCard: async () => ({ id: 'agent-wt', kind: 'domain', tools: ['read', 'edit'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-wt', kind: 'domain', tools: ['read', 'edit'] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'workspace', kind: 'git', readonly: false, root: repo }),
		isGitWorkspace: async () => true,
		isWriteTool: () => true,
		isApprovalPending: () => false,
		archiveSession: async (sessionId) => {
			archived.push(sessionId);
			return { sessionId, archived: true };
		},
		emit() {},
	});
	return archived;
}

/** 真实 spawnTask 委派用：假会话层只记录起会话 / 首条 prompt / 归档，不碰真实模型。 */
function initHubForSpawnDelegation() {
	const archived = [];
	const starts = [];
	const prompts = [];
	const chats = new Map();
	const makeChat = (sessionId, worktreeId) => {
		const chat = {
			sessionId,
			worktreeId,
			busy: false,
			async prompt(text) {
				prompts.push({ sessionId, text: String(text) });
			},
			async abort() {},
			setHubLocked() {},
			on() {
				return () => {};
			},
			stats: () => ({ usage: 0, toolCalls: 0 }),
			async wake() {},
		};
		chats.set(sessionId, chat);
		return chat;
	};
	hubContracts.initHub({
		registry: {
			start: async (options) => {
				const sessionId = `s-${options.hub.taskId}`;
				const chat = makeChat(sessionId, options.worktreeId ?? null);
				starts.push({ sessionId, taskId: options.hub.taskId, worktreeId: options.worktreeId ?? null });
				return chat;
			},
			open: async (options) => chats.get(options.sessionId) ?? makeChat(options.sessionId, options.worktreeId ?? null),
			find: (sessionId) => chats.get(sessionId),
		},
		wire() {},
		readCard: async () => ({
			id: 'agent-wt',
			kind: 'domain',
			domain: 'general',
			tools: ['read', 'edit', 'bash'],
			status: 'active',
		}),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-wt', kind: 'domain', tools: ['read', 'edit'] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'workspace', kind: 'git', readonly: false, root: repo }),
		isGitWorkspace: async () => true,
		isWriteTool: (name) => ['edit', 'bash'].includes(name),
		isApprovalPending: () => false,
		archiveSession: async (sessionId) => {
			archived.push(sessionId);
			return { sessionId, archived: true };
		},
		emit() {},
	});
	return { archived, starts, prompts };
}

async function reportedWorktreeTask(goal, worktreeId, extra = {}) {
	const task = await hubStore.createTask({
		goal,
		agent: 'agent-wt',
		parent: { sessionId: 'web-parent', taskId: null },
		workspaceId: 'workspace',
		worktreeId,
		delivery: 'git',
		stage: 'merge',
		...extra,
	});
	await hubStore.transition(task.id, 'running', { sessionId: `s-${task.id}` });
	await hubStore.transition(task.id, 'reported', {
		result: { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] },
	});
	return task;
}

function readTaskJsonl(id) {
	return readFileSync(join(tasksDir, `${id}.jsonl`), 'utf8')
		.trim()
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

function makeVerifyPlan(goal, verifyMarker) {
	return hubPlans.createPlan({
		goal,
		delivery: 'git',
		steps: [{ id: 'work', title: '必失败验证', owner: 'worker', verify: `touch ${JSON.stringify(verifyMarker)} && exit 3` }],
	});
}

async function seedBusinessMergeDecision(task, optionIds = ['abandon', 'manual']) {
	const hubDecisions = await import(join(serverDir, 'hub/decisions.ts'));
	await hubStore.transition(task.id, 'closing', {}, Date.now(), { stage: 'merge' });
	const asked = await hubDecisions.askBatch(
		{
			to: 'parent',
			questions: [
				{
					question: '业务确认：这次合并是放弃合并、保留树人工处理，还是继续？',
					options: optionIds.map((id) => ({ id, label: id })),
				},
			],
		},
		{
			sessionId: `s-${task.id}`,
			taskId: task.id,
			agent: task.agent,
			depth: task.depth,
			parentSessionId: 'web-parent',
		},
	);
	await hubStore.transition(task.id, 'waiting', {
		waitingFor: { by: 'main', action: 'answer', ref: asked.batchId },
	});
	return { asked, request: asked.requests[0], batchId: asked.batchId };
}

await ok('业务 abandon 跨 verify 批次/重启仍保树跳过合并：verify retry 不得越权合并删树', async () => {
	const archived = initHubForRecovery();
	const checks = join(root, 'interabandon-checks.log');
	const okMarker = join(root, 'interabandon.ok');
	rmSync(checks, { force: true });
	rmSync(okMarker, { force: true });
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'abandon-unique.txt', 'keep me\n', 'feature commit');
	const headBefore = git(repo, ['rev-parse', 'HEAD']);
	const plan = await hubPlans.createPlan({
		goal: 'business abandon across verify batch',
		delivery: 'git',
		steps: [
			{
				id: 'work',
				title: 'work',
				owner: 'worker',
				verify: `printf x >> ${JSON.stringify(checks)}; test -f ${JSON.stringify(okMarker)}`,
			},
		],
	});
	const task = await reportedWorktreeTask('业务 abandon 跨批次', worktree.id, {
		planId: plan.id,
		stepId: 'work',
		stage: 'merge',
	});
	const flow = await import(join(serverDir, 'hub/decisions-flow.ts'));
	const decision = await seedBusinessMergeDecision(task, ['abandon', 'manual', 'retry']);
	await flow.answerDecisions({ ids: [decision.request.id], optionIds: ['abandon'] }, { sessionId: 'web-parent', kind: 'agent' });
	const afterAbandon = await hubStore.getTask(task.id);
	assert.equal(afterAbandon.status, 'waiting', 'verify 先失败挂第二张卡');
	assert.equal(afterAbandon.closing, true);
	assert.equal(afterAbandon.waitingFor?.action, 'answer');
	assert.notEqual(afterAbandon.waitingFor?.ref, decision.batchId, '新卡属于 verify，不是合并业务卡');
	const verifyBatchId = afterAbandon.waitingFor?.ref;
	assert.ok(verifyBatchId);
	assert.equal(afterAbandon.result?.did, 'x', '原报告保留');
	assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore, '尚未合并');
	assert.equal(existsSync(worktree.path), true, '树保留');
	assert.notEqual(spawnSync('git', ['merge-base', '--is-ancestor', worktree.branch, 'HEAD'], { cwd: repo }).status, 0, '分支未合');
	assert.equal(archived.filter((sessionId) => sessionId === `s-${task.id}`).length, 0);

	// 模拟重启：未消费的 merge=abandon 选择必须从任务日志恢复，仍只认 verify 新卡的答案。
	await hubStore.reloadTasks();
	const afterRestart = await hubStore.getTask(task.id);
	assert.equal(afterRestart.status, 'waiting');
	assert.equal(afterRestart.waitingFor?.ref, verifyBatchId);
	assert.deepEqual(afterRestart.closingPending?.picks?.merge?.optionIds, ['abandon'], '未消费业务选择跨重启保留');

	// 错批次/重入直接驱动不得清等待或推进。
	const beforeEvents = (await hubStore.getTaskEvents(task.id)).length;
	await hubClosing.runClosing(task.id, { answerBatchId: 'wrong-batch', answer: { optionIds: ['manual'] } });
	assert.equal((await hubStore.getTask(task.id)).status, 'waiting');
	assert.equal((await hubStore.getTaskEvents(task.id)).length, beforeEvents, '错批次不写事件');

	writeFileSync(okMarker, 'ok\n');
	const verifyRequests = await (await import(join(serverDir, 'hub/decisions.ts'))).batchRequests(verifyBatchId);
	await flow.answerDecisions({ ids: [verifyRequests[0].id], optionIds: ['retry'] }, { sessionId: 'web-parent', kind: 'agent' });
	const done = await hubStore.getTask(task.id);
	assert.equal(done.status, 'done', 'verify retry 后仍按已答 abandon 跳过合并并完成');
	assert.equal(done.error, null);
	assert.equal(done.result?.did, 'x', '原报告保留');
	assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore, '放弃合并不动主工作区 HEAD');
	assert.notEqual(spawnSync('git', ['merge-base', '--is-ancestor', worktree.branch, 'HEAD'], { cwd: repo }).status, 0, '分支不能成为祖先');
	assert.equal(existsSync(worktree.path), true, '放弃合并必须保留 worktree');
	assert.notEqual(worktrees.getWorktree(worktree.id)?.state, 'removed', '注册表不能标 removed');
	assert.equal(existsSync(join(repo, 'abandon-unique.txt')), false, '开发提交不能进主工作区');
	const archiveCount = archived.filter((sessionId) => sessionId === `s-${task.id}`).length;
	assert.equal(archiveCount, 1, '完成后归档一次');
	const doneEvents = (await hubStore.getTaskEvents(task.id)).length;
	// 重复回答同一批：拒绝且不重复推进/归档。
	await assert.rejects(
		() => flow.answerDecisions({ ids: [verifyRequests[0].id], optionIds: ['retry'] }, { sessionId: 'web-parent', kind: 'agent' }),
	);
	assert.equal((await hubStore.getTask(task.id)).status, 'done');
	assert.equal((await hubStore.getTaskEvents(task.id)).length, doneEvents, '重复回答不写事件');
	assert.equal(archived.filter((sessionId) => sessionId === `s-${task.id}`).length, archiveCount, '重复回答不重复归档');
});

await ok('业务 manual 跨 verify 批次仍等人工：verify retry 不自动合并；直接验收处理完才收尾', async () => {
	const archived = initHubForRecovery();
	const okMarker = join(root, 'intermanual.ok');
	rmSync(okMarker, { force: true });
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'README.md', '# base\nworktree manual\n', 'worktree manual edit');
	commitIn(worktree.path, 'manual-unique.txt', 'feature\n', 'worktree feature');
	commitIn(repo, 'README.md', '# base\nmain manual\n', 'main manual edit');
	const headBefore = git(repo, ['rev-parse', 'HEAD']);
	const plan = await hubPlans.createPlan({
		goal: 'business manual across verify batch',
		delivery: 'git',
		steps: [{ id: 'work', title: 'work', owner: 'worker', verify: `test -f ${JSON.stringify(okMarker)}` }],
	});
	const task = await reportedWorktreeTask('业务 manual 跨批次', worktree.id, {
		planId: plan.id,
		stepId: 'work',
		stage: 'merge',
	});
	const flow = await import(join(serverDir, 'hub/decisions-flow.ts'));
	const decision = await seedBusinessMergeDecision(task, ['abandon', 'manual', 'retry']);
	await flow.answerDecisions({ ids: [decision.request.id], optionIds: ['manual'] }, { sessionId: 'web-parent', kind: 'agent' });
	const afterManualPick = await hubStore.getTask(task.id);
	assert.equal(afterManualPick.status, 'waiting');
	assert.notEqual(afterManualPick.waitingFor?.ref, decision.batchId, 'verify 先失败挂第二张卡');
	const verifyBatchId = afterManualPick.waitingFor?.ref;
	assert.ok(verifyBatchId);
	assert.equal(afterManualPick.result?.did, 'x');
	assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore);

	// 人工解完冲突、修好验证条件后答 verify retry：不得自动合并，必须停在 merge 的人工等待。
	commitIn(worktree.path, 'README.md', '# base\nmain manual\n', 'resolve conflict by hand');
	writeFileSync(okMarker, 'ok\n');
	await hubStore.reloadTasks();
	const verifyRequests = await (await import(join(serverDir, 'hub/decisions.ts'))).batchRequests(verifyBatchId);
	await flow.answerDecisions({ ids: [verifyRequests[0].id], optionIds: ['retry'] }, { sessionId: 'web-parent', kind: 'agent' });
	const manualWait = await hubStore.getTask(task.id);
	assert.equal(manualWait.status, 'waiting', 'manual 不得因另张卡 retry 自动解除');
	assert.equal(manualWait.closing, true);
	assert.equal(manualWait.waitingFor?.by, 'user');
	assert.equal(manualWait.waitingFor?.action, 'decide');
	assert.match(manualWait.waitingFor?.reason ?? '', /merge 冲突待人工处理/);
	assert.equal(manualWait.result?.did, 'x', '人工等待保留原报告');
	assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore, '还没合并主工作区');
	assert.notEqual(spawnSync('git', ['merge-base', '--is-ancestor', worktree.branch, 'HEAD'], { cwd: repo }).status, 0);
	assert.equal(existsSync(worktree.path), true);
	assert.equal(existsSync(join(repo, 'manual-unique.txt')), false);
	assert.equal(archived.filter((sessionId) => sessionId === `s-${task.id}`).length, 0);

	// 普通发话不能清掉人工等待/原报告。
	const beforeSend = await hubStore.getTask(task.id);
	const beforeSendEvents = (await hubStore.getTaskEvents(task.id)).length;
	const sendError = await hubSpawn.sendToTask({ task: task.id, text: 'manual done?' }, { sessionId: 'web-parent', kind: 'main' })
		.then(() => null)
		.catch((error) => error);
	assert.equal(sendError?.code, 'E_STATE');
	const afterSend = await hubStore.getTask(task.id);
	assert.equal(afterSend.status, 'waiting');
	assert.deepEqual(afterSend.waitingFor, beforeSend.waitingFor);
	assert.equal(afterSend.result?.did, beforeSend.result?.did);
	assert.equal((await hubStore.getTaskEvents(task.id)).length, beforeSendEvents);

	// 只有直接派发会话的显式重新验收才重跑 merge，合入后回收树并归档一次（真实 hub_accept 工具入口）。
	const hubTools = await import(join(serverDir, 'hub-tools.ts'));
	const acceptTool = hubTools
		.createHubTools({ sessionId: 'web-parent', cardKind: 'orchestrator' })
		.find((tool) => tool.name === 'hub_accept');
	const acceptReceipt = (await acceptTool.execute('manual-reaccept', { task: task.id, decision: 'accept' })).content[0].text;
	assert.match(acceptReceipt, /done/, '工具回执如实说已收尾');
	const done = await hubStore.getTask(task.id);
	assert.equal(done.status, 'done');
	assert.equal(done.result?.did, 'x');
	assert.equal(spawnSync('git', ['merge-base', '--is-ancestor', worktree.branch, 'HEAD'], { cwd: repo }).status, 0, '分支已合入主工作区');
	assert.equal(existsSync(join(repo, 'manual-unique.txt')), true, '人工处理后合并结果进主工作区');
	assert.equal(existsSync(worktree.path), false, '合过后回收树');
	assert.equal(worktrees.getWorktree(worktree.id)?.state, 'removed');
	assert.equal(archived.filter((sessionId) => sessionId === `s-${task.id}`).length, 1);
	const doneEvents = (await hubStore.getTaskEvents(task.id)).length;
	const againReceipt = (await acceptTool.execute('manual-reaccept-again', { task: task.id, decision: 'accept' })).content[0].text;
	assert.match(againReceipt, /done/);
	assert.equal((await hubStore.getTaskEvents(task.id)).length, doneEvents, '重入验收不重复推进');
	assert.equal(archived.filter((sessionId) => sessionId === `s-${task.id}`).length, 1);
});

await ok('验证失败选 manual：等人工修复后直接验收重验成功，develop 只验证不合树', async () => {
	const archived = initHubForRecovery();
	const okMarker = join(root, 'devmanual.ok');
	rmSync(okMarker, { force: true });
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'devmanual.txt', 'dev\n', 'devmanual commit');
	const headBefore = git(repo, ['rev-parse', 'HEAD']);
	const plan = await hubPlans.createPlan({
		goal: 'develop verify manual',
		delivery: 'git',
		steps: [{ id: 'work', title: 'work', owner: 'worker', verify: `test -f ${JSON.stringify(okMarker)}` }],
	});
	const task = await reportedWorktreeTask('验证 manual 修复后重验', worktree.id, {
		planId: plan.id,
		stepId: 'work',
		stage: 'develop',
	});
	const hubTools = await import(join(serverDir, 'hub-tools.ts'));
	const flow = await import(join(serverDir, 'hub/decisions-flow.ts'));
	const acceptTool = hubTools
		.createHubTools({ sessionId: 'web-parent', cardKind: 'orchestrator' })
		.find((tool) => tool.name === 'hub_accept');
	const firstReceipt = (await acceptTool.execute('devmanual-first', { task: task.id, decision: 'accept' })).content[0].text;
	assert.match(firstReceipt, /waiting/);
	const firstWait = await hubStore.getTask(task.id);
	assert.equal(firstWait.status, 'waiting');
	assert.equal(firstWait.waitingFor?.action, 'answer');
	const hubDecisions = await import(join(serverDir, 'hub/decisions.ts'));
	const [verifyRequest] = await hubDecisions.batchRequests(firstWait.waitingFor.ref);
	await flow.answerDecisions({ ids: [verifyRequest.id], optionIds: ['manual'] }, { sessionId: 'web-parent', kind: 'agent' });
	const manualWait = await hubStore.getTask(task.id);
	assert.equal(manualWait.status, 'waiting');
	assert.equal(manualWait.waitingFor?.by, 'user');
	assert.equal(manualWait.waitingFor?.action, 'decide');
	assert.match(manualWait.waitingFor?.reason ?? '', /验证未通过，等人工处理/);
	assert.equal(manualWait.result?.did, 'x');
	assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore);
	assert.equal(existsSync(worktree.path), true);
	assert.equal(archived.filter((sessionId) => sessionId === `s-${task.id}`).length, 0);

	// 人工补齐验证条件后直接验收：verify 正常重跑，develop 不合并、保留开发树（真实工具入口）。
	writeFileSync(okMarker, 'ok\n');
	const fixReceipt = (await acceptTool.execute('devmanual-reaccept', { task: task.id, decision: 'accept' })).content[0].text;
	assert.match(fixReceipt, /done/);
	const done = await hubStore.getTask(task.id);
	assert.equal(done.status, 'done');
	assert.equal(done.error, null);
	assert.equal(done.result?.did, 'x');
	assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore, 'develop 不合树、主分支 HEAD 不变');
	assert.notEqual(spawnSync('git', ['merge-base', '--is-ancestor', worktree.branch, 'HEAD'], { cwd: repo }).status, 0);
	assert.equal(existsSync(worktree.path), true, 'develop 开发树保留');
	assert.notEqual(worktrees.getWorktree(worktree.id)?.state, 'removed');
	assert.equal(existsSync(join(repo, 'devmanual.txt')), false);
	assert.equal(archived.filter((sessionId) => sessionId === `s-${task.id}`).length, 1);
});

await ok('verify 自己的 abandon 正常落 failed（分步绑定不把 verify 的放弃推给 merge）', async () => {
	const archived = initHubForRecovery();
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'verify-abandon.txt', 'x\n', 'verify abandon commit');
	const plan = await hubPlans.createPlan({
		goal: 'verify abandon plan',
		delivery: 'git',
		steps: [{ id: 'work', title: 'work', owner: 'worker', verify: 'exit 3' }],
	});
	const task = await reportedWorktreeTask('verify 选择放弃', worktree.id, { planId: plan.id, stepId: 'work' });
	const waiting = await hubClosing.runClosing(task.id, { steps: hubClosing.DEFAULT_CLOSING_STEPS });
	assert.equal(waiting.status, 'waiting');
	const events = await hubStore.getTaskEvents(task.id);
	assert.equal(events.filter((event) => event.kind === 'closing').at(-1)?.stage, 'verify');
	const hubDecisions = await import(join(serverDir, 'hub/decisions.ts'));
	const flow = await import(join(serverDir, 'hub/decisions-flow.ts'));
	const [request] = await hubDecisions.batchRequests(waiting.waitingFor.ref);
	await flow.answerDecisions({ ids: [request.id], optionIds: ['abandon'] }, { sessionId: 'web-parent', kind: 'agent' });
	const failed = await hubStore.getTask(task.id);
	assert.equal(failed.status, 'failed');
	assert.match(failed.error ?? '', /验证未通过，按用户选择放弃/);
	assert.equal(existsSync(worktree.path), true, 'verify 放弃也不删树');
	assert.equal(archived.includes(`s-${task.id}`), false, '失败不归档当完成');
});

await ok('develop 首次 verify 失败选 retry：只重验成功，不凭 options.answer 自动 merge/删开发树', async () => {
	const archived = initHubForRecovery();
	const verifyMarker = join(root, 'develop-retry-verify.marker');
	rmSync(verifyMarker, { force: true });
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'develop-retry.txt', 'dev\n', 'develop retry commit');
	const headBefore = git(repo, ['rev-parse', 'HEAD']);
	const verifyCmd = `if [ -f ${JSON.stringify(verifyMarker)} ]; then exit 0; else touch ${JSON.stringify(verifyMarker)}; exit 1; fi`;
	const plan = await hubPlans.createPlan({
		goal: 'develop verify retry plan',
		delivery: 'git',
		steps: [{ id: 'work', title: 'work', owner: 'worker', verify: verifyCmd }],
	});
	const task = await reportedWorktreeTask('develop 重试验证', worktree.id, {
		planId: plan.id,
		stepId: 'work',
		stage: 'develop',
	});
	const waiting = await hubClosing.runClosing(task.id, { steps: hubClosing.DEFAULT_CLOSING_STEPS });
	assert.equal(waiting.status, 'waiting');
	assert.equal(waiting.waitingFor?.action, 'answer');
	assert.equal(existsSync(verifyMarker), true, '首次 verify 应真实运行并失败');
	const events = await hubStore.getTaskEvents(task.id);
	assert.equal(events.filter((event) => event.kind === 'closing').at(-1)?.stage, 'verify', '决策绑定在 verify，不是 merge');
	const hubDecisions = await import(join(serverDir, 'hub/decisions.ts'));
	const flow = await import(join(serverDir, 'hub/decisions-flow.ts'));
	const [request] = await hubDecisions.batchRequests(waiting.waitingFor.ref);
	assert.ok(request.options.some((option) => option.id === 'retry'), '验证失败卡要有 retry');
	await flow.answerDecisions({ ids: [request.id], optionIds: ['retry'] }, { sessionId: 'web-parent', kind: 'agent' });
	const done = await hubStore.getTask(task.id);
	assert.equal(done.status, 'done', 'verify retry 通过后正常收尾');
	assert.equal(done.error, null);
	assert.equal(existsSync(worktree.path), true, 'develop 任务不自动合并，开发树必须保留');
	assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore, '主分支 HEAD 不变（没有误 merge）');
	assert.equal(git(repo, ['status', '--porcelain']), '', '主工作区干净、无合并残留');
	assert.notEqual(
		spawnSync('git', ['merge-base', '--is-ancestor', worktree.branch, 'HEAD'], { cwd: repo }).status,
		0,
		'develop 分支没有被合进主工作区',
	);
	assert.equal(existsSync(join(repo, 'develop-retry.txt')), false, '开发提交没有进主工作区');
	assert.ok(archived.includes(`s-${task.id}`), '收尾归档一次（但 remove 保留树）');
});

await ok('迁移旧 closing merge 决策（dd2835c 形态）+ 真实 Git：abandon 保树跳过合并，verify 不误判', async () => {
	const archived = initHubForRecovery();
	const verifyMarker = join(root, 'legacy-abandon-verify.marker');
	rmSync(verifyMarker, { force: true });
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'README.md', '# base\nlegacy worktree conflict\n', 'legacy worktree conflict');
	commitIn(repo, 'README.md', '# base\nlegacy main conflict\n', 'legacy main conflict');
	const headBefore = git(repo, ['rev-parse', 'HEAD']);
	const plan = await hubPlans.createPlan({
		goal: 'legacy merge abandon plan',
		delivery: 'git',
		steps: [{ id: 'work', title: 'work', owner: 'worker', verify: `touch ${JSON.stringify(verifyMarker)}` }],
	});
	const id = 't-wt-legacy-abandon';
	const hubDecisions = await import(join(serverDir, 'hub/decisions.ts'));
	const flow = await import(join(serverDir, 'hub/decisions-flow.ts'));
	const asked = await hubDecisions.askBatch(
		{
			to: 'parent',
			questions: [
				{
					question: '合并冲突怎么处理？',
					options: [
						{ id: 'delegate', label: '委托' },
						{ id: 'manual', label: '人工' },
						{ id: 'abandon', label: '放弃合并（保树）' },
					],
				},
			],
		},
		{ sessionId: `s-${id}`, taskId: id, agent: 'agent-wt', depth: 1, parentSessionId: 'web-parent' },
	);
	const now = Date.now();
	const legacyEvents = [
		{
			kind: 'created',
			at: now - 5_000,
			by: 'system',
			ref: 'created',
			id,
			goal: '旧任务 merge 放弃',
			agent: 'agent-wt',
			parent: { sessionId: 'web-parent', taskId: null, agent: 'main' },
			parentSessionId: 'web-parent',
			depth: 1,
			sessionId: `s-${id}`,
			delivery: 'git',
			stage: 'merge',
			planId: plan.id,
			stepId: 'work',
			worktreeId: worktree.id,
			workspaceId: 'workspace',
		},
		{ kind: 'started', at: now - 4_900, by: 'system', sessionId: `s-${id}` },
		{ kind: 'reported', at: now - 4_000, by: 'worker', outcome: 'done', did: '旧稿', how: 'h', pitfalls: [], tools: [], evidence: [] },
		{ kind: 'closing', at: now - 3_000, by: 'system', stage: 'merge' },
		{
			kind: 'patched',
			at: now - 2_000,
			by: 'system',
			fields: { waitingOn: { kind: 'decision', owner: 'main', ref: asked.batchId, since: now - 2_000 } },
		},
	];
	mkdirSync(tasksDir, { recursive: true });
	writeFileSync(join(tasksDir, `${id}.jsonl`), `${legacyEvents.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
	const migration = spawnSync(
		process.execPath,
		[join(sourceRoot, 'scripts/migrate-hub-minimal-tasks.mjs'), '--runtime', runtimeDir, '--yes'],
		{ encoding: 'utf8', env: { ...process.env } },
	);
	assert.equal(migration.status, 0, `${migration.stdout ?? ''}${migration.stderr ?? ''}`);
	await hubStore.reloadTasks();
	const migrated = await hubStore.getTask(id);
	assert.equal(migrated.status, 'waiting');
	assert.equal(migrated.closing, true);
	assert.deepEqual(migrated.waitingFor, { by: 'main', action: 'answer', ref: asked.batchId, since: now - 2_000 });
	const closingStage = (await hubStore.getTaskEvents(id)).filter((event) => event.kind === 'closing').at(-1)?.stage;
	assert.equal(closingStage, 'merge', '旧 closing.step=merge 被保留作为发问步骤绑定');

	await flow.answerDecisions({ ids: [asked.requests[0].id], optionIds: ['abandon'] }, { sessionId: 'web-parent', kind: 'agent' });
	const done = await hubStore.getTask(id);
	assert.equal(done.status, 'done', '迁来的旧任务也应保树跳过合并并完成');
	assert.equal(done.error, null);
	assert.equal(existsSync(worktree.path), true, '旧任务放弃合并也保留树');
	assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore, '主工作区不前进');
	assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), '# base\nlegacy main conflict\n');
	assert.equal(existsSync(verifyMarker), true, 'verify 命令正常跑过（不是被同名 abandon 判 failed）');
	assert.ok(archived.includes(`s-${id}`), '完成后归档一次');
});

await ok('P7 中途断点：旧 t-legacy-removed 迁后凭证不足不猜成功，转 waiting(main,decide) 人工核对', async () => {
	const archived = initHubForRecovery();
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'legacy-removed.txt', 'old\n', 'legacy removed feature');
	const merged = await worktrees.mergeWorktree(worktree.id);
	assert.equal(merged.status, 'merged');
	await worktrees.removeWorktree(worktree.id);
	assert.equal(worktrees.getWorktree(worktree.id)?.state, 'removed');
	assert.equal(worktrees.getWorktree(worktree.id)?.removedBy, 'explicit');
	const legacyEvents = [
		{ by: 'system', at: 1797420616219, kind: 'created', id: 't-legacy-removed', goal: 'check', agent: 'agent-wt', parent: { sessionId: 'web-main', taskId: null, agent: 'main' }, parentSessionId: 'web-main', isolation: { mode: 'shared', write: false }, depth: 1, worktreeId: worktree.id, delivery: 'git', stage: 'merge' },
		{ by: 'system', at: 1797420616319, kind: 'started', sessionId: 's-legacy-removed' },
		{ by: 'worker', at: 1797420616419, kind: 'reported', outcome: 'done', did: 'old report', how: 'test', pitfalls: [], tools: [], evidence: [] },
		{ by: 'system', at: 1797420616519, kind: 'closing', stage: 'merge' },
		{ kind: 'patched', by: 'system', at: 1797420700000, fields: { closing: { step: 'archive', retries: 0, data: { mergeCommit: merged.commit, remove: 'removed' } } } },
	];
	mkdirSync(tasksDir, { recursive: true });
	writeFileSync(join(tasksDir, 't-legacy-removed.jsonl'), legacyEvents.map((event) => JSON.stringify(event)).join('\n') + '\n', 'utf8');
	const migration = spawnSync(
		process.execPath,
		[join(sourceRoot, 'scripts/migrate-hub-minimal-tasks.mjs'), '--runtime', runtimeDir, '--yes'],
		{ encoding: 'utf8', env: { ...process.env } },
	);
	assert.equal(migration.status, 0, `${migration.stdout ?? ''}${migration.stderr ?? ''}`);
	await hubStore.reloadTasks();
	const before = await hubStore.getTask('t-legacy-removed');
	assert.equal(before.status, 'running');
	assert.equal(before.closing, true, '迁移后旧收尾是 running+closing');
	assert.equal(before.waitingFor, null);

	const beforeHead = git(repo, ['rev-parse', 'HEAD']);
	const recovered = await hubStore.recoverInterruptedTasks();
	const auto = await hubStore.autoResumeInterrupted();
	const reconciled = await hubStore.reconcileTasks(undefined, { except: auto.resumed });
	assert.ok(reconciled.closing.includes('t-legacy-removed'), '收尾对账接手');
	for (const id of reconciled.closing) await hubClosing.runClosing(id);
	const after = await hubStore.getTask('t-legacy-removed');
	assert.equal(after.status, 'waiting', `旧迁移没有步骤凭据，不能猜 done/failed（实际 ${after.status}/${after.error}）`);
	assert.equal(after.closing, true, '人工核对等待仍保留 closing 标记');
	assert.equal(after.waitingFor?.by, 'main');
	assert.equal(after.waitingFor?.action, 'decide');
	assert.match(after.waitingFor?.reason ?? '', /人工核对/);
	assert.match(after.error ?? '', /缺少本任务已完成步骤凭据/);
	assert.deepEqual(archived, [], '凭证不足不能归档当完成');
	assert.equal(git(repo, ['rev-parse', 'HEAD']), beforeHead, '不重复合并主工作区');
	assert.equal(recovered.reported.includes('t-legacy-removed'), false, 'closing 不归启动补报');

	// 重复启动：人工核对等待不被推进，不改等待、不写事件、不再归档。
	const eventsBefore = (await hubStore.getTaskEvents('t-legacy-removed')).length;
	const reconciledAgain = await hubStore.reconcileTasks();
	assert.equal(reconciledAgain.closing.includes('t-legacy-removed'), false);
	assert.equal((await hubStore.getTask('t-legacy-removed')).waitingFor?.by, 'main');
	assert.equal((await hubStore.getTaskEvents('t-legacy-removed')).length, eventsBefore);
	assert.deepEqual(archived, []);
});

await ok('P7 首次验收：缺树+分支已是祖先+必失败 verify 不跳过验证、不直接 done，转 waiting 人工核对', async () => {
	const archived = initHubForRecovery();
	const verifyMarker = join(root, 'first-accept-verify.marker');
	rmSync(verifyMarker, { force: true });
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	// 从 HEAD 新建、没有任何新提交：分支天然是主工作区 HEAD 祖先，最容易被误判“已合过”。
	assert.equal(git(repo, ['merge-base', '--is-ancestor', worktree.branch, 'HEAD']), '');
	await worktrees.removeWorktree(worktree.id);
	const plan = await makeVerifyPlan('首次验收缺树', verifyMarker);
	const task = await reportedWorktreeTask('首次验收缺树', worktree.id, { planId: plan.id, stepId: 'work' });
	const hubAccept = await import(join(serverDir, 'hub/accept.ts'));
	const waiting = await hubAccept.acceptTask(task.id, { sessionId: 'web-parent' });
	assert.equal(waiting.status, 'waiting', '首次验收不能直接 done');
	assert.equal(waiting.closing, true);
	assert.equal(waiting.waitingFor?.by, 'main');
	assert.equal(waiting.waitingFor?.action, 'decide');
	assert.match(waiting.waitingFor?.reason ?? '', /人工核对/);
	assert.match(waiting.error ?? '', /不是中断恢复入口/);
	assert.equal(existsSync(verifyMarker), false, '绝不能跳过 verify/证据步骤');
	assert.deepEqual(archived, [], '首次验收缺树不能归档当完成');
});

await ok('P7 收尾入口中断早于 verify：已有 closing 但无步骤凭据，缺树+分支祖先也停 waiting 人工核对', async () => {
	initHubForRecovery();
	rmSync(archiveLogFile, { force: true });
	const verifyMarker = join(root, 'entry-before-verify.marker');
	rmSync(verifyMarker, { force: true });
	const child = writeChildScript();
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	assert.equal(git(repo, ['merge-base', '--is-ancestor', worktree.branch, 'HEAD']), '');
	const plan = await makeVerifyPlan('收尾入口早于 verify', verifyMarker);
	const task = await reportedWorktreeTask('收尾入口早于 verify', worktree.id, { planId: plan.id, stepId: 'work' });
	const crash = runRecoveryChild(child, { mode: 'crash-entry', taskId: task.id });
	assert.equal(crash.status, 77, `应停在 closing 入口、verify 之前：${crash.stdout}${crash.stderr}`);
	// 中断现场已有 closing（running+closing），但没有 freeze/verify/evidence/merge/remove 任何完成凭据。
	const crashedBefore = readTaskJsonl(task.id);
	assert.ok(crashedBefore.some((event) => event.kind === 'closing'));
	assert.equal(
		crashedBefore.some((event) => event.kind === 'closing' && typeof event.ref === 'string' && event.ref.startsWith('closing-step:done:')),
		false,
		'入口中断不应产生步骤完成凭据',
	);
	await worktrees.removeWorktree(worktree.id);

	const first = runRecoveryChild(child, { mode: 'startup', taskId: task.id });
	assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);
	const firstResult = parseChildResult(first, 'entry-before-verify startup');
	assert.equal(firstResult.status, 'waiting');
	assert.equal(firstResult.closingFlag, true);
	assert.equal(firstResult.waitingFor?.by, 'main');
	assert.equal(firstResult.waitingFor?.action, 'decide');
	assert.match(firstResult.waitingFor?.reason ?? '', /人工核对/);
	assert.match(firstResult.error ?? '', /缺少本任务已完成步骤凭据/);
	assert.equal(existsSync(verifyMarker), false, '中断早于 verify 也不能跳过验证');
	assert.equal(existsSync(archiveLogFile), false, '不能归档当完成');

	const second = runRecoveryChild(child, { mode: 'startup', taskId: task.id });
	assert.equal(second.status, 0, `${second.stdout}${second.stderr}`);
	const secondResult = parseChildResult(second, 'entry-before-verify second startup');
	assert.equal(secondResult.status, 'waiting');
	assert.equal(secondResult.events, firstResult.events, '重复启动不推进/不写事件');
	assert.equal(secondResult.waitingFor?.by, 'main');
	assert.equal(existsSync(archiveLogFile), false);
});

await ok('P7 正常 remove 后断点：本任务有完整步骤凭据才跳过已完成前缀、补归档落 done，重复启动零副作用', async () => {
	initHubForRecovery();
	rmSync(archiveLogFile, { force: true });
	const child = writeChildScript();
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'crash-before-archive.txt', 'new\n', 'crash before archive');
	const task = await reportedWorktreeTask('新任务 remove 后中断', worktree.id);

	const crash = runRecoveryChild(child, { mode: 'crash', taskId: task.id, afterArchive: false });
	assert.equal(crash.status, 77, `应停在 archive 前：${crash.stdout}${crash.stderr}`);
	// 中断现场：任务日志停在 closing（无 closed），有逐步完成凭据，树已从真实注册表显式移除且分支已合并。
	const crashedEvents = readTaskJsonl(task.id);
	assert.equal(crashedEvents.some((event) => event.kind === 'closed'), false);
	const doneRefs = new Set(
		crashedEvents
			.filter((event) => event.kind === 'closing' && typeof event.ref === 'string' && event.ref.startsWith('closing-step:done:'))
			.map((event) => event.ref.slice('closing-step:done:'.length)),
	);
	for (const name of ['freeze', 'verify', 'evidence', 'merge', 'remove']) {
		assert.ok(doneRefs.has(name), `中断现场应已落盘 ${name} 完成凭据：${JSON.stringify([...doneRefs])}`);
	}
	const registryAfterCrash = JSON.parse(readFileSync(worktreesFile, 'utf8')).worktrees.find((item) => item.id === worktree.id);
	assert.equal(registryAfterCrash?.state, 'removed');
	assert.equal(registryAfterCrash?.removedBy, 'explicit');
	assert.equal(existsSync(worktree.path), false);
	assert.equal(git(repo, ['merge-base', '--is-ancestor', worktree.branch, 'HEAD']), '');
	const headBeforeRestart = git(repo, ['rev-parse', 'HEAD']);
	const removedAtBefore = registryAfterCrash.removedAt;
	assert.equal(existsSync(archiveLogFile), false, '中断点在 archive 之前：归档还没调用');

	const first = runRecoveryChild(child, { mode: 'startup', taskId: task.id });
	assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);
	const firstResult = parseChildResult(first, 'first startup');
	assert.ok(firstResult.closing.includes(task.id), '收尾对账接手');
	assert.equal(firstResult.status, 'done');
	assert.equal(firstResult.closingFlag, false);
	assert.equal(firstResult.error, null);
	assert.equal(firstResult.waitingFor, null);
	assert.equal(git(repo, ['rev-parse', 'HEAD']), headBeforeRestart, '重启不重复合并');
	assert.doesNotMatch(first.stdout, /\[worktrees\] (合并|已经合过|删除|冻结|回收缺失目录|创建)/, '重启不重复合并/删树/冻结');
	const registryAfterRecovery = JSON.parse(readFileSync(worktreesFile, 'utf8')).worktrees.find((item) => item.id === worktree.id);
	assert.equal(registryAfterRecovery?.removedAt, removedAtBefore, '不重复移除（removedAt 不变）');
	assert.deepEqual(readFileSync(archiveLogFile, 'utf8').trim().split('\n'), [`s-${task.id}`], '归档补跑恰好一次');

	// 重复启动：已经 done，不再跑收尾、不重复归档、不写事件。
	const second = runRecoveryChild(child, { mode: 'startup', taskId: task.id });
	assert.equal(second.status, 0, `${second.stdout}${second.stderr}`);
	const secondResult = parseChildResult(second, 'second startup');
	assert.deepEqual(secondResult.closing, []);
	assert.equal(secondResult.status, 'done');
	assert.equal(secondResult.events, firstResult.events, '重复启动不追加事件');
	assert.deepEqual(readFileSync(archiveLogFile, 'utf8').trim().split('\n'), [`s-${task.id}`], '重复启动不再归档');
});

await ok('P7 archive 已调用、closed 前中断：重启重入归档但幂等完成，不重复合并/删树', async () => {
	initHubForRecovery();
	rmSync(archiveLogFile, { force: true });
	const child = writeChildScript();
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'crash-after-archive.txt', 'new\n', 'crash after archive');
	const task = await reportedWorktreeTask('新任务 archive 后中断', worktree.id);
	const crash = runRecoveryChild(child, { mode: 'crash', taskId: task.id, afterArchive: true });
	assert.equal(crash.status, 77, `应停在 archive 回调后、closed 前：${crash.stdout}${crash.stderr}`);
	assert.deepEqual(readFileSync(archiveLogFile, 'utf8').trim().split('\n'), [`s-${task.id}`], '中断前归档已经调用一次');
	assert.equal(existsSync(worktree.path), false);
	const headBeforeRestart = git(repo, ['rev-parse', 'HEAD']);

	const first = runRecoveryChild(child, { mode: 'startup', taskId: task.id });
	assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);
	const firstResult = parseChildResult(first, 'archive reentry startup');
	assert.equal(firstResult.status, 'done');
	assert.equal(firstResult.error, null);
	assert.equal(git(repo, ['rev-parse', 'HEAD']), headBeforeRestart, '不重复合并');
	assert.doesNotMatch(first.stdout, /\[worktrees\] (合并|已经合过|删除|冻结|回收缺失目录|创建)/, '不重复合并/删树/冻结');
	// 没有持久归档凭据：重入会再调一次（不承诺恰好一次）；生产 setSessionArchived(true) 幂等。
	assert.deepEqual(
		readFileSync(archiveLogFile, 'utf8').trim().split('\n'),
		[`s-${task.id}`, `s-${task.id}`],
		'archive 重入会再次调用（无持久凭据，不假装恰好一次）',
	);
	const eventsAfterFirst = firstResult.events;
	const second = runRecoveryChild(child, { mode: 'startup', taskId: task.id });
	assert.equal(second.status, 0, `${second.stdout}${second.stderr}`);
	const secondResult = parseChildResult(second, 'archive reentry second startup');
	assert.equal(secondResult.status, 'done');
	assert.equal(secondResult.events, eventsAfterFirst);
	assert.equal(readFileSync(archiveLogFile, 'utf8').trim().split('\n').length, 2, '落 done 后重复启动不再归档');
});

await ok('P7 矛盾事实：registry removed 但目录仍在，即使步骤凭据齐全也停 waiting 人工核对，重复重启不推进', async () => {
	initHubForRecovery();
	rmSync(archiveLogFile, { force: true });
	const child = writeChildScript();
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'contradiction-tree.txt', 'new\n', 'contradiction feature');
	const task = await reportedWorktreeTask('矛盾事实', worktree.id);
	const crash = runRecoveryChild(child, { mode: 'crash', taskId: task.id, afterArchive: false });
	assert.equal(crash.status, 77, `${crash.stdout}${crash.stderr}`);
	// 目录被重新造出来：registry 仍 removed，但路径存在 → 证据矛盾，不能跳步骤猜 done。
	mkdirSync(worktree.path, { recursive: true });
	assert.equal(existsSync(worktree.path), true);
	const reg = JSON.parse(readFileSync(worktreesFile, 'utf8')).worktrees.find((item) => item.id === worktree.id);
	assert.equal(reg?.state, 'removed');

	const first = runRecoveryChild(child, { mode: 'startup', taskId: task.id });
	assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);
	const firstResult = parseChildResult(first, 'contradiction startup');
	assert.equal(firstResult.status, 'waiting');
	assert.equal(firstResult.closingFlag, true);
	assert.equal(firstResult.waitingFor?.by, 'main');
	assert.equal(firstResult.waitingFor?.action, 'decide');
	assert.match(firstResult.error ?? '', /证据矛盾/);
	assert.match(firstResult.waitingFor?.reason ?? '', /人工核对/);
	assert.equal(existsSync(archiveLogFile), false, '矛盾事实不能归档当完成');

	const second = runRecoveryChild(child, { mode: 'startup', taskId: task.id });
	assert.equal(second.status, 0, `${second.stdout}${second.stderr}`);
	const secondResult = parseChildResult(second, 'contradiction second startup');
	assert.equal(secondResult.status, 'waiting');
	assert.equal(secondResult.events, firstResult.events, '重复重启不改等待、不写事件');
	assert.equal(secondResult.waitingFor?.by, 'main');
	assert.equal(existsSync(archiveLogFile), false);
	rmSync(worktree.path, { recursive: true, force: true });
});

await ok('P7 仅路径不存在：对账补记 removed(reconciled) 不是显式移除凭据，仍停 waiting 人工核对', async () => {
	initHubForRecovery();
	rmSync(archiveLogFile, { force: true });
	const child = writeChildScript();
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'path-missing-only.txt', 'new\n', 'path missing feature');
	const task = await reportedWorktreeTask('仅路径不存在', worktree.id);
	const crash = runRecoveryChild(child, { mode: 'crash', taskId: task.id, afterArchive: false });
	assert.equal(crash.status, 77, `${crash.stdout}${crash.stderr}`);
	// 把注册表恢复成“目录不在但没人显式移除”的现场：重启时 initWorktrees 只会补记 reconciled。
	const registry = JSON.parse(readFileSync(worktreesFile, 'utf8'));
	const entry = registry.worktrees.find((item) => item.id === worktree.id);
	entry.state = 'ready';
	delete entry.removedAt;
	delete entry.removedBy;
	writeFileSync(worktreesFile, JSON.stringify(registry, null, 2) + '\n', 'utf8');
	assert.equal(existsSync(worktree.path), false);

	const first = runRecoveryChild(child, { mode: 'startup', taskId: task.id });
	assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);
	const firstResult = parseChildResult(first, 'path-missing startup');
	assert.equal(firstResult.status, 'waiting');
	assert.equal(firstResult.closingFlag, true);
	assert.equal(firstResult.waitingFor?.by, 'main');
	assert.equal(firstResult.waitingFor?.action, 'decide');
	assert.match(firstResult.error ?? '', /仅目录不存在/);
	assert.match(firstResult.error ?? '', /removedBy=reconciled|不是显式移除凭据/);
	assert.match(firstResult.waitingFor?.reason ?? '', /人工核对/);
	assert.equal(existsSync(archiveLogFile), false, '仅路径不存在不能猜 done');
	const persisted = JSON.parse(readFileSync(worktreesFile, 'utf8')).worktrees.find((item) => item.id === worktree.id);
	assert.equal(persisted?.removedBy, 'reconciled', '对账只补 reconciled，不冒充显式移除');

	const second = runRecoveryChild(child, { mode: 'startup', taskId: task.id });
	assert.equal(second.status, 0, `${second.stdout}${second.stderr}`);
	const secondResult = parseChildResult(second, 'path-missing second startup');
	assert.equal(secondResult.status, 'waiting');
	assert.equal(secondResult.events, firstResult.events, '重复启动不改等待');
	assert.equal(existsSync(archiveLogFile), false);
});

await ok('P7 收尾恢复：已删树但分支未确认合并 → waiting(main,decide) 提示人工核对，不猜成功也不落 failed', async () => {
	const archived = initHubForRecovery();
	const worktree = await worktrees.createWorktree({ workspaceId: 'workspace' });
	commitIn(worktree.path, 'unmerged-removed.txt', 'unmerged\n', 'unmerged feature');
	// 模拟外部误删 / 不明现场：树已移除，但分支没合并进主工作区 HEAD。
	await worktrees.removeWorktree(worktree.id);
	const task = await reportedWorktreeTask('已删树但未确认合并', worktree.id);
	await hubStore.transition(task.id, 'closing', {});
	const waiting = await hubClosing.runClosing(task.id);
	assert.equal(waiting.status, 'waiting');
	assert.equal(waiting.closing, true, '仍保留 closing 标记');
	assert.equal(waiting.waitingFor?.by, 'main');
	assert.equal(waiting.waitingFor?.action, 'decide');
	assert.match(waiting.waitingFor?.reason ?? '', /人工核对/);
	assert.match(waiting.error ?? '', new RegExp(worktree.id));
	assert.match(waiting.error ?? '', /还没确认合并/);
	assert.deepEqual(archived, [], '没确认合并不能归档当完成');
	const eventsBefore = (await hubStore.getTaskEvents(task.id)).length;
	// 重复启动：有 waitingFor 的 closing 不被对账推着跑，不改等待、不写事件。
	const recovered = await hubStore.recoverInterruptedTasks();
	const auto = await hubStore.autoResumeInterrupted();
	const reconciled = await hubStore.reconcileTasks(undefined, { except: auto.resumed });
	assert.equal(recovered.reported.includes(task.id), false, '人工核对等待不归启动补报');
	assert.equal(auto.resumed.includes(task.id), false, 'closing 不归自动续跑');
	assert.equal(reconciled.closing.includes(task.id), false);
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'waiting');
	assert.equal(after.waitingFor?.by, 'main');
	assert.equal(after.waitingFor?.action, 'decide');
	assert.equal((await hubStore.getTaskEvents(task.id)).length, eventsBefore, '重复启动不改人工核对等待');
});

// 后台还有 fire-and-forget 的任务启动（委派出去的子任务），进程活着就可能落盘；
// 退出时再删临时目录，避免写队列撞上已删除的目录（会变成 unhandled 假红）。
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
if (failures.length) {
	console.error(`worktree-merge check: ${failures.length} 项失败`);
}

await reportGate({
	name: 'check-worktree-merge',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `worktree-merge check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `worktree-merge check: ok (${passed}/${passed})` },
});
