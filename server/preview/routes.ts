/**
 * /api/preview/* 路由。
 *
 * 第一步只有 bridge 脚本下发；任务 4 起在这里加预览会话注册与
 * broker 命令通道（agent 工具 → server → SSE → 面板 → iframe）。
 */

import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';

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

export async function handlePreview(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
	const method = req.method ?? 'GET';
	if (url.pathname === '/api/preview/bridge.js') {
		if (method !== 'GET' && method !== 'HEAD') {
			sendJson(res, 405, { error: '只支持 GET/HEAD', code: 'preview/method-not-allowed' });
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
	sendJson(res, 404, { error: '未知预览接口', code: 'preview/not-found' });
}