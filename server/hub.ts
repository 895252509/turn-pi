/**
 * AgentHub 第一步：任务本体（落盘 / 状态机 / 启动对账 / 上限）。
 *
 * 为什么先有它：会话今天由浏览器建、浏览器看、浏览器关，班次没有主人。
 * 「谁派的、为哪件事、跑完没有」必须先有一个可重启后重建的落盘记录，
 * 后面的派活工具、记忆写回、Hub 面板才有东西可挂。
 *
 * 两条纪律：
 *  - **磁盘是真相**：`<runtime>/hub/tasks/<id>.json`；内存里的 Map 只是索引，
 *    启动时扫目录重建，进程没了也不丢任务。
 *  - **单写者**：只有这个模块写任务文件；写用 `.tmp` + rename，串行队列，
 *    避免并发写把 JSON 截成半截。
 *
 * 这里不 import `chat.ts` / SDK：`scripts/check-hub.mjs` 要在没有模型和凭据的
 * CI 里跑，也不该为了读一个任务文件把整个运行时拉起来。
 */

import { randomBytes } from 'node:crypto';
import {
	answerRequest,
	askBatch,
	batchRequests,
	expireDue,
	forwardRequest,
	listRequests,
	renderDecisionResume,
	type DecisionRequest,
	type DecisionStatus,
} from './hub/decisions.ts';
import { appendFile, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export { AGENTS_DIR, HUB_DIR, INBOX_DIR, TASKS_DIR } from './paths.ts';
import { AGENTS_DIR, HUB_DIR, INBOX_DIR, TASKS_DIR } from './paths.ts';
import { clip, hubError, isTaskId, newTaskId, positiveInt, SAFE_SESSION_ID } from './hub/util.ts';
import { commitTask } from './hub/lifecycle.ts';
export { commitTask } from './hub/lifecycle.ts';
import {
	appendInbox,
	upsertInboxEntry,
	normalizeEvidence,
	initInbox,
} from './hub/inbox.ts';
export * from './hub/inbox.ts';
import {
	MEMORY_DOC_MAX,
	appendMemoryEntry,
	clearMemoryDoc,
	normalizeMemoryEntry,
	readMemoryBrief,
	readMemoryDigest,
	readMemoryDoc,
	readMemoryEntries,
	writeMemoryDoc,
	memoryText,
	memoryList,
	memoryEvidence,
	SECRET_RE,
} from './hub/memory.ts';
export * from './hub/memory.ts';
export { isTaskId, newTaskId } from './hub/util.ts';
import { deps, initHub } from './hub/contracts.ts';
import { emitTask, taskView, wakeSession } from './hub/spawn.ts';
export * from './hub/spawn.ts';
export * from './hub/prompts.ts';
export * from './hub/contracts.ts';
import {
	HUB_LIMITS,
	assertTransition,
	createTask,
	deriveTitle,
	getTask,
	isActive,
	isLive,
	isTaskStatus,
	isTerminal,
	listTasks,
	loadTasks,
	reconcileTasks,
	markReportNudged,
	patchTask,
	recordUsage,
	saveTask,
	transition,
} from './hub/task-store.ts';
import type { Task, TaskStatus } from './hub/task-store.ts';
export * from './hub/task-store.ts';
export * from './hub/decisions-flow.ts';

