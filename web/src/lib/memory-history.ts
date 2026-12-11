/**
 * 岗位记忆「自演进」时间树的纯逻辑：reason → 徽章文案、字符变化、行级 diff、筛选。
 *
 * 为什么单独一个文件：这些判定**不能靠读 JSX 猜**，而且每一条都对应一个真实的错法——
 *   - 未知 reason 若回落成「手动」，一次模型自己写的整合就被说成有人动过手（假记录）；
 *   - 第一版若显示「0 → 1200」，那是把「没有上一版」编成了一个不存在的变化；
 *   - 正文被保留策略清掉的版本若长得和正常版一样，人就会去点一个必然失败的「回滚」。
 *
 * 纯函数、时间可注入、**零 import**：门禁脚本能像 `hub-status.ts` 那样直接 import 它对数
 * （node 22 剥类型即可跑）。行级 diff 的计数不在这里做 —— 那要用 `diff.ts` 的 `parsePatch`，
 * 由调用方把两边凑在一起，见 `AgentsView` 的 `memoryRowDiff`。
 * 行级 diff **只生成 unified patch 文本**，渲染交给既有的 `DiffPatch` + `parsePatch`
 * （`web/src/lib/diff.ts`）——不再造第二个 diff 渲染器，也就不会有第二份行号口径。
 */

/** 服务端 `MemoryVersionReason` 的镜像（`server/memory-history.ts` 的 `REASONS`）。 */
export const MEMORY_VERSION_REASONS = ['manual', 'integration', 'rollback', 'clear', 'fork-copy'] as const;
export type MemoryVersionReason = (typeof MEMORY_VERSION_REASONS)[number];

/** reason → 徽章文案。**逐条对上**，没有「其它一律算手动」的兜底分支。 */
export const MEMORY_REASON_LABELS: Record<MemoryVersionReason, string> = {
	manual: '手动',
	integration: '整合',
	rollback: '回滚',
	clear: '清空',
	'fork-copy': 'fork 复制',
};

/** 「自演进」= 没有人直接点保存的那些来源；筛选只看这一档时用它。 */
export const SELF_EVOLVING_REASONS: readonly MemoryVersionReason[] = ['integration', 'rollback'];

export interface MemoryReasonBadge {
	/** 徽章文案：已知的取映射表，未知的带原样 reason。 */
	label: string;
	/** 未知来源（含缺失）：不许当「手动」用。 */
	known: boolean;
	className: string;
	title: string;
}

/**
 * reason → 徽章。未知 / 缺失一律 `known:false` + 文案里带上原值，
 * **绝不**回落成「手动」——那会把自演进写成有人动过手，是这份历史上最不能犯的错。
 */
export function memoryReasonBadge(reason: unknown): MemoryReasonBadge {
	const raw = typeof reason === 'string' ? reason.trim() : '';
	const label = (MEMORY_REASON_LABELS as Record<string, string | undefined>)[raw];
	if (label) {
		return {
			label,
			known: true,
			className: `agents-mem-rev-${raw}`,
			title: `来源：${label}（reason=${raw}）`,
		};
	}
	return {
		label: raw ? `未知来源（${raw}）` : '未知来源',
		known: false,
		className: 'agents-mem-rev-unknown',
		title: raw
			? `服务端给了不认识的 reason=${raw}：按未知显示，不猜成「手动」`
			: '这一版没有 reason 字段：按未知显示，不猜成「手动」',
	};
}

/** 是不是「自演进」的那一档（整合 / 回滚）。未知 reason 不算。 */
export function isSelfEvolving(reason: unknown): boolean {
	const raw = typeof reason === 'string' ? reason.trim() : '';
	return SELF_EVOLVING_REASONS.includes(raw as MemoryVersionReason);
}

/** 字符数变化文案。第一版（没有上一版）写「首版」，不编一个 `0 → N` 的假变化。 */
export function charChangeText(chars: number, previousChars: number | null | undefined): string {
	const current = Number(chars);
	const safeCurrent = Number.isFinite(current) ? current : 0;
	if (previousChars == null || !Number.isFinite(Number(previousChars))) return '首版';
	const previous = Number(previousChars);
	const delta = safeCurrent - previous;
	if (delta === 0) return `${previous} → ${safeCurrent}（无变化）`;
	return `${previous} → ${safeCurrent}（${delta > 0 ? '+' : ''}${delta}）`;
}

/** 相对时间（title 里另给绝对时间）；时间倒挂（时钟回拨）按「刚刚」处理，不显示负数。 */
export function relativeTimeText(at: number, now = Date.now()): string {
	const time = Number(at);
	if (!Number.isFinite(time) || time <= 0) return '时间未知';
	const delta = now - time;
	if (delta < 0) return '刚刚';
	const minute = 60_000;
	if (delta < minute) return '刚刚';
	if (delta < 60 * minute) return `${Math.floor(delta / minute)} 分钟前`;
	if (delta < 24 * 60 * minute) return `${Math.floor(delta / (60 * minute))} 小时前`;
	if (delta < 30 * 24 * 60 * minute) return `${Math.floor(delta / (24 * 60 * minute))} 天前`;
	return new Date(time).toISOString().slice(0, 10);
}

/** 绝对时间（`title` 用）：本地时区的 `YYYY-MM-DD HH:mm:ss`。 */
export function absoluteTimeText(at: number): string {
	const time = Number(at);
	if (!Number.isFinite(time) || time <= 0) return '时间未知';
	const date = new Date(time);
	const pad = (value: number) => String(value).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
		date.getMinutes(),
	)}:${pad(date.getSeconds())}`;
}

/** 首行摘要：第一条非空行，截断；空正文说「（空正文）」。 */
export function firstLineSummary(text: string, max = 60): string {
	const line = String(text ?? '')
		.split('\n')
		.map((row) => row.trim())
		.find((row) => row.length > 0);
	if (!line) return '（空正文）';
	const limit = Math.max(10, Math.floor(Number(max) || 60));
	return line.length > limit ? `${line.slice(0, limit)}…` : line;
}

/** 保留策略清掉正文的那句人话（`available:false` 的行用它）。 */
export function prunedMemoryText(keep = MEMORY_VERSION_KEEP): string {
	return `内容已被清理（保留最近 ${keep} 版）：这一版的正文已不在磁盘上，历史行还在，但取不回内容、也不能回滚。`;
}

/**
 * 保留策略的内容文件上限 —— 镜像 `server/memory-history.ts` 的 `MEMORY_VERSION_MAX`。
 * 服务端没有把这个数下发，前端只能镜像；改了那边要同步改这里（见 PR 的「已知遗留」）。
 */
export const MEMORY_VERSION_KEEP = 500;

/* --------------------------- 上一版是谁（列表语义） --------------------------- */

/** 时间树列表里的最小事实（`AgentMemoryVersion` 结构上满足）。 */
export interface MemoryVersionLike {
	id: string;
	parent?: string | null;
}

/**
 * 这一版的上一版在列表里的位置。
 *
 *   - `first`：没有上一版（`parent` 为空）—— 字符变化写「首版」，不编一个 `0 → N`；
 *   - `missing`：有 `parent` 但它不在这份列表里（超了 limit / 被截断）—— 说「上一版不在本页」，
 *     **不拿相邻那一行冒充上一版**：并发写入时相邻行未必是直系父版，比出来的 diff 是假的；
 *   - `found`：直系父版在这一行。
 */
export type MemoryPredecessor = { state: 'first' } | { state: 'missing' } | { state: 'found'; index: number };

export function memoryPredecessor(list: readonly MemoryVersionLike[], index: number): MemoryPredecessor {
	const version = list[index];
	if (!version) return { state: 'first' };
	const parent = typeof version.parent === 'string' ? version.parent.trim() : '';
	if (!parent) return { state: 'first' };
	const at = list.findIndex((item) => item.id === parent);
	return at >= 0 ? { state: 'found', index: at } : { state: 'missing' };
}

/* ------------------------------- 行级 diff ------------------------------- */

function splitLines(text: string): string[] {
	const value = String(text ?? '');
	if (!value) return [];
	const lines = value.split('\n');
	// 末尾的 `\n` 不是「多一行空行」，是行尾符：留着会让每次 diff 都多出一对假的 +1/−1。
	if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
	return lines;
}

/**
 * 两份正文的行级差异：LCS 求「保留序列」，其余按删/增。
 *
 * `MEMORY.md` 上限 4096 字符，行数是个位到三位数，O(n·m) 的表在这个量级上完全够；
 * 换成大文件才需要换算法 —— 现在换就是在优化不存在的问题。
 */
export function diffLines(oldText: string, newText: string): Array<{ kind: 'add' | 'del' | 'ctx'; text: string }> {
	const before = splitLines(oldText);
	const after = splitLines(newText);
	const rows = before.length + 1;
	const cols = after.length + 1;
	// LCS 长度表（(rows+1)×(cols+1)）。
	const table: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
	for (let i = before.length - 1; i >= 0; i -= 1) {
		for (let j = after.length - 1; j >= 0; j -= 1) {
			table[i][j] = before[i] === after[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
		}
	}
	const out: Array<{ kind: 'add' | 'del' | 'ctx'; text: string }> = [];
	let i = 0;
	let j = 0;
	while (i < before.length && j < after.length) {
		if (before[i] === after[j]) {
			out.push({ kind: 'ctx', text: before[i] });
			i += 1;
			j += 1;
		} else if (table[i + 1][j] >= table[i][j + 1]) {
			out.push({ kind: 'del', text: before[i] });
			i += 1;
		} else {
			out.push({ kind: 'add', text: after[j] });
			j += 1;
		}
	}
	while (i < before.length) out.push({ kind: 'del', text: before[i++] });
	while (j < after.length) out.push({ kind: 'add', text: after[j++] });
	return out;
}

/**
 * 两份正文 → unified patch 文本（交给既有的 `parsePatch` / `DiffPatch` 渲染与计数）。
 *
 * 走「先生成 patch 再解析」而不是自己数行，是为了让**行上的 +3 −1 和展开看到的红绿行**
 * 出自同一个解析器：两份口径迟早会漂，漂了就是「说改了 3 行、画出来 5 行」这种没有红灯的错。
 * 上下文 3 行（与 git 默认一致），完全相同则返回空串（`DiffPatch` 会说「没有差异」）。
 */
export function buildMemoryDiffPatch(oldText: string, newText: string, name = 'MEMORY.md', context = 3): string {
	const before = String(oldText ?? '');
	const after = String(newText ?? '');
	if (before === after) return '';
	const ops = diffLines(before, after);
	const changed: number[] = [];
	ops.forEach((op, index) => {
		if (op.kind !== 'ctx') changed.push(index);
	});
	if (!changed.length) return '';
	const spans: Array<[number, number]> = [];
	for (const index of changed) {
		const from = Math.max(0, index - context);
		const to = Math.min(ops.length - 1, index + context);
		const last = spans[spans.length - 1];
		if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
		else spans.push([from, to]);
	}
	// 逐 op 预扫两侧行号：del/ctx 走旧侧，add/ctx 走新侧（hunk 头的起点就取这两个游标）。
	const oldNoAt: number[] = [];
	const newNoAt: number[] = [];
	let oldNo = 1;
	let newNo = 1;
	for (const op of ops) {
		oldNoAt.push(oldNo);
		newNoAt.push(newNo);
		if (op.kind !== 'add') oldNo += 1;
		if (op.kind !== 'del') newNo += 1;
	}
	const body: string[] = [];
	for (const [from, to] of spans) {
		let oldCount = 0;
		let newCount = 0;
		const lines: string[] = [];
		for (let index = from; index <= to; index += 1) {
			const op = ops[index];
			if (op.kind === 'ctx') {
				lines.push(` ${op.text}`);
				oldCount += 1;
				newCount += 1;
			} else if (op.kind === 'del') {
				lines.push(`-${op.text}`);
				oldCount += 1;
			} else {
				lines.push(`+${op.text}`);
				newCount += 1;
			}
		}
		body.push(`@@ -${oldNoAt[from]},${oldCount} +${newNoAt[from]},${newCount} @@`);
		body.push(...lines);
	}
	const header = [`diff --git a/${name} b/${name}`, `--- a/${name}`, `+++ b/${name}`];
	return `${[...header, ...body].join('\n')}\n`;}

