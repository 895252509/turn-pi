/**
 * 路径的唯一计算点。
 *
 * 为什么单独一个文件：`RUNTIME_DIR` 以前在 8 个模块里各自用
 * `import.meta.dirname + '..'` 算。文件一旦挪进子目录（`server/hub/`、`server/chat/`），
 * 那句 `..` 就会指到 `server/runtime` —— 数据「消失」但不报错，是最难查的一类故障。
 *
 * 规则（见 docs/known-issues.md 硬规则 R6）：`import.meta.dirname` 只允许出现在这里。
 * 所有 `PI_*` 环境变量的名字与语义保持不变。
 */
import { join, resolve } from 'node:path';

/** 本模块所在的 `server/` 目录（容器里 = `/app/server`，是 compose 单独挂进来的那条）。 */
export const SERVER_DIR = resolve(import.meta.dirname ?? '.');

/** 仓库根目录（`server/` 的上一级）。注意容器里它可能是镜像里的副本，不是「在跑的那份代码」。 */
export const REPO_ROOT = resolve(import.meta.dirname ?? '.', '..');

// 候选仓库根（env / mountinfo 反推 / REPO_ROOT / cwd …）唯一在 `server/repo-root.ts`：
// 版本号与代码身份共用同一份顺序。这里只留「本模块在哪」，避免两处各拼一遍根。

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

/** 全局老师配置（独立于 Agent roster / CARD）：`runtime/teachers.json`。 */
export const TEACHERS_FILE = resolve(process.env.PI_TEACHERS_FILE ?? join(RUNTIME_DIR, 'teachers.json'));
/** 老师咨询调用记录（最近 200 条）：`runtime/teachers-calls.jsonl`。 */
export const TEACHERS_CALLS_FILE = resolve(process.env.PI_TEACHERS_CALLS_FILE ?? join(RUNTIME_DIR, 'teachers-calls.jsonl'));

export const WEB_DIR = resolve(process.env.PI_WEB_DIR ?? join(REPO_ROOT, 'web', 'dist'));
// `package.json` 不在这里拼路径：容器里 `REPO_ROOT` 可能是镜像烘死的副本，
// 版本号要走 `server/repo-root.ts` 的候选顺序（见该文件头）。
export const DOCS_DIR = join(REPO_ROOT, 'docs');
export const PI_DOCS_DIR = join(REPO_ROOT, 'node_modules', '@earendil-works', 'pi-coding-agent', 'docs');

/** git 凭据 helper（相对仓库，不能随调用方文件移动）。 */
export const GIT_CREDENTIAL_HELPER = join(REPO_ROOT, 'scripts', 'git-credential-pi.mjs');
