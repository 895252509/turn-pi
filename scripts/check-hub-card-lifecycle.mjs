#!/usr/bin/env node
/**
 * 回归检查：临时卡**收尾之后去哪**（`finalizeForkCard` / 回收站 / 孤儿目录 / 启动对账）。
 *
 *   node scripts/check-hub-card-lifecycle.mjs
 *
 * 编号取自 `docs/plan_hub-card-teardown.md` §5
 * （⑬⑭⑱ 在 `check-hub-fork-merge.mjs` 里，那边管「搬记忆」；这里管「删不删、删完之后」）：
 *  ⑮ finalize 的两道闸 + 崩溃恢复：还有非终态任务 → `{reason:'siblings'}` 不删；
 *     `trashCard` 抛错 → 卡不丢、**不标 retired**，下次对账补上（D12 / D13）；
 *  ⑯ 确证零差异 → 进回收站；`listAgents` 不再含它；父卡 `CARD.md` md5 不变；
 *     回收站里超过保留期的才真删（`drainTrash`，年龄按目录名的 `<ts>` 算，不看 mtime）；
 *     **⑯-1…⑯-4：`trashCard` 四条守卫逐条反例**（脱开 finalize 直接调）——
 *     没有这四条，「把守卫整条删掉」两个脚本都还是全绿（守卫存在 ≠ 守卫生效）；
 *  ⑰ 有配置差异 → 保留 + `pendingConfigMerge` + `mergedInto` / `mergedAt`（只由 finalize 写，D12）；
 *     ②（`mergeApply`）仍能合；**合完后下次对账会 finalize**；
 *  ⑲ 孤儿目录（有东西没 `CARD.md`）启动被报告、**不被删**（D8）；
 *     **⑲b 启动对账的默认上限 20（多出来的记 deferred）+ 四个依赖全抛也不抛**（`index.ts` 是顶层 await）；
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
	// 「不标 retired」是这一段的下半句：标了 `retired` 而卡又没进回收站，等于一张既不能派活、
	// 又没人知道该不该合的僵尸卡（而且下次对账会因为它 `retired` 就跳过吗？不会 —— 所以这里必须钉住）。
	assert.equal((await agentCards.cardById(card.id)).retired, false, '没 finalize 成功就不许标 retired');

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

	// 回收站不是垃圾桶：**年龄按目录名里的 `<ts>` 后缀算**，不看 mtime。
	// 为什么：`rename` 不改 mtime —— 一张闲置 30 天的卡今天进回收站，mtime 仍是 30 天前，
	// 按 mtime 算就等于「保留 7 天」对它失效（而闲置卡正是最该被保护的那类）。
	const day = 24 * 60 * 60 * 1000;
	const ancientName = `agent-ancient-${Date.now() - 8 * day}`; // 8 天前进站 → 超期
	const justInName = `agent-just-in-${Date.now()}`; // 刚刚进站 → 留着
	mkdirSync(join(agentCards.TRASH_DIR, ancientName), { recursive: true });
	const justIn = join(agentCards.TRASH_DIR, justInName);
	mkdirSync(justIn, { recursive: true });
	utimesSync(justIn, new Date(Date.now() - 30 * day), new Date(Date.now() - 30 * day));
	// 认不出进站时刻的（人手塞进来的）：算不出年龄 = 不删。
	mkdirSync(join(agentCards.TRASH_DIR, 'handmade-no-timestamp'), { recursive: true });

	const drained = await agentCards.drainTrash();
	assert.deepEqual(drained, [ancientName], `只该真删名字里超期的那个，实际 ${drained.join(',')}`);
	assert.ok(!existsSync(join(agentCards.TRASH_DIR, ancientName)), '超期的目录真删了');
	assert.ok(existsSync(justIn), '刚进站的必须留着 —— mtime 老不是理由（rename 不改 mtime）');
	assert.ok(existsSync(join(agentCards.TRASH_DIR, 'handmade-no-timestamp')), '认不出年龄的不删（安全侧）');
	assert.ok(existsSync(justIn), '回收站是缓冲，不是垃圾桶');
	assert.ok(existsSync(join(agentCards.TRASH_DIR, trashedCards(card.id)[0])), '刚删的这张卡这次也不许被清掉');
	console.log(`     回收站：真删 ${drained.join(',') || '(无)'}；这张卡在 ${trashedCards(card.id)[0]}`);
});

/* ---------------- ⑯-1…⑯-4 trashCard 四条守卫逐条（脱开 finalize 直接调） ---------------- */

/**
 * 为什么单独四条：`finalizeForkCard` 那条路只会喂给守卫「已经过关」的输入，
 * 所以「守卫存在」和「守卫生效」在它下面看不出区别 —— 把守卫整条删掉，⑯⑰ 照样全绿。
 * 这里脱开 finalize 直接调 `trashCard`，每条守卫给一个**反例**：断言 `ok:false` + 对应 `reason` + 目录还在。
 */

await ok('⑯-1 守卫 1：非临时卡（长期岗位）永不进回收站', async () => {
	resetStubs();
	// `agent-parent` 是 domain 卡（`ephemeral !== true`）：哪怕它记忆搬完、零差异，也不许删。
	const result = await agentCards.trashCard('agent-parent');
	assert.equal(result.ok, false, '长期岗位不该删');
	assert.equal(result.reason, 'not-ephemeral', `原因要对得上，实际 ${result.reason}`);
	assert.ok(existsSync(cardMd('agent-parent')), '父卡目录必须还在');
	// 反过来的那一半：临时卡同条件下**可以**删（否则「恒不删」也能骗过上面那条）。
	const { card } = await forkWithTask('guard1-ephemeral');
	await alignWithParent(card.id);
	assert.equal((await agentCards.trashCard(card.id)).ok, true, '夹具：同样的条件下临时卡该能删');
});

await ok('⑯-2 守卫 2：卡 journal 里还有没搬走的条目 → memory-not-moved', async () => {
	resetStubs();
	const { card } = await forkWithTask('guard2-unmoved');
	await alignWithParent(card.id);
	// 手写一条**只存在于子卡** journal 的条目（没搬过）：这正是 D6 要拦的形状。
	await seedEntry(card.id, 't-guard2-only-on-card', 'done', '这条还没搬到父卡');
	const result = await agentCards.trashCard(card.id);
	assert.equal(result.ok, false, '记忆没搬完就不该删');
	assert.equal(result.reason, 'memory-not-moved', `原因要对得上，实际 ${result.reason}`);
	assert.ok(existsSync(cardMd(card.id)), '卡目录必须还在');
	assert.deepEqual(trashedCards(card.id), [], '没进回收站');
	// 安全侧的另一半：父卡 journal **读不到**时不许放行（第一版写的是 `own.size && parent` 才检查，
	// 于是「父卡 journal 没了」= 直接删 —— 方向反了）。
	const orphaned = await forkWithTask('guard2-no-parent-journal');
	await alignWithParent(orphaned.card.id);
	await seedEntry(orphaned.card.id, 't-guard2-parent-gone', 'done', '父卡 journal 读不到的时候');
	await agentCards.patchCardMeta(orphaned.card.id, { mergedInto: 'agent-parent-no-such-journal' });
	const unreadable = await agentCards.trashCard(orphaned.card.id);
	assert.equal(unreadable.ok, false, '父卡 journal 读不到就不该删');
	assert.equal(unreadable.reason, 'memory-not-moved', `实际 ${unreadable.reason}`);
	assert.ok(existsSync(cardMd(orphaned.card.id)), '卡目录必须还在');

	// 搬完之后同一条守卫就该放行（否则「恒不删」也能骗过上面那条）。
	await hubForkMerge.moveCardMemory(card.id);
	assert.equal((await agentCards.trashCard(card.id)).ok, true, '搬完之后就该能删');
});

await ok('⑯-3 守卫 3：有 MEMORY.md 但父卡 incoming/ 里还没有 → memory-doc-undelivered', async () => {
	resetStubs();
	const { card } = await forkWithTask('guard3-undelivered');
	await alignWithParent(card.id);
	writeMemoryDoc(card.id, '临时工自己攒的方法论，还没送出去。\n');
	const result = await agentCards.trashCard(card.id);
	assert.equal(result.ok, false, 'MEMORY.md 没去处就不该删');
	assert.equal(result.reason, 'memory-doc-undelivered', `原因要对得上，实际 ${result.reason}`);
	assert.ok(existsSync(cardMd(card.id)), '卡目录必须还在');
	assert.ok(existsSync(join(cardDir(card.id), 'memory', 'MEMORY.md')), 'MEMORY.md 本体也还在');
	// 送到之后放行（同一条守卫的正向一半）。
	const delivered = await agentCards.deliverIncomingMemory(card.id);
	assert.equal(delivered.delivered, true, '夹具：投递要成功');
	assert.equal((await agentCards.trashCard(card.id)).ok, true, '送到之后就该能删');
});

await ok('⑯-4 守卫 4：mergeDiff 非空（确证有差异）→ config-diff', async () => {
	resetStubs();
	const { card } = await forkWithTask('guard4-diff');
	// 只改配置、不写 journal、不写 MEMORY.md：这样只有守卫 4 能拦下来。
	await agentCards.saveAgent({ ...(await agentCards.cardById(card.id)), tools: ['read', 'bash', 'edit'] });
	const diff = (await agentCards.mergeDiff(card.id)).changes.map((change) => change.field);
	assert.ok(diff.includes('tools'), `夹具：确证有差异（实际 ${diff.join(',')}）`);
	const result = await agentCards.trashCard(card.id);
	assert.equal(result.ok, false, '有差异的卡得留给 ② 合回去，不该删');
	assert.equal(result.reason, 'config-diff', `原因要对得上，实际 ${result.reason}`);
	assert.ok(existsSync(cardMd(card.id)), '卡目录必须还在');
	// 差异归零后放行。
	await alignWithParent(card.id);
	assert.deepEqual((await agentCards.mergeDiff(card.id)).changes, [], '夹具：现在零差异');
	assert.equal((await agentCards.trashCard(card.id)).ok, true, '零差异之后就该能删');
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
	// 承接 A 段归属表 ⑥ 那行：`mergedInto` 以前由「合并顺手写」，现在只由 finalize 写 ——
	// 不钉住它就等于断言搬家变成了断言消失（roster 的「→ 父卡」与退役报文都读这个字段）。
	assert.equal(kept.mergedInto, 'agent-parent', `finalize 要写合并去向，实际 ${kept.mergedInto}`);
	assert.ok(kept.mergedAt, `finalize 要写「已 finalize 的时刻」（\`mergedAt\` 的新语义），实际 ${kept.mergedAt}`);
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

/* ------------------------- ⑲b 启动对账：上限 20、依赖抛错也不抛 ------------------------- */

await ok('⑲b 启动对账：默认上限 20（多出来的留给下次）、三个依赖抛错也不抛', async () => {
	resetStubs();
	// 上限：25 张临时卡 → 默认只收 20 张，剩下 5 张记账为 deferred（启动路径不该被一批卡拖住）。
	const many = Array.from({ length: 25 }, (_, index) => ({ id: `agent-many-${index}`, ephemeral: true }));
	let calls = 0;
	const capped = await hubForkMerge.startupCardReconcile({
		listCards: async () => many,
		reconcile: async () => {
			calls += 1;
		},
		scanOrphans: async () => [],
		drainTrash: async () => [],
	});
	assert.equal(capped.reconciled.length, hubForkMerge.STARTUP_RECONCILE_LIMIT, `默认上限该是 ${hubForkMerge.STARTUP_RECONCILE_LIMIT}`);
	assert.equal(calls, hubForkMerge.STARTUP_RECONCILE_LIMIT, '超出的不许这一轮对账');
	assert.equal(capped.deferred, many.length - hubForkMerge.STARTUP_RECONCILE_LIMIT, '多出来的要记成 deferred');
	// 非临时卡不进这一轮（长期岗位不归这套）。
	const mixed = await hubForkMerge.startupCardReconcile({
		listCards: async () => [...many.slice(0, 3), { id: 'agent-long', ephemeral: false }],
		reconcile: async () => {},
		scanOrphans: async () => [],
		drainTrash: async () => [],
	});
	assert.deepEqual(mixed.reconciled, many.slice(0, 3).map((card) => card.id), '只收 ephemeral 的卡');
	// 「不抛」：扫描 / 清理 / 卡列表 / 单张对账**全部抛错**时，启动对账仍要返回一个结果
	//（`index.ts` 是顶层 await 无 catch：这里抛出去 = 服务起不来）。
	const boom = await hubForkMerge.startupCardReconcile({
		listCards: async () => {
			throw new Error('卡列表炸了');
		},
		scanOrphans: async () => {
			throw new Error('扫描炸了');
		},
		drainTrash: async () => {
			throw new Error('回收站炸了');
		},
	});
	assert.deepEqual([boom.orphans, boom.drained, boom.reconciled], [[], [], []], '三个都炸也要返回空结果');
	assert.equal(boom.deferred, 0);
	console.log(`     上限 ${hubForkMerge.STARTUP_RECONCILE_LIMIT} 张（deferred ${capped.deferred}）；四个依赖全抛也不抛`);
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
	// P1：blocked 折叠成 waiting{by:'user',action:'decide'}（等的是人，不再占额度）。
	await taskStore.transition(first.id, 'waiting', { waitingFor: { by: 'user', action: 'decide', reason: '卡在需要人决定的地方' } });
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
		'memoryDocFrom',
		'memoryDocHash',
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
	// 送不到就不删（D6）：先造一张带 MEMORY.md 的**零差异**卡，把投递打失败。
	// 「零差异」是必须的：有差异的卡走的是 `kept-with-diff` 分支，压根到不了投递那一步 ——
	// 那样这一条会因为**别的原因**通过（变异「finalize 不看 delivered」时照样全绿）。
	const blocked = await forkWithTask('lifecycle-incoming-blocked');
	await alignWithParent(blocked.card.id);
	assert.deepEqual((await agentCards.mergeDiff(blocked.card.id)).changes, [], '夹具：零差异，才会走到投递那一步');
	writeMemoryDoc(blocked.card.id, '临时工自己整理的方法论。\n');
	stubs.deliver = 'fail';
	await closeDone(blocked.task);
	assert.ok(existsSync(cardMd(blocked.card.id)), 'MEMORY.md 送不到就不许删卡（整条流水线）');
	// 再单独问一次 finalize：要能看到**它是靠哪一条挡住的**。靠 `trashCard` 的守卫兜住不算 ——
	// 变异「finalize 不看 `delivered`」时卡照样不丢，只有这条断言会红。
	const blockedResult = await hubForkMerge.finalizeForkCard(blocked.card.id);
	assert.equal(
		blockedResult.reason,
		'memory-doc-undelivered',
		`送不到要在 finalize 这一层就挡住，实际 ${JSON.stringify(blockedResult)}`,
	);
	assert.ok(existsSync(cardMd(blocked.card.id)), '问完第二次也不许删');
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