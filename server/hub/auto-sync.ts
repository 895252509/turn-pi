/**
 * 工作区自动同步（`PI_HUB_AUTO_SYNC`）：base 落后远端时由**服务自己**快进。
 *
 * 为什么要这个：以前每次合并都要一个班次去执行 `git merge --ff-only`，而 ff 会改
 * `server/**` → `node --watch` 立刻重启进程 → 执行它的那个班次当场死掉（2026-11 真实
 * 发生 4 次，其中 3 次交付其实已经成功）。把「让 base 跟上远端」交给 ticker：ticker
 * 不持有任何会话，重启就是重启，不会打断谁。
 *
 * 守卫是**保守**的，全部满足才动：
 *  - `PI_HUB_AUTO_SYNC` 没被设成 `0`（默认开）；
 *  - 工作区不是只读；
 *  - 工作树完全干净（`git status --porcelain` 为空，没有白名单，脏了就等）；
 *  - 不处于 merge / rebase / cherry-pick 中间态；
 *  - HEAD 在分支上、有上游（`origin/<base>`）；
 *  - HEAD 是上游的祖先（能 ff）且确实落后。
 *
 * 失败只记日志：不建决策卡、不改任何任务状态——同步是运维动作，不是任务。
 * 一次 ff 之后进程重启，重启后 ticker 继续，不需要谁记得「刚才 ff 了吗」。
 */
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { listWorkspaces } from '../workspaces.ts';
import { positiveInt } from './util.ts';

const execFileAsync = promisify(execFile);

/** 中间态标记：存在任何一个就别动。 */
const IN_PROGRESS = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'];

/** 本地守卫的输入（不需要远端信息，先判「值不值得去 fetch」）。 */
export interface AutoSyncLocalInput {
	/** `PI_HUB_AUTO_SYNC !== '0'`。 */
	enabled: boolean;
	readonly: boolean;
	/** `git status --porcelain` 非空。 */
	dirty: boolean;
	/** merge / rebase / cherry-pick / revert 中间态。 */
	inProgress: boolean;
	/** 有上游（`origin/<base>`）。 */
	hasUpstream: boolean;
}

/** 完整守卫输入：本地守卫 + fetch 之后才知道的事实。 */
export interface AutoSyncGuardInput extends AutoSyncLocalInput {
	/** HEAD 是上游的祖先（ff 可行）。 */
	ancestor: boolean;
	/** 落后上游多少个 commit。 */
	behind: number;
}

export type AutoSyncDecision = { action: 'merge'; reason: string } | { action: 'skip'; reason: string };

/** 本地守卫：返回 null = 可以继续（去 fetch）看远端。 */
export function autoSyncLocalSkip(input: AutoSyncLocalInput): string | null {
	if (!input.enabled) return '开关关闭（PI_HUB_AUTO_SYNC=0）';
	if (input.readonly) return '工作区只读，不动它';
	if (input.dirty) return '工作树有未提交改动，不冒险 ff';
	if (input.inProgress) return '处于 merge / rebase 中间态，不碰';
	if (!input.hasUpstream) return '没有上游（origin/<base>），不知道该跟谁';
	return null;
}

/** 纯函数守卫：唯一决定「动不动」的地方。 */
export function autoSyncDecision(input: AutoSyncGuardInput): AutoSyncDecision {
	const local = autoSyncLocalSkip(input);
	if (local) return { action: 'skip', reason: local };
	if (!input.ancestor) return { action: 'skip', reason: 'HEAD 不是上游的祖先（已经分叉，不是快进），交给主脑' };
	if (input.behind <= 0) return { action: 'skip', reason: '未落后上游，无需同步' };
	return { action: 'merge', reason: `干净且落后 ${input.behind} 个 commit，可以 ff` };
}

export interface AutoSyncResult {
	workspaceId: string;
	root: string;
	action: 'merge' | 'skip' | 'error';
	reason: string;
}

function log(message: string): void {
	process.stdout.write(`[hub] auto-sync ${message}\n`);
}

function logError(message: string): void {
	process.stderr.write(`[hub] auto-sync ${message}\n`);
}

async function git(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
		timeout: 60_000,
		maxBuffer: 8 * 1024 * 1024,
		env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
	});
	return String(stdout).trim();
}

/** 中间态：问 git 要路径（worktree / 子模块里 `.git` 可能是文件，别自己拼）。 */
async function inProgressState(root: string): Promise<boolean> {
	for (const marker of IN_PROGRESS) {
		const path = await git(root, ['rev-parse', '--git-path', marker]).catch(() => '');
		if (!path) return false;
		try {
			await stat(isAbsolute(path) ? path : join(root, path));
			return true;
		} catch {
			// 不存在：继续看下一个标记。
		}
	}
	return false;
}

/**
 * 扫一遍所有 git 工作区并（保守地）快进。
 *
 * 返回每个工作区的结论，调用方（ticker）只看日志、不看返回值也完全可以。
 */
export async function autoSyncWorkspaces(): Promise<AutoSyncResult[]> {
	const enabled = process.env.PI_HUB_AUTO_SYNC !== '0';
	if (!enabled) {
		log('关闭（PI_HUB_AUTO_SYNC=0），这轮什么都不做');
		return [];
	}
	const results: AutoSyncResult[] = [];
	for (const workspace of listWorkspaces()) {
		const root = workspace.root;
		const skip = (reason: string): void => {
			results.push({ workspaceId: workspace.id, root, action: 'skip', reason });
			log(`${workspace.id} 跳过：${reason}`);
		};
		try {
			if ((await git(root, ['rev-parse', '--is-inside-work-tree']).catch(() => '')) !== 'true') continue;
			if (workspace.readonly) {
				skip('工作区只读，不动它');
				continue;
			}
			const branch = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '');
			if (!branch) {
				skip('HEAD 不在分支上（游离头），没有「跟上游」这回事');
				continue;
			}
			const upstream = await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']).catch(
				() => '',
			);
			if (!upstream) {
				skip(`分支 ${branch} 没有 upstream（origin/<base>），不知道该跟谁`);
				continue;
			}
			const remote = upstream.includes('/') ? upstream.slice(0, upstream.indexOf('/')) : 'origin';
			const dirty = (await git(root, ['status', '--porcelain'])).length > 0;
			const inProgress = await inProgressState(root);
			// 本地守卫先做：脏树 / 中间态没必要去 fetch（也就不给远端添麻烦）。
			const localSkip = autoSyncLocalSkip({
				enabled,
				readonly: false,
				dirty,
				inProgress,
				hasUpstream: true,
			});
			if (localSkip) {
				skip(localSkip);
				continue;
			}
			await git(root, ['fetch', '--quiet', remote]);
			const behind = Number(await git(root, ['rev-list', '--count', `HEAD..${upstream}`]).catch(() => '0')) || 0;
			// `--is-ancestor` 用退出码回答：0 = 是祖先，1 = 不是。失败（1）当分叉处理。
			const ancestor = await git(root, ['merge-base', '--is-ancestor', 'HEAD', upstream])
				.then(() => true)
				.catch(() => false);
			const decision = autoSyncDecision({
				enabled,
				readonly: false,
				dirty,
				inProgress,
				hasUpstream: true,
				ancestor,
				behind,
			});
			if (decision.action === 'skip') {
				skip(decision.reason);
				continue;
			}
			const before = await git(root, ['rev-parse', 'HEAD']).catch(() => '');
			await git(root, ['merge', '--ff-only', upstream]);
			const after = await git(root, ['rev-parse', 'HEAD']).catch(() => '');
			const reason = `${upstream} 快进 ${behind} 个 commit（${before.slice(0, 7)} → ${after.slice(0, 7)}）`;
			results.push({ workspaceId: workspace.id, root, action: 'merge', reason });
			log(`${workspace.id} ok：${reason}；改了 server/** 会触发重启，这是预期的`);
		} catch (error) {
			// 失败只记日志：不建决策卡、不改任务状态。
			const reason = error instanceof Error ? error.message : String(error);
			results.push({ workspaceId: workspace.id, root, action: 'error', reason });
			logError(`${workspace.id} 失败：${reason}`);
		}
	}
	return results;
}

export interface AutoSyncJob {
	label: string;
	run: () => Promise<unknown>;
}

/**
 * 注入 `startHubTicker` 的一跳。ticker 的粒度是 60s，`PI_HUB_AUTO_SYNC_MS` 只能
 * 把它调得更稀（每轮现读，测试能改）。
 */
export function createAutoSyncJob(): AutoSyncJob {
	let last = 0;
	return {
		label: '工作区自动同步',
		async run() {
			const intervalMs = positiveInt(process.env.PI_HUB_AUTO_SYNC_MS, 60_000);
			const now = Date.now();
			if (last && now - last < intervalMs) return { skipped: 'interval' };
			last = now;
			return autoSyncWorkspaces();
		},
	};
}
