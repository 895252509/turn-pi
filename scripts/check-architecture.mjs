/**
 * 重构边界检查：把 docs/known-issues.md 的六条硬规则变成可执行断言。
 *
 *   node scripts/check-architecture.mjs            # 检查 server/
 *   node scripts/check-architecture.mjs --verbose  # 打印每条规则的扫描范围
 *
 * 为什么需要它：这次重构的收益是「加东西只改一处」，而收益只在边界被守住时成立。
 * 靠 review 记不住六条规则；靠脚本可以。规则编号与文档一一对应（R1–R6）。
 *
 * 注意：这是**纯静态扫描**，不建会话、不读 runtime/，CI 里没有模型也能跑。
 * 退出码：有违规 → 1。
 */
import { readFile, readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const serverDir = join(root, 'server');
const verbose = process.argv.includes('--verbose');

const failures = [];
const checks = [];
function ok(name, detail) {
	checks.push(name);
	if (verbose) console.log(`  ✓ ${name}${detail ? `（${detail}）` : ''}`);
}
function bad(rule, file, detail) {
	failures.push(`${rule} ${file}${detail ? ` —— ${detail}` : ''}`);
}

async function walk(dir) {
	const out = [];
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		if (entry.name === 'node_modules') continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...(await walk(full)));
		else if (entry.name.endsWith('.ts')) out.push(full);
	}
	return out;
}

const files = (await walk(serverDir)).sort();
const source = new Map();
const code = new Map();
for (const file of files) {
	const text = await readFile(file, 'utf8');
	source.set(file, text);
	// 注释里提到符号名不算调用：扫描前保留换行地抹掉注释，行号才对得上。
	code.set(file, text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:])\/\/.*$/gm, '$1'));
}
const rel = (file) => relative(root, file).replaceAll('\\', '/');

/** 取出一个文件里所有 `from './x.ts'` / `import('./x.ts')` 的目标。 */
function localImports(text) {
	const out = [];
	const re = /(?:from\s+|import\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
	let match;
	while ((match = re.exec(text))) out.push(match[1]);
	return out;
}

function lineOf(text, index) {
	return text.slice(0, index).split('\n').length;
}

// ── R1：L0 叶子不得 import 任何其它 server 模块 ─────────────────────────────
// 例外：providers.ts ⇄ model-runtime.ts 的共享配置/状态统一走 provider-config.ts，
// 所以 model-runtime 只允许依赖 provider-config，provider-config 只允许依赖 paths。
{
	const leaves = ['paths.ts', 'agent-defaults.ts', 'agent/types.ts'];
	for (const name of leaves) {
		const file = join(serverDir, name);
		const text = source.get(file);
		if (!text) {
			bad('R1', rel(file), '叶子模块不存在（重构尚未到位）');
			continue;
		}
		const imports = localImports(text);
		if (imports.length) bad('R1', rel(file), `叶子模块 import 了 ${imports.join(', ')}`);
	}
	const modelRuntime = source.get(join(serverDir, 'model-runtime.ts'));
	const modelImports = localImports(modelRuntime ?? '').filter((spec) => spec !== './provider-config.ts');
	if (modelImports.length) bad('R1', 'server/model-runtime.ts', `只允许依赖 provider-config.ts，实际 import 了 ${modelImports.join(', ')}`);
	const providerConfig = source.get(join(serverDir, 'provider-config.ts'));
	if (!providerConfig) bad('R1', 'server/provider-config.ts', '共享配置模块不存在');
	else {
		const configImports = localImports(providerConfig).filter((spec) => spec !== './paths.ts');
		if (configImports.length) bad('R1', 'server/provider-config.ts', `只允许依赖 paths.ts，实际 import 了 ${configImports.join(', ')}`);
	}
	ok('R1 L0 叶子不依赖其它 server 模块（model-runtime ⇄ providers 经 provider-config 解环）');
}

// ── R2：hub/* 不得 import chat/* / agents.ts ────────────────────────────────
{
	const hubFiles = files.filter((file) => rel(file).startsWith('server/hub/'));
	let violated = 0;
	for (const file of hubFiles) {
		const text = source.get(file);
		for (const spec of localImports(text)) {
			if (/(^|\/)chat(\/|\.ts)|(^|\/)agents\.ts/.test(spec)) {
				bad('R2', rel(file), `import 了 ${spec}`);
				violated += 1;
			}
		}
	}
	if (!violated) ok('R2 hub 不依赖 chat / agents');
}

// ── R3：chat 与 agents 互不 import（静态或动态） ─────────────────────────────
{
	for (const [from, to] of [
		['engine/session.ts', /(^|\/)agents\.ts/],
		['agents.ts', /(^|\/)engine\/session\.ts/],
	]) {
		const text = source.get(join(serverDir, from));
		if (!text) continue;
		for (const spec of localImports(text)) {
			if (to.test(spec)) bad('R3', `server/${from}`, `import 了 ${spec}`);
		}
	}
	ok('R3 chat ⇄ agents 无依赖');
}

// ── R4：createAgentSession 只允许出现在 agent-assembly.ts ───────────────────
{
	const allowed = new Set(['server/agent-assembly.ts']);
	const hits = [];
	for (const file of files) {
		const text = code.get(file);
		const re = /createAgentSession\s*\(/g;
		let match;
		while ((match = re.exec(text))) {
			hits.push({ file: rel(file), line: lineOf(text, match.index) });
		}
	}
	const outside = hits.filter((hit) => !allowed.has(hit.file));
	for (const hit of outside) bad('R4', hit.file, `第 ${hit.line} 行创建会话（只允许 agent-assembly.ts）`);
	if (!hits.some((hit) => allowed.has(hit.file))) bad('R4', 'server/agent-assembly.ts', '装配模块还不存在');
	ok('R4 会话创建只有一个装配点', `${hits.length} 处`);
}

// ── R5：能力规则与 facts 字面量只允许在 capabilities.ts ─────────────────────
{
	const allowed = new Set(['server/capabilities.ts', 'server/tools.ts']);
	const forbidden = [/applyToolFacts\s*\(/g, /resolveToolSelection\s*\(/g];
	for (const file of files) {
		if (allowed.has(rel(file))) continue;
		const text = code.get(file);
		for (const re of forbidden) {
			let match;
			while ((match = re.exec(text))) {
				bad('R5', rel(file), `第 ${lineOf(text, match.index)} 行直接调用 ${match[0].trim()}`);
			}
		}
	}
	ok('R5 能力解析只有一个入口');
}

// ── R6：路径只允许 paths.ts 计算 ────────────────────────────────────────────
{
	for (const file of files) {
		if (rel(file) === 'server/paths.ts') continue;
		const text = code.get(file);
		let index = text.indexOf('import.meta.dirname');
		while (index !== -1) {
			bad('R6', rel(file), `第 ${lineOf(text, index)} 行自行计算路径（应走 paths.ts）`);
			index = text.indexOf('import.meta.dirname', index + 1);
		}
	}
	const paths = source.get(join(serverDir, 'paths.ts'));
	if (!paths) bad('R6', 'server/paths.ts', '路径模块不存在');
	else {
		for (const name of ['RUNTIME_DIR', 'SESSION_DIR', 'AGENT_DIR', 'AGENTS_DIR', 'HUB_DIR']) {
			if (!paths.includes(name)) bad('R6', 'server/paths.ts', `缺少导出 ${name}`);
		}
	}
	ok('R6 路径只在 paths.ts 计算');
}

// ── R7：chat 不得 import hub（会话层不认识任务/收件箱/记忆） ─────────────────
{
	// 判定在 hub，接线在 engine/wire.ts；chat 只留注入的动词与数据钩子。
	const chatFiles = files.filter((file) => rel(file) === 'server/engine/session.ts' || rel(file).startsWith('server/chat/'));
	let violated = 0;
	for (const file of chatFiles) {
		for (const spec of localImports(source.get(file))) {
			if (/(^|\/)hub(\/|\.ts)/.test(spec)) {
				bad('R7', rel(file), `import 了 ${spec}（应改为注入，见 server/engine/wire.ts）`);
				violated += 1;
			}
		}
	}
	if (!violated) ok('R7 chat 不依赖 hub');
}

// ── R8：会话只能从 engine 造（Chat.create 已消失） ──────────────────────────
{
	const hits = [];
	for (const file of files) {
		if (rel(file).startsWith('server/engine/')) continue;
		const text = code.get(file);
		for (const re of [/\bSession\.create\s*\(/g, /\bnew Session\s*\(/g, /\bChat\.create\s*\(/g]) {
			let match;
			while ((match = re.exec(text))) hits.push(`${rel(file)}:${lineOf(text, match.index)}`);
		}
	}
	for (const hit of hits) bad('R8', hit, '会话只能在 engine/ 里创建（start/open）');
	if (!hits.length) ok('R8 会话只从 engine 创建');
}

// ── 结果 ───────────────────────────────────────────────────────────────────
if (failures.length) {
	console.error(`\n架构检查失败（${failures.length} 项）：`);
	for (const failure of failures) console.error(`  - ${failure}`);
}

await reportGate({
	name: 'check-architecture',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项架构规则不通过` : `架构检查通过（${checks.length} 条规则，${files.length} 个文件）`,
	exitCode: failures.length ? 1 : 0,
	details: { checks: checks.length, failures },
	human: { stdout: failures.length ? '' : `架构检查通过（${checks.length} 条规则，${files.length} 个文件）` },
});
