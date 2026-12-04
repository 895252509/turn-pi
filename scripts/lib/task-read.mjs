#!/usr/bin/env node
/**
 * 从盘上读任务（**只读事件日志 + fold**），给不经过 HTTP 的脚本用
 * （`scripts/hub-clean.mjs`、`scripts/check-hub-clean.mjs`、清理/报表类工具）。
 *
 * 为什么单独一个文件：这些脚本以前各自 `JSON.parse(tasks/<id>.json)` 拿 `status`，
 * 迁移到事件日志之后「状态」只能由 `server/hub/task-fold.ts` 现算——三处各写一遍
 * 解析必然漂。服务进程用 `server/hub/task-store.ts`；离线脚本用这里（同一份 fold）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../../', import.meta.url)));

/** 读一个 hub 目录下的全部任务（`.jsonl`），坏文件 / 旧 `.json` 跳过。 */
export async function readTasksFromHub(hubDir) {
	const dir = join(hubDir, 'tasks');
	if (!existsSync(dir)) return [];
	let names = [];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const { parseTaskEvents } = await import(join(root, 'server/hub/task-format.ts'));
	const { foldTask } = await import(join(root, 'server/hub/task-fold.ts'));
	const out = [];
	for (const name of names.sort()) {
		if (!name.endsWith('.jsonl')) continue;
		try {
			const parsed = parseTaskEvents(readFileSync(join(dir, name), 'utf8'));
			if (!parsed) continue;
			const view = foldTask(parsed.events, { lines: parsed.lines });
			if (view.id) out.push(view);
		} catch {
			continue;
		}
	}
	return out;
}
