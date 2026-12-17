/**
 * AgentSpec：把一份元数据翻译成装载入参的**唯一**纯函数入口。
 *
 * 为什么要有这个文件（而不是继续在 Session.init / previewAgent 里各拼一遍）：
 *   - 现在「CARD 里写了什么」和「会话真的装了什么」是两条代码路径拼出来的，
 *     预览能对上只是因为两边抄了同样的三段（提示词 / 工具 / 技能）。抄第三遍就一定分叉，
 *     这个仓库已经踩过两次（PI_TOOLS vs 设置勾选、mainAgent/CARD.md 声明不存在的工具）。
 *   - 这里只做**翻译**：不读盘、不建会话、不碰模型。盘上的东西（技能路径、worktree 事实）
 *     由调用方通过 `SpecContext` 传进来，所以它能在 CI 里跑，也能被逐字节对比。
 *
 * 设计基线见 docs/known-issues.md「Agent 装配 / 模板 / 预览 / UI 协议」。**已接进装配路径**：`Session.init` / `previewAgent`
 * 都经 `agent-assembly.ts` 调 `resolveAgentSpec` / `specLoaderOptions` / `specSections`；
 * `npm run check:agent-spec` 的逐字节对比钉住等价。
 */

import { createHash } from 'node:crypto';
import { SECTION_TEXT } from '../prompt-sections.ts';
import type { CodemodeMode, SessionLoaderOptions } from '../session-config.ts';
import type { AgentCard } from '../agents.ts';

/** 产品固定出口：CARD 关不掉，spec 里也不能出现（出现了会被合并回去）。 */
export const PINNED_CUSTOM_TOOLS = ['cred_list', 'cred_use'] as const;

/**
 * 可选自定义工具：名字 → 说明。这些不在 SDK 的 tools allowlist 里，
 * 只能通过 `customTools` 传对象，所以 spec 存名字、代码里查表。
 */
export const CUSTOM_TOOLS: Record<string, string> = {
	report_files: '交付物文件卡',
	web_search: '公网搜索',
	web_fetch: '抓取单个公开 URL',
	read_fetched: '翻页已抓取的正文',
	browser_snapshot: '预览页元素清单',
	browser_click: '点预览页元素',
	browser_fill: '填预览页表单',
	browser_fill_secret: '向预览页填凭据（不过模型）',
	browser_scroll: '滚动预览页',
	todo: '会话待办（一个激活待办，项可完成/取消）',
	teacher_list: '列出启用的老师与本轮剩余咨询次数',
	teacher_consult: '一次性咨询老师（无工具、无历史）',
};

/** 现状：四个可选工具全开。CARD 没有 `customTools` 字段时按它走（保证与旧路径逐字节一致）。 */
export const DEFAULT_CUSTOM_TOOLS = Object.keys(CUSTOM_TOOLS);

/**
 * 扩展：名字 → 工厂。`codemode` 的 mode 是**会话事实**（设置里选、落进 session），
 * 不是 spec 字段：spec 只说装不装，mode 由调用方给。
 */
export const EXTENSIONS: Record<string, { note: string }> = {
	codemode: { note: '脚本化执行入口（mode 由会话决定）' },
};

/**
 * 提示词段：名字 → 渲染函数。文本**不放在 spec 里**，spec 只写名字。
 *
 * 为什么文本要留在代码里：段文本要能 diff、能 review、能按会话事实逐轮填，
 * 一旦抄进每份 CARD，10 个岗位就会有 10 份会各自漂移的副本。
 *
 * 现在注册的两段都是**纯常量**（`server/prompt-sections.ts`）：段一变就是整份提示词重投影，
 * 所以段里不许出现会话事实。worktree 段不在表里——它是会话事实自动注入的，不由 CARD 选。
 */
export const SECTIONS: Record<string, (facts: SpecFacts) => string> = Object.fromEntries(
	Object.entries(SECTION_TEXT).map(([name, text]) => [name, () => text]),
);

/** 代码里注册的内置段名：前端据此把「内置」和「共享」分开列。 */
export const BUILTIN_SECTION_NAMES = Object.keys(SECTION_TEXT);

/**
 * 共享段运行时注册：`server/shared-sections.ts` 启动时把全局段装进来。
 *
 * `SECTIONS` 是唯一的查表入口，共享段必须在这里注册，否则预览和真会话会拿不到文本。
 * 名称冲突（内置段）在 shared-sections 的写入口就挡住了，这里不做第二次判断。
 */
export function registerSharedSection(name: string, text: string): void {
	SECTIONS[name] = () => text;
}

/** 删除共享段：只删共享注册，内置段名不会被写入口放进来。 */
export function unregisterSharedSection(name: string): void {
	if (BUILTIN_SECTION_NAMES.includes(name)) return;
	delete SECTIONS[name];
}

/** 段名字规则：SDK 强制（`preamble` 保留，写了会抛错）。 */
export const SECTION_NAME_RE = /^[a-z][a-z0-9_-]*$/;

/** 会话事实自动注入的段：CARD 写了也没用，所以直接当错误报出来。 */
export const SESSION_FACT_SECTIONS = ['worktree'] as const;

/** 逐会话事实，供 sections 渲染；不给就不填（段自己要处理 undefined）。 */
export interface SpecFacts {
	worktreePath?: string;
	worktreeBranch?: string;
	worktreeBaseRef?: string;
	cwd?: string;
}

export interface AgentSpec {
	id: string;
	description: string;
	/** → appendSystemPrompt[0] */
	prompt: string;
	/** → systemPrompt（整份替换，null = 用 pi 基线） */
	systemPrompt: string | null;
	/** → 段名，渲染后写回 `systemPromptOptions.sections` */
	sections: string[];
	/** 卡自带段正文（name → text）；同名时优先于 `SECTIONS` 里的注册文本。 */
	sectionTexts: Record<string, string>;
	/** → tools（allowlist） */
	tools: string[];
	/** → 从 allowlist 里减掉（环境/域限制，不是岗位选择） */
	excludeTools: string[];
	/** → customTools（名字）；null = 现状全开 */
	customTools: string[] | null;
	/** → `id` 或 `id@sha256` → additionalSkillPaths */
	skills: string[];
	/** → extensionFactories（名字） */
	extensions: string[];
	/** → model */
	model: string;
	/** → thinkingLevel（建会话时设一次） */
	thinking: string;
}

/** 装配需要的会话事实（不进 spec：换台机器、换目录不该改变 agent 是什么）。 */
export interface SpecContext {
	cwd: string;
	agentDir: string;
	/** 已注册的一手工具名（`TOOLS` + 设置里勾选的），用于校验 `tools` / `excludeTools`。 */
	knownTools: string[];
	/** 技能库解析出的 SKILL.md 路径；spec 不做 I/O，由调用方给。 */
	skillPaths?: string[];
	skillEntries?: SessionLoaderOptions['skillEntries'];
	facts?: SpecFacts;
	/** 会话级扩展（工具拦截、before_agent_start 注入）不来自 spec。 */
	extraFactories?: any[];
}

export class AgentSpecError extends Error {
	// 不用参数属性（`constructor(readonly x)`）：node 的 strip-only 模式不支持，
	// 而 scripts/check-agent-spec.mjs 要能直接 import 这个文件。
	field: keyof AgentSpec | 'tools';

	constructor(message: string, field: keyof AgentSpec | 'tools') {
		super(message);
		this.name = 'AgentSpecError';
		this.field = field;
	}
}

function dedupe(list: string[] | undefined): string[] {
	return [...new Set((list ?? []).map((item) => String(item).trim()).filter(Boolean))];
}

/**
 * 卡里的自定义段正文。只收合法段名与非空文本：段名错了会在 `specProblems` 里报，
 * 而空文本在 pi 里等于「没写这一段」，留着只会让预览看起来像有东西。
 */
function normalizeSectionTexts(value: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
	for (const [name, text] of Object.entries(value as Record<string, unknown>)) {
		if (!SECTION_NAME_RE.test(name) || name === 'preamble') continue;
		const body = String(text ?? '').replace(/\r\n/g, '\n').trim();
		if (body) out[name] = body;
	}
	return out;
}

/**
 * CARD → spec。纯函数：同样的 CARD 永远得到同样的 spec。
 *
 * `sections` / `sectionTexts` 已映射；`systemPrompt / excludeTools / customTools / extensions`
 * 在 CARD 里还没有对应 key（见 docs/known-issues.md「Agent 装配 / 模板 / 预览 / UI 协议」），所以给默认值。
 * 默认值必须与旧路径等价 —— 逐字节对比（check:agent-spec）就是用来钉死这句话的。
 */
export type AgentCardLike = Partial<AgentCard> & { id: string };

/**
 * 装配指纹：只覆盖会影响行为的 spec 字段 + 技能内容 hash + **段文本** hash。
 *
 * 段文本进指纹的理由：改 `prompt-sections.ts` 里的一句话也是换了一个 agent，
 * 该报「装配变了」而不是静默生效。worktree 段不在这里——它是会话事实，不由 CARD 定义。
 */
export function specFingerprint(
	spec: AgentSpec,
	skillHashes: { id: string; sha256: string }[] = [],
): string {
	return createHash('sha256')
		.update(
			JSON.stringify({
				tools: spec.tools,
				excludeTools: spec.excludeTools,
				customTools: spec.customTools,
				skills: spec.skills,
				prompt: spec.prompt,
				systemPrompt: spec.systemPrompt,
				model: spec.model,
				thinking: spec.thinking,
				extensions: spec.extensions,
				sections: spec.sections,
				sectionTexts: Object.fromEntries(Object.entries(spec.sectionTexts).sort(([a], [b]) => a.localeCompare(b))),
				sectionText: spec.sections.map(
					(name) => `${name}\u0000${(spec.sectionTexts[name] ?? (SECTIONS[name] ?? (() => ''))({})).trim()}`,
				),
				skillHashes: skillHashes.map((item) => `${item.id}@${item.sha256}`).sort(),
			}),
		)
		.digest('hex');
}

export function resolveAgentSpec(card: AgentCardLike): AgentSpec {
	return {
		id: card.id,
		description: card.description ?? '',
		prompt: (card.prompt ?? '').trim(),
		systemPrompt: null,
		sections: dedupe(card.sections),
		sectionTexts: normalizeSectionTexts(card.sectionTexts),
		tools: dedupe(card.tools),
		excludeTools: [],
		customTools: null,
		skills: dedupe(card.skills),
		extensions: [],
		model: card.model,
		thinking: card.thinking,
	};
}

/**
 * 名字查表。**不抛错**：预览要能把"写了但没注册"的名字当告警显示，
 * 而不是让整个页面挂掉；需要硬失败的地方（建会话）再调 `assertSpec`。
 */
export function specProblems(spec: AgentSpec, ctx: Pick<SpecContext, 'knownTools'>): string[] {
	const problems: string[] = [];
	const known = new Set(ctx.knownTools);
	for (const name of spec.tools) {
		if (!known.has(name)) problems.push(`工具 ${name} 未注册（tools）`);
	}
	for (const name of spec.excludeTools) {
		if (!known.has(name)) problems.push(`工具 ${name} 未注册（excludeTools）`);
		if (PINNED_CUSTOM_TOOLS.includes(name as any)) problems.push(`固定出口 ${name} 不能排除`);
	}
	for (const name of spec.sections) {
		if (SECTION_NAME_RE.test(name) === false || name === 'preamble') problems.push(`段名 ${name} 不合法（小写字母开头，preamble 保留）`);
		else if ((SESSION_FACT_SECTIONS as readonly string[]).includes(name)) problems.push(`提示词段 ${name} 由会话事实自动注入，不要写进 CARD`);
		else if (!SECTIONS[name] && !spec.sectionTexts[name]) problems.push(`提示词段 ${name} 未注册，也没有自定义正文（sections）`);
	}
	for (const name of spec.extensions) if (!EXTENSIONS[name]) problems.push(`扩展 ${name} 未注册（extensions）`);
	for (const name of spec.customTools ?? []) {
		if (!CUSTOM_TOOLS[name]) problems.push(`自定义工具 ${name} 未注册（customTools）`);
	}
	if (spec.systemPrompt !== null && !spec.systemPrompt.trim()) problems.push('systemPrompt 是空串：要整份替换就写正文，否则用 null');
	return problems;
}

export function assertSpec(spec: AgentSpec, ctx: Pick<SpecContext, 'knownTools'>): void {
	const problems = specProblems(spec, ctx);
	if (problems.length) throw new AgentSpecError(`AgentSpec ${spec.id} 不合法：${problems.join('；')}`, 'tools');
}

/**
 * 追加提示词 = CARD 正文（→ `addendum`）。
 *
 * **段不在这里**：段是系统提示词里独立的 `<name>` 块，只能由扩展在 `before_agent_start`
 * 里写进 `event.systemPromptOptions.sections`（loader 没有这个选项）。
 *
 * 段的收益是**变更边界**，不是缓存：`diffSystemPromptSections` 保证段没变就不产生 patch，
 * 所以稳定段零代价、失效只落在真正变的那一块。但段一旦变化，代价取决于 transport ——
 * 默认 `supportsMidConvoSystemMessages: false` 时补丁会被折叠进头部，前缀缓存从 token 0 起全失效。
 * **每个 run 都变的内容不该进系统提示词**（用尾部 custom message），见 docs/known-issues.md「Agent 装配 / 模板 / 预览 / UI 协议」。
 *
 * 术语：`before_agent_start` 是**每个 run**（一次用户提示提交）一次，不是每个模型请求
 * —— run 内部有 N 个 turn（`turn_start`），这 N 个 turn 共享同一份系统提示词。
 */
export function specAppendPrompt(spec: AgentSpec): string[] {
	// 整份替换时正文和段都不进：那是 systemPrompt 的语义，混进来就成了两套提示词。
	if (spec.systemPrompt !== null) return [spec.systemPrompt];
	return spec.prompt ? [spec.prompt] : [];
}

/**
 * spec.sections → 交给扩展填 `systemPromptOptions.sections` 的对象。
 *
 * 空文本不入表（SDK 的 `if (content)` 同样跳过），所以"关掉某段"= 不放进结果里。
 *
 * 调用时机是**创建会话时**，结果喂给 `createSpecSectionsApplier`；不要每轮重新渲染。
 */
export function specSections(spec: AgentSpec, facts: SpecFacts = {}): Record<string, string> {
	const out: Record<string, string> = {};
	for (const name of spec.sections) {
		// 会话事实段永远不认卡里的正文：worktree 只能由运行时按 cwd 注入。
		if ((SESSION_FACT_SECTIONS as readonly string[]).includes(name)) continue;
		// 卡自带正文优先：同名时用这张卡的文字，不再套注册表的全局文本。
		const custom = spec.sectionTexts[name];
		const render = SECTIONS[name];
		const text = (custom ?? (render ? render(facts) : '')).trim();
		if (text) out[name] = text;
	}
	return out;
}

/**
 * spec 的段 → **冻结表 + 一个只负责写回的扩展**。
 *
 * 为什么必须有这个 applier，而不是让每个扩展自己往 `event.systemPromptOptions.sections` 里塞：
 *   1. loader 和 createAgentSession 都没有 sections 选项，扩展是唯一落点；
 *   2. `emitBeforeAgentStart` 每次 run 都从 base 复制一份 options（runner.js:1122），
 *      所以**这一轮没写 = 这个段不存在** → diff 会生成 `patch[name] = null`，把文本从提示词里删掉。
 *      静态文本的正确性不能依赖"每轮都执行成功"；
 *   3. 第三方扩展各自塞会因为加载顺序不同而产生不同提示词，而 spec 要求同一份配置产出同一个 agent。
 *
 * 冻结表在**创建会话时**渲染一次（此时 cwd / worktree / 技能都已确定），之后每轮写回同一份内容：
 * diff 为 no-op，零缓存代价。
 */
export function createSpecSectionsApplier(sections: Record<string, string>): (pi: any) => void {
	const frozen = Object.freeze({ ...sections });
	return (pi: any) => {
		if (!Object.keys(frozen).length) return; // 没有段就不注册钩子
		pi.on('before_agent_start', async (event: any) => {
			const target = event?.systemPromptOptions?.sections;
			if (!target) return;
			for (const [name, text] of Object.entries(frozen)) target[name] = text;
		});
	};
}

/**
 * spec → `createSessionLoader` 入参。live / dry-run 都走这里（`createAssemblySession`）：
 * 同样的 spec + 同样的会话事实，必须得到同样的 systemPrompt。
 */
export function specLoaderOptions(
	spec: AgentSpec,
	ctx: SpecContext,
	session: { codemode: CodemodeMode; mcp?: SessionLoaderOptions['mcp'] },
): SessionLoaderOptions {
	// codemode 的强制段由 createSessionLoader 统一追加，这里不重复拼：
	// 两处各拼一次就多一段，而提示词重复是那种"看起来也能跑"的 bug。
	// 注意：`systemPrompt`（整份替换）要落到 loader 的 `systemPromptOverride`，
	// 而 `SessionLoaderOptions` 目前没透传它；CARD 也还没有整份替换字段。
	// 将来接的时候补一行，别在这里假装支持。
	return {
		cwd: ctx.cwd,
		agentDir: ctx.agentDir,
		skillEntries: ctx.skillEntries ?? [],
		skillPaths: ctx.skillPaths ?? [],
		appendSystemPrompt: specAppendPrompt(spec),
		codemode: session.codemode,
		extraFactories: ctx.extraFactories,
		...(session.mcp ? { mcp: session.mcp } : {}),
	};
}

/**
 * spec → `createAgentSession` 入参里与 agent 身份有关的那几项。
 *
 * 注意工具的两层过滤，顺序不能反：
 *   1. `excludeTools` 减掉环境不允许的；
 *   2. 加回固定出口（CARD 关不掉）；
 *   readonly 工作区的过滤不在这里 —— 那是会随工作区状态变的事实，运行时再算。
 */
export function specSessionInputs(spec: AgentSpec, ctx: Pick<SpecContext, 'knownTools'>): {
	tools: string[];
	customTools: string[];
	model: string;
	thinking: string;
} {
	const known = new Set(ctx.knownTools);
	const excluded = new Set(spec.excludeTools);
	const tools = spec.tools.filter((name) => known.has(name) && !excluded.has(name));
	const customTools = spec.customTools ?? DEFAULT_CUSTOM_TOOLS;
	return {
		tools: [...new Set([...tools, ...PINNED_CUSTOM_TOOLS])],
		customTools: [...new Set([...customTools, ...PINNED_CUSTOM_TOOLS])],
		model: spec.model,
		thinking: spec.thinking,
	};
}
