/**
 * 历史渲染：把 pi session 的 entries/messages 变成 UI 的时间线、轨迹和上下文视图。
 *
 * 纯函数，不碰会话状态。拆出之前它们和 Session 生命周期混在一个 3200 行的文件里，
 * 改历史展示和改工具装配互不相干，却要一起读。类型仍从 ../chat.ts 借用（type-only）。
 */
import type { HistoryMeta, TurnOverview } from './catalog.ts';
import type { NestedToolCall, ToolCallEvent } from '../engine/session.ts';

export function userMessageText(message: any): string {
	const content = message?.content;
	if (typeof content === 'string') return content.trim();
	if (!Array.isArray(content)) return '';
	return content
		.filter((part: any) => part?.type === 'text')
		.map((part: any) => String(part.text ?? ''))
		.join('\n')
		.trim();
}

/** 与 Pi SDK 的 compaction 估算保持同一量级：字符数 / 4。 */
const IMAGE_ESTIMATE_CHARS = 4800;

export function contentChars(content: unknown): number {
	if (typeof content === 'string') return content.length;
	if (!Array.isArray(content)) return 0;
	let chars = 0;
	for (const block of content as any[]) {
		if (!block || typeof block !== 'object') continue;
		switch (block.type) {
			case 'text':
				chars += String(block.text ?? '').length;
				break;
			case 'thinking':
				chars += String(block.thinking ?? block.text ?? '').length;
				break;
			case 'image':
				chars += IMAGE_ESTIMATE_CHARS;
				break;
			case 'toolCall':
				chars += String(block.name ?? '').length + JSON.stringify(block.arguments ?? {}).length;
				break;
			default:
				if (typeof block.text === 'string') chars += block.text.length;
		}
	}
	return chars;
}

export function messageChars(message: any): number {
	if (!message || typeof message !== 'object') return 0;
	switch (message.role) {
		case 'assistant':
			return contentChars(message.content);
		case 'bashExecution':
			return String(message.command ?? '').length + String(message.output ?? '').length;
		case 'branchSummary':
		case 'compactionSummary':
			return String(message.summary ?? '').length;
		default:
			return contentChars(message.content);
	}
}

/** 按上下文的几个自然组成部分估算 token，供上下文环的点击明细使用。 */
export function contextBreakdown(session: any, ringTokens: number | null | undefined) {
	const messages: any[] = Array.isArray(session.messages) ? session.messages : [];
	const conversation = messages.filter((message) => message?.role !== 'system');

	const systemPrompt = typeof session.systemPrompt === 'string' ? session.systemPrompt : '';
	const systemChars =
		systemPrompt.length ||
		messages
			.filter((message) => message?.role === 'system')
			.reduce((sum, message) => sum + contentChars(message.content), 0);

	const activeNames = new Set<string>(session.getActiveToolNames?.() ?? []);
	const allTools: any[] = session.getAllTools?.() ?? [];
	const defs = allTools
		.filter((tool) => activeNames.has(tool.name))
		.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
	// 某些 SDK 版本可能不暴露 getAllTools；退化成只算工具名，至少不报错
	const toolDefs = defs.length
		? defs
		: [...activeNames].map((name) => ({ name }));

	const system = Math.ceil(systemChars / 4);
	const tools = Math.ceil(JSON.stringify(toolDefs).length / 4);
	const messagesTokens = conversation.reduce((sum, message) => sum + Math.ceil(messageChars(message) / 4), 0);
	const subtotal = system + tools + messagesTokens;
	const total = Number(ringTokens);
	const other = Number.isFinite(total) && total > subtotal ? total - subtotal : 0;

	return {
		system,
		tools,
		messages: messagesTokens,
		other,
		subtotal,
		toolCount: activeNames.size,
		messageCount: conversation.length,
	};
}


/** 轨迹视图：从 pi 的 session JSONL 还原执行过程，只保留适合浏览的预览。 */
export function timestampMs(value: unknown): number | undefined {
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'string') {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

export function clipText(value: unknown, limit: number): string {
	const text = typeof value === 'string' ? value : String(value ?? '');
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}\n\n… 已截断 ${text.length - limit} 字符`;
}

export function usageOf(message: any) {
	const usage = message?.usage;
	if (!usage) return undefined;
	const input = Number(usage.input ?? 0);
	const output = Number(usage.output ?? 0);
	const cacheRead = Number(usage.cacheRead ?? 0);
	const cacheWrite = Number(usage.cacheWrite ?? 0);
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		total: Number(usage.totalTokens ?? usage.total ?? input + output + cacheRead + cacheWrite),
	};
}

export function textBlocks(content: unknown): string {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	return content
		.filter((block: any) => block?.type === 'text')
		.map((block: any) => String(block.text ?? ''))
		.join('');
}

type HistoryTool = {
	id?: string;
	name: string;
	ok?: boolean;
	detail?: string;
	args?: string;
	result?: string;
	durationMs?: number;
	/** edit 工具自带的 unified patch；其它工具没有 */
	patch?: string;
	/** codemode 的嵌套调用日志 */
	children?: NestedToolCall[];
};

export type HistoryMessage = {
	role: string;
	text?: string;
	thinking?: string;
	tools?: HistoryTool[];
	images?: { name?: string; mimeType: string; data: string }[];
	usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
	durationMs?: number;
	completedAt?: number;
	/** 这条消息自己的时间戳（epoch ms）：user 用它显示"发送于"，assistant 用 completedAt */
	at?: number;
	/** assistant 以 error 结束时保留错误文本，重试耗尽后仍能在历史里看到 */
	error?: string;
	/** 内部标记：这次调用失败后 SDK 还会重试，渲染前只留同一轮最后一个未被恢复的错误 */
	retryFailure?: boolean;
};

/** 工具参数：对象转 JSON 文本，展开时完整查看；字符串保持原样。 */
export function toolArgsText(value: unknown): string {
	if (value == null) return '';
	if (typeof value === 'string') return value;
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

/** 展开工具行时显示的完整参数：codemode 的参数是一段脚本，按原文显示而不是 JSON 转义。 */
export function toolArgsFor(name: string, args: unknown): string {
	const code = codemodeCode(args);
	if (name === 'codemode' && code != null) return code;
	return toolArgsText(args);
}

/** codemode 的脚本原文；其它工具返回 undefined。 */
export function codemodeCode(args: unknown): string | undefined {
	if (!args || typeof args !== 'object') return undefined;
	const code = (args as { code?: unknown }).code;
	return typeof code === 'string' ? code : undefined;
}

/** 脚本的第一行非空内容，用作工具行的一行预览。 */
export function scriptPreview(code: string): string {
	const first = code.split('\n').find((line) => line.trim()) ?? '';
	return first.trim().slice(0, 120);
}

const NESTED_CALL_LIMIT = 40;
const PATCH_LIMIT = 60_000;

/**
 * edit 工具的 toolResult.details 里带着 unified patch（Pi 自己生成）。
 * 这是唯一“零采集成本”的 diff 来源：write / bash 都没有。
 */
export function editPatchOf(toolName: unknown, details: unknown): string | undefined {
	if (String(toolName ?? '') !== 'edit') return undefined;
	const source = details as { patch?: unknown } | undefined;
	// 只用 patch：details.diff 是带行号的展示文本，不是 unified diff。
	const text = typeof source?.patch === 'string' ? source.patch.trim() : '';
	return text ? clipText(text, PATCH_LIMIT) : undefined;
}

/**
 * codemode 的 `details.calls`：脚本里 `tools.xxx()` 的调用日志。
 * 它同时是实时进度（tool_execution_update 的 partialResult）和历史（toolResult.details）的来源，
 * 两边用同一份数据，刷新前后才不会一个样子。
 */
export function nestedCallsOf(details: unknown): NestedToolCall[] | undefined {
	const calls = (details as { calls?: unknown } | undefined)?.calls;
	if (!Array.isArray(calls) || !calls.length) return undefined;
	const statuses = new Set(['running', 'ok', 'error', 'cancelled']);
	return calls.slice(0, NESTED_CALL_LIMIT).map((call: any) => ({
		id: typeof call?.id === 'string' ? call.id : undefined,
		name: String(call?.name ?? 'tool'),
		args: typeof call?.args === 'string' ? clipText(call.args, 400) : undefined,
		status: statuses.has(String(call?.status)) ? call.status : 'ok',
		durationMs: Number.isFinite(Number(call?.durationMs)) ? Number(call.durationMs) : undefined,
		error: typeof call?.error === 'string' ? clipText(call.error, 300) : undefined,
	}));
}

/** 一条 SDK message → 前端历史条目。user / assistant 以外的消息不产生条目。 */
export function historyItemOf(message: any, completedAt?: number): HistoryMessage | null {
	if (message?.role === 'user') {
		const content = message.content;
		const texts =
			typeof content === 'string'
				? [content]
				: Array.isArray(content)
					? content.filter((part: any) => part?.type === 'text').map((part: any) => String(part.text ?? ''))
					: [];
		const images = Array.isArray(content)
			? content
					.filter((part: any) => part?.type === 'image' && typeof part.data === 'string' && part.data)
					.map((part: any) => ({
						mimeType: String(part.mimeType ?? 'image/png'),
						data: String(part.data),
					}))
			: [];
		return {
			role: 'user',
			text: texts.join('\n'),
			images: images.length ? images : undefined,
			at: timestampMs(message?.timestamp),
		};
	}
	if (message?.role !== 'assistant') return null;
	const parts = Array.isArray(message.content) ? message.content : [];
	const text = parts
		.filter((part: any) => part.type === 'text')
		.map((part: any) => part.text)
		.join('');
	const thinking = parts
		.filter((part: any) => part.type === 'thinking')
		.map((part: any) => part.thinking ?? part.text ?? '')
		.join('\n\n');
	const tools = parts
		.filter((part: any) => part.type === 'toolCall')
		.map((part: any) => {
			const args = part.arguments;
			const name = String(part.name ?? 'tool');
			const code = codemodeCode(args);
			// 只显示最有信息量的那个参数（路径/命令/脚本首行），不要把整段 JSON 怼到界面上
			const pick = code != null
				? scriptPreview(code)
				: args && typeof args === 'object'
					? args.path ?? args.command ?? args.pattern ?? args.query ?? args.file ?? ''
					: args ?? '';
			return {
				id: typeof part.id === 'string' ? part.id : undefined,
				name,
				detail: String(pick ?? '').replace(/\s+/g, ' ').slice(0, 90),
				args: clipText(toolArgsFor(name, args), 4000),
			};
		});
	const errorMessage = typeof message.errorMessage === 'string' ? message.errorMessage.trim() : '';
	const failed = message.stopReason === 'error' && Boolean(errorMessage);
	if (!text && !thinking.trim() && !tools.length && !failed) return null;
	const usage = message.usage;
	const durationMs = Number.isFinite(Number(message.durationMs)) ? Number(message.durationMs) : undefined;
	const startedAt = timestampMs(message.timestamp);
	const finishedAt =
		completedAt ?? (startedAt != null && durationMs != null ? startedAt + durationMs : startedAt);
	return {
		role: 'assistant',
		text,
		thinking,
		tools,
		error: failed ? clipText(errorMessage, 2000) : undefined,
		retryFailure: failed || undefined,
		usage: usage
			? {
					input: Number(usage.input ?? 0),
					output: Number(usage.output ?? 0),
					cacheRead: Number(usage.cacheRead ?? 0),
					cacheWrite: Number(usage.cacheWrite ?? 0),
					total: Number(usage.totalTokens ?? usage.total ?? 0),
				}
			: undefined,
		// 模型单步生成耗时；工具等待不在此列，适合算生成速度
		durationMs,
		// message.timestamp 是开始时间；entry.timestamp 才是消息完成落盘时间。
		completedAt: finishedAt,
	};
}

export function toolResultsById(
	messages: any[],
): Map<string, { text: string; isError: boolean; durationMs?: number; patch?: string; children?: NestedToolCall[] }> {
	const results = new Map<
		string,
		{ text: string; isError: boolean; durationMs?: number; patch?: string; children?: NestedToolCall[] }
	>();
	for (const message of messages) {
		if (message?.role !== 'toolResult') continue;
		const id = String(message.toolCallId ?? '');
		if (!id) continue;
		results.set(id, {
			text: textBlocks(message.content),
			isError: Boolean(message.isError),
			durationMs: Number.isFinite(Number(message.durationMs)) ? Number(message.durationMs) : undefined,
			// edit 的 unified patch；其它工具没有这一项
			patch: editPatchOf(message.toolName, message.details),
			// codemode 的嵌套调用日志；其它工具没有这一项
			children: nestedCallsOf(message.details),
		});
	}
	return results;
}

/** 把 toolResult 消息挂回同一轮的 toolCall，展开工具行时才能看到结果。 */
export function attachToolResults(
	items: HistoryMessage[],
	results: Map<string, { text: string; isError: boolean; durationMs?: number; patch?: string; children?: NestedToolCall[] }>,
): HistoryMessage[] {
	for (const item of items) {
		if (!item.tools?.length) continue;
		item.tools = item.tools.map((tool) => {
			const result = tool.id ? results.get(tool.id) : undefined;
			if (!result) return tool;
			return {
				...tool,
				ok: !result.isError,
				result: clipText(result.text, 4000),
				durationMs: result.durationMs,
				patch: result.patch,
				children: result.children,
			};
		});
	}
	return items;
}

export function historyFromMessages(messages: any[]): HistoryMessage[] {
	const items = messages.map((message) => historyItemOf(message)).filter((item): item is HistoryMessage => Boolean(item));
	return attachToolResults(pruneRecoveredRetries(items), toolResultsById(messages));
}

/**
 * 自动重试期间同一个用户轮次里可能落盘多条 error assistant。
 * 已经被后续成功调用救回来的错误全部隐藏；如果整轮最后仍失败，只保留最后一条错误。
 */
export function pruneRecoveredRetries(items: HistoryMessage[]): HistoryMessage[] {
	const out: HistoryMessage[] = [];
	let block: HistoryMessage[] = [];
	const flush = () => {
		let lastSuccess = -1;
		let lastFailure = -1;
		block.forEach((item, index) => {
			if (!item.retryFailure) lastSuccess = index;
			else lastFailure = index;
		});
		block.forEach((item, index) => {
			if (!item.retryFailure || (index > lastSuccess && index === lastFailure)) out.push(item);
		});
		block = [];
	};
	for (const item of items) {
		if (item.role === 'user') {
			flush();
			out.push(item);
		} else {
			block.push(item);
		}
	}
	flush();
	return out;
}

/** 从完整 session JSONL 还原历史；compaction 后 session.messages 会被裁剪，不能拿它分页。 */
export function historyFromEntries(entries: any[]): HistoryMessage[] {
	const out: HistoryMessage[] = [];
	for (const entry of entries) {
		if (entry?.type !== 'message' || !entry.message) continue;
		const item = historyItemOf(entry.message, timestampMs(entry.timestamp));
		if (item) out.push(item);
	}
	return attachToolResults(
		pruneRecoveredRetries(out),
		toolResultsById(entries.map((entry) => entry?.message).filter(Boolean)),
	);
}

export function buildTrajectory(entries: any[]) {
	const turns: any[] = [];
	const events: any[] = [];
	const toolById = new Map<string, any>();
	const toolTurn = new Map<string, any>();
	const totalsUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	let currentTurn: any = null;
	let currentStep: any = null;
	let turnIndex = 0;
	let stepIndex = 0;
	let stepCount = 0;
	let toolCalls = 0;
	let startedAt: number | undefined;
	let endedAt: number | undefined;

	const touch = (time?: number) => {
		if (time == null) return;
		startedAt ??= time;
		endedAt = Math.max(endedAt ?? time, time);
	};

	const ensureTurn = (time?: number) => {
		if (currentTurn) return currentTurn;
		turnIndex += 1;
		stepIndex = 0;
		currentTurn = { index: turnIndex, id: `turn-${turnIndex}`, steps: [], startedAt: time, endedAt: time };
		turns.push(currentTurn);
		return currentTurn;
	};

	const touchTurn = (turn: any, time?: number) => {
		if (!turn || time == null) return;
		turn.startedAt ??= time;
		turn.endedAt = Math.max(turn.endedAt ?? time, time);
	};

	for (const entry of entries) {
		const message = entry.message;
		const time = timestampMs(entry.timestamp) ?? timestampMs(message?.timestamp);
		touch(time);

		if (entry.type === 'compaction') {
			events.push({
				id: entry.id ?? `event-${events.length + 1}`,
				kind: 'compaction',
				turn: currentTurn?.index ?? turnIndex,
				step: currentStep?.index ?? stepIndex,
				time,
				title: '上下文压缩',
				text: clipText(entry.summary, 4000),
			});
			continue;
		}
		if (entry.type === 'model_change') {
			events.push({
				id: entry.id ?? `event-${events.length + 1}`,
				kind: 'model',
				turn: currentTurn?.index ?? turnIndex,
				step: currentStep?.index ?? stepIndex,
				time,
				title: '模型切换',
				text: [entry.provider, entry.modelId].filter(Boolean).join('/'),
			});
			continue;
		}
		if (entry.type === 'thinking_level_change') {
			events.push({
				id: entry.id ?? `event-${events.length + 1}`,
				kind: 'thinking',
				turn: currentTurn?.index ?? turnIndex,
				step: currentStep?.index ?? stepIndex,
				time,
				title: '思考级别',
				text: String(entry.thinkingLevel ?? ''),
			});
			continue;
		}
		if (entry.type !== 'message' || !message) continue;

		if (message.role === 'user') {
			turnIndex += 1;
			stepIndex = 0;
			currentStep = null;
			currentTurn = {
				index: turnIndex,
				id: entry.id ?? `turn-${turnIndex}`,
				user: { text: clipText(userMessageText(message), 8000), timestamp: time },
				steps: [],
				startedAt: time,
				endedAt: time,
			};
			turns.push(currentTurn);
			continue;
		}

		if (message.role === 'assistant') {
			const turn = ensureTurn(time);
			stepIndex += 1;
			const content = Array.isArray(message.content) ? message.content : [];
			const durationMs = Number.isFinite(Number(message.durationMs)) ? Number(message.durationMs) : undefined;
			const stepStart = timestampMs(message.timestamp) ?? (time != null && durationMs != null ? time - durationMs : time);
			const step: any = {
				id: entry.id ?? `step-${turn.index}-${stepIndex}`,
				index: stepIndex,
				timestamp: time,
				startedAt: stepStart,
				finishedAt: time,
				durationMs,
				text: clipText(
					content
						.filter((block: any) => block?.type === 'text')
						.map((block: any) => String(block.text ?? ''))
						.join(''),
					8000,
				),
				thinking: clipText(
					content
						.filter((block: any) => block?.type === 'thinking')
						.map((block: any) => String(block.thinking ?? block.text ?? ''))
						.join('\n\n'),
					5000,
				),
				usage: usageOf(message),
				model: message.model ? [message.provider, message.model].filter(Boolean).join('/') : undefined,
				responseId: typeof message.responseId === 'string' ? message.responseId : undefined,
				stopReason: message.stopReason,
				tools: [],
			};
			content
				.filter((block: any) => block?.type === 'toolCall')
				.forEach((call: any, index: number) => {
					const id = String(call.id ?? `${step.id}-tool-${index}`);
					const name = String(call.name ?? 'tool');
					const args = toolArgsFor(name, call.arguments);
					const tool: any = {
						id,
						name,
						args: clipText(args, 4000),
						status: 'running',
						result: '',
						isError: false,
						startedAt: stepStart,
						finishedAt: undefined,
					};
					step.tools.push(tool);
					toolById.set(id, tool);
					toolTurn.set(id, turn);
					toolCalls += 1;
				});
			turn.steps.push(step);
			currentStep = step;
			stepCount += 1;
			touchTurn(turn, time);
			if (step.usage) {
				totalsUsage.input += step.usage.input;
				totalsUsage.output += step.usage.output;
				totalsUsage.cacheRead += step.usage.cacheRead;
				totalsUsage.cacheWrite += step.usage.cacheWrite;
				totalsUsage.total += step.usage.total;
			}
			continue;
		}

		if (message.role === 'toolResult') {
			const id = String(message.toolCallId ?? '');
			const tool = toolById.get(id);
			if (tool) {
				tool.status = message.isError ? 'error' : 'ok';
				tool.isError = Boolean(message.isError);
				tool.result = clipText(textBlocks(message.content), 4000);
				tool.durationMs = Number.isFinite(Number(message.durationMs)) ? Number(message.durationMs) : undefined;
				tool.patch = editPatchOf(message.toolName, message.details);
				tool.children = nestedCallsOf(message.details);
				tool.finishedAt = time;
				tool.startedAt = time != null && tool.durationMs != null ? Math.max(0, time - tool.durationMs) : time;
				touchTurn(toolTurn.get(id), time);
			} else if (currentStep) {
				// 没有配对 toolCall 的结果也保留，避免轨迹缺一块
				const orphan: any = {
					id: id || `${currentStep.id}-result-${currentStep.tools.length}`,
					name: String(message.toolName ?? 'tool'),
					args: '',
					status: message.isError ? 'error' : 'ok',
					result: clipText(textBlocks(message.content), 1500),
					isError: Boolean(message.isError),
					durationMs: Number.isFinite(Number(message.durationMs)) ? Number(message.durationMs) : undefined,
					startedAt: time != null && Number.isFinite(Number(message.durationMs)) ? Math.max(0, time - Number(message.durationMs)) : time,
					finishedAt: time,
				};
				currentStep.tools.push(orphan);
				toolCalls += 1;
			}
			continue;
		}

		if (message.role === 'compactionSummary') {
			events.push({
				id: entry.id ?? `event-${events.length + 1}`,
				kind: 'compaction',
				turn: currentTurn?.index ?? turnIndex,
				step: currentStep?.index ?? stepIndex,
				time,
				title: '上下文压缩',
				text: clipText(message.summary, 4000),
			});
		}
	}

	return {
		turns,
		events,
		totals: {
			turns: turns.length,
			steps: stepCount,
			toolCalls,
			usage: totalsUsage,
			startedAt,
			endedAt,
		},
	};
}

export function messagesAsEntries(messages: any[]): any[] {
	return messages.map((message, index) => ({
		type: 'message',
		id: `fallback-${index}`,
		timestamp: Number.isFinite(Number(message?.timestamp)) ? Number(message.timestamp) : undefined,
		message,
	}));
}
export function contextClock(value?: number): string {
	if (!value) return '';
	try {
		return new Date(value).toLocaleTimeString('zh-CN', { hour12: false });
	} catch {
		return '';
	}
}

/** 系统提示词在 session 里通常拆成 sections；拼回去就是实际注入的文本。 */
export function systemTextFromMessage(message: any): string {
	const sections = message?.sections;
	if (sections && typeof sections === 'object' && !Array.isArray(sections)) {
		return Object.values(sections)
			.map((part) => String(part ?? '').trim())
			.filter(Boolean)
			.join('\n\n');
	}
	return String(message?.content ?? '').trim();
}

export function messageContextText(message: any): string {
	if (!message || typeof message !== 'object') return '';
	if (message.role === 'assistant') {
		const content = Array.isArray(message.content) ? message.content : [];
		const parts: string[] = [];
		for (const block of content) {
			if (!block || typeof block !== 'object') continue;
			if (block.type === 'thinking') {
				const text = String(block.thinking ?? block.text ?? '').trim();
				if (text) parts.push(`思考：\n${text}`);
			} else if (block.type === 'text') {
				const text = String(block.text ?? '').trim();
				if (text) parts.push(text);
			} else if (block.type === 'toolCall') {
				const args = typeof block.arguments === 'string'
					? block.arguments
					: JSON.stringify(block.arguments ?? {}, null, 2);
				parts.push(`调用工具 ${block.name ?? 'tool'}\n${args}`);
			}
		}
		return parts.join('\n\n');
	}
	if (message.role === 'toolResult') {
		const body = textBlocks(message.content).trim();
		if (!body) return '';
		return `[${message.toolName ?? 'tool'} ${message.isError ? '失败' : '结果'}]\n${body}`;
	}
	if (message.role === 'compactionSummary' || message.role === 'branchSummary') {
		return String(message.summary ?? '').trim();
	}
	if (message.role === 'bashExecution') {
		return [String(message.command ?? ''), String(message.output ?? '')].filter(Boolean).join('\n').trim();
	}
	const text = textBlocks(message.content).trim();
	const images = Array.isArray(message.content)
		? message.content.filter((block: any) => block?.type === 'image').length
		: 0;
	return [text, images ? `[${images} 张图片]` : ''].filter(Boolean).join('\n');
}

/**
 * 还原某个思考步之前模型实际看到的上下文：
 * 系统提示词 + 工具 schema + 最近一次压缩摘要 + 压缩后保留的消息。
 * skill 由 Session 额外附上（它不写进 session）。
 */
export function buildStepContext(entries: any[], stepId: string, fallback: { system?: string; tools?: any[] }) {
	const targetIndex = entries.findIndex((entry) => entry?.type === 'message' && entry?.id === stepId);
	const end = targetIndex >= 0 ? targetIndex : entries.length;
	let systemMessage: any;
	let compaction: any;
	for (let i = 0; i < end; i += 1) {
		const entry = entries[i];
		if (entry?.type === 'message' && entry.message?.role === 'system') systemMessage = entry.message;
		if (entry?.type === 'compaction') compaction = entry;
	}
	if (!systemMessage && compaction?.systemMessage?.role === 'system') systemMessage = compaction.systemMessage;
	const system = systemTextFromMessage(systemMessage) || String(fallback.system ?? '').trim();
	const tools = Array.isArray(systemMessage?.toolsAdded) && systemMessage.toolsAdded.length
		? systemMessage.toolsAdded
		: Array.isArray(compaction?.systemMessage?.toolsAdded)
			? compaction.systemMessage.toolsAdded
			: (fallback.tools ?? []);
	const toolsText = tools.length ? JSON.stringify(tools, null, 2) : '';

	let from = 0;
	if (compaction?.firstKeptEntryId) {
		const keptIndex = entries.findIndex((entry) => entry?.id === compaction.firstKeptEntryId);
		if (keptIndex >= 0 && keptIndex < end) from = keptIndex;
	}

	const parts: string[] = [];
	if (compaction?.summary) {
		const when = contextClock(timestampMs(compaction.timestamp));
		parts.push(`[上下文压缩摘要${when ? ` · ${when}` : ''}]\n${String(compaction.summary).trim()}`);
	}
	let messageCount = 0;
	for (let i = from; i < end; i += 1) {
		const entry = entries[i];
		if (!entry || entry.type === 'compaction') continue;
		const message = entry.message;
		if (!message || message.role === 'system') continue;
		const raw = messageContextText(message).trim();
		if (!raw) continue;
		const time = timestampMs(entry.timestamp) ?? timestampMs(message.timestamp);
		const when = contextClock(time);
		const label = message.role === 'user'
			? '用户'
			: message.role === 'assistant'
				? '助手'
				: message.role === 'toolResult'
					? '工具'
					: message.role;
		parts.push(`[${[label, when].filter(Boolean).join(' · ')}]\n${raw}`);
		messageCount += 1;
	}

	const messages = parts.join('\n\n');
	return {
		system,
		tools: toolsText,
		messages,
		messageCount,
		toolCount: tools.length,
		compacted: Boolean(compaction),
		compactionAt: timestampMs(compaction?.timestamp),
	};
}

/** custom message 的正文取出（去重比较用）：可能是字符串，也可能是 text part 数组。 */
export function customMessageText(value: unknown): string {
	if (typeof value === 'string') return value;
	if (!Array.isArray(value)) return '';
	return value
		.filter((part: any) => part?.type === 'text')
		.map((part: any) => String(part.text ?? ''))
		.join('');
}

/**
 * 技能在上下文里的样子：**只有清单，没有正文**。
 *
 * 技能走 SDK 的原生通道（`additionalSkillPaths`）——system prompt 里是 name + description，
 * 模型需要时自己去读 SKILL.md。所以这里返回的是"按需可用"的清单，`tokens.skills` 记 0：
 * 它不占上下文。曾经的"CARD 钉住就把整份 SKILL.md 注入一条消息"已删（同一份内容会被送两遍，
 * 且那条通道的 hash 校验比的是内容 sha256、引用里存的是 treeHash，永远对不上）。
 */
export function skillListingText(entries: { name: string; specFields?: { description?: string } }[]): string {
	return entries
		.filter((entry) => Boolean(entry.name))
		.map((entry) => `- ${entry.name}${entry.specFields?.description ? `：${entry.specFields.description}` : ''}`)
		.join('\n');
}

export function contextChars(system: string, tools: string, skills: string, messages: string) {
	const chars = {
		system: system.length,
		tools: tools.length,
		skills: skills.length,
		messages: messages.length,
	};
	return {
		chars: { ...chars, total: chars.system + chars.tools + chars.skills + chars.messages },
		tokens: {
			system: Math.ceil(chars.system / 4),
			tools: Math.ceil(chars.tools / 4),
			skills: Math.ceil(chars.skills / 4),
			messages: Math.ceil(chars.messages / 4),
			total: Math.ceil((chars.system + chars.tools + chars.skills + chars.messages) / 4),
		},
	};
}


/** 原始 provider payload 只保留最近 20 步；每个会话一个目录，避免 session 越滚越大。 */
