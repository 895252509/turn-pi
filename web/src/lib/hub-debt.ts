/**
 * 任务卡片上的「等谁」：由 fold 的公开状态 + `waitingFor` 驱动，不是从状态词猜的。
 *
 * 状态词（「在跑」「等待中」…）只是 fold 的**公开状态**：它说了「停在哪」，没说「该谁动手」。
 * 真正的语义在 `server/hub/task-fold.ts` 的这几个字段里：
 *  - `status`：公开 7 状态（queued/running/waiting/reported/done/failed/cancelled）；
 *  - `waitingFor{by, action}`：等待时欠谁一个动作（`send` / `answer` / `decide` / `fix` / `resume`…）；
 *  - `closing` / `interrupted`：内部布尔标记（收尾流水线中 / 被重启打断）。
 *
 * 三条纪律：
 *  1. **不从状态词推「等谁」**：同一个 `waiting`，等恢复（send）和等你答（answer）
 *     是两件事 —— 状态词一样，`waitingFor` 不同。这个文件里不拿状态词当分支键；
 *  2. **未知就说未知**：拿不到 `status`（旧服务 / 字段缺失）时回
 *     「未知（无状态依据）」，不回落到状态词，也不省略这一格；
 *  3. **零依赖**：不 import 任何模块（node 22 剥类型后 `scripts/check-web-hub-debt.mjs` 直接跑；
 *     `web/tsconfig.json` 不许 `.ts` 后缀的相对 import）。
 */

/** `TaskView.waitingFor` 的最小形状（服务端原样下发）。 */
export interface HubWaitingFor {
	by?: string | null;
	action?: string | null;
	reason?: string | null;
	ref?: string | null;
}

/** 判「等谁」需要的全部输入：就是 fold 的公开字段。 */
export interface HubDebtInput {
	/** 公开状态；`undefined` = 服务端没下发这个字段（旧服务）→ 未知。 */
	status?: string | null;
	/** 等待语义；null = 没在等。 */
	waitingFor?: HubWaitingFor | null;
	/** 内部标记：收尾流水线在跑。 */
	closing?: boolean | null;
	/** 内部标记：被重启打断（等系统续跑）。 */
	interrupted?: boolean | null;
	/** fold 的落地结果（`TaskView.final`），**不是** worker 交卷自述的那一栏。 */
	final?: string | null;
}

export interface HubDebtLabel {
	/** 状态词：徽标里的第一个词。 */
	word: string;
	/** 该谁动手；null = 不欠任何人（落地了），或未知（此时原因在 `word` 里）。 */
	who: string | null;
	/** 下一步怎么做：只放 title / tooltip，别塞进徽标。 */
	next: string | null;
}

/** 缺依据时的唯一文案：**不许**回落到某个状态词，也不许整格不渲染。 */
export const DEBT_UNKNOWN_LABEL = '未知（无状态依据）';

const STATUSES: readonly string[] = ['queued', 'running', 'waiting', 'reported', 'done', 'failed', 'cancelled'];

/** 缺依据（旧服务 / 字段不全）时的固定回执：不猜。 */
function unknownLabel(input: HubDebtInput | null | undefined): HubDebtLabel {
	const hadStatus = typeof input?.status === 'string' && input.status.length > 0;
	return {
		word: DEBT_UNKNOWN_LABEL,
		who: null,
		next: hadStatus ? '状态词认不出来（旧服务？）' : '服务端没给状态依据（status）',
	};
}

/** 该谁动手：只读 `waitingFor.by`（+ 动作细化话术），一个字都不看状态词。 */
function whoOf(by: string, action: string, interrupted: boolean): string | null {
	if (interrupted) return '等系统续跑';
	switch (by) {
		case 'main':
			if (action === 'send') return '等主脑恢复';
			if (action === 'answer') return '等主脑答';
			if (action === 'decide') return '等主脑决定';
			if (action === 'fix') return '等主脑补齐';
			return '等主脑';
		case 'user':
			if (action === 'answer') return '等你答';
			if (action === 'decide') return '等你决定';
			if (action === 'fix') return '等你补齐';
			return '等你';
		case 'system':
			return '等系统';
		case 'worker':
			if (action === 'answer') return '等执行者答';
			if (action === 'decide') return '等执行者决定';
			if (action === 'fix') return '等执行者补齐';
			return '等执行者';
		default:
			// 服务端加了新的 by：不猜，也不留白。
			return by ? `未知（不认识 by：${by}）` : '未知（等待没写 by）';
	}
}

/** 下一步：跟着动作走；落地了就没有「下一步」。 */
function nextOf(status: string, action: string | null, interrupted: boolean): string | null {
	if (status === 'done' || status === 'failed' || status === 'cancelled') return null;
	if (status === 'queued') return '系统会自动起会话，不用催';
	if (status === 'running') return '等这一轮跑完';
	if (status === 'reported') return '验收通过后进收尾';
	if (interrupted) return '重启后自动续跑或补记账';
	switch (action) {
		case 'send':
			return 'hub_send 一句就能续';
		case 'answer':
			return '答完自动续跑';
		case 'decide':
			return '给出决定后解挂';
		case 'fix':
			return '补齐材料后解挂';
		case 'merge':
		case 'cleanup':
			return '等收尾流水线自动跑';
		default:
			return null;
	}
}

/**
 * 状态词 + 等谁 + 下一步。**输入认不出来就返回未知**（不猜）。
 *
 * 纯函数、无 IO：`scripts/check-web-hub-debt.mjs` 拿 7 个公开状态 + `waitingFor` 细分逐行对。
 */
export function debtLabel(input: HubDebtInput | null | undefined): HubDebtLabel {
	if (!input) return unknownLabel(input);
	const status = typeof input.status === 'string' ? input.status : '';
	if (!STATUSES.includes(status)) return unknownLabel(input);
	const interrupted = input.interrupted === true;
	const closing = input.closing === true;
	const final = typeof input.final === 'string' && input.final ? input.final : null;
	// 落地了：`final` 优先于 status（failed/cancelled 的细节在 final 里）。
	if (final) {
		const word = final === 'done' ? '完成' : final === 'failed' ? '失败' : '已取消';
		return { word, who: null, next: null };
	}
	if (status === 'queued') return { word: '排队', who: '等系统起会话', next: nextOf(status, null, interrupted) };
	if (status === 'running') {
		// 收尾中的任务公开状态也是 running：徽标细分「收尾中」，下一步照实说。
		if (closing) return { word: '收尾中', who: '系统在收尾', next: '合并与清理自动跑，不用催' };
		return { word: '在跑', who: '执行中', next: nextOf(status, null, interrupted) };
	}
	if (status === 'reported') return { word: '待验收', who: '等直接派发会话验收', next: nextOf(status, null, interrupted) };
	if (status === 'waiting') {
		if (interrupted) return { word: '已中断', who: '等系统续跑', next: nextOf(status, null, true) };
		const action = typeof input.waitingFor?.action === 'string' ? String(input.waitingFor.action) : '';
		const by = typeof input.waitingFor?.by === 'string' ? String(input.waitingFor.by) : '';
		const word =
			action === 'send' ? '已暂停' :
			action === 'answer' ? '等决策' :
			action === 'decide' ? '等决定' :
			action === 'fix' ? '等补齐' :
			action === 'merge' || action === 'cleanup' ? '收尾中' : '等待中';
		return { word, who: whoOf(by, action, false), next: nextOf(status, action || null, false) };
	}
	// done / failed / cancelled（没有 final 字段时的兜底，旧服务可能缺 final）。
	const word = status === 'done' ? '完成' : status === 'failed' ? '失败' : '已取消';
	return { word, who: null, next: null };
}

/** 徽标 / 列表行的 tooltip：**必须带全**（状态词 · 等谁 · 下一步），空间再紧也不砍这一层。 */
export function debtTooltip(label: HubDebtLabel): string {
	const parts = [label.word];
	if (label.who) parts.push(label.who);
	if (label.next) parts.push(`下一步：${label.next}`);
	return parts.join(' · ');
}