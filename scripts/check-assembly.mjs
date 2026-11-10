/**
 * 回归检查：真会话的装配结果必须与解析器一致。
 *
 *   node scripts/check-assembly.mjs
 *
 * 为什么和 check-tools 分开：那个跑纯函数、零依赖，CI 里永远能跑；这个要真的建一个
 * Chat（不调模型，但需要模型运行时/凭据来注册工具），没有运行时就直接跳过——跳过会
 * 明确打印，不装作通过。
 *
 * 断言：
 *   1. 默认会话 = PI_TOOLS + 默认自定义工具 + 固定出口（与改造前逐项一致）；
 *   2. 卡片给子集时，生效集 = 子集 + 固定出口；
 *   3. 卡片里的未知名字被丢掉，但固定出口还在；
 *   4. excludeTools 真的把工具摘掉。
 *
 * 退出码：断言失败 → 1；没有模型运行时 → 0（打印跳过原因）。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

// 会话目录要在 import chat.ts 之前定好：它在模块顶层读。
const sessionDir = await mkdtemp(join(tmpdir(), 'turn-pi-assembly-'));
process.env.PI_SESSION_DIR = sessionDir;
// 工具发现缓存也放临时目录：检查不写仓库 runtime/。
process.env.PI_TOOLS_CACHE_FILE = join(sessionDir, 'tools-cache.json');
process.env.PI_TOOL_AUDIT_FILE = join(sessionDir, 'tool-audit.jsonl');
// MCP 有自己的检查，而且它在 session_start 异步连接会让 system prompt 的 servers 段不稳定；
// 这里显式关掉，保证"真会话 vs spec"是确定性的逐字节对比。
process.env.PI_MCP = '0';

const failures = [];
const checks = [];
function ok(name, condition, detail) {
	if (condition) checks.push(name);
	else failures.push(detail ? `${name} —— ${detail}` : name);
}

try {
	const { AGENT_DIR, Chat, TOOLS, getRuntime } = await import(join(root, 'server/chat.ts'));
	const {
		DEFAULT_CUSTOM_TOOLS,
		PINNED_CUSTOM_TOOLS,
		resolveAgentSpec,
		specLoaderOptions,
	} = await import(join(root, 'server/agent-spec.ts'));
	const { createSessionLoader } = await import(join(root, 'server/session-config.ts'));
	const { createCustomTools } = await import(join(root, 'server/custom-tools.ts'));
	const { MCP_ENABLED } = await import(join(root, 'server/mcp.ts'));
	const { loadSkillComposition } = await import(join(root, 'server/skills.ts'));
	const { staticToolSpecs } = await import(join(root, 'server/tools.ts'));
	const { createAgentSession, SessionManager } = await import('@earendil-works/pi-coding-agent');

	const expectedDefault = [...new Set([...TOOLS, ...DEFAULT_CUSTOM_TOOLS, ...PINNED_CUSTOM_TOOLS])].sort();
	const defaultChat = await Chat.create({ id: `assembly-default-${Date.now()}`, agentId: 'web-assembly', domain: 'general' });
	try {
		const active = [...chatTools(defaultChat)].sort();
		ok('默认会话的工具集 = PI_TOOLS + 默认自定义 + 固定出口', JSON.stringify(active) === JSON.stringify(expectedDefault), `${JSON.stringify(active)} vs ${JSON.stringify(expectedDefault)}`);
	} finally {
		defaultChat.dispose('check-assembly');
	}

	const cardChat = await Chat.create({
		id: `assembly-card-${Date.now()}`,
		agentId: 'web-assembly',
		domain: 'general',
		card: {
			id: 'assembly-card',
			tools: ['read', 'grep', 'web_search', 'no_such_tool'],
			prompt: '装配检查：这段正文必须出现在真会话的 system prompt 里。',
		},
	});
	try {
		const active = [...chatTools(cardChat)].sort();
		const expected = ['read', 'grep', 'web_search', ...PINNED_CUSTOM_TOOLS].sort();
		ok('卡片子集 + 固定出口', JSON.stringify(active) === JSON.stringify(expected), `${JSON.stringify(active)} vs ${JSON.stringify(expected)}`);

		// 真会话 vs spec 装配：prompt / 技能 / codemode 都必须逐字节相同。
		// MCP 已在进程启动前关掉（见文件顶部），否则 servers 段会随异步连接变化。
		if (!MCP_ENABLED) {
			const stats = cardChat.stats();
			const runtime = await getRuntime();
			const [provider, ...restModel] = String(stats.model).split('/');
			const model = runtime.getModel(provider, restModel.join('/'));
			if (!model) throw new Error(`模型不可用：${stats.model}`);
			const composition = await loadSkillComposition();
			const spec = resolveAgentSpec({
				id: 'assembly-card',
				tools: ['read', 'grep', 'web_search', 'no_such_tool'],
				prompt: '装配检查：这段正文必须出现在真会话的 system prompt 里。',
			});
			const loader = createSessionLoader(
				specLoaderOptions(
					spec,
					{
						cwd: stats.cwd ?? process.cwd(),
						agentDir: AGENT_DIR,
						knownTools: [],
						skillEntries: composition.entries,
						skillPaths: composition.paths,
					},
					{ codemode: stats.codemode ?? 'auto', mcp: { enabled: MCP_ENABLED } },
				),
			);
			await loader.reload();
			const created = await createAgentSession({
				cwd: stats.cwd ?? process.cwd(),
				agentDir: AGENT_DIR,
				modelRuntime: runtime,
				model,
				tools: [...new Set([...spec.tools, ...TOOLS, ...staticToolSpecs().map((tool) => tool.name), ...PINNED_CUSTOM_TOOLS])],
				customTools: createCustomTools({ chatId: 'assembly', sessionId: 'assembly', cwd: stats.cwd ?? process.cwd(), emit() {}, turn: () => 1 }),
				resourceLoader: loader,
				sessionManager: SessionManager.inMemory(),
			});
			try {
				created.session.setActiveToolsByName([...new Set([...spec.tools, ...PINNED_CUSTOM_TOOLS])]);
				const specSystem = String(created.session.systemPrompt ?? '');
				const liveSystem = cardChat.systemPromptText();
				ok(
					'真会话 system prompt 非空且包含卡片正文',
					liveSystem.length > 0 && liveSystem.includes('装配检查'),
					`长度 ${liveSystem.length}`,
				);
				ok(
					'真会话 system prompt == spec 装配（prompt + 技能 + codemode）',
					specSystem === liveSystem,
					`长度 ${specSystem.length} vs ${liveSystem.length}`,
				);
			} finally {
				created.session.dispose?.();
			}
		}
	} finally {
		cardChat.dispose('check-assembly');
	}

	const excludedChat = await Chat.create({
		id: `assembly-excluded-${Date.now()}`,
		agentId: 'web-assembly',
		domain: 'general',
		card: { id: 'assembly-excluded', tools: ['read', 'web_search'], excludeTools: ['web_search'] },
	});
	try {
		const active = [...chatTools(excludedChat)].sort();
		ok('excludeTools 真的摘掉工具', !active.includes('web_search') && active.includes('read'), JSON.stringify(active));
	} finally {
		excludedChat.dispose('check-assembly');
	}
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	if (/Model not available|credential|runtime|未知工作区|不可用/i.test(message)) {
		console.log(`跳过真会话装配检查（运行时不满足：${message}）`);
		await rm(sessionDir, { recursive: true, force: true });
		process.exit(0);
	}
	failures.push(`真会话装配执行失败 —— ${message}`);
}

await rm(sessionDir, { recursive: true, force: true });

function chatTools(chat) {
	return chat.stats().tools ?? [];
}

if (failures.length) {
	console.error(`\n${failures.length} 个问题：`);
	for (const failure of failures) console.error(`  - ${failure}`);
	process.exit(1);
}
for (const check of checks) void check;
console.log(`真会话装配一致（${checks.length} 项）`);
