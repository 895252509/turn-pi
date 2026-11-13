/**
 * 一轮里 `edit` 调用的 patch：按文件归组，供轮末卡片和右栏 diff 页共用。
 *
 * 只覆盖 edit —— write / bash 改的文件没有 patch，这是 A 版明确的边界；
 * 想要“整轮净 diff”需要快照基线（B 版）。
 */

import { diffPathKey, parsePatch, patchPaths } from './diff';
import type { Item, ToolRow } from './types';

export type TurnItem = Extract<Item, { kind: 'turn' }>;

/**
 * 这些工具的 patch 已经被轮末「本轮编辑」卡片收走了，工具行里不用再画一遍 diff。
 *
 * 只列 edit：write / bash 的改动不在汇总卡片里，所以它们的 patch 仍然留在工具行。
 */
export function patchInTurnEdits(name: string | undefined): boolean {
	return name === 'edit';
}

export interface EditGroup {
	path: string;
	/** 打开文件用的原始路径：可能保留开头的 `/`（Pi 的 edit patch 常是绝对路径）。 */
	openPath: string;
	patches: string[];
	additions: number;
	deletions: number;
}

/** edit 工具参数里的 path；args 可能被截断，JSON.parse 失败时退回正则。 */
export function toolPathOf(tool: ToolRow): string | undefined {
	if (!tool.args) return undefined;
	try {
		const parsed = JSON.parse(tool.args);
		if (parsed && typeof parsed.path === 'string' && parsed.path.trim()) return parsed.path.trim();
	} catch {
		/* 截断的 JSON：继续用正则兜底 */
	}
	const match = /"path"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(tool.args);
	if (!match) return undefined;
	try {
		return JSON.parse(`"${match[1]}"`);
	} catch {
		return match[1];
	}
}

/**
 * 一个 edit patch 的解析结果按 tool 对象缓存：流式输出时正文每个 token
 * 都会重建 turn，但工具对象引用不变，没必要反复解析同一段 patch。
 */
const editMetaCache = new WeakMap<
	ToolRow,
	{ path: string; openPath: string; additions: number; deletions: number } | null
>();

function editMeta(tool: ToolRow): { path: string; openPath: string; additions: number; deletions: number } | null {
	if (editMetaCache.has(tool)) return editMetaCache.get(tool) ?? null;
	if (tool.name !== 'edit' || !tool.patch?.trim()) {
		editMetaCache.set(tool, null);
		return null;
	}
	const parsed = parsePatch(tool.patch);
	if (!parsed.files.length) {
		editMetaCache.set(tool, null);
		return null;
	}
	const path = diffPathKey(patchPaths(tool.patch)[0] ?? toolPathOf(tool) ?? '（未知文件）');
	// diffPathKey 会去掉开头的 `/`，拿它去打开文件会把 root 前缀再拼一遍；
	// 这里把 patch 头里的原始路径留一份，打开时优先按它解析。
	const rawPath = parsed.files[0]?.newPath ?? parsed.files[0]?.oldPath ?? toolPathOf(tool) ?? '';
	const openPath = rawPath.replace(/\\/g, '/') || path;
	const meta = path ? { path, openPath, additions: parsed.additions, deletions: parsed.deletions } : null;
	editMetaCache.set(tool, meta);
	return meta;
}

/** 同一个 turn 的归组结果：工具对象不变时直接复用，避免每次渲染重新遍历。 */
const groupCache = new WeakMap<TurnItem, EditGroup[]>();

export function turnEditGroups(turn: TurnItem): EditGroup[] {
	const cached = groupCache.get(turn);
	if (cached) return cached;

	const groups = new Map<string, EditGroup>();
	for (const part of turn.parts) {
		if (part.kind !== 'tools') continue;
		for (const tool of part.tools) {
			const meta = editMeta(tool);
			if (!meta || !tool.patch) continue;
			const group =
				groups.get(meta.path) ??
				{ path: meta.path, openPath: meta.openPath, patches: [], additions: 0, deletions: 0 };
			group.patches.push(tool.patch);
			group.additions += meta.additions;
			group.deletions += meta.deletions;
			groups.set(meta.path, group);
		}
	}
	const sorted = [...groups.values()].sort((a, b) => a.path.localeCompare(b.path));
	groupCache.set(turn, sorted);
	return sorted;
}

/** 轮次号：实时轮次要等 settled 之后才有 stats；历史折叠轮次用 historyStats。 */
export function turnNumberOf(turn: TurnItem): number | undefined {
	return turn.stats?.turns ?? turn.historyStats?.turns;
}

/**
 * 右栏 diff tab 只存描述符，不把 patch 写进 localStorage：patch 可能很大，
 * 而且刷新后还能从会话历史里按轮次还原。这里先存一份内存副本，
 * 保证流式期间（历史里还没有这一轮）点开也能立刻看到。
 */
const patchCache = new Map<string, string[]>();
const PATCH_CACHE_LIMIT = 20;

export function rememberTurnPatches(tabId: string, patches: string[]) {
	patchCache.delete(tabId);
	patchCache.set(tabId, patches);
	while (patchCache.size > PATCH_CACHE_LIMIT) {
		const oldest = patchCache.keys().next().value;
		if (oldest === undefined) break;
		patchCache.delete(oldest);
	}
}

export function cachedTurnPatches(tabId: string): string[] | undefined {
	return patchCache.get(tabId);
}

/** 路径比较：编辑参数可能是 `/workspace/foo.ts`，右栏 tab 里是 `foo.ts`。 */
export function sameFilePath(left: string, right: string): boolean {
	const a = diffPathKey(left);
	const b = diffPathKey(right);
	if (!a || !b) return false;
	return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}
