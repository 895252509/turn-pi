#!/usr/bin/env node
/**
 * 回归检查：`skipped` 必须是「探到了缺什么」，不是「跑不动就跳」。
 *
 *   node scripts/check-gate-skip-probe.mjs
 *
 * 为什么需要它：`skipped` 比 `failed` 便宜太多，一旦有人图省事写成
 * `try { … } catch { reportGate({ status: 'skipped' }) }`，真坏也会被跳过去 ——
 * 那比假绿更糟（假绿至少还看得见绿，blanket skip 连红都看不见了）。
 * 这条检查锁四件事：
 *   ① 卡目录缺席（干净的 worktree / CI）→ `skipped`，reason 写清探的是哪个路径；
 *   ② 卡目录在场且有卡 → 真跑真判：好卡 `passed`；
 *   ③ 有卡但声明了未注册工具 → `failed`（证明 skipped 不是「有卡就降级」）；
 *   ④ 目录在但读不了（ENOTDIR / CARD.md 是目录 / 空目录没有卡）→ `failed`，不是缺席；
 *   ⑤ 反向断言：每个 `status: 'skipped'` 分支的源码里，前面必须有一次探针调用，
 *      且 reason 由探针结果拼出来（文本断言，防止以后有人直接 `status: 'skipped'` 一把跳过）；
 *   ⑥ 2026-12 收口的 `check-assembly` / `check-refactor-golden`：造「模型名指到没注册的模
 *      型」这个本地现场 → `failed`（不是 `skipped`），reason 点名模型，真实耗时 ≤5s；
 *   ⑧ 源码反断言：这两个脚本里一个 `status: 'skipped'` 都不许有，旧的正则
 *      `/Model not available|credential|runtime|…/` 也不许留着，catch 块里不许出现 reportGate；
 *   ⑨ `LEGACY_BLANKET_SKIP` 只许变短：当前名单必须是 `LEGACY_BLANKET_SKIP_MAX` 的子集
 *      （名单为空时同样成立），快照里必须留着已结清的两个名字（挡住「加回来」）。
 *
 * 退出码：任何一项失败 → 1。
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';
import { runScript } from './gate.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const checkAgentCard = join(root, 'scripts', 'check-agent-card.mjs');
/** 2026-12 收口的那两个：曾经的 `catch` 按错误文案匹配 → `skipped`。 */
const checkAssembly = join(root, 'scripts', 'check-assembly.mjs');
const checkGolden = join(root, 'scripts', 'check-refactor-golden.mjs');
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-skip-probe-'));
/** fail-fast 预算：两个脚本在干净环境里都是亚秒级（~0.5s），旧行为要么沉默、要么直接绿。 */
const FAIL_FAST_BUDGET_MS = 5_000;
/** 「模型名写错」是唯一能把这两个脚本弄红的本地可造场景：它们不要凭据，只查模型注册表。 */
const BAD_MODEL = { PI_PROVIDER: 'no-such-probe-provider', PI_MODEL: 'no-such-probe-model' };

const failures = [];
let passed = 0;

async function ok(name, fn) {
	try {
		await fn();
		passed += 1;
		console.log(`ok  : ${name}`);
	} catch (error) {
		failures.push(`${name} —— ${error instanceof Error ? error.message : String(error)}`);
		console.error(`FAIL: ${name}`);
		console.error(`      ${error instanceof Error ? error.message : String(error)}`);
	}
}

function assert(condition, message) {
	if (!condition) throw new Error(message);
}

/** 子进程用的干净环境：本机 shell 里的 PI_* 会改脚本读的目录（runtime/agents 等），结果就不可比了。 */
function cleanEnv(extra = {}) {
	const env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!key.startsWith('PI_')) env[key] = value;
	}
	return { ...env, ...extra };
}

let seq = 0;
function tempDir(tag) {
	seq += 1;
	const dir = join(sandbox, `${tag}-${seq}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

/** 写一张最小可用的卡：frontmatter 字段与 runtime 里的真卡同形。 */
function writeCard(dir, { id, tools, kind = 'base', model = 'probe/model' }) {
	const cardDir = join(dir, 'agents', id);
	mkdirSync(cardDir, { recursive: true });
	writeFileSync(
		join(cardDir, 'CARD.md'),
		['---', `id: ${id}`, `kind: ${kind}`, 'description: skip-probe fixture', `tools: ${tools.join(',')}`, `model: ${model}`, 'maxActive: 1', '---', '这是探针夹具的正文。', ''].join('\n'),
		'utf8',
	);
	return cardDir;
}

/** 跑真实的 check-agent-card（不是复制一份逻辑，避免「夹具和被测代码一起漂」）。 */
function agentCard(runtimeDir) {
	return runScript(checkAgentCard, [], { env: cleanEnv({ PI_RUNTIME_DIR: runtimeDir, TMPDIR: '/tmp' }) });
}

/* ------------------------------------------- ① 缺席 → skipped（reason 指路径） */

await ok('① 没有 runtime/（agents 与 mainAgent 都不存在）→ skipped，reason 点名探的路径', () => {
	const runtime = tempDir('absent');
	const result = agentCard(runtime);
	assert(result.status === 'skipped', `status 应该是 skipped，实际 ${result.status}（${result.reason}）`);
	assert(result.exitCode === 0, `skipped 的退出码应该是 0，实际 ${result.exitCode}`);
	assert(result.declaredExitCode === result.actualExitCode, `声明与真实退出码要一致：${result.declaredExitCode} vs ${result.actualExitCode}`);
	const agentsDir = join(runtime, 'agents');
	const mainDir = join(runtime, 'mainAgent');
	assert(result.reason.includes(agentsDir), `reason 要点名探的 agents 路径 ${agentsDir}：${result.reason}`);
	assert(result.reason.includes(mainDir), `reason 要点名探的 mainAgent 路径 ${mainDir}：${result.reason}`);
	assert(/ENOENT/.test(result.reason), `reason 要写清探到了什么（ENOENT）：${result.reason}`);
	assert(!/环境不满足|不可用/.test(result.reason), `reason 不许是泛泛的「环境不满足」：${result.reason}`);
	const states = [result.details?.probes?.agents?.state, result.details?.probes?.main?.state];
	assert(states.join(',') === 'absent,absent', `details.probes 要留下探针结果，实际 ${JSON.stringify(states)}`);
});

/* ---------------------------------- ② 在场且有卡 → 真跑真判（passed，不是 skipped） */

await ok('② 临时 runtime/agents/<x>/CARD.md 声明已注册工具 → passed（skipped 不是无条件降级）', () => {
	const runtime = tempDir('good');
	writeCard(runtime, { id: 'probe-good', tools: ['read', 'grep'] });
	const result = agentCard(runtime);
	assert(result.status === 'passed', `status 应该是 passed，实际 ${result.status}（${result.reason}）`);
	assert(result.exitCode === 0, `passed 的退出码应该是 0，实际 ${result.exitCode}`);
	assert(result.details?.templates === 1, `应该真读到 1 张卡，实际 ${JSON.stringify(result.details?.templates)}`);
});

await ok('②b 存在的空卡目录（有 runtime/agents，一个模板都没有）→ passed 而非 skipped', () => {
	// 「不带 runtime/」和「runtime/ 在场但没卡」是两件事：后者是部署形态，没有可校验的矛盾。
	const runtime = tempDir('empty');
	mkdirSync(join(runtime, 'agents'), { recursive: true });
	const result = agentCard(runtime);
	assert(result.status === 'passed', `status 应该是 passed，实际 ${result.status}（${result.reason}）`);
	assert(result.details?.templates === 0, `应该是 0 个模板，实际 ${JSON.stringify(result.details?.templates)}`);
});

/* ------------------------------- ③ 坏卡 → failed（有卡时必须逐条校验，不许跳过） */

await ok('③ 卡里声明未注册工具 → failed（判定口径不变）', () => {
	const runtime = tempDir('bad-tool');
	writeCard(runtime, { id: 'probe-bad', tools: ['read', 'no_such_probe_tool'] });
	const result = agentCard(runtime);
	assert(result.status === 'failed', `status 应该是 failed，实际 ${result.status}（${result.reason}）`);
	assert(result.exitCode === 1, `failed 的退出码应该是 1，实际 ${result.exitCode}`);
	const problems = JSON.stringify(result.details?.problems ?? []);
	assert(/no_such_probe_tool/.test(problems) && /未注册/.test(problems), `明细要点名未注册工具：${problems}`);
});

/* ------------------------------- ④ 读失败 / 结构坏 → failed（错误不能当缺席） */

await ok('④ runtime 是普通文件（ENOTDIR）→ failed，不是 skipped', () => {
	const dir = tempDir('runtime-is-file');
	const file = join(dir, 'runtime');
	writeFileSync(file, 'not a directory\n', 'utf8');
	const result = agentCard(file);
	assert(result.status === 'failed', `status 应该是 failed，实际 ${result.status}（${result.reason}）`);
	assert(/ENOTDIR/.test(result.reason), `reason 要带错误码 ENOTDIR：${result.reason}`);
	assert(result.details?.probes?.agents?.state === 'error', `details.probes 要记 error：${JSON.stringify(result.details?.probes)}`);
});

await ok('④b 有卡目录但没 CARD.md → failed（保留原判据，别把「坏卡」变跳过）', () => {
	const runtime = tempDir('dir-no-card');
	mkdirSync(join(runtime, 'agents', 'empty-card-dir'), { recursive: true });
	const result = agentCard(runtime);
	assert(result.status === 'failed', `status 应该是 failed，实际 ${result.status}（${result.reason}）`);
	assert(/目录存在但没有 CARD\.md/.test(JSON.stringify(result.details?.problems ?? [])), `明细要保留原判据：${JSON.stringify(result.details?.problems)}`);
});

await ok('④c mainAgent/CARD.md 是目录（EISDIR）→ failed，不是「没有主脑卡」', () => {
	const runtime = tempDir('card-is-dir');
	mkdirSync(join(runtime, 'mainAgent', 'CARD.md'), { recursive: true });
	writeCard(runtime, { id: 'probe-good', tools: ['read'] });
	const result = agentCard(runtime);
	assert(result.status === 'failed', `status 应该是 failed，实际 ${result.status}（${result.reason}）`);
	assert(/读不了|读取卡目录失败/.test(result.reason) && /EISDIR/.test(result.reason), `reason 要说清读失败与错误码：${result.reason}`);
});

/* ------------------------- ⑤ 反向断言：skipped 前必须有探针调用，reason 用探针值 */

/**
 * 历史 blanket skip（**只许变短**）。
 *
 * 2026-12 收口：`check-assembly` / `check-refactor-golden` 的 `catch → skipped` 都删了
 * （装配只注册工具、不调模型，`env -i` 下没有凭据也能跑；没有「环境不具备」这条路）。
 * 只剩 `check-network`：它的两处 skipped 确实是运行时探测（compose 里没显式 subnet /
 * docker CLI 不可用），但 reason 没写探针值，暂不满足下面的文本规则。
 *
 * `LEGACY_BLANKET_SKIP_MAX` 是 2026-12 结清时的快照：当前名单必须是它的**子集**且不得
 * 更长。想往里加名字，必须同时改这个常量（快照本身要进 review）—— 这是一次刹车，不是
 * 后门：名单为空时下面的断言自然成立（空集是任何集合的子集），不会因为「没东西可查」腐烂。
 */
const LEGACY_BLANKET_SKIP_MAX = Object.freeze(['check-assembly', 'check-network', 'check-refactor-golden']);
const LEGACY_BLANKET_SKIP = new Set(['check-network']);

/** 扫源码：每个 `status: 'skipped'` 的 reportGate 块，前 40 行里必须有探针调用，且 reason 由探针结果拼出。 */
function skippedBlocks(source) {
	const lines = source.split('\n');
	const blocks = [];
	let start = -1;
	lines.forEach((line, index) => {
		if (/reportGate\(\{/.test(line)) start = index;
		if (start >= 0 && /status:\s*'skipped'/.test(line)) {
			// 中间的 `});` 说明上一个 reportGate 已经结束（`check-gate` 里就把 skipped 当夹具对象用），不算分支。
			if (/\}\);/.test(lines.slice(start, index).join('\n'))) {
				start = -1;
				return;
			}
			blocks.push({ line: index + 1, window: lines.slice(Math.max(0, start - 40), index + 1).join('\n') });
			start = -1;
		}
	});
	return blocks;
}

/** 没探针的 skipped 分支 → 抛。返回扫到的分支数（给用例打印）。 */
function assertSkippedBranchesProbe(label, source) {
	const blocks = skippedBlocks(source);
	for (const block of blocks) {
		assert(/probe[A-Za-z0-9_]*\s*\(/.test(block.window), `${label}:${block.line} 的 skipped 分支前 40 行没有探针调用（blanket skip？）`);
		assert(block.window.includes('${'), `${label}:${block.line} 的 skipped 分支 reason 不是由探针结果拼出来的（不许写死「环境不满足」）`);
	}
	return blocks.length;
}

await ok('⑤ 反向断言：所有 skipped 分支都带探针（历史 blanket skip 之外），check-agent-card 的 reason 用探针值', () => {
	const files = readdirSync(join(root, 'scripts')).filter((name) => /^check-.*\.mjs$/.test(name));
	const scoped = [];
	const legacy = [];
	for (const name of files) {
		const id = name.replace(/\.mjs$/, '');
		if (id === 'check-gate-skip-probe') continue; // 本脚本：blanket 夹具是字面字符串
		const source = readFileSync(join(root, 'scripts', name), 'utf8');
		const blocks = skippedBlocks(source);
		if (!blocks.length) continue;
		if (LEGACY_BLANKET_SKIP.has(id)) {
			legacy.push(`${id}(${blocks.length})`);
			continue;
		}
		try {
			assertSkippedBranchesProbe(id, source);
		} catch (error) {
			throw new Error(`${error instanceof Error ? error.message : String(error)}；新脚本请写探针，不要加到 LEGACY_BLANKET_SKIP`);
		}
		scoped.push(`${id}(${blocks.length})`);
	}
	assert(scoped.some((item) => item.startsWith('check-agent-card(')), `check-agent-card 应该有 1 个带探针的 skipped 分支，实际 ${JSON.stringify(scoped)}`);
	// 只许变短：名单里的每个名字都必须是历史快照里有的（往回调会红）。
	for (const name of LEGACY_BLANKET_SKIP) {
		assert(
			LEGACY_BLANKET_SKIP_MAX.includes(name),
			`${name} 不在历史快照 LEGACY_BLANKET_SKIP_MAX 里：名单只许变短，新欠债请先修脚本，不要加进名单（参见 ⑨）`,
		);
	}
	// 名单不许腐烂：登记成历史债的脚本必须真的还有 skipped 分支（修掉了就把它从名单里删掉）。
	// 名单为空时这个循环空转，「空名单仍然成立」由 ⑨ 与 ⑧ 分别钉住。
	for (const name of LEGACY_BLANKET_SKIP) {
		assert(files.includes(`${name}.mjs`), `历史名单里的 ${name} 盘上没有了`);
		assert(skippedBlocks(readFileSync(join(root, 'scripts', `${name}.mjs`), 'utf8')).length > 0, `历史名单里的 ${name} 已经没有 skipped 分支，请从 LEGACY_BLANKET_SKIP 删掉`);
	}
	console.log(`      （带探针：${scoped.join('、')}；历史 blanket skip：${legacy.join('、')}）`);
});

await ok('⑤b 反向断言本身有效：直接 skipped 的自造脚本会被这条断言拦下', () => {
	const blanket = [
		"import { reportGate } from './lib/gate.mjs';",
		'try {',
		"\tawait import('./nothing.mjs');",
		'} catch {',
		"\tawait reportGate({ name: 'blanket', status: 'skipped', reason: '环境不满足', exitCode: 0 });",
		'}',
	].join('\n');
	let threw = false;
	try {
		assertSkippedBranchesProbe('blanket-fixture', blanket);
	} catch {
		threw = true;
	}
	assert(threw, '没有探针的 skipped 必须被拦下，否则这条反向断言等于没写');
});

/* ---------------- ⑥⑦ 收口后的两个脚本：没有依赖可缺，模型名写错就是 failed ----------------
 *
 * 为什么用「模型名写错」造现场：这两个脚本只装配、不调模型，`env -i`（零凭据）下也是
 * `passed` —— 它们没有可以「缺席」的依赖。旧 `check-assembly` 的 `catch` 卡的是
 * `Model not available: <provider>/<model>` 这句文案（`PI_PROVIDER` / `PI_MODEL` 指到
 * 没注册的模型），把它当成「运行时不满足」跳过了：这是配置错，必须红。
 */

for (const [seq, label, file] of [
	['⑥', 'check-assembly', checkAssembly],
	['⑦', 'check-refactor-golden', checkGolden],
]) {
	await ok(`${seq} ${label}：模型名指到没注册的模型（旧行为：catch 匹配文案 → skipped）→ failed，耗时 ≤5s`, () => {
		const result = runScript(file, [], { env: cleanEnv({ ...BAD_MODEL }) });
		assert(result.status !== 'skipped', `不许再 skipped：${result.reason}`);
		assert(result.status === 'failed', `status 应该是 failed，实际 ${result.status}（${result.reason}）`);
		assert(result.exitCode === 1, `failed 的退出码应该是 1，实际 ${result.exitCode}`);
		assert(
			result.declaredExitCode === result.actualExitCode,
			`声明与真实退出码要一致：${result.declaredExitCode} vs ${result.actualExitCode}`,
		);
		assert(
			result.durationMs <= FAIL_FAST_BUDGET_MS,
			`耗时 ${result.durationMs}ms 超过 ${FAIL_FAST_BUDGET_MS}ms（要求 ≤5s）`,
		);
		assert(
			result.reason.includes(BAD_MODEL.PI_PROVIDER) && result.reason.includes(BAD_MODEL.PI_MODEL),
			`reason 要点名是哪个模型不可用（${BAD_MODEL.PI_PROVIDER}/${BAD_MODEL.PI_MODEL}）：${result.reason}`,
		);
		assert(/Model not available/.test(result.reason), `reason 要保留 SDK 的原话「Model not available」：${result.reason}`);
	});
}

/* ---------------------- ⑧ 源码反断言：这两个脚本里没有「错误文案 → skipped」 ---------------------- */

await ok('⑧ 源码反断言：check-assembly / check-refactor-golden 里没有 skipped 分支，也没有按错误文案匹配的 catch', () => {
	for (const [label, file] of [
		['check-assembly', checkAssembly],
		['check-refactor-golden', checkGolden],
	]) {
		const source = readFileSync(file, 'utf8');
		const lines = source.split('\n');
		// (a) 一个 skipped 分支都不许有：删掉 catch 之后，这两个脚本没有任何被授权的跳过理由。
		const skipped = skippedBlocks(source);
		assert(
			skipped.length === 0,
			`${label} 里还有 ${skipped.length} 个 status:'skipped' 分支（第 ${skipped.map((block) => block.line).join('、')} 行）：装配不要凭据，没有「环境不具备」这条路`,
		);
		assert(!/status:\s*'skipped'/.test(source), `${label} 里出现了 status: 'skipped' 字面量`);
		// (b) 旧实现那段「错误文案 → 跳过」的正则必须消失（这是这次修的具体东西）。
		assert(
			!/Model not available\|credential\|runtime\|/.test(source),
			`${label} 里还留着按错误文案匹配的正则（/Model not available|credential|runtime|…/）`,
		);
		// (c) 兜底：catch 块里只能报 failed（fail-closed）——报 skipped（假绿）或 passed 都拦下。
		//     `catch { 没有基线文件 → reportGate failed }` 这种是合法的：它把“坏”显式说出来。
		lines.forEach((line, index) => {
			if (!/\bcatch\b/.test(line)) return;
			const window = lines.slice(index, index + 14).join('\n');
			if (!/reportGate\(/.test(window)) return;
			assert(
				/status:\s*'failed'/.test(window),
				`${label}:${index + 1} 的 catch 块里报了结果但没报 failed（catch 里只准 fail-closed）`,
			);
			assert(
				!/status:\s*'(skipped|passed|warned)'/.test(window),
				`${label}:${index + 1} 的 catch 块里出现了 skipped/passed/warned：catch 里只准报 failed`,
			);
		});
	}
});

/* --------------------- ⑨ 名单只许变短：空名单也成立，不会「没东西可查」而腐烂 --------------------- */

await ok('⑨ LEGACY_BLANKET_SKIP 只许变短：当前名单是历史快照的子集（名单为空时同样成立）', () => {
	const growing = [...LEGACY_BLANKET_SKIP].filter((name) => !LEGACY_BLANKET_SKIP_MAX.includes(name));
	assert(
		growing.length === 0,
		`名单里出现了历史快照之外的 ${JSON.stringify(growing)}：只许变短，新欠债请先修脚本`, // 空名单时 growing 恒空 —— 不会因为「没东西可查」放行新欠债
	);
	assert(
		LEGACY_BLANKET_SKIP.size <= LEGACY_BLANKET_SKIP_MAX.length,
		`名单不能比历史快照长：${LEGACY_BLANKET_SKIP.size} > ${LEGACY_BLANKET_SKIP_MAX.length}`,
	);
	// 快照里必须留着已结清的两个名字，否则「加回来」就挡不住了。
	for (const name of ['check-assembly', 'check-refactor-golden']) {
		assert(LEGACY_BLANKET_SKIP_MAX.includes(name), `历史快照里没有 ${name}：快照不能跟着名单一起缩，否则「只许变短」就是空话`);
	}
	// 名单为空时 ⑤ 的两条循环都空转；用两个已收口的脚本确认「零个 skipped 分支」不会把断言弄炸。
	for (const file of [checkAssembly, checkGolden]) {
		assert(assertSkippedBranchesProbe('empty-list-fixture', readFileSync(file, 'utf8')) === 0, '已收口的脚本不应该再有 skipped 分支');
	}
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败：`);
	for (const failure of failures) console.error(`  - ${failure}`);
}
const okLine = `\nskipped 探针检查通过（${passed} 项）`;
if (!failures.length) console.log(okLine);

await reportGate({
	name: 'check-gate-skip-probe',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : 'skipped 分支都带探针',
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
});
