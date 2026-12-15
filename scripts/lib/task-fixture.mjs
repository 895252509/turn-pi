#!/usr/bin/env node
/**
 * 任务夹具：把「旧形状的任务对象」写成新的**事件日志**（`tasks/<id>.jsonl`）。
 *
 * 为什么需要它：2026-12 起任务只存事件（`docs/known-issues.md（原 docs/hub-task-storage.md）`），回归脚本里那些
 * `{ id, status, history, usage … }` 的夹具不能直接 `writeFileSync(.json)` 了。
 * 翻译复用正式迁移的同一份代码（`scripts/lib/task-migrate-core.mjs`），夹具与真实迁移不会漂。
 *
 * 夹具可以只给 `{ id, status }`：缺 history 时按 status 补一条**最短能走通**的历史
 * （`paused` 补 running→paused，`reported` 补 running→reported…）。这不是在造历史——
 * 夹具本来就是「摆一个状态出来」，补出来的那条在盘上同样只是事件行。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { translateTask } from './task-migrate-core.mjs';

const root = resolve(fileURLToPath(new URL('../../', import.meta.url)));

/** 每个状态「最短能走通」的历史（不含 queued：created 已经表达了它）。 */
const MIN_HISTORY = {
	queued: [],
	running: ['running'],
	paused: ['running', 'paused'],
	waiting: ['running', 'waiting'],
	blocked: ['running', 'blocked'],
	exhausted: ['running', 'exhausted'],
	reported: ['running', 'reported'],
	closing: ['running', 'reported', 'closing'],
	interrupted: ['running', 'interrupted'],
	// `reported → done` / `running → closing` 都不是合法边：落地只能从 running 或**收尾流水线**来，
	// 而收尾流水线的入口是 reported（或 exhausted）。
	done: ['running', 'reported', 'closing', 'done'],
	failed: ['running', 'failed'],
	cancelled: ['running', 'cancelled'],
};

/** 夹具补齐：缺什么补什么，给了的一律不动（不覆盖调用方写的历史）。 */
export function normalizeFixture(task, now = Date.now()) {
	const out = { ...task };
	out.id = out.id ?? 't-fixture0001';
	out.goal = out.goal ?? `夹具任务 ${out.id}`;
	out.agent = out.agent ?? 'agent-dev';
	out.parent = out.parent && out.parent.sessionId ? out.parent : { sessionId: out.parent?.sessionId ?? 's-parent', taskId: null, agent: null, domain: null };
	out.status = out.status ?? 'queued';
	out.createdAt = Number(out.createdAt) || now;
	out.updatedAt = Number(out.updatedAt) || out.createdAt;
	if (!Array.isArray(out.history) || !out.history.length) {
		const steps = MIN_HISTORY[out.status] ?? [];
		let at = out.createdAt;
		out.history = steps.map((s) => {
			at += 1;
			const entry = { t: at, s, by: 'system' };
			if (s === 'interrupted') entry.ref = 'process-restart';
			return entry;
		});
	}
	return out;
}

/** 夹具 → 事件数组（与 `migrate-hub-tasks.mjs` 同一份翻译）。 */
export async function taskFixtureEvents(task) {
	const { events } = await translateTask(normalizeFixture(task), { root });
	return events;
}

/** 写一个任务夹具（自动建目录）。 */
export async function writeTaskFixture(tasksDir, task) {
	const events = await taskFixtureEvents(task);
	mkdirSync(tasksDir, { recursive: true });
	writeFileSync(join(tasksDir, `${task.id}.jsonl`), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
	return events;
}

/** 批量写（夹具数组）。 */
export async function writeTaskFixtures(tasksDir, tasks) {
	for (const task of tasks) await writeTaskFixture(tasksDir, task);
}

/** 读回一个任务的事件行（断言「盘上是什么」用；不要用它判业务）。 */
export function readTaskEvents(tasksDir, id) {
	const text = readFileSync(join(tasksDir, `${id}.jsonl`), 'utf8');
	return text
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

export { root as fixtureRoot };
