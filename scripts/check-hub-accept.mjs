#!/usr/bin/env node
/**
 * 回归检查：交卷与验收（P4-1 / P4-2）。
 *
 *   node scripts/check-hub-accept.mjs
 *
 * 以前 `hub_report` 直接把任务写成 done：worker 自己说了算，主脑没有验收这一步。
 * 现在分开——交卷是 `reported`（可多次，最后一次为准），验收才进 closing → done。
 *
 * 锁七件事：
 *   1. 交卷落在 reported，不写记忆、结果仍进派活者收件箱；
 *   2. 重复交卷最后一次为准（result 被替换）；
 *   3. accept → done 并写一份记忆；重复 accept 幂等；exhausted 也能直接 accept；
 *   4. reject → running、rejects++、反馈真的投递给 worker；
 *   5. 非派活者不能验收（E_FORBIDDEN）；
 *   6. 不在 reported 的任务不能验收/打回（E_STATE）；
 *   7. 终态后的迟到交卷不改状态，标 late + 通知派活者。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-accept-'));
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_MCP = '0';
// 本脚本串行跑多单，收尾委托会临时起子任务；把并发上限抬高，别让夹具互相撞 E_LIMIT_LIVE。
process.env.PI_HUB_MAX_LIVE = '16';
mkdirSync(process.env.PI_RUNTIME_DIR, { recursive: true });

const hubAccept = await import(join(root, 'server/hub/accept.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubInbox = await import(join(root, 'server/hub/inbox.ts'));
const hubMemory = await import(join(root, 'server/hub/memory.ts'));
const hubPlans = await import(join(root, 'server/hub/plan-store.ts'));
const hubDecisions = await import(join(root, 'server/hub/decisions.ts'));

/** P3 显式清单：没有 rev 锁，单写者串行；夹具直接用 store 入口。 */
const updatePlan = (id, input) => hubPlans.updatePlan(id, input);
const closePlan = (id, input) => hubPlans.closePlan(id, input);

const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));
const hubClosing = await import(join(root, 'server/hub/closing.ts'));
const hubFlow = await import(join(root, 'server/hub/decisions-flow.ts'));
const hubTools = await import(join(root, 'server/hub-tools.ts'));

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
		console.error('     ', error instanceof Error ? error.message : String(error));
	}
}

const delivered = [];
const chats = new Map();
/** 打开会话的入参：验「重开的是同一个 sessionId」而不是新起一个。 */
const opened = [];
/** 模拟「班次会话已经不在内存里」（空闲回收 / 服务重启）：find 查不到，只能按 sessionId 从盘上重开。 */
const goneSessions = new Set();
/** 重开 / 拉回来的班次会话有没有挂上轮次钩（没挂 = 那一轮在跑但没人记账）。 */
const hooked = [];
/** 「投递永不结束」的会话：真实现里 deliver = 等模型跑完整轮，卡住是常事。 */
const stalled = new Set();
function fakeChat(sessionId) {
	const chat = {
		id: `hub:${sessionId}`,
		sessionId,
		busy: false,
		async prompt(text, mode) {
			delivered.push({ sessionId, text, mode });
		},
		async deliver(text) {
			delivered.push({ sessionId, text, mode: 'deliver' });
			if (stalled.has(sessionId)) return new Promise(() => {});
		},
		async abort() {},
		setHubLocked() {},
		setAwaitingDecision() {},
	};
	chats.set(sessionId, chat);
	return chat;
}

const archivedAccept = [];
hubContracts.initHub({
	registry: {
		start: async () => fakeChat('s-fake'),
		// 重开要按**原 sessionId** 从盘上捞：打回续跑走的就是这条路，不能偷偷起新会话。
		async open(options) {
			opened.push(options.sessionId);
			const existing = chats.get(options.sessionId);
			if (existing && !goneSessions.has(options.sessionId)) return existing;
			// 真被回收过：重开拿到的是新对象（真实现里是从盘上 Session.create 出来的）。
			chats.delete(options.sessionId);
			return fakeChat(options.sessionId);
		},
		find: (key) => (goneSessions.has(key) ? undefined : chats.get(key) ?? fakeChat(key)),
	},
	wire() {},
	readCard: async () => ({ id: 'agent-accept', kind: 'domain', tools: ['read'] }),
	listCards: async () => [],
	forkCard: async () => ({ id: 'agent-x', kind: 'domain', tools: [] }),
	countAgents: async () => 1,
	attachTaskSession: (task, chat) => {
		hooked.push({ taskId: task.id, sessionId: chat.sessionId });
	},
	// verify / evidence 步骤要在目录里跑：给一个能解析相关路径的 root（顺便锁住「找不到目录」的兜底）。
	workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false, root: dir }),
	isWriteTool: () => false,
	isApprovalPending: () => false,
	archiveSession: async (sessionId) => {
		archivedAccept.push(sessionId);
		return { sessionId, archived: true };
	},
	emit() {},
});

const parent = { sessionId: 'web-accept-parent', taskId: null };

async function runningTask(goal, sessionId) {
	const task = await hubStore.createTask({ goal, agent: 'agent-accept', parent });
	await hubStore.transition(task.id, 'running', { sessionId });
	fakeChat(sessionId);
	return hubStore.getTask(task.id);
}

async function memoryCount(taskId) {
	return (await hubMemory.readMemoryEntries('agent-accept')).filter((entry) => entry.taskId === taskId).length;
}

await ok('交卷 → reported：不写记忆，结果进派活者收件箱', async () => {
	const task = await runningTask('交卷', 's-accept-1');
	const result = await hubSpawn.reportTask(
		{ outcome: 'done', did: '写完了', how: '先读再写', tools: ['read'], evidence: [{ kind: 'file', ref: 'a.ts' }] },
		{ sessionId: 's-accept-1', taskId: task.id },
	);
	assert.equal(result.status, 'reported');
	const reported = await hubStore.getTask(task.id);
	assert.equal(reported.status, 'reported');
	assert.equal(reported.result.did, '写完了');
	assert.equal(await memoryCount(task.id), 0, '交卷不写记忆');
	const inbox = await hubInbox.drainInbox('web-accept-parent');
	assert.ok(inbox.some((entry) => entry.taskId === task.id), '报告仍要进收件箱');
});

await ok('重复交卷：最后一次为准', async () => {
	const task = await runningTask('再交一次', 's-accept-2');
	await hubSpawn.reportTask({ outcome: 'partial', did: '第一版' }, { sessionId: 's-accept-2', taskId: task.id });
	await hubSpawn.reportTask({ outcome: 'done', did: '第二版' }, { sessionId: 's-accept-2', taskId: task.id });
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'reported');
	assert.equal(after.result.did, '第二版', '最后一次为准');
});

await ok('accept→done：服务端单写者把 lessons 落进 experience.jsonl，重复验收幂等', async () => {
	const task = await runningTask('验收', 's-accept-3');
	await hubSpawn.reportTask(
		{ outcome: 'done', did: '做完了', how: '按计划', lessons: ['经验 A', '经验 B'] },
		{ sessionId: 's-accept-3', taskId: task.id },
	);
	const accepted = await hubAccept.acceptTask(task.id, { sessionId: 'web-accept-parent' });
	assert.equal(accepted.status, 'done');
	const entries = (await hubMemory.readMemoryEntries('agent-accept')).filter((entry) => entry.taskId === task.id);
	assert.equal(entries.length, 2, '验收通过后按 lessons 落账两条');
	assert.deepEqual(entries.map((entry) => entry.index).sort(), [0, 1], 'index 0..n-1');
	assert.deepEqual(entries.map((entry) => entry.text).sort(), ['经验 A', '经验 B'].sort());
	assert.equal(entries.every((entry) => entry.outcome === 'done'), true);
	assert.equal(entries.every((entry) => !Object.hasOwn(entry, 'principal')), true, '账本不加 principal');
	const again = await hubAccept.acceptTask(task.id, { sessionId: 'web-accept-parent' });
	assert.equal(again.status, 'done');
	assert.equal(await memoryCount(task.id), 2, '重复验收不写第二份');
});

await ok('accept：legacy-exhausted（迁移别名）也能直接验收并跑完收尾', async () => {
	// P1：exhausted 情形已删；预算账的迁移别名 `waitingFor.reason='legacy-exhausted'` 仍可直接验收
	//（fold.owes(task,'budget') 的同义判定），不该逼人先去处理一张已经不存在的预算卡。
	const task = await runningTask('烧完后验收', 's-accept-exhausted');
	await hubStore.patchTask(task.id, {
		result: { outcome: 'done', did: '稿子已经在这', how: 'h', pitfalls: [], tools: [], evidence: [] },
	});
	await hubStore.transition(task.id, 'waiting', { waitingFor: { by: 'main', action: 'decide', reason: 'legacy-exhausted' } });
	const accepted = await hubAccept.acceptTask(task.id, { sessionId: 'web-accept-parent' });
	assert.equal(accepted.status, 'done');
	assert.equal(await memoryCount(task.id), 1, '验收照样写记忆');
	// 还是不让别的人验收。
	const other = await runningTask('别人的任务', 's-accept-exhausted-2');
	await hubStore.transition(other.id, 'waiting', { waitingFor: { by: 'main', action: 'decide', reason: 'legacy-exhausted' } });
	await assert.rejects(() => hubAccept.acceptTask(other.id, { sessionId: 'web-someone-else' }), /只有这个任务的直接派发会话/);
});

await ok('reject：回 running、rejects++、反馈投递给 worker', async () => {
	const task = await runningTask('打回', 's-accept-4');
	await hubSpawn.reportTask({ outcome: 'done', did: '第一版', lessons: ['不该落账'] }, { sessionId: 's-accept-4', taskId: task.id });
	const rejected = await hubAccept.rejectTask(task.id, { sessionId: 'web-accept-parent' }, '测试没跑，补上再交');
	assert.equal(rejected.status, 'running');
	assert.equal(rejected.rejects, 1);
	assert.equal(rejected.resultFresh, false, '打回后旧报告不再是本轮有效交卷');
	assert.equal(rejected.result, null, '打回清掉上一版稿子');
	assert.equal(await memoryCount(task.id), 0, 'reject 打回的稿子不进经验账本');
	const feedback = delivered.filter((item) => item.sessionId === 's-accept-4').at(-1);
	assert.ok(feedback, '反馈要发出去');
	assert.match(feedback.text, /测试没跑/);
	assert.match(feedback.text, /hub_report/);
});

await ok('打回续跑：回 running，feedback 回原班次会话（会话不在内存就按原 sessionId 重开）', async () => {
	// 这一条钉的是「打回 = 同一会话继续」，不是「主脑重派一单、新班次 checkout 回原分支」。
	// 打回只对 reported 的任务有效：一旦 accept 就进收尾、会话解锁回收，需改就只能重派——
	// 所以流程纪律是「开发单在审核通过前不要 accept」（docs/known-issues.md「清理 / 取消级联 / 会话归档 / 暂停矩阵 / 主脑工作模式 / playbook」）。

	// ① 会话还在内存（交卷后常态：班次会话是 hubLocked，sweeper 不动它）
	const live = await runningTask('打回后续跑（会话还在）', 's-accept-resume-live');
	await hubSpawn.reportTask({ outcome: 'done', did: '第一版' }, { sessionId: 's-accept-resume-live', taskId: live.id });
	const rejected = await hubAccept.rejectTask(live.id, { sessionId: 'web-accept-parent' }, '判据 3 没跑：node scripts/x.mjs');
	assert.equal(rejected.status, 'running', '打回后回 running');
	assert.equal(rejected.rejects, 1);
	assert.equal(rejected.sessionId, 's-accept-resume-live', '会话不换：还是同一个班次会话');
	assert.equal((await memoryCount(live.id)), 0, '打回的稿子不进记忆');
	const liveFeedback = delivered.filter((item) => item.sessionId === 's-accept-resume-live').at(-1);
	assert.ok(liveFeedback, '反馈要投进原会话');
	// 投递方式：有 `deliver` 就走它（hubLocked 的班次会话靠它送进去），否则 prompt / steer。
	assert.ok(['deliver', 'prompt'].includes(liveFeedback.mode), `反馈要主动送达：${liveFeedback.mode}`);
	assert.match(liveFeedback.text, /判据 3 没跑/, liveFeedback.text);

	// ② 会话已经不在内存（空闲回收 / 服务重启）：按原 sessionId 重开，不新起一个
	const cold = await runningTask('打回后续跑（会话已回收）', 's-accept-resume-cold');
	await hubSpawn.reportTask({ outcome: 'done', did: '第一版' }, { sessionId: 's-accept-resume-cold', taskId: cold.id });
	goneSessions.add('s-accept-resume-cold');
	const beforeOpen = opened.length;
	const reopened = await hubAccept.rejectTask(cold.id, { sessionId: 'web-accept-parent' }, '重开同一个会话继续改');
	assert.equal(reopened.status, 'running');
	assert.equal(reopened.sessionId, 's-accept-resume-cold', '重开后任务还挂同一个会话');
	assert.deepEqual(opened.slice(beforeOpen), ['s-accept-resume-cold'], '按原 sessionId 重开，不是新建会话');
	assert.ok(
		hooked.some((item) => item.taskId === cold.id && item.sessionId === 's-accept-resume-cold'),
		'重开的会话要挂回轮次钩（否则接着跑的那一轮没人记 activeMs）',
	);
	const coldFeedback = delivered.filter((item) => item.sessionId === 's-accept-resume-cold').at(-1);
	assert.ok(coldFeedback, '重开的会话也要收到反馈');
	assert.match(coldFeedback.text, /重开同一个会话继续改/, coldFeedback.text);

	// ③ 打回不是死胡同：同一会话交卷 → 再打回，状态真的能往前走（rejects 累加）
	const again = await hubSpawn.reportTask(
		{ outcome: 'done', did: '第二版' },
		{ sessionId: 's-accept-resume-cold', taskId: cold.id },
	);
	assert.equal(again.status, 'reported', '打回后同一会话还能再交卷');
	const rejected2 = await hubAccept.rejectTask(cold.id, { sessionId: 'web-accept-parent' }, '还差一点');
	assert.equal(rejected2.status, 'running');
	assert.equal(rejected2.rejects, 2, 'rejects 累加（上限才拦）');
});

await ok('返工轮次：旧报告不得误落账；打回后真交卷仍按最新结果落账', async () => {
	// 旧日志/旧代码形状：reported（带旧 lessons）→ started（rejects=1，未清 result）→ failed。
	// 旧 result 还在（审计事实），但它不属于这一轮；failed 终态不能把旧报告落进经验账本。
	const stale = await runningTask('旧报告不能误落账', 's-accept-stale');
	await hubSpawn.reportTask(
		{ outcome: 'done', did: '旧结论', lessons: ['旧经验不该落账'] },
		{ sessionId: 's-accept-stale', taskId: stale.id },
	);
	await hubStore.transition(stale.id, 'running', { error: null, rejects: 1 });
	const rework = await hubStore.getTask(stale.id);
	assert.equal(rework.status, 'running');
	assert.equal(rework.result?.did, '旧结论', '旧报告仍作为事实保留（供回放/审计）');
	assert.equal(rework.resultFresh, false, '但按事件先后已不是本轮有效交卷');
	await hubStore.transition(stale.id, 'failed', { error: '返工失败' });
	assert.equal(await memoryCount(stale.id), 0, '返工旧报告不得在 failed 终态误落账');

	// 新任务走真实 reject：旧稿清空；后续真交卷（rejects 仍为 1）有效，只落新经验。
	const live = await runningTask('打回后真交卷', 's-accept-reject-fresh');
	await hubSpawn.reportTask(
		{ outcome: 'done', did: '第一版', lessons: ['旧经验不该落账'] },
		{ sessionId: 's-accept-reject-fresh', taskId: live.id },
	);
	const rejected = await hubAccept.rejectTask(live.id, { sessionId: 'web-accept-parent' }, '重做一版');
	assert.equal(rejected.rejects, 1);
	assert.equal(rejected.result, null);
	assert.equal(rejected.resultFresh, false);
	const again = await hubSpawn.reportTask(
		{ outcome: 'done', did: '第二版', lessons: ['新经验'] },
		{ sessionId: 's-accept-reject-fresh', taskId: live.id },
	);
	assert.equal(again.status, 'reported');
	const fresh = await hubStore.getTask(live.id);
	assert.equal(fresh.resultFresh, true, '后续真交卷有效（不能只看 rejects>0）');
	assert.equal(fresh.result?.did, '第二版');
	assert.equal(fresh.rejects, 1, '打回计数保留');
	const accepted = await hubAccept.acceptTask(live.id, { sessionId: 'web-accept-parent' });
	assert.equal(accepted.status, 'done');
	const entries = (await hubMemory.readMemoryEntries('agent-accept')).filter((entry) => entry.taskId === live.id);
	assert.deepEqual(entries.map((entry) => entry.text), ['新经验'], '只落最新一轮真报告的 lessons');
});

await ok('投递不拖住主脑：deliver 永不 resolve 时 rejectTask 立即返回，任务已在 running', async () => {
	// `chat.deliver` / `chat.prompt` 的 Promise 要等模型把这一整轮（含所有工具调用）跑完才 resolve。
	// 主脑 await 它 = 自己的 tool call 挂住几分钟（用户看到的就是「打回没反应」）。
	// 投递的语义是「叫一声」，不是「等它干完」：状态已经落库，活由 worker 自己汇报。
	const task = await runningTask('投递卡住的打回', 's-accept-stalled');
	await hubSpawn.reportTask({ outcome: 'done', did: '第一版' }, { sessionId: 's-accept-stalled', taskId: task.id });
	stalled.add('s-accept-stalled');
	let timer;
	try {
		const started = Date.now();
		const timeout = new Promise((resolve) => {
			timer = setTimeout(() => resolve('TIMEOUT'), 100);
		});
		const result = await Promise.race([
			hubAccept.rejectTask(task.id, { sessionId: 'web-accept-parent' }, '补上测试再交'),
			timeout,
		]);
		assert.notEqual(
			result,
			'TIMEOUT',
			`rejectTask 被投递拖住了（>${Date.now() - started}ms 没返回）：投递不要 await，走 deliverInBackground`,
		);
		assert.equal(result.status, 'running', '返回时任务已经在 running');
		assert.equal((await hubStore.getTask(task.id)).status, 'running', '状态是落库的，不靠投递成功');
		const feedback = delivered.filter((item) => item.sessionId === 's-accept-stalled').at(-1);
		assert.ok(feedback, '投递本身照发（只是不等它）');
		assert.match(feedback.text, /补上测试再交/);
	} finally {
		clearTimeout(timer);
		stalled.delete('s-accept-stalled');
	}
});

await ok('子任务交卷被验收后，父任务从「等执行者」里放出来继续收尾', async () => {
	// 父任务在收尾，merge 冲突选了「起解冲突任务」：等一个子任务。
	const parentTask = await hubStore.createTask({ goal: '父任务收尾', agent: 'agent-accept', parent });
	await hubStore.transition(parentTask.id, 'running', { sessionId: 's-parent-flow' });
	await hubStore.transition(parentTask.id, 'reported', {
		result: { outcome: 'done', did: '父稿', how: 'h', pitfalls: [], tools: [], evidence: [] },
	});
	// 子任务：同一个派活者。
	const child = await hubStore.createTask({
		goal: '解冲突：README.md',
		agent: 'agent-accept',
		parent: { sessionId: 'web-accept-parent', taskId: parentTask.id },
	});
	await hubStore.transition(child.id, 'running', { sessionId: 's-child-flow' });
	// P1：等子任务 = `closing` 标记 + `waitingFor{by:'worker',action:'decide',ref:子任务,reason:'closing:<步骤>'}`。
	await hubStore.transition(parentTask.id, 'closing', {});
	await hubStore.transition(parentTask.id, 'waiting', {
		waitingFor: { by: 'worker', action: 'decide', ref: child.id, reason: 'closing:merge' },
	});

	await hubSpawn.reportTask({ outcome: 'done', did: '冲突解决了' }, { sessionId: 's-child-flow', taskId: child.id });
	await hubAccept.acceptTask(child.id, { sessionId: 'web-accept-parent' });

	const parentAfter = await hubStore.getTask(parentTask.id);
	assert.equal(child.id, child.id);
	assert.equal(parentAfter.status, 'done', '父任务应该接着跑完收尾');
	assert.equal(parentAfter.waitingFor, null);
});

await ok('重复验收不越过等待：等子任务只认指定子已验收，错子/未验/重复验收不跑步骤不归档不落经验', async () => {
	const parentTask = await hubStore.createTask({ goal: '父任务等子', agent: 'agent-accept', parent });
	await hubStore.transition(parentTask.id, 'running', { sessionId: 's-parent-wait' });
	await hubSpawn.reportTask(
		{ outcome: 'done', did: '父稿', lessons: ['不该提前落账'] },
		{ sessionId: 's-parent-wait', taskId: parentTask.id },
	);
	const makeChild = async (goal, sessionId) => {
		const child = await hubStore.createTask({
			goal,
			agent: 'agent-accept',
			parent: { sessionId: 'web-accept-parent', taskId: parentTask.id },
		});
		await hubStore.transition(child.id, 'running', { sessionId });
		await hubSpawn.reportTask({ outcome: 'done', did: `${goal} 交卷` }, { sessionId, taskId: child.id });
		return child;
	};
	const child = await makeChild('指定子任务', 's-child-wait');
	const otherChild = await makeChild('错子任务', 's-child-other');

	// 用真实现场造「父任务收尾等指定子任务」：waiting 事件 + reason closing:<步骤>。
	await hubStore.transition(parentTask.id, 'closing', {});
	await hubStore.transition(parentTask.id, 'waiting', {
		waitingFor: { by: 'worker', action: 'decide', ref: child.id, reason: 'closing:merge' },
	});
	const beforeParent = await hubStore.getTask(parentTask.id);
	const beforeEvents = (await hubStore.getTaskEvents(parentTask.id)).length;
	const beforeArchived = archivedAccept.length;
	const beforeMemory = await memoryCount(parentTask.id);

	// 子任务还只是 reported（未验收）→ 直接派发者重复 accept 父任务必须保持等待且零副作用。
	// 真实工具入口：等子任务时 hub_send 不能清等待/丢报告，hub_accept 也不能越过等待推进。
	const parentTools = hubTools.createHubTools({ sessionId: 'web-accept-parent', cardKind: 'orchestrator' });
	const toolSendError = await parentTools
		.find((tool) => tool.name === 'hub_send')
		.execute('send-while-child', { task: parentTask.id, text: 'progress?' })
		.then(() => null)
		.catch((error) => error);
	assert.equal(toolSendError?.code, 'E_STATE', '收尾等子任务不能被 hub_send 清除');
	assert.deepEqual((await hubStore.getTask(parentTask.id)).waitingFor, beforeParent.waitingFor, 'send 后等待语义不变');
	assert.equal((await hubStore.getTask(parentTask.id)).result?.did, '父稿', 'send 不能清掉原报告');
	const toolAcceptText = (await parentTools
		.find((tool) => tool.name === 'hub_accept')
		.execute('accept-while-child', { task: parentTask.id, decision: 'accept' })).content[0].text;
	assert.match(toolAcceptText, /waiting/, '工具回执如实说还在等');
	const repeated = await hubAccept.acceptTask(parentTask.id, { sessionId: 'web-accept-parent' });
	assert.equal(repeated.status, 'waiting', '未验子任务不能放行父任务');
	assert.deepEqual((await hubStore.getTask(parentTask.id)).waitingFor, beforeParent.waitingFor, '等待语义不被覆盖');
	assert.equal((await hubStore.getTaskEvents(parentTask.id)).length, beforeEvents, '重复验收不写任务事件');
	assert.equal(archivedAccept.length, beforeArchived, '不归档');
	assert.equal(await memoryCount(parentTask.id), beforeMemory, '不落经验');

	// 只验收了另一个子任务（错子）→ 仍不能放行父任务。
	await hubAccept.acceptTask(otherChild.id, { sessionId: 'web-accept-parent' });
	const afterWrong = await hubStore.getTask(parentTask.id);
	assert.equal(afterWrong.status, 'waiting', '错子完成验收不能解除父任务等待');
	assert.equal(afterWrong.waitingFor?.ref, child.id);
	assert.equal((await hubStore.getTaskEvents(parentTask.id)).length, beforeEvents);
	await hubAccept.acceptTask(parentTask.id, { sessionId: 'web-accept-parent' });
	assert.equal((await hubStore.getTask(parentTask.id)).status, 'waiting');

	// 指定的那个子任务完成验收 → 父任务解除一次并落地。
	const childDone = await hubAccept.acceptTask(child.id, { sessionId: 'web-accept-parent' });
	assert.equal(childDone.status, 'done');
	const parentDone = await hubStore.getTask(parentTask.id);
	assert.equal(parentDone.status, 'done', '指定子任务完成验收才解除父任务');
	assert.equal(parentDone.waitingFor, null);
	const entriesAfterRelease = await memoryCount(parentTask.id);
	assert.equal(entriesAfterRelease, 1, '正常解除后父任务经验只落一次');
	const eventsAfterRelease = (await hubStore.getTaskEvents(parentTask.id)).length;
	const archivedAfterRelease = archivedAccept.length;
	assert.ok(archivedAfterRelease > beforeArchived, '正常解除归档一次');

	// 落地后重复验收幂等：不再推进/归档/写经验。
	await hubAccept.acceptTask(parentTask.id, { sessionId: 'web-accept-parent' });
	await hubAccept.acceptTask(child.id, { sessionId: 'web-accept-parent' });
	assert.equal((await hubStore.getTaskEvents(parentTask.id)).length, eventsAfterRelease);
	assert.equal(archivedAccept.length, archivedAfterRelease);
	assert.equal(await memoryCount(parentTask.id), entriesAfterRelease);
});

await ok('重复验收不越过等待：等决策批次时保持等待，只有对应批次答完并按绑定步骤解除一次', async () => {
	let verifyRuns = 0;
	let mergeRuns = 0;
	const steps = [
		{
			name: 'verify',
			async run(ctx) {
				verifyRuns += 1;
				if (ctx.answer?.optionIds?.[0] === 'abandon') return { kind: 'failed', error: 'verify 误吃 merge 答案' };
				return { kind: 'done' };
			},
		},
		{
			name: 'merge',
			async run(ctx) {
				mergeRuns += 1;
				if (!ctx.answer) {
					return {
						kind: 'needs-decision',
						question: '合并冲突',
						options: [{ id: 'abandon', label: '放弃合并（保树）' }, { id: 'manual', label: '人工' }],
					};
				}
				if (ctx.answer.optionIds[0] === 'abandon') return { kind: 'done', data: { merge: 'skipped' } };
				return { kind: 'blocked', reason: 'merge 人工' };
			},
		},
	];
	const task = await runningTask('等决策重复验收', 's-accept-decision-wait');
	await hubSpawn.reportTask(
		{ outcome: 'done', did: '等决策稿', lessons: ['不该提前落账'] },
		{ sessionId: 's-accept-decision-wait', taskId: task.id },
	);
	hubClosing.setClosingSteps(() => steps);
	try {
		const waiting = await hubClosing.runClosing(task.id);
		assert.equal(waiting.status, 'waiting');
		const batchId = waiting.waitingFor.ref;
		const eventsBefore = (await hubStore.getTaskEvents(task.id)).length;
		const archivedBefore = archivedAccept.length;
		// 未答的卡：重复验收被拦住，且无任何副作用。
		const blockedAccept = await hubAccept.acceptTask(task.id, { sessionId: 'web-accept-parent' }).then(() => null).catch((error) => error);
		assert.equal(blockedAccept?.code, 'E_STATE', '未答决策拦住重复验收');
		assert.equal((await hubStore.getTask(task.id)).status, 'waiting');
		assert.equal((await hubStore.getTaskEvents(task.id)).length, eventsBefore);
		assert.equal(archivedAccept.length, archivedBefore);
		assert.equal(await memoryCount(task.id), 0);

		// 对应批次答完：只解除一次并读对应步骤（abandon 给 merge，不给 verify）。
		const [request] = await hubDecisions.batchRequests(batchId);
		await hubFlow.answerDecisions({ ids: [request.id], optionIds: ['abandon'] }, { sessionId: 'web-accept-parent', kind: 'agent' });
		const done = await hubStore.getTask(task.id);
		assert.equal(done.status, 'done');
		assert.equal(done.waitingFor, null);
		assert.equal(verifyRuns, 2, 'verify 重放一次且没拿答案');
		assert.equal(mergeRuns, 2, 'merge 首问 + 带答案重跑');
		assert.equal(await memoryCount(task.id), 1, '正常解除只落一次经验');
		const eventsAfter = (await hubStore.getTaskEvents(task.id)).length;
		const archivedAfter = archivedAccept.length;
		await hubAccept.acceptTask(task.id, { sessionId: 'web-accept-parent' });
		assert.equal((await hubStore.getTaskEvents(task.id)).length, eventsAfter, '完成后重复验收幂等');
		assert.equal(archivedAccept.length, archivedAfter);
		assert.equal(await memoryCount(task.id), 1);
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}
});

await ok('重复验收不越过等待：已答批次但绑定步骤不明时 accept 仍保持等待、不消费答案', async () => {
	let ran = 0;
	const task = await runningTask('边界不明等待', 's-accept-unknown-step');
	await hubSpawn.reportTask(
		{ outcome: 'done', did: '稿', lessons: ['不该落账'] },
		{ sessionId: 's-accept-unknown-step', taskId: task.id },
	);
	// closing 事件 stage 是任务阶段 develop，不是任何收尾步骤 → 绑定不明。
	await hubStore.transition(task.id, 'closing', {});
	const asked = await hubDecisions.askBatch(
		{ to: 'parent', questions: [{ question: '怎么处理？', options: [{ id: 'abandon', label: '放弃' }] }] },
		{ sessionId: `s-${task.id}`, taskId: task.id, agent: task.agent, depth: task.depth, parentSessionId: 'web-accept-parent' },
	);
	await hubStore.transition(task.id, 'waiting', { waitingFor: { by: 'main', action: 'answer', ref: asked.batchId } });
	await hubFlow.answerDecisions({ ids: [asked.requests[0].id], optionIds: ['abandon'] }, { sessionId: 'web-accept-parent', kind: 'agent' });
	const before = await hubStore.getTask(task.id);
	const eventsBefore = (await hubStore.getTaskEvents(task.id)).length;
	hubClosing.setClosingSteps(() => [
		{
			name: 'freeze',
			async run() {
				ran += 1;
				return { kind: 'done' };
			},
		},
	]);
	try {
		const after = await hubAccept.acceptTask(task.id, { sessionId: 'web-accept-parent' });
		assert.equal(after.status, 'waiting', '绑定不明时重复 accept 不能解除');
		assert.deepEqual(after.waitingFor, before.waitingFor, '等待保持原样');
		assert.equal(ran, 0, '不能跑任何步骤');
		assert.equal((await hubStore.getTaskEvents(task.id)).length, eventsBefore, '不写任务事件');
		assert.equal(await memoryCount(task.id), 0, '不写经验');
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}
});

await ok('父任务有未答子决策时不能 report / 被 accept（报错列出待答项）', async () => {
	const parentTask = await runningTask('父任务待子决策', 's-parent-pending');
	const child = await hubStore.createTask({
		goal: '子任务提问',
		agent: 'agent-accept',
		parent: { sessionId: 'web-accept-parent', taskId: parentTask.id },
	});
	await hubStore.transition(child.id, 'running', { sessionId: 's-child-pending' });
	const asked = await hubDecisions.askBatch(
		{ to: 'parent', questions: [{ question: '子决策问题' }] },
		{ sessionId: 's-child-pending', taskId: child.id, agent: child.agent, depth: child.depth, parentSessionId: 'web-accept-parent' },
	);
	await hubStore.transition(child.id, 'waiting', {
		waitingFor: { by: 'main', action: 'answer', ref: asked.batchId },
	});
	const reportError = await hubSpawn
		.reportTask({ outcome: 'done', did: '父想交卷' }, { sessionId: 's-parent-pending', taskId: parentTask.id })
		.then(() => null)
		.catch((error) => error);
	assert.equal(reportError?.code, 'E_STATE');
	assert.match(reportError.message, new RegExp(asked.requests[0].id), '要列出待答项 id');
	assert.equal((await hubStore.getTask(parentTask.id)).status, 'running', '被拒的 report 不改状态');

	// accept 前置：父任务已经 reported，但子决策仍未答 → 拒绝验收。
	await hubStore.transition(child.id, 'cancelled', { error: null });
	await hubSpawn.reportTask({ outcome: 'done', did: '父已交卷' }, { sessionId: 's-parent-pending', taskId: parentTask.id });
	const child2 = await hubStore.createTask({
		goal: '子任务提问 2',
		agent: 'agent-accept',
		parent: { sessionId: 'web-accept-parent', taskId: parentTask.id },
	});
	await hubStore.transition(child2.id, 'running', { sessionId: 's-child-pending-2' });
	const asked2 = await hubDecisions.askBatch(
		{ to: 'parent', questions: [{ question: '子决策问题 2' }] },
		{ sessionId: 's-child-pending-2', taskId: child2.id, agent: child2.agent, depth: child2.depth, parentSessionId: 'web-accept-parent' },
	);
	await hubStore.transition(child2.id, 'waiting', {
		waitingFor: { by: 'main', action: 'answer', ref: asked2.batchId },
	});
	const acceptError = await hubAccept.acceptTask(parentTask.id, { sessionId: 'web-accept-parent' }).then(() => null).catch((error) => error);
	assert.equal(acceptError?.code, 'E_STATE');
	assert.match(acceptError.message, new RegExp(asked2.requests[0].id), 'accept 也要列出待答项');
	// 子任务取消后（不再 waiting）验收放行。
	await hubStore.transition(child2.id, 'cancelled', { error: null });
	assert.equal((await hubAccept.acceptTask(parentTask.id, { sessionId: 'web-accept-parent' })).status, 'done');
});

await ok('lessons 落账：failed 终态写、blocked/cancelled 不写', async () => {
	const failed = await runningTask('失败收尾', 's-accept-failed');
	const failedResult = await hubSpawn.reportTask(
		{ outcome: 'failed', did: '没做成', how: '试了 A', lessons: ['失败经验'] },
		{ sessionId: 's-accept-failed', taskId: failed.id },
	);
	assert.equal(failedResult.status, 'failed');
	const failedEntries = (await hubMemory.readMemoryEntries('agent-accept')).filter((entry) => entry.taskId === failed.id);
	assert.equal(failedEntries.length, 1, 'failed 终态要落账 lessons');
	assert.equal(failedEntries[0].outcome, 'failed');
	assert.equal(failedEntries[0].text, '失败经验');

	const blocked = await runningTask('阻塞等决定', 's-accept-blocked');
	const blockedResult = await hubSpawn.reportTask(
		{ outcome: 'blocked', did: '等决定', lessons: ['阻塞不是终态'] },
		{ sessionId: 's-accept-blocked', taskId: blocked.id },
	);
	assert.equal(blockedResult.status, 'waiting');
	assert.equal(await memoryCount(blocked.id), 0, 'blocked 不是终态不写');
	// 后续直接取消也不写。
	await hubSpawn.cancelTask(blocked.id, { sessionId: 'web-accept-parent' });
	assert.equal(await memoryCount(blocked.id), 0, 'cancelled 不写 lessons');

	const cancelled = await runningTask('取消', 's-accept-cancelled');
	await hubSpawn.reportTask(
		{ outcome: 'done', did: '交卷后取消', lessons: ['取消不写'] },
		{ sessionId: 's-accept-cancelled', taskId: cancelled.id },
	);
	await hubSpawn.cancelTask(cancelled.id, { sessionId: 'web-accept-parent' });
	assert.equal(await memoryCount(cancelled.id), 0, 'reported 后取消也不写');
});

await ok('非直接派发会话不能验收', async () => {
	const task = await runningTask('越权', 's-accept-5');
	await hubSpawn.reportTask({ outcome: 'done', did: 'x' }, { sessionId: 's-accept-5', taskId: task.id });
	await assert.rejects(() => hubAccept.acceptTask(task.id, { sessionId: 'web-someone-else' }), /只有这个任务的直接派发会话/);
});

await ok('验收授权：A 主脑派 B、B 派 C，只能直接派发会话验收；跨级/跨会话/自验拒绝且无副作用', async () => {
	const snap = (t) => ({ status: t.status, rejects: t.rejects, result: t.result, history: t.history.length });
	const sessionA = 'web-a-main';
	const sessionB = 's-b-worker';
	const sessionC = 's-c-worker';
	const callerA = { sessionId: sessionA, kind: 'main' };
	const callerB = { sessionId: sessionB, kind: 'worker', taskId: null };
	const callerOtherMain = { sessionId: 'web-other-main', kind: 'main' };
	const callerSameCardOther = { sessionId: 's-b-same-card-other', kind: 'worker' };

	// A（主脑会话 web-a-main）派 B；B（worker 会话 s-b-worker）派 C；两单都已交卷等验收。
	const taskB = await hubStore.createTask({ goal: 'B：主脑派的任务', agent: 'agent-accept', parent: { sessionId: sessionA, taskId: null } });
	await hubStore.transition(taskB.id, 'running', { sessionId: sessionB });
	await hubSpawn.reportTask({ outcome: 'done', did: 'B 交卷', lessons: ['B 经验'] }, { sessionId: sessionB, taskId: taskB.id });
	const taskC = await hubStore.createTask({ goal: 'C：B 派的任务', agent: 'agent-accept', parent: { sessionId: sessionB, taskId: taskB.id } });
	await hubStore.transition(taskC.id, 'running', { sessionId: sessionC });
	await hubSpawn.reportTask({ outcome: 'done', did: 'C 交卷', lessons: ['C 经验'] }, { sessionId: sessionC, taskId: taskC.id });

	const beforeB = snap(await hubStore.getTask(taskB.id));
	const beforeC = snap(await hubStore.getTask(taskC.id));
	const deliveredBefore = delivered.length;

	// 越级：A 不能验 C（accept / reject 两条入口都拒，且 C 无副作用）。
	for (const attempt of [
		() => hubAccept.acceptTask(taskC.id, callerA),
		() => hubAccept.rejectTask(taskC.id, callerA, '越级打回'),
	]) {
		await assert.rejects(attempt, /只有这个任务的直接派发会话/);
	}
	// 跨会话：另一主脑 / 同卡不同会话不能验 B（两条入口都拒）。
	for (const caller of [callerOtherMain, callerSameCardOther]) {
		for (const attempt of [
			() => hubAccept.acceptTask(taskB.id, caller),
			() => hubAccept.rejectTask(taskB.id, caller, '跨会话打回'),
		]) {
			await assert.rejects(attempt, /只有这个任务的直接派发会话/);
		}
	}
	// 自己不能验自己：执行 B 的 worker 会话不能验收 B（两条入口都拒）。
	for (const attempt of [
		() => hubAccept.acceptTask(taskB.id, { sessionId: sessionB, kind: 'worker' }),
		() => hubAccept.rejectTask(taskB.id, { sessionId: sessionB, kind: 'worker' }, '自验打回'),
	]) {
		await assert.rejects(attempt, /只有这个任务的直接派发会话/);
	}
	assert.deepEqual(snap(await hubStore.getTask(taskB.id)), beforeB, '被拒绝的 accept / reject 不能改 B 的状态/稿子/history');
	assert.deepEqual(snap(await hubStore.getTask(taskC.id)), beforeC, '被拒绝的 accept / reject 不能改 C 的状态/稿子/history');
	assert.equal(delivered.length, deliveredBefore, '被拒绝的 reject 不能投递反馈');
	assert.equal(await memoryCount(taskB.id), 0, '被拒绝的验收不落经验');
	assert.equal(await memoryCount(taskC.id), 0, '被拒绝的验收不落经验');

	// 正向：A 可验 B（收尾归因 main）；B 可验 C（收尾归因 worker）。
	const doneB = await hubAccept.acceptTask(taskB.id, callerA);
	assert.equal(doneB.status, 'done', 'A 主脑可验自己直接派的 B');
	assert.ok(
		doneB.history.some((entry) => entry.by === 'main' && /hub_accept：验收通过/.test(entry.reason ?? '')),
		'B 的收尾记录要如实归因 main',
	);
	const doneC = await hubAccept.acceptTask(taskC.id, callerB);
	assert.equal(doneC.status, 'done', 'B worker 可验自己直接派的 C');
	assert.ok(
		doneC.history.some((entry) => entry.by === 'worker' && /hub_accept：验收通过/.test(entry.reason ?? '')),
		'C 的收尾记录要如实归因 worker',
	);

	// 打回入口同样归因如实：A 打回自己直接派的 D → started 事件 by=main + ref/reason。
	const taskD = await hubStore.createTask({ goal: 'D：待打回', agent: 'agent-accept', parent: { sessionId: sessionA, taskId: null } });
	await hubStore.transition(taskD.id, 'running', { sessionId: 's-d-worker' });
	await hubSpawn.reportTask({ outcome: 'done', did: 'D 交卷' }, { sessionId: 's-d-worker', taskId: taskD.id });
	const rejectedD = await hubAccept.rejectTask(taskD.id, callerA, 'A 主脑打回：补证据');
	assert.equal(rejectedD.status, 'running');
	const rejectEntry = rejectedD.history.at(-1);
	assert.equal(rejectEntry?.by, 'main', '打回记录要如实归因 main');
	assert.equal(rejectEntry?.ref, 'hub_accept:reject');
	assert.match(rejectEntry?.reason ?? '', /A 主脑打回：补证据/);
});

await ok('验收责任与回执：A 主脑派 B、B 派 C 的 UI/工具与真实返回一致（waiting/failed/done 不虚报落账）', async () => {
	const debt = await import(join(root, 'web/src/lib/hub-debt.ts'));
	const hubClosing = await import(join(root, 'server/hub/closing.ts'));
	const sessionA = 'web-a-responsibility';
	const sessionB = 's-b-responsibility';
	const sessionC = 's-c-responsibility';
	const toolA = hubTools
		.createHubTools({ sessionId: sessionA, cardKind: 'orchestrator', agentId: 'main' })
		.find((tool) => tool.name === 'hub_accept');
	const toolB = hubTools
		.createHubTools({ sessionId: sessionB, cardKind: 'domain', agentId: 'agent-accept' })
		.find((tool) => tool.name === 'hub_accept');
	assert.ok(toolA && toolB, '找不到 hub_accept 工具');

	// A（主脑）派 B；B（worker）派 C；两单 reported。
	const taskB = await hubStore.createTask({ goal: 'B：主脑直接派', agent: 'agent-accept', parent: { sessionId: sessionA, taskId: null } });
	await hubStore.transition(taskB.id, 'running', { sessionId: sessionB });
	await hubSpawn.reportTask({ outcome: 'done', did: 'B 交卷', lessons: ['B 责任经验'] }, { sessionId: sessionB, taskId: taskB.id });
	const taskC = await hubStore.createTask({
		goal: 'C：B 直接派',
		agent: 'agent-accept',
		parent: { sessionId: sessionB, taskId: taskB.id },
	});
	await hubStore.transition(taskC.id, 'running', { sessionId: sessionC });
	await hubSpawn.reportTask({ outcome: 'done', did: 'C 交卷', lessons: ['C 责任经验'] }, { sessionId: sessionC, taskId: taskC.id });

	// UI 文案：B、C 都归直接派发会话，不因 B 是主脑派就写「等主脑验收」。
	for (const id of [taskB.id, taskC.id]) {
		const view = await hubStore.getTask(id);
		const label = debt.debtLabel({
			status: view.status,
			waitingFor: view.waitingFor,
			closing: view.closing,
			interrupted: view.interrupted,
			final: null,
		});
		assert.equal(label.who, '等直接派发会话验收', `${id} 的「等谁」要写直接派发会话`);
		assert.doesNotMatch(label.who, /主脑/, `${id} 不能误导成等主脑验收`);
	}

	// 工具回执 + 真实状态：A 验收 B（done 归因 main）、B 验收 C（done 归因 worker）。
	const receiptB = (await toolA.execute('accept-b', { task: taskB.id, decision: 'accept' })).content[0].text;
	const afterB = await hubStore.getTask(taskB.id);
	assert.equal(afterB.status, 'done');
	assert.match(receiptB, /已验收：.*（done）/);
	assert.match(receiptB, /收尾流水线已完成/);
	assert.equal(await memoryCount(taskB.id), 1, 'B done 后经验按终态落账');
	assert.ok(afterB.history.some((entry) => entry.by === 'main'), 'A 主脑验收归因 main');

	const receiptC = (await toolB.execute('accept-c', { task: taskC.id, decision: 'accept' })).content[0].text;
	const afterC = await hubStore.getTask(taskC.id);
	assert.equal(afterC.status, 'done');
	assert.match(receiptC, /已验收：.*（done）/);
	assert.equal(await memoryCount(taskC.id), 1, 'C done 后经验按终态落账');
	assert.ok(afterC.history.some((entry) => entry.by === 'worker'), 'B worker 验收归因 worker');

	// waiting(main, answer)：verify 失败挂决策卡，回执不能说已完成归档 / 落账。
	const plan = await hubPlans.createPlan({
		goal: '回执验证等待',
		delivery: 'shared',
		steps: [{ id: 'develop', title: '开发', owner: 'worker', verify: 'exit 1' }],
	});
	const taskD = await hubStore.createTask({ goal: 'D：verify 失败等答案', agent: 'agent-accept', parent: { sessionId: sessionA, taskId: null } });
	await hubStore.transition(taskD.id, 'running', { sessionId: 's-d-responsibility' });
	await hubStore.patchTask(taskD.id, { planId: plan.id, stepId: 'develop', delivery: 'shared' });
	await hubSpawn.reportTask({ outcome: 'done', did: 'D 交卷' }, { sessionId: 's-d-responsibility', taskId: taskD.id });
	const receiptD = (await toolA.execute('accept-d', { task: taskD.id, decision: 'accept' })).content[0].text;
	const afterD = await hubStore.getTask(taskD.id);
	assert.equal(afterD.status, 'waiting');
	assert.equal(afterD.waitingFor?.by, 'main');
	assert.equal(afterD.waitingFor?.action, 'answer');
	assert.match(receiptD, /waiting/);
	assert.match(receiptD, /等 main 的 answer/);
	assert.match(receiptD, /收尾未完成/);
	assert.doesNotMatch(receiptD, /收尾流水线已完成|已归档|已按终态落账/, 'waiting(main,answer) 不能说已完成归档/落账');
	assert.equal(await memoryCount(taskD.id), 0, 'waiting 不是终态，不得落账');

	// failed 与 waiting(worker, decide)：用真实 hub_accept 入口 + 注入的收尾步骤返回态。
	hubClosing.setClosingSteps(() => [
		{
			name: 'verify',
			async run() {
				return { kind: 'failed', error: '模拟收尾失败', retryable: false };
			},
		},
	]);
	try {
		const taskE = await hubStore.createTask({ goal: 'E：收尾失败', agent: 'agent-accept', parent: { sessionId: sessionA, taskId: null } });
		await hubStore.transition(taskE.id, 'running', { sessionId: 's-e-responsibility' });
		await hubSpawn.reportTask({ outcome: 'done', did: 'E 交卷' }, { sessionId: 's-e-responsibility', taskId: taskE.id });
		const receiptE = (await toolA.execute('accept-e', { task: taskE.id, decision: 'accept' })).content[0].text;
		const afterE = await hubStore.getTask(taskE.id);
		assert.equal(afterE.status, 'failed');
		assert.match(receiptE, /failed/);
		assert.match(receiptE, /模拟收尾失败/);
		assert.match(receiptE, /尚未归档，收尾未完成/);
		assert.doesNotMatch(receiptE, /收尾流水线已完成|已归档|已按终态落账/, 'failed 不能说已完成归档/落账');
		// failed 终态由服务端单写者按现有规则落一条摘要（task-store），但工具回执不能据此声称归档/落账完成。
		assert.equal(await memoryCount(taskE.id), 1, 'failed 终态经验由服务端落账（与回执是否声称无关）');
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}

	hubClosing.setClosingSteps(() => [
		{
			name: 'merge',
			async run() {
				return { kind: 'needs-worker', goal: '解冲突：README.md', agent: 'agent-accept' };
			},
		},
	]);
	try {
		const taskF = await hubStore.createTask({ goal: 'F：收尾委托等执行者', agent: 'agent-accept', parent: { sessionId: sessionA, taskId: null } });
		await hubStore.transition(taskF.id, 'running', { sessionId: 's-f-responsibility' });
		await hubSpawn.reportTask({ outcome: 'done', did: 'F 交卷' }, { sessionId: 's-f-responsibility', taskId: taskF.id });
		const receiptF = (await toolA.execute('accept-f', { task: taskF.id, decision: 'accept' })).content[0].text;
		const afterF = await hubStore.getTask(taskF.id);
		assert.equal(afterF.status, 'waiting');
		assert.equal(afterF.waitingFor?.by, 'worker');
		assert.equal(afterF.waitingFor?.action, 'decide');
		assert.match(receiptF, /waiting/);
		assert.match(receiptF, /等 worker 的 decide/);
		assert.match(receiptF, /收尾未完成/);
		assert.doesNotMatch(receiptF, /收尾流水线已完成|已归档|已按终态落账/, 'waiting(worker,decide) 不能说已完成归档/落账');
		assert.equal(await memoryCount(taskF.id), 0, 'waiting(worker,decide) 不得落账');
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}

	// hub_report 工具回执同样不能把 blocked(waiting) 说成已收尾 / 已落账。
	const taskG = await hubStore.createTask({ goal: 'G：worker blocked', agent: 'agent-accept', parent: { sessionId: sessionA, taskId: null } });
	await hubStore.transition(taskG.id, 'running', { sessionId: 's-g-responsibility' });
	const reportG = hubTools
		.createHubTools({ sessionId: 's-g-responsibility', cardKind: 'domain', agentId: 'agent-accept' })
		.find((tool) => tool.name === 'hub_report');
	const receiptG = (await reportG.execute('report-g', { outcome: 'blocked', did: '等外部决定', how: '试过了' })).content[0].text;
	const afterG = await hubStore.getTask(taskG.id);
	assert.equal(afterG.status, 'waiting');
	assert.equal(afterG.waitingFor?.by, 'main');
	assert.equal(afterG.waitingFor?.action, 'decide');
	assert.match(receiptG, /waiting/);
	assert.match(receiptG, /等 main 的 decide/);
	assert.doesNotMatch(receiptG, /已收尾|终态经验已落账|收尾已完成/);
	assert.equal(await memoryCount(taskG.id), 0, 'blocked waiting 不落账');
});

await ok('验收权限：system 拒绝 / 派活者不能替执行者交卷 / internal 任务不能由普通 caller 冒充', async () => {
	// system：只允许 internal，验收一律拒绝。
	const systemTask = await runningTask('system 不能验收', 's-system-accept');
	await hubSpawn.reportTask({ outcome: 'done', did: 'x' }, { sessionId: 's-system-accept', taskId: systemTask.id });
	await assert.rejects(
		() => hubAccept.acceptTask(systemTask.id, { sessionId: 'hub-system', kind: 'system' }),
		(error) => error?.code === 'E_FORBIDDEN',
	);

	// report 只认当前执行任务的会话：派活者不能替 worker 交卷（旧守卫 task.sessionId 口径不回退）。
	const childTask = await runningTask('执行者自己的交卷', 's-report-only');
	await assert.rejects(
		() => hubSpawn.reportTask({ outcome: 'done', did: '替交' }, { sessionId: 'web-accept-parent', taskId: childTask.id }),
		(error) => error?.code === 'E_FORBIDDEN',
	);

	// internal 任务：即使 caller 传 sessionId='system' 也不能通过 hub_accept 接管，状态无副作用。
	const internal = await hubStore.createTask({
		goal: 'internal 压缩夹具',
		agent: 'agent-accept',
		parent: { sessionId: 'system', taskId: null },
		internal: true,
	});
	await hubStore.transition(internal.id, 'running', { sessionId: 's-internal-accept' });
	await hubStore.transition(internal.id, 'reported', {
		result: { outcome: 'done', did: '内部稿', how: '', pitfalls: [], tools: [], evidence: [] },
	});
	const before = await hubStore.getTask(internal.id);
	const beforeSnap = { status: before.status, rejects: before.rejects, result: before.result, history: before.history.length };
	for (const caller of [
		{ sessionId: 'system', kind: 'main' },
		{ sessionId: 'system', kind: 'worker' },
		{ sessionId: 'hub-system', kind: 'system' },
		{ sessionId: 's-internal-accept', kind: 'worker' },
	]) {
		await assert.rejects(() => hubAccept.acceptTask(internal.id, caller), /只有这个任务的直接派发会话/);
		await assert.rejects(() => hubAccept.rejectTask(internal.id, caller, '冒充 internal'), /只有这个任务的直接派发会话/);
	}
	const after = await hubStore.getTask(internal.id);
	assert.deepEqual(
		{ status: after.status, rejects: after.rejects, result: after.result, history: after.history.length },
		beforeSnap,
		'internal 任务的普通 caller 冒充 acceptor 不能产生副作用',
	);
});

await ok('hub_accept 工具两种 decision：走可信 host 身份（忽略跨会话冒充），拒绝无副作用', async () => {
	const toolAccept = hubTools.createHubTools({ sessionId: 'web-tool-main', cardKind: 'orchestrator', agentId: 'main' })
		.find((tool) => tool.name === 'hub_accept');
	const otherAccept = hubTools.createHubTools({ sessionId: 'web-tool-other', cardKind: 'orchestrator', agentId: 'main' })
		.find((tool) => tool.name === 'hub_accept');
	assert.ok(toolAccept && otherAccept, '找不到 hub_accept 工具');

	const makeReported = async (goal, workerSession) => {
		const task = await hubStore.createTask({ goal, agent: 'agent-accept', parent: { sessionId: 'web-tool-main', taskId: null } });
		await hubStore.transition(task.id, 'running', { sessionId: workerSession });
		await hubSpawn.reportTask({ outcome: 'done', did: `${goal} 交卷` }, { sessionId: workerSession, taskId: task.id });
		return hubStore.getTask(task.id);
	};
	const snap = (t) => ({ status: t.status, rejects: t.rejects, result: t.result, history: t.history.length });

	const t1 = await makeReported('工具验收', 's-tool-1');
	const before1 = snap(t1);
	const deliveredBefore = delivered.length;
	// 另一主脑会话通过工具走 accept / reject 两条 decision 都被拒，且没有副作用。
	for (const params of [
		{ task: t1.id, decision: 'accept' },
		{ task: t1.id, decision: 'reject', note: '冒充打回' },
	]) {
		await assert.rejects(
			() => otherAccept.execute('tool-deny', params),
			(error) => error?.code === 'E_FORBIDDEN' || /只有这个任务的直接派发会话/.test(error?.message ?? ''),
		);
	}
	assert.deepEqual(snap(await hubStore.getTask(t1.id)), before1, '工具入口被拒绝也不能改状态');
	assert.equal(delivered.length, deliveredBefore, '工具入口被拒绝的 reject 不能投递反馈');
	// 直接派发会话通过工具 accept。
	const acceptedText = (await toolAccept.execute('tool-accept', { task: t1.id, decision: 'accept' })).content[0].text;
	assert.match(acceptedText, /已验收/);
	assert.equal((await hubStore.getTask(t1.id)).status, 'done');

	// 同一工具入口的 reject 分支：直接派发会话可打回并如实归因。
	const t2 = await makeReported('工具打回', 's-tool-2');
	const rejectedText = (await toolAccept.execute('tool-reject', { task: t2.id, decision: 'reject', note: '工具打回：补测试' }))
		.content[0].text;
	assert.match(rejectedText, /已打回/);
	const afterReject = await hubStore.getTask(t2.id);
	assert.equal(afterReject.status, 'running');
	assert.equal(afterReject.rejects, 1);
	const last = afterReject.history.at(-1);
	assert.equal(last?.by, 'main');
	assert.equal(last?.ref, 'hub_accept:reject');
	assert.match(last?.reason ?? '', /工具打回：补测试/);
});

await ok('不在 reported 的任务不能验收 / 打回', async () => {
	const task = await runningTask('状态不对', 's-accept-6');
	await assert.rejects(() => hubAccept.acceptTask(task.id, { sessionId: 'web-accept-parent' }), /只有 reported/);
	await assert.rejects(() => hubAccept.rejectTask(task.id, { sessionId: 'web-accept-parent' }), /只有 reported/);
});

await ok('终态后迟到交卷：标 late、不改状态、通知派活者', async () => {
	const task = await runningTask('迟到', 's-accept-7');
	await hubStore.transition(task.id, 'cancelled');
	const result = await hubSpawn.reportTask({ outcome: 'done', did: '其实做完了' }, { sessionId: 's-accept-7', taskId: task.id });
	assert.equal(result.late, true);
	assert.equal(result.status, 'cancelled');
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'cancelled');
	assert.equal(after.result.late, true);
	const inbox = await hubInbox.peekInbox('web-accept-parent', 20);
	assert.ok(inbox.some((entry) => /迟到/.test(entry.text)), '迟到交卷要通知派活者');
});

await ok('打回有上限：到 PI_HUB_MAX_REJECTS 就拒绝，逼主脑换做法', async () => {
	const task = await runningTask('反复不过', 's-accept-8');
	await hubSpawn.reportTask({ outcome: 'done', did: '第 n 版' }, { sessionId: 's-accept-8', taskId: task.id });
	await hubStore.patchTask(task.id, { rejects: hubStore.HUB_LIMITS.maxRejects });
	await assert.rejects(
		() => hubAccept.rejectTask(task.id, { sessionId: 'web-accept-parent' }, '还是不行'),
		/已经被打回/,
	);
	const after = await hubStore.getTask(task.id);
	assert.equal(after.status, 'reported', '拒绝打回时状态不动，主脑得自己选 accept / cancel / 问用户');
});

await ok('证据机检：对得上 → done；对不上 → done + warning（不再 blocked）', async () => {
	writeFileSync(join(dir, 'doc.md'), ['# 标题', '', 'server.py:493 是端口常量', ''].join('\n'), 'utf8');
	const good = await runningTask('证据对得上', 's-accept-9');
	await hubSpawn.reportTask(
		{ outcome: 'done', did: '写完了', evidence: [{ kind: 'file', ref: 'doc.md:3', line: 3, contains: '端口常量' }] },
		{ sessionId: 's-accept-9', taskId: good.id },
	);
	assert.equal((await hubAccept.acceptTask(good.id, { sessionId: 'web-accept-parent' })).status, 'done');

	const bad = await runningTask('证据对不上', 's-accept-10');
	await hubSpawn.reportTask(
		{ outcome: 'done', did: '写完了', evidence: [{ kind: 'file', ref: 'doc.md:3', line: 3, contains: 'server.py:495' }] },
		{ sessionId: 's-accept-10', taskId: bad.id },
	);
	const warned = await hubAccept.acceptTask(bad.id, { sessionId: 'web-accept-parent' });
	// 证据对不上只提醒不拦收尾：以前这里落 blocked，主脑救不回来只能 cancel 一个已经干完的活。
	assert.equal(warned.status, 'done', '错的证据不该再把任务从 reported 掉进 blocked');
	assert.equal(warned.error ?? null, null, '不该再拿证据失败当 error 写');
	assert.match(warned.result?.warning ?? '', /证据核对失败（1\/1）/, '警告要落到 task.result.warning 上');
	assert.match(warned.result?.warning ?? '', /那一行没有/, '警告要写清哪一条不过、为什么');
	// P1：`closing.data` 不再挂在任务上（收尾游标是内存态）；警告唯一的落点是 result.warning。
});

await ok('步骤 verify 命令：过了就收尾，失败挂决策卡', async () => {
	const plan = await hubPlans.createPlan({
		goal: '带验证的交付',
		delivery: 'shared',
		steps: [
			{ id: 'develop', title: '开发', owner: 'worker', verify: 'exit 0' },
			{ id: 'accept', title: '验收', owner: 'main' },
		],
	});
	const task = await runningTask('跑验证', 's-accept-11');
	await hubStore.patchTask(task.id, { planId: plan.id, stepId: 'develop', delivery: 'shared' });
	await hubSpawn.reportTask({ outcome: 'done', did: '完成' }, { sessionId: 's-accept-11', taskId: task.id });
	assert.equal((await hubAccept.acceptTask(task.id, { sessionId: 'web-accept-parent' })).status, 'done');

	const failing = await updatePlan(plan.id, { step: 'develop', verify: 'exit 1' });
	const second = await runningTask('验证失败', 's-accept-12');
	await hubStore.patchTask(second.id, { planId: failing.id, stepId: 'develop', delivery: 'shared' });
	await hubSpawn.reportTask({ outcome: 'done', did: '完成' }, { sessionId: 's-accept-12', taskId: second.id });
	const waiting = await hubAccept.acceptTask(second.id, { sessionId: 'web-accept-parent' });
	// P1：验证失败挂决策卡后任务转 waiting（等主脑答），不再是 closing 情形 + waitingOn。
	assert.equal(waiting.status, 'waiting');
	assert.equal(waiting.waitingFor?.action, 'answer', '验证失败要挂决策卡，不是静默通过');
	assert.equal(waiting.waitingFor?.by, 'main');
	assert.ok(waiting.waitingFor?.ref, 'ref 要指向那一批决策');
});

await ok('manual 等待无会话分支：重启保留原报告，send 不清等待，直接验收重验后 done 不用归档', async () => {
	const okMarker = join(dir, 'no-session-manual.ok');
	rmSync(okMarker, { force: true });
	const plan = await hubPlans.createPlan({
		goal: '无会话 manual 验证',
		delivery: 'shared',
		steps: [{ id: 'work', title: '工作', owner: 'worker', verify: `test -f ${JSON.stringify(okMarker)}` }],
	});
	const task = await hubStore.createTask({
		goal: '无会话 manual',
		agent: 'agent-accept',
		parent,
		planId: plan.id,
		stepId: 'work',
		delivery: 'shared',
	});
	await hubStore.transition(task.id, 'running', {});
	await hubStore.transition(task.id, 'reported', {
		result: { outcome: 'done', did: '无会话稿', how: 'h', pitfalls: [], tools: [], evidence: [] },
	});
	const waiting = await hubAccept.acceptTask(task.id, { sessionId: 'web-accept-parent', kind: 'main' });
	assert.equal(waiting.status, 'waiting');
	assert.equal(waiting.sessionId, null, '确实没有会话');
	const [request] = await hubDecisions.batchRequests(waiting.waitingFor.ref);
	await hubFlow.answerDecisions({ ids: [request.id], optionIds: ['manual'] }, { sessionId: 'web-accept-parent', kind: 'agent' });
	const manualWait = await hubStore.getTask(task.id);
	assert.equal(manualWait.status, 'waiting');
	assert.equal(manualWait.waitingFor?.by, 'user');
	assert.equal(manualWait.result?.did, '无会话稿');
	const beforeEvents = (await hubStore.getTaskEvents(task.id)).length;
	const archivedBefore = archivedAccept.length;
	await hubStore.reloadTasks();
	const sendError = await hubSpawn
		.sendToTask({ task: task.id, text: '继续' }, { sessionId: 'web-accept-parent', kind: 'main' })
		.then(() => null)
		.catch((error) => error);
	assert.equal(sendError?.code, 'E_STATE', '无会话也不能被 hub_send 清掉收尾等待');
	assert.equal((await hubStore.getTask(task.id)).waitingFor?.by, 'user');
	assert.equal((await hubStore.getTask(task.id)).result?.did, '无会话稿');
	assert.equal((await hubStore.getTaskEvents(task.id)).length, beforeEvents, '被拒 send 不写事件');
	writeFileSync(okMarker, 'ok\n');
	const done = await hubAccept.acceptTask(task.id, { sessionId: 'web-accept-parent', kind: 'main' });
	assert.equal(done.status, 'done');
	assert.equal(done.result?.did, '无会话稿');
	assert.equal(archivedAccept.length, archivedBefore, '无会话不调归档');
	assert.equal(await memoryCount(task.id), 1, '无 lessons 只落一条终态摘要');
});

rmSync(dir, { recursive: true, force: true });
if (failures.length) {
	console.error(`hub-accept check: ${failures.length} 项失败`);
}

await reportGate({
	name: 'check-hub-accept',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `hub-accept check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `hub-accept check: ok (${passed}/${passed})` },
});
