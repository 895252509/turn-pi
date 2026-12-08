/**
 * useBridgePreview：文件预览（HtmlPreview）与代理预览（ProxyPreview）共享的
 * bridge 生命周期——注册/释放会话、iframe 句柄同步、标定拾取与 web-mark 插引用。
 *
 * 两边的差异全部收敛在 resolveSrc：拿到注册结果（previewId/token/renderUrl/
 * proxyOrigin）后各自拼 iframe 地址；返回 null 表示还在加载或注册失败。
 */

import { useEffect, useRef, useState } from 'react';
import { Crosshair } from 'lucide-react';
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

export interface BridgePreviewRegistration {
	previewId: string;
	token: string;
	renderUrl: string;
	proxyOrigin?: string;
}

export interface BridgePreviewOptions {
	/** 预览会话归属：文件是文件根，代理页是空 root。 */
	root: string;
	path: string;
	version?: string;
	/** 注册结果 → iframe 地址；null = 加载失败（组件自行显示错误态）。 */
	resolveSrc: (registration: BridgePreviewRegistration | null) => string | null;
	/** iframe 标题（无障碍用）。 */
	title: string;
}

export function useBridgePreview(options: BridgePreviewOptions) {
	const { root, path, version, resolveSrc, title } = options;
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const sessionId = useStore((s) => s.sessionId);
	const clientId = useStore((s) => s.clientId);
	// 代理端口变了（设置页保存）→ 重新注册，把 iframe 换成新 origin。
	const proxyEpoch = useStore((s) => s.proxyEpoch);
	const insertDraftReference = useStore((s) => s.insertDraftReference);
	const showToast = useStore((s) => s.showToast);
	const [src, setSrc] = useState<string | null>(null);
	const [marking, setMarking] = useState(false);
	const [pendingMark, setPendingMark] = useState<(BridgeMarkData & { note: string }) | null>(null);
	const previewRef = useRef<string | null>(null);
	const markingRef = useRef(false);
	const resolveSrcRef = useRef(resolveSrc);
	resolveSrcRef.current = resolveSrc;

	useEffect(() => {
		let cancelled = false;
		const sessionKeys = [sessionId, clientId].filter((key): key is string => Boolean(key));
		void registerBridge({ root, path, version, iframe: iframeRef.current, sessionKeys }).then((handle) => {
			if (cancelled) {
				if (handle) releaseBridge(handle.previewId);
				return;
			}
			previewRef.current = handle?.previewId ?? null;
			setSrc(resolveSrcRef.current(handle));
		});
		return () => {
			cancelled = true;
			onBridgeMarkResult(null);
			if (previewRef.current) {
				releaseBridge(previewRef.current);
				previewRef.current = null;
			}
			setSrc(null);
			setMarking(false);
			setPendingMark(null);
		};
		// version 变化只重载 iframe（token 不变，bridge 会随页面重载重新就位）。
		// proxyEpoch 变化 = 代理端口换了，必须重新注册才能拿到新的 proxyOrigin。
	}, [root, path, sessionId, clientId, proxyEpoch]);

	// 页面重载后 React 可能换了 DOM 节点，同步句柄。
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

	return {
		iframeRef,
		src,
		marking,
		toggleMarking,
		pendingMark,
		setPendingNote: (note: string) => setPendingMark(pendingMark ? { ...pendingMark, note } : pendingMark),
		submitMark,
		cancelMark: () => setPendingMark(null),
		title,
	};
}

/** 标定悬浮按钮 + 评语面板；两边预览共用一套 DOM/CSS。 */
export function BridgeMarkOverlay({
	marking,
	toggleMarking,
	pendingMark,
	setPendingNote,
	submitMark,
	cancelMark,
}: ReturnType<typeof useBridgePreview>) {
	return (
		<>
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
						onChange={(event) => setPendingNote(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) submitMark();
							if (event.key === 'Escape') cancelMark();
						}}
					/>
					<div className="preview-mark-actions">
						<button type="button" className="preview-action" onClick={submitMark}>
							插入引用
						</button>
						<button type="button" className="preview-action" onClick={cancelMark}>
							取消
						</button>
					</div>
				</div>
			) : null}
		</>
	);
}