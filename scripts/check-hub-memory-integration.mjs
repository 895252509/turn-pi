#!/usr/bin/env node
/**
 * 回归检查：记忆整合（S3c）—— scheduler job（默认关）+ 攒批门槛 + 认领（.inflight）+ done/ 清理。
 *
 *   node scripts/check-hub-memory-integration.mjs
 *
 * 钉的是 `docs/superpowers/specs/2026-12-09-card-memory-merge-design.md` §5 / §5.4 / §6 / §7：
 *  ①  门槛：1 份 + 未过 24h → 不起；3 份 → 起（注入时钟；候选项排除 done/ 与点目录）；
 *  ②  门槛：1 份 + 已过 24h → 起（注入时钟，不许真等）；
 *  ③  父卡忙（有 occupiesSlot 的任务）→ 不起；
 *  ④  全局并发：已有一个整合任务在跑（.inflight 的 taskId 活着）→ 第二张卡不起；
 *  ⑤  .inflight：活着的 taskId → 跳过；终态 / 不存在 → 清标记并重新排队；
 *     坏标记四形状（空 / 坏 JSON / 缺 taskId / 非字符串）→ 安全侧：不清不起（返修必改 3，原「照起」已改反）；
 *  ⑥  起会话抛错 → 不留半截状态（无 .inflight、incoming/ 原样），下次能重跑；
 *  ⑦  整合成功 → 子目录进 incoming/done/，MEMORY.md 有新版本且 reason='integration'、≤4096；
 *  ⑧  中断（不搬 done/）→ 原文仍在 incoming/（下次重跑能完成）；
 *  ⑨  防递归：整合任务（agent = 父卡自己，非临时卡）收尾不产生新的 incoming；
 *  ⑩  job 默认 paused：注册进 scheduler 后 enabled=false（默认开着 = 静默烧钱，这条最关键）；
 *  ⑪  drainIncomingDone：>7 天才删（注入时钟），认不出年龄的不删；与 TRASH_RETENTION_DAYS 同参数；
 *  ⑪b 启动对账真的接上了 drainIncomingDone（注入的假实现被调用且上报）；
 *  ⑪c done/ 年龄优先认 integratedAt（搬进 done/ 的时刻，markIncomingIntegrated 写），
 *     归档很久后才整合的包回捞窗口不再≈0；
 *  ⑫ 认领写失败（spawn 成功后 .inflight 被占成目录）→ 立即结束这一跳：只起 1 个、
 *     结果带 taskId、文案不是「起会话失败」、写了 runtime 兜底标记、下一跳不再起（返修必改 1）；
 *  ⑬  并发两跳（慢 spawn + Promise.all）→ 只起 1 个（O_EXCL 并发锁，返修必改 2）；
 *      ⑬b **不对称延迟**（A 的 spawn 慢、B 的 cardBusy 更慢 → B 在 A 放锁**之后**才抢锁）
 *      → 只起 1 个 —— 对称输入永远一胜一负，证明不了锁内重判；去掉锁内重判这条必红；
 *      ⑬c 残锁（超锁 TTL）被偷走并起跳（必打 warn）；锁 TTL 内的新锁挡住这一跳；
 *  ⑭ 认领标记 TTL：超过 interval×2 且非终态 → warn 按死处理（可配置）（返修附带）。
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
for (const name of ['runMemoryIntegrationScan', 'createMemoryIntegrationJob', 'drainIncomingDone', 'integrationGate', 'listIntegrationCandidates']) {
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
const markerPath = (id) => join(incomingOf(id), mi.INFLIGHT_FILE);
const readMarker = (id) => (existsSync(markerPath(id)) ? JSON.parse(readFileSync(markerPath(id), 'utf8')) : null);

/** 假 deps：时钟 / 卡忙 / 判活 / 起会话全部注入 —— 这里永远不会真跑模型。 */
function fakeDeps({ busyAgents = new Set(), states = {}, spawnImpl } = {}) {
	const spawned = [];
	return {
		spawned,
		now: () => NOW,
		cardBusy: async (agent) => busyAgents.has(agent),
		taskState: async (taskId) => states[taskId] ?? 'missing',
		spawnIntegration: async (agent, candidates) => {
			spawned.push(agent);
			if (spawnImpl) return spawnImpl(agent, candidates, spawned.length);
			return { taskId: `t-int-${agent}-${spawned.length}` };
		},
	};
}

const GATE3 = { minPackages: 3, maxAgeHours: 24 };

/** 每条用例从空沙箱开始：扫描是全局的，上一条用例留下的卡会污染下一条的判据。
 * 并发锁 / runtime 兜底标记也是全局文件，一并清。 */
function resetAgents() {
	rmSync(agentsDir, { recursive: true, force: true });
	mkdirSync(agentsDir, { recursive: true });
	rmSync(mi.INTEGRATION_LOCK_FILE, { force: true });
	rmSync(mi.RUNTIME_CLAIM_FILE, { force: true });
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

await ok('① 门槛：1 份 + 未过 24h → 不起；3 份 → 起（done/ 与点目录不计数）', async () => {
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

/* ------------------------------ ② 门槛：1 份 + 已过 24h → 起 ------------------------------ */

await ok('② 门槛：1 份 + 已过 24h → 起（注入时钟）', async () => {
	resetAgents();
	makeParent('p-old', ['child-old'], { mtimeHoursAgo: 25 });
	const deps = fakeDeps();
	const result = await mi.runMemoryIntegrationScan(deps, GATE3);
	assert.equal(result.action, 'spawned', `②：25h 前的 1 份该起，实际 ${JSON.stringify(result)}`);
	assert.equal(result.agent, 'p-old', `②：该起的是 p-old，实际 ${result.agent}`);
	assert.match(result.reason ?? '', /年龄|24h/, '②：理由里得说清是年龄门槛过的');

	// 另一侧边界：23h 前的 1 份不过门槛。先把 p-old 收走（模拟上一单已整合完），否则它会先被重排。
	rmSync(join(agentsDir, 'p-old'), { recursive: true, force: true });
	makeParent('p-fresh', ['child-fresh'], { mtimeHoursAgo: 23 });
	const fresh = await mi.runMemoryIntegrationScan(fakeDeps(), GATE3);
	assert.equal(fresh.action, 'skipped', `②：23h 前不该起，实际 ${JSON.stringify(fresh)}`);
});

/* ------------------------------ ③ 父卡忙 → 不起 ------------------------------ */

await ok('③ 父卡忙（有 occupiesSlot 的任务）→ 不起', async () => {
	resetAgents();
	makeParent('p-cardbusy', ['a', 'b', 'c'], { mtimeHoursAgo: 1 });
	const deps = fakeDeps({ busyAgents: new Set(['p-cardbusy']) });
	const result = await mi.runMemoryIntegrationScan(deps, GATE3);
	assert.equal(result.action, 'skipped', `③：卡忙不该起，实际 ${JSON.stringify(result)}`);
	assert.equal(deps.spawned.length, 0, '③：不该起会话');
	assert.ok(
		result.details.some((item) => item.agent === 'p-cardbusy' && /忙/.test(item.reason)),
		`③：details 里要说清是父卡忙：${JSON.stringify(result.details)}`,
	);
});

/* ------------------------------ ④ 全局并发 ≤1 ------------------------------ */

await ok('④ 全局并发：已有一个整合在跑 → 第二张卡不起', async () => {
	resetAgents();
	makeParent('p-running', ['a', 'b', 'c'], { mtimeHoursAgo: 1 });
	writeFileSync(markerPath('p-running'), JSON.stringify({ taskId: 't-running', at: NOW - HOUR }), 'utf8');
	makeParent('p-second', ['x', 'y', 'z'], { mtimeHoursAgo: 30 });
	const deps = fakeDeps({ states: { 't-running': 'alive' } });
	const result = await mi.runMemoryIntegrationScan(deps, GATE3);
	assert.equal(result.action, 'skipped', `④：已有整合在跑，第二张卡不该起，实际 ${JSON.stringify(result)}`);
	assert.equal(deps.spawned.length, 0, '④：不该起会话');
	assert.match(result.reason ?? '', /在跑|最多 1/, `④：理由要指向已有整合：${result.reason}`);
	assert.deepEqual(result.clearedInflight, [], '④：活着的标记不该被清');
	assert.ok(existsSync(markerPath('p-running')), '④：活着的标记必须还在');
	// p-second 的包是 30h 前的（单看它自己该过门槛）—— 挡住它的只能是全局并发这一条。
});

/* ------------------------------ ⑤ .inflight：活的跳过；死的清掉重排 ------------------------------ */

await ok('⑤ .inflight：活着的 taskId → 跳过；终态 / 不存在 → 清标记并重新排队', async () => {
	resetAgents();
	// 5a：这张卡自己的标记活着 → 跳过这张卡。
	makeParent('p-live', ['a', 'b', 'c'], { mtimeHoursAgo: 30 });
	writeFileSync(markerPath('p-live'), JSON.stringify({ taskId: 't-live', at: NOW - HOUR }), 'utf8');
	const liveDeps = fakeDeps({ states: { 't-live': 'alive' } });
	const live = await mi.runMemoryIntegrationScan(liveDeps, GATE3);
	assert.equal(live.action, 'skipped', `⑤a：标记活着不该起，实际 ${JSON.stringify(live)}`);
	assert.equal(liveDeps.spawned.length, 0, '⑤a：不该起会话');
	assert.ok(existsSync(markerPath('p-live')), '⑤a：活标记不该被清');

	// 5b：标记里的 taskId 已终态 → 清标记 + 重新排队（这一跳就能再起）。
	// 先把 5a 那张卡收走：它的标记若还活着，全局并发会把 p-dead 挡住（那是 ④ 的事）。
	rmSync(join(agentsDir, 'p-live'), { recursive: true, force: true });
	makeParent('p-dead', ['d', 'e', 'f'], { mtimeHoursAgo: 2 });
	writeFileSync(markerPath('p-dead'), JSON.stringify({ taskId: 't-dead-404', at: NOW - 2 * HOUR }), 'utf8');
	const deadDeps = fakeDeps({ states: { 't-dead-404': 'terminal' } });
	const dead = await mi.runMemoryIntegrationScan(deadDeps, GATE3);
	assert.deepEqual(dead.clearedInflight, ['p-dead'], `⑤b：该清掉 p-dead 的死标记，实际 ${JSON.stringify(dead.clearedInflight)}`);
	// 注意：清完标记后这一跳就把 p-dead 重新排上了 —— 标记会被**新 taskId** 重写，
	// 所以这里不能断言「文件不存在」，只能断言里面已经不是那个死的 taskId（下一行）。
	assert.equal(dead.action, 'spawned', `⑤b：清完标记该重新排队并起会话，实际 ${JSON.stringify(dead)}`);
	assert.equal(readMarker('p-dead')?.taskId, dead.taskId, '⑤b：新标记该记新 taskId');

	// 5c（返修必改 3，已按安全侧改反）：坏标记 ≠ 「没有认领」。四种形状（空文件 / 坏 JSON /
	// 缺 taskId / taskId 非字符串）→ 当作有认领：不清、不起、记 warn。旧版把它钉成「照起」是错的：
	// 模块自己写不出这些形状（tmp+rename），坏形状很可能对应一个活着的会话。
	const shapes = [
		['empty', ''],
		['badjson', '{坏掉的 JSON'],
		['notaskid', JSON.stringify({ at: NOW - HOUR })],
		['numid', JSON.stringify({ taskId: 123, at: NOW - HOUR })],
	];
	for (const [suffix, content] of shapes) {
		const id = `p-shape-${suffix}`;
		makeParent(id, ['g', 'h', 'i'], { mtimeHoursAgo: 2 });
		writeFileSync(markerPath(id), content, 'utf8');
		const { result, stderr } = await captureWarn(() => mi.runMemoryIntegrationScan(fakeDeps(), GATE3));
		assert.notEqual(result.action, 'spawned', `⑤c/${suffix}：坏标记不该照起，实际 ${JSON.stringify(result)}`);
		assert.equal(result.clearedInflight.includes(id), false, `⑤c/${suffix}：坏标记不该被清：${JSON.stringify(result.clearedInflight)}`);
		assert.ok(existsSync(markerPath(id)), `⑤c/${suffix}：坏标记必须原样留着（等人看，不许自愈式清掉）`);
		assert.match(stderr, /整合认领标记读不出来/, `⑤c/${suffix}：该记 warn：${stderr}`);
		rmSync(join(agentsDir, id), { recursive: true, force: true });
	}

	// 5d：死标记 + 这一跳**不会**重起的卡（只有 1 份新鲜的）→ 标记仍该被清。
	// 不清的后果：这张卡被一个死的 taskId 永久挡住，而且没有红灯。
	// 前面几条用例留下的卡先收走（它们的标记在这一份 deps 里也算死的，会干扰断言）。
	for (const gone of ['p-dead']) rmSync(join(agentsDir, gone), { recursive: true, force: true });
	makeParent('p-stale', ['only-one'], { mtimeHoursAgo: 1 });
	writeFileSync(markerPath('p-stale'), JSON.stringify({ taskId: 't-stale-gone', at: NOW - HOUR }), 'utf8');
	const stale = await mi.runMemoryIntegrationScan(fakeDeps(), GATE3);
	assert.equal(stale.action, 'skipped', `⑤d：1 份新鲜的不该起，实际 ${JSON.stringify(stale)}`);
	assert.ok(stale.clearedInflight.includes('p-stale'), `⑤d：起不起的卡也该清死标记：${JSON.stringify(stale.clearedInflight)}`);
	assert.equal(existsSync(markerPath('p-stale')), false, '⑤d：死标记必须被清掉（否则这张卡被永久挡住）');
});

/* ------------------------------ ⑥ 起会话抛错 → 不留半截状态 ------------------------------ */

await ok('⑥ 起会话抛错 → 无 .inflight、incoming/ 原样；下次能重跑', async () => {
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
	const first = await mi.runMemoryIntegrationScan(deps, GATE3);
	assert.equal(first.action, 'skipped', `⑥：spawn 抛错这跳不该报 spawned，实际 ${JSON.stringify(first)}`);
	assert.equal(existsSync(markerPath('p-crash')), false, '⑥：spawn 失败不许留下 .inflight（半截状态）');
	assert.deepEqual(topLevelPackages('p-crash').sort(), before, '⑥：spawn 失败不该动 incoming/');
	assert.ok(
		first.details.some((item) => /起会话失败/.test(item.reason)),
		`⑥：details 里要点名起会话失败：${JSON.stringify(first.details)}`,
	);

	// 下一跳（spawn 修好了）：原样重跑，能起。
	const second = await mi.runMemoryIntegrationScan(deps, GATE3);
	assert.equal(second.action, 'spawned', `⑥：下次该能重跑，实际 ${JSON.stringify(second)}`);
	assert.equal(second.taskId, 't-retry-ok', '⑥：重跑该用新 taskId');
	assert.equal(readMarker('p-crash')?.taskId, 't-retry-ok', '⑥：重跑成功后才写标记');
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
	assert.equal(readMarker('p-ok')?.taskId, 't-ok-1', '⑦：起完会话要立刻写认领标记');

	assert.deepEqual(donePackages('p-ok'), ['child-1', 'child-2', 'child-3'], `⑦：吸收完的子目录该进 done/：${JSON.stringify(donePackages('p-ok'))}`);
	assert.deepEqual(topLevelPackages('p-ok'), [], '⑦：done/ 之外不该再剩候选');
	assert.ok(existsSync(join(incomingOf('p-ok'), mi.INCOMING_DONE_DIR, 'child-1', 'MEMORY.md')), '⑦：搬进 done/ 的是整个目录（原文还在，能回捞）');

	const body = readFileSync(join(agentsDir, 'p-ok', 'memory', 'MEMORY.md'), 'utf8');
	assert.ok(body.length <= hubMemory.MEMORY_DOC_MAX, `⑦：MEMORY.md 超了 ${hubMemory.MEMORY_DOC_MAX}`);
	const versions = await hubMemory.readMemoryDocVersions('p-ok');
	const integration = versions.filter((version) => version.reason === 'integration');
	assert.equal(integration.length, 1, `⑦：版本树里该有一版 reason='integration'，实际 ${JSON.stringify(versions.map((v) => v.reason))}`);
	assert.match(integration[0].note ?? '', /吸收了 3 份/, `⑦：note 要记吸收来历，实际 ${integration[0].note}`);

	// 任务终态后下一跳：清标记；候选已空 → 不再起。
	const after = fakeDeps({ states: { 't-ok-1': 'terminal' } });
	const next = await mi.runMemoryIntegrationScan(after, GATE3);
	assert.ok(next.clearedInflight.includes('p-ok'), `⑦：终态后该清标记：${JSON.stringify(next)}`);
	assert.equal(existsSync(markerPath('p-ok')), false, '⑦：清完标记');
	assert.notEqual(next.action, 'spawned', `⑦：没有候选了不该再起：${JSON.stringify(next)}`);
});

/* ------------------------------ ⑧ 中断 → 原文仍在，重跑能完成 ------------------------------ */

await ok('⑧ 中断（不搬 done/）→ 原文仍在 incoming/（下次重跑接着干）', async () => {
	resetAgents();
	makeParent('p-interrupted', ['keep-1', 'keep-2', 'keep-3'], { mtimeHoursAgo: 1 });
	const docBefore = readFileSync(join(agentsDir, 'p-interrupted', 'incoming', 'keep-2', 'MEMORY.md'), 'utf8');
	// 第一次「会话」：写了半截记忆就崩了（没搬 done/）。
	const deps = fakeDeps({
		states: {},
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

	// 那个半截任务落成终态 → 下一跳清标记、重跑、这次搬完。
	deps.taskState = async (taskId) => (taskId === 't-half' ? 'terminal' : 'missing');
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

await ok('⑩ job 注册后默认 paused（defaultEnabled=false）；间隔 6h；门槛字段可调', async () => {
	resetAgents();
	const job = mi.createMemoryIntegrationJob(fakeDeps());
	assert.equal(job.defaultEnabled, false, '⑩：默认开着 = 静默烧钱的后台任务 —— defaultEnabled 必须是 false');
	assert.equal(job.id, 'memory-integration', `⑩：job id 该是 memory-integration，实际 ${job.id}`);
	assert.equal(job.defaultIntervalMs, 6 * 60 * 60_000, `⑩：间隔该是 6h，实际 ${job.defaultIntervalMs}`);
	const byKey = Object.fromEntries(job.fields.map((field) => [field.key, field]));
	assert.equal(byKey.minPackages?.default, 3, '⑩：攒批门槛默认 3');
	assert.equal(byKey.maxAgeHours?.default, 24, '⑩：年龄门槛默认 24h');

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

/* ------------------------------ ⑫ 认领写失败（返修必改 1） ------------------------------ */

await ok('⑫ 认领写失败（spawn 成功后 .inflight 被占成目录）→ 只起 1 个、带 taskId、文案不是「起会话失败」、写 runtime 兜底、下一跳不再起', async () => {
	resetAgents();
	makeParent('p-claimfail', ['a', 'b', 'c'], { mtimeHoursAgo: 1 });
	const deps = fakeDeps({
		states: { 't-claim-x': 'alive' },
		// 模拟审核实测 p1：spawn 成功的同一瞬间，外部把 .inflight 占成目录 →
		// writeInflight 的 rename 撞目录（EISDIR）—— 但会话已经起来了。
		spawnImpl: async () => {
			mkdirSync(markerPath('p-claimfail'), { recursive: true });
			return { taskId: 't-claim-x' };
		},
	});
	const { result: first, stderr: stderr1 } = await captureWarn(() => mi.runMemoryIntegrationScan(deps, GATE3));
	assert.equal(deps.spawned.length, 1, `⑫：这一跳只能起 1 个：${JSON.stringify(deps.spawned)}`);
	assert.equal(first.action, 'spawned', `⑫：会话已起就该报 spawned：${JSON.stringify(first)}`);
	assert.equal(first.taskId, 't-claim-x', `⑫：结果里要带已起的 taskId：${JSON.stringify(first)}`);
	assert.equal(first.claimWriteFailed, true, '⑫：该标 claimWriteFailed');
	assert.ok(
		first.details.some((item) => item.agent === 'p-claimfail' && item.reason.includes('t-claim-x') && !/起会话失败/.test(item.reason)),
		`⑫：details 要带 taskId 且不是「起会话失败」：${JSON.stringify(first.details)}`,
	);
	assert.match(stderr1, /已起 t-claim-x，但认领写失败/, `⑫：日志要写「已起…但认领写失败」：${stderr1}`);
	assert.doesNotMatch(stderr1, /起会话失败/, `⑫：日志不许再撒谎成「起会话失败」：${stderr1}`);
	// runtime 兜底标记：下一跳靠它知道「有整合在跑却没认领」。
	assert.ok(existsSync(mi.RUNTIME_CLAIM_FILE), '⑫：该写 runtime 兜底标记');
	const claim = JSON.parse(readFileSync(mi.RUNTIME_CLAIM_FILE, 'utf8'));
	assert.equal(claim.agent, 'p-claimfail', `⑫：兜底标记该带 agent：${JSON.stringify(claim)}`);
	assert.equal(claim.taskId, 't-claim-x', `⑫：兜底标记该带 taskId：${JSON.stringify(claim)}`);
	assert.equal(existsSync(mi.INTEGRATION_LOCK_FILE), false, '⑫：无论成败，并发锁都要释放');

	// 下一跳：不再给同一张卡起（双保险：.inflight 读不出来 → 跳；runtime 兜底活着 → 跳）。
	const secondDeps = fakeDeps({ states: { 't-claim-x': 'alive' } });
	const second = await mi.runMemoryIntegrationScan(secondDeps, GATE3);
	assert.notEqual(second.action, 'spawned', `⑫：下一跳不该再起：${JSON.stringify(second)}`);
	assert.equal(secondDeps.spawned.length, 0, '⑫：下一跳不该起会话');

	// 任务终态后：runtime 兜底标记被清（重新获得排队资格）。
	const third = await mi.runMemoryIntegrationScan(fakeDeps({ states: { 't-claim-x': 'terminal' } }), GATE3);
	assert.equal(existsSync(mi.RUNTIME_CLAIM_FILE), false, `⑫：终态后该清 runtime 兜底标记：${JSON.stringify(third)}`);
});

/* ------------------------------ ⑬ 模块内并发（返修必改 2） ------------------------------ */

await ok('⑬ 并发两跳（慢 spawn 50ms + Promise.all）→ 只起 1 个（O_EXCL 并发锁）', async () => {
	resetAgents();
	makeParent('p-race', ['a', 'b', 'c'], { mtimeHoursAgo: 1 });
	const deps = fakeDeps({
		states: { 't-race': 'alive' },
		spawnImpl: async () => {
			await new Promise((resolve) => setTimeout(resolve, 50));
			return { taskId: 't-race' };
		},
	});
	const [first, second] = await Promise.all([
		mi.runMemoryIntegrationScan(deps, GATE3),
		mi.runMemoryIntegrationScan(deps, GATE3),
	]);
	assert.equal(deps.spawned.length, 1, `⑬：并发两跳只能起 1 个，实际 ${deps.spawned.length}（${JSON.stringify([first.action, second.action])}）`);
	assert.deepEqual(
		[first.action, second.action].sort(),
		['skipped', 'spawned'],
		`⑬：该是一跳起、一跳被并发锁挡：${JSON.stringify([first, second])}`,
	);
	assert.equal(readMarker('p-race')?.taskId, 't-race', '⑬：赢的那跳要写下认领标记');
});

await ok('⑬b 不对称延迟（A 的 spawn 慢 300ms、B 的 cardBusy 慢 600ms → B 在 A 放锁后才抢锁）→ 只起 1 个（锁内重判）', async () => {
	resetAgents();
	makeParent('p-async', ['a', 'b', 'c'], { mtimeHoursAgo: 1 });
	// 审核复现 p1 同卡 2 个的时序：.inflight 在锁外判过一次，锁里只判「有没有人在起」——
	// A 抢锁正在 spawn（慢）→ B 在 A 写标记之前完成锁外对账 → A 放锁 → B 抢到锁 → 同卡 2 个。
	// 修法：抢到锁之后再判一次（findIntegrationBusy），锁外结论会过期。
	const shared = { spawned: [], states: {} };
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const depsA = {
		now: () => NOW,
		cardBusy: async () => false,
		taskState: async (taskId) => shared.states[taskId] ?? 'missing',
		spawnIntegration: async () => {
			await sleep(300); // A 的 spawn 慢：锁被占 300ms
			shared.states['t-slow'] = 'alive'; // A 起完：任务活了
			shared.spawned.push('A');
			return { taskId: 't-slow' };
		},
	};
	const depsB = {
		now: () => NOW,
		cardBusy: async () => {
			await sleep(600); // B 的 cardBusy 更慢：B 到抢锁时 A 已放锁、已写 .inflight
			return false;
		},
		taskState: async (taskId) => shared.states[taskId] ?? 'missing',
		spawnIntegration: async () => {
			shared.spawned.push('B');
			return { taskId: 't-late' };
		},
	};
	const [first, second] = await Promise.all([
		mi.runMemoryIntegrationScan(depsA, GATE3),
		mi.runMemoryIntegrationScan(depsB, GATE3),
	]);
	assert.equal(shared.spawned.length, 1, `⑬b：不对称延迟下也只能起 1 个，实际 ${JSON.stringify(shared.spawned)}（${JSON.stringify([first.action, second.action])}）`);
	assert.deepEqual(shared.spawned, ['A'], '⑬b：该是 spawn 慢的 A 赢（它先抢到锁）');
	assert.equal(second.action, 'skipped', `⑬b：B 该被锁内重判挡住：${JSON.stringify(second)}`);
	assert.match(second.reason ?? '', /在跑|读不出来/, `⑬b：B 的理由要指向已有整合/标记：${second.reason}`);
	assert.equal(readMarker('p-async')?.taskId, 't-slow', '⑬b：赢的 A 写下认领标记');
});

await ok('⑬c 残锁（超锁 TTL）被偷走并起跳（必打 warn）；锁 TTL 内的新锁挡住这一跳', async () => {
	// 崩溃自愈的唯一路径就是偷残锁：没它，崩一次静默停摆一个锁 TTL。
	resetAgents();
	makeParent('p-lockstale', ['a', 'b', 'c'], { mtimeHoursAgo: 1 });
	mkdirSync(join(sandbox, 'jobs'), { recursive: true });
	// 残锁：写入方自称 1 小时前抢的（at 与扫描时钟同域），远超锁 TTL（10 分钟）。
	writeFileSync(mi.INTEGRATION_LOCK_FILE, `${JSON.stringify({ agent: 'p-gone', at: NOW - 60 * 60_000 })}\n`, 'utf8');
	const { result, stderr } = await captureWarn(() => mi.runMemoryIntegrationScan(fakeDeps(), GATE3));
	assert.equal(result.action, 'spawned', `⑬c：超 TTL 的残锁该被偷走并起跳：${JSON.stringify(result)}`);
	assert.match(stderr, /偷走残并发锁/, `⑬c：偷锁必打 warn（不静默）：${stderr}`);
	assert.equal(existsSync(mi.INTEGRATION_LOCK_FILE), false, '⑬c：起完锁该被放掉');
	// 反证：锁 TTL 内的新锁（写入方自称刚抢的）→ 这一跳不起，也不许偷。
	resetAgents();
	makeParent('p-lockfresh', ['a', 'b', 'c'], { mtimeHoursAgo: 1 });
	writeFileSync(mi.INTEGRATION_LOCK_FILE, `${JSON.stringify({ agent: 'p-live', at: NOW })}\n`, 'utf8');
	const heldDeps = fakeDeps();
	const held = await mi.runMemoryIntegrationScan(heldDeps, GATE3);
	assert.equal(held.action, 'skipped', `⑬c：锁 TTL 内的新锁该挡住：${JSON.stringify(held)}`);
	assert.equal(heldDeps.spawned.length, 0, '⑬c：不该起会话');
	assert.match(held.reason ?? '', /并发锁被占/, `⑬c：理由要指向并发锁：${held.reason}`);
	assert.equal(readFileSync(mi.INTEGRATION_LOCK_FILE, 'utf8').includes('p-live'), true, '⑬c：别人的锁不许被偷走/篡改');
});

/* ------------------------------ ⑭ 认领标记 TTL（返修附带） ------------------------------ */

await ok('⑭ 认领标记 TTL：超 interval×2（默认 12h）且非终态 → warn 按死；TTL 内活着 → 跳；TTL 可配置', async () => {
	// a：13h 前的标记 + taskId 还活着（超默认 TTL 12h = 间隔 6h × 2）→ warn + 按死处理，这一跳重新排上。
	resetAgents();
	makeParent('p-ttl', ['a', 'b', 'c'], { mtimeHoursAgo: 1 });
	writeFileSync(markerPath('p-ttl'), JSON.stringify({ taskId: 't-zombie', at: NOW - 13 * HOUR }), 'utf8');
	const { result, stderr } = await captureWarn(() => mi.runMemoryIntegrationScan(fakeDeps({ states: { 't-zombie': 'alive' } }), GATE3));
	assert.ok(result.clearedInflight.includes('p-ttl'), `⑭a：超 TTL 的非终态标记该按死清掉：${JSON.stringify(result.clearedInflight)}`);
	assert.match(stderr, /t-zombie/, `⑭a：warn 里要点名 taskId：${stderr}`);
	assert.match(stderr, /认领 TTL/, `⑭a：warn 要说清是 TTL：${stderr}`);
	assert.equal(result.action, 'spawned', `⑭a：按死后该重新排上：${JSON.stringify(result)}`);

	// b：11h 前的标记 + 活着（TTL 内）→ 跳过、不清（没 TTL 就是永久停摆，有 TTL 才有出口）。
	resetAgents();
	makeParent('p-ttl2', ['a', 'b', 'c'], { mtimeHoursAgo: 1 });
	writeFileSync(markerPath('p-ttl2'), JSON.stringify({ taskId: 't-fresh-zombie', at: NOW - 11 * HOUR }), 'utf8');
	const within = await mi.runMemoryIntegrationScan(fakeDeps({ states: { 't-fresh-zombie': 'alive' } }), GATE3);
	assert.equal(within.action, 'skipped', `⑭b：TTL 内活着该跳过：${JSON.stringify(within)}`);
	assert.equal(within.clearedInflight.length, 0, `⑭b：TTL 内不许清：${JSON.stringify(within.clearedInflight)}`);

	// c：TTL 可配置 —— claimTtlHours=10 时，同一个 11h 标记按死。
	const configurable = await mi.runMemoryIntegrationScan(fakeDeps({ states: { 't-fresh-zombie': 'alive' } }), { ...GATE3, claimTtlHours: 10 });
	assert.ok(configurable.clearedInflight.includes('p-ttl2'), `⑭c：claimTtlHours=10 时 11h 标记该按死：${JSON.stringify(configurable)}`);
	assert.equal(configurable.action, 'spawned', `⑭c：按死后该重新排上：${JSON.stringify(configurable)}`);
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
		: `${passed} 项通过（S3c 返修：原子认领 + O_EXCL 并发锁 + 坏标记安全侧 + TTL + 徽章守卫认派活会话）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});