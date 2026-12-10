#!/usr/bin/env node
/**
 * 前端产物的原子换入：先构建到 `web/dist.next`，成功了再 rename 换进 `web/dist`。
 *
 *   npm run build:web:swap
 *
 * 为什么不能「rm -rf web/dist && npm run build:web」：
 * `web/vite.config.ts` 本来就开着 `emptyOutDir: true`，vite 只会在**开始写产物那一刻**清空 dist。
 * 先 `rm -rf` 等于把「没有产物」的窗口从「vite 清空的一瞬间」拉长到「整个构建时长」（几十秒）：
 * 服务是 `node --watch` 起的、静态资源直接读 `web/dist`，这期间每次刷新都是空目录
 * （旧口径回 `{"error":"not found"}`，用户看到的就是这个）。
 *
 * 本脚本的形状：
 *   1. 构建到同级目录 `web/dist.next`（**同一文件系统**，rename 才是原子的；不要用 `cp -r`，那会
 *      在 dist 里产出一段时间的中间态）；
 *   2. 构建成功（退出码 0 **且**产物里有 `index.html`）才换入：
 *      `dist → dist.old`、`dist.next → dist`、删 `dist.old`；
 *   3. 构建失败 / 产物不完整：**旧 dist 一个字节都不动**，退非 0，清掉半成品 `dist.next`。
 *
 * 换入本身是两次 rename（目录不能 rename 覆盖非空目录），中间仍有微秒级窗口 ——
 * 这正是 `server/index.ts` 在缺产物时回 503 可读页（而不是 JSON 404）的用处。
 *
 * 测试钩子（只有 `scripts/check-static-serve.mjs` 用，生产不需要设）：
 *   PI_WEB_DIST       改产物目录（默认 `<repo>/web/dist`；staging / backup 是它的 `.next` / `.old` 兄弟）
 *   PI_BUILD_WEB_CMD  改构建命令（`sh -c`；构建目录在环境变量 PI_BUILD_WEB_OUT 里给出）
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const webRoot = join(root, 'web');
const distDir = resolve(process.env.PI_WEB_DIST ?? join(webRoot, 'dist'));
const stageDir = `${distDir}.next`;
const backupDir = `${distDir}.old`;

const log = (line) => process.stdout.write(`[build:web:swap] ${line}\n`);
function fail(line, code) {
	process.stderr.write(`[build:web:swap] ${line}\n`);
	process.exit(code === 0 ? 1 : code);
}

/** 产物目录里有没有 index.html（构建退出 0 也可能什么都没产出，不能当成功）。 */
function hasIndex(dir) {
	try {
		return statSync(join(dir, 'index.html')).isFile();
	} catch {
		return false;
	}
}

/**
 * 用两次 rename 换入（同一文件系统内，不会出现「dist 里一半新一半旧」）。
 * 第二次失败 → 把 backup 挪回去：宁可还是旧产物，也不能让 dist 空着。
 */
function swapIn() {
	rmSync(backupDir, { recursive: true, force: true });
	const hadDist = existsSync(distDir);
	if (hadDist) renameSync(distDir, backupDir);
	try {
		renameSync(stageDir, distDir);
	} catch (error) {
		if (hadDist) renameSync(backupDir, distDir);
		throw error;
	}
	rmSync(backupDir, { recursive: true, force: true });
}

// 上次失败留下的半成品不能混进这次：一律从空目录开始（vite 自己也会 emptyOutDir）。
rmSync(stageDir, { recursive: true, force: true });
mkdirSync(dirname(stageDir), { recursive: true });

const custom = process.env.PI_BUILD_WEB_CMD;
const viteBin = join(root, 'node_modules', 'vite', 'bin', 'vite.js');
// vite 的 --outDir 相对 root（= web/）解析；staging 就在 web/ 下，所以这里是 `dist.next`。
const outArg = relative(webRoot, stageDir) || '.';
const build = custom
	? { cmd: 'sh', args: ['-c', custom] }
	: {
			cmd: process.execPath,
			args: [viteBin, 'build', '--config', join(webRoot, 'vite.config.ts'), '--outDir', outArg, '--emptyOutDir'],
		};

log(`构建到 ${stageDir}（旧产物 ${distDir} 在换入前不动）`);
const run = spawnSync(build.cmd, build.args, {
	cwd: root,
	stdio: 'inherit',
	env: { ...process.env, PI_BUILD_WEB_OUT: stageDir },
});

if (run.error) {
	rmSync(stageDir, { recursive: true, force: true });
	fail(`起不动构建进程：${run.error.message}；旧产物原样未动`, 1);
}
if (run.status !== 0) {
	rmSync(stageDir, { recursive: true, force: true });
	fail(`构建失败（退出码 ${run.status ?? 'null'}）；旧产物 ${distDir} 原样未动`, run.status ?? 1);
}
if (!hasIndex(stageDir)) {
	rmSync(stageDir, { recursive: true, force: true });
	fail(`构建退出 0 但 ${join(stageDir, 'index.html')} 不存在，不当成功；旧产物原样未动`, 1);
}

try {
	swapIn();
} catch (error) {
	fail(`换入失败：${error instanceof Error ? error.message : String(error)}（dist 已退回旧产物）`, 1);
}
log(`已换入 ${distDir}（旧产物已清理）`);
