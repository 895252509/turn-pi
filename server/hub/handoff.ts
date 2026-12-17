/**
 * 派活时注入的「现场快照」。
 *
 * 为什么要它：主脑不写 git，也读不到 base 的实时状态。它写 goal 时用的前提
 * （「base 是干净的，直接 merge --ff-only」）只能靠自己想象，而模板又把这句想象
 * 喂给执行者——上一次实跑就是这个坑：base 上还有用户的 ` M Dockerfile`，
 * 真按 ff-only 走要么失败，要么逼执行者 stash 掉用户的改动。
 *
 * 所以平台在派活那一刻把本来就知道的事读出来（HEAD / 脏文件 / 与 upstream 的
 * 左右计数 / 开发分支），拼成一段**只陈述事实**的交接块：结论留给执行者，
 * 但事实不再靠猜。全部是 best-effort，git 读不到就不写那一行。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getWorktree } from '../worktrees.ts';
import { deps } from './contracts.ts';
import { getPlan } from './plan-store.ts';
import { getTask } from './task-store.ts';
import type { Task } from './task-store.ts';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string | null> {
	try {
		const { stdout } = await execFileAsync('git', args, {
			cwd,
			timeout: 5_000,
			maxBuffer: 1024 * 1024,
			env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
		});
		return String(stdout).trim();
	} catch {
		return null;
	}
}

/** 计划里那个 develop 步骤派出去的第一个任务；合并/清理步骤据此知道要合的是哪根分支。 */
async function developTask(task: Task): Promise<Task | undefined> {
	if (!task.planId) return undefined;
	const plan = await getPlan(task.planId).catch(() => undefined);
	if (!plan) return undefined;
	// 任务归属只看任务侧（`task.planId` / `task.stepId`），fold 把它投影成 `step.taskIds`。
	const step = plan.steps.find((item) => item.id === 'develop') ?? plan.steps.find((item) => item.owner === 'worker');
	const bound = step?.taskIds[0];
	return bound ? getTask(bound).catch(() => undefined) : undefined;
}

function shortList(items: string[], max = 6): string {
	const shown = items.slice(0, max).join('、');
	return items.length > max ? `${shown}…（共 ${items.length} 个）` : shown;
}

/**
 * 现场快照：一行一件事，读不到的就不写。返回空数组表示「没有可说的」
 * （不是 git 交付、或工作区没登记），调用方会把整段省掉。
 */
export async function handoffLines(task: Task): Promise<string[]> {
	if (task.delivery !== 'git') return [];
	const workspace = deps().workspaceInfo(task.workspaceId ?? undefined);
	const root = workspace?.root;
	if (!root) return [];

	const lines: string[] = [];
	const [branch, head] = await Promise.all([
		git(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
		git(root, ['rev-parse', '--short', 'HEAD']),
	]);
	if (branch || head) lines.push(`base ${root}：分支 ${branch ?? '?'} · HEAD ${head ?? '?'}`);

	const status = await git(root, ['status', '--porcelain']);
	if (status !== null) {
		const dirty = status.split('\n').map((line) => line.trim()).filter(Boolean);
		lines.push(
			dirty.length
				? `base 有 ${dirty.length} 个未提交改动（${shortList(dirty)}）——它们不是你的，不许 stash / checkout -- / reset --hard / clean`
				: 'base 没有未提交改动',
		);
	}

	const counts = await git(root, ['rev-list', '--left-right', '--count', '@{u}...HEAD']);
	if (counts) {
		const [behind, ahead] = counts.split(/\s+/);
		lines.push(`base 与 upstream：落后 ${behind} 个 commit · 领先 ${ahead} 个 commit`);
	}

	const own = task.worktreeId ? getWorktree(task.worktreeId) : undefined;
	if (own) lines.push(`本任务 worktree：${own.id}（分支 ${own.branch}，路径 ${own.path}）`);

	// 合并/清理：把开发树和要合的分支点名说出来，别让主脑在 goal 里手抄。
	if (task.stage === 'merge' || task.stage === 'cleanup') {
		const dev = await developTask(task);
		const devTree = dev?.worktreeId ? getWorktree(dev.worktreeId) : undefined;
		if (devTree) {
			lines.push(`开发树：${devTree.id}（分支 ${devTree.branch}，路径 ${devTree.path}）`);
			const baseBranch = branch ?? 'HEAD';
			const ahead = await git(root, ['rev-list', '--count', `${baseBranch}..${devTree.branch}`]);
			if (ahead) lines.push(`开发分支相对 ${baseBranch} 领先 ${ahead} 个 commit`);
		} else if (dev?.worktreeId) {
			lines.push(`开发树 ${dev.worktreeId} 已经不在注册表里（被删了或没找到）`);
		}
	}

	return lines;
}
