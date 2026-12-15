/**
 * 右栏（Right Panel）的 tab 模型、Guide 注册表与 localStorage 持久化。
 *
 * 这里只放纯数据/纯函数，React 组件和 Zustand store 都依赖它，避免循环引用。
 * 设计见 docs/known-issues.md（面板设计摘要）。
 */

import { storage } from './api';
import { PANEL_NARROW_DEFAULT, WIDE_MIN_WIDTH, clampPanelWidthFor, panelMaxWidthFor } from './layout';
import { normalizeWorkspacePath, pathForWorkspace } from './workspacePath';

export { normalizeWorkspacePath, pathForWorkspace };

export const PANEL_STORAGE_KEY = 'turnpi-panel-v1';
export const PANEL_WIDTH_KEY = 'turnpi-panel-width';

export const PANEL_DEFAULT_WIDTH = 460;
export const PANEL_MIN_WIDTH = 320;
/** 硬上限：实际能拖到的宽度还要受"聊天区至少留 PANEL_MIN_CHAT_WIDTH"约束 */
export const PANEL_MAX_WIDTH = 1600;

export type FileKind =
	| 'markdown'
	| 'text'
	| 'html'
	| 'image'
	| 'svg'
	| 'pdf'
	| 'binary'
	| 'unknown';

export interface PanelTabSpec {
	kind: 'files' | 'file' | 'guide' | 'search' | 'proxy';
	path?: string;
	root?: string;
	line?: number;
	/** proxy tab 的目标 id（见 server/preview/targets.ts）。 */
	targetId?: string;
}

export type DiffTab = {
	id: `diff:${string}`;
	kind: 'diff';
	source: DiffSource;
	nav: number;
};

export type PanelTab =
	| { id: 'guide'; kind: 'guide' }
	| { id: 'files'; kind: 'files' }
	| { id: 'search'; kind: 'search' }
	| {
			id: `file:${string}`;
			kind: 'file';
			root: string;
			path: string;
			line?: number;
			nav: number;
	  }
	| {
			id: `proxy:${string}`;
			kind: 'proxy';
			/** 缺省为「选择器」形态：展示目标列表 + 新建表单。 */
			targetId?: string;
			/** 目标内的路径（缺省为根）；只影响 iframe 地址，不参与身份去重。 */
			path?: string;
			nav: number;
	  }
	| DiffTab;

/**
 * 右栏 diff 的三个来源：
 * - `commit` / `worktree`：一次提交里的文件，或工作区（HEAD → 磁盘）里的文件。
 *   `rel` 是仓库相对工作区根的路径（根仓库为空）；`path` 是仓库内相对路径。
 * - `turn`：一轮里 `edit` 调用的 patch，`path` 是 root 内相对路径。
 *   patch 本身不持久化，打开时从内存或会话历史里还原。
 */
export type DiffSource =
	| { kind: 'commit'; root: string; rel: string; sha: string; path?: string }
	| { kind: 'worktree'; root: string; rel: string; path: string }
	| { kind: 'turn'; sessionId: string; root: string; path: string; turn: number };

export interface GuideEntry {
	id: string;
	title: string;
	description?: string;
	icon: 'files' | 'search' | 'proxy';
	order: number;
	badge?: number;
	multiple?: boolean;
	open: () => PanelTabSpec;
}

export const GUIDE_ENTRIES: GuideEntry[] = [
	{
		id: 'files',
		title: '文件',
		description: '浏览工作区文件',
		icon: 'files',
		order: 10,
		open: () => ({ kind: 'files' }),
	},
	{
		id: 'search',
		title: '检索',
		description: '本轮联网搜索的来源',
		icon: 'search',
		order: 15,
		open: () => ({ kind: 'search' }),
	},
	{
		id: 'proxy',
		title: '网页代理',
		description: '把自部署的页面接进预览，可交互、可标定',
		icon: 'proxy',
		order: 20,
		open: () => ({ kind: 'proxy' }),
	},
];

export function guideEntry(id: string): GuideEntry | undefined {
	return GUIDE_ENTRIES.find((entry) => entry.id === id);
}

export function createGuideTab(): PanelTab {
	return { id: 'guide', kind: 'guide' };
}

export function fileTabId(root: string, path: string): `file:${string}` {
	return `file:${root}:${path}`;
}

/** proxy tab 身份：按目标去重（同一目标重复打开只切 tab）；无目标 = 选择器单例。 */
export function proxyTabId(targetId?: string): `proxy:${string}` {
	const clean = String(targetId ?? '').trim();
	return clean ? `proxy:${clean}` : 'proxy:new';
}

/** diff tab 身份：来源 + 仓库 + sha/path；同一文件重复打开只切 tab。 */
export function diffTabId(source: DiffSource): `diff:${string}` {
	if (source.kind === 'turn') {
		return `diff:turn:${source.sessionId}:${source.root}:${source.turn}:${source.path}`;
	}
	return `diff:${source.kind}:${source.root}:${source.rel}:${
		source.kind === 'commit' ? source.sha : ''
	}:${source.path ?? ''}`;
}

/** tab 标题：文件名；整次提交退回 `提交 <短 sha>`。 */
export function diffTabTitle(source: DiffSource): string {
	if (source.path) return basename(source.path);
	if (source.kind === 'commit') return `提交 ${source.sha.slice(0, 7)}`;
	return '工作区改动';
}

export function diffTabTooltip(source: DiffSource): string {
	if (source.kind === 'turn') {
		const scope = source.turn > 0 ? `第 ${source.turn} 轮` : '本轮';
		return `${scope} edit 改动（调用级，不是净 diff）\n${source.root}:${source.path}`;
	}
	const repo = source.rel || '工作区根仓库';
	const scope = source.kind === 'commit' ? `提交 ${source.sha}` : '工作区（HEAD → 磁盘）';
	return `${scope}${source.path ? ` · ${source.path}` : ''}\n${repo}`;
}

export function createDiffTab(source: DiffSource): DiffTab {
	return { id: diffTabId(source), kind: 'diff', source, nav: 1 };
}

/** tab 实例化；文件 tab 需要 root + path */
export function createPanelTab(spec: PanelTabSpec): PanelTab {
	if (spec.kind === 'guide') return createGuideTab();
	if (spec.kind === 'files') return { id: 'files', kind: 'files' };
	if (spec.kind === 'search') return { id: 'search', kind: 'search' };
	if (spec.kind === 'proxy') {
		const targetId = String(spec.targetId ?? '').trim();
		return {
			id: proxyTabId(targetId || undefined),
			kind: 'proxy',
			...(targetId ? { targetId } : {}),
			...(spec.path ? { path: spec.path } : {}),
			nav: 1,
		};
	}
	const root = spec.root || 'workspace';
	const path = normalizeWorkspacePath(spec.path ?? '') ?? '';
	return {
		id: fileTabId(root, path),
		kind: 'file',
		root,
		path,
		line: positiveLine(spec.line),
		nav: 1,
	};
}

/** files 是单例；文件按 root + path 去重；proxy 按 targetId 去重 */
export function sameTabKind(tab: PanelTab, spec: PanelTabSpec): boolean {
	if (tab.kind !== spec.kind) return false;
	if (tab.kind === 'proxy') return (tab.targetId ?? '') === String(spec.targetId ?? '').trim();
	if (tab.kind !== 'file') return true;
	const root = spec.root || 'workspace';
	const path = normalizeWorkspacePath(spec.path ?? '');
	return tab.root === root && tab.path === path;
}

function positiveLine(line: number | undefined): number | undefined {
	const value = Number(line);
	return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

export function basename(path: string): string {
	const clean = path.replace(/\/+$/, '');
	const index = clean.lastIndexOf('/');
	return index >= 0 ? clean.slice(index + 1) : clean;
}

export function dirname(path: string): string {
	const clean = path.replace(/\/+$/, '');
	const index = clean.lastIndexOf('/');
	return index > 0 ? clean.slice(0, index) : '';
}

/** 在 markdown/文本里把相对路径解析到工作区；越界返回 null。 */
export function resolveRelativePath(baseDir: string, href: string): string | null {
	const raw = String(href ?? '').trim();
	if (!raw) return null;
	if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(raw)) return null;
	const withoutSuffix = raw.split(/[?#]/, 1)[0];
	let decoded = withoutSuffix;
	try {
		decoded = decodeURIComponent(withoutSuffix);
	} catch {
		/* 保留原样，交给 normalize 判断 */
	}
	const joined = decoded.startsWith('/')
		? decoded.replace(/^\/+/, '')
		: `${baseDir ? `${baseDir}/` : ''}${decoded}`;
	return normalizeWorkspacePath(joined);
}

export interface PanelState {
	visible: boolean;
	width: number | null;
	tabs: PanelTab[];
	activeTabId: string;
}

function isMobileViewport(): boolean {
	return typeof window !== 'undefined' && window.matchMedia('(max-width: 980px)').matches;
}

function validTab(raw: any): PanelTab | null {
	if (!raw || typeof raw !== 'object') return null;
	if (raw.kind === 'guide') return createGuideTab();
	if (raw.kind === 'files') return { id: 'files', kind: 'files' };
	if (raw.kind === 'search') return { id: 'search', kind: 'search' };
	if (raw.kind === 'proxy') {
		const targetId = typeof raw.targetId === 'string' ? raw.targetId.trim() : '';
		const path = typeof raw.path === 'string' && raw.path.trim() ? raw.path.trim() : undefined;
		return {
			id: proxyTabId(targetId || undefined),
			kind: 'proxy',
			...(targetId ? { targetId } : {}),
			...(path ? { path } : {}),
			nav: Number.isFinite(Number(raw.nav)) ? Math.max(1, Math.floor(Number(raw.nav))) : 1,
		};
	}
	if (raw.kind === 'file') {
		const root = typeof raw.root === 'string' && raw.root ? raw.root : 'workspace';
		const path = normalizeWorkspacePath(typeof raw.path === 'string' ? raw.path : '');
		if (path == null) return null;
		return {
			id: fileTabId(root, path),
			kind: 'file',
			root,
			path,
			line: positiveLine(raw.line),
			nav: Number.isFinite(Number(raw.nav)) ? Math.max(1, Math.floor(Number(raw.nav))) : 1,
		};
	}
	if (raw.kind === 'diff') {
		const source = raw.source;
		if (
			!source ||
			typeof source !== 'object' ||
			(source.kind !== 'commit' && source.kind !== 'worktree' && source.kind !== 'turn')
		)
			return null;
		const root = typeof source.root === 'string' && source.root ? source.root : 'workspace';
		const path = normalizeWorkspacePath(typeof source.path === 'string' ? source.path : '');
		if (path == null) return null;
		if (source.kind === 'turn') {
			const sessionId = typeof source.sessionId === 'string' ? source.sessionId.trim() : '';
			const turn = Math.floor(Number(source.turn));
			if (!sessionId || !path || !Number.isFinite(turn) || turn < 1) return null;
			const tab = createDiffTab({ kind: 'turn', sessionId, root, path, turn });
			return { ...tab, nav: Number.isFinite(Number(raw.nav)) ? Math.max(1, Math.floor(Number(raw.nav))) : 1 };
		}
		const rel = normalizeWorkspacePath(typeof source.rel === 'string' ? source.rel : '');
		if (rel == null) return null;
		if (source.kind === 'commit') {
			const sha = String(source.sha ?? '').trim();
			if (!/^[0-9a-f]{4,40}$/i.test(sha)) return null;
			const tab = createDiffTab({ kind: 'commit', root, rel, sha, ...(path ? { path } : {}) });
			return { ...tab, nav: Number.isFinite(Number(raw.nav)) ? Math.max(1, Math.floor(Number(raw.nav))) : 1 };
		}
		if (!path) return null;
		const tab = createDiffTab({ kind: 'worktree', root, rel, path });
		return { ...tab, nav: Number.isFinite(Number(raw.nav)) ? Math.max(1, Math.floor(Number(raw.nav))) : 1 };
	}
	return null;
}

/** 读取持久化状态；坏数据/未知 kind 全部丢弃。 */
export function loadPanelState(): PanelState {
	const fallbackTabs = [createGuideTab()];
	let parsed: any = null;
	const raw = storage.get(PANEL_STORAGE_KEY);
	if (raw) {
		try {
			parsed = JSON.parse(raw);
		} catch {
			parsed = null;
		}
	}

	const tabs: PanelTab[] = [];
	const seen = new Set<string>();
	for (const item of Array.isArray(parsed?.tabs) ? parsed.tabs : []) {
		const tab = validTab(item);
		if (!tab || seen.has(tab.id)) continue;
		seen.add(tab.id);
		tabs.push(tab);
	}
	if (!tabs.length) tabs.push(...fallbackTabs);

	const active = typeof parsed?.activeTabId === 'string' ? parsed.activeTabId : '';
	const activeTabId = tabs.some((tab) => tab.id === active) ? active : tabs[0].id;

	const legacyWidth = storage.get(PANEL_WIDTH_KEY);
	const hasWidth = parsed && Object.prototype.hasOwnProperty.call(parsed, 'width');
	const widthValue = Number(hasWidth ? parsed.width : legacyWidth);
	const width =
		hasWidth && parsed?.width == null
			? null
			: Number.isFinite(widthValue) && widthValue > 0
				? Math.round(widthValue)
				: null;

	// 移动端强制从关闭态开始；桌面端恢复上次 visible
	return {
		visible: isMobileViewport() ? false : parsed?.visible !== false,
		width,
		tabs,
		activeTabId,
	};
}

export function savePanelState(state: PanelState) {
	storage.set(
		PANEL_STORAGE_KEY,
		JSON.stringify({
			visible: state.visible,
			width: state.width,
			tabs: state.tabs,
			activeTabId: state.activeTabId,
		}),
	);
	if (state.width != null) storage.set(PANEL_WIDTH_KEY, String(state.width));
	else storage.remove(PANEL_WIDTH_KEY);
}

/** 当前视口下右栏最宽能到多少（reservedLeft = 模块 rail + 上下文列占掉的宽度） */
export function panelMaxWidth(reservedLeft = 0): number {
	const viewport = typeof window === 'undefined' ? WIDE_MIN_WIDTH : window.innerWidth;
	return panelMaxWidthFor(viewport, reservedLeft, PANEL_MIN_WIDTH, PANEL_MAX_WIDTH);
}

export function clampPanelWidth(value: number, reservedLeft = 0): number {
	const viewport = typeof window === 'undefined' ? WIDE_MIN_WIDTH : window.innerWidth;
	return clampPanelWidthFor(viewport, value, PANEL_MIN_WIDTH, PANEL_MAX_WIDTH, reservedLeft);
}

/** 没拖过时的默认宽度：<1440 是 400（与 splitter.css 的 --panel-w 一致），宽屏 460 */
export function currentPanelWidth(width: number | null): number {
	if (width != null) return width;
	const viewport = typeof window === 'undefined' ? WIDE_MIN_WIDTH : window.innerWidth;
	return viewport >= WIDE_MIN_WIDTH ? PANEL_DEFAULT_WIDTH : PANEL_NARROW_DEFAULT;
}
