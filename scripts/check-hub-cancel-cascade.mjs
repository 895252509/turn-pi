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
 *  11. `hub_cancel` 的回执文案带上「级联取消 N 个任务（M 个计划）」。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

/** 写 `hub/plans/<id>.json`：计划本身没有 workspace 字段，隔离看它下面的任务。 */
const PLAN_IDS = [];
function writePlan({ id, parentPlanId = null, createdByTaskId = null, taskIds = [], parentSessionId = 'web-main' }) {
	PLAN_IDS.push(id);
	const persisted = {
		v: 1,
		id,
		parentSessionId,
		goal: `计划 ${id} 的目标`,
		delivery: 'git',
		status: 'active',
		steps: [
			{
				id: 'develop',
				title: '干活',
				kind: 'develop',
				owner: 'worker',
				status: 'pending',
				taskIds,
				dependsOn: [],
				criteria: [],
				evidence: [],
				verify: '',
				note: '',
			},
		],
		createdAt: 1_000,
		updatedAt: 1_000,
		parentPlanId,
		parentStepId: parentPlanId ? 'develop' : null,
		createdBy: { sessionId: 's-plan-worker', taskId: createdByTaskId, agent: 'agent-x' },
	};
	writeFileSync(join(process.env.PI_HUB_DIR, 'plans', `${id}.json`), `${JSON.stringify(persisted, null, 2)}\n`, 'utf8');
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
}) {
	const created = await hubStore.createTask({
		goal,
		agent: 'agent-x',
		parent: { sessionId: parentSessionId },
		planId,
		stepId,
		workspaceId,
	});
	if (sessionId) {
		chats.delete(sessionId);
		fakeChat(sessionId);
		await hubStore.patchTask(created.id, { sessionId });
	}
	if (status === 'queued') return hubStore.getTask(created.id);
	await hubStore.transition(created.id, 'running');
	if (status === 'running') return hubStore.getTask(created.id);
	if (status === 'paused') {
		await hubStore.transition(created.id, 'paused', { pausedAt: Date.now() });
		return hubStore.getTask(created.id);
	}
	if (status === 'done') {
		await hubStore.transition(created.id, 'done');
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
	assert.equal(chats.get('s-c1').aborts, 1);
	assert.equal(chats.get('s-c3').aborts, 1);
	assert.equal(chats.get('s-c1').locked, false);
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

process.stderr.write = originalStderrWrite;
rmSync(dir, { recursive: true, force: true });
if (failures.length) {
	console.error(`hub-cancel-cascade check: ${failures.length} 项失败`);
	process.exit(1);
}
console.log(`hub-cancel-cascade check: ok (${passed}/${passed})`);
