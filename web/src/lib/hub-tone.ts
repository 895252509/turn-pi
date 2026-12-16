/**
 * 中枢计划卡 / 判断层 / 事实层的「语义色类别」（0.3.0 C）。
 *
 * 为什么单独一个文件：`scripts/check-web-hub-ui.mjs` 直接 import 对数，不靠读 JSX 猜。
 * **零依赖**（node 22 剥类型后可直接跑）：不 import 任何模块。
 *
 * 三条纪律：
 *  - 颜色不是唯一信号：类别只加一层颜色，文字本身仍要能独立读出来（不做纯色块）；
 *  - 只认 CSS 令牌：类别 → `app.css` / `theme.css` 里已有的变量（`HUB_TONE_VARS`），
 *    不写死十六进制，暗色 / 亮色两套主题都成立；
 *  - `pending` 不上色：全部染色等于全都不显眼。
 */

export type HubTone = 'accent' | 'ok' | 'err' | 'warn' | 'muted' | 'none';

/** 类别 → CSS 变量名。颜色只从这里来，组件和样式都不许自己挑颜色。 */
export const HUB_TONE_VARS: Record<Exclude<HubTone, 'none'>, string> = {
	accent: '--accent',
	ok: '--ok',
	err: '--err',
	warn: '--warn',
	muted: '--muted',
};

/** 计划状态（`PlanStatus`）→ 类别：进行中=强调，完成=绿，阻塞=红，取消=橙。 */
export function planStatusTone(status: string | null | undefined): HubTone {
	switch (String(status ?? '')) {
		case 'active':
			return 'accent';
		case 'done':
			return 'ok';
		case 'blocked':
			return 'err';
		case 'cancelled':
			return 'warn';
		default:
			// pending / 未知状态：不上色（未知就保持中性，不假装它是某种结论）。
			return 'none';
	}
}

/** 判断层（`acceptance.state`）→ 类别：接受=绿，驳回=红，豁免=灰，未判断=不上色。 */
export function acceptanceTone(state: string | null | undefined): HubTone {
	switch (String(state ?? '')) {
		case 'accepted':
			return 'ok';
		case 'rejected':
			return 'err';
		case 'waived':
			return 'muted';
		default:
			return 'none';
	}
}

/** 事实层 `progress` 的最小形状（`HubStepProgress` 的子集）。 */
export interface StepProgressLike {
	phase?: string | null;
	counts?: {
		done?: number | null;
		running?: number | null;
		awaitingAccept?: number | null;
		failed?: number | null;
		cancelledAfterReport?: number | null;
		cancelledBare?: number | null;
	} | null;
}

function count(value: unknown): number {
	const n = Number(value ?? 0);
	return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * 事实层（「已结算 · 完成 1 / 取消 1」）→ 类别。
 *
 * 优先级是刻意的：**异常先于正常**。有失败先红，有取消先橙，
 * 都轮不到才说「在跑（强调）/ 完成（绿）/ 未开始（灰）」——
 * 一张结算过的卡里只要有一个取消，就不该整行染成成功绿。
 */
export function stepProgressTone(progress: StepProgressLike | null | undefined): HubTone {
	if (!progress) return 'none';
	const counts = progress.counts ?? {};
	const failed = count(counts.failed);
	const cancelled = count(counts.cancelledAfterReport) + count(counts.cancelledBare);
	const done = count(counts.done);
	const running = count(counts.running) + count(counts.awaitingAccept);
	if (failed > 0) return 'err';
	if (cancelled > 0) return 'warn';
	if (progress.phase === 'active' || running > 0) return 'accent';
	if (done > 0) return 'ok';
	if (progress.phase === 'settled' || progress.phase === 'idle') return 'muted';
	return 'none';
}

/** 任务（fold 的公开状态 + 内部标记）的最小形状。 */
export interface TaskToneLike {
	status?: string | null;
	waitingFor?: { by?: string | null; action?: string | null } | null;
	closing?: boolean | null;
	interrupted?: boolean | null;
}

/**
 * 任务徽标 → 类别。
 *
 * 语义分档与计划侧同一套（进行中=强调 / 完成=绿 / 失败=红 / 要人动手=橙 / 停着不动=灰 /
 * 未知不上色），但**依据是 fold 的公开状态 + waitingFor**，不是状态词猜归属：
 * 同一个 `warn` 既包括「暂停着等主脑」也包括「等人决定」—— 它们都是「要人动手」。
 *
 * `status` 缺失或认不出（旧服务）→ `none`：未知就保持中性，不假装它是某种结论。
 */
export function taskTone(task: TaskToneLike | null | undefined): HubTone {
	if (!task) return 'none';
	switch (String(task.status ?? '')) {
		case 'done':
			return 'ok';
		case 'failed':
			return 'err';
		case 'cancelled':
			return 'warn';
		case 'queued':
			return 'muted';
		default:
			break;
	}
	if (task.status === 'running') return 'accent';
	if (task.status === 'reported') return 'accent';
	if (task.status === 'waiting') {
		// 会话丢了等系统续跑：这是故障（不是等人发话），用 err。
		if (task.interrupted === true) return 'err';
		if (task.waitingFor?.by === 'system' && task.waitingFor?.action === 'resume') return 'err';
		// 等待中：会话还在，等人发话（恢复 / 答题 / 决定 / 补齐）。
		return 'warn';
	}
	return 'none';
}

/** 类别 → class 后缀；`none` 不加类（不上色）。 */
export function toneClass(tone: HubTone): string {
	return tone === 'none' ? '' : `hub-tone-${tone}`;
}

/** 拼 className：基础类 + 类别（`none` 时只留基础类）。 */
export function withTone(base: string, tone: HubTone): string {
	return [base, toneClass(tone)].filter(Boolean).join(' ');
}
