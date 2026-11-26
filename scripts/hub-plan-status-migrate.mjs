#!/usr/bin/env node
/**
 * P3 迁移：给历史数据补上三层状态模型（事实 / 进度 / 判断）。
 *
 *   node scripts/hub-plan-status-migrate.mjs                  # dry-run（默认）：只打印将发生什么
 *   node scripts/hub-plan-status-migrate.mjs --write           # 真落盘；写前备份到 /runtime/archive/
 *   node scripts/hub-plan-status-migrate.mjs --runtime /workspace/turn-pi/runtime
 *
 * 做两件事（都只写「缺的东西」，不覆盖人已经给过的判断）：
 *
 *  1. 任务没有 `history` → 补一条 `{t: updatedAt ?? createdAt, s: status, by: 'migrated'}`。
 *     补完 `status === history.at(-1).s` 立刻成立，不用等下次状态迁移。
 *  2. 计划步骤：
 *     - 记录 `status === 'done'` **且** 有证据 → 判断层 `accepted`（by `migrated`，
 *       `basedOnT` 取该步任务 history 的最新 t，没任务记 0），reason 写明是迁移；
 *     - 其它一律留 `pending`：没证据的 done 不该由脚本替主脑站台，由主脑逐个补判断。
 *     旧的 `acceptance: string[]`（判据列表）搬到 `criteria`——新字段 `acceptance` 是判断对象。
 *
 * 纪律：
 *  - 默认 dry-run；`--write` 才写，写前逐文件备份；
 *  - 幂等：同一份数据再跑一次，`changed: []`；
 *  - 只动上面这些字段，别的字节原样保留（写盘会 bump `rev`：迁移也是一次写入）。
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
			console.log('用法：node scripts/hub-plan-status-migrate.mjs [--write] [--runtime <PI_RUNTIME_DIR>]');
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

/** 这一步绑了哪些任务（读旧数据：只有单个 taskId 也认）。 */
function taskIdsOf(step) {
	if (Array.isArray(step?.taskIds)) return step.taskIds.filter((id) => typeof id === 'string');
	return typeof step?.taskId === 'string' ? [step.taskId] : [];
}

/** 任务事实层的最新 t：迁移后要补的那条也算（跟 `normalizeTask` 的口径一致）。 */
function factT(task) {
	const history = Array.isArray(task?.history) ? task.history : [];
	const last = history[history.length - 1];
	if (last && Number(last.t)) return Number(last.t);
	return Number(task?.updatedAt) || Number(task?.endedAt) || Number(task?.startedAt) || Number(task?.createdAt) || 0;
}

async function main() {
	const mode = args.write ? 'write' : 'dry-run';
	console.log(`三层状态迁移 · ${mode} · runtime=${runtimeDir}`);

	const taskFiles = await readJsonFiles(tasksDir);
	const taskById = new Map();
	for (const entry of taskFiles) {
		if (typeof entry.raw?.id === 'string') taskById.set(entry.raw.id, entry.raw);
	}

	const changes = [];
	const touched = new Set();
	const note = (id, line) => {
		touched.add(id);
		changes.push(line);
		console.log(line);
	};

	// 1) 任务事实层：没有 history 的补一条（by: migrated）。
	for (const entry of taskFiles) {
		const task = entry.raw;
		if (!task || typeof task !== 'object' || typeof task.id !== 'string') continue;
		if (Array.isArray(task.history) && task.history.length) {
			// 已有 history：只在末条跟顶层 status 打架时补（跟 normalizeTask 一样，_STATUS 以末条为准）。
			const last = task.history[task.history.length - 1];
			if (last && last.s === task.status) continue;
		}
		const existing = Array.isArray(task.history) ? task.history : [];
		const t = Math.max(factT(task), Number(existing[existing.length - 1]?.t) || 0);
		const label = existing.length ? '末条与 status 不符，补一条' : '原记录无 history';
		note(task.id, `[task] ${task.id}  history ← {t:${t}, s:${task.status}, by:migrated}（${label}）`);
		if (args.write) {
			// 有 history 就追加（不覆盖事实），没有就补首条。
			task.history = [...existing, { t, s: task.status, by: 'migrated' }];
			const backupPath = await backup(entry.path);
			await writeFile(entry.path, `${JSON.stringify(task, null, 2)}\n`, 'utf8');
			console.log(`  已写 ${entry.path}（备份 ${backupPath}）`);
		}
	}

	// 2) 计划判断层：done + 有证据 → accepted；其余留 pending。
	const planFiles = await readJsonFiles(plansDir);
	for (const entry of planFiles) {
		const plan = entry.raw;
		if (!plan || typeof plan !== 'object' || !Array.isArray(plan.steps)) continue;
		let dirty = false;
		for (const step of plan.steps) {
			if (!step || typeof step !== 'object') continue;
			// 旧字段名：`acceptance` 曾经是判据列表。新字段 `acceptance` 是判断对象。
			const legacyCriteria = Array.isArray(step.acceptance) ? step.acceptance : null;
			const judgment = step.acceptance && typeof step.acceptance === 'object' && !Array.isArray(step.acceptance)
				? step.acceptance
				: null;
			// 已经迁移过（有判断对象）且判据也已经搬好 → 跳过（幂等）。
			if (judgment && step.criteria !== undefined) continue;
			if (judgment && judgment.state !== 'pending') continue;

			const evidence = Array.isArray(step.evidence) ? step.evidence.filter((item) => typeof item === 'string' && item) : [];
			const ids = taskIdsOf(step);
			const basedOnT = ids.reduce((latest, id) => Math.max(latest, factT(taskById.get(id))), 0);
			const accept = step.status === 'done' && evidence.length > 0;
			const acceptance = accept
				? {
						state: 'accepted',
						by: 'migrated',
						at: Number(plan.updatedAt) || Number(plan.createdAt) || 0,
						basedOnT,
						reason: '迁移：关闭时记录为 done 且有证据',
						evidence: [...evidence],
					}
				: {
						state: 'pending',
						by: 'migrated',
						at: Number(plan.updatedAt) || Number(plan.createdAt) || 0,
						basedOnT,
						evidence: [],
					};
			const label = `[plan] ${plan.id}/${step.id}`;
			note(
				plan.id,
				`${label}  判断 ← ${acceptance.state}` +
					`（记录 ${step.status ?? 'pending'} · 证据 ${evidence.length} 条 · basedOnT ${basedOnT}）`,
			);
			if (args.write) {
				if (legacyCriteria) {
					step.criteria = legacyCriteria;
				} else if (!Array.isArray(step.criteria)) {
					step.criteria = [];
				}
				step.acceptance = acceptance;
				dirty = true;
			}
		}
		if (args.write && dirty) {
			// 迁移也是一次写入：rev 自增，乐观锁才不会被老版本号骗过去。
			if (Number.isFinite(Number(plan.rev))) plan.rev = Math.trunc(Number(plan.rev)) + 1;
			const backupPath = await backup(entry.path);
			await writeFile(entry.path, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
			console.log(`  已写 ${entry.path}（备份 ${backupPath}）`);
		}
	}

	console.log(`\nchanged: ${JSON.stringify([...touched])}`);
	if (!args.write) {
		console.log(`dry-run：没有写盘。加 --write 才落盘（写前备份到 ${archiveDir}）。`);
		return;
	}
	console.log('迁移完成。');
}

await main();
