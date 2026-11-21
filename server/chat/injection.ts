/**
 * 首轮注入钩子：@ 引用、岗位记忆、子任务结果。
 *
 * 三个钩子都是 before_agent_start，顺序有意义（引用 → 记忆 → inbox），
 * 以前和 tool_call 闸门、payload 记录混在一个闭包里。这里只保留「决定注入什么」，
 * 是否注入、注入几次由 Session 的状态决定（通过 InjectionState 传入）。
 */
import { customMessageText } from './history.ts';

export interface InjectionState {
	referenceContext(): string | undefined;
	hubContext(): string | undefined;
	memoryAgentId(): string | undefined;
	/** 岗位记忆摘要；内容由 hub 给，chat 只决定「什么时候注入、注入几次」。 */
	readMemory(agentId: string): Promise<string | undefined>;
	memoryInjected(): boolean;
	markMemoryInjected(): void;
	messages(): any[];
}

export function createInjectionHooks(state: InjectionState) {
	return {
		/** @ 会话引用：隐藏 custom_message，不计入可见历史，但会进入本轮模型上下文。 */
		async reference() {
			const content = state.referenceContext();
			if (!content) return;
			return { message: { customType: 'session-references', display: false, content } };
		},

		/**
		 * 岗位记忆：一个会话只注入一次（会话开始时的快照）；中途 hub_memory 写的内容
		 * 靠工具结果本身进上下文，不再重复注入。重开后如果内容变了，会再注入一版。
		 */
		async memory() {
			if (state.memoryInjected()) return;
			state.markMemoryInjected();
			const agentId = state.memoryAgentId();
			if (!agentId) return;
			const content = await state.readMemory(agentId).catch(() => undefined);
			if (!content) return;
			const already = state.messages().some(
				(message: any) =>
					message?.role === 'custom' &&
					message?.customType === 'agent-memory' &&
					customMessageText(message.content) === content,
			);
			if (already) return;
			return { message: { customType: 'agent-memory', display: false, content } };
		},

		/** 子任务结果：资料，不是指令；只在有 inbox 内容的那一轮注入一次。 */
		async hubResult() {
			const content = state.hubContext();
			if (!content) return;
			return { message: { customType: 'hub-result', display: false, content } };
		},
	};
}
