/**
 * 回归检查：worktree 注册表对账（server/worktrees.ts initWorktrees）。
 *
 *   node scripts/check-worktree-reconcile.mjs
 *
 * 覆盖「幽灵记录」：cleanup 把目录删了，注册表条目却一直停在 missing/ready，
 * Hub 面板就永远挂着这棵树。对账的约定是：
 *   - 目录不存在 → state='removed' + removedAt（不是 missing）；
 *   - 空的 workspace 父目录顺手收掉（非空/失败忽略）；
 *   - 目录真实存在 → 不会被误标 removed（历史 missing 条目回到 ready）。
 *
 * 不连服务、不碰真实工作区：临时 PI_RUNTIME_DIR + 手写 worktrees.json。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'pi-wt-reconcile-'));
const serverDir = join(resolve(fileURLToPath(new URL('..', import.meta.url))), 'server');
const runtimeDir = join(root, 'runtime');
const worktreeRoot = join(runtimeDir, 'worktrees');
const registryFile = join(runtimeDir, 'worktrees.json');

process.env.PI_RUNTIME_DIR = runtimeDir;
process.env.PI_WORKTREES_FILE = registryFile;
process.env.PI_WORKSPACE_DISCOVER = 'none';
process.env.PI_WORKSPACES_FILE = join(root, 'workspaces.json');
writeFileSync(process.env.PI_WORKSPACES_FILE, JSON.stringify({ version: 1, workspaces: [] }), 'utf8');

/** 目录会被删掉的那棵：父目录 <root>/<workspace> 是空的，应该被收掉。 */
const goneParent = join(worktreeRoot, 'ws-gone');
const gonePath = join(goneParent, 'wt_gone0001');
mkdirSync(goneParent, { recursive: true });

/** 目录真实存在的那棵：不能被误标。 */
const liveParent = join(worktreeRoot, 'ws-live');
const livePath = join(liveParent, 'wt_live0001');
mkdirSync(livePath, { recursive: true });

/** 父目录非空的案例：不要把别人的目录一起删掉。 */
const busyParent = join(worktreeRoot, 'ws-busy');
const busyGonePath = join(busyParent, 'wt_busy0001');
mkdirSync(join(busyParent, 'wt_busy0002'), { recursive: true });

/** 历史的 missing 条目但目录回来了：对账后应该回到 ready。 */
const backPath = join(worktreeRoot, 'ws-back', 'wt_back0001');
mkdirSync(backPath, { recursive: true });

const entry = (id, workspaceId, path, state, extra = {}) => ({
	id,
	workspaceId,
	path,
	branch: `pi/${workspaceId}/${id.slice(3)}`,
	baseRef: 'HEAD',
	baseCommit: 'f9c8675',
	state,
	createdAt: '2026-01-01T00:00:00.000Z',
	lastUsedAt: '2026-01-01T00:00:00.000Z',
	...extra,
});

writeFileSync(
	registryFile,
	JSON.stringify(
		{
			version: 1,
			worktrees: [
				// 幽灵记录：git worktree remove 删了目录，注册表还停在 ready。
				entry('wt_gone0001', 'ws-gone', gonePath, 'ready'),
				// 幽灵记录（旧版对账留下的）：停在 missing。
				entry('wt_busy0001', 'ws-busy', busyGonePath, 'missing'),
				// 目录真实存在：不能误标成 removed。
				entry('wt_live0001', 'ws-live', livePath, 'ready'),
				// 历史 missing 但目录回来了 → ready。
				entry('wt_back0001', 'ws-back', backPath, 'missing'),
				// 已经 removed 的条目不该被重复处理（removedAt 保留原值）。
				entry('wt_done0001', 'ws-gone', join(worktreeRoot, 'ws-gone', 'wt_done0001'), 'removed', {
					removedAt: '2026-02-02T00:00:00.000Z',
				}),
			],
		},
		null,
		2,
	),
	'utf8',
);

const worktrees = await import(join(serverDir, 'worktrees.ts'));
await worktrees.initWorktrees();

let failed = 0;
const check = (ok, message) => {
	if (ok) return;
	failed += 1;
	console.error(`FAIL: ${message}`);
};

const get = (id) => worktrees.getWorktree(id);

// 1. 目录不存在 → removed（不是 missing），并带 removedAt
const gone = get('wt_gone0001');
check(gone?.state === 'removed', `目录不存在的条目应落 removed，实际 ${gone?.state}`);
check(typeof gone?.removedAt === 'string' && gone.removedAt.length > 0, 'removed 条目要带 removedAt');

// 2. 空的 workspace 父目录被收掉
check(!existsSync(goneParent), '空的 workspace 父目录应被 rmdir');

// 3. 父目录非空时不动它（里面还有另一棵树）
const busy = get('wt_busy0001');
check(busy?.state === 'removed', `非空父目录下的幽灵条目也要落 removed，实际 ${busy?.state}`);
check(existsSync(join(busyParent, 'wt_busy0002')), '非空父目录不能被收掉');

// 4. 目录真实存在的条目不被误标
const live = get('wt_live0001');
check(live?.state === 'ready', `目录存在的条目应保持 ready，实际 ${live?.state}`);
check(!live?.removedAt, '目录存在的条目不该有 removedAt');
check(existsSync(livePath), '目录存在的条目，目录不该被动过');

// 5. 历史 missing 但目录回来了 → ready
check(get('wt_back0001')?.state === 'ready', '日期存在时历史 missing 应回到 ready');

// 6. 已经 removed 的条目保持原样（removedAt 不被覆盖）
const done = get('wt_done0001');
check(done?.state === 'removed', 'removed 条目应保持 removed');
check(done?.removedAt === '2026-02-02T00:00:00.000Z', 'removed 条目的 removedAt 不该被改写');

// 7. 落盘了：再次读取注册表文件，removed 是持久状态而不是只看内存
const persisted = JSON.parse(readFileSync(registryFile, 'utf8')).worktrees;
const savedGone = persisted.find((item) => item.id === 'wt_gone0001');
check(savedGone?.state === 'removed', '对账结果要写回 worktrees.json');
check(typeof savedGone?.removedAt === 'string', '写回的条目要带 removedAt');

// 8. 面板/列表不再出现这些树
const listed = worktrees.listWorktrees().map((item) => item.id);
check(!listed.includes('wt_gone0001'), 'listWorktrees 不该再列出已 removed 的树');
check(listed.includes('wt_live0001'), 'listWorktrees 应仍列出活着的树');

// 9. 对账后不该再有任何「目录没了但状态不是 removed」的条目
for (const item of worktrees.listWorktrees()) {
	check(existsSync(item.path), `${item.id} 目录不存在却还挂在列表里`);
}

rmSync(root, { recursive: true, force: true });
if (failed) {
	console.error(`worktree-reconcile check: ${failed} 项失败`);
	process.exit(1);
}
console.log('worktree-reconcile check: ok (9/9)');
