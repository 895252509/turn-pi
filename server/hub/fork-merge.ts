/**
 * 临时卡记忆的**去向**：把卡自己 journal 里的条目搬到父卡（设计稿
 * `docs/superpowers/specs/2026-12-09-fork-merge-teardown-design.md` §0.1 / §4.1 的 `moveCardMemory`）。
 *
 * 合并的本质是**卡内记账的搬运**，跟「哪一单」没有因果关系：那条经验早就躺在卡自己的
 * `memory/journal.jsonl` 里（`closing.ts` 的 `memoryStep` 写 done、`spawn.ts` 的结算写
 * blocked/failed、取消与收尾失败路径写占位条目）。所以这个函数**只吃 `cardId`**：
 * 调用者只需要保证一条偏序 ——「等任务落地、记忆写完再调」。三个调用点都在 `transition`
 * 之后，偏序天然满足；把 `task` 传进来等于把「调用者知道的时序」当成「函数需要的数据」。
 *
 * 三条约束（改实现时先读这三条）：
 *
 *  - **只 append，不改父卡正文**：搬过去的是「经验」（父卡的 `memory/journal.jsonl`），
 *    不是「能力」（父卡 `CARD.md` 的正文 / 工具 / 模型）。后者是人写的配置，要 review；
 *    一个临时工干完一单就悄悄改掉父卡的岗位说明，等于把「能力分化」做成副作用。
 *    所以搬家前后父卡 `CARD.md` 的字节必须不变（回归里按 md5 钉住）。
 *  - **不 gate 任何东西**（D9）：不判「是不是最后一个任务」、不看 siblings。以前那套判定正是
 *    泄漏 ② 的成因 —— 当前任务自己还不是终态时，谁都不合。现在靠**可重放**解决：幂等键是
 *    `(taskId, outcome)`（`memory.ts` 的 `appendMemoryEntry`）→ 重放是 no-op，两个收尾先后跑
 *    也不会谁吞谁。**所以这里不加锁，也不比较收尾时刻**（那是反目标）。
 *  - **不碰卡字段**（D12）：`mergedAt` / `mergedInto` / `retired` 归 `finalizeForkCard`（下一步）。
 *    「记忆搬完、卡没 finalize」的窗口靠重放补，不靠卡上的锚点跳过。
 */
import { deps } from './contracts.ts';
import { appendMemoryEntry, appendUnreportedMemoryEntry, readMemoryEntries } from './memory.ts';
import { listTasks } from './task-store.ts';
import type { Task } from './task-store.ts';
import type { MemoryEntry } from './memory.ts';
import { activeMsOf } from './timer.ts';

export interface MoveCardMemoryResult {
	/** 这次有没有真的往父卡写东西（重放是 false，不是错误）。 */
	moved: boolean;
	/** 这次新写了几条。 */
	count: number;
	/** 卡 journal 里有条目没搬成（按条 try/catch 的结果）；调用方据此决定「这卡还没搬完」。 */
	incomplete: boolean;
	/** 没搬的原因（只给测试与 stderr 看，不是错误：非临时卡收尾是常态）。 */
	reason?: 'not-ephemeral' | 'no-parent' | 'no-entries' | 'no-hub' | 'failed';
}

/** 工作 N 分钟：用与预算 / 展示同一把尺子（`activeMsOf`），不自己算起止时间。 */
function workMinutes(task: Task | undefined): number {
	return task ? Math.max(0, Math.round(activeMsOf(task) / 60_000)) : 0;
}

/**
 * 搬过去那条的头：一眼能看出「谁、哪一单、干了多久、什么终态」。
 *
 * 「被取消」只能从**任务状态**看出来（卡 journal 的 outcome 只有 done/partial/blocked/failed），
 * 所以终态优先取 `task.status`；任务已经不在盘上就退回条目自己的 outcome（照搬，不猜）。
 */
export function movedEntryHeader(cardId: string, entry: MemoryEntry, task: Task | undefined): string {
	const tail = task ? (task.status === 'cancelled' ? 'cancelled · partial' : task.status) : entry.outcome;
	return `来自 ${cardId}（${entry.taskId}，工作 ${workMinutes(task)} 分钟，${tail}）`;
}

/**
 * 把这张卡 journal 里还没搬过的条目搬进父卡；**不抛**（返回值里给原因）：
 * 收尾 / 取消路径不能因为一次记账失败把任务卡住。
 *
 * 按条 try/catch（例如某条命中 `SECRET_RE`）：单条失败不阻断其它条，但整卡标 `incomplete`。
 */
export async function moveCardMemory(cardId: string): Promise<MoveCardMemoryResult> {
	const none = { moved: false, count: 0, incomplete: false };
	try {
		// `deps()` 放 try 里：级联 / 取消的离线脚本可能根本没 `initHub`（它们不需要会话）。
		const { readCard } = deps();
		const card = await readCard(cardId);
		// 老卡没有 `ephemeral`：那是常态，不是错误（只有 fork 出来的临时卡才搬）。
		if (!card || card.ephemeral !== true) return { ...none, reason: 'not-ephemeral' };
		// 搬运去向：`mergedInto` 是显式记录，`forkOf` 是 fork 时就有的父子链；两个都没有说明这张卡
		// 不是从已有卡 fork 出来的（例如数据被手改过），不猜。
		const parentId = card.mergedInto ?? card.forkOf ?? null;
		if (!parentId) return { ...none, reason: 'no-parent' };
		const entries = await readMemoryEntries(cardId);
		if (!entries.length) return { ...none, reason: 'no-entries' };
		// provenance 从任务里取（耗时、终态）；拿不到就照搬，只记日志。
		const tasks = await listTasks({ limit: 1000 }).catch(() => [] as Task[]);
		const byId = new Map(tasks.map((task) => [task.id, task]));
		let missing = 0;
		let count = 0;
		let failed = 0;
		for (const entry of entries) {
			const task = byId.get(entry.taskId);
			if (!task) missing += 1;
			try {
				const wrote = await appendMemoryEntry({
					...entry,
					// 记忆落在**父卡**的 journal 里：那才是「经验别丢」的落点。
					agent: parentId,
					did: `${movedEntryHeader(card.id, entry, task)}\n${entry.did}`,
				});
				// 已经搬过的（同 taskId + 同 outcome）返回 false：重放就是 no-op。
				if (wrote) count += 1;
			} catch (error) {
				failed += 1;
				process.stderr.write(
					`[hub] 临时卡 ${card.id} 的一条记忆没搬进父卡（任务 ${entry.taskId}）：${errorText(error)}\n`,
				);
			}
		}
		if (missing) {
			process.stderr.write(`[hub] 临时卡 ${card.id} 有 ${missing} 条记忆找不到对应任务：照搬，头里的工作时长记 0\n`);
		}
		return { moved: count > 0, count, incomplete: failed > 0 };
	} catch (error) {
		// `deps()` 抛 `E_NO_HUB`：级联 / 取消的离线脚本可能根本没 `initHub`（它们不需要会话）。
		// 搬家只是顺带记账，拿不到中枢就当「这次没搬」，不往 stderr 吵。
		if ((error as { code?: string })?.code === 'E_NO_HUB') return { ...none, reason: 'no-hub' };
		// 其余失败不回滚任务状态：调用方按「这次没搬上」处理，下一次收尾 / 启动对账会再搬一遍。
		process.stderr.write(`[hub] 临时卡 ${cardId} 的记忆搬家失败：${errorText(error)}\n`);
		return { moved: false, count: 0, incomplete: true, reason: 'failed' };
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 「收尾没走到底」的记账：取消 / 级联取消 / 收尾失败 / 没有委托出口这几条路径共用。
 *
 * 两步：① 给**卡自己**的 journal 补一条（D10：终态任务不能没有条目 —— 搬家搬的是 journal，
 * 没写就等于这段经验丢了）；② 把整卡搬去父卡。都不抛。
 *
 * 这里吃 `task` 是为了第 ① 步（要它的 id / agent / workspaceId / 耗时），
 * 搬家那一步只吃 `cardId`（§0.1）。
 */
export async function recordUnreportedAndMove(task: Task, did: string): Promise<MoveCardMemoryResult> {
	try {
		await appendUnreportedMemoryEntry(task, did);
	} catch (error) {
		process.stderr.write(
			`[hub] 任务 ${task.id} 的收尾条目没写进 ${task.agent} 的 journal：${errorText(error)}\n`,
		);
	}
	return moveCardMemory(task.agent);
}