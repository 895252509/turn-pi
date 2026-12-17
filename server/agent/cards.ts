/**
 * CARD 的读写层：解析 / 序列化 / 发现 / 保存 / fork / 合并。
 *
 * 唯一真相是磁盘上的 CARD.md —— 可 `git diff`、可 review、可以手工改。
 * 这里**不建第二份状态**：没有 state.json、没有内存里的"当前值"缓存，每次读文件。
 *
 * 从 agents.ts 拆出来是为了解环：会话恢复需要 `cardById`，而 `agents.ts` 依赖
 * 预览/装配。拆开后 chat → agent-cards，agents → agent-cards，两条边都不回指 chat。
 */
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseFrontmatter } from '@earendil-works/pi-coding-agent';
import { AGENTS_DIR, MAIN_AGENT_DIR } from '../paths.ts';
import { MODEL_ID, PINNED_TOOLS, PROVIDER, TOOLS } from '../agent-defaults.ts';
import { ENV_AGENT_ID, type AgentCard, type AgentKind } from './types.ts';
import { DEFAULT_CUSTOM_TOOLS, SECTION_NAME_RE } from './spec.ts';
import {
	deleteSharedSection,
	isSharedSectionName,
	saveSharedSection,
	type SharedSection,
} from '../shared-sections.ts';
import { readMcpFile } from '../mcp.ts';
import { toolRegistry } from '../tool-discovery.ts';
import { getRuntime, modelBlockedReason } from '../model-runtime.ts';
import { PR_DELIVERY_SKILL } from '../delivery-skill.ts';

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
		...(card.deliverySkill ? [`deliverySkill: ${yamlScalar(card.deliverySkill)}`] : []),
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
		deliverySkill: asString(frontmatter.deliverySkill) || null,
		sections: asStringList(frontmatter.sections),
		sectionTexts: asTextMap(frontmatter.sectionTexts),
		model: asString(frontmatter.model),
		thinking: asString(frontmatter.thinking),
		parent,
		forkedAt: asString(frontmatter.forkedAt) || null,
		forkOffset: asNumber(frontmatter.forkOffset, 0),
		expiresAt: asString(frontmatter.expiresAt) || null,
		external: asBool(frontmatter.external),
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
		const modelId = rest.join('/');
		const runtime = await getRuntime();
		if (!runtime.getModel(provider, modelId)) {
			warnings.push(`模型 ${model} 当前不可用`);
		} else {
			const blocked = await modelBlockedReason(provider, modelId);
			if (blocked) warnings.push(`模型 ${model} 当前不可用（${blocked}）`);
		}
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
		// 只由 forkAgent 写入；普通保存/新建忽略输入里的 deliverySkill，已存在的（新 fork 卡）原样保留。
		deliverySkill: existing?.deliverySkill ?? null,
		sections: [...new Set(asStringList(input.sections))],
		sectionTexts: asTextMap(input.sectionTexts ?? existing?.sectionTexts),
		model,
		thinking: asString(input.thinking) || (isEnvironment ? '' : 'high'),
		parent: isEnvironment ? null : asString(input.parent) || null,
		forkedAt: asString(input.forkedAt) || null,
		forkOffset: asNumber(input.forkOffset, 0),
		expiresAt: asString(input.expiresAt) || null,
		external: asBool(input.external),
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

/** 卡目录（`AGENTS_DIR/<id>/`）：`CARD.md` 就在里面，去掉文件名就是目录。 */
function cardDir(path: string): string {
	return path.replace(/\/CARD\.md$/, '');
}

/** 卡目录下的 `MEMORY.md`（布局与 `hub/memory.ts` 一致；这里按**卡目录**算，不引 hub 那一层）。 */
function memoryDocFileIn(dir: string): string {
	return join(dir, 'memory', 'MEMORY.md');
}

/**
 * 读一份 `MEMORY.md` 的**原始字节**；没有 / 读不成文本一律当「没有」。
 *
 * 返回 `Buffer` 而不是字符串：`forkAgent` 要**逐字节**复制它（不 trim、不动换行）。
 */
async function readMemoryDocBytes(file: string): Promise<Buffer> {
	try {
		const raw = await readFile(file);
		// 只有空白 / 换行的文件当「没有」：不把空文件复制成子卡的「有记忆」。
		return raw.length && raw.toString('utf8').trim() ? raw : Buffer.alloc(0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
		return Buffer.alloc(0);
	}
}

/**
 * fork 一个新岗位：一次性复制父卡配置，并复制父卡 `memory/MEMORY.md` 快照。
 *
 * - `base` → `domain`，其它已有卡 → `variant`；`environment` / `orchestrator` 不可 fork；
 * - 新卡是普通卡：没有临时卡生命周期、自动合并/退役、深度限制或存活上限；
 * - 父卡有非空 `MEMORY.md` 就逐字节复制到子卡 `memory/MEMORY.md`；没有或只有空白就不建文件；
 * - 不复制经验账本（`experience.jsonl`），子卡经验从空开始；也没有版本树/指纹/同步合并。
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
	if (parent.kind === 'orchestrator') {
		throw Object.assign(new Error('主脑（orchestrator）不 fork：要分化就 fork 出一个 agent-<domain>'), { status: 400 });
	}
	const targetKind: AgentKind = parent.kind === 'base' ? 'domain' : 'variant';
	const baseName = slug(options.name || options.domain || parent.domain || parent.id) || 'agent';
	const prefix = baseName.startsWith('agent-') ? '' : 'agent-';
	let candidate = `${prefix}${baseName}`;
	let serial = 2;
	while (await extraIdExists(candidate)) candidate = `${prefix}${baseName}-${serial++}`;

	// 父卡有非空 `MEMORY.md` 就逐字节复制给子卡（一次性快照，不做指纹/同步）。
	// 父卡没有 / 只有空白 → 子卡**也不创建**这个文件（不制造空文件）。
	const parentDoc = await readMemoryDocBytes(memoryDocFileIn(cardDir(parent.path)));

	const card: AgentCard = {
		...parent,
		id: candidate,
		kind: targetKind,
		domain: options.domain ? slug(options.domain) : parent.domain,
		description: options.description ? String(options.description).replace(/\s+/g, ' ').trim() : parent.description,
		...(options.prompt !== undefined ? { prompt: String(options.prompt).trim() } : {}),
		parent: parent.kind === 'base' ? 'base' : parent.id,
		// 新 fork 都带卡级交付技能引用：从 base、任意父卡、以及已 fork 的卡再 fork 都写。
		// 历史卡没有这个字段，不会被当成新 fork。
		deliverySkill: PR_DELIVERY_SKILL,
		forkedAt: new Date().toISOString(),
		forkOffset: 0,
		expiresAt: targetKind === 'variant' ? new Date(Date.now() + 24 * 3600 * 1000).toISOString() : null,
		status: 'active',
		path: cardPath(candidate),
		writable: true,
		warnings: [],
	};
	const dir = cardDir(card.path);
	await mkdir(dir, { recursive: true });
	if (parentDoc.length) {
		await mkdir(join(dir, 'memory'), { recursive: true });
		await writeFile(memoryDocFileIn(dir), parentDoc);
	}
	await writeFile(card.path, serializeCard(card), 'utf8');
	return card;
}

async function extraIdExists(id: string): Promise<boolean> {
	return Boolean(await cardById(id));
}
