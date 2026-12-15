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

/**
 * K19：`updatePlan` / `closePlan` 的 `rev` 必传——夹具跟工具调用方一样，写之前先「read」拿最新 rev。
 * 想显式测旧 / 错版本时在 input 里自带 `rev`（显式值优先）。
 */
const revOf = async (id) => (await hubPlans.getPlan(id)).rev;
const updatePlan = async (id, input) => hubPlans.updatePlan(id, { rev: await revOf(id), ...input });
const closePlan = async (id, input) => hubPlans.closePlan(id, { rev: await revOf(id), ...input });

const planDerive = await import(join(serverDir, 'hub/plan-derive.ts'));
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
		const waiting = await hubClosing.runClosing(task.id, { steps: [hubClosing.mergeStep] });
		// P1：waitingOn 没了——「等决策」= 公开 waiting + waitingFor{by:main, action:answer, ref:批次}。
		assert.equal(waiting.status, 'waiting');
		assert.equal(waiting.waitingFor?.action, 'answer');
		const requests = await (await import(join(serverDir, 'hub/decisions.ts'))).batchRequests(waiting.waitingFor.ref);
		assert.ok(requests[0].options.some((option) => option.id === 'delegate'), '卡片要给出解冲突任务选项');
		assert.match(requests[0].question, /README\.md/, '冲突文件要写进问题');

		// 第二步：答「delegate」→ 驱动委托出去，父任务等执行者。
		const flow = await import(join(serverDir, 'hub/decisions-flow.ts'));
		await flow.answerDecisions({ ids: [requests[0].id], optionIds: ['delegate'] }, { sessionId: 'web-parent', kind: 'agent' });
		const after = await hubStore.getTask(task.id);
		assert.equal(delegated.length, 1, '要真的委托出去');
		assert.match(delegated[0].goal, /有冲突/);
		assert.match(delegated[0].goal, /README\.md/);
		// 委托出去后：等子任务交卷（waitingFor{by:worker, ref:子任务}），收尾流水线还挂着（closing 标记）。
		assert.equal(after.waitingFor?.by, 'worker');
		assert.equal(after.waitingFor?.ref, 't-conflict-child');
		assert.equal(after.status, 'waiting');
		assert.equal(after.closing, true, '收尾还在跑：closing 是内部标记，公开状态是 waiting');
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
	// 没配命令 → 直接跳过收尾（P1：verify 的 `skipped` 不落盘，断行为：走完流水线到 done）。
	const skipped = await hubClosing.runClosing(task.id, { steps: [hubClosing.verifyStep] });
	assert.equal(skipped.status, 'done');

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
		// 验证失败 → 挂决策等回答（公开 waiting + waitingFor{action:answer}）。
		assert.equal(waiting.status, 'waiting');
		assert.equal(waiting.waitingFor?.action, 'answer');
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
		readCard: async () => ({ id: 'agent-wt', kind: 'domain', domain: 'general', maxActive: 2, tools: ['read', 'edit'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-wt', kind: 'domain', maxActive: 2, tools: ['read', 'edit'] }),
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

	// 冲突 → 决策卡 → 选 delegate → 真起子任务（同一棵树）。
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
		assert.equal(waiting.waitingFor?.action, 'answer');
		const hubDecisions = await import(join(serverDir, 'hub/decisions.ts'));
		const [request] = await hubDecisions.batchRequests(waiting.waitingFor.ref);
		const flow = await import(join(serverDir, 'hub/decisions-flow.ts'));
		await flow.answerDecisions({ ids: [request.id], optionIds: ['delegate'] }, { sessionId: 'web-parent', kind: 'agent' });

		const afterAnswer = await hubStore.getTask(parent.id);
		assert.equal(afterAnswer.waitingFor?.by, 'worker');
		const childId = afterAnswer.waitingFor?.ref;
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

await ok('合并冲突回退：冲突任务挂回 develop 步（不改状态），步骤进度由投影决定', async () => {
	const plan = await hubPlans.createPlan({ parentSessionId: 'web-parent', goal: '冲突回退', delivery: 'git' });
	// P3 起步骤状态是**投影**（任务事实 + 判断），手写一律 E_PLAN_DERIVED。
	let denied = null;
	try {
		await updatePlan(plan.id, { step: 'develop', status: 'running', note: '回退解冲突' });
	} catch (error) {
		denied = error;
	}
	assert.equal(denied?.code, 'E_PLAN_DERIVED', '「重开一步」不是改状态：手写必须被拒');
	assert.match(denied.message, /acceptance=accepted\|rejected/, denied.message);
	// dispatch 是 main 的步骤：判 accepted 即 done（用判断表达，不写 status）。
	await updatePlan(plan.id, { step: 'dispatch', acceptance: 'accepted' });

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
		readCard: async () => ({ id: 'agent-wt', kind: 'domain', maxActive: 2, tools: ['read', 'edit'] }),
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-wt', kind: 'domain', maxActive: 2, tools: ['read', 'edit'] }),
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
	assert.equal(task.stepId, 'develop', '挂回 develop 步：这就是「重开」的落地方式（改任务归属，不改状态）');
	assert.match(renderStatus([task]), new RegExp(`worktree=${worktree.id}`));
	// spawn 只写任务，不写计划（计划只有一个写者）：状态不落盘，读的时候按任务事实现算。
	const reloaded = await hubPlans.getPlan(plan.id);
	const step = reloaded.steps.find((item) => item.id === 'develop');
	assert.deepEqual(step.taskIds, [result.taskId], '归属在任务侧，读时投影到这一步');
	assert.equal(step.status, 'running', '任务在跑 → 这一步就是 running（没有记录值可写）');
	assert.equal(reloaded.status, 'active', '有步骤在跑，计划是 active');
	// merge 冲突只影响 merge 步：develop 在跑时计划不被一起冻住（recomputeStatus 的既有口径）。
	const conflicted = await updatePlan(plan.id, { step: 'merge', acceptance: 'rejected', reason: 'PR 冲突' });
	assert.equal(conflicted.steps.find((item) => item.id === 'merge').status, 'blocked');
	assert.equal(conflicted.status, 'active', '有步骤在跑时 merge blocked 不把计划一起冻住');
	// 事实比判断强：develop 的任务还在跑，判 rejected 也不能把这一步写成 blocked。
	const judged = await updatePlan(plan.id, { step: 'develop', acceptance: 'rejected', reason: '回退解冲突' });
	assert.equal(judged.steps.find((item) => item.id === 'develop').status, 'running', '任务在跑时判断不能把步骤改成 blocked');
	assert.equal(judged.status, 'active');
	await hubSpawn.cancelTask(result.taskId, { sessionId: 'web-parent' });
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
}

await reportGate({
	name: 'check-worktree-merge',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `worktree-merge check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `worktree-merge check: ok (${passed}/${passed})` },
});
