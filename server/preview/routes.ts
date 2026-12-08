/**
 * /api/preview/* 路由：bridge 脚本下发 + 预览会话注册 + broker 命令通道。
 *
 * 鉴权由 server/index.ts 的统一入口负责（Cookie + 同源 POST）；
 * dispatch 额外限 loopback：它是给 agent 的 bash / 冒烟脚本用的直调入口，
 * agent 工具走的是 custom-tools 里的 browser_*（同样落到 broker.dispatch）。
 */

import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolveSecretByName } from '../credentials.ts';
import { raw } from '../files.ts';
import { proxyOrigin } from './proxy.ts';
import {
	normalizeProxyPort,
	readPreviewProxyConfig,
	type PreviewProxyConfig,
} from './proxy-config.ts';
import { proxyState, rebindProxy } from './proxy-server.ts';
import {
	deletePreviewTarget as delTarget,
	listPreviewTargets,
	savePreviewTarget,
	type PreviewTargetInput,
} from './targets.ts';
import {
	dispatchCommand,
	findPreviewByToken,
	getPreview,
	listPreviews,
	registerPreview,
	releasePreview,
	resolvePreviewResult,
} from './broker.ts';

let bridgeScript: string | null = null;

async function bridgeJs(): Promise<string> {
	if (bridgeScript === null) {
		bridgeScript = await readFile(new URL('./bridge.js', import.meta.url), 'utf8');
	}
	return bridgeScript;
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
	res.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'cache-control': 'no-store',
	});
	res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		total += (chunk as Buffer).length;
		if (total > limit) throw new Error('请求体过大');
		chunks.push(chunk as Buffer);
	}
	if (!chunks.length) return {};
	const text = Buffer.concat(chunks).toString('utf8');
	if (!text.trim()) return {};
	const parsed: unknown = JSON.parse(text);
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('请求体必须是 JSON 对象');
	return parsed as Record<string, unknown>;
}

function asString(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

export async function handlePreview(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
	const method = req.method ?? 'GET';
	try {
		// 能力资产通道：/preview/<pt>/<root>/<path…>。
		// 沙箱 iframe 的子资源被浏览器记为 cross-site，Lax Cookie 不会带上，
		// 所以这条通道用预览 token 当凭证（server/index.ts 已按同一 token 免 Cookie 鉴权，
		// 这里再验一次：双重校验，不依赖调用方）。
		if (url.pathname.startsWith('/preview/')) {
			if (method !== 'GET' && method !== 'HEAD') {
				sendJson(res, 405, { error: '只支持 GET/HEAD', code: 'preview/method-not-allowed' });
				return;
			}
			const segments = url.pathname.slice('/preview/'.length).split('/').filter(Boolean);
			const [rawToken, rootId, ...rest] = segments;
			let token = '';
			try {
				token = decodeURIComponent(rawToken ?? '');
			} catch {
				sendJson(res, 404, { error: '预览不存在', code: 'preview/not-found' });
				return;
			}
			if (!rootId || !findPreviewByToken(token)) {
				sendJson(res, 404, { error: '预览不存在或已关闭', code: 'preview/not-found' });
				return;
			}
			const path = rest.map((segment) => {
				try {
					return decodeURIComponent(segment);
				} catch {
					sendJson(res, 400, { error: '路径段编码不合法', code: 'preview/bad-request' });
					return '';
				}
			});
			if (path.includes('')) return;
			let root = '';
			try {
				root = decodeURIComponent(rootId);
			} catch {
				sendJson(res, 400, { error: 'root 编码不合法', code: 'preview/bad-request' });
				return;
			}
			const synthetic = new URL('http://local/api/files/raw');
			synthetic.searchParams.set('root', root);
			synthetic.searchParams.set('path', path.join('/'));
			return raw(req, res, synthetic);
		}

		if (url.pathname === '/api/preview/bridge.js') {
			if (method !== 'GET' && method !== 'HEAD') {
				sendJson(res, 405, { error: '只支持 GET/HEAD', code: 'preview/method-not-allowed' });
				return;
			}
			// bridge.js 同样走能力凭证：注入时带 ?pt=，token 失效即拒。
			if (!findPreviewByToken(url.searchParams.get('pt') ?? '')) {
				sendJson(res, 401, { error: '预览令牌无效或已过期', code: 'preview/forbidden' });
				return;
			}
			const script = await bridgeJs();
			res.writeHead(200, {
				'content-type': 'text/javascript; charset=utf-8',
				'cache-control': 'no-store',
				'content-length': Buffer.byteLength(script),
				'x-content-type-options': 'nosniff',
			});
			if (method === 'HEAD') res.end();
			else res.end(script);
			return;
		}

		if (method === 'POST' && url.pathname === '/api/preview/register') {
			const body = await readBody(req);
			const path = asString(body.path);
			if (!path) {
				sendJson(res, 400, { error: '缺少 path', code: 'preview/bad-request' });
				return;
			}
			const session = registerPreview({
				chatId: asString(body.chatId) || null,
				sessionId: asString(body.sessionId) || null,
				root: asString(body.root),
				path,
				...(asString(body.version) ? { version: asString(body.version) } : {}),
			});
			return sendJson(res, 200, {
				previewId: session.id,
				token: session.token,
				// 渲染地址带上 token，服务端会把它注入进页面 meta，bridge 据此校验命令。
				renderUrl: `/api/files/render?${new URLSearchParams({
					root: session.root,
					path: session.path,
					...(session.version ? { v: session.version } : {}),
					pt: session.token,
				}).toString()}`,
				// 第二步（URL 代理）：代理源的绝对地址，面板拿它拼 iframe 基址。
				proxyOrigin: await proxyOrigin(req.headers),
			});
		}

		// —— 代理监听端口：设置页读写 ——
		// 只影响 node 在哪个端口 listen；容器 / 反代把端口发布出去是部署的事。
		// POST 走 server/index.ts 的统一同源校验（非 GET 都要过 sameOrigin）。
		if (url.pathname === '/api/preview/proxy-config' && method === 'GET') {
			const [config, origin] = await Promise.all([readPreviewProxyConfig(), proxyOrigin(req.headers)]);
			return sendJson(res, 200, { ...proxyState(), origin, configured: config });
		}

		if (url.pathname === '/api/preview/proxy-config' && method === 'POST') {
			const body = await readBody(req);
			const current: PreviewProxyConfig = await readPreviewProxyConfig();
			const port = normalizeProxyPort(body.port);
			// 没传 origin 就沿用旧值（设置页目前只改端口，origin 留给反代部署的接口）。
			const originInput = 'origin' in body ? body.origin : current.origin;
			const result = await rebindProxy({ port, origin: originInput });
			const origin = await proxyOrigin(req.headers);
			if (!result.ok) return sendJson(res, 409, { ok: false, ...result, origin });
			return sendJson(res, 200, { ok: true, ...result, origin });
		}

		// —— 代理目标管理：只收用户显式配置，agent 不接触 URL（SSRF 防线）——
		if (url.pathname === '/api/preview/targets' && method === 'GET') {
			return sendJson(res, 200, { targets: await listPreviewTargets() });
		}

		if (url.pathname === '/api/preview/targets' && method === 'POST') {
			const body = (await readBody(req)) as PreviewTargetInput;
			const target = await savePreviewTarget(body);
			return sendJson(res, 200, { target });
		}

		if (url.pathname === '/api/preview/targets/delete' && method === 'POST') {
			const body = await readBody(req);
			const deleted = await delTarget(asString(body.id));
			return sendJson(res, deleted ? 200 : 404, { ok: deleted });
		}

		if (method === 'GET' && url.pathname === '/api/preview/list') {
			return sendJson(res, 200, { previews: listPreviews() });
		}

		if (method === 'POST' && url.pathname === '/api/preview/release') {
			const body = await readBody(req);
			const released = releasePreview(asString(body.previewId));
			return sendJson(res, 200, { ok: released });
		}

		if (method === 'POST' && url.pathname === '/api/preview/result') {
			const body = await readBody(req);
			const outcome = resolvePreviewResult({
				requestId: asString(body.requestId),
				previewId: asString(body.previewId),
				token: asString(body.token),
				result: body.result,
				error: asString(body.error) || undefined,
			});
			return sendJson(res, outcome.ok ? 200 : 400, outcome.ok ? { ok: true } : { ok: false, error: outcome.reason });
		}

		if (method === 'POST' && url.pathname === '/api/preview/secret') {
			// fill_secret 的取密通道：命令本体走 SSE（会被 redact 脱敏，带不了明文），
			// 明文只在这个鉴权 + 同源的响应里回到浏览器，再 postMessage 给 bridge。
			const body = await readBody(req);
			const previewId = asString(body.previewId);
			const token = asString(body.token);
			const credential = asString(body.credential);
			const session = getPreview(previewId);
			if (!session || session.token !== token) {
				sendJson(res, 403, { error: '预览令牌不匹配', code: 'preview/forbidden' });
				return;
			}
			if (!credential) {
				sendJson(res, 400, { error: '缺少 credential', code: 'preview/bad-request' });
				return;
			}
			const secret = await resolveSecretByName(credential);
			if (!secret) {
				sendJson(res, 404, { error: `找不到凭据：${credential}`, code: 'preview/credential-not-found' });
				return;
			}
			return sendJson(res, 200, { secret });
		}

		if (method === 'POST' && url.pathname === '/api/preview/dispatch') {
			// loopback 限定：agent 的 bash 与冒烟脚本在容器内，浏览器用户也在本机；外部来源一律拒绝。
			const address = req.socket.remoteAddress ?? '';
			if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') {
				sendJson(res, 403, { error: 'dispatch 只接受 loopback 来源', code: 'preview/forbidden' });
				return;
			}
			const body = await readBody(req);
			try {
				const result = await dispatchCommand({
					...(asString(body.previewId) ? { previewId: asString(body.previewId) } : {}),
					command: asString(body.command),
					payload: body.payload,
				});
				return sendJson(res, 200, { ok: true, result: result ?? null });
			} catch (error) {
				return sendJson(res, 409, { ok: false, error: error instanceof Error ? error.message : String(error) });
			}
		}

		sendJson(res, 404, { error: '未知预览接口', code: 'preview/not-found' });
	} catch (error) {
		sendJson(res, 400, {
			error: error instanceof Error ? error.message : String(error),
			code: 'preview/bad-request',
		});
	}
}