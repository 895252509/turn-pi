#!/usr/bin/env node
/**
 * 回归检查：证据机检的多根解析（`closing.ts` 的 evidence 步骤）。
 *
 *   node scripts/check-hub-evidence.mjs
 *
 * 现场（2026-11-30，任务 t-mx2uo136-48eb）：`hub_accept` 报「证据核对失败（6/8）：
 * runtime/hub/plans/p-….json：文件不存在」，可那些文件在 base `/workspace/turn-pi` 里一直在。
 * 原因是旧实现只拿一个根拼 ref：任务有 worktree 就用 worktree，而 `runtime/` 是 gitignored、
 * 压根不进 worktree；任务书与主脑写 evidence 用的却是 **base 相对路径**（正常写法）。
 *
 * 现在按候选根依次尝试：绝对路径 → 任务自己的 worktree → base / 仓库根（`REPO_ROOT`）→ 工作区根。
 * 这个脚本锁六件事：
 *
 *   ① base 相对路径 + 任务有 worktree（文件只在 base 里）→ 通过（修前就是这条红的）；
 *   ② 同一个 ref 但文件真不存在 → **仍然失败**，且报文列出「试过哪些根 + 命中情况」；
 *   ③ 绝对路径 → 通过；
 *   ④ 带 `:行号` 后缀 → 通过（顺手锁 Windows 盘符不被当成行号）；
 *   ⑤ 带 `file:` / `file://` 前缀 → 通过；
 *   ⑥ `kind: cmd / url / session` 不走文件解析（回归不退化）。
 *
 * 另外锁一下候选顺序：同一相对路径在 worktree 与工作区里都有时，报 worktree 那一份
 * （worktree 是任务自己的产物，base 是所有人共享的账本）。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

/** 与 `server/paths.ts` 的 REPO_ROOT 同一条公式：脚本在 `<repo>/scripts/` 下。 */
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-evidence-'));
const worktreeDir = join(dir, 'wt');
const wsDir = join(dir, 'ws');

process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_WORKTREES_FILE = join(dir, 'worktrees.json');
process.env.PI_WORKSPACES_FILE = join(dir, 'workspaces.json');
process.env.PI_WORKSPACE = wsDir;
process.env.PI_WORKSPACE_DISCOVER = 'none';
process.env.PI_MCP = '0';
// 白名单里别混进这次要验的目录（缺省 `/runtime`、`/sessions` 与本用例无关）。
delete process.env.PI_HUB_EVIDENCE_ROOTS;

for (const path of [worktreeDir, wsDir, process.env.PI_RUNTIME_DIR, process.env.PI_HUB_DIR]) {
	mkdirSync(path, { recursive: true });
}

/** 一条「已存在」的 worktree：目录真建出来了，initWorktrees 的对账才不会判成 removed。 */
const now = new Date().toISOString();
writeFileSync(
	process.env.PI_WORKTREES_FILE,
	JSON.stringify({
		version: 1,
		worktrees: [
			{
				id: 'wt-evidence',
				workspaceId: 'ws',
				path: worktreeDir,
				branch: 'pi/ws/evidence',
				baseRef: 'HEAD',
				baseCommit: 'deadbeef',
				state: 'ready',
				createdAt: now,
				lastUsedAt: now,
			},
		],
	}),
);
writeFileSync(
	process.env.PI_WORKSPACES_FILE,
	JSON.stringify({
		version: 1,
		workspaces: [{ id: 'ws', label: 'evidence', root: wsDir, kind: 'git', source: 'config' }],
	}),
);

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubClosing = await import(join(root, 'server/hub/closing.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));
const worktrees = await import(join(root, 'server/worktrees.ts'));
await worktrees.initWorktrees();

hubContracts.initHub({
	registry: {
		start: async () => ({}),
		open: async () => ({}),
		find: () => undefined,
	},
	wire() {},
	readCard: async () => undefined,
	listCards: async () => [],
	forkCard: async () => undefined,
	countAgents: async () => 1,
	workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false, root: wsDir }),
	isWriteTool: () => false,
	isApprovalPending: () => false,
	emit() {},
});

let passed = 0;
const failures = [];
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

/** 真开一个任务再跑 evidenceStep：失败路径会 patchTask 写 warning，任务必须真的存在。 */
async function runEvidence(evidence, options = {}) {
	const task = await hubStore.createTask({
		goal: '证据多根',
		agent: 'agent-evidence',
		parent: { sessionId: 's-evidence' },
		workspaceId: 'ws',
		...(options.noWorktree ? {} : { worktreeId: 'wt-evidence' }),
	});
	await hubStore.transition(task.id, 'running', { sessionId: 's-evidence' });
	await hubStore.patchTask(task.id, {
		result: { outcome: 'done', did: 'd', how: 'h', pitfalls: [], tools: [], evidence },
	});
	const current = await hubStore.getTask(task.id);
	return hubClosing.evidenceStep.run({ task: current, step: 'evidence', data: {}, setData: async () => {} });
}

// 只在 worktree / 工作区里存在的文件（base 里没有），用来锁候选顺序。
writeFileSync(join(worktreeDir, 'order.txt'), 'worktree 那一份\n', 'utf8');
writeFileSync(join(wsDir, 'order.txt'), 'workspace 那一份\n', 'utf8');

// 这条前提要成立，①才有意义：base 里的 package.json 不在 worktree 里。
assert.equal(existsSync(join(worktreeDir, 'package.json')), false, 'worktree 里不该有 base 的 package.json');
assert.equal(existsSync(join(root, 'package.json')), true, 'base 里要有 package.json');

await ok('① base 相对路径 + 任务有 worktree（文件只在 base 里）→ 通过', async () => {
	const out = await runEvidence([{ kind: 'file', ref: 'package.json:2', line: 2, contains: 'turn-pi' }]);
	assert.equal(out.kind, 'done');
	assert.equal(out.data.evidence, '1 条通过', `base 相对路径该在 base 根上命中，实际：${JSON.stringify(out.data)}`);
	assert.equal(out.data.warning ?? null, null, '命中了就不该有警告');
});

await ok('② 真不存在的文件 → 仍然失败，且报文列「试过哪些根」与命中情况', async () => {
	const missing = 'no-such-evidence-file-xyz.ts';
	const out = await runEvidence([{ kind: 'file', ref: `${missing}:1`, line: 1 }]);
	const warning = String(out.data.warning ?? '');
	assert.match(warning, /证据核对失败（1\/1）/, `真缺的文件必须判失败：${JSON.stringify(out.data)}`);
	assert.match(warning, /文件不存在/, '文案仍要是「文件不存在」');
	assert.match(warning, /试过：/, '报文要自证试过哪些根');
	assert.ok(warning.includes(join(worktreeDir, missing)), `报文要列出 worktree 根拼出的绝对路径：${warning}`);
	assert.ok(warning.includes(join(root, missing)), `报文要列出 base 根拼出的绝对路径：${warning}`);
	assert.ok(warning.includes(join(wsDir, missing)), `报文要列出工作区根拼出的绝对路径：${warning}`);
	assert.match(warning, /（不存在）/, '每条还要写各根的命中情况');
	assert.match(warning, /试过：worktree /, '报文要按根名区分（worktree / base / workspace）');

	// 现场那条的形状再来一次：base 里 `runtime/hub/plans/` 确实存在，但**这个**文件没有 → 仍必须失败。
	const near = await runEvidence([{ kind: 'file', ref: 'runtime/hub/plans/no-such-plan-file.json:1', line: 1 }]);
	const nearWarning = String(near.data.warning ?? '');
	assert.match(nearWarning, /证据核对失败（1\/1）/, '目录存在不等于文件存在，不许放宽');
	assert.ok(nearWarning.includes(join(root, 'runtime/hub/plans/no-such-plan-file.json')), `报文要列出 base 拼出的绝对路径：${nearWarning}`);
});

await ok('③ 绝对路径 → 通过（不拼任何根）', async () => {
	const out = await runEvidence([{ kind: 'file', ref: `${join(root, 'package.json')}:2`, line: 2, contains: 'turn-pi' }]);
	assert.equal(out.data.evidence, '1 条通过', `绝对路径该直接用，实际：${JSON.stringify(out.data)}`);
	assert.equal(out.data.warning ?? null, null);
});

await ok('④ 带 `:行号` 后缀 → 通过；Windows 盘符不被当成行号', async () => {
	const out = await runEvidence([{ kind: 'file', ref: 'package.json:2', contains: 'turn-pi' }]);
	assert.equal(out.data.evidence, '1 条通过', `path:line 该剥掉行号再找文件，实际：${JSON.stringify(out.data)}`);

	// 盘符后的冒号不是行号分隔符：`C:\repo\a.ts:12` 要拆成「路径 C:\repo\a.ts + 行 12」。
	const win = await runEvidence([{ kind: 'file', ref: 'C:\\repo\\a.ts:12', line: 12 }]);
	const winWarning = String(win.data.warning ?? '');
	assert.match(winWarning, /C:\\repo\\a\.ts（不存在）/, `盘符要留在路径里：${winWarning}`);
	assert.doesNotMatch(winWarning, /C:\\（不存在）/, '不能把盘符冒号当行号，把路径截成 C:\\');

	// `C:12` 是盘符相对路径，不是「文件 C 的第 12 行」。
	const drive = await runEvidence([{ kind: 'file', ref: 'C:12' }]);
	assert.match(String(drive.data.warning ?? ''), /C:12（不存在）/, '单字母盘符 + :数字 不该拆成行号');
});

await ok('⑤ 带 `file:` 前缀 → 通过', async () => {
	const bare = await runEvidence([{ kind: 'file', ref: 'file:package.json:2', line: 2, contains: 'turn-pi' }]);
	assert.equal(bare.data.evidence, '1 条通过', `file: 前缀该剥掉，实际：${JSON.stringify(bare.data)}`);
	const uri = await runEvidence([{ kind: 'file', ref: `file://${join(root, 'package.json')}:2`, line: 2, contains: 'turn-pi' }]);
	assert.equal(uri.data.evidence, '1 条通过', `file:// 前缀该剥掉，实际：${JSON.stringify(uri.data)}`);
});

await ok('⑥ cmd / url / session 不走文件解析', async () => {
	const out = await runEvidence([
		{ kind: 'cmd', ref: 'node scripts/nope.mjs' },
		{ kind: 'url', ref: 'https://example.invalid/x' },
		{ kind: 'session', ref: 's-0123456789' },
	]);
	assert.equal(out.kind, 'done');
	assert.equal(out.data.evidence, 'none', `非文件证据不该进文件机检，实际：${JSON.stringify(out.data)}`);
	assert.equal(out.data.warning ?? null, null);
});

await ok('候选顺序：worktree 优先于工作区 / base（同一相对路径报任务自己的产物）', async () => {
	const out = await runEvidence([{ kind: 'file', ref: 'order.txt:1', line: 1, contains: 'worktree 那一份' }]);
	assert.equal(out.data.evidence, '1 条通过', `该命中 worktree 那一份，实际：${JSON.stringify(out.data)}`);
	assert.equal(out.data.warning ?? null, null);
});

await ok('没有 worktree 的任务：base 与工作区两个根照样能解析', async () => {
	const base = await runEvidence([{ kind: 'file', ref: 'package.json:2', line: 2, contains: 'turn-pi' }], { noWorktree: true });
	assert.equal(base.data.evidence, '1 条通过', `shared 任务也要能解析 base 相对路径：${JSON.stringify(base.data)}`);
	const ws = await runEvidence([{ kind: 'file', ref: 'order.txt:1', line: 1, contains: 'workspace 那一份' }], { noWorktree: true });
	assert.equal(ws.data.evidence, '1 条通过', `没有 worktree 时该落到工作区根：${JSON.stringify(ws.data)}`);
});

await ok('⑦ 读不了 ≠ 不存在：stat 报 ENOTDIR 不能当成「文件不存在」', async () => {
	// 清单 #16：`probeEvidenceFile` 以前把**任何** stat 失败都写成「不存在」。
	// `order.txt` 是普通文件，`order.txt/inside.ts` 的失败码是 ENOTDIR（读不了），不是 ENOENT（真没有）。
	const out = await runEvidence([{ kind: 'file', ref: 'order.txt/inside.ts:1', line: 1 }]);
	const warning = String(out.data.warning ?? '');
	assert.match(warning, /证据核对失败（1\/1）/, `读不了仍然要判失败：${JSON.stringify(out.data)}`);
	assert.match(warning, /读不了（ENOTDIR）/, `要如实报「读不了」并带 errno：${warning}`);
	assert.doesNotMatch(warning, /：文件不存在/, `读不了不许写成「不存在」（docs/known-issues.md（原 docs/gate.md） 规矩 2）：${warning}`);
	// 对照：真不存在的仍是「不存在」——上一档没被反过来放宽。
	const missing = await runEvidence([{ kind: 'file', ref: 'no-such-file-enoent.ts:1', line: 1 }]);
	assert.match(String(missing.data.warning ?? ''), /：文件不存在；/, `ENOENT 该保持原样：${missing.data.warning}`);
	assert.doesNotMatch(String(missing.data.warning ?? ''), /读不了/, '真没有的文件不该报「读不了」');
});

rmSync(dir, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败，${passed} 项通过`);
}

await reportGate({
	name: 'check-hub-evidence',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败，${passed} 项通过` : `\n全部通过（${passed} 项）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n全部通过（${passed} 项）` },
});
