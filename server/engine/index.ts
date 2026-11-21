/**
 * 会话引擎（S7-1 → S7-4d）。
 *
 * 谁拥有会话：只有这里。`index.ts` 构造一次，路由用它找会话，hub 用它起会话；
 * 两边拿到的是同一个实例——包装成新对象会让「切走再回来」拿到两份 `Session`。
 *
 * 现在的实现是 `engine/registry.ts`（从 `chat.ts` 搬出来的 `ChatRegistry`），
 * engine 已经不只是门面：事件总线（`events.ts`）、工具闸门（`gates.ts`）、
 * 会话生命周期（`registry.ts`）都在这一层。`Session` 仍是「一段对话」本体。
 *
 * 边界：
 *   - 引擎不含任务概念：没有 taskId、预算、决策；那些在 hub；
 *   - 引擎不 import hub：归属/上下文/叫醒由 `wire.ts` 注入；
 *   - SSE 与历史渲染不在这里，那是页面适配器的事。
 */
import { ChatRegistry } from './registry.ts';

export type { ChatRegistry };

/** hub 只需要这三个动词；其余（resume/all/disposeAll）是 HTTP 路由用的。 */
export type Engine = ChatRegistry;

export function createEngine(): Engine {
	return new ChatRegistry();
}
