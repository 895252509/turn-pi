#!/usr/bin/env node
/**
 * hub-clean：一条幂等的清理命令（P2b）。
 *
 *   node scripts/hub-clean.mjs --workspace turn-pi --plan p-xxxx [--dry-run] [--yes]
 *   node scripts/hub-clean.mjs --workspace turn-pi [--dry-run] [--yes]   # 工作区模式：无主会话归档
 *
 * 以前 cleanup 是一个「派 AI 班次」的步骤：5 次班次烧掉约 760k token，动作却全是
 * 确定性的（删 worktree、删已合并分支、跑 check）。这里把它变成一条命令 + 一组不变量
 * （不变量在 `scripts/check-hub-clean.mjs`）。
 *
 * 顺序与自证（每一步先查事实，再动手）：
 *   1. worktree：`state !== 'removed'` 且 `refs/heads/<branch>` 已并入 base 当前 HEAD，才走
 *      `POST /api/worktrees/remove`（注册表当次更新；裸 git 会留幽灵条目）；
 *   2. 本地分支：确认 `refs/heads/<branch>` 还在、tip 已并入 base → `branch -D`；
 *   3. 远端分支：`ls-remote` 说存在、且**它报的 tip** 已并入 base（commit 本地没有就先 fetch）
 *      → `push --delete`，删成功后 `update-ref -d refs/remotes/origin/<branch>`；
 *      没凭据记 `skipped-needs-credentials`（不算失败，也绝不裸 push）；
 *   4. 会话：该计划下 `cancelled / failed` 任务的会话三件套从 `<sessions>/` 根 `rename` 到
 *      `<sessions>/archive/<YYYY-MM>/`（只 move、绝不删）；done / reported / running /
 *      awaiting_accept 的一律不碰，archive 里已有同名对象就跳过（幂等）。
 *
 * 两种模式（口径不混，见 docs/hub-clean.md）：
 *   - `--plan`：计划名下的 worktree / 本地分支 / 远端分支 / 会话；
 *   - 不带 `--plan`（工作区模式）：只归档**无主**（`planId` 为空）的 cancelled/failed 任务的
 *     会话，**不碰任何树与分支**（那是各自计划或人的事），也不需要 API / 凭据。
 *
 * 远端不能看本地 `refs/remotes/origin/<branch>`：那是缓存，远端删了它还在、也可能停在旧
 * commit，用它判「已合并」会误判 unmerged（P2c 修的就是这个）。
 *
 * 幂等：第二遍所有项都是 `skip(already-clean)`，`changed` 为空。
 * 退出码：0 = 没动或动成功了；2 = 有「该删但删不掉」或 API 不可达。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	applyCleanup,
	archiveSessionObjects,
	cleanupExitCode,
	collectPlanResources,
	collectSessionTargets,
	collectWorkspaceResources,
	deleteLocalBranch,
	deleteRemoteBranch,
	gatherFacts,
	gatherSessionFacts,
	mergeBaseIsAncestor,
	planCleanup,
	probeRemoteBranch,
	pruneTrackingRef,
	readBaseHead,
	removeViaApi,
	summarize,
} from './hub-clean-core.mjs';

const DEFAULT_PORT = 44100;
const DEFAULT_TOKEN_FILE = '/runtime/access-token';

function usage() {
	process.stderr.write(
		[
			'用法：node scripts/hub-clean.mjs --workspace <id> --plan <p-xxxx> [选项]',
			'      node scripts/hub-clean.mjs --workspace <id> [选项]   # 工作区模式：只归档无主会话',
			'',
			'  --workspace <id>   工作区 id（注册表里的 id，如 turn-pi）',
			'  --plan <p-xxxx>    计划 id；清理这个计划名下的 worktree / 分支 / 会话',
			'                     不给 --plan 就是工作区模式：只归档 planId 为空的 cancelled/failed 任务会话',
			'  --dry-run          只打印计划动作，不动手',
			'  --yes              真的动手（不加只会打印计划）',
			'  --port <n>         API 端口，默认 $PI_PORT 或 44100',
			'  --token-file <p>   访问令牌文件，默认 $PI_ACCESS_TOKEN_FILE 或 /runtime/access-token',
			'  --runtime <dir>    运行目录，默认 $PI_RUNTIME_DIR 或仓库内 runtime/',
			'  --sessions <dir>   会话目录，默认 $PI_SESSION_DIR 或 <runtime>/sessions',
			'  --no-remote        不碰远端分支（离线时用）',
			'',
			'退出码：0 = 没有不可恢复的错误；2 = 该删但删不掉 / API 不可达 / 参数或运行目录有问题。',
			'',
		].join('\n'),
	);
}

function parseArgs(argv) {
	const options = {
		workspace: null,
		plan: null,
		dryRun: false,
		yes: false,
		remote: true,
		port: Number(process.env.PI_PORT ?? DEFAULT_PORT),
		tokenFile: process.env.PI_ACCESS_TOKEN_FILE ?? DEFAULT_TOKEN_FILE,
		runtime: process.env.PI_RUNTIME_DIR ?? resolve(fileURLToPath(new URL('..', import.meta.url)), 'runtime'),
		sessions: null,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const value = () => {
			const next = argv[i + 1];
			if (next == null || next.startsWith('--')) throw new Error(`${arg} 缺少值`);
			i += 1;
			return next;
		};
		switch (arg) {
			case '--workspace':
				options.workspace = value();
				break;
			case '--plan':
				options.plan = value();
				break;
			case '--dry-run':
				options.dryRun = true;
				break;
			case '--yes':
				options.yes = true;
				break;
			case '--port':
				options.port = Number(value());
				break;
			case '--token-file':
				options.tokenFile = value();
				break;
			case '--runtime':
				options.runtime = resolve(value());
				break;
			case '--sessions':
				options.sessions = resolve(value());
				break;
			case '--no-remote':
				options.remote = false;
				break;
			case '-h':
			case '--help':
				usage();
				process.exit(0);
				break;
			default:
				throw new Error(`未知参数：${arg}`);
		}
	}
	if (!options.plan && !options.workspace) throw new Error('缺少 --plan（计划模式）或 --workspace（工作区模式）');
	// 会话目录与 --runtime 解耦：`PI_SESSION_DIR` 优先（容器内是 /sessions），否则 <runtime>/sessions。
	if (!options.sessions) {
		options.sessions = process.env.PI_SESSION_DIR
			? resolve(process.env.PI_SESSION_DIR)
			: join(options.runtime, 'sessions');
	}
	if (options.plan && !/^p-[a-z0-9-]{4,40}$/.test(options.plan)) throw new Error(`计划 id 不合法：${options.plan}`);
	if (!Number.isInteger(options.port) || options.port <= 0) throw new Error('--port 必须是正整数');
	return options;
}

function readJson(file, fallback) {
	try {
		return JSON.parse(readFileSync(file, 'utf8'));
	} catch {
		return fallback;
	}
}

function readTasks(hubDir) {
	const dir = join(hubDir, 'tasks');
	if (!existsSync(dir)) return [];
	// 读失败就当空目录（幂等：反复跑不该炸在枚举上）。
	let names = [];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const out = [];
	for (const name of names) {
		if (!name.endsWith('.json')) continue;
		const task = readJson(join(dir, name), null);
		if (task?.id) out.push(task);
	}
	return out;
}

async function main(argv) {
	const options = parseArgs(argv);
	const runtime = options.runtime;
	const hubDir = process.env.PI_HUB_DIR ? resolve(process.env.PI_HUB_DIR) : join(runtime, 'hub');
	const worktreesFile = process.env.PI_WORKTREES_FILE ? resolve(process.env.PI_WORKTREES_FILE) : join(runtime, 'worktrees.json');
	const workspacesFile = process.env.PI_WORKSPACES_FILE ? resolve(process.env.PI_WORKSPACES_FILE) : join(runtime, 'workspaces.json');

	const registry = readJson(worktreesFile, { version: 1, worktrees: [] });
	const workspaces = readJson(workspacesFile, { version: 1, workspaces: [] });
	const tasks = readTasks(hubDir);

	// 两种模式口径不混（见 docs/hub-clean.md）：
	//   有 --plan → 计划名下的树 / 分支 / 会话；
	//   没 --plan → 工作区模式，只收无主（planId 为空）的 cancelled/failed 任务会话。
	const planMode = Boolean(options.plan);
	const resources = planMode
		? collectPlanResources({
				planId: options.plan,
				workspaceId: options.workspace,
				tasks,
				worktrees: registry.worktrees ?? [],
			})
		: collectWorkspaceResources({ workspaceId: options.workspace, tasks });
	// 会话事实单独查：只读两个目录，不发 git、不联网。
	const sessions = await gatherSessionFacts({
		targets: collectSessionTargets(resources),
		root: options.sessions,
	});
	for (const note of resources.notes) process.stdout.write(`note: ${note}\n`);
	if (planMode) {
		process.stdout.write(
			`[hub-clean] 计划模式 ${options.plan}：${resources.worktrees.length} 棵树、${resources.tasks.length} 个任务、` +
				`${collectSessionTargets(resources).length} 条待归档会话（${options.sessions}）\n`,
		);
		if (resources.worktrees.length === 0) {
			process.stdout.write('[hub-clean] 这个计划名下没有登记的资源（已清干净，或从未开过树）\n');
		}
	} else {
		process.stdout.write(
			`[hub-clean] 工作区模式 ${options.workspace}（无主任务，不碰树与分支）：${resources.tasks.length} 个待查任务、` +
				`${collectSessionTargets(resources).length} 条待归档会话（${options.sessions}）\n`,
		);
	}

	const workspace = (workspaces.workspaces ?? []).find((item) => item.id === options.workspace);
	const root = workspace?.root ?? null;
	if (planMode && options.workspace && !root) {
		process.stderr.write(`[hub-clean] 工作区 ${options.workspace} 不在 ${workspacesFile} 里，无法自证「已并入 base」\n`);
		return 2;
	}
	if (!planMode && options.workspace && !workspace) {
		// 工作区模式只动会话文件（在 <sessions>/ 下），不需要 git 根目录；但归属对不上要说一声。
		process.stdout.write(`note: 工作区 ${options.workspace} 不在 ${workspacesFile} 里；工作区模式不需要 git 根目录，继续\n`);
	}

	// 工作区模式不查任何 git 事实：没有树也没有分支要判。
	const branches = planMode ? [...new Set(resources.worktrees.map((worktree) => worktree.branch).filter(Boolean))] : [];
	const facts = planMode
		? await gatherFacts({ root, branches, worktrees: resources.worktrees, remote: 'origin' })
		: {};
	if (planMode && options.workspace) facts.root = root;

	const planned = planCleanup({ resources, facts, includeRemote: options.remote, sessions });
	printItems(planned.items);

	if (options.dryRun) {
		const report = await applyCleanup(planned, { dryRun: true });
		const summary = summarize(report);
		process.stdout.write(`\n${JSON.stringify({ ...summary, dryRun: true })}\n`);
		return 0;
	}
	if (!options.yes) {
		const report = await applyCleanup(planned, { dryRun: true });
		const summary = summarize(report);
		process.stdout.write(`\n${JSON.stringify({ ...summary, dryRun: true, needsYes: true })}\n`);
		process.stdout.write('\n未动手：加 --yes 才执行（先看一眼上面的计划）\n');
		return 0;
	}

	// 只有真要删树时才需要 API + 令牌：工作区模式（或全是会话归档的清单）不联网、不读令牌。
	const needsApi = planned.items.some((item) => item.plan === 'remove' && item.kind === 'worktree');
	const port = options.port;
	const baseUrl = `http://127.0.0.1:${port}`;
	let token = '';
	if (needsApi) {
		const apiError = await pingApi(baseUrl);
		if (apiError) {
			process.stderr.write(
				`[hub-clean] API 不可达（${baseUrl}）：${apiError}\n` +
					'删除必须走 API，否则注册表会留下幽灵条目；这里不会退回裸 git 命令。先确认服务在跑。\n',
			);
			return 2;
		}
		token = process.env.PI_ACCESS_TOKEN ?? '';
		if (!token) {
			try {
				token = readFileSync(options.tokenFile, 'utf8').trim();
			} catch (error) {
				process.stderr.write(`[hub-clean] 读不到访问令牌 ${options.tokenFile}：${messageOf(error)}\n`);
				return 2;
			}
		}
		if (!token) {
			process.stderr.write(`[hub-clean] 访问令牌为空：${options.tokenFile}\n`);
			return 2;
		}
	}

	const report = await applyCleanup(planned, {
		removeViaApi: (id) => removeViaApi(id, { baseUrl, token }),
		deleteLocalBranch: (branch) => deleteLocalBranch(root, branch),
		deleteRemoteBranch: (branch) => deleteRemoteBranch(root, branch, 'origin'),
		// 会话：同设备 rename 到 archive/<YYYY-MM>/，只 move、绝不删，同名不覆盖。
		archiveSession: (item) => archiveSessionObjects({ root: options.sessions, item }),
		// 删成功后清本地 tracking ref；失败由 applyCleanup 记成 warning，不影响结论。
		pruneTrackingRef: (branch) => pruneTrackingRef(root, 'origin', branch),
		confirmMerged: async (item) => {
			const baseHead = (await readBaseHead(root)) ?? facts.baseHead;
			if (item?.kind === 'remote-branch') {
				// 远端一律现查 ls-remote：本地 refs/remotes/origin/<branch> 是缓存，可能陈旧。
				const probed = await probeRemoteBranch({ root, remote: 'origin', branch: item.branch, baseHead });
				return probed.status === 'present' && probed.merged === true;
			}
			return (await mergeBaseIsAncestor(root, `refs/heads/${item?.branch ?? ''}`, baseHead)) === true;
		},
	});
	printResults(report.results);
	const summary = summarize(report);
	process.stdout.write(`\n${JSON.stringify(summary)}\n`);
	return cleanupExitCode(summary);
}

async function pingApi(baseUrl) {
	try {
		const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(5000) });
		if (!res.ok) return `GET /api/health → ${res.status}`;
		return null;
	} catch (error) {
		return messageOf(error);
	}
}

function printItems(items) {
	process.stdout.write('计划动作：\n');
	for (const item of items) {
		process.stdout.write(`  - ${item.kind.padEnd(13)} ${item.target ?? '-'} [${item.plan}] ${item.code}：${item.reason}\n`);
	}
}

function printResults(results) {
	process.stdout.write('\n执行结果：\n');
	for (const item of results) {
		const detail = item.detail ? ` (${item.detail})` : '';
		process.stdout.write(`  - ${item.kind.padEnd(13)} ${item.target ?? '-'} → ${item.status}${detail}\n`);
		if (item.reason) process.stdout.write(`      ${item.reason}\n`);
		if (item.warning) process.stdout.write(`      warning: ${item.warning}\n`);
	}
}

function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(error) => {
		process.stderr.write(`[hub-clean] ${messageOf(error)}\n`);
		usage();
		process.exit(2);
	},
);
