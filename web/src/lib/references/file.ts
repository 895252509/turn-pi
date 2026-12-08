/**
 * @ 文件引用的纯文本 token。
 *
 * textarea 里没有富文本层，所以把右栏文件身份（root + 相对路径）和行范围
 * 直接写进 token，复制、粘贴、编辑后仍然能解析：
 *
 *   @[src/app.ts](file:workspace/src/app.ts)
 *   @[src/app.ts:12](file:workspace/src/app.ts#L12)
 *   @[demo · src/app.ts:1-4](file:workspace/src/app.ts#L1-L4)
 *
 * 标题只是给人看的；`demo` 这类符号名放在标题里，行范围放在 `#L` 片段里。
 * 服务端按 root + path 读取内容，符号名只用于帮助模型定位，不参与路径解析。
 */
import type { FileReference, PromptReference } from '@/lib/input-trigger/types';
import { MAX_SESSION_REFERENCES, parseSessionReferences } from './session';
import { MAX_WEB_MARK_REFERENCES, parseWebMarkReferences } from './webmark';

export const MAX_FILE_REFERENCES = 8;

const TOKEN = /@\[((?:\\.|[^\]])*)\]\(file:([^/()\s#]+)\/([^()\s#]+)(?:#L(\d+)(?:-L?(\d+))?)?\)/gu;

function escapeTitle(title: string): string {
	return title.replace(/\s+/gu, ' ').replace(/\\/gu, '\\\\').replace(/\]/gu, '\\]');
}

function unescapeTitle(title: string): string {
	return title.replace(/\\([\\\]])/gu, '$1');
}

function encodeSegment(segment: string): string {
	return encodeURIComponent(segment).replace(/%3A/gi, ':');
}

function encodePath(path: string): string {
	return path
		.replace(/\\/g, '/')
		.replace(/^(?:\.\/)+/, '')
		.replace(/^\/+/, '')
		.split('/')
		.map(encodeSegment)
		.join('/');
}

function lineFragment(line?: number, endLine?: number): string {
	if (!Number.isSafeInteger(line) || Number(line) <= 0) return '';
	const start = Math.floor(Number(line));
	if (Number.isSafeInteger(endLine) && Number(endLine) > start) {
		return `#L${start}-L${Math.floor(Number(endLine))}`;
	}
	return `#L${start}`;
}

/** 菜单/输入框里展示的短标题；有符号名时放在最前面，便于一眼看出引用的是哪个方法。 */
export function fileReferenceLabel(ref: {
	path: string;
	line?: number;
	endLine?: number;
	symbol?: string;
}): string {
	const path = String(ref.path ?? '').replace(/\\/g, '/');
	const line = Number(ref.line);
	const endLine = Number(ref.endLine);
	let where = path;
	if (Number.isSafeInteger(line) && line > 0) {
		where =
			Number.isSafeInteger(endLine) && endLine > line
				? `${path}:${Math.floor(line)}-${Math.floor(endLine)}`
				: `${path}:${Math.floor(line)}`;
	}
	const symbol = String(ref.symbol ?? '').replace(/\s+/gu, ' ').trim();
	return symbol ? `${symbol} · ${where}` : where;
}

/** 生成可插入 textarea 的文件引用 token。 */
export function formatFileReference(ref: FileReference): string {
	const root = String(ref.root ?? '').trim();
	const path = String(ref.path ?? '').trim();
	if (!root || !path) throw new Error('文件引用缺少 root 或 path');
	const title = escapeTitle(fileReferenceLabel(ref));
	return `@[${title}](file:${encodeSegment(root)}/${encodePath(path)}${lineFragment(ref.line, ref.endLine)})`;
}

/** 从草稿中解析文件引用；按 root + path + 行范围去重。 */
export function parseFileReferences(text: string): FileReference[] {
	const seen = new Set<string>();
	const refs: FileReference[] = [];
	for (const match of text.matchAll(TOKEN)) {
		const root = match[2] ?? '';
		let path = match[3] ?? '';
		if (!root || !path) continue;
		try {
			path = path
				.split('/')
				.map((segment) => decodeURIComponent(segment))
				.join('/');
		} catch {
			continue;
		}
		if (!path || path.includes('\0')) continue;
		const lineRaw = match[4] === undefined ? undefined : Number(match[4]);
		const line = Number.isSafeInteger(lineRaw) && (lineRaw ?? 0) > 0 ? lineRaw : undefined;
		const endRaw = match[5] === undefined ? undefined : Number(match[5]);
		const endLine =
			line !== undefined && Number.isSafeInteger(endRaw) && (endRaw ?? 0) > line ? endRaw : undefined;
		const title = unescapeTitle(match[1] ?? '');
		const separator = title.indexOf(' · ');
		const symbol = (separator >= 0 ? title.slice(0, separator) : '').trim().slice(0, 120);
		const key = `${root}\0${path}\0${line ?? 0}\0${endLine ?? 0}`;
		if (seen.has(key)) continue;
		seen.add(key);
		refs.push({
			kind: 'file',
			root,
			path,
			...(line !== undefined ? { line } : {}),
			...(endLine !== undefined ? { endLine } : {}),
			// 标题是 “符号 · 路径:行”，没有符号时第一段就是路径，不重复塞给服务端。
			...(symbol && symbol !== fileReferenceLabel({ path, line, endLine }) ? { symbol } : {}),
		});
		if (refs.length >= MAX_FILE_REFERENCES) break;
	}
	return refs;
}

/** 从草稿里按出现顺序解析全部引用（会话 + 文件 + 标定）。 */
export function parseReferences(text: string): PromptReference[] {
	const refs: PromptReference[] = [];
	const seen = new Set<string>();
	let sessions = 0;
	let files = 0;
	let marks = 0;
	for (const match of text.matchAll(/@\[(?:\\.|[^\]])*\]\((?:session|file|web-mark):[^)]*\)/gu)) {
		const token = match[0];
		const parsed = [
			...parseSessionReferences(token),
			...parseFileReferences(token),
			...parseWebMarkReferences(token),
		];
		for (const ref of parsed) {
			if (ref.kind === 'session') {
				if (sessions >= MAX_SESSION_REFERENCES) continue;
			} else if (ref.kind === 'web-mark') {
				if (marks >= MAX_WEB_MARK_REFERENCES) continue;
			} else if (files >= MAX_FILE_REFERENCES) {
				continue;
			}
			const key =
				ref.kind === 'session'
					? `session\0${ref.id}\0${ref.turn ?? 0}`
					: ref.kind === 'web-mark'
						? `web-mark\0${ref.path}\0${ref.selector}`
						: `file\0${ref.root}\0${ref.path}\0${ref.line ?? 0}\0${ref.endLine ?? 0}`;
			if (seen.has(key)) continue;
			seen.add(key);
			refs.push(ref);
			if (ref.kind === 'session') sessions += 1;
			else if (ref.kind === 'web-mark') marks += 1;
			else files += 1;
		}
	}
	return refs;
}
