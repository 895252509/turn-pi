/**
 * 重构行为冻结基线：同一批卡在同一环境下装配出的「可观测结果」必须逐项不变。
 *
 *   node scripts/check-refactor-golden.mjs            # 与基线比对
 *   node scripts/check-refactor-golden.mjs --record   # 重新录制基线（会覆盖 fixture）
 *   node scripts/check-refactor-golden.mjs --self-check  # 只验证同一实现两次跑结果一致
 *
 * 为什么需要它：这次重构是「搬家 + 收口」，不是改行为。单测覆盖不到装配的整体形状，
 * 而 `systemPrompt` 的哈希能捕捉段、技能、CARD 正文的任何变化；`specHash` + `omitted`
 * 能捕捉工具集与审计口径的变化。
 *
 * 录制口径（写进 fixture，比对时逐项相等）：
 *   - 环境卡 / domain 卡 / orchestrator 卡 / 班次会话 / 预览
 *   - tools[]（生效工具）、systemPrompt sha256、specHash、omitted[{name,reason}]
 *
 * 没有模型运行时时**跳过并打印原因**（与 check-assembly 一致），不装作通过。
 * 运行会写临时的 runtime/、sessions/，不碰仓库里的 runtime/。
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const fixturePath = join(root, 'scripts/fixtures/assembly-golden.json');
const record = process.argv.includes('--record');
const selfCheck = process.argv.includes('--self-check');

// 固定路径：system prompt 会带 workspace 路径，用固定名字才能跨机器比对。
const BASE = '/tmp/pi-golden';
const WORKSPACE = join(BASE, 'workspace');
const SESSIONS = join(BASE, 'sessions');
const RUNTIME = join(BASE, 'runtime');
const AGENT = join(BASE, 'agent');
const AUDIT = join(BASE, 'tool-audit.jsonl');

process.env.PI_SESSION_DIR = SESSIONS;
process.env.PI_RUNTIME_DIR = RUNTIME;
process.env.PI_AGENT_DIR = AGENT;
process.env.PI_TOOL_AUDIT_FILE = AUDIT;
process.env.PI_TOOLS_CACHE_FILE = join(BASE, 'tools-cache.json');
process.env.PI_MCP = '0';

await rm(BASE, { recursive: true, force: true });
await mkdir(WORKSPACE, { recursive: true });
await mkdir(SESSIONS, { recursive: true });
await mkdir(RUNTIME, { recursive: true });
await mkdir(AGENT, { recursive: true });
process.chdir(WORKSPACE);

// 工具注册表钉死：发现段要么走磁盘缓存、要么现发现，结果依赖时序与扩展目录。
// golden 只验证装配，不验证发现；写入一份固定缓存，让 registrySource 恒为 discovered。
{
	const { staticToolSpecs } = await import(join(root, 'server/tools.ts'));
	await writeFile(
		join(BASE, 'tools-cache.json'),
		JSON.stringify({ version: 1, at: 1, agentDir: AGENT, source: 'discovered', tools: staticToolSpecs() }),
	);
}

function sha(text) {
	return createHash('sha256').update(String(text)).digest('hex');
}

function sorted(values) {
	return [...values].sort();
}

let Session;
let previewAgent;
let ensureWorkspaceForCwd;
let workspaceId;
try {
	({ Session } = await import(join(root, 'server/engine/session.ts')));
	({ previewAgent } = await import(join(root, 'server/agents.ts')));
	({ ensureWorkspaceForCwd } = await import(join(root, 'server/workspaces.ts')));
	const workspace = await ensureWorkspaceForCwd(WORKSPACE);
	workspaceId = workspace?.id;
	if (!workspaceId) throw new Error('临时工作区登记失败');
} catch (error) {
	// 跳过只覆盖「环境不具备」：模型运行时/工作区不可用。
	// 脚本自身的 bug（未定义标识符、类型错误）必须红，不能被当成 skip ——
	// 2026-11-21 就是这样把 `let Chat` 改名漏掉的 ReferenceError 藏了一整天。
	if (error instanceof ReferenceError || error instanceof TypeError) {
		console.error('检查脚本自身有错（不是环境问题）：' + (error instanceof Error ? error.stack : String(error)));
		await reportGate({
			name: 'check-refactor-golden',
			status: 'failed',
			reason: '检查脚本自身有错（不是环境问题）：' + (error instanceof Error ? error.message : String(error)),
			exitCode: 1,
			details: { stage: 'setup', errorName: error instanceof Error ? error.name : typeof error },
		});
	}
	console.log(`跳过：模型运行时或工作区不可用（${error instanceof Error ? error.message : String(error)}）`);
	// 环境不具备 → skipped，退出码与原来一样是 0。
	await reportGate({
		name: 'check-refactor-golden',
		status: 'skipped',
		reason: `跳过：模型运行时或工作区不可用（${error instanceof Error ? error.message : String(error)}）`,
		exitCode: 0,
		details: { stage: 'setup' },
	});
}

const domainCard = {
	id: 'golden-domain',
	kind: 'domain',
	domain: 'general',
	description: 'golden',
	tools: ['read', 'grep', 'write', 'hub_memory', 'no_such_tool'],
	skills: [],
	prompt: 'GOLDEN DOMAIN PROMPT：这段正文必须逐字出现在 system prompt 里。',
	maxActive: 1,
};
const orchestratorCard = {
	id: 'golden-orchestrator',
	kind: 'orchestrator',
	domain: 'general',
	description: 'golden',
	tools: ['read', 'hub_ask', 'hub_report', 'hub_say'],
	skills: [],
	prompt: 'GOLDEN ORCHESTRATOR PROMPT',
	maxActive: 1,
};

const cases = [
	{ name: 'environment', card: undefined },
	{ name: 'domain', card: domainCard },
	{ name: 'orchestrator', card: orchestratorCard },
	{ name: 'task', card: domainCard, hub: { taskId: 't-golden-0001', parentSessionId: 'parent-golden', depth: 1 } },
];

async function readAudit(sessionId) {
	let raw = '';
	try {
		raw = await readFile(AUDIT, 'utf8');
	} catch {
		return undefined;
	}
	const lines = raw.split('\n').filter(Boolean);
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		try {
			const entry = JSON.parse(lines[i]);
			if (entry.chatId === sessionId || entry.sessionId === sessionId) return entry;
		} catch {
			/* 坏行跳过 */
		}
	}
	return undefined;
}

let seq = 0;
async function runCase(spec) {
	seq += 1;
	const id = `golden-${spec.name}`;
	const chat = await Session.create({
		id,
		agentId: spec.card?.id ?? 'web-golden',
		domain: spec.card?.domain ?? 'general',
		workspaceId,
		card: spec.card,
		...(spec.hub ? { hub: spec.hub } : {}),
	});
	try {
		const audit = await readAudit(id);
		return {
			tools: sorted(chat.stats().tools ?? []),
			systemSha: sha(chat.systemPromptText()),
			specHash: audit?.specHash ?? null,
			omitted: (audit?.omitted ?? []).map((item) => `${item.name}:${item.reason}`).sort(),
		};
	} finally {
		chat.dispose('golden');
	}
}

async function runPreview() {
	const preview = await previewAgent(domainCard, {});
	return {
		activeTools: sorted(preview.activeTools),
		systemSha: sha(preview.system),
		sections: preview.sections.map((section) => section.name).sort(),
		omitted: (preview.omitted ?? []).map((item) => `${item.name}:${item.reason}`).sort(),
	};
}

const observed = {};
const unstable = [];
for (const spec of cases) {
	const first = await runCase(spec);
	const second = await runCase(spec);
	if (JSON.stringify(first) !== JSON.stringify(second)) unstable.push(`${spec.name} 两次装配结果不一致`);
	observed[spec.name] = first;
}
const previewFirst = await runPreview();
const previewSecond = await runPreview();
if (JSON.stringify(previewFirst) !== JSON.stringify(previewSecond)) unstable.push('preview 两次装配结果不一致');
observed.preview = previewFirst;

if (unstable.length) {
	console.error('基线不稳定，无法作为回归依据：');
	for (const item of unstable) console.error(`  - ${item}`);
	await reportGate({
		name: 'check-refactor-golden',
		status: 'failed',
		reason: '基线不稳定，无法作为回归依据',
		exitCode: 1,
		details: { unstable },
	});
}
if (selfCheck) {
	const okLine = `自检通过：${cases.length + 1} 个装配结果两次一致`;
	console.log(okLine);
	await reportGate({
		name: 'check-refactor-golden',
		status: 'passed',
		reason: okLine,
		exitCode: 0,
		details: { cases: cases.length + 1, mode: 'self-check' },
	});
}

if (record) {
	await mkdir(join(root, 'scripts/fixtures'), { recursive: true });
	const fixture = { version: 1, workspace: WORKSPACE, note: '由 scripts/check-refactor-golden.mjs --record 生成', cases: observed };
	await writeFile(fixturePath, `${JSON.stringify(fixture, null, '\t')}\n`, 'utf8');
	const okLine = `已录制基线：${fixturePath}`;
	console.log(okLine);
	await reportGate({
		name: 'check-refactor-golden',
		status: 'passed',
		reason: okLine,
		exitCode: 0,
		details: { cases: Object.keys(observed).length, mode: 'record' },
	});
}

let fixture;
try {
	fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
} catch {
	console.error(`没有基线文件：${fixturePath}\n先跑 node scripts/check-refactor-golden.mjs --record`);
	await reportGate({
		name: 'check-refactor-golden',
		status: 'failed',
		reason: `没有基线文件：${fixturePath}`,
		exitCode: 1,
		details: { fixturePath },
	});
}

const problems = [];
for (const [name, expected] of Object.entries(fixture.cases ?? {})) {
	const actual = observed[name];
	if (!actual) {
		problems.push(`${name}：基线有这一项，本次没有`);
		continue;
	}
	for (const key of Object.keys(expected)) {
		const a = JSON.stringify(actual[key]);
		const b = JSON.stringify(expected[key]);
		if (a !== b) {
			const hint = name === 'preview' ? '（预览在 S2 会有预期变化：确认后 --record 更新）' : '';
			problems.push(`${name}.${key} 变了${hint}\n      基线 ${b}\n      实际 ${a}`);
		}
	}
}
for (const name of Object.keys(observed)) {
	if (!fixture.cases?.[name]) problems.push(`${name}：本次新增的装配用例，基线里没有`);
}

if (problems.length) {
	console.error(`行为冻结基线不一致（${problems.length} 项）：`);
	for (const problem of problems) console.error(`  - ${problem}`);
}
const okLine = `行为冻结基线一致（${Object.keys(observed).length} 个用例）`;
if (!problems.length) console.log(okLine);

await reportGate({
	name: 'check-refactor-golden',
	status: problems.length ? 'failed' : 'passed',
	reason: problems.length ? `行为冻结基线不一致（${problems.length} 项）` : okLine,
	exitCode: problems.length ? 1 : 0,
	details: { cases: Object.keys(observed).length, problems },
});
