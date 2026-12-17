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
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { AGENT_DIR } from './paths.ts';
import { MODEL_ID, PINNED_TOOLS, PROVIDER } from './agent-defaults.ts';
import type { AgentCard, AgentCardSpec, AgentToolInfo, AgentPreview, PreviewFacts } from './agent/types.ts';
import { ENV_AGENT_ID } from './agent/types.ts';
import {
	SECTIONS,
	resolveAgentSpec,
	specSections,
} from './agent/spec.ts';
import { availableSkills } from './skill-blocks.ts';
import { loadSkillComposition } from './skills.ts';
import { getRuntime, modelBlockedReason } from './model-runtime.ts';
import { cachedToolSpecs } from './tool-discovery.ts';
import { createAssemblySession, resolveAssembly } from './agent-assembly.ts';
import { taskPrompt } from './hub/prompts.ts';
import { asString, asStringList, asTextMap } from './agent/cards.ts';

export { availableSkills };
export * from './agent/cards.ts';
export * from './tool-discovery.ts';
export type { AgentCard, AgentCardSpec, AgentKind, AgentPreview, AgentToolInfo, PreviewFacts } from './agent/types.ts';
export { ENV_AGENT_ID } from './agent/types.ts';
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
	// 模型解析失败是 400，不是 degraded：预览不调模型，凭据问题通常不会在这里暴露。
	const runtime = await getRuntime();
	const [provider, ...rest] = modelKey.split('/');
	const modelId = rest.join('/');
	const model = runtime.getModel(provider, modelId);
	if (!model) throw Object.assign(new Error(`未知模型：${modelKey}`), { status: 400 });
	const blocked = await modelBlockedReason(provider, modelId);
	if (blocked) throw Object.assign(new Error(`模型不可用：${modelKey}（${blocked}）`), { status: 400 });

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
				// 缓存键必须覆盖所有会影响结果的输入：以前漏了 mcp / excludeTools / 卡类型。
				mcp: asStringList(input.mcp),
				excludeTools: asStringList((input as any).excludeTools),
				kind: asString((input as any).kind),
				model: modelKey,
				skillPaths,
				skillTrust: skillEntries.map((entry) => `${entry.name}:${entry.trust}`),
			}),
		)
		.digest('hex');
	const cached = previewCache.get(key);
	if (cached) return cached;

	// 与真会话同一条装配路径：facts 未知（还没选工作区）用 null，不用 false。
	const registry = cachedToolSpecs();
	const kind = asString((input as any).kind) || undefined;
	// 预览没有工作区上下文：cwd 固定用服务端默认值，不按真实工作区伪造。
	const resolved = resolveAssembly({
		card: { ...(input as any), id },
		agentId: id,
		domain: asString(input.domain) || 'general',
		cwd: process.cwd(),
		agentDir: AGENT_DIR,
		modelRuntime: runtime,
		model,
		registry,
		desiredTools: tools,
		excludeTools: asStringList((input as any).excludeTools),
		sectionTable: specSections(resolveAgentSpec({ ...(input as any), id })),
		skillEntries,
		skillPaths,
		codemode,
		facts: {
			// 工作区还没选：只读与 MCP 是未知，不是 false。未知会进 assumed，不冒充已确认。
			readonly: null,
			codemode,
			mcpEnabled: null,
			taskId: asTask ? 'preview-task' : undefined,
			cardKind: kind,
		},
		// 预览不连 MCP：loader 不该为了看一眼工具去起 stdio 子进程。
		mcpEnabled: false,
		customToolsHost: {
			chatId: 'preview',
			sessionId: 'preview',
			cwd: process.cwd(),
			emit() {},
			turn: () => 1,
			cardKind: kind,
			agentId: id,
			domain: asString(input.domain) || 'general',
		},
		sessionManager: SessionManager.inMemory(),
	});
	const effectiveTools = resolved.capability.tools;
	const omitted = resolved.capability.omitted;
	// 技能正文靠模型自己 read SKILL.md：没有 read / bash 的卡，清单看得见、正文读不到。
	if (skillEntries.length && !effectiveTools.includes('read') && !effectiveTools.includes('bash')) {
		warnings.push('钉了技能但没有 read / bash：模型能看到技能清单，却读不到 SKILL.md 正文');
	}

	let system = '';
	let toolsText = '';
	let sectionTable: Record<string, string> = resolved.sectionTable;
	let perTool: { name: string; tokens: number }[] = [];
	let activeTools: string[] = [];
	let contextWindow = Number(model.contextWindow ?? 0);
	let degraded: string | undefined;
	try {
		const assembled = await createAssemblySession(resolved);
		const session = assembled.session;
		try {
			// dry-run 不跑 run，`before_agent_start` 不会触发，段文本不会自己进提示词；
			// 把同一份冻结表写进 base options，再用 pi 的 `systemPrompt` getter 重算一次。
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
		selectedTools: resolved.capability.selected,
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
