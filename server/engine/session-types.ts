/**
 * 会话对外的词汇：事件、实时状态、队列、重试。
 *
 * 单独成文件是因为这些类型同时被「执行本体」和「事件翻译」使用；
 * 留在一个 1700 行的文件里会逼着翻译层反向 import 执行层。
 */

import type { ReportPayload } from '../file-report.ts';
import type { SearchHit } from '../search.ts';
import type { ApprovalRequestEvent } from '../credentials.ts';

export type PromptMode = 'prompt' | 'steer' | 'followUp';

/** 与 Pi SDK ImageContent 结构一致；避免直接依赖传递安装的 pi-ai 包。 */
export interface PromptImage {
	type: 'image';
	data: string;
	mimeType: string;
}
export type QueuePlacement = 'steering' | 'followUp';

/** Pi SDK 的待发送队列快照；消息是已展开的纯文本。 */
export interface QueueSnapshot {
	steering: string[];
	followUp: string[];
}

/** 对某一条待发送消息的操作。 */
export interface QueueAction {
	kind: 'steer' | 'remove';
	placement: QueuePlacement;
	index: number;
	/** 客户端看到的原文，用来拒绝过期索引 */
	text?: string;
}

export interface LiveStats {
	sessionId?: string;
	agentId?: string;
	model?: string;
	modelName?: string;
	contextWindow?: number;
	turns?: number;
	steps?: number;
	toolCalls?: number;
	usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
	context?: {
		tokens?: number | null;
		contextWindow?: number;
		percent?: number | null;
		maxTokens?: number;
		estimated?: boolean;
	};
	busy?: boolean;
}

/** codemode 脚本里的一次嵌套调用：脚本自己的 call log，实时与历史共用这一份。 */
export interface NestedToolCall {
	id?: string;
	name: string;
	args?: string;
	status: 'running' | 'ok' | 'error' | 'cancelled';
	durationMs?: number;
	error?: string;
}

/** 一次工具调用（live 里带 children：codemode 的嵌套调用）。 */
export interface ToolCallEvent {
	id: string;
	name: string;
	args: unknown;
	status: 'running' | 'ok' | 'error';
	detail?: string;
	result?: string;
	durationMs?: number;
	/** true 表示只是子调用进度刷新，不新建行 */
	update?: boolean;
	children?: NestedToolCall[];
}

/** 一次可重试的 provider 失败：倒计时结束后 SDK 会重新发起调用。 */
export interface RetryState {
	state: 'waiting';
	attempt: number;
	maxAttempts: number;
	delayMs: number;
	errorMessage: string;
	/** 绝对时间（epoch ms）：到这个时刻 SDK 会重新发起调用 */
	until: number;
}

/** 自动重试的生命周期事件；前端据此在「错误 + 倒计时」和「思考中」之间切换。 */
export type RetryEvent =
	| RetryState
	| { state: 'success'; attempt: number; maxAttempts: number }
	| { state: 'failed'; attempt: number; maxAttempts: number; finalError: string };

/**
 * 一轮结束时的真实结果：`completed` 是正常答完（含 max_tokens 截断）；
 * `error` 是模型/API 失败（超时、5xx、重试耗尽等）；`aborted` 是用户或进程主动中断。
 * 中枢的收尾兜底只认 `completed`（见 `server/hub/spawn.ts`），失败/中断由 `attachTaskLifecycle`
 * 走自动续跑，异常结束不能催 hub_report。
 */
export type TurnOutcome = 'completed' | 'error' | 'aborted';

export interface ChatEvents {
	delta: { text: string };
	thinking: { text: string };
	tool: ToolCallEvent;
	/** provider 429/5xx 等可重试错误的重试状态 */
	retry: RetryEvent;
	/** 一轮真正开始（模型开始干活）；中枢据此累计 activeMs。 */
	turn: { at: number };
	/** 一轮结束；`outcome` 区分正常答完 / API 失败 / 异常中断。 */
	settled: { outcome: TurnOutcome };
	/** 轻量实时统计：轮/步/工具/token/上下文，供状态栏边执行边更新 */
	stats: LiveStats;
	error: { message: string };
	notice: { message: string };
	/** 待发送队列变化（steering/followUp 均为完整快照） */
	queue: QueueSnapshot;
	/** 运行中由 steering/followUp 实际送入模型的用户消息 */
	user: { text: string };
	/** agent 申请使用 scoped 凭据，等待前端审批 */
	credential_request: ApprovalRequestEvent;
	/** agent 主动汇报了本轮创建/修改的文件 */
	presented: ReportPayload;
	/** 一次联网搜索的命中，供右栏「检索」展示来源 */
	search_sources: SearchSourcesEvent;
	/** 会话待办变更（todo 工具）：todo 为 null = 被清空；前端【待办】tab 据此刷新 */
	todo: SessionTodoEvent;
}

export interface SessionTodoEvent {
	sessionId: string;
	/** 当前待办完整快照（server/session-todo.ts 的 Todo）；null = 没有待办 */
	todo: import('../session-todo.ts').Todo | null;
	at: number;
}

export interface SearchSourcesEvent {
	query: string;
	provider: string;
	hits: SearchHit[];
	cached: boolean;
	degraded?: string;
	at: number;
}

export interface LiveState {
	text: string;
	thinking?: string;
	tools: {
		id: string;
		name: string;
		status: 'running' | 'ok' | 'error';
		detail?: string;
		args?: string;
		result?: string;
		durationMs?: number;
		children?: NestedToolCall[];
	}[];
	startedAt: number;
	/** 正在等待下一次自动重试；刷新/切回会话时用来恢复倒计时 */
	retry?: RetryState;
}

/** 从 SDK 的 user message 里取纯文本。 */



/** 浏览器通过 @ 引用会话时提交的稳定结构；turn 是「引用某一轮」预留口。 */
