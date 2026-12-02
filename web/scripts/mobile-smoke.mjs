/**
 * 移动端 / 断点的浏览器验证（需要先启动 server，并有 chromium 或一个可连的 CDP 端点）。
 *
 *   npx playwright-core install chromium
 *   npm run build:web && npm start
 *   BASE_URL=http://127.0.0.1:44100 npm run smoke:mobile
 *   # 服务开了访问令牌时，用 TOKEN 走一次 /?token= 拿 Cookie
 *   BASE_URL=http://127.0.0.1:44100 TOKEN=xxx npm run smoke:mobile
 *
 * 如果本机没有 chromium，可以连一个已经开着的 Chrome：
 *   CDP_URL=http://bt-chrome:9222 npm run smoke:mobile
 * （连别人的浏览器时结束时只断开、不关闭它）
 *
 * 断言：390px 抽屉与抽屉内模块条；1024px 上下文列自动收起；
 * 1280 / 1440 的聊天区宽度与 rail 宽度；右栏抽屉与 Esc 关闭后的 inert 行为；
 * MCP 主操作按钮（组件库 primary）与旁边 ghost 按钮在 PC / 手机两套刻度下同高。
 *
 * 几何断言全部在「真机条件」下跑：CDP 注入 iPhone 14 Pro 的非零安全区
 * （top 47 / bottom 34），先验证 env() 真的读到了 47/34，再量页面级 scrollWidth/
 * scrollHeight、横向溢出容器清单、画到视口外的元素清单。env() 读不到就直判失败
 * —— 上一轮就是因为在 env=0 的环境里「通过」而被假绿。
 *
 * 「纵向滚动条占位」为什么分两条上下文（K26，机制见 docs/hub-known-issues.md）：
 *   ① chromium headless 默认带 `--hide-scrollbars`，经典滚动条在渲染层就被藏了，
 *      探针盒子量出来是 0px；
 *   ② `isMobile: true` 会强制 overlay 滚动条，`offsetWidth - clientWidth` 恒为 0。
 * 两条叠加的结果是「100vw + 滚动条」这类溢出在这套断言里根本不存在。所以：
 *   · 移动端 lane（isMobile: true）：保留全部几何断言，只把占位数字打出来（0 是
 *     overlay 的预期值，不是「没问题」）；
 *   · 经典滚动条 lane（isMobile: false + `ignoreDefaultArgs: ['--hide-scrollbars']`）：
 *     专门量纵向滚动条的真实占位，**≤ 0 直接判失败**，并在同一上下文里重跑越界清单。
 */
import { chromium } from 'playwright-core';

const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:44100';
/** 服务开了访问令牌时用它换 Cookie（`/?token=` 校验后 302 掉 query）。 */
const TOKEN = process.env.TOKEN ?? '';
const ENTRY = TOKEN ? `/?token=${encodeURIComponent(TOKEN)}` : '/';
const CDP_URL = process.env.CDP_URL ?? '';
const failures = [];
/** 通过计数：收尾时打印「几项通过 / 几项失败」。 */
let passed = 0;
/** 移动端抽屉里的模块入口数；与桌面 rail 对账（模块列表是同一份数据源）。 */
let mobileModCount = 0;
let desktopModCount = 0;
const check = (condition, message) => {
	if (condition) {
		passed += 1;
		console.log('ok  :', message);
	} else {
		failures.push(message);
		console.error('FAIL:', message);
	}
};

/** 启动失败时说清缺什么（不许静默跳过：一律 exit 1）。 */
const launchHint = (error) => {
	const text = String(error);
	if (/Executable doesn't exist|ENOENT|not found|browserType.launch/i.test(text))
		return '本机没有 chromium 可执行文件：npx playwright-core install chromium（或用 CDP_URL 连一个已经开着的 Chrome）';
	if (/Missing X server|Xvfb|error while loading shared libraries|host system is missing/i.test(text))
		return 'chromium 缺系统依赖（X11 / 共享库）：npx playwright-core install --with-deps chromium';
	return '无法启动 chromium：npx playwright-core install chromium';
};

let browser;
try {
	browser = CDP_URL
		? await chromium.connectOverCDP(CDP_URL)
		: // 默认启动参数带 `--hide-scrollbars`：它把经典滚动条的占位整个抹掉（量出来 0px），
			// 「100vw + 10px 滚动条」这类溢出于是永远不出现。摘掉它，经典滚动条 lane 才量得到真占位。
			await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
} catch (error) {
	console.error(
		CDP_URL
			? `无法连接 CDP 端点 ${CDP_URL}，确认容器在跑且端口可达（这一步不会跳过）`
			: launchHint(error),
	);
	console.error(String(error).split('\n')[0]);
	process.exit(1);
}

const isVisible = (rect, width) => Boolean(rect && rect.width > 0 && rect.left < width && rect.right > 0);
const panelRect = (page) =>
	page.evaluate(() => {
		const node = document.querySelector('#panel');
		if (!node) return null;
		const rect = node.getBoundingClientRect();
		return { left: rect.left, right: rect.right, width: rect.width, cls: node.className, inert: node.inert };
	});

// ---------- 移动端 ----------
{
	const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
	const errors = [];
	page.on('pageerror', (error) => errors.push(String(error)));
	await page.goto(`${BASE}${ENTRY}`, { waitUntil: 'networkidle' });
	await page.waitForTimeout(400);

	check((await page.locator('#panel').count()) === 0, '移动端首屏不渲染右栏');
	check((await page.locator('#backdrop').isHidden()) === true, '移动端首屏没有遮罩');

	await page.click('#menu');
	await page.waitForSelector('.rail.open');
	await page.waitForTimeout(300);
	const rail = await page.evaluate(() => {
		const node = document.querySelector('.rail');
		const rect = node.getBoundingClientRect();
		return { left: rect.left, right: rect.right, width: rect.width, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth };
	});
	check(rail.left >= 0 && rail.right <= 390, `左侧抽屉不超出屏幕（${rail.width}px / 390px）`);
	check(rail.width <= 390 - 32, '左侧抽屉给遮罩留出可点击区域');
	check(rail.scrollWidth <= rail.clientWidth + 1, '左侧抽屉没有横向溢出');
	// 模块数不写死：模块会增减，这里只守「至少 4 个」，并在桌面端拿 rail 的模块数对账。
	mobileModCount = await page.locator('#rail-mods .rail-mods-btn').count();
	check(mobileModCount >= 4, `抽屉顶部有模块入口（${mobileModCount} 个）`);
	check((await page.locator('.rail-nav').count()) === 0, '移动端不渲染常驻 icon rail');
	check((await page.locator('.rail-foot #rail-settings-toggle').count()) === 1, '设置入口只在抽屉底部出现一份');

	await page.click('#rail-mods .rail-mods-btn[data-module="skills"]');
	await page.waitForSelector('#skills-view');
	check((await page.locator('.rail.open').count()) === 0, '从模块条切模块后抽屉自动关上');
	check(page.url().endsWith('#/skills'), '模块条切换写回 hash');
	// 模块视图自己也有模块条（与抽屉里那份同源）：取可见的那份切回对话。
	// 注意：抽屉未卸载，选择器会同时命中两份（两份都用了 #rail-mods），.last() 是模块页里的那份。
	await page.locator('#rail-mods .rail-mods-btn[data-module="chat"]').last().click();
	await page.waitForTimeout(400);
	check((await page.locator('.chat').count()) === 1, '模块条可以回到对话');
	await page.click('#menu');
	await page.waitForSelector('.rail.open');
	await page.waitForTimeout(250);
	await page.keyboard.press('Escape');
	await page.waitForTimeout(400);

	await page.click('#toggle-panel');
	await page.waitForSelector('#panel.open');
	await page.waitForTimeout(300);
	let rect = await panelRect(page);
	check(isVisible(rect, 390), '点击「右栏」后抽屉在视口内');
	check((await page.locator('.guide-card').count()) === 2, '抽屉打开时显示 Guide');
	// Guide 的入口跟着功能表走（现在只有文件 / 检索）；旧的「沉淀」tab 已下线。
	await page.locator('.guide-card', { hasText: '检索' }).click();
	await page.waitForSelector('.search-body');
	check((await page.locator('.search-body').count()) > 0, 'Guide 可进入检索 tab');
	check(rect?.inert === false, '抽屉打开时不 inert');
	check((await page.locator('#backdrop').isVisible()) === true, '抽屉打开时显示遮罩');

	await page.keyboard.press('Escape');
	await page.waitForTimeout(400);
	rect = await panelRect(page);
	check(rect !== null, '关闭后抽屉实例保留（为了滑出动画）');
	check(!rect?.cls.includes('open'), '关闭后移除 open class');
	check(Boolean(rect?.inert), '关闭后 inert，焦点无法进入');
	check(!isVisible(rect, 390), '关闭后完全移出视口');

	await page.reload({ waitUntil: 'networkidle' });
	await page.waitForTimeout(400);
	check((await page.locator('#panel').count()) === 0, '刷新后重新回到默认关闭');
	check(errors.length === 0, `移动端无页面错误${errors.length ? `：${errors[0]}` : ''}`);
	await page.close();
}

// ---------- 真机条件：非零安全区 + 越界元素清单 ----------
// 上一轮的 mobile-smoke 在这里「通过」了，但真机仍然复现。原因：headless 在没有
// 安全区的页面上 env(safe-area-inset-*) 恒为 0、地址栏也不会伸缩，那些断言等于没测。
// 这里用 CDP 注入 iPhone 14 Pro 的安全区（顶 47 / 底 34），并且先确认 env() 真的
// 读到了非零值 —— 读不到就判失败，不允许在 env=0 的环境里给出绿色。
const SAFE = { top: 47, bottom: 34 };
/** 长路径 / URL / 分支名：真实 server 文本里出现过，但不可断行。 */
const LONG_TOKEN =
	'mcp__host_exec__/Users/somebody/Library/Application Support/very-long-directory-name/bin/cli.mjs/and-more';

const applySafeArea = async (page) => {
	try {
		const cdp = await page.context().newCDPSession(page);
		await cdp.send('Emulation.setSafeAreaInsetsOverride', {
			insets: { top: SAFE.top, left: 0, bottom: SAFE.bottom, right: 0 },
		});
		return { ok: true };
	} catch (error) {
		return { ok: false, error: String(error).split('\n')[0] };
	}
};

/** 用一个探针元素把 env() 算成可比较的数字（算不了就是 0）。 */
const envInsets = (page) =>
	page.evaluate(() => {
		const probe = document.createElement('div');
		probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;pointer-events:none;';
		probe.style.paddingTop = 'env(safe-area-inset-top)';
		probe.style.paddingBottom = 'env(safe-area-inset-bottom)';
		document.body.appendChild(probe);
		const style = getComputedStyle(probe);
		const out = { top: parseFloat(style.paddingTop) || 0, bottom: parseFloat(style.paddingBottom) || 0 };
		probe.remove();
		return out;
	});

/**
 * 越界清单（断言失败时打印的就是它）：
 *   scrollers —— 自身可横向滚动、被内容撑宽的容器（allowed = 代码块 / 表格，本来就该滚）
 *   outside   —— 真的画到视口外、且没有祖先把它裁掉的元素
 *   masked    —— 用 `overflow:hidden` 把横向溢出裁掉的元素（页面级 scrollWidth 一点不变，
 *                于是「没有溢出」是假的；单行省略号截断是设计如此，不算掩盖）
 */
const overflowReport = (page) =>
	page.evaluate(() => {
		const vw = innerWidth;
		const vh = innerHeight;
		const selectorOf = (el) => {
			const parts = [];
			for (let node = el; node && node.nodeType === 1 && parts.length < 4; node = node.parentElement) {
				let part = node.tagName.toLowerCase();
				if (node.id) part += `#${node.id}`;
				if (typeof node.className === 'string' && node.className)
					part += `.${node.className.trim().split(/\s+/).slice(0, 2).join('.')}`;
				parts.unshift(part);
			}
			return parts.join(' > ');
		};
		const clippedByAncestor = (el) => {
			for (let node = el.parentElement; node && node !== document.documentElement; node = node.parentElement) {
				const style = getComputedStyle(node);
				if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
				const rect = node.getBoundingClientRect();
				if (rect.right <= vw + 1 && rect.left >= -1) return true;
			}
			return false;
		};
		const scrollers = [];
		for (const el of document.querySelectorAll('*')) {
			const style = getComputedStyle(el);
			if (style.overflowX !== 'auto' && style.overflowX !== 'scroll') continue;
			if (el.scrollWidth <= el.clientWidth + 1) continue;
			scrollers.push({
				sel: selectorOf(el),
				scrollWidth: el.scrollWidth,
				clientWidth: el.clientWidth,
				allowed: el.closest('pre, table') !== null || el.matches('pre, table'),
			});
		}
		const outside = [];
		const seen = new Set();
		for (const el of document.querySelectorAll('*')) {
			const rect = el.getBoundingClientRect();
			if (rect.width === 0 && rect.height === 0) continue;
			if (rect.right <= vw + 1 && rect.bottom <= vh + 1 && rect.left >= -1) continue;
			// 完全在视口外（关着的抽屉）不是越界，是「本来就在视口外」。
			if (rect.right < 0 || rect.left > vw || rect.bottom < 0 || rect.top > vh) continue;
			if (clippedByAncestor(el)) continue;
			const sel = selectorOf(el);
			if (seen.has(sel)) continue;
			seen.add(sel);
			const style = getComputedStyle(el);
			outside.push({
				sel,
				over: `right+${(rect.right - vw).toFixed(1)} bottom+${(rect.bottom - vh).toFixed(1)} left+${(-rect.left).toFixed(1)}`,
				box: `${Math.round(rect.width)}x${Math.round(rect.height)}`,
				computed: `position:${style.position} transform:${style.transform} padding:${style.padding} margin:${style.margin} width:${style.width} height:${style.height} overflow:${style.overflowX}/${style.overflowY}`,
			});
		}
		const masked = [];
		for (const el of document.querySelectorAll('body *')) {
			const style = getComputedStyle(el);
			if (style.overflowX !== 'hidden' && style.overflowX !== 'clip') continue;
			if (el.scrollWidth <= el.clientWidth + 1) continue;
			// 单行截断（省略号 / nowrap）是有意为之，不在这条里算账。
			if (style.textOverflow === 'ellipsis' || style.whiteSpace === 'nowrap') continue;
			masked.push({ sel: selectorOf(el), over: el.scrollWidth - el.clientWidth, overflowX: style.overflowX });
		}
		const doc = document.scrollingElement;
		return {
			doc: { sw: doc.scrollWidth, cw: doc.clientWidth, sh: doc.scrollHeight, ch: doc.clientHeight },
			body: {
				sw: document.body.scrollWidth,
				cw: document.body.clientWidth,
				sh: document.body.scrollHeight,
				ch: document.body.clientHeight,
			},
			scrollers,
			outside,
			masked,
		};
	});

/**
 * 纵向滚动条占位的两个数字（都不猜，直接量）：
 *   probeGutter —— 页面里临时插一个 `overflow-y: scroll` 的固定尺寸探针盒子，
 *                  `offsetWidth - clientWidth` 就是浏览器在这个上下文里的滚动条厚度；
 *   boxGutter   —— 真实纵向滚动容器 `#messages` 的 `offsetWidth - clientWidth`（应用级证据）；
 *   boxScrolls  —— 它是不是真的在纵向滚。**这个字段是关键**：占位 0 有两种原因，
 *                  「overlay 滚动条」和「根本不需要滚动条」，不带它会把两者混为一谈。
 * 量完把注入的填充块拿掉，不影响后面的断言。
 */
const scrollbarGutter = (page) =>
	page.evaluate(() => {
		const probe = document.createElement('div');
		probe.style.cssText =
			'position:fixed;top:0;left:0;width:100px;height:50px;overflow-y:scroll;visibility:hidden;pointer-events:none';
		probe.innerHTML = '<div style="height:500px"></div>';
		document.body.appendChild(probe);
		const probeGutter = probe.offsetWidth - probe.clientWidth;
		probe.remove();

		const box = document.getElementById('messages');
		let filler = null;
		if (box && box.scrollHeight <= box.clientHeight + 1) {
			filler = document.createElement('div');
			filler.style.height = '3000px';
			box.appendChild(filler);
		}
		const out = {
			docGutter: window.innerWidth - document.documentElement.clientWidth,
			probeGutter,
			boxGutter: box ? box.offsetWidth - box.clientWidth : -1,
			boxScrolls: box ? box.scrollHeight > box.clientHeight + 1 : false,
		};
		if (filler) filler.remove();
		return out;
	});

/** 往中枢里插一张「最坏情况」的计划卡：长路径 / URL / 分支名走完生产 CSS 类名。 */
const hostileHub = async (page) => {
	// 计划卡片只在自己那个 tab 里参与布局（未激活的 section 是 display:none，
	// 量出来全是 0/0 —— 那种数字不能当证据）。先切到计划 tab。
	const planTab = page.locator('.hub-tab', { hasText: '计划' }).first();
	if (await planTab.count()) {
		await planTab.click();
		await page.waitForTimeout(500);
	}
	await page.evaluate((LONG) => {
		const view = document.querySelector('.hub-view');
		if (!view) return;
		const section = document.createElement('section');
		section.className = 'hub-section';
		section.innerHTML =
			`<div class="hub-section-head"><h2>压力测试</h2><span class="hub-muted">${LONG}</span></div>` +
			`<div class="hub-plan-group"><div class="hub-plan-group-head"><strong>${LONG}</strong><span class="hub-muted">${LONG}</span></div>` +
			`<article class="hub-plan status-active"><header class="hub-plan-head"><div class="hub-plan-title"><strong>${LONG}</strong><span class="hub-muted">${LONG}</span></div><span class="hub-plan-progress">2/3</span></header>` +
			`<ol class="hub-plan-steps"><li class="hub-plan-step"><span class="hub-plan-dot"></span><div class="hub-plan-step-main"><div class="hub-plan-step-title"><strong>${LONG}</strong></div><div class="hub-plan-step-meta">${LONG}</div></div></li></ol>` +
			`<div class="hub-plan-structure"><div class="hub-plan-structure-line"><span class="hub-plan-structure-op op-add">+</span><code>${LONG}</code></div></div>` +
			`<ul class="hub-plan-cleanup-list"><li class="hub-plan-cleanup-item is-removed"><span class="hub-plan-cleanup-kind">worktree</span><code>${LONG}</code></li></ul>` +
			`</article></div>`;
		view.appendChild(section);
	}, LONG_TOKEN);
	await page.waitForTimeout(150);
	return page.evaluate(() => {
		const view = document.querySelector('.hub-view');
		// display:none 的 tab 里的卡片 clientWidth 是 0，不能拿来当证据，跳过。
		const cards = [...document.querySelectorAll('.hub-plan')]
			.map((card) => ({ scrollWidth: card.scrollWidth, clientWidth: card.clientWidth }))
			.filter((card) => card.clientWidth > 0);
		const widest = cards.reduce((acc, item) => Math.max(acc, item.scrollWidth - item.clientWidth), 0);
		const worst = cards.find((item) => item.scrollWidth - item.clientWidth === widest);
		return {
			viewScrollWidth: view?.scrollWidth ?? 0,
			viewClientWidth: view?.clientWidth ?? 0,
			cardCount: cards.length,
			widestCardScrollWidth: worst?.scrollWidth ?? 0,
			widestCardClientWidth: worst?.clientWidth ?? 0,
		};
	});
};

// ---------- 消息内容不许把消息列撑成「纵横双向滚动」----------
// 回归方式：往真实的 #messages 里插一段敌意内容（1400px 宽图 + 超长不换行代码行 +
// 12 列宽表格），然后看主滚动容器自己有没有被撑宽。happy-dom / 单测看不出这种几何问题，
// 只能真浏览器量。表格与代码块是**允许**横滚的两个容器（`.msg .body table/pre` 都是
// display:block + overflow-x:auto），所以它们不只参加「不许撑宽」，还要反向确认它们
// 真的在自己里面横滚、而不是被 `overflow:hidden` 裁掉。
const hostileScroll = async (page) => {
	await page.evaluate(() => {
		const box = document.querySelector('#messages');
		if (!box) return;
		const svg =
			"data:image/svg+xml," +
			encodeURIComponent(
				"<svg xmlns='http://www.w3.org/2000/svg' width='1400' height='320'><rect width='1400' height='320' fill='%237aa2f7'/></svg>",
			);
		// 24 列（≈700px 宽）: 必须比 430px 视口下的消息列更宽，否则反向断言在某些宽度上量不到横滚。
		const cells = () => `<tr>${'<td>cell-content-12-wide</td>'.repeat(24)}</tr>`;
		const msg = document.createElement('div');
		msg.className = 'msg assistant';
		msg.innerHTML =
			`<div class="stream"><div class="body"><p><img alt="宽截图" src="${svg}"></p>` +
			`<div class="code-block" data-lang="ts"><pre><code>${'const veryLongLine = 1; '.repeat(80)}</code></pre></div>` +
			`<table><tbody>${cells()}${cells()}${cells()}${cells()}</tbody></table></div></div>`;
		box.appendChild(msg);
	});
	await page.waitForTimeout(120);
	return page.evaluate(() => {
		const box = document.getElementById('messages');
		const pre = box?.querySelector('pre');
		const img = box?.querySelector('img');
		const table = box?.querySelector('table');
		const rect = (el) => (el ? el.getBoundingClientRect().right : 0);
		return {
			boxScrollWidth: box?.scrollWidth ?? 0,
			boxClientWidth: box?.clientWidth ?? 0,
			boxRight: rect(box),
			imgRight: rect(img),
			preScrollWidth: pre?.scrollWidth ?? 0,
			preClientWidth: pre?.clientWidth ?? 0,
			tableScrollWidth: table?.scrollWidth ?? 0,
			tableClientWidth: table?.clientWidth ?? 0,
			tableRight: rect(table),
			tableOverflowX: table ? getComputedStyle(table).overflowX : '',
		};
	});
};

/**
 * 页面级 / 容器级「没有溢出」四件套（移动端与经典滚动条两条 lane 共用同一套判据，
 * 一个字不放宽）：
 *   ① 页面级 document / body 的 scrollWidth/Height 与 clientWidth/Height 相等；
 *   ② 没有被撑出横向滚动的容器（pre / table 除外，它们本来就该横滚）；
 *   ③ 没有元素画到视口外；
 *   ④ 没有用 `overflow:hidden` 把横向溢出裁掉（裁掉后页面级 scrollWidth 一点不变）。
 */
const assertClean = (prefix, label, report) => {
	const pageLevel =
		report.doc.sw === report.doc.cw &&
		report.doc.sh === report.doc.ch &&
		report.body.sw === report.body.cw &&
		report.body.sh === report.body.ch;
	check(
		pageLevel,
		`${prefix} ${label}：页面级不滚（document ${report.doc.sw}/${report.doc.cw} × ${report.doc.sh}/${report.doc.ch}，body ${report.body.sw}/${report.body.cw} × ${report.body.sh}/${report.body.ch}）`,
	);
	const horizontal = report.scrollers.filter((item) => !item.allowed);
	if (horizontal.length) console.error('     横向溢出的容器：', JSON.stringify(horizontal, null, 1));
	check(horizontal.length === 0, `${prefix} ${label}：没有容器被撑出横向滚动（${horizontal.length} 个）`);
	if (report.outside.length) console.error('     越界元素清单：', JSON.stringify(report.outside, null, 1));
	check(report.outside.length === 0, `${prefix} ${label}：没有元素画到视口外（${report.outside.length} 个）`);
	if (report.masked.length)
		console.error('     用 overflow:hidden 掩盖横向溢出的元素：', JSON.stringify(report.masked, null, 1));
	check(report.masked.length === 0, `${prefix} ${label}：没有元素用 overflow:hidden 掩盖横向溢出（${report.masked.length} 个）`);
};

for (const [w, h] of [[375, 667], [390, 844], [430, 932]]) {
	const page = await browser.newPage({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
	const safe = await applySafeArea(page);
	check(safe.ok, `${w}px 安全区注入成功${safe.ok ? '' : `（失败：${safe.error}）`}`);
	await page.goto(`${BASE}${ENTRY}`, { waitUntil: 'networkidle' });
	await page.waitForTimeout(900);

	// 先验环境：env() 读不到非零值就说明这套断言又退化成「假绿」了，直接失败。
	const insets = await envInsets(page);
	check(
		insets.top === SAFE.top && insets.bottom === SAFE.bottom,
		`${w}px env(safe-area-inset-*) = ${insets.top}/${insets.bottom}（期望 ${SAFE.top}/${SAFE.bottom}；读不到就不是真机条件）`,
	);

	const assertCleanHere = (label, report) => assertClean(`${w}px`, label, report);

	// 移动端 lane 的滚动条占位：`isMobile: true` 强制 overlay，所以量出来是 0。
	// 这里把数字打印出来（不是只看断言真假），同时验一下「它真的在纵滚」——
	// 不带这个前提，0px 到底是 overlay 还是「根本不需要滚动条」就分不开。
	// 真机那种经典滚动条占位在下面的「经典滚动条 lane」里量。
	const lane = await scrollbarGutter(page);
	console.log(
		`移动端 lane（isMobile:true）${w}px 滚动条占位 = ${lane.boxGutter}px` +
			`（消息列 offsetWidth-clientWidth；浏览器探针 ${lane.probeGutter}px，纵滚 ${lane.boxScrolls ? '是' : '否'}）`,
	);
	check(lane.boxScrolls, `${w}px 移动端 lane 的消息列确实在纵向滚动（0px 占位是 overlay，不是「没有滚动条」）`);

	assertCleanHere('聊天页', await overflowReport(page));

	// 敌意内容：1400px 宽图 + 超长不换行代码行 + 超长不可断 token
	const m = await hostileScroll(page);
	check(
		m.boxScrollWidth <= m.boxClientWidth + 1,
		`${w}px 消息区没有横向滚动（scrollWidth ${m.boxScrollWidth} / clientWidth ${m.boxClientWidth}）`,
	);
	check(m.imgRight <= m.boxRight + 1, `${w}px 宽图片被约束在消息列内（right ${m.imgRight} ≤ ${m.boxRight}）`);
	check(
		m.preScrollWidth > m.preClientWidth,
		`${w}px 长代码行仍在自己容器里横滚（pre ${m.preScrollWidth} / ${m.preClientWidth}）`,
	);
	check(
		m.tableScrollWidth > m.tableClientWidth,
		`${w}px 宽表格仍在自己容器里横滚（table ${m.tableScrollWidth} / ${m.tableClientWidth}）`,
	);
	check(
		m.tableOverflowX === 'auto' || m.tableOverflowX === 'scroll',
		`${w}px 表格靠横滚而不是 overflow:hidden 藏溢出（overflow-x: ${m.tableOverflowX}）`,
	);
	check(m.tableRight <= m.boxRight + 1, `${w}px 宽表格不超过消息列（right ${m.tableRight} ≤ ${m.boxRight}）`);
	assertCleanHere('聊天页 + 敌意内容', await overflowReport(page));

	// 中枢：`.hub-view` 是 overflow:auto 的纵向滚动容器（overflow-x 因此也算 auto），
	// 里面的文本是 server / agent 写的任意字符串。长路径 / URL / 分支名不许把它撑成双向滚动。
	await page.goto(`${BASE}${ENTRY}#/hub`, { waitUntil: 'networkidle' });
	await page.waitForTimeout(1200);
	assertCleanHere('中枢页', await overflowReport(page));
	const hub = await hostileHub(page);
	check(hub.cardCount >= 1, `${w}px 中枢页有已被布局的计划卡可量（${hub.cardCount} 张）`);
	check(
		hub.viewScrollWidth <= hub.viewClientWidth + 1,
		`${w}px 中枢页长 token 不撑宽滚动容器（.hub-view ${hub.viewScrollWidth} / ${hub.viewClientWidth}）`,
	);
	check(
		hub.widestCardScrollWidth <= hub.widestCardClientWidth + 1,
		`${w}px 计划卡内部自己消化长 token，不靠 overflow 裁（${hub.widestCardScrollWidth} / ${hub.widestCardClientWidth}）`,
	);
	assertCleanHere('中枢页 + 长 token', await overflowReport(page));

	// 地址栏 / 工具栏：可视高度和布局视口不是同一个数时，页面级仍然不许滚。
	// ① JS 量到的可视高度比动态视口大（工具栏刚收起、或旧浏览器只有 100vh）
	await page.evaluate(() => document.documentElement.style.setProperty('--app-height', `${innerHeight + 60}px`));
	await page.waitForTimeout(150);
	const taller = await overflowReport(page);
	check(
		taller.body.sh === taller.body.ch && taller.doc.sh === taller.doc.ch,
		`${w}px --app-height=视口+60 时 body 没被撑高（body ${taller.body.sh}/${taller.body.ch}，document ${taller.doc.sh}/${taller.doc.ch}）`,
	);

	// ② 可视高度比布局视口小（iOS 工具栏可见的常态）：抽屉要贴可视底边，
	//    不能用 top:0;bottom:0 贴布局视口，否则底部（设置入口）被工具栏盖掉。
	//    抽屉只在对话视图里（#menu 在 .chat-head 里），先回对话页。
	await page.goto(`${BASE}${ENTRY}`, { waitUntil: 'networkidle' });
	await page.waitForTimeout(600);
	await page.evaluate(() => document.documentElement.style.setProperty('--app-height', `${innerHeight - 99}px`));
	await page.waitForTimeout(150);
	await page.click('#menu');
	await page.waitForSelector('.rail.open');
	await page.waitForTimeout(350);
	const drawer = await page.evaluate(() => {
		const rail = document.querySelector('.rail').getBoundingClientRect();
		const app = document.querySelector('.app').getBoundingClientRect();
		return { railBottom: Math.round(rail.bottom), appBottom: Math.round(app.bottom) };
	});
	check(
		drawer.railBottom === drawer.appBottom,
		`${w}px 抽屉高度跟随可视视口（底部 ${drawer.railBottom} / 应用底部 ${drawer.appBottom}）`,
	);
	await page.close();
}

// ---------- iOS 自动放大：< 16px 的输入框会让页面变成可左右拖 ----------
// 输入框聚焦时 iOS 会放大页面；可视视口比布局视口窄之后，用户看到的就是「横向能滚」。
// 不用 maximum-scale=1 去堵（那会禁掉用户缩放），把移动端输入框统一到 16px。
for (const view of ['skills', 'jobs', 'chat']) {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
	await page.goto(`${BASE}${ENTRY}#/${view}`, { waitUntil: 'networkidle' });
	await page.waitForTimeout(700);
	const small = await page.evaluate(() => {
		const skip = new Set(['checkbox', 'radio', 'range', 'color', 'file', 'hidden']);
		const out = [];
		for (const el of document.querySelectorAll('input, textarea, select')) {
			if (skip.has(el.type)) continue;
			const rect = el.getBoundingClientRect();
			if (rect.width === 0 && rect.height === 0) continue;
			const size = parseFloat(getComputedStyle(el).fontSize);
			if (size < 16) out.push(`${el.tagName.toLowerCase()[0]}${el.type ? `[${el.type}]` : ''}=${size}px`);
		}
		return out;
	});
	check(small.length === 0, `${view} 页输入框字号 ≥16px（${small.length ? small.join(' / ') : 'ok'}）`);
	await page.close();
}

// ---------- 真机诊断面板：`?diag=1` 才出现，且自己不许引入溢出 ----------
// 真机上「谁在滚、谁越界」只能靠它报数字；所以它不能在普通访问里出现，也不能把页面撑宽。
{
	const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
	await page.goto(`${BASE}${ENTRY}`, { waitUntil: 'networkidle' });
	await page.waitForTimeout(500);
	check((await page.locator('#pi-diag').count()) === 0, '不带 ?diag=1 时不渲染诊断面板');

	await page.goto(`${BASE}${ENTRY}${ENTRY.includes('?') ? '&' : '?'}diag=1`, { waitUntil: 'networkidle' });
	await page.waitForTimeout(1200);
	const diag = await page.evaluate(() => {
		const panel = document.getElementById('pi-diag');
		if (!panel) return null;
		const rect = panel.getBoundingClientRect();
		const style = getComputedStyle(panel);
		const outside = [];
		for (const el of document.querySelectorAll('body *')) {
			if (el.closest('#pi-diag')) continue;
			const r = el.getBoundingClientRect();
			if (r.width === 0 && r.height === 0) continue;
			if (r.right <= innerWidth + 1 || r.right < 0 || r.left > innerWidth) continue;
			const cs = getComputedStyle(el);
			if (cs.overflowX !== 'visible' && el.getBoundingClientRect().right <= innerWidth + 1) continue;
			outside.push(`${el.tagName.toLowerCase()}+${(r.right - innerWidth).toFixed(0)}`);
		}
		return {
			right: Math.round(rect.right),
			position: style.position,
			zIndex: style.zIndex,
			text: panel.textContent.slice(0, 400),
			hits: panel.dataset.hits ?? '',
			docScrollWidth: document.scrollingElement.scrollWidth,
			docClientWidth: document.scrollingElement.clientWidth,
			outside,
		};
	});
	check(diag !== null, '带 ?diag=1 时渲染诊断面板');
	check(diag?.position === 'fixed' && diag?.zIndex === '99999', `诊断面板是 fixed / z-index 99999（${diag?.position} / ${diag?.zIndex}）`);
	check((diag?.right ?? 0) <= 391, `诊断面板自己没有超出视口（right ${diag?.right} / 390）`);
	check(/innerWidth/.test(diag?.text ?? '') && /--app-height/.test(diag?.text ?? ''), '诊断面板里有关键指标（innerWidth / --app-height）');
	check(/\d+/.test(diag?.hits ?? ''), `诊断面板列出了越界元素个数（hits=${diag?.hits}）`);
	check((diag?.outside.length ?? 0) === 0, `装了诊断面板后页面仍然没有横向溢出（document ${diag?.docScrollWidth}/${diag?.docClientWidth}）`);
	await page.click('#pi-diag button:last-of-type');
	await page.waitForTimeout(300);
	check((await page.locator('#pi-diag').count()) === 0, '诊断面板可以关闭');
	await page.close();
}

// ---------- 经典滚动条 lane：isMobile:false + 摘掉 --hide-scrollbars ----------
// K26 的核心，也是上面那条移动端 lane 量不到的东西。同一种「纵向滚动条占位」在
// 移动端 lane 里恒为 0（`isMobile: true` 强制 overlay），所以那里全绿不等于真机没问题。
// 这里单独开一条「真机那种经典滚动条」的上下文，两个条件缺一不可（实测）：
//   · `isMobile: false` —— 不强制 overlay；
//   · 启动参数摘掉 `--hide-scrollbars` —— headless 默认带，会把经典滚动条在渲染层藏掉。
// 占位必须打印成数字；**≤ 0 直接判失败**（维度被抹掉了 → 断言又会回到假绿）。
// 同一上下文里重跑越界清单与 pre / table 反向断言：真实占位吃掉 10px 宽度之后，
// 「100vw + 滚动条」这类溢出才露出来。
{
	const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: false });
	await page.goto(`${BASE}${ENTRY}`, { waitUntil: 'networkidle' });
	await page.waitForTimeout(700);

	const bar = await scrollbarGutter(page);
	console.log(
		`经典滚动条 lane（isMobile:false + ignoreDefaultArgs:['--hide-scrollbars']）滚动条占位 = ${bar.boxGutter}px` +
			`（消息列 offsetWidth-clientWidth；浏览器探针 ${bar.probeGutter}px，纵滚 ${bar.boxScrolls ? '是' : '否'}）`,
	);
	check(bar.boxScrolls, '经典滚动条 lane 的消息列确实在纵向滚动（占位这个数才有意义）');
	check(
		bar.boxGutter > 0,
		`经典滚动条 lane 量到真实占位 ${bar.boxGutter}px` +
			(bar.boxGutter > 0 ? '' : '：维度被抹掉了，说明隐藏滚动条/overlay 仍然生效'),
	);

	// 真实占位在场时（内容宽度少了 10px），页面仍然不许被撑出横向滚动。
	assertClean('经典滚动条 lane', '聊天页', await overflowReport(page));

	const classic = await hostileScroll(page);
	console.log(
		`经典滚动条 lane 敌意内容后：消息列 scrollWidth ${classic.boxScrollWidth} / clientWidth ${classic.boxClientWidth}` +
			`（pre ${classic.preScrollWidth}/${classic.preClientWidth}，table ${classic.tableScrollWidth}/${classic.tableClientWidth}）`,
	);
	check(
		classic.boxScrollWidth <= classic.boxClientWidth + 1,
		`经典滚动条 lane 消息区没有横向滚动（scrollWidth ${classic.boxScrollWidth} / clientWidth ${classic.boxClientWidth}）`,
	);
	check(
		classic.preScrollWidth > classic.preClientWidth,
		`经典滚动条 lane 长代码行仍在 pre 里横滚（pre ${classic.preScrollWidth} / ${classic.preClientWidth}）`,
	);
	check(
		classic.tableScrollWidth > classic.tableClientWidth,
		`经典滚动条 lane 宽表格仍在 table 里横滚（table ${classic.tableScrollWidth} / ${classic.tableClientWidth}）`,
	);
	assertClean('经典滚动条 lane', '聊天页 + 敌意内容', await overflowReport(page));

	// 反向用例（检测器自检）：塞一个 `overflow:hidden` + 超宽子元素的盒子，检测器必须
	// 抓到它。抓不到就说明「不许用 overflow:hidden 掩盖溢出」那条断言是空的。
	const selfTest = await page.evaluate(() => {
		const box = document.getElementById('messages');
		const mask = document.createElement('div');
		mask.id = 'mask-selftest';
		mask.style.cssText = 'overflow:hidden;width:120px;height:40px';
		mask.innerHTML = '<div style="width:900px;height:10px"></div>';
		box.appendChild(mask);
		return { over: mask.scrollWidth - mask.clientWidth, overflowX: getComputedStyle(mask).overflowX };
	});
	const maskedHit = (await overflowReport(page)).masked.some((item) => item.sel.includes('mask-selftest'));
	check(
		maskedHit && selfTest.over > 0,
		`反向用例：overflow:hidden 掩盖横向溢出会被抓到（超出 ${selfTest.over}px，overflow-x:${selfTest.overflowX}，命中 ${maskedHit}）`,
	);
	await page.evaluate(() => document.getElementById('mask-selftest')?.remove());
	assertClean('经典滚动条 lane', '移除自检盒子后', await overflowReport(page));
	await page.close();
}

// ---------- 桌面端回归 ----------
const chatWidth = (page) => page.evaluate(() => document.querySelector('.chat')?.getBoundingClientRect().width ?? 0);
const railWidth = (page) => page.evaluate(() => document.querySelector('.rail-nav')?.getBoundingClientRect().width ?? 0);

{
	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	await page.goto(`${BASE}${ENTRY}`, { waitUntil: 'networkidle' });
	await page.waitForTimeout(400);
	const rect = await panelRect(page);
	check(isVisible(rect, 1280), '桌面端右栏仍然常驻');
	check((await railWidth(page)) >= 48 && (await railWidth(page)) <= 64, `模块 rail 宽 56px（实测 ${await railWidth(page)}px）`);
	desktopModCount = await page.locator('.rail-nav-btn[data-module]').count();
	check(desktopModCount >= 4, `桌面 rail 有模块入口（${desktopModCount} 个）`);
	check(
		mobileModCount === desktopModCount,
		`移动端模块条与桌面 rail 的模块数一致（${mobileModCount} / ${desktopModCount}）`,
	);
	check((await page.locator('.rail').count()) === 1, '1280px 默认展开会话列表');
	const wide = await chatWidth(page);
	check(wide >= 560, `1280px 聊天区不被打穿（实测 ${Math.round(wide)}px）`);
	check(
		await page.evaluate(() => document.scrollingElement.scrollWidth === document.scrollingElement.clientWidth),
		'1280px 文档层没有横向滚动条',
	);
	await page.click('#toggle-panel');
	await page.waitForTimeout(300);
	check((await page.locator('.app.no-panel').count()) === 1, '桌面端点「右栏」折叠右栏');
	await page.close();
}

// ---------- 窄屏桌面（<1180）：上下文列自动收起 ----------
{
	const page = await browser.newPage({ viewport: { width: 1024, height: 800 } });
	await page.goto(`${BASE}${ENTRY}`, { waitUntil: 'networkidle' });
	await page.waitForTimeout(400);
	check((await page.locator('.app.ctx-collapsed').count()) === 1, '1024px 默认收起会话列表');
	// 收起是「网格轨归零 + 保留空轨」，组件常驻挂载（否则展开/收起没有过渡），
	// 所以断言的是它被压到 0 宽，而不是「没有渲染」。
	check(
		(await page.evaluate(() => document.querySelector('.rail')?.getBoundingClientRect().width ?? -1)) < 2,
		'1024px 收起时会话列被压到 0 宽（不占聊天区）',
	);
	const narrow = await chatWidth(page);
	check(narrow >= 520, `1024px 聊天区保持可用（实测 ${Math.round(narrow)}px）`);
	await page.click('.rail-nav-btn[data-module="chat"]');
	await page.waitForSelector('.rail');
	await page.waitForTimeout(250);
	check((await page.locator('.app.ctx-collapsed').count()) === 0, '点对话图标可以手动展开');
	await page.close();
}

// ---------- 宽屏（≥1440）：四列全开 ----------
{
	const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	await page.goto(`${BASE}${ENTRY}`, { waitUntil: 'networkidle' });
	await page.waitForTimeout(400);
	check((await page.locator('.rail').count()) === 1, '1440px 上下文列常驻');
	const ctx = await page.evaluate(() => document.querySelector('.rail')?.getBoundingClientRect().width ?? 0);
	check(ctx >= 200 && ctx <= 260, `上下文列约 248px（实测 ${Math.round(ctx)}px）`);
	const wide = await chatWidth(page);
	check(wide >= 600, `1440px 聊天区足够宽（实测 ${Math.round(wide)}px）`);
	await page.close();
}

// ---------- MCP 主按钮不能比旁边的 ghost 按钮大一圈 ----------
// 组件库的 primary 按钮一度用的是 shadcn 默认刻度（14px 字 / px-4 / py-2），
// PC 上比 app.css 的 .ghost 高 7px；≤980px 时 .ghost 会加大，比例才勉强对上。
for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
	const page = await browser.newPage({ viewport });
	await page.goto(`${BASE}${ENTRY}#/mcp`, { waitUntil: 'networkidle' });
	await page.waitForSelector('.mcp-head-actions button');
	const sizes = await page.evaluate(() =>
		[...document.querySelectorAll('.mcp-head-actions button')].map((el) => ({
			text: el.textContent.trim(),
			height: Math.round(el.getBoundingClientRect().height),
			primary: el.className.includes('tw-bg-primary'),
		})),
	);
	const heights = sizes.map((item) => item.height);
	const detail = sizes.map((item) => `${item.text}=${item.height}px`).join(' / ');
	check(sizes.some((item) => item.primary), `${viewport.width}px：MCP 顶部有组件库主按钮`);
	check(Math.max(...heights) - Math.min(...heights) <= 1, `${viewport.width}px：主按钮与 ghost 按钮同高（${detail}）`);
	await page.close();
}

// 连外部浏览器时只断开，不要把人家的 Chrome 关掉
if (!CDP_URL) await browser.close();
console.log(`\n${passed} 项通过 / ${failures.length} 项失败`);
console.log(failures.length ? `${failures.length} failure(s)` : 'all checks passed');
process.exit(failures.length ? 1 : 0);
