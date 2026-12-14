#!/usr/bin/env node
/**
 * 回归检查：记忆整合（S3c · 简化版）—— scheduler job（默认关）+ 攒批门槛 + 父卡空闲（唯一并发判据）
 * + 一次一张（FIFO）+ done/ 清理。
 *
 *   node scripts/check-hub-memory-integration.mjs
 *
 * 钉的是 `docs/superpowers/specs/2026-12-09-card-memory-merge-design.md` §5 / §5.4 / §6 / §7：
 *  ①  门槛：1 份 + 未过 24h → 不起；3 份 → 起（注入时钟；候选项排除 done/ 与点目录、散文件）；
 *  ②  门槛：1 份 + 已过 24h → 起；23h → 不起（注入时钟，不许真等）；
 *  ③  父卡有活任务（occupiesSlot）→ 不起；空闲 → 起；判不出来（抛错）→ 安全侧不抢；
 *      ③b 同卡有 **queued** 的整合任务也算忙（occupiesSlot 不认 queued，而整合自己就是 queue:true 派的）；
 *  ④  一次 job 只起**一张**卡：两张都过门槛 → 只起「最老那份更老」的那张（FIFO）；
 *  ⑤  干跑：报 would-spawn、不起会话、不落盘；
 *  ⑥  起会话抛错 → 不留任何残留状态（incoming/ 原样、无标记文件），下次能重跑；
 *  ⑦  整合成功 → 子目录进 incoming/done/，MEMORY.md 有新版本且 reason='integration'、≤4096；
 *  ⑧  中断（不搬 done/）→ 原文仍在 incoming/（字节不变，下次重跑能完成）；
 *      ⑧b hub_memory 写：reason=integration 只认派活会话 = memory-integration 的任务（标题前缀冒领不认）；
 *  ⑨  防递归：整合任务（agent = 父卡自己，非临时卡）收尾不产生新的 incoming；
 *  ⑩  job 默认 paused：注册进 scheduler 后 enabled=false（默认开着 = 静默烧钱，这条最关键）；
 *  ⑪  drainIncomingDone：>7 天才删（注入时钟），认不出年龄的不删；与 TRASH_RETENTION_DAYS 同参数；
 *      ⑪b 启动对账真的接上了 drainIncomingDone；
 *      ⑪c done/ 年龄优先认 integratedAt（归档很久后才整合的包回捞窗口不再≈0）；
 *  ⑮  **没有认领也没有锁**（这一单的正文）：API 面里没有认领/锁的导出，扫描不产生任何标记文件，
 *      模块源码的非注释行里不再出现 inflight / lock / pid 字样。
 *
 * **绝不真起会跑模型的会话**：spawn 全部注入假实现；时钟全部注入。
 * 用真的 `hub/memory-integration.ts` + 真的 `hub/memory.ts` / `hub/fork-merge.ts`（沙箱落盘）。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-memory-integration-'));
const agentsDir = join(sandbox, 'agents');
const hubDir = join(sandbox, 'hub');
mkdirSync(join(hubDir, 'tasks'), { recursive: true });
process.env.PI_AGENTS_DIR = agentsDir;
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;
process.env.PI_JOBS_FILE = join(sandbox, 'jobs', 'scheduler.json');

const paths = await import(join(root, 'server/paths.ts'));
const mi = await import(join(root, 'server/hub/memory-integration.ts'));
const hubMemory = await import(join(root, 'server/hub/memory.ts'));
const hubForkMerge = await import(join(root, 'server/hub/fork-merge.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const agentCards = await import(join(root, 'server/agent/cards.ts'));
const scheduler = await import(join(root, 'server/scheduler.ts'));

/* ------------------------------ 红线自证 ------------------------------ */

assert.equal(paths.AGENTS_DIR, resolve(agentsDir), '夹具前提：AGENTS_DIR 必须落在临时沙箱里（不许写 runtime/）');
for (const name of ['runMemoryIntegrationScan', 'createMemoryIntegrationJob', 'drainIncomingDone', 'integrationGate', 'listIntegrationCandidates', 'queuedIntegrationOnCard']) {
	assert.equal(typeof mi[name], 'function', `缺少 ${name}`);
}
assert.equal(typeof hubForkMerge.finalizeForkCard, 'function', '缺少 finalizeForkCard（⑨ 要用）');
assert.equal(agentCards.TRASH_RETENTION_DAYS, 7, '夹具前提：TRASH_RETENTION_DAYS 得是 7（⑪ 的同参数前提）');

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

/** 固定时钟：24h / 7d 门槛全部靠注入，不许真等。 */
const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const hoursAgo = (h) => NOW - h * HOUR;
const daysAgo = (d) => NOW - d * DAY;

function setMtime(path, ms) {
	utimesSync(path, new Date(ms), new Date(ms));
}

/** 建一张卡 + `incoming/` 下的证据包目录（带 meta.json / MEMORY.md），返回父卡 id。 */
function makeParent(id, packages, { mtimeHoursAgo = 1 } = {}) {
	const incoming = join(agentsDir, id, 'incoming');
	mkdirSync(incoming, { recursive: true });
	for (const name of packages) {
		const pkg = join(incoming, name);
		mkdirSync(pkg, { recursive: true });
		writeFileSync(join(pkg, 'MEMORY.md'), `# ${name} 的记忆\n- 一条经验\n`, 'utf8');
		writeFileSync(join(pkg, 'journal.jsonl'), `${JSON.stringify({ taskId: `t-${name}`, outcome: 'done', text: 'x' })}\n`, 'utf8');
		writeFileSync(join(pkg, 'meta.json'), JSON.stringify({ cardId: name, deliveredAt: new Date(hoursAgo(mtimeHoursAgo)).toISOString() }), 'utf8');
		setMtime(pkg, hoursAgo(mtimeHoursAgo));
	}
	return id;
}

/** 写一张真 CARD.md（frontmatter 用 `serializeCard` 的同一种写法）——⑨ 要真的卡而非「查无此卡」。 */
function writeCard(id, { kind = 'domain', domain = 'docs', ephemeral = false } = {}) {
	const dir = join(agentsDir, id);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, 'CARD.md'),
		[
			'---',
			`id: ${id}`,
			`kind: ${kind}`,
			`domain: ${domain}`,
			'appliesTo: []',
			'tools: [read, bash]',
			'mcp: []',
			'skills: []',
			'model: ""',
			'thinking: high',
			`description: "${id} 的夹具说明"`,
			'parent: null',
			'forkedAt: null',
			'forkOffset: 0',
			'expiresAt: null',
			'external: false',
			'maxActive: 1',
			`ephemeral: ${ephemeral}`,
			'status: active',
			'---',
			'',
			'夹具卡正文。',
			'',
		].join('\n'),
		'utf8',
	);
}

const incomingOf = (id) => join(agentsDir, id, 'incoming');
const topLevelPackages = (id) =>
	existsSync(incomingOf(id))
		? readdirSync(incomingOf(id)).filter((name) => !name.startsWith('.') && name !== mi.INCOMING_DONE_DIR)
		: [];
const donePackages = (id) => {
	const dir = join(incomingOf(id), mi.INCOMING_DONE_DIR);
	return existsSync(dir) ? readdirSync(dir).sort() : [];
};

/** 假 deps：时钟 / 卡忙 / 起会话全部注入 —— 这里永远不会真跑模型。 */
function fakeDeps({ busyAgents = new Set(), busyThrows = new Set(), spawnImpl } = {}) {
	const spawned = [];
	return {
		spawned,
		now: () => NOW,
		cardBusy: async (agent) => {
			if (busyThrows.has(agent)) throw new Error('模拟任务表读炸了');
			return busyAgents.has(agent);
		},
		spawnIntegration: async (agent, candidates) => {
			spawned.push(agent);
			if (spawnImpl) return spawnImpl(agent, candidates, spawned.length);
			return { taskId: `t-int-${agent}-${spawned.length}` };
		},
	};
}

const GATE3 = { minPackages: 3, maxAgeHours: 24 };

/** 每条用例从空沙箱开始：扫描是全局的，上一条用例留下的卡会污染下一条的判据。 */
function resetAgents() {
	rmSync(agentsDir, { recursive: true, force: true });
	mkdirSync(agentsDir, { recursive: true });
}

/** 捕获 stderr（warn 走 logError → stderr）：断言「记了 warn」用，不污染真实输出。 */
async function captureWarn(fn) {
	const writes = [];
	const orig = process.stderr.write.bind(process.stderr);
	process.stderr.write = (chunk, ...rest) => {
		writes.push(typeof chunk === 'string' ? chunk : String(chunk));
		return true;
	};
	try {
		return { result: await fn(), stderr: writes.join('') };
	} finally {
		process.stderr.write = orig;
	}
}

/* ------------------------------ ① 门槛：1 份新 → 不起；3 份 → 起 ------------------------------ */

await ok('① 门槛：1 份 + 未过 24h → 不起；3 份 → 起（done/、点目录、散文件不计数）', async () => {
	resetAgents();
	makeParent('p-batch', ['child-a'], { mtimeHoursAgo: 1 });
	// 干扰项：done/ 里一个、点目录一个、散文件一个 —— 都不算候选。
	mkdirSync(join(incomingOf('p-batch'), 'done', 'old-one'), { recursive: true });
	writeFileSync(join(incomingOf('p-batch'), 'done', 'old-one', 'meta.json'), JSON.stringify({ deliveredAt: new Date(daysAgo(30)).toISOString() }), 'utf8');
	mkdirSync(join(incomingOf('p-batch'), '.parked'), { recursive: true });
	writeFileSync(join(incomingOf('p-batch'), 'notes.txt'), '散文件不算候选', 'utf8');

	const deps = fakeDeps();
	const first = await mi.runMemoryIntegrationScan(deps, GATE3);
	assert.equal(first.action, 'skipped', `①：1 份 + 1h 前不该起，实际 ${JSON.stringify(first)}`);
	assert.equal(deps.spawned.length, 0, '①：不该起会话');
	// 候选排除的反证：done/ 里那个是 30 天前的 —— 若被计数，年龄门槛早就过了。
	assert.equal(
		(await mi.listIntegrationCandidates('p-batch')).map((c) => c.name).join(','),
		'child-a',
		'①：候选项把 done/ / 点目录 / 散文件算进去了',
	);

	makeParent('p-three', ['child-x', 'child-y', 'child-z'], { mtimeHoursAgo: 2 });
	const second = await mi.runMemoryIntegrationScan(fakeDeps(), GATE3);
	assert.equal(second.action, 'spawned', `①：3 份该起，实际 ${JSON.stringify(second)}`);
	assert.equal(second.agent, 'p-three', `①：该起的是 p-three，实际 ${second.agent}`);
	assert.ok(second.taskId, '①：得带 taskId');
});

/* ------------------------------ ② 门槛：年龄那一侧 ------------------------------ */

await ok('② 门槛：1 份 + 已过 24h → 起；23h → 不起（注入时钟）', async () => {
	resetAgents();
	makeParent('p-old', ['child-old'], { mtimeHoursAgo: 25 });
	const deps = fakeDeps();
	const result = await mi.runMemoryIntegrationScan(deps, GATE3);
	assert.equal(result.action, 'spawned', `②：25h 前的 1 份该起，实际 ${JSON.stringify(result)}`);
	assert.equal(result.agent, 'p-old', `②：该起的是 p-old，实际 ${result.agent}`);
	assert.match(result.reason ?? '', /年龄|24h/, '②：理由里得说清是年龄门槛过的');

	// 另一侧边界：23h 前的 1 份不过门槛。先把 p-old 收走（模拟上一单已整合完），否则它会先被排上。
	rmSync(join(agentsDir, 'p-old'), { recursive: true, force: true });
	makeParent('p-fresh', ['child-fresh'], { mtimeHoursAgo: 23 });
	const fresh = await mi.runMemoryIntegrationScan(fakeDeps(), GATE3);
	assert.equal(fresh.action, 'skipped', `②：23h 前不该起，实际 ${JSON.stringify(fresh)}`);
});

/* ------------------------------ ③ 父卡有活任务 → 不起 ------------------------------ */

await ok('③ 父卡有活任务（occupiesSlot）→ 不起；空闲 → 起；判不出来 → 安全侧不抢', async () => {
	resetAgents();
	makeParent('p-cardbusy', ['a', 'b', 'c'], { mtimeHoursAgo: 1 });
	const deps = fakeDeps({ busyAgents: new Set(['p-cardbusy']) });
	const result = await mi.runMemoryIntegrationScan(deps, GATE3);
	assert.equal(result.action, 'skipped', `③：父卡忙不该起，实际 ${JSON.stringify(result)}`);
	assert.equal(deps.spawned.length, 0, '③：不该起会话');
	assert.ok(
		result.details.some((item) => item.agent === 'p-cardbusy' && /忙/.test(item.reason)),
		`③：details 里要说清是父卡忙：${JSON.stringify(result.details)}`,
	);

	// 判不出来（cardBusy 抛错）：安全侧不抢 —— 「不抢」的代价只是滞后，抢错的代价是两张卡打架。
	resetAgents();
	makeParent('p-throws', ['a', 'b', 'c'], { mtimeHoursAgo: 1 });
	const throwing = fakeDeps({ busyThrows: new Set(['p-throws']) });
	const { result: thrown } = await captureWarn(() => mi.runMemoryIntegrationScan(throwing, GATE3));
	assert.equal(thrown.action, 'skipped', `③：判不出忙闲不该起，实际 ${JSON.stringify(thrown)}`);
	assert.equal(throwing.spawned.length, 0, '③：不该起会话');
	assert.ok(thrown.details.some((item) => /判不出来/.test(item.reason)), `③：details 要点名判不出来：${JSON.stringify(thrown.details)}`);
});

/* ------------- ③b 同卡有 queued 的整合任务也算忙（occupiesSlot 不认 queued） ------------- */

await ok('③b 同卡有 queued 的整合任务也算忙（`occupiesSlot` 不认 queued）；index.ts 的 cardBusy 真的接了它', async () => {
	const queued = { agent: 'p-queued', status: 'queued', parent: { sessionId: mi.MEMORY_INTEGRATION_CALLER_SESSION } };
	assert.equal(mi.queuedIntegrationOnCard([queued], 'p-queued'), true, '③b：同卡排着整合任务 → 算忙');
	assert.equal(
		mi.queuedIntegrationOnCard([{ ...queued, status: 'running' }], 'p-queued'),
		false,
		'③b：running 归 occupiesSlot 管，这一条只管 queued（不是第二套状态）',
	);
	assert.equal(mi.queuedIntegrationOnCard([{ ...queued, agent: 'p-other' }], 'p-queued'), false, '③b：别的卡排着队不算这张卡忙');
	assert.equal(
		mi.queuedIntegrationOnCard([{ ...queued, parent: { sessionId: 'someone-else' } }], 'p-queued'),
		false,
		'③b：认据是 parent.sessionId（不认标题前缀，与 §11.5 徽章守卫同理）',
	);

	// 端到端：把真的谓词当 cardBusy 注入 → 扫描 skipped，且 reason 说清是「排队」。
	resetAgents();
	makeParent('p-queued', ['a', 'b', 'c'], { mtimeHoursAgo: 1 });
	const deps = { ...fakeDeps(), cardBusy: async (agent) => mi.queuedIntegrationOnCard([queued], agent) };
	const result = await mi.runMemoryIntegrationScan(deps, GATE3);
	assert.equal(result.action, 'skipped', `③b：同卡有排队的整合任务就不该再起一个，实际 ${JSON.stringify(result)}`);
	assert.equal(deps.spawned.length, 0, '③b：不该起会话（再起一个 = 多烧一个班次）');
	assert.ok(
		result.details.some((item) => item.agent === 'p-queued' && /排着队/.test(item.reason)),
		`③b：skipped 的 reason 要提到「排队」：${JSON.stringify(result.details)}`,
	);

	// 接线：真·cardBusy 在 server/index.ts 里，删掉那一条调用不会有任何红灯 —— 所以源码面钉一道。
	const indexSource = readFileSync(join(root, 'server/index.ts'), 'utf8');
	assert.match(
		indexSource,
		/queuedIntegrationOnCard\(tasks, agentId\)/,
		'③b：server/index.ts 的 cardBusy 没把「同卡排队的整合任务」算成忙（occupiesSlot 不认 queued）',
	);
});

/* ------------------------------ ④ 一次 job 只起一张（FIFO 挑最老的） ------------------------------ */

await ok('④ 一次 job 只起一张卡：两张都过门槛 → 只起「最老那份更老」的那张', async () => {
	resetAgents();
	// 故意让**字母序与年龄序相反**（listIncomingParents 是字母序）：p-a-young 排在前但那份更**新**（2h），
	// p-b-old 那份 30h 前 —— 去掉 FIFO 排序就会错起 p-a-young（变异驱动里专门有一条钉它）。
	makeParent('p-a-young', ['y1', 'y2', 'y3'], { mtimeHoursAgo: 2 });
	makeParent('p-b-old', ['o1', 'o2', 'o3'], { mtimeHoursAgo: 30 });
	const deps = fakeDeps();
	const result = await mi.runMemoryIntegrationScan(deps, GATE3);
	assert.equal(deps.spawned.length, 1, `④：一次 job 只能起一张卡，实际起了 ${deps.spawned.length} 张（${JSON.stringify(deps.spawned)}）`);
	assert.equal(result.agent, 'p-b-old', `④：该起的是最老那份更老的 p-b-old（不是字母序在前的 p-a-young），实际 ${result.agent}`);
	assert.equal(result.action, 'spawned', `④：该报 spawned：${JSON.stringify(result)}`);
	// 反证：另一张过门槛的卡这一跳不许被动过（原文还在，留给下一轮）。
	assert.deepEqual(topLevelPackages('p-a-young').sort(), ['y1', 'y2', 'y3'], '④：没轮到那张卡的 incoming/ 不该被动');
	assert.equal(existsSync(join(incomingOf('p-a-young'), mi.INCOMING_DONE_DIR)), false, '④：没轮到的卡不该出现 done/');
});

/* ------------------------------ ⑤ 干跑 ------------------------------ */

await ok('⑤ 干跑：报 would-spawn、不起会话、不落盘', async () => {
	resetAgents();
	makeParent('p-dry', ['a', 'b', 'c'], { mtimeHoursAgo: 1 });
	const deps = fakeDeps();
	const result = await mi.runMemoryIntegrationScan(deps, { ...GATE3, dryRun: true });
	assert.equal(result.action, 'would-spawn', `⑤：该报 would-spawn，实际 ${JSON.stringify(result)}`);
	assert.equal(result.agent, 'p-dry', `⑤：该指 p-dry，实际 ${result.agent}`);
	assert.equal(deps.spawned.length, 0, '⑤：干跑不该起会话');
	assert.equal(existsSync(join(incomingOf('p-dry'), mi.INCOMING_DONE_DIR)), false, '⑤：干跑不该落盘');
});

/* ------------------------------ ⑥ 起会话抛错 → 不留任何残留状态 ------------------------------ */

await ok('⑥ 起会话抛错 → incoming/ 原样、无残留标记；下次能重跑', async () => {
	resetAgents();
	makeParent('p-crash', ['a', 'b', 'c'], { mtimeHoursAgo: 1 });
	const before = topLevelPackages('p-crash').sort();
	let attempts = 0;
	const deps = fakeDeps({
		spawnImpl: async () => {
			attempts += 1;
			if (attempts === 1) throw new Error('模拟 spawn 炸了');
			return { taskId: 't-retry-ok' };
		},
	});
	const { result: first, stderr } = await captureWarn(() => mi.runMemoryIntegrationScan(deps, GATE3));
	assert.equal(first.action, 'skipped', `⑥：spawn 抛错这跳不该报 spawned，实际 ${JSON.stringify(first)}`);
	assert.deepEqual(topLevelPackages('p-crash').sort(), before, '⑥：spawn 失败不该动 incoming/');
	assert.ok(
		first.details.some((item) => /起会话失败/.test(item.reason)),
		`⑥：details 里要点名起会话失败：${JSON.stringify(first.details)}`,
	);
	assert.match(stderr, /起整合会话失败/, `⑥：失败要留一行信号（不静默）：${stderr}`);
	// 没有认领机制之后，失败路径上根本不该出现任何标记文件。
	assert.deepEqual(readdirSync(incomingOf('p-crash')).filter((name) => name.startsWith('.')), [], '⑥：失败不许留下点文件（半截状态）');

	// 下一跳（spawn 修好了）：原样重跑，能起。
	const second = await mi.runMemoryIntegrationScan(deps, GATE3);
	assert.equal(second.action, 'spawned', `⑥：下次该能重跑，实际 ${JSON.stringify(second)}`);
	assert.equal(second.taskId, 't-retry-ok', '⑥：重跑该用新 taskId');
});

/* ------------------------------ ⑦ 整合成功 → done/ + reason='integration' 版本 ------------------------------ */

await ok('⑦ 整合成功 → 子目录进 incoming/done/，MEMORY.md 新版本 reason=integration 且 ≤4096', async () => {
	resetAgents();
	makeParent('p-ok', ['child-1', 'child-2', 'child-3'], { mtimeHoursAgo: 1 });
	const merged = '# 岗位记忆\n\n## 做法\n- 吸收了 child-1/2/3 的方法论\n';
	// 假的「整合会话」：写版本树 + 把吸收完的包搬进 done/ —— 只动沙箱，不跑模型。
	const deps = fakeDeps({
		spawnImpl: async (agent, candidates) => {
			await hubMemory.writeMemoryDoc(agent, merged, { reason: 'integration', note: `吸收了 ${candidates.length} 份：t-child-1,t-child-2,t-child-3` });
			const doneDir = join(incomingOf(agent), mi.INCOMING_DONE_DIR);
			mkdirSync(doneDir, { recursive: true });
			for (const candidate of candidates) {
				const { renameSync } = await import('node:fs');
				renameSync(join(incomingOf(agent), candidate.name), join(doneDir, candidate.name));
			}
			return { taskId: 't-ok-1' };
		},
	});
	const result = await mi.runMemoryIntegrationScan(deps, GATE3);
	assert.equal(result.action, 'spawned', `⑦：该起，实际 ${JSON.stringify(result)}`);
	assert.equal(result.agent, 'p-ok', `⑦：该是 p-ok，实际 ${result.agent}`);
	assert.deepEqual(donePackages('p-ok'), ['child-1', 'child-2', 'child-3'], `⑦：吸收完的子目录该进 done/：${JSON.stringify(donePackages('p-ok'))}`);
	assert.deepEqual(topLevelPackages('p-ok'), [], '⑦：done/ 之外不该再剩候选');
	assert.ok(existsSync(join(incomingOf('p-ok'), mi.INCOMING_DONE_DIR, 'child-1', 'MEMORY.md')), '⑦：搬进 done/ 的是整个目录（原文还在，能回捞）');

	const body = readFileSync(join(agentsDir, 'p-ok', 'memory', 'MEMORY.md'), 'utf8');
	assert.ok(body.length <= hubMemory.MEMORY_DOC_MAX, `⑦：MEMORY.md 超了 ${hubMemory.MEMORY_DOC_MAX}`);
	const versions = await hubMemory.readMemoryDocVersions('p-ok');
	const integration = versions.filter((version) => version.reason === 'integration');
	assert.equal(integration.length, 1, `⑦：版本树里该有一版 reason='integration'，实际 ${JSON.stringify(versions.map((v) => v.reason))}`);
	assert.match(integration[0].note ?? '', /吸收了 3 份/, `⑦：note 要记吸收来历，实际 ${integration[0].note}`);

	// 候选已搬空 → 下一跳不再起（也不需要「清标记」这一步）。
	const next = await mi.runMemoryIntegrationScan(fakeDeps(), GATE3);
	assert.notEqual(next.action, 'spawned', `⑦：没有候选了不该再起：${JSON.stringify(next)}`);
});

/* ------------------------------ ⑧ 中断 → 原文仍在，重跑能完成 ------------------------------ */

await ok('⑧ 中断（不搬 done/）→ 原文仍在 incoming/（下次重跑接着干）', async () => {
	resetAgents();
	makeParent('p-interrupted', ['keep-1', 'keep-2', 'keep-3'], { mtimeHoursAgo: 1 });
	const docBefore = readFileSync(join(agentsDir, 'p-interrupted', 'incoming', 'keep-2', 'MEMORY.md'), 'utf8');
	// 第一次「会话」：写了半截记忆就崩了（没搬 done/）。
	const deps = fakeDeps({
		spawnImpl: async (agent, _candidates, attempt) => {
			if (attempt === 1) {
				await hubMemory.writeMemoryDoc(agent, '# 半截\n- 写了一半', { reason: 'integration' });
				return { taskId: 't-half' };
			}
			const doneDir = join(incomingOf(agent), mi.INCOMING_DONE_DIR);
			mkdirSync(doneDir, { recursive: true });
			const { readdirSync: rd, renameSync: mv } = await import('node:fs');
			for (const name of rd(incomingOf(agent)).filter((item) => !item.startsWith('.') && item !== 'done')) {
				mv(join(incomingOf(agent), name), join(doneDir, name));
			}
			return { taskId: 't-half-retry' };
		},
	});
	const first = await mi.runMemoryIntegrationScan(deps, GATE3);
	assert.equal(first.action, 'spawned', `⑧：第一次该起：${JSON.stringify(first)}`);
	// 崩了：原文必须还在（只许 done/ 不存在，不许 incoming/ 被动过）。
	assert.deepEqual(topLevelPackages('p-interrupted').sort(), ['keep-1', 'keep-2', 'keep-3'], '⑧：中断后原文必须还在 incoming/');
	assert.equal(readFileSync(join(agentsDir, 'p-interrupted', 'incoming', 'keep-2', 'MEMORY.md'), 'utf8'), docBefore, '⑧：中断不许改原文字节');
	assert.equal(existsSync(join(incomingOf('p-interrupted'), mi.INCOMING_DONE_DIR)), false, '⑧：中断不许搬 done/');

	// 下一跳：重跑，这次搬完。
	const second = await mi.runMemoryIntegrationScan(deps, GATE3);
	assert.equal(second.action, 'spawned', `⑧：中断后该重跑：${JSON.stringify(second)}`);
	assert.deepEqual(donePackages('p-interrupted').sort(), ['keep-1', 'keep-2', 'keep-3'], '⑧：重跑成功后才进 done/');
});

await ok('⑧b hub_memory 写：reason=integration 只认派活会话 = memory-integration 的任务（标题前缀冒领不认）', async () => {
	const hubTools = await import(join(root, 'server/hub-tools.ts'));
	const taskStore = await import(join(root, 'server/hub/task-store.ts'));
	const parent = 'p-badge';
	writeCard(parent);
	mkdirSync(join(agentsDir, parent, 'memory'), { recursive: true });
	// 守卫认的是 parent.sessionId（只有平台侧 spawn 能写），**不是标题前缀**（任务自己起的，冒领得逞）。
	const intTask = await taskStore.createTask({ goal: '整合', title: `${mi.MEMORY_INTEGRATION_TITLE_PREFIX}：${parent}`, agent: parent, parent: { sessionId: mi.MEMORY_INTEGRATION_CALLER_SESSION } });
	const plainTask = await taskStore.createTask({ goal: '普通活', title: 'S3c 的普通任务', agent: parent, parent: { sessionId: 's-sys' } });
	// 冒领者：标题带前缀、派活会话是普通会话 —— 旧版守卫会放行，新版必须拒。
	const spoofTask = await taskStore.createTask({ goal: '冒领', title: `${mi.MEMORY_INTEGRATION_TITLE_PREFIX}：${parent}`, agent: parent, parent: { sessionId: 's-spoof' } });

	const callWith = async (taskId, params) => {
		const tools = hubTools.createHubTools({ sessionId: 's-call', taskId, agentId: parent });
		const memory = tools.find((tool) => tool.name === 'hub_memory');
		assert.ok(memory, '⑧b：工具表里该有 hub_memory');
		return memory.execute('call-1', params);
	};
	const body = '# 岗位记忆\n- 整合后的方法论\n';
	// 整合任务里：放行，且版本树里真的是 integration。
	await callWith(intTask.id, { op: 'write', text: body, reason: 'integration', note: '吸收了 1 份：t-x' });
	const versions = await hubMemory.readMemoryDocVersions(parent);
	assert.equal(versions.filter((v) => v.reason === 'integration').length, 1, `⑧b：整合任务里该落 integration 版：${JSON.stringify(versions.map((v) => v.reason))}`);
	// 普通任务 / 冒领标题的任务 / 没任务的会话：拒绝，不许冒领徽章。
	await assert.rejects(() => callWith(plainTask.id, { op: 'write', text: body, reason: 'integration' }), /记忆整合/, '⑧b：普通任务不该能用 reason=integration');
	await assert.rejects(() => callWith(spoofTask.id, { op: 'write', text: body, reason: 'integration' }), /记忆整合/, '⑧b：标题带前缀但派活会话不是 memory-integration 的，不该能用 reason=integration');
	await assert.rejects(() => callWith(null, { op: 'write', text: body, reason: 'integration' }), /记忆整合/, '⑧b：没绑任务的会话不该能用 reason=integration');
	const afterReject = await hubMemory.readMemoryDocVersions(parent);
	assert.equal(afterReject.filter((v) => v.reason === 'integration').length, 1, '⑧b：被拒的写不该落盘');
	// 普通写（默认 manual）照常。
	await callWith(plainTask.id, { op: 'write', text: '# 岗位记忆\n- 普通更新\n' });
	const afterManual = await hubMemory.readMemoryDocVersions(parent);
	assert.ok(afterManual.some((v) => v.reason === 'manual'), '⑧b：普通写该落 manual 版');
});

/* ------------------------------ ⑨ 防递归：整合任务收尾不产生新 incoming ------------------------------ */

await ok('⑨ 防递归：整合任务（agent=父卡自己、非临时卡）收尾不产生新的 incoming', async () => {
	resetAgents();
	// 整合任务的 agent 就是父卡本身；父卡不是临时卡 → finalizeForkCard 必须当场 kept('not-ephemeral')，
	// **并且不调 deliverIncomingMemory**（调了就会给父卡自己归档一份 = 递归）。
	const delivered = [];
	hubContracts.initHub({
		registry: {
			async start() {
				return { id: 'hub:x', sessionId: 's-x', busy: false, async prompt() {}, async abort() {}, setHubLocked() {}, on: () => () => {} };
			},
			async open() {
				return undefined;
			},
			find() {
				return undefined;
			},
		},
		wire() {},
		readCard: (id) => agentCards.cardById(id),
		listCards: () => agentCards.listAgents(),
		forkCard: async () => {
			throw new Error('⑨ 夹具不该 fork');
		},
		patchCardMeta: async () => undefined,
		countAgents: async () => 1,
		workspaceInfo: () => undefined,
		isWriteTool: () => false,
		isApprovalPending: () => false,
		deliverIncomingMemory: async (id) => {
			delivered.push(id);
			return { delivered: true };
		},
		emit() {},
	});
	const parentId = 'p-recursion';
	writeCard(parentId); // 真卡：domain、非 ephemeral —— 验的是 not-ephemeral，不是 no-card
	makeParent(parentId, ['child-r1', 'child-r2'], { mtimeHoursAgo: 1 });
	const before = topLevelPackages(parentId).sort();
	// 整合任务收尾（平台对这张「卡」跑 finalize）：父卡是 domain、非 ephemeral。
	const result = await hubForkMerge.finalizeForkCard(parentId);
	assert.equal(result.finalized, false, `⑨：非临时卡不该被 finalize：${JSON.stringify(result)}`);
	assert.equal(result.reason, 'not-ephemeral', `⑨：该当场 kept('not-ephemeral')，实际 ${result.reason}`);
	assert.deepEqual(delivered, [], `⑨：不该给父卡自己归档（deliverIncomingMemory 被调了：${JSON.stringify(delivered)}）`);
	assert.deepEqual(topLevelPackages(parentId).sort(), before, '⑨：incoming/ 不该多出「属于父卡自己」的目录');
	assert.equal(existsSync(join(incomingOf(parentId), parentId)), false, '⑨：incoming/ 下不许出现以父卡自己 id 命名的目录');
});

/* ------------------------------ ⑩ job 默认 paused ------------------------------ */

await ok('⑩ job 注册后默认 paused（defaultEnabled=false）；间隔 6h；门槛字段可调、没有 TTL 旋钮', async () => {
	resetAgents();
	const job = mi.createMemoryIntegrationJob(fakeDeps());
	assert.equal(job.defaultEnabled, false, '⑩：默认开着 = 静默烧钱的后台任务 —— defaultEnabled 必须是 false');
	assert.equal(job.id, 'memory-integration', `⑩：job id 该是 memory-integration，实际 ${job.id}`);
	assert.equal(job.defaultIntervalMs, 6 * 60 * 60_000, `⑩：间隔该是 6h，实际 ${job.defaultIntervalMs}`);
	const byKey = Object.fromEntries(job.fields.map((field) => [field.key, field]));
	assert.equal(byKey.minPackages?.default, 3, '⑩：攒批门槛默认 3');
	assert.equal(byKey.maxAgeHours?.default, 24, '⑩：年龄门槛默认 24h');
	assert.deepEqual(
		job.fields.map((field) => field.key).sort(),
		['maxAgeHours', 'minPackages'],
		`⑩：只剩两个门槛旋钮（认领 TTL 那个随认领机制一起删了）：${JSON.stringify(job.fields.map((f) => f.key))}`,
	);

	// 更强的一条：注册进 scheduler 之后，快照里它就是 paused（不是只有工厂函数的返回值对）。
	scheduler.registerJob(job);
	const snapshot = await scheduler.getJobsSnapshot();
	const view = snapshot.jobs.find((item) => item.id === 'memory-integration');
	assert.ok(view, '⑩：注册后快照里该有这个 job');
	assert.equal(view.enabled, false, `⑩：注册后 enabled 该是 false，实际 ${view.enabled}`);
	assert.equal(view.state.nextRunAt, undefined, '⑩：paused 的 job 不该排下一次运行');
});

/* ------------------------------ ⑪ drainIncomingDone ------------------------------ */

await ok('⑪ drainIncomingDone：>7 天才删（注入时钟）；认不出年龄的不删；与 TRASH_RETENTION_DAYS 同参数', async () => {
	resetAgents();
	const parent = 'p-drain';
	const doneDir = join(incomingOf(parent), mi.INCOMING_DONE_DIR);
	mkdirSync(doneDir, { recursive: true });
	const makeDone = (name, deliveredAtIso) => {
		mkdirSync(join(doneDir, name), { recursive: true });
		writeFileSync(join(doneDir, name, 'MEMORY.md'), '# 已整合\n', 'utf8');
		if (deliveredAtIso !== undefined) writeFileSync(join(doneDir, name, 'meta.json'), JSON.stringify({ deliveredAt: deliveredAtIso }), 'utf8');
	};
	makeDone('expired', new Date(daysAgo(8)).toISOString()); // 8 天前归档 → 删
	makeDone('fresh', new Date(daysAgo(6)).toISOString()); // 6 天前 → 留
	makeDone('boundary-young', new Date(daysAgo(7) + 60_000).toISOString()); // 7 天差 1 分钟 → 留
	makeDone('no-meta', undefined); // 认不出年龄 → 不删
	makeDone('broken-meta', 'not-a-date'); // 坏了 → 不删

	const removed = await mi.drainIncomingDone(undefined, { now: () => NOW });
	assert.deepEqual(removed, [`${parent}/done/expired`], `⑪：该只删 8 天前那个，实际 ${JSON.stringify(removed)}`);
	assert.deepEqual(
		donePackages(parent).sort(),
		['boundary-young', 'broken-meta', 'fresh', 'no-meta'],
		'⑪：没到 7 天 / 认不出年龄的必须留着',
	);
	assert.equal(existsSync(join(doneDir, 'expired')), false, '⑪：到期的真删');

	// 同参数：默认值就是 TRASH_RETENTION_DAYS（不另造旋钮）—— 造一个恰好在保留期边界上的，
	// 用显式的 TRASH_RETENTION_DAYS 调一遍，删的必须是它。
	makeDone('boundary-exact', new Date(daysAgo(agentCards.TRASH_RETENTION_DAYS)).toISOString());
	const again = await mi.drainIncomingDone(agentCards.TRASH_RETENTION_DAYS, { now: () => NOW });
	assert.deepEqual(again, [`${parent}/done/boundary-exact`], `⑪：到 7 天整的按 TRASH_RETENTION_DAYS 判据该删：${JSON.stringify(again)}`);
});

await ok('⑪b 启动对账真的接上了 drainIncomingDone（注入的假实现被调用且上报）', async () => {
	resetAgents();
	const result = await hubForkMerge.startupCardReconcile({
		limit: 0,
		listCards: async () => [],
		scanOrphans: async () => [],
		drainTrash: async () => [],
		drainIncomingDone: async () => ['p-x/done/y'],
	});
	assert.deepEqual(result.drainedIncoming, ['p-x/done/y'], `⑪b：drainIncomingDone 的结果该上报：${JSON.stringify(result)}`);
});

await ok('⑪c done/ 年龄优先认 integratedAt：归档很久后才整合的包回捞窗口不再≈0', async () => {
	resetAgents();
	const parent = 'p-late';
	const doneDir = join(incomingOf(parent), mi.INCOMING_DONE_DIR);
	mkdirSync(join(doneDir, 'late-integrated'), { recursive: true });
	// 8 天前归档、1 天前才搬进 done/：按旧版（只认 deliveredAt）一进 done/ 就会被真删。
	writeFileSync(
		join(doneDir, 'late-integrated', 'meta.json'),
		JSON.stringify({ cardId: 'late', deliveredAt: new Date(daysAgo(8)).toISOString() }),
		'utf8',
	);
	const marked = await mi.markIncomingIntegrated(parent, ['late-integrated'], NOW - DAY);
	assert.deepEqual(marked, ['late-integrated'], '⑪c：markIncomingIntegrated 该报已标记的目录');
	const meta = JSON.parse(readFileSync(join(doneDir, 'late-integrated', 'meta.json'), 'utf8'));
	assert.equal(typeof meta.integratedAt, 'string', `⑪c：meta 里该有 integratedAt：${JSON.stringify(meta)}`);
	assert.equal(meta.deliveredAt, new Date(daysAgo(8)).toISOString(), '⑪c：原有字段不许被抹掉');
	const removed = await mi.drainIncomingDone(undefined, { now: () => NOW });
	assert.deepEqual(removed, [], `⑪c：1 天前才整合的包不该被删（旧版会按 8 天前归档真删）：${JSON.stringify(removed)}`);
	// 反过来：integratedAt 也超了 7 天 → 照删。
	writeFileSync(
		join(doneDir, 'late-integrated', 'meta.json'),
		JSON.stringify({ deliveredAt: new Date(daysAgo(30)).toISOString(), integratedAt: new Date(daysAgo(8)).toISOString() }),
		'utf8',
	);
	const again = await mi.drainIncomingDone(undefined, { now: () => NOW });
	assert.deepEqual(again, [`${parent}/done/late-integrated`], `⑪c：integratedAt 超 7 天的照删：${JSON.stringify(again)}`);
});

/* ------------------------------ ⑮ 没有认领也没有锁（这一单的正文） ------------------------------ */

await ok('⑮ 没有认领也没有锁：API 面干净、扫描不产生标记文件、源码非注释行不再出现相关字样', async () => {
	// a) API 面：认领 / 锁 / 兜底标记的导出都不在了（留着半截 API 迟早被人重新接上）。
	for (const name of [
		'readInflight',
		'writeInflight',
		'clearInflight',
		'acquireIntegrationLock',
		'releaseIntegrationLock',
		'readRuntimeClaim',
		'writeRuntimeClaim',
		'clearRuntimeClaim',
		'findIntegrationBusy',
	]) {
		assert.equal(mi[name], undefined, `⑮a：${name} 该随认领/锁机制一起删掉`);
	}
	for (const name of ['INFLIGHT_FILE', 'INTEGRATION_LOCK_FILE', 'RUNTIME_CLAIM_FILE', 'INTEGRATION_LOCK_TTL_MS', 'DEFAULT_CLAIM_TTL_HOURS']) {
		assert.equal(mi[name], undefined, `⑮a：常量 ${name} 该随认领/锁机制一起删掉`);
	}
	// 依赖注入面也不该再有「查任务活没活」—— 唯一的并发判据是父卡忙闲。
	assert.equal(typeof mi.createMemoryIntegrationJob, 'function', '⑮a：夹具前提');

	// b) 行为面：跑几跳（起会话 / 起会话失败 / 干跑），incoming/ 与 runtime/jobs 下都不许多出任何文件。
	resetAgents();
	makeParent('p-clean', ['a', 'b', 'c'], { mtimeHoursAgo: 1 });
	let attempts = 0;
	const deps = fakeDeps({
		spawnImpl: async () => {
			attempts += 1;
			if (attempts === 1) throw new Error('先炸一次');
			return { taskId: 't-clean' };
		},
	});
	await captureWarn(() => mi.runMemoryIntegrationScan(deps, GATE3)); // 失败那跳
	await mi.runMemoryIntegrationScan(deps, GATE3); // 成功那跳
	await mi.runMemoryIntegrationScan(deps, { ...GATE3, dryRun: true });
	const dotfiles = readdirSync(incomingOf('p-clean')).filter((name) => name.startsWith('.'));
	assert.deepEqual(dotfiles, [], `⑮b：incoming/ 下不许出现认领标记之类的点文件：${JSON.stringify(dotfiles)}`);
	const jobsDir = join(sandbox, 'jobs');
	const jobFiles = existsSync(jobsDir)
		? readdirSync(jobsDir).filter((name) => /lock|claim|integration/i.test(name))
		: [];
	assert.deepEqual(jobFiles, [], `⑮b：runtime/jobs 下不许出现锁 / 兜底标记：${JSON.stringify(jobFiles)}`);

	// c) 源码面：非注释行里不再出现这些字样（注释里写「为什么不需要」是允许的，代码里不许有实现）。
	const source = readFileSync(join(root, 'server/hub/memory-integration.ts'), 'utf8').split('\n');
	const offenders = source
		.map((line, index) => ({ line: line.trim(), index: index + 1 }))
		.filter(({ line }) => line && !/^(\/\/|\/\*|\*)/.test(line))
		.filter(({ line }) => /inflight|\block\b|_?lock|pid/i.test(line))
		.map(({ line, index }) => `${index}: ${line}`);
	assert.deepEqual(offenders, [], `⑮c：模块里还留着认领/锁的实现痕迹：\n${offenders.join('\n')}`);
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-memory-integration',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length
		? `${failures.length} 项失败：${failures.join('；')}`
		: `${passed} 项通过（S3c 简化：单卡恒 1 → 「父卡空闲」是唯一并发判据；认领 / 并发锁 / 兜底标记已删）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});