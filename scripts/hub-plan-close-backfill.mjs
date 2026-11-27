#!/usr/bin/env node
/**
 * 历史计划补录终态（P1.5）：给 5 个「其实早就做完了、但记录还活着」的计划写 `close`。
 *
 *   node scripts/hub-plan-close-backfill.mjs                     # dry-run（默认）：只打印将发生什么
 *   node scripts/hub-plan-close-backfill.mjs --write             # 真落盘；写前 cp 备份到 /runtime/archive/
 *   node scripts/hub-plan-close-backfill.mjs --runtime /workspace/turn-pi/runtime
 *
 * 为什么补录：P1.5 之前计划没有终态。这 5 个计划是「PR 已合并、merge/develop 班次被
 * `node --watch` 重启打断，随后由主脑凭 refs 收口」的那一批：步骤记录值都是 done，
 * 但计划停在「活着」，于是派生 blocked、树里永远显示未完成。
 *
 * 纪律：
 *  - 默认 dry-run；`--write` 才写，写前备份；
 *  - 只写 `close`（+ rev 自增），别的字节原样保留；
 *  - `outcome` 是主脑已经做过的判断（done），`derivedAtClose` 记**当下派生值**这个事实；
 *  - 证据只从计划自己的步骤证据里取（PR URL / merge commit），**取不到就不写，不编 hash**。
 */

import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseArgs(argv) {
	const args = { write: false, runtime: null };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--write') args.write = true;
		else if (arg === '--runtime') args.runtime = argv[++i] ?? null;
		else if (arg.startsWith('--runtime=')) args.runtime = arg.slice('--runtime='.length) || null;
		else if (arg === '--help' || arg === '-h') {
			console.log('用法：node scripts/hub-plan-close-backfill.mjs [--write] [--runtime <PI_RUNTIME_DIR>]');
			process.exit(0);
		} else {
			console.error(`未知参数：${arg}`);
			process.exit(2);
		}
	}
	return args;
}

const args = parseArgs(process.argv.slice(2));
const runtimeDir = resolve(args.runtime ?? process.env.PI_RUNTIME_DIR ?? join(root, 'runtime'));
const hubDir = process.env.PI_HUB_DIR ? resolve(process.env.PI_HUB_DIR) : join(runtimeDir, 'hub');
const plansDir = join(hubDir, 'plans');
const tasksDir = join(hubDir, 'tasks');
const archiveDir = resolve(process.env.PI_ARCHIVE_DIR ?? '/runtime/archive');

/** 补录名单（主脑逐个核对过的 PR 号）；顺序只影响输出。 */
const TARGETS = [
	{ id: 'p-mwuk50c8-e358', pr: 105 },
	{ id: 'p-mwuni7n3-9260', pr: 106 },
	{ id: 'p-mwvfu33r-f096', pr: 107 },
	{ id: 'p-mwvhd05l-a8fe', pr: 109 },
	{ id: 'p-mwvid5qp-8c8d', pr: 110 },
];

/** 派生算法只有一个来源：直接用 server 的纯函数（不重写一份，免得两边漂移）。 */
const { derivePlanStatus, effectiveStepStatus, taskSideIndex } = await import(join(root, 'server/hub/plan-derive.ts'));

function stamp() {
	return new Date().toISOString().replace(/[:.]/g, '-');
}

async function backup(path) {
	await mkdir(archiveDir, { recursive: true });
	const target = join(archiveDir, `${basename(path)}.${stamp()}.bak`);
	await copyFile(path, target);
	return target;
}

async function readJsonFiles(dir) {
	const out = [];
	let names = [];
	try {
		names = await readdir(dir);
	} catch (error) {
		if (error?.code !== 'ENOENT') throw error;
		return out;
	}
	for (const name of names.sort()) {
		if (!name.endsWith('.json')) continue;
		const path = join(dir, name);
		try {
			out.push({ name, path, raw: JSON.parse(await readFile(path, 'utf8')) });
		} catch (error) {
			console.error(`跳过损坏文件 ${path}：${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return out;
}

/** 任务 id → 状态；派生值要它（找不到的 id 由 plan-derive 记成 missing）。 */
function statusesOf(tasks) {
	const map = new Map();
	for (const task of tasks) {
		if (typeof task?.id === 'string' && typeof task?.status === 'string') map.set(task.id, task.status);
	}
	return map;
}

function taskIdsOf(step) {
	if (Array.isArray(step?.taskIds)) return step.taskIds;
	return step?.taskId ? [step.taskId] : [];
}

/**
 * 当下派生值。跟 `plan-store.closePlan()` 用同一套函数：
 * 每步生效值（override 命中用 override，否则派生），再 `derivePlanStatus`。
 *
 * 任务集合也走读侧统一口径：`step.taskIds` 非空以它为准，空则回落任务侧扫描
 * （`task.planId` + `task.stepId`）——否则 spawn 只写任务侧归属的计划会算成 pending。
 */
function derivedOf(plan, statuses, tasks) {
	const index = taskSideIndex(plan, tasks);
	const steps = (Array.isArray(plan.steps) ? plan.steps : []).map((step) =>
		effectiveStepStatus({ ...step, taskIds: taskIdsOf(step) }, statuses, index).status,
	);
	return derivePlanStatus(steps);
}

/** 从计划自己的步骤证据里捞 PR URL / merge commit（捞不到就返回 null，绝不编）。 */
function evidenceOf(plan, pr) {
	const lines = [];
	for (const step of Array.isArray(plan.steps) ? plan.steps : []) {
		for (const item of Array.isArray(step?.evidence) ? step.evidence : []) {
			if (typeof item === 'string') lines.push(item);
		}
	}
	const url = lines.map((line) => line.match(/https?:\/\/\S+\/pulls\/\d+/)?.[0]).find(Boolean);
	const hash = lines
		.map((line) => line.match(/merge commit\s+([0-9a-f]{40})\b/i)?.[1] ?? line.match(/merge commit\s+([0-9a-f]{7,39})\b/i)?.[1])
		.find(Boolean);
	const evidence = [`PR #${pr}${url ? ` ${url}` : ''}`];
	// 只有真的从证据里读到才写 hash：脚本不能替 git 回忆它没读到的 commit。
	if (hash) evidence.push(`merge commit ${hash}`);
	return evidence;
}

function reasonOf(pr) {
	return `补录：PR #${pr} 已合并；merge/develop 班次被 node --watch 重启打断后由主脑凭 refs 收口`;
}

async function main() {
	const mode = args.write ? 'write' : 'dry-run';
	console.log(`计划补录终态 · ${mode} · runtime=${runtimeDir}`);

	const planFiles = await readJsonFiles(plansDir);
	const byId = new Map();
	for (const entry of planFiles) {
		const id = typeof entry.raw?.id === 'string' ? entry.raw.id : entry.name.slice(0, -'.json'.length);
		byId.set(id, { ...entry, id });
	}
	const tasks = (await readJsonFiles(tasksDir)).map((entry) => entry.raw);
	const statuses = statusesOf(tasks);

	const changes = [];
	for (const target of TARGETS) {
		const entry = byId.get(target.id);
		if (!entry) {
			console.log(`[skip] ${target.id}：计划文件不存在（PR #${target.pr}）`);
			continue;
		}
		if (entry.raw.close) {
			console.log(`[skip] ${target.id}：已经有 close（${entry.raw.close.outcome}）`);
			continue;
		}
		const derivedAtClose = derivedOf(entry.raw, statuses, tasks);
		const close = {
			outcome: 'done',
			reason: reasonOf(target.pr),
			evidence: evidenceOf(entry.raw, target.pr),
			derivedAtClose,
			by: 'main',
			at: Date.now(),
		};
		changes.push({ entry, target, close });
		console.log(
			`[plan] ${target.id}  PR #${target.pr}  close: done（关闭时派生 ${derivedAtClose}，记录 ${entry.raw.status ?? '?'}）`,
		);
		console.log(`       证据：${close.evidence.join('；')}`);
	}

	console.log(`\n合计：名单 ${TARGETS.length} 个，需补录 ${changes.length} 个。`);
	if (!args.write) {
		console.log(`dry-run：没有写盘。加 --write 才落盘（写前备份到 ${archiveDir}）。`);
		return;
	}

	for (const change of changes) {
		const backupPath = await backup(change.entry.path);
		change.entry.raw.close = change.close;
		// rev 是乐观锁版本号：脚本也算一次写入，自增（没这个字段就留给服务端归一）。
		if (Number.isFinite(Number(change.entry.raw.rev))) change.entry.raw.rev = Math.trunc(Number(change.entry.raw.rev)) + 1;
		await writeFile(change.entry.path, `${JSON.stringify(change.entry.raw, null, 2)}\n`, 'utf8');
		console.log(`已写 ${change.entry.path}（备份 ${backupPath}）`);
	}
	console.log('补录完成。');
}

await main();
