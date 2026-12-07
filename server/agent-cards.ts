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
import { AGENTS_DIR, MAIN_AGENT_DIR } from './paths.ts';
import { MODEL_ID, PINNED_TOOLS, PROVIDER, TOOLS } from './agent-defaults.ts';
import { ENV_AGENT_ID, type AgentCard, type AgentKind, type CardMetaPatch } from './agent-types.ts';
import { DEFAULT_CUSTOM_TOOLS, SECTION_NAME_RE } from './agent-spec.ts';
import {
	deleteSharedSection,
	isSharedSectionName,
	saveSharedSection,
	type SharedSection,
} from './shared-sections.ts';
import { readMcpFile } from './mcp.ts';
import { toolRegistry } from './tool-discovery.ts';
import { getRuntime } from './model-runtime.ts';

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
		// 与 `serializeCard` 成对：缺省 `null` / `false`，老卡不需要迁移。
		forkOf: asString(frontmatter.forkOf) || null,
		ephemeral: asBool(frontmatter.ephemeral),
		forkTaskId: asString(frontmatter.forkTaskId) || null,
		mergedInto: asString(frontmatter.mergedInto) || null,
		mergedAt: asString(frontmatter.mergedAt) || null,
		mergedFrom: asString(frontmatter.mergedFrom) || null,
		mergedPartial: asBool(frontmatter.mergedPartial),
		retired: asBool(frontmatter.retired),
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

/**
 * fork 一个新岗位。
 *
 * - `base` → `domain`：新岗位，**永不合并回 base**（base 必须保持为空原型）；`forkOf` 留 `null`、
 *   `ephemeral: false`——它是长期岗位，不是一次性的临时工（父子关系已有 `parent: base`）；
 * - `domain` / `variant` → `variant`：临时卡（`ephemeral: true`、`forkOf` = 父卡），
 *   最后一个任务收尾时把记忆合并回父卡并 `retired`；
 * - `main` 不可 fork（E_MAIN_NOT_FORKABLE），`orchestrator` 也不 fork；
 * - **fork 深度限 1**：临时卡不能再 fork（临时工只做一件事）。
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
