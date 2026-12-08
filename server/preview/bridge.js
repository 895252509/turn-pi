/**
 * 预览 bridge 脚本（/api/preview/bridge.js 下发，由 /api/files/render 注入到被预览页面）。
 *
 * 跑在沙箱 iframe（不透明源）里，与面板之间用 postMessage 通信：
 *   - token 来自 <meta name="pi-preview-token">（服务端渲染时生成），
 *     父侧每条命令必须带上它，bridge 只应答 token 匹配的 messages；
 *   - 双向消息都用 source 字段区分身份（'pi-preview-panel' / 'pi-preview-bridge'）。
 *
 * 命令：ping / snapshot / click / fill / scroll / focus。
 * 标定（mark）与 fill_secret 在任务 6–7 追加，见
 * docs/superpowers/plans/2026-12-08-html-preview-bridge-phase1.md。
 */
(() => {
	const meta = document.querySelector('meta[name="pi-preview-token"]');
	const token = meta && meta.getAttribute('content');
	if (!token) return; // 不是经渲染端点注入的页面，不启用

	const MAX_SNAPSHOT_ELEMENTS = 200;
	const INTERACTIVE_SELECTOR = [
		'a', 'button', 'input', 'select', 'textarea', 'summary', 'label',
		'[onclick]', '[role=button]', '[role=link]', '[role=tab]', '[role=checkbox]',
		'[role=radio]', '[role=switch]', '[role=menuitem]', '[role=option]',
		'[tabindex]:not([tabindex="-1"])', '[contenteditable]',
	].join(',');

	function cssEscape(value) {
		return window.CSS && CSS.escape ? CSS.escape(value) : String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
	}

	/** 稳定选择器：优先 #id，否则结构路径（tagName + nth-of-type，最多 8 层）。 */
	function selectorFor(element) {
		if (element.id) return `#${cssEscape(element.id)}`;
		const parts = [];
		let node = element;
		while (node && node.nodeType === 1 && parts.length < 8) {
			let part = node.tagName.toLowerCase();
			const parent = node.parentNode;
			if (parent && parent.nodeType === 1) {
				const siblings = Array.prototype.filter.call(parent.children, (child) => child.tagName === node.tagName);
				if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
			}
			parts.unshift(part);
			node = parent;
		}
		return parts.join(' > ');
	}

	function visibleText(element) {
		const text = (element.innerText || element.textContent || '').trim().replace(/\s+/g, ' ');
		return text.length > 80 ? `${text.slice(0, 80)}…` : text;
	}

	function isVisible(element) {
		const rect = element.getBoundingClientRect();
		if (rect.width === 0 && rect.height === 0) return false;
		const style = window.getComputedStyle(element);
		return style.visibility !== 'hidden' && style.display !== 'none';
	}

	function describe(element) {
		const rect = element.getBoundingClientRect();
		const info = {
			selector: selectorFor(element),
			tag: element.tagName.toLowerCase(),
			text: visibleText(element),
			rect: {
				x: Math.round(rect.x), y: Math.round(rect.y),
				width: Math.round(rect.width), height: Math.round(rect.height),
			},
		};
		if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) {
			info.type = element.tagName.toLowerCase() === 'input' ? (element.type || 'text') : element.tagName.toLowerCase();
			info.name = element.name || '';
			info.placeholder = element.placeholder || '';
			// password 的 value 不回传；其余类型回传当前值，帮助 agent 判断表单状态。
			if (element.type !== 'password') info.value = String(element.value ?? '').slice(0, 80);
			info.disabled = Boolean(element.disabled);
		} else {
			info.disabled = Boolean(element.disabled ?? element.getAttribute('aria-disabled'));
		}
		return info;
	}

	function pageSummary() {
		return {
			title: document.title || '',
			url: location.href,
			scrollY: Math.round(window.scrollY || window.pageYOffset || 0),
		};
	}

	function requireElement(selector) {
		let element;
		try {
			element = document.querySelector(selector);
		} catch {
			throw new Error(`选择器不合法：${selector}`);
		}
		if (!element) throw new Error(`未找到元素：${selector}（先 browser_snapshot 看看当前页面有什么）`);
		return element;
	}

	/** 原生 value setter + input/change 事件，兼容 React/Vue 受控组件。 */
	function setValue(element, value) {
		const prototype =
			element instanceof HTMLTextAreaElement
				? HTMLTextAreaElement.prototype
				: element instanceof HTMLSelectElement
					? HTMLSelectElement.prototype
					: HTMLInputElement.prototype;
		const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value');
		if (descriptor && descriptor.set) descriptor.set.call(element, value);
		else element.value = value;
		element.dispatchEvent(new Event('input', { bubbles: true }));
		element.dispatchEvent(new Event('change', { bubbles: true }));
	}

	function snapshot() {
		const elements = Array.from(document.querySelectorAll(INTERACTIVE_SELECTOR))
			.filter(isVisible)
			.slice(0, MAX_SNAPSHOT_ELEMENTS)
			.map(describe);
		return { page: pageSummary(), count: elements.length, elements };
	}

	function click(payload) {
		const element = requireElement(String(payload && payload.selector));
		element.scrollIntoView({ block: 'center', inline: 'nearest' });
		if (typeof element.click === 'function') element.click();
		else element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
		return { ok: true, ...describe(element), page: pageSummary() };
	}

	function fill(payload) {
		const selector = String(payload && payload.selector);
		const value = String(payload && payload.value != null ? payload.value : '');
		const element = requireElement(selector);
		element.scrollIntoView({ block: 'center', inline: 'nearest' });
		if (element instanceof HTMLSelectElement) {
			const option =
				Array.from(element.options).find((item) => item.value === value) ||
				Array.from(element.options).find((item) => item.text.trim() === value.trim());
			if (!option) throw new Error(`下拉框没有选项：${value}`);
			setValue(element, option.value);
		} else if (element instanceof HTMLInputElement && (element.type === 'checkbox' || element.type === 'radio')) {
			const want = value === 'true' || value === '1' || value === 'checked';
			if (element.checked !== want) {
				element.click();
			}
		} else {
			setValue(element, value);
		}
		element.dispatchEvent(new Event('focus', { bubbles: false }));
		return { ok: true, selector: selectorFor(element), page: pageSummary() };
	}

	function scroll(payload) {
		const selector = payload && payload.selector;
		if (selector) {
			const element = requireElement(String(selector));
			element.scrollIntoView({ block: 'center', inline: 'nearest' });
		} else if (payload && payload.to === 'bottom') {
			window.scrollTo(0, document.documentElement.scrollHeight);
		} else {
			window.scrollTo({ top: 0 });
		}
		return { ok: true, page: pageSummary() };
	}

	function focus(payload) {
		const element = requireElement(String(payload && payload.selector));
		element.focus();
		return { ok: true, selector: selectorFor(element), page: pageSummary() };
	}

	const handlers = {
		ping: () => 'pong',
		snapshot: () => snapshot(),
		click: (payload) => click(payload),
		fill: (payload) => fill(payload),
		scroll: (payload) => scroll(payload),
		focus: (payload) => focus(payload),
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