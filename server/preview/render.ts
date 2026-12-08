/**
 * HTML 渲染预览的注入与响应头（server/files.ts 的 render 端点使用）。
 *
 * 注入三件套：
 *   1. <base>——指向路径式 raw 端点（/api/files/raw/<root>/<dir>/），
 *      让页面里的相对 css/js/图片能解析到同目录资源；
 *   2. <meta name="pi-preview-token">——本实例的通信口令，bridge 只应答带它的消息；
 *   3. <script src="/api/preview/bridge.js">——bridge 脚本本体。
 *
 * CSP 原则（第一步，文件预览）：脚本允许自身源 + 内联（页面自带脚本要能跑），
 * 禁一切外联；表单不许外发。新窗口直开走 query 形态 raw（CSP script-src 'none'），
 * 有脚本执行能力的只有面板里那个沙箱 iframe。
 */

/** 渲染端点的 CSP：面板 iframe（沙箱、不透明源）专用。 */
export const PREVIEW_CSP = [
	"default-src 'none'",
	"script-src 'self' 'unsafe-inline'",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: blob:",
	"font-src 'self' data:",
	"connect-src 'self'",
	"media-src 'self' blob:",
	"form-action 'none'",
	"base-uri 'none'",
].join('; ');

/** 新窗口直开 raw 的 CSP：静态查看，禁脚本（与 svg 的处理同量级）。 */
export const RAW_HTML_CSP =
	"default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; script-src 'none'";

/** 路径式 raw 端点的目录 base：每个路径段单独编码，段间保留 `/`。 */
export function assetBaseHref(rootId: string, rel: string): string {
	if (!rel.includes('/')) return '';
	const dir = rel.slice(0, rel.lastIndexOf('/'));
	const segments = dir.split('/').map(encodeURIComponent).join('/');
	return `/api/files/raw/${encodeURIComponent(rootId)}/${segments}/`;
}

/**
 * 把注入标签放进 HTML。位置优先级：<head> 之后 > doctype 之后 > 文首。
 * 避免插到 doctype 之前把页面打进 quirks 模式。
 */
export function buildPreviewHtml(
	text: string,
	options: { rootId: string; rel: string; token: string },
): string {
	const baseHref = assetBaseHref(options.rootId, options.rel);
	const tags =
		(baseHref ? `<base href="${baseHref}">` : '') +
		`<meta name="pi-preview-token" content="${options.token}">` +
		`<script src="/api/preview/bridge.js" defer></script>`;

	const head = /<head[^>]*>/i.exec(text);
	if (head) {
		const at = head.index + head[0].length;
		return text.slice(0, at) + tags + text.slice(at);
	}
	const doctype = /^\s*<!doctype[^>]*>/i.exec(text);
	if (doctype) {
		const at = doctype.index + doctype[0].length;
		return text.slice(0, at) + tags + text.slice(at);
	}
	return tags + text;
}