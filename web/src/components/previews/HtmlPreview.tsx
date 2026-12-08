import { useEffect, useRef, useState } from 'react';
import { Crosshair } from 'lucide-react';
import { renderFileUrl } from '@/lib/files';
import { formatWebMarkReference, webMarkReferenceLabel } from '@/lib/references/webmark';
import {
	enableBridgeMark,
	onBridgeMarkResult,
	registerBridge,
	releaseBridge,
	updateBridgeIframe,
	type BridgeMarkData,
} from '@/lib/preview/bridge-client';
import { useStore } from '@/lib/store';

/**
 * HTML 渲染预览：iframe 指向服务端渲染端点（注入 bridge 与 <base>，
 * 相对资源经路径式 raw 端点解析）。
 *
 * 挂载时向 server 注册预览会话（bridge-client），拿到带 token 的渲染地址；
 * 注册失败退回无 token 地址——页面能看，只是 agent 暂时操作不了。
 *
 * 标定：开启拾取模式后用户点页面元素 → bridge 回传选择器/摘要 →
 * 写评语 → 以 web-mark 引用插进输入框。
 *
 * 沙箱刻意不含 allow-same-origin：页面拿到不透明源，跑得了脚本但碰不到
 * 主应用 DOM / cookie；安全边界见
 * docs/superpowers/specs/2026-12-08-html-preview-interactive-bridge-design.md。
 */
export function HtmlPreview({
	root,
	path,
	version,
}: {
	root: string;
	path: string;
	version?: string;
}) {
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const sessionId = useStore((s) => s.sessionId);
	const clientId = useStore((s) => s.clientId);
	const insertDraftReference = useStore((s) => s.insertDraftReference);
	const showToast = useStore((s) => s.showToast);
	const [renderUrl, setRenderUrl] = useState<string | null>(null);
	const [marking, setMarking] = useState(false);
	const [pendingMark, setPendingMark] = useState<(BridgeMarkData & { note: string }) | null>(null);
	const previewRef = useRef<string | null>(null);
	const markingRef = useRef(false);

	useEffect(() => {
		let cancelled = false;
		const sessionKeys = [sessionId, clientId].filter((key): key is string => Boolean(key));
		void registerBridge({ root, path, version, iframe: iframeRef.current, sessionKeys }).then((handle) => {
			if (cancelled) {
				if (handle) releaseBridge(handle.previewId);
				return;
			}
			previewRef.current = handle?.previewId ?? null;
			setRenderUrl(handle?.renderUrl ?? renderFileUrl(root, path, version ? { version } : {}));
		});
		return () => {
			cancelled = true;
			onBridgeMarkResult(null);
			if (previewRef.current) {
				releaseBridge(previewRef.current);
				previewRef.current = null;
			}
			setRenderUrl(null);
			setMarking(false);
			setPendingMark(null);
		};
		// version 变化只重载 iframe（token 不变，bridge 会随页面重载重新就位）。
	}, [root, path, sessionId, clientId]);

	// 文件更新后 iframe 重载，React 可能换了 DOM 节点，同步句柄。
	useEffect(() => {
		if (previewRef.current) updateBridgeIframe(previewRef.current, iframeRef.current);
	});

	// 标定结果：进拾取态后 bridge 点选一次就回传，落到评语输入框。
	useEffect(() => {
		onBridgeMarkResult((data) => {
			if (!previewRef.current) return;
			setMarking(false);
			markingRef.current = false;
			setPendingMark({ ...data, note: '' });
		});
		return () => onBridgeMarkResult(null);
	}, []);

	const toggleMarking = () => {
		if (!previewRef.current) return;
		const next = !markingRef.current;
		if (!enableBridgeMark(previewRef.current, next)) return;
		markingRef.current = next;
		setMarking(next);
	};

	const submitMark = () => {
		if (!pendingMark) return;
		const token = formatWebMarkReference({
			kind: 'web-mark',
			root,
			path,
			selector: pendingMark.selector ?? '',
			...(pendingMark.html ? { html: pendingMark.html } : {}),
			...(pendingMark.text ? { text: pendingMark.text } : {}),
			...(pendingMark.note.trim() ? { note: pendingMark.note.trim() } : {}),
		});
		insertDraftReference(token);
		showToast(`已标定 ${webMarkReferenceLabel({ path, selector: pendingMark.selector ?? '' })}`);
		setPendingMark(null);
	};

	if (!renderUrl) {
		return (
			<div className="preview-loading">
				<span className="spinner" aria-hidden="true" />
				加载中…
			</div>
		);
	}

	return (
		<div className="preview-html-wrap">
			<iframe
				key={version ?? 'stable'}
				ref={iframeRef}
				className="preview-html-frame"
				title={`HTML 预览：${path}`}
				src={renderUrl}
				sandbox="allow-scripts allow-forms"
				referrerPolicy="no-referrer"
			/>
			<button
				type="button"
				className={`preview-mark-btn${marking ? ' active' : ''}`}
				title={marking ? '取消标定（也可以在页面里按 Esc）' : '标定页面元素'}
				aria-label="标定页面元素"
				onClick={toggleMarking}
			>
				<Crosshair aria-hidden="true" />
				<span>{marking ? '点选元素…' : '标定'}</span>
			</button>
			{pendingMark ? (
				<div className="preview-mark-panel">
					<div className="preview-mark-target" title={pendingMark.html}>
						{pendingMark.selector}
						{pendingMark.text ? <span className="preview-mark-text">「{pendingMark.text}」</span> : null}
					</div>
					<textarea
						autoFocus
						rows={2}
						placeholder="写点什么？（可留空直接插入）"
						value={pendingMark.note}
						onChange={(event) => setPendingMark({ ...pendingMark, note: event.target.value })}
						onKeyDown={(event) => {
							if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) submitMark();
							if (event.key === 'Escape') setPendingMark(null);
						}}
					/>
					<div className="preview-mark-actions">
						<button type="button" className="preview-action" onClick={submitMark}>
							插入引用
						</button>
						<button type="button" className="preview-action" onClick={() => setPendingMark(null)}>
							取消
						</button>
					</div>
				</div>
			) : null}
		</div>
	);
}