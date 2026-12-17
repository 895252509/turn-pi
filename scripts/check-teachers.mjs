#!/usr/bin/env node
/**
 * 回归检查：「老师」基础设施（t-mxrhsgsa-9b62）。
 *
 *   node scripts/check-teachers.mjs [--json]
 *
 * 覆盖：
 *   A. teachers.json 默认值 / 严格保存校验（模型停用/隐藏、技能未安装、范围/长度）/
 *      损坏宽容 / 原子写 + 并发保存 / 删除 / perTurnLimit 0–5；
 *   B. teacher_list 未配置提示 / 启用老师字段 / 模型验证警告 / 剩余次数；
 *   C. teacher_consult 请求形状（固定顺序、只含约束+systemPrompt+SKILL.md+brief+图片；
 *      无 tools/codemode/MCP/历史/CARD/记忆/todo/hub 规则）、技能缺失可见警告、
 *      错误/额度扣减与退款、模型停用/隐藏后不可调用、调用日志字段/上限 200/清空/写失败不影响结果；
 *   D. 图片：cwd 越界/绝对越界/symlink 越界/非图片/过大/过多拒绝；视觉不支持报错；
 *      includeLatestUserImages（Session host 最近用户图片）与数量合并上限；
 *   E. Session 层每轮额度：普通 prompt 连续工具调用不重置、下一轮重置；
 *      hub 初始 goal / followUp / steer 边界重置；taskId 进调用日志；最近用户图片经 Session 注入。
 *
 * 全程临时 sandbox + faux provider + 模拟 completeSimple，不连网、不读真实 runtime、不要真实 key。
 */
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const sandbox = mkdtempSync(join(tmpdir(), 'turn-pi-teachers-'));
const runtimeDir = join(sandbox, 'runtime');
const workspace = join(sandbox, 'workspace');
const skillDir = join(runtimeDir, 'skillstore', 'market', 'skill-glass', 'abc123');
mkdirSync(join(skillDir, 'references'), { recursive: true });
mkdirSync(join(skillDir, 'scripts'), { recursive: true });
mkdirSync(join(workspace, 'sub'), { recursive: true });
mkdirSync(join(sandbox, 'sessions'), { recursive: true });
mkdirSync(join(sandbox, 'agent'), { recursive: true });
mkdirSync(join(sandbox, 'home'), { recursive: true });

writeFileSync(
	join(skillDir, 'SKILL.md'),
	[
		'---',
		'name: skill-glass',
		'description: 回归夹具技能',
		'---',
		'',
		'SKILL_GLASS_BODY_MARKER：只按材料逐项核对，不假设未读文件。',
		'',
	].join('\n'),
	'utf8',
);
writeFileSync(join(skillDir, 'references', 'reference.txt'), 'REFERENCE_SHOULD_NOT_BE_INJECTED\n', 'utf8');
writeFileSync(join(skillDir, 'scripts', 'run.sh'), 'SCRIPT_SHOULD_NOT_BE_INJECTED\n', 'utf8');
const skillsIndex = {
	version: 1,
	updatedAt: Date.now(),
	entries: [
		{
			name: 'skill-glass',
			source: { kind: 'market', id: 'fixture', url: 'https://example.invalid/skill-glass.git' },
			treeHash: 'a'.repeat(64),
			dir: skillDir,
			trust: 'audited',
			hasScripts: true,
			specFields: { description: '回归夹具技能' },
			installedAt: Date.now(),
			installedBy: 'owner',
			bytes: 256,
		},
	],
	selection: {
		mode: 'only',
		refs: [],
		policy: { onConflict: 'template-order', maxSkills: 30, unreviewed: 'manual-only' },
		updatedAt: Date.now(),
		updatedBy: 'owner',
	},
};
writeFileSync(join(runtimeDir, 'skills.json'), JSON.stringify(skillsIndex, null, 2), 'utf8');
writeFileSync(join(workspace, 'ok.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]));
writeFileSync(join(workspace, 'sub', 'pic.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7, 8]));
writeFileSync(join(workspace, 'notes.txt'), 'not an image', 'utf8');
writeFileSync(join(sandbox, 'outside.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9]));
writeFileSync(join(sandbox, 'hardlink-outside.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 8, 8, 8]));

// 所有路径/凭据必须在动态 import 之前就位（模块顶层会读 env）。
process.env.PI_RUNTIME_DIR = runtimeDir;
process.env.PI_TEACHERS_FILE = join(runtimeDir, 'teachers.json');
process.env.PI_TEACHERS_CALLS_FILE = join(runtimeDir, 'teachers-calls.jsonl');
process.env.PI_PROVIDER_CONFIG = join(runtimeDir, 'providers.json');
process.env.PI_SKILLS_FILE = join(runtimeDir, 'skills.json');
process.env.PI_SKILL_STORE = join(runtimeDir, 'skillstore');
process.env.PI_AGENT_DIR = join(sandbox, 'agent');
process.env.PI_AGENTS_DIR = join(runtimeDir, 'agents');
process.env.PI_MAIN_AGENT_DIR = join(runtimeDir, 'mainAgent');
process.env.PI_HUB_DIR = join(runtimeDir, 'hub');
process.env.PI_WAKES_DIR = join(runtimeDir, 'wakes');
process.env.PI_WORKSPACE = workspace;
process.env.PI_WORKSPACES_FILE = join(runtimeDir, 'workspaces.json');
process.env.PI_SESSION_DIR = join(sandbox, 'sessions');
process.env.PI_TOOLS_CACHE_FILE = join(sandbox, 'tools-cache.json');
process.env.PI_TOOL_AUDIT_FILE = join(sandbox, 'tool-audit.jsonl');
process.env.PI_ACCESS_TOKEN_FILE = join(sandbox, 'access-token');
process.env.PI_MCP = '0';
process.env.PI_OFFLINE = '1';
process.env.HOME = process.env.HOME || join(sandbox, 'home');
process.env.PI_PROVIDER = 'faux';
process.env.PI_MODEL = 'vision-1';
for (const key of [
	'OPENAI_API_KEY',
	'ANTHROPIC_API_KEY',
	'DEEPSEEK_API_KEY',
	'OPENCODE_API_KEY',
	'GEMINI_API_KEY',
	'PI_PROBE_KEY',
]) {
	if (!process.env[key]) process.env[key] = `sk-probe-${key.toLowerCase()}`;
}

const { reportGate } = await import('./lib/gate.mjs');
const { default: assert } = await import('node:assert/strict');
const teachers = await import(join(root, 'server/teachers.ts'));
const { TeacherTurnQuota } = await import(join(root, 'server/teacher-quota.ts'));
const { getRuntime, allowedRuntimeModels } = await import(join(root, 'server/model-runtime.ts'));
const skillsMod = await import(join(root, 'server/skills.ts'));
const { createCustomTools } = await import(join(root, 'server/custom-tools.ts'));
const { staticToolSpecs } = await import(join(root, 'server/tools.ts'));
const { Session } = await import(join(root, 'server/engine/session.ts'));
const { initWorkspaces, defaultWorkspace } = await import(join(root, 'server/workspaces.ts'));
const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import('@earendil-works/pi-ai');

const failures = [];
let passed = 0;
async function ok(name, fn) {
	try {
		await fn();
		passed += 1;
		console.log('ok  :', name);
	} catch (error) {
		failures.push(name);
		console.error('FAIL:', name);
		console.error('     ', error instanceof Error ? error.stack?.split('\n').slice(0, 3).join('\n       ') : String(error));
	}
}

/* ------------------------------ 夹具 / 工具函数 ------------------------------ */

const faux = fauxProvider({
	provider: 'faux',
	models: [
		{ id: 'vision-1', name: 'Vision One', input: ['text', 'image'], contextWindow: 128000, maxTokens: 8192, reasoning: true },
		{ id: 'text-1', name: 'Text One', input: ['text'], contextWindow: 128000, maxTokens: 8192, reasoning: false },
		{ id: 'hidden-1', name: 'Hidden One', input: ['text'], contextWindow: 128000, maxTokens: 8192, reasoning: false },
	],
});
const runtime = await getRuntime();
runtime.registerNativeProvider(faux.provider);
await runtime.setRuntimeApiKey('faux', 'dummy-faux-key');
await runtime.refresh({ allowNetwork: false }).catch(() => undefined);
await initWorkspaces();
writeFileSync(
	process.env.PI_TOOLS_CACHE_FILE,
	JSON.stringify({ version: 1, at: 1, agentDir: process.env.PI_AGENT_DIR, source: 'discovered', tools: staticToolSpecs() }),
	'utf8',
);

const PROVIDERS_CLEAN = { version: 1, providers: [], builtinOverrides: {} };
function writeProviderOverrides(overrides) {
	writeFileSync(
		process.env.PI_PROVIDER_CONFIG,
		JSON.stringify({ version: 1, providers: [], builtinOverrides: overrides }, null, 2),
		'utf8',
	);
}
function restoreSkillsIndex() {
	writeFileSync(process.env.PI_SKILLS_FILE, JSON.stringify(skillsIndex, null, 2), 'utf8');
}

function makeQuota(limit) {
	const quota = new TeacherTurnQuota();
	quota.beginTurn();
	const getLimit = async () => (limit === undefined ? (await teachers.readTeacherConfig()).perTurnLimit : limit);
	const port = {
		snapshot: async () => quota.snapshot(await getLimit()),
		reserve: async () => quota.reserve(await getLimit()),
		settle: async (reservation, success) => quota.settle(reservation, success, await getLimit()),
	};
	return { quota, port };
}

function makeHost(port, extra = {}) {
	return {
		chatId: 'check-teachers',
		sessionId: extra.sessionId ?? 'sess-teacher-test',
		cwd: workspace,
		emit() {},
		teacherQuota: port,
		...extra,
	};
}

function tool(host, name) {
	const found = createCustomTools(host).find((item) => item.name === name);
	assert.ok(found, `工具 ${name} 应已注册`);
	return found;
}
async function toolText(host, name, params = {}) {
	const result = await tool(host, name).execute('call', params);
	return result?.content?.map((block) => block.text).join('') ?? '';
}

const assistantReply = (text, usage = { input: 11, output: 22, cacheRead: 0, cacheWrite: 0, totalTokens: 33 }) => ({
	role: 'assistant',
	content: [{ type: 'text', text }],
	api: 'faux',
	provider: 'faux',
	model: 'vision-1',
	stopReason: 'stop',
	usage: { ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	timestamp: Date.now(),
});
function patchComplete(handler) {
	const original = runtime.completeSimple;
	runtime.completeSimple = handler;
	return () => {
		runtime.completeSimple = original;
	};
}

const VALID_TEACHER = {
	id: 'strict-reviewer',
	name: '严格评审老师',
	description: '只挑致命问题与可执行下一步',
	model: 'faux/vision-1',
	thinking: 'low',
	systemPrompt: 'TEACHER_PROMPT_MARKER：只基于材料评审，严格指出致命问题。',
	skills: ['skill-glass'],
	enabled: true,
	maxOutputTokens: 2048,
};

async function resetConfig() {
	writeFileSync(
		process.env.PI_TEACHERS_FILE,
		JSON.stringify({ version: 1, perTurnLimit: 2, teachers: [] }, null, 2) + '\n',
		'utf8',
	);
	writeProviderOverrides({});
	restoreSkillsIndex();
}

/* ------------------------------ A. 配置读写与校验 ------------------------------ */

await resetConfig();
writeFileSync(process.env.PI_TEACHERS_CALLS_FILE, '', 'utf8');

await ok('A1 默认配置：文件不存在 → version 1 / perTurnLimit 2 / teachers []', async () => {
	rmSync(process.env.PI_TEACHERS_FILE, { force: true });
	assert.deepEqual(await teachers.readTeacherConfig(), { version: 1, perTurnLimit: 2, teachers: [] });
});

await ok('A2 保存严格校验：名称/长度/模型存在与可见/技能已安装/范围/id/thinking', async () => {
	const bad = [
		[{ ...VALID_TEACHER, name: '   ' }, /名称/],
		[{ ...VALID_TEACHER, name: 'x'.repeat(121) }, /名称太长/],
		[{ ...VALID_TEACHER, description: 'x'.repeat(2001) }, /描述太长/],
		[{ ...VALID_TEACHER, systemPrompt: 'x'.repeat(20001) }, /系统提示词太长/],
		[{ ...VALID_TEACHER, model: 'no-slash' }, /模型格式/],
		[{ ...VALID_TEACHER, model: 'faux/nope-1' }, /模型不存在/],
		[{ ...VALID_TEACHER, skills: ['ghost-skill'] }, /技能未安装或不可用/],
		[{ ...VALID_TEACHER, skills: 'skill-glass' }, /skills 必须是/],
		[{ ...VALID_TEACHER, maxOutputTokens: 0 }, /最大输出/],
		[{ ...VALID_TEACHER, maxOutputTokens: 999999 }, /最大输出/],
		[{ ...VALID_TEACHER, maxOutputTokens: 12.5 }, /最大输出/],
		[{ ...VALID_TEACHER, thinking: 'bogus-level' }, /思考等级/],
		[{ ...VALID_TEACHER, id: 'Bad ID' }, /老师 ID/],
	];
	for (const [input, pattern] of bad) {
		await assert.rejects(() => teachers.saveTeacher(input), pattern);
	}
	assert.equal(existsSync(process.env.PI_TEACHERS_FILE), false, '全部非法保存都不应落盘');
});

await ok('A3 停用供应商 / 隐藏模型不可保存（allowedRuntimeModels + modelBlockedReason）', async () => {
	writeProviderOverrides({ faux: { disabledModels: ['hidden-1'] } });
	await assert.rejects(
		() => teachers.saveTeacher({ ...VALID_TEACHER, model: 'faux/hidden-1' }),
		/模型不可用.*隐藏/,
	);
	writeProviderOverrides({ faux: { enabled: false } });
	await assert.rejects(
		() => teachers.saveTeacher({ ...VALID_TEACHER, model: 'faux/vision-1' }),
		/模型不可用.*供应商已停用/,
	);
	const allowed = await allowedRuntimeModels();
	assert.equal(allowed.some((model) => model.provider === 'faux'), false, '停用后 allowedRuntimeModels 不含 faux');
	writeProviderOverrides({});
});

await ok('A4 合法保存：落盘结构/字段正确，不存密钥；更新不重复', async () => {
	const { teacher, config } = await teachers.saveTeacher(VALID_TEACHER);
	assert.equal(teacher.id, 'strict-reviewer');
	assert.equal(teacher.maxOutputTokens, 2048);
	assert.equal(config.perTurnLimit, 2);
	const rawText = readFileSync(process.env.PI_TEACHERS_FILE, 'utf8');
	const raw = JSON.parse(rawText);
	assert.equal(raw.version, 1);
	assert.equal(raw.perTurnLimit, 2);
	assert.equal(raw.teachers.length, 1);
	assert.equal(raw.teachers[0].name, '严格评审老师');
	assert.equal(raw.teachers[0].model, 'faux/vision-1');
	assert.deepEqual(raw.teachers[0].skills, ['skill-glass']);
	assert.equal(typeof raw.teachers[0].updatedAt, 'number');
	assert.equal(rawText.includes('dummy-faux-key'), false, '配置里不出现密钥');
	assert.equal(/"apiKey"|"apiKeyEnv"|"secret"/.test(rawText), false, '配置里没有密钥字段');
	// 非法更新不污染已有配置
	await assert.rejects(() => teachers.saveTeacher({ ...VALID_TEACHER, name: '' }), /名称/);
	assert.equal((await teachers.readTeacherConfig()).teachers[0].name, '严格评审老师');
	// 更新同名 id 不新增
	await teachers.saveTeacher({ ...VALID_TEACHER, description: '更新后的描述' });
	const after = await teachers.readTeacherConfig();
	assert.equal(after.teachers.length, 1);
	assert.equal(after.teachers[0].description, '更新后的描述');
	// 生成 id 唯一 + 默认 maxOutputTokens
	const created = await Promise.all(
		Array.from({ length: 5 }, (_, index) =>
			teachers.saveTeacher({
				name: `并发老师 ${index}`,
				model: 'faux/text-1',
				systemPrompt: 'x',
				skills: [],
			}),
		),
	);
	const ids = new Set(created.map((item) => item.teacher.id));
	assert.equal(ids.size, 5, '并发新建 id 唯一');
	for (const item of created) assert.equal(item.teacher.maxOutputTokens, teachers.DEFAULT_MAX_OUTPUT_TOKENS);
	const concurrent = await teachers.readTeacherConfig();
	assert.equal(concurrent.teachers.length, 6, '并发读-改-写不丢老师');
	assert.equal(JSON.parse(readFileSync(process.env.PI_TEACHERS_FILE, 'utf8')).teachers.length, 6);
	const tmpLeft = readdirSync(runtimeDir).filter((name) => name.includes('.tmp'));
	assert.deepEqual(tmpLeft, [], '原子写完成后不残留 tmp 文件');
	// 清理并发夹具，只留 strict-reviewer
	for (const item of created) await teachers.deleteTeacher(item.teacher.id);
	assert.equal((await teachers.readTeacherConfig()).teachers.length, 1);
});

await ok('A5 perTurnLimit：0–5 整数；非法值不落盘；删除老师', async () => {
	assert.equal((await teachers.updatePerTurnLimit(5)).perTurnLimit, 5);
	assert.equal((await teachers.readTeacherConfig()).perTurnLimit, 5);
	assert.equal((await teachers.updatePerTurnLimit(0)).perTurnLimit, 0);
	for (const bad of [-1, 6, 1.5, 'abc', null]) {
		await assert.rejects(() => teachers.updatePerTurnLimit(bad), /0–5/);
	}
	assert.equal((await teachers.readTeacherConfig()).perTurnLimit, 0, '非法更新不改盘');
	await teachers.updatePerTurnLimit(2);
	await assert.rejects(() => teachers.deleteTeacher('nope'), /老师不存在/);
	await teachers.deleteTeacher('strict-reviewer');
	assert.equal((await teachers.readTeacherConfig()).teachers.length, 0);
});

await ok('A6 读取宽容：坏 JSON / 非法老师跳过 / perTurnLimit 回退默认 / maxOutputTokens 回退', async () => {
	writeFileSync(process.env.PI_TEACHERS_FILE, '{ 坏 JSON', 'utf8');
	assert.deepEqual(await teachers.readTeacherConfig(), { version: 1, perTurnLimit: 2, teachers: [] });
	writeFileSync(
		process.env.PI_TEACHERS_FILE,
		JSON.stringify({
			version: 1,
			perTurnLimit: 99,
			teachers: [
				{ id: 'good-1', name: 'Good', model: 'faux/vision-1', systemPrompt: 'ok', skills: [], enabled: true, maxOutputTokens: 512 },
				{ id: 'BAD ID', name: 'Bad', model: 'faux/vision-1', systemPrompt: 'x', skills: [] },
				{ id: 'good-1', name: 'Duplicate', model: 'faux/vision-1', systemPrompt: 'x', skills: [] },
				{ id: 'bad-model', name: 'BadModel', model: 'no-slash', systemPrompt: 'x', skills: [] },
				{ id: 'bad-skills', name: 'BadSkills', model: 'faux/vision-1', systemPrompt: 'x', skills: 'nope' },
				{ id: 'good-3', name: 'Good3', model: 'faux/text-1', systemPrompt: 'x', skills: [], maxOutputTokens: 999999 },
			],
		}),
		'utf8',
	);
	const read = await teachers.readTeacherConfig();
	assert.equal(read.perTurnLimit, 2, '越界 perTurnLimit 回退 2');
	assert.deepEqual(read.teachers.map((item) => item.id), ['good-1', 'good-3']);
	assert.equal(read.teachers[1].maxOutputTokens, teachers.DEFAULT_MAX_OUTPUT_TOKENS);
	await resetConfig();
});

/* ------------------------------ B. teacher_list ------------------------------ */

await ok('B1 未配置老师：teacher_list 给出清晰提示 + 本轮剩余次数', async () => {
	const { port } = makeQuota();
	const host = makeHost(port);
	const out = await toolText(host, 'teacher_list');
	assert.match(out, /没有启用的老师/);
	assert.match(out, /剩余咨询次数：2\/2/);
});

await ok('B2 启用老师：列出 id/名称/描述/模型/视觉/技能数/预计注入 token 与剩余次数', async () => {
	await resetConfig();
	await teachers.saveTeacher(VALID_TEACHER);
	await teachers.saveTeacher({
		...VALID_TEACHER,
		id: 'off-teacher',
		name: '停用老师',
		enabled: false,
	});
	const { port } = makeQuota();
	const host = makeHost(port, { sessionId: 'sess-list' });
	const out = await toolText(host, 'teacher_list');
	assert.match(out, /剩余咨询次数：2\/2/);
	assert.match(out, /"id": "strict-reviewer"/);
	assert.match(out, /"name": "严格评审老师"/);
	assert.match(out, /"description": "只挑致命问题与可执行下一步"/);
	assert.match(out, /"model": "faux\/vision-1"/);
	assert.match(out, /"supportsImages": true/);
	assert.match(out, /"skillCount": 1/);
	assert.match(out, /"estimatedInjectedTokens": \d+/);
	assert.equal(out.includes('off-teacher'), false, '停用老师不在 teacher_list 里');
	await teachers.updatePerTurnLimit(0);
	const outZero = await toolText(host, 'teacher_list');
	assert.match(outZero, /已禁用/);
	assert.match(outZero, /剩余咨询次数：0\/0/);
	await teachers.updatePerTurnLimit(2);
});

/* ------------------------------ C. teacher_consult ------------------------------ */

await ok('C1 成功咨询：请求形状只含固定顺序块（平台→老师提示词→SKILL.md→brief），无 tools/历史/CARD/记忆', async () => {
	await resetConfig();
	await teachers.saveTeacher(VALID_TEACHER);
	const { port } = makeQuota();
	const host = makeHost(port, { sessionId: 'sess-consult', taskId: 't-teachers-log' });
	let captured = null;
	const restore = patchComplete(async (model, request, options) => {
		captured = { model, request, options };
		return assistantReply('TEACHER_OPINION_MARKER：致命问题在第 2 条。');
	});
	try {
		const out = await toolText(host, 'teacher_consult', {
			teacher: 'strict-reviewer',
			brief: 'BRIEF_MARKER：请评审这段实现。',
		});
		assert.match(out, /TEACHER_OPINION_MARKER/);
		assert.match(out, /本轮剩余咨询次数：1\/2（第 1 轮）/);
		assert.match(out, /自行验证/);
		assert.match(out, /以实际证据为准/);
		assert.equal(captured.model.provider, 'faux');
		assert.equal(captured.model.id, 'vision-1');
		assert.equal(captured.options.maxTokens, 2048);
		assert.equal(captured.options.reasoning, 'low');
		assert.match(String(captured.options.sessionId), /^pi-teacher-/);
		assert.equal('tools' in captured.options, false, 'completeSimple 选项里没有 tools');
		assert.equal('mcp' in captured.options, false, 'completeSimple 选项里没有 MCP');
		// 请求形状
		assert.deepEqual(Object.keys(captured.request), ['messages']);
		assert.equal(captured.request.messages.length, 1);
		const message = captured.request.messages[0];
		assert.equal(message.role, 'user');
		assert.ok(Array.isArray(message.content));
		assert.equal(message.content.length, 4, '平台约束 + 老师提示词 + 1 个技能 + brief');
		assert.equal(message.content[0].type, 'text');
		assert.equal(message.content[0].text, teachers.PLATFORM_CONSTRAINTS);
		const full = JSON.stringify(captured.request);
		const indexPlatform = full.indexOf('你是被一次性咨询的「老师」模型');
		const indexTeacher = full.indexOf('TEACHER_PROMPT_MARKER');
		const indexSkill = full.indexOf('SKILL_GLASS_BODY_MARKER');
		const indexBrief = full.indexOf('BRIEF_MARKER');
		assert.ok(indexPlatform >= 0 && indexPlatform < indexTeacher, '平台约束在老师提示词之前');
		assert.ok(indexTeacher < indexSkill, '老师提示词在技能正文之前');
		assert.ok(indexSkill < indexBrief, '技能正文在 brief 之前');
		assert.equal(full.includes('REFERENCE_SHOULD_NOT_BE_INJECTED'), false, '不加载 references');
		assert.equal(full.includes('SCRIPT_SHOULD_NOT_BE_INJECTED'), false, '不加载 scripts');
		assert.equal(full.includes('"role":"system"'), false, '没有 system 消息（不注入 CARD/记忆/规则）');
		assert.equal(/\b(tools|mcp|codemode|hub_report|hub_ask|todo)\b/.test(full), false, '请求里没有工具/CARD/hub/todo 注入');
		// 日志字段
		const calls = await teachers.readTeacherCalls();
		const record = calls.at(-1);
		assert.equal(record.teacherId, 'strict-reviewer');
		assert.equal(record.model, 'faux/vision-1');
		assert.equal(record.brief, 'BRIEF_MARKER：请评审这段实现。');
		assert.equal(record.ok, true);
		assert.match(record.output, /TEACHER_OPINION_MARKER/);
		assert.equal(record.sessionId, 'sess-consult');
		assert.equal(record.taskId, 't-teachers-log');
		assert.equal(record.imageCount, 0);
		assert.equal(typeof record.durationMs, 'number');
		assert.equal(typeof record.at, 'number');
		assert.equal(record.usage?.input, 11);
		assert.equal(record.usage?.output, 22);
		const rawLog = readFileSync(process.env.PI_TEACHERS_CALLS_FILE, 'utf8');
		assert.equal(rawLog.includes('dummy-faux-key'), false, '日志不含密钥');
	} finally {
		restore();
	}
});

await ok('C2 缺 brief / 不存在/停用老师报错并列出可用老师', async () => {
	await teachers.saveTeacher({ ...VALID_TEACHER, id: 'off-teacher', name: '停用老师', enabled: false });
	const { port } = makeQuota();
	const host = makeHost(port);
	await assert.rejects(() => tool(host, 'teacher_consult').execute('c', { teacher: 'strict-reviewer', brief: '  ' }), /brief/);
	await assert.rejects(
		() => tool(host, 'teacher_consult').execute('c', { teacher: 'ghost', brief: 'x' }),
		/老师不存在.*strict-reviewer/,
	);
	await assert.rejects(
		() => tool(host, 'teacher_consult').execute('c', { teacher: 'off-teacher', brief: 'x' }),
		/已停用.*strict-reviewer/,
	);
});

await ok('C3 模型被隐藏/停用后不可调用（不绕过 allowedRuntimeModels / modelBlockedReason）', async () => {
	const { port } = makeQuota();
	const host = makeHost(port);
	let called = 0;
	const restore = patchComplete(async () => {
		called += 1;
		return assistantReply('不应被调用');
	});
	try {
		writeProviderOverrides({ faux: { disabledModels: ['vision-1'] } });
		await assert.rejects(
			() => tool(host, 'teacher_consult').execute('c', { teacher: 'strict-reviewer', brief: '模型隐藏' }),
			/模型不可用.*隐藏/,
		);
		writeProviderOverrides({ faux: { enabled: false } });
		await assert.rejects(
			() => tool(host, 'teacher_consult').execute('c', { teacher: 'strict-reviewer', brief: '供应商停用' }),
			/模型不可用.*供应商已停用/,
		);
		assert.equal(called, 0, '模型不可用时不应发起 completeSimple');
		const quota = await port.snapshot();
		assert.equal(quota.used, 0, '模型校验失败不扣额度');
	} finally {
		writeProviderOverrides({});
		restore();
	}
});

await ok('C4 失败退款不扣额度；额度用完拒绝并带剩余次数；上限 0 禁用', async () => {
	await resetConfig();
	await teachers.saveTeacher(VALID_TEACHER);
	const { port, quota } = makeQuota();
	const host = makeHost(port);
	let calls = 0;
	let restore = patchComplete(async () => {
		calls += 1;
		throw new Error('模拟供应商炸了');
	});
	try {
		await assert.rejects(
			() => tool(host, 'teacher_consult').execute('c', { teacher: 'strict-reviewer', brief: '会失败' }),
			/老师调用失败.*模拟供应商炸了/,
		);
		assert.equal(calls, 1);
		assert.equal((await port.snapshot()).used, 0, '失败后额度退回');
		assert.equal((await port.snapshot()).remaining, 2);
		const failedLog = (await teachers.readTeacherCalls()).at(-1);
		assert.equal(failedLog.ok, false);
		assert.match(String(failedLog.error), /模拟供应商炸了/);
	} finally {
		restore();
	}
	restore = patchComplete(async () => {
		calls += 1;
		return assistantReply(`第 ${calls} 次意见`);
	});
	try {
		const first = await toolText(host, 'teacher_consult', { teacher: 'strict-reviewer', brief: 'ok 1' });
		assert.match(first, /本轮剩余咨询次数：1\/2/);
		const second = await toolText(host, 'teacher_consult', { teacher: 'strict-reviewer', brief: 'ok 2' });
		assert.match(second, /本轮剩余咨询次数：0\/2/);
		await assert.rejects(
			() => tool(host, 'teacher_consult').execute('c', { teacher: 'strict-reviewer', brief: 'ok 3' }),
			/已用完.*0\/2/,
		);
		assert.equal(calls, 3, '第三次在上限处被拒，不调用 completeSimple');
		assert.equal((await port.snapshot()).used, 2);
		assert.equal(quota.snapshot(2).remaining, 0);
	} finally {
		restore();
	}
	await teachers.updatePerTurnLimit(0);
	const { port: port0 } = makeQuota();
	const host0 = makeHost(port0);
	await assert.rejects(
		() => tool(host0, 'teacher_consult').execute('c', { teacher: 'strict-reviewer', brief: '禁用' }),
		/已禁用.*0\/0/,
	);
	await teachers.updatePerTurnLimit(2);
});

await ok('C5 缺失技能给出可见警告（不静默误用），其它技能正文仍注入', async () => {
	const { port } = makeQuota();
	const host = makeHost(port);
	writeFileSync(process.env.PI_SKILLS_FILE, JSON.stringify({ ...skillsIndex, entries: [] }, null, 2), 'utf8');
	let captured = null;
	const restore = patchComplete(async (_model, request) => {
		captured = request;
		return assistantReply('无技能意见');
	});
	try {
		const out = await toolText(host, 'teacher_consult', { teacher: 'strict-reviewer', brief: '缺技能' });
		assert.match(out, /技能警告/);
		assert.match(out, /skill-glass.*未注入/);
		assert.match(out, /无技能意见/);
		assert.equal(JSON.stringify(captured).includes('SKILL_GLASS_BODY_MARKER'), false, '缺失技能不注入正文');
	} finally {
		restore();
		restoreSkillsIndex();
	}
});

/* ------------------------------ D. 图片输入 ------------------------------ */

await ok('D1 imagePaths：cwd 内真实图片按顺序附着；视觉模型接受，日志记图片数', async () => {
	const { port } = makeQuota();
	const host = makeHost(port, { sessionId: 'sess-img' });
	let captured = null;
	const restore = patchComplete(async (_model, request) => {
		captured = request;
		return assistantReply('看过图片的意见');
	});
	try {
		const out = await toolText(host, 'teacher_consult', {
			teacher: 'strict-reviewer',
			brief: '带图 brief',
			imagePaths: ['ok.png', 'sub/pic.jpg'],
		});
		assert.match(out, /看过图片的意见/);
		const content = captured.messages[0].content;
		const imageBlocks = content.filter((block) => block.type === 'image');
		assert.equal(imageBlocks.length, 2);
		assert.equal(imageBlocks[0].mimeType, 'image/png');
		assert.equal(imageBlocks[1].mimeType, 'image/jpeg');
		assert.equal(content.at(-1).type, 'image', '图片位于上下文最后');
		assert.equal(content.at(-2).type, 'image');
		const log = (await teachers.readTeacherCalls()).at(-1);
		assert.equal(log.imageCount, 2);
	} finally {
		restore();
	}
});

await ok('D2 imagePaths：越界/绝对越界/symlink/非图片/不存在/过大/过多全部拒绝', async () => {
	// symlink 指向 cwd 外的图片
	const link = join(workspace, 'escape.png');
	try {
		symlinkSync(join(sandbox, 'outside.png'), link);
	} catch {
		/* 某些文件系统不支持 symlink；下面的用例仍尽量覆盖 */
	}
	writeFileSync(join(workspace, 'big.png'), Buffer.alloc(teachers.TEACHER_MAX_IMAGE_BYTES + 1, 0));
	const { port } = makeQuota();
	const host = makeHost(port);
	let called = 0;
	const restore = patchComplete(async () => {
		called += 1;
		return assistantReply('不应调用');
	});
	try {
		const cases = [
			[['../outside.png'], /超出会话 cwd/],
			[[join(sandbox, 'outside.png')], /超出会话 cwd/],
			[['sub/../../outside.png'], /超出会话 cwd/],
			[['escape.png'], /symlink|cwd/],
			[['notes.txt'], /不支持的图片类型/],
			[['missing.png'], /不存在/],
			[['big.png'], /过大/],
			[['ok.png', 'sub/pic.jpg', 'ok.png', 'sub/pic.jpg', 'ok.png'], /上限/],
			['ok.png', /imagePaths/],
		];
		for (const [imagePaths, pattern] of cases) {
			await assert.rejects(
				() => toolText(host, 'teacher_consult', { teacher: 'strict-reviewer', brief: '图片错误', imagePaths }),
				pattern,
			);
		}
		assert.equal(called, 0, '图片校验失败不应调用模型');
		const quota = await port.snapshot();
		assert.equal(quota.used, 0, '图片校验失败不扣额度');
		const log = (await teachers.readTeacherCalls()).at(-1);
		assert.equal(log.ok, false, '失败尝试也记错误日志');
	} finally {
		restore();
		rmSync(link, { force: true });
		rmSync(join(workspace, 'big.png'), { force: true });
	}
});

await ok('D3 文本模型不支持视觉 → 明确报错；includeLatestUserImages 走 host 最近用户图片', async () => {
	await resetConfig();
	await teachers.saveTeacher({ ...VALID_TEACHER, id: 'text-teacher', model: 'faux/text-1', thinking: undefined });
	await teachers.saveTeacher(VALID_TEACHER);
	let captured = null;
	const restore = patchComplete(async (_model, request) => {
		captured = request;
		return assistantReply('看图意见');
	});
	try {
		const { port } = makeQuota();
		const host = makeHost(port);
		await assert.rejects(
			() =>
				toolText(host, 'teacher_consult', {
					teacher: 'text-teacher',
					brief: '带图给文本模型',
					imagePaths: ['ok.png'],
				}),
			/不支持视觉/,
		);
		const pngBase64 = readFileSync(join(workspace, 'ok.png')).toString('base64');
		const hostLatest = makeHost(port, {
			latestUserImages: () => [{ type: 'image', data: pngBase64, mimeType: 'image/png' }],
		});
		port.snapshot; // keep reference
		// 新的一轮，避免消费上一轮被拒的额度状态（被拒也不扣，但明确重置）
		const out = await toolText(hostLatest, 'teacher_consult', {
			teacher: 'strict-reviewer',
			brief: '看用户上传图',
			includeLatestUserImages: true,
		});
		assert.match(out, /看图意见/);
		const imageBlocks = captured.messages[0].content.filter((block) => block.type === 'image');
		assert.equal(imageBlocks.length, 1);
		assert.equal(imageBlocks[0].mimeType, 'image/png');
		// 非法 mime 拒绝
		const hostBad = makeHost(port, {
			latestUserImages: () => [{ type: 'image', data: pngBase64, mimeType: 'application/pdf' }],
		});
		await assert.rejects(
			() =>
				toolText(hostBad, 'teacher_consult', {
					teacher: 'strict-reviewer',
					brief: '非法图片类型',
					includeLatestUserImages: true,
				}),
			/image\//,
		);
		// 图片总数合并上限
		const hostTooMany = makeHost(port, {
			latestUserImages: () =>
				[1, 2, 3].map(() => ({ type: 'image', data: pngBase64, mimeType: 'image/png' })),
		});
		await assert.rejects(
			() =>
				toolText(hostTooMany, 'teacher_consult', {
					teacher: 'strict-reviewer',
					brief: '超数量',
					includeLatestUserImages: true,
					imagePaths: ['ok.png', 'sub/pic.jpg'],
				}),
			/上限/,
		);
	} finally {
		restore();
	}
});

/* ------------------------------ C6. 日志上限/清空/失败隔离 ------------------------------ */

await ok('C6 调用日志最多 200 条、可清空；写日志失败不影响咨询结果', async () => {
	await teachers.clearTeacherCalls();
	for (let index = 0; index < 205; index += 1) {
		await teachers.appendTeacherCall({
			at: 1000 + index,
			sessionId: 's-loop',
			teacherId: 'strict-reviewer',
			model: 'faux/vision-1',
			brief: `brief-${index}`,
			ok: true,
			output: `out-${index}`,
			imageCount: 0,
			durationMs: 1,
		});
	}
	const calls = await teachers.readTeacherCalls();
	assert.equal(calls.length, 200);
	assert.equal(calls[0].brief, 'brief-5', '最旧 5 条被裁掉');
	assert.equal(calls.at(-1).brief, 'brief-204');
	await teachers.clearTeacherCalls();
	assert.deepEqual(await teachers.readTeacherCalls(), []);
	// 写日志失败：把日志路径换成目录（rename 到目录必然失败）
	const logPath = process.env.PI_TEACHERS_CALLS_FILE;
	rmSync(logPath, { force: true });
	mkdirSync(logPath, { recursive: true });
	const { port } = makeQuota();
	const host = makeHost(port);
	let captured = null;
	const restore = patchComplete(async (_model, request) => {
		captured = request;
		return assistantReply('日志写失败也要返回意见');
	});
	try {
		const out = await toolText(host, 'teacher_consult', { teacher: 'strict-reviewer', brief: '日志失败隔离' });
		assert.match(out, /日志写失败也要返回意见/);
		assert.ok(captured);
		assert.equal((await port.snapshot()).used, 1);
	} finally {
		restore();
		rmSync(logPath, { recursive: true, force: true });
		writeFileSync(logPath, '', 'utf8');
	}
});

/* ------------------------------ E. Session 每轮额度边界 ------------------------------ */

const fauxCompleteReply = (text) => assistantReply(text);
let sessionRestore = patchComplete(async () => fauxCompleteReply('SESSION_TEACHER_OPINION'));

await ok('E1 普通会话：同一轮连续工具调用共享额度，跨上限拒绝；下一条用户消息重置', async () => {
	await resetConfig();
	await teachers.saveTeacher(VALID_TEACHER);
	const chat = await Session.create({
		id: 'teachers-session',
		agentId: 'web-teachers',
		domain: 'general',
		model: 'faux/vision-1',
	});
	chat.on('error', () => undefined);
	try {
		const active = chat.stats().tools;
		assert.ok(active.includes('teacher_list'), '普通会话有 teacher_list');
		assert.ok(active.includes('teacher_consult'), '普通会话有 teacher_consult');
		const beforeCalls = (await teachers.readTeacherCalls()).length;
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall('teacher_consult', { teacher: 'strict-reviewer', brief: 'session-1a' })]),
			fauxAssistantMessage([fauxToolCall('teacher_consult', { teacher: 'strict-reviewer', brief: 'session-1b' })]),
			fauxAssistantMessage([fauxToolCall('teacher_consult', { teacher: 'strict-reviewer', brief: 'session-1c' })]),
			fauxAssistantMessage('第一轮结束'),
		]);
		await chat.prompt('第一轮用户消息');
		const quota1 = await chat.teacherQuotaSnapshot();
		assert.equal(quota1.turn, 1);
		assert.equal(quota1.used, 2, '同轮连续工具调用只成功 2 次（不重置）');
		assert.equal(quota1.remaining, 0);
		const callsAfterFirst = (await teachers.readTeacherCalls()).slice(beforeCalls);
		assert.deepEqual(
			callsAfterFirst.map((item) => item.brief),
			['session-1a', 'session-1b'],
			'第三次被上限拒绝，不进入调用日志',
		);
		const toolResults = (chat.session.messages ?? [])
			.filter((message) => message?.role === 'toolResult')
			.map((message) => JSON.stringify(message.content));
		assert.ok(
			toolResults.some((text) => /已用完/.test(text)),
			'第三次工具结果里能看到额度用完提示',
		);
		// 下一轮用户消息：额度重置，且仍能调用 teacher_list
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall('teacher_list', {})]),
			fauxAssistantMessage('第二轮结束'),
		]);
		await chat.prompt('第二轮用户消息');
		const quota2 = await chat.teacherQuotaSnapshot();
		assert.equal(quota2.turn, 2);
		assert.equal(quota2.used, 0);
		assert.equal(quota2.remaining, 2);
		// 普通会话的 steer / followUp 也被视为外部输入：重置新的一轮
		chat.busy = true;
		const originalSteer = chat.session.steer;
		const originalFollowUp = chat.session.followUp;
		chat.session.steer = async () => undefined;
		chat.session.followUp = async () => undefined;
		try {
			await chat.prompt('普通 steer', 'steer');
			const quotaSteer = await chat.teacherQuotaSnapshot();
			assert.equal(quotaSteer.turn, 3);
			assert.equal(quotaSteer.used, 0);
			await chat.prompt('普通 followUp', 'followUp');
			const quotaFollow = await chat.teacherQuotaSnapshot();
			assert.equal(quotaFollow.turn, 4);
		} finally {
			chat.session.steer = originalSteer;
			chat.session.followUp = originalFollowUp;
			chat.busy = false;
		}
	} finally {
		await chat.dispose('check');
	}
});

await ok('E2 Session 最近用户图片：includeLatestUserImages 可把图片送给视觉老师', async () => {
	await resetConfig();
	await teachers.saveTeacher(VALID_TEACHER);
	const chat = await Session.create({
		id: 'teachers-session-image',
		agentId: 'web-teachers',
		domain: 'general',
		model: 'faux/vision-1',
	});
	chat.on('error', () => undefined);
	const originalRestore = sessionRestore;
	let captured = null;
	sessionRestore = patchComplete(async (model, request) => {
		captured = { model, request };
		return fauxCompleteReply('SESSION_IMAGE_OPINION');
	});
	try {
		const pngBase64 = readFileSync(join(workspace, 'ok.png')).toString('base64');
		faux.setResponses([
			fauxAssistantMessage([
				fauxToolCall('teacher_consult', {
					teacher: 'strict-reviewer',
					brief: '看用户最近上传图',
					includeLatestUserImages: true,
				}),
			]),
			fauxAssistantMessage('收到'),
		]);
		await chat.prompt('这张图请老师看看', 'prompt', [{ type: 'image', data: pngBase64, mimeType: 'image/png' }]);
		assert.ok(captured, '老师调用确实发生');
		const images = captured.request.messages[0].content.filter((block) => block.type === 'image');
		assert.equal(images.length, 1, '最近用户图片被附到老师请求');
		assert.equal(images[0].mimeType, 'image/png');
		// 下一条不带图的用户消息：最近用户图片清空，再 include 也不带图
		let captured2 = null;
		sessionRestore();
		sessionRestore = patchComplete(async (_model, request) => {
			captured2 = request;
			return fauxCompleteReply('第二轮无图');
		});
		faux.setResponses([
			fauxAssistantMessage([
				fauxToolCall('teacher_consult', {
					teacher: 'strict-reviewer',
					brief: '第二轮最近图',
					includeLatestUserImages: true,
				}),
			]),
			fauxAssistantMessage('收到'),
		]);
		await chat.prompt('这条消息没有图片');
		assert.ok(captured2);
		assert.equal(
			captured2.messages[0].content.filter((block) => block.type === 'image').length,
			0,
			'最新一条用户消息没有图时不附旧图',
		);
	} finally {
		await chat.dispose('check');
		sessionRestore();
		sessionRestore = originalRestore;
	}
});

await ok('E3 hub 班次：初始 goal / followUp / steer 都是外部输入，重置额度；taskId 进调用日志', async () => {
	await resetConfig();
	await teachers.saveTeacher(VALID_TEACHER);
	const chat = await Session.create({
		id: 'teachers-hub-session',
		agentId: 'web-teachers-hub',
		domain: 'general',
		model: 'faux/vision-1',
		hub: { taskId: 't-teachers-hub', parentSessionId: 'parent-session', depth: 1 },
	});
	chat.on('error', () => undefined);
	try {
		const active = chat.stats().tools;
		assert.ok(active.includes('teacher_list') && active.includes('teacher_consult'), '班次会话也有老师工具');
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall('teacher_consult', { teacher: 'strict-reviewer', brief: 'hub-goal-consult' })]),
			fauxAssistantMessage('hub goal done'),
		]);
		await chat.prompt('hub 初始 goal');
		const quota1 = await chat.teacherQuotaSnapshot();
		assert.equal(quota1.turn, 1);
		assert.equal(quota1.used, 1);
		assert.equal(quota1.remaining, 1);
		const log = (await teachers.readTeacherCalls()).at(-1);
		assert.equal(log.taskId, 't-teachers-hub');
		assert.equal(log.brief, 'hub-goal-consult');
		// hub_send 忙时走 followUp：外部输入开启新轮
		chat.busy = true;
		const originalFollowUp = chat.session.followUp;
		const originalSteer = chat.session.steer;
		let followText = '';
		let steerText = '';
		chat.session.followUp = async (text) => {
			followText = text;
		};
		chat.session.steer = async (text) => {
			steerText = text;
		};
		try {
			await chat.prompt('hub_send followUp', 'followUp');
			const quotaFollow = await chat.teacherQuotaSnapshot();
			assert.equal(followText, 'hub_send followUp');
			assert.equal(quotaFollow.turn, 2);
			assert.equal(quotaFollow.used, 0);
			assert.equal(quotaFollow.remaining, 2);
			// 再消费一次，然后验证 steer 也重置
			chat.busy = false;
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall('teacher_consult', { teacher: 'strict-reviewer', brief: 'hub-second-consult' })]),
				fauxAssistantMessage('hub second done'),
			]);
			await chat.prompt('hub 第二个 prompt');
			const quota2 = await chat.teacherQuotaSnapshot();
			assert.equal(quota2.turn, 3);
			assert.equal(quota2.used, 1);
			chat.busy = true;
			await chat.prompt('hub_answer steer', 'steer');
			const quotaSteer = await chat.teacherQuotaSnapshot();
			assert.equal(steerText, 'hub_answer steer');
			assert.equal(quotaSteer.turn, 4);
			assert.equal(quotaSteer.used, 0);
			assert.equal(quotaSteer.remaining, 2);
		} finally {
			chat.session.followUp = originalFollowUp;
			chat.session.steer = originalSteer;
			chat.busy = false;
		}
	} finally {
		await chat.dispose('check');
	}
});

// 恢复 completeSimple，避免影响后续（本脚本没有后续，但保持干净）
sessionRestore?.();

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\ncheck-teachers: ${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-teachers',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `check-teachers: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `check-teachers: ok (${passed}/${passed})` },
});
