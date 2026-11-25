#!/usr/bin/env node
/**
 * 计划树回填（P1）：给老数据补 `rootPlanId`，给 worktree 补计划归属。
 *
 *   node scripts/hub-plan-backfill.mjs                 # dry-run（默认）：只打印将发生的变更
 *   node scripts/hub-plan-backfill.mjs --write         # 真落盘：先 cp 备份到 /runtime/archive/
 *   node scripts/hub-plan-backfill.mjs --runtime /workspace/turn-pi/runtime
 *
 * 为什么要这个脚本：`rootPlanId` 是创建时存下的快照（查询不递归），P1 之前的老计划没有；
 * worktree 的计划归属（planId / stepId / taskId）也是 P1 才加的字段。不补的话，
 * `/api/hub/tree` 会把所有老计划都当成根、把老 worktree 当成「没归属」。
 *
 * 只改这几个字段，别的字节原样保留；不 import server 模块（避免模块级 env 快照影响路径）。
 * 反查规则：worktree.sessionId → 任务的 sessionId，任务带 planId / stepId。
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
			console.log('用法：node scripts/hub-plan-backfill.mjs [--write] [--runtime <PI_RUNTIME_DIR>]');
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
const worktreesFile = join(runtimeDir, 'worktrees.json');
const archiveDir = resolve(process.env.PI_ARCHIVE_DIR ?? '/runtime/archive');

const PLAN_ID = /^p-[a-z0-9-]{4,40}$/;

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

/** 顺着 parentPlanId 找到树根；父计划缺失时按「自己就是根」处理（并记一条警告）。 */
function rootOf(id, byId, trail = new Set()) {
	if (trail.has(id)) return { root: id, warning: `计划 ${id} 的 parentPlanId 成环` };
	trail.add(id);
	const plan = byId.get(id);
	const parentId = plan?.raw?.parentPlanId;
	if (!parentId) return { root: id };
	if (!byId.has(parentId)) {
		return { root: id, warning: `计划 ${id} 的父计划 ${parentId} 不存在，按根处理` };
	}
	return rootOf(parentId, byId, trail);
}

function stamp() {
	return new Date().toISOString().replace(/[:.]/g, '-');
}

async function backup(path) {
	await mkdir(archiveDir, { recursive: true });
	const target = join(archiveDir, `${basename(path)}.${stamp()}.bak`);
	await copyFile(path, target);
	return target;
}

async function main() {
	const mode = args.write ? 'write' : 'dry-run';
	console.log(`计划树回填 · ${mode} · runtime=${runtimeDir}`);

	// ---- 计划：补 rootPlanId ----
	const planFiles = await readJsonFiles(plansDir);
	const byId = new Map();
	for (const entry of planFiles) {
		const id = typeof entry.raw?.id === 'string' ? entry.raw.id : entry.name.slice(0, -'.json'.length);
		if (!PLAN_ID.test(id)) {
			console.log(`[plan] 跳过 ${entry.name}：id 不认识`);
			continue;
		}
		byId.set(id, { ...entry, id });
	}
	const planChanges = [];
	for (const entry of byId.values()) {
		const { root, warning } = rootOf(entry.id, byId);
		if (warning) console.log(`[plan] 警告：${warning}`);
		const current = typeof entry.raw.rootPlanId === 'string' ? entry.raw.rootPlanId : null;
		if (current === root) continue;
		planChanges.push({ entry, root, current });
		console.log(
			`[plan] ${entry.id}  rootPlanId: ${current ?? '(缺失)'} -> ${root}` +
				(entry.raw.parentPlanId ? `（父 ${entry.raw.parentPlanId}）` : '（顶层）'),
		);
	}

	// ---- 任务：sessionId → 最近一个任务的计划归属 ----
	const tasks = (await readJsonFiles(tasksDir)).map((entry) => entry.raw).filter(Boolean);
	const bySession = new Map();
	for (const task of tasks.sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0))) {
		if (typeof task.sessionId !== 'string' || !task.sessionId) continue;
		if (typeof task.id !== 'string' || !task.id) continue;
		bySession.set(task.sessionId, task);
	}

	// ---- worktree：按 sessionId 反查计划归属 ----
	let worktreeRaw = null;
	try {
		worktreeRaw = JSON.parse(await readFile(worktreesFile, 'utf8'));
	} catch (error) {
		if (error?.code !== 'ENOENT') console.error(`读取 ${worktreesFile} 失败：${error.message}`);
	}
	const worktreeChanges = [];
	const misses = [];
	for (const worktree of Array.isArray(worktreeRaw?.worktrees) ? worktreeRaw.worktrees : []) {
		const task = worktree?.sessionId ? bySession.get(worktree.sessionId) : undefined;
		if (!task) {
			// 已删除的老树没有任务可对：不刷屏，只统计。
			if (worktree?.state !== 'removed') misses.push(`${worktree?.id ?? '?'}（session=${worktree?.sessionId ?? '无'}）`);
			continue;
		}
		const next = {
			planId: typeof task.planId === 'string' && task.planId ? task.planId : null,
			stepId: typeof task.stepId === 'string' && task.stepId ? task.stepId : null,
			taskId: task.id,
		};
		const changed =
			(worktree.planId ?? null) !== next.planId ||
			(worktree.stepId ?? null) !== next.stepId ||
			(worktree.taskId ?? null) !== next.taskId;
		if (!changed) continue;
		worktreeChanges.push({ worktree, next });
		console.log(
			`[worktree] ${worktree.id}  session=${worktree.sessionId}  ` +
				`planId: ${worktree.planId ?? '(空)'} -> ${next.planId ?? '(空)'}  ` +
				`stepId: ${worktree.stepId ?? '(空)'} -> ${next.stepId ?? '(空)'}  ` +
				`taskId: ${worktree.taskId ?? '(空)'} -> ${next.taskId}`,
		);
	}

	console.log(
		`\n合计：计划 ${byId.size} 个（需回填 ${planChanges.length}）；` +
			`worktree 命中 ${worktreeChanges.length} / 未命中 ${misses.length}`,
	);
	if (misses.length) console.log(`未命中（留空）：${misses.join(', ')}`);

	if (!args.write) {
		console.log('dry-run：没有写盘。加 --write 才落盘（落盘前会备份到 ' + archiveDir + '）。');
		return;
	}

	// ---- 落盘 ----
	for (const change of planChanges) {
		const backupPath = await backup(change.entry.path);
		change.entry.raw.rootPlanId = change.root;
		await writeFile(change.entry.path, `${JSON.stringify(change.entry.raw, null, 2)}\n`, 'utf8');
		console.log(`已写 ${change.entry.path}（备份 ${backupPath}）`);
	}
	if (worktreeChanges.length) {
		const backupPath = await backup(worktreesFile);
		for (const change of worktreeChanges) {
			Object.assign(change.worktree, change.next);
		}
		await writeFile(worktreesFile, `${JSON.stringify(worktreeRaw, null, 2)}\n`, 'utf8');
		console.log(`已写 ${worktreesFile}（备份 ${backupPath}）`);
	}
	console.log('回填完成。');
}

await main();
