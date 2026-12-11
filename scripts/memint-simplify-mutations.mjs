#!/usr/bin/env node
/**
 * 变异驱动（S3c 简化版的自检工具，可复跑）：把 `server/hub/memory-integration.ts` 里
 * **三条判据**逐条打掉，看 `scripts/check-hub-memory-integration.mjs` 是不是各自变红。
 *
 *   node scripts/memint-simplify-mutations.mjs           # 跑基线 + 全部变异
 *   node scripts/memint-simplify-mutations.mjs gate      # 只跑指定变异（按 id）
 *
 * 为什么要它：回归脚本全绿只说明「现在是对的」，不说明「它抓得住错」。一变异一干净副本
 * （`tar` 复制工作树、排除 .git / node_modules、软链 node_modules），跑完即弃 ——
 * 变异体绝不留在工作区里。
 *
 * 判据（工单 ⑧）：
 *   gate-removed      删掉攒批门槛判据（永远放行）        → ① ② 该红
 *   busy-removed      删掉父卡空闲判据（永远不忙）        → ③ 该红
 *   one-per-job-removed  「一次一张」改成「一跳起全部」   → ④ ⑦ 该红
 *   fifo-removed      删掉 FIFO 排序（退回字母序）        → ④ 该红
 * baseline            不做变异（证明驱动不是「怎么跑都红」）→ 该全绿
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(new URL('import.meta.url', import.meta.url))), '..');
const MODULE = 'server/hub/memory-integration.ts';
const CHECK = 'scripts/check-hub-memory-integration.mjs';

/** 每条变异：id → { 说明, 期望变红的用例编号, [from, to] 文本替换（必须命中且只命中一次） }。 */
const MUTATIONS = [
	{
		id: 'gate-removed',
		what: '删掉攒批门槛判据（integrationGate 永远放行）',
		expect: ['①', '②'],
		from: '\tif (candidates.length >= options.minPackages) {',
		to: '\tif (true /* 变异：门槛没了 */) {',
	},
	{
		id: 'busy-removed',
		what: '删掉父卡空闲判据（cardBusy 结果被忽略，永远不忙）',
		expect: ['③'],
		from: '\t\tif (cardBusy) {',
		to: '\t\tif (false && cardBusy /* 变异：父卡空闲判据没了 */) {',
	},
	{
		id: 'one-per-job-removed',
		what: '「一次 job 只起一张」改成「一跳起全部」（去掉起完就 return）',
		expect: ['④', '⑦'],
		from: "\t\tlog(`${card.agent}：起了记忆整合任务 ${spawned.taskId}（${decision.reason}）`);\n\t\treturn {\n\t\t\taction: 'spawned',",
		to: "\t\tlog(`${card.agent}：起了记忆整合任务 ${spawned.taskId}（${decision.reason}）`);\n\t\tif (true) continue; /* 变异：一跳起全部 */\n\t\treturn {\n\t\t\taction: 'spawned',",
	},
	{
		id: 'fifo-removed',
		what: '删掉 FIFO 排序（候选退回 listIncomingParents 的字母序）',
		expect: ['④'],
		from: '\tcards.sort((a, b) => a.oldest - b.oldest);',
		to: '\tvoid cards; /* 变异：FIFO 排序没了 */',
	},
];

/** 复制一份干净工作树（排除 .git / node_modules），node_modules 软链回来。 */
function makeCopy(tag) {
	const dir = mkdtempSync(join(tmpdir(), `memint-mut-${tag}-`));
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
	const path = join(dir, MODULE);
	const source = readSource(path);
	const hits = source.split(mutation.from).length - 1;
	if (hits !== 1) throw new Error(`锚点在 ${MODULE} 里命中 ${hits} 次（要正好 1 次）：${JSON.stringify(mutation.from.slice(0, 60))}`);
	writeFileSync(path, source.replace(mutation.from, mutation.to), 'utf8');
}

function readSource(path) {
	return readFileSync(path, 'utf8');
}

/** 跑一次回归脚本，回 { code, failedCases }。 */
function runCheck(dir) {
	const proc = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', CHECK], {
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

// 基线：不变异的副本必须全绿 —— 否则下面「变红」全都不可信。
{
	const dir = makeCopy('baseline');
	try {
		const { code, out } = runCheck(dir);
		const okBaseline = code === 0;
		if (!okBaseline) bad += 1;
		console.log(`${okBaseline ? 'ok  ' : 'FAIL'} baseline：不变异的副本 ${okBaseline ? '全绿' : `exit=${code}`}`);
		if (!okBaseline) console.log(out.split('\n').filter((line) => /FAIL|^ {5}/.test(line)).join('\n'));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

for (const mutation of targets) {
	const dir = makeCopy(mutation.id);
	try {
		applyMutation(dir, mutation);
		const { code, failed } = runCheck(dir);
		const red = code !== 0;
		if (!red) bad += 1;
		console.log(`${red ? 'ok  ' : 'FAIL'} ${mutation.id}：${mutation.what}`);
		console.log(`       → exit=${code}，红的用例：${failed.length ? failed.join('、') : '（没有！这条判据没被钉住）'}`);
		// 期望编号出现在红的用例名里（用例名以 ①②… 开头）。
		for (const expect of mutation.expect) {
			const hit = failed.some((name) => name.startsWith(expect));
			if (!hit) {
				console.log(`       ⚠ 期望 ${expect} 变红，但没红（覆盖缺口）`);
			}
		}
	} catch (error) {
		bad += 1;
		console.log(`FAIL ${mutation.id}：${error instanceof Error ? error.message : String(error)}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

console.log(bad ? `\n${bad} 处不对` : `\n${targets.length + 1} 项符合预期（基线全绿 + 每条变异各自变红）`);
process.exit(bad ? 1 : 0);