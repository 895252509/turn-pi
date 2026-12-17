/**
 * 供应商配置的唯一读写入口（providers.json）。
 *
 * 为什么单独一个模块：`providers.ts` 需要 ModelRuntime 来注册/刷新，而
 * `model-runtime.ts` 的 `/api/models` 与模型校验又需要读内置启用/隐藏覆盖；
 * 两边互相 import 会成环。这里只依赖 paths.ts，不含运行时逻辑。
 *
 * 落盘结构（与旧配置兼容）：
 *   { version: 1, providers: CustomProviderRecord[], builtinOverrides: { [providerId]: BuiltinProviderOverride } }
 * 旧数组 / 只有 providers 的文件读入不报错（builtinOverrides 缺省为空）。
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { RUNTIME_DIR } from './paths.ts';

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

/** 内置供应商的持久覆盖：只保存启用开关与隐藏模型黑名单，不把内置转成自定义配置。 */
export interface BuiltinProviderOverride {
	enabled?: boolean;
	disabledModels?: string[];
	updatedAt?: number;
}

export interface ProviderConfigState {
	records: CustomProviderRecord[];
	builtinOverrides: Record<string, BuiltinProviderOverride>;
}

export const CONFIG_PATH = process.env.PI_PROVIDER_CONFIG ?? join(RUNTIME_DIR, 'providers.json');

export class ProviderError extends Error {}

export function fail(message: string): never {
	throw new ProviderError(message);
}

const API_SET = new Set<string>(PROVIDER_APIS);
const MODEL_ID_MAX = 200;

function unique<T>(items: T[]): T[] {
	return [...new Set(items)];
}

export function normalizeApi(value: unknown): ProviderApi {
	const api = String(value ?? '').trim();
	if (!API_SET.has(api)) {
		fail(`不支持的 API 协议：${api || '（空）'}。可选：${PROVIDER_APIS.join('、')}`);
	}
	return api as ProviderApi;
}

/** 用户可能直接粘贴了完整的 chat 端点；保存前裁回 base URL。 */
export function normalizeBaseUrl(value: unknown, api: ProviderApi): string {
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

export function normalizeEnvName(value: unknown): string {
	const name = String(value ?? '').trim();
	if (!name) fail('API Key 环境变量名不能为空');
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
		fail('API Key 环境变量名只能包含字母、数字和下划线，且不能以数字开头');
	}
	return name;
}

export function normalizeProviderId(value: unknown): string {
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
export function remoteCapabilities(item: any): Pick<ProviderModelRecord, 'reasoning' | 'supportsImages'> {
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
export function normalizeModels(value: unknown, strict = false): ProviderModelRecord[] {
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

/** 保存时的合法范围：上下文窗口 1k–10M tokens，最大输出 1–1M tokens。 */
const CONTEXT_WINDOW_MIN = 1_000;
const CONTEXT_WINDOW_MAX = 10_000_000;
const MAX_TOKENS_MIN = 1;
const MAX_TOKENS_MAX = 1_000_000;

const CONTEXT_WINDOW_KEYS = ['contextWindow', 'context_window', 'context_length', 'max_context_length', 'max_input_tokens'];
const MAX_TOKENS_KEYS = ['maxTokens', 'max_output_tokens', 'output_token_limit'];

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

/** 模型 ID 的轻量语法校验（允许斜杠 / 冒号 / @ 等真实目录字符，不允许空白与控制字符）。 */
export function isValidModelId(value: unknown): value is string {
	if (typeof value !== 'string') return false;
	if (!value || value.length > MODEL_ID_MAX) return false;
	if (value !== value.trim()) return false;
	return !/[\s\x00-\x1f\x7f]/.test(value);
}

/** 保存内置隐藏名单：必须是字符串数组，非数组 / 非法 ID 直接报错（不静默丢弃）。 */
export function normalizeDisabledModelsStrict(value: unknown): string[] {
	if (!Array.isArray(value)) fail('disabledModels 必须是字符串数组');
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		if (!isValidModelId(item)) {
			fail(`隐藏模型 ID 不合法：${String(item ?? '').slice(0, 60) || '（空）'}`);
		}
		if (!seen.has(item)) {
			seen.add(item);
			out.push(item);
		}
	}
	return out;
}

/** 读取路径宽容：坏掉的单条覆盖整条丢弃；数组里的坏元素过滤；不因一条脏数据吞掉整份配置。 */
function normalizeBuiltinOverridesRead(value: unknown): Record<string, BuiltinProviderOverride> {
	const out: Record<string, BuiltinProviderOverride> = {};
	if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
	for (const [rawId, raw] of Object.entries(value as Record<string, unknown>)) {
		let id: string;
		try {
			id = normalizeProviderId(rawId);
		} catch {
			continue;
		}
		if (id !== rawId) continue;
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
		const input = raw as Record<string, unknown>;
		if (input.enabled !== undefined && typeof input.enabled !== 'boolean') continue;
		if (input.disabledModels !== undefined && !Array.isArray(input.disabledModels)) continue;
		if (
			input.updatedAt !== undefined &&
			(typeof input.updatedAt !== 'number' || !Number.isFinite(input.updatedAt))
		) {
			continue;
		}
		const override: BuiltinProviderOverride = {};
		if (input.enabled !== undefined) override.enabled = input.enabled;
		if (Array.isArray(input.disabledModels)) {
			if (!input.disabledModels.every((item) => isValidModelId(item))) continue;
			override.disabledModels = [...new Set(input.disabledModels)];
		}
		if (input.updatedAt !== undefined) override.updatedAt = input.updatedAt as number;
		if (Object.keys(override).length) out[id] = override;
	}
	return out;
}

export async function readProviderConfig(): Promise<ProviderConfigState> {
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
		const builtinOverrides = Array.isArray(parsed) ? {} : normalizeBuiltinOverridesRead(parsed?.builtinOverrides);
		return { records, builtinOverrides };
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { records: [], builtinOverrides: {} };
		process.stderr.write(`[providers] 读取 ${CONFIG_PATH} 失败：${error instanceof Error ? error.message : String(error)}\n`);
		return { records: [], builtinOverrides: {} };
	}
}

let configWriteSeq = 0;

export async function writeProviderConfig(state: ProviderConfigState): Promise<void> {
	await mkdir(dirname(CONFIG_PATH), { recursive: true });
	const tmp = `${CONFIG_PATH}.${process.pid}.${++configWriteSeq}.tmp`;
	const payload = {
		version: 1,
		providers: state.records,
		builtinOverrides: state.builtinOverrides,
	};
	await writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
	await rename(tmp, CONFIG_PATH);
}

let configMutation: Promise<void> = Promise.resolve();

/**
 * providers.json 的读-改-写串行化：不同卡片并发刷新或与保存/启停/删除同时发生时，
 * 拿到锁后必须重读最新配置再合并，避免各自持有旧快照相互覆盖。
 * 网络探测放在锁外执行，不能占着配置锁等远端。
 */
export function withConfigLock<T>(task: () => Promise<T>): Promise<T> {
	const run = configMutation.then(task, task);
	configMutation = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

function customProviderRecord(state: ProviderConfigState, providerId: string): CustomProviderRecord | undefined {
	return state.records.find((record) => record.id === providerId);
}

/** 同 id 存在自定义记录时，内置覆盖不生效（自定义优先）。 */
export function hasCustomProviderRecord(state: ProviderConfigState, providerId: string): boolean {
	return Boolean(customProviderRecord(state, providerId));
}

export function isBuiltinOverrideActive(state: ProviderConfigState, providerId: string): boolean {
	return !hasCustomProviderRecord(state, providerId);
}

export function builtinProviderEnabled(state: ProviderConfigState, providerId: string): boolean {
	const record = customProviderRecord(state, providerId);
	if (record) return record.enabled !== false;
	return state.builtinOverrides[providerId]?.enabled !== false;
}

export function builtinDisabledModelSet(state: ProviderConfigState, providerId: string): Set<string> {
	if (!isBuiltinOverrideActive(state, providerId)) return new Set();
	const list = state.builtinOverrides[providerId]?.disabledModels;
	return new Set(Array.isArray(list) ? list : []);
}

/**
 * 某模型是否允许出现在选择器 / 新会话 / 切换里。
 * 同 id 自定义记录优先：custom 启用 → 抑制内置覆盖（custom 可见）；custom 停用 → 整家不可用，
 * 绝不回落到内置目录。只有不存在 custom 记录时才应用 builtinOverrides。
 */
export function isProviderModelVisible(state: ProviderConfigState, providerId: string, modelId: string): boolean {
	const record = customProviderRecord(state, providerId);
	if (record) return record.enabled !== false;
	const override = state.builtinOverrides[providerId];
	if (!override) return true;
	if (override.enabled === false) return false;
	return !(override.disabledModels ?? []).includes(modelId);
}

/** 被自定义/内置覆盖拦截时的清晰原因；放行返回 undefined。 */
export function modelBlockReason(state: ProviderConfigState, providerId: string, modelId: string): string | undefined {
	const record = customProviderRecord(state, providerId);
	if (record) return record.enabled === false ? '供应商已停用' : undefined;
	const override = state.builtinOverrides[providerId];
	if (!override) return undefined;
	if (override.enabled === false) return '供应商已停用';
	if ((override.disabledModels ?? []).includes(modelId)) return '模型已隐藏';
	return undefined;
}

export { unique };
