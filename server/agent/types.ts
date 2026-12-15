/**
 * CARD 的类型真相。
 *
 * 以前 `AgentCard` 在 `agents.ts`、`AgentCardSpec` 在 `chat.ts`，后者是前者的手抄子集，
 * 漏了 `sections` / `sectionTexts` / `domain` / `maxActive`。live 能生效只是因为调用方
 * 在运行时塞了完整 `AgentCard`；任何按 `AgentCardSpec` 构造的调用方会静默丢段。
 */

export type AgentKind = 'base' | 'domain' | 'variant' | 'orchestrator' | 'environment';

/** 保留 id：没选模板的会话都按这张卡装载（不可 fork / 合并）。 */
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
	/** 阶段归属（P1 复审）：删这个字段归 P4（§D.1 卡片字段增删）；P1 不动卡层。 */
	maxActive: number;
	status: string;
	/**
	 * 临时卡（fork / 合并生命周期）的元数据。
	 *
	 * 为什么不复用已有的 `parent` / `status`：
	 *  - `parent` 对 `base → domain` 也成立，而那种卡是**新岗位**、永不合并回 base；
	 *  - `status` 已被 `active` / 线上禁用语义占用，`retired` 是「合并完退役」，两套语义会打架。
	 * 所以独立落这几个字段；老卡没有它们 = `null` / `false`，不需要迁移。
	 */
	/** 从哪张已有的卡 fork 出来的（`base` fork 出来的新岗位留 `null`：它的父子关系在 `parent` 里）。 */
	forkOf: string | null;
	/** 临时卡：任务收尾后要把记忆合并回父卡并退役。 */
	ephemeral: boolean;
	/** fork 出来那张卡承载的任务 id（派活时才知道，建卡后补写）。 */
	forkTaskId: string | null;
	/**
	 * 合并去向（父卡 id）。`mergedAt` 的语义是「**已 finalize** 的时刻」，
	 * 不再是「这条记忆合过」的幂等锚点：搬家靠 `(taskId, outcome)` 去重，不需要锚点。
	 * 这两个字段**只由 `finalizeForkCard` 写**（与 `retired` 同一处、同一批 patch）。
	 */
	mergedInto: string | null;
	mergedAt: string | null;
	/**
	 * 旧字段：触发第一次合并的任务 id。卡级搬家后一张卡可能搬 N 条，它只能表达「其中一单」，
	 * 所以**现在没有写入点**（只读老数据）；新的 provenance 在父卡 journal 的条目里。
	 */
	mergedFrom: string | null;
	/**
	 * 旧字段：当年「取消收尾的合并没有完整交接」的标记。**现在没有写入点** ——
	 * 「搬得不完整」是**每次搬家自己的返回值**（`moveCardMemory` 的 `incomplete`），
	 * 不该沉淀成卡字段：卡可能先搬完 A 再搬 B，一个布尔表达不了。老卡上的值只读不改。
	 */
	mergedPartial: boolean;
	/**
	 * 已退役：卡留在 roster 可查，但派活报 `E_AGENT_RETIRED` 并指向 `mergedInto`。
	 * **只由 `finalizeForkCard` 写**（D12）：搬记忆不碰它 —— 否则「记忆搬完、卡没 finalize」
	 * 的卡会被锚点早退逻辑永久跳过。
	 */
	retired: boolean;
	/**
	 * fork 时 `MEMORY.md` 的**来源指纹**（设计稿 `2026-12-09-card-memory-merge-design.md` §3.1）。
	 *
	 * fork 会把父卡的 `memory/MEMORY.md` 逐字节复制一份过来，这两个字段记的是「抄自谁、抄的是哪一版」：
	 * 收尾合并时拿 `memoryDocHash` 与子卡当前内容比，**一字不差就说明它是抄来的**，不必归档、
	 * 更不必为它起整合会话（§3.2 的差分过滤）。没有指纹的话，「子卡有 MEMORY.md」与
	 * 「子卡攒了新经验」长得一模一样 —— 每张临时卡都会往父卡塞一份父卡自己的副本。
	 *
	 * `null` = fork 时父卡没有（或是空文件）`MEMORY.md`，子卡也就**没有**这个文件：
	 * 不制造空文件（§9.5 对 `base → domain` 的新岗位同样成立）。老卡没有这两个键 = `null`，不需要迁移。
	 */
	/** 父卡 id（`memory/MEMORY.md` 抄自谁）；没抄过 = `null`。 */
	memoryDocFrom: string | null;
	/** 抄来时那份 `MEMORY.md` 的 sha256（十六进制）；没抄过 = `null`。 */
	memoryDocHash: string | null;
	/**
	 * finalize 时算出来、还等人工合回的**配置**字段名（空 = 无差异）。
	 * 零差异的临时卡直接进回收站；有差异的保留 + 标这里，② （`mergeApply`）才能把它合回去。
	 */
	pendingConfigMerge?: string[];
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

/**
 * 只改 fork / 合并元数据的补丁（`patchCardMeta` 的入参）。
 *
 * 单独一个类型而不是 `Partial<AgentCard>`：合并是系统记账，不许顺手改工具、模型、正文这些
 * 需要人 review 的字段（这就是「只 append 记忆、不改父卡 CARD.md」的写侧约束）。
 */
export interface CardMetaPatch {
	forkTaskId?: string | null;
	mergedInto?: string | null;
	mergedAt?: string | null;
	mergedFrom?: string | null;
	mergedPartial?: boolean;
	retired?: boolean;
	/** 待合回的字段名（finalize 的「有差异」分支）；空数组 = 无差异。 */
	pendingConfigMerge?: string[] | null;
}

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
