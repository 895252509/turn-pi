/**
 * 装配：把「一张卡 + 一组事实」变成「一个 pi 会话」的唯一路径。
 *
 * 以前这条路在 `Session.init` 和 `agents.ts:previewAgent` 各写一遍，输入有 8 处不同
 * （knownTools、readonly、cardKind、memoryAgentId、段表、MCP、customTools host、审计），
 * 结果就是预览页显示的「生效工具集」不等于真会话。
 *
 * 分两段，因为调用方的时序不同：
 *   resolveAssembly       纯函数：spec / 段表 / selection / capability / specHash
 *   createAssemblySession 副作用：loader.reload + createAgentSession
 *
 * codemode 的 off → auto 联动发生在两段之间（新会话不允许 off 后不可达），
 * 所以 `resolve` 可以被调用两次，`create` 只有一次。
 */
import { createAgentSession } from '@earendil-works/pi-coding-agent';
import {
	createSpecSectionsApplier,
	resolveAgentSpec,
	specFingerprint,
	specLoaderOptions,
	specSections,
} from './agent/spec.ts';
import type { AgentCardSpec } from './agent/types.ts';
import { createSessionLoader, type CodemodeMode } from './session-config.ts';
import { createCustomTools, type CustomToolHost } from './custom-tools.ts';
import { resolveCapabilities, type CapabilityFacts, type CapabilityResult } from './capabilities.ts';
import type { ToolSpec } from './tool-types.ts';

export interface AssemblyInput {
	card?: AgentCardSpec;
	agentId: string;
	domain?: string;
	cwd: string;
	agentDir: string;
	modelRuntime: any;
	model: any;
	registry: ToolSpec[];
	/** 卡声明的工具（已含固定出口）；空 = 注册表默认集。 */
	desiredTools: string[];
	excludeTools?: string[];
	/** 段表的会话事实部分（worktree 段由调用方拼）；不传则只用 CARD 段。 */
	sectionTable?: Record<string, string>;
	skillEntries: { name: string; trust?: string; treeHash?: string; inPrompt?: boolean }[];
	skillPaths: string[];
	extraFactories?: any[];
	codemode: CodemodeMode;
	facts: CapabilityFacts;
	/** 会话层 MCP 开关（只读工作区不接 MCP）：与 facts.mcpEnabled 是两件事。 */
	mcpEnabled: boolean;
	/** 注入工具的会话事实；dry-run 用 stub。 */
	customToolsHost: CustomToolHost;
	sessionManager: any;
}

export interface ResolvedAssembly {
	input: AssemblyInput;
	spec: ReturnType<typeof resolveAgentSpec>;
	sectionTable: Record<string, string>;
	capability: CapabilityResult;
	specHash: string;
}

export interface AssemblyResult extends ResolvedAssembly {
	session: any;
}

/** 第一段：纯数据，不建会话、不读盘。 */
export function resolveAssembly(input: AssemblyInput): ResolvedAssembly {
	const spec = resolveAgentSpec(input.card ?? { id: input.agentId });
	const sectionTable = input.sectionTable ?? specSections(spec);
	const capability = resolveCapabilities(
		{ tools: input.desiredTools, mcp: input.card?.mcp, excludeTools: input.excludeTools, registry: input.registry },
		input.facts,
		input.registry,
	);
	const skillHashes = input.skillEntries.map((entry) => ({ id: entry.name, sha256: entry.treeHash ?? '' }));
	const specHash = specFingerprint(spec, skillHashes);
	return { input, spec, sectionTable, capability, specHash };
}

/** 第二段：loader + 自定义工具 + 真会话。live / dry-run 只差 sessionManager 与 host。 */
export async function createAssemblySession(resolved: ResolvedAssembly): Promise<AssemblyResult> {
	const { input, spec, sectionTable, capability } = resolved;
	// 段表在建会话时渲染一次，之后由 applier 原样写回（见 docs/known-issues.md「Agent 装配 / 模板 / 预览 / UI 协议」）。
	const extraFactories = [...(input.extraFactories ?? []), createSpecSectionsApplier(sectionTable)];
	const loader = createSessionLoader(
		specLoaderOptions(
			spec,
			{
				cwd: input.cwd,
				agentDir: input.agentDir,
				knownTools: input.registry.map((tool) => tool.name),
				skillEntries: input.skillEntries as any,
				skillPaths: input.skillPaths,
				extraFactories,
			},
			{ codemode: input.codemode, mcp: { enabled: input.mcpEnabled } },
		),
	);
	await loader.reload();

	const customTools = createCustomTools(input.customToolsHost);
	const created = await createAgentSession({
		cwd: input.cwd,
		agentDir: input.agentDir,
		modelRuntime: input.modelRuntime,
		model: input.model,
		// allowlist 会同时过滤 customTools，所以自定义工具要单独列。
		tools: capability.tools,
		// 卡里的排除 + 未选中 MCP 的命名空间 glob：SDK 只有在 excludeTools 里看到它们时，
		// 才会把 MCP 工具从 codemode / tool_search 的可达集合里拿掉。
		...(capability.excludeTools.length ? { excludeTools: capability.excludeTools } : {}),
		customTools,
		resourceLoader: loader,
		sessionManager: input.sessionManager,
	});
	const session = created.session;
	// dry-run 与 live 都按同一份 capability 生效：预览看到的 = 真会话拿到的。
	try {
		session.setActiveToolsByName?.(capability.tools);
	} catch {
		/* 老 SDK 没有这个方法时以创建期 allowlist 为准 */
	}
	return { ...resolved, session };
}
