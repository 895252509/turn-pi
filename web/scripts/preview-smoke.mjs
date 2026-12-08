/**
 * HTML 预览 + bridge 的浏览器验证（需要先启动 server，并有 chromium 或一个可连的 CDP 端点）。
 *
 *   npx playwright-core install chromium
 *   npm run build:web && npm start
 *   BASE_URL=http://127.0.0.1:44100 npm run smoke:preview
 *   BASE_URL=http://127.0.0.1:44100 TOKEN=xxx npm run smoke:preview
 *
 * 前置数据：/tmp/preview-test/form.html + form.css（脚本自己写，root id = tmp）。
 *
 * 断言链（对应实施计划任务 2–7 的验收）：
 *   1. 面板打开 HTML 文件 → iframe 渲染，相对 css 生效（路径式 raw + <base>）；
 *   2. 沙箱：iframe 内访问 parent.document 必须抛错；
 *   3. server → SSE → bridge-client → iframe → bridge → POST 全链路：dispatch ping 得 pong；
 *   4. snapshot 列出可交互元素；click 触发页面计数；fill 写入受控输入；
 *   5. 标定：点「标定」→ 页面里点元素 → 评语 → 插入 web-mark token 到输入框；
 *   6. token 语法可被前端 parseReferences 解析（同构校验：用 Node 复刻正则解码）。
 */
import { chromium } from 'playwright-core';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';

const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:44100';
const TOKEN = process.env.TOKEN ?? '';
const ENTRY = TOKEN ? `/?token=${encodeURIComponent(TOKEN)}` : '/';
const CDP_URL = process.env.CDP_URL ?? '';
const FIXTURE_DIR = '/tmp/preview-test';

const failures = [];
let passed = 0;
const check = (condition, message) => {
	if (condition) {
		passed += 1;
		console.log('ok  :', message);
	} else {
		failures.push(message);
		console.error('FAIL:', message);
	}
};

const launchHint = (error) => {
	const text = String(error);
	if (/Executable doesn't exist|ENOENT|not found|browserType.launch/i.test(text))
		return '本机没有 chromium 可执行文件：npx playwright-core install chromium（或用 CDP_URL 连一个已经开着的 Chrome）';
	return text;
};

async function writeFixtures() {
	await mkdir(FIXTURE_DIR, { recursive: true });
	await writeFile(
		`${FIXTURE_DIR}/form.css`,
		'body { background-color: rgb(1, 2, 3); }\n#count-btn { border: 4px solid rgb(250, 0, 0); }\n',
		'utf8',
	);
	await writeFile(
		`${FIXTURE_DIR}/form.html`,
		`<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>preview smoke</title><link rel="stylesheet" href="form.css"></head>
<body>
<h1 id="title">smoke</h1>
<button id="count-btn" type="button">0</button>
<input id="text-input" type="text" value="">
<input id="pw" type="password">
<select id="pick"><option value="a">A</option><option value="b">B</option></select>
<script>
let n = 0;
document.getElementById('count-btn').addEventListener('click', () => {
	n += 1;
	document.getElementById('count-btn').textContent = String(n);
});
<\/script>
</body>
</html>`,
		'utf8',
	);
}

/** 内嵌的「容器」测试服务：表单登录 + 受保护页 + 绝对链接 + 根相对 css（gzip）。 */
function startTestContainer() {
	return new Promise((resolve) => {
		const server = createServer((req, res) => {
			const url = new URL(req.url ?? '/', 'http://x');
			const gzip = String(req.headers['accept-encoding'] ?? '').includes('gzip');
			const send = (status, type, body) => {
				const buf = Buffer.from(body);
				const headers = { 'content-type': type };
				if (gzip && type.startsWith('text/')) {
					headers['content-encoding'] = 'gzip';
					res.writeHead(status, headers);
					return res.end(gzipSync(buf));
				}
				res.writeHead(status, headers);
				res.end(buf);
			};
			if (url.pathname === '/') {
				return send(
					200,
					'text/html; charset=utf-8',
					`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/style.css"></head>\n<body><h1 id="title">Container Home</h1>\n<form method="POST" action="/login"><input name="user" id="user"><input type="password" name="pass" id="pw"><button id="go" type="submit">go</button></form>\n<script>document.title='live-js';</script></body></html>`,
				);
			}
			if (url.pathname === '/style.css')
				return send(200, 'text/css', 'body{border:4px solid rebeccapurple}');
			if (url.pathname === '/login' && req.method === 'POST') {
				// 真实容器常见的写法：Domain 指向自己 + Path=/ —— 代理必须改写这两样。
				res.writeHead(302, {
					location: '/secret',
					'set-cookie': `session=abc123; Path=/; HttpOnly; Domain=${String(req.headers.host ?? 'localhost').split(':')[0]}`,
				});
				return res.end();
			}
			if (url.pathname === '/secret') {
				const cookie = String(req.headers.cookie ?? '');
				if (cookie.includes('session=abc123'))
					return send(200, 'text/html; charset=utf-8', '<html><body><h1>SECRET PAGE OK</h1></body></html>');
				return send(200, 'text/html; charset=utf-8', '<html><body><h1>login required</h1></body></html>');
			}
			if (url.pathname === '/echo-cookie') {
				// 回显目标实际收到的 Cookie：代理必须剥掉 pi_access（Pi 的访问令牌）。
				return send(200, 'text/plain; charset=utf-8', `COOKIE=${String(req.headers.cookie ?? '(none)')}`);
			}
			if (url.pathname === '/big') {
				// 超过改写上限的页面：agent 操作不了，但必须照常显示（不能撑内存）。
				const chunk = `<div>${'x'.repeat(1024)}</div>`;
				return send(200, 'text/html; charset=utf-8', `<!doctype html><html><body>${chunk.repeat(9216)}</body></html>`);
			}
			if (url.pathname === '/admin') {
				// 另一条登录路径：容器自己要求 basic auth，凭据由代理转发时注入。
				const expected = `Basic ${Buffer.from('admin:hunter2').toString('base64')}`;
				if (String(req.headers.authorization ?? '') === expected)
					return send(200, 'text/html; charset=utf-8', '<html><body><h1>ADMIN OK</h1></body></html>');
				res.writeHead(401, { 'www-authenticate': 'Basic realm="container"' });
				return res.end('no');
			}
			res.writeHead(404);
			res.end('nope');
		});
		server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
	});
}

/** 与 web/src/lib/references/webmark.ts 的 TOKEN 同构：验证 token 真的可解析。 */
function parseWebMarkTokenLocally(text) {
	const TOKEN = /@\[((?:\\.|[^\]])*)\]\(web-mark:([^()\s]+)\)/gu;
	for (const match of text.matchAll(TOKEN)) {
		try {
			const payload = JSON.parse(decodeURIComponent(match[2]));
			if (payload && payload.selector && payload.path) return payload;
		} catch {
			/* 继续找 */
		}
	}
	return null;
}

async function main() {
	await writeFixtures();

	const browser = CDP_URL
		? await chromium.connectOverCDP(CDP_URL)
		: await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
	const ownsBrowser = Boolean(CDP_URL);
	try {
		const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
		const page = await context.newPage();
		const api = context.request;

		if (TOKEN) {
			const boot = await api.get(`${BASE}${ENTRY}`);
			check(boot.ok() || boot.status() === 302, `访问令牌引导（${boot.status()}）`);
		}

		// 面板状态直接种进 localStorage：右栏打开 tmp/preview-test/form.html。
		await page.goto(`${BASE}${ENTRY}`, { waitUntil: 'domcontentloaded' });
		await page.evaluate(() => {
			localStorage.setItem(
				'turnpi-panel-v1',
				JSON.stringify({
					visible: true,
					width: 520,
					activeTabId: '',
					tabs: [{ kind: 'file', root: 'tmp', path: 'preview-test/form.html' }],
				}),
			);
		});
		await page.reload({ waitUntil: 'networkidle' });

		// —— 1. 渲染 + 相对资源 ——
		const frame = page.frameLocator('iframe.preview-html-frame');
		await frame.locator('#title').waitFor({ state: 'visible', timeout: 10_000 });
		check(true, 'iframe 渲染出测试页面');
		const buttonBorder = await frame
			.locator('#count-btn')
			.evaluate((element) => getComputedStyle(element).borderTopWidth);
		check(buttonBorder === '4px', `相对 css 生效（border=${buttonBorder}，来自 form.css）`);

		// —— 2. 沙箱边界 ——
		const previewFrame = () => page.frames().find((item) => item.url().includes('/api/files/render'));
		let sandboxBlocked = false;
		try {
			const probe = await previewFrame()?.evaluate(() => {
				try {
					return Boolean(window.parent.document);
				} catch {
					return 'blocked';
				}
			});
			sandboxBlocked = probe === 'blocked';
		} catch {
			sandboxBlocked = true;
		}
		check(sandboxBlocked, 'iframe 内访问 parent.document 被同源策略拒绝');

		// —— 3. 全链路 ping/pong ——
		const listResponse = await api.get(`${BASE}/api/preview/list`);
		const listBody = await listResponse.json();
		// 取最新一条：历史运行可能留下未释放的旧会话，dispatch 必须打到活的 iframe。
		const preview = (listBody.previews ?? [])
			.filter((item) => item.root === 'tmp' && item.path === 'preview-test/form.html')
			.at(-1);
		check(Boolean(preview), '面板注册了预览会话（/api/preview/list 可见）');
		if (!preview) throw new Error('没有预览会话，后面的链路断言没法跑');

		const ping = await api.post(`${BASE}/api/preview/dispatch`, {
			data: JSON.stringify({ previewId: preview.id, command: 'ping' }),
			headers: { 'content-type': 'application/json' },
		});
		const pingBody = await ping.json();
		check(pingBody.ok === true && pingBody.result === 'pong', `server ⇄ 浏览器命令回环（ping → ${pingBody.result}）`);

		// —— 4. snapshot / click / fill ——
		const snapshot = await api.post(`${BASE}/api/preview/dispatch`, {
			data: JSON.stringify({ previewId: preview.id, command: 'snapshot', payload: {} }),
			headers: { 'content-type': 'application/json' },
		});
		const snapshotBody = await snapshot.json();
		const selectors = (snapshotBody.result?.elements ?? []).map((item) => item.selector);
		check(
			selectors.includes('#count-btn') && selectors.includes('#text-input') && selectors.includes('#pick'),
			`snapshot 列出可交互元素（${selectors.length} 个）`,
		);
		check(
			(snapshotBody.result?.elements ?? []).some(
				(item) => item.selector === '#pw' && item.type === 'password' && item.value === undefined,
			),
			'password 字段的值不回传',
		);

		await api.post(`${BASE}/api/preview/dispatch`, {
			data: JSON.stringify({ previewId: preview.id, command: 'click', payload: { selector: '#count-btn' } }),
			headers: { 'content-type': 'application/json' },
		});
		const countText = await frame.locator('#count-btn').textContent();
		check(countText?.trim() === '1', `browser_click 触发页面逻辑（计数=${countText?.trim()}）`);

		await api.post(`${BASE}/api/preview/dispatch`, {
			data: JSON.stringify({ previewId: preview.id, command: 'fill', payload: { selector: '#text-input', value: '你好 bridge' } }),
			headers: { 'content-type': 'application/json' },
		});
		const inputValue = await frame.locator('#text-input').inputValue();
		check(inputValue === '你好 bridge', `browser_fill 写入输入框（值=${inputValue}）`);

		await api.post(`${BASE}/api/preview/dispatch`, {
			data: JSON.stringify({ previewId: preview.id, command: 'fill', payload: { selector: '#pick', value: 'b' } }),
			headers: { 'content-type': 'application/json' },
		});
		const pickValue = await frame.locator('#pick').inputValue();
		check(pickValue === 'b', `browser_fill 支持 select（值=${pickValue}）`);

		// —— 5. 标定 → web-mark token 进输入框 ——
		await page.locator('.preview-mark-btn').click();
		await frame.locator('#title').click();
		await page.locator('.preview-mark-panel').waitFor({ state: 'visible', timeout: 5_000 });
		check(true, '标定拾取：点选页面元素后出现评语面板');
		await page.locator('.preview-mark-panel textarea').fill('这个标题文案要改');
		await page.locator('.preview-mark-panel button', { hasText: '插入引用' }).click();
		const draft = await page.locator('#input').inputValue();
		const parsed = parseWebMarkTokenLocally(draft);
		check(Boolean(parsed), '标定 token 进入输入框且语法可解析');
		check(
			parsed?.selector === '#title' && parsed.note === '这个标题文案要改' && parsed.path === 'preview-test/form.html',
			`token 载荷完整（selector=${parsed?.selector}）`,
		);

		// —— 5b. fill_secret：凭据明文不经命令通道（SSE 会被 redact），由面板取密后直接入页 ——
		const SECRET = 's3cret-preview-pass';
		const saved = await api.post(`${BASE}/api/credentials`, {
			data: JSON.stringify({
				name: 'smoke-preview-secret',
				kind: 'basic',
				tier: 'scoped',
				baseUrl: 'http://127.0.0.1:9/',
				scopes: ['GET'],
				allowedHosts: ['127.0.0.1'],
				secret: SECRET,
			}),
			headers: { 'content-type': 'application/json' },
		});
		check(saved.ok(), `预置测试凭据（${saved.status()}）`);
		const savedBody = saved.ok() ? await saved.json() : { credentials: [] };
		const credentialId = (savedBody.credentials ?? []).find(
			(item) => item.name === 'smoke-preview-secret',
		)?.id;
		const secretDispatch = await api.post(`${BASE}/api/preview/dispatch`, {
			data: JSON.stringify({
				previewId: preview.id,
				command: 'fill_secret',
				payload: { selector: '#pw', credential: 'smoke-preview-secret' },
			}),
			headers: { 'content-type': 'application/json' },
		});
		const secretBody = await secretDispatch.json();
		const pwValue = await frame.locator('#pw').inputValue();
		check(pwValue === SECRET, 'fill_secret 把凭据写进了 password 输入框');
		check(
			!JSON.stringify(secretBody).includes(SECRET),
			'fill_secret 的返回里没有明文（明文不过模型/日志）',
		);
		await api.post(`${BASE}/api/credentials/delete`, {
			data: JSON.stringify({ id: credentialId }),
			headers: { 'content-type': 'application/json' },
		}).catch(() => undefined);

		// —— 5c. URL 代理：容器页面 + 表单登录（密码不过模型的登录全程）——
		const container = await startTestContainer();
		const targetResponse = await api.post(`${BASE}/api/preview/targets`, {
			data: JSON.stringify({ label: '冒烟容器', baseUrl: `http://127.0.0.1:${container.port}` }),
			headers: { 'content-type': 'application/json' },
		});
		const targetBody = await targetResponse.json();
		const targetId = targetBody.target?.id ?? '';
		check(Boolean(targetId), `创建代理目标（${targetResponse.status()}）`);

		// 面板状态换成 proxy tab → 重新加载 → ProxyFrame 直接挂载。
		await page.evaluate((id) => {
			localStorage.setItem(
				'turnpi-panel-v1',
				JSON.stringify({
					visible: true,
					width: 520,
					activeTabId: '',
					tabs: [{ kind: 'proxy', targetId: id }],
				}),
			);
		}, targetId);
		await page.reload({ waitUntil: 'networkidle' });

		const proxyFrame = () => page.frames().find((item) => item.url().includes(`/t/${targetId}/`));
		await page
			.waitForFunction(
				(url) =>
					Array.from(document.querySelectorAll('iframe.preview-html-frame')).some((frame) => {
						try {
							return frame.contentDocument?.querySelector?.('#title') && frame.src.includes(url);
						} catch {
							return false;
						}
					}),
				`/t/${targetId}/`,
				{ timeout: 10_000 },
			)
			.catch(() => undefined);
		const proxyPage = proxyFrame();
		check(Boolean(proxyPage), '代理 tab 挂载：iframe 指向代理源');
		await proxyPage?.locator('#title').waitFor({ state: 'visible', timeout: 10_000 });
		check(true, '容器页面经代理渲染');
		check(
			((await proxyPage?.title().catch(() => '')) ?? '') === 'live-js',
			'容器页内联脚本执行（bridge 注入不破坏页面自身 JS）',
		);
		const proxyBorder = await proxyPage
			?.locator('body')
			.evaluate((element) => getComputedStyle(element).borderTopWidth)
			.catch(() => '');
		check(
			proxyBorder === '4px',
			`根相对 css 经代理生效且带 Cookie 鉴权（border=${proxyBorder}）`,
		);

		// sandbox 不含 allow-top-navigation：代理页改不动宿主的顶层地址（防钓鱼劫持）。
		{
			const beforeUrl = page.url();
			await proxyPage
				?.evaluate(() => {
					try {
						top.location.href = 'about:blank#hijack';
					} catch {
						/* 被 sandbox 拦下 */
					}
				})
				.catch(() => undefined);
			await page.waitForTimeout(300);
			check(page.url() === beforeUrl, '代理页无法把顶层导航带走（sandbox 不给 allow-top-navigation）');
		}

		// 代理页的预览会话：root 为空、path 带 proxy: 前缀。
		const proxyListResponse = await api.get(`${BASE}/api/preview/list`);
		const proxyListBody = await proxyListResponse.json();
		const proxyPreview = (proxyListBody.previews ?? [])
			.filter((item) => item.root === '' && String(item.path).startsWith('proxy:'))
			.at(-1);
		check(Boolean(proxyPreview), '代理页注册了预览会话');
		if (proxyPreview) {
			const proxyDispatch = (command, payload) =>
				api.post(`${BASE}/api/preview/dispatch`, {
					data: JSON.stringify({ previewId: proxyPreview.id, command, payload }),
					headers: { 'content-type': 'application/json' },
				});
			// 表单登录：fill × 2 + click —— 登录就是普通 DOM 操作，没有登录状态机。
			await proxyDispatch('fill', { selector: '#user', value: 'admin' });
			await proxyDispatch('fill', { selector: '#pw', value: 'hunter2' });
			const userValue = await proxyPage?.locator('#user').inputValue();
			check(userValue === 'admin', `browser_fill 写入代理页表单（值=${userValue}）`);
			await proxyDispatch('click', { selector: '#go' });
			await page
				.waitForFunction(
					(id) => {
						const frame = Array.from(document.querySelectorAll('iframe.preview-html-frame')).find((item) =>
							item.src.includes(`/t/${id}/`),
						);
						try {
							return frame?.contentDocument?.body?.textContent?.includes('SECRET PAGE OK');
						} catch {
							return false;
						}
					},
					targetId,
					{ timeout: 10_000 },
				)
				.catch(() => undefined);
			const secretText = await proxyPage?.locator('body').textContent().catch(() => '');
			check(
				(secretText ?? '').includes('SECRET PAGE OK'),
				'表单登录全程：POST → 302（Location 改写）→ Set-Cookie 落地 → 受保护页可访问',
			);
		}

		await api
			.post(`${BASE}/api/preview/targets/delete`, {
				data: JSON.stringify({ id: targetId }),
				headers: { 'content-type': 'application/json' },
			})
			.catch(() => undefined);

		// —— 5d. 代理凭据注入：容器直接要求 basic auth，密码由 server 转发时注入 ——
		const credResponse = await api.post(`${BASE}/api/credentials`, {
			data: JSON.stringify({
				name: 'smoke-proxy-cred',
				kind: 'basic',
				tier: 'scoped',
				username: 'admin',
				baseUrl: `http://127.0.0.1:${container.port}/`,
				scopes: ['GET'],
				allowedHosts: ['127.0.0.1'],
				secret: 'hunter2',
			}),
			headers: { 'content-type': 'application/json' },
		});
		check(credResponse.ok(), `预置容器凭据（${credResponse.status()}）`);
		const credBody = credResponse.ok() ? await credResponse.json() : { credentials: [] };
		const credId = (credBody.credentials ?? []).find((item) => item.name === 'smoke-proxy-cred')?.id;
		const authTargetResponse = await api.post(`${BASE}/api/preview/targets`, {
			data: JSON.stringify({
				label: '鉴权容器',
				baseUrl: `http://127.0.0.1:${container.port}`,
				credential: 'smoke-proxy-cred',
			}),
			headers: { 'content-type': 'application/json' },
		});
		const authTargetId = (await authTargetResponse.json()).target?.id ?? '';
		check(Boolean(authTargetId), `创建绑定凭据的代理目标（${authTargetResponse.status()}）`);
		if (authTargetId) {
			await page.evaluate((id) => {
				localStorage.setItem(
					'turnpi-panel-v1',
					JSON.stringify({
						visible: true,
						width: 520,
						activeTabId: '',
						tabs: [{ kind: 'proxy', targetId: id, path: 'admin' }],
					}),
				);
			}, authTargetId);
			await page.reload({ waitUntil: 'networkidle' });
			const authFrame = page
				.frames()
				.find((item) => item.url().includes(`/t/${authTargetId}/`));
			await authFrame?.locator('h1').waitFor({ state: 'visible', timeout: 10_000 });
			const authText = (await authFrame?.locator('h1').textContent().catch(() => '')) ?? '';
			check(
				authText.includes('ADMIN OK'),
				'容器 basic auth 由代理注入凭据通过（密码不进模型/工具结果）',
			);
		}
		// —— 5d. 转发只带目标自己的 cookie；超限页面不改写 ——
		{
			const nowConfig = await (await api.get(`${BASE}/api/preview/proxy-config`)).json();
			const proxyBase = `http://127.0.0.1:${nowConfig.port}`;
			const probeTarget = await api.post(`${BASE}/api/preview/targets`, {
				data: JSON.stringify({ label: 'cookie 探针', baseUrl: `http://127.0.0.1:${container.port}` }),
				headers: { 'content-type': 'application/json' },
			});
			const probeId = (await probeTarget.json()).target?.id ?? '';
			const echo = await api.get(`${proxyBase}/t/${probeId}/echo-cookie`);
			const echoText = await echo.text();
			check(
				!echoText.includes('pi_access='),
				`代理不把 Pi 的访问令牌转给目标（目标看到：${echoText.replace('COOKIE=', '').slice(0, 40) || '(none)'}）`,
			);

			// 大页面（> 改写上限）：照常返回，但不注入 bridge（pt 合法也不注）。
			const bigPreview = await api.post(`${BASE}/api/preview/register`, {
				data: JSON.stringify({ root: '', path: 'proxy:big' }),
				headers: { 'content-type': 'application/json' },
			});
			const bigToken = (await bigPreview.json()).token;
			const big = await api.get(`${proxyBase}/t/${probeId}/big?pt=${bigToken}`);
			const bigText = await big.text();
			check(
				big.ok() && bigText.length > 8 * 1024 * 1024 && !bigText.includes('pi-preview-token'),
				`超过改写上限的页面照常返回、不注入 bridge（${(bigText.length / 1024 / 1024).toFixed(1)}MB）`,
			);
			await api
				.post(`${BASE}/api/preview/targets/delete`, {
					data: JSON.stringify({ id: probeId }),
					headers: { 'content-type': 'application/json' },
				})
				.catch(() => undefined);
		}

		await api
			.post(`${BASE}/api/credentials/delete`, {
				data: JSON.stringify({ id: credId }),
				headers: { 'content-type': 'application/json' },
			})
			.catch(() => undefined);
		await api
			.post(`${BASE}/api/preview/targets/delete`, {
				data: JSON.stringify({ id: authTargetId }),
				headers: { 'content-type': 'application/json' },
			})
			.catch(() => undefined);
		container.server.close();

		// —— 6. 代理端口：设置里改 → server 现场重绑（不重启进程）——
		const configView = await api.get(`${BASE}/api/preview/proxy-config`);
		const configBody = await configView.json();
		const originalPort = configBody.port;
		check(
			Boolean(originalPort) && configBody.listening === true,
			`读取代理监听状态（:${originalPort}，origin=${configBody.origin}）`,
		);

		// 设置页读到的端口必须与监听状态同源（UI 走的就是这条接口）。
		await page.locator('#rail-settings-toggle').click();
		await page.locator('#settings-proxy-port').waitFor({ state: 'visible', timeout: 5_000 });
		// 输入框先挂空值，值要等 /api/preview/proxy-config 回来才填上——等它非空再比。
		await page
			.waitForFunction(() => Boolean(document.querySelector('#settings-proxy-port')?.value), undefined, {
				timeout: 5_000,
			})
			.catch(() => undefined);
		const shownPort = await page.locator('#settings-proxy-port').inputValue();
		check(shownPort === String(originalPort), `设置页显示当前代理端口（${shownPort}）`);
		await page.locator('#settings-close').click();
		await page.locator('#settings-proxy-port').waitFor({ state: 'detached', timeout: 5_000 });

		// 非法值：低于 1024 / 与主应用同端口，都要被挡下来（400 与 409 各一条）。
		const tooLow = await api.post(`${BASE}/api/preview/proxy-config`, {
			data: JSON.stringify({ port: 80 }),
			headers: { 'content-type': 'application/json' },
		});
		check(tooLow.status() === 400, `非法端口被拒（80 → ${tooLow.status()}）`);
		const appPort = Number(new URL(BASE).port);
		const samePort = await api.post(`${BASE}/api/preview/proxy-config`, {
			data: JSON.stringify({ port: appPort }),
			headers: { 'content-type': 'application/json' },
		});
		check(samePort.status() === 409, `与主应用同端口被拒（${appPort} → ${samePort.status()}）`);

		const nextPort = originalPort + 1;
		let rebound = false;
		try {
			const response = await api.post(`${BASE}/api/preview/proxy-config`, {
				data: JSON.stringify({ port: nextPort }),
				headers: { 'content-type': 'application/json' },
			});
			const body = await response.json();
			rebound = response.ok() && body.port === nextPort;
			check(
				rebound && String(body.origin).endsWith(`:${nextPort}`),
				`改端口立刻生效（:${body.port}，origin=${body.origin}）`,
			);
			// 新端口确实在 listen 且仍要鉴权（不带 Cookie → 401，说明是代理监听本身）。
			const anon = await fetch(`http://127.0.0.1:${nextPort}/t/probe/`).catch(() => null);
			check(anon?.status === 401, `新端口仍要访问令牌（不带 Cookie → ${anon?.status}）`);
			// 带 Cookie 过鉴权，只是目标不存在 → 404（不是 401，也不是连不上）。
			const authed = await api.get(`http://127.0.0.1:${nextPort}/t/probe/`);
			check(authed.status() === 404, `带 Cookie 过鉴权（目标不存在 → ${authed.status()}）`);
			// 面板重连的机制就是重新注册；注册回执里的 proxyOrigin 必须已经指向新端口。
			const reRegister = await api.post(`${BASE}/api/preview/register`, {
				data: JSON.stringify({ root: '', path: 'proxy:probe' }),
				headers: { 'content-type': 'application/json' },
			});
			const reBody = await reRegister.json();
			check(
				String(reBody.proxyOrigin).endsWith(`:${nextPort}`),
				`重新注册拿到新 origin（${reBody.proxyOrigin}）`,
			);
			await api
				.post(`${BASE}/api/preview/release`, {
					data: JSON.stringify({ previewId: reBody.previewId }),
					headers: { 'content-type': 'application/json' },
				})
				.catch(() => undefined);
			// 旧端口应该已经不再接受连接。
			const oldAlive = await fetch(`http://127.0.0.1:${originalPort}/t/probe/`)
				.then(() => true)
				.catch(() => false);
			check(!oldAlive, `旧端口 :${originalPort} 已关闭`);
		} finally {
			if (rebound) {
				await api
					.post(`${BASE}/api/preview/proxy-config`, {
						data: JSON.stringify({ port: originalPort }),
						headers: { 'content-type': 'application/json' },
					})
					.catch(() => undefined);
			}
		}
		const restored = await (await api.get(`${BASE}/api/preview/proxy-config`)).json();
		check(
			restored.port === originalPort && restored.listening === true,
			`端口改回 ${originalPort} 并继续监听`,
		);

		// —— 7. 关闭释放 ——
		await page.reload({ waitUntil: 'networkidle' });
		await page.waitForTimeout(500);
		const listAfter = await api.get(`${BASE}/api/preview/list`);
		const afterBody = await listAfter.json();
		check(
			!(afterBody.previews ?? []).some((item) => item.id === preview.id),
			'面板卸载后预览会话被释放',
		);
		if (proxyPreview) {
			check(
				!(afterBody.previews ?? []).some((item) => item.id === proxyPreview.id),
				'代理预览会话同样被释放',
			);
		}

		await context.close();
	} finally {
		if (ownsBrowser) await browser.close();
		else await browser.close().catch(() => undefined);
	}

	console.log(`\n${passed} 项通过，${failures.length} 项失败`);
	if (failures.length) {
		for (const failure of failures) console.error(' -', failure);
		process.exit(1);
	}
}

main().catch((error) => {
	console.error('smoke 失败：', error instanceof Error ? error.message : error);
	if (/Executable doesn't exist/i.test(String(error))) console.error(launchHint(error));
	process.exit(1);
});