#!/usr/bin/env node
/**
 * 机检护栏：投递不许 await。
 *
 *   node scripts/check-hub-delivery-async.mjs
 *
 * 为什么需要它：`chat.deliver()` / `chat.prompt()` 的 Promise 要等对方**模型把这一整轮
 * 跑完**（含中间所有工具调用）才 resolve，量级是几分钟。主脑 await 一次投递，
 * 自己的 tool call 就被挂住几分钟——用户看到「打回没反应」，worker 那边其实早在干活。
 * 这个错是**静默的**：功能看起来是通的，只是慢得离谱，diff 里也看不出来。
 *
 * 唯一正确写法：`server/hub/deliver.ts` 的 `deliverInBackground(chat, text, label, logId)`
 * （`hub_send` 一直是对的写法：`chat.prompt(...).catch(...)`，不 await）。
 *
 * 纯静态扫描，不建会话、不调模型。
 *
 * 锁两件事：
 *   1. `server/**` 里不许出现 `await chat.deliver(`；
 *   2. `server/hub/**` 里不许出现 `await chat.prompt(`（HTTP 入口那条 steer 路径不在 hub 下，仍合法）。
 * 外加一条**自检**：把一段违规代码喂给同一个扫描函数，必须能抓出来——
 * 否则「规则写错了 → 永远 0 命中 → 永远绿」这种假绿灯没人拦。
 *
 * 退出码：有违规 → 1。
 */

import { readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

const HINT = '投递不要 await，用 deliverInBackground（server/hub/deliver.ts）：await = 等对方跑完整轮';

/** 注释里提到不算调用：抹掉注释再扫，行号仍然对得上（照 check-architecture.mjs 的做法）。 */
function stripComments(text) {
	return text
		.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
		.replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** 在一个文件里找违规行：`{ file, line, code }` 列表。 */
function scan(text, file) {
	const code = stripComments(text);
	const rules = [
		{ re: /\bawait\s+chat\.deliver\s*\(/g, why: 'await chat.deliver(' },
		// await chat.prompt 在 hub 下永远是错的：要么该走 deliver（hubLocked 送不进去），
		// 要么该像 hub_send 那样不 await。HTTP 入口（server/index.ts）的 steer 路径不算 hub。
		{ re: /\bawait\s+chat\.prompt\s*\(/g, why: 'await chat.prompt(', hubOnly: true },
	];
	const hits = [];
	for (const rule of rules) {
		if (rule.hubOnly && !file.startsWith('server/hub/')) continue;
		rule.re.lastIndex = 0;
		let match;
		while ((match = rule.re.exec(code))) {
			hits.push({ file, line: code.slice(0, match.index).split('\n').length, code: rule.why });
		}
	}
	return hits;
}

async function walk(dir) {
	const out = [];
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		if (entry.name === 'node_modules') continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...(await walk(full)));
		else if (entry.name.endsWith('.ts')) out.push(full);
	}
	return out;
}

const failures = [];
const files = (await walk(join(root, 'server'))).sort();
const hits = [];
for (const file of files) {
	const { readFile } = await import('node:fs/promises');
	const rel = relative(root, file).replaceAll('\\', '/');
	hits.push(...scan(await readFile(file, 'utf8'), rel));
}

// ── 自检：规则本身抓不抓得住（否则 0 命中可能只是正则写错了） ──────────────
const selftest = scan(
	[
		'async function x(chat) {',
		'\tawait chat.deliver(text);', // 违规 1
		'\tawait chat.prompt(text, "steer");', // 违规 2（在 server/hub/ 下才算）
		'\tvoid chat.prompt(text).catch(() => undefined);', // 合法：不 await
		'\treturn chat.deliver(text);', // 合法：没 await
		'}',
	].join('\n'),
	'server/hub/selftest.ts',
);
if (selftest.length !== 2) {
	failures.push(`自检失败：违规样本应抓出 2 处，实抓 ${selftest.length} 处（${JSON.stringify(selftest)}）`);
}
// 反向自检：合法写法不许被误伤（尤其 deliver 的**定义**处不是 `await chat.deliver(`）。
const clean = scan('async deliver(text) {\n\tawait this.prompt(text, this.busy ? "steer" : "prompt");\n}', 'server/hub/selftest.ts');
if (clean.length) failures.push(`误报：合法投递写法被抓了 ${JSON.stringify(clean)}`);

if (hits.length) {
	console.error(`\n投递不许 await（${hits.length} 处）：${HINT}`);
	for (const hit of hits) console.error(`  - ${hit.file}:${hit.line} ${hit.code}`);
	failures.push(`${hits.length} 处 await 投递`);
}

await reportGate({
	name: 'check-hub-delivery-async',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length
		? failures.join('；')
		: `投递没有 await（扫了 ${files.length} 个 server/*.ts；含 2 条自检）`,
	exitCode: failures.length ? 1 : 0,
	details: { files: files.length, hits, selftest: selftest.length },
	human: {
		stdout: failures.length ? '' : `投递没有 await（扫了 ${files.length} 个 server/*.ts）`,
		stderr: failures.length ? `check-hub-delivery-async: ${failures.length} 项不通过` : '',
	},
});