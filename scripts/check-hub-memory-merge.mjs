#!/usr/bin/env node
/**
 * 回归检查：fork 是一次性配置复制 + 父卡 `MEMORY.md` 快照（P4a 卡片生命周期简化）。
 *
 *   node scripts/check-hub-memory-merge.mjs
 *
 * 守住的边界：
 *  ① fork 复制父卡配置（tools / skills / sections / sectionTexts / model / thinking / prompt），
 *     父卡有非空 `MEMORY.md` 就**逐字节**快照到子卡（含无末行换行 / CRLF，不许 trim 重写）；
 *  ② 不复制经验账本（`experience.jsonl`），子卡经验从空开始；
 *  ③ 父卡没有 / 只有空白 `MEMORY.md` → 子卡不建空文件；
 *  ④ 新卡是普通卡：没有临时生命周期字段、没有 fork 深度 1 / 存活上限 5；
 *     `base → domain` 与再 fork 都按普通新卡生成；
 *  ⑤ CARD 序列化与读取不再包含 maxActive / ephemeral / forkOf / forkTaskId / mergedInto /
 *     mergedAt / mergedFrom / mergedPartial / retired / pendingConfigMerge / memoryDocFrom / memoryDocHash；
 *     老卡里这些键被忽略（旧 ephemeral 卡按普通卡保留，旧 maxActive=0 不拦）；
 *  ⑥ 临时卡生命周期入口（patchCardMeta / mergeDiff / mergeApply / trashCard / deliverIncomingMemory /
 *     memoryDocState / scanOrphanCardDirs / drainTrash / TRASH_DIR）已删除；
 *  ⑦ environment / orchestrator 仍不可 fork。
 *
 * 用**真的** `agent/cards.ts`（`PI_AGENTS_DIR` / `PI_RUNTIME_DIR` 指临时目录，卡与记忆都真落盘）。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-memory-merge-'));
const agentsDir = join(sandbox, 'agents');
process.env.PI_AGENTS_DIR = agentsDir;
process.env.PI_RUNTIME_DIR = sandbox;

const paths = await import(join(root, 'server/paths.ts'));
const agentCards = await import(join(root, 'server/agent/cards.ts'));

/* ------------------------------ 红线自证 ------------------------------ */

assert.equal(paths.AGENTS_DIR, resolve(agentsDir), '夹具前提：AGENTS_DIR 必须落在临时沙箱里（不许写 runtime/）');
assert.equal(typeof agentCards.forkAgent, 'function', '缺少 forkAgent');
for (const removed of [
	'patchCardMeta',
	'mergeDiff',
	'mergeApply',
	'trashCard',
	'deliverIncomingMemory',
	'memoryDocState',
	'scanOrphanCardDirs',
	'drainTrash',
	'TRASH_DIR',
	'TRASH_RETENTION_DAYS',
]) {
	assert.equal(agentCards[removed], undefined, `${removed} 属于已删除的临时卡生命周期，不该再导出`);
}

/* ------------------------------ 夹具 ------------------------------ */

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
		console.error('     ', error instanceof Error ? error.stack ?? error.message : String(error));
	}
}

function writeCard(id, options = {}) {
	const {
		kind = 'domain',
		domain = 'docs',
		tools = ['read', 'bash'],
		skills = [],
		sections = [],
		sectionTexts = {},
		model = 'probe/model',
		thinking = 'high',
		description = `${id} 的夹具说明`,
		status = 'active',
		body = '夹具卡正文。',
		extraLines = [],
	} = options;
	const dir = join(paths.AGENTS_DIR, id);
	mkdirSync(dir, { recursive: true });
	const lines = [
		'---',
		`id: ${id}`,
		`kind: ${kind}`,
		`domain: ${domain}`,
		'appliesTo: []',
		`tools: [${tools.join(', ')}]`,
		'mcp: []',
		`skills: [${skills.join(', ')}]`,
		...(sections.length ? [`sections: [${sections.join(', ')}]`] : []),
		...Object.entries(sectionTexts).flatMap(([name, text]) => [`sectionTexts:`, `  ${name}: |-4`, ...text.split('\n').map((line) => `      ${line}`)]),
		`model: ${model}`,
		`thinking: ${thinking}`,
		`description: "${description}"`,
		'parent: null',
		'forkedAt: null',
		'forkOffset: 0',
		'expiresAt: null',
		'external: false',
		`status: ${status}`,
		...extraLines,
		'---',
		'',
		body,
		'',
	];
	writeFileSync(join(dir, 'CARD.md'), lines.join('\n'), 'utf8');
}

function writeMemory(id, bytes) {
	const dir = join(paths.AGENTS_DIR, id, 'memory');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'MEMORY.md'), bytes);
}
const memoryDocOf = (id) => join(paths.AGENTS_DIR, id, 'memory', 'MEMORY.md');
const experienceOf = (id) => join(paths.AGENTS_DIR, id, 'memory', 'experience.jsonl');

function writeExperience(id, lines) {
	const dir = join(paths.AGENTS_DIR, id, 'memory');
	mkdirSync(dir, { recursive: true });
	writeFileSync(experienceOf(id), lines.map((line) => `${JSON.stringify(line)}\n`).join(''), 'utf8');
}

writeCard('base', { kind: 'base', domain: 'general', tools: ['read'], body: 'base 原型：只读。' });
writeCard('agent-parent', {
	domain: 'docs',
	tools: ['read', 'bash', 'edit'],
	skills: ['skill-a'],
	sections: ['agent'],
	sectionTexts: { 'agent-notes': '自定义段正文' },
	model: 'probe/parent-model',
	thinking: 'medium',
	description: '文档整理岗位',
	body: '父卡岗位说明。',
});

/* ------------------------------ ① fork 配置复制 + MEMORY 快照 ------------------------------ */

const PARENT_DOC = '# 岗位记忆\n\n## 做法\n- 先跑基线闸门\n- 别照记忆写基线数字\n';

await ok('① fork 复制配置 + 父卡 MEMORY.md 逐字节快照（不 trim / 不改 CRLF）', async () => {
	// 故意没有末行换行、带 CRLF：任何 trim / 换行归一化都会在逐字节比较里露出来。
	const oddBytes = Buffer.from('# 岗位记忆\r\n\r\n- 第一条\r\n- 第二条  ', 'utf8');
	writeMemory('agent-parent', oddBytes);
	const child = await agentCards.forkAgent('agent-parent', {
		name: 'snapshot',
		domain: 'docs',
		description: '快照子卡',
		prompt: '子卡自己的说明。',
	});

	assert.equal(child.id, 'agent-snapshot');
	assert.equal(child.parent, 'agent-parent');
	assert.equal(child.kind, 'variant');
	assert.equal(child.status, 'active');
	assert.deepEqual(child.tools, ['read', 'bash', 'edit'], 'tools 要复制父卡配置');
	assert.deepEqual(child.skills, ['skill-a']);
	assert.deepEqual(child.sections, ['agent']);
	assert.deepEqual(child.sectionTexts, { 'agent-notes': '自定义段正文' });
	assert.equal(child.model, 'probe/parent-model');
	assert.equal(child.thinking, 'medium');
	assert.equal(child.prompt, '子卡自己的说明。');
	assert.equal(child.description, '快照子卡');

	assert.ok(existsSync(memoryDocOf(child.id)), '子卡该复制父卡 MEMORY.md');
	assert.deepEqual(readFileSync(memoryDocOf(child.id)), oddBytes, '子卡 MEMORY.md 必须与父卡逐字节相同');
	assert.equal(existsSync(experienceOf(child.id)), false, '不复制父卡经验账本 experience.jsonl');

	const reloaded = await agentCards.cardById(child.id);
	assert.equal(reloaded?.model, 'probe/parent-model');
	assert.equal(reloaded?.description, '快照子卡');
});

await ok('② 不复制 experience.jsonl：父卡有经验，子卡经验仍从空开始', async () => {
	writeMemory('agent-parent', PARENT_DOC);
	writeExperience('agent-parent', [
		{ v: 1, taskId: 't-parent-1', agent: 'agent-parent', at: Date.now(), outcome: 'done', index: 0, text: '父卡攒的经验' },
		{ v: 1, taskId: 't-parent-2', agent: 'agent-parent', at: Date.now(), outcome: 'partial', index: 0, text: '父卡另一条' },
	]);
	const child = await agentCards.forkAgent('agent-parent', { name: 'no-expr', domain: 'docs' });
	assert.equal(existsSync(experienceOf(child.id)), false, '子卡不许带父卡 experience 副本');
	assert.equal(existsSync(join(paths.AGENTS_DIR, child.id, 'memory', 'journal.jsonl')), false, '旧 journal.jsonl 不再作为记忆');
	assert.equal(existsSync(memoryDocOf(child.id)), true, 'MEMORY.md 快照仍要有');
	assert.deepEqual(readFileSync(memoryDocOf(child.id)), Buffer.from(PARENT_DOC, 'utf8'));
});

/* ------------------------------ ③ 无 MEMORY → 不建空文件 ------------------------------ */

await ok('③ 父卡没有 / 只有空白 MEMORY.md → 子卡不建空文件', async () => {
	writeCard('agent-nodoc');
	const child = await agentCards.forkAgent('agent-nodoc', { name: 'fresh', domain: 'docs' });
	assert.equal(existsSync(memoryDocOf(child.id)), false, '父卡没有 MEMORY.md，子卡不该有');

	writeCard('agent-blank');
	writeMemory('agent-blank', '\n\n   \n');
	const blank = await agentCards.forkAgent('agent-blank', { name: 'blank', domain: 'docs' });
	assert.equal(existsSync(memoryDocOf(blank.id)), false, '只有空白的 MEMORY.md 等同没有，不建空文件');
});

/* ------------------------------ ④ 普通卡：无深度 1 / 上限 5 ------------------------------ */

await ok('④ 不再限深度 1 / 存活上限 5：可再 fork，连 fork 6 张都建得出', async () => {
	writeMemory('agent-parent', PARENT_DOC);
	const first = await agentCards.forkAgent('agent-parent', { name: 'layer1', domain: 'docs' });
	const second = await agentCards.forkAgent(first.id, { name: 'layer2', domain: 'docs' });
	assert.equal(second.parent, first.id, '从 fork 出的卡再 fork 生成普通新卡，不受深度 1 限制');
	assert.ok(readFileSync(memoryDocOf(second.id)).equals(Buffer.from(PARENT_DOC, 'utf8')), '二层 fork 也快照父卡 MEMORY');

	const many = [];
	for (let index = 1; index <= 6; index += 1) {
		many.push(await agentCards.forkAgent('agent-parent', { name: `many-${index}`, domain: 'docs' }));
	}
	assert.equal(new Set(many.map((card) => card.id)).size, 6, '6 张都该有独立 id');
});

/* ------------------------------ ⑤ 字段删除 + 老卡忽略 ------------------------------ */

const REMOVED_FIELDS = [
	'maxActive',
	'ephemeral',
	'forkOf',
	'forkTaskId',
	'mergedInto',
	'mergedAt',
	'mergedFrom',
	'mergedPartial',
	'retired',
	'pendingConfigMerge',
	'memoryDocFrom',
	'memoryDocHash',
];

await ok('⑤ CARD 读取/序列化不再含临时生命周期与指纹字段；老卡这些键被忽略', async () => {
	writeCard('agent-legacy', {
		domain: 'docs',
		status: 'active',
		extraLines: [
			'maxActive: 0',
			'ephemeral: true',
			'forkOf: base',
			'forkTaskId: t-old-1',
			'mergedInto: agent-parent',
			'mergedAt: "2026-12-11T00:00:00.000Z"',
			'mergedFrom: t-old-0',
			'mergedPartial: true',
			'retired: true',
			'pendingConfigMerge: [tools, prompt]',
			'memoryDocFrom: agent-parent',
			'memoryDocHash: deadbeef',
		],
	});
	const legacy = await agentCards.cardById('agent-legacy');
	assert.equal(legacy?.status, 'active');
	for (const field of REMOVED_FIELDS) {
		assert.equal(Object.hasOwn(legacy, field), false, `cardById 不该再带字段 ${field}`);
	}
	const raw = readFileSync(join(paths.AGENTS_DIR, 'agent-legacy', 'CARD.md'), 'utf8');
	for (const field of REMOVED_FIELDS) {
		assert.match(raw, new RegExp(`^${field}:`, 'm'), `夹具前提：老 CARD 里确实有 ${field}`);
	}

	// 旧 ephemeral / retired 卡按普通卡保留：可以 fork，生成的是普通新卡。
	const child = await agentCards.forkAgent('agent-legacy', { name: 'legacy-child', domain: 'docs' });
	assert.equal(child.kind, 'variant');
	const childRaw = readFileSync(join(paths.AGENTS_DIR, child.id, 'CARD.md'), 'utf8');
	for (const field of REMOVED_FIELDS) {
		assert.doesNotMatch(childRaw, new RegExp(`^${field}:`, 'm'), `新 CARD 不该写出 ${field}`);
	}

	// 页面保存走 normalizeForWrite：只写剩余字段，不把旧字段带回来。
	const saved = await agentCards.saveAgent({ ...legacy, description: '保存后的岗位说明' });
	const savedRaw = readFileSync(join(paths.AGENTS_DIR, 'agent-legacy', 'CARD.md'), 'utf8');
	for (const field of REMOVED_FIELDS) {
		assert.equal(Object.hasOwn(saved, field), false, `saveAgent 返回不该带 ${field}`);
		assert.doesNotMatch(savedRaw, new RegExp(`^${field}:`, 'm'), `saveAgent 不该写回 ${field}`);
	}
	assert.match(savedRaw, /^status: active$/m, 'status 字段仍保留（启停只看它）');
	assert.equal(saved.description, '保存后的岗位说明');

	// status=inactive 原样读回。
	writeCard('agent-off', { domain: 'docs', status: 'inactive' });
	assert.equal((await agentCards.cardById('agent-off'))?.status, 'inactive');
});

/* ------------------------------ ⑥ environment / orchestrator 仍不可 fork ------------------------------ */

await ok('⑥ environment / orchestrator 仍不可 fork', async () => {
	await assert.rejects(() => agentCards.forkAgent('environment'), /环境工具集不可 fork/);
	writeCard('agent-orch', { kind: 'orchestrator', domain: 'general' });
	await assert.rejects(() => agentCards.forkAgent('agent-orch'), /主脑（orchestrator）不 fork/);
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-memory-merge',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length
		? `${failures.length} 项失败：${failures.join('；')}`
		: `${passed} 项通过（fork 一次性配置复制 + MEMORY.md 快照；无临时生命周期字段/入口）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
