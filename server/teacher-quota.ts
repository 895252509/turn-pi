/**
 * 老师咨询的「每轮额度」状态机（纯内存，无 I/O）。
 *
 * 为什么单独一个文件：额度必须由 Session 持有，在「外部输入触发的执行轮次」边界重置
 * （普通用户消息、hub goal / hub_send / hub_answer / 定时唤醒），但不能被同一轮内部的
 * 连续工具调用或等待工具结果重置。工具执行器（custom-tools）只通过 TeacherQuotaPort
 * 拿快照 / 预占 / 结算；重置时机全部由 Session.prompt 决定。
 *
 * 计数口径：成功调用计数；失败不扣（预占后失败会退回）。并发调用先预占再结算，
 * 因此两个并行的 teacher_consult 也不能越过上限。跨轮迟到的结算按轮次号丢弃。
 */

export interface TeacherQuotaSnapshot {
	limit: number;
	/** 本轮已成功计入的调用次数。 */
	used: number;
	/** 本轮剩余可用次数（已扣除进行中的预占）。 */
	remaining: number;
	/** 外部输入轮次序号（从 1 开始，每次外部输入 +1）。 */
	turn: number;
}

export type TeacherQuotaReserveResult =
	| ({ ok: true; reservation: number } & TeacherQuotaSnapshot)
	| ({ ok: false; reason: 'disabled' | 'exhausted' } & TeacherQuotaSnapshot);

export interface TeacherQuotaPort {
	snapshot(): Promise<TeacherQuotaSnapshot>;
	reserve(): Promise<TeacherQuotaReserveResult>;
	settle(reservation: number, success: boolean): Promise<TeacherQuotaSnapshot>;
}

export class TeacherTurnQuota {
	private turn = 0;
	private used = 0;
	private seq = 0;
	/** reservation id → 所属轮次；进入下一轮时整批清空。 */
	private reservations = new Map<number, number>();

	/** 外部输入到达：开启新的一轮并清空计数（包括未结算的旧预占）。 */
	beginTurn(): void {
		this.turn += 1;
		this.used = 0;
		this.reservations.clear();
	}

	snapshot(limit: number): TeacherQuotaSnapshot {
		const safeLimit = normalizeLimit(limit);
		const reserved = this.reservations.size;
		return {
			limit: safeLimit,
			used: this.used,
			remaining: Math.max(0, safeLimit - this.used - reserved),
			turn: this.turn || 1,
		};
	}

	reserve(limit: number): TeacherQuotaReserveResult {
		const safeLimit = normalizeLimit(limit);
		const snapshot = this.snapshot(safeLimit);
		if (safeLimit <= 0) return { ok: false, reason: 'disabled', ...snapshot };
		if (snapshot.remaining <= 0) return { ok: false, reason: 'exhausted', ...snapshot };
		const reservation = ++this.seq;
		this.reservations.set(reservation, snapshot.turn);
		return { ok: true, reservation, ...this.snapshot(safeLimit) };
	}

	/** 结算一次预占：成功才计入 used；失败/异常退款；跨轮迟到的结算直接忽略。 */
	settle(reservation: number, success: boolean, limit: number): TeacherQuotaSnapshot {
		const turn = this.reservations.get(reservation);
		if (turn === undefined) return this.snapshot(limit);
		this.reservations.delete(reservation);
		if (turn === (this.turn || 1) && success) this.used += 1;
		return this.snapshot(limit);
	}
}

function normalizeLimit(value: number): number {
	const n = Number(value);
	if (!Number.isInteger(n) || n < 0) return 0;
	return Math.min(5, n);
}
