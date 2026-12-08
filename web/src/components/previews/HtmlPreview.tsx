import { useEffect, useRef, useState } from 'react';
import { renderFileUrl } from '@/lib/files';
import { registerBridge, releaseBridge, updateBridgeIframe } from '@/lib/preview/bridge-client';
import { useStore } from '@/lib/store';

/**
 * HTML 渲染预览：iframe 指向服务端渲染端点（注入 bridge 与 <base>，
 * 相对资源经路径式 raw 端点解析）。
 *
 * 挂载时向 server 注册预览会话（bridge-client），拿到带 token 的渲染地址；
 * 注册失败退回无 token 地址——页面能看，只是 agent 暂时操作不了。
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
	const [renderUrl, setRenderUrl] = useState<string | null>(null);
	const previewRef = useRef<string | null>(null);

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
			if (previewRef.current) {
				releaseBridge(previewRef.current);
				previewRef.current = null;
			}
			setRenderUrl(null);
		};
		// version 变化只重载 iframe（token 不变，bridge 会随页面重载重新就位）。
	}, [root, path, sessionId, clientId]);

	// 文件更新后 iframe 重载，React 可能换了 DOM 节点，同步句柄。
	useEffect(() => {
		if (previewRef.current) updateBridgeIframe(previewRef.current, iframeRef.current);
	});

	if (!renderUrl) {
		return (
			<div className="preview-loading">
				<span className="spinner" aria-hidden="true" />
				加载中…
			</div>
		);
	}

	return (
		<iframe
			key={version ?? 'stable'}
			ref={iframeRef}
			className="preview-html-frame"
			title={`HTML 预览：${path}`}
			src={renderUrl}
			sandbox="allow-scripts allow-forms"
			referrerPolicy="no-referrer"
		/>
	);
}