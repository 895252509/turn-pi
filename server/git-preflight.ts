/**
 * git 的「现场修复 + 错误翻译」。
 *
 * 为什么单独一个模块：同一个坑会在两个地方各撞一遍——服务端的 git 封装（`git.ts`）
 * 和 worktree 管理（`worktrees.ts`）。以前两边都把 `execFile` 的 stderr 原样丢给模型，
 * 于是主脑看到的是 `fatal: detected dubious ownership in repository at '/workspace/xxx'`，
 * 既不知道下一步该做什么，也不知道这是环境问题、不是它派错了活。
 *
 * 这里做两件事：
 *   1. 启动时探测 `safe.directory`（服务端常以 root 跑，仓库属于别的 uid），能自动修就修掉；
 *   2. 把常见的 git 失败翻成「下一步做什么」，附在原始 stderr 后面——原样保留，翻译只是补充。
 */
import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function run(args: string[]): Promise<{ ok: boolean; out: string; error: string }> {
	try {
		const { stdout } = await execFileAsync('git', args, {
			timeout: 10_000,
			maxBuffer: 1024 * 1024,
			env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
		});
		return { ok: true, out: String(stdout).trim(), error: '' };
	} catch (error: any) {
		const error_text = String(error?.stderr ?? error?.message ?? error).trim();
		return { ok: false, out: String(error?.stdout ?? '').trim(), error: error_text };
	}
}

/** 从 git 的报错里抽仓库路径（`dubious ownership in repository at '/x'`）。 */
function dubiousPath(detail: string): string | null {
	const match = /repository at '([^']+)'/.exec(detail);
	return match?.[1] ?? null;
}

/**
 * 启动时探测：对每个候选目录跑一次 `rev-parse`，撞上 dubious ownership 就
 * `git config --global --add safe.directory <真实路径>`，然后重试一次确认修好了。
 *
 * 幂等、best-effort：探测失败不影响启动，只是下一个主脑还得自己撞一遍。
 */
export async function ensureGitSafeDirectories(roots: readonly string[]): Promise<string[]> {
	const fixed: string[] = [];
	for (const root of new Set(roots.map((item) => item?.trim()).filter(Boolean) as string[])) {
		const target = await realpath(root).catch(() => root);
		const probe = await run(['-C', target, 'rev-parse', '--git-dir']);
		if (probe.ok) continue;
		if (!/dubious ownership/i.test(probe.error)) continue;
		const path = dubiousPath(probe.error) ?? target;
		const added = await run(['config', '--global', '--add', 'safe.directory', path]);
		if (!added.ok) {
			process.stderr.write(`[git] 写 safe.directory 失败（${path}）：${added.error}\n`);
			continue;
		}
		const retry = await run(['-C', target, 'rev-parse', '--git-dir']);
		if (retry.ok) fixed.push(path);
		else process.stderr.write(`[git] 加了 safe.directory 仍然读不了 ${path}：${retry.error}\n`);
	}
	return fixed;
}

/** 常见失败的「下一步」。顺序有意义：越具体的越靠前。 */
const HINTS: readonly { match: RegExp; hint: string }[] = [
	{
		match: /dubious ownership/i,
		hint: 'git 认为这个仓库不属于当前用户（服务端以 root 跑、仓库属于别的 uid）。启动时会自动写 safe.directory；还报就手动 git config --global --add safe.directory <路径>，不要把仓库 chown 掉。',
	},
	{
		match: /(could not read Username|terminal prompts disabled|Authentication failed|401 Unauthorized|403 Forbidden)/i,
		hint: '远端认证失败：不要猜密码，也不要把 token 写进命令。先用 cred_list 看有没有对应凭据，cred_use 拿到租约（会走代理，token 不落命令）后重试；审批只在前端 Hub 页 / 会话页能点。',
	},
	{
		match: /(non-fast-forward|fetch first|\[rejected\])/i,
		hint: '远端有本地没有的提交：先 git fetch，再决定 ff / rebase / merge；不要 force push（除非用户明确要求）。',
	},
	{
		match: /(Your local changes|would be overwritten|Please commit your changes or stash)/i,
		hint: '工作区里有未提交改动，而且它们不是你的：不要 stash / checkout -- / reset --hard。要么换个不动它们的方式，要么 hub_report(blocked) 说清卡在哪。',
	},
	{
		match: /index\.lock|Unable to create '.*\.lock'/i,
		hint: '有别的 git 进程占着仓库（index.lock）：等它结束再试，不要删锁文件。',
	},
	{
		match: /not a git repository/i,
		hint: '这个目录不是 git 仓库：git 工作流派不进去，改用 delivery:\'shared\'，或先问用户要不要把它纳入 git。',
	},
];

export function gitErrorHint(detail: string): string | undefined {
	return HINTS.find((entry) => entry.match.test(detail))?.hint;
}

/** `git <args> 失败：<原始输出>` + 可选的一行「下一步」。原始信息一字不丢。 */
export function formatGitError(args: readonly string[], detail: string): string {
	const hint = gitErrorHint(detail);
	return `git ${args.join(' ')} 失败：${detail}${hint ? `\n→ ${hint}` : ''}`;
}
