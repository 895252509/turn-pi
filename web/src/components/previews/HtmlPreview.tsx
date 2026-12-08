import { renderFileUrl } from '@/lib/files';

/**
 * HTML 渲染预览：iframe 指向服务端渲染端点（注入 bridge 与 <base>，
 * 相对资源经路径式 raw 端点解析）。
 *
 * 沙箱刻意不含 allow-same-origin：页面拿到不透明源，跑得了脚本但碰不到
 * 主应用 DOM / cookie；安全边界见 docs/superpowers/specs/2026-12-08-html-preview-interactive-bridge-design.md。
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
	return (
		<iframe
			className="preview-html-frame"
			title={`HTML 预览：${path}`}
			src={renderFileUrl(root, path, version ? { version } : {})}
			sandbox="allow-scripts allow-forms"
			referrerPolicy="no-referrer"
		/>
	);
}