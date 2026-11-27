/**
 * 代码块右上角的「复制」按钮。
 *
 * 按钮结构由 `markdown.ts` 直接渲染（`.code-copy`），这里只做两件事：
 *
 * 1. 复制**源码原文**（取法见 lib/codeBlock.ts）；
 * 2. 用一次全局点击委托接管所有按钮。消息正文、markdown 预览、技能文档都是
 *    `dangerouslySetInnerHTML` 挂进来的 HTML，逐个挂 handler 既会漏（新面板又忘了接），
 *    也会随每次重渲染失效；document 上挂一次就覆盖全部落点。
 *
 * 反馈靠按钮自己的文字（复制 → 已复制 → 复制），不弹全局 Toast：
 * 复制是个小动作，整屏提示反而盖住代码。
 */

import { codeBlockSource } from './codeBlock';
import { copyText } from './clipboard';

/** 反馈停留时长：够看清「已复制」，又不至于挡着下一次点 */
const FEEDBACK_MS = 1400;
const IDLE_LABEL = '复制';

const timers = new WeakMap<Element, ReturnType<typeof setTimeout>>();

function feedback(button: HTMLElement, label: string, state: 'done' | 'failed') {
	const text = button.querySelector('.code-copy-label') ?? button;
	text.textContent = label;
	button.dataset.state = state;
	const previous = timers.get(button);
	if (previous) clearTimeout(previous);
	timers.set(
		button,
		setTimeout(() => {
			text.textContent = IDLE_LABEL;
			delete button.dataset.state;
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
			feedback(button, ok ? '已复制' : '复制失败', ok ? 'done' : 'failed');
		});
	});
}
