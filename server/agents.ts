/**
 * Agent 预览：建一个 **dry-run 会话**读真实装载结果（不调模型）。
 *
 * CARD 的读写 / fork / 合并已移到 `agent-cards.ts`，工具注册表在 `tool-discovery.ts`；
 * 这里只保留预览，并继续 re-export 旧入口，避免调用方一次性全改。
 *
 * 为什么预览要建会话：CARD 是选择，跑起来是什么样取决于 loader、codemode、段表和 SDK。
 * 「把提示词再拼一遍」的分叉正是这个页面要消除的东西（S2 会把它也并进 assembly）。
 */
import { createHash } from 'node:crypto';
import { createAgentSession, SessionManager } from '@earendil-works/pi-coding-agent';
import { AGENT_DIR } from './paths.ts';
import { MODEL_ID, PINNED_TOOLS, PROVIDER, TOOLS } from './agent-defaults.ts';
import type { AgentCard, AgentCardSpec, AgentToolInfo, AgentPreview, PreviewFacts } from './agent-types.ts';
import { ENV_AGENT_ID } from './agent-types.ts';
import {
	SECTIONS,
	createSpecSectionsApplier,
	resolveAgentSpec,
	specLoaderOptions,
	specSections,
} from './agent-spec.ts';
import { createSessionLoader } from './session-config.ts';
import { availableSkills } from './skill-blocks.ts';
import { createCustomTools } from './custom-tools.ts';
import { loadSkillComposition } from './skills.ts';
import { MCP_ENABLED } from './mcp.ts';
import { getRuntime } from './model-runtime.ts';
import { cachedToolSpecs } from './tool-discovery.ts';
import { applyToolFacts, resolveToolSelection } from './tools.ts';
import { taskPrompt } from './hub.ts';
import { asString, asStringList, asTextMap } from './agent-cards.ts';

export { availableSkills };
export * from './agent-cards.ts';
export * from './tool-discovery.ts';
export type { AgentCard, AgentCardSpec, AgentKind, AgentPreview, AgentToolInfo, PreviewFacts } from './agent-types.ts';
export { ENV_AGENT_ID } from './agent-types.ts';
export { AGENTS_DIR } from './paths.ts';
export { PINNED_TOOLS } from './agent-defaults.ts';

const previewCache = new Map<string, AgentPreview>();

function estimate(chars: number): number {
	return Math.ceil(chars / 4);
}

/**
 * 预览：建一个 **dry-run 会话**（in-memory session，不调模型）读真实装载结果。
 *
 * 不用"把提示词再拼一遍"的办法：两份拼装一定会分叉，而分叉的正是这个页面要消除的东西。
 */
export async function previewAgent(input: Partial<AgentCard> & { id: string }, facts: PreviewFacts = {}): Promise<AgentPreview> {
	const id = asString(input.id) || 'preview';
	const prompt = String(input.prompt ?? '').trim();
	const tools = [...new Set(asStringList(input.tools))];
	const skills = [...new Set(asStringList(input.skills))];
	const codemode = asString((input as any).codemode) === 'on' ? 'on' : 'auto';
	const asTask = facts.task === true;
	const modelKey = asString(input.model) || `${PROVIDER}/${MODEL_ID}`;
	const runtime = await getRuntime();
	const [provider, ...rest] = modelKey.split('/');
	const model = runtime.getModel(provider, rest.join('/'));
	if (!model) throw Object.assign(new Error(`未知模型：${modelKey}`), { status: 400 });

	// 技能只有一条投递通道：原生（按需）。不注入正文，所以 skills 桶恒 0。
	// 预览与真会话用同一份自定义工具定义（stub host：只读 schema，不执行）。
	const customTools = createCustomTools({
		chatId: 'preview',
		sessionId: 'preview',
		cwd: process.cwd(),
		emit() {},
		turn: () => 1,
	});
	const registryNames = cachedToolSpecs().map((tool) => tool.name);
	const warnings: string[] = [];
	if ((Array.isArray(input.mcp) ? input.mcp : []).length) {
		warnings.push('MCP 工具在连接后按命名空间注入，dry-run 预览未计入它们的 schema 与 token');
	}
	// 段名写错不静默：预览是唯一能看到"选了这个段"的地方。
	const sectionNames = [...new Set(asStringList(input.sections))];
	const sectionTexts = asTextMap(input.sectionTexts);
	for (const name of sectionNames) {
		if (!SECTIONS[name] && !sectionTexts[name]) warnings.push(`提示词段 ${name} 未注册，也不会生效（没有自定义正文）`);
	}

	// 技能库组合：真会话把它作为 native skills 交给 loader，来源是**卡的 skills**。
	// 预览必须用同一份 refs：否则页面写 `skills: []` 的岗位在预览里也会看到别人钉的技能。
	let skillPaths: string[] = [];
	let skillEntries: Awaited<ReturnType<typeof loadSkillComposition>>['entries'] = [];
	let compositionSkills: { id: string; tokens: number }[] = [];
	try {
		const composition = await loadSkillComposition(skills);
		skillPaths = composition.paths;
		skillEntries = composition.entries;
		compositionSkills = composition.entries
			.filter((entry) => entry.inPrompt)
			.map((entry) => ({
				id: entry.name,
				tokens: estimate(entry.name.length + (entry.specFields.description ?? '').length),
			}));
		const resolved = new Set(composition.entries.map((entry) => entry.name));
		for (const ref of skills) {
			if (!resolved.has(ref.split('@')[0])) warnings.push(`技能 ${ref} 不存在或 hash 对不上，不会生效`);
		}
	} catch (error) {
		warnings.push(`技能库加载失败，预览未计入技能库组合：${error instanceof Error ? error.message : String(error)}`);
	}

	// 缓存键必须带上技能组合与跑法：组合/信任/班次任何一样变了，结果都变。
	const key = createHash('sha256')
		.update(
			JSON.stringify({
				prompt,
				tools,
				skills,
				sections: sectionNames,
				sectionTexts,
				// 共享段正文不在卡里：改了全局正文也要换缓存键，否则预览会拿旧文本。
				sectionText: sectionNames.map(
					(name) => `${name}\u0000${(sectionTexts[name] ?? (SECTIONS[name] ? SECTIONS[name]({}) : '')).trim()}`,
				),
				codemode,
				asTask,
				model: modelKey,
				skillPaths,
				skillTrust: skillEntries.map((entry) => `${entry.name}:${entry.trust}`),
			}),
		)
		.digest('hex');
	const cached = previewCache.get(key);
	if (cached) return cached;

	// 两层：卡选定（与事实无关）→ 按事实生效。预览必须走和运行时同一个 resolve/apply，
	// 否则页面上那套工具集就是另一条拼装路径的产物 —— 而分叉正是这个页面要消除的东西。
	const registry = cachedToolSpecs();
	const selection = resolveToolSelection({
		tools,
		mcp: asStringList(input.mcp),
		excludeTools: asStringList((input as any).excludeTools),
		registry,
	});
	const effective = applyToolFacts(
		selection,
		// readonly / mcp 开关在 Agent 页还不知道（工作区还没选），只算能算的那部分。
		{ readonly: false, codemode, mcpEnabled: MCP_ENABLED, taskId: asTask ? 'preview-task' : undefined },
		registry,
	);
	const effectiveTools = effective.tools;
	const omitted = [...selection.omitted, ...effective.omitted];
	// 技能正文靠模型自己 read SKILL.md：没有 read / bash 的卡，清单看得见、正文读不到。
	// 必须等 effectiveTools 解析完再判：放在上面那段 try 里会撞上 TDZ（const 还没初始化），
	// 报错又会被同一个 catch 错归成「技能库加载失败」。
	if (skillEntries.length && !effectiveTools.includes('read') && !effectiveTools.includes('bash')) {
		warnings.push('钉了技能但没有 read / bash：模型能看到技能清单，却读不到 SKILL.md 正文');
	}

	let system = '';
	let toolsText = '';
	let sectionTable: Record<string, string> = {};
	let perTool: { name: string; tokens: number }[] = [];
	let activeTools: string[] = [];
	let contextWindow = Number(model.contextWindow ?? 0);
	let degraded: string | undefined;
	try {
		// 与真会话同一份映射：prompt / 技能 / codemode 都从 spec + 同一份 ctx 走。
		const spec = resolveAgentSpec({ ...input, id });
		// 段表与真会话同一份渲染结果（`specSections`），applier 在 dry-run 里是 no-op：
		// 没有 run 就没有 before_agent_start。挂上是为了"装配路径只有一条"，
		// 页面显示的是 `preview.sections` 而不是拼进 `system`（见 docs/agent-spec.md §5.4）。
		sectionTable = specSections(spec);
		const loader = createSessionLoader(
			specLoaderOptions(
				spec,
				{
					cwd: process.cwd(),
					agentDir: AGENT_DIR,
					knownTools: [],
					skillEntries,
					skillPaths,
					extraFactories: [createSpecSectionsApplier(sectionTable)],
				},
				{ codemode },
			),
		);
		await loader.reload();
		const created = await createAgentSession({
			cwd: process.cwd(),
			agentDir: AGENT_DIR,
			modelRuntime: runtime,
			model,
			// 只读 + 写工具都放进去，再由 active 过滤：预览要能显示"选了但不生效"的工具
			tools: [...new Set([...tools, ...TOOLS, ...registryNames, ...PINNED_TOOLS])],
			customTools,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(),
		});
		const session = created.session;
		try {
			session.setActiveToolsByName(effectiveTools);
			// dry-run 不跑 run，`before_agent_start` 不会触发，段文本不会自己进提示词；
			// 把同一份冻结表写进 base options，再用 pi 的 `systemPrompt` getter 重算一次
			// （它内部调 buildSystemPrompt）—— 这样预览全文 = 真会话跑起来拿到的全文。
			// 只用公开 getter；唯一碰到的是 `_baseSystemPromptOptions` 这个内部字段，
			// SDK 改了形状就退回「段单独列出」的老行为，并明确告警，不装作已合并。
			const baseOptions = (
				session as unknown as { _baseSystemPromptOptions?: { sections?: Record<string, string> } }
			)._baseSystemPromptOptions;
			if (baseOptions?.sections) Object.assign(baseOptions.sections, sectionTable);
			else if (Object.keys(sectionTable).length)
				warnings.push('预览未把提示词段合并进全文（pi 会话内部结构变了），段文本见单独一块');
			system = String(session.systemPrompt ?? '');
			activeTools = session.getActiveToolNames?.() ?? [];
			contextWindow = Number(session.model?.contextWindow ?? contextWindow);
			const all: any[] = session.getAllTools?.() ?? [];
			const defs = all
				.filter((tool) => activeTools.includes(tool.name) && !PINNED_TOOLS.includes(tool.name))
				.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
			toolsText = JSON.stringify(defs, null, 2);
			// 逐工具算 token：工具之间的差异全在 description/parameters 上，均分会把账算错。
			perTool = defs.map((def) => ({ name: def.name, tokens: estimate(JSON.stringify(def, null, 2).length) }));
		} finally {
			session.dispose?.();
		}
	} catch (error) {
		// 装载失败不装作成功：明确告诉页面这次是估算值。
		degraded = `dry-run 会话创建失败，下面是按文本长度估算的结果：${error instanceof Error ? error.message : String(error)}`;
		system = prompt;
		toolsText = JSON.stringify(effectiveTools.map((name) => ({ name })), null, 2);
		activeTools = effectiveTools;
		perTool = effectiveTools.map((name) => ({ name, tokens: estimate(JSON.stringify({ name }).length) }));
	}

	const tokens = {
		system: estimate(system.length),
		tools: estimate(toolsText.length),
		skills: 0,
	};
	const preview: AgentPreview = {
		id,
		model: modelKey,
		thinking: asString(input.thinking) || 'high',
		contextWindow,
		system,
		toolsText,
		// CARD 声明的段（渲染结果）。不带 worktree：那是会话事实，预览里没有它。
		sections: Object.entries(sectionTable).map(([name, text]) => ({ name, text })),
		tools: perTool,
		activeTools,
		selectedTools: selection.tools,
		omitted,
		facts: { task: asTask },
		// 班次比人开的会话多的东西：一条任务消息。用占位符，不偷编真实任务。
		taskPrompt: asTask
			? taskPrompt({
					id: 't_xxx',
					title: '（派活时主脑写的标题）',
					goal: '（派活时主脑写的 goal）',
				})
			: undefined,
		pinnedTools: PINNED_TOOLS,
		compositionSkills,
		// skills 桶恒 0：正文按需读取，不占上下文。
		chars: { system: system.length, tools: toolsText.length, skills: 0 },
		tokens: { ...tokens, total: tokens.system + tokens.tools + tokens.skills },
		warnings,
		degraded,
	};
	if (previewCache.size > 16) previewCache.clear();
	previewCache.set(key, preview);
	return preview;
}
