#!/usr/bin/env node
/**
 * 回归检查：取消级联（P2d2）。
 *
 *   node scripts/check-hub-cancel-cascade.mjs
 *
 * 语义（定死的，别改）：
 *  - 主脑取消一个任务时，它**派生出来的活不能变成孤儿在后台继续烧钱**：级联取消；
 *  - 子计划**不自动 close**（关闭是判断，P1.5）：只写计划 note + 给父会话发收件箱汇总；
 *  - 只取消任务，不动计划结构；级联是系统行为（`by: 'system'`、`ref: 'cascade:<根任务>'`）。
 *
 * 这里用 mkdtemp + 假 `PI_HUB_DIR` + 假 chat（`busy` / `abort` 打桩）：夹具直接写
 * `hub/tasks/*.json`（走 store 落盘）与 `hub/plans/*.json`（手写后 `loadPlans()` 重建索引），
 * 不起模型。锁十一件事：
 *
 *   1. 根 running + 子计划 2 running / 1 paused / 1 done / 1 reported → 只取消非终态三个，done 与 reported 不动；
 *   2. 被级联任务的 `history.at(-1)`：`ref === 'cascade:<根id>'` 且 `by === 'system'`；
 *   3. `reported` 子任务不动，且有一条 warn 记录（stderr）；
 *   4. 重复 `cancelTask` → 无新迁移、note 与收件箱都不重复（该 id 只有一条）；
 *   5. 人为造环（A 的子计划是 B、B 的子计划又是 A）→ 不死循环（visited 兜住）；
 *   6. 4 层链 → 超过 `defaultMaxDepth()` 的部分不被取消，返回里有 `skipped`；
 *   7. 跨 workspace：同父但计划下任务 `workspaceId` 不同 → 不取消；
 *   8. `planId` 为 null 的旧任务 → 不受影响；
 *   9. `PI_HUB_CANCEL_CASCADE=0` → 只取消根任务（回到旧行为）；
 *  10. 子计划**没有**被 close（`close === null`），且有一条 note 含根任务 id；
 *  11. `hub_cancel` 的回执文案带上「级联取消 N 个任务（M 个计划）」；
 *  12. K11 ①：A 派 B、A 进 `done`（会话结束）→ 主脑能取消孤儿 B，且 B 的子计划仍按既有级联语义取消；
 *  13. K11 ②：对照组 —— 父任务还在 `running` / `reported` 时，主脑取消 B 仍是 `E_FORBIDDEN`（不顺带放宽）；
 *  14. K11 ③：真实形态 —— B 是等待中（旧 paused）、父已终态 → 能 cancel 收尸（P1 已无 pausedMs）；
 *  15. K11 ④：`parent.taskId === null`（顶层会话直派）不算孤儿；
 *  16. K11 ⑤：父任务已不存在也算孤儿；`hub_status` 单任务多渲染一行孤儿提示（只展示，不改状态）。
 *  17. K11 ⑥：父任务 `interrupted`（进程重启打断）也算孤儿、能收尸；`exhausted` 有意不算（能加时回 running）。
 *  18. K11 ⑦：第三种形态 —— `parent.taskId === null` 但派活的是**同角色（main）的另一个会话**：也算孤儿、能收尸。
 *  19. K11 ⑧：对照组 —— 同样形状但 `parent.agent` 不是 `main`（agent-docs）→ 仍 `E_FORBIDDEN`；同会话直派不受影响。
 *  20. K11 ⑨：`PARENT_STOPPED` 四种状态（done / failed / cancelled / interrupted）逐一锁住，防退化。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-cascade-'));
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_SESSION_DIR = join(dir, 'sessions');
process.env.PI_MCP = '0';
mkdirSync(process.env.PI_RUNTIME_DIR, { recursive: true });
mkdirSync(process.env.PI_SESSION_DIR, { recursive: true });
mkdirSync(join(process.env.PI_HUB_DIR, 'plans'), { recursive: true });

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));
const cascade = await import(join(root, 'server/hub/cascade.ts'));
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

/* ------------------------------ 假会话层 ------------------------------ */

const chats = new Map();

function fakeChat(sessionId) {
	const chat = {
		sessionId,
		busy: true,
		aborts: 0,
		locked: true,
		async abort() {
			chat.aborts += 1;
			chat.busy = false;
		},
		setHubLocked(value) {
			chat.locked = value;
		},
	};
	chats.set(sessionId, chat);
	return chat;
}

const chatOf = (sessionId) => chats.get(sessionId) ?? fakeChat(sessionId);

hubContracts.initHub({
	registry: {
		async start() {
			return fakeChat('s-unused');
		},
		async open(options) {
			return chatOf(options?.sessionId ?? 's-open');
		},
		find(key) {
			return chats.get(key);
		},
	},
	wire() {},
	readCard: async () => ({ id: 'agent-x', kind: 'domain', domain: 'docs', maxActive: 4, tools: ['read'] }),
	listCards: async () => [],
	forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 4, tools: [] }),
	countAgents: async () => 1,
	workspaceInfo: () => ({ id: 'ws-1', kind: 'git', readonly: false }),
	isWriteTool: () => false,
	isApprovalPending: () => false,
	emit() {},
});

/* ------------------------------ 夹具 ------------------------------ */

/**
 * 写 `hub/plans/<id>/plan.json`（结构；状态不落盘）：计划本身没有 workspace 字段，隔离看它下面的任务。
 * 任务归属只由任务侧（`task.planId` / `task.stepId`）表达，所以夹具只写结构 + 父链 + createdBy。
 */
const PLAN_IDS = [];
function writePlan({ id, parentPlanId = null, createdByTaskId = null, parentSessionId = 'web-main' }) {
	PLAN_IDS.push(id);
	const persisted = {
		v: 1,
		id,
		parentSessionId,
		goal: `计划 ${id} 的目标`,
		delivery: 'git',
		parentPlanId,
		parentStepId: parentPlanId ? 'develop' : null,
		supersedesPlanId: null,
		createdAt: 1_000,
		updatedAt: 1_000,
		createdBy: { sessionId: 's-plan-worker', taskId: createdByTaskId, agent: 'agent-x' },
		context: null,
		template: 'git',
		rootPlanId: parentPlanId ?? id,
		rev: 1,
		nudgeAt: null,
		steps: [
			{
				id: 'develop',
				title: '干活',
				kind: 'develop',
				owner: 'worker',
				dependsOn: [],
				criteria: [],
				verify: '',
				note: '',
			},
		],
	};
	mkdirSync(join(process.env.PI_HUB_DIR, 'plans', id), { recursive: true });
	writeFileSync(join(process.env.PI_HUB_DIR, 'plans', id, 'plan.json'), `${JSON.stringify(persisted, null, 2)}\n`, 'utf8');
}

/** 造任务（真实落盘到 `hub/tasks/*.json`）；`status` 走真实迁移，不手写 status。 */
async function makeTask({
	goal,
	planId = null,
	stepId = null,
	workspaceId = null,
	status = 'running',
	sessionId = null,
	parentSessionId = 'web-main',
	// 派这个任务的**父任务**（K11）：null = 顶层会话直派。
	parentTaskId = null,
	// 派活会话的身份（写进 parent.agent）：K11 ⑦/⑧ 要靠它区分编排角色与执行岗位。
	parentAgent = null,
}) {
	const created = await hubStore.createTask({
		goal,
		agent: 'agent-x',
		parent: { sessionId: parentSessionId, taskId: parentTaskId, agent: parentAgent },
		planId,
		stepId,
		workspaceId,
	});
	if (sessionId) {
		chats.delete(sessionId);
		fakeChat(sessionId);
	}
	if (status === 'queued') return hubStore.getTask(created.id);
	// 会话归属由 `started` 事件写入（`patched` 不能改绑）。
	await hubStore.transition(created.id, 'running', sessionId ? { sessionId } : {});
	if (status === 'running') return hubStore.getTask(created.id);
	if (status === 'paused') {
		// P1：paused 折叠成 waiting{by:'main',action:'send'}（暂停即转等待，没有冻结时间戳）。
		await hubStore.transition(created.id, 'waiting', { waitingFor: { by: 'main', action: 'send', reason: '暂停' } });
		return hubStore.getTask(created.id);
	}
	if (status === 'done') {
		await hubStore.transition(created.id, 'closing', {});
		await hubStore.transition(created.id, 'done');
		return hubStore.getTask(created.id);
	}
	if (status === 'interrupted') {
		// P1：interrupted 是内部标记：事件层写 session_lost → waiting + interrupted=true。
		await hubStore.transition(created.id, 'session_lost', { error: 'process-restart' });
		return hubStore.getTask(created.id);
	}
	if (status === 'reported') {
		await hubStore.transition(created.id, 'reported');
		return hubStore.getTask(created.id);
	}
	throw new Error(`夹具未支持的状态：${status}`);
}

async function reloadPlans() {
	await planStore.loadPlans();
}

const caller = { sessionId: 'web-main' };

async function inboxEntries(sessionId) {
	try {
		const raw = readFileSync(join(process.env.PI_HUB_DIR, 'inbox', `${sessionId}.jsonl`), 'utf8');
		return raw
			.split('\n')
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line));
	} catch {
		return [];
	}
}

/* stderr 收集：级联的 warn 只写日志，不进返回值，断言要看得见它。 */
const warnings = [];
const originalStderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => {
	warnings.push(String(chunk));
	return originalStderrWrite(chunk, ...rest);
};
function takeWarnings() {
	const out = warnings.splice(0, warnings.length);
	return out;
}

/* ------------------------------ 用例 ------------------------------ */

// 1 / 2 / 3 / 10 共用这套夹具。
const P1 = 'p-cascade-1';
let root1;
let running1;
let paused1;
let done1;
let reported1;
let orphan1;

await ok('根任务 + 子计划：只取消非终态任务，done / reported 不动', async () => {
	root1 = await makeTask({ goal: '派错了的根任务', status: 'running', sessionId: 's-root', workspaceId: 'ws-1' });
	running1 = await makeTask({
		goal: '子任务 A（在跑）',
		planId: P1,
		stepId: 'develop',
		workspaceId: 'ws-1',
		sessionId: 's-c1',
	});
	const running2 = await makeTask({
		goal: '子任务 B（在跑）',
		planId: P1,
		stepId: 'develop',
		workspaceId: 'ws-1',
		sessionId: 's-c2',
	});
	paused1 = await makeTask({
		goal: '子任务 C（冻结中）',
		planId: P1,
		stepId: 'develop',
		workspaceId: 'ws-1',
		status: 'paused',
		sessionId: 's-c3',
	});
	done1 = await makeTask({
		goal: '子任务 D（已完成）',
		planId: P1,
		stepId: 'develop',
		workspaceId: 'ws-1',
		status: 'done',
	});
	reported1 = await makeTask({
		goal: '子任务 E（等验收）',
		planId: P1,
		stepId: 'develop',
		workspaceId: 'ws-1',
		status: 'reported',
		sessionId: 's-c5',
	});
	// 8：没有计划归属的旧任务（planId 为 null）不受影响。
	orphan1 = await makeTask({ goal: '没有计划归属的旧任务', sessionId: 's-orphan' });
	writePlan({
		id: P1,
		parentPlanId: 'p-cascade-root',
		createdByTaskId: root1.id,
		taskIds: [running1.id, running2.id, paused1.id, done1.id, reported1.id],
	});
	await reloadPlans();
	takeWarnings();

	const cancelled = await hubSpawn.cancelTask(root1.id, caller);
	assert.equal(cancelled.status, 'cancelled');
	assert.equal((await hubStore.getTask(running1.id)).status, 'cancelled', 'running 子任务要级联取消');
	assert.equal((await hubStore.getTask(running2.id)).status, 'cancelled');
	assert.equal((await hubStore.getTask(paused1.id)).status, 'cancelled', 'paused 是冻结不是终态，也要取消');
	assert.equal((await hubStore.getTask(done1.id)).status, 'done', 'done 不动');
	assert.equal((await hubStore.getTask(reported1.id)).status, 'reported', 'reported 不动（成果不能扔）');
	assert.equal((await hubStore.getTask(orphan1.id)).status, 'running', 'planId 为 null 的旧任务不受影响');
	assert.ok(cancelled.cascade, 'cancelTask 返回值要带 cascade');
	assert.deepEqual(cancelled.cascade.plans, [P1]);
	assert.equal(cancelled.cascade.tasks, 3, `级联取消任务数，实际 ${JSON.stringify(cancelled.cascade)}`);
	assert.ok(cancelled.cascade.skipped >= 2, `skipped 至少含 done + reported，实际 ${cancelled.cascade.skipped}`);
	// 有会话的任务被 abort（取消不是暂停），并解锁空闲回收。
	// P1：旧 paused 现在是 waiting——级联只对 running abort，waiting 只解锁（没在跑的轮）。
	assert.equal(chats.get('s-c1').aborts, 1);
	assert.equal(chats.get('s-c3').aborts, 0, 'waiting 没有在跑的轮：abort 是空动作');
	assert.equal(chats.get('s-c1').locked, false);
	assert.equal(chats.get('s-c3').locked, false, 'waiting 的会话也要解锁');
});

await ok('被级联任务的历史：by=system、ref=cascade:<根任务>、状态 cancelled', async () => {
	const after = await hubStore.getTask(running1.id);
	const last = after.history.at(-1);
	assert.equal(last.s, 'cancelled');
	assert.equal(last.by, 'system');
	assert.equal(last.ref, `cascade:${root1.id}`);
	assert.equal(after.error, null);
});

await ok('reported 子任务不动，且留一条 warn', async () => {
	const lines = takeWarnings();
	assert.equal((await hubStore.getTask(reported1.id)).status, 'reported');
	const hit = lines.find((line) => line.includes(reported1.id) && line.includes('reported'));
	assert.ok(hit, `要有一条 warn 提到 ${reported1.id}，实际：${lines.join(' | ')}`);
});

await ok('重复 cancelTask：无新迁移、note 与收件箱都不重复', async () => {
	const before = await hubStore.getTask(running1.id);
	const inboxBefore = await inboxEntries('web-main');
	const planBefore = await planStore.getPlan(P1);
	const marker = `[cancel-cascade:${root1.id}]`;
	// 数 marker 出现的**次数**（不是含 marker 的步骤数）：重复写会把同一段 note 叠两遍。
	const markerCount = (plan) => plan.steps.map((step) => step.note).join('\n').split(marker).length - 1;
	const notesBefore = markerCount(planBefore);

	const again = await hubSpawn.cancelTask(root1.id, caller);
	const after = await hubStore.getTask(running1.id);
	assert.equal(again.status, 'cancelled');
	assert.equal(after.history.length, before.history.length, '重复取消不该再写迁移');
	const planAfter = await planStore.getPlan(P1);
	assert.equal(markerCount(planAfter), notesBefore, 'note 不该重复写');
	assert.equal(notesBefore, 1);
	const inboxAfter = await inboxEntries('web-main');
	assert.equal(inboxAfter.length, inboxBefore.length, '收件箱不该多出一条');
	const id = `msg-cancel-cascade-${root1.id}-${P1}`;
	assert.equal(inboxAfter.filter((entry) => entry.id === id).length, 1, `${id} 只能有一条`);
	assert.match(inboxAfter.find((entry) => entry.id === id).text, /子计划未自动关闭/);

	// 再直接跑一次级联（模拟「第一次中途失败后重试」）：计划里又落进一个任务，
	// 它要被取消，但 note / 收件箱都按 id 去重，不会重复写同一根任务。
	const late = await makeTask({
		goal: '级联之后才落进计划的任务',
		planId: P1,
		stepId: 'develop',
		workspaceId: 'ws-1',
		sessionId: 's-late',
	});
	const replay = await cascade.cascadeCancel(await hubStore.getTask(root1.id), '重试', {
		stopSession: async () => undefined,
		clearPauseTimer: () => undefined,
	});
	assert.equal((await hubStore.getTask(late.id)).status, 'cancelled', '重试级联要把新落进计划的任务也取消');
	assert.equal(replay.tasks, 1);
	const replayed = await planStore.getPlan(P1);
	assert.equal(
		replayed.steps.map((step) => step.note).join('\n').split(marker).length - 1,
		1,
		'note 只写一次',
	);
	assert.equal(
		(await inboxEntries('web-main')).filter((entry) => entry.id === id).length,
		1,
		'收件箱同 id 只留一条',
	);
});

await ok('10：子计划没有被 close，note 里点名根任务，且 note 不写进关闭记录', async () => {
	const plan = await planStore.getPlan(P1);
	assert.equal(plan.close, null, '子计划不自动 close');
	assert.equal(planStore.isPlanClosed(plan), false);
	const note = plan.steps.map((step) => step.note).join('\n');
	assert.ok(note.includes(root1.id), `note 要含根任务 ${root1.id}：${note}`);
	assert.ok(note.includes(`[cancel-cascade:${root1.id}]`), 'note 要带可去重的 marker');
});

await ok('5：人为造环（A 的子计划是 B，B 的子计划又是 A）→ 不死循环、有界终止', async () => {
	const PA = 'p-cascade-cycle-a';
	const PB = 'p-cascade-cycle-b';
	const root5 = await makeTask({ goal: '环里的根任务', planId: PA, stepId: 'develop', workspaceId: 'ws-1', sessionId: 's-root5' });
	const taskA = await makeTask({ goal: 'A 下的任务', planId: PA, stepId: 'develop', workspaceId: 'ws-1', sessionId: 's-a1' });
	const taskB = await makeTask({ goal: 'B 下的任务', planId: PB, stepId: 'develop', workspaceId: 'ws-1', sessionId: 's-b1' });
	// B 由根任务派生（深度 1）；A 又由 B 下的任务派生（深度 2）→ 父链 A→B→A。
	writePlan({ id: PA, parentPlanId: PB, createdByTaskId: taskB.id, taskIds: [root5.id, taskA.id] });
	writePlan({ id: PB, parentPlanId: PA, createdByTaskId: root5.id, taskIds: [taskB.id] });
	await reloadPlans();

	// 把深度上限放高，让环真的绕回去：只靠深度是「有界」的，visited 才是「同一个计划只处理一次」。
	const previousDepth = process.env.PI_HUB_PLAN_MAX_DEPTH;
	process.env.PI_HUB_PLAN_MAX_DEPTH = '6';
	try {
		const cancelled = await hubSpawn.cancelTask(root5.id, caller);
		assert.equal(cancelled.status, 'cancelled');
		assert.equal((await hubStore.getTask(taskA.id)).status, 'cancelled');
		assert.equal((await hubStore.getTask(taskB.id)).status, 'cancelled');
		assert.equal(cancelled.cascade.tasks, 2, `环里的任务各取消一次，实际 ${JSON.stringify(cancelled.cascade)}`);
		assert.deepEqual([...cancelled.cascade.plans].sort(), [PA, PB], 'visited：同一个计划只进结果一次');
	} finally {
		if (previousDepth === undefined) delete process.env.PI_HUB_PLAN_MAX_DEPTH;
		else process.env.PI_HUB_PLAN_MAX_DEPTH = previousDepth;
	}
});

await ok('6：4 层链 → 超过 defaultMaxDepth() 的部分不取消，返回带 skipped', async () => {
	const ids = ['p-cascade-l1', 'p-cascade-l2', 'p-cascade-l3', 'p-cascade-l4'];
	const root6 = await makeTask({ goal: '深链根任务', workspaceId: 'ws-1', sessionId: 's-root6' });
	const t1 = await makeTask({ goal: 'L1 的任务', planId: ids[0], stepId: 'develop', workspaceId: 'ws-1', sessionId: 's-l1' });
	const t2 = await makeTask({ goal: 'L2 的任务', planId: ids[1], stepId: 'develop', workspaceId: 'ws-1', sessionId: 's-l2' });
	const t3 = await makeTask({ goal: 'L3 的任务', planId: ids[2], stepId: 'develop', workspaceId: 'ws-1', sessionId: 's-l3' });
	const t4 = await makeTask({ goal: 'L4 的任务', planId: ids[3], stepId: 'develop', workspaceId: 'ws-1', sessionId: 's-l4' });
	writePlan({ id: ids[0], parentPlanId: 'p-cascade-root', createdByTaskId: root6.id, taskIds: [t1.id] });
	writePlan({ id: ids[1], parentPlanId: ids[0], createdByTaskId: t1.id, taskIds: [t2.id] });
	writePlan({ id: ids[2], parentPlanId: ids[1], createdByTaskId: t2.id, taskIds: [t3.id] });
	writePlan({ id: ids[3], parentPlanId: ids[2], createdByTaskId: t3.id, taskIds: [t4.id] });
	await reloadPlans();
	assert.equal(planStore.defaultMaxDepth(), 2, '默认深度上限 2（PI_HUB_PLAN_MAX_DEPTH 没改过）');

	const cancelled = await hubSpawn.cancelTask(root6.id, caller);
	assert.equal((await hubStore.getTask(t1.id)).status, 'cancelled', '第 1 层要取消');
	assert.equal((await hubStore.getTask(t2.id)).status, 'cancelled', '第 2 层要取消');
	assert.equal((await hubStore.getTask(t3.id)).status, 'running', '第 3 层超限，不动');
	assert.equal((await hubStore.getTask(t4.id)).status, 'running', '第 4 层超限，不动');
	assert.deepEqual([...cancelled.cascade.plans].sort(), [ids[0], ids[1]]);
	assert.ok(cancelled.cascade.skipped >= 1, `超限要计入 skipped，实际 ${cancelled.cascade.skipped}`);
	const note = (await planStore.getPlan(ids[1])).steps.map((step) => step.note).join('\n');
	assert.ok(note.includes('深度上限') && note.includes(ids[2]), `深度上限要写进 note：${note}`);
});

await ok('7：跨 workspace → 同父但任务 workspaceId 不同，不取消', async () => {
	const P7 = 'p-cascade-ws7';
	const root7 = await makeTask({ goal: '本工作区的根任务', workspaceId: 'ws-1', sessionId: 's-root7' });
	const foreign = await makeTask({
		goal: '别的 workspace 的任务',
		planId: P7,
		stepId: 'develop',
		workspaceId: 'ws-other',
		sessionId: 's-foreign',
	});
	writePlan({ id: P7, parentPlanId: 'p-cascade-root', createdByTaskId: root7.id, taskIds: [foreign.id] });
	await reloadPlans();

	const cancelled = await hubSpawn.cancelTask(root7.id, caller);
	assert.equal((await hubStore.getTask(foreign.id)).status, 'running', '跨 workspace 不许动');
	assert.deepEqual(cancelled.cascade.plans, [], '跨 workspace 的计划不算被级联');
	assert.ok(cancelled.cascade.skipped >= 1);
});

await ok('8：planId 为 null 的旧任务不受影响', async () => {
	const P8 = 'p-cascade-plan8';
	const root8 = await makeTask({ goal: '根任务 8', workspaceId: 'ws-1', sessionId: 's-root8' });
	const child = await makeTask({ goal: '计划下的任务', planId: P8, stepId: 'develop', workspaceId: 'ws-1', sessionId: 's-8' });
	const loose = await makeTask({ goal: '没有计划归属的旧任务', workspaceId: 'ws-1', sessionId: 's-loose' });
	assert.equal(loose.planId, null);
	writePlan({ id: P8, parentPlanId: 'p-cascade-root', createdByTaskId: root8.id, taskIds: [child.id] });
	await reloadPlans();

	const cancelled = await hubSpawn.cancelTask(root8.id, caller);
	assert.equal((await hubStore.getTask(child.id)).status, 'cancelled');
	assert.equal((await hubStore.getTask(loose.id)).status, 'running', 'planId 为 null 不该被收集');
	assert.equal(cancelled.cascade.tasks, 1);
});

await ok('9：PI_HUB_CANCEL_CASCADE=0 → 只取消根任务（旧行为）', async () => {
	const P9 = 'p-cascade-off';
	const root9 = await makeTask({ goal: '开关关掉的根任务', workspaceId: 'ws-1', sessionId: 's-root9' });
	const child = await makeTask({ goal: '开关关掉时的子任务', planId: P9, stepId: 'develop', workspaceId: 'ws-1', sessionId: 's-9' });
	writePlan({ id: P9, parentPlanId: 'p-cascade-root', createdByTaskId: root9.id, taskIds: [child.id] });
	await reloadPlans();
	const previous = process.env.PI_HUB_CANCEL_CASCADE;
	process.env.PI_HUB_CANCEL_CASCADE = '0';
	try {
		assert.equal(cascade.cancelCascadeEnabled(), false);
		const cancelled = await hubSpawn.cancelTask(root9.id, caller);
		assert.equal(cancelled.status, 'cancelled');
		assert.equal((await hubStore.getTask(child.id)).status, 'running', '开关关掉时子任务不动');
		assert.deepEqual(cancelled.cascade, { plans: [], tasks: 0, skipped: 0 });
	} finally {
		if (previous === undefined) delete process.env.PI_HUB_CANCEL_CASCADE;
		else process.env.PI_HUB_CANCEL_CASCADE = previous;
	}
	assert.equal(cascade.cancelCascadeEnabled(), true);
});

await ok('hub_cancel 回执文案带上「级联取消 N 个任务（M 个计划）」', async () => {
	const P11 = 'p-cascade-tool';
	const root11 = await makeTask({ goal: '工具层取消的根任务', workspaceId: 'ws-1', sessionId: 's-root11' });
	const child = await makeTask({
		goal: '工具层取消的子任务',
		planId: P11,
		stepId: 'develop',
		workspaceId: 'ws-1',
		sessionId: 's-11',
	});
	writePlan({ id: P11, parentPlanId: 'p-cascade-root', createdByTaskId: root11.id, taskIds: [child.id] });
	await reloadPlans();

	const tools = hubTools.createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator' });
	const cancelTool = tools.find((tool) => tool.name === 'hub_cancel');
	const result = await cancelTool.execute('call-1', { task: root11.id });
	const out = result.content.map((item) => item.text).join('\n');
	assert.match(out, /级联取消 1 个任务（1 个计划）/, `回执要看得见级联：${out}`);
	assert.match(out, /子计划未自动关闭/, `回执要提醒子计划没关：${out}`);
	assert.equal((await hubStore.getTask(child.id)).status, 'cancelled');
});

/* ------------------------- 孤儿例外（K11：只放开 hub_cancel） ------------------------- */

// ① / ③ / ⑤ 共用：A 派 B，B 又派一个曾孙任务（级联要能沿着 B 往下走）。
const PB = 'p-orphan-b';
let parentA;
let childB;
let grandChildB;
let parentA2;
let childB2;

await ok('K11 ①A 派 B、A 进 done（会话也结束）→ 主脑能取消 B，且按既有语义级联', async () => {
	parentA = await makeTask({ goal: 'A（主脑派出的父任务）', workspaceId: 'ws-1', sessionId: 's-parent-a' });
	childB = await makeTask({
		goal: 'B（A 派出的孙任务）',
		parentSessionId: 's-parent-a',
		parentTaskId: parentA.id,
		workspaceId: 'ws-1',
		sessionId: 's-child-b',
	});
	grandChildB = await makeTask({
		goal: 'B 派出来的曾孙任务',
		planId: PB,
		stepId: 'develop',
		parentSessionId: 's-child-b',
		parentTaskId: childB.id,
		workspaceId: 'ws-1',
		sessionId: 's-grandchild-b',
	});
	writePlan({ id: PB, parentPlanId: 'p-cascade-root', createdByTaskId: childB.id, taskIds: [grandChildB.id] });
	await reloadPlans();
	// A 收尾：父任务进终态，它的会话也跟着结束 —— B 从这一刻起是孤儿。
	await hubStore.transition(parentA.id, 'closing', {});
	await hubStore.transition(parentA.id, 'done');

	// 只放开 cancel，**不放开发话**：sendToTask 的守卫一个字不动。
	await assert.rejects(
		() => hubSpawn.sendToTask({ task: childB.id, text: '替 A 发一句' }, caller),
		(error) => error?.code === 'E_FORBIDDEN',
		'sendToTask 不跟着放宽（孤儿只是能收尸，不是能接手指挥）',
	);

	const cancelled = await hubSpawn.cancelTask(childB.id, caller);
	assert.equal(cancelled.status, 'cancelled', '父任务已终态 → 主脑能取消孤儿');
	assert.equal((await hubStore.getTask(grandChildB.id)).status, 'cancelled', 'B 的子计划照既有 cascadeCancel 语义级联');
	assert.deepEqual(cancelled.cascade.plans, [PB]);
	assert.equal(cancelled.cascade.tasks, 1);
});

await ok('K11 ②对照组：父任务还没结束（running / reported）→ 主脑取消 B 仍是 E_FORBIDDEN', async () => {
	parentA2 = await makeTask({ goal: 'A2（还在跑）', workspaceId: 'ws-1', sessionId: 's-parent-a2' });
	childB2 = await makeTask({
		goal: 'B2（父任务还在跑的孙任务）',
		parentSessionId: 's-parent-a2',
		parentTaskId: parentA2.id,
		workspaceId: 'ws-1',
		sessionId: 's-child-b2',
	});
	const denied = await hubSpawn.cancelTask(childB2.id, caller).then(
		() => null,
		(error) => error,
	);
	assert.equal(denied?.code, 'E_FORBIDDEN', `父任务还在跑就不该放行，实际 ${denied ? denied.code : '成功了'}`);
	assert.match(denied.message, /不归你管|不是自己派出的/, '错误文案要说清为什么不能取消');
	assert.equal((await hubStore.getTask(childB2.id)).status, 'running', '被拒时不能动状态');

	// reported 不是终态（还能被打回重做）：不许顺手把「父任务结束了」放宽到它。
	await hubStore.transition(parentA2.id, 'reported');
	assert.equal(hubStore.isTerminal('reported'), false);
	await assert.rejects(
		() => hubSpawn.cancelTask(childB2.id, caller),
		(error) => error?.code === 'E_FORBIDDEN',
		'父任务 reported 仍然是「没结束」',
	);
	assert.equal((await hubStore.getTask(childB2.id)).status, 'running');
});

await ok('K11 ③真实形态：B 是等待中（旧 paused）、父已终态 → 能收尸', async () => {
	const parentA3 = await makeTask({ goal: 'A3（冻结期间已 done）', workspaceId: 'ws-1', sessionId: 's-parent-a3' });
	const childB3 = await makeTask({
		goal: 'B3（冻结中的孙任务）',
		parentSessionId: 's-parent-a3',
		parentTaskId: parentA3.id,
		workspaceId: 'ws-1',
		status: 'paused',
		sessionId: 's-child-b3',
	});
	await hubStore.patchTask(childB3.id, { startedAt: Date.now() - 60_000, activeMs: 60_000 });
	await hubStore.transition(parentA3.id, 'closing', {});
	await hubStore.transition(parentA3.id, 'done');

	const cancelled = await hubSpawn.cancelTask(childB3.id, caller);
	assert.equal(cancelled.status, 'cancelled', '现场形态（t-mwyt6gmc-3c2a 这类等待孤儿）要能收尸');
	// P1：pausedMs / pausedAt 已随暂停计时模型删除——收尸只看终态与 activeMs 的既有口径。
	assert.equal('pausedMs' in cancelled, false, '取消结算不再有 pausedMs');
	const rows = readFileSync(join(process.env.PI_HUB_DIR, 'metrics.jsonl'), 'utf8')
		.split('\n')
		.filter((line) => line.trim())
		.map((line) => JSON.parse(line));
	const row = rows.filter((entry) => entry.taskId === childB3.id).at(-1);
	assert.ok(row, `metrics 里要有 ${childB3.id} 的行`);
	assert.equal(row.status, 'cancelled');
	assert.equal('pausedMs' in row, false, 'metrics 行不再带 pausedMs');
});

await ok('K11 ④parent.taskId === null（顶层会话直派）不算孤儿，守卫行为不变', async () => {
	// 主脑自己直派的：本来就能取消，孤儿判定不该让它变形。
	const top = await makeTask({ goal: '主脑直派的顶任务', workspaceId: 'ws-1', sessionId: 's-top' });
	assert.equal(top.parent.taskId, null);
	assert.equal(await hubSpawn.orphanOf(top, caller), null, 'parent.taskId 为 null 不算孤儿');
	assert.equal((await hubSpawn.cancelTask(top.id, caller)).status, 'cancelled');
	// 别人会话直派、但盘上没有父任务的：没有「父任务已终态」这条依据，照样 E_FORBIDDEN。
	const foreign = await makeTask({
		goal: '另一个会话直派的班次',
		parentSessionId: 's-other-main',
		workspaceId: 'ws-1',
		sessionId: 's-foreign-top',
	});
	assert.equal(foreign.parent.taskId, null);
	assert.equal(await hubSpawn.orphanOf(foreign, caller), null);
	await assert.rejects(
		() => hubSpawn.cancelTask(foreign.id, caller),
		(error) => error?.code === 'E_FORBIDDEN',
	);
	assert.equal((await hubStore.getTask(foreign.id)).status, 'running');
});

await ok('K11 ⑤父任务已不存在 → 算孤儿；hub_status 单任务多渲染一行提示（只是展示）', async () => {
	const vanished = await makeTask({
		goal: '父任务已经不在盘上的班次',
		parentSessionId: 's-gone-parent',
		parentTaskId: 't-gone-parent',
		workspaceId: 'ws-1',
		sessionId: 's-gone-child',
	});
	const facts = await hubSpawn.orphanOf(vanished, caller);
	assert.ok(facts, '父任务查不到也算孤儿');
	assert.equal(facts.parentTaskId, 't-gone-parent');
	assert.equal(facts.parentStatus, null);

	const tools = hubTools.createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator' });
	const statusTool = tools.find((tool) => tool.name === 'hub_status');
	const render = async (taskId) =>
		(await statusTool.execute('call-orphan', { task: taskId })).content.map((item) => item.text).join('\n');

	const goneOut = await render(vanished.id);
	assert.ok(goneOut.includes('孤儿：父任务 t-gone-parent 已不存在'), `要提示父任务不在了：${goneOut}`);
	assert.match(goneOut, /hub_cancel/, '提示要给出处置手段');
	assert.equal((await hubStore.getTask(vanished.id)).status, 'running', '提示只是展示，不改状态');

	// 父任务在终态的孤儿：提示里写清父任务的状态（现场 t-mwyt6gmc-3c2a 的形态）。
	const doneOut = await render(childB.id);
	assert.ok(doneOut.includes(`孤儿：父任务 ${parentA.id} 已 done`), `要提示父任务状态：${doneOut}`);

	// 非孤儿不渲染这一行（父任务 reported = 还没结束）。
	const normalOut = await render(childB2.id);
	assert.ok(!normalOut.includes('孤儿：'), `父任务没结束就不该说孤儿：${normalOut}`);
});

await ok('K11 ⑥父任务被进程重启打断（interrupted）→ 仍算孤儿、能收尸；exhausted 有意不算', async () => {
	// A 崩了（interrupted）：会话跟着没了，B 没人管——这是除 done 之外最典型的孤儿现场。
	const crashed = await makeTask({ goal: 'A（被重启打断）', workspaceId: 'ws-1', sessionId: 's-parent-crashed' });
	const childOfCrashed = await makeTask({
		goal: 'B（A 崩了之后的孙任务）',
		parentSessionId: 's-parent-crashed',
		parentTaskId: crashed.id,
		workspaceId: 'ws-1',
		sessionId: 's-child-crashed',
	});
	await hubStore.transition(crashed.id, 'session_lost', { error: 'process-restart' });
	const crashedView = await hubStore.getTask(crashed.id);
	assert.equal(crashedView.status, 'waiting');
	assert.equal(crashedView.interrupted, true, 'interrupted 是内部标记，不再是公开情形');
	assert.equal(hubStore.isTerminal('waiting'), false, 'waiting 不在 isTerminal 里，判据不能只认终态');
	assert.equal((await hubSpawn.orphanOf(childOfCrashed, caller))?.parentStatus, 'waiting', '被打断（waiting+interrupted）的父任务「不会再被推进」= 孤儿');
	assert.equal((await hubSpawn.cancelTask(childOfCrashed.id, caller)).status, 'cancelled');

	// 等人决定的父任务**不算**孤儿：责任链没断（旧模型里 exhausted 靠 hub_budget 加时，P1 已删；
	// 同款语义现在是 waiting{action:'decide'}——人在看着，主脑不该替人收尸）。
	const budget = await makeTask({ goal: 'A（等人决定）', workspaceId: 'ws-1', sessionId: 's-parent-budget' });
	const childOfBudget = await makeTask({
		goal: 'B（父任务只是等人决定）',
		parentSessionId: 's-parent-budget',
		parentTaskId: budget.id,
		workspaceId: 'ws-1',
		sessionId: 's-child-budget',
	});
	await hubStore.transition(budget.id, 'waiting', { waitingFor: { by: 'user', action: 'decide', reason: '等加时决定' } });
	assert.equal(await hubSpawn.orphanOf(childOfBudget, caller), null, 'waiting(decide) 不算孤儿（责任链没断）');
	await assert.rejects(
		() => hubSpawn.cancelTask(childOfBudget.id, caller),
		(error) => error?.code === 'E_FORBIDDEN',
		'父任务只是等人决定，不归主脑取消',
	);
	assert.equal((await hubStore.getTask(childOfBudget.id)).status, 'running');
});

await ok('K11 ⑦第三种形态：parent.taskId === null + agent=main + 别的会话 → 也算孤儿、能收尸', async () => {
	// 现场形态 t-mwyt6gmc-3c2a：parent = { sessionId: '01a21c5e-…', taskId: null, agent: 'main' }
	// ——不是孙任务，是**另一个 main 会话**（实测时用 POST /api/chat 造的驱动会话）派的活。
	const SESSION = '01a21c5e-aaaa-bbbb-cccc-ddddeeeeffff';
	const orphan = await makeTask({
		goal: '另一个 main 会话派的活',
		parentSessionId: SESSION,
		parentAgent: 'main',
		workspaceId: 'ws-1',
		status: 'paused',
		sessionId: 's-other-main-orphan',
	});
	assert.equal(orphan.parent.taskId, null);
	assert.equal(orphan.parent.agent, 'main');
	const facts = await hubSpawn.orphanOf(orphan, caller);
	assert.ok(facts, '同角色另一个会话派的任务要判成孤儿');
	assert.equal(facts.cause, 'session-only', '成因要和「父任务已停」分开');
	assert.equal(facts.parentTaskId, null);
	assert.equal(facts.parentStatus, null);

	// 提示文案说的是「派活会话」，不是「父任务」；只是展示，不改状态。
	const tools = hubTools.createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator' });
	const statusTool = tools.find((tool) => tool.name === 'hub_status');
	const rendered = (await statusTool.execute('call-session-orphan', { task: orphan.id })).content
		.map((item) => item.text)
		.join('\n');
	assert.ok(rendered.includes('孤儿：派活会话 01a21c5e'), `要提示派活会话：${rendered}`);
	assert.ok(!rendered.includes('父任务'), `这个形态没有父任务，文案不能写成父任务：${rendered}`);
	assert.match(rendered, /hub_cancel/);
	assert.equal((await hubStore.getTask(orphan.id)).status, 'waiting', '提示只是展示，不改状态');

	// 只放开 cancel：sendToTask 仍只认派活会话。
	await assert.rejects(
		() => hubSpawn.sendToTask({ task: orphan.id, text: '替那个会话发一句' }, caller),
		(error) => error?.code === 'E_FORBIDDEN',
		'sendToTask 不跟着放宽（能收尸 ≠ 能接手指挥）',
	);
	const cancelled = await hubSpawn.cancelTask(orphan.id, caller);
	assert.equal(cancelled.status, 'cancelled', '主脑能对同角色另一个会话派的活收尸');
});

await ok('K11 ⑧对照：parent.agent 不是 main（agent-docs）→ 仍 E_FORBIDDEN；同会话直派不受影响', async () => {
	// 执行岗位自己的会话派的活：不跨人，守卫照旧，别把别的岗位的会话也判成孤儿。
	const foreign = await makeTask({
		goal: 'agent-docs 会话派的活',
		parentSessionId: 's-docs-session',
		parentAgent: 'agent-docs',
		workspaceId: 'ws-1',
		sessionId: 's-docs-child',
	});
	assert.equal(foreign.parent.taskId, null);
	assert.equal(await hubSpawn.orphanOf(foreign, caller), null, '非编排角色的跨会话派活不算孤儿');
	await assert.rejects(
		() => hubSpawn.cancelTask(foreign.id, caller),
		(error) => error?.code === 'E_FORBIDDEN',
		'agent-docs 派的任务仍不归主脑取消',
	);
	assert.equal((await hubStore.getTask(foreign.id)).status, 'running');

	// 同会话（就是自己）直派：本来就能取消，孤儿判定不该把它变形。
	const own = await makeTask({
		goal: '本会话直派的活',
		parentSessionId: 'web-main',
		parentAgent: 'main',
		workspaceId: 'ws-1',
		sessionId: 's-own-main',
	});
	assert.equal(await hubSpawn.orphanOf(own, caller), null, '同会话没有「会话不是本会话」这回事');
	assert.equal((await hubSpawn.cancelTask(own.id, caller)).status, 'cancelled');
});

await ok('K11 ⑨PARENT_STOPPED 四种状态逐一锁定：done / failed / cancelled / interrupted 都算孤儿', async () => {
	// 既有判据不许退化：四种「父任务不会再被推进」的状态都要认。
	for (const status of ['done', 'failed', 'cancelled', 'interrupted']) {
		const parent = await makeTask({ goal: `A（${status}）`, workspaceId: 'ws-1', sessionId: `s-p-${status}` });
		const child = await makeTask({
			goal: `B（父任务 ${status}）`,
			parentSessionId: `s-p-${status}`,
			parentTaskId: parent.id,
			workspaceId: 'ws-1',
			sessionId: `s-c-${status}`,
		});
		// P1：done 先 closing；interrupted 走 session_lost（公开落点是 waiting）。
		if (status === 'done') await hubStore.transition(parent.id, 'closing', {});
		await hubStore.transition(parent.id, status === 'interrupted' ? 'session_lost' : status, { error: 'process-restart' });
		const expected = status === 'interrupted' ? 'waiting' : status;
		assert.equal((await hubStore.getTask(parent.id)).status, expected);
		assert.equal(
			(await hubSpawn.orphanOf(child, caller))?.parentStatus,
			expected,
			`父任务 ${status} 属于 PARENT_STOPPED`,
		);
	}
});

process.stderr.write = originalStderrWrite;
rmSync(dir, { recursive: true, force: true });
if (failures.length) {
	console.error(`hub-cancel-cascade check: ${failures.length} 项失败`);
}

await reportGate({
	name: 'check-hub-cancel-cascade',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `hub-cancel-cascade check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `hub-cancel-cascade check: ok (${passed}/${passed})` },
});
