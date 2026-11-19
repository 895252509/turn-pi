/**
 * 模型运行时的唯一入口。
 *
 * 以前 `getRuntime` 住在 `chat.ts`（3399 行），于是 `providers.ts` / `quota.ts` /
 * `skill-market.ts` / `agents.ts` 为了拿一个 ModelRuntime，被动拉进整个会话层依赖。
 * 这是 `agents.ts ⇄ chat.ts` 环的一半成因。
 */
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { clampThinkingLevel, getSupportedThinkingLevels } from '@earendil-works/pi-ai/compat';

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

export async function listModels(): Promise<ModelInfo[]> {
	const runtime = await getRuntime();
	const models = await runtime.getAvailable();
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
