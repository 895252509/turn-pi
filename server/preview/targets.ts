/**
 * 预览代理目标：用户能在面板里显式配置的、允许经 server 代理访问的页面来源。
 *
 * 为什么要有这一层：URL 代理本质是一个「受控转发器」，如果 agent（或任何调用方）
 * 能对代理传任意 URL，它就成了 SSRF 放大器。所以目标必须来自用户的显式配置，
 * agent 侧工具只接受「已打开的预览会话 id」，不接触 URL 本身。
 *
 * 存储：RUNTIME_DIR/preview-targets.json，与 git-repos.json 同级的机器状态。
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RUNTIME_DIR } from '../paths.ts';

export interface PreviewTarget {
	id: string;
	/** 面板上显示的名字。 */
	label: string;
	/** 目标根地址，如 http://192.168.1.10:8080/ —— 只收 http/https。 */
	baseUrl: string;
	/** 绑定凭据名（credentials 存储里的 name）：转发时按 kind 注入，明文不出 server。 */
	credential?: string;
	/** 自签证书等 TLS 问题按目标放开，不做全局开关。 */
	insecure?: boolean;
	createdAt: number;
}

export interface PreviewTargetInput {
	id?: string;
	label?: unknown;
	baseUrl?: unknown;
	credential?: unknown;
	insecure?: unknown;
}

const TARGETS_FILE = join(RUNTIME_DIR, 'preview-targets.json');

let cache: PreviewTarget[] | undefined;

async function load(): Promise<PreviewTarget[]> {
	if (cache) return cache;
	try {
		cache = JSON.parse(await readFile(TARGETS_FILE, 'utf8')) as PreviewTarget[];
		if (!Array.isArray(cache)) cache = [];
	} catch {
		cache = [];
	}
	return cache;
}

async function save(records: PreviewTarget[]): Promise<void> {
	cache = records;
	await mkdir(RUNTIME_DIR, { recursive: true });
	await writeFile(TARGETS_FILE, JSON.stringify(records, null, 2) + '\n');
}

function text(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

function normalizeBaseUrl(value: unknown): string {
	const raw = text(value);
	if (!raw) throw new Error('预览目标需要 baseUrl');
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`baseUrl 不是合法 URL：${raw}`);
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new Error('baseUrl 只支持 http/https');
	}
	// 统一去掉尾部斜杠，转发时自己拼。
	return url.toString().replace(/\/+$/, '');
}

export async function listPreviewTargets(): Promise<PreviewTarget[]> {
	const records = await load();
	return records.map((record) => ({ ...record }));
}

export async function getPreviewTarget(id: string): Promise<PreviewTarget | undefined> {
	const records = await load();
	const record = records.find((item) => item.id === id);
	return record ? { ...record } : undefined;
}

export async function savePreviewTarget(input: PreviewTargetInput): Promise<PreviewTarget> {
	const records = await load();
	const baseUrl = normalizeBaseUrl(input.baseUrl);
	const label = text(input.label) || baseUrl;
	const id = text(input.id) || `pt_${randomBytes(6).toString('base64url')}`;
	const existing = records.find((item) => item.id === id);
	const credential = text(input.credential) || undefined;
	const insecure = input.insecure === true;
	const record: PreviewTarget = {
		id,
		label,
		baseUrl,
		...(credential ? { credential } : {}),
		...(insecure ? { insecure: true } : {}),
		createdAt: existing?.createdAt ?? Date.now(),
	};
	const next = existing ? records.map((item) => (item.id === id ? record : item)) : [...records, record];
	await save(next);
	return { ...record };
}

export async function deletePreviewTarget(id: string): Promise<boolean> {
	const records = await load();
	const next = records.filter((item) => item.id !== id);
	if (next.length === records.length) return false;
	await save(next);
	return true;
}

/** 测试钩子：清掉内存缓存，让下一次 load 重新读盘。 */
export function resetPreviewTargetCache(): void {
	cache = undefined;
}