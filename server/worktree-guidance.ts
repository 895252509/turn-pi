/**
 * worktree 工作流程提示词 —— 以**提示词段**（`<worktree>`）的形式注入，不是全局系统提示词。
 *
 * 为什么是段而不是 `appendSystemPrompt`：
 *   - 这段规则只对「cwd 落在隔离 worktree 里」的会话成立，普通会话注入进去就是噪音；
 *   - 段是有名字、能独立替换的一块，pi 只 patch 变了的段，稳定段零代价；
 *   - 而 `appendSystemPrompt` 会挤进 `<addendum>`，和 CARD 正文抢一个位置。
 *
 * 为什么不再是在 `before_agent_start` 里返回 `systemPrompt`（旧实现）：
 *   那条路会让 SDK 直接置 `forceSystemPrompt`，把整份提示词换成强制文本；
 *   而且要每轮重新读 `event.systemPrompt`（触发整份渲染）、拼字符串、靠 marker 去重。
 *   段是「声明期望状态」，pi 负责 diff；建会话时渲染一次、之后每轮写回同一份常量，
 *   组装结果逐字节相同（见 docs/known-issues.md「Agent 装配 / 模板 / 预览 / UI 协议」）。
 *
 * 注入条件仍是**会话事实**：cwd 落在已登记 worktree 里就注入，否则完全静默。
 * 判定只在建会话时做一次（`Session.init` 那时 cwd 已定稿）。worktree 状态后续变化
 * （ready → missing / 被删）**不反映进段**：提示词中途变会让模型前后矛盾，
 * 要提醒就发尾部 custom message。
 *
 * 本轮范围：只做注入。策略值是 `auto`（worktree 会话就注入）/ `off`，
 * 由调用方在给定，不落盘、不进会话配置。
 *
 * 为什么需要这段：worktree 创建时服务端已经开好了分支（`git worktree add -b pi/<ws>/<id>`），
 * 但模型仍会习惯性 `git checkout -b` / `git switch -c` / 再嵌套一层 `git worktree add`，
 * 结果是分支越积越多、1 worktree : 1 session 的绑定被绕开、删 worktree 时留下孤儿分支。
 * 提示词把「分支已经存在」讲明白；要更强的约束，得在 bash 工具调用上做拦截
 * （和 `sharedDepsInstallBlock` 同一处）。
 *
 * 措辞用陈述句而不是「请务必」：模型对可验证的事实（路径 / 分支 / 基点）服从度更高，
 * 泛泛的礼貌要求几乎不生效。
 */

import { getWorkspace } from './workspaces.ts';
import { worktreeForCwd, type Worktree } from './worktrees.ts';

/** 注入策略：auto = 在 worktree 里就注入；off = 不注入。 */
export type WorktreeNotesMode = 'auto' | 'off';

/** 段名。CARD 不能选它（`SESSION_FACT_SECTIONS`）：它由会话事实自动注入。 */
export const WORKTREE_SECTION = 'worktree';

/** 段首句：固定文本，检查脚本用它断言渲染结果。 */
export const WORKTREE_PROMPT_MARKER = 'This session runs in an isolated git worktree';

export interface WorktreePromptInfo {
	id: string;
	/** 本会话的检出目录，等于 session cwd。 */
	path: string;
	/** 服务端创建时已经 checkout 的分支，形如 pi/pi-webchat/ab12cd34。 */
	branch: string;
	/** 创建时的基点（HEAD / 分支名 / commit）。 */
	baseRef: string;
	/** 主工作区根：合并、rebase、安装依赖都在主树里做。 */
	workspaceRoot?: string;
	workspaceLabel?: string;
	/** creating / ready / missing / removing / removed。 */
	state?: string;
}

/** 归一化策略：只有明确写 off 才算关，其余（缺省 / 脏数据）都是 auto。 */
export function normalizeWorktreeNotes(value: unknown): WorktreeNotesMode {
	return value === 'off' ? 'off' : 'auto';
}

/** 只有「cwd 在已登记 worktree 内」且策略不是 off 才注入。 */
export function shouldInjectWorktreeNotes(
	mode: WorktreeNotesMode,
	worktree: Pick<Worktree, 'id'> | undefined | null,
): boolean {
	return mode !== 'off' && Boolean(worktree?.id);
}

/** 把注册表里的 worktree 转成渲染所需的事实（补主工作区路径 / 标签）。 */
export function worktreePromptInfo(worktree: Worktree): WorktreePromptInfo {
	const workspace = getWorkspace(worktree.workspaceId);
	return {
		id: worktree.id,
		path: worktree.path,
		branch: worktree.branch,
		baseRef: worktree.baseRef,
		workspaceRoot: workspace?.root,
		workspaceLabel: workspace?.label,
		state: worktree.state,
	};
}

/** 渲染注入块。纯函数：不读注册表、不看策略，方便检查脚本逐字断言。 */
export function buildWorktreePrompt(info: WorktreePromptInfo): string {
	const main = info.workspaceRoot
		? info.workspaceRoot + (info.workspaceLabel ? ' (' + info.workspaceLabel + ')' : '')
		: 'the main tree';
	const lines = [
		WORKTREE_PROMPT_MARKER + ' (1 worktree : 1 session, managed by the server).',
		'\tcheckout:  ' + info.path,
		'\tbranch:    ' + info.branch + ' (already checked out, based on ' + info.baseRef + ')',
		'\tmain tree: ' + main + ' — other sessions work there; do not edit it from this checkout',
		'',
		'The branch for this session already exists. Creating another one is not part of the job.',
		'',
		'Do not create, move or re-point branches or checkouts:',
		'\t- no `git checkout -b/-B`, `git switch -c/-C`, `git branch <name>`, `git worktree add`;',
		'\t- no switching away from ' + info.branch + ', and no force/move/rename of it;',
		'\t- no `git worktree prune|remove|repair` — the server owns the worktree lifecycle;',
		'\t- no `git push`, `git merge`, or `git rebase` onto the base ref unless the user asks for it.',
		'',
		'How to work here:',
		'\t- edit and test inside the checkout above; it is a normal repo with its own index;',
		'\t- commit on ' + info.branch + ' only when the user asks, in small focused commits;',
		'- unexpected dirty state, conflicts or a foreign branch: stop and report it, do not "fix" it '
			+ 'with checkout/reset;',
		'\t- need scratch space? use /tmp, never a new worktree;',
		'\t- node_modules is symlinked to the main tree, so installs are refused in this checkout;',
		'\t  ask for installs in the main tree instead.',
	];
	if (info.state && info.state !== 'ready') {
		lines.push(
			'',
			'Checkout state is ' + JSON.stringify(info.state) + ': the directory may be missing; '
				+ 'report it instead of recreating it yourself.',
		);
	}
	return lines.join('\n');
}

/**
 * 会话事实 → 段表。不在 worktree 里就返回空表（普通会话零影响）。
 *
 * 纯函数：不读时间、不缓存。调用方只在**建会话时**调一次，结果交给
 * `createSpecSectionsApplier` 冻结；之后每轮写回同一份文本。
 */
export function worktreeSections(
	cwd: string,
	mode: WorktreeNotesMode = 'auto',
): Record<string, string> {
	if (mode === 'off') return {};
	const worktree = worktreeForCwd(cwd);
	if (!shouldInjectWorktreeNotes(mode, worktree) || !worktree) return {};
	return { [WORKTREE_SECTION]: buildWorktreePrompt(worktreePromptInfo(worktree)) };
}
