/**
 * 回归检查：工具注册表（静态段）必须自洽，并且与散落在各处的旧名单一致。
 *
 *   node scripts/check-tools.mjs
 *
 * 为什么需要它：这次改动的目标是把"工具存在"从五处（PI_TOOLS / Chat.init 闭包 /
 * PINNED_TOOLS / CUSTOM_TOOLS / WRITE_TOOLS）收成一份注册表。收的过程中最容易发生的是
 * "新表建好了，旧常量没跟上"——会话照跑，但 Agent 页少一个工具、只读工作区多一个写工具。
 *
 * 只读静态段，不建会话、不读盘、不需要模型与凭据。
 * 退出码：任何不一致 → 1。
 */
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

// 隔离运行态：environmentCard() 会读 <runtime>/agents/environment/CARD.md。
// 宿主机上如果已经存过一张环境卡，检查就会读到它而不是代码默认值 —— 这不是回归，是脏环境。
process.env.PI_RUNTIME_DIR = await (async () => {
	const { mkdtemp } = await import('node:fs/promises');
	const { tmpdir } = await import('node:os');
	return mkdtemp(join(tmpdir(), 'turn-pi-tools-'));
})();
const {
	CUSTOM_TOOL_META,
	CUSTOM_TOOL_META_RAW,
	createCustomTools,
} = await import(join(root, 'server/custom-tools.ts'));
const { withToolName } = await import(join(root, 'server/tool-types.ts'));
const { HUB_TOOL_META, HUB_TOOL_NAMES, createHubTools } = await import(join(root, 'server/hub-tools.ts'));
const {
	DEFAULT_ENV_TOOL_NAMES,
	PINNED_TOOL_NAMES,
	STATIC_TOOL_META,
	staticToolSpecs,
	toolNamesWithTag,
} = await import(join(root, 'server/tools.ts'));
const { TOOLS } = await import(join(root, 'server/agent-defaults.ts'));
const { PINNED_TOOLS } = await import(join(root, 'server/agents.ts'));
const { CUSTOM_TOOLS, DEFAULT_CUSTOM_TOOLS, PINNED_CUSTOM_TOOLS } = await import(
	join(root, 'server/agent/spec.ts')
);
const { WRITE_TOOLS } = await import(join(root, 'server/workspaces.ts'));

const failures = [];
const checks = [];
function ok(name, condition, detail) {
	if (condition) checks.push(name);
	else failures.push(detail ? `${name} —— ${detail}` : name);
}
const names = STATIC_TOOL_META.map((tool) => tool.name);
const set = new Set(names);

// ── 1. 静态段自洽 ────────────────────────────────────────────────────────
ok('工具名唯一', set.size === names.length, names.join(','));
ok('顺序稳定（内置 → 内置扩展 → SDK 自定义）', JSON.stringify(names) === JSON.stringify([
	'read', 'grep', 'find', 'ls', 'bash', 'edit', 'write', 'codemode',
	'cred_list', 'cred_use', 'report_files', 'web_search', 'web_fetch', 'read_fetched',
	'browser_snapshot', 'browser_click', 'browser_fill', 'browser_fill_secret', 'browser_scroll', 'wake_me', 'todo',
	'teacher_list', 'teacher_consult',
	'hub_spawn', 'hub_status', 'hub_send', 'hub_cancel', 'hub_pause', 'hub_report', 'hub_accept',
	'hub_plan', 'hub_ask', 'hub_answer', 'hub_forward',
]), names.join(','));

// P2a：工具面收敛为 11 个（删 say / roster / budget / memory；roster 并入 hub_status）。
const HUB_TOOL_NAMES_EXPECTED = [
	'hub_spawn', 'hub_status', 'hub_send', 'hub_cancel', 'hub_pause', 'hub_report',
	'hub_accept', 'hub_plan', 'hub_ask', 'hub_answer', 'hub_forward',
];
ok('HUB_TOOL_META 顺序与集合 = 11 个', JSON.stringify(HUB_TOOL_NAMES) === JSON.stringify(HUB_TOOL_NAMES_EXPECTED), HUB_TOOL_NAMES.join(','));
const hubRuntimeNames = createHubTools({ sessionId: 'check-tools-hub', cardKind: 'orchestrator' }).map((tool) => tool.name);
ok('createHubTools 返回顺序与 HUB_TOOL_META 一致', JSON.stringify(hubRuntimeNames) === JSON.stringify(HUB_TOOL_NAMES_EXPECTED), hubRuntimeNames.join(','));
ok('已删除的四个工具入口不在注册表里', ['hub_say', 'hub_roster', 'hub_budget', 'hub_memory'].every((name) => !names.includes(name)), names.join(','));
const hubStatusMeta = HUB_TOOL_META.find((tool) => tool.name === 'hub_status');
ok(
	'hub_status 合并 roster：参数含 task / roster / query 且都可选',
	Boolean(hubStatusMeta?.parameters?.properties?.task) &&
		hubStatusMeta?.parameters?.properties?.roster?.type === 'boolean' &&
		hubStatusMeta?.parameters?.properties?.query?.type === 'string' &&
		(hubStatusMeta.parameters.required ?? []).length === 0,
	JSON.stringify(hubStatusMeta?.parameters),
);

const VALID_KINDS = new Set(['builtin', 'sdk', 'extension', 'mcp']);
const VALID_TAGS = new Set(['write', 'network', 'credential', 'meta']);
for (const tool of STATIC_TOOL_META) {
	ok(`${tool.name}: kind 合法`, VALID_KINDS.has(tool.kind), tool.kind);
	ok(`${tool.name}: tags 是数组且合法`, Array.isArray(tool.tags) && tool.tags.every((tag) => VALID_TAGS.has(tag)), JSON.stringify(tool.tags));
	ok(`${tool.name}: 有 kind 与 defaultOn`, typeof tool.defaultOn === 'boolean', String(tool.defaultOn));
}

for (const meta of CUSTOM_TOOL_META) {
	ok(`${meta.name}: label / description / parameters 齐全`, Boolean(meta.label && meta.description && meta.parameters));
	ok(`${meta.name}: kind 是 sdk`, meta.kind === 'sdk', meta.kind);
}

// ── 2. 与旧名单一致（防"新表建好、旧常量没跟"） ─────────────────────────────
ok('PI_TOOLS 里的每个名字都在注册表里', TOOLS.every((name) => set.has(name)), TOOLS.filter((name) => !set.has(name)).join(','));
ok('固定出口 = cred_list / cred_use', JSON.stringify(PINNED_TOOL_NAMES) === JSON.stringify(['cred_list', 'cred_use']), PINNED_TOOL_NAMES.join(','));
ok('agents.ts 的 PINNED_TOOLS 与注册表一致', JSON.stringify([...PINNED_TOOLS]) === JSON.stringify(PINNED_TOOL_NAMES), PINNED_TOOLS.join(','));
ok('agent-spec.ts 的 PINNED_CUSTOM_TOOLS 与注册表一致', JSON.stringify([...PINNED_CUSTOM_TOOLS]) === JSON.stringify(PINNED_TOOL_NAMES), PINNED_CUSTOM_TOOLS.join(','));
ok('只读工作区摘除名单 = 注册表 write 标签', JSON.stringify(toolNamesWithTag('write')) === JSON.stringify([...WRITE_TOOLS]), `${toolNamesWithTag('write').join(',')} vs ${WRITE_TOOLS.join(',')}`);
ok('write 标签只出现在 bash / edit / write', JSON.stringify(toolNamesWithTag('write')) === JSON.stringify(['bash', 'edit', 'write']), toolNamesWithTag('write').join(','));

ok('agent-spec 的 CUSTOM_TOOLS 名字都在注册表里', Object.keys(CUSTOM_TOOLS).every((name) => set.has(name)), Object.keys(CUSTOM_TOOLS).filter((name) => !set.has(name)).join(','));
const defaultCustomMeta = CUSTOM_TOOL_META.filter((tool) => !tool.pinned && tool.defaultOn !== false);
ok(
	'可选自定义工具的默认值 = 注册表里非固定、默认开启的 sdk 工具',
	JSON.stringify(DEFAULT_CUSTOM_TOOLS) === JSON.stringify(defaultCustomMeta.map((tool) => tool.name)),
	`${DEFAULT_CUSTOM_TOOLS.join(',')} vs ${defaultCustomMeta.map((tool) => tool.name).join(',')}`,
);
ok('中枢工具默认全关（不随环境卡下发）', HUB_TOOL_META.every((tool) => tool.defaultOn === false && !tool.pinned), HUB_TOOL_META.map((tool) => tool.name).join(','));
ok('hub_report 标记 requiresTask（按事实注入，不写 CARD）', HUB_TOOL_META.find((tool) => tool.name === 'hub_report')?.requiresTask === true);
ok('其余中枢工具不带 requiresTask', HUB_TOOL_META.filter((tool) => tool.name !== 'hub_report').every((tool) => !tool.requiresTask));
ok('已删除工具不再声明 requiresMemory / requiresTask', HUB_TOOL_META.every((tool) => tool.requiresMemory !== true && !['hub_say', 'hub_roster', 'hub_memory'].includes(tool.name)));
ok('中枢工具都在注册表且带 meta 标签', HUB_TOOL_META.every((tool) => names.includes(tool.name) && tool.kind === 'sdk' && tool.tags.includes('meta')));
ok(
	'wake_me 标记 notForTask 且默认关（班次会话不装，CARD 里显式开）',
	STATIC_TOOL_META.find((tool) => tool.name === 'wake_me')?.notForTask === true &&
		STATIC_TOOL_META.find((tool) => tool.name === 'wake_me')?.defaultOn === false,
);

const envBase = [...TOOLS, ...DEFAULT_CUSTOM_TOOLS, ...PINNED_TOOL_NAMES];
ok('默认环境工具集覆盖 PI_TOOLS + 默认自定义 + 固定出口', envBase.every((name) => DEFAULT_ENV_TOOL_NAMES.includes(name)), envBase.filter((name) => !DEFAULT_ENV_TOOL_NAMES.includes(name)).join(','));
ok('默认环境工具集没有多余项', DEFAULT_ENV_TOOL_NAMES.every((name) => envBase.includes(name)), DEFAULT_ENV_TOOL_NAMES.filter((name) => !envBase.includes(name)).join(','));

// ── 3. 运行时工厂与元数据同源 ────────────────────────────────────────────
const stubHost = {
	chatId: 'check-tools',
	sessionId: 'check-tools',
	cwd: root,
	emit() {},
	turn: () => 1,
};
const built = createCustomTools(stubHost);
ok('createCustomTools 顺序与 CUSTOM_TOOL_META 一致', JSON.stringify(built.map((tool) => tool.name)) === JSON.stringify(CUSTOM_TOOL_META.map((tool) => tool.name)), built.map((tool) => tool.name).join(','));
for (const [index, tool] of built.entries()) {
	const meta = CUSTOM_TOOL_META[index];
	ok(`${tool.name}: 运行时带 execute`, typeof tool.execute === 'function');
	ok(`${tool.name}: description / parameters 与元数据同源`, tool.description === meta.description && tool.parameters === meta.parameters);
	ok(`${tool.name}: promptGuidelines 与元数据同源`, JSON.stringify(tool.promptGuidelines ?? []) === JSON.stringify(meta.promptGuidelines ?? []));
}

// ── 3b. guidelines 必须点名自己的工具 ─────────────────────────────────────
// `<rules>` 是平铺的（没有分组标题、没有工具名前缀），模型只能靠句子本身判断归属。
// 两条要求同时成立：写的时候每句都点名（RAW）；归一化是兜底而不是主力（CUSTOM === RAW）。
const named = (tool) =>
	(tool.promptGuidelines ?? []).every((rule) => rule.toLowerCase().includes(tool.name.toLowerCase()));
const unnamed = [...CUSTOM_TOOL_META_RAW, ...HUB_TOOL_META].filter((tool) => !named(tool));
ok(
	'每条 guideline 都点了自己的工具名（源文本，不靠兜底）',
	unnamed.length === 0,
	unnamed.map((tool) => tool.name).join(', '),
);
ok(
	'归一化当前是 no-op（说明没有靠兜底前缀凑数）',
	JSON.stringify(CUSTOM_TOOL_META) === JSON.stringify(CUSTOM_TOOL_META_RAW),
);
const guard = withToolName({ name: 'demo_tool', promptGuidelines: ['already demo_tool here', 'no name', '  '] });
ok(
	'兜底：未点名的 guideline 会被加上 `<name>: ` 前缀，空串被丢掉',
	JSON.stringify(guard.promptGuidelines) === JSON.stringify(['already demo_tool here', 'demo_tool: no name']),
	JSON.stringify(guard.promptGuidelines),
);
ok(
	'兜底幂等：再过一遍不变',
	JSON.stringify(withToolName(guard)) === JSON.stringify(guard),
);
ok(
	'注册给 SDK 的工具与注册表同一份 guideline 文本',
	createCustomTools({ chatId: 'check', sessionId: 'check', cwd: process.cwd(), emit() {}, turn: () => 1 })
		.filter((tool) => CUSTOM_TOOL_META.some((meta) => meta.name === tool.name))
		.every((tool) => {
			const meta = CUSTOM_TOOL_META.find((item) => item.name === tool.name);
			return JSON.stringify(tool.promptGuidelines) === JSON.stringify(meta.promptGuidelines);
		}),
);

// ── 4. 目录形状 ──────────────────────────────────────────────────────────
const specs = staticToolSpecs();
ok('catalog 条目都带 status=available', specs.every((tool) => tool.status === 'available'));
ok('catalog 与静态段一一对应', specs.length === STATIC_TOOL_META.length && specs.every((tool, index) => tool.name === names[index]));

// ── 5. 解析器：选择 → 事实 ─────────────────────────────────────────────────
const { applyToolFacts, mcpNamespace, mergeDiscoveredTools, resolveToolSelection } = await import(join(root, 'server/tools.ts'));
const { resolveCapabilities } = await import(join(root, 'server/capabilities.ts'));
const fake = (overrides) => ({ name: 'x', kind: 'extension', tags: [], status: 'available', ...overrides });

const unknown = resolveToolSelection({ tools: ['read', 'no_such_tool', 'bash'], registry: specs });
const mcpSel = resolveToolSelection({
	tools: ['read'],
	mcp: ['gh'],
	registry: [...specs, fake({ name: 'mcp__gh__*', kind: 'mcp', exposure: 'codemode' }), fake({ name: 'mcp__other__*', kind: 'mcp', exposure: 'codemode' })],
});
ok('选中的 MCP 命名空间进 tools，未选中的进 excludeTools', mcpSel.tools.includes('mcp__gh__*') && !mcpSel.tools.includes('mcp__other__*') && mcpSel.excludeTools.includes('mcp__other__*'), JSON.stringify(mcpSel));
ok('codemode-exposure 的 MCP 推导 requiresCodemode', mcpSel.requiresCodemode === true);

// 服务器名里的 - / . 会被 SDK 清洗成 _（extensions/mcp/tools.ts）：勾选、排除、注册表必须同一套。
ok('MCP 命名空间与 SDK 清洗一致', mcpNamespace('host-exec') === 'mcp__host_exec' && mcpNamespace('a.b') === 'mcp__a_b', mcpNamespace('host-exec'));
const dashedRegistry = [...specs, fake({ name: `${mcpNamespace('host-exec')}__*`, kind: 'mcp', exposure: 'codemode' })];
const dashedSelected = resolveCapabilities(
	{ tools: ['read'], mcp: ['host-exec'], registry: dashedRegistry },
	{ readonly: false, codemode: 'auto', mcpEnabled: true },
	dashedRegistry,
);
ok('带 - 的 MCP 服务器能被勾选', dashedSelected.tools.includes('mcp__host_exec__*') && !dashedSelected.excludeTools.includes('mcp__host_exec__*'), JSON.stringify(dashedSelected));
const dashedUnselected = resolveCapabilities(
	{ tools: ['read'], mcp: [], registry: dashedRegistry },
	{ readonly: false, codemode: 'auto', mcpEnabled: true },
	dashedRegistry,
);
ok('没勾的 MCP 服务器进 excludeTools（SDK 才会从 codemode/tool_search 摘掉）', dashedUnselected.excludeTools.includes('mcp__host_exec__*'), JSON.stringify(dashedUnselected.excludeTools));
const mcpOff = applyToolFacts(mcpSel, { codemode: 'auto', mcpEnabled: false }, [...specs, fake({ name: 'mcp__gh__*', kind: 'mcp', exposure: 'codemode' })]);
ok('平台关 MCP 时选中的命名空间也不装', !mcpOff.tools.includes('mcp__gh__*') && mcpOff.omitted.some((item) => item.reason === 'mcp-off'), JSON.stringify(mcpOff));
ok('未知名字进 omitted，不阻断其余工具', unknown.omitted.some((item) => item.name === 'no_such_tool' && item.reason === 'unknown') && !unknown.tools.includes('no_such_tool'), JSON.stringify(unknown));
ok('固定出口即使没写也会加回', PINNED_TOOL_NAMES.every((name) => unknown.tools.includes(name)), unknown.tools.join(','));

const withTask = applyToolFacts(resolveToolSelection({ tools: ['read'], registry: specs }), { codemode: 'auto', taskId: 't-1' }, specs);
ok('有 taskId 时注入 hub_report', withTask.tools.includes('hub_report'), withTask.tools.join(','));
ok('有 taskId 时注入 hub_accept（验收权限由 can() 判自己派生的子任务）', withTask.tools.includes('hub_accept'), withTask.tools.join(','));
const withTaskCaps = resolveCapabilities(resolveToolSelection({ tools: ['read'], registry: specs }), { readonly: false, codemode: 'auto', mcpEnabled: true, taskId: 't-1' }, specs);
ok('能力解析同一口径：有 taskId 也授予 hub_accept', withTaskCaps.tools.includes('hub_accept'), withTaskCaps.tools.join(','));
const noTaskCaps = resolveCapabilities(resolveToolSelection({ tools: ['read', 'hub_accept'], registry: specs }), { readonly: false, codemode: 'auto', mcpEnabled: true }, specs);
ok('没有 taskId 且非主脑时不装 hub_accept（记 no-task）', !noTaskCaps.tools.includes('hub_accept') && noTaskCaps.omitted.some((item) => item.name === 'hub_accept' && item.reason === 'no-task'), JSON.stringify(noTaskCaps));
const withoutTask = applyToolFacts(resolveToolSelection({ tools: ['read', 'hub_report'], registry: specs }), { codemode: 'auto' }, specs);
ok('没有 taskId 时不装 hub_report，并记 no-task', !withoutTask.tools.includes('hub_report') && withoutTask.omitted.some((item) => item.name === 'hub_report' && item.reason === 'no-task'), JSON.stringify(withoutTask));

const orchFacts = applyToolFacts(resolveToolSelection({ tools: ['read'], registry: specs }), { codemode: 'auto', cardKind: 'orchestrator' }, specs);
ok('主脑不会再被注入已删的 hub_say / hub_budget / hub_memory', ['hub_say', 'hub_budget', 'hub_memory', 'hub_roster'].every((name) => !orchFacts.tools.includes(name)), orchFacts.tools.join(','));
const removedSelection = resolveToolSelection({ tools: ['read', 'hub_say', 'hub_memory', 'hub_roster', 'hub_budget'], registry: specs });
ok('已删工具即使写进卡也按 unknown 摘掉', ['hub_say', 'hub_memory', 'hub_roster', 'hub_budget'].every((name) => removedSelection.omitted.some((item) => item.name === name && item.reason === 'unknown')), JSON.stringify(removedSelection));
const withMemoryFact = applyToolFacts(resolveToolSelection({ tools: ['read'], registry: specs }), { codemode: 'auto', memoryAgentId: 'agent-x' }, specs);
ok('旧 memoryAgentId 事实不再注入 hub_memory', !withMemoryFact.tools.includes('hub_memory'), withMemoryFact.tools.join(','));

const excluded = resolveToolSelection({ tools: ['read', 'web_search'], excludeTools: ['web_search'], registry: specs });
ok('显式排除的名字会从 tools 去掉并记原因', excluded.omitted.some((item) => item.name === 'web_search' && item.reason === 'excluded') && !excluded.tools.includes('web_search'), JSON.stringify(excluded));
ok('固定出口不受显式排除影响', resolveToolSelection({ tools: ['read'], excludeTools: ['cred_list'], registry: specs }).tools.includes('cred_list'));

const defaults = resolveToolSelection({ tools: [], registry: specs });
ok('空声明 = 注册表默认集', DEFAULT_ENV_TOOL_NAMES.every((name) => defaults.tools.includes(name)), defaults.tools.join(','));

const deferred = resolveToolSelection({ tools: ['read', 'slow_tool'], registry: [...specs, fake({ name: 'slow_tool', exposure: 'deferred' })] });
ok('deferred 不启用并记原因', deferred.omitted.some((item) => item.name === 'slow_tool' && item.reason === 'deferred') && !deferred.tools.includes('slow_tool'), JSON.stringify(deferred));

const offline = resolveToolSelection({ tools: ['mcp__gh__search'], registry: [fake({ name: 'mcp__gh__search', kind: 'mcp', exposure: 'codemode', status: 'not-connected' })] });
ok('未连接的工具不启用并记原因', offline.omitted.some((item) => item.name === 'mcp__gh__search' && item.reason === 'not-connected') && !offline.tools.includes('mcp__gh__search'), JSON.stringify(offline));

const needsScripts = resolveToolSelection({ tools: ['mcp__gh__search'], registry: [fake({ name: 'mcp__gh__search', kind: 'mcp', exposure: 'codemode' })] });
ok('codemode-exposure 工具会推导 requiresCodemode', needsScripts.requiresCodemode === true && needsScripts.tools.includes('mcp__gh__search'), JSON.stringify(needsScripts));

const readonly = applyToolFacts(defaults, { readonly: true, codemode: 'auto' }, specs);
ok('只读工作区摘掉 write 标签的工具', ['bash', 'edit', 'write'].every((name) => !readonly.tools.includes(name)) && readonly.tools.includes('read'), readonly.tools.join(','));
ok('只读摘除记原因', ['bash', 'edit', 'write'].every((name) => readonly.omitted.some((item) => item.name === name && item.reason === 'readonly')), JSON.stringify(readonly.omitted));

const codemodeOff = applyToolFacts(defaults, { codemode: 'off' }, specs);
ok('codemode off 移除 codemode 并记原因', !codemodeOff.tools.includes('codemode') && codemodeOff.omitted.some((item) => item.name === 'codemode' && item.reason === 'codemode-off'), JSON.stringify(codemodeOff));
const codemodeOn = applyToolFacts(resolveToolSelection({ tools: ['read'], registry: specs }), { codemode: 'on' }, specs);
ok('codemode on 确保工具存在', codemodeOn.tools.includes('codemode'), codemodeOn.tools.join(','));

const merged = mergeDiscoveredTools([
	{ name: 'ext_tool', kind: 'extension', exposure: 'codemode', source: '/tmp/ext.ts' },
	{ name: 'read', description: 'SDK 提供的 read 描述' },
], specs);
const mergedExt = merged.find((tool) => tool.name === 'ext_tool');
ok('发现段新增工具标记为 extension 且带 exposure', mergedExt?.kind === 'extension' && mergedExt?.exposure === 'codemode', JSON.stringify(mergedExt));
ok('静态段优先：不覆盖自定义工具的 meta，只补空缺', merged.find((tool) => tool.name === 'read')?.description === 'SDK 提供的 read 描述' && merged.find((tool) => tool.name === 'web_search')?.kind === 'sdk');
ok('合并后静态名字一个不少', names.every((name) => merged.some((tool) => tool.name === name)));

const unknownCaps = applyToolFacts(resolveToolSelection({ tools: ['ext_tool'], registry: merged }), { readonly: true, codemode: 'auto' }, merged);
ok('标签未知的发现段工具在只读工作区不装（只读承诺不能靠猜）', !unknownCaps.tools.includes('ext_tool') && unknownCaps.omitted.some((item) => item.name === 'ext_tool' && item.reason === 'readonly'), JSON.stringify(unknownCaps));

// ── 6. 环境卡（合成 / 保留 id / 不可 fork 合并） ───────────────────────────
const { ENV_AGENT_ID, environmentCard, forkAgent, listAgents } = await import(join(root, 'server/agents.ts'));
const env = await environmentCard();
ok('环境卡 id/kind 固定', env.id === ENV_AGENT_ID && env.kind === 'environment', `${env.id}/${env.kind}`);
ok('环境卡没有父模板、默认启用（启停只看 status）', env.parent === null && env.status === 'active');
ok('环境卡 model / thinking 为空 = 继承环境', env.model === '' && env.thinking === '', `${env.model}/${env.thinking}`);
const envTools = new Set(env.tools);
ok('环境卡工具 = PI_TOOLS + 默认自定义 + 固定出口', [...TOOLS, ...DEFAULT_CUSTOM_TOOLS, ...PINNED_TOOL_NAMES].every((name) => envTools.has(name)), env.tools.join(','));
const listed = await listAgents();
ok('Agent 列表里环境卡排最前', listed[0]?.id === ENV_AGENT_ID, listed.map((card) => card.id).join(','));
let forkRejected = false;
try { await forkAgent(ENV_AGENT_ID); } catch { forkRejected = true; }
ok('环境卡不可 fork', forkRejected);
const agentCards = await import(join(root, 'server/agent/cards.ts'));
ok('临时卡生命周期入口已删（patchCardMeta / mergeDiff / mergeApply / trashCard / deliverIncomingMemory）',
	['patchCardMeta', 'mergeDiff', 'mergeApply', 'trashCard', 'deliverIncomingMemory', 'memoryDocState'].every((name) => agentCards[name] === undefined),
	['patchCardMeta', 'mergeDiff', 'mergeApply', 'trashCard', 'deliverIncomingMemory', 'memoryDocState'].filter((name) => agentCards[name] !== undefined).join(','));

if (failures.length) {
	console.error(`\n${failures.length} 个问题：`);
	for (const failure of failures) console.error(`  - ${failure}`);
}
for (const check of checks) void check;

await reportGate({
	name: 'check-tools',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 个问题` : `工具注册表自洽（${STATIC_TOOL_META.length} 个工具，${CUSTOM_TOOL_META.length} 个自定义，${PINNED_TOOL_NAMES.length} 个固定出口）`,
	exitCode: failures.length ? 1 : 0,
	details: { failures },
	human: { stdout: failures.length ? '' : `工具注册表自洽（${STATIC_TOOL_META.length} 个工具，${CUSTOM_TOOL_META.length} 个自定义，${PINNED_TOOL_NAMES.length} 个固定出口）` },
});
