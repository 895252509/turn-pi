#!/usr/bin/env node
/**
 * 自定义供应商「上下文窗口 / 最大输出」回归（t-mxouvzav-09ef）：
 *
 *   node scripts/check-provider-models.mjs [--json]
 *
 * 覆盖：
 *   1. 保存的 contextWindow / maxTokens 原样写进 providers.json 并能读回；
 *   2. toRuntimeConfig 把已保存值透传给运行时；未声明时才落到 128_000 / 16_384
 *      兜底常量（常量本身被钉住，防止有人把兜底当真实值改掉语义）；
 *   3. 保存路径严格校验：非正整数 / 超范围（上下文 1k–10M、最大输出 1–1M）
 *      必须报错且不落盘；空串 = 未声明，不算非法；
 *   4. /api/providers 返回给前端的模型字段不缺 contextWindow / maxTokens。
 *
 * 隔离：PI_PROVIDER_CONFIG / PI_RUNTIME_DIR / PI_CODING_AGENT_DIR 全部指到临时目录，
 * 不读也不写真实 runtime 配置；ModelRuntime 只在进程内注册，离线可跑。
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const sandbox = mkdtempSync(join(tmpdir(), 'check-provider-models-'));
process.env.PI_PROVIDER_CONFIG = join(sandbox, 'providers.json');
process.env.PI_RUNTIME_DIR = join(sandbox, 'runtime');
process.env.PI_CODING_AGENT_DIR = join(sandbox, 'agent');
process.env.PI_OFFLINE = '1';

const { reportGate } = await import('./lib/gate.mjs');
const providers = await import(`${root}/server/providers.ts`);
const { saveCustomProvider, getCustomProviderRecord, listProviders, toRuntimeConfig, FALLBACK_CONTEXT_WINDOW, FALLBACK_MAX_TOKENS } = providers;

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