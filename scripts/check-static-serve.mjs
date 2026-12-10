#!/usr/bin/env node
/**
 * 前端产物的发布安全网：原地换入（A）+ 缺产物时的响应形状（B / C / D）。
 *
 *   node scripts/check-static-serve.mjs
 *
 * 起因（用户报的真故障）：合并时先 `rm -rf web/dist` 再 `npm run build:web`，
 * `node --watch` 重启后服务用空 dist 对外服务，每个页面请求都拿到 `{"error":"not found"}`。
 * 第一版修法（rename 整个 `web/dist` 目录）被审核用 inode 语义打回：线上 `web/dist` 是
 * `-v <宿主>/web/dist:/app/web/dist:ro` 的 bind mount，容器握着旧目录的 inode，
 * 宿主 rename + 删 backup 之后容器里就是**空目录**，站点停在兜底页直到重启容器。
 * 所以现在的判据必须是「目录本身不换、只换目录里的文件」。
 *
 * 断言分五组，缺一条就只剩「下次小心」：
 *
 *   A. 构建失败 → 旧 `dist` 内容与 md5 完全不变，且服务仍能正常出页面（`scripts/build-web-swap.mjs`）；
 *      构建成功 → 新内容进 `dist` 且 **dist 目录 inode 不变**（bind mount 的容器仍能看见新内容）；
 *   A4/A5. `dist` 整体缺失（首次部署 / 清空后）也能发布成功；失败时连目录都不建；
 *   A8. 换入期间**连续轮询**：`index.html` 引用的 assets 任何一次采样都不许 404；
 *   A9. **挂载语义**：用 docker 起一个挂 `-v <宿主dir>:/view:ro` 的一次性容器，发布后容器内能看到新内容
 *       且 `/view` 的 inode 不变（旧实现这里是空目录）；
 *   B. 整份产物缺失 → `GET /` 是 **503** + 可读中文页（不是 200，也**不是** `{"error":"not found"}`）；
 *   C. `GET /api/<不存在>` → 仍是 **JSON 404**（接口契约不许被洗成 HTML）；
 *   D. 产物在、单个文件缺 → 404 但可读（原来是 JSON）。
 *
 * 断言只锁性质（状态码 / content-type / 关键文案 / 「不是 JSON 错误体」 / inode、md5），不锁整段 HTML 与下标：
 * 兜底页的排版一定会改，判据要能活过排版。
 *
 * 安全：
 * - 全程只在 `mkdtemp` 目录里造 dist，开跑前显式断言「被测目录不是真的 `web/dist`」；
 *   绝不 `rm -rf web/dist`（正在跑的服务很可能正用它）。
 * - docker 用例的挂载目录不能放 `/tmp`：docker daemon 用的是**宿主**路径，容器里的 `/tmp` 是它自己的
 *   overlay，宿主上压根没有那个路径 —— docker 会静默建一个空目录挂上去（就是审核 repro 里那个「空目录」
 *   的同款陷阱）。所以找一个「宿主与容器同路径」的可写目录（`/proc/self/mountinfo` 里
 *   「挂载源 == 挂载点」的那个），没有就跳过并打印原因；`PI_SWAP_MOUNT_ROOT` 可显式指定。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const TOKEN = 'static-serve-test-token';
const realDist = join(root, 'web', 'dist');
const swapScript = join(root, 'scripts', 'build-web-swap.mjs');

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

/** 被测 dist 的「指纹」：相对路径 + 内容 md5，逐文件列出（不锁顺序，比较前排序）。 */
function fingerprint(dir) {
	if (!existsSync(dir)) return null;
	const out = [];
	const walk = (current) => {
		for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) walk(full);
			else out.push(`${relative(dir, full)} ${createHash('md5').update(readFileSync(full)).digest('hex')}`);
		}
	};
	walk(dir);
	return out.sort();
}

/** 造一个「构建命令」：产出带版本标记的 index.html + 它引用的 assets（判据要能分辨新旧两版）。 */
function buildCmd(tag, asset) {
	return [
		'mkdir -p "$PI_BUILD_WEB_OUT/assets"',
		`printf '<!doctype html><title>${tag}</title><script src="/assets/${asset}"></script><p>${tag}-INDEX</p>' > "$PI_BUILD_WEB_OUT/index.html"`,
		`echo "console.log('${tag}')" > "$PI_BUILD_WEB_OUT/assets/${asset}"`,
	].join('; ');
}

/** 起 `scripts/build-web-swap.mjs`：构建命令换成假的（不真的跑 vite，判据只关心换入逻辑）。 */
function runSwap(distDir, command, extraEnv = {}) {
	// 入口缺失必须是断言失败，不能让「子进程根本没起来（status=null）」冒充「失败时退了非 0」。
	assert.ok(existsSync(swapScript), `缺换入入口 scripts/build-web-swap.mjs：${swapScript}`);
	return spawnSync(process.execPath, [swapScript], {
		cwd: root,
		encoding: 'utf8',
		env: { ...process.env, PI_WEB_DIST: distDir, PI_BUILD_WEB_CMD: command, ...extraEnv },
	});
}

/** 同上，但异步：换入期间要让事件循环空出来跑轮询探针（spawnSync 会把探针一起挡死）。 */
function runSwapAsync(distDir, command, extraEnv = {}) {
	assert.ok(existsSync(swapScript), `缺换入入口 scripts/build-web-swap.mjs：${swapScript}`);
	const child = spawn(process.execPath, [swapScript], {
		cwd: root,
		env: { ...process.env, PI_WEB_DIST: distDir, PI_BUILD_WEB_CMD: command, ...extraEnv },
	});
	let output = '';
	child.stdout.on('data', (chunk) => (output += chunk));
	child.stderr.on('data', (chunk) => (output += chunk));
	return new Promise((done) => child.on('close', (status) => done({ status, output })));
}

/** 同步小睡（docker exec 轮询用；不需要事件循环）。 */
function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 找一个空闲端口（**绝不是 44100**：那是生产端口）。 */
async function freePort() {
	for (;;) {
		const port = await new Promise((resolvePort, reject) => {
			const srv = createServer();
			srv.once('error', reject);
			srv.listen(0, '127.0.0.1', () => {
				const { port: got } = srv.address();
				srv.close(() => resolvePort(got));
			});
		});
		if (port !== 44100) return port;
	}
}

const dir = mkdtempSync(join(tmpdir(), 'static-serve-'));
const distDir = join(dir, 'web', 'dist');
const freshDist = join(dir, 'fresh', 'dist');

let child = null;
let port = 0;

/** 隔离实例：临时 runtime / session / hub + 临时访问令牌；静态目录指向本用例的 dist。 */
async function startServer() {
	port = await freePort();
	const env = {
		...process.env,
		PORT: String(port),
		HOST: '127.0.0.1',
		PI_ACCESS_TOKEN: TOKEN,
		PI_RUNTIME_DIR: join(dir, 'runtime'),
		PI_HUB_DIR: join(dir, 'runtime', 'hub'),
		PI_HUB_DECISIONS_DIR: join(dir, 'runtime', 'hub', 'decisions'),
		PI_SESSION_DIR: join(dir, 'sessions'),
		PI_WORKSPACE: join(dir, 'ws'),
		PI_AGENT_DIR: join(dir, 'agent'),
		PI_AGENTS_DIR: join(dir, 'runtime', 'agents'),
		PI_MAIN_AGENT_DIR: join(dir, 'runtime', 'mainAgent'),
		PI_WAKES_DIR: join(dir, 'runtime', 'wakes'),
		PI_TOOLS_CACHE_FILE: join(dir, 'tools-cache.json'),
		PI_TOOL_AUDIT_FILE: join(dir, 'tool-audit.jsonl'),
		PI_WEB_DIR: distDir,
		// 网页代理默认监听 PORT+1：本用例不需要它，端口被占只会多一条噪声（甚至起不来）。
		PI_PREVIEW_PROXY_PORT: '0',
		PI_MCP: '0',
		// 夹具是「事实」：开机归一 / 自动续跑 / 工作区自动同步都不许改写它。
		PI_HUB_STARTUP_RECOVER: 'off',
		PI_HUB_AUTO_RESUME: 'off',
		PI_HUB_AUTO_SYNC: '0',
	};
	child = spawn(process.execPath, [join(root, 'server/index.ts')], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
	let log = '';
	child.stdout.on('data', (chunk) => {
		log += chunk;
	});
	child.stderr.on('data', (chunk) => {
		log += chunk;
	});
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		if (child.exitCode != null) throw new Error(`隔离实例提前退出（code=${child.exitCode}）：\n${log.slice(-2000)}`);
		if (log.includes('turn-pi listening')) return;
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`隔离实例 30s 内没起来：\n${log.slice(-2000)}`);
}

/** 页面请求：带访问令牌 Cookie（除 /api/health、manifest 之类的放行路径，静态路径都要鉴权）。 */
async function get(path) {
	const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { cookie: `pi_access=${TOKEN}` } });
	const body = await res.text();
	return { status: res.status, type: res.headers.get('content-type') ?? '', body };
}

/** 从 index.html 里抠出它引用的本地 assets（探针要逐个 GET）。 */
function indexAssets(html) {
	return [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]))];
}

/** 「可读 HTML 页」的公共判据：不是 JSON 错误体、有中文文案、没有外部资源引用。 */
function assertReadableHtml(res, status, words) {
	assert.equal(res.status, status, `状态码要是 ${status}：实际 ${res.status}\n${res.body.slice(0, 300)}`);
	assert.match(res.type, /text\/html/, `content-type 要是 text/html：实际 ${res.type}`);
	assert.doesNotMatch(res.body.trimStart(), /^\{/, `不能是 JSON 错误体：${res.body.slice(0, 200)}`);
	assert.doesNotMatch(res.body, /"error"\s*:\s*"not found"/, '不能出现 JSON 404 的错误体');
	for (const word of words) assert.ok(res.body.includes(word), `页面里要有可读文案「${word}」：${res.body.slice(0, 300)}`);
	// 缺产物那一刻所有静态资源都取不到：自带样式，不许再引外部 JS / CSS。
	assert.doesNotMatch(res.body, /<script\b/i, '兜底页不许引外部脚本');
	assert.doesNotMatch(res.body, /<link\b/i, '兜底页不许引外部样式表');
	assert.match(res.body, /<style>/i, '样式必须内联');
}

/* ------------------------- 挂载语义用例：docker 版 ------------------------- */

function docker(args, timeout = 60_000) {
	return spawnSync('docker', args, { encoding: 'utf8', timeout });
}

/** docker daemon 可用就返回 Server 版本，否则 null（例如 CI 里没有 socket）。 */
function dockerUsable() {
	const run = docker(['version', '--format', '{{.Server.Version}}'], 20_000);
	if (run.status !== 0) return null;
	return (run.stdout ?? '').trim() || 'unknown';
}

/** 本地挑一个能跑 `sleep` 的镜像：显式覆盖 → 本仓镜像 → 任意本地镜像（逐个试）。 */
function pickImage() {
	const candidates = [process.env.PI_SWAP_DOCKER_IMAGE, 'turn-pi:local', 'alpine:3'];
	const listed = docker(['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}'], 20_000);
	for (const image of (listed.stdout ?? '').split('\n').map((line) => line.trim())) {
		if (image && !image.startsWith('<none>')) candidates.push(image);
	}
	for (const image of candidates.filter(Boolean)) {
		if (docker(['image', 'inspect', image], 20_000).status !== 0) continue;
		if (docker(['run', '--rm', '--network', 'none', image, 'true'], 120_000).status === 0) return image;
	}
	return null;
}

/**
 * 找「宿主路径 == 容器路径」的可写目录（docker 的 `-v` 传的是宿主路径）。
 * `mountinfo` 的字段：`<id> <parent> <maj:min> <root> <mount point> …`，
 * root == mount point 说明这一层挂载在宿主上是同一个路径。
 */
function hostVisibleRoot() {
	const override = process.env.PI_SWAP_MOUNT_ROOT;
	if (override) return existsSync(override) ? override : null;
	let mountinfo = '';
	try {
		mountinfo = readFileSync('/proc/self/mountinfo', 'utf8');
	} catch {
		return null;
	}
	for (const line of mountinfo.split('\n')) {
		const fields = line.split(' - ')[0]?.split(' ');
		if (!fields || fields.length < 5) continue;
		const [, , , mountRoot, mountPoint] = fields;
		if (mountPoint === mountRoot && mountPoint !== '/' && existsSync(mountPoint)) return mountPoint;
	}
	return null;
}

try {
	// 安全前置：被测目录必须在 mkdtemp 下，且不是真的 web/dist。
	assert.ok(distDir.startsWith(dir), `被测 dist 必须在临时目录里：${distDir}`);
	assert.notEqual(resolve(distDir), resolve(realDist), '绝不能拿真的 web/dist 做用例');

	/* ------------------ A. 构建失败：旧 dist 一个字节都不动 ------------------ */

	mkdirSync(distDir, { recursive: true });
	writeFileSync(join(distDir, 'index.html'), '<!doctype html><title>OLD</title><p>OLD-DIST-v1</p>\n', 'utf8');
	mkdirSync(join(distDir, 'assets'), { recursive: true });
	writeFileSync(join(distDir, 'assets', 'app.js'), 'console.log("old");\n', 'utf8');
	const before = fingerprint(distDir);
	const inoBefore = statSync(distDir).ino;

	await ok('A1 构建失败 → 退出码非 0、旧 dist 的 md5 逐文件不变、半成品 dist.next 已清掉', () => {
		const run = runSwap(distDir, 'mkdir -p "$PI_BUILD_WEB_OUT/assets"; echo half > "$PI_BUILD_WEB_OUT/index.html"; exit 7');
		assert.notEqual(run.status, 0, `构建失败必须退非 0：${run.status}\n${run.stdout}${run.stderr}`);
		assert.deepEqual(fingerprint(distDir), before, '旧产物必须逐文件同 md5（不许被动过）');
		assert.equal(statSync(distDir).ino, inoBefore, '失败路径也不许动目录本身');
		assert.equal(existsSync(`${distDir}.next`), false, '失败后不许留下半成品 staging 目录');
		assert.equal(existsSync(`${distDir}.old`), false, '失败后不该有 backup 目录（那个目录换入算法已经废弃）');
		console.log('     ', (run.stderr || run.stdout).trim().split('\n').at(-1));
	});

	await ok('A2 构建退出 0 但产物里没有 index.html → 也算失败，旧 dist 不变', () => {
		const run = runSwap(distDir, 'mkdir -p "$PI_BUILD_WEB_OUT"; exit 0');
		assert.notEqual(run.status, 0, '「退出 0 但没产物」不能当成功换入');
		assert.deepEqual(fingerprint(distDir), before, '旧产物必须逐文件同 md5');
		assert.equal(existsSync(`${distDir}.next`), false);
	});

	await ok('A3 构建成功 → 新内容进 dist、旧文件被清、dist 目录 inode 不变（不是换目录）', () => {
		const run = runSwap(distDir, buildCmd('SWAP-OK-v2', 'new.js'));
		assert.equal(run.status, 0, `构建成功要退 0：${run.stdout}${run.stderr}`);
		const after = fingerprint(distDir);
		assert.ok(
			after.some((line) => line.startsWith('index.html ')),
			'换入后要有 index.html',
		);
		assert.match(readFileSync(join(distDir, 'index.html'), 'utf8'), /SWAP-OK-v2/, '换入的必须是新产物');
		assert.equal(existsSync(join(distDir, 'assets', 'new.js')), true, '新资源要落在 dist 里');
		assert.equal(existsSync(join(distDir, 'assets', 'app.js')), false, '旧产物里这次没有的文件要被删掉（不许堆积）');
		// 核心：目录本身不换。bind mount 的容器握着这个 inode，换目录 = 容器里变空目录。
		assert.equal(statSync(distDir).ino, inoBefore, 'dist 目录 inode 必须不变（bind mount 的 inode 语义）');
		assert.equal(existsSync(`${distDir}.next`), false, '换入后 staging 目录要被清掉');
		assert.equal(existsSync(`${distDir}.old`), false, '换入后不该有 backup 目录');
	});

	await ok('A4 dist 整体缺失（首次部署 / 清空后）→ 首次发布能成功建出完整产物', () => {
		rmSync(freshDist, { recursive: true, force: true });
		assert.equal(existsSync(freshDist), false);
		const run = runSwap(freshDist, buildCmd('FIRST-v1', 'first.js'));
		assert.equal(run.status, 0, `首次发布要退 0：${run.stdout}${run.stderr}`);
		assert.match(readFileSync(join(freshDist, 'index.html'), 'utf8'), /FIRST-v1/);
		assert.equal(existsSync(join(freshDist, 'assets', 'first.js')), true, '首次发布也要有 assets');
		assert.equal(existsSync(`${freshDist}.next`), false);
	});

	await ok('A5 dist 缺失 + 构建失败 → 连空目录都不许建（不能把「没产物」修成「空产物」）', () => {
		rmSync(join(dir, 'fresh'), { recursive: true, force: true });
		const run = runSwap(freshDist, 'mkdir -p "$PI_BUILD_WEB_OUT"; echo half > "$PI_BUILD_WEB_OUT/half.txt"; exit 5');
		assert.notEqual(run.status, 0);
		assert.equal(existsSync(freshDist), false, '构建失败时不许创建 dist 目录');
		assert.equal(existsSync(`${freshDist}.next`), false);
	});

	await ok('A6 隔离实例起来了（静态目录指向临时 dist，端口不是生产 44100，网页代理已禁用）', async () => {
		await startServer();
		assert.notEqual(port, 44100, '探针不许占用生产端口');
	});

	await ok('A7 服务在跑时再来一次失败构建：旧 dist 一个字节不动，首页仍 200 出页面', async () => {
		const live = fingerprint(distDir);
		const run = runSwap(distDir, 'mkdir -p "$PI_BUILD_WEB_OUT/assets"; echo half > "$PI_BUILD_WEB_OUT/index.html"; exit 9');
		assert.notEqual(run.status, 0, '失败构建必须退非 0');
		assert.deepEqual(fingerprint(distDir), live, '失败构建不许动到正在服务的 dist');
		const res = await get('/');
		assert.equal(res.status, 200, `首页要 200：${res.status}`);
		assert.match(res.body, /SWAP-OK-v2/, '拿到的要是当前 dist 的产物');
	});

	await ok('A8 换入期间连续轮询：index.html 引用的 assets 任何一次采样都不许 404（换入不停服）', async () => {
		const toV2 = runSwap(distDir, buildCmd('SLOT-OLD', 'slot-old.js'));
		assert.equal(toV2.status, 0, `准备用旧版本失败：${toV2.stdout}${toV2.stderr}`);

		const samples = [];
		const violations = [];
		let stopped = false;
		const probe = (async () => {
			while (!stopped) {
				const first = await get('/');
				if (first.status !== 200) {
					// 首页本身不可服（换目录算法在换入瞬间 dist 会消失）：再采一次确认它不是一闪而过的读数。
					const again = await get('/');
					if (again.status !== 200) violations.push(`GET / → ${first.status}/${again.status}（首页在这一刻不可服）`);
					continue;
				}
				const refs = indexAssets(first.body);
				const bad = [];
				for (const ref of refs) {
					const res = await get(ref);
					if (res.status !== 200) bad.push(`${ref} → ${res.status}`);
				}
				if (bad.length) {
					// 采样正好跨过换入（读到旧 index、随后它被换掉）不算违规：重读 index 确认它没变才算。
					const again = await get('/');
					if (again.body !== first.body) continue;
					violations.push(`index=${first.body.slice(0, 80)} 缺：${bad.join(', ')}`);
				}
				samples.push({ version: first.body.includes('SLOT-OLD') ? 'old' : 'new', refs: refs.length });
				await new Promise((r) => setTimeout(r, 2));
			}
		})();

		// 在 ①→②（旧 index + 新 assets）与 ②→③（新 index + 旧文件还没删）之间各停 250ms，
		// 让探针把两个窗口都采到；这两个暂停只有测试钩子会给。
		const run = await runSwapAsync(distDir, buildCmd('SLOT-NEW', 'slot-new.js'), { PI_BUILD_WEB_SWAP_DELAY_MS: '250' });
		stopped = true;
		await probe;

		assert.equal(run.status, 0, `换入要成功：${run.output}`);
		assert.deepEqual(violations, [], `有 ${violations.length} 次采样违反「index 与 assets 同时可服」：\n  ${violations.slice(0, 3).join('\n  ')}`);
		assert.ok(samples.length >= 10, `采样次数太少（${samples.length}），探针没跑起来`);
		assert.ok(samples.every((sample) => sample.refs >= 1), '每次采到的 index 都该引用至少一个 asset（否则这条判据是空的）');
		assert.ok(samples.some((sample) => sample.version === 'old'), '要采到旧入口那一版');
		assert.ok(samples.some((sample) => sample.version === 'new'), '要采到新入口那一版');
		const oldSamples = samples.filter((sample) => sample.version === 'old').length;
		console.log(
			`      采样 ${samples.length} 次（旧入口 ${oldSamples} / 新入口 ${samples.length - oldSamples}），index 与 assets 每次同时可服`,
		);
	});

	await ok('A9 挂载语义（docker）：-v <宿主dir>:/view:ro 的容器在发布后能看到新内容、/view inode 不变', () => {
		const server = dockerUsable();
		if (!server) {
			console.log('      SKIP：本机连不上 docker daemon；等价证明见 A3（发布前后 dist 目录 inode 不变）。');
			return;
		}
		const mountRoot = hostVisibleRoot();
		if (!mountRoot) {
			console.log('      SKIP：找不到「宿主与容器同路径」的可写目录（docker -v 传的是宿主路径，/tmp 不在宿主上）。');
			return;
		}
		const image = pickImage();
		if (!image) {
			console.log('      SKIP：本地没有能起 `sleep` 的镜像（可用 PI_SWAP_DOCKER_IMAGE 指定）。');
			return;
		}

		const scratch = mkdtempSync(join(mountRoot, '.static-serve-mount-'));
		const mounted = join(scratch, 'dist');
		const name = `pi-static-serve-${process.pid}`;
		let started = false;
		try {
			// 先在宿主上摆一版旧产物，再让容器把它挂进去（容器开机时记住的就是这个 inode）。
			mkdirSync(join(mounted, 'assets'), { recursive: true });
			writeFileSync(join(mounted, 'index.html'), '<!doctype html><title>MOUNT-OLD</title><script src="/assets/mount-old.js"></script>\n', 'utf8');
			writeFileSync(join(mounted, 'assets', 'mount-old.js'), 'console.log("old");\n', 'utf8');

			const up = docker(['run', '-d', '--rm', '--name', name, '-v', `${mounted}:/view:ro`, '--network', 'none', image, 'sleep', '300'], 120_000);
			assert.equal(up.status, 0, `起一次性容器失败：${up.stderr || up.stdout}`);
			started = true;
			const exec = (args) => docker(['exec', name, ...args], 60_000);

			// 等容器里的挂载就绪（容器刚起来时 exec 可能还没通）。
			let before = null;
			const deadline = Date.now() + 20_000;
			while (Date.now() < deadline) {
				const listed = exec(['ls', '-1', '/view']);
				if (listed.status === 0) {
					before = { files: listed.stdout.trim().split('\n').filter(Boolean), ino: exec(['stat', '-c', '%i', '/view']).stdout.trim() };
					break;
				}
				sleepSync(200);
			}
			assert.ok(before, '20s 内没能 exec 进容器');
			assert.deepEqual(before.files.sort(), ['assets', 'index.html'], `容器里先要看到旧挂载：${JSON.stringify(before)}`);
			assert.equal(exec(['cat', '/view/assets/mount-old.js']).stdout.includes('old'), true, '容器里要能读到旧资源');

			// 发布（宿主侧执行）——旧实现到这一步是 rename 整个目录，容器里会变空目录。
			const run = runSwap(mounted, buildCmd('MOUNT-NEW', 'mount-new.js'));
			assert.equal(run.status, 0, `发布要成功：${run.stdout}${run.stderr}`);

			const after = {
				files: exec(['ls', '-1', '/view']).stdout.trim().split('\n').filter(Boolean).sort(),
				index: exec(['cat', '/view/index.html']).stdout,
				ino: exec(['stat', '-c', '%i', '/view']).stdout.trim(),
			};
			assert.deepEqual(after.files, ['assets', 'index.html'], `容器里要能看到挂载目录（旧实现在这里是空目录）：${JSON.stringify(after.files)}`);
			assert.match(after.index, /MOUNT-NEW/, '容器里读到的必须是新 index.html');
			assert.deepEqual(
				exec(['ls', '-1', '/view/assets']).stdout.trim().split('\n').filter(Boolean).sort(),
				['mount-new.js'],
				'容器里要能看到新资源、旧资源已被清掉',
			);
			assert.equal(after.ino, before.ino, '/view 的 inode 必须不变（挂载是按 inode 记住的）');
			console.log(`      docker ${server} / ${image}: 容器内 /view = ${after.files.join(' ')}, inode ${after.ino}（发布前 ${before.ino}）`);
		} finally {
			if (started) docker(['rm', '-f', name], 60_000); // 只按自己的容器名删，绝不 pkill
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	/* ------------------ B. 整份产物缺失：503 + 可读页 ------------------ */

	await ok('B1 dist 整体缺失 → GET / 是 503 + 可读中文页（不是 200，也不是 JSON 错误体）', async () => {
		rmSync(distDir, { recursive: true, force: true }); // 只删临时目录里的 dist（顶部已断言不是真的 web/dist）
		const res = await get('/');
		assertReadableHtml(res, 503, ['产物', '构建']);
	});

	await ok('B2 同样缺产物时，非 API 的静态资源也不是 JSON（同一个兜底页）', async () => {
		const res = await get('/assets/app.js');
		assertReadableHtml(res, 503, ['产物', '构建']);
	});

	/* ------------------ C. API：真 404 仍是 JSON ------------------ */

	await ok('C1 缺产物时 GET /api/<不存在> 仍是 JSON 404（不许被洗成 HTML）', async () => {
		const res = await get('/api/definitely-not-a-route');
		assert.equal(res.status, 404, `API 404 要保持 404：${res.status}\n${res.body.slice(0, 200)}`);
		assert.match(res.type, /application\/json/, `content-type 要是 JSON：实际 ${res.type}`);
		const body = JSON.parse(res.body);
		assert.equal(typeof body.error, 'string', `body 要有 error 字段：${res.body.slice(0, 200)}`);
	});

	await ok('C2 产物在的时候，API 404 也还是 JSON（第二种状态不许分叉）', async () => {
		mkdirSync(distDir, { recursive: true });
		writeFileSync(join(distDir, 'index.html'), '<!doctype html><title>BACK</title><p>BACK-v3</p>\n', 'utf8');
		const res = await get('/api/definitely-not-a-route');
		assert.equal(res.status, 404);
		assert.match(res.type, /application\/json/);
		assert.equal(typeof JSON.parse(res.body).error, 'string');
	});

	/* ------------------ D. 产物在、只是这个文件不在：404 但可读 ------------------ */

	await ok('D1 产物存在但具体资源缺失 → 仍是 404，且是可读 HTML（原来只有 JSON）', async () => {
		const res = await get('/assets/not-there.js');
		assertReadableHtml(res, 404, ['页面不存在', '/assets/not-there.js']);
	});

	await ok('D2 产物恢复到 index.html 后首页重新变 200（503 不是粘住的）', async () => {
		const res = await get('/');
		assert.equal(res.status, 200);
		assert.match(res.body, /BACK-v3/);
	});
} finally {
	if (child?.pid) {
		// 只按自己的 pid 收，严禁 pkill（同容器里命令行是共用的，见 docs/hub-known-issues.md P17）。
		try {
			child.kill('SIGTERM');
		} catch {
			/* 已经退出 */
		}
	}
	rmSync(dir, { recursive: true, force: true });
}

const okLine = `ok: ${passed} 项通过（原地换入 + 挂载语义 + 缺产物 503 可读页 + /api 仍 JSON 404）`;
await reportGate({
	name: 'check-static-serve',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `静态托管判据失败：${failures.join(' / ')}` : okLine,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failed: failures.length },
	human: failures.length ? { stderr: `失败 ${failures.length} 项：\n  - ${failures.join('\n  - ')}` } : okLine,
});
