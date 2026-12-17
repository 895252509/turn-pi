#!/usr/bin/env node
/**
 * 回归检查：P4b 记忆账本 + lessons 单写者 + 定时压缩 job / internal 任务。
 *
 *   node scripts/check-hub-memory-compaction.mjs
 *
 * 锁住的判据（`docs/plan_hub-minimal.md` §D.2 / §D.3）：
 *  ① 记忆模型：MEMORY.md 全文注入 + experience.jsonl 只追加账本（不加 principal）+ 水位线 state.json；
 *     不再有 journal.jsonl / memory-history / memory-integration；
 *  ② 压缩门槛：未压缩 ≥20 或最老 >24h，且距上次 >6h；默认开启；阈值可调（env / job 字段）；
 *  ③ 起 internal 班次：system 身份、默认 listTasks/hub_status 不列、不占 maxLive、report 后 system 自动 accept；
 *     不写 lessons（防递归）、不参与扫描；
 *  ④ 压缩只允许改 memory/MEMORY.md：其它文件 hash 变了 → 还原旧 MEMORY.md、不推进水位线、任务 failed；
 *     MEMORY.md 为空/超长/含密钥同样失败还原；
 *  ⑤ 成功 → 推进 compactedThrough 到派活时的条目数、记 lastCompactedAt，水位线后新追加的经验仍保留；
 *     失败 → 不推进，下轮仍满足门槛可重试；
 *  ⑥ scheduler job：id=memory-compaction、defaultEnabled=true、字段默认 20/24/6。
 *
 * 绝不真起会跑模型的会话：internal 班次用假 registry 起会话，只模拟 worker 写 MEMORY.md 再 report。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-memory-compaction-'));
const agentsDir = join(sandbox, 'agents');
const hubDir = join(sandbox, 'hub');
mkdirSync(agentsDir, { recursive: true });
mkdirSync(join(hubDir, 'tasks'), { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_AGENTS_DIR = agentsDir;
process.env.PI_HUB_DIR = hubDir;
process.env.PI_MCP = '0';
process.env.PI_JOBS_FILE = join(sandbox, 'jobs', 'scheduler.json');

const paths = await import(join(root, 'server/paths.ts'));
const memory = await import(join(root, 'server/hub/memory.ts'));
const compaction = await import(join(root, 'server/hub/memory-compaction.ts'));
const contracts = await import(join(root, 'server/hub/contracts.ts'));
const store = await import(join(root, 'server/hub/task-store.ts'));
const spawn = await import(join(root, 'server/hub/spawn.ts'));
const scheduler = await import(join(root, 'server/scheduler.ts'));

/* ------------------------------ 红线自证 ------------------------------ */

assert.equal(paths.AGENTS_DIR, resolve(agentsDir), '夹具前提：AGENTS_DIR 必须在临时沙箱');
for (const name of [
	'agentGuardHash',
	'buildCompactionGoal',
	'compactionDue',
	'createMemoryCompactionJob',
	'finalizeMemoryCompaction',
	'readPendingCompaction',
	'runMemoryCompactionScan',
]) {
	assert.equal(typeof compaction[name], 'function', `缺少 compaction.${name}`);
}
for (const removed of ['readMemoryDocVersions', 'rollbackMemoryDoc', 'clearMemoryDoc', 'appendUnreportedMemoryEntry', 'UNREPORTED_DID', 'CANCELLED_DID']) {
	assert.equal(memory[removed], undefined, `旧记忆入口 ${removed} 应已删除`);
}
assert.equal(existsSync(join(root, 'server/memory-history.ts')), false, 'server/memory-history.ts 应已删除');
assert.equal(existsSync(join(root, 'server/hub/memory-integration.ts')), false, 'server/hub/memory-integration.ts 应已删除');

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

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const HOUR = 3_600_000;
const entry = (agent, index, at = NOW, outcome = 'done') => ({
	v: 1,
	taskId: `t-base-${String(index).padStart(3, '0')}`,
	agent,
	at,
	outcome,
	index: 0,
	text: `历史经验 ${index}`,
});

function writeCard(id, { status = 'active', kind = 'domain' } = {}) {
	const dir = join(agentsDir, id);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, 'CARD.md'),
		[
			'---',
			`id: ${id}`,
			`kind: ${kind}`,
			'domain: docs',
			'appliesTo: []',
			'tools: [read, bash]',
			'mcp: []',
			'skills: []',
			'model: ""',
			'thinking: high',
			'description: "压缩夹具卡"',
			'parent: null',
			'forkedAt: null',
			'forkOffset: 0',
			'expiresAt: null',
			'external: false',
			`status: ${status}`,
			'---',
			'',
			'夹具卡正文。',
			'',
		].join('\n'),
		'utf8',
	);
}
const memoryOf = (id) => join(agentsDir, id, 'memory');
const docOf = (id) => join(memoryOf(id), 'MEMORY.md');
const expOf = (id) => join(memoryOf(id), 'experience.jsonl');
const stateOf = (id) => join(memoryOf(id), 'state.json');

async function seedAgent(id, { count = 20, at = NOW - HOUR, doc = '# 旧记忆\n- 旧条目\n' } = {}) {
	writeCard(id);
	mkdirSync(memoryOf(id), { recursive: true });
	writeFileSync(expOf(id), `${Array.from({ length: count }, (_, i) => JSON.stringify(entry(id, i, at))).join('\n')}\n`, 'utf8');
	writeFileSync(docOf(id), doc, 'utf8');
}

/* ------------------------------ ① 门槛与纯函数 ------------------------------ */

await ok('① 门槛：≥20 条 或 最老 >24h；<门槛且新鲜不触发', () => {
	const fresh = Array.from({ length: 19 }, (_, i) => entry('x', i, NOW - HOUR));
	assert.equal(compaction.compactionDue(fresh, NOW, { minEntries: 20, maxAgeHours: 24 }).pass, false);
	const twenty = [...fresh, entry('x', 19, NOW - HOUR)];
	assert.equal(compaction.compactionDue(twenty, NOW, { minEntries: 20, maxAgeHours: 24 }).pass, true);
	const old = [entry('x', 0, NOW - 25 * HOUR)];
	assert.equal(compaction.compactionDue(old, NOW, { minEntries: 20, maxAgeHours: 24 }).pass, true);
	const almost = [entry('x', 0, NOW - 23 * HOUR)];
	assert.equal(compaction.compactionDue(almost, NOW, { minEntries: 20, maxAgeHours: 24 }).pass, false);
	assert.equal(compaction.compactionDue([], NOW, { minEntries: 20, maxAgeHours: 24 }).pass, false);
});

await ok('② 扫描：冷却期（距上次 ≤6h）跳过；>6h 才可再压；dry-run 不落盘', async () => {
	const agent = 'agent-cool';
	await seedAgent(agent, { count: 20 });
	await memory.writeMemoryState(agent, { compactedThrough: 0, lastCompactedAt: NOW - 5 * HOUR });
	const spawned = [];
	const deps = { now: () => NOW, listAgents: async () => [agent], spawnCompaction: async (id, goal) => (spawned.push({ id, goal }), { taskId: 't-cool-1' }) };
	const cool = await compaction.runMemoryCompactionScan(deps, { minEntries: 20, maxAgeHours: 24, cooldownHours: 6 });
	assert.equal(cool.action, 'skipped', '冷却期内不起');
	assert.equal(spawned.length, 0);
	assert.equal(await compaction.readPendingCompaction(agent), null);

	await memory.writeMemoryState(agent, { compactedThrough: 0, lastCompactedAt: NOW - 7 * HOUR });
	const dry = await compaction.runMemoryCompactionScan(
		{ ...deps, now: () => NOW },
		{ minEntries: 20, maxAgeHours: 24, cooldownHours: 6, dryRun: true },
	);
	assert.equal(dry.action, 'would-spawn');
	assert.equal(spawned.length, 0, 'dry-run 不起班');
	assert.equal(await compaction.readPendingCompaction(agent), null, 'dry-run 不写快照');
});

await ok('③ 扫描起班：写待校验快照（旧 MEMORY.md + 基线 hash），同一张卡不重复起', async () => {
	const agent = 'agent-scan';
	await seedAgent(agent, { count: 20 });
	const spawned = [];
	const deps = { now: () => NOW, listAgents: async () => [agent], spawnCompaction: async (id, goal) => (spawned.push({ id, goal }), { taskId: 't-scan-1' }) };
	const result = await compaction.runMemoryCompactionScan(deps, { minEntries: 20, maxAgeHours: 24, cooldownHours: 6 });
	assert.equal(result.action, 'spawned');
	assert.equal(result.agent, agent);
	assert.equal(result.taskId, 't-scan-1');
	assert.equal(spawned.length, 1);
	assert.ok(spawned[0].goal.includes(docOf(agent)), '任务书给绝对路径 MEMORY.md');
	assert.ok(spawned[0].goal.includes(expOf(agent)), '任务书给绝对路径 experience.jsonl');
	const pending = await compaction.readPendingCompaction(agent);
	assert.equal(pending?.taskId, 't-scan-1');
	assert.equal(pending?.targetThrough, 20);
	assert.equal(pending?.previousDoc, '# 旧记忆\n- 旧条目\n');
	assert.match(pending?.baselineHash ?? '', /^[0-9a-f]{64}$/);
	const again = await compaction.runMemoryCompactionScan(deps, { minEntries: 20, maxAgeHours: 24, cooldownHours: 6 });
	assert.equal(again.action, 'skipped', '有 pending 快照时跳过');
	assert.equal(spawned.length, 1);
});

/* ------------------------------ ② 校验 / 水位线 / 还原 ------------------------------ */

await ok('④ 成功校验：推进 compactedThrough=派活时条数 + lastCompactedAt；水位线后新经验保留', async () => {
	const agent = 'agent-ok';
	await seedAgent(agent, { count: 20 });
	const spawned = [];
	const deps = { now: () => NOW, listAgents: async () => [agent], spawnCompaction: async (id, goal) => (spawned.push(id), { taskId: 't-ok-1' }) };
	await compaction.runMemoryCompactionScan(deps, { minEntries: 20, maxAgeHours: 24, cooldownHours: 6 });
	// worker 重写 MEMORY.md（不许动其它文件）
	writeFileSync(docOf(agent), '# 新记忆\n- 压缩后的方法论\n', 'utf8');
	const verdict = await compaction.finalizeMemoryCompaction({ id: 't-ok-1', agent }, { now: NOW + 1000 });
	assert.equal(verdict.ok, true, verdict.reason);
	assert.equal(verdict.compactedThrough, 20);
	const state = await memory.readMemoryState(agent);
	assert.equal(state.compactedThrough, 20, '只推进到派活时的 20 条');
	assert.equal(state.lastCompactedAt, NOW + 1000);
	assert.equal(await compaction.readPendingCompaction(agent), null, '成功后清掉快照');
	// 水位线之后新追加的经验不应被算作已压缩。
	await memory.appendExperienceEntries(agent, [{ ...entry(agent, 999, NOW + 2000, 'done'), taskId: 't-after-compact' }]);
	const digest = await memory.readMemoryDigest(agent);
	assert.ok(digest.includes('压缩后的方法论'), 'MEMORY.md 全文注入');
	assert.ok(!digest.includes('历史经验 19'), '已压缩的旧尾部不再注入');
	assert.ok(digest.includes('历史经验 999'), '水位线之后的新经验保留');
});

await ok('⑤ 失败还原：改了其它文件（hash 变化）→ 旧 MEMORY.md 逐字节还原、水位线不推进', async () => {
	const agent = 'agent-badhash';
	await seedAgent(agent, { count: 20 });
	const spawned = [];
	await compaction.runMemoryCompactionScan(
		{ now: () => NOW, listAgents: async () => [agent], spawnCompaction: async (id) => (spawned.push(id), { taskId: 't-badhash-1' }) },
		{ minEntries: 20, maxAgeHours: 24, cooldownHours: 6 },
	);
	const beforeState = await memory.readMemoryState(agent);
	writeFileSync(docOf(agent), '# 新记忆\n- 试图改\n', 'utf8');
	writeFileSync(join(agentsDir, agent, 'CARD.md'), `${readFileSync(join(agentsDir, agent, 'CARD.md'), 'utf8')}\n额外改动\n`, 'utf8');
	const verdict = await compaction.finalizeMemoryCompaction({ id: 't-badhash-1', agent }, { now: NOW + 1000 });
	assert.equal(verdict.ok, false);
	assert.match(verdict.reason ?? '', /hash/);
	assert.equal(readFileSync(docOf(agent), 'utf8'), '# 旧记忆\n- 旧条目\n', '旧 MEMORY.md 逐字节还原');
	assert.deepEqual(await memory.readMemoryState(agent), beforeState, '水位线不推进');
	assert.equal(await compaction.readPendingCompaction(agent), null);
});

await ok('⑥ 失败还原：MEMORY.md 超长 / 含密钥 / 为空 → 还原且不推进', async () => {
	for (const [agent, body, pattern] of [
		['agent-long', 'x'.repeat(5000), /超过/],
		['agent-secret', 'token ghp_abcdefghijklmnopqrstuvwx', /密钥/],
		['agent-empty', '   \n', /不能写成空/],
	]) {
		await seedAgent(agent, { count: 20 });
		await compaction.runMemoryCompactionScan(
			{ now: () => NOW, listAgents: async () => [agent], spawnCompaction: async () => ({ taskId: `t-${agent}` }) },
			{ minEntries: 20, maxAgeHours: 24, cooldownHours: 6 },
		);
		writeFileSync(docOf(agent), body, 'utf8');
		const verdict = await compaction.finalizeMemoryCompaction({ id: `t-${agent}`, agent }, { now: NOW + 1000 });
		assert.equal(verdict.ok, false, `${agent} 应失败`);
		assert.match(verdict.reason ?? '', pattern);
		assert.equal(readFileSync(docOf(agent), 'utf8'), '# 旧记忆\n- 旧条目\n');
		assert.equal((await memory.readMemoryState(agent)).compactedThrough, 0);
	}
});

await ok('⑦ 失败还原：success=false / abort 也还原旧文件（失败保留旧文件、下轮可重试）', async () => {
	const agent = 'agent-fail';
	await seedAgent(agent, { count: 20 });
	await compaction.runMemoryCompactionScan(
		{ now: () => NOW, listAgents: async () => [agent], spawnCompaction: async () => ({ taskId: 't-fail-1' }) },
		{ minEntries: 20, maxAgeHours: 24, cooldownHours: 6 },
	);
	writeFileSync(docOf(agent), '# 坏改动\n', 'utf8');
	const verdict = await compaction.finalizeMemoryCompaction({ id: 't-fail-1', agent }, { now: NOW + 1000, success: false });
	assert.equal(verdict.ok, false);
	assert.equal(readFileSync(docOf(agent), 'utf8'), '# 旧记忆\n- 旧条目\n');
	assert.equal((await memory.readMemoryState(agent)).compactedThrough, 0);
	// 下轮（仍满足门槛、无冷却推进）还能重新起
	await memory.writeMemoryState(agent, { compactedThrough: 0, lastCompactedAt: null });
	const next = await compaction.runMemoryCompactionScan(
		{ now: () => NOW + HOUR, listAgents: async () => [agent], spawnCompaction: async () => ({ taskId: 't-fail-2' }) },
		{ minEntries: 20, maxAgeHours: 24, cooldownHours: 6 },
	);
	assert.equal(next.action, 'spawned', '失败不推进冷却，下轮可重试');
	writeFileSync(docOf(agent), '# 被中断\n', 'utf8');
	assert.equal(await compaction.abortMemoryCompaction({ id: 't-fail-2', agent }, '取消'), true);
	assert.equal(readFileSync(docOf(agent), 'utf8'), '# 旧记忆\n- 旧条目\n');
	assert.equal(await compaction.readPendingCompaction(agent), null);
});

/* ------------------------------ ③ internal 任务 + 自动 accept ------------------------------ */

const chats = new Map();
function fakeChat(sessionId) {
	const chat = {
		id: `hub:${sessionId}`,
		sessionId,
		busy: false,
		async prompt() {},
		async abort() {},
		setHubLocked() {},
		on() {
			return () => undefined;
		},
	};
	chats.set(sessionId, chat);
	return chat;
}
let seq = 0;
contracts.initHub({
	registry: {
		start: async (options) => fakeChat(`s-internal-${++seq}`),
		open: async (options) => fakeChat(options.sessionId),
		find: (key) => chats.get(key),
	},
	wire() {},
	readCard: async (id) => (id.startsWith('agent-') ? { id, kind: 'domain', domain: 'docs', status: 'active', tools: ['read', 'bash'] } : undefined),
	listCards: async () => [],
	forkCard: async () => ({ id: 'agent-x', kind: 'domain', tools: [] }),
	countAgents: async () => 1,
	workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false, root: sandbox }),
	isWriteTool: () => false,
	isApprovalPending: () => false,
	emit() {},
});

await ok('⑧ internal 班次：system 身份、默认列表不列、不占 maxLive、report 后自动 accept 且不写 lessons', async () => {
	const agent = 'agent-internal';
	await seedAgent(agent, { count: 20 });
	// 把 maxLive 占满（默认 2）：internal 任务仍能派出去，证明不占 maxLive / 不走普通限流。
	const busyParent = { sessionId: 'web-maxlive', taskId: null, agent: null, domain: null };
	for (let i = 0; i < 2; i += 1) {
		const t = await store.createTask({ goal: `占槽 ${i}`, agent: 'agent-other', parent: busyParent });
		await store.transition(t.id, 'running', { sessionId: `s-busy-${i}` });
	}
	const spawned = await compaction.runMemoryCompactionScan(
		{
			now: () => NOW,
			listAgents: async () => [agent],
			spawnCompaction: async (agentId, goal) => {
				const result = await spawn.spawnTask(
					{ direct: true },
					{ goal, title: `记忆压缩：${agentId}`, agent: agentId, internal: true },
					{ sessionId: 'system', taskId: null, workspaceId: null, agent: null, domain: null },
				);
				return { taskId: result.taskId };
			},
		},
		{ minEntries: 20, maxAgeHours: 24, cooldownHours: 6 },
	);
	assert.equal(spawned.action, 'spawned', spawned.reason);
	const task = await store.getTask(spawned.taskId);
	assert.equal(task.internal, true, 'internal 标记');
	assert.equal(task.parent.sessionId, 'system', 'system 身份');
	assert.equal(task.status, 'running');
	const listed = await store.listTasks({ limit: 100 });
	assert.equal(listed.some((item) => item.id === task.id), false, '默认列表不列 internal');
	const listedAll = await store.listTasks({ limit: 100, includeInternal: true });
	assert.equal(listedAll.some((item) => item.id === task.id), true, 'includeInternal 可见');
	assert.equal(store.occupiesSlot(task), false, 'internal 不占 maxLive');
	assert.equal((await store.countTasks()), 2, '总数不含 internal');
	// worker 写 MEMORY.md（合法）并 report → system 自动 accept → done
	writeFileSync(docOf(agent), '# 压缩后\n- 可复用做法\n', 'utf8');
	const reported = await spawn.reportTask(
		{ outcome: 'done', did: '压缩完成', lessons: ['internal 不写 lessons'] },
		{ sessionId: task.sessionId, taskId: task.id },
	);
	assert.equal(reported.status, 'done', 'report 后 system 自动 accept');
	const finished = await store.getTask(task.id);
	assert.equal(finished.status, 'done');
	assert.equal(finished.closing, false);
	const state = await memory.readMemoryState(agent);
	assert.equal(state.compactedThrough, 20, '成功推进水位线');
	const entries = await memory.readMemoryEntries(agent);
	assert.equal(entries.length, 20, 'internal 任务不写 lessons（经验账本仍 20 条）');
	assert.equal(entries.some((item) => item.taskId === task.id), false);
});

await ok('⑨ internal 任务校验失败：任务落 failed、旧 MEMORY.md 还原、水位线不推进', async () => {
	const agent = 'agent-badrun';
	await seedAgent(agent, { count: 20 });
	const spawned = await compaction.runMemoryCompactionScan(
		{
			now: () => NOW,
			listAgents: async () => [agent],
			spawnCompaction: async (agentId, goal) => {
				const result = await spawn.spawnTask(
					{ direct: true },
					{ goal, agent: agentId, internal: true },
					{ sessionId: 'system', taskId: null, workspaceId: null, agent: null, domain: null },
				);
				return { taskId: result.taskId };
			},
		},
		{ minEntries: 20, maxAgeHours: 24, cooldownHours: 6 },
	);
	assert.equal(spawned.action, 'spawned');
	const task = await store.getTask(spawned.taskId);
	// 改动其它文件（state/experience/CARD 之外的卡文件）：CARD.md 被改了
	writeFileSync(docOf(agent), '# 新记忆\n', 'utf8');
	writeFileSync(join(agentsDir, agent, 'CARD.md'), `${readFileSync(join(agentsDir, agent, 'CARD.md'), 'utf8')}\n偷偷改了\n`, 'utf8');
	const reported = await spawn.reportTask(
		{ outcome: 'done', did: '压缩完成', lessons: ['失败不写'] },
		{ sessionId: task.sessionId, taskId: task.id },
	);
	assert.equal(reported.status, 'failed', '校验失败 → failed');
	assert.equal(readFileSync(docOf(agent), 'utf8'), '# 旧记忆\n- 旧条目\n', '旧 MEMORY.md 还原');
	assert.equal((await memory.readMemoryState(agent)).compactedThrough, 0, '水位线不推进');
	const entries = await memory.readMemoryEntries(agent);
	assert.equal(entries.length, 20, '失败任务不写 lessons');
	assert.equal(await compaction.readPendingCompaction(agent), null);
});

await ok('⑩ internal 任务 failed report：不写 lessons、还原旧文件', async () => {
	const agent = 'agent-reportfail';
	await seedAgent(agent, { count: 20 });
	const spawned = await compaction.runMemoryCompactionScan(
		{
			now: () => NOW,
			listAgents: async () => [agent],
			spawnCompaction: async (agentId, goal) => {
				const result = await spawn.spawnTask(
					{ direct: true },
					{ goal, agent: agentId, internal: true },
					{ sessionId: 'system', taskId: null, workspaceId: null, agent: null, domain: null },
				);
				return { taskId: result.taskId };
			},
		},
		{ minEntries: 20, maxAgeHours: 24, cooldownHours: 6 },
	);
	const task = await store.getTask(spawned.taskId);
	writeFileSync(docOf(agent), '# 写了一半\n', 'utf8');
	const reported = await spawn.reportTask(
		{ outcome: 'failed', did: '做不了', lessons: ['不应落账'] },
		{ sessionId: task.sessionId, taskId: task.id },
	);
	assert.equal(reported.status, 'failed');
	assert.equal(readFileSync(docOf(agent), 'utf8'), '# 旧记忆\n- 旧条目\n');
	assert.equal((await memory.readMemoryState(agent)).compactedThrough, 0);
	assert.equal((await memory.readMemoryEntries(agent)).length, 20);
});

/* ------------------------------ ④ scheduler job 定义 ------------------------------ */

await ok('⑪ job 定义：默认开启、字段默认 20/24/6、id=memory-compaction', async () => {
	const job = compaction.createMemoryCompactionJob({
		spawnCompaction: async () => ({ taskId: 't-never' }),
	});
	assert.equal(job.id, 'memory-compaction');
	assert.equal(job.defaultEnabled, true, '默认开启');
	assert.equal(job.defaultDryRun, false);
	const defaults = Object.fromEntries(job.fields.map((field) => [field.key, field.default]));
	assert.deepEqual(defaults, { minEntries: 20, maxAgeHours: 24, cooldownHours: 6 });
	// 注册到 scheduler 后默认 enabled=true（干净 runtime）
	scheduler.registerJob({ ...job, id: 'memory-compaction-probe' });
	const snap = await scheduler.getJobsSnapshot();
	const view = snap.jobs.find((item) => item.id === 'memory-compaction-probe');
	assert.equal(view?.enabled, true);
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`hub-memory-compaction check: ${failures.length} 项失败`);
}

await reportGate({
	name: 'check-hub-memory-compaction',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败：${failures.join('；')}` : `hub-memory-compaction check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `hub-memory-compaction check: ok (${passed}/${passed})` },
});
