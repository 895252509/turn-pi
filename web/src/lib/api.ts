/**
 * 服务端 API 封装，语义与旧 web/app.js 完全一致 —— 除了响应体的判定：
 *
 * 0.3.0 清单 #7：解析失败**不许**当成 `{}`。修前是 `res.json().catch(() => ({}))`，
 * 于是 200 却不是 JSON（反代错误页 / 被截断的响应 / 旧 dist 命中不存在的接口）时，
 * 调用方拿到 `{}` 并断言成 `T`，中枢页整页变成「还没有任务」且没有任何错误。
 * 现在的规则：
 *   - `204 / 205`：协议上就没有 body，返回 `undefined`；
 *   - 其它状态：body 必须是 JSON。解析失败 / 空 body 一律抛错（带状态码、路径和响应体片段）；
 *   - `!res.ok` 时仍优先用服务端给的人话（`error` / `message`），拿不到才回落状态行。
 *
 * `parseBodyText` / `bodyFailureMessage` / `readResponseBody` 是纯函数式的唯一入口：
 * `files.ts` 的 `/api/files/*` 也走它们，`scripts/check-web-hub-ui.mjs` 直接 import 对数。
 */

/** 只读请求（GET）的默认超时（清单 #8：请求挂着不返回时，页面不能再假装「正在加载」）。
 *  写请求（POST 等）不给默认超时：客户端 abort 之后服务端可能已经把这次写做了，
 *  重试会变成重复提交；要超时就由调用方显式传 `timeoutMs`。 */
export const DEFAULT_TIMEOUT_MS = 20_000;

export type ParsedBody =
	| { kind: 'json'; value: unknown }
	| { kind: 'empty' }
	| { kind: 'invalid'; detail: string; preview: string };

/** 响应体片段：压成一行、截断，够定位问题又不把整页 HTML 贴进 toast。 */
export function bodyPreview(text: string, max = 120): string {
	const flat = text.replace(/\s+/g, ' ').trim();
	if (flat.length <= max) return flat;
	return `${flat.slice(0, max)}…`;
}

/** 把响应文本判定成 json / 空 / 坏。**不抛**：调用方要先看 res.ok，才知道哪种更该说。 */
export function parseBodyText(text: string): ParsedBody {
	const trimmed = text.trim();
	if (!trimmed) return { kind: 'empty' };
	try {
		return { kind: 'json', value: JSON.parse(trimmed) };
	} catch (failure) {
		return {
			kind: 'invalid',
			detail: failure instanceof Error ? failure.message : String(failure),
			preview: bodyPreview(trimmed),
		};
	}
}

/** 解析失败的说明（`context` 由调用方拼：`HTTP 200 /api/hub`）。 */
export function bodyFailureMessage(parsed: ParsedBody, context: string): string {
	if (parsed.kind === 'invalid') return `响应不是 JSON（${context}）：${parsed.preview || '(空片段)'}`;
	if (parsed.kind === 'empty') return `响应是空的（${context}），没有可用的数据`;
	return `响应无法解析（${context}）`;
}

/** 报错时用的上下文：状态码 + 路径，读日志的人不用猜是哪个请求。 */
export function httpContext(status: number, path: string): string {
	return `HTTP ${status} ${path}`;
}

/** 读响应文本并判定；只有「读不到 body」才抛（那不是解析问题，是连接问题）。 */
export async function readResponseBody(res: Response, context: string): Promise<ParsedBody> {
	let text: string;
	try {
		text = await res.text();
	} catch (failure) {
		const detail = failure instanceof Error ? failure.message : String(failure);
		throw new Error(`读不到响应体（${context}）：${detail}`);
	}
	return parseBodyText(text);
}

/** 服务端自己给的人话（`error` / `message`）；没有就 null。 */
function serverMessage(parsed: ParsedBody): string | null {
	if (parsed.kind !== 'json' || !parsed.value || typeof parsed.value !== 'object') return null;
	const data = parsed.value as { error?: unknown; message?: unknown };
	if (typeof data.error === 'string' && data.error.trim()) return data.error;
	if (typeof data.message === 'string' && data.message.trim()) return data.message;
	return null;
}

/**
 * 非 2xx 的 Error：除了人话，还把**结构化 body** 挂上去（`error.body`）。
 *
 * 为什么要挂：有些拒绝不是纯报错，而是带出路（归档保护的 `hint.action`）。
 * 只传 message 的话，调用方只能把中文扔进 toast，用户还得自己去找任务卡。
 */
export interface ApiError extends Error {
	status?: number;
	path?: string;
	body?: unknown;
}

function httpError(message: string, status: number, path: string, parsed: ParsedBody): ApiError {
	const error = new Error(message) as ApiError;
	error.status = status;
	error.path = path;
	if (parsed.kind === 'json' && parsed.value && typeof parsed.value === 'object') error.body = parsed.value;
	return error;
}

export interface ApiOptions {
	method?: string;
	/** 本次请求的超时（毫秒）；默认 `DEFAULT_TIMEOUT_MS`。 */
	timeoutMs?: number;
}

export async function api<T = any>(path: string, payload?: unknown, options: ApiOptions = {}): Promise<T> {
	const method = options.method ?? (payload ? 'POST' : 'GET');
	const timeoutMs = options.timeoutMs ?? (method === 'GET' ? DEFAULT_TIMEOUT_MS : 0);
	const timeout = startTimeout(timeoutMs);
	let res: Response;
	try {
		res = await fetch(path, {
			method,
			signal: timeout.signal,
			...(payload
				? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }
				: {}),
		});
	} catch (failure) {
		if (timeout.fired()) throw new Error(`请求超时（${formatTimeout(timeoutMs)}）：${path}`);
		throw failure instanceof Error ? failure : new Error(String(failure));
	} finally {
		// 拿到响应头就撤超时：body 还在传的时候不该被 20s 砍掉。
		timeout.clear();
	}
	const context = httpContext(res.status, path);
	const parsed = await readResponseBody(res, context);
	if (!res.ok) {
		throw httpError(serverMessage(parsed) ?? fallbackHttpMessage(res, parsed, context), res.status, path, parsed);
	}
	// 204 / 205 协议上明确没有 body；其它状态空 body 就是坏响应（清单 #7）。
	if (res.status === 204 || res.status === 205) return undefined as T;
	if (parsed.kind !== 'json') throw new Error(bodyFailureMessage(parsed, context));
	return parsed.value as T;
}

/** 非 2xx 且服务端没给 error/message：至少要带上状态和「body 不是 JSON」这个事实。 */
function fallbackHttpMessage(res: Response, parsed: ParsedBody, context: string): string {
	const statusLine = res.statusText ? `${res.status} ${res.statusText}` : context;
	if (parsed.kind === 'invalid') return `${statusLine}（响应体不是 JSON：${parsed.preview || '(空片段)'}）`;
	if (parsed.kind === 'empty') return `${statusLine}（响应体是空的）`;
	return statusLine;
}

function formatTimeout(ms: number): string {
	return ms >= 1000 ? `${Math.round(ms / 100) / 10}s` : `${ms}ms`;
}

/** 超时信号：优先 `AbortSignal.timeout`，没有就用 AbortController + 定时器。 */
function startTimeout(ms: number): { signal: AbortSignal | undefined; clear: () => void; fired: () => boolean } {
	if (!(ms > 0) || typeof AbortController !== 'function') {
		return { signal: undefined, clear: () => {}, fired: () => false };
	}
	const controller = new AbortController();
	let fired = false;
	const timer = setTimeout(() => {
		fired = true;
		controller.abort();
	}, ms);
	return {
		signal: controller.signal,
		clear: () => clearTimeout(timer),
		fired: () => fired,
	};
}

/** `crypto.randomUUID` 只在安全上下文可用；局域网 http 下要退化。 */
export function newId(): string {
	const c = globalThis.crypto;
	if (c && typeof c.randomUUID === 'function') return c.randomUUID();
	const bytes = new Uint8Array(16);
	if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
	else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const storage = {
	get(key: string): string | null {
		try {
			return localStorage.getItem(key);
		} catch {
			return null;
		}
	},
	set(key: string, value: string) {
		try {
			localStorage.setItem(key, value);
		} catch {
			/* 隐私模式忽略 */
		}
	},
	remove(key: string) {
		try {
			localStorage.removeItem(key);
		} catch {
			/* 忽略 */
		}
	},
};

export const sessionStore = {
	get(key: string): string | null {
		try {
			return sessionStorage.getItem(key);
		} catch {
			return null;
		}
	},
	set(key: string, value: string) {
		try {
			sessionStorage.setItem(key, value);
		} catch {
			/* 忽略 */
		}
	},
};
