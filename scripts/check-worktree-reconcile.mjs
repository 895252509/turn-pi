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
 * 同时锁住 workspace 注册表的回收（K13，见 docs/hub-known-issues.md）：
 *   - config + root 在 WORKTREE_ROOT 下 + 目录没了 → 行被清；
 *   - config + root 在其他地方（用户自己的目录）→ 目录没了也**保留**；
 *   - discovered 的旧口径不回归；
 *   - removeWorktree 对缺失目录调用后，对应 workspace 行当场消失（不等重启）。
 *
 * 不连服务、不碰真实工作区：临时 PI_RUNTIME_DIR + 手写 worktrees.json / workspaces.json。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = mkdtempSync(join(tmpdir(), 'pi-wt-reconcile-'));
const serverDir = join(resolve(fileURLToPath(new URL('..', import.meta.url))), 'server');
const runtimeDir = join(root, 'runtime');
const worktreeRoot = join(runtimeDir, 'worktrees');
const registryFile = join(runtimeDir, 'worktrees.json');

process.env.PI_RUNTIME_DIR = runtimeDir;
process.env.PI_WORKTREE_ROOT = worktreeRoot;
process.env.PI_WORKTREES_FILE = registryFile;
process.env.PI_WORKSPACE_DISCOVER = 'none';
process.env.PI_WORKSPACES_FILE = join(root, 'workspaces.json');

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

/**
 * removeWorktree 的即时回收（K13 ④）：先让目录存在（躲过 initWorktrees 的启动对账），
 * 对账之后再把目录删掉，模拟「目录被手工 rm 掉、注册表还停在 ready」。
 */
const vanishPath = join(worktreeRoot, 'ws-vanish', 'wt_vanish01');
mkdirSync(vanishPath, { recursive: true });

/** 用户自己登记、但目录暂时不在的目录（模拟挂载盘 / 外置盘没挂上）：不能被自动删。 */
const userGoneRoot = join(root, 'user-mount');

/** 自动发现的目录消失：既有行为（pruneMissingDiscovered），不能回归。 */
const discoveredGoneRoot = join(root, 'discovered-gone');

/**
 * workspace 注册表夹具（K13）：worktree 被删 / 会话归档之后，workspaces.json 里
 * 「那个目录自己」那条 config 行以前谁都清不掉。清理判据必须收窄成：
 * `source === 'config'` + root 在 WORKTREE_ROOT 下 + 目录没了。
 */
writeFileSync(
	process.env.PI_WORKSPACES_FILE,
	JSON.stringify(
		{
			version: 1,
			workspaces: [
				// ① 幽灵行：hub 自己开的 worktree 目录没了（现场：wt_3c6a9bed / wt_30902d7c）。
				{ id: 'wt_gone0001', label: 'wt_gone0001', root: gonePath, kind: 'git', source: 'config' },
				// ② 同样 config、但 root 是用户自己的目录且不在 WORKTREE_ROOT 下：必须保留。
				{ id: 'user-mount', label: '用户挂载盘', root: userGoneRoot, kind: 'git', source: 'config' },
				// ③ 目录还在的 worktree 行：不能被误删。
				{ id: 'wt_live0001', label: 'wt_live0001', root: livePath, kind: 'git', source: 'config' },
				// ④ discovered 口径不回归。
				{ id: 'discovered-gone', label: 'discovered gone', root: discoveredGoneRoot, kind: 'dir', source: 'discovered' },
				// ⑤ removeWorktree 当场回收用：此刻目录还在。
				{ id: 'wt_vanish01', label: 'wt_vanish01', root: vanishPath, kind: 'git', source: 'config' },
			],
		},
		null,
		2,
	),
	'utf8',
);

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
				// 目录还在（对账时），之后才被删：给 removeWorktree 的即时回收用。
				entry('wt_vanish01', 'ws-vanish', vanishPath, 'ready'),
			],
		},
		null,
		2,
	),
	'utf8',
);

const worktrees = await import(join(serverDir, 'worktrees.ts'));
await worktrees.initWorktrees();

const workspaces = await import(join(serverDir, 'workspaces.ts'));
await workspaces.initWorkspaces();

let failed = 0;
let total = 0;
const check = (ok, message) => {
	total += 1;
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

const workspaceRows = () =>
	JSON.parse(readFileSync(process.env.PI_WORKSPACES_FILE, 'utf8')).workspaces;

// 10. K13 ① config + root 在 WORKTREE_ROOT 下 + 目录没了 → 注册表行被回收
check(
	!workspaceRows().some((item) => item.id === 'wt_gone0001'),
	`目录消失的 worktree 工作区行应被回收，实际 ${JSON.stringify(workspaceRows().map((item) => item.id))}`,
);
check(!workspaceRows().some((item) => item.root === gonePath), '幽灵行应按 root 也不在文件里');

// 11. K13 ② config + root 不在 WORKTREE_ROOT 下（用户自己的 /tmp 目录）+ 目录没了 → 保留
check(
	workspaceRows().some((item) => item.id === 'user-mount'),
	'用户自己登记的目录即使暂时不存在也不能被自动删',
);

// 12. 目录还在的 worktree 行不受影响
check(workspaceRows().some((item) => item.id === 'wt_live0001'), '目录还在的 worktree 工作区行不能被误删');

// 13. discovered 口径不回归：目录消失仍从注册表移除
check(
	!workspaceRows().some((item) => item.id === 'discovered-gone'),
	'discovered 目录消失后仍应从注册表移除',
);

// 14. K13 ④ removeWorktree 对缺失目录调用后，workspace 行当场消失（不等下次重启）
check(workspaceRows().some((item) => item.id === 'wt_vanish01'), '前置：wt_vanish01 的 workspace 行应还在');
rmSync(vanishPath, { recursive: true, force: true });
await worktrees.removeWorktree('wt_vanish01');
check(
	!workspaceRows().some((item) => item.id === 'wt_vanish01'),
	'removeWorktree 回收缺失目录后，workspaces.json 里对应行应立刻消失',
);
check(
	!workspaces.listWorkspaces().some((item) => item.id === 'wt_vanish01'),
	'removeWorktree 回收后，内存里的注册表也要同步',
);

rmSync(root, { recursive: true, force: true });
if (failed) {
	console.error(`worktree-reconcile check: ${failed} 项失败`);
}

await reportGate({
	name: 'check-worktree-reconcile',
	status: failed ? 'failed' : 'passed',
	reason: failed ? `${failed} 项失败` : `worktree-reconcile check: ok (${total}/${total})`,
	exitCode: failed ? 1 : 0,
	details: { total, failed },
	human: { stdout: failed ? '' : `worktree-reconcile check: ok (${total}/${total})` },
});
