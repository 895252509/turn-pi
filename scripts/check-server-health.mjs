#!/usr/bin/env node
/**
 * 回归检查：/api/health 要能证明「新代码在跑」（清单 #18 / K10 的读侧缺口）。
 *
 *   node scripts/check-server-health.mjs
 *
 * 为什么：K10（`node --watch` 丢 inotify watch，改过几次的文件静默失去监听）没有便宜的根治办法，
 * 但**判断成本**可以降下来：以前要回答「新代码在跑吗」必须 `ss -lptnH 'sport = :44100'` + `ps -o lstart`。
 * health 只给 `ok / port / appVersion / piVersion` 时，「合并了 + health 200」会被当成「新代码在跑」。
 *
 * 守住的边界：
 *  ① 有进程启动时刻（`startedAt`）与 `pid`：两者一起能判「进程换过没有」；
 *  ② 有代码身份（`code.commit` / `code.branch` / `code.dirty`）：合并进来的 commit 和 health 报的对不上，
 *    或 `startedAt` 早于合并时刻，都说明**进程还是旧的**；
 *  ③ 读不到代码身份时写 `null` + `error`，不写空串 / 不假装成功（没测到 ≠ 测到了）；
 *  ④ `server/index.ts` 的 `/api/health` 真的把这些字段吐出去（走共享入口，不许各算一份）。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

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

/** 模块缺失也要落成断言失败（不是脚本崩溃）：红要说明缺的是哪个入口。 */
async function tryImport(path) {
	try {
		return await import(path);
	} catch (error) {
		return { __error: error instanceof Error ? error.message : String(error) };
	}
}
const identity = await tryImport(join(root, 'server/app-identity.ts'));
const health = await tryImport(join(root, 'server/health.ts'));

const git = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();

await ok('① health 里有进程启动时刻与 pid', () => {
	assert.equal(typeof health.healthPayload, 'function', `缺少 server/health.ts 的 healthPayload：${health.__error ?? ''}`);
	const payload = health.healthPayload({ port: 44100, appVersion: '0.3.0', piVersion: '0.0.0', workspaces: 1, worktrees: 0 });
	assert.equal(payload.ok, true);
	assert.equal(payload.port, 44100, '原有字段不能少（容器探活靠 ok / port）');
	assert.equal(payload.appVersion, '0.3.0');
	assert.equal(payload.pid, process.pid, 'pid 要是本进程（与 ps 对得上）');
	assert.equal(Number.isInteger(payload.startedAt), true, 'startedAt 必须是整数毫秒时间戳');
	// 启动时刻 = now - uptime：给 10s 容差（进程内 sleep / 时钟粒度）。
	const now = Date.now();
	const implied = now - Math.round(process.uptime() * 1000);
	assert.ok(Math.abs(payload.startedAt - implied) < 10_000, `startedAt 要等于进程启动时刻：${payload.startedAt} vs ${implied}`);
	assert.ok(payload.startedAt <= now, '启动时刻不可能在未来');
	// 真正的默认入口（不传就取本进程的真实值）。
	const live = health.healthPayload({ port: 44100, appVersion: null, piVersion: null, workspaces: 0, worktrees: 0 });
	assert.equal(live.pid, process.pid);
	assert.equal(live.startedAt, payload.startedAt, '同一次启动内是常量（不是每次请求现算）');
});

await ok('② 代码身份与本仓库 HEAD 对得上（commit / branch / dirty）', () => {
	assert.equal(typeof identity.readCodeIdentity, 'function', '要有 readCodeIdentity（代码身份唯一入口）');
	const code = identity.readCodeIdentity(root);
	assert.equal(code.commit, git(['rev-parse', '--short', 'HEAD']), `commit 要是当前 HEAD 的短 sha：${JSON.stringify(code)}`);
	assert.equal(code.branch, git(['rev-parse', '--abbrev-ref', 'HEAD']));
	assert.equal(code.dirty, git(['status', '--porcelain']).length > 0, 'dirty 要按工作树是否脏如实报');
	const payload = health.healthPayload({ port: 44100, appVersion: null, piVersion: null, workspaces: 0, worktrees: 0 });
	assert.equal(payload.code.commit, code.commit, 'health 报的就是启动时读到的那个 commit');
});

await ok('③ 读不到就写 null + error（不写空串、不假装成功）', () => {
	const dir = mkdtempSync(join(tmpdir(), 'turnpi-health-nogit-'));
	try {
		const code = identity.readCodeIdentity(dir);
		assert.equal(code.commit, null, `不是 git 仓库时 commit 必须是 null（不是空串 / 不是猜一个）：${JSON.stringify(code)}`);
		assert.equal(code.branch, null);
		assert.equal(code.dirty, null);
		assert.equal(typeof code.error, 'string', '失败原因要带出来（日志 / 排查都要）');
		assert.ok(code.error.length > 0, 'error 不能是空串');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await ok('④ /api/health 走共享入口，字段真的吐出去', () => {
	const index = readFileSync(join(root, 'server/index.ts'), 'utf8');
	assert.match(index, /from '\.\/health\.ts'/, '/api/health 要用共享的 health 模块（不许就地再算一份）');
	assert.match(index, /healthPayload\(/, 'health 分支要调 healthPayload');
	const start = index.indexOf("path === '/api/health'");
	assert.ok(start > 0, '找不到 /api/health 分支');
	const branch = index.slice(start, start + 600);
	for (const field of ['ok', 'port', 'appVersion', 'piVersion']) {
		assert.ok(branch.includes(field) || /healthPayload\(/.test(branch), `响应里少了原有字段 ${field}`);
	}
	// healthPayload 自己必须带齐这些字段（前端的 / 运维的判据都在这一个对象里）。
	const payload = health.healthPayload({ port: 44100, appVersion: null, piVersion: null, workspaces: 0, worktrees: 0 });
	for (const field of ['startedAt', 'pid', 'code']) {
		assert.ok(field in payload, `healthPayload 少了字段 ${field}`);
	}
});

if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-server-health',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败：${failures.join('；')}` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
