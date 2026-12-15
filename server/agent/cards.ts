/**
 * CARD 的读写层：解析 / 序列化 / 发现 / 保存 / fork / 合并。
 *
 * 唯一真相是磁盘上的 CARD.md —— 可 `git diff`、可 review、可以手工改。
 * 这里**不建第二份状态**：没有 state.json、没有内存里的"当前值"缓存，每次读文件。
 *
 * 从 agents.ts 拆出来是为了解环：会话恢复需要 `cardById`，而 `agents.ts` 依赖
 * 预览/装配。拆开后 chat → agent-cards，agents → agent-cards，两条边都不回指 chat。
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { parseFrontmatter } from '@earendil-works/pi-coding-agent';
import { AGENTS_DIR, MAIN_AGENT_DIR } from '../paths.ts';
import { latestMemoryVersionId, recordMemoryVersion } from '../memory-history.ts';
import { MODEL_ID, PINNED_TOOLS, PROVIDER, TOOLS } from '../agent-defaults.ts';
import { ENV_AGENT_ID, type AgentCard, type AgentKind, type CardMetaPatch } from './types.ts';
import { DEFAULT_CUSTOM_TOOLS, SECTION_NAME_RE } from './spec.ts';
import {
	deleteSharedSection,
	isSharedSectionName,
	saveSharedSection,
	type SharedSection,
} from '../shared-sections.ts';
import { readMcpFile } from '../mcp.ts';
import { toolRegistry } from '../tool-discovery.ts';
import { getRuntime } from '../model-runtime.ts';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function asString(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

export function asStringList(value: unknown): string[] {
	const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
	return raw.map((item) => String(item).trim()).filter(Boolean);
}

/** 段正文表：只收合法段名和非空文本；坏键跳过，不让一条脏数据把整张卡读废。 */
export function asTextMap(value: unknown): Record<string, string> {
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
	return id === 'main' ? join(MAIN_AGENT_DIR, 'CARD.md') : join(AGENTS_DIR, id, 'CARD.md');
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
		// fork / 合并元数据：与 `parseCard` 成对（漏一处就是「写进去读不回来」）。
		// 老卡没有这些键也能读：`parseCard` 的缺省是 `null` / `false`，不需要迁移。
		`ephemeral: ${card.ephemeral}`,
		`forkOf: ${card.forkOf ? yamlScalar(card.forkOf) : 'null'}`,
		`forkTaskId: ${card.forkTaskId ? yamlScalar(card.forkTaskId) : 'null'}`,
		`mergedInto: ${card.mergedInto ? yamlScalar(card.mergedInto) : 'null'}`,
		`mergedAt: ${card.mergedAt ? yamlScalar(card.mergedAt) : 'null'}`,
		`mergedFrom: ${card.mergedFrom ? yamlScalar(card.mergedFrom) : 'null'}`,
		`mergedPartial: ${card.mergedPartial}`,
		`retired: ${card.retired}`,
		`memoryDocFrom: ${card.memoryDocFrom ? yamlScalar(card.memoryDocFrom) : 'null'}`,
		`memoryDocHash: ${card.memoryDocHash ? yamlScalar(card.memoryDocHash) : 'null'}`,
		// 只在真的有待合字段时写一行（和 `sections` 同一个理由：绝大多数卡没差异）。
		...(card.pendingConfigMerge?.length ? [`pendingConfigMerge: ${yamlList(card.pendingConfigMerge)}`] : []),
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
		// 阶段归属（P1 复审）：maxActive 的读取与字段删除归 P4（§D.1）；P1 不动卡层。
		maxActive: asNumber(frontmatter.maxActive, kind === 'orchestrator' ? 3 : 1),
		status: asString(frontmatter.status) || 'active',
		// 与 `serializeCard` 成对：缺省 `null` / `false`，老卡不需要迁移。
		forkOf: asString(frontmatter.forkOf) || null,
		ephemeral: asBool(frontmatter.ephemeral),
		forkTaskId: asString(frontmatter.forkTaskId) || null,
		mergedInto: asString(frontmatter.mergedInto) || null,
		mergedAt: asString(frontmatter.mergedAt) || null,
		mergedFrom: asString(frontmatter.mergedFrom) || null,
		mergedPartial: asBool(frontmatter.mergedPartial),
		retired: asBool(frontmatter.retired),
		// fork 时抄来的 `MEMORY.md` 指纹：`null` 就是 `null`（别把「没抄过」折成空串 ——
		// 差分过滤拿它当判据，折掉就变成「抄过但 hash 未知」）。
		memoryDocFrom: asString(frontmatter.memoryDocFrom) || null,
		memoryDocHash: asString(frontmatter.memoryDocHash) || null,
		// 可选字段：没这个键就是「没算过差异」，不等于「零差异」。
		...(asStringList(frontmatter.pendingConfigMerge).length
			? { pendingConfigMerge: asStringList(frontmatter.pendingConfigMerge) }
			: {}),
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
			return [parseCard('main', await readFile(join(MAIN_AGENT_DIR, 'CARD.md'), 'utf8'), join(MAIN_AGENT_DIR, 'CARD.md'))];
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
		// 环境卡不是 fork 出来的，也不参与合并。
		forkOf: null,
		ephemeral: false,
		forkTaskId: null,
		mergedInto: null,
		mergedAt: null,
		mergedFrom: null,
		mergedPartial: false,
		retired: false,
		// 环境卡不是 fork 出来的，也没有「抄来的方法论」这回事。
		memoryDocFrom: null,
		memoryDocHash: null,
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
		// fork / 合并元数据：页面保存一张卡时不能把它们抹掉（否则「写一次就退役/合并记录消失」）。
		forkOf: asString(input.forkOf ?? existing?.forkOf) || null,
		ephemeral: asBool(input.ephemeral, existing?.ephemeral ?? false),
		forkTaskId: asString(input.forkTaskId ?? existing?.forkTaskId) || null,
		mergedInto: asString(input.mergedInto ?? existing?.mergedInto) || null,
		mergedAt: asString(input.mergedAt ?? existing?.mergedAt) || null,
		mergedFrom: asString(input.mergedFrom ?? existing?.mergedFrom) || null,
		mergedPartial: asBool(input.mergedPartial, existing?.mergedPartial ?? false),
		retired: asBool(input.retired, existing?.retired ?? false),
		// 指纹跟其余 fork / 合并元数据同一个理：页面保存一张卡不能把它抹掉（抹掉 = 差分过滤失据，
		// 这张卡会被当成「自己攒的经验」反复归档）。
		memoryDocFrom: asString(input.memoryDocFrom ?? existing?.memoryDocFrom) || null,
		memoryDocHash: asString(input.memoryDocHash ?? existing?.memoryDocHash) || null,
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

/**
 * 只改 fork / 合并元数据的写入口（系统记账用，不给人用的编辑面）。
 *
 * 为什么不用 `saveAgent`：后者走 `normalizeForWrite`（补默认 model / thinking、查工具注册表），
 * 一次合并会把这张卡上别人手写的字段顺手「规范化」掉。这里只读原卡、只覆盖 `CardMetaPatch`
 * 里那几个键，其余字节原样写回。
 *
 * 写盘用同目录临时文件 + rename（和 `saveAgent` 一样）：半截 CARD 比旧版本更糟。
 * 卡不存在时返回 `undefined`（合并路径不报错：卡被删了也轮不到我们停任务）。
 */
export async function patchCardMeta(id: string, patch: CardMetaPatch): Promise<AgentCard | undefined> {
	const card = await cardById(id);
	if (!card) return undefined;
	const next: AgentCard = {
		...card,
		...(patch.forkTaskId !== undefined ? { forkTaskId: patch.forkTaskId || null } : {}),
		...(patch.mergedInto !== undefined ? { mergedInto: patch.mergedInto || null } : {}),
		...(patch.mergedAt !== undefined ? { mergedAt: patch.mergedAt || null } : {}),
		...(patch.mergedFrom !== undefined ? { mergedFrom: patch.mergedFrom || null } : {}),
		...(patch.mergedPartial !== undefined ? { mergedPartial: Boolean(patch.mergedPartial) } : {}),
		...(patch.retired !== undefined ? { retired: Boolean(patch.retired) } : {}),
		...(patch.pendingConfigMerge !== undefined
			? { pendingConfigMerge: patch.pendingConfigMerge?.length ? [...patch.pendingConfigMerge] : undefined }
			: {}),
	};
	await mkdir(card.path.replace(/\/CARD\.md$/, ''), { recursive: true });
	const tmp = `${card.path}.tmp-${process.pid}-${Date.now()}`;
	await writeFile(tmp, serializeCard(next), 'utf8');
	await rename(tmp, card.path);
	return { ...next, path: card.path };
}

function slug(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 40);
}

/** 卡目录下的 `MEMORY.md`（布局与 `hub/memory.ts` 一致；这里按**卡目录**算，不引 hub 那一层）。 */
function memoryDocFileIn(dir: string): string {
	return join(dir, 'memory', 'MEMORY.md');
}

/**
 * 读一份 `MEMORY.md` 的**原始字节**；没有 / 读不成文本一律当「没有」。
 *
 * 返回 `Buffer` 而不是字符串：`forkAgent` 要**逐字节**复制它（不 trim、不动换行），
 * 而指纹算的也是这份字节 —— 两处用同一个值才不会出现「复制的和记指纹的不是同一份」。
 */
async function readMemoryDocBytes(file: string): Promise<Buffer> {
	try {
		const raw = await readFile(file);
		// 只有空白 / 换行的文件当「没有」：造一份注入时读成 undefined 的文件、
		// 却在卡上记了指纹，是最难查的那类不一致。
		return raw.length && raw.toString('utf8').trim() ? raw : Buffer.alloc(0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
		return Buffer.alloc(0);
	}
}

/**
 * fork 一个新岗位。
 *
 * - `base` → `domain`：新岗位，**永不合并回 base**（base 必须保持为空原型）；`forkOf` 留 `null`、
 *   `ephemeral: false`——它是长期岗位，不是一次性的临时工（父子关系已有 `parent: base`）；
 * - `domain` / `variant` → `variant`：临时卡（`ephemeral: true`、`forkOf` = 父卡），
 *   最后一个任务收尾时把记忆合并回父卡并 `retired`；
 * - `main` 不可 fork（E_MAIN_NOT_FORKABLE），`orchestrator` 也不 fork；
 * - **fork 深度限 1**：临时卡不能再 fork（临时工只做一件事）；
 * - fork 逐字节复制父卡的 `memory/MEMORY.md` 并记 `memoryDocFrom` / `memoryDocHash`；
 *   父卡没有（或是空文件）就不建文件，也不记指纹。
 */
export async function forkAgent(
	id: string,
	options: { name?: string; domain?: string; description?: string; prompt?: string } = {},
): Promise<AgentCard> {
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
	// 退役卡与临时卡都不能再 fork：前者已经合并回去，后者是「只干一件事」的临时工。
	// 中枢侧（`spawn.ts`）先抛 `E_AGENT_RETIRED` / `E_AGENT_FORK_DEPTH`，这里挡住 HTTP 直调那条路。
	if (parent.retired) {
		throw Object.assign(
			new Error(`${id} 已退役（retired）：记忆已合并回 ${parent.mergedInto ?? '父卡'}，去父卡派活`),
			{ status: 400 },
		);
	}
	if (parent.ephemeral || parent.forkOf) {
		throw Object.assign(
			new Error(`fork 深度限 1：${id} 本身就是 fork 出来的临时卡（forkOf=${parent.forkOf ?? '—'}），不能再 fork`),
			{ status: 400 },
		);
	}
	const targetKind: AgentKind = parent.kind === 'base' ? 'domain' : 'variant';
	const baseName = slug(options.name || options.domain || parent.domain || parent.id) || 'agent';
	const prefix = baseName.startsWith('agent-') ? '' : 'agent-';
	let candidate = `${prefix}${baseName}`;
	let serial = 2;
	while (await extraIdExists(candidate)) candidate = `${prefix}${baseName}-${serial++}`;

	// 父卡有 `MEMORY.md`（非空）就逐字节复制到子卡，并在卡上留来源指纹（设计稿 §3.1）：
	// 子卡一出生就带着父卡的方法论，但它**没改过**时收尾必须认得出「这就是抄来的那份」，
	// 不归档、不为它起整合会话（§3.2 的差分过滤）。
	// 父卡没有 / 只有空白 → 子卡**也不创建**这个文件（不制造空文件；§9.5 对 `base → domain` 同样成立）。
	const parentDoc = await readMemoryDocBytes(memoryDocFileIn(cardDir(parent.path)));
	const memoryDocFrom = parentDoc.length ? parent.id : null;
	const memoryDocHash = parentDoc.length ? createHash('sha256').update(parentDoc).digest('hex') : null;

	const card: AgentCard = {
		...parent,
		id: candidate,
		kind: targetKind,
		domain: options.domain ? slug(options.domain) : parent.domain,
		description: options.description ? String(options.description).replace(/\s+/g, ' ').trim() : parent.description,
		...(options.prompt !== undefined ? { prompt: String(options.prompt).trim() } : {}),
		parent: parent.kind === 'base' ? 'base' : parent.id,
		forkedAt: new Date().toISOString(),
		forkOffset: 0,
		// base 的 maxActive=0 是"原型不可激活"，fork 出来的岗位必须能开班。
		maxActive: parent.kind === 'base' ? 1 : parent.maxActive,
		expiresAt: targetKind === 'variant' ? new Date(Date.now() + 24 * 3600 * 1000).toISOString() : null,
		status: 'active',
		// 临时卡的 fork / 合并元数据：从父卡展开过来的那几项必须清掉，否则新卡一出生就是
		// 「已退役 / 已合并」—— `forkTaskId` 要等派活建完任务才补写。
		forkOf: parent.kind === 'base' ? null : parent.id,
		ephemeral: parent.kind !== 'base',
		forkTaskId: null,
		mergedInto: null,
		mergedAt: null,
		mergedFrom: null,
		mergedPartial: false,
		retired: false,
		// `...parent` 会把**父卡自己的**指纹带过来（一张 domain 卡也可能是从 base fork 的，
		// 那时它是「base 的抄本」）。这两个字段记的是本次复制的事实，必须显式覆盖。
		memoryDocFrom,
		memoryDocHash,
		path: cardPath(candidate),
		writable: true,
		warnings: [],
	};
	// fork 复制父卡的 `MEMORY.md`（设计稿 §3.1）：逐字节，不 trim、不重写。
	// 先落记忆、再写 CARD：反过来的话，写 CARD 失败会留下一张「指纹说有、磁盘上没有」的卡
	//（指纹是断言，文件是事实，事实要先于断言）。
	const dir = cardDir(card.path);
	await mkdir(dir, { recursive: true });
	if (memoryDocHash) {
		await mkdir(join(dir, 'memory'), { recursive: true });
		// `memory/` 内部同样**先记账、再落正文**（与 write / clear / rollback 同一条顺序铁律，
		// 见 `server/memory-history.ts` 文件头）：记账失败（例如 `history/` 建不出来）时
		// 直接抛出去，子卡**不留 MEMORY.md** —— 反过来就是「文件变了、史没记」，那是设计稿
		// §11.2 点名的「唯一一种没有任何红灯的错误」，而且这个入口真的能造出孤儿。
		// 版本树要留痕：子卡这份 `MEMORY.md` 是**凭空出现的第一版**，没有它就只能靠卡上的
		// 指纹反推「内容从哪来」。父卡的版本 id 能给就给（老卡没有 history/ 时只有父卡 id）。
		const parentMemoryDir = join(cardDir(parent.path), 'memory');
		const parentVersion = await latestMemoryVersionId(parentMemoryDir);
		await recordMemoryVersion(join(dir, 'memory'), parentDoc, {
			reason: 'fork-copy',
			// fork 没有操作者上下文（HTTP 直调与 spawn 都不传），`by.agent` 记这次动作落在哪张卡上；
			// 「抄自谁」在 note 里 —— 验收判据要看的就是它。
			agent: candidate,
			note: `fork-copy from ${parent.id}${parentVersion ? ` (parent version ${parentVersion})` : ''}`,
		});
		await writeFile(memoryDocFileIn(dir), parentDoc);
	}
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

/**
 * 合并预览：只比**配置**，不比记忆 —— 记忆走另一条路（卡级搬家：
 * `hub/fork-merge.ts` 的 `moveCardMemory` 把子卡 journal 搬进父卡 journal）。
 * 所以这里的 `blocked` 不影响记忆：一张「不能合」的卡，记忆照样搬得回去。
 */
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

/* ------------------- 临时卡的回收站与孤儿目录（D5 / D8 / D13） ------------------- */

/** 回收站：`AGENTS_DIR/.trash/<id>-<ts>`。为什么不是直接 `rm`：不可逆，而且崩溃窗口里的卡要能被下一次启动收掉。 */
export const TRASH_DIR = join(AGENTS_DIR, '.trash');

/** 保留期（天）：卡是 KB 级，回收站本来就是缓冲；跟记忆整合稿的 `incoming/done/` 同参数，少一个旋钮。 */
export const TRASH_RETENTION_DAYS = 7;

/** 卡目录（`AGENTS_DIR/<id>/`）：`CARD.md` 就在里面，去掉文件名就是目录。 */
function cardDir(path: string): string {
	return path.replace(/\/CARD\.md$/, '');
}

/** 岗位记忆的 journal 路径（与 `hub/memory.ts` 同一个布局；这里只读，不引 hub 那一层）。 */
function journalFile(agentId: string): string {
	return join(AGENTS_DIR, agentId, 'memory', 'journal.jsonl');
}

/**
 * journal 里的 `(taskId, outcome)` 键集；文件不在 / 坏行一律跳过。
 * 只用来回答一个问题：这张卡的条目是不是都已经在父卡里了（`trashCard` 的守卫 2）。
 */
async function journalKeys(agentId: string): Promise<Set<string> | null> {
	try {
		const raw = await readFile(journalFile(agentId), 'utf8');
		const keys = new Set<string>();
		for (const line of raw.split('\n')) {
			if (!line.trim()) continue;
			try {
				const entry = JSON.parse(line);
				if (entry && typeof entry.taskId === 'string' && typeof entry.outcome === 'string') {
					keys.add(`${entry.taskId}:${entry.outcome}`);
				}
			} catch {
				/* 坏行跳过 */
			}
		}
		return keys;
	} catch {
		return null;
	}
}

export interface TrashResult {
	ok: boolean;
	/** 没删的原因（给 finalize 与 stderr 看，不是错误：不删是安全侧）。 */
	reason?: 'no-card' | 'not-ephemeral' | 'no-parent' | 'memory-not-moved' | 'memory-doc-undelivered' | 'config-diff' | 'outside-agents-dir' | 'failed';
	/** 真的进了回收站：目录路径。 */
	trashed?: string;
}

/**
 * 把整张卡目录移进回收站（**只删整个目录**，不删单个文件 —— 删一半就是磁盘孤儿）。
 *
 * 四条守卫（设计稿 §4.4；任何一条不过就**不删**，不删是安全侧）：
 *  1. 卡存在且 `ephemeral === true`（长期岗位永不自动删）；
 *  2. **记忆已搬完**：卡 journal 里每个 `(taskId, outcome)` 都要在父卡 journal 里有一份（D6）；
 *     父卡 journal 读不到、或卡有父卡 id 却查不到条目 → 同样算「没搬完」（安全侧是「不删」）；
 *  3. `MEMORY.md` 若存在，必须已经送进父卡 `incoming/<id>/`（送不到就不删）——
 *     **例外**：这份 `MEMORY.md` 是父卡自己的抄本（`memoryDocState` 判 `unchanged`）时，
 *     差分过滤**故意**不归档它，此时「没送到」是本就不必送，不该把卡永远扣在回收站外面；
 *  4. **确证零差异**：`mergeDiff` 没 `blocked` 且 `changes` 为空 —— 有差异的卡得留给 ② 合回去。
 *
 * 四条守卫每一条都有反例断言（`scripts/check-hub-card-lifecycle.mjs` 的 ⑯-1…⑯-4）：
 * 守卫写在卡这一层、调用方只是「记得调」，没有断言的守卫等于不存在。
 *
 * 为什么守卫写在卡这一层而不是调用方：卡目录是这里的地盘，**删除的前置条件必须由删除的人自己核**。
 * 放在调用方就只能靠约定，而约定正是「删一半」的成因。
 */
export async function trashCard(id: string): Promise<TrashResult> {
	const no = (reason: TrashResult['reason']): TrashResult => ({ ok: false, reason });
	try {
		const card = await cardById(id);
		if (!card) return no('no-card');
		if (card.ephemeral !== true) return no('not-ephemeral');
		const dir = cardDir(card.path);
		// 机械守卫：路径必须落在 AGENTS_DIR 内。注意 `card.path` 在生产里恒等于 `join(AGENTS_DIR, id, 'CARD.md')`，
		// 所以这一条**平时是恒真的** —— 它防的是「id 字符集校验被放宽 / `path` 被别处改写」这两种将来
		// （`resolve` 不解符号链接，所以别把它当防符号链接用：真被换成链接时 `rename` 搬走的是链接本身）。
		if (resolve(dir) !== resolve(join(AGENTS_DIR, id)) || !resolve(dir).startsWith(`${resolve(AGENTS_DIR)}${sep}`)) {
			return no('outside-agents-dir');
		}
		const parentId = card.mergedInto || card.forkOf || null;
		if (!parentId) return no('no-parent');
		// 守卫 2：记忆已搬完（父卡 journal 里要能找到每一条）。
		// 读不到父卡 journal 时**不放行**：这张卡的条目还在不在父卡里说不清，不删是安全侧。
		const own = await journalKeys(card.id);
		const parent = await journalKeys(parentId);
		if (own && own.size) {
			if (!parent) return no('memory-not-moved');
			for (const key of own) {
				if (!parent.has(key)) return no('memory-not-moved');
			}
		}
		// 守卫 3：`MEMORY.md` 若存在，必须已经有去处。没这份文件 = 这一条自动通过
		//（把「读不到」当成「没送到」会把每一张没有 MEMORY.md 的卡都卡在回收站外面）。
		let doc = '';
		try {
			doc = (await readFile(join(dir, 'memory', 'MEMORY.md'), 'utf8')).trim();
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
		}
		if (doc) {
			// 抄本态：`deliverIncomingMemory` 按 §3.2 的差分过滤**不会**归档它，所以这里不能拿
			// 「incoming/ 里没有」当「记忆没去处」。少了这一条，每张没改过 `MEMORY.md` 的临时卡
			// 都删不掉（`.trash` 只增不减）—— 而它正是过滤器上线后 90% 的那一类。
			const state = await memoryDocState(card);
			if (state.delta === 'unchanged') {
				// 抄本：不必有去处。
			} else {
				try {
					await stat(join(AGENTS_DIR, parentId, 'incoming', card.id, 'MEMORY.md'));
				} catch (error) {
					if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
					return no('memory-doc-undelivered');
				}
			}
		}
		// 守卫 4：只有「确证零差异」才删。
		const diff = await mergeDiff(card.id).catch(() => undefined);
		if (!diff || diff.blocked || diff.changes.length) return no('config-diff');
		await mkdir(TRASH_DIR, { recursive: true });
		const target = join(TRASH_DIR, `${card.id}-${Date.now()}`);
		await rename(dir, target);
		return { ok: true, trashed: target };
	} catch (error) {
		process.stderr.write(`[agents] 回收临时卡 ${id} 失败：${error instanceof Error ? error.message : String(error)}\n`);
		return no('failed');
	}
}

/**
 * 回收站条目的年龄（毫秒）：只认**目录名里的 `<ts>` 后缀**（`trashCard` 自己写的）。
 * 不看 mtime：`rename` 不改 mtime，一张闲置 30 天的卡今天进回收站，mtime 仍是 30 天前
 * —— 按 mtime 算就等于「保留 7 天」对它失效，而它正是最该被保护的那类。
 * 名字里没有 ts（人手塞进来的 / 认不出的格式）→ `null` = 算不出年龄 = **不删**。
 */
function trashEntryAgeMs(name: string): number | null {
	const match = /-(\d{10,})$/.exec(name);
	if (!match) return null;
	const ts = Number(match[1]);
	if (!Number.isFinite(ts)) return null;
	return Date.now() - ts;
}

/**
 * 回收站里超过保留期的**真删**（启动时调）；其余留着。
 * 返回真删掉的目录名 —— 报错只写 stderr，不抛（启动路径不能因为回收站失败而不起）。
 */
export async function drainTrash(maxAgeDays = TRASH_RETENTION_DAYS): Promise<string[]> {
	const removed: string[] = [];
	let names: string[];
	try {
		names = await readdir(TRASH_DIR);
	} catch {
		return removed;
	}
	const maxAgeMs = Math.max(0, maxAgeDays) * 24 * 60 * 60 * 1000;
	for (const name of names) {
		const path = join(TRASH_DIR, name);
		try {
			const info = await stat(path);
			if (!info.isDirectory()) continue;
			const age = trashEntryAgeMs(name);
			if (age === null || age < maxAgeMs) continue;
			await rm(path, { recursive: true, force: true });
			removed.push(name);
		} catch {
			/* 单个目录失败不影响其余 */
		}
	}
	return removed;
}

/**
 * 孤儿卡目录：**有东西但没 `CARD.md`** 的目录（设计稿 §2.3 那五个就是这种）。
 *
 * 为什么只报告不删（D8）：误删的代价高于收益 —— `readCards` 扫不到它们、roster 里也看不见，
 * 人得先看一眼才知道里面是不是还有东西。以 `.` 开头的目录（包括 `.trash`）不算。
 */
export async function scanOrphanCardDirs(): Promise<string[]> {
	let names: string[];
	try {
		names = await readdir(AGENTS_DIR);
	} catch {
		return [];
	}
	const orphans: string[] = [];
	for (const name of names) {
		if (name.startsWith('.')) continue;
		const dir = join(AGENTS_DIR, name);
		try {
			const info = await stat(join(dir, 'CARD.md'));
			if (info.isFile()) continue;
		} catch {
			/* 没有 CARD.md：候选孤儿 */
		}
		try {
			const inner = await readdir(dir);
			if (inner.length) orphans.push(name);
		} catch {
			/* 目录读不了（符号链接断了之类）：不是我们能判的 */
		}
	}
	return orphans.sort();
}

/**
 * 差分过滤的判据（设计稿 §3.2）：这张卡的 `MEMORY.md` 相对**它抄来的那一份**动过没有。
 *
 *  - `absent`    ：没有这份文件（或只有空白）—— 没有东西可归档，不参与三态；
 *  - `unchanged` ：有文件、卡上有 `memoryDocHash`、sha256(当前字节) 与它相同 → 父卡自己的副本；
 *  - `changed`   ：有文件、有指纹、指纹不同 → 这张卡真的加工过；
 *  - `unknown`   ：有文件、**没有指纹**（S1 之前 fork 的老卡）→ 判不出改没改。
 *
 * 三条纪律，每条都对应一种错法：
 *  1. **按字节比，不 trim**：S1 的 ⑩b 已经证明 `trim()` 会动字节。子卡只是在末尾多一个换行时，
 *     trim 后比较会说「没改过」→ 把真经验当副本丢掉（丢经验没有红灯）。
 *  2. **比卡上的指纹，不现读父卡**：父卡可能在 fork 之后自己也变了。现读比的是「现在的世界」，
 *     不是「这张卡抄来的那一份」—— 判据要钉在 fork 那一刻的事实上，否则父卡一改，
 *     所有老实例的抄本都会被当成「改过」而重新归档。
 *  3. **`unknown` 保守归档**：没有指纹 ≠ 没改过。省掉这一条，S1 之前 fork 的卡加工过的经验
 *     会被静默丢掉（同样没有红灯）。
 */
export type MemoryDocDelta = 'absent' | 'unchanged' | 'changed' | 'unknown';

export interface MemoryDocState {
	/** `MEMORY.md` 的原始字节；没有这份文件（或只有空白）时是空 Buffer。 */
	bytes: Buffer;
	delta: MemoryDocDelta;
}

/** 读一张卡的 `MEMORY.md` 并给出差分判据（`deliverIncomingMemory` 与 `trashCard` 守卫 3 共用一个口径）。 */
export async function memoryDocState(card: AgentCard): Promise<MemoryDocState> {
	const bytes = await readMemoryDocBytes(memoryDocFileIn(cardDir(card.path)));
	if (!bytes.length) return { bytes, delta: 'absent' };
	if (!card.memoryDocHash) return { bytes, delta: 'unknown' };
	const now = createHash('sha256').update(bytes).digest('hex');
	return { bytes, delta: now === card.memoryDocHash ? 'unchanged' : 'changed' };
}

/**
 * 把这张卡的两份记忆送进父卡的 `incoming/<id>/`（D14 / D15 的自包含证据包）：
 * `MEMORY.md` + `journal.jsonl` 副本 + `meta.json`。
 *
 * 为什么要整包而不是注入摘要：注入摘要有硬上限（最近 6 条 / 6000 字符），靠它读证据会被削；
 * 而 `incoming/` 就在仓库里，模型用现成的 `read` 就能读，不需要新工具。
 *
 * **差分过滤（设计稿 §3.2）**：子卡的 `MEMORY.md` 与卡上 `memoryDocHash` 逐字节相同 → 它就是
 * 父卡自己的副本，**整包都不归档**（`reason: 'unchanged'`）。临时卡 90% 的情况不改 `MEMORY.md`，
 * 无条件归档的后果是父卡 `incoming/` 攒起三份「自己是作者的文本」，攒够门槛就为它起一次整合会话。
 * journal 的条目已经机械搬进父卡 journal（姊妹篇），所以跳过整包不会丢条目 —— 丢的只是重复副本。
 * `memoryDocHash` 缺失（老卡）时判据是 `unknown` → **照常归档**（见 `memoryDocState` 第 3 条）。
 *
 * 幂等：目录名就是幂等键 `incoming/<子卡 id>`（**不带 ts**），同一个包重写一遍是同一件事
 * —— 加了 ts 就会每次收尾多一个目录，`incoming/` 只增不减，攒批门槛反而更容易被假副本触发。
 */
export async function deliverIncomingMemory(
	id: string,
): Promise<{ delivered: boolean; reason?: 'no-card' | 'no-parent' | 'nothing' | 'unchanged' | 'failed' }> {
	try {
		const card = await cardById(id);
		if (!card) return { delivered: false, reason: 'no-card' };
		const parentId = card.mergedInto || card.forkOf || null;
		if (!parentId) return { delivered: false, reason: 'no-parent' };
		const dir = cardDir(card.path);
		// 差分过滤：没改过的那份不归档（判据见 `memoryDocState`）。放在建目录之前 ——
		// 「先 mkdir 再决定不写」会在 `incoming/` 下留下一个空目录，② 的断言正是「incoming/ 是空的」。
		const doc = await memoryDocState(card);
		if (doc.delta === 'unchanged') return { delivered: true, reason: 'unchanged' };
		const dest = join(AGENTS_DIR, parentId, 'incoming', id);
		let copied = 0;
		for (const name of ['MEMORY.md', 'journal.jsonl'] as const) {
			try {
				const text = await readFile(join(dir, 'memory', name), 'utf8');
				if (!text.trim()) continue;
				await mkdir(dest, { recursive: true });
				await writeFile(join(dest, name), text, 'utf8');
				copied += 1;
			} catch (error) {
				if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
				/* 没这份文件 */
			}
		}
		if (!copied) return { delivered: true, reason: 'nothing' };
		await mkdir(dest, { recursive: true });
		await writeFile(
			join(dest, 'meta.json'),
			`${JSON.stringify(
				{
					v: 1,
					cardId: id,
					parentId,
					deliveredAt: new Date().toISOString(),
					forkOf: card.forkOf ?? null,
					kind: card.kind,
					forkTaskId: card.forkTaskId ?? null,
					// 差异来源三件套（§3.2）：整合会话要能回答「这份跟父卡差在哪」，
					// 而不是只拿到一份没有基准的正文。老卡没有基准指纹时 `memoryDocHashBase` 是 null、
					// `memoryDocChanged` 也是 null —— 「判不出改没改」要显式写出来，别写成 false 让人以为确证过。
					memoryDocFrom: card.memoryDocFrom ?? null,
					memoryDocHashBase: card.memoryDocHash ?? null,
					memoryDocHashNow: doc.bytes.length ? createHash('sha256').update(doc.bytes).digest('hex') : null,
					memoryDocChanged: doc.delta === 'changed' ? true : null,
					// 这张卡干过哪几单：整合会话要能回查“这条经验是哪一单留下的”。
					tasks: (await journalKeys(id) ?? new Set<string>()).size
						? [...(await journalKeys(id) ?? [])].sort()
						: [],
				},
				null,
				2,
			)}\n`,
			'utf8',
		);
		return { delivered: true };
	} catch (error) {
		process.stderr.write(`[agents] 送 ${id} 的记忆进父卡 incoming/ 失败：${error instanceof Error ? error.message : String(error)}\n`);
		return { delivered: false, reason: 'failed' };
	}
}
