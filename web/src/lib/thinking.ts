import type { ModelInfo } from '@/lib/types';

/** 思考等级的中文短名；SDK 的档位见 pi-ai 的 THINKING_LEVEL_OPTIONS。 */
export const THINKING_LABELS: Record<string, string> = {
	off: '关闭',
	minimal: '极简',
	low: '低',
	medium: '中',
	high: '高',
	xhigh: '更高',
	max: '最高',
};

export function thinkingLabel(level: string, fallback = '思考'): string {
	return level ? THINKING_LABELS[level] ?? level : fallback;
}

/**
 * 当前可选的思考档位。
 *
 * 会话 stats 只有一档时不能直接当成“模型只有一档”：打开会话的第一帧是轻量快照，
 * 历史里没有 `thinking_level_change` 时只能给出占位值。这时退到所选模型的支持集合，
 * 让选择器在快照阶段也能用（真正的钳制仍在服务端）。
 */
export function effectiveThinkingLevels(levels: string[], model: ModelInfo | undefined): string[] {
	if (levels.length > 1) return levels;
	return model?.thinkingLevels?.length ? model.thinkingLevels : levels;
}

/** 还没建会话时，用模型声明的默认档位作为显示值与首条消息的提交值。 */
export function defaultThinkingLevel(model: ModelInfo | undefined): string {
	return model?.defaultThinking ?? model?.thinkingLevels?.[0] ?? '';
}
