/**
 * 工具注册表（静态段）：内置基础工具 + 内置扩展工具 + SDK 自定义工具。
 *
 * 为什么要有它：工具"存在"这件事今天散在 `PI_TOOLS`、`Session.init` 的闭包、
 * `agents.ts` 的 `PINNED_TOOLS`、`agent-spec.ts` 的 `CUSTOM_TOOLS`、`workspaces.ts`
 * 的 `WRITE_TOOLS` 五处。注册表把"名字 / 来源 / 能力标签 / 是否固定"收成一份，
 * 解析器和 Agent 页只读它。
 *
 * 静态段**不建会话**、不读盘：`scripts/check-tools.mjs` 在没有模型和凭据的 CI 里也能跑。
 * 第三方扩展与 MCP 属于"发现段"，只有会话起来才知道（S2 接入），不在这里。
 */

import { CUSTOM_TOOL_META } from './custom-tools.ts';
import type { ToolKind, ToolMeta, ToolSpec, ToolTag } from './tool-types.ts';

/**
 * 内置基础工具。名字与 SDK 的 base tools 一致；`defaultOn` 只表示代码默认值，
 * 实际默认集由 `PI_TOOLS` 决定（合成默认卡时读取）。
 */
const BASE_TOOLS: ToolMeta[] = [
	{ name: 'read', kind: 'builtin', tags: [], defaultOn: true },
	{ name: 'grep', kind: 'builtin', tags: [], defaultOn: true },
	{ name: 'find', kind: 'builtin', tags: [], defaultOn: true },
	{ name: 'ls', kind: 'builtin', tags: [], defaultOn: true },
	{ name: 'bash', kind: 'builtin', tags: ['write'], defaultOn: true },
	{ name: 'edit', kind: 'builtin', tags: ['write'], defaultOn: true },
	{ name: 'write', kind: 'builtin', tags: ['write'], defaultOn: true },
];

/**
 * 内置扩展工具。`codemode` 由 `createCodemodeExtension()` 注册，不是 SDK base tool，
 * 但对本产品是默认能力，所以放进静态段。
 */
const BUILTIN_EXTENSION_TOOLS: ToolMeta[] = [
	{
		name: 'codemode',
		kind: 'builtin',
		tags: ['meta'],
		defaultOn: true,
		source: 'builtin:codemode',
	},
];

/** 静态注册表：顺序稳定，便于逐字节对比与目录展示。 */
export const STATIC_TOOL_META: ToolMeta[] = [...BASE_TOOLS, ...BUILTIN_EXTENSION_TOOLS, ...CUSTOM_TOOL_META];

export function staticToolSpecs(): ToolSpec[] {
	return STATIC_TOOL_META.map((tool) => ({ ...tool, status: 'available' }));
}

export function staticToolByName(): Map<string, ToolMeta> {
	return new Map(STATIC_TOOL_META.map((tool) => [tool.name, tool]));
}

/** 只读工作区必须摘掉的工具：标签是唯一依据，不再硬编码名字。 */
export function toolNamesWithTag(tag: ToolTag): string[] {
	return STATIC_TOOL_META.filter((tool) => tool.tags.includes(tag)).map((tool) => tool.name);
}

/** 产品固定出口。`agents.ts` / `agent-spec.ts` 的两份同值常量在 S2 合并到这里。 */
export const PINNED_TOOL_NAMES: string[] = STATIC_TOOL_META.filter((tool) => tool.pinned).map((tool) => tool.name);

/** 默认卡（环境工具集）的初始工具集：与今天的 `PI_TOOLS` + 自定义工具默认值对齐。 */
export const DEFAULT_ENV_TOOL_NAMES: string[] = STATIC_TOOL_META.filter((tool) => tool.defaultOn).map(
	(tool) => tool.name,
);

/* ------------------------- 发现段（扩展 / MCP） ------------------------- */

/** dry-run 会话里读到的工具形状（由 `server/agents.ts` 提供，避免 tools.ts 反向依赖 chat.ts）。 */
export interface DiscoveredTool {
	name: string;
	label?: string;
	description?: string;
	parameters?: unknown;
	kind?: ToolKind;
	source?: string;
	exposure?: string;
	namespace?: { name: string; description?: string };
}

/**
 * 静态段 + 发现段合并。
 *
 * 静态段优先：自定义工具的 description/parameters 以 `custom-tools.ts` 为唯一来源，
 * 发现段只用来补 SDK 才知道的事实（exposure / namespace / 来源路径）和新增工具。
 * 静态段里有、发现段里没有的工具保留（扩展没加载不等于名字不存在）。
 */
export function mergeDiscoveredTools(discovered: DiscoveredTool[], base: ToolSpec[] = staticToolSpecs()): ToolSpec[] {
	const byName = new Map(base.map((tool) => [tool.name, { ...tool }]));
	const extra: ToolSpec[] = [];
	for (const raw of discovered) {
		const name = String(raw.name ?? '').trim();
		if (!name) continue;
		const known = byName.get(name);
		if (known) {
			known.label = known.label ?? raw.label;
			known.description = known.description ?? raw.description;
			known.parameters = known.parameters ?? raw.parameters;
			known.exposure = raw.exposure ?? known.exposure;
			known.namespace = known.namespace ?? raw.namespace;
			known.source = known.source ?? raw.source;
			continue;
		}
		extra.push({
			name,
			label: raw.label,
			description: raw.description,
			parameters: raw.parameters,
			kind: raw.kind ?? 'extension',
			tags: [],
			tagsKnown: false,
			source: raw.source,
			exposure: raw.exposure,
			namespace: raw.namespace,
			status: 'available',
		});
	}
	extra.sort((a, b) => a.name.localeCompare(b.name));
	return [...byName.values(), ...extra];
}

/* ------------------------------ 解析器 ------------------------------ */

export type OmitReason =
	| 'unknown'
	| 'not-connected'
	| 'deferred'
	| 'excluded'
	| 'readonly'
	| 'codemode-off'
	| 'mcp-off'
	| 'no-task'
	| 'task-session'
	| 'no-agent-memory'
	| 'discovery-unavailable';

export interface OmittedTool {
	name: string;
	reason: OmitReason;
}

export interface ResolveInput {
	/** 卡片声明的工具；空 = 用注册表默认集。 */
	tools: string[];
	/** 卡片选中的 MCP 服务器名（翻译成 `mcp__<server>__*`）。 */
	mcp?: string[];
	/** 额外的排除模式（支持 `mcp__github__*` 这种 glob）。 */
	excludeTools?: string[];
	registry?: ToolSpec[];
}

/**
 * MCP 命名空间：与 SDK 生成工具名时的清洗规则一致（只保留 [A-Za-z0-9_]）。
 * 勾选、排除、注册表三处必须用同一套，否则 `host-exec` 这类名字：勾了装不上、排除也排不掉。
 */
export function mcpNamespace(server: string): string {
	return `mcp__${String(server).replace(/[^A-Za-z0-9_]/g, '_')}`;
}

export interface ToolSelection {
	tools: string[];
	excludeTools: string[];
	omitted: OmittedTool[];
	/** 选中范围内是否存在只能通过脚本调用的工具。 */
	requiresCodemode: boolean;
}

function dedupe(values: string[]): string[] {
	return [...new Set(values.map((value) => String(value).trim()).filter(Boolean))];
}

/**
 * 第一步：卡片选择 → 这一轮“装了哪些工具”。
 *
 * 只处理与事实无关的部分：固定出口、未知/未连接、deferred、显式排除。
 * readonly / codemode 策略在 `applyToolFacts` 里再算一次，因为它们是会变的事实。
 */
export function resolveToolSelection(input: ResolveInput): ToolSelection {
	const registry = input.registry ?? staticToolSpecs();
	const byName = new Map(registry.map((tool) => [tool.name, tool]));
	const explicit = dedupe(input.tools);
	const mcpSelection = dedupe(input.mcp ?? []).map((server) => `${mcpNamespace(server)}__*`);
	const requested = [...explicit, ...mcpSelection];
	const source = requested.length
		? requested
		: registry.filter((tool) => tool.defaultOn).map((tool) => tool.name);
	const excludeTools = dedupe(input.excludeTools ?? []);
	const omitted: OmittedTool[] = [];
	const tools: string[] = [];

	for (const name of source) {
		const meta = byName.get(name);
		if (!meta) {
			omitted.push({ name, reason: 'unknown' });
			continue;
		}
		if (meta.status === 'not-connected') {
			omitted.push({ name, reason: 'not-connected' });
			continue;
		}
		if (meta.exposure === 'deferred') {
			omitted.push({ name, reason: 'deferred' });
			continue;
		}
		if (excludeTools.includes(name)) {
			omitted.push({ name, reason: 'excluded' });
			continue;
		}
		tools.push(name);
	}

	// 固定出口在显式排除之后加回：CARD 关不掉它们。
	for (const tool of registry) {
		if (tool.pinned && !tools.includes(tool.name)) tools.push(tool.name);
	}

	// MCP 默认绕过 allowlist（SDK 的 _allowlistFiltersMcp）：没选中的服务器必须显式排除，
	// 否则"没勾 = 不可用"就是假的，脚本仍然能调到。
	for (const tool of registry) {
		if (tool.kind !== 'mcp') continue;
		if (tools.includes(tool.name)) continue;
		if (!excludeTools.includes(tool.name)) excludeTools.push(tool.name);
	}

	return {
		tools,
		excludeTools,
		omitted,
		requiresCodemode: tools.some((name) => {
			const meta = byName.get(name);
			return meta?.requiresCodemode === true || meta?.exposure === 'codemode';
		}),
	};
}

export interface ToolFacts {
	readonly?: boolean;
	codemode: 'auto' | 'on' | 'off';
	/** false = 平台没用 MCP：选中的命名空间也不装。 */
	mcpEnabled?: boolean;
	/** 这个会话领的任务；有任务才装 hub_report（它不是岗位能力，不写进 CARD）。 */
	taskId?: string;
	/** 卡类型：主脑即使没领任务也要能提问/回答（它没有父会话，直接问用户）。 */
	cardKind?: string;
	/** 这个会话有岗位记忆时（domain / variant）才装 hub_memory。 */
	memoryAgentId?: string;
}

export interface EffectiveTools {
	tools: string[];
	omitted: OmittedTool[];
	/** 策略被强制调整时由调用方落审计（如 off → auto）。 */
	requiresCodemode: boolean;
}

/**
 * 第二步：叠加会变的事实（只读工作区、codemode 策略）。
 *
 * 这也是 `refreshToolAllowlist()` 的重算入口：同一份 selection + 新 facts → 新的生效集。
 */
export function applyToolFacts(
	selection: ToolSelection,
	facts: ToolFacts,
	registry: ToolSpec[] = staticToolSpecs(),
): EffectiveTools {
	const byName = new Map(registry.map((tool) => [tool.name, tool]));
	const omitted: OmittedTool[] = [];
	let tools = [...selection.tools];

	// 记忆事实：hub_memory 跟着岗位走。卡里写了但没有岗位记忆 = 不装，并记原因。
	if (byName.has('hub_memory')) {
		if (facts.memoryAgentId && !tools.includes('hub_memory')) tools = [...tools, 'hub_memory'];
		else if (!facts.memoryAgentId && tools.includes('hub_memory')) {
			tools = tools.filter((name) => name !== 'hub_memory');
			omitted.push({ name: 'hub_memory', reason: 'no-agent-memory' });
		}
	}

	// 班次事实：hub_report / hub_say 跟着任务走；hub_ask / hub_answer / hub_forward 除了领了
	// 任务的班次，主脑也要有（它没有父会话，提问直接对用户）。卡里写了但不满足条件 = 不装。
	const isOrchestrator = facts.cardKind === 'orchestrator';
	const taskFacts: { name: string; allow: boolean }[] = [
		{ name: 'hub_report', allow: Boolean(facts.taskId) },
		{ name: 'hub_say', allow: Boolean(facts.taskId) },
		{ name: 'hub_ask', allow: Boolean(facts.taskId) || isOrchestrator },
		{ name: 'hub_answer', allow: Boolean(facts.taskId) || isOrchestrator },
		{ name: 'hub_forward', allow: Boolean(facts.taskId) || isOrchestrator },
		// 验收与额度只有主脑能做：「谁派的活谁验收」，预算是主脑的钱。
		{ name: 'hub_accept', allow: isOrchestrator },
		{ name: 'hub_budget', allow: isOrchestrator },
	];
	for (const { name, allow } of taskFacts) {
		if (!byName.has(name)) continue;
		if (allow && !tools.includes(name)) tools = [...tools, name];
		else if (!allow && tools.includes(name)) {
			tools = tools.filter((tool) => tool !== name);
			omitted.push({ name, reason: 'no-task' });
		}
	}

	// 反向事实：`notForTask` 的工具不给班次会话（例如 wake_me：重启中断的班次由主脑
	// `hub_send` 续跑，自己预约唤醒会绕过中枢的任务状态机）。
	if (facts.taskId) {
		for (const name of [...tools]) {
			if (!byName.get(name)?.notForTask) continue;
			tools = tools.filter((tool) => tool !== name);
			omitted.push({ name, reason: 'task-session' });
		}
	}

	if (facts.readonly) {
		const kept: string[] = [];
		for (const name of tools) {
			const meta = byName.get(name);
			// 标签不可信（发现段新增）时按“可能写”处理：只读承诺不能靠猜。
			if (meta?.tags.includes('write') || meta?.tagsKnown === false) omitted.push({ name, reason: 'readonly' });
			else kept.push(name);
		}
		tools = kept;
	}

	if (facts.mcpEnabled === false) {
		const kept: string[] = [];
		for (const name of tools) {
			if (byName.get(name)?.kind === 'mcp') omitted.push({ name, reason: 'mcp-off' });
			else kept.push(name);
		}
		tools = kept;
	}

	if (facts.codemode === 'off') {
		if (tools.includes('codemode')) {
			tools = tools.filter((name) => name !== 'codemode');
			omitted.push({ name: 'codemode', reason: 'codemode-off' });
		}
	} else if (facts.codemode === 'on' && !tools.includes('codemode') && byName.has('codemode')) {
		tools = [...tools, 'codemode'];
	}

	return {
		tools,
		omitted,
		requiresCodemode: tools.some((name) => {
			const meta = byName.get(name);
			return meta?.requiresCodemode === true || meta?.exposure === 'codemode';
		}),
	};
}
