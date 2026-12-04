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

/**
 * 一页列表的读数：给了多少 / 一共多少 / 是不是被截断了（清单 #9）。
 *
 * 为什么要有它：`listTasks` / `listPlans` 默认只给最近 N 条，读侧把 `length` 当总数就会写成
 * 「50 条 / 20 个计划」（部署态真实是 224 / 89）。截断标记与总数走这一处，
 * 服务端响应与前端标题用同一份算法——两边各算一次迟早对不上。
 */
export interface ListPage {
	/** 这一页给了多少条。 */
	listed: number;
	/** 全体一共有多少条（不是这一页）。 */
	total: number;
	/** 还有没给的（`total > listed`）。 */
	truncated: boolean;
}

export function listPage(listed: number, total: number): ListPage {
	const shown = Math.max(0, Math.floor(Number(listed) || 0));
	// 总数不可能比已经列出来的还少：口径打起来时按已列出的算，不虚报一个更小的「总数」。
	const all = Math.max(shown, Math.floor(Number(total) || 0));
	return { listed: shown, total: all, truncated: all > shown };
}
