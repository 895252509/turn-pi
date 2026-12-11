/**
 * 投递的统一出口：**把话送到就返回，不等对方干完**。
 *
 * 为什么不能 await —— 这是本文件存在的全部理由：
 * `chat.deliver()` / `chat.prompt()` 的 Promise 要等对方**模型把这一整轮跑完**
 * （含中间所有工具调用）才 resolve，量级是几分钟。主脑 await 它，
 * 就等于自己的 tool call 被一次投递挂住几分钟：用户看到「打回没反应」，
 * 而 worker 那边其实早就在干活了。投递的语义是「叫一声」，不是「等它干完」——
 * 状态早就落库了，结果由 worker 自己 `hub_report` 回来。
 *
 * 同一件事以前有四种写法（`hub_send` 是对的，其余四处 await），
 * 现在收敛到这一个函数：别再各处手写 `.catch()`。
 *
 * 错误不吞：投递失败写 stderr，带上用途标签与任务 id，日志里能对上是哪条路径。
 */
import type { HubChat } from './contracts.ts';

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 后台投递一段话。
 *
 * @param chat   目标会话；调用方负责判空（打不开会话时各路径有各自的 inbox 兜底）。
 * @param text   要送的话。
 * @param label  用途标签（`打回反馈` / `预算决策` / …）：出错时写进 stderr，用来认路径。
 * @param logId  只为日志可追溯的标识（任务 id；没挂任务的投递就传会话 id），写进 stderr。
 *
 * 立即返回 —— 返回类型是 `void` 而不是 `Promise`，就是不让调用方「顺手 await 一下」。
 */
export function deliverInBackground(chat: HubChat, text: string, label: string, logId?: string): void {
	const where = logId ? `${label}（${logId}）` : label;
	try {
		// 有 `deliver` 就走它（hubLocked 的班次会话 wake 不醒，只有这条路送得进去）；
		// 否则按忙闲挑 prompt / steer，与 `Session.deliver` 的选择一致。
		const pending = chat.deliver ? chat.deliver(text) : chat.prompt(text, chat.busy ? 'steer' : 'prompt');
		void Promise.resolve(pending).catch((error) => {
			process.stderr.write(`[hub] ${where}投递失败：${errorText(error)}\n`);
		});
	} catch (error) {
		// 连「发起投递」都同步炸了（会话已 disposed / 桩实现抛错）：一样只记日志，不外抛。
		process.stderr.write(`[hub] ${where}投递失败：${errorText(error)}\n`);
	}
}