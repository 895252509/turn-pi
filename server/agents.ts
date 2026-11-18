/**
 * AgentTemplate（CARD.md）的读写层：发现 / 校验 / 保存 / fork / 合并 / 预览。
 *
 * 唯一真相是磁盘上的 CARD.md —— 可 `git diff`、可 review、可以手工改。
 * 这里**不建第二份状态**：没有 state.json、没有内存里的"当前值"缓存，
 * 每次读文件。之所以强调这点，是因为本仓库已经出现过两次
 * "配置在一处、生效在另一处"的分叉（`PI_TOOLS` vs 设置勾选；mainAgent 的 CARD）。
 *
 * 目录约定（docs/agent-hub.md §3）：
 *   <runtime>/mainAgent/CARD.md       主脑：单例、永不 fork
 *   <runtime>/agents/<id>/CARD.md     执行岗位；base 是只读原型
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createAgentSession, parseFrontmatter, SessionManager } from '@earendil-works/pi-coding-agent';
import { AGENT_DIR, getRuntime, TOOLS } from './chat.ts';
import { createSessionLoader } from './session-config.ts';
import { availableSkills } from './skill-blocks.ts';
import { createCustomTools } from './custom-tools.ts';
import { DEFAULT_CUSTOM_TOOLS } from './agent-spec.ts';
import { SECTIONS, SECTION_NAME_RE, createSpecSectionsApplier, resolveAgentSpec, specLoaderOptions, specSections } from './agent-spec.ts';
import { loadSkillComposition } from './skills.ts';
import {
	deleteSharedSection,
	isSharedSectionName,
	saveSharedSection,
	type SharedSection,
} from './shared-sections.ts';
import { MCP_ENABLED, readMcpFile } from './mcp.ts';
import { applyToolFacts, mergeDiscoveredTools, resolveToolSelection, staticToolSpecs, type DiscoveredTool, type ToolSpec } from './tools.ts';
import { taskPrompt } from './hub.ts';

export { availableSkills };

const RUNTIME_DIR = resolve(process.env.PI_RUNTIME_DIR ?? join(import.meta.dirname ?? '.', '..', 'runtime'));
export const AGENTS_DIR = resolve(process.env.PI_AGENTS_DIR ?? join(RUNTIME_DIR, 'agents'));
/** 工具发现段的持久缓存：重启后不用等页面打开才能看见扩展工具（S5）。 */
const TOOLS_CACHE_FILE = resolve(process.env.PI_TOOLS_CACHE_FILE ?? join(RUNTIME_DIR, 'tools-cache.json'));
const MAIN_DIR = resolve(process.env.PI_MAIN_AGENT_DIR ?? join(RUNTIME_DIR, 'mainAgent'));
const PROVIDER = process.env.PI_PROVIDER ?? 'opencode-go';
const MODEL_ID = process.env.PI_MODEL ?? 'deepseek-v4.1-flash';

/** 产品固定出口：CARD 关不掉，建会话时总会被加回 allowlist。 */
export const PINNED_TOOLS = ['cred_list', 'cred_use'];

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
	maxActive: number;
	status: string;
	/** CARD 正文 = 岗位说明 = 追加到系统提示词的片段 */
	prompt: string;
	path: string;
	writable: boolean;
	warnings: string[];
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
	/** 真实生效的系统提示词（SDK 基线 + CARD 正文 + codemode 强制段） */
	system: string;
	toolsText: string;
	/** 实际生效的工具（含固定出口），与 `activeTools` 同源 */
	tools: { name: string; tokens: number }[];
	/**
	 * 会被写进 `systemPromptOptions.sections` 的段（CARD 声明的）。
	 *
	 * 为什么不拼进 `system`：pi 没有公开的 renderer，dry-run 会话也拿不到 `BuildSystemPromptOptions`，
	 * 段只能在 `before_agent_start` 时写回（见 docs/agent-spec.md §5.4）。页面单独展示它们，
	 * 而不是在 `system` 里重建一份合并结果（拼两遍必然分叉）。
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

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function asString(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

function asStringList(value: unknown): string[] {
	const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
	return raw.map((item) => String(item).trim()).filter(Boolean);
}

/** 段正文表：只收合法段名和非空文本；坏键跳过，不让一条脏数据把整张卡读废。 */
function asTextMap(value: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
	for (const [name, text] of Object.entries(value as Record<string, unknown>)) {
		if (!SECTION_NAME_RE.test(name) || name === 'preamble') continue;
		const body = String(text ?? '').replace(/\r\n/g, '\n').trim();
		if (body) out[name] = body;
	}
	return out;
}

function asNumber(value: unknown, fallback: number): number {
	const n = Number(value);
	return Number.isFinite(n) ? n : fallback;
}

function asBool(value: unknown, fallback = false): boolean {
	if (typeof value === 'boolean') return value;
	if (value === 'true') return true;
	if (value === 'false') return false;
	return fallback;
}

function normalizeKind(value: unknown, parent: string | null): AgentKind {
	const kind = asString(value);
	if (kind === 'base' || kind === 'domain' || kind === 'variant' || kind === 'orchestrator' || kind === 'environment') return kind;
	return parent ? 'domain' : 'domain';
}

function cardPath(id: string): string {
	return id === 'main' ? join(MAIN_DIR, 'CARD.md') : join(AGENTS_DIR, id, 'CARD.md');
}

/** 单行标量：CARD 的字段都是短字符串，不做完整 YAML 序列化。 */
function yamlScalar(value: string): string {
	if (!value) return '""';
	if (/^[\w./:-]+$/.test(value) && !/^(true|false|null|\d)/.test(value)) return value;
	return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function yamlList(values: string[]): string {
	return `[${values.map(yamlScalar).join(', ')}]`;
}

/**
 * 自定义段正文用 YAML 块标量写：键是合法段名，值逐行缩进。
 *
 * `|-4` 是显式缩进指示器：不做的话，正文第一行以空格开头时 YAML 会把
 * 更大的缩进当成块基准，后面的普通行反而把块截断。4 = 相对 2 格键的 6 格内容缩进。
 * 不用 JSON 单行：正文是给人看、能在 git 里 diff 的文本。
 */
function yamlSectionTexts(map: Record<string, string>): string[] {
	const lines = ['sectionTexts:'];
	for (const [name, text] of Object.entries(map).sort(([a], [b]) => a.localeCompare(b))) {
		lines.push(`  ${name}: |-4`);
		for (const line of text.split('\n')) lines.push(line ? `      ${line}` : '');
	}
	return lines;
}

function serializeCard(card: AgentCard): string {
	const lines = [
		'---',
		`id: ${yamlScalar(card.id)}`,
		`kind: ${card.kind}`,
		`domain: ${yamlScalar(card.domain)}`,
		`appliesTo: ${yamlList(card.appliesTo)}`,
		`tools: ${yamlList(card.tools)}`,
		`mcp: ${yamlList(card.mcp ?? [])}`,
		`skills: ${yamlList(card.skills)}`,
		// 空数组不写进 CARD：绝大多数卡不选段，写一行 `sections: []` 只是噪音。
		...(card.sections?.length ? [`sections: ${yamlList(card.sections)}`] : []),
		...(Object.keys(card.sectionTexts ?? {}).length ? yamlSectionTexts(card.sectionTexts ?? {}) : []),
		`model: ${yamlScalar(card.model)}`,
		`thinking: ${yamlScalar(card.thinking)}`,
		`description: ${yamlScalar(card.description)}`,
		`parent: ${card.parent ? yamlScalar(card.parent) : 'null'}`,
		`forkedAt: ${card.forkedAt ?? 'null'}`,
		`forkOffset: ${card.forkOffset}`,
		`expiresAt: ${card.expiresAt ? yamlScalar(card.expiresAt) : 'null'}`,
		`external: ${card.external}`,
		`maxActive: ${card.maxActive}`,
		`status: ${yamlScalar(card.status)}`,
		'---',
		'',
	];
	return `${lines.join('\n')}\n${card.prompt.trim()}\n`;
}

function parseCard(id: string, text: string, path: string): AgentCard {
	const { frontmatter, body } = parseFrontmatter(text);
	const parent = asString(frontmatter.parent) || null;
	const warnings: string[] = [];
	const kind = normalizeKind(frontmatter.kind, parent);
	if (kind === 'base') warnings.push('base 是只读原型：只能被 fork，不能直接激活');
	return {
		id: asString(frontmatter.id) || id,
		description: asString(frontmatter.description),
		kind,
		domain: asString(frontmatter.domain) || 'general',
		appliesTo: asStringList(frontmatter.appliesTo),
		tools: asStringList(frontmatter.tools),
		mcp: asStringList(frontmatter.mcp),
		skills: asStringList(frontmatter.skills),
		sections: asStringList(frontmatter.sections),
		sectionTexts: asTextMap(frontmatter.sectionTexts),
		model: asString(frontmatter.model),
		thinking: asString(frontmatter.thinking),
		parent,
		forkedAt: asString(frontmatter.forkedAt) || null,
		forkOffset: asNumber(frontmatter.forkOffset, 0),
		expiresAt: asString(frontmatter.expiresAt) || null,
		external: asBool(frontmatter.external),
		maxActive: asNumber(frontmatter.maxActive, kind === 'orchestrator' ? 3 : 1),
		status: asString(frontmatter.status) || 'active',
		prompt: body.trim(),
		path,
		writable: kind !== 'base',
		warnings,
	};
}

/** 读一个目录下的 CARD.md；目录不存在就当空。 */
async function readCards(dir: string): Promise<AgentCard[]> {
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch {
		return [];
	}
	const cards: AgentCard[] = [];
	for (const name of entries) {
		if (name.startsWith('.')) continue;
		const path = join(dir, name, 'CARD.md');
		try {
			const info = await stat(path);
			if (!info.isFile()) continue;
			cards.push(parseCard(name, await readFile(path, 'utf8'), path));
		} catch {
			// 没有 CARD.md 的目录不是模板，跳过
		}
	}
	return cards;
}

export async function listAgents(): Promise<AgentCard[]> {
	const main = await (async () => {
		try {
			return [parseCard('main', await readFile(join(MAIN_DIR, 'CARD.md'), 'utf8'), join(MAIN_DIR, 'CARD.md'))];
		} catch {
			return [];
		}
	})();
	// 环境卡可能是磁盘上的，也可能是合成的；readCards 里若已有一份就跳过，避免重复。
	const agents = (await readCards(AGENTS_DIR)).filter((card) => card.id !== ENV_AGENT_ID);
	const environment = await environmentCard();
	// 环境排最前（默认会话用它），base 其次，主脑再次，其余按 id。
	const rank = (card: AgentCard) =>
		card.kind === 'environment' ? 0 : card.kind === 'base' ? 1 : card.id === 'main' ? 2 : 3;
	return [environment, ...agents, ...main].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
}

/**
 * 环境工具集：磁盘上有就按磁盘装，没有就由当前代码默认值合成一张。
 *
 * 合成卡保证"还没配过"与改造前逐字节等价；第一次在 Agent 页保存才落盘。
 * 它不可 fork / 不可合并 / 不作为普通模板出现在选择器里。
 */
export async function environmentCard(): Promise<AgentCard> {
	const disk = await (async () => {
		try {
			return parseCard(ENV_AGENT_ID, await readFile(cardPath(ENV_AGENT_ID), 'utf8'), cardPath(ENV_AGENT_ID));
		} catch {
			return undefined;
		}
	})();
	if (disk) return { ...disk, kind: 'environment', parent: null, writable: true };
	const tools = [...new Set([...TOOLS, ...PINNED_TOOLS, ...DEFAULT_CUSTOM_TOOLS])];
	return {
		id: ENV_AGENT_ID,
		description: '默认环境：没选模板的会话都按这份卡装载',
		kind: 'environment',
		domain: 'general',
		appliesTo: [],
		tools,
		mcp: [],
		skills: [],
		// 空 = 继承环境默认（PI_MODEL / SDK 默认思考），保存时也不补默认值。
		model: '',
		thinking: '',
		parent: null,
		forkedAt: null,
		forkOffset: 0,
		expiresAt: null,
		external: false,
		maxActive: 0,
		status: 'active',
		prompt: '',
		path: cardPath(ENV_AGENT_ID),
		writable: true,
		warnings: [],
	};
}

export async function cardById(id: string): Promise<AgentCard | undefined> {
	if (!ID_RE.test(id)) return undefined;
	if (id === ENV_AGENT_ID) return environmentCard();
	const path = cardPath(id);
	try {
		return parseCard(id, await readFile(path, 'utf8'), path);
	} catch {
		return undefined;
	}
}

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


/** 校验并补全要写盘的值；返回 warnings（不阻断保存，只提示）。 */
async function normalizeForWrite(input: Partial<AgentCard> & { id: string }): Promise<AgentCard> {
	const id = asString(input.id);
	if (!ID_RE.test(id)) throw Object.assign(new Error(`模板 id 不合法：${id || '(空)'}（字母数字开头，最多 64 位）`), { status: 400 });
	const existing = await cardById(id);
	// main 是保留 id：可以编辑已存在的主脑卡，但不能拿它新建岗位。
	if (id === 'main' && !existing) {
		throw Object.assign(new Error('main 是保留字：主脑只能编辑，不能作为新岗位创建'), { status: 400 });
	}
	const kind = id === ENV_AGENT_ID
		? 'environment'
		: normalizeKind(input.kind ?? existing?.kind, asString(input.parent) || null);
	if (kind === 'base' && existing) throw Object.assign(new Error('base 是只读原型，不允许保存修改'), { status: 400 });
	if (kind === 'environment' && id !== ENV_AGENT_ID) {
		throw Object.assign(new Error('environment 是保留 id：环境工具集只能编辑，不能作为新岗位创建'), { status: 400 });
	}
	const tools = [...new Set(asStringList(input.tools))];
	const mcp = [...new Set(asStringList(input.mcp))];
	const warnings: string[] = [];
	const registry = await toolRegistry();
	const known = new Set(registry.map((tool) => tool.name));
	for (const name of tools) {
		if (!known.has(name) && !PINNED_TOOLS.includes(name)) warnings.push(`工具 ${name} 不在 SDK 注册表里，会话里不会出现`);
	}
	if (mcp.length) {
		const configured = new Set(readMcpFile().servers.map((server) => server.name));
		for (const name of mcp) {
			if (!configured.has(name)) warnings.push(`MCP 服务器 ${name} 不在 mcp.json 里`);
		}
	}
	// 环境卡的空 model / thinking = 继承环境默认，不能补成具体值（否则换台机器就漂）。
	const isEnvironment = kind === 'environment';
	const model = asString(input.model) || (isEnvironment ? '' : `${PROVIDER}/${MODEL_ID}`);
	if (model) {
		const [provider, ...rest] = model.split('/');
		const runtime = await getRuntime();
		if (!runtime.getModel(provider, rest.join('/'))) warnings.push(`模型 ${model} 当前不可用`);
	}
	return {
		id,
		description: String(input.description ?? existing?.description ?? '').replace(/\s+/g, ' ').trim(),
		kind,
		domain: asString(input.domain) || existing?.domain || 'general',
		appliesTo: asStringList(input.appliesTo),
		tools,
		mcp,
		skills: [...new Set(asStringList(input.skills))],
		sections: [...new Set(asStringList(input.sections))],
		sectionTexts: asTextMap(input.sectionTexts ?? existing?.sectionTexts),
		model,
		thinking: asString(input.thinking) || (isEnvironment ? '' : 'high'),
		parent: isEnvironment ? null : asString(input.parent) || null,
		forkedAt: asString(input.forkedAt) || null,
		forkOffset: asNumber(input.forkOffset, 0),
		expiresAt: asString(input.expiresAt) || null,
		external: asBool(input.external),
		maxActive: isEnvironment ? 0 : asNumber(input.maxActive, kind === 'orchestrator' ? 3 : 1),
		status: asString(input.status) || 'active',
		prompt: String(input.prompt ?? existing?.prompt ?? '').trim(),
		path: cardPath(id),
		writable: true,
		warnings,
	};
}

/**
 * 把一个卡自定义段升级成共享段。
 *
 * 顺序很重要：先写共享段，再改 CARD。反过来的话，共享段写失败会留下一张引用未注册段的卡。
 * 任何一步失败都回滚共享段；CARD 没写成时它还不该存在。
 *
 * `text` 用前端当前草稿：用户可能刚改过正文还没保存 CARD，升级的应该就是他看到的那份。
 */
export async function promoteSectionToShared(
	id: string,
	name: string,
	text: string,
): Promise<{ card: AgentCard; shared: SharedSection }> {
	const card = await cardById(id);
	if (!card) throw Object.assign(new Error(`模板不存在：${id}`), { status: 404 });
	if (!card.writable) throw Object.assign(new Error(`${id} 是只读模板，不能改共享段引用`), { status: 400 });
	const sectionName = String(name ?? '').trim();
	if (isSharedSectionName(sectionName)) {
		throw Object.assign(new Error(`共享段 ${sectionName} 已存在：直接勾选它，或者改名`), { status: 409 });
	}
	const shared = await saveSharedSection(sectionName, text);
	try {
		const sectionTexts = { ...(card.sectionTexts ?? {}) };
		delete sectionTexts[sectionName];
		const sections = (card.sections ?? []).includes(sectionName)
			? (card.sections ?? [])
			: [...(card.sections ?? []), sectionName];
		const next = await saveAgent({ ...card, sectionTexts, sections });
		return { card: next, shared };
	} catch (error) {
		await deleteSharedSection(sectionName).catch(() => undefined);
		throw error;
	}
}

/** 原子写：先写同目录 .tmp 再 rename，避免读到半个 CARD。 */
export async function saveAgent(input: Partial<AgentCard> & { id: string }): Promise<AgentCard> {
	const card = await normalizeForWrite(input);
	await mkdir(card.path.replace(/\/CARD\.md$/, ''), { recursive: true });
	const tmp = `${card.path}.tmp-${process.pid}`;
	await writeFile(tmp, serializeCard(card), 'utf8');
	await rename(tmp, card.path);
	return card;
}

function slug(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 40);
}

/**
 * fork 一个新岗位。
 *
 * - `base` → `domain`：新岗位，**永不合并回 base**（base 必须保持为空原型）
 * - `domain` / `variant` → `variant`：临时工，可以合并回父模板
 * - `main` 不可 fork（E_MAIN_NOT_FORKABLE），`orchestrator` 也不 fork
 */
export async function forkAgent(id: string, options: { name?: string; domain?: string } = {}): Promise<AgentCard> {
	const parent = await cardById(id);
	if (!parent) throw Object.assign(new Error(`模板不存在：${id}`), { status: 404 });
	if (parent.kind === 'environment') {
		throw Object.assign(new Error('环境工具集不可 fork：要分化就复制一份普通岗位'), { status: 400 });
	}
	if (parent.kind === 'base') {
		// 允许，但目标 kind 是 domain
	} else if (parent.kind === 'orchestrator') {
		throw Object.assign(new Error('主脑（orchestrator）不 fork：要分化就 fork 出一个 agent-<domain>'), { status: 400 });
	}
	const targetKind: AgentKind = parent.kind === 'base' ? 'domain' : 'variant';
	const baseName = slug(options.name || options.domain || parent.domain || parent.id) || 'agent';
	const prefix = baseName.startsWith('agent-') ? '' : 'agent-';
	let candidate = `${prefix}${baseName}`;
	let serial = 2;
	while (await extraIdExists(candidate)) candidate = `${prefix}${baseName}-${serial++}`;

	const card: AgentCard = {
		...parent,
		id: candidate,
		kind: targetKind,
		domain: options.domain ? slug(options.domain) : parent.domain,
		parent: parent.kind === 'base' ? 'base' : parent.id,
		forkedAt: new Date().toISOString(),
		forkOffset: 0,
		// base 的 maxActive=0 是"原型不可激活"，fork 出来的岗位必须能开班。
		maxActive: parent.kind === 'base' ? 1 : parent.maxActive,
		expiresAt: targetKind === 'variant' ? new Date(Date.now() + 24 * 3600 * 1000).toISOString() : null,
		status: 'active',
		path: cardPath(candidate),
		writable: true,
		warnings: [],
	};
	await mkdir(card.path.replace(/\/CARD\.md$/, ''), { recursive: true });
	await writeFile(card.path, serializeCard(card), 'utf8');
	return card;
}

async function extraIdExists(id: string): Promise<boolean> {
	return Boolean(await cardById(id));
}

export interface MergeChange {
	field: 'tools' | 'mcp' | 'skills' | 'sections' | 'sectionTexts' | 'prompt' | 'model' | 'thinking' | 'description' | 'domain';
	label: string;
	from: string;
	to: string;
}

/** 合并预览：只比配置，不比记忆（岗位记忆还没有存储，别假装能合）。 */
export async function mergeDiff(id: string): Promise<{ parent: AgentCard; child: AgentCard; changes: MergeChange[]; blocked?: string }> {
	const child = await cardById(id);
	if (!child) throw Object.assign(new Error(`模板不存在：${id}`), { status: 404 });
	if (child.kind === 'environment') {
		throw Object.assign(new Error('环境工具集不可合并：它没有父模板'), { status: 400 });
	}
	const parent = child.parent ? await cardById(child.parent) : undefined;
	if (!parent) throw Object.assign(new Error('这个模板没有父模板，无法合并'), { status: 400 });
	if (parent.kind === 'base') {
		return {
			parent,
			child,
			changes: [],
			blocked: 'base 是原型，永不作为合并目标（I14）。想合并请从 domain fork 出 variant。',
		};
	}
	if (child.kind !== 'variant') {
		return { parent, child, changes: [], blocked: '只有 variant（临时工）能合并回父模板；domain 是独立岗位。' };
	}
	const changes: MergeChange[] = [];
	const listDiff = (field: 'tools' | 'skills' | 'sections', label: string, a: string[], b: string[]): MergeChange | undefined => {
		const add = b.filter((item) => !a.includes(item));
		const remove = a.filter((item) => !b.includes(item));
		if (!add.length && !remove.length) return undefined;
		return {
			field,
			label,
			from: a.join(', ') || '(空)',
			to: b.join(', ') || '(空)',
		};
	};
	const tools = listDiff('tools', '工具', parent.tools, child.tools);
	if (tools) changes.push(tools);
	const mcp = listDiff('mcp', 'MCP', parent.mcp, child.mcp);
	if (mcp) changes.push(mcp);
	const skills = listDiff('skills', '技能', parent.skills, child.skills);
	if (skills) changes.push(skills);
	const sections = listDiff('sections', '提示词段', parent.sections ?? [], child.sections ?? []);
	if (sections) changes.push(sections);
	const parentTexts = parent.sectionTexts ?? {};
	const childTexts = child.sectionTexts ?? {};
	const stableTexts = (map: Record<string, string>) =>
		JSON.stringify(Object.fromEntries(Object.entries(map).sort(([a], [b]) => a.localeCompare(b))));
	if (stableTexts(parentTexts) !== stableTexts(childTexts)) {
		changes.push({
			field: 'sectionTexts',
			label: '自定义段正文',
			from: Object.keys(parentTexts).join(', ') || '(空)',
			to: Object.keys(childTexts).join(', ') || '(空)',
		});
	}
	if (parent.prompt.trim() !== child.prompt.trim()) {
		changes.push({ field: 'prompt', label: '岗位说明', from: parent.prompt.trim(), to: child.prompt.trim() });
	}
	for (const field of ['model', 'thinking', 'description', 'domain'] as const) {
		if (parent[field] !== child[field]) {
			changes.push({ field, label: field, from: String(parent[field] ?? ''), to: String(child[field] ?? '') });
		}
	}
	return { parent, child, changes };
}

/** 应用选中的字段到父模板；不传 fields = 全并。父模板是 base 时拒绝。 */
export async function mergeApply(id: string, fields?: MergeChange['field'][]): Promise<AgentCard> {
	const { parent, child, changes, blocked } = await mergeDiff(id);
	if (blocked) throw Object.assign(new Error(blocked), { status: 400 });
	const picked = fields?.length ? changes.filter((change) => fields.includes(change.field)) : changes;
	const next = { ...parent };
	for (const change of picked) {
		switch (change.field) {
			case 'tools':
				next.tools = child.tools;
				break;
			case 'mcp':
				next.mcp = child.mcp;
				break;
			case 'skills':
				next.skills = child.skills;
				break;
			case 'sections':
				next.sections = child.sections ?? [];
				break;
			case 'sectionTexts':
				next.sectionTexts = child.sectionTexts ?? {};
				break;
			case 'prompt':
				next.prompt = child.prompt;
				break;
			case 'model':
				next.model = child.model;
				break;
			case 'thinking':
				next.thinking = child.thinking;
				break;
			case 'description':
				next.description = child.description;
				break;
			case 'domain':
				next.domain = child.domain;
				break;
		}
	}
	return saveAgent(next);
}

const previewCache = new Map<string, AgentPreview>();

function estimate(chars: number): number {
	return Math.ceil(chars / 4);
}

/**
 * 预览：建一个 **dry-run 会话**（in-memory session，不调模型）读真实装载结果。
 *
 * 不用"把提示词再拼一遍"的办法：两份拼装一定会分叉，而分叉的正是这个页面要消除的东西。
 */
export async function previewAgent(input: Partial<AgentCard> & { id: string }, facts: PreviewFacts = {}): Promise<AgentPreview> {
	const id = asString(input.id) || 'preview';
	const prompt = String(input.prompt ?? '').trim();
	const tools = [...new Set(asStringList(input.tools))];
	const skills = [...new Set(asStringList(input.skills))];
	const codemode = asString((input as any).codemode) === 'on' ? 'on' : 'auto';
	const asTask = facts.task === true;
	const modelKey = asString(input.model) || `${PROVIDER}/${MODEL_ID}`;
	const runtime = await getRuntime();
	const [provider, ...rest] = modelKey.split('/');
	const model = runtime.getModel(provider, rest.join('/'));
	if (!model) throw Object.assign(new Error(`未知模型：${modelKey}`), { status: 400 });

	// 技能只有一条投递通道：原生（按需）。不注入正文，所以 skills 桶恒 0。
	// 预览与真会话用同一份自定义工具定义（stub host：只读 schema，不执行）。
	const customTools = createCustomTools({
		chatId: 'preview',
		sessionId: 'preview',
		cwd: process.cwd(),
		emit() {},
		turn: () => 1,
	});
	const registryNames = cachedToolSpecs().map((tool) => tool.name);
	const warnings: string[] = [];
	if ((Array.isArray(input.mcp) ? input.mcp : []).length) {
		warnings.push('MCP 工具在连接后按命名空间注入，dry-run 预览未计入它们的 schema 与 token');
	}
	// 段名写错不静默：预览是唯一能看到"选了这个段"的地方。
	const sectionNames = [...new Set(asStringList(input.sections))];
	const sectionTexts = asTextMap(input.sectionTexts);
	for (const name of sectionNames) {
		if (!SECTIONS[name] && !sectionTexts[name]) warnings.push(`提示词段 ${name} 未注册，也不会生效（没有自定义正文）`);
	}

	// 技能库组合：真会话把它作为 native skills 交给 loader，来源是**卡的 skills**。
	// 预览必须用同一份 refs：否则页面写 `skills: []` 的岗位在预览里也会看到别人钉的技能。
	let skillPaths: string[] = [];
	let skillEntries: Awaited<ReturnType<typeof loadSkillComposition>>['entries'] = [];
	let compositionSkills: { id: string; tokens: number }[] = [];
	try {
		const composition = await loadSkillComposition(skills);
		skillPaths = composition.paths;
		skillEntries = composition.entries;
		compositionSkills = composition.entries
			.filter((entry) => entry.inPrompt)
			.map((entry) => ({
				id: entry.name,
				tokens: estimate(entry.name.length + (entry.specFields.description ?? '').length),
			}));
		const resolved = new Set(composition.entries.map((entry) => entry.name));
		for (const ref of skills) {
			if (!resolved.has(ref.split('@')[0])) warnings.push(`技能 ${ref} 不存在或 hash 对不上，不会生效`);
		}
	} catch (error) {
		warnings.push(`技能库加载失败，预览未计入技能库组合：${error instanceof Error ? error.message : String(error)}`);
	}

	// 缓存键必须带上技能组合与跑法：组合/信任/班次任何一样变了，结果都变。
	const key = createHash('sha256')
		.update(
			JSON.stringify({
				prompt,
				tools,
				skills,
				sections: sectionNames,
				sectionTexts,
				// 共享段正文不在卡里：改了全局正文也要换缓存键，否则预览会拿旧文本。
				sectionText: sectionNames.map(
					(name) => `${name}\u0000${(sectionTexts[name] ?? (SECTIONS[name] ? SECTIONS[name]({}) : '')).trim()}`,
				),
				codemode,
				asTask,
				model: modelKey,
				skillPaths,
				skillTrust: skillEntries.map((entry) => `${entry.name}:${entry.trust}`),
			}),
		)
		.digest('hex');
	const cached = previewCache.get(key);
	if (cached) return cached;

	// 两层：卡选定（与事实无关）→ 按事实生效。预览必须走和运行时同一个 resolve/apply，
	// 否则页面上那套工具集就是另一条拼装路径的产物 —— 而分叉正是这个页面要消除的东西。
	const registry = cachedToolSpecs();
	const selection = resolveToolSelection({
		tools,
		mcp: asStringList(input.mcp),
		excludeTools: asStringList((input as any).excludeTools),
		registry,
	});
	const effective = applyToolFacts(
		selection,
		// readonly / mcp 开关在 Agent 页还不知道（工作区还没选），只算能算的那部分。
		{ readonly: false, codemode, mcpEnabled: MCP_ENABLED, taskId: asTask ? 'preview-task' : undefined },
		registry,
	);
	const effectiveTools = effective.tools;
	const omitted = [...selection.omitted, ...effective.omitted];
	// 技能正文靠模型自己 read SKILL.md：没有 read / bash 的卡，清单看得见、正文读不到。
	// 必须等 effectiveTools 解析完再判：放在上面那段 try 里会撞上 TDZ（const 还没初始化），
	// 报错又会被同一个 catch 错归成「技能库加载失败」。
	if (skillEntries.length && !effectiveTools.includes('read') && !effectiveTools.includes('bash')) {
		warnings.push('钉了技能但没有 read / bash：模型能看到技能清单，却读不到 SKILL.md 正文');
	}

	let system = '';
	let toolsText = '';
	let sectionTable: Record<string, string> = {};
	let perTool: { name: string; tokens: number }[] = [];
	let activeTools: string[] = [];
	let contextWindow = Number(model.contextWindow ?? 0);
	let degraded: string | undefined;
	try {
		// 与真会话同一份映射：prompt / 技能 / codemode 都从 spec + 同一份 ctx 走。
		const spec = resolveAgentSpec({ ...input, id });
		// 段表与真会话同一份渲染结果（`specSections`），applier 在 dry-run 里是 no-op：
		// 没有 run 就没有 before_agent_start。挂上是为了"装配路径只有一条"，
		// 页面显示的是 `preview.sections` 而不是拼进 `system`（见 docs/agent-spec.md §5.4）。
		sectionTable = specSections(spec);
		const loader = createSessionLoader(
			specLoaderOptions(
				spec,
				{
					cwd: process.cwd(),
					agentDir: AGENT_DIR,
					knownTools: [],
					skillEntries,
					skillPaths,
					extraFactories: [createSpecSectionsApplier(sectionTable)],
				},
				{ codemode },
			),
		);
		await loader.reload();
		const created = await createAgentSession({
			cwd: process.cwd(),
			agentDir: AGENT_DIR,
			modelRuntime: runtime,
			model,
			// 只读 + 写工具都放进去，再由 active 过滤：预览要能显示"选了但不生效"的工具
			tools: [...new Set([...tools, ...TOOLS, ...registryNames, ...PINNED_TOOLS])],
			customTools,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(),
		});
		const session = created.session;
		try {
			session.setActiveToolsByName(effectiveTools);
			// dry-run 不跑 run，`before_agent_start` 不会触发，段文本不会自己进提示词；
			// 把同一份冻结表写进 base options，再用 pi 的 `systemPrompt` getter 重算一次
			// （它内部调 buildSystemPrompt）—— 这样预览全文 = 真会话跑起来拿到的全文。
			// 只用公开 getter；唯一碰到的是 `_baseSystemPromptOptions` 这个内部字段，
			// SDK 改了形状就退回「段单独列出」的老行为，并明确告警，不装作已合并。
			const baseOptions = (
				session as unknown as { _baseSystemPromptOptions?: { sections?: Record<string, string> } }
			)._baseSystemPromptOptions;
			if (baseOptions?.sections) Object.assign(baseOptions.sections, sectionTable);
			else if (Object.keys(sectionTable).length)
				warnings.push('预览未把提示词段合并进全文（pi 会话内部结构变了），段文本见单独一块');
			system = String(session.systemPrompt ?? '');
			activeTools = session.getActiveToolNames?.() ?? [];
			contextWindow = Number(session.model?.contextWindow ?? contextWindow);
			const all: any[] = session.getAllTools?.() ?? [];
			const defs = all
				.filter((tool) => activeTools.includes(tool.name) && !PINNED_TOOLS.includes(tool.name))
				.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
			toolsText = JSON.stringify(defs, null, 2);
			// 逐工具算 token：工具之间的差异全在 description/parameters 上，均分会把账算错。
			perTool = defs.map((def) => ({ name: def.name, tokens: estimate(JSON.stringify(def, null, 2).length) }));
		} finally {
			session.dispose?.();
		}
	} catch (error) {
		// 装载失败不装作成功：明确告诉页面这次是估算值。
		degraded = `dry-run 会话创建失败，下面是按文本长度估算的结果：${error instanceof Error ? error.message : String(error)}`;
		system = prompt;
		toolsText = JSON.stringify(effectiveTools.map((name) => ({ name })), null, 2);
		activeTools = effectiveTools;
		perTool = effectiveTools.map((name) => ({ name, tokens: estimate(JSON.stringify({ name }).length) }));
	}

	const tokens = {
		system: estimate(system.length),
		tools: estimate(toolsText.length),
		skills: 0,
	};
	const preview: AgentPreview = {
		id,
		model: modelKey,
		thinking: asString(input.thinking) || 'high',
		contextWindow,
		system,
		toolsText,
		// CARD 声明的段（渲染结果）。不带 worktree：那是会话事实，预览里没有它。
		sections: Object.entries(sectionTable).map(([name, text]) => ({ name, text })),
		tools: perTool,
		activeTools,
		selectedTools: selection.tools,
		omitted,
		facts: { task: asTask },
		// 班次比人开的会话多的东西：一条任务消息。用占位符，不偷编真实任务。
		taskPrompt: asTask
			? taskPrompt({
					id: 't_xxx',
					title: '（派活时主脑写的标题）',
					goal: '（派活时主脑写的 goal）',
				})
			: undefined,
		pinnedTools: PINNED_TOOLS,
		compositionSkills,
		// skills 桶恒 0：正文按需读取，不占上下文。
		chars: { system: system.length, tools: toolsText.length, skills: 0 },
		tokens: { ...tokens, total: tokens.system + tokens.tools + tokens.skills },
		warnings,
		degraded,
	};
	if (previewCache.size > 16) previewCache.clear();
	previewCache.set(key, preview);
	return preview;
}
