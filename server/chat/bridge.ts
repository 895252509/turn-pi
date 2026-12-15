/**
 * 会话桥：中枢叫醒（前导节流 + 每小时窗口）与决策投递的计时状态。
 *
 * 计时器是这里最容易被拆坏的东西：节流窗口、积压补醒、dispose 清理必须落在同一处。
 * 所以队列字段（wakePending / wakeTimes / wakeTimer）跟着 bridge 走，Session 只留一个委托。
 */
export interface WakeLimits {
	minWakeInterval: number;
	wakeWindowMs: number;
	maxWakesPerHour: number;
}

/**
 * 未注入时的兜底：与 hub 的默认值一致（check:hub 会比对两者，防止悄悄漂移）。
 * 生产路径由 index 注入真实值；这里只是让不带 hub 的测试会话也能叫醒。
 */
export const DEFAULT_WAKE_LIMITS: WakeLimits = {
	minWakeInterval: 120_000,
	wakeWindowMs: 3_600_000,
	maxWakesPerHour: 30,
};

export interface SessionBridgeContext {
	sessionId(): string;
	disposed(): boolean;
	hubLocked(): boolean;
	busy(): boolean;
	prompt(text: string, mode?: 'prompt' | 'steer' | 'followUp'): Promise<void>;
	/** 未读摘要（谁、几条）；没有未读返回 null。内容由 hub 渲染，chat 只负责发出去。 */
	inboxSummary(sessionId: string): Promise<string | null>;
	limits?: WakeLimits;
}

export function createSessionBridge(ctx: SessionBridgeContext) {
	const limits = ctx.limits ?? DEFAULT_WAKE_LIMITS;
	let wakePending = false;
	let waking = false;
	let wakeTimes: number[] = [];
	let lastWakeAt = 0;
	let wakeTimer: ReturnType<typeof setTimeout> | undefined;

	/**
	 * 中枢叫醒：有未读消息就起一轮。
	 *
	 * 三条规则（见 docs/known-issues.md（原 docs/hub-decisions.md） §4.2）：
	 * - 前导节流：首条立即醒，之后 minWakeInterval 内只累积，窗口末补醒一次；
	 * - 窗口计数：每小时最多 maxWakesPerHour 次，超了只留 inbox + 角标，不再静默「永久失效」；
	 * - 文案只做摘要（谁、几条），完整内容仍由下次 prompt 排空时注入。
	 * 只读班次会话（hubLocked）不叫醒。
	 */
	async function wake(options: { urgent?: boolean } = {}): Promise<void> {
		if (ctx.disposed() || ctx.hubLocked()) return;
		if (ctx.busy() || waking) {
			wakePending = true;
			scheduleTrailingWake();
			return;
		}
		const now = Date.now();
		// 决策请求是交棒，不能等节流窗口：urgent 跳过 2 分钟合并，但仍受每小时上限约束。
		if (!options.urgent && lastWakeAt && now - lastWakeAt < limits.minWakeInterval) {
			wakePending = true;
			scheduleTrailingWake();
			return;
		}
		wakeTimes = wakeTimes.filter((at) => now - at < limits.wakeWindowMs);
		if (wakeTimes.length >= limits.maxWakesPerHour) return;
		waking = true;
		try {
			const summary = await ctx.inboxSummary(ctx.sessionId());
			if (!summary) return;
			wakeTimes.push(Date.now());
			lastWakeAt = Date.now();
			void ctx.prompt(summary, 'prompt').catch(() => undefined);
		} finally {
			waking = false;
		}
	}

	/** 节流窗口结束再补醒一次：窗口内的消息合一次，不丢最后一条。 */
	function scheduleTrailingWake(): void {
		if (wakeTimer || ctx.disposed()) return;
		const wait = Math.max(1_000, limits.minWakeInterval - (Date.now() - lastWakeAt));
		wakeTimer = setTimeout(() => {
			wakeTimer = undefined;
			if (!wakePending || ctx.disposed()) return;
			wakePending = false;
			void wake();
		}, wait);
		wakeTimer.unref?.();
	}

	/** 一轮结束后：如果期间有积压，补一次叫醒。 */
	async function onSettled(): Promise<void> {
		if (!wakePending) return;
		wakePending = false;
		await wake();
	}

	function dispose(): void {
		if (wakeTimer) clearTimeout(wakeTimer);
		wakeTimer = undefined;
		wakePending = false;
	}

	return { wake, onSettled, dispose };
}
