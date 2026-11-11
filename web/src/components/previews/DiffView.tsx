import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ExternalLink, FileText, RefreshCw } from 'lucide-react';
import { DiffPatch } from '@/components/diff/DiffPatch';
import { diffTabTitle, diffTabTooltip, type PanelTab } from '@/lib/panel';
import { describeGitError, loadGitDiff } from '@/lib/git';
import { parsePatch } from '@/lib/diff';
import { useStore } from '@/lib/store';
import type { GitDiffPayload } from '@/lib/types';

type DiffTab = Extract<PanelTab, { kind: 'diff' }>;

/**
 * 右栏 diff 页：提交里的文件 / 工作区里的文件，都走 `/api/git/diff`。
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

	const seq = useRef(0);
	const lastTick = useRef(refreshTick);
	const wasActive = useRef(false);
	const source = tab.source;
	const repoPath = source.path ? (source.rel ? `${source.rel}/${source.path}` : source.path) : '';

	const load = useCallback(async () => {
		const current = ++seq.current;
		setLoading(true);
		setError('');
		try {
			const next = await loadGitDiff(
				source.root,
				source.rel,
				{
					scope: source.kind,
					...(source.kind === 'commit' ? { sha: source.sha } : {}),
					...(source.path ? { path: source.path } : {}),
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
	}, [source]);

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
		if (source.kind === 'worktree' && active && visible) void load();
	}, [refreshTick, source.kind, active, visible, load]);

	// 工作区 diff 在 tab 重新激活时补一次：停用期间可能已经有工具写盘。
	useEffect(() => {
		const nowActive = active && visible;
		if (nowActive && !wasActive.current && source.kind === 'worktree' && data) void load();
		wasActive.current = nowActive;
	}, [active, visible, source.kind, data, load]);

	const stats = useMemo(() => {
		if (!data?.patch) return null;
		const parsed = parsePatch(data.patch);
		return { additions: parsed.additions, deletions: parsed.deletions };
	}, [data?.patch]);

	const deleted = useMemo(() => {
		if (!data?.patch) return false;
		const parsed = parsePatch(data.patch);
		return parsed.files.length > 0 && parsed.files.every((file) => !file.newPath);
	}, [data?.patch]);

	const canOpen = Boolean(source.path) && !deleted;

	const openCurrentFile = () => {
		if (!source.path || !repoPath) return;
		if (deleted) {
			showToast('文件在这次比较里被删除，只能看 diff');
			return;
		}
		openFile(repoPath, { root: source.root });
	};

	const title = diffTabTitle(source);
	const scopeLabel = source.kind === 'commit' ? `提交 ${source.sha.slice(0, 7)}` : '工作区改动';

	return (
		<div className="preview diff-view">
			<div className="preview-toolbar">
				<span className="preview-name" title={diffTabTooltip(source)}>
					{title}
				</span>
				<span className="preview-path" title={diffTabTooltip(source)}>
					{repoPath || source.rel || '仓库根'}
				</span>
				<div className="preview-actions">
					<span className="diff-scope-badge">{scopeLabel}</span>
					{stats ? (
						<span className="diff-scope-stats">
							<span className="diff-add-stat">+{stats.additions}</span>
							<span className="diff-del-stat">−{stats.deletions}</span>
						</span>
					) : null}
					{source.path ? (
						<button
							type="button"
							className="preview-btn icon"
							title={deleted ? '文件已删除，不能打开' : '在文件面板打开当前内容'}
							aria-label={deleted ? '文件已删除，不能打开' : '在文件面板打开当前内容'}
							disabled={!canOpen}
							onClick={openCurrentFile}
						>
							<FileText aria-hidden="true" />
						</button>
					) : null}
					<button
						type="button"
						className={`preview-btn icon${loading ? ' spinning' : ''}`}
						title="重新读取 diff"
						aria-label="重新读取 diff"
						onClick={() => setReload((value) => value + 1)}
					>
						<RefreshCw aria-hidden="true" />
					</button>
					{source.kind === 'commit' && source.path && !deleted ? (
						<a
							className="preview-btn icon"
							href={`/api/files/raw?root=${encodeURIComponent(source.root)}&path=${encodeURIComponent(repoPath)}`}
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

			{error ? (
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
					{source.kind === 'worktree' ? (
						<div className="preview-banner subtle">比较基准：HEAD → 磁盘（含已暂存与未暂存）</div>
					) : null}
					<div className="preview-body diff-body">
						{data ? <DiffPatch patch={data.patch} /> : null}
					</div>
				</>
			)}
		</div>
	);
}
