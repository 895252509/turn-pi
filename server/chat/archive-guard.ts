/**
 * 归档保护：会话不能「一边被归档、一边还能自己动起来」。
 *
 * 归档只是 UI 元数据（`catalog.ts` 的 marker 文件），**不暂停、不取消**任何东西。
 * 所以只要会话还有可能自行动作，归档就是假的：列表里看不见了，它照样会跑完、照样会接着跑。
 * 三种情形共用一条理由，命中就**拒绝**（409），而且必须在写 marker **之前**判：
 *
 *   ① 正在运行：`chat.busy`；
 *   ② 不在运行但有插话：`chat.queue()` 的 steering / followUp 非空 —— 这一轮一结束，
 *      队列里的消息就被送进去，等于「马上要续跑」；
 *   ③ 有会自行续跑 / 还没落地的任务：该会话的 hub 任务 running（在跑）/ waiting（等决策，
 *      答了就续跑）/ paused（安全点冻结，可恢复）/ reported（已交卷待验收：归档会把它藏起来）。
 *
 * **只拦，不给一键出路**（用户 2026-12 的决定）：归档只是一个 UI 标记，一次误点会把同事正在跑的活
 * 藏起来甚至中止；拦截就是结论。两种会话的归属不同：
 *   - 手动会话（没有 hub 任务）：设什么可处理的东西，等它跑完 / 队列空了就行；
 *   - 班次会话（挂着 hub 任务）：会话状态由中枢的任务状态决定，责任在主脑——
 *     它先用 `hub_accept` / `hub_cancel` 处理任务，任务落地后归档自然 200。
 * 所以 409 body 里**没有 `hint`**，前端也不渲染「取消任务 / 验收后归档」按钮：
 * 被拦时按钮置灰、文案就是这里的 `error`（说清原因与责任，不带可执行动作）。
 * 归档入口永远**不**替用户或主脑改任务状态（只读任务状态）。
 *
 * 放在 `chat/` 而不是 `hub/`：判定只吃「忙不忙 / 队列几条 / 任务的公开状态与 waitingFor」这三个事实，
 * 不 import hub 的 fold（那会绕出 chat ⇄ hub 的环）；形状由调用方从 `taskClaim` 原样传进来，
 * 任务情形的唯一真相仍是 `server/hub/task-fold.ts` 的 fold。
 */

/**
 * 会自行续跑 / 还没落地的任务：**按 fold 的公开状态 + `waitingFor`** 判（P1 的 7 状态模型）。
 *
 * 由此推出的四类命中（与旧投影口径逐一对上）：
 *   - `running`：模型正在跑（收尾中的任务公开状态也是 running）；归档不会停它；
 *   - `waiting + send`：暂停着，**一句 hub_send 就能恢复**，不是终态；
 *   - `waiting + answer`：交棒中，答案一到就回 `running`；
 *   - `reported`：已交卷待验收，归档会把它藏进「已归档」——用户说的「完成」就是这一档。
 *
 * 不拦的（同一份判据推出，不需要再列清单）：
 *   - `queued`：等系统起会话，自己动不了；
 *   - `waiting + decide/fix`：停下来等的是人，不答就一直不动；
 *   - `waiting + interrupted`：会话已经没了，等系统续跑（不会自己动）；
 *   - 终态（done / failed / cancelled）。
 */
export type ArchiveTaskBlock = 'running' | 'frozen' | 'answer' | 'accept';

/** 每类命中在拒绝理由里的那一句中文（只在命中时用，不做全量标签表）。 */
const TASK_BLOCK_HINTS: Record<ArchiveTaskBlock, string> = {
	running: '运行中',
	frozen: '已暂停（可恢复）',
	answer: '等决策（答了就续跑）',
	accept: '已交卷待验收',
};

/** 归档保护的任务形状：fold 的公开状态 + 等待语义（`taskClaim` 原样下发的字段）。 */
export interface ArchiveTaskSnapshot {
	id: string;
	status: string;
	waitingFor?: { by?: string; action?: string } | null;
	interrupted?: boolean | null;
}

export interface ArchiveQueueSnapshot {
	steering: string[];
	followUp: string[];
}

export type ArchiveBlockReason = 'busy' | 'queued' | 'task';

/** 409 的响应体：`error` 是给人看的中文，`reason` 给机器判，明细各自带。 */
export interface ArchiveBlock {
	error: string;
	reason: ArchiveBlockReason;
	queue?: { steering: number; followUp: number };
	task?: { id: string; status: string; waitingFor: { by?: string; action?: string } | null };
}

/** 命中的是哪一类（null = 这个任务不影响归档）。顺序即理由的优先级。 */
export function archiveBlockingTask(task: ArchiveTaskSnapshot): ArchiveTaskBlock | null {
	if (task.status === 'running') return 'running';
	if (task.status === 'reported') return 'accept';
	if (task.status !== 'waiting') return null;
	const action = task.waitingFor?.action;
	// 交棒中（等 `answer`）：答案一到就续跑 —— 比「暂停」更具体，先说它。
	if (action === 'answer') return 'answer';
	// 暂停但**能一句话恢复**（等 `send`）。等 decide/fix 或等系统续跑的不在这一档：
	// 不答 / 不续它就自己不动（旧清单里 blocked / exhausted / interrupted 同样不拦）。
	if (action === 'send' && task.interrupted !== true) return 'frozen';
	return null;
}

/**
 * 判定顺序（同时命中多条时先报哪条）：
 *   1. `busy`：这一刻最硬的事实，用户不需要再理解队列 / 任务；
 *   2. `queued`：不在跑但队列里有东西，**马上**就会续上，比任务状态更直接；
 *   3. `task`：任务层面的长期事实（等决策 / 冻结），解扣的动作也最慢。
 * 三条都只是「拒绝的理由」，顺序不影响结论，只影响一句话怎么说。
 */
export function archiveBlock(input: {
	busy?: boolean | null;
	queue?: ArchiveQueueSnapshot | null;
	task?: ArchiveTaskSnapshot | null;
}): ArchiveBlock | null {
	if (input.busy) {
		return { error: '这一轮还在运行，结束再归档', reason: 'busy' };
	}
	// 队列读不到（会话没打开）按空算：没有会话对象就没有待发送的消息。
	const steering = input.queue?.steering?.length ?? 0;
	const followUp = input.queue?.followUp?.length ?? 0;
	if (steering + followUp > 0) {
		return {
			error: `队列里还有 ${steering + followUp} 条待发送消息（插话 ${steering} / 续聊 ${followUp}），处理完再归档`,
			reason: 'queued',
			queue: { steering, followUp },
		};
	}
	const task = input.task;
	const block = task ? archiveBlockingTask(task) : null;
	if (task && block) {
		// 班次会话：点明归属（责任在主脑），归档入口不替任何人改任务状态。
		return {
			error: `这是班次会话（任务 ${task.id}，${TASK_BLOCK_HINTS[block]}），会话状态由中枢的任务状态决定；要让主脑先结束或取消该任务再归档`,
			reason: 'task',
			task: { id: task.id, status: task.status, waitingFor: task.waitingFor ? { ...task.waitingFor } : null },
		};
	}
	return null;
}

/** HTTP 分支的结果：路由层只负责 `json(res, status, body)`，判定与写盘都在这里。 */
export interface ArchiveApplyResult {
	status: number;
	body: Record<string, unknown>;
}

/**
 * `POST /api/session/archive` 的整段逻辑（除了解析 body / 查 chat 之外）。
 *
 * 关键约束：**先判后写**。命中时直接 409 返回，`save` 一次都不调 —— 这样不可能出现
 * 「marker 写了一半再回滚」的窗口，也就不用为回滚写补偿逻辑。
 * 恢复归档（`archived === false`）不受保护限制：解除一个元数据不需要会话停稳。
 */
export async function applySessionArchive(input: {
	sessionId: string;
	archived: boolean;
	busy?: boolean | null;
	queue?: ArchiveQueueSnapshot | null;
	task?: ArchiveTaskSnapshot | null;
	/** 真正的写盘入口（`chat/catalog.ts` 的 `setSessionArchived`），测试里可注入 spy。 */
	save: (sessionId: string, archived: boolean) => Promise<unknown>;
}): Promise<ArchiveApplyResult> {
	if (input.archived) {
		const blocked = archiveBlock(input);
		if (blocked) return { status: 409, body: { ...blocked } };
	}
	try {
		return { status: 200, body: { ok: true, ...((await input.save(input.sessionId, input.archived)) as object) } };
	} catch (error) {
		return { status: 404, body: { error: error instanceof Error ? error.message : String(error) } };
	}
}
