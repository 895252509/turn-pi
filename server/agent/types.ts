/**
 * CARD 的类型真相。
 *
 * 以前 `AgentCard` 在 `agents.ts`、`AgentCardSpec` 在 `chat.ts`，后者是前者的手抄子集，
 * 漏了 `sections` / `sectionTexts` / `domain` / `status`。live 能生效只是因为调用方
 * 在运行时塞了完整 `AgentCard`；任何按 `AgentCardSpec` 构造的调用方会静默丢段。
 */

export type AgentKind = 'base' | 'domain' | 'variant' | 'orchestrator' | 'environment';

/** 保留 id：没选模板的会话都按这张卡装载（不可 fork）。 */
export const ENV_AGENT_ID = 'environment';

export interface AgentCard {
	id: string;
	description: string;
	kind: AgentKind;
	domain: string;
	appliesTo: string[];
	tools: string[];
	/** 选中的 MCP 服务器名；翻译成 `mcp__<server>__*` 后进入 allowlist。 */
	mcp: string[];
	/** `id` 或 `id@sha256`；空 = 走域自动授权 */
	skills: string[];
	/**
	 * 新 fork 卡的代码交付技能引用（如 `pr-delivery`）；历史卡为 null / 缺省。
	 *
	 * 与 `skills` 分开：不改原技能顺序与组合，只作为「这张卡是新 fork、代码交付任务开工时
	 * 可按需读取已审核正文」的可验证卡级标记。
	 */
	deliverySkill?: string | null;
	/** 提示词段名（选择 `SECTIONS` 里的注册项）；空 = 不覆盖任何段，pi 基线原样保留 */
	sections?: string[];
	/** 卡自定义段的正文：name → text。注册表里没有的段靠它生效。 */
	sectionTexts?: Record<string, string>;
	model: string;
	thinking: string;
	parent: string | null;
	forkedAt: string | null;
	forkOffset: number;
	expiresAt: string | null;
	external: boolean;
	status: string;
	/** CARD 正文 = 岗位说明 = 追加到系统提示词的片段 */
	prompt: string;
	path: string;
	writable: boolean;
	warnings: string[];
}

/**
 * 装配只需要卡的一个子集；`Partial<AgentCard>` 保证新增字段不会被这里吞掉。
 * `excludeTools` 不在 `AgentCard` 里：它只影响 SDK 的 allowlist，不进 CARD 的 spec 指纹。
 */
export type AgentCardSpec = Partial<AgentCard> & { id: string; excludeTools?: string[] };

export interface AgentToolInfo {
	name: string;
	label?: string;
	description?: string;
	pinned?: boolean;
	kind?: string;
	exposure?: string;
	tags?: string[];
	tagsKnown?: boolean;
	status?: string;
	source?: string;
	namespace?: { name: string; description?: string };
}

/**
 * 预览的"跑法"：CARD 是选择，跑起来是什么样还取决于这一轮的事实。
 *
 * 目前只暴露一个开关：是不是主脑派出去的班次。其余事实（只读工作区 / MCP 开关）
 * 在 Agent 页还没选工作区，做成勾选就是假精确，所以只在页面上提示。
 * `cwd` 也不做开关：预览没有工作区上下文，固定用服务端默认值（`process.cwd()`）。
 */
export interface PreviewFacts {
	/** true = 班次会话（多一个 `hub_report`，首条消息是任务）。默认 = 人开的会话。 */
	task?: boolean;
}

export interface AgentPreview {
	id: string;
	model: string;
	thinking: string;
	contextWindow: number;
	/** 真实生效的系统提示词（SDK 基线 + CARD 正文 + CARD 段 + codemode 强制段） */
	system: string;
	/** 发给模型的非固定工具 schema JSON；固定出口单独列在 `pinnedTools` */
	toolsText: string;
	/** 实际生效的非固定工具及 schema token；固定出口单独列在 `pinnedTools` */
	tools: { name: string; tokens: number }[];
	/**
	 * 会被写进 `systemPromptOptions.sections` 的段（CARD 声明的）。
	 *
	 * dry-run 不跑 run，`before_agent_start` 不会触发；`previewAgent` 把同一份段表写进
	 * `_baseSystemPromptOptions` 后用 `session.systemPrompt` 重算，所以这些段已经合并进
	 * `system`。这里保留结构化副本，页面用来单独展示段名/正文，不必再从全文反解析。
	 */
	sections: { name: string; text: string }[];
	activeTools: string[];
	/** CARD 选定的工具（第一层：与事实无关，含固定出口） */
	selectedTools: string[];
	/** 被事实摘掉的工具及原因（如 `no-task`：卡上写了但没领任务） */
	omitted: { name: string; reason: string }[];
	/** 本次预览假设的跑法（回显，页面据此显示"你正在看哪一种"） */
	facts: { task: boolean };
	/** 班次会话的首条消息；人开的会话没有这一条 */
	taskPrompt?: string;
	pinnedTools: string[];
	chars: { system: number; tools: number; skills: number };
	tokens: { system: number; tools: number; skills: number; total: number };
	warnings: string[];
	/** 没走 SDK 真实装载时的降级说明；正常情况为空 */
	degraded?: string;
}
