import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ExternalLink, FileText, RefreshCw, WrapText } from 'lucide-react';
import { DiffPatch } from '@/components/diff/DiffPatch';
import { diffTabTitle, diffTabTooltip, type PanelTab } from '@/lib/panel';
import { describeGitError, loadGitDiff } from '@/lib/git';
import { parsePatch } from '@/lib/diff';
import { useStore } from '@/lib/store';
import { cachedTurnPatches, sameFilePath, turnEditGroups, type TurnItem } from '@/lib/turnEdits';
import type { GitDiffPayload } from '@/lib/types';

type DiffTab = Extract<PanelTab, { kind: 'diff' }>;

/**
 * 右栏 diff 页：提交里的文件 / 工作区里的文件，都走 `/api/git/diff`；
 * 轮末卡片点开的「本轮编辑」走 edit 工具自带的 patch，不请求 git。
 *
 * 提交 diff 不可变，只在打开时拉一次；工作区 diff 会在工具写盘后
 * （panelRefreshTick）自动刷新，也可以手动点刷新。
 */
export function DiffView({ tab, active, visible }: { tab: DiffTab; active: boolean; visible: boolean }) {
	const refreshTick = useStore((s) => s.panelRefreshTick);
	const openFile = useStore((s) => s.openFile);
	const showToast = useStore((s) => s.showToast);

	const [data, setData] = useState<GitDiffPayload | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState('');
	const [reload, setReload] = useState(0);
	const [wrap, setWrap] = useState(false);

	const seq = useRef(0);
	const lastTick = useRef(refreshTick);
	const wasActive = useRef(false);
	const source = tab.source;
	const turnSource = source.kind === 'turn' ? source : null;
	const gitSource = source.kind === 'turn' ? null : source;
	const repoPath = turnSource
		? turnSource.path
		: gitSource?.path
			? gitSource.rel
				? `${gitSource.rel}/${gitSource.path}`
				: gitSource.path
			: '';

	// 本轮 patch：优先从会话历史按轮次 + 路径还原（流式期间会跟着新 edit 更新），
	// 历史里还没有这一轮时用打开时存下的内存副本。
	const turnPatches = useStore((s) => {
		if (!turnSource) return null;
		const sameSession = !turnSource.sessionId || s.sessionId === turnSource.sessionId;
		if (sameSession && turnSource.turn > 0) {
			const turn = s.items.find(
				(item): item is TurnItem =>
					item.kind === 'turn' &&
					(item.stats?.turns ?? item.historyStats?.turns) === turnSource.turn,
			);
			const derived = turn
				? turnEditGroups(turn).find((group) => sameFilePath(group.path, turnSource.path))?.patches
				: undefined;
			if (derived) return derived;
		}
		return cachedTurnPatches(tab.id) ?? null;
	});

	const load = useCallback(async () => {
		if (!gitSource) return;
		const current = ++seq.current;
		setLoading(true);
		setError('');
		try {
			const next = await loadGitDiff(
				gitSource.root,
				gitSource.rel,
				{
					scope: gitSource.kind,
					...(gitSource.kind === 'commit' ? { sha: gitSource.sha } : {}),
					...(gitSource.path ? { path: gitSource.path } : {}),
				},
				undefined,
			);
			if (seq.current !== current) return;
			setData(next);
		} catch (loadError) {
			if (seq.current !== current) return;
			setError(describeGitError(loadError));
		} finally {
			if (seq.current === current) setLoading(false);
		}
	}, [gitSource]);

	useEffect(() => {
		setData(null);
		setError('');
	}, [tab.id]);

	useEffect(() => {
		void load();
	}, [load, tab.nav, reload]);

	// 工作区 diff 跟着工具写盘刷新；提交 diff 是静态的，不重复拉。
	useEffect(() => {
		if (refreshTick === lastTick.current) return;
		lastTick.current = refreshTick;
		if (gitSource?.kind === 'worktree' && active && visible) void load();
	}, [refreshTick, gitSource, active, visible, load]);

	// 工作区 diff 在 tab 重新激活时补一次：停用期间可能已经有工具写盘。
	useEffect(() => {
		const nowActive = active && visible;
		if (nowActive && !wasActive.current && gitSource?.kind === 'worktree' && data) void load();
		wasActive.current = nowActive;
	}, [active, visible, gitSource, data, load]);

	const stats = useMemo(() => {
		if (turnSource) {
			if (!turnPatches?.length) return null;
			let additions = 0;
			let deletions = 0;
			for (const patch of turnPatches) {
				const parsed = parsePatch(patch);
				additions += parsed.additions;
				deletions += parsed.deletions;
			}
			return { additions, deletions };
		}
		if (!data?.patch) return null;
		const parsed = parsePatch(data.patch);
		return { additions: parsed.additions, deletions: parsed.deletions };
	}, [turnSource, turnPatches, data?.patch]);

	const deleted = useMemo(() => {
		if (turnSource || !data?.patch) return false;
		const parsed = parsePatch(data.patch);
		return parsed.files.length > 0 && parsed.files.every((file) => !file.newPath);
	}, [turnSource, data?.patch]);

	const canOpen = Boolean(source.path) && !deleted;

	const openCurrentFile = () => {
		if (turnSource) {
			openFile(turnSource.path, { root: turnSource.root });
			return;
		}
		if (!gitSource?.path || !repoPath) return;
		if (deleted) {
			showToast('文件在这次比较里被删除，只能看 diff');
			return;
		}
		openFile(repoPath, { root: gitSource.root });
	};

	const title = diffTabTitle(source);
	const scopeLabel = turnSource
		? turnSource.turn > 0
			? `第 ${turnSource.turn} 轮改动`
			: '本轮改动'
		: gitSource?.kind === 'commit'
			? `提交 ${gitSource.sha.slice(0, 7)}`
			: '工作区改动';

	return (
		<div className="preview diff-view">
			<div className="preview-toolbar">
				<span className="preview-name" title={diffTabTooltip(source)}>
					{title}
				</span>
				<span className="preview-path" title={diffTabTooltip(source)}>
					{repoPath || (gitSource?.kind === 'commit' ? gitSource.rel || '仓库根' : '仓库根')}
				</span>
				<div className="preview-actions">
					<span className="diff-scope-badge">{scopeLabel}</span>
					<button
						type="button"
						className={`preview-btn${wrap ? ' active' : ''}`}
						title={wrap ? '不换行' : '自动换行'}
						aria-label={wrap ? '不换行' : '自动换行'}
						onClick={() => setWrap((value) => !value)}
					>
						<WrapText aria-hidden="true" />
						<span>换行</span>
					</button>
					{stats ? (
						<span className="diff-scope-stats">
							<span className="diff-add-stat">+{stats.additions}</span>
							<span className="diff-del-stat">−{stats.deletions}</span>
						</span>
					) : null}
					{source.path ? (
						<button
							type="button"
							className="preview-btn preview-open-file"
							title={deleted ? '文件已删除，不能打开' : `打开文件内容：${repoPath}`}
							aria-label={deleted ? '文件已删除，不能打开' : '打开文件内容'}
							disabled={!canOpen}
							onClick={openCurrentFile}
						>
							<FileText aria-hidden="true" />
							<span className="open-file-label-wide">打开文件内容</span>
							<span className="open-file-label-short">打开</span>
						</button>
					) : null}
					{gitSource ? (
						<button
							type="button"
							className={`preview-btn icon${loading ? ' spinning' : ''}`}
							title="重新读取 diff"
							aria-label="重新读取 diff"
							onClick={() => setReload((value) => value + 1)}
						>
							<RefreshCw aria-hidden="true" />
						</button>
					) : null}
					{gitSource?.kind === 'commit' && gitSource.path && !deleted ? (
						<a
							className="preview-btn icon"
							href={`/api/files/raw?root=${encodeURIComponent(gitSource.root)}&path=${encodeURIComponent(repoPath)}`}
							target="_blank"
							rel="noreferrer"
							title="新窗口打开当前文件"
							aria-label="新窗口打开当前文件"
						>
							<ExternalLink aria-hidden="true" />
						</a>
					) : null}
				</div>
			</div>

			{turnSource ? (
				turnPatches?.length ? (
					<>
						<div className="preview-banner subtle">
							比较基准：本轮 edit 调用（write / bash 造成的改动不在这里）
						</div>
						<div className="preview-body diff-body turn-diff-body">
							{turnPatches.map((patch, index) => (
								<div className="turn-edit-patch" key={index}>
									{turnPatches.length > 1 ? (
										<span className="turn-edit-index">第 {index + 1} 次 edit</span>
									) : null}
									<DiffPatch patch={patch} wrap={wrap} />
								</div>
							))}
						</div>
					</>
				) : (
					<div className="preview-error panel-scroll">
						<AlertTriangle aria-hidden="true" />
						<strong>这一轮的改动详情不在了</strong>
						<span>刷新后只能从已加载的会话历史里还原；回到对话里重新点一次该文件即可。</span>
					</div>
				)
			) : error ? (
				<div className="preview-error panel-scroll">
					<AlertTriangle aria-hidden="true" />
					<strong>无法读取 diff</strong>
					<span>{error}</span>
					<div className="preview-error-actions">
						<button type="button" className="preview-action" onClick={() => setReload((value) => value + 1)}>
							重试
						</button>
					</div>
				</div>
			) : loading && !data ? (
				<div className="preview-loading">
					<span className="spinner" aria-hidden="true" />
					读取 diff…
				</div>
			) : (
				<>
					{data?.truncated ? <div className="preview-banner">diff 过大，已截断显示</div> : null}
					{gitSource?.kind === 'worktree' ? (
						<div className="preview-banner subtle">比较基准：HEAD → 磁盘（含已暂存与未暂存）</div>
					) : null}
					<div className="preview-body diff-body">
						{data ? <DiffPatch patch={data.patch} wrap={wrap} /> : null}
					</div>
				</>
			)}
		</div>
	);
}
