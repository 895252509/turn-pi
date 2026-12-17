#!/usr/bin/env node
/**
 * 任务夹具：把「任务对象」写成 P1 新模型的**事件日志**（`tasks/<id>.jsonl`，11 事件 / 7 状态）。
 *
 * 为什么需要它：任务只存事件，回归脚本里那些 `{ id, status, history, usage … }` 的夹具
 * 不能直接落盘，必须翻译成事件行。P1 起翻译目标就是**新 fold 认识的序列**
 * （`server/hub/task-fold.ts` 的 ALLOWED 表），与迁移脚本
 * `scripts/migrate-hub-minimal-tasks.mjs` 的产物同构。
 *
 * 夹具可以只给 `{ id, status }`：缺 history 时按 status 补一条**最短能走通**的历史。
 * status 兼容两种写法：
 *  - P1 公开状态：`queued/running/waiting/reported/done/failed/cancelled`
 *    （`waiting` 的语义用 `task.waitingFor` 给，缺省 `waitingFor{by:'main',action:'send'}`）；
 *  - 旧情形 token（夹具兼容层，落盘一律翻成新事件）：
 *    `paused` → waiting(send)；`blocked` → waiting(decide)；`exhausted` → waiting(decide, legacy-exhausted)；
 *    `closing` → reported + closing（内部标记）；`interrupted` → session_lost（waiting + interrupted）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../../', import.meta.url)));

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
	return out;
}

/** 旧情形 token → 新事件序列（不含 created；`started` 该补的补）。 */
function eventsForStatus(status, fixture) {
	const waitingFor = fixture.waitingFor ?? { by: 'main', action: 'send', reason: '夹具暂停' };
	switch (status) {
		case 'queued':
			return [];
		case 'running':
			return [{ kind: 'started' }];
		// —— 旧情形兼容层：落盘一律是新事件 ——
		case 'paused':
			return [{ kind: 'started' }, { kind: 'waiting', waitingFor: { by: 'main', action: 'send', reason: fixture.pauseReason ?? '夹具暂停' } }];
		case 'blocked':
			return [{ kind: 'started' }, { kind: 'waiting', waitingFor: { by: fixture.blockedBy ?? 'user', action: 'decide', reason: fixture.blockReason ?? '夹具阻塞' } }];
		case 'exhausted':
			return [{ kind: 'started' }, { kind: 'waiting', waitingFor: { by: 'main', action: 'decide', reason: 'legacy-exhausted' } }];
		case 'closing':
			return [{ kind: 'started' }, REPORTED, { kind: 'closing', stage: 'merge' }];
		case 'interrupted':
			return [{ kind: 'started' }, { kind: 'session_lost', ref: 'process-restart' }];
		// —— P1 公开状态 ——
		case 'waiting':
			return [{ kind: 'started' }, { kind: 'waiting', waitingFor }];
		case 'reported':
			return [{ kind: 'started' }, REPORTED];
		case 'done':
			return [{ kind: 'started' }, REPORTED, { kind: 'closing', stage: 'merge' }, { kind: 'closed', outcome: 'done' }];
		case 'failed':
			return [{ kind: 'started' }, { kind: 'closed', outcome: 'failed' }];
		case 'cancelled':
			return [{ kind: 'started' }, { kind: 'closed', outcome: 'cancelled' }];
		default:
			throw new Error(`夹具状态不认识：${status}`);
	}
}

const REPORTED = {
	kind: 'reported',
	by: 'worker',
	outcome: 'done',
	did: '夹具交卷',
	how: '夹具',
	pitfalls: [],
	tools: [],
	evidence: [],
};

/** 旧 history 条目（`{ t, s, by, ref }`）→ 新事件（一条 history 一行事件，不造历史）。 */
function eventsForHistory(history, fixture) {
	const out = [];
	for (const step of history) {
		switch (step.s) {
			case 'running':
				out.push({ kind: 'started', at: step.t, by: step.by ?? 'system' });
				break;
			case 'paused':
				out.push({ kind: 'waiting', at: step.t, by: 'migrated', waitingFor: { by: 'main', action: 'send', reason: step.reason ?? '夹具暂停' } });
				break;
			case 'thawed':
				out.push({ kind: 'resumed', at: step.t, by: step.by ?? 'main', ref: 'thawed' });
				break;
			case 'waiting':
				out.push({ kind: 'waiting', at: step.t, by: step.by ?? 'system', waitingFor: fixture.waitingFor ?? { by: 'main', action: 'answer', ref: step.ref ?? 'r-fixture' } });
				break;
			case 'blocked':
				out.push({ kind: 'waiting', at: step.t, by: 'migrated', waitingFor: { by: step.by === 'user' ? 'user' : 'user', action: 'decide', reason: step.reason ?? step.ref ?? '夹具阻塞' } });
				break;
			case 'unblocked':
				out.push({ kind: 'resumed', at: step.t, by: step.by ?? 'system', ref: 'unblocked' });
				break;
			case 'exhausted':
				out.push({ kind: 'waiting', at: step.t, by: 'migrated', waitingFor: { by: 'main', action: 'decide', reason: 'legacy-exhausted' } });
				break;
			case 'reported':
				out.push({ ...REPORTED, at: step.t, by: step.by ?? 'worker' });
				break;
			case 'closing':
				out.push({ kind: 'closing', at: step.t, by: step.by ?? 'system', stage: 'merge' });
				break;
			case 'interrupted':
				out.push({ kind: 'session_lost', at: step.t, by: step.by ?? 'system', ref: step.ref ?? 'process-restart' });
				break;
			case 'done':
			case 'failed':
			case 'cancelled':
				// done 必须有收尾标记（新 fold 拒绝无验收的 done）：history 里没写过 closing 就补一条合成的。
				if (step.s === 'done' && !out.some((event) => event.kind === 'closing')) {
					out.push({ kind: 'closing', at: Math.max(0, (step.t ?? 0) - 1), by: 'migrated', stage: 'merge', ref: 'fixture-done' });
				}
				out.push({ kind: 'closed', at: step.t, by: step.by ?? 'system', outcome: step.s });
				break;
			default:
				throw new Error(`夹具 history 情形不认识：${step.s}`);
		}
	}
	return out;
}

/** 夹具 → 事件数组（P1 新事件格式；旧 status / history token 在翻译层收敛）。 */
export async function taskFixtureEvents(task) {
	const fixture = normalizeFixture(task);
	const at = { t: fixture.createdAt };
	const events = [
		{
			kind: 'created',
			// 版本标记：夹具写的就是新模型的日志，跟 task-store 的 createTask 同构
			//（迁移脚本只跳过带 v:2 的文件，见 migrate-hub-minimal-tasks.mjs）。
			v: 2,
			at: fixture.createdAt,
			by: 'system',
			id: fixture.id,
			goal: fixture.goal,
			...(fixture.title ? { title: fixture.title } : {}),
			agent: fixture.agent,
			parentSessionId: fixture.parent.sessionId,
			parent: fixture.parent,
			...(fixture.depth != null ? { depth: fixture.depth } : {}),
			...(fixture.delivery ? { delivery: fixture.delivery } : {}),
			...(fixture.stage ? { stage: fixture.stage } : {}),
			...(fixture.planId ? { planId: fixture.planId } : {}),
			...(fixture.stepId ? { stepId: fixture.stepId } : {}),
			...(fixture.workspaceId ? { workspaceId: fixture.workspaceId } : {}),
			...(fixture.worktreeId ? { worktreeId: fixture.worktreeId } : {}),
			...(fixture.isolation ? { isolation: fixture.isolation } : {}),
			...(fixture.sessionId ? { sessionId: fixture.sessionId } : {}),
		},
	];
	const steps = Array.isArray(fixture.history) && fixture.history.length ? eventsForHistory(fixture.history, fixture) : eventsForStatus(fixture.status, fixture);
	// 盘上给了 endedAt 的话，末条事件用它：「落地时间用盘上的 endedAt」是要锁住的性质。
	if (Number.isFinite(fixture.endedAt) && steps.length) {
		steps[steps.length - 1] = { ...steps[steps.length - 1], at: fixture.endedAt };
	}
	let last = fixture.createdAt;
	for (const step of steps) {
		last = Math.max(last + 1, Number(step.at) || last + 1);
		events.push({ by: 'system', ...step, at: last });
	}
	if (fixture.usage && typeof fixture.usage === 'object') {
		last += 1;
		events.push({ kind: 'usage', at: last, by: 'system', tokens: fixture.usage.tokens ?? null, calls: fixture.usage.calls ?? 0 });
	}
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