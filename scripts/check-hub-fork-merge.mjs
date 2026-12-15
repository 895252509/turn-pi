#!/usr/bin/env node
/**
 * 回归检查：临时卡生命周期（fork 任意父卡 + 合并回父卡，`docs/plan_hub-card-fork-merge.md` A+B）。
 *
 *   node scripts/check-hub-fork-merge.mjs
 *
 * 守住的边界（改一条就在这里加一条）：
 *  ① `fork.from` 是任意已有卡：非 base 的 fork 落 `forkOf` / `ephemeral: true` / `forkTaskId`；
 *  ② `description` 必填（空串/空白 → `E_FORK`，报文说清它是「为什么 fork、只做哪一件事」）；
 *  ③ fork 深度限 1：临时卡再 fork → `E_AGENT_FORK_DEPTH`（HTTP 直调 `forkAgent` 也挡住）；
 *  ④ base → domain 仍是**新岗位**（不是临时卡）：`ephemeral:false` / `forkOf:null`，永不合并回 base；
 *  ⑤ 临时卡上限已删（P1）：fork 不再限第 6 张（并发由 `maxLive` / `maxAgents` 接住）；
 *  ⑥ done 收尾合并：最后一张任务收尾 → 父卡 journal 多一条带头的记忆，卡上写
 *     `mergedInto` / `mergedAt` / `mergedFrom` / `retired`，**父卡 `CARD.md` 字节不变**；
 *  ⑦ 幂等：同一条收尾再跑一遍，父卡 journal 还是 1 条、`mergedAt` 不变（级联取消会重复走到）；
 *  ⑧ cancelled 收尾也算合并，且标 `partial`（`mergedPartial` + 记忆 outcome=partial + 头里写 cancelled）；
 *  ⑨ 「最后一个任务」语义：卡上还有没落地的任务就不合，最后一个收尾时才合；
 *  ⑩ 级联取消（`cascade.ts`）走同一条合并路径（根任务被取消 → 子计划任务取消 → 合并）；
 *  ⑪ `hub_roster`：临时卡标「临时（fork of 父卡，N 分钟）」、已合并标「retired · 已合并 → 父卡」且**不隐藏**；
 *  ⑫ retired 卡派活 → `E_AGENT_RETIRED`，报文指向父卡；从 retired 卡 fork 同样拒绝。
 *
 * 以下三条是 `docs/plan_hub-card-teardown.md` §5 的占号
 * （本单只实施 ⑬⑭⑱；⑮⑯⑰⑲⑳㉑ 归 finalize / 回收站那一单）：
 *  ⑬ 没交卷也留条目（D10 / 泄漏 ①）：两种形状都要 ——
 *     `reported`（有 `result` 对象、`did` 为空）**与** 从没交卷就进收尾（压根没有 `result`）；
 *  ⑭ 同卡两个任务先后 / 并发收尾（泄漏 ②）：父卡 journal **同时含 T1 和 T2 两条**，谁都不吞；
 *  ⑱ 单条写不进父卡（命中 `SECRET_RE`）→ 其它条照搬、整卡标「没搬完」、卡不丢（D6 前半）；
 *     **并钉住 D6 的闸**：没搬完时 `reconcileForkCards` 不许带 `finalize` 键、回收站零调用。
 *
 *  ⚠️ 编号冲突：`docs/plan_hub-card-autofork.md` §8 预订的 ⑬–⑳ 用的是同一批编号、已经被设计稿 §5 占走
 *  （占 ⑬–㉒：⑬⑭⑱ 在本脚本，⑮⑯⑰⑲⑳㉑㉒ 在 `check-hub-card-lifecycle.mjs`），那套要顺延到 ㉓ 起。
 *  顺延说明已写进 `docs/plan_hub-card-autofork.md` §8（只改编号说明，没改它的内容）。
 *
 * 用**真的** `agent-cards.ts` / `memory.ts`（`PI_RUNTIME_DIR` 指临时目录，卡与记忆都真落盘），
 * 只有会话注册表与工作区是假的：合并的「父卡正文不变」必须按真实文件字节核，假 deps 测不出来。
 *
 * 合并的口径（设计稿修订 2）：合并 = **卡级搬家**（`moveCardMemory(cardId)` 搬 journal），
 * 不再现造条目、也不再写卡字段；`retired` / `mergedAt` 归 `finalizeForkCard`（下一单）。
 * 所以本脚本里凡是要一张「已退役」的卡来测渲染 / 拒绝的地方，都由夹具自己 `patchCardMeta`。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-fork-merge-'));
const hubDir = join(sandbox, 'hub');
mkdirSync(join(hubDir, 'tasks'), { recursive: true });
mkdirSync(join(hubDir, 'plans'), { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;

const paths = await import(join(root, 'server/paths.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubClosing = await import(join(root, 'server/hub/closing.ts'));
const hubFlow = await import(join(root, 'server/hub/decisions-flow.ts'));
const hubMemory = await import(join(root, 'server/hub/memory.ts'));
const hubForkMerge = await import(join(root, 'server/hub/fork-merge.ts'));
const agentCards = await import(join(root, 'server/agent/cards.ts'));

/* ------------------------------ 红线自证 ------------------------------ */

// 新能力一个都不能缺：缺了就当场报断言失败，而不是跑出一个「看起来红了」的 TypeError。
assert.equal(typeof agentCards.patchCardMeta, 'function', '缺少只改元数据的写入口 agent-cards.patchCardMeta');
assert.equal(typeof hubForkMerge.moveCardMemory, 'function', '缺少卡级搬家 hub/fork-merge.moveCardMemory');
// P1：HUB_LIMITS 删了 maxEphemeral（临时卡不再单独限流）；「同时在跑」的上限由 maxLive / maxAgents 接住。
assert.equal(typeof taskStore.HUB_LIMITS.maxLive, 'number', '缺少同时在跑上限 HUB_LIMITS.maxLive');
assert.equal(typeof taskStore.HUB_LIMITS.maxAgents, 'number', '缺少代理数上限 HUB_LIMITS.maxAgents');
assert.equal(typeof hubSpawn.retiredMessage, 'function', '缺少退役卡报文 retiredMessage');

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

async function rejectionCode(fn, code) {
	try {
		await fn();
	} catch (error) {
		assert.equal(error?.code, code, `期望 ${code}，实际 ${error?.code ?? error}：${error?.message ?? ''}`);
		return error;
	}
	throw new Error(`期望抛 ${code}，实际成功`);
}

/** 写一张真 CARD.md（frontmatter 用 `serializeCard` 的同一种写法，正文是最小的岗位说明）。 */
function writeCard(id, { kind = 'domain', domain = 'docs', tools = ['read', 'bash'], maxActive = 1, body = '夹具卡正文。' } = {}) {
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
		'skills: []',
		'model: ""',
		'thinking: high',
		`description: "${id} 的夹具说明"`,
		'parent: null',
		'forkedAt: null',
		'forkOffset: 0',
		'expiresAt: null',
		'external: false',
		`maxActive: ${maxActive}`,
		'status: active',
		'---',
		'',
		body,
		'',
	];
	writeFileSync(join(dir, 'CARD.md'), lines.join('\n'), 'utf8');
}

writeCard('base', { kind: 'base', domain: 'general', tools: ['read'], maxActive: 0, body: 'base 原型：只读。' });
writeCard('agent-parent', { domain: 'docs' });

const cardMd = (id) => join(paths.AGENTS_DIR, id, 'CARD.md');
const md5 = (id) => createHash('md5').update(readFileSync(cardMd(id))).digest('hex');
const cardOf = (id) => agentCards.cardById(id);

/** 假会话：不调模型，只回一个 sessionId；`on()` 给空钩子（否则每次派活都往 stderr 写「计时未挂上」）。 */
let sessions = 0;
const chats = new Map();
const registry = {
	async start(options) {
		sessions += 1;
		const chat = {
			id: `hub:${options.hub?.taskId ?? sessions}`,
			sessionId: `s-${sessions}`,
			busy: false,
			async prompt() {},
			async abort() {},
			setHubLocked() {},
			on() {
				return () => {};
			},
		};
		chats.set(chat.sessionId, chat);
		return chat;
	},
	async open() {
		return undefined;
	},
	find(key) {
		return chats.get(key);
	},
};

hubContracts.initHub({
	registry,
	wire() {},
	// 卡 / 记忆 / 合并都用真实现：假的只能测出「我以为的行为」。
	readCard: (id) => agentCards.cardById(id),
	listCards: () => agentCards.listAgents(),
	forkCard: (input) =>
		agentCards.forkAgent(input.from, {
			name: input.name,
			domain: input.domain,
			description: input.description,
			prompt: input.prompt,
		}),
	patchCardMeta: (id, patch) => agentCards.patchCardMeta(id, patch),
	// 只用来数次数（⑱ 的 D6 闸）：真实现照样走，但先记一笔。
	trashCard: async (id) => {
		trashCalls.push(id);
		return agentCards.trashCard(id);
	},
	countAgents: async () => (await agentCards.listAgents()).filter((card) => card.kind !== 'environment').length,
	// 每张卡一个独立工作区：共享目录的写锁会把派活排成队列，那是另一件事（见 check-hub-plan-binding）。
	workspaceInfo: (id) => ({ id: id ?? 'ws', kind: 'dir', readonly: false, root: `/tmp/${id ?? 'ws'}` }),
	isGitWorkspace: async () => false,
	isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
	isApprovalPending: () => false,
	emit() {},
});

const caller = { sessionId: 'web-main', taskId: null, workspaceId: 'ws-main' };
/** 回收站被调用的次数/对象（⑱ 钉 D6 闸：没搬完时这里必须一直是空的）。 */
const trashCalls = [];
const journalOf = (agentId) => hubMemory.readMemoryEntries(agentId);
const parentCardMd5 = md5('agent-parent');
/** 卡的生命周期字段：搬家一个都不该碰（D12：那归 finalize）。 */
const cardLifecycle = (card) => ({
	mergedInto: card?.mergedInto ?? null,
	mergedAt: card?.mergedAt ?? null,
	mergedFrom: card?.mergedFrom ?? null,
	mergedPartial: card?.mergedPartial ?? null,
	retired: card?.retired ?? null,
});
const entriesOf = async (agentId, taskId) => (await journalOf(agentId)).filter((entry) => entry.taskId === taskId);
/** 腾一个存活临时卡名额出来（真实路径由 finalize 退役；本阶段没有它，夹具自己标）。 */
const retireFixture = (id) => agentCards.patchCardMeta(id, { retired: true });

/* ------------------------------ ① 任意父卡 fork ------------------------------ */

let forkA;
await ok('① fork.from 可以是任意已有卡：落 forkOf / ephemeral / forkTaskId', async () => {
	forkA = await hubSpawn.spawnTask(
		{ direct: true },
		{
			goal: '只改这一篇文档',
			fork: {
				from: 'agent-parent',
				name: 'docs-fix',
				domain: 'docs',
				description: '临时的文档修复工：只改 docs/hub.md 这一篇，改完就合回去',
				prompt: '你只改这一篇文档。',
			},
		},
		{ ...caller, workspaceId: 'ws-fork-a' },
	);
	assert.equal(forkA.agent, 'agent-docs-fix');
	const card = await cardOf('agent-docs-fix');
	assert.equal(card?.forkOf, 'agent-parent', 'forkOf 要落父卡 id');
	assert.equal(card?.ephemeral, true, '非 base 的 fork 是临时卡');
	assert.equal(card?.forkTaskId, forkA.taskId, 'forkTaskId 要在建完任务后回写');
	assert.equal(card?.retired, false);
	assert.equal(card?.kind, 'variant', '从 domain fork 出来的临时卡是 variant');
	assert.match(card?.description ?? '', /只改 docs\/hub\.md/, 'description 要原样落卡');
});

/* ------------------------------ ② description 必填 ------------------------------ */

await ok('② description 必填：空串/空白 → E_FORK，报文说清要写什么', async () => {
	for (const description of ['', '   ']) {
		const error = await rejectionCode(
			() =>
				hubSpawn.spawnTask(
					{ direct: true },
					{ goal: 'x', fork: { from: 'agent-parent', name: 'blank', domain: 'docs', description, prompt: 'p' } },
					{ ...caller, workspaceId: 'ws-fork-blank' },
				),
			'E_FORK',
		);
		assert.match(error.message, /description/, error.message);
		assert.match(error.message, /为什么 fork|只做哪一件事/, error.message);
	}
	// 缺这个参数根本建不出卡：不留半截岗位。
	assert.equal(await cardOf('agent-blank'), undefined);
});

/* ------------------------------ ③ 深度限 1 ------------------------------ */

await ok('③ fork 深度限 1：临时卡再 fork → E_AGENT_FORK_DEPTH（HTTP 直调也拒绝）', async () => {
	const error = await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ direct: true },
				{ goal: 'x', fork: { from: 'agent-docs-fix', name: 'deeper', domain: 'docs', description: '再 fork 一层', prompt: 'p' } },
				{ ...caller, workspaceId: 'ws-fork-deep' },
			),
		'E_AGENT_FORK_DEPTH',
	);
	assert.match(error.message, /fork 深度限 1/, error.message);
	assert.match(error.message, /agent-parent/, '报文要指出父卡的父卡（合回去再从那张 fork）');
	// HTTP 直调（`POST /api/agents/fork`）绕开 hub 的校验，卡这一层也要挡。
	await assert.rejects(
		() => agentCards.forkAgent('agent-docs-fix', { name: 'deeper-direct' }),
		/fork 深度限 1/,
		'agent-cards.forkAgent 也要挡住深度 2',
	);
});

/* ------------------------------ ④ base 仍是新岗位 ------------------------------ */

await ok('④ base → domain 仍是新岗位（不是临时卡）：ephemeral:false / forkOf:null', async () => {
	const forked = await hubSpawn.spawnTask(
		{ direct: true },
		{ goal: '新建一个长期岗位', fork: { from: 'base', name: 'reporter', domain: 'docs', description: '长期岗位：写周报', prompt: 'p' } },
		{ ...caller, workspaceId: 'ws-fork-base' },
	);
	const card = await cardOf(forked.agent);
	assert.equal(card?.ephemeral, false, 'base fork 出来的长期岗位不能变成临时卡（否则第一单就被退役）');
	assert.equal(card?.forkOf, null, '父子关系留在 parent: base，forkOf 只表示「临时卡的父卡」');
	assert.equal(card?.parent, 'base');
	assert.equal(card?.forkTaskId, null, '长期岗位不需要 forkTaskId');
});

/* ------------------------------ ⑤ 存活临时卡上限 5 ------------------------------ */

await ok('⑤ 临时卡上限已删（P1）：第 6 张照样建得出来，源码里不再有 E_AGENT_FORK_LIMIT 拒绝路径', async () => {
	// ① 已经有 1 张（agent-docs-fix），再直接建 4 张 —— 旧模型到第 6 张报 E_AGENT_FORK_LIMIT，
	// P1 起临时卡语义从 spawn 里删了，卡片数量不再单独限流（清理靠合并 / 退役）。
	const extra = [];
	for (let index = 1; index <= 4; index += 1) {
		extra.push(await agentCards.forkAgent('agent-parent', { name: `filler-${index}` }));
	}
	const live = (await agentCards.listAgents()).filter((card) => card.ephemeral && !card.retired);
	assert.equal(live.length, 5, `夹具：应有 5 张存活临时卡，实际 ${live.map((card) => card.id).join(',')}`);
	// 「同时在跑」的限制没丢：由 maxLive / maxAgents 接住（红线自证里已断言过类型，这里断语义）。
	assert.equal(taskStore.HUB_LIMITS.maxEphemeral, undefined, 'HUB_LIMITS 不该再有 maxEphemeral');
	const spawnSource = readFileSync(join(root, 'server/hub/spawn.ts'), 'utf8');
	assert.doesNotMatch(spawnSource, /E_AGENT_FORK_LIMIT/, 'spawn 不该再有临时卡上限的拒绝路径');
	// 清夹具：退役 4 张凑数的（真实路径由合并写，这里只清夹具）。
	for (const card of extra) await agentCards.patchCardMeta(card.id, { retired: true });
});

/* ------------------------------ ⑥ done 收尾合并 ------------------------------ */

await ok('⑥ done 收尾：卡 journal 有交卷条目 → 对账把它搬进父卡，父卡正文不变', async () => {
	const task = await taskStore.getTask(forkA.taskId);
	await taskStore.transition(task.id, 'reported', {
		result: { outcome: 'done', did: '改了 hub.md 的 fork 段', how: '只动那一段', pitfalls: [], tools: ['read', 'edit'], evidence: [] },
	});
	// 走真的收尾流水线（memoryStep → transition done → 对账）：口径变了，但「done 收尾会把经验送到
	// 父卡」这条性质没变，所以断言仍然走真实路径，不直接调函数。
	// 注：这条路径上还会跑 `finalizeForkCard`（卡字段归它），「搬家不碰卡字段」那条由 ⑦ 钉。
	const done = await hubClosing.runClosing(task.id, { steps: [hubClosing.memoryStep] });
	assert.equal(done.status, 'done', '夹具：收尾要真的走到 done');

	const own = await entriesOf('agent-docs-fix', task.id);
	assert.equal(own.length, 1, `卡自己的 journal 应有 1 条，实际 ${own.length}`);
	assert.match(own[0].did, /改了 hub\.md 的 fork 段/, '卡自己的 journal 要先拿到真实的交卷内容');

	const merged = await entriesOf('agent-parent', task.id);
	assert.equal(merged.length, 1, `父卡 journal 应恰好 1 条，实际 ${merged.length}`);
	assert.match(merged[0].did, /^来自 agent-docs-fix（t-[0-9a-z-]+，工作 \d+ 分钟，done）/);
	assert.match(merged[0].did, /改了 hub\.md 的 fork 段/, '父卡要拿到真实的交卷内容');
	assert.equal(merged[0].agent, 'agent-parent', '记忆落在父卡');
	// 只 append、不改父卡正文：md5 必须和合并前一模一样。
	assert.equal(md5('agent-parent'), parentCardMd5, '父卡 CARD.md 不许变（只 append 记忆，不改正文）');
	console.log(`     父卡 CARD.md md5 ${parentCardMd5}（对账前后一致）；父卡 journal 新增 ${merged.length} 条：`);
	console.log(`     ${merged[0].did.split('\n')[0]}`);
});

/* ------------------------------ ⑦ 幂等 ------------------------------ */

await ok('⑦ 幂等 + D12：重放是 no-op，而且搬家一个卡字段都不碰', async () => {
	const task = await taskStore.getTask(forkA.taskId);
	const parentBefore = await entriesOf('agent-parent', forkA.taskId);
	const ownBefore = await journalOf('agent-docs-fix');
	const cardBefore = cardLifecycle(await cardOf('agent-docs-fix'));
	assert.equal(parentBefore.length, 1, '夹具：⑥ 已经搬过一条');
	// 级联取消 / 重启对账会从别的路径再走一遍：搬家必须能重放。
	await hubClosing.memoryStep.run({ task, step: 'memory', data: {}, setData: async () => {} });
	await hubForkMerge.moveCardMemory('agent-docs-fix');
	const again = await hubForkMerge.moveCardMemory('agent-docs-fix');
	assert.equal(again.moved, false, '重放不该有新写入');
	assert.equal(again.count, 0);
	assert.equal((await journalOf('agent-docs-fix')).length, ownBefore.length, '同一单同 outcome 不重复写卡 journal');
	const parentAfter = await entriesOf('agent-parent', forkA.taskId);
	assert.equal(parentAfter.length, parentBefore.length, `重放是 no-op：父卡不多一行，实际 ${parentAfter.length} 条`);
	assert.deepEqual(parentAfter, parentBefore, '重放连内容都不该变（头 / 文案不许刷新）');
	// D12：`retired` / `mergedAt` / `mergedInto` 只归 `finalizeForkCard` 写（那边有 ⑯⑰ 钉）。
	assert.deepEqual(cardLifecycle(await cardOf('agent-docs-fix')), cardBefore, '搬家不许写 mergedAt / mergedInto / retired（D12）');
	console.log(`     重放两次之后：父卡仍是 ${parentAfter.length} 条，字节一致；卡字段未变`);
});

/* ------------------------------ ⑧ cancelled + partial ------------------------------ */

await ok('⑧ cancelled 收尾也算搬家：条目落父卡且标 partial，幂等', async () => {
	const forked = await hubSpawn.spawnTask(
		{ direct: true },
		{
			goal: '做到一半会被取消的活',
			fork: { from: 'agent-parent', name: 'docs-cancel', domain: 'docs', description: '临时卡：会被取消的那一单', prompt: 'p' },
		},
		{ ...caller, workspaceId: 'ws-fork-cancel' },
	);
	const cancelled = await hubSpawn.cancelTask(forked.taskId, { sessionId: caller.sessionId });
	assert.equal(cancelled.status, 'cancelled');

	const entries = await entriesOf('agent-parent', forked.taskId);
	assert.equal(entries.length, 1, `取消也要在父卡留一条，实际 ${entries.length} 条`);
	assert.equal(entries[0].outcome, 'partial', '记忆条目本身也是 partial');
	assert.equal(entries[0].agent, 'agent-parent', '去向由条目落点体现（`mergedInto` 归 finalize）');
	assert.match(entries[0].did, /工作 \d+ 分钟，cancelled/, '头里要写清终态是 cancelled');
	assert.match(entries[0].did, /被取消了/, '取消路径写的是取消文案（D10：没交卷也要有）');
	console.log(`     cancelled 搬家：outcome=${entries[0].outcome}`);
	console.log(`     ${entries[0].did.split('\n')[0]}`);
	// 幂等：再取消一次（终态幂等返回）不能多一条记忆。
	await hubSpawn.cancelTask(forked.taskId, { sessionId: caller.sessionId });
	assert.equal((await entriesOf('agent-parent', forked.taskId)).length, 1);
});

/* ------------------------------ ⑨ 搬家不 gate ------------------------------ */

await ok('⑨ 搬家不 gate：卡上还有没落地的任务也照搬，两单各自到父卡（不吞、不重复）', async () => {
	const card = await agentCards.forkAgent('agent-parent', { name: 'docs-two', description: '临时卡：两单' });
	const [first, second] = await Promise.all([
		taskStore.createTask({ goal: '第一单', agent: card.id, parent: { sessionId: caller.sessionId }, workspaceId: 'ws-two-1' }),
		taskStore.createTask({ goal: '第二单', agent: card.id, parent: { sessionId: caller.sessionId }, workspaceId: 'ws-two-2' }),
	]);
	await taskStore.transition(first.id, 'running', { sessionId: 's-two-1' });
	await taskStore.transition(second.id, 'running', { sessionId: 's-two-2' });
	await hubSpawn.cancelTask(first.id, { sessionId: caller.sessionId });
	// 旧口径是「最后一个任务才合」；新口径是**每单落地就搬**（D9）：不等、也不判 siblings。
	assert.equal(
		(await entriesOf('agent-parent', first.id)).length,
		1,
		'第一单收尾就该搬到父卡（不等最后一单：那正是泄漏 ② 的成因）',
	);
	assert.equal((await entriesOf('agent-parent', second.id)).length, 0, '还没落地的单当然没条目');
	await hubSpawn.cancelTask(second.id, { sessionId: caller.sessionId });
	assert.equal((await entriesOf('agent-parent', second.id)).length, 1, '第二单也要到父卡');
	assert.equal((await entriesOf('agent-parent', first.id)).length, 1, '第二单收尾重放搬家：第一单不许被写两遍');
});

/* ------------------------------ ⑩ 级联取消也合并 ------------------------------ */

await ok('⑩ 级联取消（cascade.ts）走同一条合并路径', async () => {
	const planA = {
		v: 1,
		id: 'p-fork-root',
		parentSessionId: 'web-main',
		goal: '根计划：会被取消',
		delivery: 'shared',
		parentPlanId: null,
		parentStepId: null,
		supersedesPlanId: null,
		createdAt: 1_000,
		updatedAt: 1_000,
		createdBy: { sessionId: 'web-main', taskId: null, agent: 'main' },
		context: null,
		template: 'shared',
		rootPlanId: 'p-fork-root',
		rev: 1,
		nudgeAt: null,
		steps: [{ id: 'develop', title: '干活', kind: 'develop', owner: 'worker', dependsOn: [], criteria: [], verify: '', note: '' }],
	};
	const writePlan = (plan) => {
		mkdirSync(join(hubDir, 'plans', plan.id), { recursive: true });
		writeFileSync(join(hubDir, 'plans', plan.id, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
	};
	writePlan(planA);
	await planStore.loadPlans();
	const rootTask = await taskStore.createTask({
		goal: '根任务',
		agent: 'agent-parent',
		parent: { sessionId: 'web-main' },
		planId: planA.id,
		stepId: 'develop',
	});
	await taskStore.transition(rootTask.id, 'running', { sessionId: 's-root' });
	// 子计划：`createdBy.taskId === 根任务` 是级联的判据（见 cascade.ts 的收集段）。
	writePlan({
		...planA,
		id: 'p-fork-child',
		goal: '子计划：级联会取消它',
		parentPlanId: planA.id,
		parentStepId: 'develop',
		rootPlanId: planA.id,
		createdBy: { sessionId: 's-root', taskId: rootTask.id, agent: 'agent-parent' },
	});
	await planStore.loadPlans();
	const card = await agentCards.forkAgent('agent-parent', { name: 'docs-cascade', description: '临时卡：会被级联取消' });
	const child = await taskStore.createTask({
		goal: '子计划里的任务',
		agent: card.id,
		parent: { sessionId: 's-root', taskId: rootTask.id },
		planId: 'p-fork-child',
		stepId: 'develop',
	});
	await taskStore.transition(child.id, 'running', { sessionId: 's-child' });

	const cancelled = await hubSpawn.cancelTask(rootTask.id, { sessionId: 'web-main' });
	assert.ok(cancelled.cascade?.tasks >= 1, `级联要真停掉子任务：${JSON.stringify(cancelled.cascade)}`);
	assert.equal((await taskStore.getTask(child.id)).status, 'cancelled');
	// 级联取消的卡也要搬：子任务的经验进父卡（`retired` 归 finalize，不在本条）。
	const moved = await entriesOf('agent-parent', child.id);
	assert.equal(moved.length, 1, `级联取消也要把子任务的记忆搬到父卡，实际 ${moved.length} 条`);
	assert.equal(moved[0].outcome, 'partial', '级联停掉的是片段');
	assert.match(moved[0].did, /工作 \d+ 分钟，cancelled/, '头里要写清终态是 cancelled');
});

/* ------------------------------ ⑪ roster 显示 ------------------------------ */

await ok('⑪ hub_roster：临时标「fork of 父卡」、已合并标 retired 且不隐藏、旧卡排最后', async () => {
	const forked = await hubSpawn.spawnTask(
		{ direct: true },
		{
			goal: 'roster 用例的临时卡',
			fork: { from: 'agent-parent', name: 'docs-live', domain: 'docs', description: '临时卡：roster 里要标临时', prompt: 'p' },
		},
		{ ...caller, workspaceId: 'ws-fork-roster' },
	);
	// roster 的「已退役」渲染靠卡上的 `retired` / `mergedInto`；谁写这两个字段归 finalize（下一单），
	// 所以这里由夹具自己标：本条测的是「retired 卡在 roster 里怎么显示」，不是「谁把它标退役的」。
	await agentCards.patchCardMeta('agent-docs-fix', { retired: true, mergedInto: 'agent-parent' });
	const entries = await hubFlow.roster();
	const live = entries.find((entry) => entry.id === forked.agent);
	assert.ok(live, '临时卡要在 roster 里');
	assert.equal(live.ephemeral, true);
	assert.equal(live.forkOf, 'agent-parent');
	assert.equal(typeof live.workMinutes, 'number', '临时卡要带「N 分钟」');
	const retired = entries.find((entry) => entry.id === 'agent-docs-fix');
	assert.ok(retired, 'retired 卡不隐藏（还能回查它干过什么）');
	assert.equal(retired.retired, true);
	assert.equal(retired.spawnable, false, 'retired 不能再派活');
	assert.equal(retired.mergedInto, 'agent-parent');
	assert.ok(
		entries.findIndex((entry) => entry.retired) > entries.findIndex((entry) => entry.ephemeral && !entry.retired),
		'retired 排最后',
	);
	const text = hubFlow.renderRoster(entries);
	assert.match(text, new RegExp(`临时（fork of agent-parent，\\d+ 分钟）`), text);
	assert.match(text, /retired · 已合并 → agent-parent/, text);
	assert.ok(text.includes('agent-docs-fix'), 'retired 卡要出现在文本里');
	// 把这条的班次收掉：它一直 running 会把 `maxLive`（默认 2）占满，后面的用例会报「同时在跑的上限」。
	await hubSpawn.cancelTask(forked.taskId, { sessionId: caller.sessionId });
});

/* ------------------------------ ⑫ retired 派活 ------------------------------ */

await ok('⑫ retired 卡派活 → E_AGENT_RETIRED，报文指向父卡；从 retired 卡 fork 也拒绝', async () => {
	// 同上：这里只测「retired 卡怎么被拒」，卡自己标 retired（真实路径由 finalize 写）。
	await agentCards.patchCardMeta('agent-docs-fix', { retired: true, mergedInto: 'agent-parent' });
	const error = await rejectionCode(
		() => hubSpawn.spawnTask({ direct: true }, { goal: 'x', agent: 'agent-docs-fix' }, { ...caller, workspaceId: 'ws-retired' }),
		'E_AGENT_RETIRED',
	);
	assert.match(error.message, /retired/, error.message);
	assert.match(error.message, /agent-parent/, '报文要指向父卡（去哪儿继续干）');
	assert.match(error.message, /hub_spawn agent:'agent-parent'/, error.message);
	await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ direct: true },
				{ goal: 'x', fork: { from: 'agent-docs-fix', name: 'zombie', domain: 'docs', description: '从退役卡 fork', prompt: 'p' } },
				{ ...caller, workspaceId: 'ws-retired-fork' },
			),
		'E_AGENT_RETIRED',
	);
});

/* ------------------------------ ⑬ 没交卷也留条目（D10 / 泄漏 ①） ------------------------------ */

await ok('⑬ 没交卷的任务收尾（D10 / 泄漏 ①）：卡 journal 有占位条目，父卡也搬到了', async () => {
	await retireFixture('agent-docs-cancel'); // 腾一个存活名额（真实路径由 finalize 退役）
	const forked = await hubSpawn.spawnTask(
		{ direct: true },
		{
			goal: '没交卷就收尾的活',
			fork: { from: 'agent-parent', name: 'docs-blank', domain: 'docs', description: '临时卡：不会交卷的那一单', prompt: 'p' },
		},
		{ ...caller, workspaceId: 'ws-fork-blank2' },
	);
	const task = await taskStore.getTask(forked.taskId);
	// 泄漏 ① 的原形状：没有 `result` 就走验收（以前 `memoryStep` 整步早退 → 卡 journal 里根本没这一单）。
	await taskStore.transition(task.id, 'reported', {});
	const done = await hubClosing.runClosing(task.id, { steps: [hubClosing.memoryStep] });
	assert.equal(done.status, 'done', '夹具：收尾要真的走到 done');

	const own = await entriesOf(forked.agent, task.id);
	assert.equal(own.length, 1, `卡 journal 必须有这一单（泄漏 ① 的根因就是这里早退），实际 ${own.length} 条`);
	assert.match(own[0].did, /没有交卷就收尾了/, '占位文案要说清「没交卷」');
	// outcome 照任务自己报的那一档记（占位的是**文案**，不是终态）；空 `did` 以前会被
	// `normalizeMemoryEntry` 的「did 不能为空」抱错、再被 `.catch()` 吞掉 → 一条不剩。
	assert.equal(own[0].outcome, 'done', 'outcome 不篡改：条目还是任务自己报的那一档');

	const parent = await entriesOf('agent-parent', task.id);
	assert.equal(parent.length, 1, '占位条目也要搬到父卡：否则「搬无可搬」只是从一条路径挑到另一条');
	assert.match(parent[0].did, /没有交卷就收尾了/);

	// 上面那一段走 `reported`，而 `reported` **一定会**造一个 `result`（`task-fold.ts` 的
	// `reported` 分支用 `event.did ?? ''`）—— 所以它抓不住「恢复 `if (!task.result) return` 早退」这个变异。
	// 泄漏 ① **真实可达的形状**是从没交卷就进收尾（P1：`exhausted` 没了——旧「额度烧光」
	// 折叠成 `waiting{reason:'legacy-exhausted'}`，被取消 / 级联收尾时压根没有 `result`）：
	// 那时 `task.result` 是 `undefined`。这一段就是钉住那个形状的：变异回去 → 这里 `0 条`。
	const forked2 = await hubSpawn.spawnTask(
		{ direct: true },
		{
			goal: '没交卷就进收尾的那一单',
			fork: { from: 'agent-parent', name: 'docs-unreported', domain: 'docs', description: '临时卡：从没交卷就进收尾', prompt: 'p' },
		},
		{ ...caller, workspaceId: 'ws-fork-exhausted' },
	);
	const burnt = await taskStore.getTask(forked2.taskId);
	await taskStore.transition(burnt.id, 'running', {});
	// 旧「额度烧光」在新模型里 = `waiting{reason:'legacy-exhausted'}`（迁移期翻译出来的等待）。
	await taskStore.transition(burnt.id, 'waiting', {
		waitingFor: { by: 'main', action: 'answer', reason: 'legacy-exhausted', ref: 'burnt-budget' },
	});
	assert.equal((await taskStore.getTask(burnt.id)).result ?? null, null, '夹具：从没交卷的任务确实没有 result');
	await hubClosing.runClosing(burnt.id, { steps: [hubClosing.memoryStep] });
	const burntOwn = await entriesOf(forked2.agent, burnt.id);
	assert.equal(burntOwn.length, 1, `没交卷就收尾也要留条目（泄漏 ① 的真实形状），实际 ${burntOwn.length} 条`);
	assert.match(burntOwn[0].did, /没有交卷就收尾了/, '占位文案要说清「没交卷」');
	assert.equal(burntOwn[0].outcome, 'partial', '没有 result 时 outcome 记 partial（`TaskOutcome` 里没有「没交卷」这一档）');
	// 收尾流水线自己已经搬过一轮（`closing.ts` 的调用点）：这里再对一次账就是**重放**。
	const moved = await hubForkMerge.reconcileForkCards(forked2.agent);
	assert.equal((await entriesOf('agent-parent', burnt.id)).length, 1, '这条也要搬到父卡');
	assert.equal(moved.moved, false, `重放不该再搬一次（\`(taskId,outcome)\` 去重），实际 ${JSON.stringify(moved)}`);
	console.log(`     两种形状都留了条目：reported（有 result 对象）+ 没交卷就收尾（没有）`);
});

/* ------------------------------ ⑭ 同卡两个任务并发收尾（泄漏 ②） ------------------------------ */

await ok('⑭ 同卡两个任务收尾（另一个还没终态）：父卡同时含 T1 和 T2，谁都不吞', async () => {
	await retireFixture('agent-docs-two'); // 腾一个存活名额
	const card = await agentCards.forkAgent('agent-parent', { name: 'docs-race', description: '临时卡：两个任务先后收尾' });
	const [first, second] = await Promise.all([
		taskStore.createTask({ goal: 'T1', agent: card.id, parent: { sessionId: caller.sessionId }, workspaceId: 'ws-race-1' }),
		taskStore.createTask({ goal: 'T2', agent: card.id, parent: { sessionId: caller.sessionId }, workspaceId: 'ws-race-2' }),
	]);
	await taskStore.transition(first.id, 'running', { sessionId: 's-race-1' });
	await taskStore.transition(second.id, 'running', { sessionId: 's-race-2' });

	const report = (id, did) =>
		taskStore.transition(id, 'reported', {
			result: { outcome: 'done', did, how: '', pitfalls: [], tools: [], evidence: [] },
		});
	// T1 先收尾，而 T2 还在 running：这正是泄漏 ② 的成因（当前任务自己还不是终态，
	// 旧实现的 siblings 判定会让两边都跳过 → 谁都不合）。
	await report(first.id, '第一单的结论');
	await hubClosing.runClosing(first.id, { steps: [hubClosing.memoryStep] });
	assert.equal((await entriesOf('agent-parent', first.id)).length, 1, 'T1 收尾就该搬，不等 T2 落终态');

	// T2 后收尾；它自己的收尾会**重放一次**搬家（卡 journal 里两条都在）。
	await report(second.id, '第二单的结论');
	await hubClosing.runClosing(second.id, { steps: [hubClosing.memoryStep] });
	let parent = await journalOf('agent-parent');
	assert.equal((await entriesOf('agent-parent', first.id)).length, 1, '重放不能把 T1 写两遍');
	assert.equal((await entriesOf('agent-parent', second.id)).length, 1, 'T2 也要到');

	// 真的同时跑两个 reconcile：后到的按 `(taskId, outcome)` 去重。这里只钉「谁都不吞」（设计稿 §5 ⑭：
	// **不是数次数**）；`appendMemoryEntry` 的去重是「读→写」，同卡真并发理论上可能多写一行重复条目
	// （那是它自己的事，不在本单）。
	await Promise.all([hubForkMerge.moveCardMemory(card.id), hubForkMerge.moveCardMemory(card.id)]);
	parent = await journalOf('agent-parent');
	const seen = new Set(
		parent.filter((entry) => entry.taskId === first.id || entry.taskId === second.id).map((entry) => entry.taskId),
	);
	assert.deepEqual([...seen].sort(), [first.id, second.id].sort(), '两个任务的经验都必须在父卡上（谁都不吞）');
});

/* ------------------------------ ⑱ 单条写不进父卡（D6 前半） ------------------------------ */

await ok('⑱ 单条写不进父卡（SECRET_RE）：其它条照搬、整卡标「没搬完」、卡不丢', async () => {
	await retireFixture('agent-docs-blank'); // 腾一个存活名额
	const card = await agentCards.forkAgent('agent-parent', { name: 'docs-secret', description: '临时卡：journal 里有一条脏数据' });
	const before = cardLifecycle(await cardOf(card.id));
	// 直接写盘造两条：一条正常、一条带密钥。带密钥的条目过不了 `appendMemoryEntry`，只能手工造。
	const dir = join(paths.AGENTS_DIR, card.id, 'memory');
	mkdirSync(dir, { recursive: true });
	const dirty = { v: 1, ts: 2, taskId: 't-secret-entry-2', agent: card.id, workspaceId: null, outcome: 'done', did: '带了 key sk-abcdefghijklmnop1234 的那条', how: '', pitfalls: [], tools: [], evidence: [] };
	const clean = { v: 1, ts: 1, taskId: 't-secret-entry-1', agent: card.id, workspaceId: null, outcome: 'done', did: '正常的那条', how: '', pitfalls: [], tools: [], evidence: [] };
	writeFileSync(join(dir, 'journal.jsonl'), `${JSON.stringify(clean)}\n${JSON.stringify(dirty)}\n`, 'utf8');

	const result = await hubForkMerge.moveCardMemory(card.id);
	assert.equal(result.moved, true, '正常那条要搬成功');
	assert.equal(result.count, 1, `只搬成 1 条（脏那条被拒），实际 ${result.count}`);
	assert.equal(result.incomplete, true, '整卡要标「没搬完」：调用方据此不许 finalize / 删卡（D6）');

	// D6 的**闸**（`reconcileForkCards`）：没搬完就不许 finalize，更不许碰回收站。
	// 这一条是「守卫存在」与「守卫生效」的分界：把 `moved.incomplete` 那个判断短路掉，这里会拿到
	// 一个带 `finalize` 键的返回值，而且 `trashCalls` 会 +1。
	trashCalls.length = 0;
	const reconciled = await hubForkMerge.reconcileForkCards(card.id);
	assert.ok(!('finalize' in reconciled), `没搬完就不许 finalize，实际 ${JSON.stringify(reconciled)}`);
	assert.deepEqual(trashCalls, [], `没搬完时一次都不许碰回收站，实际调了 ${trashCalls.length} 次`);

	assert.equal((await entriesOf('agent-parent', clean.taskId)).length, 1, '正常那条到了父卡（单条失败不阻断其它条）');
	assert.equal((await entriesOf('agent-parent', dirty.taskId)).length, 0, '脏那条不许落进父卡');
	assert.ok(existsSync(cardMd(card.id)), '卡还在（记忆没搬完就不许动卡）');
	assert.deepEqual(cardLifecycle(await cardOf(card.id)), before, '搬家不碰卡字段（D12）');
	assert.equal(md5('agent-parent'), parentCardMd5, '父卡正文还是不变');
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-fork-merge',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败：${failures.join('；')}` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
