#!/usr/bin/env node
/**
 * 自定义供应商「上下文窗口 / 最大输出」回归（t-mxouvzav-09ef）：
 *
 *   node scripts/check-provider-models.mjs [--json]
 *
 * 覆盖：
 *   0. providers.json 旧数组 / 仅 providers 兼容；builtinOverrides 坏条目宽容丢弃；
 *   1. 保存的 contextWindow / maxTokens 原样写进 providers.json 并能读回；
 *   5b. 内置供应商启用开关/隐藏模型黑名单/刷新：卡片计数、/api/models 过滤、同 id 自定义优先、
 *       未知旧 hidden ID 保留、全部隐藏拒绝、非法保存不落盘、builtinOverrides 不被自定义路径覆盖；
 *   2. toRuntimeConfig 把已保存值透传给运行时；未声明时才落到 128_000 / 16_384
 *      兜底常量（常量本身被钉住，防止有人把兜底当真实值改掉语义）；
 *   3. 保存路径严格校验：非正整数 / 超范围（上下文 1k–10M、最大输出 1–1M）
 *      必须报错且不落盘；空串 = 未声明，不算非法；
 *   4. /api/providers 返回给前端的模型字段不缺 contextWindow / maxTokens。
 *
 * 隔离：PI_PROVIDER_CONFIG / PI_RUNTIME_DIR / PI_CODING_AGENT_DIR 全部指到临时目录，
 * 不读也不写真实 runtime 配置；ModelRuntime 只在进程内注册，离线可跑。
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const sandbox = mkdtempSync(join(tmpdir(), 'check-provider-models-'));
process.env.PI_PROVIDER_CONFIG = join(sandbox, 'providers.json');
process.env.PI_RUNTIME_DIR = join(sandbox, 'runtime');
process.env.PI_CODING_AGENT_DIR = join(sandbox, 'agent');
process.env.PI_SESSION_DIR = join(sandbox, 'sessions');
process.env.PI_OFFLINE = '1';
// 干净 env -i 下也要能展示内置卡片（含 deepseek 恢复语义断言）；只在未提供时补 dummy。
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'sk-probe-builtin';
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'sk-probe-anthropic';
process.env.DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || 'sk-probe-deepseek';

const { reportGate } = await import('./lib/gate.mjs');
const providers = await import(`${root}/server/providers.ts`);
const {
	deleteCustomProvider,
	saveCustomProvider,
	saveBuiltinProviderConfig,
	getCustomProviderRecord,
	listProviders,
	readProviderConfig,
	refreshProviderModels,
	setCustomProviderEnabled,
	setProviderEnabled,
	toRuntimeConfig,
	FALLBACK_CONTEXT_WINDOW,
	FALLBACK_MAX_TOKENS,
} = providers;
const { getRuntime, listModels, allowedRuntimeModels, modelBlockedReason } = await import(`${root}/server/model-runtime.ts`);
const { providerQuota } = await import(`${root}/server/quota.ts`);

const failures = [];
const oks = [];
function check(cond, message) {
	if (cond) oks.push(message);
	else failures.push(message);
}

const base = {
	api: 'openai-completions',
	baseUrl: 'https://provider-models.invalid/v1',
	apiKeyEnv: 'PROVIDER_MODELS_TEST_KEY',
};

// ---- 0. 旧配置兼容与坏覆盖宽容 ----
{
	const legacyArray = [
		{
			id: 'probe-legacy-array',
			name: '旧数组',
			api: base.api,
			baseUrl: base.baseUrl,
			apiKeyEnv: 'PROBE_LEGACY_KEY',
			models: [{ id: 'legacy-a' }],
			enabled: true,
			useBuiltinModels: false,
			createdAt: 1,
			updatedAt: 1,
		},
	];
	writeFileSync(process.env.PI_PROVIDER_CONFIG, JSON.stringify(legacyArray) + '\n');
	const arrayRecord = await getCustomProviderRecord('probe-legacy-array');
	check(arrayRecord?.id === 'probe-legacy-array' && arrayRecord?.models?.[0]?.id === 'legacy-a', '旧数组格式 providers.json 读入不报错');
	await deleteCustomProvider('probe-legacy-array');

	const legacyProvidersOnly = {
		version: 1,
		providers: [
			{
				id: 'probe-legacy-object',
				name: '仅 providers',
				api: base.api,
				baseUrl: base.baseUrl,
				apiKeyEnv: 'PROBE_LEGACY_KEY',
				models: [{ id: 'legacy-b' }],
				enabled: true,
				useBuiltinModels: false,
				createdAt: 1,
				updatedAt: 1,
			},
		],
	};
	writeFileSync(process.env.PI_PROVIDER_CONFIG, JSON.stringify(legacyProvidersOnly) + '\n');
	const objectRecord = await getCustomProviderRecord('probe-legacy-object');
	check(objectRecord?.id === 'probe-legacy-object' && objectRecord?.models?.[0]?.id === 'legacy-b', '只有 providers（无 builtinOverrides）的文件读入不报错');
	await deleteCustomProvider('probe-legacy-object');

	writeFileSync(
		process.env.PI_PROVIDER_CONFIG,
		JSON.stringify({
			version: 1,
			providers: [],
			builtinOverrides: {
				openai: { disabledModels: 'not-array' },
				anthropic: { enabled: 'yes' },
				deepseek: { enabled: false, disabledModels: ['good-model', 'good-model'], updatedAt: 123 },
				zai: { disabledModels: ['ok-model', 123] },
				'moonshotai': 'bad',
				'bad id!': { enabled: false },
			},
		}) + '\n',
	);
	const badOverridesState = await readProviderConfig();
	check(badOverridesState.records.length === 0, '坏覆盖文件里的 providers 仍正常读');
	check(
		!('openai' in badOverridesState.builtinOverrides) &&
			!('anthropic' in badOverridesState.builtinOverrides) &&
			!('zai' in badOverridesState.builtinOverrides),
		'字段类型/元素非法的覆盖单条丢弃，不拖垮整份配置',
	);
	check(
		badOverridesState.builtinOverrides.deepseek?.enabled === false &&
			JSON.stringify(badOverridesState.builtinOverrides.deepseek?.disabledModels) === JSON.stringify(['good-model']) &&
			badOverridesState.builtinOverrides.deepseek?.updatedAt === 123,
		'合法覆盖保留并去重',
	);
	check(
		!('moonshotai' in badOverridesState.builtinOverrides) && !('bad id!' in badOverridesState.builtinOverrides),
		'非对象/非法键的覆盖被宽容丢弃',
	);
	writeFileSync(process.env.PI_PROVIDER_CONFIG, JSON.stringify({ version: 1, providers: [], builtinOverrides: {} }) + '\n');
}

// ---- 1. 已声明值：原样进 providers.json 并读回 ----
await saveCustomProvider({
	...base,
	id: 'probe-declared',
	name: '探针·已声明',
	models: [{ id: 'probe-a', contextWindow: 1_000_000, maxTokens: 200_000, reasoning: true }],
});
const raw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
const savedModel = raw.providers.find((p) => p.id === 'probe-declared')?.models?.[0];
check(savedModel?.contextWindow === 1_000_000, `providers.json 原样保留 contextWindow=1000000（实际 ${savedModel?.contextWindow}）`);
check(savedModel?.maxTokens === 200_000, `providers.json 原样保留 maxTokens=200000（实际 ${savedModel?.maxTokens}）`);
const readBack = await getCustomProviderRecord('probe-declared');
check(readBack?.models?.[0]?.contextWindow === 1_000_000, '读回（normalizeRecord）后 contextWindow 仍是 1000000');
check(readBack?.models?.[0]?.maxTokens === 200_000, '读回后 maxTokens 仍是 200000');

// ---- 2. toRuntimeConfig：已声明值透传；未声明才落兜底 ----
check(toRuntimeConfig(readBack).models[0].contextWindow === 1_000_000, 'toRuntimeConfig 透传已保存的 contextWindow');
check(toRuntimeConfig(readBack).models[0].maxTokens === 200_000, 'toRuntimeConfig 透传已保存的 maxTokens');

await saveCustomProvider({
	...base,
	id: 'probe-undeclared',
	name: '探针·未声明',
	models: [{ id: 'probe-b' }],
});
const undeclared = await getCustomProviderRecord('probe-undeclared');
check(undeclared?.models?.[0]?.contextWindow === undefined, '未声明模型不凭空补 contextWindow');
check(FALLBACK_CONTEXT_WINDOW === 128_000 && FALLBACK_MAX_TOKENS === 16_384, `兜底常量仍是 128000 / 16384（实际 ${FALLBACK_CONTEXT_WINDOW} / ${FALLBACK_MAX_TOKENS}）`);
const fallbackCfg = toRuntimeConfig(undeclared).models[0];
check(fallbackCfg.contextWindow === FALLBACK_CONTEXT_WINDOW, '未声明时运行时兜底 contextWindow=128000');
check(fallbackCfg.maxTokens === FALLBACK_MAX_TOKENS, '未声明时运行时兜底 maxTokens=16384');

// ---- 3. 保存路径严格校验 ----
const badCases = [
	[{ id: 'x', contextWindow: 500 }, /上下文窗口/, '上下文窗口 500（<1k）必须报错'],
	[{ id: 'x', contextWindow: 20_000_000 }, /上下文窗口/, '上下文窗口 2000 万（>10M）必须报错'],
	[{ id: 'x', contextWindow: 12.5 }, /上下文窗口/, '上下文窗口 12.5（非整数）必须报错'],
	[{ id: 'x', contextWindow: 'abc' }, /上下文窗口/, '上下文窗口 "abc" 必须报错'],
	[{ id: 'x', maxTokens: 0 }, /最大输出/, '最大输出 0 必须报错'],
	[{ id: 'x', maxTokens: 2_000_000 }, /最大输出/, '最大输出 200 万（>1M）必须报错'],
];
for (const [model, pattern, label] of badCases) {
	let threw = null;
	try {
		await saveCustomProvider({ ...base, id: 'probe-bad', name: '探针·非法', models: [model] });
	} catch (error) {
		threw = error;
	}
	check(threw instanceof Error && pattern.test(threw.message), label + (threw ? `（报错：${threw.message.slice(0, 60)}）` : '（没报错）'));
}
// 非法保存不能污染已有配置
const afterBad = await getCustomProviderRecord('probe-declared');
check(afterBad?.models?.[0]?.contextWindow === 1_000_000, '非法保存后已存配置未被污染');
// 空串 = 未声明，不算非法
await saveCustomProvider({
	...base,
	id: 'probe-empty',
	name: '探针·空串',
	models: [{ id: 'probe-c', contextWindow: '', maxTokens: '' }],
});
const emptyRecord = await getCustomProviderRecord('probe-empty');
check(emptyRecord?.models?.[0]?.contextWindow === undefined, '空串 contextWindow 视为未声明、不报错');
check(emptyRecord?.models?.[0]?.maxTokens === undefined, '空串 maxTokens 视为未声明、不报错');

// ---- 4. API 给前端的字段不缺 ----
const cards = await listProviders();
const declaredCard = cards.find((card) => card.id === 'probe-declared');
check(declaredCard?.models?.[0]?.contextWindow === 1_000_000, '/api/providers 卡片模型带 contextWindow');
check(declaredCard?.models?.[0]?.maxTokens === 200_000, '/api/providers 卡片模型带 maxTokens');

// ---- 5. 内置供应商：真实运行时刷新远端目录，不转自定义 ----
const builtinBefore = (await listProviders()).find((card) => card.id === 'openai');
check(builtinBefore?.kind === 'builtin', 'openai 内置供应商卡片身份是 builtin');
const builtinSelectBefore = (await listModels()).filter((model) => model.provider === 'openai').map((model) => model.id);
const runtimeForRefresh = await getRuntime();
const otherBuiltinBefore = (runtimeForRefresh.getModels('anthropic') ?? []).map((model) => model.id);
const builtinCalls = [];
const builtinCatalog = {
	models: [
		{
			id: 'probe-openai-remote',
			name: 'Probe OpenAI Remote',
			api: 'openai-completions',
			provider: 'openai',
			contextWindow: 128000,
			maxTokens: 4096,
			reasoning: false,
			input: ['text'],
		},
	],
};
const builtinFetch = async (url) => {
	const target = String(url);
	builtinCalls.push(target);
	if (target.startsWith('https://pi.dev/api/models/providers/openai')) {
		return new Response(JSON.stringify(builtinCatalog), {
			status: 200,
			headers: {
				'content-type': 'application/json',
				'last-modified': new Date(Date.now() + 86_400_000).toUTCString(),
			},
		});
	}
	throw new Error(`unexpected builtin fetch: ${target}`);
};
const realFetch = globalThis.fetch;
globalThis.fetch = builtinFetch;
let builtinRefresh;
let builtinRepeat;
let builtinFailed;
try {
	builtinRefresh = await refreshProviderModels('openai');
	check(
		builtinRefresh.ok && builtinRefresh.kind === 'builtin' && builtinRefresh.added.includes('probe-openai-remote'),
		`内置刷新通过运行时发现并启用新增模型（${JSON.stringify(builtinRefresh.added)}）`,
	);
	check(
		builtinCalls.some((url) => url.includes('/api/models/providers/openai')),
		'内置刷新真的请求远端目录（allowNetwork+force），不是仅重读本地缓存',
	);
} finally {
	globalThis.fetch = realFetch;
}
const rawAfterBuiltin = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
check(!rawAfterBuiltin.providers.some((item) => item.id === 'openai'), '内置刷新不会把 openai 转成自定义供应商配置');
const builtinAfter = (await listProviders()).find((card) => card.id === 'openai');
check(builtinAfter?.kind === 'builtin', '内置刷新后卡片身份仍是 builtin');
check(
	builtinAfter?.modelTotal === builtinBefore.modelTotal + 1,
	`内置卡片总数立即 +1（${builtinBefore?.modelTotal} → ${builtinAfter?.modelTotal}）`,
);
check(
	builtinAfter?.modelCount === builtinBefore.modelCount + 1,
	`内置卡片可用数立即 +1（${builtinBefore?.modelCount} → ${builtinAfter?.modelCount}）`,
);
const builtinModelsAfter = await listModels();
check(
	builtinModelsAfter.some((model) => model.provider === 'openai' && model.id === 'probe-openai-remote'),
	'内置新增模型直接进入聊天模型选择器数据（/api/models）',
);
check(builtinSelectBefore.length + 1 === builtinModelsAfter.filter((model) => model.provider === 'openai').length, '内置选择器模型数量同步增加');
check(
	JSON.stringify((runtimeForRefresh.getModels('anthropic') ?? []).map((model) => model.id)) === JSON.stringify(otherBuiltinBefore),
	'刷新内置供应商不改动其他内置供应商的模型目录',
);

globalThis.fetch = builtinFetch;
try {
	builtinCalls.length = 0;
	builtinRepeat = await refreshProviderModels('openai');
	check(
		builtinRepeat.ok && builtinRepeat.added.length === 0 && builtinRepeat.total === builtinRefresh.total,
		`内置重复刷新去重、不重复新增（added=${JSON.stringify(builtinRepeat.added)}）`,
	);
	check(builtinCalls.some((url) => url.includes('/api/models/providers/openai')), '内置 force 刷新会再次请求远端而不是读缓存');
} finally {
	globalThis.fetch = realFetch;
}
globalThis.fetch = async () => new Response('upstream down', { status: 500 });
try {
	builtinFailed = await refreshProviderModels('openai');
} finally {
	globalThis.fetch = realFetch;
}
check(!builtinFailed.ok && Boolean(builtinFailed.error), '内置刷新失败返回 ok=false 与错误信息');
check(
	(await listModels()).some((model) => model.provider === 'openai' && model.id === 'probe-openai-remote'),
	'内置刷新失败保留旧模型目录',
);

// ---- 5b. 内置供应商启用开关、隐藏模型名单与刷新 ----
const anthropicCatalogBefore = (runtimeForRefresh.getModels('anthropic') ?? []).map((model) => String(model.id));
check(anthropicCatalogBefore.length >= 2, `内置 anthropic 目录至少两个模型（实际 ${anthropicCatalogBefore.length}）`);
const anthropicCardBefore = (await listProviders()).find((card) => card.id === 'anthropic');
check(
	anthropicCardBefore?.kind === 'builtin' &&
		anthropicCardBefore?.enabled === true &&
		anthropicCardBefore?.models?.length === anthropicCatalogBefore.length &&
		typeof anthropicCardBefore?.models?.[0]?.name === 'string',
	'内置卡片返回完整模型目录（含 id/name 等字段）',
);
check(
	Array.isArray(anthropicCardBefore?.disabledModels) && anthropicCardBefore.disabledModels.length === 0,
	'内置卡片带 disabledModels 选择字段',
);
const anthropicSelectBefore = (await listModels()).filter((model) => model.provider === 'anthropic').map((model) => model.id);
check(anthropicSelectBefore.length === anthropicCatalogBefore.length, '/api/models 初始包含 anthropic 全部模型');

const disabledCards = await setProviderEnabled('anthropic', false);
const anthropicDisabledCard = disabledCards.find((card) => card.id === 'anthropic');
check(
	anthropicDisabledCard?.kind === 'builtin' &&
		anthropicDisabledCard.enabled === false &&
		anthropicDisabledCard.modelCount === anthropicCatalogBefore.length &&
		anthropicDisabledCard.modelTotal === anthropicCatalogBefore.length,
	'停用内置卡片仍 kind=builtin、enabled=false 并保留选择计数/完整目录',
);
check(
	Boolean(runtimeForRefresh.getProvider('anthropic')) &&
		(runtimeForRefresh.getModels('anthropic') ?? []).length === anthropicCatalogBefore.length,
	'停用内置不 runtime.unregister 且底层完整目录保留',
);
const afterDisableRaw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
check(
	afterDisableRaw.builtinOverrides?.anthropic?.enabled === false &&
		typeof afterDisableRaw.builtinOverrides?.anthropic?.updatedAt === 'number',
	'停用内置落盘为 builtinOverrides.enabled=false + updatedAt',
);
check(!afterDisableRaw.providers.some((item) => item.id === 'anthropic'), '停用内置不创建自定义记录');
check(!(await listModels()).some((model) => model.provider === 'anthropic'), '/api/models 排除整体停用的内置供应商');
check((await listModels()).some((model) => model.provider === 'openai'), '/api/models 仍包含其它启用供应商');
const disabledQuota = await providerQuota('anthropic');
check(
	disabledQuota.status === 'error' && /已停用/.test(disabledQuota.error ?? ''),
	'服务端额度探测跳过已停用内置供应商',
);

const reenabledCards = await setProviderEnabled('anthropic', true);
const anthropicReenabledCard = reenabledCards.find((card) => card.id === 'anthropic');
check(
	anthropicReenabledCard?.kind === 'builtin' && anthropicReenabledCard.enabled === true,
	'重新启用恢复内置卡片（仍不转自定义）',
);
check(
	(await listModels()).filter((model) => model.provider === 'anthropic').length === anthropicCatalogBefore.length,
	'重新启用后 /api/models 恢复内置模型',
);
const afterReenableRaw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
check(!afterReenableRaw.providers.some((item) => item.id === 'anthropic'), '重新启用仍不创建自定义记录');

const hiddenA = anthropicCatalogBefore[0];
const visibleB = anthropicCatalogBefore[1];
const hideResult = await saveBuiltinProviderConfig({ id: 'anthropic', disabledModels: [hiddenA] });
const anthropicHiddenCard = hideResult.providers.find((card) => card.id === 'anthropic');
check(
	hideResult.ok === true &&
		anthropicHiddenCard?.modelCount === anthropicCatalogBefore.length - 1 &&
		anthropicHiddenCard?.modelTotal === anthropicCatalogBefore.length &&
		anthropicHiddenCard?.models?.length === anthropicCatalogBefore.length &&
		anthropicHiddenCard?.disabledModels?.includes(hiddenA),
	'保存隐藏模型后卡片计数/完整目录/disabledModels 更新正确',
);
const hiddenSelect = (await listModels()).filter((model) => model.provider === 'anthropic').map((model) => model.id);
check(!hiddenSelect.includes(hiddenA) && hiddenSelect.includes(visibleB), '/api/models 排除已隐藏模型，其它模型仍可用');
check(
	(await modelBlockedReason('anthropic', hiddenA)) === '模型已隐藏' &&
		(await modelBlockedReason('anthropic', visibleB)) === undefined,
	'隐藏模型校验给出清晰原因，其他模型放行',
);
const afterHideRaw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
check(
	JSON.stringify(afterHideRaw.builtinOverrides?.anthropic?.disabledModels) === JSON.stringify([hiddenA]) &&
		!afterHideRaw.providers.some((item) => item.id === 'anthropic'),
	'隐藏名单落盘为 builtinOverrides.disabledModels 且不改 providers',
);

await saveBuiltinProviderConfig({ id: 'anthropic', disabledModels: [] });
const afterClearRaw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
check(
	Array.isArray(afterClearRaw.builtinOverrides?.anthropic?.disabledModels) &&
		afterClearRaw.builtinOverrides.anthropic.disabledModels.length === 0,
	'全选清空隐藏名单落盘为空数组',
);
check((await listModels()).some((model) => model.provider === 'anthropic' && model.id === hiddenA), '重新勾选后模型恢复可用');

await saveBuiltinProviderConfig({ id: 'anthropic', disabledModels: [hiddenA, 'legacy-hidden-id'] });
const beforeAnthropicRefreshRaw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
check(
	beforeAnthropicRefreshRaw.builtinOverrides?.anthropic?.disabledModels?.includes(hiddenA) &&
		beforeAnthropicRefreshRaw.builtinOverrides.anthropic.disabledModels.includes('legacy-hidden-id'),
	'未知/暂不在目录的隐藏 ID 可随名单保存',
);
const anthropicNewModel = 'probe-anthropic-new';
const anthropicRemoteCatalog = {
	models: [
		...(runtimeForRefresh.getModels('anthropic') ?? []).map((model) => ({
			id: model.id,
			name: model.name,
			api: model.api,
			provider: 'anthropic',
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens,
			reasoning: Boolean(model.reasoning),
			input: Array.isArray(model.input) ? model.input : ['text'],
		})),
		{
			id: anthropicNewModel,
			name: 'Probe Anthropic New',
			api: 'openai-completions',
			provider: 'anthropic',
			contextWindow: 128000,
			maxTokens: 4096,
			reasoning: false,
			input: ['text'],
		},
	],
};
const anthropicFetch = async (url) => {
	const target = String(url);
	if (target.startsWith('https://pi.dev/api/models/providers/anthropic')) {
		return new Response(JSON.stringify(anthropicRemoteCatalog), {
			status: 200,
			headers: {
				'content-type': 'application/json',
				'last-modified': new Date(Date.now() + 86_400_000).toUTCString(),
			},
		});
	}
	throw new Error(`unexpected anthropic fetch: ${target}`);
};
globalThis.fetch = anthropicFetch;
let anthropicRefresh;
try {
	anthropicRefresh = await refreshProviderModels('anthropic');
} finally {
	globalThis.fetch = realFetch;
}
check(
	anthropicRefresh.ok &&
		anthropicRefresh.kind === 'builtin' &&
		anthropicRefresh.added.includes(anthropicNewModel),
	`内置刷新增量发现新模型（added=${JSON.stringify(anthropicRefresh.added)}）`,
);
const afterAnthropicRefreshRaw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
check(!afterAnthropicRefreshRaw.providers.some((item) => item.id === 'anthropic'), '内置编辑页刷新不创建 custom 记录');
check(
	afterAnthropicRefreshRaw.builtinOverrides?.anthropic?.disabledModels?.includes(hiddenA) &&
		afterAnthropicRefreshRaw.builtinOverrides.anthropic.disabledModels.includes('legacy-hidden-id'),
	'刷新保留旧隐藏名单（含暂不在目录的未知 ID）',
);
const anthropicSelectAfterRefresh = (await listModels()).filter((model) => model.provider === 'anthropic').map((model) => model.id);
check(
	!anthropicSelectAfterRefresh.includes(hiddenA) && anthropicSelectAfterRefresh.includes(anthropicNewModel),
	'刷新发现的新模型默认启用，旧隐藏模型仍不可见',
);

await saveBuiltinProviderConfig({ id: 'anthropic', disabledModels: [hiddenA] });
const afterPostRefreshSaveRaw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
const postRefreshDisabled = afterPostRefreshSaveRaw.builtinOverrides?.anthropic?.disabledModels ?? [];
check(
	postRefreshDisabled.includes(hiddenA) &&
		postRefreshDisabled.includes('legacy-hidden-id') &&
		!postRefreshDisabled.includes(anthropicNewModel),
	'刷新后再保存仍保留暂不在目录的旧隐藏 ID，新模型保持启用',
);

const fullAnthropicCatalog = (runtimeForRefresh.getModels('anthropic') ?? []).map((model) => String(model.id));
const beforeAllHiddenText = readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8');
let allHiddenError = null;
try {
	await saveBuiltinProviderConfig({ id: 'anthropic', disabledModels: fullAnthropicCatalog });
} catch (error) {
	allHiddenError = error;
}
check(
	allHiddenError instanceof Error &&
		/至少.*启用/.test(allHiddenError.message) &&
		/启用开关/.test(allHiddenError.message),
	`全部隐藏被拒绝并提示用启用开关（${allHiddenError?.message?.slice(0, 50) ?? '未报错'}）`,
);
check(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8') === beforeAllHiddenText, '全部隐藏被拒绝时不落盘');

const realGetModels = runtimeForRefresh.getModels.bind(runtimeForRefresh);
let emptyCatalogError = null;
runtimeForRefresh.getModels = (providerId) => (providerId === 'anthropic' ? [] : realGetModels(providerId));
try {
	await saveBuiltinProviderConfig({ id: 'anthropic', disabledModels: [] });
} catch (error) {
	emptyCatalogError = error;
} finally {
	runtimeForRefresh.getModels = realGetModels;
}
check(
	emptyCatalogError instanceof Error && /模型目录为空/.test(emptyCatalogError.message),
	'目录为空时保存被拒绝并提示刷新模型列表',
);

const beforeInvalidSaveText = readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8');
const invalidBuiltinCases = [
	[{ id: 'anthropic', disabledModels: 'not-array' }, /字符串数组/, 'disabledModels 非数组'],
	[{ id: 'anthropic', disabledModels: [123] }, /不合法/, 'disabledModels 含非字符串'],
	[{ id: 'anthropic', disabledModels: [''] }, /不合法/, 'disabledModels 含空 ID'],
	[{ id: 'anthropic', disabledModels: ['bad id'] }, /不合法/, 'disabledModels 含空白 ID'],
	[{ id: 'missing-provider-xyz', disabledModels: [] }, /不存在/, '不存在的内置供应商'],
];
for (const [body, pattern, label] of invalidBuiltinCases) {
	let threw = null;
	try {
		await saveBuiltinProviderConfig(body);
	} catch (error) {
		threw = error;
	}
	check(threw instanceof Error && pattern.test(threw.message), `内置保存严格校验：${label}`);
}
check(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8') === beforeInvalidSaveText, '内置保存非法请求不落盘');

// ---- 6. 自定义供应商：保存配置增量拉取、去重持久化、保留手动值 ----
process.env.PROVIDER_REFRESH_KEY = 'refresh-secret';
await saveCustomProvider({
	...base,
	id: 'probe-refresh',
	name: '探针·刷新',
	baseUrl: 'https://refresh.invalid/v1',
	apiKeyEnv: 'PROVIDER_REFRESH_KEY',
	models: [
		{ id: 'old-a', name: 'Old A', contextWindow: 200000, maxTokens: 32000, reasoning: false, supportsImages: true },
		{ id: 'old-b', contextWindow: 64000 },
	],
});
const otherBefore = JSON.stringify(
	JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8')).providers.find((item) => item.id === 'probe-declared'),
);
let customPayload = [
	{
		id: 'old-a',
		name: 'Remote A',
		reasoning: true,
		supports_vision: false,
		context_window: 999999,
		max_output_tokens: 99999,
	},
	{
		id: 'new-a',
		name: 'New A',
		reasoning: true,
		supports_vision: true,
		context_window: 100000,
		max_output_tokens: 12000,
	},
	{ id: 'new-b', name: 'New B' },
	{ id: 'new-a', name: 'Duplicate New A' },
];
let customFetchHeaders = null;
let customFetchCalls = 0;
const customFetch = async (url, init = {}) => {
	customFetchCalls += 1;
	const target = String(url);
	if (target === 'https://refresh.invalid/v1/models') {
		customFetchHeaders = init.headers ?? {};
		return new Response(JSON.stringify({ data: customPayload }), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		});
	}
	throw new Error(`unexpected custom fetch: ${target}`);
};
globalThis.fetch = customFetch;
let customRefresh;
try {
	customRefresh = await refreshProviderModels('probe-refresh');
} finally {
	globalThis.fetch = realFetch;
}
check(
	customRefresh.ok && customRefresh.kind === 'custom' && JSON.stringify(customRefresh.added) === JSON.stringify(['new-a', 'new-b']),
	`自定义刷新只增量启用远端新增 ID（added=${JSON.stringify(customRefresh.added)}）`,
);
check(customRefresh.total === 4, `自定义模型总数变为 4（实际 ${customRefresh.total}）`);
check(
	String(customFetchHeaders?.authorization ?? customFetchHeaders?.Authorization ?? '').includes('Bearer refresh-secret'),
	'自定义刷新使用保存配置里的 Base URL 和环境变量凭据',
);
const afterCustom1Raw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
const refreshRecord1 = afterCustom1Raw.providers.find((item) => item.id === 'probe-refresh');
check(refreshRecord1?.models?.length === 4, '自定义新模型已持久化到 providers.json');
check(
	refreshRecord1.models.filter((model) => model.id === 'old-a').length === 1 &&
		refreshRecord1.models.filter((model) => model.id === 'new-a').length === 1,
	'自定义持久化按 ID 去重，没有重复条目',
);
const oldA = refreshRecord1.models.find((model) => model.id === 'old-a');
check(
	oldA?.name === 'Old A' &&
		oldA?.contextWindow === 200000 &&
		oldA?.maxTokens === 32000 &&
		oldA?.reasoning === false &&
		oldA?.supportsImages === true,
	'自定义刷新保留旧模型的手动能力、上下文窗口与最大输出',
);
check(refreshRecord1.models.some((model) => model.id === 'old-b' && model.contextWindow === 64000), '远端未返回的旧模型也保留');
const newA = refreshRecord1.models.find((model) => model.id === 'new-a');
check(
	newA?.contextWindow === 100000 && newA?.maxTokens === 12000 && newA?.reasoning === true && newA?.supportsImages === true,
	'新增模型采用远端声明的限制与能力',
);
check(refreshRecord1.useBuiltinModels === false, '自定义新增模型后仍保持自定义模式');
check(
	JSON.stringify(afterCustom1Raw.providers.find((item) => item.id === 'probe-declared')) === otherBefore,
	'刷新某个自定义供应商不改动其他供应商配置',
);
const customCards = await listProviders();
const customCard = customCards.find((card) => card.id === 'probe-refresh');
check(customCard?.modelCount === 4 && customCard?.models?.length === 4, '自定义卡片计数立即显示新增后的模型数');
const runtime = await getRuntime();
check(
	(runtime.getModels('probe-refresh') ?? []).some((model) => model.id === 'new-a') &&
		(runtime.getModels('probe-refresh') ?? []).some((model) => model.id === 'old-a'),
	'新增模型已注册到运行时，旧模型未丢失',
);

// 重复刷新（相同远端列表）不重复写盘、不重复模型
const customTextAfterFirst = readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8');
globalThis.fetch = customFetch;
let customRepeat;
try {
	customFetchCalls = 0;
	customRepeat = await refreshProviderModels('probe-refresh');
} finally {
	globalThis.fetch = realFetch;
}
check(customRepeat.ok && customRepeat.added.length === 0 && customRepeat.total === 4, '自定义重复刷新不重复新增');
check(customFetchCalls >= 1, '自定义重复刷新仍按保存配置请求远端');
check(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8') === customTextAfterFirst, '自定义重复刷新无新增时不重写配置');
const newB = refreshRecord1.models.find((model) => model.id === 'new-b');
check(newB?.id === 'new-b' && newB?.name === 'New B', '只声明名称的新模型字段保持干净');

// 再新增一个模型：增量追加且旧模型不变
customPayload = [...customPayload, { id: 'new-c', name: 'New C', context_window: 32000 }];
globalThis.fetch = customFetch;
let customAddMore;
try {
	customAddMore = await refreshProviderModels('probe-refresh');
} finally {
	globalThis.fetch = realFetch;
}
check(
	customAddMore.ok && JSON.stringify(customAddMore.added) === JSON.stringify(['new-c']) && customAddMore.total === 5,
	'自定义再次刷新只追加新出现的模型',
);
const afterCustom3Raw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
const refreshRecord3 = afterCustom3Raw.providers.find((item) => item.id === 'probe-refresh');
check(
	refreshRecord3.models.find((model) => model.id === 'old-a')?.contextWindow === 200000 &&
		refreshRecord3.models.find((model) => model.id === 'new-a')?.contextWindow === 100000,
	'多次刷新后旧模型手动值与新增模型字段保持不变',
);

// 自定义刷新失败：保留旧列表和旧配置
const customTextBeforeFailure = readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8');
globalThis.fetch = async () => new Response('boom', { status: 500 });
let customFailed;
try {
	customFailed = await refreshProviderModels('probe-refresh');
} finally {
	globalThis.fetch = realFetch;
}
check(!customFailed.ok && Boolean(customFailed.error), '自定义刷新失败返回 ok=false 与错误');
check(customFailed.total === 5, `自定义刷新失败报告保留的旧总数 5（实际 ${customFailed.total}）`);
check(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8') === customTextBeforeFailure, '自定义刷新失败不改写 providers.json');
const cardAfterFailure = (await listProviders()).find((card) => card.id === 'probe-refresh');
check(cardAfterFailure?.modelCount === 5 && cardAfterFailure?.models?.some((model) => model.id === 'old-a'), '自定义刷新失败不清空旧模型列表');
// 失败之后仍可重试成功
customPayload = [...customPayload, { id: 'new-d', name: 'New D' }];
globalThis.fetch = customFetch;
let customRecovered;
try {
	customRecovered = await refreshProviderModels('probe-refresh');
} finally {
	globalThis.fetch = realFetch;
}
check(customRecovered.ok && customRecovered.added.includes('new-d') && customRecovered.total === 6, '失败后重试刷新能正常追加新增模型');

// 自定义刷新写入新模型后注册到运行时失败：必须返回 ok=false 与错误，且已保存模型不丢
await saveCustomProvider({
	...base,
	id: 'probe-register-fail',
	name: '探针·注册失败',
	baseUrl: 'https://register-fail.invalid/v1',
	apiKeyEnv: 'PROVIDER_REFRESH_KEY',
	models: [{ id: 'reg-old', contextWindow: 30000 }],
});
const registerFailRuntime = await getRuntime();
const realRegisterProvider = registerFailRuntime.registerProvider;
globalThis.fetch = async (url) => {
	const target = String(url);
	if (target === 'https://register-fail.invalid/v1/models') {
		return new Response(JSON.stringify({ data: [{ id: 'reg-new', name: 'Reg New' }] }), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		});
	}
	throw new Error(`unexpected register-fail fetch: ${target}`);
};
registerFailRuntime.registerProvider = () => {
	throw new Error('simulated register failure');
};
let registerFailRefresh;
try {
	registerFailRefresh = await refreshProviderModels('probe-register-fail');
} finally {
	registerFailRuntime.registerProvider = realRegisterProvider;
	globalThis.fetch = realFetch;
}
check(
	registerFailRefresh.ok === false &&
		/新模型已保存但注册到运行时失败/.test(registerFailRefresh.error ?? '') &&
		/simulated register failure/.test(registerFailRefresh.error ?? '') &&
		JSON.stringify(registerFailRefresh.added) === JSON.stringify(['reg-new']) &&
		registerFailRefresh.total === 2,
	`自定义刷新注册失败返回 ok=false、错误与已保存新增（added=${JSON.stringify(registerFailRefresh.added)}, error=${registerFailRefresh.error}）`,
);
const afterRegisterFailRaw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
const registerFailRecord = afterRegisterFailRaw.providers.find((item) => item.id === 'probe-register-fail');
check(
	registerFailRecord?.models?.some((model) => model.id === 'reg-old') &&
		registerFailRecord?.models?.some((model) => model.id === 'reg-new'),
	'自定义刷新注册失败时新模型已持久化且旧模型保留',
);

// ---- 6b. useBuiltinModels 继承目录：远端只回 B/C 时保留旧内置 A/B，重复刷新不丢不重复 ----
// deepseek 内置目录恰好两个模型 A/B，便于验证不完整 /models 不会把继承目录替掉。
const builtinDeepseekBefore = runtimeForRefresh.getModels('deepseek') ?? [];
const inheritedA = builtinDeepseekBefore[0];
const inheritedB = builtinDeepseekBefore[1];
check(Boolean(inheritedA && inheritedB), '内置 deepseek 目录有 A/B 两个模型可供继承测试');
// 先给同 id 写入内置停用 + 隐藏覆盖；随后创建自定义记录必须优先于它。
await setProviderEnabled('deepseek', false);
await saveBuiltinProviderConfig({ id: 'deepseek', disabledModels: [inheritedA.id] });
process.env.PROVIDER_CATALOG_KEY = 'catalog-secret';
await saveCustomProvider({
	api: 'openai-completions',
	baseUrl: 'https://catalog-refresh.invalid/v1',
	apiKeyEnv: 'PROVIDER_CATALOG_KEY',
	id: 'deepseek',
	name: '探针·继承内置目录',
	models: [],
});
const savedCatalogRecord = await getCustomProviderRecord('deepseek');
check(
	savedCatalogRecord?.useBuiltinModels === true && savedCatalogRecord?.models?.length === 0,
	'自定义连接沿用内置目录时保存为 useBuiltinModels=true 且 models=[]',
);
const deepseekCustomCard = (await listProviders()).find((card) => card.id === 'deepseek');
check(
	deepseekCustomCard?.kind === 'custom' &&
		deepseekCustomCard?.enabled === true &&
		deepseekCustomCard?.disabledModels === undefined,
	'同 id 自定义记录优先于内置停用/隐藏覆盖（卡片仍是自定义且 enabled）',
);
const deepseekCustomVisible = (await listModels()).filter((model) => model.provider === 'deepseek').map((model) => model.id);
check(
	deepseekCustomVisible.includes(inheritedA.id) && deepseekCustomVisible.includes(inheritedB.id),
	'自定义记录存在时内置覆盖不干扰其模型可见性',
);
const afterDeepseekCustomRaw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
check(
	afterDeepseekCustomRaw.builtinOverrides?.deepseek?.enabled === false &&
		afterDeepseekCustomRaw.builtinOverrides.deepseek.disabledModels?.includes(inheritedA.id),
	'自定义保存不覆盖内置 builtinOverrides',
);
let builtinSaveOnCustomError = null;
try {
	await saveBuiltinProviderConfig({ id: 'deepseek', disabledModels: [inheritedB.id] });
} catch (error) {
	builtinSaveOnCustomError = error;
}
check(
	builtinSaveOnCustomError instanceof Error && /自定义/.test(builtinSaveOnCustomError.message),
	'同 id 为自定义记录时拒绝内置模型保存接口',
);
const inheritedRemote = [
	{
		id: inheritedB.id,
		name: 'Remote B Should Not Overwrite',
		reasoning: !inheritedB.reasoning,
		context_window: 123,
		max_output_tokens: 456,
		input: inheritedB.input?.includes('image') ? ['text'] : ['text', 'image'],
	},
	{ id: 'catalog-new-c', name: 'Catalog New C', context_window: 77777, reasoning: true },
];
const catalogFetch = async (url) => {
	const target = String(url);
	if (target === 'https://catalog-refresh.invalid/v1/models') {
		return new Response(JSON.stringify({ data: inheritedRemote }), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		});
	}
	throw new Error(`unexpected catalog fetch: ${target}`);
};
globalThis.fetch = catalogFetch;
let catalogRefresh;
try {
	catalogRefresh = await refreshProviderModels('deepseek');
} finally {
	globalThis.fetch = realFetch;
}
check(
	catalogRefresh.ok &&
		JSON.stringify(catalogRefresh.added) === JSON.stringify(['catalog-new-c']) &&
		catalogRefresh.total === 3,
	`继承内置目录收到不完整远端 B/C 只追加 C（added=${JSON.stringify(catalogRefresh.added)}, total=${catalogRefresh.total}）`,
);
const afterCatalogRaw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
check(
	afterCatalogRaw.builtinOverrides?.deepseek?.enabled === false &&
		afterCatalogRaw.builtinOverrides.deepseek.disabledModels?.includes(inheritedA.id),
	'自定义刷新不覆盖内置 builtinOverrides',
);
const catalogRecord = afterCatalogRaw.providers.find((item) => item.id === 'deepseek');
const catalogIds = (catalogRecord?.models ?? []).map((model) => model.id);
check(
	catalogIds.includes(inheritedA.id) && catalogIds.includes(inheritedB.id) && catalogIds.includes('catalog-new-c'),
	'继承目录刷新后旧内置 A/B 与新远端 C 都可用',
);
check(new Set(catalogIds).size === catalogIds.length, '继承目录刷新后模型 ID 不重复');
const preservedB = catalogRecord?.models?.find((model) => model.id === inheritedB.id);
check(
	preservedB?.contextWindow === inheritedB.contextWindow &&
		preservedB?.maxTokens === inheritedB.maxTokens &&
		preservedB?.reasoning === Boolean(inheritedB.reasoning) &&
		preservedB?.supportsImages === inheritedB.input?.includes('image'),
	'继承目录里已存在的内置 B 保留原本能力/上下文窗口/最大输出，不被远端残缺值覆盖',
);
check(catalogRecord?.useBuiltinModels === false, '继承目录新增远端 C 后转为完整自定义模型清单');
const runtimeCatalogIds = (runtimeForRefresh.getModels('deepseek') ?? []).map((model) => model.id);
check(
	runtimeCatalogIds.includes(inheritedA.id) &&
		runtimeCatalogIds.includes(inheritedB.id) &&
		runtimeCatalogIds.includes('catalog-new-c'),
	'运行时中 A/B/C 全部可用',
);
const catalogTextAfterFirst = readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8');
globalThis.fetch = catalogFetch;
let catalogRepeat;
try {
	catalogRepeat = await refreshProviderModels('deepseek');
} finally {
	globalThis.fetch = realFetch;
}
check(
	catalogRepeat.ok && catalogRepeat.added.length === 0 && catalogRepeat.total === 3,
	`继承目录重复刷新不丢不重复（added=${JSON.stringify(catalogRepeat.added)}, total=${catalogRepeat.total}）`,
);
check(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8') === catalogTextAfterFirst, '继承目录重复刷新不重写配置');
const catalogIdsRepeat = (await getCustomProviderRecord('deepseek'))?.models?.map((model) => model.id) ?? [];
check(
	catalogIdsRepeat.length === 3 && new Set(catalogIdsRepeat).size === 3,
	'继承目录重复刷新后仍是去重的 A/B/C',
);
// 同 id 自定义停用 + 内置 override：整家不可用，不能回落内置目录。
await setCustomProviderEnabled('deepseek', false);
const deepseekDisabledCustomCard = (await listProviders()).find((card) => card.id === 'deepseek');
check(
	deepseekDisabledCustomCard?.kind === 'custom' && deepseekDisabledCustomCard?.enabled === false,
	'同 id 自定义停用后卡片仍为 custom 且 enabled=false',
);
check(
	!(await listModels()).some((model) => model.provider === 'deepseek'),
	'同 id 自定义停用后 /api/models 不回落内置目录',
);
const allowedWhileCustomDisabled = await allowedRuntimeModels();
check(
	!allowedWhileCustomDisabled.some((model) => String(model.provider) === 'deepseek'),
	'同 id 自定义停用后 allowedRuntimeModels 排除其全部模型',
);
check(
	(await modelBlockedReason('deepseek', inheritedA.id)) === '供应商已停用' &&
		(await modelBlockedReason('deepseek', 'catalog-new-c')) === '供应商已停用',
	'同 id 自定义停用后 modelBlockedReason 对内置/自定义模型都返回供应商已停用',
);
const afterDeepseekDisabledRaw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
check(
	afterDeepseekDisabledRaw.providers.find((item) => item.id === 'deepseek')?.enabled === false &&
		afterDeepseekDisabledRaw.builtinOverrides?.deepseek?.enabled === false &&
		afterDeepseekDisabledRaw.builtinOverrides.deepseek.disabledModels?.includes(inheritedA.id),
	'同 id 自定义停用落盘时保留自定义记录与内置 override 互不覆盖',
);

const { Session } = await import(`${root}/server/engine/session.ts`);
let disabledSessionError = null;
try {
	const session = await Session.create({
		id: 'probe-disabled-session',
		agentId: 'web-probe-disabled',
		domain: 'general',
		model: `deepseek/${inheritedA.id}`,
	});
	session.dispose?.('test');
} catch (error) {
	disabledSessionError = error;
}
check(
	disabledSessionError instanceof Error &&
		/模型不可用/.test(disabledSessionError.message) &&
		/供应商已停用/.test(disabledSessionError.message),
	`同 id 自定义停用后新会话 resolveModel 拒绝内置模型（${disabledSessionError?.message ?? '未报错'}）`,
);
let activeSession = null;
let disabledSetModelError = null;
try {
	activeSession = await Session.create({
		id: 'probe-disabled-setmodel',
		agentId: 'web-probe-setmodel',
		domain: 'general',
		model: 'opencode-go/deepseek-v4.1-flash',
	});
	try {
		await activeSession.setModel(`deepseek/${inheritedA.id}`);
	} catch (error) {
		disabledSetModelError = error;
	}
} finally {
	activeSession?.dispose?.('test');
}
check(
	disabledSetModelError instanceof Error &&
		/模型不可用/.test(disabledSetModelError.message) &&
		/供应商已停用/.test(disabledSetModelError.message),
	`同 id 自定义停用后 setModel 拒绝切到内置模型（${disabledSetModelError?.message ?? '未报错'}）`,
);

const { previewAgent } = await import(`${root}/server/agents.ts`);
let disabledPreviewError = null;
try {
	await previewAgent({ id: 'probe-disabled-preview', kind: 'domain', model: `deepseek/${inheritedA.id}` });
} catch (error) {
	disabledPreviewError = error;
}
check(
	disabledPreviewError?.status === 400 &&
		/模型不可用/.test(disabledPreviewError?.message ?? '') &&
		/供应商已停用/.test(disabledPreviewError?.message ?? ''),
	`同 id 自定义停用后 previewAgent 拒绝（${disabledPreviewError?.message ?? '未报错'}）`,
);

const { saveAgent } = await import(`${root}/server/agent/cards.ts`);
const disabledWarningCard = await saveAgent({
	id: 'probe-disabled-warning-card',
	kind: 'domain',
	model: `deepseek/${inheritedA.id}`,
	prompt: '探针',
});
check(
	disabledWarningCard.warnings.some((warning) => warning.includes('当前不可用') && warning.includes('供应商已停用')),
	`同 id 自定义停用后 agent card 给出停用警告（${JSON.stringify(disabledWarningCard.warnings)}）`,
);

const { translationModel } = await import(`${root}/server/skill-market.ts`);
const oldProviderEnv = process.env.PI_PROVIDER;
const oldModelEnv = process.env.PI_MODEL;
let skillFallback = null;
let skillFallbackError = null;
try {
	process.env.PI_PROVIDER = 'deepseek';
	process.env.PI_MODEL = inheritedA.id;
	skillFallback = await translationModel();
} catch (error) {
	skillFallbackError = error;
} finally {
	if (oldProviderEnv === undefined) delete process.env.PI_PROVIDER;
	else process.env.PI_PROVIDER = oldProviderEnv;
	if (oldModelEnv === undefined) delete process.env.PI_MODEL;
	else process.env.PI_MODEL = oldModelEnv;
}
check(
	!skillFallbackError &&
		Boolean(skillFallback) &&
		skillFallback.model?.provider !== 'deepseek' &&
		!String(skillFallback.label ?? '').startsWith('deepseek/'),
	`同 id 自定义停用后 skill-market 回退跳过内置/停用模型（fallback=${skillFallback?.label ?? skillFallbackError?.message ?? '无'}）`,
);

await deleteCustomProvider('deepseek');
const deepseekRestoredCard = (await listProviders()).find((card) => card.id === 'deepseek');
check(
	deepseekRestoredCard?.kind === 'builtin' &&
		deepseekRestoredCard?.enabled === false &&
		deepseekRestoredCard?.disabledModels?.includes(inheritedA.id) &&
		deepseekRestoredCard?.auth?.configured === true &&
		(deepseekRestoredCard?.models?.length ?? 0) >= 2,
	'删除同 id 自定义记录后恢复内置语义与 builtinOverrides（卡片存在且凭据已配置、目录完整）',
);
const deepseekSelectAfterRestore = (await listModels())
	.filter((model) => model.provider === 'deepseek')
	.map((model) => model.id);
check(
	Boolean(deepseekRestoredCard) && deepseekSelectAfterRestore.length === 0,
	`删除自定义后内置停用覆盖重新拦截 /api/models（deepseek 模型数=${deepseekSelectAfterRestore.length}）`,
);

// ---- 6c. 并发刷新与刷新途中改配置：配置读-合并-写串行，提交前核对连接参数/停用 ----
process.env.PROVIDER_CONCURRENT_KEY = 'concurrent-secret';
await saveCustomProvider({
	api: 'openai-completions',
	baseUrl: 'https://concurrent-a.invalid/v1',
	apiKeyEnv: 'PROVIDER_CONCURRENT_KEY',
	id: 'probe-concurrent-a',
	name: '并发A',
	models: [{ id: 'old-concurrent-a', contextWindow: 50000 }],
});
await saveCustomProvider({
	api: 'openai-completions',
	baseUrl: 'https://concurrent-b.invalid/v1',
	apiKeyEnv: 'PROVIDER_CONCURRENT_KEY',
	id: 'probe-concurrent-b',
	name: '并发B',
	models: [{ id: 'old-concurrent-b', contextWindow: 60000 }],
});
let concurrentStarted = 0;
let releaseConcurrent;
const concurrentGate = new Promise((resolve) => {
	releaseConcurrent = resolve;
});
globalThis.fetch = async (url) => {
	const target = String(url);
	concurrentStarted += 1;
	if (concurrentStarted === 2) releaseConcurrent();
	await concurrentGate;
	if (target === 'https://concurrent-a.invalid/v1/models') {
		return new Response(JSON.stringify({ data: [{ id: 'new-concurrent-a', name: 'New A' }] }), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		});
	}
	if (target === 'https://concurrent-b.invalid/v1/models') {
		return new Response(JSON.stringify({ data: [{ id: 'new-concurrent-b', name: 'New B' }] }), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		});
	}
	throw new Error(`unexpected concurrent fetch: ${target}`);
};
let concurrentA;
let concurrentB;
try {
	[concurrentA, concurrentB] = await Promise.all([
		refreshProviderModels('probe-concurrent-a'),
		refreshProviderModels('probe-concurrent-b'),
	]);
} finally {
	globalThis.fetch = realFetch;
}
check(
	concurrentA.ok && concurrentA.added.includes('new-concurrent-a') &&
		concurrentB.ok && concurrentB.added.includes('new-concurrent-b'),
	'两张卡并发刷新都成功发现各自新增模型',
);
const afterConcurrentRaw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
const concurrentRecordA = afterConcurrentRaw.providers.find((item) => item.id === 'probe-concurrent-a');
const concurrentRecordB = afterConcurrentRaw.providers.find((item) => item.id === 'probe-concurrent-b');
const concurrentAIds = (concurrentRecordA?.models ?? []).map((model) => model.id);
const concurrentBIds = (concurrentRecordB?.models ?? []).map((model) => model.id);
check(
	concurrentAIds.includes('old-concurrent-a') && concurrentAIds.includes('new-concurrent-a') &&
		concurrentBIds.includes('old-concurrent-b') && concurrentBIds.includes('new-concurrent-b'),
	'两张卡并发刷新后各自旧模型与新增都保留，没有旧快照相互覆盖',
);
check(
	afterConcurrentRaw.providers.some((item) => item.id === 'probe-refresh') &&
		afterConcurrentRaw.providers.some((item) => item.id === 'probe-declared'),
	'并发刷新没有覆盖其他供应商记录',
);
check(
	afterConcurrentRaw.builtinOverrides?.anthropic?.disabledModels?.includes(hiddenA) &&
		afterConcurrentRaw.builtinOverrides?.deepseek?.enabled === false,
	'自定义并发刷新没有丢失内置 builtinOverrides',
);

// 刷新途中改连接参数：保存完成后放行网络，刷新必须放弃旧结果
await saveCustomProvider({
	api: 'openai-completions',
	baseUrl: 'https://race-change.invalid/v1',
	apiKeyEnv: 'PROVIDER_CONCURRENT_KEY',
	id: 'probe-race-change',
	name: '刷新中改配置',
	models: [{ id: 'race-old', contextWindow: 42000 }],
});
let releaseRaceChange;
const raceChangeGate = new Promise((resolve) => {
	releaseRaceChange = resolve;
});
globalThis.fetch = async (url) => {
	const target = String(url);
	if (target === 'https://race-change.invalid/v1/models') {
		await raceChangeGate;
		return new Response(JSON.stringify({ data: [{ id: 'race-stale-new', name: 'Stale New' }] }), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		});
	}
	throw new Error(`unexpected race-change fetch: ${target}`);
};
let raceChangeRefresh;
try {
	const refreshPromise = refreshProviderModels('probe-race-change');
	// 若网络探测期间占着配置锁，这里的保存会卡住；先保存完再放行网络。
	await saveCustomProvider({
		api: 'openai-completions',
		baseUrl: 'https://race-new.invalid/v1',
		apiKeyEnv: 'PROVIDER_CONCURRENT_KEY',
		id: 'probe-race-change',
		name: '刷新中改配置',
		models: [{ id: 'race-old', contextWindow: 42000 }, { id: 'race-saved', contextWindow: 43000 }],
	});
	releaseRaceChange();
	raceChangeRefresh = await refreshPromise;
} finally {
	globalThis.fetch = realFetch;
}
check(
	raceChangeRefresh.ok === false && /连接配置已变更/.test(raceChangeRefresh.error ?? ''),
	'刷新途中连接参数被更换时拒绝提交旧远端结果',
);
const afterRaceChangeRaw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
const raceChangeRecord = afterRaceChangeRaw.providers.find((item) => item.id === 'probe-race-change');
check(
	raceChangeRecord?.baseUrl === 'https://race-new.invalid/v1' &&
		(raceChangeRecord?.models ?? []).some((model) => model.id === 'race-saved') &&
		!(raceChangeRecord?.models ?? []).some((model) => model.id === 'race-stale-new'),
	'刷新途中改配置后新配置保留且旧远端模型不会写入',
);

// 刷新途中停用：同样放弃提交
await saveCustomProvider({
	api: 'openai-completions',
	baseUrl: 'https://race-disable.invalid/v1',
	apiKeyEnv: 'PROVIDER_CONCURRENT_KEY',
	id: 'probe-race-disable',
	name: '刷新中停用',
	models: [{ id: 'disable-old', contextWindow: 41000 }],
});
let releaseRaceDisable;
const raceDisableGate = new Promise((resolve) => {
	releaseRaceDisable = resolve;
});
globalThis.fetch = async (url) => {
	const target = String(url);
	if (target === 'https://race-disable.invalid/v1/models') {
		await raceDisableGate;
		return new Response(JSON.stringify({ data: [{ id: 'disable-stale-new', name: 'Stale Disabled' }] }), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		});
	}
	throw new Error(`unexpected race-disable fetch: ${target}`);
};
let raceDisableRefresh;
try {
	const refreshPromise = refreshProviderModels('probe-race-disable');
	await setCustomProviderEnabled('probe-race-disable', false);
	releaseRaceDisable();
	raceDisableRefresh = await refreshPromise;
} finally {
	globalThis.fetch = realFetch;
}
check(
	raceDisableRefresh.ok === false && /已停用/.test(raceDisableRefresh.error ?? ''),
	'刷新途中供应商被停用时拒绝提交模型',
);
const afterRaceDisableRaw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
const raceDisableRecord = afterRaceDisableRaw.providers.find((item) => item.id === 'probe-race-disable');
check(
	raceDisableRecord?.enabled === false &&
		!(raceDisableRecord?.models ?? []).some((model) => model.id === 'disable-stale-new'),
	'刷新途中停用后保持停用且旧远端模型不会写入',
);

// ---- 7. 额度 GET 只读；手动模型刷新走独立 POST 路径 ----
const beforeAutoText = readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8');
const quotaOnlyPayload = [...customPayload, { id: 'quota-only-new', name: 'Quota Only New' }];
globalThis.fetch = async (url) => {
	const target = String(url);
	if (target === 'https://refresh.invalid/v1/models') {
		return new Response(JSON.stringify({ data: quotaOnlyPayload }), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		});
	}
	throw new Error(`unexpected quota fetch: ${target}`);
};
let autoQuota;
let forcedQuota;
try {
	// 自动加载对应 providerQuota；force 对应 GET refresh=1，都只探测额度不写配置。
	autoQuota = await providerQuota('probe-refresh');
	forcedQuota = await providerQuota('probe-refresh', { force: true });
} finally {
	globalThis.fetch = realFetch;
}
check(
	!('modelsRefresh' in autoQuota) && !('modelsRefresh' in forcedQuota),
	'额度 GET（含 refresh=1）结果不带模型刷新字段，保持只读',
);
check(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8') === beforeAutoText, '自动与强制额度 GET 都不持久化远端新增模型');

const manualPayload = [...quotaOnlyPayload, { id: 'manual-new', name: 'Manual New' }];
globalThis.fetch = async (url) => {
	const target = String(url);
	if (target === 'https://refresh.invalid/v1/models') {
		return new Response(JSON.stringify({ data: manualPayload }), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		});
	}
	throw new Error(`unexpected manual fetch: ${target}`);
};
let manualRefresh;
try {
	// 设置页手动触发的模型刷新 POST 处理函数即 refreshProviderModels。
	manualRefresh = await refreshProviderModels('probe-refresh');
} finally {
	globalThis.fetch = realFetch;
}
check(
	manualRefresh.ok && manualRefresh.added.includes('manual-new'),
	'手动模型刷新路径启用供应商远端新增模型',
);
const afterManualRaw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
check(
	afterManualRaw.providers.find((item) => item.id === 'probe-refresh')?.models?.some((model) => model.id === 'manual-new'),
	'手动模型刷新后的新增模型已落盘启用',
);

// ---- 8. providers.json 落盘结构核对 ----
{
	const finalRaw = JSON.parse(readFileSync(process.env.PI_PROVIDER_CONFIG, 'utf8'));
	check(
		finalRaw.version === 1 &&
			Array.isArray(finalRaw.providers) &&
			finalRaw.builtinOverrides &&
			typeof finalRaw.builtinOverrides === 'object' &&
			!Array.isArray(finalRaw.builtinOverrides),
		'providers.json 顶层为 {version, providers, builtinOverrides}',
	);
	check(
		finalRaw.providers.every((item) => !('builtinOverrides' in item) && Array.isArray(item.models)),
		'自定义记录结构未混入 builtinOverrides 字段',
	);
	const anthropicOverride = finalRaw.builtinOverrides.anthropic;
	check(
		Boolean(anthropicOverride) &&
			typeof anthropicOverride.updatedAt === 'number' &&
			Array.isArray(anthropicOverride.disabledModels) &&
			anthropicOverride.disabledModels.every((id) => typeof id === 'string'),
		'内置覆盖落盘字段形状 {disabledModels:string[], updatedAt:number}',
	);
}

// ---- 汇报 ----
const passed = failures.length === 0;
for (const line of oks) console.log('ok  :', line);
await reportGate({
	name: 'check-provider-models',
	status: passed ? 'passed' : 'failed',
	reason: passed ? `${oks.length} 项全过` : `${failures.length} 项失败：${failures[0]}`,
	exitCode: passed ? 0 : 1,
	details: { passed: oks.length, failed: failures },
	human: {
		stdout: passed ? `check-provider-models：${oks.length} 项全过` : '',
		stderr: passed ? '' : failures.map((f) => `FAIL: ${f}`).join('\n'),
	},
});