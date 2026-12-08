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

/**
 * 渲染端点的 CSP：面板 iframe（沙箱、不透明源）专用。
 *
 * 注意：沙箱 iframe 的文档源是不透明源，CSP 的 'self' 对它什么都不匹配，
 * 所以资源口必须写显式 origin（从请求的 Host 推导），不能用 'self'。
 */
export function buildPreviewCsp(origin: string): string {
	return [
		"default-src 'none'",
		`script-src ${origin} 'unsafe-inline'`,
		`style-src ${origin} 'unsafe-inline'`,
		`img-src ${origin} data: blob:`,
		`font-src ${origin} data:`,
		`connect-src ${origin}`,
		`media-src ${origin} blob:`,
		"form-action 'none'",
		// 渲染端点自己注入 <base>（相对资源寻址），base-uri 放行到同源，
		// 页面自身不能再改 base 到外域。
		`base-uri ${origin}`,
	].join('; ');
}

/** 从请求头推导页面的外部 origin（反向代理时信任 x-forwarded-proto）。 */
export function requestOrigin(headers: Record<string, string | string[] | undefined>): string {
	const host = headers.host;
	if (!host) return "'none'";
	const forwardedProto = headers['x-forwarded-proto'];
	const proto = String(Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto ?? '') === 'https' ? 'https' : 'http';
	return `${proto}://${host}`;
}

/** 新窗口直开 raw 的 CSP：静态查看，禁脚本（与 svg 的处理同量级）。 */
export const RAW_HTML_CSP =
	"default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; script-src 'none'";

/**
 * 能力资产的目录 base：/preview/<token>/<root>/<dir…>/。
 *
 * 为什么不是 /api/files/raw/…：沙箱不透明源 iframe 发出的子资源请求被浏览器
 * 记为 cross-site，SameSite=Lax 的登录 Cookie 不会带上，受 Cookie 保护的端点
 * 全部 401（再被 ORB 拦成 ERR_BLOCKED_BY_ORB）。预览 token 是服务端签发的
 * 不可猜 UUID，放进路径当能力凭证；释放预览即失效。
 */
export function assetBaseHref(rootId: string, rel: string, token: string): string {
	const root = encodeURIComponent(rootId);
	if (!rel.includes('/')) return `/preview/${encodeURIComponent(token)}/${root}/`;
	const dir = rel.slice(0, rel.lastIndexOf('/'));
	const segments = dir.split('/').map(encodeURIComponent).join('/');
	return `/preview/${encodeURIComponent(token)}/${root}/${segments}/`;
}

/**
 * 把注入标签放进 HTML。位置优先级：<head> 之后 > doctype 之后 > 文首。
 * 避免插到 doctype 之前把页面打进 quirks 模式。
 */
export function buildPreviewHtml(
	text: string,
	options: { rootId: string; rel: string; token: string },
): string {
	const baseHref = assetBaseHref(options.rootId, options.rel, options.token);
	const tags =
		`<base href="${baseHref}">` +
		`<meta name="pi-preview-token" content="${options.token}">` +
		`<script src="/api/preview/bridge.js?pt=${encodeURIComponent(options.token)}" defer></script>`;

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