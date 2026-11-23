/**
 * 中枢的叶子工具：错误、任务 id、截断。
 *
 * 抽出来是因为 memory / inbox 都要用，而它们不能反过来 import hub.ts
 * （hub.ts 会把整台状态机拉进来，形成环）。
 */
import { randomBytes } from 'node:crypto';

/** 任务 id 会直接拼进文件路径，必须先过这道门。 */
export const SAFE_SESSION_ID = /^[A-Za-z0-9._-]{1,120}$/;

const TASK_ID_RE = /^t-[a-z0-9-]{4,40}$/;
const PLAN_ID_RE = /^p-[a-z0-9-]{4,40}$/;

export function isTaskId(value: unknown): value is string {
	return typeof value === 'string' && TASK_ID_RE.test(value);
}

export function newTaskId(now = Date.now()): string {
	return `t-${now.toString(36)}-${randomBytes(2).toString('hex')}`;
}

/** 计划 id 也会拼进文件路径；与任务 id 分开前缀，日志里一眼能认。 */
export function isPlanId(value: unknown): value is string {
	return typeof value === 'string' && PLAN_ID_RE.test(value);
}

export function newPlanId(now = Date.now()): string {
	return `p-${now.toString(36)}-${randomBytes(2).toString('hex')}`;
}

export function clip(text: string, max: number): string {
	const trimmed = text.trim();
	return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

export function hubError(code: string, message: string): Error {
	return Object.assign(new Error(message), { code });
}

export function positiveInt(value: unknown, fallback: number): number {
	const number = Number(value);
	return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}
