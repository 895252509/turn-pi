/**
 * 计划格式层（纯函数，不碰 IO）：结构 / 判断的**归一**（严格：旧格式不收）与**序列化**，
 * 以及「结构怎么写才合法」的校验（模板、加步）。
 *
 * 为什么单独一层：`plan-store.ts` 只该管「读 / 追加 / 原子写 / rev / 分页」。
 * 形状校验与文本格式（`plan.json` 的字节长什么样、`judgments.jsonl` 一行是什么）放这里，
 * 好处是它能被单独测（`scripts/check-hub-plan-fold.mjs` 的 A8 也守着 fold 层不碰 IO）。
 *
 * 纪律：
 *  - **只认新格式**：结构里出现 `status` / `acceptance` / `close` / `structureLog` / `taskIds` …
 *    一律不收（返回 `undefined`，由 store 吵一声并提示跑迁移），绝不「读不懂就猜」；
 *  - 判断日志有坏行 / 不认识的记录 → 整份不收（不静默丢一行判断）；
 *  - 序列化只写结构字段（状态类字段一个都不落盘），顺序固定，便于 diff。
 */
import type {
	AcceptanceJudgment,
	CleanupJudgment,
	CloseJudgment,
	PlanContext,
	PlanCreatedBy,
	PlanDelivery,
	PlanJudgment,
	PlanStepAcceptanceState,
	PlanStepKind,
	PlanStepOwner,
	PlanStepStructure,
	PlanStructure,
	StructureJudgment,
} from './plan-fold.ts';
import { isPlanDelivery, isPlanOutcome, isPlanStepKind, isPlanStepOwner } from './plan-fold.ts';
import { clip, hubError, isPlanId, isTaskId, positiveInt } from './util.ts';

/** 建 / 加一步的入参（工具层与模板共用）。 */
export interface PlanStepInput {
	/** 固定步骤 id（可选）；不给就按 kind 取 `develop` / `develop-2`。 */
	id?: string;
	title: string;
	kind: PlanStepKind;
	owner?: PlanStepOwner;
	dependsOn?: string[];
	/** 判据列表（怎么算过）；**不是**判断层——判断是 `hub_plan update acceptance=...`。 */
	acceptance?: string[];
	/** 新名字：跟存储字段对齐；两个名字等价，同时给时以 `criteria` 为准。 */
	criteria?: string[];
	verify?: string;
}

const STEP_KINDS: readonly PlanStepKind[] = [
	'dispatch',
	'develop',
	'accept',
	'merge',
	'cleanup',
	'review',
	'investigate',
	'verify',
	'spike',
];

/** 固定工作流模板：只是数据（结构），判断和状态都不在里面。 */
export const PLAN_TEMPLATES: Record<
	PlanDelivery,
	readonly Pick<PlanStepStructure, 'title' | 'kind' | 'owner' | 'dependsOn' | 'criteria' | 'verify'>[]
> = {
	git: [
		{
			title: '派活',
			kind: 'dispatch',
			owner: 'main',
			dependsOn: [],
			criteria: ['工作区与隔离方式已确定', '开发任务已启动'],
			verify: '',
		},
		{
			title: '开发',
			kind: 'develop',
			owner: 'worker',
			dependsOn: ['dispatch'],
			criteria: ['代码已提交，测试结果可核对', '改动只在 worktree 分支'],
			verify: '',
		},
		{
			title: '验收',
			kind: 'accept',
			owner: 'main',
			dependsOn: ['develop'],
			criteria: ['主脑核对证据并接受'],
			verify: '',
		},
		{
			title: '合并',
			kind: 'merge',
			owner: 'worker',
			dependsOn: ['accept'],
			criteria: ['分支已 push', 'PR 已合并', 'base 已同步', '合并后验证通过'],
			verify: '',
		},
		{
			title: '清理',
			kind: 'cleanup',
			owner: 'main',
			dependsOn: ['merge'],
			criteria: ['开发 worktree 已删除', '本地/远端分支已清理', 'base 工作区干净'],
			verify: '',
		},
	],
	shared: [
		{
			title: '派活',
			kind: 'dispatch',
			owner: 'main',
			dependsOn: [],
			criteria: ['工作区已确定', '写任务按串行队列启动'],
			verify: '',
		},
		{
			title: '开发',
			kind: 'develop',
			owner: 'worker',
			dependsOn: ['dispatch'],
			criteria: ['改动已写入共享目录', '没有并发写者'],
			verify: '',
		},
		{
			title: '验收',
			kind: 'accept',
			owner: 'main',
			dependsOn: ['develop'],
			criteria: ['主脑核对证据并接受'],
			verify: '',
		},
		{
			title: '清理',
			kind: 'cleanup',
			owner: 'main',
			dependsOn: ['accept'],
			criteria: ['没有残留的排队写任务', '现场可交给用户'],
			verify: '',
		},
	],
};

export function stringList(value: unknown, max: number, itemMax: number): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.map((item) => clip(String(item ?? ''), itemMax))
		.filter(Boolean)
		.slice(0, max);
}

function finiteInt(value: unknown, fallback: number): number {
	return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback;
}

/** 显式步骤 id 的字符集（会出现在工具报文 / 任务字段里，只用小写 + 数字 + 连字符）。 */
const STEP_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;

/** 新格式里**不该出现**的字段：出现就说明是老格式（或有人手写），不猜、不兜底。 */
const LEGACY_STEP_MARKERS = ['status', 'acceptance', 'judgments', 'override', 'taskIds', 'taskId', 'evidence'];
const LEGACY_PLAN_MARKERS = ['status', 'close', 'structureLog', 'judgments', 'adhoc'];

/* ------------------------------------------------------------------ 归一（严格） */

export function normalizeRemoved(raw: any): PlanStepStructure['removed'] | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const reason = clip(String(raw.reason ?? ''), 500);
	// 没有理由的「移除」不算数（说不清为什么就不是决定）。
	if (!reason) return undefined;
	return { at: Number(raw.at) || 0, reason };
}

export function normalizeStructureStep(raw: any, fallbackId: string): PlanStepStructure | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	for (const marker of LEGACY_STEP_MARKERS) if (marker in raw) return undefined;
	if (!isPlanStepKind(raw.kind)) return undefined;
	const id = typeof raw.id === 'string' && STEP_ID_RE.test(raw.id) ? raw.id : fallbackId;
	const owner: PlanStepOwner = isPlanStepOwner(raw.owner)
		? raw.owner
		: raw.kind === 'develop' || raw.kind === 'merge'
			? 'worker'
			: 'main';
	const removed = normalizeRemoved(raw.removed);
	return {
		id,
		kind: raw.kind,
		title: clip(String(raw.title ?? raw.kind), 80) || String(raw.kind),
		owner,
		dependsOn: stringList(raw.dependsOn, 10, 30),
		criteria: stringList(raw.criteria, 10, 200),
		verify: clip(String(raw.verify ?? ''), 500),
		note: clip(String(raw.note ?? ''), 1000),
		...(removed ? { removed } : {}),
	};
}

export function normalizeCreatedBy(raw: any): PlanCreatedBy | null {
	if (!raw || typeof raw !== 'object') return null;
	const sessionId = String(raw.sessionId ?? '').trim();
	if (!sessionId) return null;
	return {
		sessionId,
		taskId: isTaskId(raw.taskId) ? raw.taskId : null,
		agent: typeof raw.agent === 'string' && raw.agent ? raw.agent : null,
	};
}

export function normalizeContext(raw: any, delivery: PlanDelivery): PlanContext | null {
	if (!raw || typeof raw !== 'object') return null;
	return {
		workspaceId: typeof raw.workspaceId === 'string' && raw.workspaceId ? raw.workspaceId : null,
		delivery: isPlanDelivery(raw.delivery) ? raw.delivery : delivery,
		baseRef: String(raw.baseRef ?? 'HEAD') || 'HEAD',
		baseCommit: typeof raw.baseCommit === 'string' && raw.baseCommit ? raw.baseCommit : null,
		isolation: raw.isolation === 'worktree' ? 'worktree' : 'shared',
		allowedAgents: stringList(raw.allowedAgents, 20, 60),
		depth: Math.max(0, Number(raw.depth) || 0),
		maxFanout: positiveInt(raw.maxFanout, defaultMaxFanout()),
		credentialScopes: stringList(raw.credentialScopes, 20, 80),
	};
}

/**
 * 结构归一。**只认新格式**：
 *  - 结构里有 `status` / `acceptance` / `close` / `structureLog` ... 任何旧字段 → 不收（返回 undefined，
 *    调用方吵一声并提示跑迁移）——「读不懂就猜」会让两套口径同时活着；
 *  - 步骤 id / kind / owner 不认识、没有步骤 → 同样不收。
 */
export function normalizeStructure(raw: any, expectedId: string): PlanStructure | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	if (raw.v !== 1 || raw.id !== expectedId || !isPlanId(raw.id)) return undefined;
	if (!isPlanDelivery(raw.delivery)) return undefined;
	for (const marker of LEGACY_PLAN_MARKERS) if (marker in raw) return undefined;
	const parentSessionId = String(raw.parentSessionId ?? '').trim();
	if (!parentSessionId) return undefined;
	const createdAt = Number(raw.createdAt) || Date.now();
	const steps = Array.isArray(raw.steps)
		? raw.steps
				.map((step: unknown, index: number) => normalizeStructureStep(step, `step-${index + 1}`))
				.filter(Boolean)
		: [];
	if (!steps.length) return undefined;
	return {
		v: 1,
		id: raw.id,
		parentSessionId,
		goal: clip(String(raw.goal ?? ''), 4000),
		delivery: raw.delivery,
		parentPlanId: isPlanId(raw.parentPlanId) ? raw.parentPlanId : null,
		parentStepId: typeof raw.parentStepId === 'string' && raw.parentStepId ? raw.parentStepId : null,
		supersedesPlanId: isPlanId(raw.supersedesPlanId) ? raw.supersedesPlanId : null,
		createdAt,
		updatedAt: Number(raw.updatedAt) || createdAt,
		createdBy: normalizeCreatedBy(raw.createdBy),
		context: normalizeContext(raw.context, raw.delivery),
		template: typeof raw.template === 'string' && raw.template ? clip(raw.template, 80) : null,
		// 旧计划没存 rootPlanId：按「自己就是根」读；查询走 `rootPlanIdFor` 的父链，不依赖这个快照。
		rootPlanId: isPlanId(raw.rootPlanId) ? raw.rootPlanId : raw.id,
		rev: Math.max(1, finiteInt(raw.rev, 1)),
		nudgeAt: Number(raw.nudgeAt) || null,
		steps: steps as PlanStepStructure[],
	};
}

/** 判断归一：只收认识的四种；坏行 → 整份计划不收（不静默丢一行判断）。 */
export function normalizeJudgment(raw: any): PlanJudgment | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const rev = Math.max(1, finiteInt(raw.rev, 1));
	const at = Number(raw.at) || 0;
	const by = raw.by === 'user' || raw.by === 'system' || raw.by === 'migrated' ? raw.by : raw.by === 'main' ? 'main' : null;
	if (!by) return undefined;
	if (raw.kind === 'acceptance') {
		if (typeof raw.step !== 'string' || !raw.step) return undefined;
		if (raw.value !== 'accepted' && raw.value !== 'rejected' && raw.value !== 'waived') return undefined;
		const reason = clip(String(raw.reason ?? ''), 500);
		const evidence = stringList(raw.evidence, 20, 300);
		return {
			kind: 'acceptance',
			step: raw.step,
			value: raw.value,
			...(reason ? { reason } : {}),
			...(evidence.length ? { evidence } : {}),
			at,
			by,
			rev,
		};
	}
	if (raw.kind === 'structure') {
		if (raw.op !== 'add' && raw.op !== 'drop') return undefined;
		if (typeof raw.step !== 'string' || !raw.step) return undefined;
		return { kind: 'structure', op: raw.op, step: raw.step, reason: clip(String(raw.reason ?? ''), 500), at, by, rev };
	}
	if (raw.kind === 'close') {
		if (!isPlanOutcome(raw.outcome)) return undefined;
		const evidence = stringList(raw.evidence, 20, 300);
		const waived = clip(String(raw.resourcesWaived ?? ''), 500);
		return {
			kind: 'close',
			outcome: raw.outcome,
			reason: clip(String(raw.reason ?? ''), 1000),
			...(evidence.length ? { evidence } : {}),
			...(waived ? { resourcesWaived: waived } : {}),
			by: by === 'user' || by === 'worker' ? by : 'main',
			at,
			rev,
		};
	}
	if (raw.kind === 'cleanup') {
		const ledger = raw.ledger;
		if (!ledger || typeof ledger !== 'object') return undefined;
		const items = (value: any) =>
			(Array.isArray(value) ? value : [])
				.filter((item: any) => item && typeof item === 'object' && typeof item.kind === 'string')
				.slice(0, 100)
				.map((item: any) => ({
					kind: String(item.kind),
					target: String(item.target ?? ''),
					branch: typeof item.branch === 'string' ? item.branch : null,
					tip: typeof item.tip === 'string' ? item.tip : null,
					state: typeof item.state === 'string' ? item.state : 'ready',
					code: typeof item.code === 'string' ? item.code : null,
					reason: clip(String(item.reason ?? ''), 300),
				}));
		return {
			kind: 'cleanup',
			ledger: {
				baseHead: typeof ledger.baseHead === 'string' ? ledger.baseHead : null,
				removed: items(ledger.removed),
				skipped: items(ledger.skipped),
				blocked: items(ledger.blocked),
			},
			at,
			by,
			rev,
		};
	}
	return undefined;
}

/**
 * 解析 `judgments.jsonl`。**行号一起返回**：`why`（审计视图）要能指回具体某一行，
 * 光有记录数组回答不了「这步为什么是现在这个状态」。
 *
 * 坏行 / 不认识的记录 → 整份 `undefined`（不静默丢一行判断：丢一行等于改账本）。
 */
export function parseJudgments(raw: string): { judgments: PlanJudgment[]; lines: number[] } | undefined {
	const judgments: PlanJudgment[] = [];
	const lines: number[] = [];
	const rows = raw.split('\n');
	for (let i = 0; i < rows.length; i += 1) {
		const text = rows[i].trim();
		if (!text) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return undefined;
		}
		const judgment = normalizeJudgment(parsed);
		if (!judgment) return undefined;
		judgments.push(judgment);
		lines.push(i + 1);
	}
	return { judgments, lines };
}

export function serializeStructure(structure: PlanStructure): string {
	// 只写结构字段；状态类字段一个都不落盘。
	return `${JSON.stringify(structure, null, 2)}\n`;
}
function uniqueStepId(kind: PlanStepKind, used: Set<string>): string {
	if (!used.has(kind)) {
		used.add(kind);
		return kind;
	}
	for (let number = 2; number < 100; number += 1) {
		const id = `${kind}-${number}`;
		if (!used.has(id)) {
			used.add(id);
			return id;
		}
	}
	throw hubError('E_PLAN', `步骤 id 冲突：${kind}`);
}

function allowedKinds(delivery: PlanDelivery): readonly PlanStepKind[] {
	// shared 不跑 PR：只排掉 merge；review / investigate / verify / spike 两种交付都需要。
	return delivery === 'git' ? STEP_KINDS : STEP_KINDS.filter((kind) => kind !== 'merge');
}

/**
 * 造步骤（新建 / 追加共用）。`existingIds` 是目标计划已有的步骤 id：
 * 追加时既要避开 id 冲突，也允许新步骤 `dependsOn` 指向已有步骤。
 */
export function buildSteps(
	delivery: PlanDelivery,
	provided?: PlanStepInput[],
	existingIds: readonly string[] = [],
): PlanStepStructure[] {
	const source: PlanStepInput[] = provided?.length
		? provided
		: PLAN_TEMPLATES[delivery].map((step) => ({
				title: step.title,
				kind: step.kind,
				owner: step.owner,
				dependsOn: step.dependsOn,
				criteria: step.criteria,
				verify: step.verify,
			}));
	const allowed = allowedKinds(delivery);
	const used = new Set<string>(existingIds);
	const steps = source.map((raw, index) => {
		if (!isPlanStepKind(raw.kind)) throw hubError('E_PLAN_STEP', `第 ${index + 1} 步的 kind 不认识`);
		if (!allowed.includes(raw.kind)) {
			throw hubError('E_PLAN_DELIVERY', `${delivery} 计划不能有 ${raw.kind} 步骤`);
		}
		const title = clip(String(raw.title ?? ''), 80);
		if (!title) throw hubError('E_PLAN_STEP', `第 ${index + 1} 步缺少标题`);
		// 显式 id 只做校验，不参与 kind 去重（要一个认得出的固定 id）。
		const explicitId = raw.id === undefined ? '' : String(raw.id).trim();
		if (explicitId) {
			if (!STEP_ID_RE.test(explicitId)) throw hubError('E_PLAN_STEP', `第 ${index + 1} 步的 id 不合法：${explicitId}`);
			if (used.has(explicitId)) throw hubError('E_PLAN_STEP', `步骤 id 冲突：${explicitId}`);
			used.add(explicitId);
		}
		return {
			id: explicitId || uniqueStepId(raw.kind, used),
			title,
			kind: raw.kind,
			owner: isPlanStepOwner(raw.owner)
				? raw.owner
				: raw.kind === 'develop' || raw.kind === 'merge'
					? 'worker'
					: 'main',
			dependsOn: stringList(raw.dependsOn, 10, 30),
			criteria: stringList(raw.criteria ?? raw.acceptance, 10, 200),
			verify: clip(String(raw.verify ?? ''), 500),
			// 结构里没有状态 / 判断：新建的计划只是「这一步要干什么」。
			note: '',
		};
	});
	const ids = new Set<string>([...existingIds, ...steps.map((step) => step.id)]);
	for (const step of steps) {
		for (const dependency of step.dependsOn) {
			if (!ids.has(dependency)) {
				throw hubError('E_PLAN_STEP', `步骤 ${step.id} 依赖不存在的步骤：${dependency}`);
			}
		}
	}
	return steps;
}

/**
 * 结构增长用的单步构造：复用 `buildSteps`（同一套 kind / id / title / dependsOn 校验），
 * 但错误码统一成 `E_PLAN_STRUCTURE`——结构变更的拒码只有一个。
 *
 * `existingIds` 含**已移除**步骤的 id：软删保留历史，新步也不该把老 id 抢回去。
 */
export function buildAddedStep(delivery: PlanDelivery, raw: PlanStepInput, existingIds: readonly string[]): PlanStepStructure {
	try {
		const [step] = buildSteps(delivery, [raw], existingIds);
		return step;
	} catch (error) {
		const code = (error as { code?: string }).code;
		if (code === 'E_PLAN_STEP' || code === 'E_PLAN_DELIVERY') {
			throw hubError('E_PLAN_STRUCTURE', `不能加这一步：${(error as Error).message}`);
		}
		throw error;
	}
}

/**
 * 建计划。工具层还挡了一层身份（只有主脑能调 `hub_plan create`），这里只补**所有权**：
 * 带 `createdBy.taskId` 的班次只能在自己正在执行的步骤下开子计划（`E_PLAN_FORBIDDEN`）；
 * 主脑 / 人（`taskId` 为空）不受这条限制。
 */

/** 计划树的默认扇出上限；env 每次调用现读（测试要能改）。 */
export function defaultMaxFanout(): number {
	return positiveInt(process.env.PI_HUB_PLAN_MAX_FANOUT, 4);
}

/* ------------------------------------------------------------------ 判断 */

/**
 * 判断层落库。rejected / waived 必写 reason（rejected 不说 = 「你不行，但我不说为什么」；
 * waived 不说 = 「这件事不做了」却没人知道为什么）；develop / merge 判 accepted 要有可核对的东西。
 */
export function buildAcceptance(
	state: Exclude<PlanStepAcceptanceState, 'pending'>,
	step: PlanStepStructure,
	input: { reason?: string; acceptanceBy?: 'main' | 'user'; evidence?: string[]; note?: string },
	now: number,
): Omit<AcceptanceJudgment, 'rev'> {
	const reason = clip(String(input.reason ?? ''), 500);
	if (state === 'rejected' && !reason.trim()) {
		throw hubError('E_PLAN_ACCEPTANCE', `步骤 ${step.id} 判 rejected 要写 reason（到底要改什么）`);
	}
	if (state === 'waived' && !reason.trim()) {
		throw hubError('E_PLAN_WAIVED_REASON', `步骤 ${step.id} 判 waived 必须说明为什么不做（reason）`);
	}
	const evidence = stringList(input.evidence, 20, 300);
	const note = clip(String(input.note ?? ''), 1000) || step.note;
	if (state === 'accepted' && (step.kind === 'develop' || step.kind === 'merge') && !evidence.length && !note.trim()) {
		throw hubError(
			'E_PLAN_EVIDENCE',
			`步骤 ${step.id}（${step.kind}）判 accepted 要给证据（commit / 命令 / PR / merge commit）：` +
				'跟判断一起写 evidence=[…]，至少写一条 note，没有可核对的东西就不要算过',
		);
	}
	return {
		kind: 'acceptance',
		step: step.id,
		value: state,
		by: input.acceptanceBy === 'user' ? 'user' : 'main',
		at: now,
		...(reason.trim() ? { reason } : {}),
		...(evidence.length ? { evidence } : {}),
	};
}

/** 验收工具用的入口（`hub_accept`）：只追加目标 step 的判断，不碰别的字段。 */