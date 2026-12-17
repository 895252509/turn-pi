#!/usr/bin/env node
/**
 * 回归检查：新 fork 岗位在代码交付任务开工时按需读取已审核的 `pr-delivery` 正文。
 *
 *   node scripts/check-delivery-skill.mjs
 *
 * 覆盖：
 *   ① 历史卡（有 parent/forkedAt、无新卡级引用）不自动注入；新 fork（base / 已 fork 卡再 fork）
 *      写 `deliverySkill: pr-delivery`，原 skills 顺序 / 配置 / 模型 / 权限不变；
 *   ② 真实 spawnTask/launchTask 装配：git 开发任务首条提示带完整已审核正文（不是只列名称），
 *      同一卡复用、goal 已含正文时去重；
 *   ③ 非交付不注入：普通聊天/无任务、internal 压缩、shared 交付；
 *   ④ 缺失 / 内容变化后未重审 / unreviewed / blocked / 手动限定（disable-model-invocation）
 *      都不注入正文，并给出可区分提示；既有手动机制（技能组合路径）不变；
 *   ⑤ 仅认本仓 auditSkill 正常流程的 owner+treeHash 记录：无记录/空数组/错版本/非 owner 不注入；
 *      真实沙箱安装→审核→开工→内容修改后停止的闭环；
 *      索引与装配统一用 Pi 同源 frontmatter 解析：行尾注释手动限定、错误 YAML 不注入，正常放行；
 *      交付装配另要求完整闭合的 frontmatter、匹配的 name 与非空有效 description：
 *      缺结束/起始标记、缺 name/description（不靠目录名/旧索引补缺）即使用残缺文件本身生成 owner 审核记录也不注入；
 *   ⑥ 普通 save/create 不能在旧卡/主脑/普通新建卡上写 deliverySkill，仅 fork 写入；保存已 fork 卡保留标识；
 *   ⑦ 注入路径只读：不写 skills.json、不自动批准/改 trust、不改卡/全局策略、不执行技能脚本；
 *   ⑧ 仅明确派单交付信号才按代码交付注入：默认推断（Git 工作区有写工具）仍走原工作流但不自动注入；
 *      显式 git / 复用 / 二次 fork / 排队场景保留；不按 goal 文本关键词猜；
 *   ⑨ 用仓库真实 pr-delivery 正文与实际 develop/merge 阶段提示联合回归分阶段口径。
 *
 * 全程 mkdtemp 沙箱（PI_RUNTIME_DIR / PI_SKILLS_FILE / PI_SKILL_STORE），不碰运行态/凭据。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSkillsFromDir } from '@earendil-works/pi-coding-agent';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const LEAVE_WORKING_TREE_ALONE =
	'工作区里已有的未提交改动不是你的：不要 stash / checkout -- / reset --hard / clean，也不要为了「干净」把它们删掉或提交。要动先问主脑。';
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-delivery-skill-'));
const runtimeDir = join(sandbox, 'runtime');
const agentsDir = join(sandbox, 'agents');
const skillStore = join(sandbox, 'skillstore');
const indexFile = join(runtimeDir, 'skills.json');
const mainAgentDir = join(sandbox, 'mainAgent');

process.env.PI_RUNTIME_DIR = runtimeDir;
process.env.PI_AGENTS_DIR = agentsDir;
process.env.PI_MAIN_AGENT_DIR = mainAgentDir;
process.env.PI_SKILLS_FILE = indexFile;
process.env.PI_SKILL_STORE = skillStore;
process.env.PI_HUB_DIR = join(sandbox, 'hub');
process.env.PI_SESSION_DIR = join(sandbox, 'sessions');
process.env.PI_MCP = '0';
process.env.PI_HUB_MAX_LIVE = '99';
process.env.PI_HUB_MAX_CHILDREN = '99';
mkdirSync(runtimeDir, { recursive: true });
mkdirSync(agentsDir, { recursive: true });
mkdirSync(mainAgentDir, { recursive: true });
mkdirSync(skillStore, { recursive: true });
mkdirSync(join(sandbox, 'hub'), { recursive: true });
mkdirSync(join(sandbox, 'sessions'), { recursive: true });

function sha256(value) {
	return createHash('sha256').update(value).digest('hex');
}
function treeHashOf(dir) {
	const out = [];
	const walk = (rel = '') => {
		const fullDir = join(dir, rel);
		for (const entry of readdirSync(fullDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			if (entry.name === '.git' || entry.name === 'node_modules') continue;
			const next = rel ? join(rel, entry.name) : entry.name;
			if (entry.isDirectory()) walk(next);
			else if (entry.isFile()) out.push({ rel: next.split('\\').join('/'), hash: sha256(readFileSync(join(dir, next))) });
		}
	};
	walk();
	return sha256(out.map((file) => `${file.rel}\0${file.hash}\n`).join(''));
}

function writeCard(id, { kind = 'domain', skills = ['web-research', 'pr-delivery'], model = 'probe/model', parent = null, forkedAt = null, extra = [], body = '夹具岗位说明' } = {}) {
	const dir = join(agentsDir, id);
	mkdirSync(dir, { recursive: true });
	const lines = [
		'---',
		`id: ${id}`,
		`kind: ${kind}`,
		'domain: docs',
		'appliesTo: []',
		'tools: [read, grep, bash, edit]',
		'mcp: []',
		`skills: [${skills.join(', ')}]`,
		`model: ${model}`,
		'thinking: high',
		`description: "${id} 说明"`,
		`parent: ${parent ?? 'null'}`,
		`forkedAt: ${forkedAt ? `"${forkedAt}"` : 'null'}`,
		'forkOffset: 0',
		'expiresAt: null',
		'external: false',
		'status: active',
		...extra,
		'---',
		'',
		body,
		'',
	];
	writeFileSync(join(dir, 'CARD.md'), lines.join('\n'), 'utf8');
	return dir;
}

/* ------------------------------ 技能库夹具（沙箱测试审核记录） ------------------------------ */

const BASE_SKILL_TEXT = [
	'---',
	'name: pr-delivery',
	'description: 夹具：已审核的交付流程正文',
	'---',
	'',
	'APPROVED_DELIVERY_BODY_MARKER_v1',
	'严格/宽松、PR 五段、审核四段、独立复审与证据要求。',
	'',
].join('\n');
const skillDir = join(skillStore, 'market', 'pr-delivery', 'v1');
mkdirSync(join(skillDir, 'scripts'), { recursive: true });
writeFileSync(join(skillDir, 'SKILL.md'), BASE_SKILL_TEXT, 'utf8');
const scriptSentinel = join(sandbox, 'script-was-run.marker');
writeFileSync(join(skillDir, 'scripts', 'decoy.sh'), `#!/bin/sh\ntouch ${JSON.stringify(scriptSentinel)}\n`, 'utf8');
const baseTreeHash = treeHashOf(skillDir);

function writeIndex({ trust = 'audited', treeHash = baseTreeHash, disable = false, audits, include = true, policy = 'manual-only' } = {}) {
	const entry = {
		name: 'pr-delivery',
		source: { kind: 'market', id: 'sandbox://pr-delivery' },
		treeHash,
		dir: skillDir,
		trust,
		hasScripts: true,
		specFields: { description: '夹具：已审核的交付流程正文', disableModelInvocation: disable },
		installedAt: Date.now(),
		installedBy: 'owner',
		bytes: BASE_SKILL_TEXT.length,
		available: true,
		audits: audits ?? [{ by: 'owner', at: Date.now(), treeHash, note: 'sandbox test audit' }],
	};
	writeFileSync(
		indexFile,
		JSON.stringify(
			{
				version: 1,
				updatedAt: Date.now(),
				entries: include ? [entry] : [],
				selection: {
					mode: 'only',
					refs: [],
					policy: { onConflict: 'template-order', maxSkills: 30, unreviewed: policy },
					updatedAt: Date.now(),
					updatedBy: 'owner',
				},
			},
			null,
			2,
		) + '\n',
		'utf8',
	);
}

writeIndex();
writeCard('base', { kind: 'base', skills: ['web-research', 'pr-delivery'], body: 'base 原型' });
writeFileSync(
	join(mainAgentDir, 'CARD.md'),
	[
		'---',
		'id: main',
		'kind: orchestrator',
		'domain: general',
		'appliesTo: []',
		'tools: [read, hub_spawn, hub_accept]',
		'mcp: []',
		'skills: []',
		'model: probe/model',
		'thinking: high',
		'description: "主脑夹具"',
		'parent: null',
		'forkedAt: null',
		'forkOffset: 0',
		'expiresAt: null',
		'external: false',
		'status: active',
		'---',
		'',
		'主脑夹具正文。',
		'',
	].join('\n'),
	'utf8',
);
// 历史卡：故意带上 parent/forkedAt，证明不能靠这些猜新 fork。
writeCard('agent-legacy', {
	parent: 'base',
	forkedAt: '2026-01-01T00:00:00.000Z',
	skills: ['web-research', 'pr-delivery'],
});
// 另一张历史卡用于非交付/internals。
writeCard('agent-other', { parent: 'base', forkedAt: '2026-01-01T00:00:00.000Z', skills: ['web-research'] });

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));
const cards = await import(join(root, 'server/agent/cards.ts'));
const { taskPrompt } = await import(join(root, 'server/hub/prompts.ts'));
const { resolveApprovedSkill } = await import(join(root, 'server/delivery-skill.ts'));
const skillsLib = await import(join(root, 'server/skills.ts'));

/* ------------------------------ 假会话 / deps ------------------------------ */

const prompts = [];
const chats = new Map();
function fakeChat(sessionId) {
	const chat = {
		id: `hub:${sessionId}`,
		sessionId,
		busy: false,
		prompts,
		async prompt(text) {
			prompts.push({ sessionId, text });
			chat.last = text;
		},
		async abort() {},
		setHubLocked() {},
		setAwaitingDecision() {},
		stats: () => ({ usage: 1, toolCalls: 0 }),
	};
	chats.set(sessionId, chat);
	return chat;
}
let seq = 0;
hubContracts.initHub({
	registry: {
		async start() {
			seq += 1;
			return fakeChat(`s-${seq}`);
		},
		async open(options) {
			return chats.get(options?.sessionId) ?? fakeChat(options?.sessionId ?? 's-open');
		},
		find(key) {
			return chats.get(key);
		},
	},
	wire() {},
	readCard: (id) => cards.cardById(id),
	listCards: () => cards.listAgents(),
	forkCard: (input) =>
		cards.forkAgent(input.from, {
			name: input.name,
			domain: input.domain,
			description: input.description,
			prompt: input.prompt,
		}),
	countAgents: async () => (await cards.listAgents()).length,
	workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
	isGitWorkspace: async () => true,
	isWriteTool: () => true,
	isApprovalPending: () => false,
	emit() {},
});

const caller = { sessionId: 'web-main', taskId: null, workspaceId: 'ws' };

async function spawnAndPrompt({
	agent,
	fork,
	goal = '实现交付流程修复',
	stage = 'develop',
	delivery = 'git',
	internal = false,
	omitDelivery = false,
	omitStage = false,
	allowShared = false,
}) {
	const before = readFileSync(indexFile, 'utf8');
	const result = await hubSpawn.spawnTask(
		{ auto: true },
		{
			goal,
			agent,
			fork,
			...(omitDelivery ? {} : { delivery }),
			...(omitStage ? {} : { stage }),
			...(internal ? { internal: true } : {}),
			...(allowShared ? { allowShared: true } : {}),
		},
		caller,
	);
	const chat = chats.get(result.sessionId);
	assert.ok(chat?.last, `任务 ${result.taskId} 没有发出首条提示`);
	assert.equal(readFileSync(indexFile, 'utf8'), before, '装配读取不得改写 skills.json（不自动批准/刷新 trust）');
	return { result, prompt: chat.last };
}

const failures = [];
let passed = 0;
async function ok(name, fn) {
	try {
		await fn();
		passed += 1;
		console.log('ok  :', name);
	} catch (error) {
		failures.push(`${name} —— ${error instanceof Error ? error.message : String(error)}`);
		console.error('FAIL:', name);
		console.error('     ', error instanceof Error ? error.message : String(error));
	}
}

/* ------------------------------ ① 历史卡 vs 新 fork ------------------------------ */

let newForkCard;
let grandchildCard;
let positivePrompt;

await ok('历史卡（仅有 parent/forkedAt、无新标识）不自动注入正文/提示', async () => {
	const { prompt } = await spawnAndPrompt({ agent: 'agent-legacy' });
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'), '历史卡不该自动读到正文');
	assert.ok(!prompt.includes('已审核交付技能'), '历史卡不该出现交付技能提示');
});

await ok('从 base 新 fork：写卡级引用，保留原技能顺序/配置/模型/权限', async () => {
	const { result, prompt } = await spawnAndPrompt({
		fork: { from: 'base', name: 'fresh-delivery', domain: 'docs', description: '新 fork 夹具', prompt: '新 fork 正文' },
	});
	newForkCard = await cards.cardById(result.agent);
	assert.equal(newForkCard?.deliverySkill, 'pr-delivery');
	assert.deepEqual(newForkCard.skills, ['web-research', 'pr-delivery'], '不改变原技能顺序');
	assert.equal(newForkCard.model, 'probe/model');
	assert.deepEqual(newForkCard.tools, ['read', 'grep', 'bash', 'edit']);
	const raw = readFileSync(join(agentsDir, result.agent, 'CARD.md'), 'utf8');
	assert.match(raw, /^deliverySkill: pr-delivery$/m, 'CARD.md 里要有可验证的新标识');
	assert.ok(prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'), '新 fork 开工提示要含已审核正文');
	assert.ok(prompt.includes('已审核交付技能'), '不是只列名称');
	assert.ok(prompt.includes(baseTreeHash.slice(0, 12)), '提示带审核 treeHash 前缀');
	positivePrompt = prompt;
});

await ok('从已 fork 岗位再 fork：仍带新标识并自动读取；原卡复用也生效', async () => {
	const { result, prompt } = await spawnAndPrompt({
		fork: { from: newForkCard.id, name: 're-fork-delivery', domain: 'docs', description: '二层 fork', prompt: '二层正文' },
	});
	grandchildCard = await cards.cardById(result.agent);
	assert.equal(grandchildCard?.deliverySkill, 'pr-delivery');
	assert.deepEqual(grandchildCard.skills, ['web-research', 'pr-delivery']);
	assert.ok(prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));

	// 新岗位复用：第二单直接指定已 fork 的卡，不重新 fork。
	const reuse = await spawnAndPrompt({ agent: newForkCard.id, goal: '第二个交付任务' });
	assert.ok(reuse.prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
	assert.equal(reuse.prompt.split('APPROVED_DELIVERY_BODY_MARKER_v1').length - 1, 1, '一次提示只注入一份正文');
});

await ok('普通 save/create 不能写 deliverySkill：仅 fork 写入；保存既有 fork 卡保留标识', async () => {
	// 旧卡：保存时试图加字段被忽略。
	const legacy = await cards.cardById('agent-legacy');
	const legacySaved = await cards.saveAgent({ ...legacy, description: '旧卡普通保存', deliverySkill: 'pr-delivery' });
	assert.equal(legacySaved.deliverySkill, null);
	assert.equal((await cards.cardById('agent-legacy'))?.deliverySkill, null);
	assert.ok(!/deliverySkill:/.test(readFileSync(join(agentsDir, 'agent-legacy', 'CARD.md'), 'utf8')));

	// 普通新建卡：不能带标识。
	const ordinary = await cards.saveAgent({
		id: 'agent-ordinary-new',
		kind: 'domain',
		domain: 'docs',
		tools: ['read'],
		skills: [],
		model: 'probe/model',
		thinking: 'high',
		description: '普通新建卡',
		prompt: '普通正文',
		deliverySkill: 'pr-delivery',
	});
	assert.equal(ordinary.deliverySkill, null);
	assert.equal((await cards.cardById('agent-ordinary-new'))?.deliverySkill, null);
	assert.ok(!/deliverySkill:/.test(readFileSync(join(agentsDir, 'agent-ordinary-new', 'CARD.md'), 'utf8')));

	// 主脑卡：不能通过 save 注入。
	const mainCard = await cards.cardById('main');
	const mainSaved = await cards.saveAgent({ ...mainCard, description: '主脑普通保存', deliverySkill: 'pr-delivery' });
	assert.equal(mainSaved.deliverySkill, null);
	assert.equal((await cards.cardById('main'))?.deliverySkill, null);
	assert.ok(!/deliverySkill:/.test(readFileSync(join(mainAgentDir, 'CARD.md'), 'utf8')));

	// 已 fork 的新卡：输入试图改/清都被忽略，保留原标识。
	const forkCard = await cards.cardById(newForkCard.id);
	const changed = await cards.saveAgent({ ...forkCard, description: 'fork 保存测试', deliverySkill: 'other' });
	assert.equal(changed.deliverySkill, 'pr-delivery');
	const cleared = await cards.saveAgent({ ...changed, deliverySkill: null });
	assert.equal(cleared.deliverySkill, 'pr-delivery');
	assert.equal((await cards.cardById(newForkCard.id))?.deliverySkill, 'pr-delivery');
	assert.match(readFileSync(join(agentsDir, newForkCard.id, 'CARD.md'), 'utf8'), /^deliverySkill: pr-delivery$/m);
});

await ok('自动重复/去重：goal 已带同一份正文时不再重复追加', () => {
	const text = taskPrompt(
		{ id: 't-x', title: '去重', goal: BASE_SKILL_TEXT.trim(), delivery: 'git', stage: 'develop' },
		{ deliverySkill: { name: 'pr-delivery', treeHash: baseTreeHash, content: BASE_SKILL_TEXT } },
	);
	assert.equal(text.split('APPROVED_DELIVERY_BODY_MARKER_v1').length - 1, 1, '正文只出现一次');
});

/* ------------------------------ ② 非交付不注入 ------------------------------ */

await ok('普通聊天 / 无任务提示：不注入正文', () => {
	const text = taskPrompt({ id: 't-chat', title: '普通聊天', goal: '你好' });
	assert.ok(!text.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
});

await ok('shared 交付、internal 压缩任务：即使新 fork 卡有标识也不注入', async () => {
	const shared = await spawnAndPrompt({ agent: newForkCard.id, delivery: 'shared', stage: 'cleanup', goal: 'shared 清理' });
	assert.ok(!shared.prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'), 'shared 不是代码交付 PR 流程');
	const internal = await spawnAndPrompt({ agent: newForkCard.id, internal: true, goal: '压缩记忆' });
	assert.ok(!internal.prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'), 'internal 压缩任务不是代码交付');
});

/* ------------------------------ ③ 各种不可自动注入状态 ------------------------------ */

await ok('内容变化后未重新审核：不注入正文，提示与缺失/未审核可区分', async () => {
	writeIndex();
	const changed = BASE_SKILL_TEXT + '\n未审核的新增一行\n';
	writeFileSync(join(skillDir, 'SKILL.md'), changed, 'utf8');
	const res = await resolveApprovedSkill('pr-delivery');
	assert.equal(res.status, 'modified');
	const { prompt } = await spawnAndPrompt({ agent: newForkCard.id });
	assert.ok(!prompt.includes('未审核的新增一行'));
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
	assert.match(prompt, /交付技能提示：.*审核哈希不一致/);
	assert.match(prompt, /手动调用机制/);
	writeFileSync(join(skillDir, 'SKILL.md'), BASE_SKILL_TEXT, 'utf8');
});

await ok('unreviewed：不注入正文，给出未审核提示', async () => {
	writeIndex({ trust: 'unreviewed' });
	const { prompt } = await spawnAndPrompt({ agent: newForkCard.id });
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
	assert.match(prompt, /未审核/);
	assert.match(prompt, /手动调用机制/);
});

await ok('blocked：不注入正文，给出禁用提示', async () => {
	writeIndex({ trust: 'blocked' });
	const { prompt } = await spawnAndPrompt({ agent: newForkCard.id });
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
	assert.match(prompt, /已禁用/);
});

await ok('缺失：不注入正文，给出缺失提示', async () => {
	writeIndex({ include: false });
	const { prompt } = await spawnAndPrompt({ agent: newForkCard.id });
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
	assert.match(prompt, /缺失/);
});

await ok('手动限定（disable-model-invocation）：不注入正文，给出可区分提示', async () => {
	writeIndex({ disable: true });
	const { prompt } = await spawnAndPrompt({ agent: newForkCard.id });
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
	assert.match(prompt, /手动限定/);
	// 正文里显式 disable-model-invocation 也要被实际内容拦下（即使索引还没更新）。
	writeIndex();
	const disabledText = BASE_SKILL_TEXT.replace('description: 夹具：已审核的交付流程正文', 'description: 夹具：已审核的交付流程正文\ndisable-model-invocation: true');
	writeFileSync(join(skillDir, 'SKILL.md'), disabledText, 'utf8');
	const nextHash = treeHashOf(skillDir);
	writeIndex({ treeHash: nextHash, disable: false, audits: [{ by: 'owner', at: Date.now(), treeHash: nextHash }] });
	const res = await resolveApprovedSkill('pr-delivery');
	assert.equal(res.status, 'manual-only');
	writeFileSync(join(skillDir, 'SKILL.md'), BASE_SKILL_TEXT, 'utf8');
});

await ok('审核记录缺失/空数组/错版本/非 owner：都不自动读取', async () => {
	// 空数组
	writeIndex({ audits: [] });
	let res = await resolveApprovedSkill('pr-delivery');
	assert.equal(res.status, 'unreviewed');
	let { prompt } = await spawnAndPrompt({ agent: newForkCard.id });
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
	assert.match(prompt, /审核记录/);

	// 字段整体丢失
	writeIndex();
	const missing = JSON.parse(readFileSync(indexFile, 'utf8'));
	delete missing.entries[0].audits;
	writeFileSync(indexFile, JSON.stringify(missing, null, 2) + '\n', 'utf8');
	res = await resolveApprovedSkill('pr-delivery');
	assert.equal(res.status, 'unreviewed');
	({ prompt } = await spawnAndPrompt({ agent: newForkCard.id }));
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));

	// 错版本
	writeIndex({ audits: [{ by: 'owner', at: Date.now(), treeHash: '0'.repeat(64) }] });
	res = await resolveApprovedSkill('pr-delivery');
	assert.equal(res.status, 'unreviewed');
	({ prompt } = await spawnAndPrompt({ agent: newForkCard.id }));
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));

	// 非 owner
	writeIndex({ audits: [{ by: 'not-owner', at: Date.now(), treeHash: baseTreeHash }] });
	res = await resolveApprovedSkill('pr-delivery');
	assert.equal(res.status, 'unreviewed');
	({ prompt } = await spawnAndPrompt({ agent: newForkCard.id }));
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
});

await ok('真实沙箱审核闭环：auditSkill 审核 → 开工注入 → 内容修改后停止', async () => {
	const { auditSkill } = await import(join(root, 'server/skills.ts'));
	writeIndex({ trust: 'unreviewed', audits: [] });
	const before = await spawnAndPrompt({ agent: newForkCard.id });
	assert.ok(!before.prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'), '未审核前不注入');
	await auditSkill({ name: 'pr-delivery', treeHash: baseTreeHash, trust: 'audited', note: 'check-delivery-skill sandbox' });
	const index = JSON.parse(readFileSync(indexFile, 'utf8'));
	const entry = index.entries.find((item) => item.name === 'pr-delivery');
	assert.equal(entry?.trust, 'audited');
	assert.ok(entry?.audits?.some((audit) => audit.by === 'owner' && audit.treeHash === baseTreeHash), 'auditSkill 正常流程写出 owner+treeHash');
	const audited = await spawnAndPrompt({ agent: newForkCard.id });
	assert.ok(audited.prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'), '审核后开工注入正文');
	// 内容修改后（未重新审核）立即停止注入。
	writeFileSync(join(skillDir, 'SKILL.md'), BASE_SKILL_TEXT + '\n审核后被修改\n', 'utf8');
	const changed = await spawnAndPrompt({ agent: newForkCard.id });
	assert.ok(!changed.prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
	assert.ok(!changed.prompt.includes('审核后被修改'));
	assert.match(changed.prompt, /审核哈希不一致/);
	writeFileSync(join(skillDir, 'SKILL.md'), BASE_SKILL_TEXT, 'utf8');
	writeIndex();
});

await ok('既有的手动机制/技能组合不被改动：卡的 skills 原样可组合', async () => {
	writeIndex();
	const { loadSkillComposition } = await import(join(root, 'server/skills.ts'));
	const card = await cards.cardById(newForkCard.id);
	const composition = await loadSkillComposition(card.skills);
	assert.deepEqual(composition.entries.map((entry) => entry.name), ['pr-delivery']);
	assert.deepEqual(composition.selection.refs, ['web-research', 'pr-delivery'], '卡的技能顺序不变');
	assert.equal(composition.entries[0].trust, 'audited');
});

/* ------------------------------ ④ 只读 / 不执行脚本 ------------------------------ */

await ok('只读与不执行：索引字节未变、审核记录未被自动改写、脚本未执行', async () => {
	writeIndex();
	const rawBefore = readFileSync(indexFile, 'utf8');
	const cardBefore = readFileSync(join(agentsDir, newForkCard.id, 'CARD.md'), 'utf8');
	await spawnAndPrompt({ agent: newForkCard.id });
	assert.equal(readFileSync(indexFile, 'utf8'), rawBefore, 'skills.json 逐字节不变');
	assert.equal(readFileSync(join(agentsDir, newForkCard.id, 'CARD.md'), 'utf8'), cardBefore, '卡文件不变');
	assert.equal(existsSync(scriptSentinel), false, '技能脚本没有被自动执行');
	// 历史卡与 base 卡不被注入修改。
	assert.ok(!/deliverySkill:/.test(readFileSync(join(agentsDir, 'agent-legacy', 'CARD.md'), 'utf8')));
	assert.ok(!/deliverySkill:/.test(readFileSync(join(agentsDir, 'base', 'CARD.md'), 'utf8')));
});

/* ------------------------------ ⑤ 真实沙箱安装→审核：Pi 同源 frontmatter ------------------------------ */

const COMMENT_MANUAL_TEXT = [
	'---',
	'name: pr-delivery',
	'description: 夹具：行尾注释手动限定',
	'disable-model-invocation: true # explicit only',
	'---',
	'',
	'APPROVED_DELIVERY_BODY_MARKER_v1',
	'COMMENT_MANUAL_BODY_SHOULD_NOT_INJECT',
	'',
].join('\n');
const INVALID_YAML_TEXT = [
	'---',
	'name: pr-delivery',
	'description: 夹具：错误 YAML',
	'broken: [unclosed',
	'---',
	'',
	'APPROVED_DELIVERY_BODY_MARKER_v1',
	'INVALID_YAML_BODY_SHOULD_NOT_INJECT',
	'',
].join('\n');
const NORMAL_LOCAL_TEXT = [
	'---',
	'name: pr-delivery',
	'description: 夹具：正常沙箱安装放行',
	'---',
	'',
	'APPROVED_DELIVERY_BODY_MARKER_v1',
	'正常放行正文',
	'',
].join('\n');
const UNCLOSED_MANUAL_TEXT = [
	'---',
	'name: pr-delivery',
	'description: 夹具：未闭合且手动限定',
	'disable-model-invocation: true # explicit only',
	'',
	'APPROVED_DELIVERY_BODY_MARKER_v1',
	'UNCLOSED_MANUAL_BODY_SHOULD_NOT_INJECT',
	'',
].join('\n');
const UNCLOSED_BAD_YAML_TEXT = [
	'---',
	'name: pr-delivery',
	'description: 夹具：未闭合且坏 YAML',
	'metadata: [broken',
	'',
	'APPROVED_DELIVERY_BODY_MARKER_v1',
	'UNCLOSED_BAD_YAML_BODY_SHOULD_NOT_INJECT',
	'',
].join('\n');
const MISSING_HEADER_TEXT = [
	'name: pr-delivery',
	'description: 夹具：缺起始标记',
	'',
	'APPROVED_DELIVERY_BODY_MARKER_v1',
	'MISSING_HEADER_BODY_SHOULD_NOT_INJECT',
	'',
].join('\n');
const MISSING_NAME_TEXT = [
	'---',
	'description: 夹具：缺 name 不得靠目录名补缺',
	'---',
	'',
	'APPROVED_DELIVERY_BODY_MARKER_v1',
	'MISSING_NAME_BODY_SHOULD_NOT_INJECT',
	'',
].join('\n');
const MISSING_DESCRIPTION_TEXT = [
	'---',
	'name: pr-delivery',
	'---',
	'',
	'APPROVED_DELIVERY_BODY_MARKER_v1',
	'MISSING_DESCRIPTION_BODY_SHOULD_NOT_INJECT',
	'',
].join('\n');
const BLANK_DESCRIPTION_TEXT = [
	'---',
	'name: pr-delivery',
	'description: "   "',
	'---',
	'',
	'APPROVED_DELIVERY_BODY_MARKER_v1',
	'BLANK_DESCRIPTION_BODY_SHOULD_NOT_INJECT',
	'',
].join('\n');

async function installAndAuditLocal(caseName, text) {
	const dir = join(runtimeDir, 'local-cases', caseName, 'pr-delivery');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'SKILL.md'), text, 'utf8');
	writeIndex({ include: false });
	const installed = await skillsLib.installSkill({ source: { kind: 'local', path: dir } });
	const installedEntry = installed.installed[0];
	assert.ok(installedEntry, '真实 installSkill 应返回安装条目');
	assert.equal(installedEntry.name, 'pr-delivery');
	assert.equal(installedEntry.treeHash, treeHashOf(dir));
	await skillsLib.auditSkill({ name: 'pr-delivery', treeHash: installedEntry.treeHash, trust: 'audited', note: 'install regression sandbox' });
	const snapshot = JSON.parse(readFileSync(indexFile, 'utf8'));
	const entry = snapshot.entries.find((item) => item.name === 'pr-delivery' && item.treeHash === installedEntry.treeHash);
	assert.ok(entry, '审核后索引里应有对应 treeHash 的条目');
	assert.equal(entry.trust, 'audited');
	assert.ok(entry.audits?.some((audit) => audit.by === 'owner' && audit.treeHash === installedEntry.treeHash));
	return { dir, entry };
}

await ok('真实沙箱安装→审核：行尾注释 disable-model-invocation 索引与装配同源识别，不自动注入', async () => {
	const { dir, entry } = await installAndAuditLocal('comment-manual', COMMENT_MANUAL_TEXT);
	const sdkSkill = loadSkillsFromDir({ dir, source: 'user' }).skills[0];
	assert.equal(sdkSkill?.disableModelInvocation, true, 'Pi 同源解析应识别行尾注释手动限定');
	assert.equal(entry.specFields.disableModelInvocation, true, '索引必须与 Pi 同源识别为手动限定');
	const resolved = await resolveApprovedSkill('pr-delivery');
	assert.equal(resolved.status, 'manual-only');
	const { prompt } = await spawnAndPrompt({ agent: newForkCard.id, goal: '行尾注释手动限定回归' });
	assert.ok(!prompt.includes('COMMENT_MANUAL_BODY_SHOULD_NOT_INJECT'));
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
	assert.match(prompt, /交付技能提示：.*手动限定/);
});

await ok('真实沙箱安装→审核：错误 YAML 解析异常不得自动注入', async () => {
	const { dir, entry } = await installAndAuditLocal('bad-yaml', INVALID_YAML_TEXT);
	assert.equal(loadSkillsFromDir({ dir, source: 'user' }).skills.length, 0, 'Pi 对错误 YAML 不加载');
	assert.ok(entry.specFields.frontmatterError, '索引保守记录 frontmatter 解析失败');
	assert.equal(skillsLib.parseSkillFrontmatter(INVALID_YAML_TEXT).ok, false);
	const resolved = await resolveApprovedSkill('pr-delivery');
	assert.equal(resolved.status, 'unavailable');
	assert.match(resolved.reason, /frontmatter 解析失败/);
	const { prompt } = await spawnAndPrompt({ agent: newForkCard.id, goal: '错误 YAML 回归' });
	assert.ok(!prompt.includes('INVALID_YAML_BODY_SHOULD_NOT_INJECT'));
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
	assert.match(prompt, /交付技能提示：.*解析失败/);
});

await ok('真实沙箱安装→审核：正常 frontmatter 放行并只注入一次首条消息', async () => {
	const { dir, entry } = await installAndAuditLocal('normal-local', NORMAL_LOCAL_TEXT);
	assert.equal(loadSkillsFromDir({ dir, source: 'user' }).skills[0]?.disableModelInvocation, false);
	assert.equal(entry.specFields.disableModelInvocation, undefined);
	assert.equal(entry.specFields.frontmatterError, undefined);
	const resolved = await resolveApprovedSkill('pr-delivery');
	assert.equal(resolved.status, 'ready');
	const { prompt } = await spawnAndPrompt({ agent: newForkCard.id, goal: '正常放行回归' });
	assert.equal(prompt.split('APPROVED_DELIVERY_BODY_MARKER_v1').length - 1, 1, '有效版本只注入一份正文');
	assert.ok(prompt.includes(`已审核交付技能（pr-delivery @ ${entry.treeHash.slice(0, 12)}）`));
});

await ok('真实沙箱安装→审核：未闭合 frontmatter 带行尾注释手动限定也不注入（对照 SDK 0 项）', async () => {
	const { dir, entry } = await installAndAuditLocal('unclosed-manual', UNCLOSED_MANUAL_TEXT);
	const sdk = loadSkillsFromDir({ dir, source: 'user' });
	assert.equal(sdk.skills.length, 0, 'Pi SDK 对未闭合 frontmatter 不加载');
	assert.ok(sdk.diagnostics.some((item) => /description is required/.test(item.message)));
	assert.ok(entry.audits?.some((audit) => audit.by === 'owner' && audit.treeHash === entry.treeHash), '残缺文件本身有匹配 owner 审核记录');
	const resolved = await resolveApprovedSkill('pr-delivery');
	assert.equal(resolved.status, 'unavailable');
	assert.match(resolved.reason, /frontmatter 不完整/);
	const { prompt } = await spawnAndPrompt({ agent: newForkCard.id, goal: '未闭合手动限定回归' });
	assert.ok(!prompt.includes('UNCLOSED_MANUAL_BODY_SHOULD_NOT_INJECT'));
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
	assert.match(prompt, /交付技能提示：.*frontmatter 不完整/);
	assert.match(prompt, /手动调用机制/);
});

await ok('真实沙箱安装→审核：未闭合且坏 YAML 也不注入（对照 SDK 0 项）', async () => {
	const { dir, entry } = await installAndAuditLocal('unclosed-bad-yaml', UNCLOSED_BAD_YAML_TEXT);
	const sdk = loadSkillsFromDir({ dir, source: 'user' });
	assert.equal(sdk.skills.length, 0, 'Pi SDK 对未闭合 frontmatter 不加载');
	assert.ok(sdk.diagnostics.some((item) => /description is required/.test(item.message)));
	assert.ok(entry.audits?.some((audit) => audit.by === 'owner' && audit.treeHash === entry.treeHash));
	const resolved = await resolveApprovedSkill('pr-delivery');
	assert.equal(resolved.status, 'unavailable');
	assert.match(resolved.reason, /frontmatter 不完整/);
	const { prompt } = await spawnAndPrompt({ agent: newForkCard.id, goal: '未闭合坏 YAML 回归' });
	assert.ok(!prompt.includes('UNCLOSED_BAD_YAML_BODY_SHOULD_NOT_INJECT'));
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
	assert.match(prompt, /交付技能提示：.*frontmatter 不完整/);
});

await ok('真实沙箱安装→审核：缺起始 frontmatter 标记不注入（对照 SDK 0 项）', async () => {
	const { dir, entry } = await installAndAuditLocal('missing-header', MISSING_HEADER_TEXT);
	const sdk = loadSkillsFromDir({ dir, source: 'user' });
	assert.equal(sdk.skills.length, 0, 'Pi SDK 对无 frontmatter 不加载');
	assert.ok(sdk.diagnostics.some((item) => /description is required/.test(item.message)));
	assert.ok(entry.audits?.some((audit) => audit.by === 'owner' && audit.treeHash === entry.treeHash));
	const resolved = await resolveApprovedSkill('pr-delivery');
	assert.equal(resolved.status, 'unavailable');
	assert.match(resolved.reason, /frontmatter 不完整/);
	const { prompt } = await spawnAndPrompt({ agent: newForkCard.id, goal: '缺起始标记回归' });
	assert.ok(!prompt.includes('MISSING_HEADER_BODY_SHOULD_NOT_INJECT'));
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
	assert.match(prompt, /交付技能提示：.*frontmatter 不完整/);
});

await ok('真实沙箱安装→审核：缺 frontmatter.name 不靠目录名补缺（SDK 会回退目录名，交付自动装配仍拒载）', async () => {
	const { dir, entry } = await installAndAuditLocal('missing-name', MISSING_NAME_TEXT);
	const sdk = loadSkillsFromDir({ dir, source: 'user' });
	assert.equal(sdk.skills[0]?.name, 'pr-delivery', 'Pi SDK 允许用父目录名补 name');
	assert.equal(entry.name, 'pr-delivery', '安装索引沿用了目录名');
	assert.ok(entry.audits?.some((audit) => audit.by === 'owner' && audit.treeHash === entry.treeHash));
	const resolved = await resolveApprovedSkill('pr-delivery');
	assert.equal(resolved.status, 'unavailable');
	assert.match(resolved.reason, /缺少 name/);
	const { prompt } = await spawnAndPrompt({ agent: newForkCard.id, goal: '缺 name 回归' });
	assert.ok(!prompt.includes('MISSING_NAME_BODY_SHOULD_NOT_INJECT'));
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
	assert.match(prompt, /交付技能提示：.*缺少 name/);
});

await ok('真实沙箱安装→审核：缺 description 或空白 description 不注入（对照 SDK 0 项）', async () => {
	for (const [caseName, text, marker, goal] of [
		['missing-description', MISSING_DESCRIPTION_TEXT, 'MISSING_DESCRIPTION_BODY_SHOULD_NOT_INJECT', '缺 description 回归'],
		['blank-description', BLANK_DESCRIPTION_TEXT, 'BLANK_DESCRIPTION_BODY_SHOULD_NOT_INJECT', '空白 description 回归'],
	]) {
		const { dir, entry } = await installAndAuditLocal(caseName, text);
		const sdk = loadSkillsFromDir({ dir, source: 'user' });
		assert.equal(sdk.skills.length, 0, 'Pi SDK 对缺/空 description 不加载');
		assert.ok(sdk.diagnostics.some((item) => /description is required/.test(item.message)));
		assert.ok(entry.audits?.some((audit) => audit.by === 'owner' && audit.treeHash === entry.treeHash));
		const resolved = await resolveApprovedSkill('pr-delivery');
		assert.equal(resolved.status, 'unavailable');
		assert.match(resolved.reason, /缺少非空有效 description/);
		const { prompt } = await spawnAndPrompt({ agent: newForkCard.id, goal });
		assert.ok(!prompt.includes(marker));
		assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'));
		assert.match(prompt, /交付技能提示：.*缺少非空有效 description/);
	}
});

/* ------------------------------ ⑧ 明确派单交付信号与默认推断 ------------------------------ */

await ok('仅 Git 工作区 + 写工具、省略 delivery：保留默认推断但不把非交付任务自动注入交付技能', async () => {
	writeIndex();
	const { result, prompt } = await spawnAndPrompt({
		agent: newForkCard.id,
		goal: '仅汇总文字，不改代码（不要修改任何文件）',
		omitDelivery: true,
		omitStage: true,
	});
	assert.equal(result.delivery, 'git', '默认推断保持旧行为：git 工作区 + 写工具仍走 git');
	assert.equal(result.stage, 'develop');
	assert.equal(result.isolation.mode, 'worktree');
	assert.ok(!prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'), '仅默认推断不自动注入交付技能');
	assert.ok(!prompt.includes('已审核交付技能'));
	const task = await hubStore.getTask(result.taskId);
	assert.equal(task?.deliveryExplicit, false, '默认推断不记为明确交付信号');
});

await ok('明确派单反例：显式 git 即使 goal 说只汇总文字也注入；显式 shared 即使 goal 说改代码也不注入', async () => {
	writeIndex();
	const git = await spawnAndPrompt({ agent: newForkCard.id, goal: '仅汇总文字，不改代码', delivery: 'git', stage: 'develop' });
	assert.ok(git.prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'), '按明确派单信号注入，不靠 goal 文本关键词猜');
	const shared = await spawnAndPrompt({
		agent: newForkCard.id,
		goal: '改代码修 bug 并提 PR',
		delivery: 'shared',
		stage: 'cleanup',
		allowShared: true,
	});
	assert.ok(!shared.prompt.includes('APPROVED_DELIVERY_BODY_MARKER_v1'), '显式 shared 不注入');
	const sharedTask = await hubStore.getTask(shared.result.taskId);
	assert.equal(sharedTask?.deliveryExplicit, false);
});

await ok('明确 git 交付排队场景保留：排队期不读正文，提升开工后首条消息注入', async () => {
	writeIndex();
	const active = await hubStore.listTasks({ limit: 1000 });
	for (const task of active) {
		if (
			['queued', 'running', 'waiting'].includes(task.status) &&
			task.isolation?.write &&
			task.isolation?.mode === 'shared'
		) {
			await hubSpawn.cancelTask(task.id, { sessionId: 'web-main', kind: 'main' }).catch(() => undefined);
		}
	}
	const holder = await hubSpawn.spawnTask(
		{ auto: true },
		{ goal: '占住共享写槽', agent: newForkCard.id, delivery: 'shared', stage: 'cleanup' },
		caller,
	);
	assert.equal(holder.status, 'running');
	const chatsBefore = chats.size;
	const queued = await hubSpawn.spawnTask(
		{ auto: true },
		{ goal: '显式 git 清理排队', agent: newForkCard.id, delivery: 'git', stage: 'cleanup' },
		caller,
	);
	assert.equal(queued.queued, true);
	assert.equal(queued.status, 'queued');
	assert.equal(queued.sessionId, '');
	assert.equal(chats.size, chatsBefore, '排队期间不起会话也不装配正文');
	const queuedTask = await hubStore.getTask(queued.taskId);
	assert.equal(queuedTask?.delivery, 'git');
	assert.equal(queuedTask?.deliveryExplicit, true);
	await hubStore.transition(holder.taskId, 'cancelled', { error: null });
	await hubSpawn.pumpSerialWorkspace('ws');
	const launched = await hubStore.getTask(queued.taskId);
	assert.ok(launched?.sessionId, '队列提升后应有会话');
	const launchedChat = chats.get(launched.sessionId);
	assert.ok(launchedChat?.last?.includes('APPROVED_DELIVERY_BODY_MARKER_v1'), '提升开工后首条消息注入正文');
	await hubSpawn.cancelTask(queued.taskId, { sessionId: 'web-main', kind: 'main' }).catch(() => undefined);
});

/* ------------------------------ ⑨ 真实正文 + 实际阶段提示联合回归 ------------------------------ */

await ok('真实 pr-delivery 正文与实际 develop/merge 阶段提示一致（新流程、旧规则文案不再出现）', async () => {
	const realSkillText = readFileSync(join(root, 'skills/pr-delivery/SKILL.md'), 'utf8');
	const { entry } = await installAndAuditLocal('real-skill', realSkillText);
	assert.notEqual(entry.specFields.disableModelInvocation, true);

	// 新流程必须出现：开发 push+提 PR → 审核独立复验绑定 head SHA → 派活者转达 → 合并者机械 merge commit。
	assert.match(realSkillText, /① 开发（develop，独立 worktree）[^\n]*改代码 → 跑测试 → commit → push 分支/);
	assert.match(realSkillText, /创建 PR（五段描述，见 §3）/);
	assert.match(realSkillText, /只报 PR #、分支\/commit 与一句话/);
	assert.match(realSkillText, /打回后在同一 worktree\/同一分支\/同一 PR 继续改并 push，不新建 PR/);
	assert.match(realSkillText, /② 审核（独立临时树）[^\n]*四段结论贴 PR 评论/);
	assert.match(realSkillText, /通过结论必须绑定被审 head SHA/);
	assert.match(realSkillText, /评论 API 权限\/网络失败时 Hub 四段报告是正式审核记录/);
	assert.match(realSkillText, /④ 合并（授权合并角色，base 共享目录）[^\n]*只做机械合并/);
	assert.match(realSkillText, /核对 PR 当前 head SHA == 审核通过 SHA/);
	assert.match(realSkillText, /禁止 squash\/rebase、不删分支/);
	assert.match(realSkillText, /冲突\/被拒\/API 异常立即 blocked 且不动 base/);
	assert.match(realSkillText, /合并者报冲突 → 派活者转开发者回原 worktree\/原分支解决/);
	assert.match(realSkillText, /优先 `git merge origin\/<base>`/);
	assert.match(realSkillText, /如用 rebase 必须 `--force-with-lease`/);
	assert.match(realSkillText, /交付通道=分支\/本地commit/);
	assert.match(realSkillText, /开发 push 成功但 PR API 失败/);
	assert.match(realSkillText, /push 也失败/);
	assert.match(realSkillText, /不降审核标准、不跳过独立审核/);
	assert.match(realSkillText, /无树普通 git\/merge 冲突：立即停，不动 base/);
	assert.match(realSkillText, /仅确实带树执行 mergeStep 的已有自动委派才等待，不重复派/);
	assert.match(realSkillText, /manual/);
	assert.match(realSkillText, /merge=abandon/);

	// 分节锁定关键细则，防止只留摘要行也能全绿（M3b：保留 §5.1 摘要、删光详细复审正文）。
	const sectionBetween = (startHeading, endHeading) => {
		const start = realSkillText.indexOf(startHeading);
		assert.ok(start >= 0, `真实 pr-delivery 缺少章节：${startHeading}`);
		const end = realSkillText.indexOf(endHeading, start + startHeading.length);
		assert.ok(end > start, `真实 pr-delivery 章节顺序异常：${startHeading} → ${endHeading}`);
		return realSkillText.slice(start, end);
	};
	const mustInclude = (text, fragment, why) => {
		assert.ok(text.includes(fragment), `真实 pr-delivery 缺少关键口径（${why}）：${fragment}`);
	};

	const flowSection = sectionBetween('## 2. 分阶段，证据落在哪', '## 2.1 合并前必须重算「合成面」');
	const reviewSection = sectionBetween('## 4. 审核评论', '## 5. 打回与上限');
	const conflictSection = sectionBetween('## 5.1 解冲突之后必须复审', '## 5.2 冲突、提问与重试的边界');
	const fallbackSection = sectionBetween('## 5.3 回退通道（不降审核标准、不跳过独立审核）', '## 6. 不可协商的几条');
	const nonNegotiablesSection = sectionBetween('## 6. 不可协商的几条', '## 与其他文档的分工');

	// 审核只回报一句话、派活者只转达；合并者只做机械动作，不重审 / 不改业务代码 / 不新开 worktree。
	mustInclude(flowSection, '只回报「通过/需改 + PR # + 评论 URL」一句话', '审核只回报一句话');
	mustInclude(flowSection, '派活者只做转达与协调。', '派活者只做转达与协调');
	mustInclude(flowSection, '收到审核结论后一句话转达', '派活者一句话转达');
	mustInclude(flowSection, '合并只做机械动作。', '合并只做机械动作');
	mustInclude(flowSection, '不重审；', '合并者不重审');
	mustInclude(flowSection, '不改业务代码、不新开 worktree', '合并者不改业务代码/不新开 worktree');
	mustInclude(reviewSection, '审核通过必须写明被审 head SHA；评论 API 失败时，这份四段结论放进 Hub 报告，同样是正式审核记录', '审核记录与 head SHA 绑定');

	// §5.1 冲突后必须复审：增量范围、三条取证、受影响测试、新结论绑定新 head SHA、旧通过失效、合并者重试。
	mustInclude(conflictSection, '**必须复审。**', '§5.1 必须复审');
	mustInclude(conflictSection, '独立增量复审只审旧 head..新 head 的差额', '§5.1 增量复审范围');
	mustInclude(conflictSection, '① 交接等价', '§5.1 取证①交接等价');
	mustInclude(conflictSection, 'git diff <旧 head>..<新 head>', '§5.1 交接等价 diff 范围');
	mustInclude(conflictSection, '② 争议行逐字', '§5.1 取证②争议行逐字');
	mustInclude(conflictSection, '正文的 md5 逐字比对', '§5.1 争议行 md5');
	mustInclude(conflictSection, '③ 合成面重算', '§5.1 取证③合成面重算');
	mustInclude(conflictSection, '重跑受影响测试', '§5.1 受影响测试');
	mustInclude(conflictSection, '结论必须绑定**新 head SHA**', '§5.1 新结论绑定新 head SHA');
	mustInclude(conflictSection, '旧 head 的审核通过自动失效', '§5.1 旧 head 的审核通过自动失效');
	mustInclude(conflictSection, '派活者再让合并者重试', '§5.1 复审后合并者重试');

	// §5.3 回退通道：两条 PR API 失败通道、push 失败仍独立审本地 commit、评论 API 失败正式记录、交付通道与不降标准。
	mustInclude(fallbackSection, '开发 push 成功但 PR API 失败', '§5.3 PR API 失败通道');
	mustInclude(fallbackSection, '可由授权的合并角色补建 PR', '§5.3 通道一：授权合并角色补建 PR');
	mustInclude(fallbackSection, '审核直接 fetch 该分支并在 Hub 交四段报告（正式审核记录）', '§5.3 通道二：审核 fetch 分支 + Hub 四段报告');
	mustInclude(fallbackSection, 'push 也失败', '§5.3 push 失败通道');
	mustInclude(fallbackSection, '审核者仍可在独立临时树审该本地 commit', '§5.3 push 失败仍独立临时树审本地 commit');
	mustInclude(fallbackSection, '评论 API 失败', '§5.3 评论 API 失败');
	mustInclude(fallbackSection, 'Hub 四段报告，作为正式审核记录', '§5.3 评论 API 失败以 Hub 四段报告为正式记录');
	mustInclude(fallbackSection, '恢复后补评论仅建议、不强制、不阻塞', '§5.3 恢复后补评论仅建议不强制不阻塞');
	mustInclude(fallbackSection, '交付通道=分支/本地commit', '§5.3 报告写交付通道');
	mustInclude(fallbackSection, '不因通道变化跳过独立审核或降低审核标准', '§5.3 不降审核标准');

	// 200 空 body 不等于合并成功，必须 GET 复核 merged:true 与 merge_commit_sha。
	mustInclude(nonNegotiablesSection, '`POST /merge` 返回 200 + 空 body ≠ 成功', '§6 POST /merge 200 空 body');
	mustInclude(nonNegotiablesSection, '`GET /pulls/<n>` 看 `merged:true` + `merge_commit_sha`', '§6 200 空 body 必须 GET 复核');

	// 旧规则文案不得残留（避免技能里继续教「开发不 push/不开 PR、合并角色负责 push/提 PR」）。
	const OLD_RULES = [
		'开发不自行开 PR',
		'合并角色负责推送',
		'合并角色负责 push',
		'不要按旧流程让开发推分支/提 PR',
		'不 push、不自行开 PR、不合并',
		'负责 push 已有开发分支',
		'不要自己 push',
		'开发不 push',
		'开发不自行开 PR，合并角色负责推送与 PR',
	];
	for (const oldRule of OLD_RULES) {
		assert.ok(!realSkillText.includes(oldRule), `真实 pr-delivery 不应再出现旧规则文案：${oldRule}`);
	}
	assert.equal((await resolveApprovedSkill('pr-delivery')).status, 'ready');

	const dev = await spawnAndPrompt({ agent: newForkCard.id, goal: '开发阶段联合回归', delivery: 'git', stage: 'develop' });
	assert.ok(dev.prompt.includes('已审核交付技能（pr-delivery'));
	assert.ok(dev.prompt.includes('这是 git 开发步骤'));
	assert.match(dev.prompt, /推送开发分支（全限定 HEAD:refs\/heads\/<branch>，ls-remote 复核 sha）并创建 PR（五段描述/);
	assert.match(dev.prompt, /hub_report 写 PR #、分支\/commit、测试命令与关键输出/);
	assert.match(dev.prompt, /不要改 base，不要合并/);
	assert.match(dev.prompt, /打回后在同一 worktree \/ 同一分支 \/ 同一 PR 继续改并 push，不新建 PR/);
	assert.match(dev.prompt, /交付回退通道写清分支\/commit 与阻断原因/);
	assert.ok(dev.prompt.includes(LEAVE_WORKING_TREE_ALONE));
	assert.match(dev.prompt, /用 `sed -n '<行>p'` 复核/);

	const merge = await spawnAndPrompt({
		agent: newForkCard.id,
		goal: '合并阶段联合回归',
		delivery: 'git',
		stage: 'merge',
		allowShared: true,
	});
	assert.ok(merge.prompt.includes('已审核交付技能（pr-delivery'));
	assert.ok(merge.prompt.includes('这是合并步骤'));
	assert.match(merge.prompt, /PR 已由开发创建/);
	assert.match(merge.prompt, /只做机械合并：核对 PR 当前 head SHA 等于审核通过 SHA、mergeable 且合成面已收敛/);
	assert.match(merge.prompt, /不重审/);
	assert.match(merge.prompt, /以 merge commit 合并（禁止 squash \/ rebase、不删分支）/);
	assert.match(merge.prompt, /GET 复核 merged:true 与 merge_commit_sha/);
	assert.match(merge.prompt, /不要改业务代码，不要新开 worktree/);
	assert.match(merge.prompt, /遇到 PR 冲突 \/ merge 被拒 \/ API 异常/);
	assert.match(merge.prompt, /evidence:\[PR #、当前 base SHA、冲突文件、审核通过 SHA\]/);
	assert.match(merge.prompt, /不要自己解冲突，不要动 base 工作区/);
	assert.match(merge.prompt, /复审通过并取得合并授权后再合/);
	assert.match(merge.prompt, /审核通过不等于合并授权/);
	assert.match(merge.prompt, /交直接派发会话协调原开发步骤/);
	assert.match(merge.prompt, /无树普通 git\/merge 冲突：立即停，不动 base/);
	assert.match(merge.prompt, /仅确实带树执行 mergeStep 的已有自动委派才等待，不重复派/);
	assert.match(merge.prompt, /技术冲突不要直接问用户/);
	assert.ok(merge.prompt.includes(LEAVE_WORKING_TREE_ALONE));

	const OLD_PROMPT_RULES = [
		'不要自己 push / 提 PR / 合并',
		'push 与 PR 由授权的合并步骤执行者负责',
		'不 push、不自行开 PR、不合并',
		'用 git push origin <开发分支> 推送已有分支、提/更新 PR',
		'授权的合并步骤执行者负责 push 已有开发分支',
		'遇到 PR 冲突 / push 被拒 / base 同步冲突',
	];
	for (const oldRule of OLD_PROMPT_RULES) {
		assert.ok(!dev.prompt.includes(oldRule), `develop 提示不应再出现旧规则文案：${oldRule}`);
		assert.ok(!merge.prompt.includes(oldRule), `merge 提示不应再出现旧规则文案：${oldRule}`);
	}
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}
await reportGate({
	name: 'check-delivery-skill',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length
		? `${failures.length} 项失败：${failures.join('；')}`
		: `${passed} 项通过（新 fork 代码交付首次提示按需读取已审核 pr-delivery；旧卡/非交付/异常状态不注入且只读）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
