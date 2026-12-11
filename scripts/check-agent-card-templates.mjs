#!/usr/bin/env node
/**
 * 回归检查：`check-agent-card` 的「什么算模板」判据（反向用例）。
 *
 *   node scripts/check-agent-card-templates.mjs
 *
 * 为什么需要它：`runtime/agents/<agentId>/memory/` 是**运行时记忆目录**（`server/hub/memory.ts:38`），
 * 里面没有 CARD.md。旧判据把它当成「缺 CARD.md 的模板」，于是 5 个 web-* 班次目录让门禁常红。
 * 修法不是「缺 CARD.md 就放过」——那会把真坏（半成品模板）一起洗绿。判据必须和
 * `server/agent-cards.ts` 的 `readCards()` 对齐：**CARD.md 是普通文件才是模板**。
 *
 * 锁十件事（前三件是正向，其余是反向）：
 *   ① 只有 memory/ 的记忆目录 → `passed`，且不计入模板数；
 *   ② 记忆目录 + 一张好卡 → `passed`，模板数只算那张卡（记忆目录不冒充模板）；
 *   ③ 缺 CARD.md 但有 `lineage.json` 的**真模板**（目录里有模板标志物）→ `failed`；
 *   ④ 空目录（既不是模板也不是记忆目录）→ `failed`（保留原判据）；
 *   ⑤ 好卡里声明未注册工具 → `failed`（工具判据没被放宽）；
 *   ⑥ `CARD.md` 是目录（结构坏）→ `failed`；
 *   ⑦ 判据与 `readCards()` 一一对应：同一夹具下 `listAgents()` 读到的模板数 == 本脚本报的 templates；
 *   ⑧ `runtime/agents/.trash/`（回收站，`server/agent/cards.ts` 的 `TRASH_DIR`）里有文件、没 CARD.md
 *      → `passed`（回收站不是卡模板；点目录一律不参与模板判定）；
 *   ⑨ 【普通】目录（非点开头、无 CARD.md、里面还有东西）→ `failed` 且点名它
 *      （证明 ⑧ 不是把检查器改瞎：只放过点目录，普通目录缺卡照旧红）；
 *   ⑩ 同一夹具里 `.trash/` 与一个普通目录同时缺 CARD.md → 只点名普通目录（放过面精确到点目录）。
 *      ⑧⑨ 分开夹具是有意的：摸掉「跳点目录」那一行时，⑧⑩ 变红而 ⑨ 依旧绿 —— a/b 两条互不污染。
 *
 * 退出码：任何一项失败 → 1。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { reportGate } from './lib/gate.mjs';
import { runScript } from './gate.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const checkAgentCard = join(root, 'scripts', 'check-agent-card.mjs');
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-card-templates-'));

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

/** 子进程用的干净环境：本机 shell 里的 PI_* 会把脚本指到别的树，结果就不可比了。 */
function cleanEnv(extra = {}) {
	const env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!key.startsWith('PI_')) env[key] = value;
	}
	return { ...env, ...extra };
}

let seq = 0;
function tempRuntime(tag) {
	seq += 1;
	const dir = join(sandbox, `${tag}-${seq}`);
	mkdirSync(join(dir, 'agents'), { recursive: true });
	return dir;
}

/** 一张最小可用的卡：frontmatter 字段与 runtime 里的真卡同形。 */
function writeCard(runtimeDir, { id, tools, kind = 'domain', model = 'probe/model' }) {
	const cardDir = join(runtimeDir, 'agents', id);
	mkdirSync(cardDir, { recursive: true });
	writeFileSync(
		join(cardDir, 'CARD.md'),
		['---', `id: ${id}`, `kind: ${kind}`, 'description: card-templates fixture', `tools: ${tools.join(',')}`, `model: ${model}`, 'maxActive: 1', '---', '这是夹具的正文。', ''].join('\n'),
		'utf8',
	);
	return cardDir;
}

/** 运行时记忆目录：`server/hub/memory.ts:38` 的落点，只有 memory/ 子目录。 */
function writeMemoryDir(runtimeDir, agentId) {
	const dir = join(runtimeDir, 'agents', agentId, 'memory');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'journal.jsonl'), `${JSON.stringify({ taskId: 't-x', did: '记忆' })}\n`, 'utf8');
	return join(runtimeDir, 'agents', agentId);
}

/** 跑真实的 check-agent-card（不是复制一份逻辑，避免「夹具和被测代码一起漂」）。 */
function agentCard(runtimeDir) {
	return runScript(checkAgentCard, [], { env: cleanEnv({ PI_RUNTIME_DIR: runtimeDir, TMPDIR: '/tmp' }) });
}

/** 在子进程里读真装载器：`listAgents()` 只认 CARD.md 是普通文件的目录。 */
function loaderTemplateIds(runtimeDir) {
	const script = [
		`import { existsSync } from 'node:fs';`,
		`const cards = await import(${JSON.stringify(join(root, 'server/agent/cards.ts'))});`,
		`const agentsDir = ${JSON.stringify(join(runtimeDir, 'agents'))};`,
		'const list = await cards.listAgents();',
		// 环境卡可能是合成的（path 指向一个不存在的 CARD.md）：那不算 readCards 读到的模板。
		'const ids = list.filter((card) => existsSync(card.path) && card.path.startsWith(agentsDir)).map((card) => card.id).sort();',
		'process.stdout.write(JSON.stringify(ids));',
	].join('\n');
	const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
		env: cleanEnv({ PI_RUNTIME_DIR: runtimeDir, PI_MCP: '0', TMPDIR: '/tmp' }),
		encoding: 'utf8',
	});
	return JSON.parse(out.trim().split('\n').pop());
}

/* ------------------------------------------- ① 记忆目录 → 不红，也不计入模板 */

await ok('① 只有 memory/ 的记忆目录 → passed，templates=0（记忆目录不算模板）', () => {
	const runtime = tempRuntime('memory-only');
	const dir = writeMemoryDir(runtime, 'web-abc12345');
	const result = agentCard(runtime);
	assert(result.status === 'passed', `status 应该是 passed，实际 ${result.status}（${result.reason}）`);
	assert(result.exitCode === 0, `passed 的退出码应该是 0，实际 ${result.exitCode}`);
	assert(result.details?.templates === 0, `记忆目录不能算模板，实际 templates=${JSON.stringify(result.details?.templates)}`);
	assert(JSON.stringify(result.details?.problems ?? []) === '[]', `不该有问题：${JSON.stringify(result.details?.problems)}`);
	assert(!JSON.stringify(result.details).includes(dir), `details 里不该把记忆目录当问题列出来：${JSON.stringify(result.details)}`);
});

/* ---------------------------------- ② 记忆目录 + 好卡 → 只校验卡，不误伤 */

await ok('② 记忆目录 + 一张好卡 → passed，templates=1（记忆目录不冒充模板）', () => {
	const runtime = tempRuntime('memory-and-card');
	writeMemoryDir(runtime, 'web-def67890');
	writeCard(runtime, { id: 'probe-good', tools: ['read', 'grep'] });
	const result = agentCard(runtime);
	assert(result.status === 'passed', `status 应该是 passed，实际 ${result.status}（${result.reason}）`);
	assert(result.details?.templates === 1, `应该只算 1 张卡，实际 ${JSON.stringify(result.details?.templates)}`);
});

/* ------------------- ③ 反向：缺 CARD.md 的真模板（有 lineage.json）→ 必须红 */

await ok('③ 缺 CARD.md 但有 lineage.json 的真模板 → failed（不是「缺卡就放过」）', () => {
	const runtime = tempRuntime('template-no-card');
	const cardDir = join(runtime, 'agents', 'probe-broken');
	mkdirSync(cardDir, { recursive: true });
	// lineage.json 是模板目录的 sidecar（runtime/agents/base/lineage.json 就在 CARD.md 旁边）：
	// 有它说明这是一个模板目录，只是 CARD.md 丢了 —— 这是真坏，必须红。
	writeFileSync(join(cardDir, 'lineage.json'), JSON.stringify({ id: 'probe-broken', kind: 'domain', parent: 'base' }), 'utf8');
	const result = agentCard(runtime);
	assert(result.status === 'failed', `status 应该是 failed，实际 ${result.status}（${result.reason}）`);
	assert(result.exitCode === 1, `failed 的退出码应该是 1，实际 ${result.exitCode}`);
	const problems = JSON.stringify(result.details?.problems ?? []);
	assert(/probe-broken/.test(problems) && /目录存在但没有 CARD\.md/.test(problems), `明细要点名缺卡的模板：${problems}`);
});

/* ------------------------------ ④ 反向：空目录仍是坏卡（保留原判据） */

await ok('④ 空目录（既不是模板也不是记忆目录）→ failed（原判据不变）', () => {
	const runtime = tempRuntime('empty-dir');
	mkdirSync(join(runtime, 'agents', 'empty-card-dir'), { recursive: true });
	const result = agentCard(runtime);
	assert(result.status === 'failed', `status 应该是 failed，实际 ${result.status}（${result.reason}）`);
	assert(/目录存在但没有 CARD\.md/.test(JSON.stringify(result.details?.problems ?? [])), `明细要保留原判据：${JSON.stringify(result.details?.problems)}`);
});

/* ---------------------------- ⑤ 反向：卡里声明未注册工具仍红（口径没放宽） */

await ok('⑤ 好卡声明未注册工具 → failed（工具判据没被放宽）', () => {
	const runtime = tempRuntime('bad-tool');
	writeCard(runtime, { id: 'probe-bad', tools: ['read', 'no_such_probe_tool'] });
	const result = agentCard(runtime);
	assert(result.status === 'failed', `status 应该是 failed，实际 ${result.status}（${result.reason}）`);
	assert(/no_such_probe_tool/.test(JSON.stringify(result.details?.problems ?? [])), `明细要点名未注册工具：${JSON.stringify(result.details?.problems)}`);
});

/* ------------------------- ⑥ 结构坏仍红：CARD.md 是目录（读失败不当缺席） */

await ok('⑥ CARD.md 是目录 → failed（结构坏仍红）', () => {
	const runtime = tempRuntime('card-is-dir');
	mkdirSync(join(runtime, 'agents', 'probe-dir-card', 'CARD.md'), { recursive: true });
	const result = agentCard(runtime);
	assert(result.status === 'failed', `status 应该是 failed，实际 ${result.status}（${result.reason}）`);
	assert(/不是普通文件/.test(JSON.stringify(result.details?.problems ?? [])), `明细要说明 CARD.md 不是普通文件：${JSON.stringify(result.details?.problems)}`);
});

/* ------------------ ⑦ 判据与 readCards 一一对应：装载器读到的模板 == 本脚本的 templates */

await ok('⑦ 与 readCards() 一一对应：listAgents() 读到的模板数 == check-agent-card 的 templates', () => {
	const runtime = tempRuntime('loader-parity');
	writeMemoryDir(runtime, 'web-aaa11111');
	writeMemoryDir(runtime, 'web-bbb22222');
	writeCard(runtime, { id: 'probe-parity', tools: ['read'] });
	const result = agentCard(runtime);
	const loaderIds = loaderTemplateIds(runtime);
	assert(result.status === 'passed', `status 应该是 passed，实际 ${result.status}（${result.reason}）`);
	assert(
		result.details?.templates === loaderIds.length,
		`判据必须和 readCards 对齐：check 报 ${result.details?.templates} 张，readCards 读到 ${JSON.stringify(loaderIds)}`,
	);
	assert(JSON.stringify(loaderIds) === JSON.stringify(['probe-parity']), `记忆目录不该被读成模板：${JSON.stringify(loaderIds)}`);
});

/* ---------- ⑧ 正向：回收站 `.trash/`（点目录、无 CARD.md、里面有东西）→ 不红，也不算模板 */

await ok('⑧ agents/.trash/ 回收站（无 CARD.md、含删一半的东西）→ passed（回收站不是卡模板）', () => {
	const runtime = tempRuntime('trash-dir');
	// 回收站的真实形状：`trashCard()` 把整个卡目录搬到 `<agents>/.trash/<id>-<ts>`，
	// 而 `drainTrash()` 之前的半成品可能只剩 lineage.json / memory/（没有 CARD.md）。
	const trash = join(runtime, 'agents', '.trash');
	mkdirSync(join(trash, 'probe-orphan-1760000000000', 'memory'), { recursive: true });
	writeFileSync(join(trash, 'probe-orphan-1760000000000', 'lineage.json'), JSON.stringify({ id: 'probe-orphan' }), 'utf8');
	writeFileSync(join(trash, 'half-done'), 'CARD.md 已经搬走、剩下的半拉子\n', 'utf8');
	// 同夹具里一张好卡：既要证明 .trash 不红，也要证明没把卡校验一起关掉。
	writeCard(runtime, { id: 'probe-trash-ok', tools: ['read'] });
	const result = agentCard(runtime);
	assert(result.status === 'passed', `status 应该是 passed，实际 ${result.status}（${result.reason}）`);
	assert(result.exitCode === 0, `passed 的退出码应该是 0，实际 ${result.exitCode}`);
	assert(result.details?.templates === 1, `回收站不能算模板，应该只算 1 张卡，实际 ${JSON.stringify(result.details?.templates)}`);
	const problems = JSON.stringify(result.details?.problems ?? []);
	assert(problems === '[]', `回收站不该被当模板校验：${problems}`);
	assert(!problems.includes('.trash'), `明细里不该出现 .trash：${problems}`);
});

/* ---------- ⑨ 反向：普通目录（非点开头、无 CARD.md）仍须红，且点名它 */

await ok('⑨ 普通目录（非点开头）缺 CARD.md → 仍 failed 且点名（证明 ⑧ 没把检查器改瞎）', () => {
	// 夹具里故意不放 .trash：这条是纯粹的 b 用例，变异（去掉跳点目录那一行）时它必须依旧绿。
	const runtime = tempRuntime('plain-dir');
	const plain = join(runtime, 'agents', 'probe-plain-orphan');
	mkdirSync(plain, { recursive: true });
	writeFileSync(join(plain, 'stray.json'), '{"half": true}\n', 'utf8');
	const result = agentCard(runtime);
	assert(result.status === 'failed', `status 应该是 failed，实际 ${result.status}（${result.reason}）`);
	assert(result.exitCode === 1, `failed 的退出码应该是 1，实际 ${result.exitCode}`);
	const problems = JSON.stringify(result.details?.problems ?? []);
	assert(/probe-plain-orphan/.test(problems) && /目录存在但没有 CARD\.md/.test(problems), `明细要点名那个普通目录：${problems}`);
});

/* ---------- ⑩ 两条判据共存：同一夹具里 .trash 绿、普通目录红 */

await ok('⑩ 同一夹具：.trash + 普通目录都缺 CARD.md → 只点名普通目录（放过面精确到点目录）', () => {
	const runtime = tempRuntime('trash-and-plain');
	const trash = join(runtime, 'agents', '.trash');
	mkdirSync(join(trash, 'probe-orphan-1'), { recursive: true });
	writeFileSync(join(trash, 'probe-orphan-1', 'lineage.json'), '{"id":"probe-orphan"}\n', 'utf8');
	const plain = join(runtime, 'agents', 'probe-plain-orphan');
	mkdirSync(plain, { recursive: true });
	writeFileSync(join(plain, 'stray.json'), '{"half": true}\n', 'utf8');
	const result = agentCard(runtime);
	assert(result.status === 'failed', `普通目录在，就该是 failed：${result.status}（${result.reason}）`);
	const problems = JSON.stringify(result.details?.problems ?? []);
	assert(/probe-plain-orphan/.test(problems), `要点名普通目录：${problems}`);
	assert(!problems.includes('.trash'), `.trash 不该被点名（只跳过点目录这一条生效）：${problems}`);
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) console.error(`\ncard-templates check: ${failures.length} 项失败`);
const okLine = `card-templates check: ok (${passed}/${passed})`;
if (!failures.length) console.log(`\n${okLine}`);

await reportGate({
	name: 'check-agent-card-templates',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : okLine,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : okLine },
});
