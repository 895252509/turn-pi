/**
 * @ 预览页标定的纯文本 token（web-mark 引用）。
 *
 * 用户标定页面元素后，把「页面身份 + 选择器 + outerHTML 摘要 + 评语」编进 token：
 *
 *   @[标定 · index.html #btn](web-mark:%7B...json...%7D)
 *
 * 载荷整体 URI 编码（JSON 里的括号/空格都不会破坏 token 语法），
 * 标题只是给人看的；服务端按 kind='web-mark' 展开为参考材料。
 */
import type { PromptReference, WebMarkReference } from '@/lib/input-trigger/types';
import { MAX_FILE_REFERENCES, parseFileReferences } from './file';

export const MAX_WEB_MARK_REFERENCES = 4;

const TOKEN = /@\[((?:\\.|[^\]])*)\]\(web-mark:([^()\s]+)\)/gu;

function escapeTitle(title: string): string {
	return title.replace(/\s+/gu, ' ').replace(/\\/gu, '\\\\').replace(/\]/gu, '\\]');
}

/** 菜单/输入框里展示的短标题：`标定 · 路径 #selector`。 */
export function webMarkReferenceLabel(ref: { path: string; selector: string }): string {
	const path = String(ref.path ?? '').replace(/\\/g, '/');
	const selector = String(ref.selector ?? '').slice(0, 60);
	return `标定 · ${path}${selector ? ` #${selector}` : ''}`;
}

/** 生成可插入 textarea 的标定 token。 */
export function formatWebMarkReference(ref: WebMarkReference): string {
	const root = String(ref.root ?? '').trim();
	const path = String(ref.path ?? '').trim();
	const selector = String(ref.selector ?? '').trim();
	if (!root || !path || !selector) throw new Error('标定引用缺少 root / path / selector');
	const payload = {
		root,
		path,
		selector,
		...(ref.html ? { html: String(ref.html).slice(0, 400) } : {}),
		...(ref.text ? { text: String(ref.text).slice(0, 200) } : {}),
		...(ref.note ? { note: String(ref.note).slice(0, 500) } : {}),
	};
	const title = escapeTitle(webMarkReferenceLabel({ path, selector }));
	return `@[${title}](web-mark:${encodeURIComponent(JSON.stringify(payload))})`;
}

/** 从草稿中解析标定 token。 */
export function parseWebMarkReferences(text: string): WebMarkReference[] {
	const refs: WebMarkReference[] = [];
	for (const match of text.matchAll(TOKEN)) {
		let payload: any;
		try {
			payload = JSON.parse(decodeURIComponent(match[2] ?? ''));
		} catch {
			continue;
		}
		if (!payload || typeof payload !== 'object') continue;
		const root = typeof payload.root === 'string' ? payload.root : '';
		const path = typeof payload.path === 'string' ? payload.path : '';
		const selector = typeof payload.selector === 'string' ? payload.selector : '';
		if (!root || !path || !selector) continue;
		refs.push({
			kind: 'web-mark',
			root,
			path,
			selector,
			...(typeof payload.html === 'string' ? { html: payload.html.slice(0, 400) } : {}),
			...(typeof payload.text === 'string' ? { text: payload.text.slice(0, 200) } : {}),
			...(typeof payload.note === 'string' ? { note: payload.note.slice(0, 500) } : {}),
		});
		if (refs.length >= MAX_WEB_MARK_REFERENCES) break;
	}
	return refs;
}