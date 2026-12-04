/**
 * 中枢列表的分页纯逻辑（0.3.0 清单 #9 后半：翻到全部）。
 *
 * 为什么单独一个文件：这些规则要能被 `scripts/check-hub-list-totals.mjs` 直接 import 对数，
 * 而不是只能靠读 JSX 文本猜。**零依赖**（不 import 任何模块），node 22 剥类型后直接可跑。
 *
 * 三条规矩（页面上出错就会变成「重影 / 翻到底 / 读数骗人」）：
 *  ① 合并**只能按 id**（`mergeById`）：翻页窗与前 10 秒的快照窗会重叠，`concat` 会让同一行出现两次；
 *  ② 单页不能超过服务端的硬上限（`pageWindows`）：一次要 224 行会被夹到 200，剩下的永远拿不到；
 *  ③ 读数说「已加载 X / 共 N」（`loadedBadge`）：`N` 拿不到就写「—」，**不写 0**。
 */

/** `/api/hub` 下发的 `totals.tasks` / `totals.plans`（字段与服务端 `hub/util.ts` 的 ListPage 对齐）。 */
export interface HubListPage {
	listed: number;
	total: number;
	truncated: boolean;
	/** 这一页从第几条开始；旧后端没有这个字段 → 缺省当 0。 */
	offset?: number;
}

/**
 * 首屏一页多少条：与服务端 `server/hub/util.ts` 的 `HUB_PAGE_DEFAULT` 一致（任务 50 / 计划 20）。
 * 前端自己也要知道，因为「加载更多」一次加一页。
 */
export const HUB_PAGE_DEFAULT = { tasks: 50, plans: 20 } as const;

/**
 * 服务端单页上限：与 `server/hub/util.ts` 的 `HUB_PAGE_MAX` 对齐（任务 200 / 计划 100）。
 * 前端在这里切成多个页窗，而不是一次要 `taskLimit=<已加载>`——超上限的部分会被服务端夹掉，
 * 那几行就永远翻不到（`offset` 才是拿全的办法）。
 */
export const HUB_PAGE_MAX = { tasks: 200, plans: 100 } as const;

/** 一页里的一行：去重只需要 id。 */
export interface RowById {
	id: string;
}

/**
 * 按 id 合并两段列表（`base` 在前，`more` 在后）。
 *
 *  - `base` 的顺序不动：翻页只追加，不能因为重排把已经读到的行抖到别的位置（滚动位置会跳）；
 *  - 已有的 id 用 `more` 的那份**内容**替换（更新鲜），位置保持原样；
 *  - `more` 里新的 id 追加到末尾。
 *
 * 为什么不能 `concat`：整包 snapshot 每 10 秒换一次，翻页窗与首屏窗必然重叠
 * （新任务插到最前面时 offset 整体下移），拼接会让同一单出现两次 → React key 重复、界面出重影。
 * 纯函数：同样的两段输入永远得到同样的输出，不读时间 / 不读全局。
 */
export function mergeById<T extends RowById>(base: readonly T[], more: readonly T[]): T[] {
	const at = new Map<string, number>();
	const merged: T[] = base.map((row, index) => {
		at.set(row.id, index);
		return row;
	});
	for (const row of more) {
		const index = at.get(row.id);
		if (index === undefined) {
			at.set(row.id, merged.length);
			merged.push(row);
			continue;
		}
		merged[index] = row;
	}
	return merged;
}

/**
 * 把「要加载多少行」切成服务端的页窗（每页不超过 `pageSize`）。
 *
 *   pageWindows(224, 200) → [{offset:0,limit:200}, {offset:200,limit:24}]
 *   pageWindows(50, 200)  → [{offset:0,limit:50}]      （首屏一次就够）
 *   pageWindows(0, 200)   → []                          （只要计数，不要行）
 */
export function pageWindows(wanted: number, pageSize: number): { offset: number; limit: number }[] {
	const total = Math.max(0, Math.floor(Number(wanted) || 0));
	const size = Math.max(1, Math.floor(Number(pageSize) || 1));
	const windows: { offset: number; limit: number }[] = [];
	for (let offset = 0; offset < total; offset += size) {
		windows.push({ offset, limit: Math.min(size, total - offset) });
	}
	return windows;
}

/**
 * 点「加载更多」之后要加载到第几行：再来一页，知道总数就夹到总数（不请求不存在的页）。
 * **不会变小**：总数比已加载还小（列表刚被清过）时保持原值，免得越点越少。
 */
export function nextLoaded(loaded: number, page: { total?: number } | undefined, pageSize: number): number {
	const current = Math.max(0, Math.floor(Number(loaded) || 0));
	const size = Math.max(1, Math.floor(Number(pageSize) || 1));
	const wanted = current + size;
	const total = Number(page?.total);
	if (!Number.isFinite(total) || total < 0) return wanted;
	return Math.max(current, Math.min(wanted, Math.floor(total)));
}

/**
 * 还有没有下一页。
 *
 * 总数未知（旧后端 / 首次请求失败）时**不给按钮**：翻了也可能空，不如先让人看到「共 —」。
 */
export function hasMore(page: { total?: number; truncated?: boolean } | undefined, loaded: number): boolean {
	if (!page) return false;
	if (page.truncated) return true;
	const total = Number(page.total);
	return Number.isFinite(total) && loaded < total;
}

/**
 * 列表标题旁的读数：说「已加载 X / 共 N」，不再说「最近 X」那种看不清底的话。
 *
 * `total` 拿不到时写「—」，**不写 0**：0 是「真的一单都没有」，这两件事不能画成同一个样子。
 * `listed` 缺失时用调用方手里的实际行数（`loaded`）兜底。
 */
export function loadedBadge(page: HubListPage | undefined, loaded: number, unit: string): string {
	const fallback = Math.max(0, Math.floor(Number(loaded) || 0));
	const shown = Math.max(0, Math.floor(Number(page?.listed ?? fallback) || 0));
	const total = Number(page?.total);
	if (!page || !Number.isFinite(total) || total < 0) return `已加载 ${shown} ${unit} · 共 —`;
	return `已加载 ${shown} / 共 ${Math.max(shown, Math.floor(total))} ${unit}`;
}
