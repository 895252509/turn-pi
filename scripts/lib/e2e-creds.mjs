/**
 * `check-e2e` 的「起 worker 之前」凭据探针。
 *
 * 为什么需要它：e2e 要真模型、真网络。没有凭据时它以前会沉默跑满 240s 的 deadline，
 * 最后只报一句 `worker 应该交卷（状态 running）` —— 那是**假红灯**：信号不代表字面意思
 * （不是代码坏了，是环境缺 key），而且贵。这里在 spawn 之前用一次廉价检查把话说清楚。
 *
 * 凭据从哪来（跟服务端真实的解析路径一致，别在这里抄一份变量名表）：
 *   1. 用哪个 provider 来自 CARD 的 `model: <provider>/<modelId>` ——
 *      `server/engine/session.ts` 的 `resolveModel`：CARD 指定的模型 > 环境默认；
 *   2. 内置 provider 的 key 由 pi-ai 的 provider auth 读环境变量（`envApiKeyAuth`），
 *      变量名表住在 `@earendil-works/pi-ai` 的 `env-api-keys`，对外出口是 `findEnvKeys`；
 *   3. check-e2e 把 `PI_RUNTIME_DIR` 指到临时目录、只拷 `mainAgent/` 与 `base/`，
 *      所以 `providers.json` / `credentials.json` 都不在视野里 —— 环境变量是唯一来源。
 *
 * 判据只给「确定缺」：拿不到变量名表（自定义 provider / OAuth / 文件凭据）就返回
 * `unknown`，交回 e2e 自己跑 —— 不猜、不误报。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findEnvKeys } from '@earendil-works/pi-ai/compat';

/** 人工显式跳过开关。**只有严格 `1`** 才算；`0` / `true` / 空串一律照旧跑（默认红）。 */
export const SKIP_ENV = 'PI_GATE_SKIP_E2E';

export function probeSkipRequested(env = process.env) {
	return env[SKIP_ENV] === '1';
}

/**
 * 从 CARD 正文里取 `model:`。
 *
 * CARD 的 frontmatter 是「单行标量」约定（`server/agent-cards.ts` 的 `yamlScalar`），
 * 所以一行正则就够，不需要为了取一个字段把整个 SDK 的 frontmatter 解析器拉起来。
 */
export function cardModel(text) {
	const match = /^model:[ \t]*(.+?)[ \t]*$/m.exec(String(text ?? ''));
	if (!match) return '';
	const value = match[1].replace(/^["']|["']$/g, '').trim();
	return value === 'null' || value === '""' ? '' : value;
}

/**
 * provider 需要哪些环境变量：让 pi-ai 自己说，而不是在这里手抄映射表。
 *
 * `findEnvKeys(provider, proxy)` 会对每个候选变量读一次 `env[NAME]`
 * （见 `getProviderEnvValue`）。Proxy 只记录名字、一律返回 undefined，
 * 于是「要问的变量名」来自 SDK 的实现；以后 SDK 加变量，这里自动跟上。
 */
export function providerEnvNames(provider) {
	const asked = new Set();
	const probe = new Proxy(
		{},
		{
			get(_target, key) {
				if (typeof key === 'string') asked.add(key);
				return undefined;
			},
			has(_target, key) {
				if (typeof key === 'string') asked.add(key);
				return false;
			},
		},
	);
	findEnvKeys(provider, probe);
	return [...asked];
}

/**
 * 探一个 provider 的凭据。
 *
 * 返回值：
 *   - `{ ok: true, provider, present }`：环境里有 key；
 *   - `{ ok: false, provider, missing }`：SDK 说它要这些变量，一个都没值 —— **确定缺**；
 *   - `{ ok: false, unknown: true, provider }`：这个 provider 不靠环境变量
 *     （自定义 / OAuth / 文件凭据），探针不下结论。
 */
export function probeCredentials(provider, env = process.env) {
	const present = findEnvKeys(provider, env) ?? [];
	if (present.length) return { ok: true, provider, present };
	const expected = providerEnvNames(provider);
	if (!expected.length) return { ok: false, unknown: true, provider, present: [] };
	// findEnvKeys 内部会回落到 process.env，所以 present 为空 = 这些变量全都没值。
	return { ok: false, provider, present: [], missing: expected };
}

/**
 * e2e 这次实际会用的 provider / model。
 *
 * CARD 的模型只有在运行时目录里注册过才用得上。check-e2e 的临时 runtime 只拷
 * `mainAgent/` 与 `base/`，等于没有任何自定义 provider；所以：
 *   - provider 是内置的 → 就用它（e2e 会真用这个模型）；
 *   - 不是内置的（自定义 provider）→ `resolveModel` 拿不到模型，回落环境默认
 *     `PI_PROVIDER` / `PI_MODEL`（与 `server/agent-defaults.ts` 同源），探针跟着探默认。
 */
export async function probeTarget(root) {
	const text = await readFile(join(root, 'runtime', 'mainAgent', 'CARD.md'), 'utf8').catch(() => '');
	const card = cardModel(text);
	const defaults = await import(pathToFileURL(join(root, 'server', 'agent-defaults.ts')).href);
	const fallback = `${defaults.PROVIDER}/${defaults.MODEL_ID}`;
	const model = card || fallback;
	const provider = model.split('/')[0];
	const { getBuiltinProviders } = await import('@earendil-works/pi-ai/providers/all');
	const builtin = getBuiltinProviders().includes(provider);
	return {
		model,
		provider,
		fallback,
		probeProvider: builtin ? provider : fallback.split('/')[0],
		usedFallback: !builtin,
	};
}
