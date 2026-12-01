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
 *      且 reason 由探针结果拼出来（文本断言，防止以后有人直接 `status: 'skipped'` 一把跳过）。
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
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-skip-probe-'));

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
 * 历史 blanket skip：这些脚本早于「探针规则」，本次不改（改动范围只到三个红灯）。
 * 修它们时把名字从这份名单里删掉，下面的断言会逼着名单保持真实。
 */
const LEGACY_BLANKET_SKIP = new Set(['check-assembly', 'check-network', 'check-refactor-golden']);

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
	// 名单不许腐烂：登记成历史债的脚本必须真的还有 skipped 分支（修掉了就把它从名单里删掉）。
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
