#!/usr/bin/env node
/**
 * 回归检查：代码身份的多根解析（清单 #18b）。
 *
 *   node scripts/check-server-health-roots.mjs
 *
 * 为什么：`server/app-identity.ts` 原来只认 `REPO_ROOT` 一个 git 根。容器里 `server/` 是单独
 * bind mount 到 `/app/server` 的，`/app` 不在任何 git 仓库里，于是 `/api/health` 的
 * `code: { commit: null, … error: 'git -C /app rev-parse' }` 恒成立——**读不到，且不知道还能去哪读**。
 *
 * 候选顺序本身已搬到 `server/repo-root.ts`（与版本号共用）；这里锁的是**代码身份**那条口径：
 *  ① 第一个候选根就能读到 → 用它的 commit/branch/dirty，并且 `root` 报出**是哪个根**；
 *  ② 第一个根不是仓库、第二个是 → 回退成功（这就是部署态现场：`/app` 不是仓库，宿主仓库在后面）；
 *  ③ 全部失败 → `commit === null` + `error`，`error` 里**逐个列出试过的根**；不许写空串 /
 *     不许写 `'unknown'` / 不许拿别的仓库的 HEAD 充数；
 *  ④ 环境变量 `PI_CODE_ROOT` 优先于默认（`REPO_ROOT` 在它之后）；
 *  ⑤ 旧的单根调用口径（`readCodeIdentity('/path')`）不变。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

/** 模块缺失 / 导出口径没跟上也要落成断言失败（不是脚本崩溃）：红要说明缺的是哪个入口。 */
async function tryImport(path) {
	try {
		return await import(path);
	} catch (error) {
		return { __error: error instanceof Error ? error.message : String(error) };
	}
}
const identity = await tryImport(join(root, 'server/app-identity.ts'));
const paths = await tryImport(join(root, 'server/paths.ts'));
const repoRoot = await tryImport(join(root, 'server/repo-root.ts'));

const git = (dir, args) =>
	execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

/** /tmp 下造一个干净的 git 仓库（走 -c 传身份，不依赖用户的 git config）。 */
function makeRepo(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	git(dir, ['init', '-q']);
	execFileSync('git', ['-C', dir, '-c', 'user.name=check', '-c', 'user.email=check@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'fixture'], {
		encoding: 'utf8',
	});
	return dir;
}

const scratch = mkdtempSync(join(tmpdir(), 'turnpi-health-roots-'));
const emptyDirs = [];
/** 一个确定不是 git 仓库的目录（空目录；/tmp 的父级不会是仓库）。 */
function emptyDir() {
	const dir = join(scratch, `plain-${emptyDirs.length}`);
	mkdirSync(dir, { recursive: true });
	emptyDirs.push(dir);
	return dir;
}

try {
	const head = git(root, ['rev-parse', '--short', 'HEAD']);

	await ok('① 第一个候选根可用 → 用它，并把根报出来（root 字段）', () => {
		assert.equal(typeof identity.readCodeIdentity, 'function', `缺少 server/app-identity.ts 的 readCodeIdentity：${identity.__error ?? ''}`);
		const other = emptyDir();
		const code = identity.readCodeIdentity([root, other]);
		assert.equal(code.commit, head, `commit 要是第一个根的 HEAD：${JSON.stringify(code)}`);
		assert.equal(code.branch, git(root, ['rev-parse', '--abbrev-ref', 'HEAD']));
		assert.equal(code.dirty, git(root, ['status', '--porcelain']).length > 0, 'dirty 要按该根的工作树如实报');
		assert.equal(code.root, root, `root 要报出实际读到的根（不是候选列表第一个之外的猜测）：${code.root}`);
		assert.equal('error' in code, false, `读到了就不该带 error：${JSON.stringify(code)}`);
	});

	await ok('② 第一个根不是仓库、第二个是 → 回退成功（部署态现场：/app 没 .git）', () => {
		const notRepo = emptyDir();
		const code = identity.readCodeIdentity([notRepo, root]);
		assert.equal(code.commit, head, `第一个根读不到时要回退到第二个：${JSON.stringify(code)}`);
		assert.equal(code.root, root, `回退成功时 root 要指向第二个根：${code.root}`);
		assert.equal('error' in code, false, '最终读到了就不该带 error');
	});

	await ok('③ 全部失败 → null + error，error 列出试过的根，且没有空串/unknown', () => {
		const a = emptyDir();
		const b = emptyDir();
		const c = join(scratch, 'does-not-exist');
		const code = identity.readCodeIdentity([a, b, c]);
		assert.equal(code.commit, null, `全都读不到时 commit 必须是 null（不是空串 / 不是猜）：${JSON.stringify(code)}`);
		assert.equal(code.branch, null);
		assert.equal(code.dirty, null);
		assert.equal(code.root, null, '读不到就没有「用到的根」');
		assert.equal(typeof code.error, 'string', '失败原因要带出来（日志 / 排查都要）');
		assert.ok(code.error.length > 0, 'error 不能是空串');
		for (const dir of [a, b, c]) {
			assert.ok(code.error.includes(dir), `error 要逐个列出试过的根，缺 ${dir}：${code.error}`);
		}
		// 「读不到」不许变成假值：空串 / unknown / 空对象一律算违约。
		for (const [field, value] of Object.entries(code)) {
			assert.notEqual(value, '', `字段 ${field} 不能是空串（没测到要写 null）：${JSON.stringify(code)}`);
			assert.notEqual(value, 'unknown', `字段 ${field} 不能写 'unknown'（那会让人以为测到了）`);
		}
		assert.doesNotMatch(JSON.stringify(code), /""/, `整份身份里不该出现空串：${JSON.stringify(code)}`);
	});

	await ok('④ 环境变量 PI_CODE_ROOT 优先于 REPO_ROOT / cwd', () => {
		assert.equal(typeof repoRoot.repoRootCandidates, 'function', `缺少 server/repo-root.ts 的 repoRootCandidates：${repoRoot.__error ?? ''}`);
		const override = makeRepo('turnpi-code-root-override-');
		try {
			const env = { ...process.env, PI_CODE_ROOT: override };
			// `mountInfo: null` 把挂载反推关掉：这条用例只锁「env 覆盖 + REPO_ROOT / cwd 的顺序」。
			const candidates = repoRoot.repoRootCandidates({ env, cwd: root, mountInfo: null });
			assert.equal(candidates[0], resolve(override), `PI_CODE_ROOT 必须是第一个候选根：${candidates.join(' , ')}`);
			assert.equal(candidates[1], root, `REPO_ROOT 排第二；cwd 相同不重复占位：${candidates.join(' , ')}`);
			assert.equal(new Set(candidates).size, candidates.length, `候选根不许有重复：${candidates.join(' , ')}`);
			// 覆盖优先不只是排序：读出来的 commit 必须来自覆盖的那个仓库（与默认仓库的 HEAD 不同）。
			const code = identity.readCodeIdentity(candidates);
			const overrideHead = git(override, ['rev-parse', '--short', 'HEAD']);
			assert.equal(code.commit, overrideHead, `环境变量覆盖要赢过默认根：${JSON.stringify(code)}`);
			assert.equal(code.root, resolve(override), `root 要是覆盖的那个根：${code.root}`);
			assert.notEqual(code.commit, head, 'fixture 仓库的 HEAD 必须与默认仓库不同，否则这条用例证明不了优先级');
		} finally {
			rmSync(override, { recursive: true, force: true });
		}
	});

	await ok('⑤ 旧的单根调用口径不变（传字符串只试那一个根）', () => {
		const code = identity.readCodeIdentity(root);
		assert.equal(code.commit, head, `readCodeIdentity('/path') 要仍然按单根读：${JSON.stringify(code)}`);
		assert.equal(code.root, root);
		const missing = identity.readCodeIdentity(emptyDir());
		assert.equal(missing.commit, null, '单根读不到也是 null（不是空串）');
		assert.ok(missing.error.includes(missing.root ?? '') || missing.error.length > 0, '单根读不到也要有 error');
	});

	await ok('⑥ 默认入口（不传参数）用的是候选列表，不是单个 REPO_ROOT', () => {
		assert.ok(Array.isArray(repoRoot.CODE_ROOT_CANDIDATES), '缺少 repo-root.ts 的 CODE_ROOT_CANDIDATES（默认候选列表）');
		assert.ok(repoRoot.CODE_ROOT_CANDIDATES.length >= 3, `默认候选根至少要覆盖 env / REPO_ROOT / cwd：${JSON.stringify(repoRoot.CODE_ROOT_CANDIDATES)}`);
		// 没有挂载证据时 REPO_ROOT 排第一（关掉 mountinfo 才是确定性的：真实挂载随部署而变）。
		const plain = repoRoot.repoRootCandidates({ env: {}, cwd: root, mountInfo: null });
		assert.equal(plain[0], paths.REPO_ROOT, `没有 PI_CODE_ROOT / 挂载证据时 REPO_ROOT 排第一：${plain.join(' , ')}`);
		assert.ok(plain.includes(root), `候选列表要包含 REPO_ROOT：${plain.join(' , ')}`);
		// 源码口径：PI_CODE_ROOT 必须真的被读到（文档里承诺的覆盖入口），不是摆设。
		const source = readFileSync(join(root, 'server/repo-root.ts'), 'utf8');
		assert.match(source, /env\.PI_CODE_ROOT/, 'repo-root.ts 要读 PI_CODE_ROOT（覆盖入口）');
		const identitySource = readFileSync(join(root, 'server/app-identity.ts'), 'utf8');
		assert.match(identitySource, /CODE_ROOT_CANDIDATES/, 'app-identity.ts 默认要用候选列表，不许退回单根');
		assert.match(identitySource, /from '\.\/repo-root\.ts'/, 'app-identity.ts 的候选根要来自 repo-root.ts（与版本号共用）');
		const versionSource = readFileSync(join(root, 'server/app-version.ts'), 'utf8');
		assert.match(versionSource, /from '\.\/repo-root\.ts'/, 'app-version.ts 的根也要来自 repo-root.ts（不许各拼 REPO_ROOT）');
	});

	await ok('⑦ /api/health 的 code 里带着 root（读到的根也要吐出去）', async () => {
		const health = await tryImport(join(root, 'server/health.ts'));
		assert.equal(typeof health.healthPayload, 'function', `缺少 server/health.ts 的 healthPayload：${health.__error ?? ''}`);
		const code = identity.readCodeIdentity([emptyDir(), root]);
		const payload = health.healthPayload({ port: 44100, appVersion: null, piVersion: null, workspaces: 0, worktrees: 0, code });
		assert.equal(payload.code.root, root, `health 的 code.root 要是读到的那个根：${JSON.stringify(payload.code)}`);
		assert.equal(payload.code.commit, head);
		// 版本号的根也要报出去（这是本次修复的读侧证据：能看出「从哪读的」）。
		assert.ok('appVersionRoot' in payload, 'health 要报出 appVersionRoot（版本从哪个根读的）');
	});
} finally {
	rmSync(scratch, { recursive: true, force: true });
}

if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-server-health-roots',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败：${failures.join('；')}` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
