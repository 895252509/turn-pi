/**
 * URL 代理：把用户自部署的容器页面接到预览面板里。
 *
 * 形态：独立监听端口（设置页可改，默认 PORT+1）上的转发器，
 * 路径 /t/<targetId>/<rest…> → <target.baseUrl>/<rest…>。
 *
 * 为什么独立端口：代理页面要能自己存 Cookie（表单登录的前提），
 * 而主应用的源绝不能被代理页面摸到。同 host 不同 port 仍是 same-site
 * （Cookie 按 host 存、不看端口），所以 iframe 及其子资源照常带 pi_access
 * Cookie，鉴权可以复用；而浏览器眼里它们是不同 origin，彼此隔离。
 *
 * 改写范围（v1）：
 *   - HTML 的 href/src/action/poster/data/srcset：目标绝对地址去 origin，根相对加前缀；
 *   - CSS 的 url()：同上；
 *   - 3xx Location：同上；
 *   - Set-Cookie：去 Domain（改 host-only）、Path 加前缀 → 多目标按路径隔离 Cookie。
 * 明确不做：WebSocket 升级、HTML 内联 JS 里的字符串 URL、子帧 srcdoc。
 */

import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as tlsConnect } from 'node:tls';
import { createInflate, createBrotliDecompress, createGunzip } from 'node:zlib';
import type { IncomingMessage as Req, ServerResponse } from 'node:http';
import { injectionFor, resolveCredentialForInjection } from '../credentials.ts';
import { findPreviewByToken } from './broker.ts';
import { readPreviewProxyConfig } from './proxy-config.ts';
import { getPreviewTarget, type PreviewTarget } from './targets.ts';

const HOP_BY_HOP = new Set([
	'connection',
	'keep-alive',
	'proxy-authenticate',
	'proxy-authorization',
	'te',
	'trailer',
	'transfer-encoding',
	'upgrade',
]);

/** 环境变量层的默认端口：`PI_PREVIEW_PROXY_PORT` → `PORT+1`；0 表示禁用。 */
export function envProxyPort(basePort: number): number {
	const raw = process.env.PI_PREVIEW_PROXY_PORT;
	if (raw === '0') return 0;
	const parsed = raw ? Number.parseInt(raw, 10) : Number.isNaN(basePort) ? 0 : basePort + 1;
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** 实际生效的端口：设置页配置 → 环境变量 → `PORT+1`；0 = 不起第二个监听。 */
export async function resolveProxyPort(basePort: number): Promise<number> {
	const config = await readPreviewProxyConfig();
	if (typeof config.port === 'number') return config.port;
	return envProxyPort(basePort);
}

/**
 * 面板 iframe 基址。优先级：设置里的外部 origin → 环境变量 `PI_PREVIEW_PROXY_ORIGIN`
 * → 请求 Host + 生效端口。反代 / 端口映射不一致时靠前两者覆盖。
 */
export async function proxyOrigin(reqHeaders: IncomingMessage['headers']): Promise<string> {
	const config = await readPreviewProxyConfig();
	if (config.origin) return config.origin;
	const configured = process.env.PI_PREVIEW_PROXY_ORIGIN;
	if (configured) return configured.replace(/\/+$/, '');
	const port = await resolveProxyPort(Number(process.env.PORT ?? 44100));
	const host = String(reqHeaders.host ?? 'localhost').split(':')[0];
	return port ? `http://${host}:${port}` : '';
}

export interface ProxyHandleResult {
	/** 路径不属于 /t/<targetId>/…，交给上层 404。 */
	handled: boolean;
}

/**
 * 处理代理监听上的一个请求。鉴权（pi_access Cookie）由调用方在挂接处完成。
 */
export async function handleProxyRequest(req: Req, res: ServerResponse): Promise<ProxyHandleResult> {
	const url = new URL(req.url ?? '/', 'http://proxy.local');
	const segments = url.pathname.split('/').filter(Boolean);
	if (segments[0] !== 't' || segments.length < 2) {
		return { handled: false };
	}
	let targetId = '';
	try {
		targetId = decodeURIComponent(segments[1]);
	} catch {
		targetId = segments[1];
	}
	const target = await getPreviewTarget(targetId);
	if (!target) return { handled: false };
	const prefix = `/t/${encodeURIComponent(targetId)}`;
	const rest = segments.slice(2);

	// __pi__ 前缀是保留通道：bridge 脚本在代理源上本地返回，不打到目标。
	if (rest[0] === '__pi__') {
		return handlePiChannel(req, res, target, prefix, url);
	}

	const targetUrl = new URL(req.url ?? '/', 'http://target.local'); // 保留 query
	const targetBase = new URL(target.baseUrl);
	targetUrl.protocol = targetBase.protocol;
	targetUrl.hostname = targetBase.hostname;
	targetUrl.port = targetBase.port;
	targetUrl.pathname = targetBase.pathname.replace(/\/+$/, '') + '/' + rest.map(encodeURIComponentSafe).join('/');

	// —— 出站 headers ——
	const headers: Record<string, string | string[]> = {};
	for (const [name, value] of Object.entries(req.headers)) {
		if (!value || HOP_BY_HOP.has(name.toLowerCase()) || name.toLowerCase() === 'host') continue;
		if (name.toLowerCase() === 'accept-encoding') {
			headers[name] = 'gzip, deflate, br';
			continue;
		}
		headers[name] = value as string | string[];
	}
	if (target.credential) {
		const credential = await resolveCredentialForInjection(target.credential);
		if (credential) {
			injectionFor(credential.record, credential.secret, headers as Record<string, string>, targetUrl);
		}
	}

	// —— 发起到目标的请求 ——
	const isHttps = targetUrl.protocol === 'https:';
	const doRequest = isHttps ? httpsRequest : httpRequest;
	const upstream = doRequest(
		targetUrl,
		{
			method: req.method ?? 'GET',
			headers: headers as any,
			// @ts-ignore - Node 的 https 请求认这个选项
			rejectUnauthorized: !target.insecure,
			createConnection: target.insecure ? insecureConnector : undefined,
		},
		(upstreamRes) => {
			void pipeBack(req, res, upstreamRes, target, targetUrl, prefix);
		},
	);
	upstream.on('error', (error) => {
		if (res.headersSent) return res.end();
		res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
		res.end(JSON.stringify({ error: `目标不可达：${error.message}`, code: 'proxy/upstream-error' }));
	});
	req.pipe(upstream);
	return { handled: true };
}

function encodeURIComponentSafe(segment: string): string {
	try {
		return encodeURIComponent(decodeURIComponent(segment));
	} catch {
		return segment;
	}
}

/** 自签证书：按目标放开 verify，不做全局开关。 */
function insecureConnector(options: any, oncreate: (err: Error | null, socket: any) => void) {
	const socket = tlsConnect({ ...options, rejectUnauthorized: false });
	socket.on('error', () => {}); // connect 的 error 回调会处理，避免 unhandled
	oncreate(null, socket);
	return socket;
}

/* ------------------------------------------------------------------ *
 * 响应回程
 * ------------------------------------------------------------------ */

async function pipeBack(
	req: Req,
	res: ServerResponse,
	upstreamRes: IncomingMessage,
	target: PreviewTarget,
	targetUrl: URL,
	prefix: string,
): Promise<void> {
	const origin = `${targetUrl.protocol}//${targetUrl.host}`;
	const contentType = String(upstreamRes.headers['content-type'] ?? '');
	const status = upstreamRes.statusCode ?? 502;

	// Set-Cookie：去 Domain、Path 加前缀（多目标共享一个代理源时按路径隔离）。
	const setCookies = upstreamRes.headers['set-cookie'];
	const outHeaders: Record<string, string | string[] | number> = {};
	for (const [name, value] of Object.entries(upstreamRes.headers)) {
		if (value === undefined) continue;
		const lower = name.toLowerCase();
		if (HOP_BY_HOP.has(lower)) continue;
		if (lower === 'set-cookie') continue; // 下面统一改写
		outHeaders[lower] = value as string;
	}
	if (Array.isArray(setCookies) && setCookies.length) {
		outHeaders['set-cookie'] = setCookies.map((value) => rewriteSetCookie(value, prefix));
	}

	// Location：目标绝对地址 / 根相对 → 加前缀。
	const location = upstreamRes.headers.location;
	if (location) outHeaders.location = rewriteUrl(location, origin, prefix);

	const isHtml = contentType.includes('text/html');
	const isCss = contentType.includes('text/css');

	if ((isHtml || isCss) && status >= 200 && status < 300 && (req.method ?? 'GET') !== 'HEAD') {
		const body = await readDecoded(upstreamRes, String(upstreamRes.headers['content-encoding'] ?? ''));
		const decoded = body.toString('utf8');
		const rewritten = isHtml
			? injectBridge(rewriteHtmlUrls(decoded, targetUrl.origin, prefix), req, prefix)
			: rewriteCssUrls(decoded, targetUrl.origin, prefix);
		const out = Buffer.from(rewritten, 'utf8');
		outHeaders['content-type'] = contentType;
		outHeaders['content-length'] = out.length;
		delete outHeaders['content-encoding'];
		res.writeHead(status, outHeaders as any);
		res.end(out);
		return;
	}

	// 其余类型流式直通（保留 content-encoding / content-length）。
	res.writeHead(status, outHeaders as any);
	upstreamRes.pipe(res);
}

/** 按 content-encoding 解压，好让改写函数看到明文；解压失败就原样返回。 */
function readDecoded(res: IncomingMessage, encoding: string): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		res.on('data', (chunk: Buffer) => chunks.push(chunk));
		res.on('error', reject);
		res.on('end', () => {
			const buf = Buffer.concat(chunks);
			const enc = encoding.split(',').map((item) => item.trim()).pop() ?? '';
			const decompress =
				enc === 'gzip'
					? createGunzip()
					: enc === 'br'
						? createBrotliDecompress()
						: enc === 'deflate'
							? createInflate()
							: undefined;
			if (!decompress) return resolve(buf);
			const parts: Buffer[] = [];
			decompress.on('data', (chunk: Buffer) => parts.push(chunk));
			decompress.on('error', () => resolve(buf));
			decompress.on('end', () => resolve(Buffer.concat(parts)));
			decompress.end(buf);
		});
	});
}

/**
 * Set-Cookie 改写：
 *   - 去 Domain（代理源与目标域不同名，带着 Domain 会被浏览器整条丢弃；去掉即 host-only）；
 *   - Path 加前缀，让多个目标的 Cookie 在同一代理源上按路径隔离。
 */
export function rewriteSetCookie(value: string, prefix: string): string {
	const parts = value.split(';');
	const out: string[] = [parts[0].trim()];
	let hasPath = false;
	for (const attr of parts.slice(1)) {
		const trimmed = attr.trim();
		if (!trimmed) continue;
		if (/^domain\s*=/i.test(trimmed)) continue;
		if (/^path\s*=/i.test(trimmed)) {
			hasPath = true;
			const path = trimmed.slice(trimmed.indexOf('=') + 1).trim();
			out.push(`Path=${prefix}${path === '' || path === '/' ? '' : path}`);
			continue;
		}
		out.push(trimmed);
	}
	if (!hasPath) out.push(`Path=${prefix}`);
	return out.join('; ');
}

/** 把指向目标的 URL 改写到代理前缀下；不相关的 URL 原样返回。 */
export function rewriteUrl(value: string, targetOrigin: string, prefix: string): string {
	const trimmed = String(value ?? '').trim();
	if (!trimmed) return value;
	if (trimmed.startsWith(targetOrigin)) return prefix + trimmed.slice(targetOrigin.length);
	if (/^https?:\/\//i.test(trimmed)) return value; // 第三方地址不动
	if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return prefix + trimmed;
	return value; // 相对路径、#、javascript: 等不动
}

const HTML_ATTR = /\b(href|src|action|poster|data)\s*=\s*("([^"]*)"|'([^']*)')/gi;

export function rewriteHtmlUrls(html: string, targetOrigin: string, prefix: string): string {
	return html
		.replace(HTML_ATTR, (match, attr: string, quoted: string, innerDouble: string, innerSingle: string) => {
			const inner = innerDouble ?? innerSingle ?? '';
			const rewritten = rewriteUrl(inner, targetOrigin, prefix);
			return `${attr}=${quoted[0]}${rewritten}${quoted[0]}`;
		})
		.replace(/\bsrcset\s*=\s*("([^"]*)"|'([^']*)')/gi, (match, quoted: string, innerDouble: string, innerSingle: string) => {
			const inner = innerDouble ?? innerSingle ?? '';
			const rewritten = inner
				.split(',')
				.map((entry) => {
					const trimmed = entry.trim();
					if (!trimmed) return entry;
					const [candidate, ...descriptors] = trimmed.split(/\s+/);
					const rewrittenCandidate = rewriteUrl(candidate, targetOrigin, prefix);
					return [rewrittenCandidate, ...descriptors].join(' ');
				})
				.join(', ');
			return `srcset=${quoted[0]}${rewritten}${quoted[0]}`;
		});
}

const CSS_URL = /url\(\s*(['"]?)([^'")]*)\1\s*\)/gi;

export function rewriteCssUrls(css: string, targetOrigin: string, prefix: string): string {
	return css.replace(CSS_URL, (match, quote: string, inner: string) => {
		const rewritten = rewriteUrl(inner.trim(), targetOrigin, prefix);
		return `url(${quote}${rewritten}${quote})`;
	});
}

/** 注入 bridge：meta token + 脚本标签。token 无效时不注入（页面照常代理）。 */
function injectBridge(html: string, req: Req, prefix: string): string {
	const url = new URL(req.url ?? '/', 'http://proxy.local');
	const token = url.searchParams.get('pt') ?? '';
	const session = token ? findPreviewByToken(token) : undefined;
	if (!session) return html;
	const injection =
		`<meta name="pi-preview-token" content="${session.token}">` +
		`<script src="${prefix}/__pi__/bridge.js?pt=${encodeURIComponent(session.token)}" defer></script>`;
	if (html.includes('</head>')) return html.replace('</head>', `${injection}</head>`);
	if (html.includes('<body')) return injection + html;
	return injection + html;
}

/* ------------------------------------------------------------------ *
 * /t/<id>/__pi__/* 保留通道
 * ------------------------------------------------------------------ */

async function handlePiChannel(
	req: Req,
	res: ServerResponse,
	target: PreviewTarget,
	prefix: string,
	url: URL,
): Promise<ProxyHandleResult> {
	const method = req.method ?? 'GET';
	if (method !== 'GET' && method !== 'HEAD') {
		res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
		res.end(JSON.stringify({ error: '只支持 GET/HEAD', code: 'preview/method-not-allowed' }));
		return { handled: true };
	}
	const rest = url.pathname.slice(prefix.length + '/__pi__/'.length);
	if (rest !== 'bridge.js') {
		res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
		res.end(JSON.stringify({ error: '未知预览接口', code: 'preview/not-found' }));
		return { handled: true };
	}
	// 与主站 bridge.js 相同的凭证校验：?pt= 必须是活着的预览 token。
	if (!findPreviewByToken(url.searchParams.get('pt') ?? '')) {
		res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
		res.end(JSON.stringify({ error: '预览令牌无效或已过期', code: 'preview/forbidden' }));
		return { handled: true };
	}
	const { readFile } = await import('node:fs/promises');
	const script = await readFile(new URL('./bridge.js', import.meta.url), 'utf8');
	res.writeHead(200, {
		'content-type': 'text/javascript; charset=utf-8',
		'cache-control': 'no-store',
		'content-length': Buffer.byteLength(script),
		'x-content-type-options': 'nosniff',
	});
	if (method === 'HEAD') res.end();
	else res.end(script);
	return { handled: true };
}