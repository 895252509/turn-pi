/**
 * HTTP 服务：静态页面 + SSE 事件流 + JSON API。
 *
 * 没有 WebSocket 依赖：服务端 → 浏览器走 SSE，浏览器 → 服务端走普通 POST。
 */

import { createReadStream, existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { findSessionInfo, forkSession, HISTORY_PAGE_TURNS, historyPageForSession, listSessions, readArchivedSessionRecords, readFavorites, renameSession, sessionSnapshotStats, setFavoriteTurn, setSessionArchived } from './chat/catalog.ts';
import { listModels } from './model-runtime.ts';

import {
	deleteCustomProvider,
	fetchProviderModels,
	initCustomProviders,
	listProviders,
	saveCustomProvider,
	setCustomProviderEnabled,
	testProviderConnection,
} from './providers.ts';
import { invalidateQuotaCache, providerQuota } from './quota.ts';
import {
	appendAudit,
	CredentialError,
	decideCredentialRequest,
	deleteCredential,
	executeProxy,
	gitCredential,
	importEnvCredential,
	initCredentials,
	listCredentials,
	pendingApprovalEvents,
	pendingApprovalSessionIds,
	readAudit,
	redact,
	revokeAllLeases,
	revokeLeases,
	rotateCredential,
	saveCredential,
	setApprovalOnlineProbe,
	testCredential,
} from './credentials.ts';
import {
	authRequiredPath,
	cookieToken,
	initAccessToken,
	isLoopback,
	noteFailedAttempt,
	redirectWithoutToken,
	sameOrigin,
	setAccessCookie,
	tokenValid,
	tooManyAttempts,
	unauthorized,
} from './auth.ts';
import { VERSION as PI_VERSION } from '@earendil-works/pi-coding-agent';
import { handleFiles } from './files.ts';
import { handlePreview } from './preview/routes.ts';
import { startProxy, stopProxy } from './preview/proxy-server.ts';
import { setPreviewBroadcaster, findPreviewByToken } from './preview/broker.ts';
import { handleGit } from './git.ts';
import { readReportedByTurn } from './file-report.ts';
import {
	addWorkspace,
	defaultWorkspace,
	getWorkspace,
	initWorkspaces,
	listWorkspaces,
	reloadWorkspaces,
	workspaceIsGit,
} from './workspaces.ts';
import { getWorktree, initWorktrees, listWorktrees, removeWorktree, worktreeStatus } from './worktrees.ts';
import { ensureGitSafeDirectories } from './git-preflight.ts';
import { getJobsSnapshot, registerJob, runJob, startScheduler, stopScheduler, updateJob } from './scheduler.ts';
import { initHub } from './hub/contracts.ts';
import { createAutoSyncJob } from './hub/auto-sync.ts';
import { countPlans, listPlanViews, nudgeClosablePlans } from './hub/plan-store.ts';
import { readPlanTree } from './hub/plan-tree.ts';
import { ageDecisions, answerDecisions, clearDecisions, expireDecisions, forwardDecisions, listDecisionViews, roster } from './hub/decisions-flow.ts';
import { countInbox, inboxCounts } from './hub/inbox.ts';
import {
	MEMORY_DOC_MAX,
	clearMemoryDoc,
	readMemoryDoc,
	readMemoryDocVersion,
	readMemoryDocVersions,
	readMemoryEntries,
	rollbackMemoryDoc,
	writeMemoryDoc,
} from './hub/memory.ts';
import { ageTasks, attachTaskLifecycle, cancelTask, pauseTask, sendToTask, spawnTask, startHubTicker, stopHubTicker, taskView } from './hub/spawn.ts';
import {
	buildIntegrationGoal,
	createMemoryIntegrationJob,
	integrationIncomingDir,
	queuedIntegrationOnCard,
	MEMORY_INTEGRATION_CALLER_SESSION,
	MEMORY_INTEGRATION_TITLE_PREFIX,
} from './hub/memory-integration.ts';
import { runClosing } from './hub/closing.ts';
import { STARTUP_RECONCILE_LIMIT, startupCardReconcile } from './hub/fork-merge.ts';
import { TRASH_RETENTION_DAYS } from './agent/cards.ts';
import { HUB_LIMITS, autoResumeInterrupted, countTasks, getTask, isTerminal, listTasks, occupiesSlot, reconcileTasks, recoverInterruptedTasks, taskClaim, taskForSession } from './hub/task-store.ts';
import { applySessionArchive, archiveBlock } from './chat/archive-guard.ts';
import { readMetrics, summarize } from './hub/metrics.ts';
import { readSessionTodoFile } from './session-todo.ts';
import { HUB_PAGE_DEFAULT, HUB_PAGE_MAX, listPage, pageParam } from './hub/util.ts';
import { toolNamesWithTag } from './tools.ts';
import { auditSkill, installSkill, listSkills, readInstalledSkill, refreshSkills, removeSkill, SkillError } from './skills.ts';
import {
	deleteMcpServer,
	MCP_ENABLED,
	McpConfigError,
	probeMcpServer,
	readMcpFile,
	saveMcpServer,
	setMcpServerEnabled,
	validateServer,
} from './mcp.ts';
import {
	getMarketCatalog,
	getMarketSkill,
	translateInstalledSkill,
	translateMarketSkill,
	MarketError,
} from './skill-market.ts';
import { createWorktreeGcJob } from './worktree-gc.ts';
import { searchStatus, testSearch } from './search.ts';
import {
	availableSkills,
	cardById,
	discoverToolSpecs,
	environmentCard,
	forkAgent,
	listAgents,
	mergeApply,
	mergeDiff,
	patchCardMeta,
	PINNED_TOOLS,
	previewAgent,
	promoteSectionToShared,
	saveAgent,
	toolRegistry,
	trashCard,
	deliverIncomingMemory,
	scanOrphanCardDirs,
	drainTrash,
} from './agents.ts';
import { BUILTIN_SECTION_NAMES } from './agent/spec.ts';
import {
	deleteSharedSection,
	initSharedSections,
	listSharedSections,
	saveSharedSection,
} from './shared-sections.ts';

// 改掉自己的命令行，别让 `pkill -f "node server/index.ts"` 顺手把生产进程杀掉。
//
// 2026-11-20 事故：隔离 worktree 里的会话在 /tmp/pi-verify 起了个验证实例（端口 45999），
// 验证完用 `pkill -f "node server/index.ts"` 清理。worktree 只隔离文件、不隔离进程，
// 两个实例在同一个容器里、命令行一模一样 —— 生产进程被一起杀了。
// 而 `node --watch` 在子进程"正常退出"（SIGTERM → exit 0）后只是等待文件变化，
// 不会自动重启，于是服务静默停了两天（容器还活着，healthcheck 报 unhealthy 但没人拉起）。
//
// 改 title 之后 /proc/<pid>/cmdline 变成 "turn-pi-server"，上面的模糊匹配就打不中了；
// 而 agent 自己起的 `node server/index.ts` 仍是原样，它照旧能精确杀掉自己的验证实例。
process.title = 'turn-pi-server';

const PORT = Number(process.env.PORT ?? 44100);
const HOST = process.env.HOST ?? '0.0.0.0';
/** 代理允许的 HTTP 方法；实际能用哪些还要过凭据的 allowedMethods。 */
const PROXY_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
// 前端是 Vite 构建产物：npm run build:web → web/dist
import { createEngine } from './engine/index.ts';
import { wireSessionContext } from './engine/wire.ts';
import { initWakeme, stopWakeme } from './engine/wakeme.ts';
import { WEB_DIR, AGENTS_DIR } from './paths.ts';
// 版本号唯一真相（清单 #20）：`/api/health` 与 MCP 客户端名字都从 package.json 派生。
// 根由 `server/repo-root.ts` 解析（容器里 `/app` 是镜像烘死的副本）。
import { APP_VERSION, APP_VERSION_ROOT } from './app-version.ts';
import { healthPayload } from './health.ts';

// 会话引擎：路由与 hub 共用同一个实例（S7-4d 起 registry 已搬进 engine）。
const chats = createEngine();
// 会话层与中枢的接线（归属 / 上下文 / 叫醒节流）只有一处：engine/wire.ts。
wireSessionContext();
const clients = new Map<string, Set<ServerResponse>>();
/**
 * 工作区注册表变了（新增/重载）之后，已打开会话的工具白名单必须重算：
 * readonly 是运行时状态，只在会话创建时算一次会让只读承诺失效。
 * 生成中的会话不动它，下一轮 prompt 开始时自己对齐。
 */
function refreshChatTools(): number {
	let changed = 0;
	for (const chat of chats.all()) {
		if (chat.refreshToolAllowlist()) changed += 1;
	}
	return changed;
}
/**
 * 已经接过线的 Session 实例：监听器只能挂一次，否则第 N 条消息会被广播 N 次。
 * 不能按 chat.id 记：同一个浏览器打开多个会话时 clientId 相同，按 id 去重会把
 * 后打开的会话误判成“已接线”，导致那个会话的 SSE 永远收不到增量。
 */
const wired = new WeakSet<object>();

/** 事件同时投递到 clientId 与 pi sessionId：客户端可能只订阅其中任意一个。 */
function fanout(chat: { id: string; sessionId?: string }, event: string, data: unknown) {
	broadcast(chat.id, event, data);
	if (chat.sessionId && chat.sessionId !== chat.id) broadcast(chat.sessionId, event, data);
}

function wire(chat: { id: string; sessionId?: string; taskId?: string; on: Function }) {
	if (wired.has(chat)) return;
	wired.add(chat);
	chat.on('delta', (payload: unknown) => fanout(chat, 'delta', payload));
	chat.on('thinking', (payload: unknown) => fanout(chat, 'thinking', payload));
	chat.on('tool', (payload: unknown) => fanout(chat, 'tool', payload));
	chat.on('retry', (payload: unknown) => fanout(chat, 'retry', payload));
	chat.on('stats', (payload: unknown) => fanout(chat, 'stats', payload));
	chat.on('error', (payload: unknown) => fanout(chat, 'error', payload));
	chat.on('queue', (payload: unknown) => fanout(chat, 'queue', payload));
	chat.on('user', (payload: unknown) => fanout(chat, 'user', payload));
	chat.on('credential_request', (payload: unknown) => {
		fanout(chat, 'credential_request', payload);
		// 中枢频道也收一份：无主班次的审批只发到会话频道时，没人看得见。
		broadcast('hub', 'credential_request', { ...(payload as object), taskId: chat.taskId ?? null });
	});
	chat.on('presented', (payload: unknown) => fanout(chat, 'presented', payload));
	chat.on('search_sources', (payload: unknown) => fanout(chat, 'search_sources', payload));
	chat.on('todo', (payload: unknown) => fanout(chat, 'todo', payload));
	chat.on('settled', () => {
		fanout(chat, 'settled', {});
	});
}

const MIME: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.ico': 'image/x-icon',
	'.webmanifest': 'application/manifest+json; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
};

function json(res: ServerResponse, status: number, body: unknown, options: { redact?: boolean } = {}) {
	const payload = options.redact === false ? JSON.stringify(body) : redact(JSON.stringify(body));
	res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
	res.end(payload);
}

/** `/api/mcp` 的形状：配置 + 原始条目（UI 保存时合并，保留 auth 等不认识的键）。 */
function mcpPayload() {
	const state = readMcpFile();
	return {
		ok: true,
		enabled: MCP_ENABLED,
		file: state.file,
		exists: state.exists,
		autoEnableCodemode: state.autoEnableCodemode,
		servers: state.servers.map((entry) => ({
			name: entry.name,
			transport: 'url' in entry.config ? 'http' : 'stdio',
			config: entry.config,
			raw: state.rawServers[entry.name] ?? {},
		})),
		errors: state.errors,
	};
}

async function readBody(req: IncomingMessage): Promise<any> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	if (!chunks.length) return {};
	try {
		return JSON.parse(Buffer.concat(chunks).toString('utf8'));
	} catch {
		throw new Error('请求体不是合法 JSON');
	}
}

async function readRawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buffer = chunk as Buffer;
		total += buffer.length;
		if (total > limit) {
			const error: any = new Error('请求体超过大小上限');
			error.status = 413;
			throw error;
		}
		chunks.push(buffer);
	}
	return Buffer.concat(chunks);
}

function send(client: ServerResponse, event: string, data: unknown) {
	client.write(`event: ${event}\ndata: ${redact(JSON.stringify(data))}\n\n`);
}

function broadcast(sessionId: string, event: string, data: unknown) {
	for (const client of clients.get(sessionId) ?? []) send(client, event, data);
}

// broker 把 agent 工具的命令经会话事件流送进浏览器（preview_command）。
setPreviewBroadcaster(broadcast);

/** HTML 转义：兜底页会把请求路径原样回显，不转义就是反射型 XSS。 */
const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

/**
 * 静态兜底页：样式内联、不引任何外部文件。
 *
 * 为什么不能回 JSON：这是浏览器地址栏打开的页面（以及 `<script>` / `<link>` 取的资源），
 * `{"error":"not found"}` 只会让人以为路由坏了。而缺产物那一刻**全部**静态资源都取不到，
 * 所以样式只能内联——任何 `<link>` / `<script>` 都会再挂一次。
 * 配色沿用 `unauthorized()`（server/auth.ts）的暗色壳子，用户不会以为自己进错了服务。
 */
function staticFallbackPage(status: number, heading: string, paragraphs: string[]): string {
	const body = paragraphs.map((text) => `<p>${text}</p>`).join('\n');
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${status} · ${escapeHtml(heading)}</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1115;color:#e6e8ee;font:16px/1.6 system-ui,-apple-system,Segoe UI,sans-serif}
main{width:min(520px,calc(100vw - 32px));padding:28px;border:1px solid #2a2f3a;border-radius:14px;background:#161a21}
h1{margin:0 0 12px;font-size:20px}p{margin:0 0 12px;color:#9aa3b2}p:last-child{margin-bottom:0}
code{padding:1px 5px;border-radius:5px;background:#0f1115;color:#e6e8ee;font-size:14px}
a{color:#6ea8fe}
</style>
</head>
<body><main>
<h1>${status} · ${escapeHtml(heading)}</h1>
${body}
</main></body></html>`;
}

/** 兜底页响应：`no-store` —— 构建完成后刷新就要拿到真产物，不能被缓存钉在兜底页上。 */
function sendHtml(res: ServerResponse, status: number, body: string) {
	res.writeHead(status, {
		'content-type': 'text/html; charset=utf-8',
		'cache-control': 'no-store',
		'content-length': Buffer.byteLength(body),
	});
	res.end(body);
}

/**
 * 静态资源缺文件时的响应形状（纵深防御：构建本不该让窗口出现，但真出现时要能看懂）。
 *
 * - `/api/` 前缀保持 JSON 404：那是接口契约，把真 404 洗成 HTML 只会让调用侧更难判
 *   （前端按 `res.ok` / `res.json()` 解析，拿到 HTML 会变成「解析失败」这种二手故障）。
 * - 整份产物缺失（`web/dist/index.html` 不在）→ **503** + 可读页。用 503 不用 404：
 *   这不是「这个地址不存在」，而是「前端还没构建好，过几秒再刷新」；404 会被客户端与缓存
 *   当成永久缺失（也可能被中间层记住），等于把重建窗口藏成一个看起来正常的错误页。
 * - 产物在、只是这个文件不在 → 仍是 404，但给一页可读文案（原来只有 JSON）。
 */
async function missingStatic(res: ServerResponse, relative: string) {
	const built = await stat(join(WEB_DIR, 'index.html'))
		.then((info) => info.isFile())
		.catch(() => false);
	if (!built) {
		return sendHtml(
			res,
			503,
			staticFallbackPage(503, '前端产物尚未构建', [
				'前端产物尚未构建，正在构建中，请稍候几秒后刷新（构建完成后会自动换入，不需要重启服务）。',
				'维护者：用 <code>npm run build:web:swap</code>（原子换入）或 <code>npm run build:web</code> 构建。',
			]),
		);
	}
	return sendHtml(
		res,
		404,
		staticFallbackPage(404, '页面不存在', [
			`没有这个文件：<code>${escapeHtml(relative)}</code>`,
			'链接可能已经过期，回 <a href="/">首页</a> 重新进入。',
		]),
	);
}

async function serveStatic(res: ServerResponse, urlPath: string) {
	const relative = normalize(urlPath === '/' ? '/index.html' : urlPath).replace(/^(\.\.[/\\])+/, '');
	const file = join(WEB_DIR, relative);
	if (!file.startsWith(WEB_DIR)) return json(res, 403, { error: 'forbidden' });
	// `/api/` 下不走页面兜底：路由没匹配上就是 404，接口契约保持 JSON。
	if (urlPath === '/api' || urlPath.startsWith('/api/')) return json(res, 404, { error: 'not found' });
	try {
		const info = await stat(file);
		if (info.isFile()) {
			res.writeHead(200, {
				'content-type': MIME[extname(file)] ?? 'application/octet-stream',
				// 没有任何构建步骤：改完刷新即可
				'cache-control': 'no-store',
			});
			createReadStream(file).pipe(res);
			return;
		}
	} catch {
		/* 缺文件 → 统一走下面的兜底 */
	}
	await missingStatic(res, relative);
}

function attach(sessionId: string, res: ServerResponse) {
	res.writeHead(200, {
		'content-type': 'text/event-stream; charset=utf-8',
		'cache-control': 'no-store',
		connection: 'keep-alive',
		'x-accel-buffering': 'no',
	});
	res.write('retry: 1500\n\n');
	const set = clients.get(sessionId) ?? new Set();
	set.add(res);
	clients.set(sessionId, set);
	const keepAlive = setInterval(() => res.write(': ping\n\n'), 15_000);
	// SSE 重连或新标签页打开时，补发还没处理的凭据审批。
	for (const event of pendingApprovalEvents(sessionId)) send(res, 'credential_request', event);
	res.on('close', () => {
		clearInterval(keepAlive);
		set.delete(res);
		if (!set.size) clients.delete(sessionId);
	});
}

async function handler(req: IncomingMessage, res: ServerResponse) {
	const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
	const path = url.pathname;

	try {
		// 租约代理不走 Cookie：agent 的 bash 在容器内没有浏览器会话，租约本身就是能力令牌。
		const proxyMatch = path.match(/^\/api\/cred\/([^/]+)\/proxy$/);
		if (proxyMatch) {
			if (!isLoopback(req)) return json(res, 403, { error: '代理只接受 loopback 来源' });
			const method = String(req.method ?? '').toUpperCase();
			if (!PROXY_METHODS.has(method)) return json(res, 405, { error: 'method not allowed' });
			const target = String(req.headers['x-pi-target'] ?? '').trim();
			if (!target) return json(res, 400, { error: 'x-pi-target required' });
			try {
				const body = await readRawBody(req, 2 * 1024 * 1024);
				const out = await executeProxy({
					leaseId: decodeURIComponent(proxyMatch[1]),
					method,
					target,
					headers: req.headers,
					body: body.length ? body : undefined,
				});
				res.writeHead(out.status, {
					...out.headers,
					'content-length': String(out.body.length),
					'cache-control': 'no-store',
				});
				res.end(out.body);
				return;
			} catch (error) {
				const status = Number((error as any)?.status) || 502;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		// git credential helper 换取端点：租约本身就是能力令牌，不走 Cookie。
		const gitMatch = path.match(/^\/api\/cred\/([^/]+)\/git-credential$/);
		if (gitMatch) {
			if (!isLoopback(req)) return json(res, 403, { error: 'git credential 只接受 loopback 来源' });
			if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
			try {
				const body = await readBody(req);
				const out = await gitCredential({
					leaseId: decodeURIComponent(gitMatch[1]),
					protocol: typeof body?.protocol === 'string' ? body.protocol : undefined,
					host: typeof body?.host === 'string' ? body.host : undefined,
				});
				// token 已登记进脱敏表；这个响应必须原样交给 git，否则会被替换成 ***。
				return json(res, 200, out, { redact: false });
			} catch (error) {
				const status = Number((error as any)?.status) || 400;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		// 预览能力 URL：bridge 脚本（?pt=）与 /preview/<pt>/ 资产带预览 token，
		// 免 Cookie 鉴权——沙箱不透明源 iframe 的子资源请求被浏览器记为 cross-site，
		// Lax Cookie 不会带上；token 是不可猜 UUID，释放预览即失效。
		// token 无效时照常走下面的 Cookie 鉴权，不另开口子。
		const previewCapabilityPath = path.startsWith('/preview/') || path === '/api/preview/bridge.js';
		let capabilityToken = path === '/api/preview/bridge.js' ? (url.searchParams.get('pt') ?? '') : '';
		if (path.startsWith('/preview/')) {
			try {
				capabilityToken = decodeURIComponent(path.slice('/preview/'.length).split('/')[0] ?? '');
			} catch {
				capabilityToken = '';
			}
		}
		const previewCapability = Boolean(capabilityToken) && Boolean(findPreviewByToken(capabilityToken));

		// 访问控制：bootstrap token → Cookie；health 与代理已在上方处理。
		if (authRequiredPath(path) && !previewCapability) {
			const queryToken = url.searchParams.get('token') ?? '';
			if (queryToken && !tooManyAttempts(req) && tokenValid(queryToken)) {
				setAccessCookie(res);
				res.writeHead(302, {
					location: redirectWithoutToken(url),
					'cache-control': 'no-store',
					'referrer-policy': 'no-referrer',
				});
				res.end();
				return;
			}
			if (!tokenValid(cookieToken(req))) {
				if (queryToken) noteFailedAttempt(req);
				if (tooManyAttempts(req)) {
					return json(res, 429, { error: '尝试次数过多，请一分钟后再试' });
				}
				return unauthorized(res, path.startsWith('/api/'), '需要访问令牌');
			}
			if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? 'GET') && !sameOrigin(req)) {
				return json(res, 403, { error: '跨站请求被拒绝' });
			}
		}

		if (req.method === 'GET' && path === '/api/events') {
			// 订阅键 = pi sessionId（新对话在创建前用客户端临时 id）
			const key = url.searchParams.get('sessionId') ?? url.searchParams.get('sid');
			if (!key) return json(res, 400, { error: 'sessionId required' });
			return attach(key, res);
		}

		if (req.method === 'GET' && path === '/api/health') {
			// 清单 #18：除了探活字段，还要能回答「新代码在跑吗」——启动时刻 + pid + 启动时的代码身份。
			// 取值全部由 `server/health.ts` 一处算（测试与运维看的是同一个对象）。
			return json(
				res,
				200,
				healthPayload({
					port: PORT,
					appVersion: APP_VERSION,
					appVersionRoot: APP_VERSION_ROOT,
					piVersion: PI_VERSION,
					workspaces: listWorkspaces().length,
					worktrees: listWorktrees().length,
				}),
			);
		}

		if (req.method === 'GET' && path === '/api/worktrees') {
			return json(res, 200, { worktrees: listWorktrees() });
		}

		if (req.method === 'GET' && path === '/api/worktrees/status') {
			const id = url.searchParams.get('id')?.trim();
			if (!id) return json(res, 400, { error: 'id required' });
			try {
				return json(res, 200, await worktreeStatus(id));
			} catch (error) {
				return json(res, 404, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/worktrees/remove') {
			const body = await readBody(req);
			const id = String(body.id ?? '').trim();
			if (!id) return json(res, 400, { error: 'id required' });
			const worktree = getWorktree(id);
			if (!worktree) return json(res, 404, { error: `未知 worktree：${id}` });
			const active = chats.all().filter((chat) => chat.cwd === worktree.path || chat.cwd.startsWith(worktree.path + '/'));
			if (active.some((chat) => chat.busy)) {
				return json(res, 409, { error: 'worktree 还有会话在生成，结束再删除' });
			}
			try {
				return json(res, 200, {
					ok: true,
					worktree: await removeWorktree(id, { force: body.force === true }),
				});
			} catch (error) {
				return json(res, 409, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'GET' && path === '/api/jobs') {
			return json(res, 200, await getJobsSnapshot());
		}

		if (req.method === 'POST' && path === '/api/jobs/update') {
			const body = await readBody(req);
			const id = String(body.id ?? '').trim();
			if (!id) return json(res, 400, { error: 'id required' });
			try {
				const job = await updateJob(id, {
					enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
					dryRun: typeof body.dryRun === 'boolean' ? body.dryRun : undefined,
					intervalMs: body.intervalMs == null ? undefined : Number(body.intervalMs),
					config: body.config && typeof body.config === 'object' ? body.config : undefined,
				});
				return json(res, 200, { ok: true, job });
			} catch (error) {
				return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/jobs/run') {
			const body = await readBody(req);
			const id = String(body.id ?? '').trim();
			if (!id) return json(res, 400, { error: 'id required' });
			try {
				const result = await runJob(id, {
					dryRun: typeof body.dryRun === 'boolean' ? body.dryRun : undefined,
					trigger: 'manual',
				});
				return json(res, result.ok ? 200 : 409, result);
			} catch (error) {
				return json(res, 404, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'GET' && path === '/api/workspaces') {
			return json(res, 200, { workspaces: listWorkspaces() });
		}

		if (req.method === 'POST' && path === '/api/workspaces/reload') {
			try {
				const workspaces = await reloadWorkspaces();
				const refreshed = refreshChatTools();
				return json(res, 200, { ok: true, workspaces, count: workspaces.length, refreshed });
			} catch (error) {
				return json(res, 500, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/workspaces') {
			const body = await readBody(req);
			try {
				const workspace = await addWorkspace({
					path: String(body.path ?? ''),
					label: typeof body.label === 'string' ? body.label : undefined,
					readonly: Boolean(body.readonly),
				});
				// 新登记/覆盖的工作区可能改变已有会话 cwd 的归属，同样重算。
				const refreshed = refreshChatTools();
				return json(res, 200, { ok: true, workspace, refreshed });
			} catch (error) {
				return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		/* -------------------------- Agent 模板（CARD） -------------------------- */

		/**
		 * 共享段 + 使用方：管理弹窗用它显示「删了会影响谁」。
		 * 只读 CARD，不建会话；调用次数很少（打开 Agent 页 / 保存共享段）。
		 */
		const sharedSectionsPayload = async (cards?: Awaited<ReturnType<typeof listAgents>>) => {
			const agents = cards ?? (await listAgents());
			return listSharedSections().map((section) => ({
				...section,
				usedBy: agents.filter((card) => (card.sections ?? []).includes(section.name)).map((card) => card.id),
			}));
		};

		if (req.method === 'GET' && path === '/api/agents') {
			try {
				const [agents, tools, skills] = await Promise.all([listAgents(), toolRegistry(), availableSkills()]);
				// 选中的 MCP 服务器是否只能从脚本调用：前端据此禁用 codemode 的 off。
				const needsCodemode = new Map(
					tools
						.filter((tool) => tool.kind === 'mcp' && tool.source?.startsWith('mcp:'))
						.map((tool) => [
							String(tool.source).slice(4),
							tool.requiresCodemode || tool.exposure === 'codemode',
						]),
				);
				const agentsWithFlags = agents.map((agent) => ({
					...agent,
					// 配置里找不到的服务器按 codemode 处理：宁可多要求脚本，也不要"选上了却调不到"。
					requiresCodemode: (agent.mcp ?? []).some((name) => needsCodemode.get(name) ?? true),
				}));
				return json(res, 200, {
					agents: agentsWithFlags,
					tools,
					skills,
					pinnedTools: PINNED_TOOLS,
					// 内置段名单：前端只负责勾选，具体段名以服务端为准。
					promptSections: BUILTIN_SECTION_NAMES,
					// 共享段：正文全局一份，前端只读展示 + 勾选；编辑走管理弹窗。
					sharedSections: await sharedSectionsPayload(agents),
				});
			} catch (error) {
				return json(res, 500, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/agents/preview') {
			const body = await readBody(req);
			try {
				return json(res, 200, await previewAgent(body.card ?? body, body.facts ?? {}));
			} catch (error) {
				return json(res, Number((error as any)?.status) || 400, {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		if (req.method === 'POST' && path === '/api/agents/save') {
			const body = await readBody(req);
			try {
				return json(res, 200, await saveAgent(body.card ?? body));
			} catch (error) {
				return json(res, Number((error as any)?.status) || 400, {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		if (req.method === 'POST' && path === '/api/agents/fork') {
			const body = await readBody(req);
			try {
				const card = await forkAgent(String(body.id ?? ''), {
					name: typeof body.name === 'string' ? body.name : undefined,
					domain: typeof body.domain === 'string' ? body.domain : undefined,
				});
				return json(res, 200, card);
			} catch (error) {
				return json(res, Number((error as any)?.status) || 400, {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		if (req.method === 'POST' && path === '/api/agents/merge-diff') {
			const body = await readBody(req);
			try {
				return json(res, 200, await mergeDiff(String(body.id ?? '')));
			} catch (error) {
				return json(res, Number((error as any)?.status) || 400, {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		if (req.method === 'POST' && path === '/api/agents/merge') {
			const body = await readBody(req);
			try {
				const fields = Array.isArray(body.fields) ? body.fields.map(String) : undefined;
				return json(res, 200, await mergeApply(String(body.id ?? ''), fields));
			} catch (error) {
				return json(res, Number((error as any)?.status) || 400, {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		/* --------------------------- 岗位记忆（MEMORY.md） --------------------------- */

		/** 记忆只挂在岗位（domain / variant）上；其余卡没有记忆目录，也不该在这里写。 */
		const memoryCard = async (raw: unknown) => {
			const id = String(raw ?? '').trim();
			const card = await cardById(id);
			if (!card) throw Object.assign(new Error(`模板不存在：${id}`), { status: 404 });
			if (card.kind !== 'domain' && card.kind !== 'variant') {
				throw Object.assign(new Error('只有岗位（domain / variant）有记忆；base / 环境 / 主脑都不写记忆'), { status: 400 });
			}
			return card;
		};
		const memorySnapshot = async (id: string) => {
			const [doc, entries] = await Promise.all([readMemoryDoc(id), readMemoryEntries(id)]);
			return {
				id,
				doc: doc ?? '',
				chars: (doc ?? '').length,
				max: MEMORY_DOC_MAX,
				// 新条目在前：页面先看最近发生了什么；完整 journal 仍在磁盘上。
				entries: entries.slice(-20).reverse(),
			};
		};

		if (req.method === 'GET' && path === '/api/agents/memory') {
			try {
				const card = await memoryCard(url.searchParams.get('id'));
				return json(res, 200, await memorySnapshot(card.id));
			} catch (error) {
				return json(res, Number((error as any)?.status) || 400, {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		if (req.method === 'POST' && path === '/api/agents/memory') {
			const body = await readBody(req);
			try {
				const card = await memoryCard(body.id);
				const doc = String(body.doc ?? '');
				// 空正文 = 清空。写入走 hub 的同一道门（长度 / 密钥校验、版本树记账、tmp+rename）。
				// `by` 记「谁改的」：页面保存是人在改，不是整合会话。
				if (doc.trim()) await writeMemoryDoc(card.id, doc, { reason: 'manual', agent: card.id });
				else await clearMemoryDoc(card.id, { reason: 'clear', agent: card.id });
				return json(res, 200, await memorySnapshot(card.id));
			} catch (error) {
				return json(res, Number((error as any)?.status) || 400, {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		/**
		 * 记忆版本树（Agent 页的「自演进」时间树用）。
		 *
		 * 岗位 id 走路径段（`/api/agents/<id>/memory/history`），同时也认 `?id=`——
		 * 现有 `/api/agents/memory` 用的是查询参数，两种都收才不会让下一单的 UI 猜。
		 * 鉴权沿用下面统一那一层（Cookie / token），这里不另开口子。
		 */
		const memoryVersionCard = async (raw: unknown) => memoryCard(String(raw ?? '').trim());
		const memoryHistoryMatch = path.match(/^\/api\/agents\/([^/]+)\/memory\/history(?:\/([^/]+))?$/);
		if (memoryHistoryMatch) {
			try {
				const card = await memoryVersionCard(decodeURIComponent(memoryHistoryMatch[1]) || url.searchParams.get('id'));
				const versionId = memoryHistoryMatch[2] ? decodeURIComponent(memoryHistoryMatch[2]) : '';
				if (req.method !== 'GET') throw Object.assign(new Error('method not allowed'), { status: 405 });
				if (versionId) {
					const version = await readMemoryDocVersion(card.id, versionId);
					return json(res, 200, { id: card.id, versionId, text: version.text, bytes: version.bytes.length });
				}
				const limit = Number(url.searchParams.get('limit') ?? 50);
				return json(res, 200, { id: card.id, versions: await readMemoryDocVersions(card.id, limit) });
			} catch (error) {
				return json(res, Number((error as any)?.status) || 400, {
					error: error instanceof Error ? error.message : String(error),
					code: (error as any)?.code ?? undefined,
				});
			}
		}

		/** 回滚：追加一版（`reason='rollback'`）并原子替换 `MEMORY.md`；历史永不改写。 */
		const memoryRollbackMatch = path.match(/^\/api\/agents\/([^/]+)\/memory\/rollback$/);
		if (memoryRollbackMatch) {
			const body = await readBody(req);
			try {
				const card = await memoryVersionCard(decodeURIComponent(memoryRollbackMatch[1]) || body.id);
				if (req.method !== 'POST') throw Object.assign(new Error('method not allowed'), { status: 405 });
				const result = await rollbackMemoryDoc(card.id, String(body.versionId ?? ''), { reason: 'rollback', agent: card.id });
				return json(res, 200, { ...(await memorySnapshot(card.id)), ...result });
			} catch (error) {
				return json(res, Number((error as any)?.status) || 400, {
					error: error instanceof Error ? error.message : String(error),
					code: (error as any)?.code ?? undefined,
				});
			}
		}

		/* --------------------------- 共享提示词段 --------------------------- */

		if (req.method === 'POST' && path === '/api/agents/shared-sections') {
			const body = await readBody(req);
			try {
				const section = await saveSharedSection(body.name, body.text);
				return json(res, 200, { ok: true, section, sharedSections: await sharedSectionsPayload() });
			} catch (error) {
				return json(res, Number((error as any)?.status) || 400, {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		if (req.method === 'POST' && path === '/api/agents/shared-sections/delete') {
			const body = await readBody(req);
			try {
				const name = String(body.name ?? '').trim();
				const users = (await listAgents()).filter((card) => (card.sections ?? []).includes(name)).map((card) => card.id);
				if (users.length) {
					return json(res, 409, {
						error: `还有 ${users.length} 张卡在用 ${name}：${users.join(', ')}。先在那些卡的提示词段里取消勾选`,
					});
				}
				await deleteSharedSection(name);
				return json(res, 200, { ok: true, sharedSections: await sharedSectionsPayload() });
			} catch (error) {
				return json(res, Number((error as any)?.status) || 400, {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		if (req.method === 'POST' && path === '/api/agents/shared-sections/promote') {
			const body = await readBody(req);
			try {
				const result = await promoteSectionToShared(
					String(body.id ?? ''),
					String(body.name ?? ''),
					String(body.text ?? ''),
				);
				return json(res, 200, {
					ok: true,
					card: result.card,
					section: result.shared,
					sharedSections: await sharedSectionsPayload(),
				});
			} catch (error) {
				return json(res, Number((error as any)?.status) || 400, {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		// 只读工作区文件 API；必须在静态文件兜底之前。
		if (path.startsWith('/api/files/')) return handleFiles(req, res, url);
		// 预览 bridge 脚本与（后续的）预览会话通道；同样在静态文件兕底之前。
		if (path.startsWith('/api/preview/')) return handlePreview(req, res, url);
		// 预览能力资产通道（/preview/<pt>/…）；handler 内部会再验一次 token。
		if (path.startsWith('/preview/')) return handlePreview(req, res, url);
		// Git 面板：仓库清单 + 只读状态；同样必须在静态文件兜底之前。
		if (path.startsWith('/api/git/')) return handleGit(req, res, url);

		/* ------------------------------ 技能库 ------------------------------ */

		if (req.method === 'GET' && path === '/api/skills') {
			try {
				return json(res, 200, await listSkills());
			} catch (error) {
				const status = error instanceof SkillError ? error.status : 500;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		// 已安装技能的正文 + 中文对照（Agent 页技能弹窗用）：只读，不改变任何组合。
		if (req.method === 'GET' && path === '/api/skills/content') {
			try {
				return json(res, 200, { ok: true, ...(await readInstalledSkill(url.searchParams.get('name') ?? '')) });
			} catch (error) {
				const status = error instanceof SkillError ? error.status : 500;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/skills/translate') {
			const body = await readBody(req);
			try {
				return json(res, 200, { ok: true, ...(await translateInstalledSkill(String(body.name ?? ''))) });
			} catch (error) {
				const status = error instanceof SkillError ? error.status : 502;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'GET' && path === '/api/skills/market') {
			try {
				return json(res, 200, await getMarketCatalog({ refresh: url.searchParams.get('refresh') === '1' }));
			} catch (error) {
				const status = error instanceof MarketError ? error.status : 502;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'GET' && path === '/api/skills/market/item') {
			const source = url.searchParams.get('source') ?? '';
			const skillPath = url.searchParams.get('path') ?? '';
			if (!source || !skillPath) return json(res, 400, { error: 'source and path required' });
			try {
				return json(res, 200, await getMarketSkill(source, skillPath));
			} catch (error) {
				const status = error instanceof MarketError ? error.status : 502;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/skills/market/translate') {
			const body = await readBody(req);
			try {
				return json(res, 200, {
					ok: true,
					...(await translateMarketSkill(String(body.source ?? ''), String(body.path ?? ''))),
				});
			} catch (error) {
				const status = error instanceof MarketError ? error.status : 502;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/skills/install') {
			const body = await readBody(req);
			try {
				const result = await installSkill(body);
				// 装载 ≠ 生效：技能库是"装了什么"，"哪个岗位用"只能由 CARD.skills 回答。
				// （旧版这里会把新装的技能写进全局 selection.refs，于是没勾它的岗位也拿到了 —— 已移除。）
				return json(res, 200, { ok: true, ...result });
			} catch (error) {
				const status = error instanceof SkillError ? error.status : 400;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/skills/audit') {
			const body = await readBody(req);
			try {
				return json(res, 200, { ok: true, ...(await auditSkill(body)) });
			} catch (error) {
				const status = error instanceof SkillError ? error.status : 400;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/skills/remove') {
			const body = await readBody(req);
			try {
				return json(res, 200, { ok: true, ...(await removeSkill(body)) });
			} catch (error) {
				const status = error instanceof SkillError ? error.status : 400;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/skills/refresh') {
			const body = await readBody(req);
			try {
				return json(res, 200, { ok: true, ...(await refreshSkills(body)) });
			} catch (error) {
				const status = error instanceof SkillError ? error.status : 400;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		const sessionSkillApply = path.match(/^\/api\/session\/([^/]+)\/skills\/apply$/);
		if (req.method === 'POST' && (sessionSkillApply || path === '/api/skills/apply')) {
			const body = sessionSkillApply ? {} : await readBody(req);
			const id = sessionSkillApply ? decodeURIComponent(sessionSkillApply[1]) : String(body.sessionId ?? body.sid ?? '');
			const chat = chats.find(id);
			if (!chat) return json(res, 404, { error: 'session not found' });
			try {
				const applied = await chat.applySkills();
				return json(res, 200, { ok: true, ...applied, stats: chat.stats() });
			} catch (error) {
				const status = Number((error as any)?.status) || (error instanceof SkillError ? error.status : 400);
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		/* -------------------------------- MCP -------------------------------- */

		if (req.method === 'GET' && path === '/api/mcp') {
			return json(res, 200, mcpPayload());
		}

		if (req.method === 'POST' && path === '/api/mcp/save') {
			const body = await readBody(req);
			try {
				const name = String(body.name ?? '');
				if (!name) return json(res, 400, { error: 'name required' });
				saveMcpServer(name, body.config);
				return json(res, 200, mcpPayload());
			} catch (error) {
				const status = error instanceof McpConfigError ? error.status : 400;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/mcp/remove') {
			const body = await readBody(req);
			try {
				deleteMcpServer(String(body.name ?? ''));
				return json(res, 200, mcpPayload());
			} catch (error) {
				const status = error instanceof McpConfigError ? error.status : 400;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/mcp/enable') {
			const body = await readBody(req);
			try {
				setMcpServerEnabled(String(body.name ?? ''), body.enabled !== false);
				return json(res, 200, mcpPayload());
			} catch (error) {
				const status = error instanceof McpConfigError ? error.status : 400;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		// 测试连接：带 config 就测草稿（不写盘），只带 name 就测已保存的那条。
		if (req.method === 'POST' && path === '/api/mcp/test') {
			const body = await readBody(req);
			const name = String(body.name ?? '');
			if (!name) return json(res, 400, { error: 'name required' });
			try {
				let entry = readMcpFile().servers.find((server) => server.name === name);
				if (body.config !== undefined && body.config !== null) {
					const checked = validateServer(name, body.config);
					if ('error' in checked) return json(res, 400, { error: checked.error });
					entry = { name, config: checked.config, source: 'draft', scope: 'global' };
				}
				if (!entry) return json(res, 404, { error: `没有服务器 "${name}"` });
				const cwd = typeof body.cwd === 'string' && body.cwd ? body.cwd : process.cwd();
				const rawTimeout = Number(body.timeoutMs);
				const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(60_000, Math.max(1_000, rawTimeout)) : undefined;
				const probe = await probeMcpServer(entry, { cwd, timeoutMs });
				return json(res, 200, { ok: true, enabled: MCP_ENABLED, probe });
			} catch (error) {
				const status = error instanceof McpConfigError ? error.status : 500;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		// 改了 mcp.json 对已经在跑的会话不生效，直到 session.reload()（重发 session_start）。
		if (req.method === 'POST' && path === '/api/mcp/apply') {
			const applied: string[] = [];
			const skipped: Array<{ id: string; reason: string }> = [];
			const failed: Array<{ id: string; error: string }> = [];
			for (const chat of chats.all()) {
				if (chat.busy) {
					skipped.push({ id: chat.sessionId, reason: '生成中，结束再重连' });
					continue;
				}
				try {
					await chat.applyMcp();
					applied.push(chat.sessionId);
				} catch (error) {
					failed.push({ id: chat.sessionId, error: error instanceof Error ? error.message : String(error) });
				}
			}
			return json(res, 200, { ok: true, applied, skipped, failed });
		}

		if (req.method === 'POST' && path === '/api/chat') {
			const body = await readBody(req);
			const text = String(body.text ?? '');
			const images = (Array.isArray(body.images) ? body.images : [])
				.filter(
					(image: any) =>
						image?.type === 'image' &&
						typeof image.data === 'string' &&
						image.data.length > 0 &&
						typeof image.mimeType === 'string' &&
						image.mimeType.startsWith('image/'),
				)
				.slice(0, 8)
				.map((image: any) => ({
					type: 'image' as const,
					data: String(image.data),
					mimeType: String(image.mimeType),
				}));
			if (!text.trim() && !images.length) return json(res, 400, { error: 'text or image required' });
			const references = (Array.isArray(body.references) ? body.references : [])
				.flatMap((ref: any) => {
					if (ref?.kind === 'session' && typeof ref.id === 'string' && /^[A-Za-z0-9._-]+$/.test(ref.id)) {
						return [{
							kind: 'session' as const,
							id: String(ref.id),
							...(typeof ref.title === 'string' && ref.title.trim() ? { title: String(ref.title).slice(0, 200) } : {}),
							...(Number.isInteger(Number(ref.turn)) && Number(ref.turn) > 0 ? { turn: Number(ref.turn) } : {}),
						}];
					}
					if (
						ref?.kind === 'file' &&
						typeof ref.root === 'string' &&
						/^[A-Za-z0-9._-]+$/.test(ref.root) &&
						typeof ref.path === 'string' &&
						ref.path.trim() &&
						!ref.path.includes('\0')
					) {
						const line = Number(ref.line);
						const endLine = Number(ref.endLine);
						const start = Number.isSafeInteger(line) && line > 0 ? line : undefined;
						const end = start !== undefined && Number.isSafeInteger(endLine) && endLine > start ? endLine : undefined;
						const symbol = typeof ref.symbol === 'string' ? ref.symbol.replace(/\s+/gu, ' ').trim().slice(0, 120) : '';
						return [{
							kind: 'file' as const,
							root: String(ref.root),
							path: String(ref.path).slice(0, 1024),
							...(start !== undefined ? { line: start } : {}),
							...(end !== undefined ? { endLine: end } : {}),
							...(symbol ? { symbol } : {}),
						}];
					}
					if (
						ref?.kind === 'web-mark' &&
						typeof ref.root === 'string' &&
						/^[A-Za-z0-9._-]*$/.test(ref.root) &&
						typeof ref.path === 'string' &&
						ref.path.trim() &&
						!ref.path.includes('\0') &&
						typeof ref.selector === 'string' &&
						ref.selector.trim()
					) {
						const clip = (value: unknown, max: number) =>
							typeof value === 'string' && value.trim() ? { value: value.replace(/\s+/gu, ' ').trim().slice(0, max) } : {};
						const html = clip(ref.html, 400);
						const text = clip(ref.text, 200);
						const note = clip(ref.note, 500);
						return [{
							kind: 'web-mark' as const,
							root: String(ref.root),
							path: String(ref.path).slice(0, 1024),
							selector: String(ref.selector).trim().slice(0, 300),
							...(html.value ? { html: html.value } : {}),
							...(text.value ? { text: text.value } : {}),
							...(note.value ? { note: note.value } : {}),
						}];
					}
					return [];
				})
				.slice(0, 8);
			const clientId = body.clientId ?? body.sid ?? `web-${Math.random().toString(16).slice(2, 8)}`;
			// 选了 AgentTemplate 就用它；没选 = 环境工具集（磁盘或合成卡）。
			// 选了但不存在直接报错，不静默回退到 web-xxx：那会让“页面配了但没生效”变成默认行为。
			// 已有会话不在这里解析默认卡：由 Session 按 session 里的 template entry 恢复（没有 entry = 环境卡）。
			const openingSession = Boolean(body.sessionId);
			const requestedAgent = typeof body.agentId === 'string' ? body.agentId.trim() : '';
			const card = requestedAgent
				? await cardById(requestedAgent).catch(() => undefined)
				: openingSession
					? undefined
					: await environmentCard();
			if (requestedAgent && !card) return json(res, 400, { error: `未知 agent 模板：${requestedAgent}` });
			// 环境卡不改变 agentId 口径：默认会话仍是 web-<client>，历史统计/归档不受影响。
			const agentId = card && card.kind !== 'environment' ? card.id : `web-${clientId.slice(0, 8)}`;
			let chat = body.sessionId ? chats.find(body.sessionId) : undefined;
			if (!chat && body.sessionId) {
				chat = await chats.open({
					clientId,
					agentId,
					domain: body.domain ?? 'general',
					sessionId: body.sessionId,
					card,
				});
			}
			if (!chat) {
				try {
					const worktreeRequested =
						body.worktree === true ||
						(Boolean(body.worktree) && typeof body.worktree === 'object' && body.worktree.enabled !== false);
					const worktree = worktreeRequested
						? {
								baseRef:
									typeof body.worktree?.baseRef === 'string' ? body.worktree.baseRef : undefined,
							}
						: undefined;
					chat = await chats.start({
						clientId,
						agentId,
						domain: body.domain ?? 'general',
						workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
						worktree,
						codemode:
							body.codemode === 'on' || body.codemode === 'off' || body.codemode === 'auto'
								? body.codemode
								: undefined,
						card,
						// 首条消息前在 UI 选的模型 / 思考等级：和建会话同一次请求带过来
						model: typeof body.model === 'string' ? body.model.trim() || undefined : undefined,
						thinking: typeof body.thinking === 'string' ? body.thinking.trim() || undefined : undefined,
					});
				} catch (error) {
					return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
				}
			}
			if (body.domain && body.domain !== chat.domain) chat.domain = body.domain;
			wire(chat);
			// 班次会话对人只读：任务未终结前唯一写入口是 hub_send（工具/续跑）。
			// 会话列表和输入框的只读态在 S4 接上；这里先把后门关掉。
			if (chat.taskId) {
				const task = await getTask(chat.taskId);
				if (task && !isTerminal(task)) {
					return json(res, 409, {
						error: `这是 ${task.id} 的班次会话，由任务控制；要干预先在 Hub 取消任务`,
					});
				}
				if (task) chat.setHubLocked(false);
			}
			const mode = body.mode === 'steer' || body.mode === 'followUp' ? body.mode : 'prompt';
			process.stdout.write(`[chat ${chat.id.slice(0, 8)}] <- ${text.length} chars${images.length ? ` + ${images.length} image(s)` : ''} mode=${mode} (session ${chat.sessionId.slice(0, 8)}) busy=${chat.busy}\n`);
			// 生成中的插话/排队很快返回；等它落进 SDK 队列再回响应，前端才能回滚失败。
			if (chat.busy && mode !== 'prompt') {
				try {
					await chat.prompt(text, mode, images, references);
					return json(res, 200, { ok: true, ...chat.stats() });
				} catch (error) {
					return json(res, 409, { error: error instanceof Error ? error.message : String(error) });
				}
			}
			json(res, 202, { ok: true, agentId: chat.agentId, sessionId: chat.sessionId });
			chat.prompt(text, 'prompt', images, references).catch((error) => {
				const message = error instanceof Error ? error.message : String(error);
				process.stderr.write(`[chat ${chat.id.slice(0, 8)}] prompt failed: ${message}\n`);
				broadcast(chat.id, 'error', { message });
			});
			return;
		}

		if (req.method === 'POST' && path === '/api/queue/update') {
			const body = await readBody(req);
			const chat = chats.find(body.sessionId ?? body.sid ?? '');
			if (!chat) return json(res, 404, { error: 'session not found' });
			try {
				const queue = await chat.updateQueue({
					kind: body.kind,
					placement: body.placement,
					index: Number(body.index),
					text: typeof body.text === 'string' ? body.text : undefined,
				});
				return json(res, 200, { ok: true, queue });
			} catch (error) {
				return json(res, 409, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/queue/clear') {
			const body = await readBody(req);
			const chat = chats.find(body.sessionId ?? body.sid ?? '');
			if (!chat) return json(res, 404, { error: 'session not found' });
			return json(res, 200, { ok: true, ...chat.clearQueue() });
		}

		if (req.method === 'POST' && path === '/api/abort') {
			const body = await readBody(req);
			const chat = chats.find(body.sessionId ?? body.sid ?? '');
			chat?.abort().catch(() => {});
			return json(res, 200, { ok: true });
		}

		if (req.method === 'GET' && path === '/api/models') {
			return json(res, 200, await listModels());
		}

		if (req.method === 'GET' && path === '/api/providers') {
			return json(res, 200, await listProviders());
		}

		if (req.method === 'POST' && path === '/api/providers') {
			const body = await readBody(req);
			try {
				const result = await saveCustomProvider(body);
				invalidateQuotaCache(result.provider.id);
				return json(res, 200, result);
			} catch (error) {
				return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/providers/delete') {
			const body = await readBody(req);
			try {
				const providers = await deleteCustomProvider(body.id);
				invalidateQuotaCache(String(body.id ?? ''));
				return json(res, 200, { ok: true, providers });
			} catch (error) {
				return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/providers/toggle') {
			const body = await readBody(req);
			try {
				const providers = await setCustomProviderEnabled(body.id, body.enabled);
				invalidateQuotaCache(String(body.id ?? ''));
				return json(res, 200, { ok: true, providers });
			} catch (error) {
				return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'GET' && path === '/api/providers/quota') {
			const providerId = url.searchParams.get('id')?.trim() ?? '';
			if (!providerId) return json(res, 400, { error: 'id required' });
			try {
				return json(
					res,
					200,
					await providerQuota(providerId, { force: url.searchParams.get('refresh') === '1' }),
				);
			} catch (error) {
				return json(res, 502, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/providers/models') {
			const body = await readBody(req);
			try {
				return json(res, 200, await fetchProviderModels(body));
			} catch (error) {
				return json(res, 502, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/providers/test') {
			const body = await readBody(req);
			try {
				return json(res, 200, await testProviderConnection(body));
			} catch (error) {
				return json(res, 502, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		/* ---------------------------- 凭据管理器 ---------------------------- */

		// 联网搜索：状态（不泄露 key）+ 设置页的真实探测。
		if (req.method === 'GET' && path === '/api/search') {
			return json(res, 200, await searchStatus());
		}

		if (req.method === 'POST' && path === '/api/search/test') {
			const body = await readBody(req);
			const out = await testSearch(typeof body?.query === 'string' ? body.query : undefined);
			return json(res, out.ok ? 200 : 502, out);
		}

		if (req.method === 'GET' && path === '/api/credentials') {
			return json(res, 200, await listCredentials());
		}

		if (req.method === 'POST' && path === '/api/credentials') {
			const body = await readBody(req);
			try {
				const result = await saveCredential(body);
				invalidateQuotaCache();
				return json(res, 200, { ok: true, ...result });
			} catch (error) {
				const status = error instanceof CredentialError ? error.status : 400;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/credentials/delete') {
			const body = await readBody(req);
			try {
				const result = await deleteCredential(body);
				invalidateQuotaCache();
				return json(res, 200, { ok: true, ...result });
			} catch (error) {
				const status = error instanceof CredentialError ? error.status : 400;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/credentials/rotate') {
			const body = await readBody(req);
			try {
				const result = await rotateCredential(body);
				invalidateQuotaCache();
				return json(res, 200, { ok: true, ...result });
			} catch (error) {
				const status = error instanceof CredentialError ? error.status : 400;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/credentials/import-env') {
			const body = await readBody(req);
			try {
				const result = await importEnvCredential(body);
				invalidateQuotaCache();
				return json(res, 200, { ok: true, ...result });
			} catch (error) {
				const status = error instanceof CredentialError ? error.status : 400;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/credentials/test') {
			const body = await readBody(req);
			try {
				return json(res, 200, await testCredential(body));
			} catch (error) {
				const status = error instanceof CredentialError ? error.status : 502;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'GET' && path === '/api/credentials/audit') {
			const limit = Number(url.searchParams.get('limit') ?? 200);
			return json(res, 200, { audit: await readAudit(Number.isFinite(limit) ? limit : 200) });
		}

		if (req.method === 'POST' && path === '/api/credentials/lease/revoke') {
			const body = await readBody(req);
			const lease = typeof body.lease === 'string' ? body.lease : undefined;
			const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
			const count = lease || sessionId ? revokeLeases({ lease, sessionId }) : revokeAllLeases();
			appendAudit({ actor: 'user', action: 'revoke', lease, sessionId, ...(count ? { status: 200 } : {}) });
			return json(res, 200, { ok: true, revoked: count, ...(await listCredentials()) });
		}

		if (req.method === 'POST' && path === '/api/credentials/decision') {
			const body = await readBody(req);
			const requestId = String(body.requestId ?? '').trim();
			if (!requestId) return json(res, 400, { error: 'requestId required' });
			const ok = decideCredentialRequest(requestId, String(body.decision ?? 'deny'));
			return json(res, ok ? 200 : 404, ok ? { ok: true } : { error: '审批请求不存在或已超时' });
		}

		if (req.method === 'GET' && path === '/api/hub') {
			// 清单 #9：只给最近 50 单 / 20 个计划时，读侧会把 `length` 当总数（部署态真实 224 / 89）。
			// 总数与截断标记一起下发，前后端用同一份口径；默认 limit **不动**（一次吐 224 单是另一个问题）。
			// 后端翻页（#9 后半）：`?taskLimit=&taskOffset=&planLimit=&planOffset=`，默认仍是 50 / 20。
			// 非法值（NaN / 负 / 空串）收敛到默认，超上限夹到 `HUB_PAGE_MAX`：**不许 500**，也不许
			// 悄悄退成 0（那在界面上就是「一单都没有」）。
			const taskLimit = pageParam(url.searchParams.get('taskLimit'), HUB_PAGE_DEFAULT.tasks, HUB_PAGE_MAX.tasks);
			const taskOffset = pageParam(url.searchParams.get('taskOffset'), 0, Number.MAX_SAFE_INTEGER);
			const planLimit = pageParam(url.searchParams.get('planLimit'), HUB_PAGE_DEFAULT.plans, HUB_PAGE_MAX.plans);
			const planOffset = pageParam(url.searchParams.get('planOffset'), 0, Number.MAX_SAFE_INTEGER);
			const tasks = await listTasks({ limit: taskLimit, offset: taskOffset });
			const plans = await listPlanViews({ limit: planLimit, offset: planOffset });
			// `listed` 是**这一页**给了多少（不是总数）；`offset` 一起下发，前端才知道自己在第几页。
			const totals = {
				tasks: listPage(tasks.length, await countTasks(), taskOffset),
				plans: listPage(plans.length, await countPlans(), planOffset),
			};
			const live = new Map(chats.all().map((chat) => [chat.sessionId, chat]));
			const approvals: unknown[] = [];
			for (const task of tasks) {
				if (!task.sessionId) continue;
				for (const event of pendingApprovalEvents(task.sessionId)) {
					approvals.push({ ...event, taskId: task.id, agent: task.agent });
				}
			}
			return json(res, 200, {
				tasks: tasks.map((task) => ({
					...taskView(task),
					busy: live.get(task.sessionId ?? '')?.busy ?? false,
					approvalPending: approvals.some((item: any) => item.sessionId === task.sessionId),
				})),
				agents: await roster(),
				unread: await countInbox(),
				// 任务行上的小角标：消息是按父会话排空的，所以按会话给。
				unreadBySession: await inboxCounts(),
				decisions: await listDecisionViews({ status: 'pending', limit: 50 }),
				totals,
				plans,
				approvals,
				limits: HUB_LIMITS,
			});
		}

		// 计划树（P1）：只读嵌套结构，派生状态；不写盘、不改任何状态。
		if (req.method === 'GET' && path === '/api/hub/tree') {
			const rootPlanId = (url.searchParams.get('rootPlanId') ?? '').trim() || undefined;
			const flag = url.searchParams.get('includeDone');
			const includeDone = flag === '1' || flag === 'true';
			return json(res, 200, await readPlanTree({ rootPlanId, includeDone }));
		}

		// 效率统计（P5-1）：默认看最近 30 天，四维聚合一次给齐。
		if (req.method === 'GET' && path === '/api/hub/metrics') {
			const raw = Number.parseInt(url.searchParams.get('days') ?? '', 10);
			const days = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 3650) : 30;
			const since = Date.now() - days * 86_400_000;
			const { rows, skipped } = await readMetrics({ since });
			return json(res, 200, { days, since, skipped, ...summarize(rows) });
		}

		if (req.method === 'GET' && path === '/api/hub/decisions') {
			const status = url.searchParams.get('status');
			const allowed = ['pending', 'answered', 'deferred', 'expired', 'stale'] as const;
			const filter = allowed.find((item) => item === status);
			return json(res, 200, { decisions: await listDecisionViews({ status: filter, limit: 100 }) });
		}

		// 用户侧非模型通道：不走会话 ACL（kind:'user'），但仍然是唯一答案入口。
		if (req.method === 'POST' && path === '/api/hub/decision') {
			const body = await readBody(req);
			const ids = Array.isArray(body.ids) ? body.ids.map(String) : body.id ? [String(body.id)] : [];
			try {
				// `clear` = 留痕的「不回答」：只对过期 / 请求方任务已终态 / 请求方会话已不在的卡开放。
				// 不走 answerDecisions：那条路会把答案投递回 origin 并叫醒任务，清除不该叫醒任何人。
				const result = body.clear === true
					? await clearDecisions({ ids }, { sessionId: 'web', kind: 'user' })
					: body.forward
						? await forwardDecisions(
								{ ids, to: 'user', note: typeof body.note === 'string' ? body.note : undefined },
								{ sessionId: 'web', taskId: null },
							)
						: await answerDecisions(
								{
									ids,
									optionIds: Array.isArray(body.optionIds) ? body.optionIds.map(String) : undefined,
									text: typeof body.text === 'string' ? body.text : undefined,
									defer: body.defer === true,
								},
								{ sessionId: 'web', kind: 'user' },
							);
				return json(res, 200, { ok: true, ...result });
			} catch (error) {
				return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/hub/pause') {
			const body = await readBody(req);
			const id = String(body.id ?? body.task ?? '').trim();
			if (!id) return json(res, 400, { error: 'id required' });
			const task = await getTask(id);
			if (!task) return json(res, 404, { error: `任务不存在：${id}` });
			try {
				const result = await pauseTask(
					{ task: id, reason: typeof body.reason === 'string' ? body.reason : undefined },
					{ sessionId: task.parent.sessionId },
				);
				return json(res, 200, { ok: true, ...result });
			} catch (error) {
				const status = Number((error as { status?: unknown })?.status) || 409;
				return json(res, status, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'POST' && path === '/api/hub/cancel') {
			const body = await readBody(req);
			const id = String(body.id ?? '').trim();
			const task = await getTask(id);
			if (!task) return json(res, 404, { error: `任务不存在：${id}` });
			const next = await cancelTask(id, { sessionId: task.parent.sessionId });
			return json(res, 200, { task: taskView(next) });
		}

		if (req.method === 'POST' && path === '/api/hub/resume') {
			const body = await readBody(req);
			const id = String(body.id ?? '').trim();
			const task = await getTask(id);
			if (!task) return json(res, 404, { error: `任务不存在：${id}` });
			if (isTerminal(task)) return json(res, 409, { error: `任务已结束（${task.status}）` });
			try {
				await sendToTask(
					{ task: id, text: '继续：先检查已完成的部分，再决定下一步；如果已经做完，立即调用 hub_report 收尾。' },
					{ sessionId: task.parent.sessionId },
				);
			} catch (error) {
				return json(res, 409, { error: error instanceof Error ? error.message : String(error) });
			}
			const next = await getTask(id);
			return json(res, 200, { ok: true, task: next ? taskView(next) : null });
		}

		if (req.method === 'GET' && path === '/api/sessions') {
			const workspaceId = url.searchParams.get('workspaceId')?.trim();
			const worktreeId = url.searchParams.get('worktreeId')?.trim();
			const list = (await listSessions()).filter(
				(session) =>
					(!workspaceId || session.workspaceId === workspaceId) &&
					(!worktreeId || session.worktreeId === worktreeId),
			);
			const busyPaths = new Set<string>();
			for (const chat of chats.all()) {
				if (!chat.busy) continue;
				const path = chat.sessionPathNow();
				if (path) busyPaths.add(path);
			}
			const approvalSessions = new Set(pendingApprovalSessionIds());
			return json(
				res,
				200,
				list.map((s) => {
					const busy = busyPaths.has(s.path);
					return {
						...s,
						busy,
						approvalPending: approvalSessions.has(s.id),
						// 归档保护：列表行上就能看到「为什么不能归档」，不用点了才知道（只给原因，不给按钮）。
						// 队列那条这里看不到（未打开的会话没有 chat 对象），仍由 POST archive 的 409 兜底。
						archiveBlock: archiveBlock({
							busy,
							// P1：传 fold 出来的公开状态 + waitingFor（exec / debt 投影已删）。
							task: s.taskId
								? { id: s.taskId, status: s.taskStatus, waitingFor: s.taskWaitingFor ?? null, interrupted: s.taskInterrupted === true }
								: null,
						}),
					};
				}),
			);
		}

		if (req.method === 'GET' && path === '/api/todo') {
			const key = url.searchParams.get('sessionId') ?? url.searchParams.get('sid') ?? '';
			if (!key) return json(res, 400, { error: 'sessionId required' });
			// 待办存在会话文件里：先认打开着的会话（它的 sessionPath 最准），
			// 再回落快照索引（关着的会话也能看待办）。
			const open = chats.find(key);
			const todoPath = open ? open.sessionPathNow() : (await findSessionInfo(key))?.path;
			if (!todoPath) return json(res, 200, { todo: null });
			return json(res, 200, { todo: await readSessionTodoFile(todoPath) });
		}

		if (req.method === 'GET' && path === '/api/trajectory/payload') {
			const key = url.searchParams.get('sessionId') ?? url.searchParams.get('sid') ?? '';
			const stepId = url.searchParams.get('stepId') ?? '';
			if (!key) return json(res, 400, { error: 'sessionId required' });
			if (!stepId) return json(res, 400, { error: 'stepId required' });
			const chat = chats.find(key);
			if (!chat) return json(res, 404, { error: 'session not open' });
			wire(chat);
			return json(res, 200, await chat.trajectoryPayload(stepId));
		}

		if (req.method === 'GET' && path === '/api/trajectory/context') {
			const key = url.searchParams.get('sessionId') ?? url.searchParams.get('sid') ?? '';
			const stepId = url.searchParams.get('stepId') ?? '';
			if (!key) return json(res, 400, { error: 'sessionId required' });
			if (!stepId) return json(res, 400, { error: 'stepId required' });
			const chat = chats.find(key);
			if (!chat) return json(res, 404, { error: 'session not open' });
			wire(chat);
			return json(res, 200, await chat.trajectoryContext(stepId));
		}

		if (req.method === 'GET' && path === '/api/trajectory') {
			const key = url.searchParams.get('sessionId') ?? url.searchParams.get('sid') ?? '';
			if (!key) return json(res, 400, { error: 'sessionId required' });
			const chat = chats.find(key);
			if (!chat) return json(res, 404, { error: 'session not open' });
			wire(chat);
			return json(res, 200, await chat.trajectory());
		}

		if (req.method === 'GET' && path === '/api/session/history') {
			const key = url.searchParams.get('sessionId') ?? url.searchParams.get('sid') ?? '';
			if (!key) return json(res, 400, { error: 'sessionId required' });
			const turns = Number(url.searchParams.get('turns'));
			const rawBefore = url.searchParams.get('before');
			const before = rawBefore == null || rawBefore === '' ? undefined : Number(rawBefore);
			const options = {
				turns: Number.isFinite(turns) && turns > 0 ? turns : HISTORY_PAGE_TURNS,
				before: Number.isFinite(before) ? before : undefined,
			};
			const chat = chats.find(key);
			if (chat) {
				wire(chat);
				const page = await chat.historyPage(options);
				return json(res, 200, {
					ok: true,
					sessionId: chat.sessionId,
					history: page.history,
					historyMeta: page.meta,
					turnOverview: await chat.turnOverview(),
					presentedByTurn: await readReportedByTurn(chat.sessionId),
				});
			}
			// 首屏历史加载可能和 /api/session/open 并行：Session 还没建好时直接从文件读。
			try {
				const page = await historyPageForSession(key, options);
				return json(res, 200, {
					ok: true,
					sessionId: page.sessionId,
					history: page.history,
					historyMeta: page.historyMeta,
					turnOverview: page.turnOverview,
					presentedByTurn: await readReportedByTurn(page.sessionId),
				});
			} catch (error) {
				return json(res, 404, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (req.method === 'GET' && path === '/api/session/snapshot') {
			const key = url.searchParams.get('sessionId') ?? url.searchParams.get('sid') ?? '';
			if (!key) return json(res, 400, { error: 'sessionId required' });
			const chat = chats.find(key);
			if (chat) {
				wire(chat);
				return json(res, 200, {
					...chat.stats(),
					favorites: await readFavorites(chat.sessionId),
				});
			}
			const snapshot = await sessionSnapshotStats(key);
			if (!snapshot) return json(res, 404, { error: 'session not found' });
			return json(res, 200, snapshot);
		}

		if (req.method === 'GET' && path === '/api/session') {
			const key = url.searchParams.get('sessionId') ?? url.searchParams.get('sid') ?? '';
			if (!key) return json(res, 400, { error: 'sessionId required' });
			const chat = chats.find(key);
			if (!chat) return json(res, 404, { error: 'session not open' });
			wire(chat);
			const turns = Number(url.searchParams.get('historyTurns'));
			const page = await chat.historyPage({
				turns: Number.isFinite(turns) && turns > 0 ? turns : HISTORY_PAGE_TURNS,
			});
			return json(res, 200, {
				...chat.stats(),
				history: page.history,
				historyMeta: page.meta,
				turnOverview: await chat.turnOverview(),
				favorites: await readFavorites(chat.sessionId),
				presentedByTurn: await readReportedByTurn(chat.sessionId),
			});
		}

		if (req.method === 'POST' && path === '/api/session/open') {
			const body = await readBody(req);
			const clientId = body.clientId ?? body.sid ?? '';
			const target = await findSessionInfo(String(body.sessionId ?? ''));
			if (!target) return json(res, 404, { error: 'session not found' });
			// 只切换视图：不 dispose、不中止正在跑的那一轮
			const chat = await chats.open({
				clientId: clientId || `web-${Math.random().toString(16).slice(2, 8)}`,
				agentId: body.agentId ?? `web-${String(clientId || target.id).slice(0, 8)}`,
				domain: body.domain ?? 'general',
				sessionId: target.id,
			});
			wire(chat);
			// 新前端先拿快照，再并行拉历史；这里可以跳过历史，只返回完整实时 stats。
			if (body.history === false) {
				return json(res, 200, {
					...chat.stats(),
					favorites: await readFavorites(chat.sessionId),
					});
			}
			const page = await chat.historyPage({
				turns:
					Number.isFinite(Number(body.historyTurns)) && Number(body.historyTurns) > 0
						? Number(body.historyTurns)
						: HISTORY_PAGE_TURNS,
			});
			return json(res, 200, {
				...chat.stats(),
				history: page.history,
				historyMeta: page.meta,
				turnOverview: await chat.turnOverview(),
				favorites: await readFavorites(chat.sessionId),
				presentedByTurn: await readReportedByTurn(chat.sessionId),
			});
		}

		if (req.method === 'POST' && path === '/api/session/favorite') {
			const body = await readBody(req);
			const id = body.sessionId ?? body.sid ?? '';
			const turn = Number(body.turn);
			if (!id) return json(res, 400, { error: 'sessionId required' });
			if (!Number.isInteger(turn) || turn <= 0) return json(res, 400, { error: 'invalid turn' });
			const chat = chats.find(id);
			const sessionId = chat?.sessionId ?? id;
			const turns = await setFavoriteTurn(sessionId, turn, Boolean(body.favorite));
			return json(res, 200, { ok: true, sessionId, turns });
		}

		if (req.method === 'POST' && path === '/api/session/archive') {
			const body = await readBody(req);
			const id = body.sessionId ?? body.sid ?? '';
			if (!id) return json(res, 400, { error: 'sessionId required' });
			const chat = chats.find(id);
			const sessionId = chat?.sessionId ?? id;
			// 归档保护（先判后写）：这一轮还在跑、队列里还有插话、或者任务还挂着，都不许归档。
			// 判定复用 chat 的 busy / queue() 与 hub 按会话反查的任务状态，只读事实、不改语义。
			const claimed = taskForSession(sessionId);
			const out = await applySessionArchive({
				sessionId,
				archived: body.archived !== false,
				busy: Boolean(chat?.busy),
				queue: chat?.queue(),
				// 只传 fold 的公开状态与等待语义：判定在 `archive-guard.ts`。
				task: claimed ? { id: claimed.id, status: claimed.status, waitingFor: claimed.waitingFor, interrupted: claimed.interrupted } : null,
				save: setSessionArchived,
			});
			return json(res, out.status, out.body);
		}

		if (req.method === 'POST' && path === '/api/session/fork') {
			const body = await readBody(req);
			const id = body.sessionId ?? body.sid ?? '';
			if (!id) return json(res, 400, { error: 'sessionId required' });
			const chat = chats.find(id);
			if (chat?.busy) return json(res, 409, { error: '这一轮还没结束，结束再 fork' });
			const source = chat?.sessionPathNow() ?? id;
			const turn = Number(body.turn);
			return json(res, 200, {
				ok: true,
				...(await forkSession(source, {
					turn: Number.isFinite(turn) && turn > 0 ? turn : undefined,
					workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
					worktreeId: typeof body.worktreeId === 'string' ? body.worktreeId : undefined,
				})),
			});
		}

		if (req.method === 'POST' && path === '/api/session/rename') {
			const body = await readBody(req);
			const id = body.sessionId ?? body.sid ?? '';
			if (!id) return json(res, 400, { error: 'sessionId required' });
			const chat = chats.find(id);
			// 当前打开会话走 SDK（会记 session_info）；没打开的磁盘会话直接写文件
			const out = chat
				? { sessionId: chat.sessionId, name: chat.rename(body.name ?? '') }
				: await renameSession(id, body.name ?? '');
			return json(res, 200, { ok: true, ...out });
		}

		if (req.method === 'POST' && path === '/api/session/settings') {
			const body = await readBody(req);
			const key = String(body.sessionId ?? body.sid ?? '');
			if (!key) return json(res, 400, { error: 'sessionId required' });
			// 空闲会话会被 sweeper 回收（重启后内存也是空的）：切模型/改思考等级前先把 Session
			// 按磁盘会话捞回来，否则 UI 上明明开着的会话会收到 "session not found"。
			const chat = await chats.resume({
				sessionId: key,
				agentId: typeof body.agentId === 'string' ? body.agentId : undefined,
				domain: typeof body.domain === 'string' ? body.domain : undefined,
			});
			if (!chat) return json(res, 404, { error: 'session not found' });
			wire(chat);
			if (body.model) await chat.setModel(body.model);
			if (body.thinking) chat.setThinking(body.thinking);
			return json(res, 200, chat.stats());
		}

		if (req.method === 'POST' && path === '/api/session/compact') {
			const body = await readBody(req);
			const key = String(body.sessionId ?? body.sid ?? '');
			if (!key) return json(res, 400, { error: 'sessionId required' });
			// 同上：压缩也是会话级操作，别因为 Session 被回收就报找不到。
			const chat = await chats.resume({
				sessionId: key,
				domain: typeof body.domain === 'string' ? body.domain : undefined,
			});
			if (!chat) return json(res, 404, { error: 'session not found' });
			wire(chat);
			const out = await chat.compact(body.instructions);
			return json(res, 200, out.stats);
		}

		if (req.method === 'POST' && path === '/api/session/new') {
			// 新建对话不销毁任何东西：正在跑的会话在后台继续，回来看还能还原
			return json(res, 200, { ok: true });
		}

		if (req.method === 'GET') return serveStatic(res, path);
		return json(res, 405, { error: 'method not allowed' });
	} catch (error) {
		return json(res, 500, { error: error instanceof Error ? error.message : String(error) });
	}
}

await initWorkspaces();
await initWorktrees();
await initSharedSections();
// git 环境自检：服务端以 root 跑、仓库常属于别的 uid，`dubious ownership` 会让每个主脑
// 自己撞一遍。启动时统一探测并写 safe.directory（幂等、失败不影响启动）。
void ensureGitSafeDirectories(listWorkspaces().map((workspace) => workspace.root))
	.then((fixed) => {
		if (fixed.length) process.stdout.write(`[git] 已自动加入 safe.directory：${fixed.join('、')}\n`);
	})
	.catch((error) => {
		process.stderr.write(`[git] safe.directory 探测失败：${error instanceof Error ? error.message : String(error)}\n`);
	});

// 中枢只拿到形状，不 import chat/agents：避免 hub ⇄ chat ⇄ agents 的环。
const writeTools = new Set(toolNamesWithTag('write'));
initHub({
	registry: chats,
	wire,
	readCard: (id) => cardById(id),
	listCards: () => listAgents(),
	forkCard: async (input) =>
		forkAgent(input.from, {
			name: input.name,
			domain: input.domain,
			description: input.description,
			prompt: input.prompt,
		}),
	// 临时卡生命周期（fork / 合并）：只改 fork / 合并元数据，不碰正文 —— 见 `hub/fork-merge.ts`。
	patchCardMeta: (id, patch) => patchCardMeta(id, patch),
	// finalize 的三块拼图：配置差异（只有确证零差异才删）、回收站、`MEMORY.md` 送父卡 incoming/。
	configChanges: async (id) => (await mergeDiff(id)).changes.map((change) => change.field),
	trashCard: (id) => trashCard(id),
	deliverIncomingMemory: (id) => deliverIncomingMemory(id),
	countAgents: async () => (await listAgents()).filter((card) => card.kind !== 'environment').length,
	workspaceInfo: (id) => {
		const workspace = id ? getWorkspace(id) : defaultWorkspace();
		return workspace
			? { id: workspace.id, kind: workspace.kind, readonly: Boolean(workspace.readonly), root: workspace.root }
			: undefined;
	},
	isGitWorkspace: (id) => workspaceIsGit(id),
	isWriteTool: (name) => writeTools.has(name),
	// 班次会话的轮次钩子：正常派活由 spawn 自己挂，启动自动续跑（K12）重开的会话从这里挂回来。
	attachTaskSession: (task, chat) => attachTaskLifecycle(task, chat),
	archiveSession: async (sessionId) => setSessionArchived(sessionId, true),
	isApprovalPending: (sessionId) => pendingApprovalSessionIds().includes(sessionId),
	emit: (event, payload) => broadcast('hub', event, payload),
});
// 启动归一（第一步，只记账、绝不唤醒会话）：已经交过卷的被重启打断 → 补回 reported；
// 阈值/上限每次启动现读。
const recovered = await recoverInterruptedTasks();
process.stdout.write(
	`[hub] 启动归一：reported=${recovered.reported.length} stale=${recovered.stale.length} skipped=${recovered.skipped.length}` +
		`${recovered.deferred.length ? ` deferred=${recovered.deferred.length}` : ''}` +
		`${recovered.disabled ? '（PI_HUB_STARTUP_RECOVER=off）' : ''}\n`,
);
// 这些被打断、又没有交卷内容的，稍后由 autoResumeInterrupted 拉起来接着跑（K12）。
if (recovered.skipped.length) {
	process.stdout.write(`[hub] 重启打断且没交卷（待自动续跑）：${recovered.skipped.join('、')}\n`);
}
if (recovered.deferred.length) {
	process.stdout.write(`[hub] 超出单次启动归一上限、这轮没处理：${recovered.deferred.join('、')}\n`);
}
// 计划终态化提示（P1.5）：步骤全完成、却还没 close 的计划，在派活者收件箱里**提一次**
// （plan.nudgeAt 去重）。绝不自动关闭：outcome 是判断，只有主脑 / 人能给。
const closablePlans = await nudgeClosablePlans().catch((error) => {
	process.stderr.write(`[hub] 待关闭计划扫描失败：${error instanceof Error ? error.message : String(error)}\n`);
	return [] as string[];
});
process.stdout.write(`[hub] 已完成未关闭的计划：${closablePlans.length ? closablePlans.join('、') : '无'}\n`);
// 预约唤醒（wake_me）：重启后把磁盘上的记录读回来，到点在原会话里起一轮。
// 它只用到会话层（registry / wire / prompt），所以接在 engine 侧，不进中枢。
await initWakeme({
	registry: chats,
	// Session 结构上满足 WakeChat；wire 的入参更宽（事件监听 + 标签页映射），这里只借它的 id / sessionId。
	wire: (chat) => wire(chat as unknown as Parameters<typeof wire>[0]),
});
// 技能生效的唯一来源是 CARD.skills；旧版的全局 selection.refs 已在 v1 迁移里搬空，
// 迁移函数随清理删除，这里不再有启动动作。
// 决策过期扫描不在 hub/spawn.ts 里（那会与 decisions-flow 成环），从这里注入。
startHubTicker(60_000, [
	{ label: '决策过期扫描', run: () => expireDecisions() },
	// 挂满 30 分钟没答的决策：在派活者收件箱里留一条提醒（不叫醒）。
	{ label: '决策 aging 提醒', run: () => ageDecisions() },
	// 任务 aging：reported 等验收 / blocked 等续跑，卡久了在派活者收件箱留一条。
	{ label: '任务 aging 提醒', run: () => ageTasks() },
	// 工作区自动同步（P1.5）：base 落后远端时由服务自己 ff。必须在**不持有任何会话**的
	// ticker 里做：ff 改 server/** 会触发 node --watch 重启，班次自己干必死。
	// 开关 PI_HUB_AUTO_SYNC=0 / 间隔 PI_HUB_AUTO_SYNC_MS（每轮现读）。
	createAutoSyncJob(),
]);
registerJob(
	// 记忆整合（S3c）：**默认关闭**（job 定义里 defaultEnabled:false）—— 一次整合 = 一整个班次的
	// token，花钱的开关由人打开；手动跑一次走 scheduler 现成的 runJob（页面「立即运行」）。
	createMemoryIntegrationJob({
		cardBusy: async (agentId) => {
			const tasks = await listTasks({ limit: 1000 });
			// 两条合起来才是「这张卡没人在干」：在跑的（occupiesSlot）+ 还排着队的整合任务。
			// 少了后一条：`occupiesSlot` 不认 queued，而整合自己就是 queue:true 派的 ——
			// 落地的 queued 整合任务在 6h 后看起来像「父卡空闲」，同卡就会再起一个（多烧一个班次）。
			return tasks.some((task) => occupiesSlot(task) && task.agent === agentId) || queuedIntegrationOnCard(tasks, agentId);
		},
		spawnIntegration: async (agentId, candidates) => {
			const result = await spawnTask(
				{ direct: true },
				{
					goal: buildIntegrationGoal(agentId, candidates.map((item) => item.name), integrationIncomingDir(agentId)),
					title: `${MEMORY_INTEGRATION_TITLE_PREFIX}：${agentId}`,
					agent: agentId,
					// 卡忙时报错而不是排队？不：门槛已判过空闲，这里的排队只是竞态的兼容。
					queue: true,
				},
				// 系统起的任务没有「派活者会话」：caller 用固定 sessionId，收尾叫醒找不到它也只是静默跳过。
				// 这个 sessionId 同时是 hub_memory reason='integration' 徽章守卫的认据（只有平台侧 spawn 能写）。
				{ sessionId: MEMORY_INTEGRATION_CALLER_SESSION, taskId: null, workspaceId: null, agent: null, domain: null },
			);
			return { taskId: result.taskId };
		},
		log: (message) => process.stdout.write(`[hub] memory-integration ${message}\n`),
	}),
);
registerJob(
	createWorktreeGcJob({
		listSessions,
		readArchivedSessions: readArchivedSessionRecords,
		liveChats: () => chats.all().map((chat) => ({ cwd: chat.cwd, busy: chat.busy, sessionId: chat.sessionId })),
	}),
);
await startScheduler();
// 访问控制先就绪；凭据必须在 initCustomProviders 之前 hydrate env 层。
await initAccessToken();
await initCredentials();
setApprovalOnlineProbe(
	(chatId, sessionId) =>
		(clients.get(chatId)?.size ?? 0) > 0 ||
		(Boolean(sessionId) && (clients.get(sessionId)?.size ?? 0) > 0) ||
		// Hub 页订的是 `?sessionId=hub`：人可能在 Hub 页看着整张任务表，却没打开那个班次。
		// 只认 worker 会话的话，Hub 页上明明是「有人」的状态，凭据请求却直接 403（实跑撞过）。
		(clients.get('hub')?.size ?? 0) > 0,
);
try {
	await initCustomProviders();
} catch (error) {
	process.stderr.write(`[providers] 初始化失败：${error instanceof Error ? error.message : String(error)}\n`);
}
// 启动自动续跑（K12，第二步）：把「干到一半被重启打断」的重开会话 + 一句「续跑」拉起来。
// 放在凭据 / 自定义 provider 就绪**之后**：续跑会立刻起一轮，模型得能解析出来；
// 放在 recoverInterruptedTasks 之后：有交卷正文的已经被补成 reported，这里只碰没交卷的。
// 能续跑成功 → `resumed`，**不写 `session_lost`**；打不开的当场记丢失（`failed`）。
// 没有配额上限，但尊重 PI_HUB_MAX_LIVE：槽满的等 pump 腾槽后补拉（`retryDeferredResumes`）。
const autoResumed = await autoResumeInterrupted();
process.stdout.write(
	`[hub] 自动续跑：resumed=${autoResumed.resumed.length} deferred=${autoResumed.deferred.length} failed=${autoResumed.failed.length}` +
		`${autoResumed.notified.length ? ` 核对提示=${autoResumed.notified.length}` : ''}` +
		`${autoResumed.disabled ? '（PI_HUB_AUTO_RESUME=off）' : ''}\n`,
);
if (autoResumed.interrupted.length) {
	process.stdout.write(`[hub] 重启打断（auto-resume）：${autoResumed.interrupted.join('、')}\n`);
}
// 启动对账（第三步）：**先恢复、后记丢失**——前两步能接回来的不再写 `session_lost`；
// 这里只把剩下确实接不回来的（没会话 / 开关关掉 / 槽满等补拉）落成 interrupted + system 的 resume。
const reconciled = await reconcileTasks(undefined, { except: autoResumed.resumed });
// 收尾没在等谁的任务：开机接着跑（步骤幂等，重启不会重复执行已完成的步骤）。
for (const taskId of reconciled.closing) {
	void runClosing(taskId).catch((error) => {
		process.stderr.write(`[hub] 重启后续做收尾失败 ${taskId}：${error instanceof Error ? error.message : String(error)}\n`);
	});
}
if (reconciled.interrupted.length) {
	process.stdout.write(`[hub] ${reconciled.interrupted.length} 个任务接不回来，记为会话丢失（欠 system 的 resume）\n`);
}
// 启动对账（第四步，卡层）：孤儿目录只报告不删、回收站超期的真删、每张临时卡跑一次对账（上限 20）。
// 它兜的是「合并失败只写 stderr、不存在下一次收尾」那条泄漏（设计稿 §2.1 ③）。
const cards = await startupCardReconcile();
if (cards.orphans.length) {
	process.stdout.write(
		`[hub] 孤儿卡目录（有 memory 没 CARD.md）：${cards.orphans.length} 个 —— 不自动删：${cards.orphans.join('、')}\n`,
	);
}
if (cards.drained.length) {
	process.stdout.write(`[hub] 回收站清理：真删 ${cards.drained.length} 个（超过 ${TRASH_RETENTION_DAYS} 天）\n`);
}
if (cards.drainedIncoming.length) {
	process.stdout.write(
		`[hub] incoming/done 清理：真删 ${cards.drainedIncoming.length} 个（超过 ${TRASH_RETENTION_DAYS} 天）：${cards.drainedIncoming.join('、')}\n`,
	);
}
if (cards.reconciled.length || cards.deferred) {
	process.stdout.write(
		`[hub] 临时卡对账：${cards.reconciled.length} 张${cards.deferred ? `，还有 ${cards.deferred} 张下次启动再说（上限 ${STARTUP_RECONCILE_LIMIT}）` : ''}\n`,
	);
}
// 启动后台刷新工具发现：不阻塞 listen；失败会退回磁盘缓存 / 静态段。
// 这样"能不能看见扩展工具"不再取决于有没有人打开过 Agent 页。
void discoverToolSpecs(true).catch((error) => {
	process.stderr.write(`[agents] 启动工具发现失败：${error instanceof Error ? error.message : String(error)}\n`);
});
const server = createServer((req, res) => {
	handler(req, res).catch((error) => json(res, 500, { error: String(error) }));
});

// 预览代理监听：同 host 不同 port（same-site），iframe 及其子资源照常带 pi_access
// Cookie，所以鉴权直接复用 tokenValid；页面与主应用不同 origin，彼此隔离。
// 端口可在「设置 → 通用 → 网页代理」里改（改完立刻重绑，不用重启进程）；
// PI_PREVIEW_PROXY_PORT=0 仍可在部署层禁用。监听生命周期见 server/preview/proxy-server.ts。
void startProxy({ host: HOST, appPort: PORT }).catch((error) => {
	process.stderr.write(`[preview] 网页代理启动失败：${error instanceof Error ? error.message : String(error)}\n`);
});

server.listen(PORT, HOST, () => {
	process.stdout.write(`turn-pi listening on http://${HOST}:${PORT}\n`);
	process.stdout.write(`[web] serving ${WEB_DIR}\n`);
	if (!existsSync(join(WEB_DIR, 'index.html'))) {
		process.stderr.write('[web] 没有构建产物，先跑 `npm run build:web`（或 make build-web）\n');
	}
});

/**
 * 退出时必须主动断开 SSE：EventSource 是长连接，server.close() 会一直等它，
 * 于是 node --watch 的“热重启”会卡在 Waiting for graceful termination。
 */
function shutdown() {
	stopScheduler();
	stopHubTicker();
	stopWakeme();
	for (const set of clients.values()) {
		for (const res of set) {
			try {
				res.end();
			} catch {
				/* 已断开 */
			}
		}
	}
	clients.clear();
	chats.disposeAll();
	server.close(() => process.exit(0));
	server.closeAllConnections?.();
	stopProxy();
	setTimeout(() => process.exit(0), 1500).unref();
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, shutdown);
