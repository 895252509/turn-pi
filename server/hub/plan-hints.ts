/**
 * blocked 步的「卡住原因 + 出路」（`hub_plan read` 的读侧提示，纯函数，不碰 IO）。
 *
 * 为什么单独一层：`plan-fold.ts` / `plan-derive.ts` / 只回答「这一步现在是什么状态」，不回答
 * 「为什么卡住、现在能动什么」。
 * 读的人看到 `blocked` 只能自己去翻任务历史——于是就有了「计划 blocked、又没有出路」的死锁体验。
 *
 * 两条硬约束（改文案前先读）：
 *  1. **原因必须是事实**：任务状态 + 任务里原文记着的 `error` / 最后一次迁移的 `reason` / `ref`，
 *     一个字都不编。任务里没留原因就写「没留」，不要猜。
 *  2. **给出的动作必须在这个状态下真能用**：终态（`cancelled` / `failed` / `done`）唤不醒，
 *     提示 `hub_send` 就是撒谎（`sendToTask` 会报 `E_TERMINAL`）；`exhausted` 得先 `hub_budget`
 *     加预算，否则 `hub_send` 撞 `E_BUDGET`；`interrupted` 里**已经交过卷**的（`result.did` 有正文）
 *     发话会把报告清掉（续跑迁移写 `result: null`），而 `hub_accept` 又只认 `reported` / `exhausted`
 *     （`E_STATE`）——这种只能等启动归一再验收。文案里出现的每个 `hub_*` 都必须是真实注册的
 *     工具名（`scripts/check-hub-blocked-hints.mjs` 对着 `hub-tools.ts` 的工具清单核）。
 *
 * 这里**不做**「这个任务算不算解阻塞任务」这类推定：只按既成状态给可用动作，不替人挑路。
 */
import { clip } from './util.ts';

/**
 * 提示层认的「情形」：**由 fold 的投影推出来**（`exec` / `debt` / `outcome`），不是状态字面量清单。
 *
 * 为什么按这个分：出路是由「欠谁一个动作」决定的——欠 `resume` 的只能续跑，欠 `budget` 的必须先加额度，
 * 终态唤不醒。`missing` 是「记录查不到」，不是任务事实，单独一类。
 */
export type HintSituation =
	| 'interrupted'
	| 'paused'
	| 'exhausted'
	| 'blocked'
	| 'accept'
	| 'running'
	| 'done'
	| 'failed'
	| 'cancelled'
	| 'missing'
	| 'other';

/** 从 fold 的三个投影推情形。**不读 `status` 字面量**：那是展示标签，判逻辑的真相在这里。 */
export function hintSituationOf(task: {
	exec?: string | null;
	outcome?: string | null;
	debt?: { owedBy?: string | null; actions?: readonly string[] | null } | null;
	status?: string | null;
}): HintSituation {
	if (task.outcome === 'done') return 'done';
	if (task.outcome === 'failed') return 'failed';
	if (task.outcome === 'cancelled') return 'cancelled';
	const actions = task.debt?.actions ?? [];
	if (actions.includes('resume')) return 'interrupted';
	if (actions.includes('send')) return 'paused';
	if (actions.includes('budget')) return 'exhausted';
	if (actions.includes('decide') || actions.includes('fix')) return 'blocked';
	if (actions.includes('accept')) return 'accept';
	if (task.exec === 'running') return 'running';
	return 'other';
}

/** 任务里跟「为什么卡住」有关的最小形状：只读事实，不引入 `task-store` 的整包依赖。 */
export interface HintTaskLike {
	id: string;
	/** 投影标签（只用于文案里的「任务处于 …」）；判定读下面三个 fold 投影。 */
	status: string;
	/** fold 的公共投影：执行态 / 欠账 / 落地结果。 */
	exec?: string | null;
	outcome?: string | null;
	debt?: { owedBy?: string | null; actions?: readonly string[] | null } | null;
	/** 卡住时系统 / 主脑 / 人写下的原因（`transition` 的 `error` 字段）。 */
	error?: string | null;
	/** 事实层：每条 = 一次状态迁移；原因只在主脑 / 人的显式动作里必填。 */
	history?: readonly { s: string; ref?: string; reason?: string }[] | null;
	/** 交卷正文：`result.did` 有正文 = 被重启打断前已经交过卷，只差收尾（事实，不猜）。 */
	result?: { did?: string | null } | null;
}

/** 一条提示的事实：情形（fold 投影推出）+ 展示标签 + 原始原因（没有就是没有，不合成）。 */
export interface HintTaskFact {
	id: string;
	/** 情形：分组的键、也是出路分支的键。 */
	situation: HintSituation;
	/** 展示用的投影标签（「任务处于 paused」这句话里的那个词）。 */
	status: string;
	/** 任务里原文留着的卡住原因（`error` · 该状态最后一次迁移的 `reason` · `ref`）。 */
	reason?: string;
	/** 已经交过卷（`result.did` 有正文）：`interrupted` 时出路是验收，不是发话续跑。 */
	reported?: boolean;
	/** 末条 `history` 的 `ref`（跟 `autoResumable` 同口径：自动续跑只认 `process-restart`）。 */
	lastRef?: string;
	/** `history` 里有 `ref=auto-resume`：系统已经自动续跑过它一次。 */
	autoResumed?: boolean;
}

/**
 * 任务 → 提示事实。原因只取任务里真有的那几个字段：先 `error`，再「该状态最后一次迁移」的
 * `reason` / `ref`（同一件事可能被记两处，去重后拼起来，不改写）。
 */
export function hintFactOf(task: HintTaskLike): HintTaskFact {
	const history = task.history ?? [];
	const last = [...history].reverse().find((entry) => entry.s === task.status) ?? history.at(-1);
	const parts: string[] = [];
	for (const value of [task.error, last?.reason, last?.ref]) {
		const text = String(value ?? '').trim();
		if (text && !parts.includes(text)) parts.push(text);
	}
	const reason = clip(parts.join(' · '), 200);
	const situation = hintSituationOf(task);
	const fact: HintTaskFact = { id: task.id, situation, status: task.status };
	if (reason) fact.reason = reason;
	if (String(task.result?.did ?? '').trim()) fact.reported = true;
	// 自动续跑是否已经试过 / 还会不会再拉：只读 history 的事实，不按状态猜。
	if (history.some((entry) => entry.ref === 'auto-resume')) fact.autoResumed = true;
	const lastRef = history.at(-1)?.ref;
	if (lastRef) fact.lastRef = lastRef;
	return fact;
}

export interface BlockedHintInput {
	planId: string;
	stepId: string;
	/** 这一步绑的任务事实（顺序无所谓：输出按状态分组，组内按任务 id 排）。 */
	tasks: readonly HintTaskFact[];
	/** 这一步的判断（`judgments` 最后一条的投影）。 */
	judgment: 'pending' | 'accepted' | 'rejected' | 'waived';
	/** 判断的理由（`rejected` 用它说清「上次为什么不过」）。 */
	judgmentReason?: string | null;
	/**
	 * 计划派生 blocked（= 有 blocked 步、没有 running 步）。
	 * 这个事实成立时，往这一步派新任务就能让计划自动回 active（`derivePlanStatus` 的 `&& !running`）。
	 */
	planBlocked: boolean;
}

/**
 * 情形分组的展示顺序：越「需要人动」的越靠前，未知垫底。
 * 这是**展示顺序**，不是状态白名单：判定与出路都在 `actionFor` 里按情形分支。
 */
const ORDER: readonly HintSituation[] = [
	'blocked',
	'exhausted',
	'interrupted',
	'accept',
	'paused',
	'cancelled',
	'failed',
	'done',
	'missing',
];

function orderOf(situation: HintSituation): number {
	const index = ORDER.indexOf(situation);
	return index === -1 ? ORDER.length : index;
}

/** 「卡住原因」那一行：任务 id（可能多个）+ 状态 + 原始记录（没有就明说没有）。 */
function describeFacts(situation: HintSituation, facts: readonly HintTaskFact[]): string {
	const ids = facts.map((fact) => fact.id).join('、');
	const status = facts[0]?.status ?? situation;
	const withReason = facts.filter((fact) => fact.reason);
	const recorded = withReason.length
		? facts.length === 1 && withReason.length === 1
			? `（原始记录：${withReason[0].reason}）`
			: `（原始记录：${withReason.map((fact) => `${fact.id}：${fact.reason}`).join('；')}）`
		: '（任务里没留 reason）';
	return `任务 ${ids} 处于 ${status}${recorded}`;
}

/**
 * 「现在能做」那一行。**每个分支都要能真跑通**：
 *  - `interrupted` → 没交卷的 `hub_send` 续跑（末条 `ref=process-restart` 的还会被启动自动续跑拉起）；
 *    已经交过卷的（`result.did` 有正文）续跑会把报告清掉，只能等启动归一回 `reported` 再验收；
 *  - `paused` / `blocked` → `hub_send` 真的会把它拉回 running（`sendToTask`）；
 *  - `exhausted` → 先 `hub_budget`（它自己也带 message 续跑），裸 `hub_send` 会撞 `E_BUDGET`；
 *  - `cancelled` / `failed` / `done` → 终态，`hub_send` 报 `E_TERMINAL`，只能走判断 + 新步 / 软删。
 */
function actionFor(situation: HintSituation, facts: readonly HintTaskFact[], input: BlockedHintInput): string {
	const ids = facts.map((fact) => fact.id).join(',');
	// 文案里的标签：优先用任务自己的投影标签；`missing` 这种没有任务记录的直接写情形名。
	const status = situation === 'missing' ? 'missing' : (facts[0]?.status ?? situation);
	const stepRef = `plan=${input.planId} step=${input.stepId}`;
	switch (situation) {
		case 'interrupted': {
			// 已交卷的那种：报告在 `result.did` 里，续跑迁移写 `result: null` 会把它扔掉；而 `hub_accept`
			// 只认 `reported` / `exhausted`（`accept.ts` 报 `E_STATE`）——先等启动归一（只补记账、不唤醒会话）。
			if (facts.some((fact) => fact.reported)) {
				return (
					`任务已经交过卷（原始记录 result.did 有正文，只是没走完收尾）：不要再给它发话——续跑会清掉这份报告；` +
					`hub_accept 只认 reported / exhausted（现在调会报 E_STATE），等启动归一把它补成 reported（interrupted → reported，只补记账不唤醒会话）再 hub_accept task=${ids}；` +
					`补不成（超过时效只标 stale、状态不动）就 hub_cancel task=${ids} 再用 addStep 新步承接`
				);
			}
			// 自动续跑只认末条 `ref=process-restart`（`autoResumable`）：别的来路停在 interrupted 的等不到它。
			const noAuto = facts.filter((fact) => fact.lastRef !== 'process-restart').map((fact) => fact.id);
			const wait = noAuto.length
				? `（${noAuto.join(',')} 的末条 history 不是 process-restart，自动续跑不会再拉它，只能 hub_send）`
				: '（也可以等系统自动续跑）';
			const tried = facts.some((fact) => fact.autoResumed) ? '；history 里有 ref=auto-resume：已经试过自动续跑' : '';
			return `hub_send task=${ids} text=… 续跑${wait}${tried}`;
		}
		case 'paused':
			return `hub_send task=${ids} text=… 恢复（断点摘要自动带上，不用手写前情）`;
		case 'exhausted': {
			// 烧完预算的那一轮里可能已经交过卷（`exhausted → reported` 这条边就是为它留的）：
			// 这种不用加预算，`hub_accept` 直接认 `exhausted`（`accept.ts`），打回则不认（只收 reported）。
			if (facts.some((fact) => fact.reported)) {
				return (
					`任务已经交过卷（原始记录 result.did 有正文）但停在 exhausted（预算用尽）：不用再加预算——` +
					`hub_accept task=${ids} decision=accept 直接验收（acceptTask 认 exhausted）；` +
					`想让它接着改：hub_budget task=${ids} addTokens=… message=…（附言不受 token 预算拦截；打回 hub_accept decision=reject 只收 reported）`
				);
			}
			return (
				`先用 hub_budget task=${ids} addTokens=…（或 addMs=…）加预算，再 hub_send task=${ids} 续跑——` +
				'裸 hub_send 会撞 E_BUDGET（超预算时 sendToTask 直接拒）；只想让它收尾就 hub_budget wrap:true'
			);
		}
		case 'blocked':
			return (
				`先照原始 reason 修前提，修完 hub_send task=${ids} 续跑；` +
				`前提改不了就 hub_plan update ${stepRef} acceptance=waived reason=… 再用 addStep 新步承接`
			);
		case 'cancelled':
		case 'failed':
			return (
				`任务是终态（${status}），唤不醒：只能 hub_plan update ${stepRef} acceptance=waived reason=… 再用 addStep 新步承接，` +
				`或 hub_plan update ${stepRef} dropStep=${input.stepId} reason=… 丢掉这一步`
			);
		case 'done':
			return `任务已经 done，卡在判断：hub_plan update ${stepRef} acceptance=accepted reason=…（或 acceptance=waived 决定不做）`;
		case 'missing':
			return (
				`任务记录查不到（可能已清理）：先 hub_status task=${ids} 核对，` +
				`再决定 hub_spawn planId=${input.planId} stepId=${input.stepId} 重派或 acceptance=waived`
			);
		default:
			return `先 hub_status task=${ids} 看现场，再按它的真实状态决定（续跑 / 加预算 / 承接）`;
	}
}

/**
 * 一步的提示行（不含缩进，调用方按自己的缩进拼）。
 * 返回空数组 = 这一步没有可说的卡点（调用方只在 blocked 步上调用）。
 */
export function blockedStepHints(input: BlockedHintInput): string[] {
	const lines: string[] = [];
	const grouped = new Map<HintSituation, HintTaskFact[]>();
	for (const fact of input.tasks) {
		// 直接构造 `HintTaskFact` 的调用方（纯函数测试）可以只给投影：情形按同一份规则推一次。
		const situation = fact.situation ?? hintSituationOf(fact);
		const list = grouped.get(situation);
		if (list) list.push(fact);
		else grouped.set(situation, [fact]);
	}
	const groups = [...grouped.entries()].sort((a, b) => orderOf(a[0]) - orderOf(b[0]) || a[0].localeCompare(b[0]));
	for (const [situation, facts] of groups) {
		facts.sort((a, b) => a.id.localeCompare(b.id));
		lines.push(`卡住原因：${describeFacts(situation, facts)}`);
		lines.push(`现在能做：${actionFor(situation, facts, input)}`);
	}
	// 判断层：rejected 也是 blocked 的一个来源（事实全 done 时尤其明显），出路只能是「再判一次」。
	if (input.judgment === 'rejected') {
		const reason = String(input.judgmentReason ?? '').trim();
		lines.push(`卡住原因：这一步的判断是 rejected（${reason ? `原始记录：${clip(reason, 200)}` : '没写 reason'}）`);
		lines.push(
			`现在能做：判断只能追加——hub_plan update plan=${input.planId} step=${input.stepId} acceptance=accepted reason=… 再判一次` +
				'（或 acceptance=waived 决定不做）',
		);
	}
	// 计划级：A 之后 blocked 计划允许派活，这条是那个死锁的出口，必须写在读侧。
	if (input.planBlocked) {
		lines.push(
			`现在能做：计划派生 blocked 且没有 running 步——直接 hub_spawn planId=${input.planId} stepId=${input.stepId} 派新任务，` +
				'派进去这一步就派生 running、计划自动回 active（不用谁去「解除 blocked」）',
		);
	}
	return lines;
}
