/**
 * 事件翻译：把 SDK 的原始事件翻成前端认识的那几种（delta / tool / retry / settled）。
 *
 * 为什么单独一个文件：这是**协议翻译**，和执行本体（建会话、跑一轮、管队列）不是同一件事。
 * 翻译层只需要读写一小撮状态，通过 `ForwardHost` 拿；执行本体不必知道每个事件怎么翻，
 * 前端协议改动也不会碰到会话状态机。
 *
 * 约定：这里不 await、不抛错、不改变事件顺序——`check:chat-golden` 钉着顺序。
 */

import { appendToolAudit } from '../tool-audit.ts';
import { clipText, editPatchOf, nestedCallsOf, textBlocks, toolArgsFor, userMessageText } from '../chat/history.ts';
import type { LiveState, RetryState, TurnOutcome } from './session-types.ts';

export interface ForwardHost {
	/** 会话身份（审计日志用）。函数而不是字段：转发器在构造期先建好，身份后到。 */
	ident(): { sessionId: string; chatId: string };
	emit(event: any, payload?: any): void;
	emitStats(): void;
	/** 队列变了；`reordering` 期间要压住，由执行本体决定。 */
	queueUpdated(): void;
	clearRetry(): void;
	getLive(): LiveState | null;
	getRetry(): RetryState | undefined;
	setRetry(retry: RetryState | undefined): void;
	/** `lastActiveAt = Date.now()`：会话空闲回收靠它。 */
	touch(): void;
	/** 消费一次「这条 user 消息是我自己发的」标记；没有可消费的返回 false。 */
	takeIgnoredUserMessage(): boolean;
	/** 首个 token 到达的时间（工具延迟统计用）。 */
	noteFirstToken(): void;
	/** 记下一条 assistant 消息的 stopReason（error/aborted 会决定本轮 outcome）。 */
	noteStopReason(stopReason: string | undefined): void;
	/** 标记 settle，返回本轮最终 outcome（aborted 优先于最后一条消息的 stopReason）。 */
	markSettled(aborted: boolean): TurnOutcome;
}

const FIRST_TOKEN_EVENTS = new Set([
	'text_start',
	'text_delta',
	'thinking_start',
	'thinking_delta',
	'toolcall_start',
	'toolcall_delta',
]);

export function createForwarder(host: ForwardHost): (event: any) => void {
	return function forward(event: any) {
		if (event.type === 'queue_update') {
			host.queueUpdated();
			return;
		}
		// SDK 的自动重试：先把失败原因和倒计时抛给前端；倒计时结束后 SDK 会重新调用 provider。
		if (event.type === 'auto_retry_start') {
			const delayMs = Math.max(0, Number(event.delayMs) || 0);
			const retry: RetryState = {
				state: 'waiting',
				attempt: Math.max(1, Number(event.attempt) || 1),
				maxAttempts: Math.max(0, Number(event.maxAttempts) || 0),
				delayMs,
				errorMessage: String(event.errorMessage ?? '未知错误'),
				until: Date.now() + delayMs,
			};
			host.setRetry(retry);
			const live = host.getLive();
			if (live) live.retry = retry;
			host.touch();
			host.emit('retry', retry);
			host.emitStats();
			return;
		}
		if (event.type === 'auto_retry_end') {
			const previous = host.getRetry();
			host.setRetry(undefined);
			const live = host.getLive();
			if (live) live.retry = undefined;
			const attempt = Math.max(1, Number(event.attempt) || previous?.attempt || 1);
			const maxAttempts = Math.max(0, previous?.maxAttempts ?? 0);
			if (event.success) {
				host.emit('retry', { state: 'success', attempt, maxAttempts });
			} else {
				host.emit('retry', {
					state: 'failed',
					attempt,
					maxAttempts,
					finalError: String(event.finalError ?? previous?.errorMessage ?? '未知错误'),
				});
			}
			host.emitStats();
			return;
		}
		if (event.type === 'message_end' && event.message?.role === 'user') {
			if (host.takeIgnoredUserMessage()) return;
			const text = userMessageText(event.message);
			if (text) host.emit('user', { text });
			return;
		}
		if (event.type === 'message_end' && event.message?.role === 'assistant') {
			host.noteStopReason(event.message.stopReason);
			return;
		}
		if (event.type === 'message_update' && FIRST_TOKEN_EVENTS.has(String(event.assistantMessageEvent?.type))) {
			host.noteFirstToken();
		}
		if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
			host.clearRetry();
			const delta = event.assistantMessageEvent.delta;
			const live = host.getLive();
			if (live) live.text += delta;
			host.touch();
			host.emit('delta', { text: delta });
			return;
		}
		if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'thinking_delta') {
			host.clearRetry();
			const delta = event.assistantMessageEvent.delta;
			if (!delta) return;
			const live = host.getLive();
			if (live) live.thinking = (live.thinking ?? '') + delta;
			host.touch();
			host.emit('thinking', { text: delta });
			return;
		}
		// codemode 脚本里的 tools.xxx() 也会发 tool_execution_start/end，但它们已经包含在
		// 父调用的 details.calls 里（看下面两个分支）。再单独起一行会让实时视图和历史不一致：
		// 刷新后嵌套调用只存在于 toolResult.details，不在 transcript 里。
		if (event.type === 'tool_execution_start') {
			if (event.parentToolCallId) return;
			host.clearRetry();
			host.getLive()?.tools.push({
				id: event.toolCallId,
				name: event.toolName,
				status: 'running',
				args: clipText(toolArgsFor(event.toolName, event.args), 4000),
			});
			host.touch();
			host.emit('tool', { id: event.toolCallId, name: event.toolName, args: event.args, status: 'running' });
			return;
		}
		// 脚本进度：codemode 每起一个嵌套调用就 publish 一次 partialResult.details.calls
		if (event.type === 'tool_execution_update') {
			if (event.parentToolCallId) return;
			const children = nestedCallsOf(event.partialResult?.details);
			const entry = children ? host.getLive()?.tools.find((t) => t.id === event.toolCallId) : undefined;
			if (!entry || !children) return;
			entry.children = children;
			host.touch();
			host.emit('tool', {
				id: event.toolCallId,
				name: entry.name,
				args: undefined,
				status: 'running',
				update: true,
				children,
			});
			return;
		}
		if (event.type === 'tool_execution_end') {
			if (event.parentToolCallId) return;
			const result = typeof event.result === 'string' ? event.result : textBlocks(event.result?.content);
			const detail = result.replace(/\s+/g, ' ').slice(0, 400);
			// 运行时异常：只记失败的工具调用，成功调用有 callStats，不重复记。
			if (event.isError) {
				appendToolAudit({
					phase: 'runtime',
					sessionId: host.ident().sessionId,
					chatId: host.ident().chatId,
					tool: event.toolName,
					status: 'error',
					message: detail.slice(0, 300),
				});
			}
			const children = nestedCallsOf(event.result?.details);
			const patch = editPatchOf(event.toolName, event.result?.details);
			const entry = host.getLive()?.tools.find((t) => t.id === event.toolCallId);
			if (entry) {
				entry.status = event.isError ? 'error' : 'ok';
				entry.detail = detail;
				entry.result = clipText(result, 4000);
				entry.durationMs = Number.isFinite(Number(event.durationMs)) ? Number(event.durationMs) : undefined;
				entry.patch = patch;
				if (children) entry.children = children;
			}
			host.touch();
			host.emit('tool', {
				id: event.toolCallId,
				name: event.toolName,
				args: undefined,
				status: event.isError ? 'error' : 'ok',
				detail,
				result: clipText(result, 4000),
				durationMs: event.durationMs,
				patch,
				children: children ?? entry?.children,
			});
			host.emitStats();
			return;
		}
		if (event.type === 'agent_settled') {
			const outcome = host.markSettled(Boolean(event.aborted));
			host.emitStats();
			host.emit('settled', { outcome });
		}
	};
}
