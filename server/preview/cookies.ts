/**
 * 代理转发的 Cookie 过滤：目标容器只该看到「它自己」的 cookie。
 *
 * 为什么需要：浏览器把 host 上**所有** cookie 一起发到 `/t/<id>/…`（cookie 按 host 存、不看端口），
 * 里面就有 `pi_access` —— Pi 的访问令牌，也是唯一的鉴权。原样转出去 = 把令牌交给目标容器。
 *
 * 为什么用 denylist 而不是「每个目标一个 cookie 罐 / cookie 名加前缀」：
 * 页面自己用 `document.cookie` 写的 cookie 从不经过 server —— 罐里不会有它，前缀也对不上。
 * 那两条路会把「容器页面自己存登录态」整条断掉，而那是第二步（URL 代理）的立身之本。
 * 代价：同 host 上**其它应用**的 cookie 仍会被转发过去。这是有意的取舍，
 * 记在 `docs/superpowers/plans/2026-12-08-url-proxy-phase2.md` 的偏差里。
 */

import { COOKIE_NAME } from '../auth.ts';

/** 要剥掉的 cookie 名：Pi 自己的 + 部署层额外声明的（`PI_PREVIEW_COOKIE_DENY=a,b`）。 */
function deniedNames(): Set<string> {
	const extra = (process.env.PI_PREVIEW_COOKIE_DENY ?? '')
		.split(',')
		.map((item) => item.trim())
		.filter(Boolean);
	return new Set([COOKIE_NAME, ...extra]);
}

/** 把浏览器的 Cookie 头过滤成「能转给目标」的那一份；全被剥掉时返回空串。 */
export function filterOutboundCookies(header: string | undefined): string {
	if (!header) return '';
	const denied = deniedNames();
	const kept: string[] = [];
	for (const part of header.split(';')) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		const eq = trimmed.indexOf('=');
		const name = (eq === -1 ? trimmed : trimmed.slice(0, eq)).trim();
		if (!name || denied.has(name)) continue;
		kept.push(trimmed);
	}
	return kept.join('; ');
}
