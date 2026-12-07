/**
 * 临时卡生命周期的「合并回去」那一下（`docs/hub-card-fork-merge.md` 的 A+B 部分）。
 *
 * fork 卡的**最后一个任务收尾**时（`done` 与 `cancelled` 都算），把它这段时间的记忆
 * append 到父卡，然后把自己的元数据写成「已合并 + 退役」。规则只写在这里，
 * 三个入口共用同一个函数：
 *
 *  - `closing.ts` 的 `memoryStep`：验收通过后的收尾流水线（`done`）；
 *  - `spawn.ts` 的 `cancelTask`：单任务取消（`cancelled`）；
 *  - `cascade.ts` 的级联取消：根任务被放弃时顺带停掉的班次（也是 `cancelled`）。
 *
 * 两条关键约束（改实现时先读这两条）：
 *
 *  - **只 append，不改父卡正文**：合并过去的是「经验」（父卡的 `memory/journal.jsonl`），
 *    不是「能力」（父卡 `CARD.md` 的正文 / 工具 / 模型）。后者是人写的配置，要 review；
 *    一个临时工干完一单就悄悄改掉父卡的岗位说明，等于把「能力分化」做成副作用。
 *    所以合并前后父卡 `CARD.md` 的字节必须不变（回归里按 md5 钉住）。
 *  - **幂等锚点是 `mergedAt`**：级联取消会把「收尾」这条路走两遍（根任务一次、被级联停掉的
 *    子任务各自又一次），失败重试也会再来一次。`mergedAt` 已存在就直接跳过。顺序也是因此定的：
 *    **先写记忆、后写卡** —— 记忆写成了卡没写成可以再跑一遍补上（`appendMemoryEntry` 自己
 *    还有 taskId+outcome 幂等）；反过来的话 `mergedAt` 一落盘，这段记忆就永远丢了。
 */
import { deps } from './contracts.ts';
import { appendMemoryEntry } from './memory.ts';
import { isTerminal, listTasks } from './task-store.ts';
import type { Task } from './task-store.ts';
import { activeMsOf } from './timer.ts';

export interface ForkMergeInput {
	/** fork 卡的 id：任务收尾时它是 `task.agent`。 */
	cardId: string;
	task: Task;
	/** 收尾路径：`done`（收尾流水线）或 `cancelled`（取消 / 级联取消）。 */
	outcome: 'done' | 'cancelled';
	/** 取消路径标 `partial`：合过去的只是片段，不是完整交接。 */
	partial?: boolean;
}

export interface ForkMergeResult {
	merged: boolean;
	/** 没合并的原因（只给测试与 stderr 看，不是错误：非临时卡收尾是常态）。 */
	reason?: 'not-ephemeral' | 'already-merged' | 'no-parent' | 'siblings' | 'no-writer' | 'failed';
}

/** 工作 N 分钟：用与预算 / 展示同一把尺子（`activeMsOf`），不自己算起止时间。 */
function workMinutes(task: Task): number {
	return Math.max(0, Math.round(activeMsOf(task) / 60_000));
}

/** 合并进父卡的那条记忆的头：一眼能看出「谁、哪一单、干了多久、什么终态」。 */
export function forkMergeHeader(task: Task, outcome: 'done' | 'cancelled', partial: boolean): string {
	// 终态照写（`cancelled` 也要能看出来），`partial` 只当尾巴追加——
	// 不然「被取消」和「做了一半」在父卡记忆里就分不出来了。
	const tail = partial ? `${outcome} · partial` : outcome;
	return `来自 ${task.agent}（${task.id}，工作 ${workMinutes(task)} 分钟，${tail}）`;
}

/**
 * 合并 + 退役；**不抛**（返回值里给原因）：收尾路径不能因为一次记账失败而把任务卡住。
 * 调用方需要日志时就自己判 `merged` / `reason`。
 */
export async function mergeForkCard(input: ForkMergeInput): Promise<ForkMergeResult> {
	const partial = input.partial === true;
	const { task } = input;
	try {
		// `deps()` 放 try 里：级联 / 取消的离线脚本可能根本没 `initHub`（它们不需要会话）。
		// 合并只是顺带记账，拿不到中枢就当「这次没合」，不算错误。
		const { readCard, patchCardMeta } = deps();
		const card = await readCard(input.cardId);
		// 老卡没有 `ephemeral`：那是常态，不是错误（只有 fork 出来的临时卡才合并）。
		if (!card || card.ephemeral !== true) return { merged: false, reason: 'not-ephemeral' };
		if (card.mergedAt) return { merged: false, reason: 'already-merged' };
		// 合并去向：`mergedInto` 是显式记录，`forkOf` 是 fork 时就有的父子链；两个都没有说明这张卡
		// 不是从已有卡 fork 出来的（例如数据被手改过），不猜。
		const parentId = card.mergedInto ?? card.forkOf ?? null;
		if (!parentId) return { merged: false, reason: 'no-parent' };
		// 没有写卡能力的假 deps：什么都不做，但**不能先写记忆**——否则记忆写了、卡上没痕
		// 迹，下次还会再写一条（幂等只按 taskId+outcome，重复调度同一单不会重写，但换一单就会）。
		if (!patchCardMeta) return { merged: false, reason: 'no-writer' };
		// 卡片上还有别的没落地的任务：那段记忆还没写完，等最后一个收尾的人来合。
		const tasks = await listTasks({ limit: 1000 });
		const sibling = tasks.find((item) => item.agent === card.id && item.id !== task.id && !isTerminal(item));
		if (sibling) return { merged: false, reason: 'siblings' };

		const result = task.result;
		const header = forkMergeHeader(task, input.outcome, partial);
		await appendMemoryEntry({
			v: 1,
			ts: Date.now(),
			taskId: task.id,
			// 记忆落在**父卡**的 journal 里：那才是「经验别丢」的落点。
			agent: parentId,
			workspaceId: task.workspaceId,
			// 取消路径没有交卷结论：`partial` 是任务侧已有的「不完整交接」标签。
			outcome: partial ? 'partial' : (result?.outcome ?? 'done'),
			did: `${header}\n${result?.did?.trim() || '（这个班次没有交卷就收尾了：只留下计时与状态）'}`,
			how: result?.how ?? '',
			pitfalls: result?.pitfalls ?? [],
			tools: result?.tools ?? [],
			evidence: result?.evidence ?? [],
			...(result?.cost ? { cost: result.cost } : {}),
		});
		// 后写卡：`mergedAt` 是幂等锚点，落盘之后这条路径就再也不会重放记忆。
		await patchCardMeta(card.id, {
			mergedInto: parentId,
			mergedAt: new Date().toISOString(),
			mergedFrom: task.id,
			mergedPartial: partial,
			retired: true,
		});
		return { merged: true };
	} catch {
		// 记账失败不回滚任务状态：调用方按「这次没合上」处理，下一单收尾会再试。
		return { merged: false, reason: 'failed' };
	}
}
