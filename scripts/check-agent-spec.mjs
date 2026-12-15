/**
 * 回归检查：AgentSpec 翻译出来的装载结果，必须与现有路径**逐字节相同**。
 *
 *   node scripts/check-agent-spec.mjs            # 纯映射 + 逐字节对比
 *   node scripts/check-agent-spec.mjs --offline  # 只跑纯映射（没有模型/凭据的 CI）
 *
 * 为什么需要它：`docs/known-issues.md「Agent 装配 / 模板 / 预览 / UI 协议」`要做的第一件事不是"接进运行时"，而是证明新入口
 * 和旧入口产出同一份东西。没有这一步，接入口那天出现"预览变了、会话没变"，
 * 谁也说不清是哪边改坏的 —— 这个仓库已经因为"拼两遍提示词"分叉过两次。
 *
 * 三组断言：
 *   1. 映射：CARD → spec 字段逐一对照（含固定出口不可排除、excludeTools 生效）；
 *   2. 逐字节：同样输入下 spec 装配的 dry-run 会话 vs `previewAgent` → systemPrompt / 工具名全等；
 *   3. 报错：未注册的 section / extension / 自定义工具必须抛错，不许静默跳过。
 *
 * 退出码：任何一组失败 → 1。
 */
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
// 逐字节对比跑不了（模型运行时不可用）时置 true：退出码不变，但 status 不能算 passed。
let modelCompareSkipped = false;
const offline = process.argv.includes('--offline');

const {
	AgentSpecError,
	CUSTOM_TOOLS,
	DEFAULT_CUSTOM_TOOLS,
	PINNED_CUSTOM_TOOLS,
	SECTIONS,
	SECTION_NAME_RE,
	BUILTIN_SECTION_NAMES,
	registerSharedSection,
	unregisterSharedSection,
	EXTENSIONS,
	assertSpec,
	resolveAgentSpec,
	specAppendPrompt,
	specLoaderOptions,
	specProblems,
	specSessionInputs,
	specSections,
	createSpecSectionsApplier,
	specFingerprint,
	SESSION_FACT_SECTIONS,
} = await import(join(root, 'server/agent/spec.ts'));
const { TOOLS } = await import(join(root, 'server/agent-defaults.ts'));

const failures = [];
const checks = [];
function ok(name, condition, detail) {
	if (condition) checks.push(name);
	else failures.push(detail ? `${name} —— ${detail}` : name);
}

/** 一份最小的 CARD：形状与 `parseCard` 产出一致，不读盘。 */
function card(overrides = {}) {
	return {
		id: 'spec-fixture',
		description: '薪酬分摊与 HR 口径',
		kind: 'domain',
		domain: 'hr',
		appliesTo: [],
		tools: ['read', 'grep', 'bash', 'read'],
		skills: ['skill-bb9bb683@9f2c'],
		model: `${process.env.PI_PROVIDER ?? 'opencode-go'}/${process.env.PI_MODEL ?? 'deepseek-v4.1-flash'}`,
		thinking: 'high',
		parent: null,
		forkedAt: null,
		forkOffset: 0,
		expiresAt: null,
		external: false,
		maxActive: 1,
		status: 'active',
		prompt: '  你负责薪酬分摊域。  ',
		path: '/tmp/CARD.md',
		writable: true,
		warnings: [],
		...overrides,
	};
}

const knownTools = [...TOOLS, ...PINNED_CUSTOM_TOOLS];
const ctx = { cwd: process.cwd(), agentDir: join(root, 'runtime', 'agent'), knownTools };

// ── 1. 映射 ────────────────────────────────────────────────────────────────
const spec = resolveAgentSpec(card());
ok('id / description 直接映射', spec.id === 'spec-fixture' && spec.description === '薪酬分摊与 HR 口径');
ok('正文去掉首尾空白后进 prompt', spec.prompt === '你负责薪酬分摊域。', JSON.stringify(spec.prompt));
ok('tools 去重但保持顺序', JSON.stringify(spec.tools) === JSON.stringify(['read', 'grep', 'bash']), JSON.stringify(spec.tools));
ok('skills 去重', JSON.stringify(spec.skills) === JSON.stringify(['skill-bb9bb683@9f2c']));
ok('未实现的字段给默认值（不伪造）', spec.systemPrompt === null && spec.sections.length === 0 && spec.excludeTools.length === 0 && spec.customTools === null && spec.extensions.length === 0);
ok('model / thinking 原样带过', spec.model === card().model && spec.thinking === 'high');

const inputs = specSessionInputs(spec, ctx);
ok('固定出口总是被加回 allowlist', PINNED_CUSTOM_TOOLS.every((name) => inputs.tools.includes(name)), JSON.stringify(inputs.tools));
ok('CARD 没写 customTools 时四个可选工具全开（与旧路径一致）', JSON.stringify(inputs.customTools.slice(0, DEFAULT_CUSTOM_TOOLS.length)) === JSON.stringify(DEFAULT_CUSTOM_TOOLS), JSON.stringify(inputs.customTools));

const excluded = specSessionInputs({ ...spec, excludeTools: ['bash'] }, ctx);
ok('excludeTools 生效', !excluded.tools.includes('bash'), JSON.stringify(excluded.tools));
const notAllowed = specSessionInputs({ ...spec, tools: ['read', 'nope'] }, ctx);
ok('未注册工具不会进 allowlist', !notAllowed.tools.includes('nope'), JSON.stringify(notAllowed.tools));

ok('固定出口出现在 spec.excludeTools 里会被判为问题', specProblems({ ...spec, excludeTools: ['cred_use'] }, ctx).some((problem) => problem.includes('不能排除')));
ok('systemPrompt 空串被判为问题（要替换就写正文）', specProblems({ ...spec, systemPrompt: '   ' }, ctx).some((problem) => problem.includes('systemPrompt')));

// 段不是 addendum 的一部分（loader 没有 sections 选项，段只能由扩展填）。
ok('prompt 进 appendSystemPrompt', JSON.stringify(specAppendPrompt(spec)) === JSON.stringify(['你负责薪酬分摊域。']), JSON.stringify(specAppendPrompt(spec)));
ok('systemPrompt 非 null 时正文不进（整份替换）', JSON.stringify(specAppendPrompt({ ...spec, systemPrompt: '整份' })) === JSON.stringify(['整份']));

SECTIONS['fixture-section'] = () => '  【段文本】  ';
ok(
	'段渲染进 specSections，不进 appendSystemPrompt',
	JSON.stringify(specSections({ ...spec, sections: ['fixture-section'] })) === JSON.stringify({ 'fixture-section': '【段文本】' }) &&
		JSON.stringify(specAppendPrompt({ ...spec, sections: ['fixture-section'] })) === JSON.stringify(['你负责薪酬分摊域。']),
	JSON.stringify([specSections({ ...spec, sections: ['fixture-section'] }), specAppendPrompt({ ...spec, sections: ['fixture-section'] })]),
);
SECTIONS['empty-section'] = () => '   ';
ok('空段不入表（关掉某段 = 不放进结果，不是写空串）', JSON.stringify(specSections({ ...spec, sections: ['empty-section'] })) === '{}');
ok('未注册的段不会渲染成空块', JSON.stringify(specSections({ ...spec, sections: ['no-such-section'] })) === '{}');

// 卡自定义段：正文跟着 CARD（sectionTexts），注册表里没有的段也能生效。
const custom = resolveAgentSpec(
	card({ sections: ['card-section'], sectionTexts: { 'card-section': '  卡自带正文  ', Bad_Name: '非法段名应被丢掉' } }),
);
ok('卡自定义段渲染出正文', JSON.stringify(specSections(custom)) === JSON.stringify({ 'card-section': '卡自带正文' }), JSON.stringify(specSections(custom)));
ok('未注册但带正文的段不再判为问题', specProblems(custom, ctx).length === 0, JSON.stringify(specProblems(custom, ctx)));
ok('未注册且没正文的段仍然报错', specProblems({ ...spec, sections: ['no-such-section'] }, ctx).some((problem) => problem.includes('未注册')));
ok('自定义段正文进指纹（改文案不能静默生效）', specFingerprint(custom) !== specFingerprint({ ...custom, sectionTexts: { 'card-section': '改过的正文' } }));
SECTIONS['card-override'] = () => '注册表文本';
ok(
	'同名时卡里的正文优先于注册表',
	specSections({ ...custom, sections: ['card-override'], sectionTexts: { 'card-override': '卡文本' } })['card-override'] === '卡文本',
);
ok(
	'会话事实段不认卡里的正文',
	JSON.stringify(specSections({ ...custom, sections: ['worktree'], sectionTexts: { worktree: '伪造的 worktree' } })) === '{}',
);
delete SECTIONS['card-override'];

// 共享段：全局注册进同一张 SECTIONS 表，卡只写名字；正文变了指纹必须变。
registerSharedSection('shared-fixture', '共享正文');
const sharedSpec = resolveAgentSpec(card({ sections: ['shared-fixture'] }));
ok(
	'共享段注册后渲染出正文',
	JSON.stringify(specSections(sharedSpec)) === JSON.stringify({ 'shared-fixture': '共享正文' }),
	JSON.stringify(specSections(sharedSpec)),
);
ok('共享段不再判为未注册', specProblems(sharedSpec, ctx).length === 0, JSON.stringify(specProblems(sharedSpec, ctx)));
ok('内置段名单不含共享段', BUILTIN_SECTION_NAMES.includes('docs') && !BUILTIN_SECTION_NAMES.includes('shared-fixture'));
const sharedBefore = specFingerprint(sharedSpec);
registerSharedSection('shared-fixture', '共享正文改了');
ok('共享段正文变 → 指纹变', specFingerprint(sharedSpec) !== sharedBefore);
unregisterSharedSection('shared-fixture');
ok('删掉共享段后回到未注册', specProblems(sharedSpec, ctx).some((problem) => problem.includes('未注册')));
unregisterSharedSection('docs');
ok('unregister 不会误删内置段', Boolean(SECTIONS['docs']) && BUILTIN_SECTION_NAMES.includes('docs'));

delete SECTIONS['fixture-section'];
delete SECTIONS['empty-section'];

// 段名规则来自 SDK：`^[a-z][a-z0-9_-]*$`，`preamble` 保留。
ok('SECTION_NAME_RE 与 SDK 一致', SECTION_NAME_RE.source === '^[a-z][a-z0-9_-]*$', SECTION_NAME_RE.source);
ok('大写段名被判非法', specProblems({ ...spec, sections: ['Worktree'] }, ctx).some((problem) => problem.includes('不合法')));
ok('preamble 被判非法（SDK 保留名）', specProblems({ ...spec, sections: ['preamble'] }, ctx).some((problem) => problem.includes('preamble')));

// ── 1b. 段：冻结表 + applier（控制面归 spec，不归扩展） ──────────────────────
const { buildSystemPromptSections, diffSystemPromptSections } = await import(
	join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js')
);

/** 假装是 pi：收集 before_agent_start 的 handler，用来跑 applier。 */
function fakePi() {
	const handlers = [];
	return { handlers, on: (name, handler) => name === 'before_agent_start' && handlers.push(handler) };
}
/** 每次 run 都从 base 复制一份 options（和 runner.js:1122 的行为一致）。 */
function freshOptions() {
	return { cwd: '/tmp/demo', selectedTools: [], sections: {}, appendSystemPrompt: '' };
}
const runHandlers = async (handlers, options) => {
	for (const handler of handlers) await handler({ systemPromptOptions: options });
	return options;
};

SECTIONS['frozen-section'] = () => '冻结文本';
const frozenTable = specSections({ ...spec, sections: ['frozen-section'] });
const pi = fakePi();
createSpecSectionsApplier(frozenTable)(pi);
ok('applier 注册了一个 before_agent_start', pi.handlers.length === 1, String(pi.handlers.length));

const run1 = await runHandlers(pi.handlers, freshOptions());
const run2 = await runHandlers(pi.handlers, freshOptions());
ok('冻结表写回内容正确', run1.sections['frozen-section'] === '冻结文本', JSON.stringify(run1.sections));
ok('两次 run 的 options 完全相同（diff 为 undefined = 无缓存代价）', JSON.stringify(run1) === JSON.stringify(run2));
ok(
	'diff 无变化时不产生补丁',
	diffSystemPromptSections(buildSystemPromptSections(run1), buildSystemPromptSections(run2)) === undefined,
);

// 对照组：手写扩展"这一轮没写"→ 段被 patch 成 null 删掉（这就是不允许各扩展自己塞的原因）
const prev = buildSystemPromptSections(run1);
const skipped = await runHandlers([], freshOptions());
const patch = diffSystemPromptSections(prev, buildSystemPromptSections(skipped));
ok(
	'某轮没写该段 → patch 该段为 null（静默删除提示词）',
	patch?.['frozen-section'] === null,
	JSON.stringify(patch),
);

const emptyPi = fakePi();
createSpecSectionsApplier({})(emptyPi);
ok('空表不注册钩子', emptyPi.handlers.length === 0);
delete SECTIONS['frozen-section'];

// ── 1c. 真实注册表：默认保留 pi 基线，声明才覆盖 ─────────────────────────
const { SECTION_TEXT } = await import(join(root, 'server/prompt-sections.ts'));
ok('注册表里有 docs / agent 两段', Boolean(SECTIONS.docs) && Boolean(SECTIONS.agent));
ok('默认（sections: []）不产生段表', Object.keys(specSections(spec)).length === 0);

const plain = buildSystemPromptSections({ cwd: '/tmp/demo', selectedTools: [] });
ok('基线里有 pi 的 <docs> 段', typeof plain.docs === 'string' && plain.docs.includes('Pi documentation'));

const docsTable = specSections({ ...spec, sections: ['docs'] });
ok(
	'声明 docs → 段文本就是注册表文本（且不再提 pi 文档主题清单）',
	docsTable.docs === SECTION_TEXT.docs && !docsTable.docs.includes('Pi documentation'),
	JSON.stringify(Object.keys(docsTable)),
);

const docsPi = fakePi();
createSpecSectionsApplier(docsTable)(docsPi);
const withDocs = buildSystemPromptSections(await runHandlers(docsPi.handlers, freshOptions()));
ok('写回后 <docs> 被替换（不是追加新段）', withDocs.docs === `<docs>\n${SECTION_TEXT.docs}\n</docs>`, String(withDocs.docs).slice(0, 80));
ok('覆盖后不再出现 pi 文档指针', !withDocs.docs.includes('Pi documentation'));

const docsRun1 = await runHandlers(docsPi.handlers, freshOptions());
const docsRun2 = await runHandlers(docsPi.handlers, freshOptions());
ok(
	'真实段两轮写回一致（diff 为 undefined）',
	diffSystemPromptSections(buildSystemPromptSections(docsRun1), buildSystemPromptSections(docsRun2)) === undefined,
);

// 指纹：段名单与段文本都要覆盖，编排字段不覆盖
const baseSpec = resolveAgentSpec(card());
ok('改 sections 名单 → 指纹变', specFingerprint({ ...baseSpec, sections: ['docs'] }) !== specFingerprint(baseSpec));
ok('改 description → 指纹不变', specFingerprint({ ...baseSpec, description: '别的说明' }) === specFingerprint(baseSpec));
SECTIONS['fingerprint-section'] = () => 'A';
const fpA = specFingerprint(resolveAgentSpec({ ...card(), sections: ['fingerprint-section'] }));
SECTIONS['fingerprint-section'] = () => 'B';
const fpB = specFingerprint(resolveAgentSpec({ ...card(), sections: ['fingerprint-section'] }));
delete SECTIONS['fingerprint-section'];
ok('段文本变 → 指纹变（改文案不能静默生效）', fpA !== fpB);

// 会话事实段：CARD 写了要报错（它是自动注入的，不是可选项）
ok('worktree 被标成会话事实段', (SESSION_FACT_SECTIONS ?? []).includes('worktree'));
ok(
	'CARD 里写 worktree 段被判为问题',
	specProblems({ ...spec, sections: ['worktree'] }, ctx).some((problem) => problem.includes('会话事实')),
);

// ── 2. 报错（不许静默跳过） ────────────────────────────────────────────────
for (const [field, patch] of [
	['sections', { sections: ['no-such-section'] }],
	['extensions', { extensions: ['no-such-extension'] }],
	['customTools', { customTools: ['no-such-tool'] }],
	['tools', { tools: ['no-such-agent-tool'] }],
]) {
	let thrown = null;
	try {
		assertSpec({ ...spec, ...patch }, ctx);
	} catch (error) {
		thrown = error;
	}
	ok(`未注册的 ${field} 抛 AgentSpecError`, thrown instanceof AgentSpecError, thrown ? String(thrown.message) : '没有抛错');
}
ok('注册表本身有内容可查（extensions / customTools 非空）', Object.keys(EXTENSIONS).length > 0 && Object.keys(CUSTOM_TOOLS).length > 0);

// ── 3. 逐字节：spec 装配 vs 现有 previewAgent ──────────────────────────────
if (offline) {
	console.log('跳过逐字节对比（--offline）');
} else {
	try {
		const { previewAgent } = await import(join(root, 'server/agents.ts'));
		const { createSessionLoader } = await import(join(root, 'server/session-config.ts'));
		const { createAgentSession, SessionManager } = await import('@earendil-works/pi-coding-agent');

		// previewAgent 的 dry-run 只读提示词和工具声明，不调模型，所以不需要凭据。
		const reference = await previewAgent({ ...card(), skills: [] });
		const modelKey = reference.model;

		// 预览必须把声明的段合并进全文：否则页面上「选了 docs」和「全文仍是 pi 文档」
		// 自相矛盾（§5.4）。段表与 pi 的渲染结果要同时对上：docs 原位覆盖、agent 追加。
		const docsPreview = await previewAgent({ ...card(), skills: [], sections: ['docs', 'agent'] });
		const expectedDocs = `<docs>\n${SECTION_TEXT.docs}\n</docs>`;
		const expectedAgent = `<agent>\n${SECTION_TEXT.agent}\n</agent>`;
		ok('预览把 docs 段合并进全文（原位覆盖）', docsPreview.system.includes(expectedDocs));
		ok('预览合并后不再出现 pi 文档指针', !docsPreview.system.includes('Pi documentation'));
		ok('预览把 agent 段追加在全文里', docsPreview.system.includes(expectedAgent));
		ok(
			'预览段顺序：docs 在内置 docs 的位置，agent 在 cwd 之后',
			docsPreview.system.indexOf(expectedDocs) < docsPreview.system.indexOf('<cwd>') &&
				docsPreview.system.indexOf('<cwd>') < docsPreview.system.indexOf(expectedAgent),
		);
		ok(
			'预览仍单独返回冻结段表',
			JSON.stringify(docsPreview.sections) ===
				JSON.stringify([
					{ name: 'docs', text: SECTION_TEXT.docs },
					{ name: 'agent', text: SECTION_TEXT.agent },
				]),
			JSON.stringify(docsPreview.sections?.map((section) => section.name)),
		);

		// spec 侧：完全按 specLoaderOptions / specSessionInputs 给的东西建会话。
		const { getRuntime } = await import(join(root, 'server/model-runtime.ts'));
		const { createCustomTools } = await import(join(root, 'server/custom-tools.ts'));
		const { staticToolSpecs } = await import(join(root, 'server/tools.ts'));
		const registryNames = staticToolSpecs().map((tool) => tool.name);
		// 与预览 / 真会话同一份自定义工具定义（stub host 只拿 schema）。
		const customTools = createCustomTools({
			chatId: 'spec-check',
			sessionId: 'spec-check',
			cwd: process.cwd(),
			emit() {},
			turn: () => 1,
		});
		const runtime = await getRuntime();
		const [provider, ...rest] = modelKey.split('/');
		const model = runtime.getModel(provider, rest.join('/'));
		if (!model) throw new Error(`模型不可用：${modelKey}`);

		// 技能库组合两边必须一样：真会话/预览都会把它交给 loader，spec 侧不能空着。
		const { loadSkillComposition } = await import(join(root, 'server/skills.ts'));
		const composition = await loadSkillComposition();
		const loader = createSessionLoader(
			specLoaderOptions(
				spec,
				{ ...ctx, skillPaths: composition.paths, skillEntries: composition.entries },
				{ codemode: 'auto' },
			),
		);
		await loader.reload();
		const created = await createAgentSession({
			cwd: process.cwd(),
			agentDir: ctx.agentDir,
			modelRuntime: runtime,
			model,
			// domain / variant 岗位有记忆事实：预览会授予 hub_memory，spec 侧必须同样授予才是公平对比。
			tools: [...new Set([...spec.tools, ...TOOLS, ...registryNames, ...PINNED_CUSTOM_TOOLS, ...(card().kind === 'domain' || card().kind === 'variant' ? ['hub_memory'] : [])])],
			customTools,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(),
		});
		const session = created.session;
		try {
			session.setActiveToolsByName([...new Set([...specSessionInputs(spec, ctx).tools, ...(card().kind === 'domain' || card().kind === 'variant' ? ['hub_memory'] : [])])]);
			const system = String(session.systemPrompt ?? '');
			ok(
				'逐字节：spec 的 systemPrompt 与 previewAgent 完全一致',
				system === reference.system,
				`长度 ${system.length} vs ${reference.system.length}`,
			);
			ok(
				'预览包含技能库组合（不再传 skillPaths: []）',
				(reference.compositionSkills?.length ?? -1) === composition.entries.filter((entry) => entry.inPrompt).length,
				`${reference.compositionSkills?.length} vs ${composition.entries.filter((entry) => entry.inPrompt).length}`,
			);
			const active = [...(session.getActiveToolNames?.() ?? [])].sort();
			const expected = [...reference.activeTools].sort();
			ok('逐字节：生效工具集一致', JSON.stringify(active) === JSON.stringify(expected), `${JSON.stringify(active)} vs ${JSON.stringify(expected)}`);
			// 记一笔坑：allowlist 里有名字 ≠ 会话里真的生效。固定出口是 customTools，
			// 必须同时给对象（只给字符串时 `getActiveToolNames()` 不会报它）。
			ok(
				'固定出口注册对象后出现在生效工具集（allowlist 与注册表两处都得给）',
				PINNED_CUSTOM_TOOLS.every((name) => active.includes(name)),
				JSON.stringify(active),
			);
		} finally {
			session.dispose?.();
		}
	} catch (error) {
		// 没有模型运行时不算失败，但要明确说出来：跳过 ≠ 通过。
		const message = error instanceof Error ? error.message : String(error);
		if (/Model not available|credential|runtime/i.test(message)) {
			modelCompareSkipped = true;
			console.log(`跳过逐字节对比（模型运行时不可用：${message}）`);
		} else failures.push(`逐字节对比执行失败 —— ${message}`);
	}
}

// ── 汇总 ──────────────────────────────────────────────────────────────────
for (const name of checks) console.log(`ok  : ${name}`);
for (const name of failures) console.log(`FAIL: ${name}`);
console.log(`\n${checks.length} 项通过，${failures.length} 项失败`);

// 「跳过 ≠ 通过」：逐字节对比没跑起来时 status=warned，退出码保持 0。
await reportGate({
	name: 'check-agent-spec',
	status: failures.length ? 'failed' : modelCompareSkipped ? 'warned' : 'passed',
	reason: failures.length
		? `${failures.length} 项失败`
		: modelCompareSkipped
			? '逐字节对比被跳过（模型运行时不可用），其余通过'
			: `${checks.length} 项全部通过`,
	exitCode: failures.length ? 1 : 0,
	details: { checks: checks.length, passed: checks.length, failures, modelCompareSkipped },
});
