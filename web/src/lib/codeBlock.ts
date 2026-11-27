/**
 * 从渲染好的代码块里取回**源码原文**。
 *
 * `.code-block` 里的 `<code>` 是转义后的 HTML，浏览器解析回来的 `textContent`
 * 就是原始字符（`|` `<` `>` `&` 全都在）——所以读 textContent，不要读 innerHTML，
 * 那会带上 `&lt;` `&quot;` 之类的实体，粘出去就不是原文了。
 *
 * diff 代码块按行拆成了 `<span class="diff-line">`，行与行之间**没有**换行符
 * （CSS 用 display 撑行），所以要把它们 join 回 `\n`；空行渲染时留了一个空格撑行高，
 * 靠 `data-empty` 认回真正的空串。
 *
 * 这个文件不 import 任何东西，方便 `scripts/check-markdown.mjs` 直接跑。
 */
export function codeBlockSource(block: Element): string {
	const code = block.querySelector('pre code');
	if (!code) return '';
	const lines = Array.from(code.querySelectorAll('.diff-line'));
	if (lines.length) {
		return lines.map((line) => (line.hasAttribute('data-empty') ? '' : (line.textContent ?? ''))).join('\n');
	}
	return code.textContent ?? '';
}
