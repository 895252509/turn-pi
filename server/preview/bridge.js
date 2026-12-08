/**
 * 预览 bridge 脚本（/api/preview/bridge.js 下发，由 /api/files/render 注入到被预览页面）。
 *
 * 跑在沙箱 iframe（不透明源）里，与面板之间用 postMessage 通信：
 *   - token 来自 <meta name="pi-preview-token">（服务端渲染时生成），
 *     父侧每条命令必须带上它，bridge 只应答 token 匹配的 messages；
 *   - 双向消息都用 source 字段区分身份（'pi-preview-panel' / 'pi-preview-bridge'）。
 *
 * 当前只有 ping/pong 回环（实施计划任务 4 的验收通道）；
 * snapshot / act / mark / fill_secret 在任务 5–7 实现，见
 * docs/superpowers/plans/2026-12-08-html-preview-bridge-phase1.md。
 */
(() => {
	const meta = document.querySelector('meta[name="pi-preview-token"]');
	const token = meta && meta.getAttribute('content');
	if (!token) return; // 不是经渲染端点注入的页面，不启用

	const handlers = {
		ping: () => 'pong',
	};

	window.addEventListener('message', (event) => {
		const data = event.data;
		if (!data || data.source !== 'pi-preview-panel') return;
		if (data.token !== token) return;
		const handler = Object.prototype.hasOwnProperty.call(handlers, data.type)
			? handlers[data.type]
			: null;
		if (!handler) return;
		let result;
		let error;
		try {
			result = handler(data.payload);
		} catch (exception) {
			error = String((exception && exception.message) || exception);
		}
		event.source.postMessage(
			{ source: 'pi-preview-bridge', id: data.id, token: token, result: result, error: error },
			event.origin,
		);
	});
})();