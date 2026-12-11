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
 *  - **不碰卡字段**（D12）：搬家这一步不写 `mergedAt` / `mergedInto` / `retired`；
 *    那三个是 `finalizeForkCard` 的事。崩在中间的窗口靠重放补，不靠卡上的锚点跳过。
 */
import { deps } from './contracts.ts';
import { appendMemoryEntry, appendUnreportedMemoryEntry, readMemoryEntries } from './memory.ts';
import { isTerminal, listTasks } from './task-store.ts';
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
	return reconcileForkCards(task.agent);
}

/* --------------------------- finalize：这张卡去哪（D4 / D12 / D13） --------------------------- */

export interface FinalizeResult {
	/** 真的做了收尾动作（进回收站或标了 `retired`）。 */
	finalized: boolean;
	reason?:
		| 'not-ephemeral'
		| 'no-parent'
		| 'siblings'
		| 'no-writer'
		| 'memory-doc-undelivered'
		| 'trashed'
		| 'kept-with-diff'
		| 'kept';
	/** 有差异时留下的字段名（给 UI / 日志看）。 */
	pending?: string[];
}

/**
 * 这张临时卡合完之后去哪：零差异 → 进回收站；有差异 → 保留 + 标 `pendingConfigMerge`。
 *
 * 与搬家的分工（设计稿 §4.1）：搬家（`moveCardMemory`）每次终态后都做、不 gate 任何东西；
 * **删除的前置条件是「记忆已搬完」**（D6），所以删除只能在这里、而且只能晚于搬家。
 * `retired` 也只写在这里（D12）。
 *
 * 「只有确证零差异才删」：`configChanges` 没注入 / 抛错 / 返回不了东西 → **一律保留**。
 * 误删一张卡的成本比多留一张高得多。
 */
export async function finalizeForkCard(cardId: string): Promise<FinalizeResult> {
	const kept = (reason: FinalizeResult['reason'], pending?: string[]): FinalizeResult => ({
		finalized: false,
		reason,
		...(pending ? { pending } : {}),
	});
	try {
		const { readCard, patchCardMeta } = deps();
		const card = await readCard(cardId);
		if (!card || card.ephemeral !== true) return kept('not-ephemeral');
		if (!patchCardMeta) return kept('no-writer');
		// 还有没落地的任务：那段记忆还在写，等最后一个收尾的人来 finalize。
		const tasks = await listTasks({ limit: 1000 }).catch(() => [] as Task[]);
		if (tasks.some((item) => item.agent === cardId && !isTerminal(item))) return kept('siblings');
		const parentId = card.mergedInto ?? card.forkOf ?? null;
		if (!parentId) return kept('no-parent');
		// `retired` / `mergedInto` / `mergedAt` 三个字段只在这里写（D12）：搬家一个卡字段都不碰。
		const retire = (patch: { pendingConfigMerge?: string[] }) =>
			patchCardMeta(cardId, { retired: true, mergedInto: parentId, mergedAt: new Date().toISOString(), ...patch });

		// 差异：算不出来就当「有差异」（只有确证零差异才删）。
		let changes: string[] | null = null;
		try {
			changes = (await deps().configChanges?.(cardId)) ?? null;
		} catch {
			changes = null;
		}

		// 有差异：保留 + 标待合字段，②（`mergeApply`）才能把它合回去。
		if (changes && changes.length) {
			await retire({ pendingConfigMerge: changes });
			return { finalized: true, reason: 'kept-with-diff', pending: changes };
		}

		// 零差异（或算不出来）：先把 `MEMORY.md` 送进父卡 `incoming/`，送不到就不删（D6）。
		// 注：`configChanges` 算不出来时**不走删除**，所以下面这段只在确证零差异时执行。
		if (changes === null) {
			await retire({});
			return kept('kept');
		}
		const delivered = await deps().deliverIncomingMemory?.(cardId).catch(() => ({ delivered: false, reason: 'failed' }));
		if (!delivered?.delivered) return kept('memory-doc-undelivered');
		const trashed = await deps().trashCard?.(cardId).catch(() => ({ ok: false, reason: 'failed' }));
		if (!trashed?.ok) return kept('kept', []);
		return { finalized: true, reason: 'trashed' };
	} catch (error) {
		process.stderr.write(`[hub] 临时卡 ${cardId} 收尾失败：${errorText(error)}\n`);
		return kept('kept');
	}
}

/**
 * 一张临时卡的全套：先搬记忆，再（没有活任务时）finalize。整体不抛 ——
 * 三个调用点的既有纪律是「记账失败不阻断」。
 */
export async function reconcileForkCards(cardId: string): Promise<MoveCardMemoryResult & { finalize?: FinalizeResult }> {
	const moved = await moveCardMemory(cardId);
	if (moved.incomplete) {
		// 没搬完就不 finalize（D6）：否则一张丢了的经验跟着卡一起进回收站。
		process.stderr.write(`[hub] 临时卡 ${cardId} 还有记忆没搬完：这轮不 finalize\n`);
		return { ...moved };
	}
	try {
		return { ...moved, finalize: await finalizeForkCard(cardId) };
	} catch (error) {
		process.stderr.write(`[hub] 临时卡 ${cardId} 的对账失败：${errorText(error)}\n`);
		return { ...moved };
	}
}

/* ------------------------------ 启动对账（兜底 ③） ------------------------------ */

/** 一次启动最多对多少张卡：剩下的下次再说（启动路径不该被一批卡拖住）。 */
export const STARTUP_RECONCILE_LIMIT = 20;

export interface StartupCardReconcileResult {
	reconciled: string[];
	/** 超出上限、留给下次启动的。 */
	deferred: number;
	orphans: string[];
	/** 回收站里真删掉的目录名。 */
	drained: string[];
	/** 各卡 `incoming/done/` 里真删掉的条目（`<卡>/<done>/<子目录>`；超过 7 天的，S3c）。 */
	drainedIncoming: string[];
}

/**
 * 启动时的卡层对账（`index.ts` 在 `reconcileTasks` 之后调）：
 * 孤儿目录只报告不删（D8）、回收站超期的真删（D13）、每张临时卡跑一次 `reconcileForkCards`（上限 20）。
 *
 * 参数全部可注入：卡列表与单张对账都能替掉，否则「上限 20」这条只能靠看代码确认。
 */
export async function startupCardReconcile(
	options: {
		limit?: number;
		listCards?(): Promise<{ id: string; ephemeral?: boolean }[]>;
		reconcile?(cardId: string): Promise<unknown>;
		scanOrphans?(): Promise<string[]>;
		drainTrash?(): Promise<string[]>;
		/** `incoming/done/` 超期清理（S3c）；默认从 `hub/memory-integration.ts` 动态拿。 */
		drainIncomingDone?(): Promise<string[]>;
	} = {},
): Promise<StartupCardReconcileResult> {
	const limit = options.limit ?? STARTUP_RECONCILE_LIMIT;
	const list = options.listCards ?? (() => deps().listCards() as Promise<{ id: string; ephemeral?: boolean }[]>);
	const reconcile = options.reconcile ?? ((cardId: string) => reconcileForkCards(cardId));
	// 卡目录那一层的两个扫描默认从 `agent/cards.ts` 拿（动态 import：离线用例全部注入假的）。
	const scan = options.scanOrphans ?? (async () => (await import('../agent/cards.ts')).scanOrphanCardDirs());
	const drain = options.drainTrash ?? (async () => (await import('../agent/cards.ts')).drainTrash());
	const drainIncoming = options.drainIncomingDone ?? (async () => (await import('./memory-integration.ts')).drainIncomingDone());
	// 三个都包 try：启动路径不能因为「卡这一层出事了」而不起（判据里写的「不抛」连依赖本身抛错也算）。
	const orphans = await scan().catch((error: unknown) => {
		process.stderr.write(`[hub] 孤儿卡目录扫描失败：${errorText(error)}\n`);
		return [] as string[];
	});
	const drained = await drain().catch((error: unknown) => {
		process.stderr.write(`[hub] 回收站清理失败：${errorText(error)}\n`);
		return [] as string[];
	});
	const drainedIncoming = await drainIncoming().catch((error: unknown) => {
		process.stderr.write(`[hub] incoming/done 清理失败：${errorText(error)}\n`);
		return [] as string[];
	});
	const all = await list()
		.catch((error: unknown) => {
			process.stderr.write(`[hub] 启动卡对账读不到卡列表：${errorText(error)}\n`);
			return [] as { id: string; ephemeral?: boolean }[];
		})
		.then((cards) => cards.filter((card) => card.ephemeral === true));
	const picked = all.slice(0, Math.max(0, limit));
	const reconciled: string[] = [];
	for (const card of picked) {
		try {
			await reconcile(card.id);
			reconciled.push(card.id);
		} catch (error) {
			process.stderr.write(`[hub] 启动对账 ${card.id} 失败：${errorText(error)}\n`);
		}
	}
	return { reconciled, deferred: Math.max(0, all.length - picked.length), orphans, drained, drainedIncoming };
}