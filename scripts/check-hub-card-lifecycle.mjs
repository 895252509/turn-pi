#!/usr/bin/env node
/**
 * 回归检查：临时卡**收尾之后去哪**（`finalizeForkCard` / 回收站 / 孤儿目录 / 启动对账）。
 *
 *   node scripts/check-hub-card-lifecycle.mjs
 *
 * 编号取自 `docs/superpowers/specs/2026-12-09-fork-merge-teardown-design.md` §5
 * （⑬⑭⑱ 在 `check-hub-fork-merge.mjs` 里，那边管「搬记忆」；这里管「删不删、删完之后」）：
 *  ⑮ finalize 的两道闸 + 崩溃恢复：还有非终态任务 → `{reason:'siblings'}` 不删；
 *     `trashCard` 抛错 → 卡不丢，**下次对账补上**（D12 / D13）；
 *  ⑯ 确证零差异 → 进回收站；`listAgents` 不再含它；父卡 `CARD.md` md5 不变；
 *     回收站里超过保留期的才真删（`drainTrash`）；
 *  ⑰ 有配置差异 → 保留 + `pendingConfigMerge`；②（`mergeApply`）仍能合；**合完后下次对账会 finalize**；
 *  ⑲ 孤儿目录（有东西没 `CARD.md`）启动被报告、**不被删**（D8）；
 *  ⑳ 多任务临时卡（T1 blocked 有 result、T3 done）→ 搬完后父卡 journal 含 T1 那条（D9）；
 *  ㉑ 结构断言：CARD frontmatter 字段 ⊆ `mergeDiff` 字段集 ∪ 生命周期字段（4.10）；
 *  ㉒ 子卡有 `MEMORY.md` 时：卡照删，但父卡 `incoming/<子卡>/` 里有它的副本 + `meta.json`（D15）；
 *     送不到就不删（D6）。
 *
 * 用**真的** `agent/cards.ts`（回收站 / 孤儿扫描 / 差异计算都真落盘）+ 真的 `hub/fork-merge.ts`；
 * 只有会话注册表与工作区是假的。`trashCard` / `configChanges` / `deliverIncomingMemory` 三个 dep
 * 用可控壳包一层：既能注入真实现，也能按用例制造「抛错 / 拒绝 / 算不出差异」。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-lifecycle-'));
const hubDir = join(sandbox, 'hub');
mkdirSync(join(hubDir, 'tasks'), { recursive: true });
mkdirSync(join(hubDir, 'plans'), { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;

const paths = await import(join(root, 'server/paths.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const hubClosing = await import(join(root, 'server/hub/closing.ts'));
const hubForkMerge = await import(join(root, 'server/hub/fork-merge.ts'));
const hubMemory = await import(join(root, 'server/hub/memory.ts'));
const agentCards = await import(join(root, 'server/agent/cards.ts'));

/* ------------------------------ 红线自证 ------------------------------ */

assert.equal(typeof agentCards.trashCard, 'function', '缺少回收站入口 agent/cards.trashCard');
assert.equal(typeof agentCards.scanOrphanCardDirs, 'function', '缺少孤儿扫描 agent/cards.scanOrphanCardDirs');
assert.equal(typeof agentCards.drainTrash, 'function', '缺少回收站清理 agent/cards.drainTrash');
assert.equal(typeof agentCards.deliverIncomingMemory, 'function', '缺少 incoming/ 投递 agent/cards.deliverIncomingMemory');
assert.equal(typeof hubForkMerge.finalizeForkCard, 'function', '缺少 finalizeForkCard');
assert.equal(typeof hubForkMerge.reconcileForkCards, 'function', '缺少 reconcileForkCards');
assert.equal(typeof hubForkMerge.startupCardReconcile, 'function', '缺少启动对账 startupCardReconcile');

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

/** 写一张真 CARD.md（frontmatter 用 `serializeCard` 的同一种写法）。 */
function writeCard(id, { kind = 'domain', domain = 'docs', tools = ['read', 'bash'], body = '夹具卡正文。' } = {}) {
	const dir = join(paths.AGENTS_DIR, id);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, 'CARD.md'),
		[
			'---',
			`id: ${id}`,
			`kind: ${kind}`,
			`domain: ${domain}`,
			'appliesTo: []',
			`tools: [${tools.join(', ')}]`,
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
			'status: active',
			'---',
			'',
			body,
			'',
		].join('\n'),
		'utf8',
	);
}

writeCard('base', { kind: 'base', domain: 'general', tools: ['read'] });
writeCard('agent-parent');

// `saveAgent` 会补默认 model / thinking：先让父卡走一遍，子卡对齐时才不会凭空差出一个 `model`。
await agentCards.saveAgent(await agentCards.cardById('agent-parent'));

const cardDir = (id) => join(paths.AGENTS_DIR, id);
const cardMd = (id) => join(cardDir(id), 'CARD.md');
const md5 = (id) => createHash('md5').update(readFileSync(cardMd(id))).digest('hex');
const parentCardMd5 = md5('agent-parent');
const journalOf = (agentId) => (async () => {
	try {
		const raw = readFileSync(join(paths.AGENTS_DIR, agentId, 'memory', 'journal.jsonl'), 'utf8');
		return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
	} catch {
		return [];
	}
})();

/** 三个新 dep 的可控壳：按用例切换「真实现 / 抛错 / 拒绝 / 算不出差异」。 */
const stubs = { trash: 'real', deliver: 'real', changes: 'real' };
const registry = {
	async start() {
		return { id: 'hub:x', sessionId: 's-x', busy: false, async prompt() {}, async abort() {}, setHubLocked() {}, on: () => () => {} };
	},
	async open() {
		return undefined;
	},
	find() {
		return undefined;
	},
};
hubContracts.initHub({
	registry,
	wire() {},
	readCard: (id) => agentCards.cardById(id),
	listCards: () => agentCards.listAgents(),
	forkCard: (input) => agentCards.forkAgent(input.from, { name: input.name, description: input.description }),
	patchCardMeta: (id, patch) => agentCards.patchCardMeta(id, patch),
	configChanges: async (id) => {
		if (stubs.changes === 'throw') throw new Error('算不出差异');
		if (stubs.changes === 'unknown') return [];
		return (await agentCards.mergeDiff(id)).changes.map((change) => change.field);
	},
	trashCard: async (id) => {
		if (stubs.trash === 'throw') throw new Error('回收站炸了');
		if (stubs.trash === 'refuse') return { ok: false, reason: 'failed' };
		return agentCards.trashCard(id);
	},
	deliverIncomingMemory: async (id) => {
		if (stubs.deliver === 'fail') return { delivered: false, reason: 'failed' };
		return agentCards.deliverIncomingMemory(id);
	},
	countAgents: async () => (await agentCards.listAgents()).filter((card) => card.kind !== 'environment').length,
	workspaceInfo: (id) => ({ id: id ?? 'ws', kind: 'dir', readonly: false, root: `/tmp/${id ?? 'ws'}` }),
	isGitWorkspace: async () => false,
	isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
	isApprovalPending: () => false,
	emit() {},
});

const caller = { sessionId: 'web-main' };
/** 建一张临时卡 + 一个任务，返回 { card, task }。 */
async function forkWithTask(name, options = {}) {
	const card = await agentCards.forkAgent('agent-parent', { name, description: options.description ?? `临时卡 ${name}` });
	const task = await taskStore.createTask({
		goal: options.goal ?? `${name} 的活`,
		agent: card.id,
		parent: { sessionId: caller.sessionId },
		workspaceId: `ws-${name}`,
	});
	await taskStore.transition(task.id, 'running', { sessionId: `s-${name}` });
	return { card, task };
}

/** 把任务推到 done 并跑真收尾流水线（memoryStep → transition done → 对账）。 */
async function closeDone(task, did = '干完了') {
	await taskStore.transition(task.id, 'reported', {
		result: { outcome: 'done', did, how: '', pitfalls: [], tools: [], evidence: [] },
	});
	return hubClosing.runClosing(task.id, { steps: [hubClosing.memoryStep] });
}

const trashEntries = () => (existsSync(agentCards.TRASH_DIR) ? readdirSync(agentCards.TRASH_DIR) : []);
/** 这张卡有没有进回收站（跨用例的回收站里会有别人的卡，所以按 id 前缀找）。 */
const trashedCards = (id) => trashEntries().filter((name) => name.startsWith(`${id}-`));

/** 每条用例开头把三个壳复位：上一条故意制造的「抛错 / 送不到」不许漏到下一条。 */
const resetStubs = () => Object.assign(stubs, { trash: 'real', deliver: 'real', changes: 'real' });

/** 把子卡的配置改成与父卡逐项一致（`id` 不在 `mergeDiff` 的比较范围里）→ 得到「确证零差异」。 */
async function alignWithParent(id) {
	const parent = await agentCards.cardById('agent-parent');
	await agentCards.saveAgent({
		...(await agentCards.cardById(id)),
		domain: parent.domain,
		description: parent.description,
		tools: [...parent.tools],
		mcp: [...parent.mcp],
		skills: [...parent.skills],
		sections: parent.sections ? [...parent.sections] : [],
		sectionTexts: { ...(parent.sectionTexts ?? {}) },
		model: parent.model,
		thinking: parent.thinking,
		prompt: parent.prompt,
	});
}

/** 给一张卡手写 journal 条目（`spawn.ts` 的结算就是在提交状态**之前**写它）。 */
async function seedEntry(agentId, taskId, outcome, did) {
	await hubMemory.appendMemoryEntry({
		v: 1,
		ts: Date.now(),
		taskId,
		agent: agentId,
		workspaceId: null,
		outcome,
		did,
		how: '',
		pitfalls: [],
		tools: [],
		evidence: [],
	});
}

/** 写一张卡的 `memory/MEMORY.md`（模型手写的那份）。 */
function writeMemoryDoc(id, text) {
	mkdirSync(join(cardDir(id), 'memory'), { recursive: true });
	writeFileSync(join(cardDir(id), 'memory', 'MEMORY.md'), text, 'utf8');
}

/* ------------------------------ ⑮ finalize 的闸 + 崩溃恢复 ------------------------------ */

await ok('⑮ finalize 两道闸：还有非终态任务不删；trashCard 抛错时卡不丢、下次对账补上', async () => {
	resetStubs();
	// 闸 1：卡上还有一个 running 的任务 → 不 finalize（那段记忆还在写）。
	const { card, task } = await forkWithTask('lifecycle-siblings');
	await alignWithParent(card.id);
	const sibling = await taskStore.createTask({
		goal: '同卡的另一单',
		agent: card.id,
		parent: { sessionId: caller.sessionId },
		workspaceId: 'ws-sib-2',
	});
	await closeDone(task);
	const first = await hubForkMerge.finalizeForkCard(card.id);
	assert.equal(first.reason, 'siblings', `还有活任务就不该 finalize，实际 ${JSON.stringify(first)}`);
	assert.equal(first.finalized, false);
	assert.ok(existsSync(cardMd(card.id)), '卡还在');
	assert.deepEqual(trashedCards(card.id), [], '回收站里不该有这张卡');

	// 闸 2：活任务收掉了，但 trashCard 抛错 → 卡不丢，且**不标 retired**（崩溃窗口靠重放补）。
	await taskStore.transition(sibling.id, 'cancelled', { error: null });
	const rest = await taskStore.listTasks({ limit: 100 });
	assert.ok(
		!rest.some((item) => item.agent === card.id && !taskStore.isTerminal(item)),
		'夹具：这张卡上不该还有非终态任务',
	);
	stubs.trash = 'throw';
	const crashed = await hubForkMerge.finalizeForkCard(card.id);
	assert.equal(crashed.finalized, false, '回收站炸了就不算 finalize 成功');
	assert.ok(existsSync(cardMd(card.id)), '卡不能丢');
	assert.deepEqual(trashedCards(card.id), [], '没进回收站');

	// 下次对账补上：壳恢复正常，同一张卡再对一次账就该进回收站。
	stubs.trash = 'real';
	const again = await hubForkMerge.reconcileForkCards(card.id);
	assert.equal(again.finalize?.reason, 'trashed', `下次对账要补上，实际 ${JSON.stringify(again.finalize)}`);
	assert.ok(!existsSync(cardMd(card.id)), '补上之后卡目录进回收站');
	assert.equal(trashedCards(card.id).length, 1, `回收站里该有这张卡，实际 ${trashedCards(card.id).join(',')}`);
	console.log(`     崩溃窗口：卡不丢 → 下次对账补上（${trashedCards(card.id)[0]}）`);
});

/* ------------------------------ ⑯ 零差异 → 回收站 ------------------------------ */

await ok('⑯ 确证零差异 → 进回收站、listAgents 不再含它、父卡正文不变；超期的才真删', async () => {
	resetStubs();
	const { card, task } = await forkWithTask('lifecycle-clean');
	await alignWithParent(card.id);
	// 夹具自证：这张卡相对父卡确实是零差异（否则测的就不是删除分支）。
	assert.deepEqual((await agentCards.mergeDiff(card.id)).changes, [], '夹具：零差异');
	await closeDone(task);
	assert.ok(!existsSync(cardMd(card.id)), '零差异的临时卡该进回收站');
	const listed = await agentCards.listAgents();
	assert.ok(!listed.some((item) => item.id === card.id), 'listAgents 不再含它');
	assert.equal(trashedCards(card.id).length, 1, `回收站里该有这张卡，实际 ${trashEntries().join(',')}`);
	assert.equal(md5('agent-parent'), parentCardMd5, '父卡 CARD.md 不许变（删除只删子卡目录）');

	// 回收站不是垃圾桶：没超期的留着，超期的才真删。
	const kept = join(agentCards.TRASH_DIR, 'fresh-1');
	mkdirSync(kept, { recursive: true });
	const old = join(agentCards.TRASH_DIR, 'ancient-1');
	mkdirSync(old, { recursive: true });
	const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
	utimesSync(old, longAgo, longAgo);
	const drained = await agentCards.drainTrash();
	assert.deepEqual(drained, ['ancient-1'], `只该真删超期的，实际 ${drained.join(',')}`);
	assert.ok(!existsSync(old), '超期的目录真删了');
	assert.ok(existsSync(kept), '没超期的留着（回收站是缓冲，不是垃圾桶）');
	console.log(`     回收站：真删 ${drained.join(',') || '(无)'}；这张卡在 ${trashedCards(card.id)[0]}`);
});

/* ------------------------------ ⑰ 有差异 → 保留 + pendingConfigMerge ------------------------------ */

await ok('⑰ 有配置差异 → 保留 + pendingConfigMerge；② 仍能合；合完后下次对账 finalize', async () => {
	resetStubs();
	const { card, task } = await forkWithTask('lifecycle-diff');
	await alignWithParent(card.id);
	// 让子卡多一个工具：这就是「临时工改好了配置，想合回父模板」。
	// 用 `saveAgent` 而不是整份覆写 CARD.md：后者会把 `ephemeral` / `forkOf` 一起冲掉。
	await agentCards.saveAgent({ ...(await agentCards.cardById(card.id)), tools: ['read', 'bash', 'edit'] });
	const diff = (await agentCards.mergeDiff(card.id)).changes.map((change) => change.field);
	assert.deepEqual(diff, ['tools'], '夹具：只该差一个 tools');

	await closeDone(task);
	const kept = await agentCards.cardById(card.id);
	assert.ok(kept, '有差异的卡必须保留');
	assert.equal(kept.retired, true, '保留 + 标 retired（不再派活）');
	assert.deepEqual(kept.pendingConfigMerge, ['tools'], '待合字段要落卡，② 才知道合什么');
	assert.ok(existsSync(cardMd(card.id)), '卡目录还在');

	// ② 仍然能用：把子卡的工具合回父模板。
	await agentCards.mergeApply(card.id);
	assert.ok((await agentCards.cardById('agent-parent')).tools.includes('edit'), '② 合完父卡要有新工具');
	// 合完之后差异归零 → 下次对账 finalize（设计稿 ⑰ 的后半句）。
	const after = await hubForkMerge.reconcileForkCards(card.id);
	assert.equal(after.finalize?.reason, 'trashed', `合完后下次对账该 finalize，实际 ${JSON.stringify(after.finalize)}`);
	assert.ok(!existsSync(cardMd(card.id)), 'finalize 之后卡进回收站');
	console.log(`     有差异：retired + pendingConfigMerge=${JSON.stringify(kept.pendingConfigMerge)} → ② 合完 → 下次对账删`);
});

/* ------------------------------ ⑲ 孤儿目录只报告不删 ------------------------------ */

await ok('⑲ 孤儿卡目录（有东西没 CARD.md）被报告、不被删', async () => {
	resetStubs();
	const orphan = 'web-orphan-fixture';
	mkdirSync(join(cardDir(orphan), 'memory'), { recursive: true });
	writeFileSync(join(cardDir(orphan), 'memory', 'MEMORY.md'), '旧机制留下的孤儿。\n', 'utf8');

	const found = await agentCards.scanOrphanCardDirs();
	assert.ok(found.includes(orphan), `孤儿要被报出来，实际 ${found.join(',')}`);
	const listed = (await agentCards.listAgents()).map((card) => card.id);
	assert.ok(!listed.includes(orphan), '孤儿本来就不在 roster 里（`readCards` 扫不到）');

	// 启动对账里跑一遍：报告，但**不删**（D8：误删的代价高于收益）。
	const startup = await hubForkMerge.startupCardReconcile({ limit: 5 });
	assert.ok(startup.orphans.includes(orphan), '启动对账要报告孤儿');
	assert.ok(existsSync(join(cardDir(orphan), 'memory', 'MEMORY.md')), '孤儿不许被自动删');
	// 生产走的是**默认注入**（`index.ts` 不传参）：`limit: 0` 让这一条只验默认的孤儿扫描真的接上了
	// （否则「动态 import 的路径写错」这种错只能靠上线才发现）。
	const defaults = await hubForkMerge.startupCardReconcile({ limit: 0 });
	assert.ok(defaults.orphans.includes(orphan), '默认注入也要报出孤儿（`index.ts` 那条路）');
	assert.deepEqual(defaults.reconciled, [], 'limit 0 = 一张都不对账');
	console.log(`     孤儿 ${startup.orphans.length} 个（不自动删）：${startup.orphans.join('、')}`);
});

/* ------------------------------ ⑳ 多任务临时卡（blocked 那条也搬） ------------------------------ */

await ok('⑳ 多任务临时卡：T1 blocked（有 result）+ T3 done → 父卡 journal 含 T1 那条', async () => {
	resetStubs();
	const { card, task: first } = await forkWithTask('lifecycle-multi');
	const third = await taskStore.createTask({
		goal: '第三单',
		agent: card.id,
		parent: { sessionId: caller.sessionId },
		workspaceId: 'ws-multi-3',
	});
	await taskStore.transition(third.id, 'running', { sessionId: 's-multi-3' });
	// T1 被阻塞：`spawn.ts` 的结算是在提交状态**之前**写 journal 条目，这里照那个顺序来。
	await seedEntry(card.id, first.id, 'blocked', '卡在需要人决定的地方');
	await taskStore.transition(first.id, 'blocked', { waitingOn: { kind: 'user', owner: 'user', since: Date.now() } });
	// 搬家由「谁收尾谁搬」驱动：T3 走 done，它那一轮的对账要顺带把 T1 的条目也搬走。
	const done = await closeDone(third, '第三单干完了');
	assert.equal(done.status, 'done');

	const parent = await journalOf('agent-parent');
	assert.equal(parent.filter((entry) => entry.taskId === first.id).length, 1, 'T1（blocked）那条也要到父卡');
	assert.equal(parent.filter((entry) => entry.taskId === third.id).length, 1, 'T3（done）那条到父卡');
	// 卡上还有非终态任务（T1 blocked）→ 不 finalize：这正是 D9「搬家不 gate、删除才 gate」。
	assert.ok(existsSync(cardMd(card.id)), '还有非终态任务：卡不能删');
	console.log(`     父卡 journal 共 ${parent.length} 条，含 blocked 的那条：${parent.map((e) => e.taskId).join('、')}`);
});

/* ------------------------------ ㉑ 结构断言（4.10） ------------------------------ */

await ok('㉑ CARD frontmatter 字段 ⊆ mergeDiff 字段集 ∪ 生命周期字段（两个方向都不许漂）', async () => {
	resetStubs();
	const source = readFileSync(join(root, 'server/agent/cards.ts'), 'utf8');
	const start = source.indexOf('function serializeCard');
	assert.ok(start > 0, '找不到 serializeCard');
	const end = source.indexOf('function parseCard', start);
	const body = source.slice(start, end);
	// frontmatter 的键：`key: ${...}` 与条件展开里的 [`key: ${...}`]。
	const frontmatter = new Set([...body.matchAll(/`?\b([A-Za-z][A-Za-z0-9]*): \$\{/g)].map((match) => match[1]));
	assert.ok(frontmatter.size >= 20, `夹具：应该解析出二十几个键，实际 ${frontmatter.size}`);

	const mergeBlock = source.slice(source.indexOf('export interface MergeChange'));
	const fieldUnion = /field:\s*((?:'[a-zA-Z]+'\s*\|?\s*)+)/.exec(mergeBlock.slice(0, 600));
	assert.ok(fieldUnion, '找不到 MergeChange 的 field 联合类型');
	const mergeFields = new Set([...fieldUnion[1].matchAll(/'([a-zA-Z]+)'/g)].map((match) => match[1]));
	assert.equal(mergeFields.size, 10, `mergeDiff 应该比 10 个字段，实际 ${mergeFields.size}`);

	// 生命周期字段：手写一份（它是「不该被 mergeDiff 比」的那批）。漂移由两个方向一起挡：
	//  ① frontmatter 里出现两边都没有的键 → 红（新字段没登记）；
	//  ② 这里写了 frontmatter 里没有的键 → 红（清单过期）。
	const lifecycle = new Set([
		'id',
		'kind',
		'appliesTo',
		'parent',
		'forkedAt',
		'forkOffset',
		'expiresAt',
		'external',
		'maxActive',
		'status',
		'ephemeral',
		'forkOf',
		'forkTaskId',
		'mergedInto',
		'mergedAt',
		'mergedFrom',
		'mergedPartial',
		'retired',
		'pendingConfigMerge',
	]);
	const unknown = [...frontmatter].filter((key) => !mergeFields.has(key) && !lifecycle.has(key));
	assert.deepEqual(unknown, [], `frontmatter 里这些字段既不在 mergeDiff 也不在生命周期清单里：${unknown.join(',')}`);
	const stale = [...lifecycle].filter((key) => !frontmatter.has(key));
	assert.deepEqual(stale, [], `生命周期清单里这些字段 CARD 已经不写了：${stale.join(',')}`);
	console.log(`     frontmatter ${frontmatter.size} 个键 = mergeDiff ${mergeFields.size} 个 ∪ 生命周期 ${lifecycle.size} 个`);
});

/* ------------------------------ ㉒ MEMORY.md 进 incoming/ ------------------------------ */

await ok('㉒ MEMORY.md 先送父卡 incoming/（整包 + meta.json）再删；送不到就不删', async () => {
	resetStubs();
	// 送不到就不删（D6）：先造一张带 MEMORY.md 的零差异卡，把投递打失败。
	const blocked = await forkWithTask('lifecycle-incoming-blocked');
	writeMemoryDoc(blocked.card.id, '临时工自己整理的方法论。\n');
	stubs.deliver = 'fail';
	await closeDone(blocked.task);
	assert.ok(existsSync(cardMd(blocked.card.id)), 'MEMORY.md 送不到就不许删卡');
	stubs.deliver = 'real';

	const { card, task } = await forkWithTask('lifecycle-incoming');
	await alignWithParent(card.id);
	writeMemoryDoc(card.id, '临时工自己整理的方法论。\n');
	await closeDone(task);

	const box = join(paths.AGENTS_DIR, 'agent-parent', 'incoming', card.id);
	assert.ok(existsSync(join(box, 'MEMORY.md')), '父卡 incoming/ 里要有 MEMORY.md 副本');
	assert.equal(readFileSync(join(box, 'MEMORY.md'), 'utf8'), '临时工自己整理的方法论。\n', '副本要逐字节一致');
	assert.ok(existsSync(join(box, 'journal.jsonl')), '还要有 journal 副本（整合会话的判断依据）');
	const meta = JSON.parse(readFileSync(join(box, 'meta.json'), 'utf8'));
	assert.equal(meta.cardId, card.id);
	assert.equal(meta.parentId, 'agent-parent');
	assert.ok(meta.tasks.length >= 1, 'meta.json 要能回查这张卡干过哪几单');
	assert.ok(!existsSync(cardMd(card.id)), '送完之后卡照删（D11 修订）');
	assert.ok(existsSync(join(box, 'MEMORY.md')), '卡删了证据包还在');
	console.log(`     incoming/${card.id}/：${readdirSync(box).join('、')}`);
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-card-lifecycle',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败：${failures.join('；')}` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});