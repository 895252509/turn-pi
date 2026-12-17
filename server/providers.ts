/**
 * 自定义模型供应商。
 *
 * 这里只保存「怎么连」，不保存密钥本身：
 *   - apiKey 字段只记环境变量名，运行时交给 Pi 的 $NAME 插值去解析；
 *   - 供应商配置落在 runtime/providers.json，容器重建后仍然存在；
 *   - 保存/删除后立即注册到共享 ModelRuntime，新会话与 /api/models 都能看到。
 *
 * 持久化/锁与内置覆盖的读写统一在 provider-config.ts；这里只做运行时注册与 API 编排。
 */

import { getRuntime, refreshRuntimeProviderModels } from './model-runtime.ts';
import { resolveSecret } from './credentials.ts';
import {
	CONFIG_PATH,
	ProviderError,
	fail,
	normalizeApi,
	normalizeBaseUrl,
	normalizeEnvName,
	normalizeProviderId,
	normalizeModels,
	normalizeDisabledModelsStrict,
	readProviderConfig,
	writeProviderConfig,
	withConfigLock,
	remoteCapabilities,
	unique,
} from './provider-config.ts';
import type {
	CustomProviderRecord,
	ProviderApi,
	ProviderModelRecord,
} from './provider-config.ts';

export * from './provider-config.ts';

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
	/** 内置取当前勾选启用的模型数（整体停用也保留选择计数），自定义取已保存列表。 */
	modelCount: number;
	modelTotal: number;
	/** 内置/自定义都可以保留配置但停用；停用不改 kind。 */
	enabled?: boolean;
	/** 自定义的已保存模型、内置的完整模型目录；编辑页直接回填。 */
	models?: ProviderModelOption[];
	/** 内置供应商的隐藏模型黑名单（含暂时不在目录里的旧 ID）。 */
	disabledModels?: string[];
}

/**
 * 模型没有声明上下文窗口 / 最大输出时的运行时兜底。
 * 注意：这只是「占位默认」，不是模型的真实能力 —— 设置页会把它显示为
 * 「未声明（运行时默认 128k / 16k）」，用户可以在模型行里改成真实值。
 */
export const FALLBACK_CONTEXT_WINDOW = 128_000;
export const FALLBACK_MAX_TOKENS = 16_384;

function toNumber(value: unknown): number | undefined {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function toBoolean(value: unknown): boolean | undefined {
	return typeof value === 'boolean' ? value : undefined;
}

const registered = new Set<string>();
let initialised = false;
let initialising: Promise<void> | undefined;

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
			const state = await readProviderConfig();
			const records = state.records;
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

	const state = await readProviderConfig();
	const records = state.records;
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
		if (record) {
			cards.push({
				id: provider.id,
				name: record.name || provider.name || provider.id,
				kind: 'custom',
				api: record.api,
				apis,
				baseUrl: record.baseUrl || provider.baseUrl || '',
				apiKeyEnv: record.apiKeyEnv,
				auth: {
					configured: Boolean(status?.configured),
					source: status?.source,
					label: status?.label,
				},
				modelCount: record.models.length ? record.models.length : (counts.get(provider.id) ?? 0),
				modelTotal: providerModels.length,
				enabled: record.enabled !== false,
				models: record.models.map((model) => ({ ...model, name: model.name ?? model.id })),
			});
			continue;
		}
		const override = state.builtinOverrides[provider.id] ?? {};
		const disabledModels = Array.isArray(override.disabledModels) ? [...override.disabledModels] : [];
		const hidden = new Set(disabledModels);
		const catalog: ProviderModelOption[] = [];
		for (const model of providerModels) {
			const stored = runtimeModelToRecord(model);
			if (!stored) continue;
			catalog.push({ ...stored, name: stored.name ?? stored.id });
		}
		cards.push({
			id: provider.id,
			name: provider.name || provider.id,
			kind: 'builtin',
			api: apis.length === 1 ? apis[0] : undefined,
			apis,
			baseUrl: provider.baseUrl || '',
			auth: {
				configured: Boolean(status?.configured),
				source: status?.source,
				label: status?.label,
			},
			// 整体停用时仍保留选择计数（与自定义停用一致）；模型目录始终是完整目录。
			modelCount: catalog.filter((model) => !hidden.has(model.id)).length,
			modelTotal: providerModels.length,
			enabled: override.enabled !== false,
			models: catalog,
			disabledModels,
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
		const state = await readProviderConfig();
		const records = state.records;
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
		await writeProviderConfig(state);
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
		const state = await readProviderConfig();
		const next = state.records.filter((record) => record.id !== providerId);
		if (next.length === state.records.length) fail(`自定义供应商「${providerId}」不存在`);
		state.records = next;
		await writeProviderConfig(state);
		await unregisterRecord(providerId);
	});
	return listProviders();
}

/** 只切换自定义供应商（兼容旧调用）；内置供应商请走 setProviderEnabled。 */
export async function setCustomProviderEnabled(id: unknown, enabled: unknown): Promise<ProviderCard[]> {
	await initCustomProviders();
	const providerId = normalizeProviderId(id);
	await withConfigLock(async () => {
		const state = await readProviderConfig();
		const record = state.records.find((item) => item.id === providerId);
		if (!record) fail(`自定义供应商「${providerId}」不存在`);
		const next = enabled !== false;
		if (record.enabled === next) return;
		record.enabled = next;
		record.updatedAt = Date.now();
		await writeProviderConfig(state);
		if (next) await registerRecord(record);
		else await unregisterRecord(providerId);
	});
	return listProviders();
}

/**
 * 统一启用/停用：同 id 有自定义记录以自定义为准；否则作用于内置供应商的持久覆盖。
 * 停用内置只改 builtinOverrides，不建自定义记录，也不从运行时 unregister（保留凭据/目录）。
 */
export async function setProviderEnabled(id: unknown, enabled: unknown): Promise<ProviderCard[]> {
	await initCustomProviders();
	const providerId = normalizeProviderId(id);
	const next = enabled !== false;
	const runtime = await getRuntime();
	await withConfigLock(async () => {
		const state = await readProviderConfig();
		const record = state.records.find((item) => item.id === providerId);
		if (record) {
			if (record.enabled === next) return;
			record.enabled = next;
			record.updatedAt = Date.now();
			await writeProviderConfig(state);
			if (next) await registerRecord(record);
			else await unregisterRecord(providerId);
			return;
		}
		if (!runtime.getProvider(providerId)) fail(`供应商「${providerId}」不存在`);
		const prev = state.builtinOverrides[providerId] ?? {};
		if (prev.enabled === next) return;
		state.builtinOverrides[providerId] = { ...prev, enabled: next, updatedAt: Date.now() };
		await writeProviderConfig(state);
	});
	return listProviders();
}

/**
 * 保存内置供应商的隐藏模型黑名单（POST /api/providers/builtin）。
 * - 严格校验 disabledModels（非数组 / 非法 ID 报错且不落盘）；
 * - 新目录里的新模型默认启用（黑名单语义），旧名单里暂时不在目录的未知 ID 保留；
 * - 同 id 存在自定义记录时拒绝（以自定义记录为准）；
 * - 目录非空时至少保留一个启用模型，全部隐藏要完全停用请用启用开关。
 */
export async function saveBuiltinProviderConfig(input: unknown): Promise<{ ok: true; providers: ProviderCard[] }> {
	await initCustomProviders();
	if (!input || typeof input !== 'object') fail('内置供应商配置不能为空');
	const body = input as any;
	const id = normalizeProviderId(body.id);
	const requested = normalizeDisabledModelsStrict(body.disabledModels);
	const runtime = await getRuntime();
	if (!runtime.getProvider(id)) fail(`内置供应商「${id}」不存在`);

	await withConfigLock(async () => {
		const state = await readProviderConfig();
		if (state.records.some((record) => record.id === id)) {
			fail(`供应商「${id}」当前按自定义配置存在，请使用自定义供应商编辑；内置设置不生效`);
		}
		const catalog = (runtime.getModels(id) ?? []).map((model: any) => String(model.id ?? '')).filter(Boolean);
		if (!catalog.length) {
			fail(`内置供应商「${id}」的模型目录为空，无法保存启用设置；请先刷新模型列表`);
		}
		const catalogSet = new Set(catalog);
		const prev = state.builtinOverrides[id] ?? {};
		const oldDisabled = Array.isArray(prev.disabledModels) ? prev.disabledModels : [];
		const preservedUnknown = oldDisabled.filter((modelId) => !catalogSet.has(modelId));
		const disabledModels = [...new Set([...preservedUnknown, ...requested])];
		const hidden = new Set(disabledModels);
		const enabledCount = catalog.filter((modelId) => !hidden.has(modelId)).length;
		if (enabledCount < 1) {
			fail('至少需要保留一个启用的模型；要完全停用该供应商请使用启用开关');
		}
		state.builtinOverrides[id] = { ...prev, disabledModels, updatedAt: Date.now() };
		await writeProviderConfig(state);
	});
	return { ok: true, providers: await listProviders() };
}

/** 配额探测需要拿到自定义供应商的环境变量名和 Base URL。 */
export async function getCustomProviderRecord(id: string): Promise<CustomProviderRecord | undefined> {
	await initCustomProviders();
	const state = await readProviderConfig();
	return state.records.find((record) => record.id === id);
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
			const state = await readProviderConfig();
			const records = state.records;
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
			await writeProviderConfig(state);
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
