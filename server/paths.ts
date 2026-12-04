/**
 * 路径的唯一计算点。
 *
 * 为什么单独一个文件：`RUNTIME_DIR` 以前在 8 个模块里各自用
 * `import.meta.dirname + '..'` 算。文件一旦挪进子目录（`server/hub/`、`server/chat/`），
 * 那句 `..` 就会指到 `server/runtime` —— 数据「消失」但不报错，是最难查的一类故障。
 *
 * 规则（见 docs/refactor-architecture.md 硬规则 R6）：`import.meta.dirname` 只允许出现在这里。
 * 所有 `PI_*` 环境变量的名字与语义保持不变。
 */
import { dirname, join, resolve } from 'node:path';

/** 仓库根目录（`server/` 的上一级）。 */
export const REPO_ROOT = resolve(import.meta.dirname ?? '.', '..');

/**
 * 代码身份的候选 git 根最多向上找几级（`CODE_ROOT_CANDIDATES` 用）。
 * 上限写小是故意的：往上多爬几层就有机会撞到**别的仓库**，报出错的 commit 比报 null 更糟。
 */
export const CODE_ROOT_MAX_ANCESTORS = 3;

/**
 * 代码身份的候选 git 根（清单 #18b）：**按顺序**尝试，第一个能读到 `HEAD` 的获胜。
 *
 * 为什么不能只认 `REPO_ROOT`：容器里 `server/` 是单独 bind mount 到 `/app/server` 的，
 * `/app` 本身不在任何 git 仓库里（`.git` 留在宿主仓库目录），于是 `commit` 恒为 `null`。
 *
 * 顺序即优先级：
 *  1. `PI_CODE_ROOT`——部署者显式指定「这份代码的仓库在哪」。宿主路径与容器路径不同名时
 *     （compose 只挂 `server/`，容器里根本没有 `.git`）这是唯一可靠的来源；
 *  2. `REPO_ROOT`——本文件所在仓库（`server/` 的上一级），本地直跑 / 开发态命中这个；
 *  3. `process.cwd()`——从仓库根以外的目录启动时仍然靠得上；
 *  4. `REPO_ROOT` 与 `process.cwd()` 之上各 {@link CODE_ROOT_MAX_ANCESTORS} 层——
 *     宿主布局里仓库不一定就是启动目录，中间可能隔一层（`app/`、`site/`）。
 *
 * 为什么不用工作区注册表里的仓库，也不写死宿主路径：注册表里是**agent 能改的目录**，不一定是
 * **本进程在跑的那份代码**，拿它报 commit 会报出别的仓库的 HEAD（比 null 更糟）；写死某个用户的
 * 目录等于把别人的机器当前提。候选只从「已有的配置入口 + 本模块自己的位置 + 进程 cwd」推导。
 */
export function codeRootCandidates(
	env: NodeJS.ProcessEnv = process.env,
	cwd: string = process.cwd(),
): string[] {
	const ordered: string[] = [];
	const push = (path: string | undefined): void => {
		if (!path || !path.trim()) return;
		const abs = resolve(path);
		if (!ordered.includes(abs)) ordered.push(abs);
	};
	push(env.PI_CODE_ROOT);
	// `git -C <dir>` 自己会向上找 `.git`，所以下面两项对常见布局是冗余的；
	// 它们仍然留在列表里：① 候选根不存在（挂载变了）时 git 会当场失败、不会继续向上；
	// ② 失败时报出的「试过哪些根」能直接看出仓库可能在哪一层。
	push(REPO_ROOT);
	push(cwd);
	for (const base of [REPO_ROOT, cwd]) {
		let dir = resolve(base);
		for (let level = 0; level < CODE_ROOT_MAX_ANCESTORS; level += 1) {
			const parent = dirname(dir);
			if (parent === dir) break;
			dir = parent;
			push(dir);
		}
	}
	return ordered;
}

/** 模块加载时算一次（根在进程生命周期内不会变，与代码身份同一条口径）。 */
export const CODE_ROOT_CANDIDATES = codeRootCandidates();

export const RUNTIME_DIR = resolve(process.env.PI_RUNTIME_DIR ?? join(REPO_ROOT, 'runtime'));

export const SESSION_DIR = process.env.PI_SESSION_DIR ?? '/sessions';
export const FAVORITES_DIR = join(SESSION_DIR, '.favorites');
export const ARCHIVE_DIR = join(SESSION_DIR, '.archive');

export const AGENT_DIR = process.env.PI_AGENT_DIR ?? '/root/.pi/agent';

/** 岗位记忆 / CARD 的根：`runtime/agents/<id>/`。 */
export const AGENTS_DIR = resolve(process.env.PI_AGENTS_DIR ?? join(RUNTIME_DIR, 'agents'));
/** 主脑卡：`runtime/mainAgent/CARD.md`。 */
export const MAIN_AGENT_DIR = resolve(process.env.PI_MAIN_AGENT_DIR ?? join(RUNTIME_DIR, 'mainAgent'));

export const HUB_DIR = resolve(process.env.PI_HUB_DIR ?? join(RUNTIME_DIR, 'hub'));
export const TASKS_DIR = join(HUB_DIR, 'tasks');
export const PLANS_DIR = join(HUB_DIR, 'plans');
export const INBOX_DIR = join(HUB_DIR, 'inbox');
export const DECISIONS_DIR = resolve(process.env.PI_HUB_DECISIONS_DIR ?? join(HUB_DIR, 'decisions'));

/**
 * 预约唤醒记录（`wake_me`）：`<runtime>/wakes/<sessionId>.json`。
 *
 * 不在 `hub/` 下：唤醒是会话层的事（重启后把便条送回会话），与任务 / 收件箱无关，
 * 班次会话也拿不到这个工具。
 */
export const WAKES_DIR = resolve(process.env.PI_WAKES_DIR ?? join(RUNTIME_DIR, 'wakes'));

/** 工具发现段的持久缓存。 */
export const TOOLS_CACHE_FILE = resolve(process.env.PI_TOOLS_CACHE_FILE ?? join(RUNTIME_DIR, 'tools-cache.json'));
export const TOOL_AUDIT_FILE = resolve(process.env.PI_TOOL_AUDIT_FILE ?? join(RUNTIME_DIR, 'tool-audit.jsonl'));

export const WEB_DIR = resolve(process.env.PI_WEB_DIR ?? join(REPO_ROOT, 'web', 'dist'));
export const PACKAGE_JSON = join(REPO_ROOT, 'package.json');
export const DOCS_DIR = join(REPO_ROOT, 'docs');
export const PI_DOCS_DIR = join(REPO_ROOT, 'node_modules', '@earendil-works', 'pi-coding-agent', 'docs');

/** git 凭据 helper（相对仓库，不能随调用方文件移动）。 */
export const GIT_CREDENTIAL_HELPER = join(REPO_ROOT, 'scripts', 'git-credential-pi.mjs');
