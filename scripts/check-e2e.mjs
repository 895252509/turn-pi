/**
 * 真模型端到端：派活 → worker 真改文件 → hub_report → develop 验收（不合入）→ merge 步验收（合入）→ 归档。
 *
 *   node scripts/check-e2e.mjs
 *
 * 合入时机是断言的一部分：`server/hub/closing.ts:511` 把 `delivery==='git' && stage==='develop'`
 * 的 merge 步从默认收尾里过滤掉（合并是独立步骤），所以 develop 验收后 base 不能有那份改动、
 * worktree 必须保留；只有 merge 步验收才真合入并回收 worktree（判据在 `lib/merge-timing.mjs`）。
 *
 * 为什么不在 `make check` 里：要真模型、真网络、真 git，几十秒到几分钟，
 * 而且是概率性的（模型可能不调 hub_report）。默认检查用 faux provider 保证确定性；
 * 这个脚本是「上线前手跑一遍」的那根针。
 *
 * 没有凭据时**不沉默**：起 worker 之前先探（`lib/e2e-creds.mjs`），探不到就 ≤5s 报 failed，
 * 报文点名缺哪个环境变量。默认是红，跳过只能由人显式决定：`PI_GATE_SKIP_E2E=1`。
 * 回归：`scripts/check-e2e-requires-creds.mjs`。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';
import { assertMergeTiming } from './lib/merge-timing.mjs';
import { SKIP_ENV, probeCredentials, probeTarget, probeSkipRequested } from './lib/e2e-creds.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

// ── 起 worker 之前：先看清「这次到底有没有模型凭据」──────────────────────────
// 旧行为：没凭据也照跑，沉默等满 240s 的 deadline，最后报一句
// `worker 应该交卷（状态 running）` —— 假红灯（不是代码坏了，是环境缺 key）。
// 现在：探不到就立刻 failed（≤5s），报文点名变量 + 两条出路；默认行为仍是红。
if (probeSkipRequested()) {
	const reason = `人工显式跳过（${SKIP_ENV}=1）：人决定这次不跑真模型 e2e；不是脚本自己判定跳过。`;
	console.log(`[e2e] 跳过：${SKIP_ENV}=1 是人工显式跳过（这条 e2e 没跑是被授权的，不是它自己不想跑）。`);
	await reportGate({
		name: 'check-e2e',
		status: 'skipped',
		reason,
		exitCode: 0,
		details: { skippedBy: `${SKIP_ENV}=1` },
	});
}

const target = await probeTarget(root);
const probe = probeCredentials(target.probeProvider, process.env);
if (probe.unknown) {
	// 自定义 / OAuth / 文件凭据：环境变量探针不下结论，交回 e2e 自己跑（不猜、不误报）。
	console.log(
		`[e2e] 凭据探针：provider "${probe.provider}" 不靠环境变量（自定义 / OAuth / 文件凭据），跳过探针。`,
	);
}
if (probe.missing?.length) {
	const vars = probe.missing.join(' / ');
	const reason =
		`缺模型凭据：provider "${probe.provider}"（模型 ${target.model}）需要环境变量 ${vars}，` +
		'当前没设。这是故意的红，不是代码坏了 —— e2e 要真模型、真网络，没有 key 跑不起来，也不该装作通过。' +
		`出路：带凭据再跑，或人工显式跳过（${SKIP_ENV}=1）。`;
	const help = [
		`[e2e] 缺模型凭据：provider "${probe.provider}"（模型 ${target.model}）需要环境变量 ${vars}，当前没设。`,
		'[e2e] 这是故意的红，不是代码坏了 —— e2e 要真模型、真网络；没有 key 跑不起来，也不该装作通过。',
		'[e2e] 两条出路：',
		`[e2e]   1) 带凭据再跑：${vars.split(' / ')[0]}=… node scripts/check-e2e.mjs`,
		`[e2e]   2) 人工显式跳过：${SKIP_ENV}=1 node scripts/check-e2e.mjs（reason 会记「人工显式跳过」）`,
	].join('\n');
	console.error(help);
	await reportGate({
		name: 'check-e2e',
		status: 'failed',
		reason,
		exitCode: 1,
		details: {
			provider: probe.provider,
			model: target.model,
			missing: probe.missing,
			skipEnv: SKIP_ENV,
			probeProvider: target.probeProvider,
			usedFallback: target.usedFallback,
		},
	});
}

const dir = mkdtempSync(join(tmpdir(), 'pi-e2e-'));
const repo = join(dir, 'repo');
const runtimeDir = join(dir, 'runtime');
const agentDir = join(runtimeDir, 'agents');

process.env.PI_RUNTIME_DIR = runtimeDir;
process.env.PI_AGENT_DIR = agentDir;
process.env.PI_SESSION_DIR = join(dir, 'sessions');
process.env.PI_WORKSPACE = repo;
process.env.PI_TOOLS_CACHE_FILE = join(dir, 'tools-cache.json');
process.env.PI_TOOL_AUDIT_FILE = join(dir, 'tool-audit.jsonl');
process.env.PI_MCP = '0';

for (const p of [process.env.PI_RUNTIME_DIR, process.env.PI_SESSION_DIR, repo, agentDir]) {
	await mkdir(p, { recursive: true });
}
await cp(join(root, 'runtime', 'mainAgent'), join(runtimeDir, 'mainAgent'), { recursive: true }).catch(() => {});
await cp(join(root, 'runtime', 'base'), agentDir, { recursive: true }).catch(() => {});

const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
git('init', '-q', '-b', 'main');
git('config', 'user.name', 'e2e');
git('config', 'user.email', 'e2e@local');
await writeFile(join(repo, 'README.md'), '# e2e repo\n');
git('add', '-A');
git('commit', '-q', '-m', 'init');

const { createEngine } = await import(join(root, 'server/engine/index.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));
const hubAccept = await import(join(root, 'server/hub/accept.ts'));
const cards = await import(join(root, 'server/agent/cards.ts'));
const tools = await import(join(root, 'server/tools.ts'));
const workspaces = await import(join(root, 'server/workspaces.ts'));
const { wireSessionContext } = await import(join(root, 'server/engine/wire.ts'));

wireSessionContext();
const main = await cards.cardById('main');
assert.ok(main, '主脑 CARD 应该能读出来');
await cards.saveAgent({
	...main,
	id: 'worker',
	kind: 'domain',
	description: 'e2e worker：按目标改文件，然后交卷',
	prompt: '你是执行者。按目标改文件，做完用 hub_report 交卷，别做目标以外的事。',
	tools: ['read', 'grep', 'find', 'ls', 'bash', 'edit', 'write'],
	maxActive: 1,
});

const registered = await workspaces.ensureWorkspaceForCwd(repo);
const workspace = { id: registered.id, kind: 'git', readonly: false, root: repo };
const engine = createEngine();
hubContracts.initHub({
	registry: engine,
	wire: () => {},
	readCard: (id) => cards.cardById(id),
	listCards: () => cards.listAgents(),
	forkCard: async () => {
		throw new Error('e2e 不 fork');
	},
	countAgents: async () => (await cards.listAgents()).length,
	workspaceInfo: () => workspace,
	isGitWorkspace: async () => true,
	isWriteTool: (name) => tools.toolNamesWithTag('write').includes(name),
	isApprovalPending: () => false,
	emit: () => {},
});

console.log('[e2e] 派活…');
const spawned = await hubSpawn.spawnTask(
	// 直开对话这条路径没有计划归属：显式声明 direct（P0b 起缺归属是类型错误）。
	{ direct: true },
	{
		goal: '在这个仓库根目录新建 e2e.txt，内容一行 "hello e2e"。做完立刻调用 hub_report 交卷：outcome=done，did 写「新建 e2e.txt」，how 写「write」，evidence 写 ["e2e.txt 已创建"]。不要提交 git，不要做别的。',
		agent: 'worker',
		workspaceId: workspace.id,
	},
	{ sessionId: 'web-main' },
);
console.log('[e2e] task', spawned.taskId, 'isolation', spawned.isolation.mode, 'worktree', spawned.worktreeId);

const deadline = Date.now() + 240_000;
let task = await hubStore.getTask(spawned.taskId);
while (task && ['running', 'waiting', 'queued'].includes(task.status) && Date.now() < deadline) {
	await new Promise((r) => setTimeout(r, 2000));
	task = await hubStore.getTask(spawned.taskId);
}
console.log('[e2e] 状态', task?.status, '结果', JSON.stringify(task?.result ?? null).slice(0, 200), '错误', task?.error ?? '');

assert.equal(task?.status, 'reported', `worker 应该交卷（状态 ${task?.status}）`);
const worktreePath = task?.worktreeId ? (await import(join(root, 'server/worktrees.ts'))).getWorktree(task.worktreeId)?.path : undefined;
assert.ok(worktreePath, '写任务应该在 worktree 里跑');
assert.ok((await readFile(join(worktreePath, 'e2e.txt'), 'utf8')).includes('hello e2e'), 'worker 的改动应该在 worktree 里');

console.log('[e2e] 验收…');
const archived = [];
hubContracts.initHub({
	...hubContracts.deps(),
	archiveSession: async (sessionId) => {
		archived.push(sessionId);
	},
});
const done = await hubAccept.acceptTask(spawned.taskId, { sessionId: 'web-main' });
console.log('[e2e] 终态', done.status, 'closing', JSON.stringify(done.closing));

assert.equal(done.status, 'done', '验收后应该 done');
// develop 步验收**不合入** base：merge 是独立步骤（server/hub/closing.ts:511 把 git+develop
// 的 merge 步从默认收尾里过滤掉）。这里只看主工作区里的产物，不看 closing.data。
const developBase = await readFile(join(repo, 'e2e.txt'), 'utf8').catch(() => '');
const worktreeAfterDevelop = (await import(join(root, 'server/worktrees.ts'))).getWorktree(task.worktreeId);
assertMergeTiming(
	{
		stage: 'develop',
		baseHas: developBase.includes('hello e2e'),
		worktreeRemoved: worktreeAfterDevelop?.state === 'removed',
		worktreeExists: existsSync(worktreePath),
	},
	'develop 步验收',
);
// P1：remove 的 `kept` 只活在一次收尾调用的 handoff 里（游标不落盘）——断行为：树还在。
assert.ok(worktreeAfterDevelop && worktreeAfterDevelop.state !== 'removed', 'develop 步验收后 worktree 要保留（未合并）');
assert.ok(existsSync(worktreePath), 'develop 步验收后 worktree 目录要还在');
const archivedAfterDevelop = [...archived];
assert.deepEqual(archivedAfterDevelop, [done.sessionId], '收尾要归档会话');

// merge 步：单独的任务绑同一棵 worktree；stage=merge 不再被过滤，验收时走 merge 步才真合入。
console.log('[e2e] merge 步…');
const mergeTask = await hubStore.createTask({
	goal: `合并 ${task.worktreeId} 到 base`,
	agent: 'worker',
	parent: { sessionId: 'web-main' },
	workspaceId: workspace.id,
	delivery: 'git',
	stage: 'merge',
	worktreeId: task.worktreeId,
});
await hubStore.transition(mergeTask.id, 'running', { sessionId: 's-e2e-merge' });
await hubStore.transition(mergeTask.id, 'reported', {
	result: { outcome: 'done', did: '合并 e2e worktree', how: 'closing merge 步', pitfalls: [], tools: [], evidence: [] },
});
const mergedTask = await hubAccept.acceptTask(mergeTask.id, { sessionId: 'web-main' });
assert.equal(mergedTask.status, 'done', 'merge 步验收后应该 done');
const mergeBase = await readFile(join(repo, 'e2e.txt'), 'utf8').catch(() => '');
const worktreeAfterMerge = (await import(join(root, 'server/worktrees.ts'))).getWorktree(task.worktreeId);
assertMergeTiming(
	{
		stage: 'merge',
		baseHas: mergeBase.includes('hello e2e'),
		worktreeRemoved: worktreeAfterMerge?.state === 'removed',
		worktreeExists: existsSync(worktreePath),
	},
	'merge 步验收',
);
assert.ok(archived.includes(mergedTask.sessionId), 'merge 步收尾也要归档会话');

const { peekInbox } = await import(join(root, 'server/hub/inbox.ts'));
const inbox = await peekInbox('web-main').catch(() => []);
console.log('[e2e] 父会话收件箱', inbox.length, '条', JSON.stringify(inbox.map((e) => e.kind)));
assert.ok(inbox.length, '结果要进父会话收件箱');
const okLine = '[e2e] OK：真模型跑通了 派活 → 交卷 → develop 验收（不合入）→ merge 步验收（合入）→ 冻结 → 回收 → 归档';
console.log(okLine);
// 走到这里说明上面所有 assert 都过了；断言失败就直接抛（退出码 1，与迁移前一致）。
await reportGate({
	name: 'check-e2e',
	status: 'passed',
	reason: okLine,
	exitCode: 0,
	details: { taskId: task.id, worktreeId: task.worktreeId },
});
