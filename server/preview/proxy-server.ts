/**
 * 代理监听的宿主：谁在哪个端口上 listen、改端口时怎么换、出错怎么不把进程带走。
 *
 * 与 `proxy.ts` 的分工：那边只算「一个请求怎么转发」，这里只管监听生命周期。
 *
 * 改端口是「先绑新的，成功再关旧的」：
 *   - 绑失败（EADDRINUSE / 权限）→ 旧监听不动，错误回给设置页，服务照常跑；
 *   - 绑成功 → 先落盘配置，再换引用，最后 `close()` 旧监听（Node 的 close 只停新连接、
 *     等已在进行中的转发跑完，所以不会把正在加载的页面切一半；5s 后兜底强断）。
 *
 * 为什么必须自己接 `error`：`net.Server` 上没有 error 监听时，`EADDRINUSE` 会变成未捕获
 * 事件、把整个进程带走。端口一旦能在设置里改，「填了个被占的端口」就是常见操作。
 */

import { createServer, type Server } from 'node:http';
import { cookieToken, tokenValid } from '../auth.ts';
import { savePreviewProxyConfig } from './proxy-config.ts';
import { handleProxyRequest, resolveProxyPort } from './proxy.ts';

interface ProxyState {
	server?: Server;
	port: number;
	host: string;
	appPort: number;
}

const state: ProxyState = { port: 0, host: '0.0.0.0', appPort: 44100 };

/** 租约多久之后强断旧监听上残留的连接（长轮询 / keep-alive）。 */
const OLD_LISTENER_GRACE_MS = 5_000;

export function proxyState(): { port: number; listening: boolean } {
	return { port: state.port, listening: Boolean(state.server?.listening) };
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function sendJson(res: import('node:http').ServerResponse, status: number, body: unknown): void {
	if (res.headersSent) {
		res.end();
		return;
	}
	res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
	res.end(JSON.stringify(body));
}

function createProxyServer(): Server {
	const server = createServer((req, res) => {
		void (async () => {
			// 鉴权：同 host 不同 port 是 same-site，iframe 及其子资源照常带 pi_access Cookie。
			if (!tokenValid(cookieToken(req))) {
				sendJson(res, 401, { error: '需要访问令牌', code: 'proxy/unauthorized' });
				return;
			}
			const result = await handleProxyRequest(req, res);
			if (!result.handled) sendJson(res, 404, { error: '预览代理路径不存在', code: 'proxy/not-found' });
		})().catch((error) => sendJson(res, 500, { error: String(error), code: 'proxy/error' }));
	});
	return server;
}

function listenOn(server: Server, port: number, host: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const onError = (error: Error) => {
			server.off('listening', onListening);
			server.off('error', onError);
			reject(error);
		};
		const onListening = () => {
			server.off('error', onError);
			server.off('listening', onListening);
			resolve();
		};
		server.once('error', onError);
		server.once('listening', onListening);
		server.listen(port, host);
	});
}

/** 监听建立之后的异步错误（accept 失败等）：只记一行，不让它冒成未捕获事件。 */
function keepAliveLogger(error: Error): void {
	process.stderr.write(`[preview] 代理监听出错：${error.message}\n`);
}

/** 启动时调一次；返回实际监听端口（0 = 未启用 / 端口被占）。 */
export async function startProxy(input: { host: string; appPort: number }): Promise<number> {
	state.host = input.host;
	state.appPort = input.appPort;
	const port = await resolveProxyPort(input.appPort);
	if (!port) {
		process.stdout.write('[preview] 网页代理未启用（端口 0）\n');
		return 0;
	}
	const server = createProxyServer();
	try {
		await listenOn(server, port, state.host);
	} catch (error) {
		process.stderr.write(`[preview] 网页代理端口 ${port} 监听失败：${message(error)}（网页代理暂不可用）\n`);
		return 0;
	}
	server.on('error', keepAliveLogger);
	state.server = server;
	state.port = port;
	process.stdout.write(`[preview] proxy origin on port ${port}\n`);
	return port;
}

export interface ProxyRebindResult {
	ok: boolean;
	port: number;
	error?: string;
}

/**
 * 设置页改端口：先绑新的，成功才落盘 + 换引用 + 关旧的。
 * 失败时旧监听原样保留（端口不变），把原因回给调用方。
 */
export async function rebindProxy(input: { port: number; origin?: unknown }): Promise<ProxyRebindResult> {
	if (input.port === state.appPort)
		return { ok: false, port: state.port, error: `端口 ${input.port} 与主应用相同，换一个` };

	const previous = state.server;
	if (previous && state.port === input.port) {
		// 端口没变（例如只改了外部 origin）：不用重绑。
		await savePreviewProxyConfig({ port: input.port, origin: input.origin });
		return { ok: true, port: state.port };
	}

	const next = createProxyServer();
	try {
		await listenOn(next, input.port, state.host);
	} catch (error) {
		return { ok: false, port: state.port, error: `端口 ${input.port} 监听失败：${message(error)}` };
	}
	next.on('error', keepAliveLogger);

	// 绑定成功后才落盘：写坏配置不该让下一次启动也起不来。
	await savePreviewProxyConfig({ port: input.port, origin: input.origin });
	state.server = next;
	state.port = input.port;

	if (previous) {
		previous.close();
		const timer = setTimeout(() => previous.closeAllConnections?.(), OLD_LISTENER_GRACE_MS);
		timer.unref?.();
	}
	return { ok: true, port: input.port };
}

export function stopProxy(): void {
	state.server?.close();
	state.server?.closeAllConnections?.();
	state.server = undefined;
	state.port = 0;
}
