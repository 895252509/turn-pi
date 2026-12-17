/** 内置应用命令；第三方模块通过 registerCommand() 注册自己的 / 行为。 */
import type { CommandDefinition } from './registry';
import type { ThemeMode } from '@/lib/theme';
import { effectiveThinkingLevels } from '@/lib/thinking';
import { archiveBlockedHint } from '@/lib/hub-status';
import type { ChatStore } from '@/lib/store';
import type { ModelInfo } from '@/lib/types';

const THINKING_ALIASES: Record<string, string> = {
	关: 'off',
	关闭: 'off',
	off: 'off',
	极简: 'minimal',
	minimal: 'minimal',
	低: 'low',
	low: 'low',
	中: 'medium',
	medium: 'medium',
	高: 'high',
	high: 'high',
	最高: 'max',
	max: 'max',
};

const THEME_ALIASES: Record<string, ThemeMode> = {
	dark: 'dark',
	深色: 'dark',
	light: 'light',
	浅色: 'light',
	system: 'system',
	跟随系统: 'system',
};

function usage(text: string): { kind: 'error'; message: string } {
	return { kind: 'error', message: text };
}

/** 当前会话在列表快照里的那一行：`busy` 用 store 的实时值，任务状态只能来自快照。 */
function currentSession(state: ChatStore): { busy: boolean; task: { status?: string | null; waitingFor?: { by?: string; action?: string; reason?: string | null; ref?: string | null } | null; interrupted?: boolean | null } | null } {
	const summary = state.sessions.find((item) => item.id === state.sessionId);
	return {
		busy: state.busy,
		task: summary?.taskId
			? { status: summary.taskStatus ?? null, waitingFor: summary.taskWaitingFor ?? null, interrupted: summary.taskInterrupted ?? null }
			: null,
	};
}

export const BUILTIN_COMMANDS: readonly CommandDefinition[] = [
	{
		name: 'compact',
		label: '压缩上下文',
		description: '压缩较早的对话历史，可附带说明',
		group: '会话',
		order: 10,
		argumentHint: '[说明]',
		available: (state) => Boolean(state.sessionId) && !state.busy && !state.compacting,
		run: async (ctx, args) => {
			if (!ctx.getState().sessionId) return usage('先开始一个会话再压缩');
			await ctx.getState().compact(args || undefined);
			return { kind: 'none' };
		},
	},
	{
		name: 'new',
		label: '新对话',
		description: '开始一个新的会话',
		group: '会话',
		order: 20,
		run: (ctx) => {
			if (ctx.getState().busy) return usage('生成中不能新建对话，先 /stop');
			ctx.getState().newChat();
			return { kind: 'done', toast: '已开始新对话' };
		},
	},
	{
		name: 'fork',
		label: '创建分支',
		description: '从当前会话 fork 到新会话',
		group: '会话',
		order: 30,
		available: (state) => Boolean(state.sessionId) && !state.busy,
		run: async (ctx) => {
			if (!ctx.getState().sessionId) return usage('先打开一个会话再 fork');
			await ctx.getState().forkCurrent();
			return { kind: 'none' };
		},
	},
	{
		name: 'archive',
		label: '归档会话',
		description: '归档当前会话，可在「已归档」中恢复',
		group: '会话',
		order: 40,
		// 归档保护：在跑、或会话挂着未落地的任务时不提供（与左侧列表同一个判据）。
		available: (state) => Boolean(state.sessionId) && !archiveBlockedHint(currentSession(state)),
		run: async (ctx) => {
			const state = ctx.getState();
			const sessionId = state.sessionId;
			if (!sessionId) return usage('当前没有可归档的会话');
			const blocked = archiveBlockedHint(currentSession(state));
			if (blocked) return usage(blocked);
			await state.archiveSession(sessionId, true);
			return { kind: 'none' };
		},
	},
	{
		name: 'stop',
		label: '停止生成',
		description: '中止当前正在生成的回答',
		group: '会话',
		order: 50,
		available: (state) => state.busy,
		run: async (ctx) => {
			if (!ctx.getState().busy) return usage('当前没有正在生成的回答');
			await ctx.getState().abort();
			return { kind: 'none' };
		},
	},
	{
		name: 'rename',
		label: '重命名会话',
		description: '修改当前会话名称',
		group: '会话',
		order: 60,
		argumentHint: '<名称>',
		mode: 'insert',
		available: (state) => Boolean(state.sessionId),
		run: async (ctx, args) => {
			if (!ctx.getState().sessionId) return usage('先打开一个会话再重命名');
			const name = args.trim();
			if (!name) return usage('用法：/rename <名称>');
			await ctx.getState().renameSession(name);
			return { kind: 'none' };
		},
	},
	{
		name: 'model',
		label: '切换模型',
		description: '打开模型选择器，可带搜索词',
		group: '模型',
		order: 10,
		argumentHint: '[关键词]',
		available: (state) => state.models.length > 1,
		run: (ctx, args) => {
			if (ctx.getState().models.length < 2) return usage('当前只有一个可用模型');
			ctx.openModelMenu(args.trim());
			return { kind: 'none' };
		},
	},
	{
		name: 'thinking',
		label: '思考等级',
		description: '打开思考等级选择器，或直接指定 level',
		group: '模型',
		order: 20,
		argumentHint: '[level]',
		available: (state) =>
			effectiveThinkingLevels(
				state.thinkingLevels,
				state.models.find((item: ModelInfo) => item.key === state.model),
			).length > 1,
		run: async (ctx, args) => {
			const state = ctx.getState();
			// 和选择器同一份档位：快照/新对话阶段退到模型声明的集合
			const levels = effectiveThinkingLevels(
				state.thinkingLevels,
				state.models.find((item: ModelInfo) => item.key === state.model),
			);
			if (levels.length <= 1) return usage('当前模型只有一档思考等级');
			const raw = args.trim().toLowerCase();
			if (!raw) {
				ctx.openThinkingMenu();
				return { kind: 'none' };
			}
			const level = THINKING_ALIASES[raw] ?? raw;
			if (!levels.includes(level)) {
				return usage(`未知思考等级：${args}；可选：${levels.join(' / ')}`);
			}
			await state.setThinking(level);
			return { kind: 'done', toast: `思考等级：${level}` };
		},
	},
	{
		name: 'notify',
		label: '完成提醒',
		description: '开关完成提醒',
		group: '界面',
		order: 10,
		run: async (ctx) => {
			await ctx.getState().toggleNotify();
			return { kind: 'none' };
		},
	},
	{
		name: 'theme',
		label: '切换主题',
		description: '设置深色 / 浅色 / 跟随系统',
		group: '界面',
		order: 20,
		argumentHint: '<dark|light|system>',
		run: (ctx, args) => {
			const mode = THEME_ALIASES[args.trim().toLowerCase()];
			if (!mode) return usage('用法：/theme <dark|light|system>');
			ctx.getState().setTheme(mode);
			return { kind: 'done', toast: `主题：${mode}` };
		},
	},
	{
		name: 'files',
		label: '打开文件栏',
		description: '展开右侧文件/预览面板',
		group: '界面',
		order: 30,
		run: (ctx) => {
			ctx.getState().openPanel();
			return { kind: 'none' };
		},
	},
	{
		name: 'help',
		label: '命令帮助',
		description: '查看输入框快捷键和命令提示',
		group: '帮助',
		order: 10,
		run: (ctx) => {
			ctx.toast('输入 / 查看命令；↑↓ 选择，Enter/Tab 确认，Esc 关闭；输入 @ 引用会话');
			return { kind: 'none' };
		},
	},
];
