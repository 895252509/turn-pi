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
 * 放在 `chat/` 而不是 `hub/`：判定只吃「忙不忙 / 队列几条 / 任务 id + 状态」这三个事实，
 * 不 import hub 的状态机（那会绕出 chat ⇄ hub 的环）；`status` 保持 string，
 * 任务状态的唯一真相仍在 `server/hub/task-store.ts`。
 */

/**
 * 会自行续跑 / 还没落地的任务状态。
 *
 * 为什么是这四个：
 *   - `running`：模型正在跑；归档不会停它；
 *   - `waiting`：交棒中，答案一到就回 `running`（`hub_answer` / 用户点一下）；
 *   - `paused`：安全点冻结，`hub_send` 一句就能恢复（**不是终态**）；
 *   - `reported`：已交卷待验收，归档会把它藏进「已归档」——用户说的「完成」就是这一档。
 * `queued` 不算：还没起会话，要等前面的活跑完才会被提上来（归档时它自己也动不了）。
 * `blocked` / `exhausted` 不算：它们停下来等的是人，不答就一直不动，跟归档不冲突。
 * `closing` 不算：验收已经发生，推进它的是服务端收尾流水线（不是会话自己起一轮），
 * 而且它马上落到 `done`；在这里拦只会挡住一条正在收口的链路。
 */
export const ARCHIVE_BLOCKING_TASK_STATUSES = ['running', 'waiting', 'paused', 'reported'] as const;

/** 任务状态 → 拒绝理由里的一句中文（只在命中时用，不做全量标签表）。 */
const TASK_STATUS_HINTS: Record<string, string> = {
	running: '运行中',
	waiting: '等决策（答了就续跑）',
	paused: '已暂停（可恢复）',
	reported: '已交卷待验收',
};

export interface ArchiveQueueSnapshot {
	steering: string[];
	followUp: string[];
}

export interface ArchiveTaskSnapshot {
	id: string;
	status: string;
}

export type ArchiveBlockReason = 'busy' | 'queued' | 'task';

/** 409 的响应体：`error` 是给人看的中文，`reason` 给机器判，明细各自带。 */
export interface ArchiveBlock {
	error: string;
	reason: ArchiveBlockReason;
	queue?: { steering: number; followUp: number };
	task?: { id: string; status: string };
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
	if (task && (ARCHIVE_BLOCKING_TASK_STATUSES as readonly string[]).includes(task.status)) {
		const statusHint = TASK_STATUS_HINTS[task.status] ?? task.status;
		// 班次会话：点明归属（责任在主脑），归档入口不替任何人改任务状态。
		return {
			error: `这是班次会话（任务 ${task.id}，${statusHint}），会话状态由中枢的任务状态决定；要让主脑先结束或取消该任务再归档`,
			reason: 'task',
			task: { id: task.id, status: task.status },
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
