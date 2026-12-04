/**
 * 进程身份：启动时刻 / pid / 启动时读到的代码身份（清单 #18 / #18b）。
 *
 * 为什么需要：K10（`node --watch` 丢 inotify watch，改过几次的文件静默失去监听）没有便宜的根治办法，
 * 但**判断成本**可以降下来。以前要回答「新代码在跑吗」必须 `ss -lptnH 'sport = :44100'` + `ps -o lstart -p <pid>`，
 * 而「合并了 + `/api/health` 200」会被当成「新代码在跑」——这两件事根本不是一回事。
 *
 * 取值全部在**模块加载时读一次**（进程启动的那一刻）：`/api/health` 每次请求现读就成了「现状」，
 * 那就证明不了「这个进程是什么时候起来的、起来时是哪份代码」。
 *
 * 多根解析（#18b）：容器里 `server/` 单独 bind mount 到 `/app/server`，`/app` 不在任何 git 仓库里，
 * 只认 `REPO_ROOT` 就只能永远报 `commit: null`。所以改成**按候选根顺序尝试**（`repo-root.ts` 的
 * `CODE_ROOT_CANDIDATES`——与版本号同一份顺序），第一个读到 `HEAD` 的获胜，并把**用到的根**写进 `root`。
 *
 * 与版本号的分工：候选顺序只有一份（`repo-root.ts`），但胜负的判据不同——版本号认
 * `package.json` 的 `name === 'turn-pi'`，代码身份认 `.git`；两边都不在别的模块里各拼一遍路径。
 *
 * 硬约束（与清单 #17 同一条红线）：**没测到写 `null` + `error`，不写空串、不猜**。
 * 不是 git 仓库 / git 不可用 / 命令超时，都只是「读不到」，不是「没有 commit」。
 */
import { execFileSync } from 'node:child_process';
import { CODE_ROOT_CANDIDATES } from './repo-root.ts';

/** 代码身份：哪一份源码在跑。`dirty` 有值 = 工作树当时有未提交改动（commit 不足以唯一标识）。 */
export interface CodeIdentity {
	/** 启动时 `HEAD` 的短 sha；读不到就是 `null`（不是空串）。 */
	commit: string | null;
	/** 启动时 `HEAD` 在哪个分支（游离头时是 `HEAD`）。 */
	branch: string | null;
	/** 启动时工作树是否脏；读不到就是 `null`。 */
	dirty: boolean | null;
	/** 读到 commit 的那个候选根（绝对路径）：身份是从哪读的，排查时不用猜。读不到就是 `null`。 */
	root: string | null;
	/** 读不到时带上原因与**试过的根**（日志 / 排查都要）；读到了就不出现。 */
	error?: string;
}

/** `git -C <root> …`：失败抛出去，由调用方决定「读不到」怎么表示。 */
function gitSync(root: string, args: string[]): string {
	return execFileSync('git', ['-C', root, ...args], {
		encoding: 'utf8',
		timeout: 5000,
		stdio: ['ignore', 'pipe', 'pipe'],
		env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
	}).trim();
}

/** git 报错原文的第一行：多根失败时要拼进 `error`，不能把整段堆栈塞进去。 */
function failureLine(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.split('\n').map((line) => line.trim()).filter(Boolean)[0] ?? '未知错误';
}

/** 单个根能不能读：能读到 commit 就算这个根可用（branch / dirty 缺了各自写 null，不降级整体）。
 * 读不到时返回失败原因（第一行），由调用方拼进总的 `error`。 */
function identityAt(root: string): CodeIdentity | string {
	let commit: string;
	try {
		commit = gitSync(root, ['rev-parse', '--short', 'HEAD']);
	} catch (error) {
		return failureLine(error);
	}
	let branch: string | null = null;
	let dirty: boolean | null = null;
	try {
		branch = gitSync(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
	} catch {
		// 读不到分支就写 null（不写空串）：commit 已经测到了，那是另一件事。
	}
	try {
		dirty = gitSync(root, ['status', '--porcelain']).length > 0;
	} catch {
		// 同上：读不到工作树状态就是 null。
	}
	return { commit, branch, dirty, root };
}

/**
 * 读一份代码身份：按候选根顺序试，第一个读到 `HEAD` 的获胜。
 * **全都读不到就是读不到**：三项全 `null` + `root: null` + `error`（里面列出试过的根），
 * 不返回 `'unknown'` 之类的假值（那会让人以为测到了）。
 *
 * 传字符串 = 只试这一个根（旧调用口径，回归与单根场景用）；传数组 = 按数组顺序试。
 */
export function readCodeIdentity(roots: string | string[] = CODE_ROOT_CANDIDATES): CodeIdentity {
	const candidates: string[] = [];
	for (const root of typeof roots === 'string' ? [roots] : roots) {
		const abs = root.trim();
		if (abs && !candidates.includes(abs)) candidates.push(abs);
	}
	if (candidates.length === 0) {
		return { commit: null, branch: null, dirty: null, root: null, error: '没有候选根（PI_CODE_ROOT / mountinfo / REPO_ROOT / cwd 都没给）' };
	}
	const reasons: string[] = [];
	for (const root of candidates) {
		const found = identityAt(root);
		if (typeof found !== 'string') return found;
		reasons.push(found);
	}
	// 失败也要能回答「试过哪些根」：从「读不到」变成「读不到，试过 A/B/C」。
	const why = reasons.length > 0 ? `；错误：${reasons[0]}` : '';
	return {
		commit: null,
		branch: null,
		dirty: null,
		root: null,
		error: `试过 ${candidates.length} 个根都读不到 commit：${candidates.join('、')}${why}`,
	};
}

/** 进程启动的墙钟时刻（毫秒时间戳）：`now - uptime`，比「import 那一刻」更接近真实启动。 */
export function processStartMs(now = Date.now(), uptimeSec = process.uptime()): number {
	const uptimeMs = Number.isFinite(uptimeSec) && uptimeSec >= 0 ? uptimeSec * 1000 : 0;
	return Math.round(now - uptimeMs);
}

/** 启动时刻（模块加载时定一次，之后是常量）：与 `pid` 一起判「进程换过没有」。 */
export const STARTED_AT = processStartMs();
/** 本进程 pid（health 里带上，方便与 `ps` / `ss` 对账）。 */
export const PROCESS_PID = process.pid;
/** 启动时读到的代码身份：之后不再重读（重读就成了「现在」，证明不了跑的是哪份代码）。 */
export const CODE_IDENTITY = readCodeIdentity();
