#!/usr/bin/env node
/**
 * 回归检查：工作区自动同步（P1.5，`PI_HUB_AUTO_SYNC`）—— 只测**纯函数守卫**与调度节流，
 * 不真的跑 `git fetch` / `git merge`（测试环境不该有远端，也不该动别人的仓库）。
 *
 *   node scripts/check-hub-auto-sync.mjs
 *
 * 守住的边界（全部「不动」）：
 *  - 工作树脏；
 *  - HEAD 不是上游祖先（已分叉，ff 会拉平别人的提交）；
 *  - 没落后（behind = 0）；
 *  - `PI_HUB_AUTO_SYNC=0`（开关关闭）；
 *  - 只读工作区 / merge-rebase 中间态 / 没有 upstream（额外守卫，别顺手放宽）。
 * 以及：`PI_HUB_AUTO_SYNC_MS` 节流（同一轮里不会被 ticker 反复触发）。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-auto-sync-'));
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = join(sandbox, 'hub');
process.env.PI_WORKTREES_FILE = join(sandbox, 'worktrees.json');
process.env.PI_WORKSPACES_FILE = join(sandbox, 'workspaces.json');

const autoSync = await import(join(root, 'server/hub/auto-sync.ts'));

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

const base = {
	enabled: true,
	readonly: false,
	dirty: false,
	inProgress: false,
	hasUpstream: true,
	ancestor: true,
	behind: 3,
};

await ok('可以快进：干净 + ancestor + 落后 > 0', () => {
	const decision = autoSync.autoSyncDecision(base);
	assert.equal(decision.action, 'merge');
	assert.match(decision.reason, /落后 3 个 commit/);
});

await ok('工作树脏 → 不动', () => {
	const decision = autoSync.autoSyncDecision({ ...base, dirty: true });
	assert.equal(decision.action, 'skip');
	assert.match(decision.reason, /工作树/);
});

await ok('HEAD 不是上游祖先（已分叉）→ 不动', () => {
	const decision = autoSync.autoSyncDecision({ ...base, ancestor: false });
	assert.equal(decision.action, 'skip');
	assert.match(decision.reason, /祖先|分叉/);
});

await ok('没落后 → 不动', () => {
	const decision = autoSync.autoSyncDecision({ ...base, behind: 0 });
	assert.equal(decision.action, 'skip');
	assert.match(decision.reason, /未落后/);
	// 别人已经在领先（behind 负数是不可能的输入）也不动。
	assert.equal(autoSync.autoSyncDecision({ ...base, behind: -1 }).action, 'skip');
});

await ok('取不到落后数（rev-list 失败）→ 未知，不许当成 0 / 已是最新', () => {
	// 清单 #17：`behind` 以前 `catch(() => '0')` → 0 → 「未落后上游，无需同步」。
	// 没测到就是没测到：单独一条 error，且报文里带 git 的原始错误。
	const decision = autoSync.autoSyncDecision({
		...base,
		behind: null,
		behindError: 'git rev-list 失败：fatal: bad revision HEAD..origin/nope',
	});
	assert.notEqual(decision.action, 'merge', '不知道落后多少就绝不能 ff');
	assert.equal(decision.action, 'error', `未测到要单独成一条 error，实际 ${decision.action}：${decision.reason}`);
	assert.doesNotMatch(decision.reason, /未落后|已是最新/, `未测到不许写成「已是最新」：${decision.reason}`);
	assert.match(decision.reason, /取不到/, decision.reason);
	assert.match(decision.reason, /bad revision/, `要把 git 的原始错误带出来：${decision.reason}`);
});

await ok('真 git（git 子命令报错）：结论只能是 error / 未知，不写成「未落后」或「已分叉」', async () => {
	// 端到端：真仓库 + 真 fetch，只把某个 git 子命令换成必失败的假 git（PATH 前置），逼出「git 出错」这条现场。
	// 修前：`rev-list` 失败 → behind 写成 0（判「未落后上游」）；`merge-base` 失败 → 判「已经分叉」。
	const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
	for (const [failing, forbidden] of [
		['rev-list', /未落后/],
		['merge-base', /分叉/],
	]) {
		const dir = mkdtempSync(join(tmpdir(), 'turnpi-auto-sync-git-'));
		const bin = join(dir, 'bin');
		mkdirSync(bin, { recursive: true });
		writeFileSync(
			join(bin, 'git'),
			`#!/bin/sh\nfor a in "$@"; do if [ "$a" = "${failing}" ]; then echo "fatal: simulated ${failing} failure" >&2; exit 128; fi; done\nexec "${realGit}" "$@"\n`,
			{ mode: 0o755 },
		);
		const repo = join(dir, 'repo');
		execFileSync('git', ['init', '-q', repo]);
		execFileSync('git', ['-C', repo, 'config', 'user.email', 'gate@example.invalid']);
		execFileSync('git', ['-C', repo, 'config', 'user.name', 'gate']);
		writeFileSync(join(repo, 'a.txt'), 'a\n');
		execFileSync('git', ['-C', repo, 'add', 'a.txt']);
		execFileSync('git', ['-C', repo, 'commit', '-qm', 'init']);
		execFileSync('git', ['init', '--bare', '-q', join(dir, 'origin.git')]);
		execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', join(dir, 'origin.git')]);
		execFileSync('git', ['-C', repo, 'push', '-q', '-u', 'origin', 'HEAD:main']);
		writeFileSync(
			process.env.PI_WORKSPACES_FILE,
			JSON.stringify({ version: 1, workspaces: [{ id: 'ws', label: 'repo', root: repo, kind: 'git', source: 'config' }] }),
		);
		const workspaces = await import(join(root, 'server/workspaces.ts'));
		await workspaces.reloadWorkspaces();
		const originalPath = process.env.PATH;
		const originalOut = process.stdout.write.bind(process.stdout);
		const originalErr = process.stderr.write.bind(process.stderr);
		const chunks = [];
		process.stdout.write = (chunk) => {
			chunks.push(String(chunk));
			return true;
		};
		process.stderr.write = (chunk) => {
			chunks.push(String(chunk));
			return true;
		};
		process.env.PATH = `${bin}:${originalPath}`;
		try {
			const results = await autoSync.autoSyncWorkspaces();
			const mine = results.find((item) => item.workspaceId === 'ws');
			assert.ok(mine, `必须有这个工作区的结论（${failing}）：${JSON.stringify(results)}`);
			assert.notEqual(mine.action, 'merge', `测不准的时候绝不能 ff（${failing}）：${JSON.stringify(mine)}`);
			assert.equal(mine.action, 'error', `${failing} 失败要单独成一条 error，实际 ${JSON.stringify(mine)}`);
			assert.doesNotMatch(mine.reason, forbidden, `${failing} 失败不许写成结论：${mine.reason}`);
			assert.match(mine.reason, /取不到|测不出/, `要把「没测到」说清楚：${mine.reason}`);
			const log = chunks.join('');
			assert.doesNotMatch(log, forbidden, `日志不许写「未落后」/「分叉」：${log}`);
			assert.match(log, /失败|未测到/, `失败要按失败记日志：${log}`);
		} finally {
			process.env.PATH = originalPath;
			process.stdout.write = originalOut;
			process.stderr.write = originalErr;
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

await ok('测不出祖先关系（merge-base 报错）→ 未知，不许写成「已分叉」', () => {
	const decision = autoSync.autoSyncDecision({ ...base, ancestor: null });
	assert.equal(decision.action, 'error', `未测到要单独成一条 error，实际 ${decision.action}：${decision.reason}`);
	assert.doesNotMatch(decision.reason, /分叉/, `没测到不许断言「已经分叉」：${decision.reason}`);
	assert.match(decision.reason, /测不出|merge-base/, decision.reason);
});

await ok('PI_HUB_AUTO_SYNC=0（enabled=false）→ 不动，且先于其它守卫报告', () => {
	const decision = autoSync.autoSyncDecision({ ...base, enabled: false, dirty: true, ancestor: false, behind: 0 });
	assert.equal(decision.action, 'skip');
	assert.match(decision.reason, /PI_HUB_AUTO_SYNC=0/);
});

await ok('额外守卫：只读 / merge-rebase 中间态 / 没有 upstream 都不动', () => {
	for (const [patch, pattern] of [
		[{ readonly: true }, /只读/],
		[{ inProgress: true }, /merge|rebase/],
		[{ hasUpstream: false }, /上游/],
	]) {
		const decision = autoSync.autoSyncDecision({ ...base, ...patch });
		assert.equal(decision.action, 'skip', JSON.stringify(patch));
		assert.match(decision.reason, pattern, decision.reason);
	}
});

await ok('本地守卫（去 fetch 之前）：autoSyncLocalSkip 只判本地事实', () => {
	assert.equal(autoSync.autoSyncLocalSkip(base), null, '干净 + 有上游 → 可以去 fetch');
	assert.match(autoSync.autoSyncLocalSkip({ ...base, dirty: true }), /工作树/);
	assert.match(autoSync.autoSyncLocalSkip({ ...base, inProgress: true }), /merge|rebase/);
	assert.match(autoSync.autoSyncLocalSkip({ ...base, enabled: false }), /PI_HUB_AUTO_SYNC=0/);
});

await ok('PI_HUB_AUTO_SYNC=0：ticker 那一跳直接返回，不碰任何工作区', async () => {
	process.env.PI_HUB_AUTO_SYNC = '0';
	const chunks = [];
	const original = process.stdout.write.bind(process.stdout);
	process.stdout.write = (chunk) => {
		chunks.push(String(chunk));
		return true;
	};
	try {
		const results = await autoSync.autoSyncWorkspaces();
		assert.deepEqual(results, [], '关闭时不动任何工作区');
	} finally {
		process.stdout.write = original;
		process.env.PI_HUB_AUTO_SYNC = '1';
	}
	const log = chunks.join('');
	assert.match(log, /\[hub\] auto-sync /, '关闭也要打日志');
	assert.match(log, /PI_HUB_AUTO_SYNC=0/);
});

await ok('PI_HUB_AUTO_SYNC_MS：同一窗口内只跑一次（ticker 每分钟一跳不会反复扫）', async () => {
	process.env.PI_HUB_AUTO_SYNC = '0'; // 不真的跑 git：只看节流
	process.env.PI_HUB_AUTO_SYNC_MS = '600000';
	const job = autoSync.createAutoSyncJob();
	const original = process.stdout.write.bind(process.stdout);
	process.stdout.write = () => true;
	try {
		assert.deepEqual(await job.run(), [], '第一跳真跑（返回结果数组）');
		const second = await job.run();
		assert.equal(second.skipped, 'interval', `第二跳应被节流，实际 ${JSON.stringify(second)}`);
	} finally {
		process.stdout.write = original;
		delete process.env.PI_HUB_AUTO_SYNC_MS;
		delete process.env.PI_HUB_AUTO_SYNC;
	}
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败：`);
	for (const name of failures) console.error(' - ' + name);
}

await reportGate({
	name: 'check-hub-auto-sync',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `\n${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
