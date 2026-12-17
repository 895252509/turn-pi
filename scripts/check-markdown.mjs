/**
 * 回归检查：前端 markdown 渲染（web/src/lib/markdown.ts）。
 *
 *   node scripts/check-markdown.mjs
 *
 * 重点盯两件改过的事：
 *   1. 表格单元格里的 `\|`（GFM 的字面量竖线）不能被当成分隔符，否则整行比表头多一列；
 *   2. 代码块右上角的复制按钮用图标（copy / check 两个 svg + data-state 切显隐），
 *      且复制取回的是源码原文（含 `|` `<` `>` `&`）。
 *
 * 渲染器是纯函数，但「原文」这件事只有把 HTML 真的解析一遍才说得清（实体解码、diff 行拆分），
 * 所以用仓库里已有的 happy-dom 解析产物，不新引依赖。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { reportGate } from './lib/gate.mjs';

const repoDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const { renderMarkdown } = await import(join(repoDir, 'web/src/lib/markdown.ts'));
const { codeBlockSource } = await import(join(repoDir, 'web/src/lib/codeBlock.ts'));

const window = new Window();
/** 渲染一段 markdown 并解析成 DOM（happy-dom 的实体解码与浏览器一致） */
function render(source) {
	const doc = window.document;
	doc.body.innerHTML = renderMarkdown(source);
	return doc.body;
}

let failed = 0;
let total = 0;
const check = (ok, message, extra) => {
	total += 1;
	if (ok) return;
	failed += 1;
	console.error(`FAIL: ${message}${extra === undefined ? '' : ` → ${JSON.stringify(extra)}`}`);
};

// ---------- 1. 表格里的 `\|`：5 列表格里不能多出一列 ----------
const tableSource = [
	'| 编号 | 事项 | 影响面 | 建议做法 | 证据 |',
	'| --- | --- | --- | --- | --- |',
	'| K4 | PAUSE 反复恢复没有上限 | 暂停/恢复可以无限循环 | 引擎侧记 `resumeCount` | 未验证：`grep -rn "resumeCount\\|pauseCount" server/` 无命中 |',
].join('\n');
const tableDoc = render(tableSource);
const ths = tableDoc.querySelectorAll('th');
const tds = tableDoc.querySelectorAll('td');
const lastCell = tableDoc.querySelector('tbody tr')?.lastElementChild;
check(ths.length === 5, '表头 5 列', { th: ths.length });
check(tds.length === 5, '含 `\\|` 的行仍是 5 列（不多出一列）', { td: tds.length });
check(
	lastCell?.textContent?.includes('resumeCount|pauseCount') === true,
	'`\\|` 渲染成字面量竖线（不是两个单元格）',
	lastCell?.textContent,
);
check(lastCell?.textContent?.includes('\\|') !== true, '单元格里不残留反斜杠', lastCell?.textContent);
check(lastCell?.querySelector('code')?.textContent === 'grep -rn "resumeCount|pauseCount" server/', '行内代码里的竖线也还原成字面量', lastCell?.querySelector('code')?.textContent);

// 反引号里的裸 `|` 也不该把单元格切开（没有反斜杠时同样是一个单元格）
const codeCellDoc = render(['| a | b |', '| --- | --- |', '| `x|y` | z |'].join('\n'));
const codeCells = codeCellDoc.querySelectorAll('td');
check(codeCells.length === 2, '行内代码里的裸 `|` 不切单元格', { td: codeCells.length });
check(codeCells[0]?.querySelector('code')?.textContent === 'x|y', '裸 `|` 在代码段里原样保留', codeCells[0]?.textContent);

// 真实文档：docs/known-issues.md 的 K4 行必须和表头列数一致
const knownIssues = readFileSync(join(repoDir, 'docs/known-issues.md'), 'utf8');
const k4Doc = render(knownIssues);
const k4Row = [...k4Doc.querySelectorAll('tr')].find((row) => row.textContent?.includes('resumeCount|pauseCount'));
check(k4Row !== undefined, 'docs/known-issues.md 里找到 K4 行', { found: k4Row !== undefined });
const k4Cells = k4Row?.querySelectorAll('td').length ?? 0;
check(k4Cells === 5, 'K4 行渲染为 5 个 td（与表 1 表头一致）', { td: k4Cells });
check(
	k4Row?.lastElementChild?.textContent?.includes('resumeCount|pauseCount') === true,
	'K4 行最后一个 td 里竖线是字面量',
	k4Row?.lastElementChild?.textContent,
);

// ---------- 2. 复制按钮：图标结构 + 原文逐字一致 ----------
const codeLines = [
	'const re = /a|b/;',
	'if (a < b && c > d) console.log("x&y", \'q\');',
	'const s = `tpl ${a|b}`;',
];
const fenceSource = ['```ts', ...codeLines, '```'].join('\n');
const fenceDoc = render(fenceSource);
const block = fenceDoc.querySelector('.code-block');
check(block !== null, '代码块输出 .code-block');
check(block?.getAttribute('data-lang') === 'ts', '语言标签走 data-lang（CSS ::before 仍画得出）', block?.getAttribute('data-lang'));
const copyButton = block?.querySelector('button.code-copy');
check(copyButton !== null, '代码块里有复制按钮结构', copyButton?.outerHTML);
check(copyButton?.getAttribute('aria-label') === '复制代码', '复制按钮有无障碍名称', copyButton?.getAttribute('aria-label'));
check(copyButton?.getAttribute('title') === '复制代码', '复制按钮有 hover 提示（初始「复制代码」）', copyButton?.getAttribute('title'));
// 按钮里是图标，不再是文字：两个 svg 同时渲染，靠 data-state 切显隐（见 lib/codeCopy.ts）
check(copyButton?.textContent?.trim() === '', '按钮里没有可见文字（已改成纯图标）', copyButton?.textContent);
const copyIcons = copyButton ? [...copyButton.querySelectorAll('svg')] : [];
check(copyIcons.length === 2, '复制按钮里同时渲染 copy / check 两个图标', copyIcons.length);
check(
	copyButton?.querySelector('.code-copy-copy rect')?.getAttribute('width') === '14' &&
		copyButton?.querySelector('.code-copy-copy path')?.getAttribute('d')?.startsWith('M4 16c') === true,
	'默认图标是 lucide 的 copy（rect 14 + 偏移 path）',
	copyButton?.querySelector('.code-copy-copy')?.outerHTML,
);
check(
	copyButton?.querySelector('.code-copy-check path')?.getAttribute('d') === 'M20 6 9 17l-5-5',
	'成功图标是 lucide 的 check',
	copyButton?.querySelector('.code-copy-check')?.outerHTML,
);
check(
	copyIcons.every(
		(svg) =>
			svg.getAttribute('viewBox') === '0 0 24 24' &&
			svg.getAttribute('fill') === 'none' &&
			svg.getAttribute('stroke') === 'currentColor' &&
			svg.getAttribute('stroke-width') === '2' &&
			svg.getAttribute('aria-hidden') === 'true',
	),
	'图标统一 viewBox 24 / fill none / stroke=currentColor / 2px / aria-hidden',
	copyIcons.map((svg) => svg.outerHTML),
);
check(copyButton?.hasAttribute('data-state') === false, '初始不带 data-state（CSS 默认显 copy 图标）');

// CSS 侧：靠 data-state 切图标，且亮色/深色都不另写颜色
const appCss = readFileSync(join(repoDir, 'web/src/styles/app.css'), 'utf8');
check(
	appCss.includes('.code-block .code-copy .code-copy-check { display: none; }') &&
		appCss.includes('.code-block .code-copy[data-state="done"] .code-copy-copy { display: none; }') &&
		appCss.includes('.code-block .code-copy[data-state="done"] .code-copy-check { display: block; }'),
	'CSS 用 data-state 切 copy / check 显隐',
);
check(
	appCss.includes('.code-block .code-copy[data-state="done"] { color: var(--ok); opacity: 1; }'),
	'成功态用 --ok（与 .msg-copy.copied 同一色）',
);
check(
	appCss.includes('.msg-copy,\n.code-block .code-copy {') && appCss.includes('.msg-copy svg,\n.code-block .code-copy svg { width: 13px; height: 13px; }'),
	'.code-copy 与 .msg-copy 共用同一套裸图标观感',
);
check(!appCss.includes('.code-copy-label'), '旧的 .code-copy-label 文字样式已删除');
const copied = block ? codeBlockSource(block) : null;
check(copied === codeLines.join('\n'), '复制取回源码原文（`|` `<` `>` `&` 与引号逐字一致）', copied);

// 行尾换行：围栏正文最后一行就是最后一行，不额外补 `\n`
const trailingDoc = render(['```', 'a', ''].join('\n'));
check(codeBlockSource(trailingDoc.querySelector('.code-block')) === 'a\n', '围栏里的空行保留（行尾换行不多不少）', codeBlockSource(trailingDoc.querySelector('.code-block')));

// diff 代码块：行被拆成 span，复制时要拼回 `\n`，空行还原成空串
const diffLines = ['--- a/x', '+++ b/x', '@@ -1,2 +1,2 @@', '-a', '+b', ''];
const diffDoc = render(['```diff', ...diffLines, '```'].join('\n'));
const diffBlock = diffDoc.querySelector('.code-block');
check(diffBlock?.querySelectorAll('.diff-line').length === 6, 'diff 代码块按行拆 span', diffBlock?.querySelectorAll('.diff-line').length);
check(codeBlockSource(diffBlock) === diffLines.join('\n'), 'diff 代码块复制回原文（含空行）', codeBlockSource(diffBlock));

// ---------- 3. 旧行为没变（表格 / 行内代码 / 链接 / 段落） ----------
const plainTable = render(['| a | b |', '| --- | --- |', '| 1 | 2 |'].join('\n'));
check(
	plainTable.innerHTML ===
		'<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>',
	'普通 2 列表格输出不变',
	plainTable.innerHTML,
);
const inlineDoc = render('用 `npm run build:web` 构建，**粗体** 和 ~~删除~~ 都在');
check(
	inlineDoc.innerHTML === '<p>用 <code>npm run build:web</code> 构建，<strong>粗体</strong> 和 <del>删除</del> 都在</p>',
	'行内代码 / 粗体 / 删除线输出不变',
	inlineDoc.innerHTML,
);
const linkDoc = render('看 [文档](https://example.com/a?b=1&c=2) 与 `a<b>`');
check(
	linkDoc.innerHTML ===
		'<p>看 <a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noreferrer">文档</a> 与 <code>a&lt;b&gt;</code></p>',
	'链接与代码段转义不变',
	linkDoc.innerHTML,
);
const escapedDoc = render('| a | b |\n| --- | --- |\n| x \\| y | z |');
check(escapedDoc.querySelectorAll('td').length === 2, '反引号外的 `\\|` 也是一个单元格', escapedDoc.innerHTML);
check(escapedDoc.querySelectorAll('td')[0]?.textContent === 'x | y', '反引号外的 `\\|` 还原成字面量', escapedDoc.querySelectorAll('td')[0]?.textContent);

// ---------- 4. 列表：松列表合并 + 有序起始编号 ----------
const compactOl = render('1. a\n2. b\n3. c');
check(compactOl.querySelectorAll('ol').length === 1, '紧凑有序列表是一个 ol', compactOl.innerHTML);
check(compactOl.querySelectorAll('ol > li').length === 3, '紧凑有序列表有 3 个 li', compactOl.innerHTML);
check(compactOl.querySelector('ol')?.hasAttribute('start') === false, '首项为 1 不输出 start（旧精确输出不变）', compactOl.innerHTML);

const looseOl = render('1. a\n\n2. b\n\n3. c');
check(looseOl.querySelectorAll('ol').length === 1, '空行分隔的有序松列表仍是一个 ol（不是每项一个 ol）', looseOl.innerHTML);
check(looseOl.querySelectorAll('ol > li').length === 3, '有序松列表仍输出 3 个 li', looseOl.innerHTML);
check(
	[...looseOl.querySelectorAll('ol > li')].map((li) => li.textContent).join('|') === 'a|b|c',
	'有序松列表内容不丢不乱',
	[...looseOl.querySelectorAll('ol > li')].map((li) => li.textContent),
);
check(looseOl.querySelector('ol')?.hasAttribute('start') === false, '有序松列表首项为 1 不输出 start', looseOl.innerHTML);

const startOl = render('3. c\n\n4. d\n\n5. e');
check(startOl.querySelectorAll('ol').length === 1, '首项不是 1 的有序松列表仍是一个 ol', startOl.innerHTML);
check(startOl.querySelector('ol')?.getAttribute('start') === '3', '首项不是 1 时输出 start="3"', startOl.innerHTML);
check(startOl.querySelectorAll('ol > li').length === 3, 'start=3 列表包含全部 3 项', startOl.innerHTML);

const splitOl = render('1. a\n\n2. b\n\n普通段落\n\n4. d');
const splitOls = [...splitOl.querySelectorAll('ol')];
check(splitOls.length === 2, '空行后的普通段落结束当前列表', splitOl.innerHTML);
check(splitOls[0]?.querySelectorAll('li').length === 2, '段落前列表保留 2 项', splitOl.innerHTML);
check(splitOl.querySelector('p')?.textContent === '普通段落', '普通段落仍渲染为 p', splitOl.innerHTML);
check(splitOls[1]?.getAttribute('start') === '4', '段落后的 4. 产生新 ol start="4"', splitOl.innerHTML);
check(splitOls[1]?.querySelectorAll('li').length === 1 && splitOls[1]?.textContent === 'd', '新列表只含 d', splitOl.innerHTML);

const looseUl = render('- a\n\n- b\n\n* c');
check(looseUl.querySelectorAll('ul').length === 1, '无序松列表合并为一个 ul', looseUl.innerHTML);
check(looseUl.querySelectorAll('ul > li').length === 3, '无序松列表保留 3 项', looseUl.innerHTML);
check(
	[...looseUl.querySelectorAll('ul > li')].map((li) => li.textContent).join('|') === 'a|b|c',
	'无序松列表内容不丢不乱',
	[...looseUl.querySelectorAll('ul > li')].map((li) => li.textContent),
);

const extraBlank = render('1. a\n\n\n\n2. b\n\n\n3. c\n\n\n');
check(extraBlank.querySelectorAll('ol').length === 1, '多个空行不终止列表也不死循环', extraBlank.innerHTML);
check(extraBlank.querySelectorAll('ol > li').length === 3, '多个空行之间仍保留 3 项', extraBlank.innerHTML);
check(
	[...extraBlank.querySelectorAll('ol > li')].map((li) => li.textContent).join('|') === 'a|b|c',
	'多余空行不误吞/不丢内容',
	[...extraBlank.querySelectorAll('ol > li')].map((li) => li.textContent),
);

const ulThenPara = render('- a\n\n- b\n\n\n段落\n\n- c');
const ulParagraphs = [...ulThenPara.querySelectorAll('ul')];
check(ulParagraphs.length === 2, '无序松列表遇普通段落结束，后续 - 开新列表', ulThenPara.innerHTML);
check(ulThenPara.querySelector('p')?.textContent === '段落', '无序列表间的段落不被吞掉', ulThenPara.innerHTML);
check(ulParagraphs[0]?.querySelectorAll('li').length === 2, '无序段落前列表保留 2 项', ulThenPara.innerHTML);

const headingAfterList = render('1. a\n\n2. b\n\n## 标题\n\n- x');
check(headingAfterList.querySelectorAll('ol').length === 1 && headingAfterList.querySelectorAll('ol > li').length === 2, '空行后的标题结束有序列表', headingAfterList.innerHTML);
check(headingAfterList.querySelector('h2')?.textContent === '标题', '标题不被列表吞掉', headingAfterList.innerHTML);
check(headingAfterList.querySelectorAll('ul > li').length === 1, '标题后的无序列表正常渲染', headingAfterList.innerHTML);

const fenceAfterList = render(['1. a', '', '2. b', '', '```js', '3. c', '```', '', '4. d'].join('\n'));
const fenceOls = [...fenceAfterList.querySelectorAll('ol')];
check(fenceOls.length === 2, '空行后的围栏结束当前列表，围栏后 4. 开新列表', fenceAfterList.innerHTML);
check(fenceOls[0]?.querySelectorAll('li').length === 2, '围栏前列表保留 2 项', fenceAfterList.innerHTML);
check(fenceAfterList.querySelector('.code-block')?.textContent?.includes('3. c') === true, '围栏内的 3. c 仍按代码渲染', fenceAfterList.innerHTML);
check(fenceOls[1]?.getAttribute('start') === '4' && fenceOls[1]?.textContent === 'd', '围栏后的独立列表尊重首项 start=4', fenceAfterList.innerHTML);

const sameTypeThenOther = render('1. a\n\n- b\n\n- c');
check(sameTypeThenOther.querySelectorAll('ol').length === 1 && sameTypeThenOther.querySelectorAll('ol > li').length === 1, '有序列表遇到无序类型结束（不跨类型合并）', sameTypeThenOther.innerHTML);
check(sameTypeThenOther.querySelectorAll('ul').length === 1 && sameTypeThenOther.querySelectorAll('ul > li').length === 2, '无序列表独立合并', sameTypeThenOther.innerHTML);

if (failed) {
	console.error(`markdown check: ${failed} 项失败`);
}

await reportGate({
	name: 'check-markdown',
	status: failed ? 'failed' : 'passed',
	reason: failed ? `${failed} 项失败` : `markdown check: ok (${total}/${total})`,
	exitCode: failed ? 1 : 0,
	details: { total, failed },
	human: { stdout: failed ? '' : `markdown check: ok (${total}/${total})` },
});
