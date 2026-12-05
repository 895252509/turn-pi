/**
 * 中枢的叶子工具：错误、任务 id、截断、行级 JSON 解析、串行队列。
 *
 * 抽出来是因为 memory / inbox / 事件日志 / 判断日志都要用，而它们不能反过来 import hub.ts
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

/** 字符串字面量联合的运行时守卫（`isTaskSituation` / `isPlanStepKind` … 的共同内核）。 */
export function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
	return typeof value === 'string' && (values as readonly string[]).includes(value);
}

/**
 * 逐行 JSON 解析：`tasks/<id>.jsonl` 与 `plans/<id>/judgments.jsonl` 共用这一条骨架。
 *
 * 空行跳过、坏行 = **整份不收**（不静默丢一行：丢了就是改历史）、行号一起返回
 * （行号是「历史是唯一真相」的定位器：`why` 要能指回具体某一行，而不是「算出来的」）。
 */
export function parseJsonLines<T>(
	raw: string,
	normalize: (value: unknown) => T | undefined,
): { items: T[]; lines: number[] } | undefined {
	const items: T[] = [];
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
		const item = normalize(parsed);
		if (!item) return undefined;
		items.push(item);
		lines.push(i + 1);
	}
	return { items, lines };
}

/** 第 i 条记录在源文件里的行号：调用方给了真行号就用，否则按 1..n 兜底（纯测试 / 手工构造）。 */
export function lineNumberAt(lines: readonly number[] | undefined, index: number): number {
	const line = lines?.[index];
	return Number.isFinite(Number(line)) && Number(line) > 0 ? Number(line) : index + 1;
}

/**
 * 一条串行队列：同一个队列上的工作按入队顺序跑完（并发两次「读 + 改 + 写」不能读到同一份旧值）。
 * 某一次失败只影响它自己，队列继续（`queue` 上挂的是 catch 过的链）。
 */
export function serialQueue(): <T>(work: () => Promise<T>) => Promise<T> {
	let queue: Promise<unknown> = Promise.resolve();
	return <T>(work: () => Promise<T>): Promise<T> => {
		const next = queue.then(work, work);
		queue = next.catch(() => undefined);
		return next;
	};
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
	/** 还有没给的（`offset + listed < total`）；给了 offset 之后这就是「还有下一页」。 */
	truncated: boolean;
	/** 这一页从第几条开始（清单 #9 后半）：前端据此知道自己在第几页。 */
	offset: number;
}

/**
 * 一页的读数。`offset` 缺省 0，与「只给最近 N 条」的旧口径完全一致。
 *
 * `truncated` 必须按 `offset + listed < total` 算，不能只看 `listed < total`：
 * 第 2 页（offset=50, listed=50, total=60）已经到底了，按旧写法会一直说「还有更多」。
 */
export function listPage(listed: number, total: number, offset = 0): ListPage {
	const shown = Math.max(0, Math.floor(Number(listed) || 0));
	const from = Math.max(0, Math.floor(Number(offset) || 0));
	// 总数不可能比已经列出来的还少：口径打起来时按已列出的算，不虚报一个更小的「总数」。
	const all = Math.max(shown, Math.floor(Number(total) || 0));
	return { listed: shown, total: all, truncated: from + shown < all, offset: from };
}

/**
 * 分页的默认页大小（`/api/hub` 首屏开销的唯一真相，清单 #9 后半）。
 * 与旧实现一致：任务 50 / 计划 20——**默认值不动**，翻页靠显式参数。
 */
export const HUB_PAGE_DEFAULT = { tasks: 50, plans: 20 } as const;

/**
 * 单页硬上限（`?taskLimit=` / `?planLimit=` 超过就夹到这里）。
 *
 * 为什么是这个数：一页 200 单的响应体已经是几百 KB 量级（`taskView` 每单几十个字段），
 * 再大就不是「分页」而是把整库塞进一个 HTTP 响应——浏览器和反代都吃不消。
 * 计划更重（`planView` 带 steps / judgments / structureLog），所以计划的上限更低（100）。
 * 要看得更多请用 `offset` 翻页，别把上限调大。
 */
export const HUB_PAGE_MAX = { tasks: 200, plans: 100 } as const;

/**
 * 读一个 HTTP 分页参数（`?taskLimit=` 等）。**收敛，不抛**：非法值不许变成 500。
 *
 *   - 缺省 / 空串 / 非数字（`abc` / `1.5.2`）/ 负值 / `Infinity` → `fallback`
 *   - 超上限 → 夹到 `max`（要 500 就给 200，别悄悄退回 50——那会让人以为参数没生效）
 *   - 小数 → 向下取整；`0` 是合法值（「只要计数，不要行」），原样返回
 */
export function pageParam(raw: string | null | undefined, fallback: number, max: number): number {
	if (raw === null || raw === undefined) return fallback;
	const text = raw.trim();
	// 空串是 `?taskLimit=`：参数在、值没写，按缺省处理（不按 0）。
	if (!text) return fallback;
	const number = Number(text);
	if (!Number.isFinite(number) || number < 0) return fallback;
	return Math.min(Math.floor(number), max);
}

/**
 * 存储层的 limit：缺省走 `fallback`；`0` 合法（返回空页，只要计数）；负值 / 非数字按 `fallback`。
 * HTTP 那一层已经收敛过一次，这里是存储层自己的兜底（别的调用点也可能传脏值）。
 */
export function pageLimit(value: number | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	const number = Math.floor(Number(value));
	if (!Number.isFinite(number) || number < 0) return fallback;
	return number;
}

/** 存储层的 offset：缺省 / 负值 / 非数字一律按 0（翻页读侧不许因为脏参数抛错）。 */
export function pageOffset(value: number | undefined): number {
	const number = Math.floor(Number(value));
	return Number.isFinite(number) && number > 0 ? number : 0;
}
