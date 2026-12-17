/**
 * 模型运行时的唯一入口。
 *
 * 以前 `getRuntime` 住在 `chat.ts`（3399 行），于是 `providers.ts` / `quota.ts` /
 * `skill-market.ts` / `agents.ts` 为了拿一个 ModelRuntime，被动拉进整个会话层依赖。
 * 这是 `agents.ts ⇄ chat.ts` 环的一半成因。
 */
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { clampThinkingLevel, getSupportedThinkingLevels } from '@earendil-works/pi-ai/compat';
import {
	readProviderConfig,
	isProviderModelVisible,
	modelBlockReason,
} from './provider-config.ts';

let runtimePromise: Promise<any> | undefined;

/** 全进程共用一个 ModelRuntime：模型目录/凭据只需加载一次。 */
export function getRuntime(): Promise<any> {
	runtimePromise ??= ModelRuntime.create();
	return runtimePromise;
}

export interface ModelInfo {
	key: string;
	provider: string;
	id: string;
	name: string;
	contextWindow: number;
	reasoning: boolean;
	supportsImages: boolean;
	/** 这个模型支持的思考等级（非 reasoning 模型只有 off）。前端在还没建会话时靠它决定选择器可用状态。 */
	thinkingLevels: string[];
	/** 没显式选择时会话会用的等级（模型钳制后的 SDK 默认值）。 */
	defaultThinking: string;
}

/**
 * 手动刷新某个内置供应商的远端模型目录。
 *
 * 本地 SDK 的 `Models.refresh` 支持 `allowNetwork` / `providers` / `force`：
 *   - `allowNetwork: true` 才会真正发起目录请求，不会只重读 models-store 缓存；
 *   - `providers: [providerId]` 只刷新目标供应商，不碰其它供应商；
 *   - `force: true` 跳过内置目录的新鲜度窗口，手动刷新不必等缓存过期。
 * 内置供应商仍是原来的内置 provider（不转成自定义配置）。
 */
export async function refreshRuntimeProviderModels(providerId: string) {
	const runtime = await getRuntime();
	return runtime.refresh({ allowNetwork: true, providers: [providerId], force: true });
}

/**
 * 被内置供应商的启用/隐藏覆盖拦截时的原因；自定义记录同 id 时覆盖不生效。
 * 返回 undefined 表示可见。底层 runtime 的完整目录不裁剪（编辑页和刷新仍要看到全量）。
 */
export async function modelBlockedReason(providerId: string, modelId: string): Promise<string | undefined> {
	const state = await readProviderConfig();
	return modelBlockReason(state, providerId, modelId);
}

/** 当前可见的运行时模型对象（/api/models、skill-market 回退等共用一份过滤）。 */
export async function allowedRuntimeModels(): Promise<any[]> {
	const runtime = await getRuntime();
	const state = await readProviderConfig();
	const models = await runtime.getAvailable();
	return models.filter((m: any) => isProviderModelVisible(state, String(m.provider ?? ''), String(m.id ?? '')));
}

export async function listModels(): Promise<ModelInfo[]> {
	const models = await allowedRuntimeModels();
	return models
		.map((m: any) => ({
			key: `${m.provider}/${m.id}`,
			provider: m.provider,
			id: m.id,
			name: m.name ?? m.id,
			contextWindow: m.contextWindow ?? 0,
			reasoning: Boolean(m.reasoning),
			supportsImages: Array.isArray(m.input) && m.input.includes('image'),
			thinkingLevels: getSupportedThinkingLevels(m),
			// 和 SDK 的 DEFAULT_THINKING_LEVEL 对齐；模型不支持时 getSupportedThinkingLevels 会把它钳到可用档。
			defaultThinking: clampThinkingLevel(m, 'medium'),
		}))
		.sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
}
