#!/usr/bin/env node
/**
 * 变异驱动（复审修的自检工具，可复跑）：把这一单钉住的**六条判据**逐条打掉，
 * 看对应的回归脚本是不是各自变红。
 *
 *   node scripts/memfix-mutations.mjs            # 基线 + 全部变异
 *   node scripts/memfix-mutations.mjs <id>       # 只跑一条（锚点失效时单独排查用）
 *
 * 为什么要有它：回归全绿只说明「现在是对的」，不说明「它抓得住错」。复审点名的三个门禁缺口
 * （前端未知 reason / 前端拿相邻行 / 先内容后 index 的顺序）当时**全是改坏了也全绿**。
 *
 * 做法：一条变异一份干净副本（`tar` 复制工作树、排除 .git / node_modules、软链 node_modules），
 * 跑完即弃 —— 变异体绝不留在工作区里。锚点命中数 ≠ 1 就抛错（锚点失效比「变异没生效」危险得多）。
 *
 * 判据：
 *   fe-reason-fallback   前端未知 reason 回落成「手动」        → check-web-memory-history ① ② 该红
 *   fe-parent-adjacent   前端 diff 改拿相邻行（index-1）        → check-web-memory-history ④ 该红
 *   fe-first-fakediff    首版编一个 `0 → N` 的假变化            → check-web-memory-history ③ 该红
 *   history-order-swapped  「先内容后 index」调成「index 先」   → check-hub-memory-history ⑫ 该红
 *   fork-order-reverted  fork 改回「先落正文再记账」            → check-hub-memory-history ⑬ 该红
 *   queued-busy-removed  删掉「同卡排队的整合任务也算忙」        → check-hub-memory-integration ③b 该红
 *   baseline             不做变异（证明驱动不是「怎么跑都红」）  → 该全绿
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(new URL('import.meta.url', import.meta.url))), '..');

/** 每条变异：id → { 说明, 打哪个文件, 期望变红的脚本与用例编号, [from, to] 文本替换（必须命中且只命中一次） }。 */
const MUTATIONS = [
	{
		id: 'fe-reason-fallback',
		what: '前端：未知 / 缺失 reason 回落成「手动」（把模型的整合说成有人动过手）',
		file: 'web/src/lib/memory-history.ts',
		check: 'scripts/check-web-memory-history.mjs',
		expect: ['①', '②'],
		from: "\t\tlabel: raw ? `未知来源（${raw}）` : '未知来源',\n\t\tknown: false,",
		to: "\t\tlabel: '手动',\n\t\tknown: true,",
	},
	{
		id: 'fe-parent-adjacent',
		what: '前端：diff 改拿相邻行（parent → index-1），并发写入时比出假 diff',
		file: 'web/src/lib/memory-history.ts',
		check: 'scripts/check-web-memory-history.mjs',
		expect: ['④'],
		from: '\tconst at = list.findIndex((item) => item.id === parent);',
		to: '\tconst at = index - 1; /* 变异：拿相邻行冒充上一版 */',
	},
	{
		id: 'fe-first-fakediff',
		what: '前端：首版编一个 `0 → N` 的假变化（把「没有上一版」编成一次改动）',
		file: 'web/src/lib/memory-history.ts',
		check: 'scripts/check-web-memory-history.mjs',
		expect: ['③'],
		from: "\tif (previousChars == null || !Number.isFinite(Number(previousChars))) return '首版';",
		to: '\tif (previousChars == null || !Number.isFinite(Number(previousChars))) return `0 → ${safeCurrent}`; /* 变异 */',
	},
	{
		id: 'history-order-swapped',
		what: '版本树：把「先内容后 index」调成「index 先 + 吞内容写失败」',
		file: 'server/memory-history.ts',
		check: 'scripts/check-hub-memory-history.mjs',
		expect: ['⑫'],
		from: `\tconst file = versionFileIn(dir, id);
	try {
		await writeFile(file, buf, { flag: 'wx' });
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
	}
	// 再 index 行。\`appendFile\` 走 O_APPEND，一次 write 落一行 —— 两路并发写不会互相覆盖。
	await appendFile(indexFileIn(dir), \`\${JSON.stringify(record)}\\n\`, 'utf8');`,
		to: `\tconst file = versionFileIn(dir, id);
	await appendFile(indexFileIn(dir), \`\${JSON.stringify(record)}\\n\`, 'utf8');
	try {
		await writeFile(file, buf, { flag: 'wx' });
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
	}`,
	},
	{
		id: 'fork-order-reverted',
		what: 'fork：改回「先落 MEMORY.md 再记账」（history 建不出来时留下孤儿正文）',
		file: 'server/agent/cards.ts',
		check: 'scripts/check-hub-memory-history.mjs',
		expect: ['⑬'],
		from: "\t\tawait recordMemoryVersion(join(dir, 'memory'), parentDoc, {\n\t\t\treason: 'fork-copy',",
		to: "\t\tawait writeFile(memoryDocFileIn(dir), parentDoc); /* 变异：先落正文 */\n\t\tawait recordMemoryVersion(join(dir, 'memory'), parentDoc, {\n\t\t\treason: 'fork-copy',",
	},
	{
		id: 'queued-busy-removed',
		what: '删掉「同卡排队的整合任务也算忙」（occupiesSlot 不认 queued → 同卡再起一个）',
		file: 'server/index.ts',
		check: 'scripts/check-hub-memory-integration.mjs',
		expect: ['③b'],
		from: '\t\t\treturn tasks.some((task) => occupiesSlot(task) && task.agent === agentId) || queuedIntegrationOnCard(tasks, agentId);',
		to: '\t\t\treturn tasks.some((task) => occupiesSlot(task) && task.agent === agentId);',
	},
];

/** 复制一份干净工作树（排除 .git / node_modules），node_modules 软链回来。 */
function makeCopy(tag) {
	const dir = mkdtempSync(join(tmpdir(), `memfix-mut-${tag}-`));
	const tar = spawnSync('tar', ['-C', repo, '--exclude=./.git', '--exclude=./node_modules', '-cf', '-', '.'], { maxBuffer: 1 << 28 });
	if (tar.status !== 0) throw new Error(`复制工作树失败：${tar.stderr?.toString()}`);
	const untar = spawnSync('tar', ['-C', dir, '-xf', '-'], { input: tar.stdout, maxBuffer: 1 << 28 });
	if (untar.status !== 0) throw new Error(`解包失败：${untar.stderr?.toString()}`);
	try {
		symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'), 'dir');
	} catch {
		/* 已有就算了 */
	}
	return dir;
}

/** 在副本里做文本替换；命中次数不为 1 就抛（锚点失效比「变异没生效」危险得多）。 */
function applyMutation(dir, mutation) {
	const path = join(dir, mutation.file);
	const source = readFileSync(path, 'utf8');
	const hits = source.split(mutation.from).length - 1;
	if (hits !== 1) throw new Error(`锚点在 ${mutation.file} 里命中 ${hits} 次（要正好 1 次）：${JSON.stringify(mutation.from.slice(0, 60))}`);
	writeFileSync(path, source.replace(mutation.from, mutation.to), 'utf8');
}

/** 跑一次回归脚本，回 { code, failedCases, out }。 */
function runCheck(dir, check) {
	const proc = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', check], {
		cwd: dir,
		encoding: 'utf8',
		env: { ...process.env, PI_TOOLS: '', PI_MODEL: '', PI_PROVIDER: '' },
	});
	const out = `${proc.stdout ?? ''}${proc.stderr ?? ''}`;
	const failed = [...out.matchAll(/^FAIL:\s*(\S+)/gm)].map((match) => match[1]);
	return { code: proc.status ?? -1, failed, out };
}

const wanted = process.argv[2];
const targets = wanted ? MUTATIONS.filter((item) => item.id === wanted) : MUTATIONS;
if (wanted && targets.length === 0) {
	console.error(`未知变异 id：${wanted}（可选：baseline, ${MUTATIONS.map((item) => item.id).join(', ')}）`);
	process.exit(2);
}

let bad = 0;
const checks = [...new Set(targets.map((item) => item.check))];

// 基线：不变异的副本必须全绿 —— 否则下面「变红」全都不可信。
for (const check of checks) {
	const dir = makeCopy('baseline');
	try {
		const { code, out } = runCheck(dir, check);
		const okBaseline = code === 0;
		if (!okBaseline) bad += 1;
		console.log(`${okBaseline ? 'ok  ' : 'FAIL'} baseline ${check}：不变异的副本 ${okBaseline ? '全绿' : `exit=${code}`}`);
		if (!okBaseline) console.log(out.split('\n').filter((line) => /FAIL|^ {5}/.test(line)).join('\n'));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

for (const mutation of targets) {
	const dir = makeCopy(mutation.id);
	try {
		applyMutation(dir, mutation);
		const { code, failed } = runCheck(dir, mutation.check);
		const red = code !== 0;
		if (!red) bad += 1;
		console.log(`${red ? 'ok  ' : 'FAIL'} ${mutation.id}：${mutation.what}`);
		console.log(`       → ${mutation.check} exit=${code}，红的用例：${failed.length ? failed.join('、') : '（没有！这条判据没被钉住）'}`);
		// 期望编号出现在红的用例名里（用例名以 ①②… 开头）。
		for (const expect of mutation.expect) {
			if (!failed.some((name) => name.startsWith(expect))) {
				console.log(`       ⚠ 期望 ${expect} 变红，但没红（覆盖缺口）`);
				bad += 1;
			}
		}
	} catch (error) {
		bad += 1;
		console.log(`FAIL ${mutation.id}：${error instanceof Error ? error.message : String(error)}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

console.log(bad ? `\n${bad} 处不对` : `\n${targets.length + checks.length} 项符合预期（基线全绿 + 每条变异各自变红）`);
process.exit(bad ? 1 : 0);