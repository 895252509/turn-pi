/**
 * bridge-client：面板侧的 bridge 通道端。
 *
 * - registerBridge()：向 server 注册一个预览会话（拿 previewId + token + 渲染地址），
 *   并把 iframe 句柄记进来；组件卸载时 releaseBridge()。
 * - 收到 SSE 'preview_command'（经 lib/preview/commands 分发）后，按 previewId
 *   找到 iframe，postMessage 给页面里的 bridge，等应答再 POST 回 server。
 *
 * 消息安全：bridge 只应答 token 匹配的命令（token 在页面 meta 里，server 注入）；
 * 本端只处理 source === 'pi-preview-bridge' 且 id/token 对得上的应答。
 */

import { api } from '@/lib/api';
import { onPreviewCommand, type PreviewCommandFrame } from '@/lib/preview/commands';

const BRIDGE_REPLY_TIMEOUT_MS = 10_000;

interface PreviewHandle {
	previewId: string;
	token: string;
	iframe: HTMLIFrameElement | null;
}

const handles = new Map<string, PreviewHandle>();
const waiters = new Map<string, { resolve(reply: BridgeReply): void; timer: ReturnType<typeof setTimeout> }>();

interface BridgeReply {
	result?: unknown;
	error?: string;
}

export interface BridgeMarkData {
	selector?: string;
	html?: string;
	text?: string;
	rect?: { x: number; y: number; width: number; height: number };
}

let markListener: ((data: BridgeMarkData) => void) | null = null;
let started = false;

function start(): void {
	if (started) return;
	started = true;

	onPreviewCommand((frame) => {
		void handleCommand(frame);
	});

	window.addEventListener('message', (event) => {
		const data = event.data;
		if (!data || data.source !== 'pi-preview-bridge') return;
		// 标定结果是 bridge 主动发的事件（非命令应答）：按 token 找到归属后转给监听方。
		if (data.type === 'mark_result') {
			const owner = [...handles.values()].find((handle) => handle.token === data.token);
			if (owner && markListener && data.data && typeof data.data === 'object') {
				markListener(data.data as BridgeMarkData);
			}
			return;
		}
		const waiter = typeof data.id === 'string' ? waiters.get(data.id) : undefined;
		if (!waiter) return;
		clearTimeout(waiter.timer);
		waiters.delete(data.id as string);
		waiter.resolve({ result: data.result, error: typeof data.error === 'string' ? data.error : undefined });
	});

	// 整页卸载（刷新/关页）时 React 卸载清理不会跑，用 sendBeacon 同步释放，
	// 避免预览会话泄漏到容量上限才被逐出。
	window.addEventListener('pagehide', () => {
		for (const previewId of [...handles.keys()]) {
			try {
				navigator.sendBeacon(
					'/api/preview/release',
					new Blob([JSON.stringify({ previewId })], { type: 'application/json' }),
				);
			} catch {
				/* 尽力而为；server 侧还有容量逐出兕底 */
			}
		}
	});
}

async function handleCommand(frame: PreviewCommandFrame): Promise<void> {
	const requestId = frame.requestId ?? '';
	const previewId = frame.previewId ?? '';
	const handle = handles.get(previewId);
	if (!requestId || !handle?.iframe?.contentWindow) {
		await postResult({ requestId, previewId, error: '预览未就绪' });
		return;
	}
	// fill_secret：命令里只有凭据名，明文走鉴权同源请求取回（SSE 会被 redact，带不了）。
	let command = frame.command ?? '';
	let payload = (frame.payload ?? {}) as Record<string, unknown>;
	if (command === 'fill_secret') {
		try {
			const data = await api<{ secret: string }>('/api/preview/secret', {
				previewId,
				token: handle.token,
				credential: String(payload.credential ?? ''),
			});
			command = 'fill';
			payload = { selector: payload.selector, value: data.secret };
		} catch (error) {
			await postResult({
				requestId,
				previewId,
				token: handle.token,
				error: error instanceof Error ? error.message : String(error),
			});
			return;
		}
	}
	const reply = await sendToBridge(handle.iframe, {
		source: 'pi-preview-panel',
		id: requestId,
		token: handle.token,
		type: command,
		payload,
	});
	await postResult({
		requestId,
		previewId,
		token: handle.token,
		...(reply.error ? { error: reply.error } : { result: reply.result ?? null }),
	});
}

function sendToBridge(iframe: HTMLIFrameElement, message: Record<string, unknown>): Promise<BridgeReply> {
	const id = String(message.id);
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			waiters.delete(id);
			resolve({ error: 'bridge 无响应' });
		}, BRIDGE_REPLY_TIMEOUT_MS);
		waiters.set(id, { resolve, timer });
		// iframe 是不透明源，postMessage 的 targetOrigin 只能用 '*'；机密性由 token 保证。
		iframe.contentWindow?.postMessage(message, '*');
	});
}

async function postResult(payload: Record<string, unknown>): Promise<void> {
	try {
		await api('/api/preview/result', payload);
	} catch {
		// server 侧命令会超时兜底，这里失败不再重试。
	}
}

/**
 * 注册预览会话并返回渲染信息。失败时返回 null——调用方自行退回
 * （文件预览用无 token 地址，代理预览显示错误态）。
 */
export async function registerBridge(input: {
	root: string;
	path: string;
	version?: string;
	iframe: HTMLIFrameElement | null;
	sessionKeys: string[];
}): Promise<{ previewId: string; token: string; renderUrl: string; proxyOrigin?: string } | null> {
	start();
	try {
		const data = await api<{ previewId: string; token: string; renderUrl: string; proxyOrigin?: string }>(
			'/api/preview/register',
			{
				root: input.root,
				path: input.path,
				...(input.version ? { version: input.version } : {}),
				chatId: input.sessionKeys[1] ?? null,
				sessionId: input.sessionKeys[0] ?? null,
			},
		);
		handles.set(data.previewId, { previewId: data.previewId, token: data.token, iframe: input.iframe });
		return data;
	} catch {
		return null;
	}
}

/** 组件卸载：注销会话并丢掉 iframe 句柄。 */
export function releaseBridge(previewId: string): void {
	handles.delete(previewId);
	void api('/api/preview/release', { previewId }).catch(() => undefined);
}

/** 文件内容更新后 iframe 会重载，把新元素句柄同步进来。 */
export function updateBridgeIframe(previewId: string, iframe: HTMLIFrameElement | null): void {
	const handle = handles.get(previewId);
	if (handle) handle.iframe = iframe;
}

/** 标定结果监听：同一时刻只会有一个预览页在标定，单监听器够用。 */
export function onBridgeMarkResult(listener: ((data: BridgeMarkData) => void) | null): void {
	markListener = listener;
}

/** 开/关页面拾取模式（标定）；结果经 onBridgeMarkResult 回来。 */
export function enableBridgeMark(previewId: string, on: boolean): boolean {
	const handle = handles.get(previewId);
	if (!handle?.iframe?.contentWindow) return false;
	void sendToBridge(handle.iframe, {
		source: 'pi-preview-panel',
		id: `mark-${Date.now()}`,
		token: handle.token,
		type: 'mark',
		payload: { on },
	});
	return true;
}