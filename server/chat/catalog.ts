/**
 * 会话目录与历史视图（从 engine/session.ts 搬出来的页面侧逻辑）。
 *
 * 回答的是「有哪些会话、叫什么、分叉成什么、历史怎么翻页」——页面要的视图，
 * 不是会话执行本身。放在 chat/ 下：它只读磁盘、不持有会话，也不发事件。
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { getSessionSnapshot, listSessionSnapshots } from '../session-snapshots.ts';
import { getWorkspace, defaultWorkspace, workspaceForCwd } from '../workspaces.ts';
import { getWorktree, worktreeForCwd } from '../worktrees.ts';
import { ARCHIVE_DIR, FAVORITES_DIR, SESSION_DIR } from '../paths.ts';
import { listModels } from '../model-runtime.ts';
import { historyFromEntries } from './history.ts';
import { readSessionEntries } from './session-meta.ts';
import { sessionClaimFor } from '../engine/claims.ts';

function favoritesPath(sessionId: string): string {
	return join(FAVORITES_DIR, `${String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
}

function archivePath(sessionId: string): string {
	return join(ARCHIVE_DIR, `${encodeURIComponent(String(sessionId))}.json`);
}

/** 归档是 UI 元数据：每个会话一个 marker 文件，避免全局列表并发写丢更新。 */
export interface ArchivedSessionRecord {
	sessionId: string;
	archivedAt: number;
}

export async function readArchivedSessionRecords(): Promise<Map<string, ArchivedSessionRecord>> {
	try {
		const names = await readdir(ARCHIVE_DIR);
		const records = new Map<string, ArchivedSessionRecord>();
		for (const name of names) {
			if (!name.endsWith('.json')) continue;
			let sessionId: string;
			try {
				sessionId = decodeURIComponent(name.slice(0, -'.json'.length));
			} catch {
				/* 忽略手工改坏的文件名 */
				continue;
			}
			let archivedAt = 0;
			try {
				const raw = JSON.parse(await readFile(join(ARCHIVE_DIR, name), 'utf8'));
				const at = Date.parse(String(raw?.archivedAt ?? ''));
				if (Number.isFinite(at) && at > 0) archivedAt = at;
				if (typeof raw?.sessionId === 'string' && raw.sessionId.trim()) sessionId = raw.sessionId.trim();
			} catch {
				/* marker 内容坏了也保留 id，宽限期按 0 算 */
			}
			records.set(sessionId, { sessionId, archivedAt });
		}
		return records;
	} catch {
		return new Map();
	}
}

export async function readArchivedSessionIds(): Promise<Set<string>> {
	try {
		const names = await readdir(ARCHIVE_DIR);
		const ids = new Set<string>();
		for (const name of names) {
			if (!name.endsWith('.json')) continue;
			try {
				ids.add(decodeURIComponent(name.slice(0, -'.json'.length)));
			} catch {
				/* 忽略手工改坏的文件名 */
			}
		}
		return ids;
	} catch {
		return new Set();
	}
}

/** 每轮收藏是 UI 元数据，放 session 旁边的 sidecar，不写进对话 JSONL。 */
export async function readFavorites(sessionId: string): Promise<number[]> {
	try {
		const raw = await readFile(favoritesPath(sessionId), 'utf8');
		const data = JSON.parse(raw);
		if (!Array.isArray(data?.turns)) return [];
		const turns: number[] = data.turns
			.map(Number)
			.filter((turn: number) => Number.isInteger(turn) && turn > 0);
		return [...new Set<number>(turns)].sort((a, b) => a - b);
	} catch {
		return [];
	}
}

export async function setFavoriteTurn(
	sessionId: string,
	turn: number,
	favorite: boolean,
): Promise<number[]> {
	const turns = new Set(await readFavorites(sessionId));
	if (favorite) turns.add(turn);
	else turns.delete(turn);
	const next = [...turns].sort((a, b) => a - b);
	await mkdir(FAVORITES_DIR, { recursive: true });
	await writeFile(
		favoritesPath(sessionId),
		JSON.stringify({ sessionId, turns: next, updatedAt: new Date().toISOString() }, null, 2) + '\n',
		'utf8',
	);
	return next;
}

/** 首次打开 / 刷新时只返回最近这么多轮；前端上翻时再按同样粒度取更早的页。 */
export const HISTORY_PAGE_TURNS = 3;

export interface HistoryMeta {
	start: number;
	end: number;
	total: number;
	hasMore: boolean;
	turnCount: number;
	pageTurns: number;
}

/** 导航条用的轻量轮次索引：不包含 assistant/工具内容，只用于定位和 hover 预览。 */
export interface TurnOverview {
	index: number;
	start: number;
	end: number;
	text: string;
}

/**
 * 按“轮”（用户消息）切历史。返回 [start, end) 区间，光靠下标也能当下一页的 before 游标。
 * 一轮 = 一条 user 消息 + 它后面、下一条 user 之前的所有 assistant step。
 */
export function pageHistory(
	entries: any[],
	options: { turns?: number; before?: number } = {},
): { history: any[]; meta: HistoryMeta } {
	const total = entries.length;
	const requested = Math.max(
		1,
		Math.min(200, Math.floor(Number(options.turns) || HISTORY_PAGE_TURNS)),
	);
	const rawBefore = Number(options.before);
	const end = Number.isFinite(rawBefore)
		? Math.max(0, Math.min(total, Math.floor(rawBefore)))
		: total;

	const starts: number[] = [];
	entries.forEach((entry, index) => {
		if (entry?.role === 'user' && index < end) starts.push(index);
	});
	const start = starts.length > requested ? starts[starts.length - requested] : 0;
	const pageTurns = starts.filter((index) => index >= start && index < end).length;
	const turnCount = entries.reduce((count, entry) => count + (entry?.role === 'user' ? 1 : 0), 0);
	return {
		history: entries.slice(start, end),
		meta: {
			start,
			end,
			total,
			hasMore: start > 0,
			turnCount,
			pageTurns,
		},
	};
}


export async function findSessionInfo(idOrPath: string) {
	return getSessionSnapshot(idOrPath);
}

/** 从当前会话文件 fork 出一份新会话；带 turn 时只保留到该轮结束。 */
export async function forkSession(
	idOrPath: string,
	options: { turn?: number; workspaceId?: string; worktreeId?: string } = {},
) {
	const entry = await findSessionInfo(idOrPath);
	if (!entry) throw new Error(`session not found: ${idOrPath}`);
	const targetWorktree = options.worktreeId ? getWorktree(options.worktreeId) : undefined;
	if (options.worktreeId && !targetWorktree) throw new Error(`未知 worktree：${options.worktreeId}`);
	const targetWorkspace = options.workspaceId ? getWorkspace(options.workspaceId) : undefined;
	if (options.workspaceId && !targetWorkspace) throw new Error(`未知工作区：${options.workspaceId}`);
	if (targetWorkspace?.available === false) throw new Error(`工作区不可用：${targetWorkspace.label}`);
	const targetCwd = targetWorktree?.path ?? targetWorkspace?.root ?? entry.cwd ?? defaultWorkspace().root;
	const resolvedWorktree = targetWorktree ?? worktreeForCwd(targetCwd);
	const resolvedWorkspace = targetWorkspace ?? (resolvedWorktree ? getWorkspace(resolvedWorktree.workspaceId) : undefined);
	const turn = Number(options.turn);
	if (!Number.isFinite(turn) || turn <= 0) {
		const manager = SessionManager.forkFrom(entry.path, targetCwd, SESSION_DIR);
		return {
			sessionId: manager.getSessionId(),
			sessionPath: manager.getSessionFile(),
			parentSession: entry.id,
			cwd: targetCwd,
			workspaceId: resolvedWorkspace?.id,
			worktreeId: resolvedWorktree?.id ?? null,
		};
	}

	// 按轮 fork：找到目标轮之后下一条 user message，截断到它之前，保留完整 JSONL 父链。
	const entries = await readSessionEntries(entry.path);
	const header = entries.find((item) => item?.type === 'session');
	if (!header) throw new Error(`session header not found: ${entry.path}`);
	let userCount = 0;
	let cutoff = entries.length;
	for (let index = 0; index < entries.length; index += 1) {
		const message = entries[index]?.type === 'message' ? entries[index].message : null;
		if (message?.role !== 'user') continue;
		userCount += 1;
		if (userCount > turn) {
			cutoff = index;
			break;
		}
	}
	if (userCount < turn) throw new Error(`第 ${turn} 轮不存在`);

	const sourcePath = entry.path;
	const sessionId = randomUUID();
	const timestamp = new Date().toISOString();
	const fileTimestamp = timestamp.replace(/[:.]/g, '-');
	const sessionPath = join(SESSION_DIR, `${fileTimestamp}_${sessionId}.jsonl`);
	const nextHeader = {
		...header,
		id: sessionId,
		timestamp,
		cwd: targetCwd,
		parentSession: sourcePath,
	};
	const body = entries.slice(0, cutoff).filter((item) => item?.type !== 'session');
	const content = [nextHeader, ...body].map((item) => JSON.stringify(item)).join('\n') + '\n';
	await mkdir(SESSION_DIR, { recursive: true });
	await writeFile(sessionPath, content, 'utf8');
	return {
		sessionId,
		sessionPath,
		parentSession: entry.id,
		turn,
		cwd: targetCwd,
		workspaceId: resolvedWorkspace?.id,
		worktreeId: resolvedWorktree?.id ?? null,
	};
}

export async function setSessionArchived(idOrPath: string, archived: boolean) {
	const entry = await findSessionInfo(idOrPath);
	if (!entry) throw new Error(`session not found: ${idOrPath}`);
	if (archived) {
		await mkdir(ARCHIVE_DIR, { recursive: true });
		await writeFile(
			archivePath(entry.id),
			JSON.stringify({ sessionId: entry.id, archivedAt: new Date().toISOString() }, null, 2) + '\n',
			'utf8',
		);
	} else {
		try {
			await unlink(archivePath(entry.id));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		}
	}
	return { sessionId: entry.id, sessionPath: entry.path, archived };
}

export async function renameSession(idOrPath: string, name: string) {
	const entry = await findSessionInfo(idOrPath);
	if (!entry) throw new Error(`session not found: ${idOrPath}`);
	const clean = String(name ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
	const manager = SessionManager.open(entry.path, SESSION_DIR, entry.cwd || defaultWorkspace().root);
	manager.appendSessionInfo(clean);
	return { sessionId: entry.id, sessionPath: entry.path, name: clean || null };
}

export async function listSessions() {
	const [snapshots, archived] = await Promise.all([listSessionSnapshots(), readArchivedSessionIds()]);
	const sorted = snapshots.sort((a, b) => b.modified - a.modified);
	// 班次会话要带任务状态：UI 用它把输入框锁成只读，服务端在 /api/chat 里也拦一次。
	// 归属和状态都由 hub 回答（按 sessionId 反查），fork 出来的会话自然查不到。
	return sorted
		.map((snapshot) => {
			const claim = sessionClaimFor(snapshot.id);
			const worktree = worktreeForCwd(snapshot.cwd);
			const workspace = worktree ? getWorkspace(worktree.workspaceId) : workspaceForCwd(snapshot.cwd);
			return {
				id: snapshot.id,
				path: snapshot.path,
				name: snapshot.name,
				title: snapshot.title,
				created: snapshot.created,
				modified: snapshot.modified,
				messageCount: snapshot.messageCount,
				cwd: snapshot.cwd,
				workspaceId: workspace?.id ?? null,
				workspaceLabel: workspace?.label ?? (snapshot.cwd || '未注册工作区'),
				workspaceRoot: workspace?.root ?? null,
				worktreeId: worktree?.id ?? null,
				worktreeBranch: worktree?.branch ?? null,
				worktreePath: worktree?.path ?? null,
				worktreeState: worktree?.state ?? null,
				archived: archived.has(snapshot.id),
				taskId: claim?.taskId ?? null,
				// 公开状态只用于展示；归档保护 / 置灰读 `taskWaitingFor` 与 `taskLocked`。
				taskStatus: claim?.status ?? null,
				taskWaitingFor: claim?.waitingFor ?? null,
				taskInterrupted: claim?.interrupted ?? null,
				taskLocked: Boolean(claim?.live),
			};
		});
}

/** 会话 cwd → 工作区/工作树；快照和实时 stats 共用同一套展示字段。 */
function workspaceMetaForCwd(cwd: string) {
	const worktree = worktreeForCwd(cwd);
	const workspace = worktree ? getWorkspace(worktree.workspaceId) : workspaceForCwd(cwd);
	return {
		cwd,
		workspaceId: workspace?.id ?? '__unregistered__',
		workspaceLabel: workspace?.label ?? cwd,
		workspaceRoot: workspace?.root ?? cwd,
		workspaceReadonly: Boolean(workspace?.readonly),
		workspaceAvailable: workspace ? workspace.available !== false : false,
		worktreeId: worktree?.id ?? null,
		worktreeBranch: worktree?.branch,
		worktreePath: worktree?.path,
		worktreeState: worktree?.state,
		worktreeAvailable: worktree ? worktree.state !== 'removed' && worktree.state !== 'missing' : undefined,
	};
}

/**
 * 切会话第一步的轻量 stats：只依赖增量快照，不打开 SessionManager、
 * 不解析历史消息。上下文 token 是近似值，完整 stats 返回后会被覆盖。
 */
export async function sessionSnapshotStats(idOrPath: string): Promise<any | undefined> {
	const snapshot = await findSessionInfo(idOrPath);
	if (!snapshot) return undefined;
	const models = await listModels().catch(() => []);
	const modelInfo = snapshot.model ? models.find((model) => model.key === snapshot.model) : undefined;
	const contextWindow = Number(modelInfo?.contextWindow ?? 0);
	const tokens = snapshot.contextTokens;
	const favorites = await readFavorites(snapshot.id).catch(() => []);
	return {
		sessionId: snapshot.id,
		sessionName: snapshot.name ?? null,
		agentId: `snapshot-${snapshot.id.slice(0, 8)}`,
		sessionPath: snapshot.path,
		...workspaceMetaForCwd(snapshot.cwd),
		model: snapshot.model ?? '?',
		modelName: snapshot.modelName ?? snapshot.model ?? '加载中…',
		contextWindow,
		// 快照阶段也要给出真实的可用档位：否则思考选择器会被 ['off'] 误判成“只有一档”而禁用。
		thinkingLevel: snapshot.thinkingLevel ?? modelInfo?.defaultThinking ?? 'off',
		thinkingLevels: modelInfo?.thinkingLevels ?? ['off'],
		supportsThinking: Boolean(modelInfo?.thinkingLevels.some((level) => level !== 'off')),
		tools: [],
		toolCatalog: [],
		codemode: snapshot.codemode,
		messages: snapshot.messageCount,
		usage: snapshot.usage,
		toolCalls: snapshot.toolCalls,
		turns: snapshot.turns,
		steps: snapshot.steps,
		context: {
			tokens,
			contextWindow,
			percent: tokens != null && contextWindow > 0 ? (tokens / contextWindow) * 100 : null,
			estimated: true,
		},
		lastTps: snapshot.lastTps,
		busy: false,
		live: null,
		queue: { steering: [], followUp: [] },
		favorites,
	};
}

/** 不打开 Session 也能量历史（首屏加载与 /api/session/open 并行）。 */
export async function historyPageForSession(
	idOrPath: string,
	options: { turns?: number; before?: number } = {},
) {
	const snapshot = await findSessionInfo(idOrPath);
	if (!snapshot) throw new Error(`session not found: ${idOrPath}`);
	const entries = await readSessionEntries(snapshot.path);
	const items = historyFromEntries(entries);
	const page = pageHistory(items, options);
	const starts: number[] = [];
	items.forEach((entry, index) => {
		if (entry.role === 'user') starts.push(index);
	});
	return {
		sessionId: snapshot.id,
		sessionPath: snapshot.path,
		history: page.history,
		historyMeta: page.meta,
		turnOverview: starts.map((start, index) => ({
			index: index + 1,
			start,
			end: index + 1 < starts.length ? starts[index + 1] : items.length,
			text: String(items[start]?.text ?? '').slice(0, 600),
		})),
	};
}

/**
 * 会话归属策略：由 index 注入（实现在 hub）。
 *
 * chat 只问「这个 session 领了哪个任务」——不知道任务存储、状态机、预算。
 * 返回的 `status` 只用来展示，parse 它的人不该在这里。
 */
