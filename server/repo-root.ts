/**
 * 「在跑的那份代码」的仓库根：唯一解析点（版本号与代码身份共用）。
 *
 * 为什么必须有这一层：`REPO_ROOT` 是**容器内的路径**（本模块在 `/app/server`，于是根是 `/app`）。
 * 容器里 compose 只把 `server/` 与 `web/dist` 挂进来，`/app/package.json` 是镜像里烘死的那一份：
 * 它也叫 `turn-pi`，版本却停在构建时刻（现场：`/app/package.json` = 0.2.0，仓库根那份 = 0.3.0）。
 * 于是只认 `REPO_ROOT` 的版本号永远读旧值——重启也修不好，因为读的永远是镜像里那份。
 *
 * 候选顺序（顺序本身就是这条规则的语义，别随手调）：
 *  1. `PI_CODE_ROOT`——部署者显式说「这份代码的仓库在哪」，人的意图优先于任何推断；
 *  2. **本模块目录本身是挂载点时反推的源路径**（`/app/server` ← `/workspace/turn-pi/server`）：
 *     这是唯一能证明「进程 import 的这些文件物理上来自哪里」的证据。镜像里的副本与真身同名，
 *     很容易被 `name` 检查放过去，所以这一项必须排在 `REPO_ROOT` 之前，否则等于没修；
 *  3. `REPO_ROOT`——本模块的上一级。本地直跑 / 非容器布局命中这个；容器里它可能就是那份
 *     烘死的副本，所以只作兜底；
 *  4. **祖先挂载点反推的源路径**（例如 `/app` 整目录挂自仓库根）：证据比第 2 项弱
 *     （一个祖先挂载可能覆盖很多无关子树），但比纯猜测强，排在 cwd 之前；
 *  5. `process.cwd()`——从仓库根以外的目录启动时还靠得上；
 *  6. cwd 之上 {@link REPO_ROOT_MAX_ANCESTORS} 层——上限写小是故意的：每多爬一层就多一次
 *     撞到**别的仓库**的机会（`name` 检查能挡住大多数，但不是全部；报错仓库的版本比报 null 更糟）。
 *
 * 「候选成立」= 该目录下有 `package.json`，且它的 `name === "turn-pi"`。
 * 只认「文件存在」不够：往上找、`/tmp` 下的夹具、别人的 monorepo 里到处都有 `package.json`，
 * 读到谁的就是谁的版本号，比读不到更糟。
 *
 * 读不到就是读不到：全部候选失败时 `root` / `version` 都是 `null`，并把**试过的根**写进
 * `error`；不回落成 `"unknown"` / `"0.0.0"` / 空串（那会让人以为测到了）。
 */
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { REPO_ROOT, SERVER_DIR } from './paths.ts';

/** 仓库 `package.json` 的 `name`：只认这个，别把别人的 package.json 当成本仓库。 */
export const REPO_PACKAGE_NAME = 'turn-pi';

/** 内核给的挂载表；`PI_MOUNTINFO_PATH` 只用于回归（喂一份假 mountinfo 走完整链路）。 */
export const MOUNTINFO_PATH = '/proc/self/mountinfo';

/** cwd 向上找几层（理由见文件头：多爬一层就多一次撞到别的仓库的机会）。 */
export const REPO_ROOT_MAX_ANCESTORS = 3;

/** 本模块所在目录相对仓库根有几层（`server/` → 1），mountinfo 反推要用它还原仓库根。 */
export const MODULE_DEPTH = Math.max(1, relative(REPO_ROOT, SERVER_DIR).split(sep).filter(Boolean).length);

/** `/proc/self/mountinfo` 一行里的两项：挂载点（容器内）与它在文件系统里的根（宿主侧源路径）。 */
export interface MountEntry {
	mountPoint: string;
	root: string;
}

/** 一个目录的 `package.json` 里我们关心的两项。 */
export interface RepoPackage {
	name: string;
	version: string | null;
}

/** 仓库根解析结果：`root` / `version` 读不到就是 `null`，`error` 里带「试过哪些根」。 */
export interface RepoRootResolution {
	root: string | null;
	version: string | null;
	/** 读不到（或读到了 package.json 却没有 version）时给出原因；正常读到就不出现。 */
	error?: string;
	/** 依次试过的候选根（失败时拼进 `error`，排查时照着这条链走）。 */
	tried: string[];
}

/** 按 mountinfo 反推出的候选仓库根：`exact` = 本模块目录自己就是挂载点，`nested` = 祖先/子孙挂载点。 */
export interface MountRootCandidates {
	exact: string[];
	nested: string[];
}

/** 单个候选参数：测试可以全部注入，生产用默认值（env / cwd / 真实 mountinfo）。 */
export interface CandidateInput {
	env?: NodeJS.ProcessEnv;
	cwd?: string;
	/** mountinfo 文本；`null` = 没有（非 Linux / 读不到）；不传 = 按 env 现读。 */
	mountInfo?: string | null;
	/** 本模块所在目录；缺省 = `SERVER_DIR`（测试注入用）。 */
	moduleDir?: string;
	/** 本模块相对仓库根的层数；缺省 = {@link MODULE_DEPTH}。 */
	moduleDepth?: number;
}

/** mountinfo 用八进制转义空格 / 制表 / 换行 / 反斜杠；不解码会把 `/a\040b` 当成不存在的路径。 */
function decodeMountPath(field: string): string {
	return field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

/** 往上退 `levels` 层（用 `resolve` 而不是字符串切，尾部斜杠 / `.` 都会被规范化）。 */
function up(path: string, levels: number): string {
	return resolve(path, ...Array.from({ length: Math.max(0, levels) }, () => '..'));
}

/** `child` 是否在 `parent` 之下（严格：相等不算）。两边都应是 `resolve` 过的绝对路径。 */
function under(child: string, parent: string): boolean {
	if (child === parent) return false;
	return child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

function pushUnique(list: string[], value: string): void {
	if (!list.includes(value)) list.push(value);
}

/** 与 `app-identity.ts` 同一条口径：错误只留第一行，别把整段堆栈塞进 `error`。 */
function failureLine(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.split('\n').map((line) => line.trim()).filter(Boolean)[0] ?? '未知错误';
}

/**
 * 纯函数：mountinfo 文本 → 条目（不做任何 I/O，回归用构造的片段直接喂）。
 * 认不出的行直接跳过：挂载表里有 `-` 分隔符，前半是定长字段，后半是文件系统类型与源设备。
 */
export function parseMountInfo(text: string): MountEntry[] {
	const entries: MountEntry[] = [];
	for (const line of text.split('\n')) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const fields = trimmed.split(' ');
		const separator = fields.indexOf('-');
		// 分隔符前必须有 5 个定长字段（id / parent / major:minor / root / mount point）。
		if (separator < 5) continue;
		const root = decodeMountPath(fields[3] ?? '');
		const mountPoint = decodeMountPath(fields[4] ?? '');
		if (!root || !mountPoint) continue;
		entries.push({ mountPoint, root });
	}
	return entries;
}

/**
 * 纯函数：挂载条目 + 本模块目录 → 候选仓库根（**不做 I/O，也不判断包名**）。
 *
 * 反推公式：挂载点 `M` 的源是 `S`，本模块目录 `D` 相对 `M` 的相对路径是 `rel`，
 * 那么 `D` 在宿主侧就是 `join(S, rel)`（`D` 在 `M` 之下）；`D` 在 `M` 之上时反过来退层。
 * 再按「本模块相对仓库根的层数」往上退（`server/` → 1 层），得到仓库根。
 *
 * `exact`（`M === D`）单独一组：这是唯一能证明「这份代码物理上从哪来」的直接证据，
 * 调用方要把它排在 `REPO_ROOT` 之前；祖先 / 子孙挂载只算弱证据。
 */
export function mountRootCandidates(entries: MountEntry[], moduleDir: string, depth = MODULE_DEPTH): MountRootCandidates {
	const dir = resolve(moduleDir);
	const exact: string[] = [];
	const nested: string[] = [];
	for (const entry of entries) {
		try {
			const mountPoint = resolve(entry.mountPoint);
			const source = resolve(entry.root);
			if (mountPoint === dir) {
				pushUnique(exact, up(source, depth));
				continue;
			}
			if (under(dir, mountPoint)) {
				pushUnique(nested, up(join(source, relative(mountPoint, dir)), depth));
				continue;
			}
			// 挂载点在模块目录之下（例如只挂了 `server/hub`）：反着退，先还原模块目录再退到仓库根。
			if (under(mountPoint, dir)) {
				const back = relative(dir, mountPoint).split(sep).filter(Boolean).length;
				pushUnique(nested, up(up(source, back), depth));
			}
		} catch {
			// 单条坏数据不影响其它候选：挂载表是内核给的，但注入的假数据也可能是坏的。
		}
	}
	return { exact, nested };
}

/**
 * 读挂载表（只读，绝不动它）：Linux-only，读不到就返回 `null`（不抛）。
 * 非 Linux 没有 `/proc/self/mountinfo`，直接跳过；`PI_MOUNTINFO_PATH` 是给回归用的注入点
 * （显式给路径时不再看平台，否则测试在别的系统上会静默跳过、变成假绿）。
 */
export function readMountInfoText(env: NodeJS.ProcessEnv = process.env): string | null {
	const injected = env.PI_MOUNTINFO_PATH?.trim();
	if (!injected && process.platform !== 'linux') return null;
	try {
		return readFileSync(injected || MOUNTINFO_PATH, 'utf8');
	} catch {
		return null;
	}
}

/** 读一个目录的 `package.json`：读不到 / 坏掉 → 返回**原因**（string），不抛。 */
export function readRepoPackage(dir: string): RepoPackage | string {
	try {
		const raw = readFileSync(join(dir, 'package.json'), 'utf8');
		const pkg = JSON.parse(raw) as { name?: unknown; version?: unknown };
		const name = typeof pkg.name === 'string' ? pkg.name.trim() : '';
		if (!name) return 'package.json 里没有 name';
		const version = typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
		return { name, version };
	} catch (error) {
		return failureLine(error);
	}
}

/** cwd 向上若干层（含最近的一层在前），上限见 {@link REPO_ROOT_MAX_ANCESTORS}。 */
export function ancestorRoots(base: string, max: number = REPO_ROOT_MAX_ANCESTORS): string[] {
	const out: string[] = [];
	try {
		let dir = resolve(base);
		for (let level = 0; level < max; level += 1) {
			const parent = dirname(dir);
			if (parent === dir) break;
			dir = parent;
			out.push(dir);
		}
	} catch {
		// 坏路径就当没有祖先。
	}
	return out;
}

/**
 * 候选仓库根（有序、去重）：env → 精确挂载点反推 → `REPO_ROOT` → 祖先挂载点反推 → cwd → cwd 祖先。
 * 每一项各自 try/catch：一个候选坏掉只丢它自己，不许让整条解析抛出去。
 */
export function repoRootCandidates(input: CandidateInput = {}): string[] {
	const env = input.env ?? process.env;
	const cwd = input.cwd ?? process.cwd();
	const moduleDir = input.moduleDir ?? SERVER_DIR;
	const depth = input.moduleDepth ?? MODULE_DEPTH;
	const text = input.mountInfo === undefined ? readMountInfoText(env) : input.mountInfo;
	let mounted: MountRootCandidates = { exact: [], nested: [] };
	if (typeof text === 'string' && text) {
		try {
			mounted = mountRootCandidates(parseMountInfo(text), moduleDir, depth);
		} catch {
			mounted = { exact: [], nested: [] };
		}
	}
	const ordered: string[] = [];
	const push = (path: string | undefined): void => {
		try {
			if (!path || !path.trim()) return;
			pushUnique(ordered, resolve(path));
		} catch {
			// 单个候选坏掉不影响其它候选。
		}
	};
	push(env.PI_CODE_ROOT);
	for (const path of mounted.exact) push(path);
	push(REPO_ROOT);
	for (const path of mounted.nested) push(path);
	push(cwd);
	for (const path of ancestorRoots(cwd)) push(path);
	return ordered;
}

/**
 * 按顺序试候选，第一个「有 `name === turn-pi` 的 package.json」的目录获胜。
 * 读不到就是读不到：`root` / `version` 都是 `null`，`error` 里列出**试过的根**。
 *
 * 不传候选 = 现场重新算一份（不是复用 {@link CODE_ROOT_CANDIDATES}）：回归要靠换 env / 换挂载表
 * 走完整链路，而那个常量是模块加载时定下的。
 */
export function resolveRepoRoot(candidates?: string[]): RepoRootResolution {
	const list = candidates ?? repoRootCandidates();
	const tried: string[] = [];
	const reasons: string[] = [];
	for (const candidate of list) {
		let dir: string;
		try {
			dir = resolve(candidate);
		} catch {
			continue;
		}
		if (tried.includes(dir)) continue;
		tried.push(dir);
		const pkg = readRepoPackage(dir);
		if (typeof pkg === 'string') {
			reasons.push(`${dir}（${pkg}）`);
			continue;
		}
		if (pkg.name !== REPO_PACKAGE_NAME) {
			reasons.push(`${dir}（package.json 的 name=${pkg.name}，不是 ${REPO_PACKAGE_NAME}）`);
			continue;
		}
		if (!pkg.version) return { root: dir, version: null, tried, error: `${dir} 的 package.json 里没有 version` };
		return { root: dir, version: pkg.version, tried };
	}
	return {
		root: null,
		version: null,
		tried,
		error: tried.length
			? `试过 ${tried.length} 个根都没有 name=${REPO_PACKAGE_NAME} 的 package.json：${tried.join('、')}；首个原因：${reasons[0]}`
			: `没有候选根（PI_CODE_ROOT / mountinfo / REPO_ROOT / cwd 都没给）`,
	};
}

/** 模块加载时算一次：候选顺序与根在进程生命周期内不会变（与代码身份同一条口径）。 */
export const CODE_ROOT_CANDIDATES = repoRootCandidates();
