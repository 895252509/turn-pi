/**
 * 任务卡片上的「等谁」：由 fold 的 `debt.owedBy` 驱动，不是从状态词猜的。
 *
 * 状态词（「已暂停」「等决策」…）只是 fold 的**投影标签**：它说了「停在哪」，没说「该谁动手」。
 * 真正的语义在三个字段里（`server/hub/task-fold.ts`）：
 *  - `debt.owedBy`：欠谁一个动作（`main` / `user` / `budget` / `system` / `executor`）；
 *  - `debt.actions`：欠什么（`send` / `answer` / `budget` / `accept` / `merge` / `cleanup` /
 *    `resume` / `decide` / `fix` / `execute`）；
 *  - `exec` / `outcome`：还有人在跑吗、落地了没有。
 *
 * 三条纪律：
 *  1. **不从状态词推「等谁」**：同一个「等决策」，主脑欠的（派活者决策）和你欠的（用户决策）
 *     是两件事 —— 状态词一样，`owedBy` 不同。这个文件里不出现状态字面量；
 *  2. **未知就说未知**：拿不到 `debt` / `exec` / `outcome`（旧服务 / 字段缺失）时回
 *     「未知（无状态依据）」，不回落到状态词，也不省略这一格；
 *  3. **零依赖**：不 import 任何模块（node 22 剥类型后 `scripts/check-web-hub-debt.mjs` 直接跑；
 *     `web/tsconfig.json` 不许 `.ts` 后缀的相对 import）。
 */

/** `TaskView.debt` 的最小形状（服务端原样下发）。 */
export interface HubDebt {
	owedBy?: string | null;
	actions?: readonly string[] | null;
	since?: number | null;
}

/** 判「等谁」需要的全部输入：就是 fold 的投影字段。 */
export interface HubDebtInput {
	/** 投影标签：只用来判断「服务端到底给没给依据」，不参与「等谁」的推导。 */
	status?: string | null;
	/** `undefined` = 服务端没下发这个字段（旧服务）→ 未知；`null` = 明确不欠账。 */
	debt?: HubDebt | null;
	/** 执行态：`none` / `running` / `frozen`。 */
	exec?: string | null;
	/** fold 的落地结果（`TaskView.final`），**不是** worker 交卷自述的那一栏。 */
	outcome?: string | null;
}

export interface HubDebtLabel {
	/** 状态词（= 投影标签）：徽标里的第一个词。 */
	word: string;
	/** 该谁动手；null = 不欠任何人（落地了），或未知（此时原因在 `word` 里）。 */
	who: string | null;
	/** 下一步怎么做：只放 title / tooltip，别塞进徽标。 */
	next: string | null;
}

/** 缺依据时的唯一文案：**不许**回落到某个状态词，也不许整格不渲染。 */
export const DEBT_UNKNOWN_LABEL = '未知（无状态依据）';

const EXEC_STATES: readonly string[] = ['none', 'running', 'frozen'];
const OUTCOMES: readonly string[] = ['done', 'failed', 'cancelled'];

/** 一笔欠账只显示一个「等谁」：按这个顺序挑第一个认得的动作。 */
const ACTION_ORDER: readonly string[] = [
	'answer',
	'send',
	'budget',
	'accept',
	'execute',
	'merge',
	'cleanup',
	'resume',
	'decide',
	'fix',
];

/** 三个字段齐了才算「有依据」：缺一个就可能是旧服务，不能拿另外两个硬凑。 */
function hasFacts(input: HubDebtInput | null | undefined): boolean {
	if (!input) return false;
	if (typeof input.exec !== 'string' || !EXEC_STATES.includes(input.exec)) return false;
	if (input.debt === undefined) return false;
	if (input.outcome === undefined) return false;
	if (input.outcome !== null && !OUTCOMES.includes(String(input.outcome))) return false;
	return true;
}

function unknownLabel(input: HubDebtInput | null | undefined): HubDebtLabel {
	const hadStatus = typeof input?.status === 'string' && input.status.length > 0;
	return {
		word: DEBT_UNKNOWN_LABEL,
		who: null,
		next: hadStatus ? '只拿到状态词（旧服务），没有 debt / exec 依据' : '服务端没给状态依据（debt / exec）',
	};
}

function pickAction(debt: HubDebt | null): string | null {
	const actions = debt?.actions ?? [];
	for (const action of ACTION_ORDER) {
		if (actions.includes(action)) return action;
	}
	return null;
}

/** 状态词：只由 (outcome, exec, debt) 推出来 —— 与 fold 的投影标签同一套语义。 */
function wordOf(exec: string, debt: HubDebt | null, outcome: string | null, action: string | null): string | null {
	switch (outcome) {
		case 'done':
			return '完成';
		case 'failed':
			return '失败';
		case 'cancelled':
			return '已取消';
		default:
			break;
	}
	if (exec === 'running') return '在跑';
	if (!debt) return exec === 'none' ? '排队' : null;
	switch (action) {
		case 'send':
			return '已暂停';
		case 'answer':
			return '等决策';
		case 'budget':
			return '预算用尽';
		case 'accept':
			return '待验收';
		case 'merge':
		case 'cleanup':
			return '收尾中';
		case 'resume':
			return '已中断';
		case 'decide':
		case 'fix':
			return '等决定';
		default:
			return null;
	}
}

/** 该谁动手：只读 `debt.owedBy`（+ 动作细化话术、exec 判「在跑」），一个字都不看状态词。 */
function whoOf(exec: string, debt: HubDebt | null, outcome: string | null, action: string | null): string | null {
	if (outcome) return null;
	if (exec === 'running') return '执行中';
	if (!debt) return '等系统起会话';
	const owedBy = debt.owedBy ?? null;
	switch (owedBy) {
		case 'main':
			if (action === 'send') return '等主脑恢复';
			if (action === 'answer') return '等主脑答';
			if (action === 'accept') return '等主脑验收';
			if (action === 'decide') return '等主脑决定';
			if (action === 'fix') return '等主脑补齐';
			return '等主脑';
		case 'user':
			if (action === 'answer') return '等你答';
			if (action === 'budget') return '等你决定';
			if (action === 'decide') return '等你决定';
			if (action === 'fix') return '等你补齐';
			return '等你';
		case 'budget':
			return '等你决定';
		case 'system':
			if (action === 'resume') return '等系统续跑';
			if (action === 'merge' || action === 'cleanup') return '系统在收尾';
			return '等系统';
		case 'executor':
			return '执行中';
		default:
			// 服务端加了新的 owedBy：不猜，也不留白。
			return owedBy ? `未知（不认识 owedBy：${owedBy}）` : '未知（欠账没写 owedBy）';
	}
}

/** 下一步：跟着动作走；落地了就没有「下一步」。 */
function nextOf(outcome: string | null, debt: HubDebt | null, action: string | null): string | null {
	if (outcome) return null;
	if (!debt) return '系统会自动起会话，不用催';
	switch (action) {
		case 'send':
			return 'hub_send 一句就能续';
		case 'answer':
			return '答完自动续跑';
		case 'budget':
			return '加时 / 收尾 / 放弃';
		case 'accept':
			return '主脑验收通过后进收尾';
		case 'merge':
		case 'cleanup':
			return '合并与清理自动跑，不用催';
		case 'resume':
			return '重启后自动续跑或补记账';
		case 'decide':
			return '给出决定后解挂';
		case 'fix':
			return '补齐材料后解挂';
		case 'execute':
			return '等这一轮跑完';
		default:
			return null;
	}
}

/**
 * 状态词 + 等谁 + 下一步。**输入不全就返回未知**（不猜）。
 *
 * 纯函数、无 IO：`scripts/check-web-hub-debt.mjs` 拿服务端 `TASK_SITUATION_SHAPE` 的 12 行逐行对。
 */
export function debtLabel(input: HubDebtInput | null | undefined): HubDebtLabel {
	if (!hasFacts(input)) return unknownLabel(input);
	const exec = String(input?.exec);
	const debt = input?.debt ?? null;
	const outcome = typeof input?.outcome === 'string' && input.outcome ? input.outcome : null;
	const action = pickAction(debt);
	const word = wordOf(exec, debt, outcome, action);
	if (!word) {
		return { word: DEBT_UNKNOWN_LABEL, who: null, next: '服务端给的 debt / exec 认不出来（不猜）' };
	}
	return { word, who: whoOf(exec, debt, outcome, action), next: nextOf(outcome, debt, action) };
}

/** 徽标 / 列表行的 tooltip：**必须带全**（状态词 · 等谁 · 下一步），空间再紧也不砍这一层。 */
export function debtTooltip(label: HubDebtLabel): string {
	const parts = [label.word];
	if (label.who) parts.push(label.who);
	if (label.next) parts.push(`下一步：${label.next}`);
	return parts.join(' · ');
}
