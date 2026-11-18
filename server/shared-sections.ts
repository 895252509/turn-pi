/**
 * 共享提示词段：全局一份，所有 agent 都可以勾选。
 *
 * 为什么和卡自定义段分开：卡里的 `sectionTexts` 只影响自己（fork 复制、各自漂移）；
 * 共享段定义一次、所有勾选它的卡共用同一份正文，改文案只有一个入口。
 * 代价是改一次会影响多张卡 —— 所以只允许在「共享段管理」弹窗里改，提示词段列表下只读。
 *
 * 落盘：`<runtime>/prompt-sections.json`（`{ version: 1, sections: { name: text } }`）。
 * 启动时由 `initSharedSections()` 读盘并注册进 `agent-spec` 的 `SECTIONS`；
 * 保存/删除在这个模块里原子写（`.tmp` + rename），并把上一版留成 `.bak`。
 *
 * 名字仍然受 SDK 约束；内置段（`docs` / `agent`）和会话事实段（`worktree`）不能占用，
 * 否则「注册表里原本有什么」就取决于用户改过什么文件了。
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
	BUILTIN_SECTION_NAMES,
	SECTION_NAME_RE,
	SESSION_FACT_SECTIONS,
	registerSharedSection,
	unregisterSharedSection,
} from './agent-spec.ts';

const RUNTIME_DIR = resolve(process.env.PI_RUNTIME_DIR ?? join(import.meta.dirname ?? '.', '..', 'runtime'));
export const SHARED_SECTIONS_FILE = resolve(
	process.env.PI_PROMPT_SECTIONS_FILE ?? join(RUNTIME_DIR, 'prompt-sections.json'),
);

/** 单段上限：足够写清一套口径，又不至于让管理弹窗本身变成一篇文章。 */
export const SHARED_SECTION_MAX = 20_000;
/** 共享段数量上限：再多就不适合全局共享了，应该拆成卡自定义段。 */
export const SHARED_SECTION_COUNT_MAX = 50;

export interface SharedSection {
	name: string;
	text: string;
	chars: number;
}

let cache: Record<string, string> = {};
let initialized = false;
let queue: Promise<void> = Promise.resolve();

function sectionError(code: string, message: string): Error {
	return Object.assign(new Error(message), { code });
}

function normalizeName(raw: unknown): string {
	const name = String(raw ?? '').trim();
	if (!SECTION_NAME_RE.test(name) || name === 'preamble') {
		throw sectionError('E_NAME', '段名不合法：小写字母开头，只能有小写字母、数字、- 和 _');
	}
	if ((SESSION_FACT_SECTIONS as readonly string[]).includes(name)) {
		throw sectionError('E_NAME', `${name} 由会话事实自动注入，不能做成共享段`);
	}
	if (BUILTIN_SECTION_NAMES.includes(name)) {
		throw sectionError('E_NAME', `${name} 是内置段，不能占用共享段名`);
	}
	return name;
}

function normalizeText(raw: unknown): string {
	const text = String(raw ?? '').replace(/\r\n/g, '\n').trim();
	if (!text) throw sectionError('E_EMPTY', '共享段正文不能为空');
	if (text.length > SHARED_SECTION_MAX) {
		throw sectionError('E_LONG', `共享段超过 ${SHARED_SECTION_MAX} 字符（当前 ${text.length}）；拆成两段或精简正文`);
	}
	return text;
}

function apply(name: string): void {
	registerSharedSection(name, cache[name]);
}

/** 启动时读盘；文件不存在是正常状态，坏文件不拖垮服务（只丢这一次的共享段）。 */
export async function initSharedSections(): Promise<void> {
	if (initialized) return;
	initialized = true;
	let raw: string;
	try {
		raw = await readFile(SHARED_SECTIONS_FILE, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
			process.stderr.write(
				`[sections] 共享段读取失败：${error instanceof Error ? error.message : String(error)}\n`,
			);
		}
		return;
	}
	let parsed: any;
	try {
		parsed = JSON.parse(raw);
	} catch {
		process.stderr.write(`[sections] 共享段文件不是合法 JSON：${SHARED_SECTIONS_FILE}，本次按空处理\n`);
		return;
	}
	const source = parsed?.version === 1 && parsed?.sections && typeof parsed.sections === 'object'
		? parsed.sections
		: parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? parsed
			: {};
	const next: Record<string, string> = {};
	for (const [name, text] of Object.entries(source as Record<string, unknown>)) {
		try {
			if (Object.keys(next).length >= SHARED_SECTION_COUNT_MAX) break;
			const key = normalizeName(name);
			next[key] = normalizeText(text);
		} catch {
			/* 单条坏了跳过，不让一条脏数据丢掉整份共享段 */
		}
	}
	cache = next;
	for (const name of Object.keys(cache)) apply(name);
	if (Object.keys(cache).length) {
		process.stdout.write(`[sections] 共享段 ${Object.keys(cache).length} 个：${Object.keys(cache).join(', ')}\n`);
	}
}

function persist(): Promise<void> {
	const snapshot = JSON.stringify({ version: 1, sections: cache }, null, 2) + '\n';
	const work = async () => {
		await mkdir(dirname(SHARED_SECTIONS_FILE), { recursive: true });
		try {
			const old = await readFile(SHARED_SECTIONS_FILE, 'utf8');
			await writeFile(`${SHARED_SECTIONS_FILE}.bak`, old, 'utf8');
		} catch {
			/* 第一次写，没有上一版 */
		}
		const tmp = `${SHARED_SECTIONS_FILE}.tmp-${process.pid}-${Date.now()}`;
		try {
			await writeFile(tmp, snapshot, 'utf8');
			await rename(tmp, SHARED_SECTIONS_FILE);
		} catch (error) {
			await unlink(tmp).catch(() => undefined);
			throw error;
		}
	};
	const next = queue.then(work, work);
	queue = next.catch(() => undefined);
	return next;
}

export function listSharedSections(): SharedSection[] {
	return Object.entries(cache)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, text]) => ({ name, text, chars: text.length }));
}

export function isSharedSectionName(name: string): boolean {
	return Object.prototype.hasOwnProperty.call(cache, name);
}

/** 保存（新增或覆盖）：先更新内存 + 注册表，再落盘；落盘失败回滚内存。 */
export async function saveSharedSection(name: unknown, text: unknown): Promise<SharedSection> {
	const id = normalizeName(name);
	const body = normalizeText(text);
	if (!cache[id] && Object.keys(cache).length >= SHARED_SECTION_COUNT_MAX) {
		throw sectionError('E_COUNT', `共享段最多 ${SHARED_SECTION_COUNT_MAX} 个；先删掉不用的`);
	}
	const previous = cache[id];
	cache = { ...cache, [id]: body };
	apply(id);
	try {
		await persist();
	} catch (error) {
		if (previous === undefined) delete cache[id];
		else cache[id] = previous;
		if (previous === undefined) unregisterSharedSection(id);
		else apply(id);
		throw error;
	}
	return { name: id, text: body, chars: body.length };
}

/** 删除共享段；调用方负责检查是否还有卡在用（删除后那些卡会变成未注册段）。 */
export async function deleteSharedSection(name: unknown): Promise<void> {
	const id = String(name ?? '').trim();
	if (!isSharedSectionName(id)) throw sectionError('E_NOT_FOUND', `共享段不存在：${id || '(空)'}`);
	const previous = cache[id];
	delete cache[id];
	unregisterSharedSection(id);
	try {
		await persist();
	} catch (error) {
		cache[id] = previous;
		apply(id);
		throw error;
	}
}
