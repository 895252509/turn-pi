/**
 * 工具注册表的发现段：会话之外能知道哪些扩展工具存在。
 *
 * 静态段在 `tools.ts`；这里负责第三方扩展 / SDK 工具 / MCP 命名空间的枚举与持久缓存。
 * 从 agents.ts 拆出来是为了让 chat 能静态 import（不再 `await import('./agents.ts')`），
 * 同时把「预览」与「注册表」两件事分开。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { AGENT_DIR, TOOLS_CACHE_FILE } from './paths.ts';
import type { AgentToolInfo } from './agent/types.ts';
import { MCP_ENABLED, readMcpFile } from './mcp.ts';
import { createSessionLoader } from './session-config.ts';
import { createCustomTools } from './custom-tools.ts';
import {
	mcpNamespace,
	mergeDiscoveredTools,
	staticToolSpecs,
	type DiscoveredTool,
	type ToolSpec,
} from './tools.ts';

/**
 * MCP 服务器在 Catalog 里是一条命名空间记录（`mcp__<server>__*`），不是几十个动态工具名。
 * 连接后才知道具体工具；这里只表达"可配 / 默认 exposure / 是否 deferred"。
 */
function mcpServerSpecs(): ToolSpec[] {
	if (!MCP_ENABLED) return [];
	const state = readMcpFile();
	return state.servers
		.filter((server) => (server.config as any)?.enabled !== false)
		.map((server) => {
			const config = server.config as any;
			const exposure = String(config?.exposure ?? 'codemode');
			// 单工具覆盖也是事实：服务器整体 direct、某个工具覆盖成 codemode 时，
			// 仍然需要 codemode 才能调到它（否则 UI 会允许 off，工具静默不可达）。
			const toolExposures =
				config?.toolExposure && typeof config.toolExposure === 'object'
					? Object.values(config.toolExposure).map((value) => String(value))
					: [];
			const requiresCodemode = exposure === 'codemode' || toolExposures.includes('codemode');
			// 命名空间清洗与 SDK 一致（只保留 [A-Za-z0-9_]），勾选/排除/注册表三处共用。
			const namespace = mcpNamespace(server.name);
			return {
				name: `${namespace}__*`,
				label: `MCP · ${server.name}`,
				description: config?.description ? String(config.description) : `MCP 服务器 ${server.name}（连接后按命名空间注入）`,
				kind: 'mcp' as const,
				tags: [],
				tagsKnown: false,
				exposure,
				requiresCodemode,
				source: `mcp:${server.name}`,
				namespace: { name: namespace, description: config?.description ? String(config.description) : undefined },
				status: 'available' as const,
			};
		})
		.filter((spec) => spec.exposure !== 'hidden')
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** 工具注册表的发现段缓存：建会话只读缓存，Agent 页打开时才刷新。 */
type SpecCache = { at: number; specs: ToolSpec[]; source: 'discovered' | 'fallback' };
let specCache: SpecCache | undefined;
let cacheLoaded = false;

/** 启动时先从磁盘缓存恢复：不为了看一眼工具而建 dry-run 会话，也不依赖页面打开。 */
function ensureSpecCacheFromDisk(): void {
	if (cacheLoaded) return;
	cacheLoaded = true;
	try {
		const raw = JSON.parse(readFileSync(TOOLS_CACHE_FILE, 'utf8'));
		if (raw?.version !== 1 || !Array.isArray(raw.tools)) return;
		// 换了 agentDir（扩展目录）就不认旧缓存：里面的扩展工具可能已经不存在。
		if (raw.agentDir && raw.agentDir !== AGENT_DIR) return;
		specCache = {
			at: Number(raw.at) || Date.now(),
			specs: raw.tools as ToolSpec[],
			source: raw.source === 'fallback' ? 'fallback' : 'discovered',
		};
	} catch {
		/* 没有缓存或坏了：退回静态段 */
	}
}

function persistSpecCache(cache: SpecCache): void {
	try {
		mkdirSync(dirname(TOOLS_CACHE_FILE), { recursive: true });
		const tmp = `${TOOLS_CACHE_FILE}.tmp-${process.pid}`;
		writeFileSync(
			tmp,
			JSON.stringify({ version: 1, at: cache.at, agentDir: AGENT_DIR, source: cache.source, tools: cache.specs }),
			'utf8',
		);
		renameSync(tmp, TOOLS_CACHE_FILE);
	} catch (error) {
		process.stderr.write(
			`[agents] 工具发现缓存写入失败：${error instanceof Error ? error.message : String(error)}\n`,
		);
	}
}

/** MCP 命名空间来自 mcp.json，读盘很便宜：每次现算，避免缓存过期导致"配了却没有"。 */
function withFreshMcp(specs: ToolSpec[]): ToolSpec[] {
	return [...specs.filter((tool) => tool.kind !== 'mcp'), ...mcpServerSpecs()];
}

/** 同步读：磁盘缓存 / 内存缓存 / 静态段。给 `Session.init` 用。 */
export function cachedToolSpecs(): ToolSpec[] {
	ensureSpecCacheFromDisk();
	return withFreshMcp(specCache?.specs ?? staticToolSpecs());
}

/** 发现段是否真的加载过。false = 只有静态段（或上次发现失败），扩展工具此时不可见。 */
export function toolSpecsSource(): 'discovered' | 'static' {
	ensureSpecCacheFromDisk();
	return specCache?.source === 'discovered' ? 'discovered' : 'static';
}

/**
 * 枚举扩展注册的工具。
 *
 * 以前这条路径要建一个**不带 allowlist** 的 dry-run 会话（`createAgentSession`），
 * 因为带 allowlist 时 SDK 会把第三方扩展的工具滤掉。但枚举本身不需要会话：
 * `loader.getExtensions()` 返回的就是会话装载时用的同一份 `LoadExtensionsResult`，
 * `RegisteredTool.definition` 里有 name/label/description/parameters/exposure/namespace。
 *
 * 两个已知边界（写在这里，免得以后当成 bug 查）：
 *   - SDK 的 base tools 不在扩展里，静态段（`staticToolSpecs`）负责；
 *   - 在 `tool_call` 里晚注册的工具，加载期枚举不到（会话发现同样看不到）。
 * `scripts/check-tool-registry.mjs` 用一次真会话对比两边，盯住漂移。
 */
export async function discoverToolSpecs(force = false): Promise<ToolSpec[]> {
	ensureSpecCacheFromDisk();
	if (!force && specCache && Date.now() - specCache.at < 60_000) return specCache.specs;
	try {
		const loader = createSessionLoader({
			cwd: process.cwd(),
			agentDir: AGENT_DIR,
			skillEntries: [],
			skillPaths: [],
			codemode: 'auto',
		});
		await loader.reload();
		const discovered: DiscoveredTool[] = [];
		for (const extension of loader.getExtensions?.()?.extensions ?? []) {
			for (const registered of extension.tools?.values?.() ?? []) {
				const definition = registered.definition;
				if (!definition?.name) continue;
				discovered.push({
					name: definition.name,
					label: definition.label,
					description: definition.description,
					parameters: definition.parameters,
					kind: 'extension',
					source: registered.sourceInfo?.path,
					exposure: definition.exposure,
					namespace: definition.namespace,
				});
			}
		}
		// 我们自己的 SDK 自定义工具：定义本身就是 schema，不需要会话。
		for (const tool of createCustomTools({
			chatId: 'tool-registry',
			sessionId: 'tool-registry',
			cwd: process.cwd(),
			emit() {},
			turn: () => 1,
		})) {
			discovered.push({
				name: tool.name,
				label: tool.label,
				description: tool.description,
				parameters: tool.parameters,
				kind: 'sdk',
			});
		}
		const specs = [...mergeDiscoveredTools(discovered), ...mcpServerSpecs()];
		specCache = { at: Date.now(), specs, source: 'discovered' };
		persistSpecCache(specCache);
		return specs;
	} catch (error) {
		process.stderr.write(
			`[agents] 工具注册表读取失败，退回静态段：${error instanceof Error ? error.message : String(error)}\n`,
		);
		specCache = { at: Date.now(), specs: [...staticToolSpecs(), ...mcpServerSpecs()], source: 'fallback' };
		persistSpecCache(specCache);
		return specCache.specs;
	}
}

/** 兼容旧调用点：Agent 页 / 保存校验要的是 name/label/description。 */
export async function toolRegistry(force = false): Promise<AgentToolInfo[]> {
	const specs = await discoverToolSpecs(force);
	return specs.map((tool) => ({
		name: tool.name,
		label: tool.label,
		description: tool.description,
		...(tool.pinned ? { pinned: true } : {}),
		kind: tool.kind,
		...(tool.exposure ? { exposure: tool.exposure } : {}),
		...(tool.requiresCodemode ? { requiresCodemode: true } : {}),
		tags: tool.tags,
		...(tool.tagsKnown === false ? { tagsKnown: false } : {}),
		status: tool.status,
		...(tool.source ? { source: tool.source } : {}),
		...(tool.namespace ? { namespace: tool.namespace } : {}),
	}));
}
