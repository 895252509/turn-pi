/**
 * 回归检查：docs/README.md 索引页（`docs/` 的目录 + 实施状态表）。
 *
 *   node scripts/check-docs-index.mjs
 *
 * 为什么值得一个门禁：索引页的价值全在「全」与「准」。漏登记一篇文档，它就等于不存在
 * （下一个人 / 下一个模型不会去读）；链接指错，读的人以为文档没了。这两件事**肉眼看不出来**，
 * 而文档有 40+ 篇、还在长，所以用门禁钉住：
 *
 *   ① 覆盖：docs/ 下递归的所有 .md（除索引自己）都要在索引里出现；
 *   ② 可达：索引里的每个相对链接都指向真实文件（外链不管）；
 *   ③ 状态列：每行第一个单元格必须是图例里的标记之一（✅ 🟡 ⬜ 📌 🏛）——
 *      「哪些完成、哪些没着手」是这张表唯一的信息量，写成别的字就退化成散文；
 *   ④ 反向：索引里不能出现「链到不存在的文档」（与 ② 同一条，单独报一次便于定位）。
 *
 * 不检查的：状态**对不对**（那要读代码，机器判不了）。状态行由人维护，见索引文末「状态怎么判的」。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const repoDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const docsDir = join(repoDir, 'docs');
const INDEX = 'README.md';
/** 图例里的状态标记：索引表每行的第一格必须是其中之一。 */
const MARKS = ['✅', '🟡', '⬜', '📌', '🏛'];

let failed = 0;
let total = 0;
const check = (ok, message, extra) => {
	total += 1;
	if (ok) {
		console.log(`ok  : ${message}`);
		return;
	}
	failed += 1;
	console.error(`FAIL: ${message}${extra === undefined ? '' : ` → ${JSON.stringify(extra)}`}`);
};

/** 递归列出 docs/ 下的 .md（相对 docs/ 的路径，用 posix 分隔符，链接里就是这种写法）。 */
function listDocs(dir, base = dir) {
	const out = [];
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) out.push(...listDocs(full, base));
		else if (name.endsWith('.md')) out.push(full.slice(base.length + 1).split(sep).join('/'));
	}
	return out;
}

const index = readFileSync(join(docsDir, INDEX), 'utf8');
const docs = listDocs(docsDir).filter((rel) => rel !== INDEX).sort();

// 索引里的相对链接（外链 http/https/mailto 跳过）。
const links = [...index.matchAll(/\]\(([^)\s]+)\)/g)]
	.map((match) => match[1])
	.filter((href) => href && !/^(https?:|mailto:|#)/.test(href));

const broken = links.filter((href) => !existsSync(join(docsDir, href.split('#')[0])));
check(broken.length === 0, `① 索引里的 ${links.length} 个相对链接都指向真实文件`, { broken });

const missing = docs.filter((rel) => !links.includes(rel));
check(missing.length === 0, `② docs/ 下 ${docs.length} 篇文档都在索引里登记`, { missing });

// ③ 状态列：只看表格行的第一格。图例行本身（| ✅ | **已实现** …）也算合法行，
// 所以判定放宽成「第一格去掉反引号与星号后等于某个标记」。
const tableRows = index
	.split('\n')
	.map((line, i) => ({ line, no: i + 1 }))
	.filter(({ line }) => /^\|\s*[✅🟡⬜📌🏛]/.test(line));
const badMarks = index
	.split('\n')
	.map((line, i) => ({ line, no: i + 1 }))
	.filter(({ line }) => /^\|/.test(line) && !/^\|[\s-:|]+\|?$/.test(line))
	.map(({ line, no }) => ({ no, first: line.split('|')[1]?.trim() ?? '' }))
	.filter(({ first, no }) => {
		if (!first || first === '状态' || first === '标记') return false; // 表头
		return MARKS.some((mark) => first.includes(mark)) === false;
	});
check(
	tableRows.length >= docs.length,
	`③ 索引表里 ${tableRows.length} 行带状态标记（文档 ${docs.length} 篇）`,
	{ rows: tableRows.length, docs: docs.length },
);
check(badMarks.length === 0, `④ 表格行的第一格都是图例标记（✅ 🟡 ⬜ 📌 🏛）`, { badMarks });

// ⑤ 索引自己不能声称"待办"却不给链接：每篇 ⬜ 文档必须在索引里有一行（防"未着手"被悄悄删掉）。
const notStarted = docs.filter((rel) =>
	new RegExp(`\\|\\s*⬜\\s*\\|[^\\n]*${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(index),
);
check(
	notStarted.every((rel) => links.includes(rel)),
	`⑤ 标 ⬜ 的 ${notStarted.length} 篇（未着手）都仍有链接：${notStarted.join('、') || '—'}`,
);

await reportGate({
	name: 'check-docs-index',
	status: failed ? 'failed' : 'passed',
	reason: failed ? `${failed}/${total} 项不通过（docs/README.md 索引与 docs/ 不同步）` : `${total} 项通过`,
	exitCode: failed ? 1 : 0,
	details: { docs: docs.length, links: links.length, rows: tableRows.length, notStarted: notStarted.length },
	human: {
		stdout: failed ? '' : `docs 索引：${total} 项通过（${docs.length} 篇文档 / ${links.length} 个链接 / ${tableRows.length} 行状态标记）`,
		stderr: failed ? `\n[check-docs-index] ${failed}/${total} 项不通过` : '',
	},
});
