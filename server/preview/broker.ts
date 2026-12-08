/**
 * preview-broker：agent 工具与用户浏览器里预览 iframe 之间的命令通道。
 *
 * 链路：工具 → dispatchCommand() → SSE 'preview_command'（复用会话事件流）
 *       → 面板 bridge-client → postMessage → 页面里的 bridge 执行
 *       → 结果原路返回 → POST /api/preview/result → resolve 挂起 Promise → 工具拿到结果。
 *
 * 约束（设计文档 §7）：同一预览的命令串行执行；单条命令 15s 超时；
 * 结果回传必须带注册时签发的 token（previewId 可猜，token 不可）。
 */

import { randomUUID } from 'node:crypto';

export interface PreviewSession {
	id: string;
	token: string;
	chatId: string | null;
	sessionId: string | null;
	root: string;
	path: string;
	version?: string;
	createdAt: number;
}

export interface PreviewInfo {
	id: string;
	root: string;
	path: string;
	version?: string;
	chatId: string | null;
	sessionId: string | null;
}

const MAX_SESSIONS = 32;
export const PREVIEW_COMMAND_TIMEOUT_MS = 15_000;

const sessions = new Map<string, PreviewSession>();

interface PendingCommand {
	previewId: string;
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout>;
}
const pending = new Map<string, PendingCommand>();
const queues = new Map<string, Promise<unknown>>();

type Broadcaster = (streamKey: string, event: string, data: unknown) => void;
let broadcastFn: Broadcaster | null = null;

/** server/index.ts 启动时注入；没有它 dispatch 无法把命令送进浏览器。 */
export function setPreviewBroadcaster(fn: Broadcaster): void {
	broadcastFn = fn;
}

function toInfo(session: PreviewSession): PreviewInfo {
	return {
		id: session.id,
		root: session.root,
		path: session.path,
		...(session.version ? { version: session.version } : {}),
		chatId: session.chatId,
		sessionId: session.sessionId,
	};
}

export function registerPreview(input: {
	chatId?: string | null;
	sessionId?: string | null;
	root: string;
	path: string;
	version?: string;
}): PreviewSession {
	const session: PreviewSession = {
		id: randomUUID(),
		token: randomUUID(),
		chatId: input.chatId ?? null,
		sessionId: input.sessionId ?? null,
		root: input.root ?? 'workspace',
		path: input.path,
		...(input.version ? { version: input.version } : {}),
		createdAt: Date.now(),
	};
	sessions.set(session.id, session);
	// 超限先逐出最旧的：面板异常退出没 release 时不能无限涨。
	while (sessions.size > MAX_SESSIONS) {
		const oldest = [...sessions.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
		if (!oldest) break;
		releasePreview(oldest.id);
	}
	return session;
}

export function listPreviews(): PreviewInfo[] {
	return [...sessions.values()].map(toInfo);
}

export function getPreview(id: string): PreviewSession | undefined {
	return sessions.get(id);
}

export function findPreviewByToken(token: string): PreviewSession | undefined {
	for (const session of sessions.values()) {
		if (session.token === token) return session;
	}
	return undefined;
}

export function releasePreview(id: string): boolean {
	const session = sessions.get(id);
	if (!session) return false;
	sessions.delete(id);
	for (const [requestId, item] of pending) {
		if (item.previewId === id) {
			clearTimeout(item.timer);
			pending.delete(requestId);
			item.reject(new Error('预览已关闭'));
		}
	}
	return true;
}

function push(streamKeys: (string | null)[], event: string, data: unknown): void {
	if (!broadcastFn) throw new Error('preview broadcaster 未注入');
	for (const key of new Set(streamKeys.filter((key): key is string => Boolean(key)))) {
		broadcastFn(key, event, data);
	}
}

function pickSession(input: { previewId?: string; chatId?: string; sessionId?: string }): PreviewSession {
	if (input.previewId) {
		const session = sessions.get(input.previewId);
		if (!session) throw new Error('预览不存在或已关闭，请让用户重新在面板打开页面');
		return session;
	}
	const filtering = Boolean(input.chatId || input.sessionId);
	const candidates = [...sessions.values()].filter(
		(session) =>
			!filtering ||
			(input.chatId && session.chatId === input.chatId) ||
			(input.sessionId && session.sessionId === input.sessionId),
	);
	if (candidates.length === 1) return candidates[0];
	if (candidates.length > 1) {
		const list = candidates.map((session) => `${session.id}（${session.path}）`).join('、');
		throw new Error(`该会话打开了多个预览，请指定 previewId：${list}`);
	}
	throw new Error('没有打开的 HTML 预览：请先在右侧面板打开一个 HTML 文件');
}

function sendCommand(session: PreviewSession, command: string, payload: unknown): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const requestId = randomUUID();
		const timer = setTimeout(() => {
			pending.delete(requestId);
			reject(new Error('预览无响应（面板可能已关闭，或页面尚未加载完成）'));
		}, PREVIEW_COMMAND_TIMEOUT_MS);
		pending.set(requestId, { previewId: session.id, resolve, reject, timer });
		try {
			push([session.chatId, session.sessionId], 'preview_command', {
				requestId,
				previewId: session.id,
				command,
				payload: payload ?? null,
			});
		} catch (error) {
			clearTimeout(timer);
			pending.delete(requestId);
			reject(error instanceof Error ? error : new Error(String(error)));
		}
	});
}

/** 同一预览的命令排队串行，避免两条命令同时改一个页面。 */
function enqueue(previewId: string, task: () => Promise<unknown>): Promise<unknown> {
	const previous = queues.get(previewId) ?? Promise.resolve();
	const next = previous.then(task, task);
	const watched = next.catch(() => undefined).finally(() => {
		if (queues.get(previewId) === watched) queues.delete(previewId);
	});
	queues.set(previewId, watched);
	return next;
}

export function dispatchCommand(input: {
	previewId?: string;
	chatId?: string;
	sessionId?: string;
	command: string;
	payload?: unknown;
}): Promise<unknown> {
	const session = pickSession(input);
	return enqueue(session.id, () => sendCommand(session, input.command, input.payload));
}

/** 浏览器回传结果（POST /api/preview/result）。token 校验防止旁人伪造结果。 */
export function resolvePreviewResult(input: {
	requestId?: string;
	previewId?: string;
	token?: string;
	result?: unknown;
	error?: string;
}): { ok: boolean; reason?: string } {
	if (!input.requestId || !input.previewId || !input.token) {
		return { ok: false, reason: '缺少 requestId / previewId / token' };
	}
	const item = pending.get(input.requestId);
	if (!item) return { ok: false, reason: '未知或已过期的请求' };
	if (item.previewId !== input.previewId) return { ok: false, reason: '请求与预览不匹配' };
	const session = sessions.get(input.previewId);
	if (!session || session.token !== input.token) return { ok: false, reason: '令牌不匹配' };
	clearTimeout(item.timer);
	pending.delete(input.requestId);
	if (input.error) item.reject(new Error(input.error));
	else item.resolve(input.result ?? null);
	return { ok: true };
}