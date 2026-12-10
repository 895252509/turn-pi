/**
 * 回归检查：worktree 工作流程提示（会话级扩展 + 逐会话开关）。
 *
 * 真起一个临时 git 仓库当 workspace，不连服务、不碰真实工作区：
 *   node scripts/check-worktree-guidance.mjs            # 检查已部署的 server/
 *   node scripts/check-worktree-guidance.mjs server  # 只检查某个目录
 *
 * 覆盖：注入块渲染（路径/分支/基点/状态）/ 策略归一化 / 开关判定 /
 *       扩展只对 worktree 会话生效 / 幂等（同一轮不叠两遍）/ off 时不注入。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateArgs, reportGate } from './lib/gate.mjs';

// --json 是门禁开关，不能被当成 server 目录吃进去（否则会检查一个叫 --json 的目录：0 个文件 → 假绿）。
const positionals = gateArgs();
const serverDir = resolve(fileURLToPath(new URL('..', import.meta.url)), positionals[0] ?? 'server');
const root = mkdtempSync(join(tmpdir(), 'pi-wt-notes-'));
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

const repo = join(root, 'repo');
mkdirSync(repo, { recursive: true });
writeFileSync(join(repo, 'README.md'), '# repo\n');
git(repo, ['init', '-q', '-b', 'main']);
git(repo, ['config', 'user.email', 'check@example.com']);
git(repo, ['config', 'user.name', 'check']);
git(repo, ['add', '-A']);
git(repo, ['commit', '-q', '-m', 'init']);

process.env.PI_RUNTIME_DIR = join(root, 'runtime');
process.env.PI_WORKSPACES_FILE = join(root, 'workspaces.json');
process.env.PI_WORKTREES_FILE = join(root, 'worktrees.json');
process.env.PI_WORKTREE_ROOT = join(root, 'runtime', 'worktrees');
process.env.PI_WORKSPACE = repo;
process.env.PI_WORKSPACE_DISCOVER = 'none';

writeFileSync(
	process.env.PI_WORKSPACES_FILE,
	JSON.stringify({
		version: 1,
		workspaces: [{ id: 'workspace', label: 'repo', root: repo, kind: 'git', source: 'config' }],
	}),
);

const workspaces = await import(join(serverDir, 'workspaces.ts'));
await workspaces.initWorkspaces();
const worktrees = await import(join(serverDir, 'worktrees.ts'));
await worktrees.initWorktrees();
const guidance = await import(join(serverDir, 'worktree-guidance.ts'));

let failed = 0;
let passed = 0;
const check = (ok, message) => {
	if (ok) {
		passed += 1;
		return;
	}
	failed += 1;
	console.error(`FAIL: ${message}`);
};

// 1. 纯函数渲染
const sample = {
	id: 'wt_ab12cd34',
	path: '/runtime/worktrees/workspace/wt_ab12cd34',
	branch: 'pi/workspace/ab12cd34',
	baseRef: 'main',
	workspaceRoot: '/workspace/repo',
	workspaceLabel: 'repo',
	state: 'ready',
};
const block = guidance.buildWorktreePrompt(sample);
check(block.startsWith(guidance.WORKTREE_PROMPT_MARKER), '注入块首句应是幂等标记');
check(block.includes(sample.branch), '注入块应写明本会话分支');
check(block.includes(sample.path), '注入块应写明检出路径');
check(block.includes('based on main'), '注入块应写明基点');
check(block.includes('/workspace/repo'), '注入块应写明主工作区');
check(block.includes('git checkout -b'), '注入块应显式禁止新建分支');
check(block.includes('git worktree add'), '注入块应显式禁止嵌套 worktree');
check(!block.includes('Checkout state'), 'ready 状态不该带异常提示');
const broken = guidance.buildWorktreePrompt({ ...sample, state: 'missing' });
check(broken.includes('Checkout state is "missing"'), '非 ready 状态应提示目录可能缺失');

// 2. 策略归一化：只有明确 off 才算关
check(guidance.normalizeWorktreeNotes('off') === 'off', "off 应保持 off");
check(guidance.normalizeWorktreeNotes('auto') === 'auto', "auto 应保持 auto");
check(guidance.normalizeWorktreeNotes(undefined) === 'auto', '缺省应为 auto');
check(guidance.normalizeWorktreeNotes('on') === 'auto', '未知值应回落 auto');

// 3. 判定：off 或非 worktree 都不注入
check(guidance.shouldInjectWorktreeNotes('auto', { id: 'wt_x' }) === true, 'auto + worktree 应注入');
check(guidance.shouldInjectWorktreeNotes('auto', undefined) === false, '非 worktree 不该注入');
check(guidance.shouldInjectWorktreeNotes('off', { id: 'wt_x' }) === false, '策略 off 不该注入');

// 4. 段：真 worktree
const wt = await worktrees.createWorktree({ workspaceId: 'workspace' });
const table = guidance.worktreeSections(wt.path);
check(Object.keys(table).length === 1 && typeof table.worktree === 'string', 'worktree 会话应产出一个 worktree 段');
check(table.worktree.startsWith(guidance.WORKTREE_PROMPT_MARKER), '段首句应是固定标记');
check(table.worktree.includes(wt.branch), '段应带真实分支名');
check(table.worktree.includes(wt.path), '段应带真实检出路径');
check(!('addendum' in table), '段不该走 appendSystemPrompt');

// 段是冻结表：同一份表写回两轮，options 逐字节相同（diff 为 undefined = 零缓存代价）
const specModule = await import(join(serverDir, 'agent/spec.ts'));
const written = [];
const pi = {
	on: (name, handler) => {
		if (name === 'before_agent_start') written.push(handler);
	},
};
specModule.createSpecSectionsApplier(Object.freeze({ ...table }))(pi);
check(written.length === 1, 'applier 应注册一个 before_agent_start');
const runOnce = async () => {
	const options = { cwd: '/tmp/demo', sections: {} };
	for (const handler of written) await handler({ systemPromptOptions: options });
	return options;
};
const first = await runOnce();
const second = await runOnce();
check(first.sections.worktree === table.worktree, '段文本应原样写回 systemPromptOptions.sections');
check(JSON.stringify(first) === JSON.stringify(second), '两轮写回必须逐字节相同');

// 5. 逐会话开关：off 静默
check(JSON.stringify(guidance.worktreeSections(wt.path, 'off')) === '{}', '策略 off 时不产出段');

// 6. 非 worktree 工作区：默认 auto 也不注入
check(JSON.stringify(guidance.worktreeSections(repo)) === '{}', '普通会话不该产出 worktree 段');

// 7. worktree 段由会话事实注入，CARD 不能选
check(
	(specModule.SESSION_FACT_SECTIONS ?? []).includes('worktree'),
	'worktree 应被标成会话事实段（CARD 写了要报错）',
);
check(
	specModule.specProblems({ ...specModule.resolveAgentSpec({ id: 'x', sections: ['worktree'] }) }, { knownTools: [] }).some((p) =>
		p.includes('会话事实'),
	),
	'CARD 里写 worktree 段应被判为问题',
);

await worktrees.removeWorktree(wt.id, { force: true });
rmSync(root, { recursive: true, force: true });
if (failed) {
	console.error(`worktree-guidance check: ${failed} 项失败`);
}

await reportGate({
	name: 'check-worktree-guidance',
	status: failed ? 'failed' : 'passed',
	reason: failed ? `${failed} 项失败` : `worktree-guidance check: ok (${passed}/${passed})`,
	exitCode: failed ? 1 : 0,
	details: { passed, failed },
	human: { stdout: failed ? '' : `worktree-guidance check: ok (${passed}/${passed})` },
});
