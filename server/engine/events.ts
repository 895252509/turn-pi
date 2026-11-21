/**
 * 一轮对话的事件总线（S7-4b）。
 *
 * 为什么先只搬总线：S7-4 要把 prompt 循环、工具闸门、事件、持久化搬进 engine。
 * 事件是它们之间的公共面——循环发 `turn/delta/settled`，闸门发 `tool`，持久化发 `stats`。
 * 先让总线住进 engine，后面搬循环时不用再动订阅方（index / hub / 前端 SSE）。
 *
 * 类型参数化而不是把 `ChatEvents` 搬过来：那些 payload 类型（`ToolCallEvent`、
 * `LiveStats`…）现在还定义在 `chat.ts`，搬过来会形成 engine → chat 的反向依赖。
 * 等 S7-5 把事件类型一并归位，这里再写死。
 */

import { EventEmitter } from 'node:events';

export interface EventBus<Events> {
	/** 返回退订函数；与 EventEmitter 的语义一致（同一个 listener 只退它自己）。 */
	on<K extends keyof Events>(event: K, listener: (payload: Events[K]) => void): () => void;
	emit<K extends keyof Events>(event: K, payload: Events[K]): void;
	/** 会话销毁时调用：不清会让 SSE 订阅与 hub 的 settled 回调留住整个 Session。 */
	dispose(): void;
}

/** 用 EventEmitter 实现的极薄总线；不做缓冲、不做重放，行为与 Session 原来一致。 */
export function createEventBus<Events>(): EventBus<Events> {
	const emitter = new EventEmitter();
	return {
		on(event, listener) {
			emitter.on(event as string, listener as (payload: unknown) => void);
			return () => emitter.off(event as string, listener as (payload: unknown) => void);
		},
		emit(event, payload) {
			emitter.emit(event as string, payload);
		},
		dispose() {
			emitter.removeAllListeners();
		},
	};
}
