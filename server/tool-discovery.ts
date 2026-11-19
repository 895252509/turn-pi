/**
 * 工具注册表的发现段：会话之外能知道哪些扩展工具存在。
 *
 * 静态段在 `tools.ts`；这里负责第三方扩展 / SDK 工具 / MCP 命名空间的枚举与持久缓存。
 * 从 agents.ts 拆出来是为了让 chat 能静态 import（不再 `await import('./agents.ts')`），
 * 同时把「预览」与「注册表」两件事分开。
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAgentSession, SessionManager } from '@earendil-works/pi-coding-agent';
import { AGENT_DIR, TOOLS_CACHE_FILE } from './paths.ts';
import { MODEL_ID, PROVIDER } from './agent-defaults.ts';
import type { AgentToolInfo } from './agent-types.ts';
import { MCP_ENABLED, readMcpFile } from './mcp.ts';
import { createSessionLoader } from './session-config.ts';
import { createCustomTools } from './custom-tools.ts';
import { getRuntime } from './model-runtime.ts';
import {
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
			const namespace = `mcp__${server.name}`;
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

/** 同步读：磁盘缓存 / 内存缓存 / 静态段。给 `Chat.init` 用。 */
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
 * 建一个**不带 allowlist** 的 dry-run 会话问 SDK 要工具清单。
 *
 * 不带 allowlist 是关键：带 allowlist 时 `_isAllowedTool` 会把第三方扩展注册的工具
 * 直接滤掉，页面就永远看不到“可配但未启用”的工具。
 */
export async function discoverToolSpecs(force = false): Promise<ToolSpec[]> {
	ensureSpecCacheFromDisk();
	if (!force && specCache && Date.now() - specCache.at < 60_000) return specCache.specs;
	try {
		const runtime = await getRuntime();
		const model = runtime.getModel(PROVIDER, MODEL_ID);
		if (!model) throw new Error('模型不可用');
		const loader = createSessionLoader({
			cwd: process.cwd(),
			agentDir: AGENT_DIR,
			skillEntries: [],
			skillPaths: [],
			codemode: 'auto',
		});
		await loader.reload();
		const created = await createAgentSession({
			cwd: process.cwd(),
			agentDir: AGENT_DIR,
			modelRuntime: runtime,
			model,
			// 故意不传 tools：要枚举“全部注册过的工具”，不是“这个 agent 装了哪些”。
			customTools: createCustomTools({
				chatId: 'tool-registry',
				sessionId: 'tool-registry',
				cwd: process.cwd(),
				emit() {},
				turn: () => 1,
			}),
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(),
		});
		const all: any[] = created.session.getAllTools?.() ?? [];
		created.session.dispose?.();
		const discovered: DiscoveredTool[] = all.map((tool) => {
			const source = String(tool?.sourceInfo?.source ?? '');
			const kind = source === 'builtin' ? 'builtin' : source === 'sdk' ? 'sdk' : 'extension';
			return {
				name: String(tool.name),
				label: tool.label ? String(tool.label) : undefined,
				description: tool.description ? String(tool.description) : undefined,
				parameters: tool.parameters,
				kind,
				source: tool?.sourceInfo?.path ? String(tool.sourceInfo.path) : undefined,
				exposure: tool?.exposure ? String(tool.exposure) : undefined,
				namespace: tool?.namespace
					? {
							name: String(tool.namespace.name),
							description: tool.namespace.description ? String(tool.namespace.description) : undefined,
						}
					: undefined,
			};
		});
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
