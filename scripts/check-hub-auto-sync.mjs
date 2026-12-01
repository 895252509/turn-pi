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
import { mkdtempSync, rmSync } from 'node:fs';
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
