import { renderFileUrl } from '@/lib/files';
import { BridgeMarkOverlay, useBridgePreview } from '@/components/previews/useBridgePreview';

/**
 * HTML 渲染预览：iframe 指向服务端渲染端点（注入 bridge 与 <base>，
 * 相对资源经路径式 raw 端点解析）。
 *
 * bridge 生命周期与标定共享 useBridgePreview（代理预览 ProxyPreview 同款）；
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
	const preview = useBridgePreview({
		root,
		path,
		version,
		resolveSrc: (registration) => registration?.renderUrl ?? renderFileUrl(root, path, version ? { version } : {}),
		title: `HTML 预览：${path}`,
	});

	if (!preview.src) {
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
				ref={preview.iframeRef}
				className="preview-html-frame"
				title={preview.title}
				src={preview.src}
				sandbox="allow-scripts allow-forms"
				referrerPolicy="no-referrer"
			/>
			<BridgeMarkOverlay {...preview} />
		</div>
	);
}