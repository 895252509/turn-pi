/**
 * 候选菜单的滚动计算。
 *
 * 菜单里既有普通选项，又有 `position: sticky` 的分组标题：朴素的
 * `scrollIntoView({ block: 'nearest' })` 会把高亮项正好停在吸顶标题后面。
 * 所以这里自己算 scrollTop：只在高亮项「看不全」时才移动（block:'nearest' 语义，
 * hover 换高亮不会来回抖），并且保证它的顶边落在「可视区顶 + 当前吸顶标题高度」以下。
 *
 * 纯计算（scrollTopToReveal）与 DOM 读取（measureScrollBox）分开：
 * 冒烟测试可以给菜单注入假几何，直接验数值结果。
 */

export interface StickyHeader {
	/** 标题在内容坐标系里的自然位置；已被吸顶时等于当前 scrollTop */
	top: number;
	height: number;
}

export interface ScrollBox {
	/** 可视区高度 */
	viewportHeight: number;
	/** 滚动内容总高度 */
	contentHeight: number;
	/** 当前滚动位置 */
	scrollTop: number;
	/** 高亮项在内容坐标系里的顶部与高度 */
	itemTop: number;
	itemHeight: number;
	/** 所有分组标题（含未吸顶的） */
	stickyHeaders: readonly StickyHeader[];
}

/** 当前 scrollTop 下被吸住的标题占掉的高度：多个吸顶标题重叠，取最高的那个。 */
export function stickyOffset(scrollTop: number, headers: readonly StickyHeader[]): number {
	let offset = 0;
	for (const header of headers) {
		// 自然位置已经滚到顶边之上 → 现在被吸住，占住一条横带
		if (header.top <= scrollTop + 0.5) offset = Math.max(offset, header.height);
	}
	return offset;
}

/** 让高亮项完整可见所需的 scrollTop；本来就完整可见时返回原值（不滚动）。 */
export function scrollTopToReveal(box: ScrollBox): number {
	// 没有布局（测试环境 / 还没渲染）时不动滚动条
	if (box.viewportHeight <= 0) return box.scrollTop;
	const maxScroll = Math.max(0, box.contentHeight - box.viewportHeight);
	const clamp = (value: number) => Math.min(Math.max(value, 0), maxScroll);
	const current = clamp(box.scrollTop);
	const sticky = stickyOffset(current, box.stickyHeaders);
	const visibleTop = current + sticky;
	const visibleBottom = current + box.viewportHeight;
	if (box.itemTop >= visibleTop && box.itemTop + box.itemHeight <= visibleBottom) return current;
	// 比可视区还高的项只能贴顶；否则按方向贴顶（让开吸顶标题）/贴底。
	const tallerThanViewport = box.itemHeight >= box.viewportHeight - sticky;
	const target = box.itemTop < visibleTop || tallerThanViewport
		? box.itemTop - sticky
		: box.itemTop + box.itemHeight - box.viewportHeight;
	return clamp(target);
}

/** 从真实 DOM 读出计算需要的几何（rect 相对视口，滚动后跟着变）。 */
export function measureScrollBox(viewport: HTMLElement, item: HTMLElement): ScrollBox {
	const viewRect = viewport.getBoundingClientRect();
	const scrollTop = viewport.scrollTop;
	/** rect 顶边 → 内容坐标 */
	const contentTop = (rect: { top: number }) => scrollTop + rect.top - viewRect.top;
	let contentHeight = 0;
	for (const child of viewport.children) {
		const rect = child.getBoundingClientRect();
		contentHeight = Math.max(contentHeight, contentTop(rect) + rect.height);
	}
	const itemRect = item.getBoundingClientRect();
	const stickyHeaders = [...viewport.querySelectorAll<HTMLElement>('.input-trigger-section')].map((header) => {
		const rect = header.getBoundingClientRect();
		return { top: contentTop(rect), height: rect.height };
	});
	return {
		viewportHeight: viewRect.height,
		contentHeight,
		scrollTop,
		itemTop: contentTop(itemRect),
		itemHeight: itemRect.height,
		stickyHeaders,
	};
}
