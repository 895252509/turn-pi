/**
 * 网页代理的监听配置：端口 + 外部 origin。
 *
 * 为什么单独一层：端口以前只能靠 `PI_PREVIEW_PROXY_PORT` 环境变量定，改一次就得重启容器。
 * 现在设置页能直接改（改完立刻重绑监听），所以配置要落盘：
 *   `runtime/preview-proxy.json` = `{ port?: number, origin?: string }`
 * 优先级：这里的配置 → 环境变量 → `PORT+1`（部署级默认值仍在，只是不再是唯一入口）。
 *
 * 边界：server 只负责「在哪个端口上 listen」。容器 / 反向代理把端口发布出去是部署的事
 * （compose 已按默认 44101 发布；映射不一致时用 origin 覆盖面板拼出来的 iframe 基址）。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RUNTIME_DIR } from '../paths.ts';

export interface PreviewProxyConfig {
	/** 代理监听端口（1024–65535）。没写就用环境变量 / `PORT+1`。 */
	port?: number;
	/** 面板拼 iframe 基址用的外部 origin（反代 / 端口映射不一致时填；没写就按请求 Host + 端口现算）。 */
	origin?: string;
}

export const PREVIEW_PROXY_CONFIG_FILE = join(RUNTIME_DIR, 'preview-proxy.json');

/** 端口下限：1024 以下要特权，自用场景没有理由给。 */
export const PREVIEW_PROXY_MIN_PORT = 1024;
export const PREVIEW_PROXY_MAX_PORT = 65535;

let cache: PreviewProxyConfig | undefined;

/** 测试钩子：清掉内存缓存，让下一次重新读盘。 */
export function resetPreviewProxyConfigCache(): void {
	cache = undefined;
}

export async function readPreviewProxyConfig(): Promise<PreviewProxyConfig> {
	if (cache) return { ...cache };
	try {
		const parsed: unknown = JSON.parse(await readFile(PREVIEW_PROXY_CONFIG_FILE, 'utf8'));
		cache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as PreviewProxyConfig) : {};
	} catch {
		cache = {};
	}
	return { ...cache };
}

/** 端口校验：只收 1024–65535 的整数，错了报人话（设置页直接把这句话显示出来）。 */
export function normalizeProxyPort(value: unknown): number {
	const raw = typeof value === 'string' ? value.trim() : value;
	if (raw === '' || raw === undefined || raw === null) throw new Error('端口不能为空');
	const parsed = Number(raw);
	if (!Number.isInteger(parsed)) throw new Error(`端口必须是整数：${String(value)}`);
	if (parsed < PREVIEW_PROXY_MIN_PORT || parsed > PREVIEW_PROXY_MAX_PORT)
		throw new Error(`端口要在 ${PREVIEW_PROXY_MIN_PORT}–${PREVIEW_PROXY_MAX_PORT} 之间`);
	return parsed;
}

/** origin 校验：空 = 不覆盖（按请求现算）；否则必须是 http/https 绝对地址，去掉尾部斜杠。 */
export function normalizeProxyOrigin(value: unknown): string | undefined {
	const raw = typeof value === 'string' ? value.trim() : '';
	if (!raw) return undefined;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`外部地址不是合法 URL：${raw}`);
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('外部地址只支持 http/https');
	return url.toString().replace(/\/+$/, '');
}

export async function savePreviewProxyConfig(input: {
	port?: unknown;
	origin?: unknown;
}): Promise<PreviewProxyConfig> {
	const config: PreviewProxyConfig = {};
	if (input.port !== undefined) config.port = normalizeProxyPort(input.port);
	const origin = normalizeProxyOrigin(input.origin);
	if (origin) config.origin = origin;
	cache = config;
	await mkdir(RUNTIME_DIR, { recursive: true });
	await writeFile(PREVIEW_PROXY_CONFIG_FILE, JSON.stringify(config, null, 2) + '\n');
	return { ...config };
}
