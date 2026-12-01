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
import { reportGate } from './lib/gate.mjs';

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
	const { Session } = await import(join(root, 'server/engine/session.ts'));
	const { AGENT_DIR } = await import(join(root, 'server/paths.ts'));
	const { TOOLS } = await import(join(root, 'server/agent-defaults.ts'));
	const { getRuntime } = await import(join(root, 'server/model-runtime.ts'));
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
	const defaultChat = await Session.create({ id: `assembly-default-${Date.now()}`, agentId: 'web-assembly', domain: 'general' });
	try {
		const active = [...chatTools(defaultChat)].sort();
		ok('默认会话的工具集 = PI_TOOLS + 默认自定义 + 固定出口', JSON.stringify(active) === JSON.stringify(expectedDefault), `${JSON.stringify(active)} vs ${JSON.stringify(expectedDefault)}`);
	} finally {
		defaultChat.dispose('check-assembly');
	}

	const cardChat = await Session.create({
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

	const excludedChat = await Session.create({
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

	// 预览：两层（卡选定 → 按事实生效）。卡里没写 hub_report，没领任务就不装；
	// 切到“派活班次”才多一个，并且多一条任务消息 —— 页面上看到的就是跑起来的样子。
	const { previewAgent } = await import(join(root, 'server/agents.ts'));
	const previewCard = { id: 'assembly-preview', kind: 'domain', domain: 'general', tools: ['read', 'web_search'], skills: [], prompt: '预览检查' };
	const asHuman = await previewAgent(previewCard, {});
	const asWorker = await previewAgent(previewCard, { task: true });
	ok('预览（人开的会话）：不装 hub_report', !asHuman.activeTools.includes('hub_report'), JSON.stringify(asHuman.activeTools));
	ok('预览（人开的会话）：没有任务消息', asHuman.taskPrompt === undefined);
	ok('预览（班次）：多一个 hub_report', asWorker.activeTools.includes('hub_report'), JSON.stringify(asWorker.activeTools));
	ok('预览（班次）：首条消息是任务 + 收尾要求', Boolean(asWorker.taskPrompt?.includes('hub_report')), String(asWorker.taskPrompt));
	// 预览的生效集必须等于真会话的生效集（同一张卡、同一批事实）。
	// 事实里 domain 卡有岗位记忆 → 两边都该有 hub_memory；这正是修复前的分叉点。
	const previewChat = await Session.create({
		id: `assembly-preview-${Date.now()}`,
		agentId: previewCard.id,
		domain: previewCard.domain,
		card: previewCard,
	});
	try {
		const liveTools = [...chatTools(previewChat)].sort();
		ok(
			'预览与真会话的工具集逐项相等',
			JSON.stringify([...asHuman.activeTools].sort()) === JSON.stringify(liveTools),
			`${JSON.stringify(asHuman.activeTools)} vs ${JSON.stringify(liveTools)}`,
		);
	} finally {
		previewChat.dispose('check-assembly');
	}
	ok('预览：没钉技能 = 没有按需技能（全局组合已拆）', asWorker.compositionSkills.length === 0, JSON.stringify(asWorker.compositionSkills));
	ok('预览：技能不注入正文（skills 桶恒 0）', asWorker.tokens.skills === 0 && asWorker.chars.skills === 0, JSON.stringify(asWorker.tokens));
	// 岗位被删 / CARD 读不到：重开不能假成功，必须回落并且留痕（chat.ts 的 stderr 告警）。
	const ghost = await Session.create({
		id: `assembly-ghost-${Date.now()}`,
		agentId: 'ghost-agent',
		domain: 'general',
		card: { id: 'ghost-template', tools: ['read'], prompt: 'ghost' },
	});
	const ghostPath = ghost.sessionPath;
	ghost.dispose('check-assembly');
	const reopened = await Session.create({ id: `assembly-ghost-open-${Date.now()}`, agentId: 'ghost-agent', domain: 'general', sessionPath: ghostPath });
	try {
		ok('缺卡重开：回落到环境工具集且不抛错', reopened.card === undefined, JSON.stringify(reopened.card?.id ?? null));
	} finally {
		reopened.dispose('check-assembly');
	}
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	if (/Model not available|credential|runtime|未知工作区|不可用/i.test(message)) {
		console.log(`跳过真会话装配检查（运行时不满足：${message}）`);
		await rm(sessionDir, { recursive: true, force: true });
		// 整段跳过：status=skipped，退出码与原来一样是 0。
		await reportGate({
			name: 'check-assembly',
			status: 'skipped',
			reason: `跳过真会话装配检查（运行时不满足：${message}）`,
			exitCode: 0,
			details: { checks: checks.length },
		});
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
}
for (const check of checks) void check;

await reportGate({
	name: 'check-assembly',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 个问题` : `真会话装配一致（${checks.length} 项）`,
	exitCode: failures.length ? 1 : 0,
	details: { checks: checks.length, failures },
	human: { stdout: failures.length ? '' : `真会话装配一致（${checks.length} 项）` },
});
