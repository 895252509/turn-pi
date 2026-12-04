#!/usr/bin/env node
/**
 * 回归检查：仓库根解析（「在跑的那份代码」到底在哪）。
 *
 *   node scripts/check-repo-root.mjs
 *
 * 为什么：`/api/health` 的 `appVersion` 一直是 0.2.0。根因不是没重启，而是 `REPO_ROOT`
 * 在容器里等于 `/app`，而 `/app/package.json` 是**镜像烘死的副本**（同名 turn-pi、版本停在
 * 构建时刻）；`server/` 才是从宿主仓库 bind mount 进来的真身。于是「重启」永远修不好。
 *
 * 守住的边界（对应 `server/repo-root.ts` 的契约）：
 *  ① `parseMountInfo` 是纯函数：认 `-` 分隔前的定长字段、解八进制转义、坏行只跳过自己；
 *  ② 挂载点 === 本模块目录 → 源路径去掉 `server` 那层就是仓库根（尾斜杠 / `.` 不影响）；
 *  ③ 嵌套挂载点（祖先 / 子孙）也能反推，且「精确挂载」与「祖先挂载」分组不同；
 *  ④ 候选清单：PI_CODE_ROOT / 精确挂载反推 / REPO_ROOT / 祖先挂载 / cwd / cwd 祖先都在里面且去重；
 *     **精确挂载必须赢过 REPO_ROOT**，否则镜像里那份同名副本会被 `name` 检查放过去 = 没修；
 *     这条按「谁被选中」验（⑩/⑪/⑫），**不按下标验**：base 里 REPO_ROOT 与挂载源是同一个路径，
 *     去重后位置天然不同——断言下标会变成「开发树绿、base 红」的假回归；
 *  ⑤ 候选成立要 `package.json` 的 `name === "turn-pi"`：只认文件存在会读到别人的版本；
 *  ⑥ 向上查找：先遇到别的 package.json 要跳过，命中 name=turn-pi 才停；
 *  ⑦ 全失败 → `root` / `version` 都是 null + error 里列出试过的根；不许回落成
 *     `"unknown"` / `"0.0.0"` / 空串（那会让人以为测到了）；
 *  ⑧ 用 `PI_MOUNTINFO_PATH` 注入假挂载表，跑一次真实 `readAppVersion()` 走完整链路
 *     （证明「物理来源」这条路真的被读到，而不是绕回 REPO_ROOT）；
 *  ⑨ `/api/health` 把「版本从哪个根读的」吐出去；
 *  ⑩ 现场（base / worktree 两种布局）解析出的根 `name === "turn-pi"`，版本等于仓库真实的 `package.json` 版本；
 *  ⑪ 辨伪：同名旧版本的烘死副本排在候选前面也不许赢（挂载证据必须压过它）；
 *  ⑫ `PI_CODE_ROOT` 是人的显式意图，压过挂载证据与烘死副本。
 *
 * 退出码：断言失败 → 1。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const repoRoot = await tryImport(join(root, 'server/repo-root.ts'));
const paths = await tryImport(join(root, 'server/paths.ts'));

const scratch = mkdtempSync(join(tmpdir(), 'turnpi-repo-root-'));
let fixtures = 0;

/** 造一个「仓库」：`package.json` 的 name / version 可控，`file: false` 表示干脆没有它。 */
function makeRepo({ name = 'turn-pi', version = '9.9.9', file = true } = {}) {
	const dir = join(scratch, `repo-${fixtures++}`);
	mkdirSync(join(dir, 'server'), { recursive: true });
	if (file) writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name, version }, null, '\t')}\n`, 'utf8');
	return dir;
}

/** 一行 mountinfo：定长字段 + `-` + 文件系统类型 / 源设备（与 `/proc/self/mountinfo` 同形）。 */
function mountLine({ mountPoint, source, fs = 'ext4', device = '/dev/sda1' }) {
	return `900 1 252:0 ${source} ${mountPoint} rw,relatime - ${fs} ${device} rw`;
}

/** 缺模块时给一条能直接照着修的断言，而不是 `undefined is not a function`。 */
function need(mod, name, what) {
	assert.equal(typeof mod[name], 'function', `缺少 server/repo-root.ts 的 ${name}（${what}）：${mod.__error ?? ''}`);
}

try {
	await ok('① parseMountInfo 纯函数：认定长字段、解八进制转义、坏行只跳过自己', () => {
		need(repoRoot, 'parseMountInfo', '挂载表解析');
		const text = [
			mountLine({ mountPoint: '/app/server', source: '/workspace/turn-pi/server/' }),
			mountLine({ mountPoint: '/data/my\\040repo', source: '/srv/my\\040repo' }),
			'garbage line without separator',
			'',
		].join('\n');
		const entries = repoRoot.parseMountInfo(text);
		assert.equal(entries.length, 2, `坏行要跳过、好行不能少：${JSON.stringify(entries)}`);
		assert.deepEqual(entries[0], { mountPoint: '/app/server', root: '/workspace/turn-pi/server/' });
		assert.deepEqual(entries[1], { mountPoint: '/data/my repo', root: '/srv/my repo' }, 'mountinfo 用 \\040 表示空格，必须解码');
	});

	await ok('② 挂载点 === 本模块目录 → 源路径去掉 server 那层就是仓库根（尾斜杠不影响）', () => {
		need(repoRoot, 'mountRootCandidates', '挂载点反推候选根');
		// 尾斜杠故意留着：内核不会给，但注入的假数据会，不能让「少一个斜杠」变成读不到。
		const found = repoRoot.mountRootCandidates(
			[{ mountPoint: '/app/server/', root: '/workspace/turn-pi/server/' }],
			'/app/server',
			1,
		);
		assert.deepEqual(found.exact, ['/workspace/turn-pi'], `精确挂载点要反推出仓库根：${JSON.stringify(found)}`);
		assert.deepEqual(found.nested, [], '同一个目录不该同时算精确与嵌套');
	});

	await ok('③ 嵌套挂载点（祖先 / 子孙）也能反推，分组与精确挂载分开', () => {
		need(repoRoot, 'mountRootCandidates', '挂载点反推候选根');
		// 祖先：整个 /app 挂自仓库根，模块在 /app/server。
		const ancestor = repoRoot.mountRootCandidates(
			[{ mountPoint: '/app', root: '/workspace/turn-pi' }],
			'/app/server',
			1,
		);
		assert.deepEqual(ancestor.nested, ['/workspace/turn-pi'], `祖先挂载要能反推：${JSON.stringify(ancestor)}`);
		assert.deepEqual(ancestor.exact, []);

		// 子孙：只挂了 server/hub，模块目录在它上面。
		const descendant = repoRoot.mountRootCandidates(
			[{ mountPoint: '/app/server/hub', root: '/workspace/turn-pi/server/hub' }],
			'/app/server',
			1,
		);
		assert.deepEqual(descendant.nested, ['/workspace/turn-pi'], `子孙挂载要能反推：${JSON.stringify(descendant)}`);

		// 精确 + 祖先同时存在：精确归 exact，祖先归 nested（调用方据此排优先级）。
		const both = repoRoot.mountRootCandidates(
			[
				mountLine({ mountPoint: '/app', source: '/workspace/turn-pi' }),
				mountLine({ mountPoint: '/app/server', source: '/workspace/turn-pi/server' }),
			].map((line) => repoRoot.parseMountInfo(line)[0]),
			'/app/server',
			1,
		);
		assert.deepEqual(both.exact, ['/workspace/turn-pi'], `精确挂载单独一组：${JSON.stringify(both)}`);
		assert.deepEqual(both.nested, ['/workspace/turn-pi'], `祖先挂载单独一组：${JSON.stringify(both)}`);

		// 无关挂载条目不得产生候选。
		const unrelated = repoRoot.mountRootCandidates(
			[{ mountPoint: '/var/log', root: '/srv/log' }],
			'/app/server',
			1,
		);
		assert.deepEqual(unrelated, { exact: [], nested: [] }, '与本模块无关的挂载点不许当候选');
	});

	await ok('④ 候选清单：PI_CODE_ROOT / 挂载源 / REPO_ROOT / cwd 都在里面且不重复（不断言谁排第几）', () => {
		need(repoRoot, 'repoRootCandidates', '候选根清单');
		assert.equal(typeof paths.REPO_ROOT, 'string', `缺少 paths.ts 的 REPO_ROOT：${paths.__error ?? ''}`);
		const mounts = [
			mountLine({ mountPoint: '/app', source: '/workspace/turn-pi' }),
			mountLine({ mountPoint: '/app/server', source: '/workspace/turn-pi/server' }),
		].join('\n');
		const ordered = repoRoot.repoRootCandidates({
			env: { PI_CODE_ROOT: '/opt/pinned-turn-pi' },
			cwd: '/app',
			mountInfo: mounts,
			moduleDir: '/app/server',
			moduleDepth: 1,
		});
		for (const expected of ['/opt/pinned-turn-pi', '/workspace/turn-pi', paths.REPO_ROOT, '/app']) {
			assert.ok(ordered.includes(expected), `候选里缺 ${expected}：${ordered.join(' , ')}`);
		}
		assert.equal(new Set(ordered).size, ordered.length, `候选根不许有重复：${ordered.join(' , ')}`);
		// 故意不断言下标：「精确挂载排在 REPO_ROOT 之前」是**结果**性质，不是位置性质。
		// base 里 REPO_ROOT 就是挂载源、去重后只剩一个（index 1），worktree 里是两个路径（index 2）——
		// 同一份代码在两种布局下位置不同，锁下标只会得到「开发树绿、base 红」。
		// 顺序由 server/repo-root.ts 的注释维护；这里验「谁在候选里」，⑩/⑪/⑫ 验「谁赢」。

		// 没有挂载证据（非 Linux / 读不到）时退回 REPO_ROOT，且不抛；顺序同样用结果验：
		// 本机的 /app/package.json 也是同名烘死副本（name=turn-pi、版本旧），落到 cwd 就是没修。
		const plain = repoRoot.repoRootCandidates({ env: {}, cwd: '/app', mountInfo: null });
		assert.ok(plain.includes(paths.REPO_ROOT), `没有挂载证据时 REPO_ROOT 还要在候选里：${plain.join(' , ')}`);
		assert.ok(plain.includes('/app'), `cwd 要进候选：${plain.join(' , ')}`);
		assert.equal(repoRoot.resolveRepoRoot(plain).root, paths.REPO_ROOT, `没有挂载证据时要退回 REPO_ROOT，不是 cwd：${plain.join(' , ')}`);

		// cwd 向上查找有上限：多爬一层就多一次撞到别的仓库的机会。
		assert.deepEqual(
			repoRoot.ancestorRoots('/a/b/c/d/e'),
			['/a/b/c/d', '/a/b/c', '/a/b'],
			`cwd 祖先最多 ${repoRoot.REPO_ROOT_MAX_ANCESTORS} 层`,
		);
		assert.deepEqual(repoRoot.ancestorRoots('/'), [], '根目录没有祖先（不许死循环）');

		// base 布局：REPO_ROOT 与挂载源是**同一个路径**（去重后只剩一次，位置天然变前）。
		// 这是本单的病根：旧断言用下标锁「挂载证据在 REPO_ROOT 之前」，这里 index 只到 1 → 直接红。
		// 换成用注入同步复现这种布局，断言性质（只出现一次、且解析到它）。
		const samePath = mountLine({ mountPoint: '/app/server', source: join(paths.REPO_ROOT, 'server') });
		const baseLike = repoRoot.repoRootCandidates({
			env: {},
			cwd: '/app',
			mountInfo: samePath,
			moduleDir: '/app/server',
			moduleDepth: 1,
		});
		assert.equal(baseLike.filter((p) => p === paths.REPO_ROOT).length, 1, `同一个根只许出现一次：${baseLike.join(' , ')}`);
		assert.equal(
			repoRoot.resolveRepoRoot(baseLike).root,
			paths.REPO_ROOT,
			`REPO_ROOT 与挂载源同路径（base 布局）时要解析到它：${baseLike.join(' , ')}`,
		);
	});

	await ok('⑤ 候选成立要 name === turn-pi：只有文件存在不算，读别人的 package.json 比读不到更糟', () => {
		need(repoRoot, 'resolveRepoRoot', '按候选顺序解析仓库根');
		const real = makeRepo({ version: '9.9.9' });
		const impostor = makeRepo({ name: 'some-other-project', version: '1.0.0' });
		const noPackage = makeRepo({ file: false });
		const missing = join(scratch, 'does-not-exist');
		const found = repoRoot.resolveRepoRoot([impostor, noPackage, missing, real]);
		assert.equal(found.root, real, `要跳过包名不匹配 / 没 package.json / 不存在的目录：${JSON.stringify(found)}`);
		assert.equal(found.version, '9.9.9');
		assert.deepEqual(found.tried, [impostor, noPackage, missing, real], '试过的根要按顺序留痕');
		assert.equal('error' in found, false, '读到了就不该带 error');

		// 读到了 package.json 却没有 version：根是真的，版本只能 null（不猜）。
		const noVersion = makeRepo({ file: false });
		writeFileSync(join(noVersion, 'package.json'), JSON.stringify({ name: 'turn-pi' }), 'utf8');
		const lacking = repoRoot.resolveRepoRoot([noVersion]);
		assert.equal(lacking.root, noVersion);
		assert.equal(lacking.version, null, '没有 version 就是 null');
		assert.match(lacking.error ?? '', /version/, `原因要说清是缺 version：${lacking.error}`);
	});

	await ok('⑥ 向上查找：先遇到别的 package.json 要跳过，命中 name=turn-pi 才停', () => {
		const outer = makeRepo({ version: '9.9.9' });
		const inner = join(outer, 'a', 'b');
		mkdirSync(inner, { recursive: true });
		writeFileSync(join(inner, 'package.json'), JSON.stringify({ name: 'other-project', version: '7.7.7' }), 'utf8');
		const cwd = join(inner, 'c');
		mkdirSync(cwd, { recursive: true });
		const found = repoRoot.resolveRepoRoot(repoRoot.ancestorRoots(cwd));
		assert.equal(found.root, outer, `要跳过中间的别的项目、命中外层仓库：${JSON.stringify(found)}`);
		assert.equal(found.version, '9.9.9');
		assert.ok(found.tried.includes(inner), `中间那层也要出现在 tried 里：${found.tried.join(' , ')}`);
	});

	await ok('⑦ 全失败 → null + error 列出试过的根；不许 unknown / 0.0.0 / 空串', () => {
		const a = makeRepo({ name: 'not-turn-pi' });
		const b = makeRepo({ file: false });
		const c = join(scratch, 'no-such-dir');
		const found = repoRoot.resolveRepoRoot([a, b, c]);
		assert.equal(found.root, null, `全都读不到时 root 必须是 null：${JSON.stringify(found)}`);
		assert.equal(found.version, null, `版本也必须是 null（不是 '' / 'unknown' / '0.0.0'）：${JSON.stringify(found)}`);
		assert.equal(typeof found.error, 'string', '失败原因要带出来');
		assert.ok(found.error.length > 0, 'error 不能是空串');
		for (const dir of [a, b, c]) {
			assert.ok(found.error.includes(dir), `error 要逐个列出试过的根，缺 ${dir}：${found.error}`);
		}
		assert.doesNotMatch(JSON.stringify(found), /"unknown"|"0\.0\.0"/, `不许回落成假值：${JSON.stringify(found)}`);
		assert.doesNotMatch(JSON.stringify(found), /""/, `不许出现空串：${JSON.stringify(found)}`);
	});

	await ok('⑧ PI_MOUNTINFO_PATH 注入假挂载表 → readAppVersion() 走完整链路读到物理来源', async () => {
		// 部署态现场：模块目录（这里就是本 checkout 的 server/）是 bind mount，源在别处。
		const deployed = makeRepo({ version: '9.9.9' });
		const fakeMountinfo = join(scratch, 'mountinfo');
		writeFileSync(
			fakeMountinfo,
			`${mountLine({ mountPoint: paths.SERVER_DIR, source: join(deployed, 'server') })}\n`,
			'utf8',
		);
		process.env.PI_MOUNTINFO_PATH = fakeMountinfo;
		delete process.env.PI_CODE_ROOT;
		const version = await tryImport(join(root, 'server/app-version.ts'));
		assert.equal(typeof version.readAppVersion, 'function', `缺少 server/app-version.ts 的 readAppVersion：${version.__error ?? ''}`);
		assert.equal(version.APP_VERSION, '9.9.9', `要读到挂载源那份 package.json，而不是 REPO_ROOT 那份：${JSON.stringify(version.APP_VERSION_INFO)}`);
		assert.equal(version.APP_VERSION_ROOT, deployed, `要报出实际读的根：${version.APP_VERSION_ROOT}`);
		assert.notEqual(version.APP_VERSION_ROOT, paths.REPO_ROOT, '根不能还是 REPO_ROOT（那正是 0.2.0 的来源）');
		// 现场重算一次也要走同一条链（不是只有模块加载时对）。
		assert.equal(version.readAppVersion(), '9.9.9');
		assert.equal(version.readAppVersionInfo().root, deployed);

		// 只给「别的项目」的根 → 读不到就是 null（不猜）。
		assert.equal(version.readAppVersion([makeRepo({ name: 'other' })]), null);
	});

	await ok('⑨ /api/health 报出 appVersionRoot；读不到时 appVersion 为 null + 原因（不回落）', async () => {
		const health = await tryImport(join(root, 'server/health.ts'));
		assert.equal(typeof health.healthPayload, 'function', `缺少 server/health.ts 的 healthPayload：${health.__error ?? ''}`);
		const deployed = makeRepo({ version: '9.9.9' });
		const payload = health.healthPayload({
			port: 44100,
			appVersion: '9.9.9',
			appVersionRoot: deployed,
			piVersion: null,
			workspaces: 0,
			worktrees: 0,
		});
		assert.equal(payload.appVersion, '9.9.9');
		assert.equal(payload.appVersionRoot, deployed, `health 要报出「版本从哪读的」：${JSON.stringify(payload)}`);
		assert.equal('appVersionError' in payload, false, '读到了就不该带 error');

		const failed = repoRoot.resolveRepoRoot([makeRepo({ name: 'other' }), join(scratch, 'nope')]);
		const failedPayload = health.healthPayload({
			port: 44100,
			appVersion: null,
			appVersionRoot: null,
			appVersionError: failed.error,
			piVersion: null,
			workspaces: 0,
			worktrees: 0,
		});
		assert.equal(failedPayload.appVersion, null, `读不到时 appVersion 必须是 null：${JSON.stringify(failedPayload)}`);
		assert.equal(failedPayload.appVersionRoot, null);
		assert.equal(typeof failedPayload.appVersionError, 'string', '读不到要带原因');
		assert.ok(failedPayload.appVersionError.includes(failed.tried[0]), `原因里要有试过的根：${failedPayload.appVersionError}`);
		assert.notEqual(failedPayload.appVersion, 'unknown');
		assert.notEqual(failedPayload.appVersion, '0.0.0');
		assert.notEqual(failedPayload.appVersion, '');

		// 源码口径：版本号不许再自己去 paths 拼 package.json，health / index 要真的把根吐出去。
		assert.doesNotMatch(
			readFileSync(join(root, 'server/app-version.ts'), 'utf8'),
			/PACKAGE_JSON/,
			'app-version.ts 不许再自己拼 REPO_ROOT/package.json（走 repo-root.ts）',
		);
		assert.match(readFileSync(join(root, 'server/health.ts'), 'utf8'), /appVersionRoot/, 'health 的响应体要有 appVersionRoot');
		assert.match(
			readFileSync(join(root, 'server/index.ts'), 'utf8'),
			/appVersionRoot: APP_VERSION_ROOT/,
			'/api/health 要把实际用的根传进去',
		);
	});

	await ok('⑩ 结果性质：现场解析出的根 name=turn-pi，版本等于仓库真实的 package.json（两种布局都成立）', () => {
		need(repoRoot, 'resolveRepoRoot', '按候选顺序解析仓库根');
		// 信赖源：本测试文件自己所在的仓库（base 里是 /workspace/turn-pi，worktree 里是 checkout 本身）。
		// 版本号不写死：以后 bump 版本时这条断言跟着仓库走，不会变成一条假绿。
		const trusted = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
		assert.equal(trusted.name, 'turn-pi', `本仓库的 package.json 名字不对：${JSON.stringify(trusted)}`);
		assert.equal(typeof trusted.version, 'string', `本仓库的 package.json 没有 version：${JSON.stringify(trusted)}`);

		// ⑧ 注入过的 env 要清掉，否则这里读到的是那张假挂载表里的夹具根（版本 9.9.9）。
		const savedMountInfo = process.env.PI_MOUNTINFO_PATH;
		const savedCodeRoot = process.env.PI_CODE_ROOT;
		delete process.env.PI_MOUNTINFO_PATH;
		delete process.env.PI_CODE_ROOT;
		let live;
		try {
			live = repoRoot.resolveRepoRoot();
		} finally {
			if (savedMountInfo !== undefined) process.env.PI_MOUNTINFO_PATH = savedMountInfo;
			if (savedCodeRoot !== undefined) process.env.PI_CODE_ROOT = savedCodeRoot;
		}
		assert.equal(typeof live.root, 'string', `现场必须解析出仓库根（两种布局都不许 null）：${JSON.stringify(live)}`);
		// 故意不断言「就是本 checkout / 就是 REPO_ROOT」：那是位置，不是性质。
		// base 里它等于 REPO_ROOT，部署容器里它是挂载源，两种都是对的——要锁的是「读到的版本是真的」。
		const resolved = JSON.parse(readFileSync(join(live.root, 'package.json'), 'utf8'));
		assert.equal(resolved.name, 'turn-pi', `解析出的根不是本仓库：${JSON.stringify(resolved)}`);
		assert.equal(resolved.version, trusted.version, `版本要等于仓库真实版本 ${trusted.version}：${JSON.stringify(live)}`);
		assert.equal(live.version, trusted.version, `resolveRepoRoot 报的版本要来自真身：${JSON.stringify(live)}`);
	});

	await ok('⑪ 辨伪：同名旧版本的烘死副本排在候选前面也不许赢（挂载证据必须压过它）', () => {
		need(repoRoot, 'repoRootCandidates', '候选根清单');
		const trustedVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
		const real = makeRepo({ version: trustedVersion });
		const stale = makeRepo({ version: '0.0.1' }); // 镜像烘死的副本：同样 name=turn-pi，版本停在构建时刻。
		// 部署态现场：进程从 stale 副本起（moduleDir = stale/server、cwd = stale），
		// 但 server/ 实际 bind mount 自 real 仓库 → 只有挂载表能证明真身在哪。
		const mounts = mountLine({ mountPoint: join(stale, 'server'), source: join(real, 'server') });
		const ordered = repoRoot.repoRootCandidates({
			env: {},
			cwd: stale,
			mountInfo: mounts,
			moduleDir: join(stale, 'server'),
			moduleDepth: 1,
		});
		const found = repoRoot.resolveRepoRoot(ordered);
		assert.equal(found.root, real, `必须解析到挂载源那份真身，不是烘死副本：${JSON.stringify(found)}`);
		assert.notEqual(found.root, stale, `烘死副本不许冒充真身：${JSON.stringify(found)}`);
		assert.equal(found.version, trustedVersion, `版本要来自真身 ${trustedVersion}：${JSON.stringify(found)}`);
		assert.notEqual(found.version, '0.0.1', `读到的还是烘死副本的版本：${JSON.stringify(found)}`);
	});

	await ok('⑫ PI_CODE_ROOT 是人的显式意图：压过挂载证据与烘死副本', () => {
		const pinned = makeRepo({ version: '9.9.7' });
		const real = makeRepo({ version: '9.9.8' });
		const stale = makeRepo({ version: '0.0.1' });
		const mounts = mountLine({ mountPoint: join(stale, 'server'), source: join(real, 'server') });
		const ordered = repoRoot.repoRootCandidates({
			env: { PI_CODE_ROOT: pinned },
			cwd: stale,
			mountInfo: mounts,
			moduleDir: join(stale, 'server'),
			moduleDepth: 1,
		});
		assert.equal(repoRoot.resolveRepoRoot(ordered).root, pinned, `部署者显式指定的根必须赢：${ordered.join(' , ')}`);
	});
} finally {
	rmSync(scratch, { recursive: true, force: true });
}

if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-repo-root',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败：${failures.join('；')}` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
