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

await ok('未知 worktree：直接报错', async () => {
	let threw = false;
	try {
		await worktrees.mergeWorktree('wt_not_exist');
	} catch {
		threw = true;
	}
	if (!threw) throw new Error('未知 worktree 应该抛错');
});

rmSync(root, { recursive: true, force: true });
if (failures.length) {
	console.error(`worktree-merge check: ${failures.length} 项失败`);
	process.exit(1);
}
console.log(`worktree-merge check: ok (${passed}/${passed})`);
