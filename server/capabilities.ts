/**
 * 能力解析：同一份 facts 只在这里变成「这个会话到底装哪些工具」。
 *
 * 以前这段逻辑有三份：`chat.ts` 的 init（算两遍，一遍只喂审计）、
 * `chat.ts` 的热刷新、`agents.ts` 的预览。三份的 facts 字面量各自手写，
 * 漏一个字段就是「预览说装了、真会话没有」。
 *
 * 两条规则语义（不要混）：
 *   grant  = 事实满足就授予，即使 CARD 没选（hub_report / hub_memory）
 *   filter = 只在已选范围内过滤（readonly / mcp-off / codemode-off）
 *
 * `null` 表示「调用方不知道」（预览还没选工作区），不是 false：
 * 未知的 filter 不执行，但会被记进 `assumed`，UI 可以标成「按假设」。
 */
import { resolveToolSelection, staticToolSpecs, type OmitReason, type OmittedTool, type ResolveInput } from './tools.ts';
import type { ToolSpec } from './tool-types.ts';

export type FactValue<T> = T | null;

export interface CapabilityFacts {
	readonly: FactValue<boolean>;
	codemode: 'auto' | 'on' | 'off';
	mcpEnabled: FactValue<boolean>;
	/** 这个会话领的任务；有任务才装 hub_report 等班次工具。 */
	taskId?: string;
	/** 卡类型：主脑即使没领任务也要能提问/回答。 */
	cardKind?: string;
	/** 这个会话有岗位记忆（domain / variant）才装 hub_memory。 */
	memoryAgentId?: string;
}

export interface CapabilityResult {
	tools: string[];
	omitted: OmittedTool[];
	/** 因为事实未知而「按假设保留」的工具：不是已确认，UI 要分开显示。 */
	assumed: OmittedTool[];
	/** 卡片选定（未叠加事实）的工具：预览页用它区分「选了」和「生效」。 */
	selected: string[];
	/**
	 * 必须显式交给 SDK 的排除集（含未选中 MCP 的 `mcp__<server>__*`）。
	 * SDK 的 `_allowlistFiltersMcp` 只在 allowlist 出现 `mcp__` 时才过滤 MCP；
	 * 不传这个，没选的 MCP 服务器仍然会被 codemode / tool_search 调到。
	 */
	excludeTools: string[];
	requiresCodemode: boolean;
}

interface GrantRule {
	mode: 'grant';
	tool: string;
	when(facts: CapabilityFacts): boolean;
	reason: OmitReason;
}

interface FilterRule {
	mode: 'filter';
	name: string;
	/** 这个工具是否受该规则管辖。 */
	match(tool: ToolSpec): boolean;
	/** true = 该丢掉；null = 事实未知。 */
	drop(facts: CapabilityFacts): boolean | null;
	reason: OmitReason;
}

type Rule = GrantRule | FilterRule;

/**
 * 顺序是行为的一部分：grant 先于 filter，同一条目后面的规则覆盖前面的结果。
 * 改顺序等于改行为，golden 会拦。
 */
const RULES: Rule[] = [
	{
		mode: 'grant',
		tool: 'hub_memory',
		when: (facts) => Boolean(facts.memoryAgentId),
		reason: 'no-agent-memory',
	},
	{
		mode: 'grant',
		tool: 'hub_report',
		when: (facts) => Boolean(facts.taskId),
		reason: 'no-task',
	},
	{
		mode: 'grant',
		tool: 'hub_say',
		when: (facts) => Boolean(facts.taskId),
		reason: 'no-task',
	},
	{
		mode: 'grant',
		tool: 'hub_accept',
		when: (facts) => facts.cardKind === 'orchestrator',
		reason: 'no-task',
	},
	{
		mode: 'grant',
		tool: 'hub_ask',
		when: (facts) => Boolean(facts.taskId) || facts.cardKind === 'orchestrator',
		reason: 'no-task',
	},
	{
		mode: 'grant',
		tool: 'hub_answer',
		when: (facts) => Boolean(facts.taskId) || facts.cardKind === 'orchestrator',
		reason: 'no-task',
	},
	{
		mode: 'grant',
		tool: 'hub_forward',
		when: (facts) => Boolean(facts.taskId) || facts.cardKind === 'orchestrator',
		reason: 'no-task',
	},
	{
		mode: 'filter',
		name: '只读工作区',
		// 标签不可信（发现段新增）时按「可能写」处理：只读承诺不能靠猜。
		match: (tool) => tool.tags.includes('write') || tool.tagsKnown === false,
		drop: (facts) => facts.readonly,
		reason: 'readonly',
	},
	{
		mode: 'filter',
		name: 'MCP 开关',
		match: (tool) => tool.kind === 'mcp',
		drop: (facts) => (facts.mcpEnabled === false ? true : facts.mcpEnabled === true ? false : null),
		reason: 'mcp-off',
	},
];

export function resolveCapabilities(
	input: ResolveInput,
	facts: CapabilityFacts,
	registry?: ToolSpec[],
): CapabilityResult {
	// 注册表还没发现时（热刷新早于 init）退回静态段：与 resolveToolSelection 的默认一致。
	const specs = registry ?? staticToolSpecs();
	const selection = resolveToolSelection({ ...input, registry: specs });
	const byName = new Map(specs.map((tool) => [tool.name, tool]));
	const omitted: OmittedTool[] = [...selection.omitted];
	const assumed: OmittedTool[] = [];
	let tools = [...selection.tools];

	for (const rule of RULES) {
		if (rule.mode === 'grant') {
			if (!byName.has(rule.tool)) continue;
			const allowed = rule.when(facts);
			if (allowed && !tools.includes(rule.tool)) tools = [...tools, rule.tool];
			else if (!allowed && tools.includes(rule.tool)) {
				tools = tools.filter((name) => name !== rule.tool);
				omitted.push({ name: rule.tool, reason: rule.reason });
			}
			continue;
		}
		const next: string[] = [];
		for (const name of tools) {
			const meta = byName.get(name);
			if (!meta || !rule.match(meta)) {
				next.push(name);
				continue;
			}
			const drop = rule.drop(facts);
			if (drop === true) omitted.push({ name, reason: rule.reason });
			else {
				next.push(name);
				if (drop === null) assumed.push({ name, reason: rule.reason });
			}
		}
		tools = next;
	}

	// codemode 是唯一会「反向授予」的策略：on 时即使卡没选也要装上。
	if (facts.codemode === 'off') {
		if (tools.includes('codemode')) {
			tools = tools.filter((name) => name !== 'codemode');
			omitted.push({ name: 'codemode', reason: 'codemode-off' });
		}
	} else if (facts.codemode === 'on' && !tools.includes('codemode') && byName.has('codemode')) {
		tools = [...tools, 'codemode'];
	}

	const requiresCodemode = tools.some((name) => {
		const meta = byName.get(name);
		return meta?.requiresCodemode === true || meta?.exposure === 'codemode';
	});

	return { tools, omitted, assumed, selected: selection.tools, excludeTools: selection.excludeTools, requiresCodemode };
}

/** Session 的热刷新入口：selection 与 facts 分开算，facts 每次实时求值。 */
export function refreshCapabilities(
	input: ResolveInput,
	facts: CapabilityFacts,
	registry: ToolSpec[],
): CapabilityResult {
	return resolveCapabilities(input, facts, registry);
}
