/**
 * 真机诊断浮层（只在 URL 带 `?diag=1` 时挂载）。
 *
 * 为什么要有它：真机上的「双向滚动条」在 headless 里复现不出来（安全区、地址栏、
 * 滚动条占位、字体度量都跟真机不同），用户只能靠肉眼描述现象。这个面板把
 * 「谁是滚动的、越界的是哪个元素」变成可以直接念出来的数字。
 *
 * 约束：
 *  - 普通用户看不到：只有 `?diag=1` 才安装；
 *  - 自己不许引入溢出：fixed + left/right:0 + box-sizing:border-box + max-width:100%；
 *  - 不引依赖、不进 React 树（直接挂到 body 上，避免影响 .app 的网格布局）。
 */

type DiagElement = {
	selector: string;
	rect: string;
	over: string;
	clippedBy: string;
};

const PANEL_ID = 'pi-diag';

const css = `
#${PANEL_ID} {
	position: fixed; top: 0; left: 0; right: 0;
	box-sizing: border-box; max-width: 100%; max-height: 50vh;
	overflow: auto; z-index: 99999;
	margin: 0; padding: 8px 40px 8px 10px;
	background: rgba(8, 10, 14, 0.9); color: #e8eaf0;
	border-bottom: 1px solid rgba(255, 255, 255, 0.18);
	font: 11px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
	white-space: pre-wrap; overflow-wrap: anywhere;
	-webkit-text-size-adjust: 100%;
}
#${PANEL_ID} .diag-title { color: #7aa2f7; font-weight: 600; }
#${PANEL_ID} .diag-bad { color: #f7768e; }
#${PANEL_ID} .diag-hit { color: #e0af68; }
#${PANEL_ID} .diag-actions { position: absolute; top: 6px; right: 8px; display: flex; gap: 6px; }
#${PANEL_ID} button {
	box-sizing: border-box; margin: 0; padding: 2px 7px;
	border: 1px solid rgba(255, 255, 255, 0.25); border-radius: 6px;
	background: rgba(255, 255, 255, 0.08); color: inherit;
	font: inherit; line-height: 1.4; cursor: pointer;
}
`;

const selectorOf = (el: Element): string => {
	const parts: string[] = [];
	let node: Element | null = el;
	while (node && node.nodeType === 1 && parts.length < 4) {
		let part = node.tagName.toLowerCase();
		if (node.id) part += `#${node.id}`;
		const cls = typeof node.className === 'string' ? node.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
		if (cls.length) part += `.${cls.join('.')}`;
		parts.unshift(part);
		node = node.parentElement;
	}
	return parts.join(' > ');
};

/** 被哪个祖先裁着（有 overflow 且自己没越出视口）—— 裁着就不算「画到视口外」。 */
const clippedBy = (el: Element, viewport: number): string => {
	for (let node = el.parentElement; node && node !== document.documentElement; node = node.parentElement) {
		const style = getComputedStyle(node);
		if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
		const rect = node.getBoundingClientRect();
		if (rect.right <= viewport + 1 && rect.left >= -1) return selectorOf(node);
	}
	return '';
};

/** 越界的元素：right > innerWidth+1 或 bottom > innerHeight+1，按越界量排前 8。 */
const findOutside = (limit = 8): DiagElement[] => {
	const vw = window.innerWidth;
	const vh = window.innerHeight;
	const hits: (DiagElement & { score: number })[] = [];
	const seen = new Set<string>();
	for (const el of document.querySelectorAll('body *')) {
		if (el.closest(`#${PANEL_ID}`)) continue;
		const rect = el.getBoundingClientRect();
		if (rect.width === 0 && rect.height === 0) continue;
		const overRight = rect.right - vw;
		const overBottom = rect.bottom - vh;
		if (overRight <= 1 && overBottom <= 1) continue;
		// 完全在视口外（关着的抽屉）不算越界。
		if (rect.right < 0 || rect.left > vw || rect.bottom < 0 || rect.top > vh) continue;
		const selector = selectorOf(el);
		if (seen.has(selector)) continue;
		seen.add(selector);
		const clipped = clippedBy(el, vw);
		hits.push({
			selector,
			rect: `${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}×${Math.round(rect.height)}`,
			over: `right+${overRight.toFixed(0)} bottom+${overBottom.toFixed(0)}`,
			clippedBy: clipped,
			// 没被裁的排前面：那才是真正的溢出源，被裁的只是「画到外面但看不见」。
			score: (clipped ? 0 : 1e6) + Math.max(overRight, overBottom),
		});
	}
	hits.sort((a, b) => b.score - a.score);
	return hits.slice(0, limit).map(({ score: _score, ...rest }) => rest);
};

const readMetrics = (): string => {
	const de = document.documentElement;
	const body = document.body;
	const viewport = window.visualViewport;
	const appHeight = getComputedStyle(de).getPropertyValue('--app-height').trim();
	const app = document.querySelector<HTMLElement>('.app');
	const messages = document.querySelector<HTMLElement>('#messages');
	const ua = navigator.userAgent;
	const uaShort = ua.replace(/^Mozilla\/5\.0\s*/, '').slice(0, 90);
	const docBar = window.innerWidth - de.clientWidth;
	const theme = de.dataset.theme || getComputedStyle(document.body).backgroundColor;
	return [
		`innerWidth × innerHeight: ${window.innerWidth} × ${window.innerHeight}   dpr: ${window.devicePixelRatio}`,
		`documentElement: client ${de.clientWidth} / scroll ${de.scrollWidth} × client ${de.clientHeight} / scroll ${de.scrollHeight}`,
		`body: client ${body.clientWidth} / scroll ${body.scrollWidth} × client ${body.clientHeight} / scroll ${body.scrollHeight}`,
		`纵向滚动条占位: ${docBar}px${docBar > 0 ? '' : '（overlay / 无滚动条）'}`,
		viewport
			? `visualViewport: ${Math.round(viewport.width)} × ${Math.round(viewport.height)}  scale ${viewport.scale}  offset ${Math.round(viewport.offsetLeft)},${Math.round(viewport.offsetTop)}`
			: 'visualViewport: 不可用',
		`--app-height: ${appHeight || '(未设置)'}   .app 高: ${app ? `${Math.round(app.getBoundingClientRect().height)}px` : '(未挂载)'}`,
		messages
			? `#messages: client ${messages.clientWidth} / scroll ${messages.scrollWidth} × client ${messages.clientHeight} / scroll ${messages.scrollHeight}  纵向滚动条 ${messages.offsetWidth - messages.clientWidth}px`
			: '#messages: (不在这个视图里)',
		`theme: ${theme}   UA: ${uaShort}`,
	].join('\n');
};

const render = (panel: HTMLElement, body: HTMLElement): void => {
	const hits = findOutside();
	const lines = [readMetrics(), ''];
	if (hits.length) {
		lines.push(`越界元素（right > innerWidth+1 或 bottom > innerHeight+1）：${hits.length} 个`);
		for (const hit of hits) {
			lines.push(
				`· ${hit.selector}\n  rect ${hit.rect}  ${hit.over}  ${hit.clippedBy ? `被裁: ${hit.clippedBy}` : '未被裁 ← 这个就是溢出源'}`,
			);
		}
	} else {
		lines.push('越界元素：0 个（当前视口下没有元素画到外面）');
	}
	body.textContent = lines.join('\n');
	panel.dataset.hits = String(hits.length);
};

export function installDiag(): void {
	if (typeof window === 'undefined') return;
	if (new URLSearchParams(window.location.search).get('diag') !== '1') return;
	if (document.getElementById(PANEL_ID)) return;

	const style = document.createElement('style');
	style.textContent = css;

	const panel = document.createElement('div');
	panel.id = PANEL_ID;
	panel.setAttribute('role', 'region');
	panel.setAttribute('aria-label', '真机诊断面板');

	const actions = document.createElement('div');
	actions.className = 'diag-actions';
	const refresh = document.createElement('button');
	refresh.type = 'button';
	refresh.textContent = '刷新';
	const close = document.createElement('button');
	close.type = 'button';
	close.textContent = '关闭';
	close.setAttribute('aria-label', '关闭诊断面板');
	actions.append(refresh, close);

	const text = document.createElement('div');
	text.className = 'diag-body';

	panel.append(actions, text);
	document.head.append(style);
	document.body.append(panel);

	let timer = 0;
	let poll = 0;
	const schedule = (): void => {
		if (timer) return;
		timer = window.setTimeout(() => {
			timer = 0;
			if (document.getElementById(PANEL_ID)) render(panel, text);
		}, 250);
	};

	const teardown = (): void => {
		window.clearTimeout(timer);
		window.clearInterval(poll);
		window.removeEventListener('resize', schedule);
		window.removeEventListener('orientationchange', schedule);
		window.visualViewport?.removeEventListener('resize', schedule);
		window.visualViewport?.removeEventListener('scroll', schedule);
		refresh.removeEventListener('click', schedule);
		close.removeEventListener('click', teardown);
		style.remove();
		panel.remove();
	};

	refresh.addEventListener('click', schedule);
	close.addEventListener('click', teardown);
	window.addEventListener('resize', schedule);
	window.addEventListener('orientationchange', schedule);
	window.visualViewport?.addEventListener('resize', schedule);
	window.visualViewport?.addEventListener('scroll', schedule);

	// 会话是流式加载的：数字会变，所以 1Hz 刷一下（页面不可见时跳过），
	// 只在 `?diag=1` 时存在，对普通用户零成本。
	poll = window.setInterval(() => {
		if (!document.hidden) render(panel, text);
	}, 1000);

	// 首帧 React 还没提交，.app / #messages 还拿不到，下一帧再算一次。
	requestAnimationFrame(schedule);
	render(panel, text);
}
