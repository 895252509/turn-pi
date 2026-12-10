#!/usr/bin/env node
/**
 * 回归检查：临时卡生命周期（fork 任意父卡 + 合并回父卡，`docs/hub-card-fork-merge.md` A+B）。
 *
 *   node scripts/check-hub-fork-merge.mjs
 *
 * 守住的边界（改一条就在这里加一条）：
 *  ① `fork.from` 是任意已有卡：非 base 的 fork 落 `forkOf` / `ephemeral: true` / `forkTaskId`；
 *  ② `description` 必填（空串/空白 → `E_FORK`，报文说清它是「为什么 fork、只做哪一件事」）；
 *  ③ fork 深度限 1：临时卡再 fork → `E_AGENT_FORK_DEPTH`（HTTP 直调 `forkAgent` 也挡住）；
 *  ④ base → domain 仍是**新岗位**（不是临时卡）：`ephemeral:false` / `forkOf:null`，永不合并回 base；
 *  ⑤ 存活临时卡上限 5 → 第 6 张 `E_AGENT_FORK_LIMIT`（`maxAgents=50` 之外再加一道）；
 *  ⑥ done 收尾合并：最后一张任务收尾 → 父卡 journal 多一条带头的记忆，卡上写
 *     `mergedInto` / `mergedAt` / `mergedFrom` / `retired`，**父卡 `CARD.md` 字节不变**；
 *  ⑦ 幂等：同一条收尾再跑一遍，父卡 journal 还是 1 条、`mergedAt` 不变（级联取消会重复走到）；
 *  ⑧ cancelled 收尾也算合并，且标 `partial`（`mergedPartial` + 记忆 outcome=partial + 头里写 cancelled）；
 *  ⑨ 「最后一个任务」语义：卡上还有没落地的任务就不合，最后一个收尾时才合；
 *  ⑩ 级联取消（`cascade.ts`）走同一条合并路径（根任务被取消 → 子计划任务取消 → 合并）；
 *  ⑪ `hub_roster`：临时卡标「临时（fork of 父卡，N 分钟）」、已合并标「retired · 已合并 → 父卡」且**不隐藏**；
 *  ⑫ retired 卡派活 → `E_AGENT_RETIRED`，报文指向父卡；从 retired 卡 fork 同样拒绝。
 *
 * 用**真的** `agent-cards.ts` / `memory.ts`（`PI_RUNTIME_DIR` 指临时目录，卡与记忆都真落盘），
 * 只有会话注册表与工作区是假的：合并的「父卡正文不变」必须按真实文件字节核，假 deps 测不出来。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const agentCards = await import(join(root, 'server/agent/cards.ts'));

/* ------------------------------ 红线自证 ------------------------------ */

// 新能力一个都不能缺：缺了就当场报断言失败，而不是跑出一个「看起来红了」的 TypeError。
assert.equal(typeof agentCards.patchCardMeta, 'function', '缺少只改元数据的写入口 agent-cards.patchCardMeta');
assert.equal(typeof taskStore.HUB_LIMITS.maxEphemeral, 'number', '缺少存活临时卡上限 HUB_LIMITS.maxEphemeral');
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
	countAgents: async () => (await agentCards.listAgents()).filter((card) => card.kind !== 'environment').length,
	// 每张卡一个独立工作区：共享目录的写锁会把派活排成队列，那是另一件事（见 check-hub-plan-binding）。
	workspaceInfo: (id) => ({ id: id ?? 'ws', kind: 'dir', readonly: false, root: `/tmp/${id ?? 'ws'}` }),
	isGitWorkspace: async () => false,
	isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
	isApprovalPending: () => false,
	emit() {},
});

const caller = { sessionId: 'web-main', taskId: null, workspaceId: 'ws-main' };
const journalOf = (agentId) => hubMemory.readMemoryEntries(agentId);
const parentCardMd5 = md5('agent-parent');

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

await ok('⑤ 存活临时卡上限 5：第 6 张 → E_AGENT_FORK_LIMIT，报文让先合并', async () => {
	// ① 已经有 1 张（agent-docs-fix），再直接建 4 张凑满 5 张存活临时卡。
	const extra = [];
	for (let index = 1; index <= 4; index += 1) {
		extra.push(await agentCards.forkAgent('agent-parent', { name: `filler-${index}` }));
	}
	const live = (await agentCards.listAgents()).filter((card) => card.ephemeral && !card.retired);
	assert.equal(live.length, 5, `夹具：应有 5 张存活临时卡，实际 ${live.map((card) => card.id).join(',')}`);
	const error = await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ direct: true },
				{ goal: 'x', fork: { from: 'agent-parent', name: 'overflow', domain: 'docs', description: '第六张临时卡', prompt: 'p' } },
				{ ...caller, workspaceId: 'ws-fork-limit' },
			),
		'E_AGENT_FORK_LIMIT',
	);
	assert.match(error.message, /5/, error.message);
	assert.match(error.message, /合并回去/, error.message);
	// 腾出位置：退役 4 张凑数的（真实路径由合并写，这里只清夹具）。
	for (const card of extra) await agentCards.patchCardMeta(card.id, { retired: true });
});

/* ------------------------------ ⑥ done 收尾合并 ------------------------------ */

await ok('⑥ done 收尾：记忆 append 到父卡 + 写 mergedInto/mergedAt/mergedFrom + retired，父卡正文不变', async () => {
	const task = await taskStore.getTask(forkA.taskId);
	await taskStore.transition(task.id, 'reported', {
		result: { outcome: 'done', did: '改了 hub.md 的 fork 段', how: '只动那一段', pitfalls: [], tools: ['read', 'edit'], evidence: [] },
	});
	const reported = await taskStore.getTask(task.id);
	await hubClosing.memoryStep.run({ task: reported, step: 'memory', data: {}, setData: async () => {} });

	const card = await cardOf('agent-docs-fix');
	assert.ok(card?.mergedAt, 'mergedAt 是幂等锚点，必须落盘');
	assert.equal(card?.mergedInto, 'agent-parent');
	assert.equal(card?.mergedFrom, task.id, 'mergedFrom 记「哪一单的记忆合过来的」');
	assert.equal(card?.retired, true, '合并完标 retired');
	assert.equal(card?.mergedPartial, false, 'done 路径不是 partial');

	const entries = await journalOf('agent-parent');
	const merged = entries.filter((entry) => entry.taskId === task.id);
	assert.equal(merged.length, 1, `父卡 journal 应恰好 1 条，实际 ${merged.length}`);
	assert.match(merged[0].did, /^来自 agent-docs-fix（t-[0-9a-z-]+，工作 \d+ 分钟，done）/);
	assert.match(merged[0].did, /改了 hub\.md 的 fork 段/, '父卡要拿到真实的交卷内容');
	assert.equal(merged[0].agent, 'agent-parent', '记忆落在父卡');
	// 只 append、不改父卡正文：md5 必须和合并前一模一样。
	assert.equal(md5('agent-parent'), parentCardMd5, '父卡 CARD.md 不许变（只 append 记忆，不改正文）');
	console.log(`     父卡 CARD.md md5 ${parentCardMd5}（合并前后一致）；父卡 journal 新增 ${merged.length} 条：`);
	console.log(`     ${merged[0].did.split('\n')[0]}`);
});

/* ------------------------------ ⑦ 幂等 ------------------------------ */

await ok('⑦ 幂等：同一条收尾再跑一遍只合并一次（mergedAt 不变、记忆不重复）', async () => {
	const before = await cardOf('agent-docs-fix');
	const task = await taskStore.getTask(forkA.taskId);
	await hubClosing.memoryStep.run({ task, step: 'memory', data: {}, setData: async () => {} });
	// 级联取消 / 收尾重试会从取消路径再走一遍：同一个幂等锚点也要挡住。
	await hubSpawn.cancelTask(forkA.taskId, { sessionId: caller.sessionId });
	const after = await cardOf('agent-docs-fix');
	assert.equal(after?.mergedAt, before?.mergedAt, 'mergedAt 是幂等锚点：已有就跳过，不许刷新');
	const entries = (await journalOf('agent-parent')).filter((entry) => entry.taskId === forkA.taskId);
	assert.equal(entries.length, 1, `连续两次收尾只能合并一次，实际 ${entries.length} 条`);
	console.log(`     收尾两次 + 取消一次之后：mergedAt=${after?.mergedAt}，父卡 journal 里这单仍是 ${entries.length} 条`);
});

/* ------------------------------ ⑧ cancelled + partial ------------------------------ */

await ok('⑧ cancelled 收尾也算合并：标 partial（卡 + 记忆），幂等', async () => {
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

	const card = await cardOf('agent-docs-cancel');
	assert.equal(card?.retired, true, '取消也是收尾：临时卡要退役');
	assert.equal(card?.mergedPartial, true, '取消路径标 partial');
	assert.equal(card?.mergedInto, 'agent-parent');
	const entries = (await journalOf('agent-parent')).filter((entry) => entry.taskId === forked.taskId);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].outcome, 'partial', '记忆条目本身也是 partial');
	console.log(`     cancelled 合并：mergedPartial=${card?.mergedPartial}，outcome=${entries[0].outcome}`);
	console.log(`     ${entries[0].did.split('\n')[0]}`);
	assert.match(entries[0].did, /工作 \d+ 分钟，cancelled/, '头里要写清终态是 cancelled');
	// 幂等：再取消一次（终态幂等返回）不能多一条记忆。
	await hubSpawn.cancelTask(forked.taskId, { sessionId: caller.sessionId });
	assert.equal((await journalOf('agent-parent')).filter((entry) => entry.taskId === forked.taskId).length, 1);
});

/* ------------------------------ ⑨ 最后一个任务才合 ------------------------------ */

await ok('⑨ 卡上还有没落地的任务就先不合，最后一个收尾时才合', async () => {
	const card = await agentCards.forkAgent('agent-parent', { name: 'docs-two', description: '临时卡：两单' });
	const [first, second] = await Promise.all([
		taskStore.createTask({ goal: '第一单', agent: card.id, parent: { sessionId: caller.sessionId }, workspaceId: 'ws-two-1' }),
		taskStore.createTask({ goal: '第二单', agent: card.id, parent: { sessionId: caller.sessionId }, workspaceId: 'ws-two-2' }),
	]);
	await taskStore.transition(first.id, 'running', { sessionId: 's-two-1' });
	await taskStore.transition(second.id, 'running', { sessionId: 's-two-2' });
	await hubSpawn.cancelTask(first.id, { sessionId: caller.sessionId });
	const midway = await cardOf(card.id);
	assert.equal(midway?.retired, false, '还有一单没落地：现在合就会丢它的记忆');
	assert.equal((await journalOf('agent-parent')).filter((entry) => entry.taskId === first.id).length, 0);
	await hubSpawn.cancelTask(second.id, { sessionId: caller.sessionId });
	const done = await cardOf(card.id);
	assert.equal(done?.retired, true, '最后一个任务收尾时才合并');
	assert.equal((await journalOf('agent-parent')).filter((entry) => entry.taskId === second.id).length, 1);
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
	const merged = await cardOf(card.id);
	assert.equal(merged?.retired, true, '级联取消也是收尾：临时卡要合并 + 退役');
	assert.equal(merged?.mergedPartial, true);
	assert.equal((await journalOf('agent-parent')).filter((entry) => entry.taskId === child.id).length, 1);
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
});

/* ------------------------------ ⑫ retired 派活 ------------------------------ */

await ok('⑫ retired 卡派活 → E_AGENT_RETIRED，报文指向父卡；从 retired 卡 fork 也拒绝', async () => {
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
