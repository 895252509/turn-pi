/**
 * 代码块右上角的复制按钮（图标版，观感对齐对话气泡下面的 `.msg-copy`）。
 *
 * 按钮结构由 `markdown.ts` 直接渲染（`.code-copy`，里面同时有 copy / check 两个 svg），
 * 这里只做两件事：
 *
 * 1. 复制**源码原文**（取法见 lib/codeBlock.ts）；
 * 2. 用一次全局点击委托接管所有按钮。消息正文、markdown 预览、技能文档都是
 *    `dangerouslySetInnerHTML` 挂进来的 HTML，逐个挂 handler 既会漏（新面板又忘了接），
 *    也会随每次重渲染失效；document 上挂一次就覆盖全部落点。
 *
 * 反馈靠按钮自己的状态：`data-state="done" | "failed"`（CSS 换图标 / 换颜色），
 * 无障碍名同步从「复制代码」切到「已复制」/「复制失败」，1.4s 后回退。
 * 不改 innerHTML——图标是结构的一部分，改文字会把两个 svg 写没。
 */

import { codeBlockSource } from './codeBlock';
import { copyText } from './clipboard';

/** 反馈停留时长：够看清「已复制」，又不至于挡着下一次点 */
const FEEDBACK_MS = 1400;
const IDLE_LABEL = '复制代码';

const timers = new WeakMap<Element, ReturnType<typeof setTimeout>>();

/** 只换无障碍名（图标本身 aria-hidden，读屏读的是按钮的 aria-label） */
function setLabel(button: HTMLElement, label: string) {
	button.setAttribute('aria-label', label);
	button.setAttribute('title', label);
}

function feedback(button: HTMLElement, ok: boolean) {
	button.dataset.state = ok ? 'done' : 'failed';
	setLabel(button, ok ? '已复制' : '复制失败');
	const previous = timers.get(button);
	if (previous) clearTimeout(previous);
	timers.set(
		button,
		setTimeout(() => {
			delete button.dataset.state;
			setLabel(button, IDLE_LABEL);
			timers.delete(button);
		}, FEEDBACK_MS),
	);
}

let installed = false;

/** 幂等：重复调用只挂一次监听（StrictMode 双执行 / 热更新都不会叠）。 */
export function installCodeCopy(doc: Document = document): void {
	if (installed) return;
	installed = true;
	doc.addEventListener('click', (event) => {
		const target = event.target as Element | null;
		const button = target?.closest?.<HTMLElement>('.code-copy');
		if (!button) return;
		const block = button.closest('.code-block');
		if (!block) return;
		// 按钮在 <pre> 外面，不该触发任何链接 / 选中行为
		event.preventDefault();
		void copyText(codeBlockSource(block)).then((ok) => {
			feedback(button, ok);
		});
	});
}
