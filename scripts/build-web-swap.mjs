#!/usr/bin/env node
/**
 * 前端产物的「原地换入」发布：构建到挂载点之外的 `web/dist.next`，成功后把内容逐个文件
 * rename **进 `web/dist` 目录内部**（目录本身原地不动）。
 *
 *   npm run build:web:swap
 *
 * 两条禁令（都踩过，都会静默地把线上站点变成空页面）：
 *
 * ① 不许 `rm -rf web/dist && npm run build:web`。
 *    `web/vite.config.ts` 本来就开着 `emptyOutDir: true`，vite 只在**开始写产物那一刻**清空 dist；
 *    先 `rm -rf` 等于把「没有产物」的窗口从「vite 清空的一瞬间」拉长到「整个构建时长」（几十秒），
 *    服务是 `node --watch` 起的、静态资源直接读 `web/dist`，这期间每次刷新都只有兜底页。
 *
 * ② 不许 rename 整个 `web/dist` 目录（旧版本就是 `dist → dist.old`、`dist.next → dist`，
 *    已被审核用 inode 语义打回）。线上形态是 `-v <宿主>/web/dist:/app/web/dist:ro`
 *    （docker-compose.yml:69），容器开机时拿到的是**那个目录的 inode**：
 *      - 宿主把 `dist` rename 走 → 容器里的挂载还是旧 inode，看到的永远是旧内容；
 *      - 再把 `dist.old` 删掉 → 旧 inode 被 unlink，容器里的 `/app/web/dist` 变成**空目录**，
 *        站点停在兜底页上，直到重启容器才会重新解析挂载。
 *    `mountinfo` 里的挂载是**按 inode 记住的**，不是按路径每次重新查，所以「换目录」这条路
 *    在所有 bind mount / volume 部署上都不可用。**目标目录的 inode 必须始终不变。**
 *
 * 本脚本的形状（顺序不能换）：
 *   1. 构建到同级 `web/dist.next`（**在挂载点之外**，构建期间线上完全不受影响；
 *      rename 只在同一文件系统内原子，`dist.next` 与 `dist` 同在 `web/` 下）；
 *   2. 构建成功（退出码 0 **且**产物里有 `index.html`）才换入，`dist` 目录原地不动：
 *      ① 先加新：逐文件 rename 进 `dist`（已存在的同名文件被原子替换；vite 的 hash 文件名
 *         让新旧 chunk 天然不同名，所以旧 index 在整个 ① 期间引用到的旧文件都还在）；
 *      ② 再换入口：`index.html` 最后 rename —— 新入口落地时它引用的资源**已经**都在盘上了；
 *      ③ 再删旧：删掉 `dist` 里这次构建没有的文件（旧 chunk 否则会无限堆积），并清掉空目录；
 *   3. 构建失败 / 产物不完整：**旧 `dist` 一个字节都不动**（连目录都不建），退非 0。
 *
 * 为什么不变量成立：任何时刻 `dist/index.html` 要么是旧入口（① 期间，旧资源尚未删）
 * 要么是新入口（②之后，新资源已全部就位），不会出现「新入口 + 缺资源」。
 *
 * 重入：中断在 ③ 之前只会留下「新 + 旧」的超集（入口一定是完整的某一版），重跑一次就收敛；
 * 阶段目录每次都在开跑前清空重建，残留的半成品不会被拼进新产物。
 *
 * 测试钩子（只有 `scripts/check-static-serve.mjs` 用，生产不需要设）：
 *   PI_WEB_DIST               改产物目录（默认 `<repo>/web/dist`；staging 是它的 `.next` 兄弟）
 *   PI_BUILD_WEB_CMD          改构建命令（`sh -c`；构建目录在环境变量 PI_BUILD_WEB_OUT 里给出）
 *   PI_BUILD_WEB_SWAP_DELAY_MS 在 ①→②、②→③ 之间各停一会儿，给并发探针留出采样窗口
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, rmdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const webRoot = join(root, 'web');
const distDir = resolve(process.env.PI_WEB_DIST ?? join(webRoot, 'dist'));
const stageDir = `${distDir}.next`;
const delayMs = Math.max(0, Number(process.env.PI_BUILD_WEB_SWAP_DELAY_MS ?? 0) || 0);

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

/** 递归列出目录下的文件，相对路径统一用 `/`（跨平台比较稳定；空目录不进列表）。 */
function listFiles(dir) {
	const out = [];
	const walk = (current) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) walk(full);
			else out.push(relative(dir, full).split(sep).join('/'));
		}
	};
	if (existsSync(dir)) walk(dir);
	return out.sort();
}

/** 删掉空目录（保留 dir 本身：它就是挂载目标）。 */
function pruneEmptyDirs(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const full = join(dir, entry.name);
		pruneEmptyDirs(full);
		if (readdirSync(full).length === 0) rmdirSync(full);
	}
}

/**
 * 把一个文件挪到 `dist` 里的最终位置。
 *
 * - 同一文件系统内 `rename` 是原子的，且**目标目录本身不变**（这是本脚本的要害）；
 * - 目标已存在时 rename 直接原子替换，不会出现半个文件；
 * - 跨文件系统（有人在容器里跑、`dist` 是另一块盘上的 bind mount）会 EXDEV：先在同目录的
 *   隐藏临时名上落一份完整副本，再 rename 覆盖目标 —— 最终名依然是「整份出现」的。
 */
function moveInto(from, to) {
	mkdirSync(dirname(to), { recursive: true });
	try {
		renameSync(from, to);
		return;
	} catch (error) {
		if (error?.code !== 'EXDEV') throw error;
	}
	const temp = join(dirname(to), `.${basename(to)}.swap-${process.pid}`);
	copyFileSync(from, temp);
	renameSync(temp, to);
	rmSync(from, { force: true });
}

/** 同步阻塞 sleep，只给测试钩子用（要在换入阶段中间留窗口给探针）。 */
function pause(label) {
	if (delayMs <= 0) return;
	log(`测试钩子：${label} 停 ${delayMs}ms`);
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
}

/**
 * 把 `dist.next` 的内容换进 `dist` **目录内部**：先加新 → 再换 index → 最后删旧。
 * 不用 `cp -r`（那会在 dist 里产出一段新旧混杂的半成品），也不动 dist 目录本身。
 */
function publishIntoDist(files) {
	mkdirSync(distDir, { recursive: true });
	const keep = new Set(files);

	// ① 先加新：资源逐个 rename 到位（index.html 留到最后，见 ②）。
	for (const rel of files) {
		if (rel === 'index.html') continue;
		moveInto(join(stageDir, rel), join(distDir, rel));
	}
	pause('新资源已就位、旧 index 还在');

	// ② 再换入口：到这一刻它引用的每个资源都已经在盘上（原子替换旧 index.html）。
	moveInto(join(stageDir, 'index.html'), join(distDir, 'index.html'));
	pause('新 index 已就位、旧文件还没删');

	// ③ 最后删旧：这次构建没有的文件（旧 chunk 会无限堆积），再清掉变空的目录。
	for (const rel of listFiles(distDir)) {
		if (!keep.has(rel)) rmSync(join(distDir, rel), { force: true });
	}
	pruneEmptyDirs(distDir);
}

// 上次失败留下的半成品不能混进这次：一律从空目录开始（vite 自己也会 emptyOutDir）。
rmSync(stageDir, { recursive: true, force: true });
mkdirSync(dirname(stageDir), { recursive: true });

if (existsSync(distDir) && !statSync(distDir).isDirectory()) {
	fail(`${distDir} 存在但不是目录；不动它，先人工确认`, 1);
}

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
	publishIntoDist(listFiles(stageDir));
} catch (error) {
	rmSync(stageDir, { recursive: true, force: true });
	fail(
		`换入中断：${error instanceof Error ? error.message : String(error)}；` +
			`${distDir} 目录本身没动过（旧文件也都还在，可能多出部分新文件），重跑一次即可收敛`,
		1,
	);
}
if (!hasIndex(distDir)) fail(`换入后 ${join(distDir, 'index.html')} 不见了，索引与资源不一致`, 1);

rmSync(stageDir, { recursive: true, force: true });
log(`已换入 ${distDir}（目录 inode 未变，旧文件已清理）`);
