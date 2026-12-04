#!/usr/bin/env node
/**
 * 任务事实层迁移：给历史**任务**补上 `history`（P3 三层状态模型的第 1 层）。
 *
 *   node scripts/hub-plan-status-migrate.mjs                  # dry-run（默认）：只打印将发生什么
 *   node scripts/hub-plan-status-migrate.mjs --write           # 真落盘；写前备份到 /runtime/archive/
 *   node scripts/hub-plan-status-migrate.mjs --runtime /workspace/turn-pi/runtime
 *
 * 只做一件事：任务没有 `history`（或末条与顶层 `status` 不一致）→ 补一条
 * `{t: updatedAt ?? createdAt, s: status, by: 'migrated'}`。补完 `status === history.at(-1).s`
 * 立刻成立，不用等下次状态迁移。
 *
 * 计划那一半已经搬走了：旧计划的「状态落盘」由 `scripts/migrate-hub-plans.mjs` 翻译成
 * 判断日志（`plans/<id>/{plan.json,judgments.jsonl}`）。本脚本**不再碰计划文件**——它写出来的
 * 会是旧格式，新代码读不了。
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

	console.log(`\nchanged: ${JSON.stringify([...touched])}`);
	if (!args.write) {
		console.log(`dry-run：没有写盘。加 --write 才落盘（写前备份到 ${archiveDir}）。`);
		return;
	}
	console.log('迁移完成。');
}

await main();
