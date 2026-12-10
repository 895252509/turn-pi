#!/usr/bin/env node
/**
 * 前端产物的发布安全网：原子换入（A）+ 缺产物时的响应形状（B / C）。
 *
 *   node scripts/check-static-serve.mjs
 *
 * 起因（用户报的真故障）：合并时先 `rm -rf web/dist` 再 `npm run build:web`，
 * `node --watch` 重启后服务用空 dist 对外服务，每个页面请求都拿到 `{"error":"not found"}`。
 * 两处防线各自要有判据，缺一条就只剩「下次小心」：
 *
 *   A. 构建失败 → 旧 `dist` 内容与 md5 完全不变，且服务仍能正常出页面（`scripts/build-web-swap.mjs`）；
 *   B. 整份产物缺失 → `GET /` 是 **503** + 可读中文页（不是 200，也**不是** `{"error":"not found"}`）；
 *   C. `GET /api/<不存在>` → 仍是 **JSON 404**（接口契约不许被洗成 HTML）。
 *
 * 断言只锁性质（状态码 / content-type / 关键文案 / 「不是 JSON 错误体」），不锁整段 HTML 与下标：
 * 兜底页的排版一定会改，判据要能活过排版。
 *
 * 安全：全程只在 `mkdtemp` 目录里造 dist，开跑前显式断言「被测目录不是真的 `web/dist`」；
 * 绝不 `rm -rf web/dist`（正在跑的服务很可能正用它）。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const TOKEN = 'static-serve-test-token';
const realDist = join(root, 'web', 'dist');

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

/** 起 `scripts/build-web-swap.mjs`：构建命令换成假的（不真的跑 vite，判据只关心换入逻辑）。 */
function runSwap(distDir, buildCmd) {
	const script = join(root, 'scripts', 'build-web-swap.mjs');
	// 入口缺失必须是断言失败，不能让「子进程根本没起来（status=null）」冒充「失败时退了非 0」。
	assert.ok(existsSync(script), `缺原子换入入口 scripts/build-web-swap.mjs：${script}`);
	return spawnSync(process.execPath, [script], {
		cwd: root,
		encoding: 'utf8',
		env: { ...process.env, PI_WEB_DIST: distDir, PI_BUILD_WEB_CMD: buildCmd },
	});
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

	await ok('A1 构建失败 → 退出码非 0、旧 dist 的 md5 逐文件不变、半成品 dist.next 已清掉', () => {
		const run = runSwap(distDir, 'mkdir -p "$PI_BUILD_WEB_OUT/assets"; echo half > "$PI_BUILD_WEB_OUT/index.html"; exit 7');
		assert.notEqual(run.status, 0, `构建失败必须退非 0：${run.status}\n${run.stdout}${run.stderr}`);
		assert.deepEqual(fingerprint(distDir), before, '旧产物必须逐文件同 md5（不许被动过）');
		assert.equal(existsSync(`${distDir}.next`), false, '失败后不许留下半成品 staging 目录');
		assert.equal(existsSync(`${distDir}.old`), false, '失败后不该有 backup 目录');
		console.log('     ', (run.stderr || run.stdout).trim().split('\n').at(-1));
	});

	await ok('A2 构建退出 0 但产物里没有 index.html → 也算失败，旧 dist 不变', () => {
		const run = runSwap(distDir, 'mkdir -p "$PI_BUILD_WEB_OUT"; exit 0');
		assert.notEqual(run.status, 0, '「退出 0 但没产物」不能当成功换入');
		assert.deepEqual(fingerprint(distDir), before, '旧产物必须逐文件同 md5');
		assert.equal(existsSync(`${distDir}.next`), false);
	});

	await ok('A3 构建成功 → 新产物整体换入（不是 cp / 不是漏旧文件），临时目录已清理', () => {
		const run = runSwap(
			distDir,
			'mkdir -p "$PI_BUILD_WEB_OUT/assets"; echo "<!doctype html><title>NEW</title><p>SWAP-OK-v2</p>" > "$PI_BUILD_WEB_OUT/index.html"; echo new > "$PI_BUILD_WEB_OUT/assets/new.js"',
		);
		assert.equal(run.status, 0, `构建成功要退 0：${run.stdout}${run.stderr}`);
		const after = fingerprint(distDir);
		assert.ok(after.some((line) => line.startsWith('index.html ')), '换入后要有 index.html');
		assert.match(readFileSync(join(distDir, 'index.html'), 'utf8'), /SWAP-OK-v2/, '换入的必须是新产物');
		assert.equal(existsSync(join(distDir, 'assets', 'app.js')), false, '旧产物里的文件不该残留（这是换目录，不是覆盖写）');
		assert.equal(existsSync(`${distDir}.next`), false, '换入后 staging 目录要被 rename 掉');
		assert.equal(existsSync(`${distDir}.old`), false, '换入后 backup 目录要清掉');
	});

	await ok('A4 隔离实例起来了（静态目录指向临时 dist，端口不是生产 44100）', async () => {
		await startServer();
		assert.notEqual(port, 44100, '探针不许占用生产端口');
	});

	await ok('A5 服务在跑时再来一次失败构建：旧 dist 一个字节不动，首页仍 200 出页面', async () => {
		const live = fingerprint(distDir);
		const run = runSwap(distDir, 'mkdir -p "$PI_BUILD_WEB_OUT/assets"; echo half > "$PI_BUILD_WEB_OUT/index.html"; exit 9');
		assert.notEqual(run.status, 0, '失败构建必须退非 0');
		assert.deepEqual(fingerprint(distDir), live, '失败构建不许动到正在服务的 dist');
		const res = await get('/');
		assert.equal(res.status, 200, `首页要 200：${res.status}`);
		assert.match(res.body, /SWAP-OK-v2/, '拿到的要是当前 dist 的产物');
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

const okLine = `ok: ${passed} 项通过（原子换入 + 缺产物 503 可读页 + /api 仍 JSON 404）`;
await reportGate({
	name: 'check-static-serve',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `静态托管判据失败：${failures.join(' / ')}` : okLine,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failed: failures.length },
	human: failures.length ? { stderr: `失败 ${failures.length} 项：\n  - ${failures.join('\n  - ')}` } : okLine,
});
