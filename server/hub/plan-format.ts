/**
 * 计划格式层（纯函数，不碰 IO）：显式清单的归一、校验与序列化。
 *
 * 只认新格式（`{id,goal,ownerTaskId,delivery,steps,closed,supersedesPlanId,createdAt,updatedAt}`）：
 * 旧格式（judgments/rev/kind/criteria/removed/状态派生字段…）一律不收，由迁移脚本负责翻译。
 */
import type { PlanClosed, PlanDelivery, PlanStep, PlanStepOwner, PlanStructure } from './plan-fold.ts';
import { isPlanDelivery, isPlanOutcome, isPlanStepOwner } from './plan-fold.ts';
import { clip, hubError, isPlanId, isTaskId } from './util.ts';

/** 建计划 / 更新 steps 的单步入参（显式清单）。 */
export interface PlanStepInput {
	id?: string;
	title: string;
	owner?: PlanStepOwner;
	verify?: string;
	dependsOn?: string[];
	note?: string;
}

/** 固定工作流模板：只是数据（纯清单，没有 kind / 判断 / 判据）。 */
export const PLAN_TEMPLATES: Record<PlanDelivery, readonly (PlanStepInput & { id: string })[]> = {
	git: [
		{ id: 'dispatch', title: '派活', owner: 'main', dependsOn: [] },
		{ id: 'develop', title: '开发', owner: 'worker', dependsOn: ['dispatch'] },
		{ id: 'accept', title: '验收', owner: 'main', dependsOn: ['develop'] },
		{ id: 'merge', title: '合并', owner: 'worker', dependsOn: ['accept'] },
		{ id: 'cleanup', title: '清理', owner: 'main', dependsOn: ['merge'] },
	],
	shared: [
		{ id: 'dispatch', title: '派活', owner: 'main', dependsOn: [] },
		{ id: 'develop', title: '开发', owner: 'worker', dependsOn: ['dispatch'] },
		{ id: 'accept', title: '验收', owner: 'main', dependsOn: ['develop'] },
		{ id: 'cleanup', title: '清理', owner: 'main', dependsOn: ['accept'] },
	],
};

export function stringList(value: unknown, max: number, itemMax: number): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.map((item) => clip(String(item ?? ''), itemMax))
		.filter(Boolean)
		.slice(0, max);
}

/** 显式步骤 id 的字符集（会出现在工具报文 / 任务字段里，只用小写 + 数字 + 连字符）。 */
const STEP_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;

export function isValidStepId(value: unknown): value is string {
	return typeof value === 'string' && STEP_ID_RE.test(value);
}

/** 旧格式里出现过的字段：出现即判定不是新清单，不猜、不兜底。 */
const LEGACY_STEP_MARKERS = [
	'kind',
	'criteria',
	'removed',
	'status',
	'acceptance',
	'judgments',
	'override',
	'taskIds',
	'taskId',
	'evidence',
];
const LEGACY_PLAN_MARKERS = [
	'v',
	'parentSessionId',
	'parentPlanId',
	'parentStepId',
	'rootPlanId',
	'rev',
	'nudgeAt',
	'createdBy',
	'context',
	'template',
	'close',
	'status',
	'structureLog',
	'judgments',
	'adhoc',
];

function finiteTime(value: unknown): number | null {
	const number = Number(value);
	return Number.isFinite(number) && number > 0 ? number : null;
}

export function normalizeClosed(raw: any): PlanClosed | null | undefined {
	if (raw === null || raw === undefined) return null;
	if (typeof raw !== 'object') return undefined;
	if (!isPlanOutcome(raw.outcome)) return undefined;
	const reason = clip(String(raw.reason ?? ''), 1000);
	if (!reason) return undefined;
	const at = finiteTime(raw.at);
	if (!at) return undefined;
	const by = raw.by === 'user' || raw.by === 'worker' ? raw.by : raw.by === 'main' ? 'main' : null;
	if (!by) return undefined;
	return { outcome: raw.outcome, reason, at, by };
}

export function normalizeStep(raw: any): PlanStep | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	for (const marker of LEGACY_STEP_MARKERS) if (marker in raw) return undefined;
	if (!isValidStepId(raw.id)) return undefined;
	const title = clip(String(raw.title ?? ''), 80);
	if (!title) return undefined;
	const owner: PlanStepOwner = isPlanStepOwner(raw.owner) ? raw.owner : 'worker';
	return {
		id: raw.id,
		title,
		owner,
		verify: clip(String(raw.verify ?? ''), 500),
		dependsOn: stringList(raw.dependsOn, 10, 30),
		note: clip(String(raw.note ?? ''), 1000),
		doneAt: finiteTime(raw.doneAt),
		cancelledAt: finiteTime(raw.cancelledAt),
	};
}

/** 结构归一：只认新格式，返回 undefined 由 store 吵一声并跳过（迁移负责旧格式）。 */
export function normalizeStructure(raw: any, expectedId: string): PlanStructure | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	if (raw.id !== expectedId || !isPlanId(raw.id)) return undefined;
	for (const marker of LEGACY_PLAN_MARKERS) if (marker in raw) return undefined;
	if (!isPlanDelivery(raw.delivery)) return undefined;
	if (!Array.isArray(raw.steps) || !raw.steps.length) return undefined;
	const steps: PlanStep[] = [];
	for (const item of raw.steps) {
		const step = normalizeStep(item);
		if (!step) return undefined;
		steps.push(step);
	}
	if (new Set(steps.map((step) => step.id)).size !== steps.length) return undefined;
	const ids = new Set(steps.map((step) => step.id));
	for (const step of steps) {
		for (const dep of step.dependsOn) if (!ids.has(dep)) return undefined;
	}
	const closed = normalizeClosed(raw.closed);
	if (closed === undefined) return undefined;
	const ownerTaskId = raw.ownerTaskId === null || raw.ownerTaskId === undefined ? null : raw.ownerTaskId;
	if (ownerTaskId !== null && !isTaskId(ownerTaskId)) return undefined;
	const createdAt = finiteTime(raw.createdAt) ?? Date.now();
	return {
		id: raw.id,
		goal: clip(String(raw.goal ?? ''), 4000),
		ownerTaskId,
		delivery: raw.delivery,
		steps,
		closed,
		supersedesPlanId: isPlanId(raw.supersedesPlanId) ? raw.supersedesPlanId : null,
		createdAt,
		updatedAt: finiteTime(raw.updatedAt) ?? createdAt,
	};
}

export function serializeStructure(structure: PlanStructure): string {
	// 只写显式清单字段，顺序固定，便于 diff。
	const out: PlanStructure = {
		id: structure.id,
		goal: structure.goal,
		ownerTaskId: structure.ownerTaskId,
		delivery: structure.delivery,
		steps: structure.steps.map((step) => ({
			id: step.id,
			title: step.title,
			owner: step.owner,
			verify: step.verify,
			dependsOn: [...step.dependsOn],
			note: step.note,
			doneAt: step.doneAt,
			cancelledAt: step.cancelledAt,
		})),
		closed: structure.closed,
		supersedesPlanId: structure.supersedesPlanId,
		createdAt: structure.createdAt,
		updatedAt: structure.updatedAt,
	};
	return `${JSON.stringify(out, null, 2)}\n`;
}

function uniqueStepId(base: string, used: Set<string>): string {
	if (!used.has(base)) {
		used.add(base);
		return base;
	}
	for (let number = 2; number < 100; number += 1) {
		const id = `${base}-${number}`;
		if (!used.has(id)) {
			used.add(id);
			return id;
		}
	}
	throw hubError('E_PLAN_STEP', `步骤 id 冲突：${base}`);
}

/** 构造步骤清单（新建 / 全量更新共用）。`existingIds` 为同一计划里其它步骤 id。 */
export function buildSteps(
	delivery: PlanDelivery,
	provided?: PlanStepInput[],
	existingIds: readonly string[] = [],
): PlanStep[] {
	const source: PlanStepInput[] = provided?.length
		? provided
		: PLAN_TEMPLATES[delivery].map((step) => ({ ...step }));
	const used = new Set<string>(existingIds);
	const steps: PlanStep[] = source.map((raw, index) => {
		const title = clip(String(raw.title ?? ''), 80);
		if (!title) throw hubError('E_PLAN_STEP', `第 ${index + 1} 步缺少标题`);
		const explicitId = raw.id === undefined ? '' : String(raw.id).trim();
		let id: string;
		if (explicitId) {
			if (!isValidStepId(explicitId)) throw hubError('E_PLAN_STEP', `第 ${index + 1} 步的 id 不合法：${explicitId}`);
			if (used.has(explicitId)) throw hubError('E_PLAN_STEP', `步骤 id 冲突：${explicitId}`);
			used.add(explicitId);
			id = explicitId;
		} else {
			const base = `step-${index + 1}`;
			id = uniqueStepId(base, used);
		}
		return {
			id,
			title,
			owner: isPlanStepOwner(raw.owner) ? raw.owner : 'worker',
			verify: clip(String(raw.verify ?? ''), 500),
			dependsOn: stringList(raw.dependsOn, 10, 30),
			note: clip(String(raw.note ?? ''), 1000),
			doneAt: null,
			cancelledAt: null,
		};
	});
	validateStepDependencies(steps);
	return steps;
}

export function validateStepDependencies(steps: readonly PlanStep[]): void {
	const ids = new Set(steps.map((step) => step.id));
	for (const step of steps) {
		for (const dependency of step.dependsOn) {
			if (!ids.has(dependency)) {
				throw hubError('E_PLAN_STEP', `步骤 ${step.id} 依赖不存在的步骤：${dependency}`);
			}
			if (dependency === step.id) {
				throw hubError('E_PLAN_STEP', `步骤 ${step.id} 不能依赖自己`);
			}
		}
	}
}
