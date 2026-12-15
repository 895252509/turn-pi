/**
 * 工具闸门（S7-4c）。
 *
 * 唯一会**拦截副作用**的地方，所以单独一个模块、单独一组断言：
 *
 *   1. `hub_ask` 交棒之后，本轮不该再动手——模型习惯「边问边干」，那会让 ask 失去意义；
 *   2. worktree 里安装共享主工作区依赖会写穿到主工作区（见 docs/plan_worktree-deps.md），先拦。
 *
 * 为什么放在 engine：闸门是「这一轮能不能动手」的判定，属于执行层，不属于页面。
 * 它只拿两个事实（是否交棒、当前 cwd），不认识任务、预算、决策内容。
 */
import { sharedDepsInstallBlock } from '../worktrees.ts';

export interface GateState {
	/** `hub_ask` 之后关闸门；答案到达、投递前打开。 */
	awaitingDecision(): boolean;
	/** 当前会话的 cwd（worktree 场景要按它判断共享依赖）。 */
	cwd(): string;
}

export interface ToolGateBlock {
	block: true;
	reason: string;
}

export function createToolGates(state: GateState) {
	async function toolCall(event: any): Promise<ToolGateBlock | undefined> {
		if (state.awaitingDecision()) {
			return {
				block: true,
				reason: '已经提交决策请求（hub_ask），本轮请结束；答案回来后会开新一轮。不要再调用工具。',
			};
		}
		if (event?.toolName !== 'bash') return;
		const command = String(event?.input?.command ?? '');
		const reason = await sharedDepsInstallBlock(state.cwd(), command);
		if (!reason) return;
		return { block: true, reason };
	}

	return { toolCall };
}
