/**
 * 会话引擎的端口（S7-1）。
 *
 * 现在只是一层门面：真正的实现还是 `chat.ts` 里的 `ChatRegistry`。
 * 存在的理由只有一个——让「谁拥有会话」在全仓只有一个名字：
 *
 *   - hub 只认识 `Engine`（`initHub({ sessions })`），不认识 `Chat`；
 *   - `index.ts` 是唯一构造它的地方，也是唯一同时认识 chat/hub 的文件。
 *
 * 为什么不直接把 `ChatRegistry` 交给 hub：S7-4 会把 prompt 循环、工具闸门、
 * 首轮注入、持久化从 `chat.ts` 搬到这里。先立端口，后面每搬一步调用方都不用跟着改，
 * 回退也只需要把 `createEngine` 换回 `new ChatRegistry()`。
 *
 * 边界（写在这里，防止被顺手扩大）：
 *   - 引擎不含任务概念：没有 taskId、预算、决策；那些在 hub；
 *   - 引擎不 import hub（待 S7-3 之后由 `onBeforeTurn` 注入上下文）；
 *   - `chat` 的 SSE/历史渲染不在这里，那是页面适配器的事。
 */
import type { Chat, ChatRegistry } from '../chat.ts';

export interface Engine {
	start(options: Parameters<ChatRegistry['start']>[0]): Promise<Chat>;
	open(options: Parameters<ChatRegistry['open']>[0]): Promise<Chat>;
	find(key: string): Chat | undefined;
}

/**
 * S7-1：不包装、不复制状态。
 *
 * 同一个 `ChatRegistry` 实例既是 HTTP 路由的会话表，也是 hub 的会话宿主——
 * 包装成新对象会让「切走再回来」拿到两份 Chat，这正是要先避免的 bug。
 */
export function createEngine(registry: ChatRegistry): Engine {
	return registry;
}
