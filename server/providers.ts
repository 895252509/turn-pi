/**
 * 自定义模型供应商。
 *
 * 这里只保存「怎么连」，不保存密钥本身：
 *   - apiKey 字段只记环境变量名，运行时交给 Pi 的 $NAME 插值去解析；
 *   - 供应商配置落在 runtime/providers.json，容器重建后仍然存在；
 *   - 保存/删除后立即注册到共享 ModelRuntime，新会话与 /api/models 都能看到。
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { getRuntime, refreshRuntimeProviderModels } from './model-runtime.ts';
import { RUNTIME_DIR } from './paths.ts';
import { resolveSecret } from './credentials.ts';

export const PROVIDER_APIS = [
	'openai-completions',
	'openai-responses',
	'anthropic-messages',
	'google-generative-ai',
] as const;

export type ProviderApi = (typeof PROVIDER_APIS)[number];

export interface ProviderModelRecord {
	id: string;
	name?: string;
	contextWindow?: number;
	maxTokens?: number;
	/** 显式保留 false：用户在设置页关掉的能力不能被下次 /models 拉取覆盖。 */
	reasoning?: boolean;
	supportsImages?: boolean;
}

export interface CustomProviderRecord {
	id: string;
	name: string;
	api: ProviderApi;
	baseUrl: string;
	apiKeyEnv: string;
	models: ProviderModelRecord[];
	/** false 时保留配置但不注册到运行时。 */
	enabled?: boolean;
	/** true 表示沿用 Pi 内置模型目录，models 为空也不覆盖。 */
	useBuiltinModels?: boolean;
	createdAt: number;
	updatedAt: number;
}

export interface ProviderModelOption extends ProviderModelRecord {
	/** 远程 /models 返回的展示名，没有就和 id 相同。 */
	name: string;
}

export interface ProviderCard {
	id: string;
	name: string;
	kind: 'builtin' | 'custom';
	api?: string;
	apis: string[];
	baseUrl?: string;
	apiKeyEnv?: string;
	auth: {
		configured: boolean;
		source?: string;
		label?: string;
	};
	/** 当前凭证下可用模型数；内置供应商取可用目录，自定义取已保存列表。 */
	modelCount: number;
	modelTotal: number;
	/** 内置供应商恒为启用；自定义供应商可以保留配置但停用。 */
	enabled?: boolean;
	/** 自定义供应商的已保存模型；编辑表单直接回填。 */
	models?: ProviderModelOption[];
}

const CONFIG_PATH = process.env.PI_PROVIDER_CONFIG ?? join(RUNTIME_DIR, 'providers.json');

/**
 * 模型没有声明上下文窗口 / 最大输出时的运行时兜底。
 * 注意：这只是「占位默认」，不是模型的真实能力 —— 设置页会把它显示为
 * 「未声明（运行时默认 128k / 16k）」，用户可以在模型行里改成真实值。
 */
export const FALLBACK_CONTEXT_WINDOW = 128_000;
export const FALLBACK_MAX_TOKENS = 16_384;

/** 保存时的合法范围：上下文窗口 1k–10M tokens，最大输出 1–1M tokens。 */
const CONTEXT_WINDOW_MIN = 1_000;
const CONTEXT_WINDOW_MAX = 10_000_000;
const MAX_TOKENS_MIN = 1;
const MAX_TOKENS_MAX = 1_000_000;

const CONTEXT_WINDOW_KEYS = ['contextWindow', 'context_window', 'context_length', 'max_context_length', 'max_input_tokens'];
const MAX_TOKENS_KEYS = ['maxTokens', 'max_output_tokens', 'output_token_limit'];

const API_SET = new Set<string>(PROVIDER_APIS);
const registered = new Set<string>();
let initialised = false;
let initialising: Promise<void> | undefined;

export class ProviderError extends Error {}

function fail(message: string): never {
	throw new ProviderError(message);
}

function unique<T>(items: T[]): T[] {
	return [...new Set(items)];
}

function normalizeApi(value: unknown): ProviderApi {
	const api = String(value ?? '').trim();
	if (!API_SET.has(api)) {
		fail(`不支持的 API 协议：${api || '（空）'}。可选：${PROVIDER_APIS.join('、')}`);
	}
	return api as ProviderApi;
}

/** 用户可能直接粘贴了完整的 chat 端点；保存前裁回 base URL。 */
function normalizeBaseUrl(value: unknown, api: ProviderApi): string {
	let base = String(value ?? '').trim();
	if (!base) fail('Base URL 不能为空');
	if (!/^https?:\/\//i.test(base)) fail('Base URL 需要以 http:// 或 https:// 开头');
	try {
		new URL(base);
	} catch {
		fail('Base URL 格式不正确');
	}
	base = base.replace(/\/+$/, '');
	if (api === 'google-generative-ai') {
		base = base.replace(/\/models$/i, '');
	} else {
		base = base.replace(/\/(?:chat\/completions|responses|messages)$/i, '');
	}
	return base.replace(/\/+$/, '');
}

function normalizeEnvName(value: unknown): string {
	const name = String(value ?? '').trim();
	if (!name) fail('API Key 环境变量名不能为空');
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
		fail('API Key 环境变量名只能包含字母、数字和下划线，且不能以数字开头');
	}
	return name;
}

function normalizeProviderId(value: unknown): string {
	const id = String(value ?? '')
		.trim()
		.toLowerCase();
	if (!id) fail('供应商 ID 不能为空');
	if (!/^[a-z0-9][a-z0-9._-]{0,47}$/.test(id)) {
		fail('供应商 ID 只能使用小写字母、数字、点、下划线和短横线（最长 48 字符）');
	}
	return id;
}

function toNumber(value: unknown): number | undefined {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function toBoolean(value: unknown): boolean | undefined {
	return typeof value === 'boolean' ? value : undefined;
}

/** 按别名顺序取第一个「有值」的原始字段（空串 / null / undefined 视为未提供）。 */
function pickRawField(item: any, keys: string[]): unknown {
	for (const key of keys) {
		const value = item?.[key];
		if (value !== undefined && value !== null && String(value).trim() !== '') return value;
	}
	return undefined;
}

/**
 * 保存路径专用校验：提供了就必须是范围内的正整数；没提供（undefined）= 未声明。
 * 读旧配置的路径不走这里 —— 那边宽容丢弃坏值，不能让一条坏数据把整个供应商吞掉。
 */
function normalizeModelLimitStrict(raw: unknown, label: string, min: number, max: number): number | undefined {
	if (raw === undefined) return undefined;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < min || n > max) {
		fail(`${label}需要 ${min}–${max} 之间的正整数（收到：${String(raw).slice(0, 40)}）`);
	}
	return n;
}
/** 尽量识别各家 /models 的能力字段；没有声明就留给用户在设置页手动指定。 */
function remoteCapabilities(item: any): Pick<ProviderModelRecord, 'reasoning' | 'supportsImages'> {
	const reasoning =
		toBoolean(item?.reasoning) ??
		toBoolean(item?.supports_reasoning) ??
		toBoolean(item?.capabilities?.reasoning) ??
		toBoolean(item?.capabilities?.thinking);
	const inputs =
		item?.input ??
		item?.inputs ??
		item?.input_modalities ??
		item?.modalities?.input ??
		item?.architecture?.input_modalities;
	const supportsImages =
		toBoolean(item?.supportsImages) ??
		toBoolean(item?.supports_images) ??
		toBoolean(item?.supportsVision) ??
		toBoolean(item?.supports_vision) ??
		toBoolean(item?.vision) ??
		toBoolean(item?.capabilities?.vision) ??
		(Array.isArray(inputs) && inputs.some((input) => String(input).toLowerCase() === 'image') ? true : undefined);
	return { ...(reasoning !== undefined ? { reasoning } : {}), ...(supportsImages !== undefined ? { supportsImages } : {}) };
}

/** strict=true 用于保存路径（校验并报错）；缺省宽松，用于读取旧 providers.json。 */
function normalizeModels(value: unknown, strict = false): ProviderModelRecord[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const models: ProviderModelRecord[] = [];
	for (const input of value) {
		const item = typeof input === 'string' ? { id: input } : input && typeof input === 'object' ? (input as any) : null;
		if (!item) continue;
		const id = String(item.id ?? item.model ?? '').trim();
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const name = String(item.name ?? item.displayName ?? item.display_name ?? '').trim();
		const model: ProviderModelRecord = { id };
		if (name && name !== id) model.name = name;
		const contextWindow = strict
			? normalizeModelLimitStrict(pickRawField(item, CONTEXT_WINDOW_KEYS), '上下文窗口', CONTEXT_WINDOW_MIN, CONTEXT_WINDOW_MAX)
			: toNumber(pickRawField(item, CONTEXT_WINDOW_KEYS));
		if (contextWindow) model.contextWindow = contextWindow;
		const maxTokens = strict
			? normalizeModelLimitStrict(pickRawField(item, MAX_TOKENS_KEYS), '最大输出 tokens', MAX_TOKENS_MIN, MAX_TOKENS_MAX)
			: toNumber(pickRawField(item, MAX_TOKENS_KEYS));
		if (maxTokens) model.maxTokens = maxTokens;
		Object.assign(model, remoteCapabilities(item));
		models.push(model);
	}
	return models;
}

function normalizeRecord(value: unknown): CustomProviderRecord | null {
	try {
		if (!value || typeof value !== 'object') return null;
		const input = value as any;
		const api = normalizeApi(input.api);
		const id = normalizeProviderId(input.id);
		const models = normalizeModels(input.models);
		return {
			id,
			name: String(input.name ?? '').trim() || id,
			api,
			baseUrl: normalizeBaseUrl(input.baseUrl, api),
			apiKeyEnv: normalizeEnvName(input.apiKeyEnv),
			models,
			enabled: input.enabled !== false,
			// 兼容旧配置：以前保存时必须有模型；空模型列表只可能是内置目录模式。
			useBuiltinModels: models.length ? false : input.useBuiltinModels !== false,
			createdAt: toNumber(input.createdAt) ?? Date.now(),
			updatedAt: toNumber(input.updatedAt) ?? Date.now(),
		};
	} catch {
		return null;
	}
}

async function readConfig(): Promise<CustomProviderRecord[]> {
	try {
		const raw = await readFile(CONFIG_PATH, 'utf8');
		const parsed = JSON.parse(raw);
		const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.providers) ? parsed.providers : [];
		const seen = new Set<string>();
		const records: CustomProviderRecord[] = [];
		for (const item of list) {
			const record = normalizeRecord(item);
			if (!record || seen.has(record.id)) continue;
			seen.add(record.id);
			records.push(record);
		}
		return records;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
		process.stderr.write(`[providers] 读取 ${CONFIG_PATH} 失败：${error instanceof Error ? error.message : String(error)}\n`);
		return [];
	}
}

let configWriteSeq = 0;

async function writeConfig(records: CustomProviderRecord[]): Promise<void> {
	await mkdir(dirname(CONFIG_PATH), { recursive: true });
	const tmp = `${CONFIG_PATH}.${process.pid}.${++configWriteSeq}.tmp`;
	await writeFile(
		tmp,
		JSON.stringify({ version: 1, providers: records }, null, 2) + '\n',
		'utf8',
	);
	await rename(tmp, CONFIG_PATH);
}

let configMutation: Promise<void> = Promise.resolve();

/**
 * providers.json 的读-改-写串行化：不同卡片并发刷新或与保存/启停/删除同时发生时，
 * 拿到锁后必须重读最新配置再合并，避免各自持有旧快照相互覆盖。
 * 网络探测放在锁外执行，不能占着配置锁等远端。
 */
function withConfigLock<T>(task: () => Promise<T>): Promise<T> {
	const run = configMutation.then(task, task);
	configMutation = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

/** 导出给门禁回归（scripts/check-provider-models.mjs）钉住兜底常量与透传行为。 */
export function toRuntimeConfig(record: CustomProviderRecord) {
	return {
		name: record.name,
		baseUrl: record.baseUrl,
		api: record.api,
		// Pi 会在请求时解析 $NAME；文件里永远不出现真实 key。
		apiKey: `$${record.apiKeyEnv}`,
		// 常用供应商不拉模型时沿用 Pi 内置目录；只有用户主动拉取/勾选后才覆盖。
		...(record.models.length
			? {
					models: record.models.map((model) => ({
						id: model.id,
						name: model.name ?? model.id,
						input: model.supportsImages ? (['text', 'image'] as ('text' | 'image')[]) : (['text'] as ('text' | 'image')[]),
						// 兜底常量不是模型真实值，只是运行时占位；用户可在设置页改。
						contextWindow: model.contextWindow ?? FALLBACK_CONTEXT_WINDOW,
						maxTokens: model.maxTokens ?? FALLBACK_MAX_TOKENS,
						reasoning: Boolean(model.reasoning),
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					})),
				}
			: {}),
	};
}

async function registerRecord(record: CustomProviderRecord): Promise<void> {
	const runtime = await getRuntime();
	runtime.registerProvider(record.id, toRuntimeConfig(record));
	registered.add(record.id);
	// registerProvider 自己会异步刷新；这里再等一次，让紧接着的 /api/models 立刻拿到新目录。
	await runtime.refresh({ allowNetwork: false, providers: [record.id] }).catch(() => {});
}

async function unregisterRecord(id: string): Promise<void> {
	const runtime = await getRuntime();
	runtime.unregisterProvider(id);
	registered.delete(id);
}

async function syncRecords(records: CustomProviderRecord[]): Promise<void> {
	const wanted = new Set(records.filter((record) => record.enabled !== false).map((record) => record.id));
	for (const id of [...registered]) {
		if (!wanted.has(id)) await unregisterRecord(id);
	}
	for (const record of records) {
		if (record.enabled === false) continue;
		try {
			await registerRecord(record);
		} catch (error) {
			// 单条配置坏掉时跳过它，其它供应商仍然可用。
			process.stderr.write(
				`[providers] 注册 ${record.id} 失败：${error instanceof Error ? error.message : String(error)}\n`,
			);
		}
	}
}

/** 启动时调用一次；并发调用共享同一个初始化 Promise。 */
export async function initCustomProviders(): Promise<void> {
	if (initialised) return;
	initialising ??= (async () => {
		try {
			const records = await readConfig();
			await syncRecords(records);
			initialised = true;
			if (records.length) {
				process.stdout.write(`[providers] loaded ${records.length} custom provider(s) from ${CONFIG_PATH}\n`);
			}
		} finally {
			initialising = undefined;
		}
	})();
	return initialising;
}

export async function listProviders(): Promise<ProviderCard[]> {
	await initCustomProviders();
	const runtime = await getRuntime();
	// 刷新一次可用目录，保证卡片上的「已配置 / 模型数」与 /api/models 一致。
	await runtime.getAvailable().catch(() => {});
	const available = runtime.getAvailableSnapshot?.() ?? [];
	const counts = new Map<string, number>();
	for (const model of available) counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);

	const records = await readConfig();
	const recordById = new Map(records.map((record) => [record.id, record]));
	const providers = runtime.getProviders();
	const providerIds = new Set(providers.map((provider) => provider.id));
	const cards: ProviderCard[] = [];

	for (const provider of providers) {
		const record = recordById.get(provider.id);
		if (!record && !runtime.hasConfiguredAuth(provider.id)) continue;
		const providerModels = runtime.getModels(provider.id) ?? [];
		const apis = unique<string>(
			providerModels
				.map((model: any) => String(model.api ?? ''))
				.filter(Boolean),
		);
		const status = runtime.getProviderAuthStatus(provider.id);
		cards.push({
			id: provider.id,
			name: record?.name || provider.name || provider.id,
			kind: record ? 'custom' : 'builtin',
			api: record?.api ?? (apis.length === 1 ? apis[0] : undefined),
			apis,
			baseUrl: record?.baseUrl || provider.baseUrl || '',
			apiKeyEnv: record?.apiKeyEnv,
			auth: {
				configured: Boolean(status?.configured),
				source: status?.source,
				label: status?.label,
			},
			modelCount: record?.models.length
				? record.models.length
				: (counts.get(provider.id) ?? 0),
			modelTotal: providerModels.length,
			enabled: record ? record.enabled !== false : true,
			models: record?.models.map((model) => ({ ...model, name: model.name ?? model.id })),
		});
	}

	// 停用的自定义供应商不会注册到 runtime，但卡片仍要显示，方便重新启用。
	for (const record of records) {
		if (providerIds.has(record.id)) continue;
		const configured = Boolean(await resolveSecret(record.apiKeyEnv));
		cards.push({
			id: record.id,
			name: record.name,
			kind: 'custom',
			api: record.api,
			apis: [record.api],
			baseUrl: record.baseUrl,
			apiKeyEnv: record.apiKeyEnv,
			auth: {
				configured,
				source: configured ? 'environment' : undefined,
				label: record.apiKeyEnv,
			},
			modelCount: record.models.length,
			modelTotal: record.models.length,
			enabled: false,
			models: record.models.map((model) => ({ ...model, name: model.name ?? model.id })),
		});
	}

	cards.sort((a, b) => {
		if (a.kind !== b.kind) return a.kind === 'custom' ? -1 : 1;
		if ((a.enabled === false) !== (b.enabled === false)) return a.enabled === false ? 1 : -1;
		return a.name.localeCompare(b.name, 'zh-Hans-CN');
	});
	return cards;
}

export async function saveCustomProvider(input: unknown): Promise<{ provider: CustomProviderRecord; providers: ProviderCard[] }> {
	await initCustomProviders();
	if (!input || typeof input !== 'object') fail('供应商配置不能为空');
	const body = input as any;
	const id = normalizeProviderId(body.id);
	const runtime = await getRuntime();
	const api = normalizeApi(body.api);
	const models = normalizeModels(body.models, true);

	const record = await withConfigLock(async () => {
		const records = await readConfig();
		const index = records.findIndex((item) => item.id === id);
		const existing = index >= 0 ? records[index] : undefined;
		const registeredIds = new Set(runtime.getRegisteredProviderIds());
		const hasBuiltinCatalog =
			runtime.getProviders().some((provider) => provider.id === id) && !registeredIds.has(id);
		const inheritBuiltinModels =
			!models.length && (hasBuiltinCatalog || Boolean(existing?.useBuiltinModels));
		if (!models.length && !inheritBuiltinModels) {
			fail('自定义供应商至少需要一个模型：请先获取模型列表并勾选，或手动添加模型 ID');
		}

		const now = Date.now();
		const nextRecord: CustomProviderRecord = {
			id,
			name: String(body.name ?? '').trim() || id,
			api,
			baseUrl: normalizeBaseUrl(body.baseUrl, api),
			apiKeyEnv: normalizeEnvName(body.apiKeyEnv),
			models,
			enabled: body.enabled === undefined ? (existing?.enabled ?? true) : body.enabled !== false,
			useBuiltinModels: inheritBuiltinModels,
			createdAt: index >= 0 ? existing!.createdAt : now,
			updatedAt: now,
		};

		if (index >= 0) records[index] = nextRecord;
		else records.push(nextRecord);
		await writeConfig(records);
		// 编辑一个已停用的供应商时，保存配置不能把它偷偷重新注册。
		if (nextRecord.enabled !== false) await registerRecord(nextRecord);
		else await unregisterRecord(nextRecord.id);
		return nextRecord;
	});
	return { provider: record, providers: await listProviders() };
}

export async function deleteCustomProvider(id: unknown): Promise<ProviderCard[]> {
	await initCustomProviders();
	const providerId = normalizeProviderId(id);
	await withConfigLock(async () => {
		const records = await readConfig();
		const next = records.filter((record) => record.id !== providerId);
		if (next.length === records.length) fail(`自定义供应商「${providerId}」不存在`);
		await writeConfig(next);
		await unregisterRecord(providerId);
	});
	return listProviders();
}

export async function setCustomProviderEnabled(id: unknown, enabled: unknown): Promise<ProviderCard[]> {
	await initCustomProviders();
	const providerId = normalizeProviderId(id);
	await withConfigLock(async () => {
		const records = await readConfig();
		const record = records.find((item) => item.id === providerId);
		if (!record) fail(`自定义供应商「${providerId}」不存在`);
		const next = enabled !== false;
		if (record.enabled === next) return;
		record.enabled = next;
		record.updatedAt = Date.now();
		await writeConfig(records);
		if (next) await registerRecord(record);
		else await unregisterRecord(providerId);
	});
	return listProviders();
}

/** 配额探测需要拿到自定义供应商的环境变量名和 Base URL。 */
export async function getCustomProviderRecord(id: string): Promise<CustomProviderRecord | undefined> {
	await initCustomProviders();
	const records = await readConfig();
	return records.find((record) => record.id === id);
}

/* ------------------------------------------------------------------ *
 * 连通性测试 / 拉取远程模型列表
 * ------------------------------------------------------------------ */

interface ConnectionInput {
	api: ProviderApi;
	baseUrl: string;
	apiKeyEnv: string;
}

function connectionInput(input: unknown): ConnectionInput {
	if (!input || typeof input !== 'object') fail('连接配置不能为空');
	const body = input as any;
	const api = normalizeApi(body.api);
	return {
		api,
		baseUrl: normalizeBaseUrl(body.baseUrl, api),
		apiKeyEnv: normalizeEnvName(body.apiKeyEnv),
	};
}

async function resolveEnvKey(name: string): Promise<string> {
	const key = await resolveSecret(name);
	if (!key) {
		fail(`服务进程里没有环境变量 ${name}。请在「设置 → 凭据」新增同名 env 层凭据，或把它加入 .env / docker compose 环境。`);
	}
	return key;
}

function candidateModelUrls(baseUrl: string, api: ProviderApi): string[] {
	const urls = [`${baseUrl}/models`];
	if (!/\/v\d+[a-z]*$/i.test(baseUrl)) {
		urls.push(`${baseUrl}/v1/models`);
		if (api === 'google-generative-ai') urls.push(`${baseUrl}/v1beta/models`);
	}
	return unique(urls);
}

function authHeaderVariants(api: ProviderApi, key: string): Array<Record<string, string>> {
	if (api === 'anthropic-messages') {
		return [
			{ 'x-api-key': key, 'anthropic-version': '2023-06-01' },
			// 很多 Anthropic 兼容网关实际走 Bearer；第一组失败后再试一次。
			{ authorization: `Bearer ${key}`, 'anthropic-version': '2023-06-01' },
		];
	}
	if (api === 'google-generative-ai') {
		return [{ 'x-goog-api-key': key }, { authorization: `Bearer ${key}` }];
	}
	return [
		{ authorization: `Bearer ${key}` },
		// Azure / 部分兼容网关用 api-key。
		{ 'api-key': key },
	];
}

function errorMessage(json: any, text: string, status: number): string {
	const message =
		json?.error?.message ??
		json?.error?.type ??
		json?.message ??
		(typeof json?.error === 'string' ? json.error : '');
	const detail = String(message || text || '').replace(/\s+/g, ' ').slice(0, 280);
	return `HTTP ${status}${detail ? `：${detail}` : ''}`;
}

function extractItems(json: any): any[] {
	if (Array.isArray(json)) return json;
	if (Array.isArray(json?.data)) return json.data;
	if (Array.isArray(json?.models)) return json.models;
	if (Array.isArray(json?.items)) return json.items;
	return [];
}

function normalizeRemoteModels(items: any[], api: ProviderApi): ProviderModelOption[] {
	const out = new Map<string, ProviderModelOption>();
	for (const item of items) {
		const raw = typeof item === 'string' ? item : String(item?.id ?? item?.name ?? item?.model ?? '').trim();
		if (!raw) continue;
		let id = raw;
		// Gemini 返回 models/gemini-2.5-pro，配置里用不带前缀的 id。
		if (api === 'google-generative-ai') id = id.replace(/^models\//, '');
		if (!id || out.has(id)) continue;
		const name = String(item?.displayName ?? item?.display_name ?? item?.name ?? id).trim() || id;
		const contextWindow = toNumber(
			item?.contextWindow ??
				item?.context_window ??
				item?.context_length ??
				item?.max_context_length ??
				item?.max_input_tokens ??
				item?.input_token_limit,
		);
		const maxTokens = toNumber(item?.maxTokens ?? item?.max_output_tokens ?? item?.output_token_limit);
		const option: ProviderModelOption = { id, name };
		if (contextWindow) option.contextWindow = contextWindow;
		if (maxTokens) option.maxTokens = maxTokens;
		Object.assign(option, remoteCapabilities(item));
		out.set(id, option);
	}
	return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

async function requestModels(
	endpoint: string,
	api: ProviderApi,
	headers: Record<string, string>,
): Promise<{ models: ProviderModelOption[]; endpoint: string }> {
	const request = async (url: string) => {
		const signal = AbortSignal.timeout(15_000);
		const res = await fetch(url, {
			headers: { accept: 'application/json', ...headers },
			signal,
		});
		const text = await res.text();
		let json: any = null;
		try {
			json = text ? JSON.parse(text) : null;
		} catch {
			/* 非 JSON 错误体，下面用纯文本展示 */
		}
		if (!res.ok) throw new Error(errorMessage(json, text, res.status));
		return { json, url };
	};

	let { json, url } = await request(endpoint);
	const items = [...extractItems(json)];

	// Anthropic /models 默认只返回一页；按 has_more + last_id 继续翻。
	if (api === 'anthropic-messages') {
		let lastId = String(json?.last_id ?? '').trim();
		let more = Boolean(json?.has_more);
		for (let page = 0; more && lastId && page < 10; page++) {
			const next = new URL(url);
			next.searchParams.set('after_id', lastId);
			const result = await request(next.toString());
			json = result.json;
			url = result.url;
			items.push(...extractItems(json));
			more = Boolean(json?.has_more);
			lastId = String(json?.last_id ?? '').trim();
		}
	}

	return { models: normalizeRemoteModels(items, api), endpoint: url };
}

async function discoverModels(input: unknown): Promise<{
	models: ProviderModelOption[];
	endpoint: string;
	envVar: string;
	latencyMs: number;
}> {
	const config = connectionInput(input);
	const key = await resolveEnvKey(config.apiKeyEnv);
	const started = Date.now();
	const candidates = candidateModelUrls(config.baseUrl, config.api);
	const headers = authHeaderVariants(config.api, key);
	let lastError: unknown;

	for (const endpoint of candidates) {
		for (const variant of headers) {
			try {
				const result = await requestModels(endpoint, config.api, variant);
				return {
					...result,
					envVar: config.apiKeyEnv,
					latencyMs: Date.now() - started,
				};
			} catch (error) {
				lastError = error;
			}
		}
	}

	const message = lastError instanceof Error ? lastError.message : String(lastError);
	throw new ProviderError(
		`连接失败（${config.baseUrl}）：${message}。请检查地址、协议和环境变量 ${config.apiKeyEnv}。`,
	);
}

export async function fetchProviderModels(input: unknown) {
	const result = await discoverModels(input);
	return {
		ok: true as const,
		...result,
	};
}

/* ------------------------------------------------------------------ *
 * 手动刷新供应商远端模型
 * ------------------------------------------------------------------ */

export interface ProviderModelsRefreshResult {
	ok: boolean;
	providerId: string;
	kind?: 'builtin' | 'custom';
	/** 本次新增并已启用的模型 ID。 */
	added: string[];
	/** 刷新后的模型总数（失败时为保留的旧总数）。 */
	total: number;
	endpoint?: string;
	error?: string;
}

const refreshingModels = new Map<string, Promise<ProviderModelsRefreshResult>>();

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** 把远端模型条目转成持久化形状；远端未声明的能力/限制不凭空补值。 */
function storedModelFromRemote(model: ProviderModelOption): ProviderModelRecord {
	const stored: ProviderModelRecord = { id: model.id };
	if (model.name && model.name !== model.id) stored.name = model.name;
	if (model.contextWindow) stored.contextWindow = model.contextWindow;
	if (model.maxTokens) stored.maxTokens = model.maxTokens;
	if (model.reasoning !== undefined) stored.reasoning = model.reasoning;
	if (model.supportsImages !== undefined) stored.supportsImages = model.supportsImages;
	return stored;
}

/** 把运行时里的内置模型（含能力/限制）转成可持久化的模型记录。 */
function runtimeModelToRecord(model: any): ProviderModelRecord | null {
	const id = String(model?.id ?? '').trim();
	if (!id) return null;
	const stored: ProviderModelRecord = { id };
	const name = String(model?.name ?? '').trim();
	if (name && name !== id) stored.name = name;
	const contextWindow = toNumber(model?.contextWindow);
	if (contextWindow) stored.contextWindow = contextWindow;
	const maxTokens = toNumber(model?.maxTokens);
	if (maxTokens) stored.maxTokens = maxTokens;
	const reasoning = toBoolean(model?.reasoning);
	if (reasoning !== undefined) stored.reasoning = reasoning;
	const supportsImages =
		toBoolean(model?.supportsImages) ??
		(Array.isArray(model?.input)
			? model.input.some((item: unknown) => String(item).toLowerCase() === 'image')
			: undefined);
	if (supportsImages !== undefined) stored.supportsImages = supportsImages;
	return stored;
}

async function refreshCustomProviderModels(record: CustomProviderRecord): Promise<ProviderModelsRefreshResult> {
	const providerId = record.id;
	let discovered: Awaited<ReturnType<typeof discoverModels>>;
	try {
		// 远端探测在配置锁之外执行，不能占着锁等网络。
		discovered = await discoverModels({
			api: record.api,
			baseUrl: record.baseUrl,
			apiKeyEnv: record.apiKeyEnv,
		});
	} catch (error) {
		const latest = await getCustomProviderRecord(providerId).catch(() => undefined);
		return {
			ok: false,
			providerId,
			kind: 'custom',
			added: [],
			total: latest?.models.length ?? record.models.length,
			error: describeError(error),
		};
	}

	try {
		return await withConfigLock(async () => {
			const records = await readConfig();
			const index = records.findIndex((item) => item.id === providerId);
			if (index < 0) {
				return {
					ok: false,
					providerId,
					kind: 'custom',
					added: [],
					total: record.models.length,
					error: `自定义供应商「${providerId}」不存在`,
				};
			}
			const target = records[index];
			if (target.enabled === false) {
				return {
					ok: false,
					providerId,
					kind: 'custom',
					added: [],
					total: target.models.length,
					error: '供应商已停用，跳过模型刷新',
				};
			}
			// 网络探测期间连接配置被改掉时，不能把旧地址的远端结果写进新配置。
			if (
				target.api !== record.api ||
				target.baseUrl !== record.baseUrl ||
				target.apiKeyEnv !== record.apiKeyEnv
			) {
				return {
					ok: false,
					providerId,
					kind: 'custom',
					added: [],
					total: target.models.length,
					error: '刷新期间供应商连接配置已变更，放弃本次远端模型结果',
				};
			}

			// useBuiltinModels（models=[]）沿用内置目录时，先把当前内置模型作为基线；
			// 否则远端不完整的 /models 会把继承目录里没返回的旧模型替掉。
			let baseModels = target.models;
			if (target.useBuiltinModels && baseModels.length === 0) {
				const runtime = await getRuntime();
				const seen = new Set<string>();
				const seeded: ProviderModelRecord[] = [];
				for (const model of runtime.getModels(providerId) ?? []) {
					const converted = runtimeModelToRecord(model);
					if (!converted || seen.has(converted.id)) continue;
					seen.add(converted.id);
					seeded.push(converted);
				}
				baseModels = seeded;
			}

			// 增量合并：已有模型（含内置继承基线与手动覆盖）原样保留，只追加远端新 ID。
			const existing = new Set(baseModels.map((model) => model.id));
			const additions = discovered.models.filter((model) => !existing.has(model.id)).map(storedModelFromRemote);
			if (!additions.length) {
				return {
					ok: true,
					providerId,
					kind: 'custom',
					added: [],
					total: baseModels.length,
					endpoint: discovered.endpoint,
				};
			}
			const added = additions.map((model) => model.id);
			target.models = [...baseModels, ...additions];
			target.useBuiltinModels = false;
			target.updatedAt = Date.now();
			await writeConfig(records);
			if (target.enabled !== false) {
				try {
					await registerRecord(target);
				} catch (error) {
					return {
						ok: false,
						providerId,
						kind: 'custom',
						added,
						total: target.models.length,
						endpoint: discovered.endpoint,
						error: `新模型已保存但注册到运行时失败：${describeError(error)}`,
					};
				}
			}
			return {
				ok: true,
				providerId,
				kind: 'custom',
				added,
				total: target.models.length,
				endpoint: discovered.endpoint,
			};
		});
	} catch (error) {
		const latest = await getCustomProviderRecord(providerId).catch(() => undefined);
		return {
			ok: false,
			providerId,
			kind: 'custom',
			added: [],
			total: latest?.models.length ?? record.models.length,
			error: describeError(error),
		};
	}
}

async function refreshBuiltinProviderModels(providerId: string): Promise<ProviderModelsRefreshResult> {
	const runtime = await getRuntime();
	const before = new Set((runtime.getModels(providerId) ?? []).map((model: any) => String(model.id)));
	try {
		const result = await refreshRuntimeProviderModels(providerId);
		const failure = result?.errors?.get(providerId);
		const models = runtime.getModels(providerId) ?? [];
		const added = models.map((model: any) => String(model.id)).filter((id: string) => !before.has(id));
		if (failure) {
			return {
				ok: false,
				providerId,
				kind: 'builtin',
				added,
				total: models.length,
				error: describeError(failure),
			};
		}
		return {
			ok: true,
			providerId,
			kind: 'builtin',
			added,
			total: models.length,
		};
	} catch (error) {
		const models = runtime.getModels(providerId) ?? [];
		return {
			ok: false,
			providerId,
			kind: 'builtin',
			added: [],
			total: models.length,
			error: describeError(error),
		};
	}
}

async function performRefreshProviderModels(providerId: string): Promise<ProviderModelsRefreshResult> {
	await initCustomProviders();
	const record = await getCustomProviderRecord(providerId);
	if (record) {
		if (record.enabled === false) {
			return {
				ok: false,
				providerId,
				kind: 'custom',
				added: [],
				total: record.models.length,
				error: '供应商已停用，跳过模型刷新',
			};
		}
		return refreshCustomProviderModels(record);
	}
	const runtime = await getRuntime();
	if (!runtime.getProvider(providerId)) {
		return { ok: false, providerId, added: [], total: 0, error: `供应商「${providerId}」不存在` };
	}
	return refreshBuiltinProviderModels(providerId);
}

/**
 * 刷新单个供应商的远端模型（手动触发；自动额度加载不会走这里）。
 *
 * - 内置：走 SDK 的真实运行时目录刷新，不建自定义配置；新模型随可用目录自动启用。
 * - 自定义：用保存的配置拉远端 /models，增量去重写回 providers.json；旧模型和手动覆盖保留。
 * - 同供应商并发刷新共享同一个 Promise；失败不写配置、不清空旧列表。
 */
export function refreshProviderModels(providerId: unknown): Promise<ProviderModelsRefreshResult> {
	const id = String(providerId ?? '').trim();
	if (!id) {
		return Promise.resolve({ ok: false, providerId: '', added: [], total: 0, error: '供应商 ID 不能为空' });
	}
	const running = refreshingModels.get(id);
	if (running) return running;
	let task: Promise<ProviderModelsRefreshResult>;
	const failure = performRefreshProviderModels(id).catch((error) => ({
		ok: false,
		providerId: id,
		added: [],
		total: 0,
		error: describeError(error),
	}));
	task = failure.finally(() => {
		if (refreshingModels.get(id) === task) refreshingModels.delete(id);
	});
	refreshingModels.set(id, task);
	return task;
}

export async function testProviderConnection(input: unknown) {
	const result = await discoverModels(input);
	return {
		ok: true as const,
		latencyMs: result.latencyMs,
		modelCount: result.models.length,
		endpoint: result.endpoint,
		envVar: result.envVar,
		models: result.models.slice(0, 5),
	};
}
