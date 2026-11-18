/**
 * 提示词段：文本住在这里，CARD 只写名字。
 *
 * 为什么内置段的文本不放进 CARD：段文本要能 diff、能 review、能按版本回滚。抄进每张卡
 * 就是 N 份会各自漂移的副本 —— 这个仓库已经因为"配置在一处、生效在另一处"分叉过两次。
 * 卡确实需要自己的段时，正文写在 CARD 的 `sectionTexts` 里（Agent 页可编辑），
 * 只影响那一张卡；多张卡要共用一份文案就写成共享段（`server/shared-sections.ts`
 * 启动时注册进同一张表），而不是把同一段文本复制到每张卡。
 *
 * 为什么每段都必须是**纯常量**（docs/agent-spec.md §3.2）：pi 每轮都会把这个段和
 * transcript 里的当前段对比，变了就重投影整份 leading system message
 * （`supportsMidConvoSystemMessages` 默认 false），前缀缓存从 token 0 起全失效。
 * 所以段里不许出现会话 id、时间、当前分支、worktree 状态 —— 那些要么属于 worktree 段
 * （建会话时算一次），要么该走尾部 custom message。
 *
 * 默认不启用：`resolveAgentSpec` 的 `sections` 默认空，pi 的 `<docs>` 原样留着。
 * 只有 CARD 明确写了 `sections: [docs]` / `[agent]` 才替换或追加。
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** 仓库根：`server/` 的上一级。运行时（容器 / 直接 node）都是这个形状。 */
const ROOT = resolve(import.meta.dirname ?? '.', '..');
const DOCS_DIR = join(ROOT, 'docs');
/** Pi 本体的文档：装在 node_modules 里；不存在就不提（离线裁剪过的镜像）。 */
const PI_DOCS_DIR = join(ROOT, 'node_modules', '@earendil-works', 'pi-coding-agent', 'docs');

/**
 * 覆盖 pi 内置 `<docs>`：不再介绍"pi 有哪些文档"，而是介绍**这个产品**。
 *
 * pi 的文档指针降级成最后一行：改 harness 时才需要，正常情况下不该占注意力。
 */
export const DOCS_SECTION = [
	`This agent runs inside Turn Pi — a self-hosted web workbench for the Pi coding agent. Product docs live in ${DOCS_DIR} (that directory is the source of truth; this list is the map):`,
	'- agent-templates.md — CARD 模板：能力字段、fork / 合并、预览约定',
	'- agent-spec.md — 装载契约：CARD → spec 的字段表、提示词段机制、缓存规则',
	'- workspace-and-worktree.md — 工作区、隔离 worktree、会话 cwd 的绑定',
	'- skills-integration.md — 技能库与 SKILL.md 的投递（正文不注入，靠 read）',
	'- mcp.md / web-search.md / credential-manager.md / turn-file-cards.md',
	'- git-panel.md / diff-view.md / input-triggers.md / app-shell.md / hub.md',
	'- superpowers/specs/ — 已批准的设计基线（按日期命名）',
	'',
	`Server code is server/*.ts (entry: server/index.ts); the web UI is web/src/. Regression checks are ${join(ROOT, 'scripts')}/check-*.mjs, run via npm run check:* — they are the CI, not optional extras.`,
	PI_DOCS_DIR && existsSync(PI_DOCS_DIR)
		? `The Pi harness itself (SDK, extensions, prompt sections, providers) is documented in ${PI_DOCS_DIR}; read it only when the task is about changing Pi or writing an extension.`
		: 'The Pi harness itself is a dependency; read its source when the task is about changing Pi or writing an extension.',
]
	.join('\n');

/**
 * 这个 agent 是什么：只在网页里成立、模型从工具描述里推不出来的部分。
 *
 * 刻意**不复述工具语义**（codemode 怎么用、cred_use 的参数）：那些已经在每个工具的
 * description / promptGuidelines 里，复述一遍就是两处会漂移的文本。
 */
export const AGENT_SECTION = [
	"This session runs in Turn Pi's web UI, not in a terminal:",
	'- The user watches a trace of input / tool / thinking steps and can open each one; tool names and arguments are part of what they read.',
	'- Files you create or modify can be surfaced as cards via report_files and opened in the right-hand workbench (Markdown, code, images, SVG, PDF).',
	'- Git state is reviewed in a Git tab with per-file diffs; committing stays the user\'s call unless they ask for it.',
	'- Long conversations are compacted server-side, so earlier turns may collapse into a summary: restate a constraint if you still depend on it.',
	'- Credentials are leased through cred_list / cred_use; never ask the user to paste a secret.',
	'- The working directory is fixed for this session (see <cwd>); other sessions may be working in other checkouts at the same time.',
].join('\n');

/** 段名 → 文本。CARD 里写的就是这里的键。 */
export const SECTION_TEXT: Record<string, string> = {
	docs: DOCS_SECTION,
	agent: AGENT_SECTION,
};
