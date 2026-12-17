#!/usr/bin/env node
/**
 * 回归检查：P3/P4 三个旧数据迁移脚本 + P3 计划回放器。
 *
 *   node scripts/check-hub-minimal-migrations.mjs
 *
 * 覆盖：
 *  A. `migrate-hub-minimal-memory.mjs`：dry-run 不写 / --yes 备份并迁移 / 二次 0 变更 /
 *     混合失败整批不写；journal 逐行映射、未知行原样进 unmigrated、history/.bak/index 删前备份；
 *  B. `migrate-hub-minimal-cards.mjs`：删旧 CARD 字段（ephemeral 卡保留为普通卡）、incoming/.trash
 *     的 journal 迁入目标卡 experience 后清理、备份可回滚、幂等、混合失败不写半份；
 *  C. `migrate-hub-minimal-decisions.mjs`：旧形状归一（删 expiresAt/defer/顶层 optionIds/retract，
 *     deferred→cleared、旧 cleared cause 归一、三条旧 pending 自动 clear 写原因）、dry-run/备份/幂等/失败停；
 *  D. `hub-plan-fold-replay.mjs`：调用 minimal 迁移、投影对齐 steps/doneAt/cancelledAt/closed/taskIds
 *     与步骤配置 owner/verify/dependsOn（由旧树原始未迁数据独立推导）；旧树对照按新口径解释且
 *     0 未解释差异；未解释差异 / 配置篡改 / 漏步骤 / 解析失败必须 exit 非零且点名计划/步骤/字段；
 *     不泄漏 verify 命令正文；旧版假绿与新版真红对照；另在临时副本上回放真实 runtime 语料。
 *  E. `hub-task-fold-replay.mjs`：新侧调用 minimal-tasks 迁移，旧 12 状态 → 新 7 状态 + waitingFor，
 *     夹具覆盖 paused/waiting/blocked/exhausted/interrupted/closing/done，全量回放 0 mustFix 且只读语料。
 *  G. `preflight-hub-minimal-upgrade.mjs`：旧格式与 v2 的未绑定同树收尾父子歧义必须非零阻断并点名
 *     父/子/worktree、只读不改源；合法绑定等待、完整 delegation、终态、无关任务不误报；旧树生成旧数据
 *     与候选迁移后对照（旧/新 reconcile 都会自动选中父任务），且既有迁移 dry-run/回放不阻断。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-minimal-migrations-'));
const memoryScript = join(root, 'scripts/migrate-hub-minimal-memory.mjs');
const cardsScript = join(root, 'scripts/migrate-hub-minimal-cards.mjs');
const decisionsScript = join(root, 'scripts/migrate-hub-minimal-decisions.mjs');
const plansScript = join(root, 'scripts/migrate-hub-minimal-plans.mjs');
const tasksScript = join(root, 'scripts/migrate-hub-minimal-tasks.mjs');
const replayScript = join(root, 'scripts/hub-plan-fold-replay.mjs');
const taskReplayScript = join(root, 'scripts/hub-task-fold-replay.mjs');
const preflightScript = join(root, 'scripts/preflight-hub-minimal-upgrade.mjs');

const failures = [];
let passed = 0;
async function ok(name, fn) {
	try {
		await fn();
		passed += 1;
		console.log('ok  :', name);
	} catch (error) {
		failures.push({ name, error });
		console.error('FAIL:', name);
		console.error('     ', error instanceof Error ? error.stack ?? error.message : String(error));
	}
}

function runScript(script, args, env = {}) {
	return spawnSync(process.execPath, [script, ...args], {
		encoding: 'utf8',
		env: { ...process.env, ...env },
	});
}

/** 新 CLI 回归先把继承的 PI_* 清干净（只留显式给的），防止宿主 runtime 路径渗进被测脚本。 */
function cleanEnv(extra = {}) {
	const env = {};
	for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('PI_')) env[key] = value;
	return { ...env, ...extra };
}

function runCli(script, args, env = {}) {
	return spawnSync(process.execPath, [script, ...args], {
		encoding: 'utf8',
		env: cleanEnv(env),
	});
}

function backupDirs(runtime) {
	return readdirSync(runtime)
		.filter((name) => name.startsWith('.migration-backup-'))
		.sort();
}

function hashTree(dir, skipBackups = true) {
	const out = {};
	const walk = (rel) => {
		for (const name of readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const childRel = rel ? join(rel, name.name) : name.name;
			if (skipBackups && !rel && name.name.startsWith('.migration-backup-')) continue;
			const path = join(dir, childRel);
			if (name.isDirectory()) walk(childRel);
			else if (name.isFile()) {
				out[childRel] = createHash('sha256').update(readFileSync(path)).digest('hex');
			}
		}
	};
	walk('');
	return out;
}

/* ============================== A. memory ============================== */

const memoryGoodJournal = [
	JSON.stringify({ v: 1, ts: 1000, taskId: 't-mem-0001', agent: 'agent-a', outcome: 'done', did: '交付 A', how: '做法 A', pitfalls: ['坑 A'], tools: [], evidence: [] }),
	'{坏 JSON 行原样保留',
	JSON.stringify({ v: 1, ts: 1001, taskId: 't-mem-0001', agent: 'agent-a', outcome: 'partial', did: '交付 B', how: '', pitfalls: [], tools: [], evidence: [] }),
	JSON.stringify({ v: 1, ts: 1002, taskId: 't-mem-0002', agent: 'agent-a', outcome: 'weird-outcome', did: '非法 outcome' }),
].join('\n');

function seedMemoryRuntime(runtime) {
	const memA = join(runtime, 'agents/agent-a/memory');
	mkdirSync(join(memA, 'history'), { recursive: true });
	writeFileSync(join(memA, 'journal.jsonl'), `${memoryGoodJournal}\n`, 'utf8');
	writeFileSync(join(memA, 'MEMORY.md'), '# 方法论 A\n', 'utf8');
	writeFileSync(join(memA, 'MEMORY.md.bak'), '# 旧方法论 A\n', 'utf8');
	writeFileSync(join(memA, 'index.jsonl'), '{"v":1,"id":"index-root"}\n', 'utf8');
	writeFileSync(join(memA, 'history/index.jsonl'), '{"v":1,"id":"v1"}\n', 'utf8');
	writeFileSync(join(memA, 'history/1000-aaaa.md'), '# v1\n', 'utf8');
	const memB = join(runtime, 'agents/agent-b/memory');
	mkdirSync(memB, { recursive: true });
	writeFileSync(
		join(memB, 'journal.jsonl'),
		`${JSON.stringify({ v: 1, ts: 2000, taskId: 't-mem-0003', agent: 'agent-b', outcome: 'failed', did: '交付 C', how: '', pitfalls: [] })}\n`,
		'utf8',
	);
}

await ok('A1 memory：默认 dry-run 不写盘、不建备份', () => {
	const runtime = join(sandbox, 'memory-dry');
	seedMemoryRuntime(runtime);
	const before = hashTree(runtime);
	const result = runScript(memoryScript, ['--runtime', runtime], { PI_RUNTIME_DIR: '/nonexistent' });
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /需要迁移 2/);
	assert.match(result.stdout, /dry-run：没有写盘/);
	assert.deepEqual(hashTree(runtime), before, 'dry-run 一个字节都不改');
	assert.deepEqual(backupDirs(runtime), [], 'dry-run 不建备份目录');
});

await ok('A2 memory：--yes 备份并迁移 journal→experience、未知行→unmigrated、删 history/.bak/index', () => {
	const runtime = join(sandbox, 'memory-write');
	seedMemoryRuntime(runtime);
	const result = runScript(memoryScript, ['--runtime', runtime, '--yes'], { PI_RUNTIME_DIR: '/nonexistent' });
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /已写 2 张卡/);
	const memA = join(runtime, 'agents/agent-a/memory');
	assert.equal(existsSync(join(memA, 'journal.jsonl')), false, 'journal.jsonl 迁移后删除');
	assert.equal(existsSync(join(memA, 'history')), false, 'memory/history 删除');
	assert.equal(existsSync(join(memA, 'MEMORY.md.bak')), false, '.bak 删除');
	assert.equal(existsSync(join(memA, 'index.jsonl')), false, 'index.jsonl 删除');
	assert.equal(readFileSync(join(memA, 'MEMORY.md'), 'utf8'), '# 方法论 A\n', 'MEMORY.md 原样保留');

	const entries = readFileSync(join(memA, 'experience.jsonl'), 'utf8')
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line));
	assert.equal(entries.length, 2);
	assert.deepEqual(Object.keys(entries[0]), ['v', 'taskId', 'agent', 'at', 'outcome', 'index', 'text']);
	assert.equal(entries[0].v, 1);
	assert.equal(entries[0].taskId, 't-mem-0001');
	assert.equal(entries[0].agent, 'agent-a');
	assert.equal(entries[0].at, 1000);
	assert.equal(entries[0].outcome, 'done');
	assert.equal(entries[0].index, 0);
	assert.match(entries[0].text, /^结论：交付 A ｜ 做法：做法 A ｜ 坑：坑 A$/);
	assert.equal(entries[1].index, 1, '同 taskId 的第二条 index 递增');
	assert.equal(entries[1].outcome, 'partial');
	assert.equal('principal' in entries[0], false, '不加 principal');

	const unmigrated = readFileSync(join(memA, 'experience.unmigrated.jsonl'), 'utf8').trim().split('\n');
	assert.equal(unmigrated.length, 2, '坏 JSON 与非法 outcome 两行都原样保留');
	assert.equal(unmigrated[0], '{坏 JSON 行原样保留');
	assert.equal(JSON.parse(unmigrated[1]).outcome, 'weird-outcome');

	const backups = backupDirs(runtime);
	assert.equal(backups.length, 1);
	const backup = join(runtime, backups[0]);
	assert.equal(readFileSync(join(backup, 'agents/agent-a/memory/journal.jsonl'), 'utf8'), `${memoryGoodJournal}\n`);
	assert.equal(readFileSync(join(backup, 'agents/agent-a/memory/history/index.jsonl'), 'utf8'), '{"v":1,"id":"v1"}\n');
	assert.equal(readFileSync(join(backup, 'agents/agent-a/memory/MEMORY.md.bak'), 'utf8'), '# 旧方法论 A\n');
	assert.equal(readFileSync(join(backup, 'agents/agent-a/memory/index.jsonl'), 'utf8'), '{"v":1,"id":"index-root"}\n');
});

await ok('A3 memory：二次 --yes 0 变更、不新建备份', () => {
	const runtime = join(sandbox, 'memory-write');
	const before = hashTree(runtime);
	const backupsBefore = backupDirs(runtime).length;
	const result = runScript(memoryScript, ['--runtime', runtime, '--yes'], { PI_RUNTIME_DIR: '/nonexistent' });
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /需要迁移 0/);
	assert.deepEqual(hashTree(runtime), before, '内容哈希不变');
	assert.equal(backupDirs(runtime).length, backupsBefore, '无改动不建新备份');
});

await ok('A4 memory：混合失败整批不写（合法卡不动、不建备份）', () => {
	const runtime = join(sandbox, 'memory-mixed');
	seedMemoryRuntime(runtime);
	mkdirSync(join(runtime, 'agents/agent-bad/memory/journal.jsonl'), { recursive: true });
	const before = hashTree(runtime);
	const result = runScript(memoryScript, ['--runtime', runtime, '--yes'], { PI_RUNTIME_DIR: '/nonexistent' });
	assert.notEqual(result.status, 0, '有坏卡必须失败');
	assert.match(result.stdout + result.stderr, /agent-bad/);
	assert.deepEqual(hashTree(runtime), before, '整批不写半份');
	assert.deepEqual(backupDirs(runtime), [], '失败不建备份目录');
});

/* ============================== B. cards ============================== */

function legacyCardText(id, extraLines = []) {
	return [
		'---',
		`id: ${id}`,
		'kind: domain',
		'domain: docs',
		'appliesTo: []',
		'tools: [read, bash]',
		'mcp: []',
		'skills: []',
		'model: ""',
		'thinking: high',
		'description: "卡片夹具"',
		'parent: null',
		'forkedAt: null',
		'forkOffset: 0',
		'expiresAt: null',
		'external: false',
		...extraLines,
		'status: active',
		'---',
		'',
		`${id} 的岗位说明正文。`,
		'',
	].join('\n');
}

function seedCardsRuntime(runtime) {
	const legacyDir = join(runtime, 'agents/agent-legacy');
	mkdirSync(legacyDir, { recursive: true });
	writeFileSync(
		join(legacyDir, 'CARD.md'),
		legacyCardText('agent-legacy', [
			'maxActive: 0',
			'ephemeral: false',
			'forkOf: null',
			'forkTaskId: null',
			'mergedInto: null',
			'mergedAt: null',
			'mergedFrom: null',
			'mergedPartial: false',
			'retired: false',
			'memoryDocFrom: null',
			'memoryDocHash: null',
		]),
		'utf8',
	);
	const ephemeralDir = join(runtime, 'agents/agent-ephemeral');
	mkdirSync(ephemeralDir, { recursive: true });
	writeFileSync(
		join(ephemeralDir, 'CARD.md'),
		legacyCardText('agent-ephemeral', [
			'maxActive: 1',
			'ephemeral: true',
			'forkOf: agent-legacy',
			'forkTaskId: t-card-0001',
			'mergedInto: agent-legacy',
			'mergedAt: "2026-12-01T00:00:00.000Z"',
			'mergedFrom: t-card-0001',
			'mergedPartial: true',
			'retired: true',
			'pendingConfigMerge: [tools, prompt]',
			'memoryDocFrom: agent-legacy',
			'memoryDocHash: deadbeef',
		]).replace('status: active', 'status: inactive'),
		'utf8',
	);
	const incomingSlots = join(legacyDir, 'incoming/slot-1');
	mkdirSync(incomingSlots, { recursive: true });
	writeFileSync(
		join(incomingSlots, 'journal.jsonl'),
		`${JSON.stringify({ v: 1, ts: 3000, taskId: 't-in-0001', agent: 'agent-child', outcome: 'done', did: 'incoming 交付', how: 'incoming 做法', pitfalls: [] })}\n`,
		'utf8',
	);
	writeFileSync(join(incomingSlots, 'MEMORY.md'), '# incoming 子卡记忆\n', 'utf8');
	writeFileSync(join(incomingSlots, 'meta.json'), '{"v":1,"cardId":"agent-child"}\n', 'utf8');
	const incomingEmpty = join(legacyDir, 'incoming/slot-2');
	mkdirSync(incomingEmpty, { recursive: true });
	writeFileSync(join(incomingEmpty, 'MEMORY.md'), '# 只有记忆，人工归档\n', 'utf8');
	const trashChild = join(runtime, 'agents/.trash/agent-child-1796978548124');
	mkdirSync(join(trashChild, 'memory'), { recursive: true });
	writeFileSync(join(trashChild, 'CARD.md'), legacyCardText('agent-child', ['parent: agent-legacy', 'mergedInto: agent-legacy', 'ephemeral: true']), 'utf8');
	writeFileSync(
		join(trashChild, 'memory/journal.jsonl'),
		`${JSON.stringify({ v: 1, ts: 4000, taskId: 't-trash-0001', agent: 'agent-child', outcome: 'failed', did: 'trash 交付', how: '', pitfalls: ['trash 坑'] })}\n`,
		'utf8',
	);
	const trashOrphan = join(runtime, 'agents/.trash/web-orphan-1796971024718');
	mkdirSync(join(trashOrphan, 'memory'), { recursive: true });
	writeFileSync(join(trashOrphan, 'memory/MEMORY.md'), '# 孤儿回收站记忆\n', 'utf8');
	mkdirSync(join(runtime, 'mainAgent'), { recursive: true });
	writeFileSync(join(runtime, 'mainAgent/CARD.md'), legacyCardText('main', ['maxActive: 3', 'retired: false']), 'utf8');
}

await ok('B1 cards：dry-run 不写盘、不删 incoming/.trash、不建备份', () => {
	const runtime = join(sandbox, 'cards-dry');
	seedCardsRuntime(runtime);
	const before = hashTree(runtime);
	const result = runScript(cardsScript, ['--runtime', runtime], { PI_RUNTIME_DIR: '/nonexistent' });
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /需要迁移 \d+ 项/);
	assert.match(result.stdout, /dry-run：没有写盘/);
	assert.deepEqual(hashTree(runtime), before);
	assert.deepEqual(backupDirs(runtime), []);
});

await ok('B2 cards：--yes 删旧 CARD 字段、ephemeral 卡保留为普通卡、incoming/.trash 迁移并清理、写前备份', () => {
	const runtime = join(sandbox, 'cards-write');
	seedCardsRuntime(runtime);
	const result = runScript(cardsScript, ['--runtime', runtime, '--yes'], { PI_RUNTIME_DIR: '/nonexistent' });
	assert.equal(result.status, 0, result.stderr || result.stdout);
	const legacyText = readFileSync(join(runtime, 'agents/agent-legacy/CARD.md'), 'utf8');
	for (const field of [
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
		'maxActive',
	]) {
		assert.equal(new RegExp(`^${field}:`, 'm').test(legacyText), false, `旧字段 ${field} 必须删除`);
	}
	assert.match(legacyText, /agent-legacy 的岗位说明正文。/, '正文保留');
	assert.equal(existsSync(join(runtime, 'agents/agent-ephemeral/CARD.md')), true, '旧 ephemeral 卡保留为新卡（不退役/不删除）');
	const ephemeralText = readFileSync(join(runtime, 'agents/agent-ephemeral/CARD.md'), 'utf8');
	assert.match(ephemeralText, /^status: inactive$/m, 'status 原样保留，启停只看 status');
	assert.equal(/^(ephemeral|forkOf|retired|maxActive):/m.test(ephemeralText), false);
	assert.equal(/^maxActive:/m.test(readFileSync(join(runtime, 'mainAgent/CARD.md'), 'utf8')), false, 'mainAgent CARD 也清字段');

	const experience = readFileSync(join(runtime, 'agents/agent-legacy/memory/experience.jsonl'), 'utf8')
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line));
	assert.deepEqual(experience.map((entry) => entry.taskId).sort(), ['t-in-0001', 't-trash-0001']);
	assert.equal(experience.every((entry) => entry.v === 1 && typeof entry.index === 'number' && entry.text.length > 0), true);
	assert.equal(existsSync(join(runtime, 'agents/agent-legacy/incoming')), false, 'incoming/ 清理');
	assert.equal(existsSync(join(runtime, 'agents/.trash')), false, '.trash/ 清理');

	const backups = backupDirs(runtime);
	assert.equal(backups.length, 1);
	const backup = join(runtime, backups[0]);
	assert.match(readFileSync(join(backup, 'agents/agent-legacy/CARD.md'), 'utf8'), /^maxActive: 0$/m, '备份是旧 CARD 原文');
	assert.equal(existsSync(join(backup, 'agents/agent-legacy/incoming/slot-1/MEMORY.md')), true, 'incoming 非账本文件人工归档进备份');
	assert.equal(existsSync(join(backup, 'agents/.trash/agent-child-1796978548124/memory/journal.jsonl')), true, '.trash 原文备份');
});

await ok('B3 cards：二次 --yes 0 变更、不新建备份', () => {
	const runtime = join(sandbox, 'cards-write');
	const before = hashTree(runtime);
	const backupsBefore = backupDirs(runtime).length;
	const result = runScript(cardsScript, ['--runtime', runtime, '--yes'], { PI_RUNTIME_DIR: '/nonexistent' });
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /需要迁移 0 项/);
	assert.deepEqual(hashTree(runtime), before);
	assert.equal(backupDirs(runtime).length, backupsBefore);
});

await ok('B4 cards：混合失败整批不写（坏 CARD 整批失败、合法卡/ incoming 不动、不建备份）', () => {
	const runtime = join(sandbox, 'cards-mixed');
	seedCardsRuntime(runtime);
	mkdirSync(join(runtime, 'agents/agent-bad'), { recursive: true });
	writeFileSync(join(runtime, 'agents/agent-bad/CARD.md'), '---\nid: agent-bad\nmaxActive: 1\n没有闭合 frontmatter\n', 'utf8');
	const before = hashTree(runtime);
	const result = runScript(cardsScript, ['--runtime', runtime, '--yes'], { PI_RUNTIME_DIR: '/nonexistent' });
	assert.notEqual(result.status, 0);
	assert.match(result.stdout + result.stderr, /agent-bad/);
	assert.deepEqual(hashTree(runtime), before, '合法卡与 incoming 都不能被写半份');
	assert.deepEqual(backupDirs(runtime), []);
});

/* ============================== C. decisions ============================== */

function seedDecisionsRuntime(runtime) {
	const dir = join(runtime, 'hub/decisions');
	mkdirSync(dir, { recursive: true });
	const write = (id, obj) => writeFileSync(join(dir, `${id}.json`), `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
	write('req-mxid1vqu-d7e1', {
		v: 1,
		id: 'req-mxid1vqu-d7e1',
		batchId: 'batch-old-0001',
		from: { sessionId: 's-worker', taskId: 't-old-0001', agent: 'agent-a', depth: 1 },
		to: 'parent',
		toSessionId: 's-parent',
		question: '旧 pending 问题',
		options: [{ id: 'a', label: 'A' }],
		multi: false,
		status: 'pending',
		path: [],
		createdAt: 100,
		updatedAt: 200,
		expiresAt: 999999,
		defer: { at: 150 },
		retract: true,
	});
	write('req-old-defer-0001', {
		v: 1,
		id: 'req-old-defer-0001',
		batchId: 'batch-old-0002',
		from: { sessionId: 's-worker', taskId: 't-old-0002', agent: null, depth: 2 },
		to: 'session:s-legacy',
		toSessionId: 's-legacy',
		question: '旧 deferred 已收回',
		options: [],
		multi: false,
		status: 'deferred',
		path: [{ sessionId: 'script:hub-retract-decisions', at: 250, note: '收回（不回答）：旧原因' }],
		createdAt: 210,
		updatedAt: 250,
		cleared: {
			at: 250,
			cause: 'requester-retracted',
			reason: '旧原因',
			by: { kind: 'script', sessionId: 'script:hub-retract-decisions' },
		},
	});
	write('req-old-answered-01', {
		v: 1,
		id: 'req-old-answered-01',
		batchId: 'batch-old-0003',
		from: { sessionId: 's-worker', taskId: 't-old-0003', agent: 'agent-a', depth: 1 },
		to: 'user',
		toSessionId: null,
		question: '已答问题',
		options: [{ id: 'a', label: 'A', hint: '推荐' }],
		multi: false,
		status: 'answered',
		answer: { optionIds: ['a'], textBy: 'user' },
		answeredBy: { kind: 'user', at: 320 },
		path: [],
		createdAt: 300,
		updatedAt: 320,
		expiresAt: 999999,
		optionIds: ['a'],
		retract: false,
	});
	write('req-old-pending-0002', {
		v: 1,
		id: 'req-old-pending-0002',
		batchId: 'batch-old-0004',
		from: { sessionId: 's-worker', taskId: 't-old-0004', agent: null, depth: 1 },
		to: 'parent',
		toSessionId: 's-parent',
		question: '普通旧 pending（不在点名清单）',
		options: [],
		multi: false,
		status: 'pending',
		path: [],
		createdAt: 400,
		updatedAt: 400,
		expiresAt: 999999,
	});
}

await ok('C1 decisions：dry-run 不写、不建备份', () => {
	const runtime = join(sandbox, 'dec-dry');
	seedDecisionsRuntime(runtime);
	const before = hashTree(runtime);
	const result = runScript(decisionsScript, ['--runtime', runtime], { PI_RUNTIME_DIR: '/nonexistent' });
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /需要迁移 4/);
	assert.match(result.stdout, /dry-run：没有写盘/);
	assert.deepEqual(hashTree(runtime), before);
	assert.deepEqual(backupDirs(runtime), []);
});

await ok('C2 decisions：--yes 归一旧形状、三条旧 pending clear 写原因、写前备份', () => {
	const runtime = join(sandbox, 'dec-write');
	seedDecisionsRuntime(runtime);
	const result = runScript(decisionsScript, ['--runtime', runtime, '--yes'], { PI_RUNTIME_DIR: '/nonexistent' });
	assert.equal(result.status, 0, result.stderr || result.stdout);
	const read = (id) => JSON.parse(readFileSync(join(runtime, 'hub/decisions', `${id}.json`), 'utf8'));
	const special = read('req-mxid1vqu-d7e1');
	assert.equal(special.status, 'cleared');
	assert.equal(special.cleared.cause, 'stale');
	assert.match(special.cleared.reason, /旧 pending 决策由 P3 迁移自动 clear/);
	for (const field of ['expiresAt', 'defer', 'retract', 'optionIds']) assert.equal(field in special, false, `顶层 ${field} 已删`);

	const deferred = read('req-old-defer-0001');
	assert.equal(deferred.status, 'cleared');
	assert.equal(deferred.cleared.cause, 'stale', '旧 requester-retracted → stale');
	assert.equal(deferred.cleared.reason, '旧原因');
	assert.equal(deferred.to, 'parent', '旧 session: 去向收敛为 parent');

	const answered = read('req-old-answered-01');
	assert.equal(answered.status, 'answered');
	assert.deepEqual(answered.answer.optionIds, ['a'], 'answer.optionIds 保留');
	assert.equal('expiresAt' in answered, false);
	assert.equal('optionIds' in answered, false, '顶层 optionIds 收窄字段删除');
	assert.equal('retract' in answered, false);
	assert.equal(answered.defaultOptionId, undefined);

	const pending = read('req-old-pending-0002');
	assert.equal(pending.status, 'pending', '不在点名清单的 pending 保留');
	assert.equal(pending.to, 'parent');
	assert.equal('expiresAt' in pending, false, '旧 expiresAt 删掉但不自动过期');

	const backups = backupDirs(runtime);
	assert.equal(backups.length, 1);
	const backup = join(runtime, backups[0]);
	assert.equal(JSON.parse(readFileSync(join(backup, 'hub/decisions/req-mxid1vqu-d7e1.json'), 'utf8')).status, 'pending', '备份是旧原文');
});

await ok('C3 decisions：二次 --yes 0 变更、不新建备份', () => {
	const runtime = join(sandbox, 'dec-write');
	const before = hashTree(runtime);
	const backupsBefore = backupDirs(runtime).length;
	const result = runScript(decisionsScript, ['--runtime', runtime, '--yes'], { PI_RUNTIME_DIR: '/nonexistent' });
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /需要迁移 0/);
	assert.deepEqual(hashTree(runtime), before);
	assert.equal(backupDirs(runtime).length, backupsBefore);
});

await ok('C4 decisions：混合失败整批不写（坏 JSON 整批失败、合法文件不动、不建备份）', () => {
	const runtime = join(sandbox, 'dec-mixed');
	seedDecisionsRuntime(runtime);
	writeFileSync(join(runtime, 'hub/decisions/req-bad-0001.json'), '{不是 JSON', 'utf8');
	const before = hashTree(runtime);
	const result = runScript(decisionsScript, ['--runtime', runtime, '--yes'], { PI_RUNTIME_DIR: '/nonexistent' });
	assert.notEqual(result.status, 0);
	assert.match(result.stdout + result.stderr, /req-bad-0001/);
	assert.deepEqual(hashTree(runtime), before);
	assert.deepEqual(backupDirs(runtime), []);
});

/* ============================== D. plan fold replay ============================== */

function buildOldTree(ref = '9753478', dirName = 'old-tree') {
	const oldTree = join(sandbox, dirName);
	mkdirSync(oldTree, { recursive: true });
	const archive = spawnSync('git', ['archive', ref], { cwd: root, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
	assert.equal(archive.status, 0, `git archive ${ref} 失败：${archive.stderr?.toString?.() ?? ''}`);
	const extract = spawnSync('tar', ['-x', '-C', oldTree], { input: archive.stdout });
	assert.equal(extract.status, 0, `解包旧树失败：${extract.stderr?.toString?.() ?? ''}`);
	symlinkSync(join(root, 'node_modules'), join(oldTree, 'node_modules'), 'dir');
	return oldTree;
}

function oldPlanFixture(id, { close = true } = {}) {
	return {
		v: 1,
		id,
		parentSessionId: 'web-main',
		goal: `回放夹具 ${id}`,
		delivery: 'shared',
		parentPlanId: null,
		parentStepId: null,
		rootPlanId: id,
		supersedesPlanId: null,
		createdAt: 1000,
		updatedAt: 5000,
		createdBy: { sessionId: 'web-main', taskId: null, agent: 'main' },
		context: {
			workspaceId: 'ws',
			delivery: 'shared',
			baseRef: 'HEAD',
			baseCommit: null,
			isolation: 'shared',
			allowedAgents: [],
			depth: 0,
			maxFanout: 2,
			credentialScopes: [],
		},
		template: 'shared',
		rev: 3,
		nudgeAt: null,
		steps: [
			{ id: 'dispatch', kind: 'dispatch', title: '派活', owner: 'main', dependsOn: [], criteria: [], verify: '', note: '' },
			{ id: 'develop', kind: 'develop', title: '开发', owner: 'worker', dependsOn: ['dispatch'], criteria: [], verify: '', note: '' },
			{ id: 'accept', kind: 'accept', title: '验收', owner: 'main', dependsOn: ['develop'], criteria: [], verify: '', note: '' },
			{ id: 'cleanup', kind: 'cleanup', title: '清理', owner: 'main', dependsOn: ['accept'], criteria: [], verify: '', note: '' },
		],
		...(close ? {} : {}),
	};
}

function seedReplayRuntime(runtime, { close = true } = {}) {
	const planDir = join(runtime, 'hub/plans/p-replay-0001');
	mkdirSync(planDir, { recursive: true });
	writeFileSync(join(planDir, 'plan.json'), `${JSON.stringify(oldPlanFixture('p-replay-0001', { close }), null, 2)}\n`, 'utf8');
	const judgments = [
		{ kind: 'acceptance', step: 'develop', value: 'accepted', reason: '通过', at: 2000, by: 'main', rev: 2 },
		{ kind: 'acceptance', step: 'accept', value: 'waived', reason: '跳过验收', at: 3000, by: 'main', rev: 3 },
		{ kind: 'cleanup', ledger: { baseHead: null, removed: [], skipped: [], blocked: [] }, at: 3500, by: 'main', rev: 4 },
		...(close ? [{ kind: 'close', outcome: 'done', reason: '做完了', evidence: [], at: 4000, by: 'main', rev: 5 }] : []),
	];
	writeFileSync(join(planDir, 'judgments.jsonl'), `${judgments.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
	const tasksDir = join(runtime, 'hub/tasks');
	mkdirSync(tasksDir, { recursive: true });
	writeFileSync(
		join(tasksDir, 't-replay-0001.jsonl'),
		`${JSON.stringify({
			kind: 'created',
			at: 1500,
			by: 'system',
			ref: 'created',
			id: 't-replay-0001',
			goal: '回放任务',
			title: '回放任务',
			agent: 'agent-dev',
			parentSessionId: 'web-main',
			parent: { sessionId: 'web-main', taskId: null, agent: 'main' },
			depth: 1,
			delivery: 'shared',
			stage: 'develop',
			planId: 'p-replay-0001',
			stepId: 'develop',
			workspaceId: 'ws',
			isolation: { mode: 'shared', reason: '夹具', write: false, blockedBy: null },
			budget: { maxMs: 60_000, maxTokens: 100_000 },
		})}\n`,
		'utf8',
	);
}

function seedReplayPlanOnly(runtime, plan, judgments) {
	const planDir = join(runtime, 'hub/plans', plan.id);
	mkdirSync(planDir, { recursive: true });
	writeFileSync(join(planDir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
	writeFileSync(join(planDir, 'judgments.jsonl'), `${judgments.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
}

function replayTamperProjection(id = 'p-replay-0001') {
	return [
		{
			id,
			status: 'done',
			closed: true,
			close: { outcome: 'done', reason: '做完了', at: 4000, by: 'main', cleanup: null },
			steps: [
				{ id: 'dispatch', status: 'pending', acceptance: { state: 'pending' }, removed: false, taskIds: [] },
				{ id: 'develop', status: 'done', acceptance: { state: 'accepted' }, removed: false, taskIds: [] },
				{ id: 'accept', status: 'skipped', acceptance: { state: 'waived' }, removed: false, taskIds: [] },
				{ id: 'cleanup', status: 'pending', acceptance: { state: 'pending' }, removed: false, taskIds: [] },
			],
		},
	];
}

function buildTamperStubTree() {
	const stubTree = join(sandbox, 'replay-stub-tamper');
	mkdirSync(join(stubTree, 'server/hub'), { recursive: true });
	writeFileSync(
		join(stubTree, 'server/hub/plan-store.ts'),
		`import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
export async function listPlanViews() {
	const config = JSON.parse(readFileSync(process.env.PI_REPLAY_STUB_PROJECTION, 'utf8'));
	const action = config.tamper;
	if (action) {
		const work = dirname(process.env.PI_RUNTIME_DIR);
		const planPath = join(work, 'new/hub/plans', action.planId, 'plan.json');
		const plan = JSON.parse(readFileSync(planPath, 'utf8'));
		const step = plan.steps.find((item) => item.id === action.step);
		if (action.kind === 'verify') step.verify = action.value;
		else if (action.kind === 'owner') step.owner = action.value;
		else if (action.kind === 'dependsOn') step.dependsOn = action.value;
		else if (action.kind === 'remove-step') plan.steps = plan.steps.filter((item) => item.id !== action.step);
		writeFileSync(planPath, JSON.stringify(plan, null, 2) + '\\n');
	}
	return config.projection;
}
`,
		'utf8',
	);
	return stubTree;
}

function buildOldReplayScript() {
	const tree = join(sandbox, 'old-replay-tree');
	mkdirSync(join(tree, 'scripts'), { recursive: true });
	const show = spawnSync(
		'git',
		['show', 'd1218d2508983ccf98a74914aff84f85b4b005e0:scripts/hub-plan-fold-replay.mjs'],
		{ cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
	);
	assert.equal(show.status, 0, `读取旧版回放脚本失败：${show.stderr ?? ''}`);
	const script = join(tree, 'scripts/hub-plan-fold-replay.mjs');
	writeFileSync(script, show.stdout, 'utf8');
	symlinkSync(join(root, 'server'), join(tree, 'server'), 'dir');
	symlinkSync(join(root, 'node_modules'), join(tree, 'node_modules'), 'dir');
	for (const name of ['migrate-hub-minimal-tasks.mjs', 'migrate-hub-minimal-plans.mjs']) {
		symlinkSync(join(root, 'scripts', name), join(tree, 'scripts', name));
	}
	return script;
}

function buildProtectedWork(label) {
	const work = join(sandbox, `replay-protected-work-${label}`);
	mkdirSync(join(work, 'run-user-existing'), { recursive: true });
	writeFileSync(join(work, 'sentinel.txt'), 'KEEP-ME\n', 'utf8');
	writeFileSync(join(work, 'run-user-existing/keep.txt'), 'KEEP-USER-RUN\n', 'utf8');
	return work;
}

function assertProtectedWork(work, label) {
	assert.equal(readFileSync(join(work, 'sentinel.txt'), 'utf8'), 'KEEP-ME\n', `${label}：哨兵文件不能变`);
	assert.equal(
		readFileSync(join(work, 'run-user-existing/keep.txt'), 'utf8'),
		'KEEP-USER-RUN\n',
		`${label}：用户已有的 run-* 目录不能被删改`,
	);
	assert.deepEqual(
		readdirSync(work).sort(),
		['run-user-existing', 'sentinel.txt'],
		`${label}：只清理本次回放自己的 run-* 子目录`,
	);
}

await ok('D1 replay：旧树对照按新口径解释，0 未解释差异 exit 0（回放旧语料夹具）', () => {
	const oldTree = buildOldTree('dd2835c');
	const runtime = join(sandbox, 'replay-ok');
	seedReplayRuntime(runtime);
	const before = hashTree(runtime);
	const result = runScript(
		replayScript,
		['--runtime', runtime, '--old-tree', oldTree, '--work', join(sandbox, 'replay-work-ok')],
		{ PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' },
	);
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /未解释差异 0 条/);
	assert.match(result.stdout, /回放通过/);
	assert.deepEqual(hashTree(runtime), before, '真实语料只读（沙箱内迁移）');
});

await ok('D2 replay：未解释差异必须 exit 非零（旧树投影 taskIds 对不上）', () => {
	const runtime = join(sandbox, 'replay-bad');
	seedReplayRuntime(runtime);
	const stubTree = join(sandbox, 'replay-stub-old');
	mkdirSync(join(stubTree, 'server/hub'), { recursive: true });
	writeFileSync(
		join(stubTree, 'server/hub/plan-store.ts'),
		`import { readFileSync } from 'node:fs';
export async function listPlanViews() {
	return JSON.parse(readFileSync(process.env.PI_REPLAY_STUB_PROJECTION, 'utf8'));
}
`,
		'utf8',
	);
	const projection = join(sandbox, 'replay-stub-projection.json');
	writeFileSync(
		projection,
		JSON.stringify([
			{
				id: 'p-replay-0001',
				status: 'done',
				closed: true,
				close: { outcome: 'done', reason: '做完了', at: 4000, by: 'main', cleanup: null },
				steps: [
					{ id: 'dispatch', status: 'pending', acceptance: 'pending', removed: false, doneAt: null, cancelledAt: null, taskIds: [] },
					{ id: 'develop', status: 'done', acceptance: 'accepted', removed: false, doneAt: 2000, cancelledAt: null, taskIds: [] },
					{ id: 'accept', status: 'skipped', acceptance: 'waived', removed: false, doneAt: null, cancelledAt: 3000, taskIds: [] },
					{ id: 'cleanup', status: 'pending', acceptance: 'pending', removed: false, doneAt: null, cancelledAt: null, taskIds: [] },
				],
			},
		]),
		'utf8',
	);
	const result = runScript(
		replayScript,
		['--runtime', runtime, '--old-tree', stubTree, '--work', join(sandbox, 'replay-work-bad')],
		{ PI_REPLAY_STUB_PROJECTION: projection, PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' },
	);
	assert.notEqual(result.status, 0, '未解释差异必须非零退出');
	assert.match(result.stdout + result.stderr, /未解释差异 [1-9]/);
});

await ok('D3 replay：计划解析失败必须 exit 非零', () => {
	const oldTree = existsSync(join(sandbox, 'old-tree')) ? join(sandbox, 'old-tree') : buildOldTree();
	const runtime = join(sandbox, 'replay-parse-bad');
	seedReplayRuntime(runtime);
	writeFileSync(join(runtime, 'hub/plans/p-replay-0001/plan.json'), '{坏 plan', 'utf8');
	const result = runScript(
		replayScript,
		['--runtime', runtime, '--old-tree', oldTree, '--work', join(sandbox, 'replay-work-parsebad')],
		{ PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' },
	);
	assert.notEqual(result.status, 0, '解析失败必须非零退出');
});

await ok('D4 replay：临时副本回放真实 runtime 语料（存在则 0 未解释差异，不碰真实 runtime）', () => {
	const candidates = ['/workspace/turn-pi/runtime', process.env.PI_RUNTIME_DIR].filter(Boolean);
	const realRuntime = candidates.find((dir) => existsSync(join(dir, 'hub/plans')) && existsSync(join(dir, 'hub/tasks')));
	if (!realRuntime) {
		console.log('     （当前环境没有可用的真实 runtime 语料，跳过这一条实跑；夹具已在 D1 覆盖）');
		return;
	}
	const copy = join(sandbox, 'replay-real-copy');
	mkdirSync(join(copy, 'hub'), { recursive: true });
	for (const sub of ['plans', 'tasks']) {
		spawnSync('cp', ['-a', join(realRuntime, 'hub', sub), join(copy, 'hub', sub)]);
		assert.equal(existsSync(join(copy, 'hub', sub)), true, `复制真实语料 ${sub} 失败`);
	}
	const oldTree = existsSync(join(sandbox, 'old-tree')) ? join(sandbox, 'old-tree') : buildOldTree();
	const before = hashTree(copy);
	const result = runScript(
		replayScript,
		['--runtime', copy, '--old-tree', oldTree, '--work', join(sandbox, 'replay-work-real')],
		{ PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' },
	);
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /未解释差异 0 条/);
	assert.deepEqual(hashTree(copy), before, '回放只读语料副本');
});


await ok('D5 replay 步骤配置：正常无 verify + 合法历史转换（dd2835c 旧树）exit 0，源只读、保护 --work、可重跑', () => {
	const oldTree = buildOldTree('dd2835c', 'old-tree-dd2835c');
	const clean = { PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' };

	// 正常无 verify：旧语料所有步 verify=''（也覆盖根本没有 verify 字段的旧夹具）。
	const normalRuntime = join(sandbox, 'replay-normal-no-verify');
	seedReplayRuntime(normalRuntime);
	const normalBefore = hashTree(normalRuntime);
	const normalWork = buildProtectedWork('normal-no-verify');
	for (const round of [1, 2]) {
		const result = runCli(
			replayScript,
			['--runtime', normalRuntime, '--old-tree', oldTree, '--work', normalWork],
			clean,
		);
		assert.equal(result.status, 0, `正常无 verify 第 ${round} 次：${result.stderr || result.stdout}`);
		assert.match(result.stdout, /未解释差异 0 条/);
		assert.match(result.stdout, /回放通过/);
		assertProtectedWork(normalWork, `正常无 verify 第 ${round} 次`);
		assert.deepEqual(hashTree(normalRuntime), normalBefore, '重跑回放只读源语料');
	}

	// 合法历史转换：owner 缺省/非法按 kind 归一、verify 去空白/null、dependsOn 去空白项、
	// 非法 step id 回落 step-N、旧 judgments 里的 structure add 补最小步骤。
	const legalRuntime = join(sandbox, 'replay-legal-history');
	const legalPlan = oldPlanFixture('p-replay-0001');
	legalPlan.steps = [
		{ id: 'dispatch', kind: 'dispatch', title: '派活', dependsOn: [], criteria: [], note: '' },
		{ id: 'develop', kind: 'develop', title: '开发', owner: 'worker', dependsOn: [' dispatch ', ''], criteria: [], verify: '  npm test  ', note: '' },
		{ id: 'accept', kind: 'accept', title: '验收', owner: 'not-an-owner', dependsOn: ['develop'], criteria: [], verify: null, note: '' },
		{ id: 'cleanup', kind: 'cleanup', title: '清理', owner: 'main', dependsOn: ['accept'], criteria: [], verify: '', note: '' },
		{ id: 'bad id', kind: 'verify', title: '补验', owner: 'system', dependsOn: ['develop'], criteria: [], verify: '  echo ok  ', note: '' },
	];
	const legalJudgments = [
		{ kind: 'acceptance', step: 'develop', value: 'accepted', reason: '通过', at: 2000, by: 'main', rev: 2 },
		{ kind: 'structure', op: 'add', step: 'verify', reason: '补一步验证', at: 2500, by: 'main', rev: 3 },
		{ kind: 'acceptance', step: 'accept', value: 'waived', reason: '跳过验收', at: 3000, by: 'main', rev: 4 },
		{ kind: 'close', outcome: 'done', reason: '做完了', evidence: [], at: 4000, by: 'main', rev: 5 },
	];
	seedReplayPlanOnly(legalRuntime, legalPlan, legalJudgments);
	const legalBefore = hashTree(legalRuntime);
	const legalWork = buildProtectedWork('legal-history');
	const legalResult = runCli(
		replayScript,
		['--runtime', legalRuntime, '--old-tree', oldTree, '--work', legalWork],
		clean,
	);
	assert.equal(legalResult.status, 0, `合法历史转换必须通过：${legalResult.stderr || legalResult.stdout}`);
	assert.match(legalResult.stdout, /未解释差异 0 条/);
	assertProtectedWork(legalWork, '合法历史转换');
	assert.deepEqual(hashTree(legalRuntime), legalBefore, '合法转换回放只读源语料');

	// --keep 检查迁后实际字段确实是旧数据独立推导出来的合法值。
	const inspectWork = join(sandbox, 'replay-legal-inspect');
	mkdirSync(inspectWork, { recursive: true });
	const kept = runCli(
		replayScript,
		['--runtime', legalRuntime, '--old-tree', oldTree, '--work', inspectWork, '--keep'],
		clean,
	);
	assert.equal(kept.status, 0, kept.stderr || kept.stdout);
	const runDir = readdirSync(inspectWork).find((name) => name.startsWith('run-'));
	assert.ok(runDir, '--keep 应保留本次沙箱');
	const migrated = JSON.parse(
		readFileSync(join(inspectWork, runDir, 'new/hub/plans/p-replay-0001/plan.json'), 'utf8'),
	);
	const byId = new Map(migrated.steps.map((step) => [step.id, step]));
	for (const [stepId, expected] of [
		['dispatch', { owner: 'main', verify: '', dependsOn: [] }],
		['develop', { owner: 'worker', verify: 'npm test', dependsOn: ['dispatch'] }],
		['accept', { owner: 'main', verify: '', dependsOn: ['develop'] }],
		['cleanup', { owner: 'main', verify: '', dependsOn: ['accept'] }],
		['step-5', { owner: 'system', verify: 'echo ok', dependsOn: ['develop'] }],
		['verify', { owner: 'worker', verify: '', dependsOn: [] }],
	]) {
		const step = byId.get(stepId);
		assert.ok(step, `迁后应存在步骤 ${stepId}`);
		assert.deepEqual(
			{ owner: step.owner, verify: step.verify, dependsOn: step.dependsOn },
			expected,
			`${stepId} 的显式配置`,
		);
	}
});

await ok('D6 replay 配置篡改：旧版假绿 vs 新版真红（仅 verify/仅 owner/仅依赖/漏步骤），点名且不泄漏命令', () => {
	const runtime = join(sandbox, 'replay-config-tamper');
	const plan = oldPlanFixture('p-replay-0001');
	plan.steps.find((step) => step.id === 'develop').verify = 'npm run secret-verify -- --token=TOPSECRET_VERIFY_BODY';
	const judgments = [
		{ kind: 'acceptance', step: 'develop', value: 'accepted', reason: '通过', at: 2000, by: 'main', rev: 2 },
		{ kind: 'acceptance', step: 'accept', value: 'waived', reason: '跳过验收', at: 3000, by: 'main', rev: 3 },
		{ kind: 'cleanup', ledger: { baseHead: null, removed: [], skipped: [], blocked: [] }, at: 3500, by: 'main', rev: 4 },
		{ kind: 'close', outcome: 'done', reason: '做完了', evidence: [], at: 4000, by: 'main', rev: 5 },
	];
	seedReplayPlanOnly(runtime, plan, judgments);
	const before = hashTree(runtime);
	const stubTree = buildTamperStubTree();
	const oldScript = buildOldReplayScript();
	const clean = { PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' };
	const scenarios = [
		{
			name: 'verify',
			tamper: { kind: 'verify', planId: 'p-replay-0001', step: 'develop', value: 'echo TAMPERED_VERIFY_TOKEN' },
			field: 'step develop.verify',
			oldGreen: true,
		},
		{
			name: 'owner',
			tamper: { kind: 'owner', planId: 'p-replay-0001', step: 'develop', value: 'main' },
			field: 'step develop.owner',
			oldGreen: true,
		},
		{
			name: 'dependsOn',
			tamper: { kind: 'dependsOn', planId: 'p-replay-0001', step: 'develop', value: ['accept'] },
			field: 'step develop.dependsOn',
			oldGreen: true,
		},
		{
			name: 'remove-step',
			tamper: { kind: 'remove-step', planId: 'p-replay-0001', step: 'cleanup' },
			field: 'step cleanup.存在',
			oldGreen: false,
		},
	];
	for (const scenario of scenarios) {
		const config = join(sandbox, `replay-tamper-config-${scenario.name}.json`);
		writeFileSync(
			config,
			JSON.stringify({ projection: replayTamperProjection(), tamper: scenario.tamper }),
			'utf8',
		);
		const env = { ...clean, PI_REPLAY_STUB_PROJECTION: config };

		const oldWork = buildProtectedWork(`old-${scenario.name}`);
		const oldResult = runCli(
			oldScript,
			['--runtime', runtime, '--old-tree', stubTree, '--work', oldWork],
			env,
		);
		if (scenario.oldGreen) {
			assert.equal(
				oldResult.status,
				0,
				`旧版对 ${scenario.name} 篡改应假绿：${oldResult.stdout}${oldResult.stderr}`,
			);
		} else {
			assert.notEqual(oldResult.status, 0, `旧版对 ${scenario.name} 也应已失败（不是假绿）`);
		}
		assertProtectedWork(oldWork, `旧版 ${scenario.name}`);

		const newWork = buildProtectedWork(`new-${scenario.name}`);
		const newResult = runCli(
			replayScript,
			['--runtime', runtime, '--old-tree', stubTree, '--work', newWork],
			env,
		);
		const output = `${newResult.stdout}${newResult.stderr}`;
		assert.notEqual(newResult.status, 0, `新版对 ${scenario.name} 篡改必须非零：${output}`);
		assert.match(output, /p-replay-0001/, `${scenario.name}：要点名计划`);
		assert.ok(output.includes(scenario.field), `${scenario.name}：要点名步骤与字段 ${scenario.field}\n${output}`);
		assert.equal(output.includes('TOPSECRET_VERIFY_BODY'), false, `${scenario.name}：不能泄漏旧 verify 命令正文`);
		assert.equal(output.includes('TAMPERED_VERIFY_TOKEN'), false, `${scenario.name}：不能泄漏篡改后的 verify 正文`);
		assertProtectedWork(newWork, `新版 ${scenario.name}`);
		assert.deepEqual(hashTree(runtime), before, `${scenario.name}：篡改回放也不改源语料`);
	}
});

/* ============================== E. task fold replay ============================== */

function seedTaskReplayRuntime(runtime) {
	const dir = join(runtime, 'hub/tasks');
	mkdirSync(dir, { recursive: true });
	const at = 1_700_000_000_000;
	const head = (id) => [
		{ kind: 'created', at, by: 'system', id: `t-replay-${id}`, goal: '旧 12 状态回放夹具', agent: 'agent-dev', parentSessionId: 'web-main' },
		{ kind: 'started', at: at + 1, by: 'system', sessionId: `s-${id}` },
	];
	const report = {
		kind: 'reported',
		at: at + 2,
		by: 'worker',
		outcome: 'done',
		did: '交卷',
		how: 'h',
		pitfalls: [],
		tools: [],
		evidence: [],
	};
	const fixtures = {
		paused: [{ kind: 'froze', at: at + 2, by: 'system', pauseReason: '维护暂停' }],
		waiting: [{ kind: 'asked', at: at + 2, by: 'system', requestId: 'req-fixture-1', owedBy: 'user' }],
		blocked: [{ kind: 'blocked', at: at + 2, by: 'system', owedBy: 'user', reason: '等用户决定' }],
		exhausted: [{ kind: 'budget_exhausted', at: at + 2, by: 'system' }],
		interrupted: [{ kind: 'session_lost', at: at + 2, by: 'system', ref: 'process-restart' }],
		closing: [report, { kind: 'closing', at: at + 3, by: 'system', stage: 'merge' }],
		done: [report, { kind: 'closing', at: at + 3, by: 'system', stage: 'merge' }, { kind: 'closed', at: at + 4, by: 'main', outcome: 'done' }],
	};
	for (const [id, events] of Object.entries(fixtures)) {
		const lines = [...head(id), ...events].map((event) => JSON.stringify(event)).join('\n');
		writeFileSync(join(dir, `t-replay-${id}.jsonl`), `${lines}\n`, 'utf8');
	}
}

await ok('E1 task replay：旧 12 状态经 minimal-tasks 迁到 7 状态 + waitingFor，全量回放 0 mustFix（只读语料）', () => {
	const runtime = join(sandbox, 'task-replay-real');
	seedTaskReplayRuntime(runtime);
	const before = hashTree(runtime);
	const oldTree = buildOldTree('9753478', 'old-tree-task');
	const result = runScript(
		taskReplayScript,
		['--runtime', runtime, '--old-tree', oldTree, '--work', join(sandbox, 'task-replay-work')],
		{ PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' },
	);
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /旧侧 7 个任务（缺 0） · 新侧 7 个任务（缺 0） · 迁移 7 个/);
	assert.match(result.stdout, /"mustFix":0/);
	assert.equal(result.stdout.includes('迁移翻译遗漏必须修：'), false, '回放不应有迁移遗漏');
	assert.deepEqual(hashTree(runtime), before, '回放只读语料副本');
});

await ok('E2 task replay：文件名≠created.id / 解析错误 / 两侧同时缺任务必须非零并点名', () => {
	const oldTree = existsSync(join(sandbox, 'old-tree')) ? join(sandbox, 'old-tree') : buildOldTree();
	const cases = [
		{
			name: 'mismatch',
			file: 't-test-mismatch.jsonl',
			content: `${JSON.stringify({ kind: 'created', at: 1_700_000_000_000, by: 'system', id: 't-other-9999', goal: 'id 对不上', agent: 'agent-dev', parentSessionId: 'web-main' })}\n`,
			id: 't-test-mismatch',
		},
		{
			name: 'parse',
			file: 't-test-parsebad.jsonl',
			content: `${JSON.stringify({ kind: 'created', at: 1_700_000_000_000, by: 'system', id: 't-test-parsebad', goal: '解析坏', agent: 'agent-dev', parentSessionId: 'web-main' })}\n{坏 JSON\n`,
			id: 't-test-parsebad',
		},
		{
			name: 'both-missing',
			file: 't-test-unread-0001.jsonl',
			content: `${[
				{ kind: 'created', at: 1_700_000_000_000, by: 'system', v: 2, id: 't-test-unread-0001', goal: '两侧都读不动', agent: 'agent-dev', parentSessionId: 'web-main' },
				{ kind: 'bogus-kind', at: 1_700_000_000_001, by: 'system' },
			].map((event) => JSON.stringify(event)).join('\n')}\n`,
			id: 't-test-unread-0001',
		},
	];
	for (const item of cases) {
		const runtime = join(sandbox, `task-replay-${item.name}`);
		const tasks = join(runtime, 'hub/tasks');
		mkdirSync(tasks, { recursive: true });
		writeFileSync(join(tasks, item.file), item.content, 'utf8');
		const before = hashTree(runtime);
		const result = runCli(
			taskReplayScript,
			['--runtime', runtime, '--old-tree', oldTree, '--work', join(sandbox, `task-replay-work-${item.name}`)],
			{ PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' },
		);
		assert.notEqual(result.status, 0, `${item.name} 必须非零退出：${result.stdout}${result.stderr}`);
		assert.match(`${result.stdout}${result.stderr}`, new RegExp(item.id), `${item.name} 要点名 ${item.id}`);
		assert.deepEqual(hashTree(runtime), before, `${item.name} 回放只读语料`);
	}
});

await ok('E3 plan replay：源文件清单里的计划缺 plan.json / 两侧同时缺必须非零并点名', () => {
	const oldTree = existsSync(join(sandbox, 'old-tree')) ? join(sandbox, 'old-tree') : buildOldTree();
	const runtime = join(sandbox, 'plan-replay-missing-file');
	mkdirSync(join(runtime, 'hub/plans/p-test-missing'), { recursive: true });
	const before = hashTree(runtime);
	const result = runCli(
		replayScript,
		['--runtime', runtime, '--old-tree', oldTree, '--work', join(sandbox, 'plan-replay-work-missing-file')],
		{ PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' },
	);
	assert.notEqual(result.status, 0, `缺 plan.json 必须非零退出：${result.stdout}${result.stderr}`);
	assert.match(`${result.stdout}${result.stderr}`, /p-test-missing/);
	assert.match(`${result.stdout}${result.stderr}`, /缺少 plan\.json/);
	assert.deepEqual(hashTree(runtime), before, '回放只读语料');
});

/* ============================== E4. 旧 closing 等待迁移 / 回放反例 ============================== */

function legacyClosingHead(id, at) {
	return [
		{ kind: 'created', at, by: 'system', id, goal: '旧收尾等待回放夹具', agent: 'agent-dev', parentSessionId: 'web-main' },
		{ kind: 'started', at: at + 1, by: 'system', sessionId: `s-${id}` },
		{
			kind: 'reported',
			at: at + 2,
			by: 'worker',
			outcome: 'done',
			did: '旧稿',
			how: 'h',
			pitfalls: [],
			tools: [],
			evidence: [],
		},
	];
}

function seedLegacyClosingWaitRuntime(runtime) {
	const dir = join(runtime, 'hub/tasks');
	mkdirSync(dir, { recursive: true });
	const at = 1_700_000_000_000;
	const since = at + 20;
	const head = (id) => legacyClosingHead(id, at);
	const fixtures = {
		't-legacy-decision': [
			...head('t-legacy-decision'),
			{ kind: 'closing', at: at + 3, by: 'system', stage: 'freeze' },
			{
				kind: 'patched',
				at: since,
				by: 'system',
				fields: { waitingOn: { kind: 'decision', owner: 'main', since, ref: 'batch-legacy-1' } },
			},
		],
		't-legacy-worker': [
			...head('t-legacy-worker'),
			{ kind: 'closing', at: at + 3, by: 'system', stage: 'merge' },
			{
				kind: 'patched',
				at: since,
				by: 'system',
				fields: { waitingOn: { kind: 'worker', owner: 'worker', since, ref: 't-child-legacy' } },
			},
		],
		't-legacy-clear': [
			...head('t-legacy-clear'),
			{ kind: 'closing', at: at + 3, by: 'system', stage: 'freeze' },
			{
				kind: 'patched',
				at: since,
				by: 'system',
				fields: { waitingOn: { kind: 'decision', owner: 'main', since, ref: 'batch-clear' } },
			},
			{ kind: 'patched', at: since + 1, by: 'system', fields: { waitingOn: null } },
		],
		't-legacy-reclose': [
			...head('t-legacy-reclose'),
			{ kind: 'closing', at: at + 3, by: 'system', stage: 'freeze' },
			{
				kind: 'patched',
				at: since,
				by: 'system',
				fields: { waitingOn: { kind: 'decision', owner: 'main', since, ref: 'batch-reclose' } },
			},
			// 旧 closing 事件自己会清空 waitingOn：后续步骤重开时已清的等待不能复活。
			{ kind: 'closing', at: since + 2, by: 'system', stage: 'merge' },
		],
		't-legacy-replace': [
			...head('t-legacy-replace'),
			{ kind: 'closing', at: at + 3, by: 'system', stage: 'merge' },
			{
				kind: 'patched',
				at: since,
				by: 'system',
				fields: { waitingOn: { kind: 'decision', owner: 'main', since, ref: 'batch-old' } },
			},
			// 覆盖成 worker + patched.closing 推进实际步骤：最终只保留最后一次等待与最终步骤。
			{
				kind: 'patched',
				at: since + 2,
				by: 'system',
				fields: { waitingOn: { kind: 'worker', owner: 'worker', since: since + 3, ref: 't-child-new' } },
			},
			{ kind: 'patched', at: since + 4, by: 'system', fields: { closing: { step: 'verify', retries: 0 } } },
		],
	};
	for (const [id, events] of Object.entries(fixtures)) {
		writeFileSync(join(dir, `${id}.jsonl`), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
	}
	return { at, since };
}

await ok('E4 task replay + 迁移：旧 closing 的 decision/worker 等待保留 status/closing/by/action/ref/since/步骤，清除与覆盖不复活', () => {
	const runtime = join(sandbox, 'task-replay-legacy-closing');
	const { since } = seedLegacyClosingWaitRuntime(runtime);
	const before = hashTree(runtime);
	const oldTree = buildOldTree('9753478', 'old-tree-task-legacy');
	const clean = { PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' };
	const result = runCli(
		taskReplayScript,
		['--runtime', runtime, '--old-tree', oldTree, '--work', join(sandbox, 'task-replay-work-legacy')],
		clean,
	);
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.match(result.stdout, /旧侧 5 个任务（缺 0） · 新侧 5 个任务（缺 0） · 迁移 5 个/);
	assert.match(result.stdout, /"mustFix":0/);
	assert.match(result.stdout, /"errors":0/);
	assert.deepEqual(hashTree(runtime), before, '回放只读语料副本');

	const migrated = runCli(tasksScript, ['--runtime', runtime, '--yes'], clean);
	assert.equal(migrated.status, 0, migrated.stderr || migrated.stdout);
	const eventsOf = (id) =>
		readFileSync(join(runtime, 'hub/tasks', `${id}.jsonl`), 'utf8')
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line));
	for (const id of ['t-legacy-decision', 't-legacy-worker', 't-legacy-clear', 't-legacy-reclose', 't-legacy-replace']) {
		assert.equal(eventsOf(id)[0].v, 2, `${id}：迁移产物带 v:2`);
	}
	{
		const events = eventsOf('t-legacy-decision');
		const closing = events.filter((event) => event.kind === 'closing');
		const waits = events.filter((event) => event.kind === 'waiting');
		assert.equal(closing.length, 1);
		assert.equal(closing[0].stage, 'freeze', '决策等待也保留实际步骤');
		assert.equal(waits.length, 1);
		assert.equal(waits[0].at, since, '等待时间（since）保留为 waiting 事件 at');
		assert.deepEqual(waits[0].waitingFor, { by: 'main', action: 'answer', ref: 'batch-legacy-1' });
	}
	{
		const events = eventsOf('t-legacy-worker');
		const closing = events.filter((event) => event.kind === 'closing');
		const waits = events.filter((event) => event.kind === 'waiting');
		assert.equal(closing.length, 1);
		assert.equal(closing[0].stage, 'merge');
		assert.equal(waits.length, 1);
		assert.equal(waits[0].at, since);
		assert.deepEqual(waits[0].waitingFor, {
			by: 'worker',
			action: 'decide',
			ref: 't-child-legacy',
			reason: 'closing:merge',
		});
	}
	{
		const events = eventsOf('t-legacy-clear');
		assert.equal(events.filter((event) => event.kind === 'waiting').length, 0, 'patched.waitingOn=null 已清掉，不能复活');
		const closing = events.filter((event) => event.kind === 'closing');
		assert.equal(closing.length, 1);
		assert.equal(closing[0].stage, 'freeze');
	}
	{
		const events = eventsOf('t-legacy-reclose');
		assert.equal(events.filter((event) => event.kind === 'waiting').length, 0, '后续 closing 清掉的等待不能复活');
		const closing = events.filter((event) => event.kind === 'closing');
		assert.equal(closing.length, 1);
		assert.equal(closing[0].stage, 'merge');
	}
	{
		const events = eventsOf('t-legacy-replace');
		const waits = events.filter((event) => event.kind === 'waiting');
		assert.equal(waits.length, 1, 'decision 被 worker 覆盖后只留最终等待');
		assert.equal(waits[0].at, since + 3);
		assert.deepEqual(waits[0].waitingFor, {
			by: 'worker',
			action: 'decide',
			ref: 't-child-new',
			reason: 'closing:verify',
		});
		const closing = events.filter((event) => event.kind === 'closing');
		assert.equal(closing.length, 1);
		assert.equal(closing[0].stage, 'verify', 'patched.closing 的实际步骤保留');
	}
});

await ok('E5 迁移：旧 closing 等待不能可靠表达时整批写前失败、点名任务、不写不备份', () => {
	const runtime = join(sandbox, 'task-closing-invalid');
	const dir = join(runtime, 'hub/tasks');
	mkdirSync(dir, { recursive: true });
	const at = 1_700_000_000_000;
	const head = (id) => legacyClosingHead(id, at);
	const cases = {
		't-legacy-good0001': [
			...head('t-legacy-good0001'),
			{ kind: 'froze', at: at + 3, by: 'system', pauseReason: '好任务待迁移' },
		],
		't-legacy-bad-kind': [
			...head('t-legacy-bad-kind'),
			{ kind: 'closing', at: at + 3, by: 'system', stage: 'merge' },
			{
				kind: 'patched',
				at: at + 4,
				by: 'system',
				fields: { waitingOn: { kind: 'budget', owner: 'main', since: at + 4, ref: 'b-1' } },
			},
		],
		't-legacy-bad-step': [
			...head('t-legacy-bad-step'),
			{ kind: 'closing', at: at + 3, by: 'system' }, // 缺 stage：旧 fold 会把步骤记成 'undefined'
			{
				kind: 'patched',
				at: at + 4,
				by: 'system',
				fields: { waitingOn: { kind: 'decision', owner: 'main', since: at + 4, ref: 'b-2' } },
			},
		],
		't-legacy-bad-since': [
			...head('t-legacy-bad-since'),
			{ kind: 'closing', at: at + 3, by: 'system', stage: 'merge' },
			{
				kind: 'patched',
				at: at + 4,
				by: 'system',
				fields: { waitingOn: { kind: 'worker', owner: 'worker', since: 'not-a-time', ref: 't-child' } },
			},
		],
		't-legacy-bad-ref': [
			...head('t-legacy-bad-ref'),
			{ kind: 'closing', at: at + 3, by: 'system', stage: 'merge' },
			{
				kind: 'patched',
				at: at + 4,
				by: 'system',
				fields: { waitingOn: { kind: 'decision', owner: 'main', since: at + 4 } },
			},
		],
	};
	for (const [id, events] of Object.entries(cases)) {
		writeFileSync(join(dir, `${id}.jsonl`), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
	}
	const before = hashTree(runtime);
	const result = runCli(tasksScript, ['--runtime', runtime, '--yes'], { PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' });
	assert.notEqual(result.status, 0, '不能可靠表达时必须整批失败');
	for (const id of ['t-legacy-bad-kind', 't-legacy-bad-step', 't-legacy-bad-since', 't-legacy-bad-ref']) {
		assert.ok(`${result.stdout}${result.stderr}`.includes(id), `报错要点名 ${id}：${result.stdout}${result.stderr}`);
	}
	assert.deepEqual(hashTree(runtime), before, '整批写前失败：好任务也不能被写');
	assert.deepEqual(backupDirs(runtime), [], '失败不建备份目录');
});

await ok('E6 task replay 负例：迁移丢失/篡改旧 closing 等待事实必须 exit 非零（含 ref/since/步骤/清除）', () => {
	const runtime = join(sandbox, 'task-replay-tamper-source');
	seedLegacyClosingWaitRuntime(runtime);
	const oldTree = buildOldTree('9753478', 'old-tree-task-tamper');
	const tamperTree = join(sandbox, 'tamper-tree');
	mkdirSync(join(tamperTree, 'scripts'), { recursive: true });
	symlinkSync(join(root, 'server'), join(tamperTree, 'server'), 'dir');
	symlinkSync(join(root, 'node_modules'), join(tamperTree, 'node_modules'), 'dir');
	writeFileSync(
		join(tamperTree, 'scripts/hub-task-fold-replay.mjs'),
		readFileSync(taskReplayScript, 'utf8'),
		'utf8',
	);
	writeFileSync(
		join(tamperTree, 'scripts/migrate-hub-minimal-tasks.mjs'),
		`import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const run = spawnSync(process.execPath, [${JSON.stringify(tasksScript)}, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
process.stdout.write(run.stdout ?? '');
process.stderr.write(run.stderr ?? '');
if (run.status !== 0) process.exit(run.status ?? 1);
const mode = process.env.TAMPER_MODE || '';
if (!mode) process.exit(0);
let runtime = process.env.PI_RUNTIME_DIR || '';
const idx = args.indexOf('--runtime');
if (idx >= 0) runtime = args[idx + 1] || runtime;
const dir = runtime + '/hub/tasks';
for (const name of readdirSync(dir)) {
	if (!name.endsWith('.jsonl')) continue;
	const path = dir + '/' + name;
	const events = readFileSync(path, 'utf8').split('\\n').filter(Boolean).map((line) => JSON.parse(line));
	if (!events.some((event) => event.kind === 'waiting')) continue;
	let next = events;
	if (mode === 'drop') next = events.filter((event) => event.kind !== 'waiting');
	else if (mode === 'by') next = events.map((event) => event.kind === 'waiting' ? { ...event, waitingFor: { ...event.waitingFor, by: 'system' } } : event);
	else if (mode === 'action') next = events.map((event) => event.kind === 'waiting' ? { ...event, waitingFor: { ...event.waitingFor, action: 'send' } } : event);
	else if (mode === 'ref') next = events.map((event) => event.kind === 'waiting' ? { ...event, waitingFor: { ...event.waitingFor, ref: 'tampered-ref' } } : event);
	else if (mode === 'since') next = events.map((event) => event.kind === 'waiting' ? { ...event, at: (Number(event.at) || 0) + 7777 } : event);
	else if (mode === 'reason') next = events.map((event) => event.kind === 'waiting' ? { ...event, waitingFor: { ...event.waitingFor, reason: 'tampered-reason' } } : event);
	else if (mode === 'stage') {
		const lastClosing = events.map((event) => event.kind).lastIndexOf('closing');
		next = events.map((event, index) => index === lastClosing ? { ...event, stage: 'tampered-stage' } : event);
	}
	writeFileSync(path, next.map((event) => JSON.stringify(event)).join('\\n') + '\\n', 'utf8');
}
`,
		'utf8',
	);
	for (const mode of ['drop', 'by', 'action', 'ref', 'since', 'reason', 'stage']) {
		const result = runCli(
			join(tamperTree, 'scripts/hub-task-fold-replay.mjs'),
			[
				'--runtime',
				runtime,
				'--old-tree',
				oldTree,
				'--work',
				join(sandbox, `tamper-work-${mode}`),
			],
			{ TAMPER_MODE: mode, PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' },
		);
		assert.notEqual(result.status, 0, `${mode}：迁移丢失/篡改必须让回放 exit 非零：${result.stdout}${result.stderr}`);
		assert.equal(/"mustFix":0/.test(result.stdout), false, `${mode}：回放必须报 mustFix 非零：${result.stdout}`);
	}
});

/* ============================== F. 路径隔离与显式参数 ============================== */

function seedIsolationTask(runtime, id) {
	const tasks = join(runtime, 'hub/tasks');
	mkdirSync(tasks, { recursive: true });
	const at = 1_700_000_000_000;
	const events = [
		{ kind: 'created', at, by: 'system', id, goal: '隔离夹具', agent: 'agent-dev', parentSessionId: 'web-main' },
		{ kind: 'started', at: at + 1, by: 'system', sessionId: `s-${id}` },
		{ kind: 'froze', at: at + 2, by: 'system', pauseReason: '暂停' },
	];
	writeFileSync(join(tasks, `${id}.jsonl`), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
}

await ok('F1 五种迁移：显式 --runtime 不被环境变量覆盖，诱饵树字节完全不变', () => {
	const cases = [
		{ name: 'memory', script: memoryScript, seed: seedMemoryRuntime },
		{ name: 'cards', script: cardsScript, seed: seedCardsRuntime },
		{ name: 'decisions', script: decisionsScript, seed: seedDecisionsRuntime },
		{ name: 'plans', script: plansScript, seed: seedReplayRuntime },
		{ name: 'tasks', script: tasksScript, seed: (runtime) => seedIsolationTask(runtime, 't-iso-task-0001') },
	];
	for (const item of cases) {
		const explicit = join(sandbox, `iso-${item.name}-explicit`);
		const decoy = join(sandbox, `iso-${item.name}-decoy`);
		item.seed(explicit);
		item.seed(decoy);
		const decoyBefore = hashTree(decoy);
		const result = runCli(item.script, ['--runtime', explicit, '--yes'], {
			PI_RUNTIME_DIR: decoy,
			PI_HUB_DIR: join(decoy, 'hub'),
			PI_AGENTS_DIR: join(decoy, 'agents'),
			PI_MAIN_AGENT_DIR: join(decoy, 'mainAgent'),
			PI_HUB_DECISIONS_DIR: join(decoy, 'hub/decisions'),
		});
		assert.equal(result.status, 0, `${item.name}: ${result.stderr || result.stdout}`);
		assert.deepEqual(hashTree(decoy), decoyBefore, `${item.name}：环境指向的另一棵树一个字节都不许变`);
		assert.ok(backupDirs(explicit).length >= 1, `${item.name}：备份/写盘只落在显式目标 runtime 内`);
	}
});

await ok('F2 五种迁移与两个回放器：显式路径为空/缺值必须失败', () => {
	const migrationScripts = [memoryScript, cardsScript, decisionsScript, plansScript, tasksScript];
	for (const script of migrationScripts) {
		const cases = [['--runtime'], ['--runtime='], ['--backup=']];
		if (script === tasksScript) cases.push(['--task'], ['--task=']);
		if (script === plansScript) cases.push(['--plan'], ['--plan=']);
		for (const args of cases) {
			const result = runCli(script, args);
			assert.notEqual(result.status, 0, `${script} ${args.join(' ')} 必须非零退出`);
			assert.match(`${result.stdout}${result.stderr}`, /非空|不合法/, `${script} ${args.join(' ')} 要点名缺值`);
		}
	}
	const dummyOld = join(sandbox, 'dummy-old-tree');
	for (const script of [replayScript, taskReplayScript]) {
		const cases = [
			['--runtime'],
			['--runtime='],
			['--runtime', '/tmp/unused', '--old-tree'],
			['--runtime', '/tmp/unused', '--old-tree='],
			['--runtime', '/tmp/unused', '--old-tree', dummyOld, '--work='],
			['--runtime', '/tmp/unused', '--old-tree', dummyOld, '--work'],
		];
		for (const args of cases) {
			const result = runCli(script, args);
			assert.notEqual(result.status, 0, `${script} ${args.join(' ')} 必须非零退出`);
			assert.match(`${result.stdout}${result.stderr}`, /非空|需要 --runtime/, `${script} ${args.join(' ')} 要点名缺值`);
		}
	}
});

await ok('F3 回放只写自身沙箱：--work 与语料/旧树/代码树重叠必须拒绝，语料字节不变', () => {
	const oldTree = existsSync(join(sandbox, 'old-tree')) ? join(sandbox, 'old-tree') : buildOldTree();
	for (const script of [replayScript, taskReplayScript]) {
		const runtime = join(sandbox, `replay-overlap-${script === replayScript ? 'plan' : 'task'}`);
		seedReplayRuntime(runtime);
		const before = hashTree(runtime);
		const result = runCli(script, ['--runtime', runtime, '--old-tree', oldTree, '--work', runtime], {
			PI_RUNTIME_DIR: '/nonexistent',
			PI_HUB_DIR: '/nonexistent',
		});
		assert.notEqual(result.status, 0, `${script}：--work 指到语料目录必须拒绝`);
		assert.match(`${result.stdout}${result.stderr}`, /重叠/);
		assert.deepEqual(hashTree(runtime), before, '拒绝时语料一个字节都不动');
	}
});

await ok('F4 回放不删调用者 --work：哨兵/原有文件不变、坏输入提前退出、正常重跑可用、源只读', () => {
	const oldTree = existsSync(join(sandbox, 'old-tree')) ? join(sandbox, 'old-tree') : buildOldTree();
	const cases = [
		{
			label: 'plan',
			script: replayScript,
			seed: seedReplayRuntime,
			seedBad: (runtime) => {
				mkdirSync(join(runtime, 'hub/plans/not-a-plan-id'), { recursive: true });
			},
			badToken: 'not-a-plan-id',
		},
		{
			label: 'task',
			script: taskReplayScript,
			seed: seedTaskReplayRuntime,
			seedBad: (runtime) => {
				const tasks = join(runtime, 'hub/tasks');
				mkdirSync(tasks, { recursive: true });
				const at = 1_700_000_000_000;
				const bad = { kind: 'created', at, by: 'system', id: 't-other-9999', goal: 'id 不符', agent: 'agent-dev', parentSessionId: 'web-main' };
				writeFileSync(
					join(tasks, 't-test-mismatch.jsonl'),
					`${JSON.stringify(bad)}\n${JSON.stringify({ kind: 'started', at: at + 1, by: 'system', sessionId: 's-bad' })}\n`,
					'utf8',
				);
			},
			badToken: 't-test-mismatch',
		},
	];
	for (const item of cases) {
		const runtime = join(sandbox, `work-sentinel-${item.label}-ok`);
		item.seed(runtime);
		const runtimeBefore = hashTree(runtime);
		const work = join(sandbox, `work-sentinel-${item.label}-dir`);
		mkdirSync(join(work, 'keep'), { recursive: true });
		writeFileSync(join(work, 'sentinel.txt'), 'KEEP-ME\n', 'utf8');
		writeFileSync(join(work, 'keep/inner.txt'), 'KEEP-INNER\n', 'utf8');
		const clean = { PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' };
		const baseArgs = ['--runtime', runtime, '--old-tree', oldTree, '--work', work];

		const first = runCli(item.script, baseArgs, clean);
		assert.equal(first.status, 0, `${item.label} 非空 --work 正常回放：${first.stderr || first.stdout}`);
		assert.equal(readFileSync(join(work, 'sentinel.txt'), 'utf8'), 'KEEP-ME\n', `${item.label}：哨兵文件不能变`);
		assert.equal(readFileSync(join(work, 'keep/inner.txt'), 'utf8'), 'KEEP-INNER\n', `${item.label}：原有子文件不能变`);
		assert.deepEqual(hashTree(runtime), runtimeBefore, `${item.label}：源语料只读`);

		if (item.label === 'plan') {
			assert.equal(readdirSync(work).filter((name) => name.startsWith('run-')).length, 0, 'plan 回放默认只清理自己创建的本次子目录');
			const second = runCli(item.script, [...baseArgs, '--keep'], clean);
			assert.equal(second.status, 0, `${item.label} --keep 重跑可用：${second.stderr || second.stdout}`);
			const third = runCli(item.script, [...baseArgs, '--keep'], clean);
			assert.equal(third.status, 0, `${item.label} 再次 --keep 重跑可用：${third.stderr || third.stdout}`);
			assert.equal(readdirSync(work).filter((name) => name.startsWith('run-')).length, 2, '多次 --keep 回放各有专有子目录，互不删除');
		} else {
			assert.equal(readdirSync(work).filter((name) => name.startsWith('run-')).length, 1, 'task 回放每次建专有子目录');
			const second = runCli(item.script, baseArgs, clean);
			assert.equal(second.status, 0, `${item.label} 重跑可用：${second.stderr || second.stdout}`);
			assert.equal(readdirSync(work).filter((name) => name.startsWith('run-')).length, 2, '多次 task 回放互不删除之前沙箱');
		}
		assert.equal(readFileSync(join(work, 'sentinel.txt'), 'utf8'), 'KEEP-ME\n', `${item.label}：重跑后哨兵仍不变`);
		assert.deepEqual(hashTree(runtime), runtimeBefore, `${item.label}：重跑后源语料仍只读`);

		// 坏输入：源清单预检失败必须提前退出，--work 的目录树（含已有 run-* 与哨兵）一个字节都不动，也不新建目录。
		const badRuntime = join(sandbox, `work-sentinel-${item.label}-bad`);
		item.seedBad(badRuntime);
		const badRuntimeBefore = hashTree(badRuntime);
		const workBeforeBad = hashTree(work);
		const bad = runCli(item.script, ['--runtime', badRuntime, '--old-tree', oldTree, '--work', work], clean);
		assert.notEqual(bad.status, 0, `${item.label} 坏输入必须非零退出`);
		assert.match(`${bad.stdout}${bad.stderr}`, new RegExp(item.badToken), `${item.label} 坏输入要点名`);
		assert.deepEqual(hashTree(work), workBeforeBad, `${item.label}：坏输入不得创建/删除/改写 --work 已有内容`);
		assert.equal(readFileSync(join(work, 'sentinel.txt'), 'utf8'), 'KEEP-ME\n', `${item.label}：坏输入后哨兵不变`);
		assert.deepEqual(hashTree(badRuntime), badRuntimeBefore, `${item.label}：坏输入源语料只读`);
		const freshWork = join(sandbox, `work-sentinel-${item.label}-fresh`);
		const badFresh = runCli(item.script, ['--runtime', badRuntime, '--old-tree', oldTree, '--work', freshWork], clean);
		assert.notEqual(badFresh.status, 0, `${item.label} 坏输入 + 不存在 --work 必须非零退出`);
		assert.equal(existsSync(freshWork), false, `${item.label}：源清单失败连 --work 目录都不创建`);
	}
});

await ok('F5 回放符号链接 --work：按实际路径拒绝与语料/旧树/代码树重叠，不落任何字节', () => {
	const oldTree = existsSync(join(sandbox, 'old-tree')) ? join(sandbox, 'old-tree') : buildOldTree();
	for (const [script, label] of [
		[replayScript, 'plan'],
		[taskReplayScript, 'task'],
	]) {
		for (const kind of ['runtime', 'old-tree', 'code-tree']) {
			const runtime = join(sandbox, `symlink-target-${label}-${kind}`);
			seedReplayRuntime(runtime);
			const target = kind === 'runtime' ? runtime : kind === 'old-tree' ? oldTree : root;
			const before = kind === 'runtime' ? hashTree(runtime) : null;
			const link = join(sandbox, `symlink-work-${label}-${kind}`);
			symlinkSync(target, link, 'dir');
			const result = runCli(
				script,
				['--runtime', runtime, '--old-tree', oldTree, '--work', link],
				{ PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' },
			);
			assert.notEqual(result.status, 0, `${label}：符号链接指向 ${kind} 的 --work 必须拒绝`);
			assert.match(`${result.stdout}${result.stderr}`, /重叠/, `${label}/${kind}：报错要说重叠`);
			if (kind === 'runtime') assert.deepEqual(hashTree(runtime), before, `${label}：拒绝时语料一字节不动`);
			if (kind === 'runtime') {
				const nested = join(link, 'child-sandbox');
				const nestedResult = runCli(
					script,
					['--runtime', runtime, '--old-tree', oldTree, '--work', nested],
					{ PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' },
				);
				assert.notEqual(nestedResult.status, 0, `${label}：符号链接下的子路径也必须拒绝`);
				assert.equal(existsSync(join(runtime, 'child-sandbox')), false, `${label}：符号链接子路径不能在语料里建目录`);
			}
		}
	}
});

/* ============================== G. 升级预检（旧格式 / v2 / 旧树对照） ============================== */

function oldTreeDd() {
	const dir = join(sandbox, 'old-tree-dd2835c');
	return existsSync(dir) ? dir : buildOldTree('dd2835c', 'old-tree-dd2835c');
}

const seedOldScript = join(sandbox, 'seed-old-upgrade-scene.mjs');
writeFileSync(
	seedOldScript,
	`import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [oldTree, scenario] = process.argv.slice(2);
const store = await import(pathToFileURL(join(oldTree, 'server/hub/task-store.ts')).href);
const at = 1_700_000_000_000;
const worktreeId = 'wt_preflight_old';
const result = { outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] };
async function parentClosing(tag, now) {
	const parent = await store.createTask({
		goal: '旧收尾父任务-' + tag,
		agent: 'agent-dev',
		parent: { sessionId: 'main-session', taskId: null },
		delivery: 'git',
		stage: 'merge',
		worktreeId,
		now,
	});
	await store.transition(parent.id, 'running', { sessionId: 's-parent-' + tag, worktreeId }, now + 1);
	await store.transition(parent.id, 'reported', { result }, now + 2);
	await store.transition(parent.id, 'closing', { closing: { step: 'merge', retries: 0 } }, now + 3, { ref: 'hub_accept' });
	return parent.id;
}
async function childOf(parentId, goal, mode, now, wt = worktreeId) {
	const child = await store.createTask({
		goal,
		agent: 'agent-dev',
		parent: { sessionId: 'main-session', taskId: parentId },
		delivery: 'git',
		stage: 'develop',
		worktreeId: wt,
		now,
	});
	await store.transition(child.id, 'running', { sessionId: 's-child-' + goal, worktreeId: wt }, now + 1);
	if (mode === 'reported') await store.transition(child.id, 'reported', { result }, now + 2);
	if (mode === 'done') {
		await store.transition(child.id, 'reported', { result }, now + 2);
		await store.transition(child.id, 'closing', { closing: { step: 'freeze', retries: 0 } }, now + 3);
		await store.transition(child.id, 'done', {}, now + 4);
	}
	return child.id;
}
let out = { worktreeId };
if (scenario === 'ambiguous') {
	out.parentId = await parentClosing('a', at);
	out.activeChildId = await childOf(out.parentId, '活跃子', 'running', at + 10);
	out.reportedChildId = await childOf(out.parentId, '待验收子', 'reported', at + 20);
} else if (scenario === 'clean-bound') {
	out.parentId = await parentClosing('b', at);
	out.childId = await childOf(out.parentId, '绑定子', 'running', at + 10);
	await store.patchTask(out.parentId, { waitingOn: { kind: 'worker', owner: 'worker', ref: out.childId, since: at + 30 } });
} else if (scenario === 'bound-extra') {
	out.parentId = await parentClosing('e', at);
	out.boundChildId = await childOf(out.parentId, '已绑定子', 'running', at + 10);
	out.extraChildId = await childOf(out.parentId, '多余未绑定子', 'reported', at + 20);
	await store.patchTask(out.parentId, { waitingOn: { kind: 'worker', owner: 'worker', ref: out.boundChildId, since: at + 30 } });
} else if (scenario === 'clean-terminal') {
	out.parentId = await parentClosing('c', at);
	out.doneChildId = await childOf(out.parentId, '终态子', 'done', at + 10);
} else if (scenario === 'clean-unrelated') {
	out.parentId = await parentClosing('d', at);
	out.otherTreeChildId = await childOf(out.parentId, '异树子', 'running', at + 10, 'wt_other_tree');
	out.otherParentChildId = await childOf('t-other-parent-0001', '异父子', 'running', at + 20);
} else {
	throw new Error('unknown scenario ' + scenario);
}
process.stdout.write(JSON.stringify(out) + '\\n');
`,
	'utf8',
);

const inspectTreeScript = join(sandbox, 'inspect-upgrade-scene.mjs');
writeFileSync(
	inspectTreeScript,
	`import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [tree, idsJson] = process.argv.slice(2);
const store = await import(pathToFileURL(join(tree, 'server/hub/task-store.ts')).href);
const ids = JSON.parse(idsJson);
const tasks = {};
for (const id of ids) {
	const task = await store.getTask(id);
	tasks[id] = task
		? {
				id: task.id,
				status: task.status,
				closing: typeof task.closing === 'boolean' ? task.closing : Boolean(task.closing),
				waiting: task.waitingFor ?? task.waitingOn ?? null,
				closingPending: task.closingPending ?? null,
				worktreeId: task.worktreeId ?? null,
				parentTaskId: task.parent?.taskId ?? null,
			}
		: null;
}
const reconciled = await store.reconcileTasks(Date.now());
process.stdout.write(JSON.stringify({ tasks, reconciled }) + '\\n');
`,
	'utf8',
);

function runNodeJson(script, cwd, runtime, args, extraEnv = {}) {
	const result = spawnSync(process.execPath, [script, ...args], {
		cwd,
		encoding: 'utf8',
		env: cleanEnv({
			PI_RUNTIME_DIR: runtime,
			PI_HUB_DIR: join(runtime, 'hub'),
			PI_HUB_AUTO_RESUME: 'off',
			PI_HUB_STARTUP_RECOVER: 'off',
			...extraEnv,
		}),
	});
	assert.equal(result.status, 0, `${script} 失败：${result.stderr || result.stdout}`);
	const lines = String(result.stdout ?? '')
		.trim()
		.split('\n')
		.filter(Boolean);
	return JSON.parse(lines.at(-1));
}

function runOldSeed(oldTree, runtime, scenario) {
	return runNodeJson(seedOldScript, oldTree, runtime, [oldTree, scenario]);
}

function runTreeInspect(tree, runtime, ids) {
	return runNodeJson(inspectTreeScript, tree, runtime, [tree, JSON.stringify(ids)]);
}

await ok('G1 预检：旧树合成旧歧义现场——既有迁移 dry-run 与回放不阻断；预检非零点名父/子/树且源字节不变', () => {
	const oldTree = oldTreeDd();
	const runtime = join(sandbox, 'preflight-old-ambiguous');
	const info = runOldSeed(oldTree, runtime, 'ambiguous');
	const before = hashTree(runtime);
	const quiet = { PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' };

	// 既有迁移 dry-run 与回放只看单份日志的 fold 对齐，不检查跨任务/同树歧义——实测都不阻断。
	const dry = runCli(tasksScript, ['--runtime', runtime, '--dry-run'], quiet);
	assert.equal(dry.status, 0, `既有迁移 dry-run 不阻断该歧义（证明没有等效前置）：${dry.stderr || dry.stdout}`);
	assert.match(dry.stdout, /错误 0/);
	const replay = runCli(
		taskReplayScript,
		['--runtime', runtime, '--old-tree', oldTree, '--work', join(sandbox, 'preflight-old-replay-work')],
		quiet,
	);
	assert.equal(replay.status, 0, `既有任务回放不阻断该歧义（证明没有等效前置）：${replay.stderr || replay.stdout}`);
	assert.deepEqual(hashTree(runtime), before, '既有 dry-run / 回放也不改源');

	const pre = runCli(preflightScript, ['--runtime', runtime], quiet);
	assert.notEqual(pre.status, 0, '既有旧格式歧义现场必须非零阻断');
	const output = `${pre.stdout}${pre.stderr}`;
	for (const token of [info.parentId, info.activeChildId, info.reportedChildId, info.worktreeId]) {
		assert.ok(output.includes(token), `预检要点名 ${token}：${output}`);
	}
	assert.match(output, /阻断/);
	assert.match(output, /禁止认领、重派、自动合并或删树/);
	assert.match(output, /源文件未改动/);
	assert.deepEqual(hashTree(runtime), before, '预检只读：源文件逐字节不变');
	assert.deepEqual(backupDirs(runtime), [], '预检不建备份目录');
});

await ok('G2 预检：v2 迁移产物同样阻断；旧树与候选的启动对账都会自动选中父任务（旧树/候选对照）', () => {
	const oldTree = oldTreeDd();
	const oldRuntime = join(sandbox, 'preflight-v2-source');
	const info = runOldSeed(oldTree, oldRuntime, 'ambiguous');
	const migrated = join(sandbox, 'preflight-v2-migrated');
	cpSync(oldRuntime, migrated, { recursive: true });
	const quiet = { PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' };
	const mig = runCli(tasksScript, ['--runtime', migrated, '--yes'], quiet);
	assert.equal(mig.status, 0, mig.stderr || mig.stdout);
	const firstLine = JSON.parse(readFileSync(join(migrated, 'hub/tasks', `${info.parentId}.jsonl`), 'utf8').split('\n')[0]);
	assert.equal(firstLine.v, 2, '迁移产物带 created.v=2');

	const migratedBefore = hashTree(migrated);
	const preV2 = runCli(preflightScript, ['--runtime', migrated], quiet);
	assert.notEqual(preV2.status, 0, 'v2 歧义现场也必须非零阻断');
	const v2Output = `${preV2.stdout}${preV2.stderr}`;
	for (const token of [info.parentId, info.activeChildId, info.reportedChildId, info.worktreeId]) {
		assert.ok(v2Output.includes(token), `v2 预检要点名 ${token}：${v2Output}`);
	}
	assert.match(v2Output, /v2/);
	assert.deepEqual(hashTree(migrated), migratedBefore, 'v2 预检只读：源文件逐字节不变');

	// 旧树：旧格式视图是 closing + waitingOn=null，reconcileTasks 自动把父放进收尾列表。
	const oldCopy = join(sandbox, 'preflight-old-reconcile-copy');
	cpSync(oldRuntime, oldCopy, { recursive: true });
	const oldView = runTreeInspect(oldTree, oldCopy, [info.parentId, info.activeChildId, info.reportedChildId]);
	assert.equal(oldView.tasks[info.parentId].status, 'closing');
	assert.equal(oldView.tasks[info.parentId].waiting, null);
	assert.equal(oldView.tasks[info.parentId].worktreeId, info.worktreeId);
	assert.equal(oldView.tasks[info.activeChildId].status, 'running');
	assert.equal(oldView.tasks[info.reportedChildId].status, 'reported');
	assert.ok(oldView.reconciled.closing.includes(info.parentId), '旧树启动对账会自动选中该父任务');

	// 候选：迁移后是 v2 running+closing、waitingFor=null、无 delegation，reconcileTasks 同样自动选中。
	const newCopy = join(sandbox, 'preflight-v2-reconcile-copy');
	cpSync(migrated, newCopy, { recursive: true });
	const newView = runTreeInspect(root, newCopy, [info.parentId, info.activeChildId, info.reportedChildId]);
	assert.equal(newView.tasks[info.parentId].status, 'running');
	assert.equal(newView.tasks[info.parentId].closing, true);
	assert.equal(newView.tasks[info.parentId].waiting, null);
	assert.equal(newView.tasks[info.parentId].closingPending?.delegation, undefined, '旧数据迁移后没有可靠委托凭据');
	assert.equal(newView.tasks[info.activeChildId].status, 'running');
	assert.equal(newView.tasks[info.reportedChildId].status, 'reported');
	assert.ok(newView.reconciled.closing.includes(info.parentId), '候选启动对账也会自动选中该父任务');
});

await ok('G3 预检反例：合法已绑定等待 / 完整 delegation / 终态 / 无关任务不误判；坏输入非零且只读', () => {
	const oldTree = oldTreeDd();
	const quiet = { PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' };

	const boundRuntime = join(sandbox, 'preflight-old-clean-bound');
	runOldSeed(oldTree, boundRuntime, 'clean-bound');
	let before = hashTree(boundRuntime);
	let result = runCli(preflightScript, ['--runtime', boundRuntime], quiet);
	assert.equal(result.status, 0, `旧格式完整绑定等待不该误报：${result.stderr || result.stdout}`);
	assert.match(result.stdout, /歧义 0 组/);
	assert.deepEqual(hashTree(boundRuntime), before, '预检只读');
	// 合法旧等待迁移成 v2 waiting(worker,decide,ref=子任务) 后仍不误报。
	const boundMigrated = join(sandbox, 'preflight-v2-clean-bound');
	cpSync(boundRuntime, boundMigrated, { recursive: true });
	const migBound = runCli(tasksScript, ['--runtime', boundMigrated, '--yes'], quiet);
	assert.equal(migBound.status, 0, migBound.stderr || migBound.stdout);
	result = runCli(preflightScript, ['--runtime', boundMigrated], quiet);
	assert.equal(result.status, 0, `v2 完整绑定等待不该误报：${result.stderr || result.stdout}`);
	assert.match(result.stdout, /v2 2/);

	for (const scenario of ['clean-terminal', 'clean-unrelated']) {
		const runtime = join(sandbox, `preflight-old-${scenario}`);
		runOldSeed(oldTree, runtime, scenario);
		const runtimeBefore = hashTree(runtime);
		const checked = runCli(preflightScript, ['--runtime', runtime], quiet);
		assert.equal(checked.status, 0, `${scenario} 不该误报：${checked.stderr || checked.stdout}`);
		assert.match(checked.stdout, /歧义 0 组/);
		assert.deepEqual(hashTree(runtime), runtimeBefore, `${scenario} 预检只读`);
	}

	// v2 完整 delegation / waitingFor 绑定、以及已终结父任务：不误判。
	const v2Clean = join(sandbox, 'preflight-v2-clean-direct');
	const v2Tasks = join(v2Clean, 'hub/tasks');
	mkdirSync(v2Tasks, { recursive: true });
	const at = 1_700_000_000_000;
	const report = { kind: 'reported', at: at + 2, by: 'worker', outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] };
	const writeEvents = (id, events) => writeFileSync(join(v2Tasks, `${id}.jsonl`), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
	const head = (id, extra) => [
		{ kind: 'created', at, by: 'system', v: 2, id, goal: id, agent: 'agent-dev', parentSessionId: 'main-session', ...extra },
		{ kind: 'started', at: at + 1, by: 'system', sessionId: `s-${id}` },
	];
	// 完整 delegation 绑定活跃子任务（父无 waitingFor，但委托可核对）。
	writeEvents('t-v2-bound-parent', [
		...head('t-v2-bound-parent', { delivery: 'git', stage: 'merge', worktreeId: 'wt_v2_bound' }),
		{ ...report, at: at + 2 },
		{ kind: 'closing', at: at + 3, by: 'system', stage: 'merge' },
		{
			kind: 'patched',
			at: at + 4,
			by: 'system',
			fields: { closingPending: { picks: {}, delegation: { step: 'merge', id: 'd-v2-1', childTaskId: 't-v2-bound-child' } } },
		},
	]);
	writeEvents('t-v2-bound-child', [
		...head('t-v2-bound-child', {
			parent: { taskId: 't-v2-bound-parent', agent: null, domain: null },
			delivery: 'git',
			stage: 'develop',
			worktreeId: 'wt_v2_bound',
		}),
	]);
	// 完整 waitingFor(worker,decide,ref=子任务) 绑定。
	writeEvents('t-v2-wait-parent', [
		...head('t-v2-wait-parent', { delivery: 'git', stage: 'merge', worktreeId: 'wt_v2_wait' }),
		{ ...report, at: at + 2 },
		{ kind: 'closing', at: at + 3, by: 'system', stage: 'merge' },
		{
			kind: 'waiting',
			at: at + 4,
			by: 'system',
			waitingFor: { by: 'worker', action: 'decide', ref: 't-v2-wait-child', reason: 'closing:merge' },
		},
	]);
	writeEvents('t-v2-wait-child', [
		...head('t-v2-wait-child', {
			parent: { taskId: 't-v2-wait-parent', agent: null, domain: null },
			delivery: 'git',
			stage: 'develop',
			worktreeId: 'wt_v2_wait',
		}),
	]);
	// 已终结父任务：即使同树还有活跃子任务也不自动收尾。
	writeEvents('t-v2-done-parent', [
		...head('t-v2-done-parent', { delivery: 'git', stage: 'merge', worktreeId: 'wt_v2_done' }),
		{ ...report, at: at + 2 },
		{ kind: 'closing', at: at + 3, by: 'system', stage: 'merge' },
		{ kind: 'closed', at: at + 4, by: 'system', outcome: 'done' },
	]);
	writeEvents('t-v2-done-child', [
		...head('t-v2-done-child', {
			parent: { taskId: 't-v2-done-parent', agent: null, domain: null },
			delivery: 'git',
			stage: 'develop',
			worktreeId: 'wt_v2_done',
		}),
	]);
	const v2Before = hashTree(v2Clean);
	const v2Checked = runCli(preflightScript, ['--runtime', v2Clean], quiet);
	assert.equal(v2Checked.status, 0, `v2 合法绑定 / 终态不该误报：${v2Checked.stderr || v2Checked.stdout}`);
	assert.match(v2Checked.stdout, /v2 6/);
	assert.match(v2Checked.stdout, /歧义 0 组/);
	assert.deepEqual(hashTree(v2Clean), v2Before, 'v2 反例预检只读');

	// 坏输入：解析失败必须非零并点名文件，源文件不变；缺少 --runtime 也拒绝。
	const bad = join(sandbox, 'preflight-bad-input');
	mkdirSync(join(bad, 'hub/tasks'), { recursive: true });
	writeFileSync(join(bad, 'hub/tasks/t-bad-input-0001.jsonl'), '{坏 JSON\n', 'utf8');
	const badBefore = hashTree(bad);
	const badRun = runCli(preflightScript, ['--runtime', bad], quiet);
	assert.notEqual(badRun.status, 0, '坏输入必须非零退出');
	assert.match(`${badRun.stdout}${badRun.stderr}`, /t-bad-input-0001/);
	assert.deepEqual(hashTree(bad), badBefore, '坏输入预检也不改源');
	const noArg = runCli(preflightScript, [], quiet);
	assert.notEqual(noArg.status, 0, '缺少 --runtime 必须失败');
});

await ok('G4 预检：错误快照/缺失 hub/tasks/无任务日志非零不假绿；父绑定一个子时同树多余未终态子仍阻断', () => {
	const quiet = { PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' };
	const assertNotGreen = (result, label, pattern) => {
		assert.notEqual(result.status, 0, `${label} 必须非零：${result.stdout}${result.stderr}`);
		const output = `${result.stdout}${result.stderr}`;
		assert.equal(output.includes('预检通过'), false, `${label} 不能打印预检通过：${output}`);
		assert.match(output, pattern, `${label} 要有明确原因：${output}`);
	};

	// 显式 --runtime 指向不存在的目录。
	assertNotGreen(
		runCli(preflightScript, ['--runtime', join(sandbox, 'preflight-missing-root')], quiet),
		'不存在的快照根',
		/不存在|不可读/,
	);
	// 显式 --runtime 指向文件而非目录。
	const fileRoot = join(sandbox, 'preflight-file-root');
	writeFileSync(fileRoot, 'not-a-directory\n', 'utf8');
	assertNotGreen(runCli(preflightScript, ['--runtime', fileRoot], quiet), '文件快照根', /不是目录/);
	// 指错层级（<snapshot>/hub 而不是 <snapshot>）：缺 hub/tasks。
	const wrongLayer = join(sandbox, 'preflight-wrong-layer');
	mkdirSync(join(wrongLayer, 'hub'), { recursive: true });
	assertNotGreen(
		runCli(preflightScript, ['--runtime', wrongLayer], quiet),
		'错误层级快照根',
		/缺少任务目录|hub\/tasks/,
	);
	// 空任务目录 / 只有非任务文件：没有任何可识别任务日志也必须非零，且只读。
	const empty = join(sandbox, 'preflight-empty-tasks');
	mkdirSync(join(empty, 'hub/tasks'), { recursive: true });
	writeFileSync(join(empty, 'hub/tasks/README.txt'), 'not a task log\n', 'utf8');
	const emptyBefore = hashTree(empty);
	const emptyRun = runCli(preflightScript, ['--runtime', empty], quiet);
	assertNotGreen(emptyRun, '无任务日志的空库', /没有任何可识别的任务日志/);
	assert.deepEqual(hashTree(empty), emptyBefore, '空库非零退出也不改源');

	// 父只绑定一个子（waitingOn worker ref=boundChild），同树同父另有未终态子：多余子必须阻断。
	const oldTree = oldTreeDd();
	const extraRuntime = join(sandbox, 'preflight-bound-extra');
	const info = runOldSeed(oldTree, extraRuntime, 'bound-extra');
	const extraBefore = hashTree(extraRuntime);
	const oldExtra = runCli(preflightScript, ['--runtime', extraRuntime], quiet);
	assert.notEqual(oldExtra.status, 0, '旧格式绑定一个子但另有未绑定子必须非零');
	const oldOut = `${oldExtra.stdout}${oldExtra.stderr}`;
	for (const token of [info.parentId, info.extraChildId, info.worktreeId]) {
		assert.ok(oldOut.includes(token), `旧格式多余子要点名 ${token}：${oldOut}`);
	}
	assert.match(oldOut, new RegExp(`↔ 未绑定子任务 ${info.extraChildId}`));
	assert.equal(oldOut.includes(`↔ 未绑定子任务 ${info.boundChildId}`), false, '已绑定的那个子不该被点名');
	assert.match(oldOut, new RegExp(`waitingOn=worker:${info.boundChildId}`));
	assert.deepEqual(hashTree(extraRuntime), extraBefore, '旧格式多余子预检只读');

	const extraV2 = join(sandbox, 'preflight-bound-extra-v2');
	cpSync(extraRuntime, extraV2, { recursive: true });
	const migExtra = runCli(tasksScript, ['--runtime', extraV2, '--yes'], quiet);
	assert.equal(migExtra.status, 0, migExtra.stderr || migExtra.stdout);
	const extraV2Before = hashTree(extraV2);
	const v2Extra = runCli(preflightScript, ['--runtime', extraV2], quiet);
	assert.notEqual(v2Extra.status, 0, 'v2 绑定一个子但另有未绑定子必须非零');
	const v2Out = `${v2Extra.stdout}${v2Extra.stderr}`;
	for (const token of [info.parentId, info.extraChildId, info.worktreeId]) {
		assert.ok(v2Out.includes(token), `v2 多余子要点名 ${token}：${v2Out}`);
	}
	assert.match(v2Out, new RegExp(`↔ 未绑定子任务 ${info.extraChildId}`));
	assert.equal(v2Out.includes(`↔ 未绑定子任务 ${info.boundChildId}`), false, 'v2 已绑定的那个子不该被点名');
	assert.match(v2Out, new RegExp(`waitingFor=worker/decide:${info.boundChildId}`));
	assert.deepEqual(hashTree(extraV2), extraV2Before, 'v2 多余子预检只读');

	// 完整 delegation 只绑定一个子时，同树同父多余的活跃子同样不能放过。
	const delExtra = join(sandbox, 'preflight-delegation-extra');
	const delTasks = join(delExtra, 'hub/tasks');
	mkdirSync(delTasks, { recursive: true });
	const at = 1_700_000_000_000;
	const report = { kind: 'reported', at: at + 2, by: 'worker', outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] };
	const head = (id, extra) => [
		{ kind: 'created', at, by: 'system', v: 2, id, goal: id, agent: 'agent-dev', parentSessionId: 'main-session', ...extra },
		{ kind: 'started', at: at + 1, by: 'system', sessionId: `s-${id}` },
	];
	const writeEvents = (id, events) =>
		writeFileSync(join(delTasks, `${id}.jsonl`), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
	writeEvents('t-v2-del-extra-parent', [
		...head('t-v2-del-extra-parent', { delivery: 'git', stage: 'merge', worktreeId: 'wt_v2_del_extra' }),
		{ ...report, at: at + 2 },
		{ kind: 'closing', at: at + 3, by: 'system', stage: 'merge' },
		{
			kind: 'patched',
			at: at + 4,
			by: 'system',
			fields: { closingPending: { picks: {}, delegation: { step: 'merge', id: 'd-v2-extra', childTaskId: 't-v2-del-extra-bound' } } },
		},
	]);
	writeEvents('t-v2-del-extra-bound', [
		...head('t-v2-del-extra-bound', {
			parent: { taskId: 't-v2-del-extra-parent', agent: null, domain: null },
			delivery: 'git',
			stage: 'develop',
			worktreeId: 'wt_v2_del_extra',
		}),
	]);
	writeEvents('t-v2-del-extra-other', [
		...head('t-v2-del-extra-other', {
			parent: { taskId: 't-v2-del-extra-parent', agent: null, domain: null },
			delivery: 'git',
			stage: 'develop',
			worktreeId: 'wt_v2_del_extra',
		}),
	]);
	const delBefore = hashTree(delExtra);
	const delRun = runCli(preflightScript, ['--runtime', delExtra], quiet);
	assert.notEqual(delRun.status, 0, 'delegation 绑一个子但另有未绑定子必须非零');
	const delOut = `${delRun.stdout}${delRun.stderr}`;
	assert.match(delOut, /↔ 未绑定子任务 t-v2-del-extra-other/);
	assert.equal(delOut.includes('↔ 未绑定子任务 t-v2-del-extra-bound'), false, 'delegation 指定的子不该被点名');
	assert.match(delOut, /delegation=merge:t-v2-del-extra-bound/);
	assert.match(delOut, /worktree=wt_v2_del_extra/);
	assert.deepEqual(hashTree(delExtra), delBefore, 'delegation 多余子预检只读');
});

await ok('G5 预检：v2 waitingFor.ref 与 delegation.childTaskId 矛盾指向 A/B 时非零点名；同指一子仍通过', () => {
	const quiet = { PI_RUNTIME_DIR: '/nonexistent', PI_HUB_DIR: '/nonexistent' };
	const at = 1_700_000_000_000;
	const report = { kind: 'reported', at: at + 2, by: 'worker', outcome: 'done', did: 'x', how: 'y', pitfalls: [], tools: [], evidence: [] };
	const head = (id, extra) => [
		{ kind: 'created', at, by: 'system', v: 2, id, goal: id, agent: 'agent-dev', parentSessionId: 'main-session', ...extra },
		{ kind: 'started', at: at + 1, by: 'system', sessionId: `s-${id}` },
	];
	function seedConflict(name, { parentId, waitingRef, delegationChildId, children, worktreeId }) {
		const runtime = join(sandbox, name);
		const tasks = join(runtime, 'hub/tasks');
		mkdirSync(tasks, { recursive: true });
		const put = (id, events) =>
			writeFileSync(join(tasks, `${id}.jsonl`), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
		put(parentId, [
			...head(parentId, { delivery: 'git', stage: 'merge', worktreeId }),
			{ ...report, at: at + 2 },
			{ kind: 'closing', at: at + 3, by: 'system', stage: 'merge' },
			{
				kind: 'waiting',
				at: at + 4,
				by: 'system',
				waitingFor: { by: 'worker', action: 'decide', ref: waitingRef, reason: 'closing:merge' },
			},
			{
				kind: 'patched',
				at: at + 5,
				by: 'system',
				fields: { closingPending: { picks: {}, delegation: { step: 'merge', id: 'd-conflict', childTaskId: delegationChildId } } },
			},
		]);
		for (const childId of children) {
			put(childId, [
				...head(childId, {
					parent: { taskId: parentId, agent: null, domain: null },
					delivery: 'git',
					stage: 'develop',
					worktreeId,
				}),
			]);
		}
		return { runtime, parentId, worktreeId };
	}

	// 矛盾：waitingFor 指 A、delegation 指 B，A/B 都未终态同树同父——不能并集放行。
	const conflict = seedConflict('preflight-v2-bind-conflict', {
		parentId: 't-v2-conflict-parent',
		waitingRef: 't-v2-conflict-a',
		delegationChildId: 't-v2-conflict-b',
		children: ['t-v2-conflict-a', 't-v2-conflict-b'],
		worktreeId: 'wt_v2_conflict',
	});
	const conflictBefore = hashTree(conflict.runtime);
	const conflictRun = runCli(preflightScript, ['--runtime', conflict.runtime], quiet);
	assert.notEqual(conflictRun.status, 0, `waiting/delegation 矛盾证据必须非零：${conflictRun.stdout}${conflictRun.stderr}`);
	const conflictOut = `${conflictRun.stdout}${conflictRun.stderr}`;
	assert.equal(conflictOut.includes('预检通过'), false, '矛盾现场不能打印预检通过');
	for (const token of [conflict.parentId, 't-v2-conflict-a', 't-v2-conflict-b', conflict.worktreeId]) {
		assert.ok(conflictOut.includes(token), `矛盾现场要点名 ${token}：${conflictOut}`);
	}
	assert.match(conflictOut, /矛盾证据|绑定冲突/, `要明确说明是绑定矛盾：${conflictOut}`);
	assert.match(conflictOut, /绑定冲突 1 组/);
	assert.deepEqual(hashTree(conflict.runtime), conflictBefore, '矛盾现场预检只读：源字节不变');

	// 同指 A：waitingFor 与 delegation 都指 A，A 是唯一同树子任务——合法，保持通过。
	const same = seedConflict('preflight-v2-bind-same', {
		parentId: 't-v2-same-parent',
		waitingRef: 't-v2-same-a',
		delegationChildId: 't-v2-same-a',
		children: ['t-v2-same-a'],
		worktreeId: 'wt_v2_same',
	});
	const sameBefore = hashTree(same.runtime);
	const sameRun = runCli(preflightScript, ['--runtime', same.runtime], quiet);
	assert.equal(sameRun.status, 0, `两路同指 A 应保持通过：${sameRun.stderr || sameRun.stdout}`);
	const sameOut = `${sameRun.stdout}${sameRun.stderr}`;
	assert.match(sameOut, /绑定冲突 0 组/);
	assert.match(sameOut, /同树收尾歧义 0 组/);
	assert.match(sameOut, /预检通过/);
	assert.deepEqual(hashTree(same.runtime), sameBefore, '同指一子正例预检只读：源字节不变');
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-minimal-migrations',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures: failures.map((item) => item.name) },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
