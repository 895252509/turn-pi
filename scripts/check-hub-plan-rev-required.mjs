#!/usr/bin/env node
/**
 * 回归检查：K19 —— `hub_plan update` / `close` 的 `rev` **必传**。
 *
 *   node scripts/check-hub-plan-rev-required.mjs
 *
 * 现场（2026-11-29 08:10:51，主脑会话 `01a21b8c`）：一条消息里并行发了 4 个 `hub_plan update`，
 * **都没带 `rev`**，4 条回执都写「已更新计划」，6 秒后 read 仍是 rev 4 / 2 个判断落地。
 * 根因不是「没串行化落盘」（`enqueueWrite` 一直串着），而是**读-改-写这个环没锁**：
 * `assertRev` 见 `rev == null` 直接 return，于是 4 个调用各读同一份快照、各写各的，最后落盘的赢。
 *
 * 守住的边界（改一条就在这里加一条）：
 *  ① update 不带 rev → `E_PLAN_REV_REQUIRED`，报文含计划 id、当前 rev 与出路（先 hub_plan read）；
 *  ② close 不带 rev → 同上（close 走同一把锁）；
 *  ③ 带过期 rev → `E_PLAN_STALE`（乐观锁没被放宽）；
 *  ④ 带正确 rev → 写入成功，rev 正好 +1；
 *  ⑤ 内部路径不被自己的校验卡死：`hub_accept` 的写计划入口（`setStepAcceptance`）照旧能写，
 *     取消级联内部那条 `updatePlan`（自己先读再写、显式带 rev）也能写；
 *  ⑥ **本次修复的意义**：并发 4 个带同一个 rev 的 update → 只有 1 个成功、其余 `E_PLAN_STALE`，
 *     磁盘 rev 只前进 1（修前 4 个都「成功」，3 个静默丢）。
 *  ⑦ 工具层同一个口径：`hub_plan update` 不带 rev 的报错也带 id / 当前 rev / 出路，
 *     schema 里 `rev` 的描述不能再写「省略保持旧行为」，得写「必传 + 不带报 E_PLAN_REV_REQUIRED」。
 *
 * 全程 mkdtemp 沙箱：假 `PI_HUB_DIR` / 假资源账，不建模型、不碰真 runtime。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-rev-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
const tasksDir = join(hubDir, 'tasks');
mkdirSync(plansDir, { recursive: true });
mkdirSync(tasksDir, { recursive: true });
mkdirSync(join(sandbox, 'sessions'), { recursive: true });

// 路径都是模块级常量：必须在 dynamic import 之前定好（否则读到真 runtime）。
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;
process.env.PI_WORKTREES_FILE = join(sandbox, 'worktrees.json');
process.env.PI_WORKSPACES_FILE = join(sandbox, 'workspaces.json');
process.env.PI_WORKTREE_ROOT = join(sandbox, 'worktrees');
process.env.PI_SESSION_DIR = join(sandbox, 'sessions');
process.env.PI_WORKSPACE = join(sandbox, 'ws');
process.env.PI_WORKSPACE_DISCOVER = 'none';
process.env.PI_HUB_MAX_LIVE = '9';
process.env.PI_HUB_MAX_CHILDREN = '9';

const planStore = await import(join(root, 'server/hub/plan-store.ts'));
const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const cascade = await import(join(root, 'server/hub/cascade.ts'));
const { createHubTools } = await import(join(root, 'server/hub-tools.ts'));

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

async function rejectionCode(fn, code) {
	try {
		await fn();
	} catch (error) {
		assert.equal(error?.code, code, `期望 ${code}，实际 ${error?.code ?? error}：${error?.message ?? error}`);
		return error;
	}
	throw new Error(`期望抛 ${code}，实际成功`);
}

/** `hub_plan read` 的程序等价物：拿最新 rev（测试里每次写之前都先读，跟工具调用方一样）。 */
const revOf = async (id) => (await planStore.getPlan(id)).rev;

/** 夹具：shared 计划（dispatch / develop / accept / cleanup 四步，四步都被判过 accepted）。 */
async function makePlan(goal = 'K19 夹具：rev 必传') {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal, delivery: 'shared' });
	for (const step of plan.steps) {
		await planStore.updatePlan(plan.id, {
			step: step.id,
			acceptance: 'accepted',
			evidence: ['夹具核对'],
			note: '夹具',
			rev: await revOf(plan.id),
		});
	}
	return planStore.getPlan(plan.id);
}

/* ① update 不带 rev：报 E_PLAN_REV_REQUIRED，报文要能直接照着重试 */
await ok('① update 不带 rev → E_PLAN_REV_REQUIRED（报文含 plan id、当前 rev、出路 read）', async () => {
	const plan = await makePlan();
	const error = await rejectionCode(
		() => planStore.updatePlan(plan.id, { step: 'develop', note: '没带 rev 的写' }),
		'E_PLAN_REV_REQUIRED',
	);
	assert.ok(error.message.includes(plan.id), `报文要带计划 id ${plan.id}：${error.message}`);
	assert.match(error.message, new RegExp(`rev=${plan.rev}(?!\\d)`), `报文要带当前 rev=${plan.rev}：${error.message}`);
	assert.match(error.message, /hub_plan read/, `报文要指路「先 hub_plan read 拿最新 rev」：${error.message}`);
	// 被拒的写入不能落盘：rev 不动、note 不变。
	const after = await planStore.getPlan(plan.id);
	assert.equal(after.rev, plan.rev, '被拒的写入不能推进 rev');
	assert.equal(after.steps.find((step) => step.id === 'develop').note, '夹具', '被拒的写入不能改 note');
});

/* ② close 不带 rev：同一把锁，同样的错误码 */
await ok('② close 不带 rev → E_PLAN_REV_REQUIRED（报文含 plan id、当前 rev、出路 read）', async () => {
	const plan = await makePlan('K19 夹具：close 不带 rev');
	const error = await rejectionCode(
		() => planStore.closePlan(plan.id, { outcome: 'done', reason: '收口', by: 'main', actorSessionId: 'web-main' }),
		'E_PLAN_REV_REQUIRED',
	);
	assert.ok(error.message.includes(plan.id), `报文要带计划 id ${plan.id}：${error.message}`);
	assert.match(error.message, new RegExp(`rev=${plan.rev}(?!\\d)`), `报文要带当前 rev=${plan.rev}：${error.message}`);
	assert.match(error.message, /hub_plan read/, `报文要指路「先 hub_plan read 拿最新 rev」：${error.message}`);
	const after = await planStore.getPlan(plan.id);
	assert.equal(after.close, null, '被拒的 close 不能关掉计划');
});

/* ③ 过期 rev：乐观锁本身没被放宽 */
await ok('③ 带过期 rev → E_PLAN_STALE（update 与 close 都是）', async () => {
	const plan = await makePlan('K19 夹具：过期 rev');
	const stale = plan.rev + 99;
	const updateError = await rejectionCode(
		() => planStore.updatePlan(plan.id, { step: 'develop', note: '旧版本写入', rev: stale }),
		'E_PLAN_STALE',
	);
	assert.match(updateError.message, new RegExp(`rev=${plan.rev}(?!\\d)`), `报文要带当前 rev：${updateError.message}`);
	await rejectionCode(
		() => planStore.closePlan(plan.id, { outcome: 'done', reason: '收口', by: 'main', actorSessionId: 'web-main', rev: stale }),
		'E_PLAN_STALE',
	);
	const after = await planStore.getPlan(plan.id);
	assert.equal(after.rev, plan.rev, '过期写入不能推进 rev');
	assert.equal(after.close, null, '过期 close 不能关计划');
});

/* ④ 正确 rev：写成功、rev 正好 +1 */
await ok('④ 带正确 rev → 成功且 rev +1（update），close 同理', async () => {
	const plan = await makePlan('K19 夹具：正确 rev');
	const updated = await planStore.updatePlan(plan.id, { step: 'develop', note: '带 rev 的写', rev: plan.rev });
	assert.equal(updated.rev, plan.rev + 1, '一次成功写入正好推进一个 rev');
	assert.equal(updated.steps.find((step) => step.id === 'develop').note, '带 rev 的写');
	const closed = await planStore.closePlan(plan.id, {
		outcome: 'done',
		reason: '四步都判过，收口',
		by: 'main',
		actorSessionId: 'web-main',
		rev: updated.rev,
	});
	assert.equal(closed.close?.outcome, 'done');
	assert.equal(closed.rev, updated.rev + 1, 'close 也是「一次写入 +1 rev」');
});

/* ⑤ 内部路径仍能写：accept 的写入口 + 取消级联的内部 updatePlan */
await ok('⑤ 内部路径不被自己的校验卡死：setStepAcceptance（accept）与取消级联的 updatePlan 都能写', async () => {
	const plan = await makePlan('K19 夹具：内部路径');
	// hub_accept 收完任务后写计划判断走的就是这个入口（它自己先读计划，不需要调用方给 rev）。
	const before = await revOf(plan.id);
	const accepted = await planStore.setStepAcceptance(plan.id, 'develop', { state: 'accepted', by: 'main' });
	assert.equal(accepted.rev, before + 1, 'accept 路径照旧能写（rev +1）');

	// 取消级联：`notePlanCascade` 内部调 updatePlan，rev 由它自己先读再写。
	const parent = await makePlan('K19 夹具：级联父计划');
	const rootTask = await taskStore.createTask({
		goal: '被取消的根任务',
		agent: 'agent-x',
		parent: { sessionId: 'web-main', taskId: null, agent: null },
		planId: parent.id,
		stepId: 'develop',
		workspaceId: 'ws-1',
	});
	await taskStore.transition(rootTask.id, 'running');
	const child = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '级联里的子计划',
		delivery: 'shared',
		parentPlanId: parent.id,
		parentStepId: 'develop',
		createdBy: { sessionId: 'web-main', taskId: rootTask.id, agent: 'agent-x' },
	});
	const childTask = await taskStore.createTask({
		goal: '子计划名下在跑的任务',
		agent: 'agent-x',
		parent: { sessionId: 'web-main', taskId: rootTask.id, agent: 'agent-x' },
		planId: child.id,
		stepId: 'develop',
		workspaceId: 'ws-1',
	});
	await taskStore.transition(childTask.id, 'running');
	const childRev = await revOf(child.id);
	const result = await cascade.cascadeCancel(await taskStore.getTask(rootTask.id), '派错了', {
		stopSession: async () => undefined,
		clearPauseTimer: () => undefined,
	});
	assert.deepEqual(result.plans, [child.id], `级联要动到子计划：${JSON.stringify(result)}`);
	const afterChild = await planStore.getPlan(child.id);
	assert.equal(afterChild.rev, childRev + 1, '级联内部那条 updatePlan 也要落盘（rev +1）');
	assert.ok(
		afterChild.steps.some((step) => step.note.includes(`[cancel-cascade:${rootTask.id}]`)),
		`级联 note 要写进计划：${JSON.stringify(afterChild.steps.map((step) => step.note))}`,
	);
});

/* ⑥ 并发 4 个同一个 rev：只有 1 个成功，其余 E_PLAN_STALE（K19 的现场） */
await ok('⑥ 并发 4 个带同一个 rev 的 update → 只有 1 个成功、其余 E_PLAN_STALE，rev 只 +1', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: 'K19 夹具：并发四写', delivery: 'shared' });
	const rev = plan.rev;
	const steps = plan.steps.map((step) => step.id);
	assert.equal(steps.length, 4, `shared 模板四步（现场也是 4 个并行写）：${steps.join('、')}`);
	const settled = await Promise.allSettled(
		steps.map((step) =>
			planStore.updatePlan(plan.id, {
				step,
				acceptance: 'accepted',
				evidence: ['并发夹具'],
				note: `并发 ${step}`,
				rev,
			}),
		),
	);
	const fulfilled = settled.filter((item) => item.status === 'fulfilled');
	const rejected = settled.filter((item) => item.status === 'rejected');
	assert.equal(fulfilled.length, 1, `同一个 rev 只能有 1 个写成功，实际 ${fulfilled.length} 个（K19 修前是 4 个）`);
	assert.equal(rejected.length, 3, `其余 3 个要报 E_PLAN_STALE，实际 ${rejected.length} 个被拒`);
	for (const item of rejected) {
		assert.equal(item.reason?.code, 'E_PLAN_STALE', `被拒的必须是 E_PLAN_STALE：${item.reason?.code ?? item.reason}`);
	}
	const after = await planStore.getPlan(plan.id);
	assert.equal(after.rev, rev + 1, `磁盘 rev 只能前进 1（修前 4 个都「成功」但只有 1 份内容），实际 ${after.rev}`);
	const judged = after.steps.filter((step) => planStore.effectiveAcceptance(after, step.id).state === 'accepted');
	assert.equal(judged.length, 1, '只落地 1 条判断（其余 3 条是被拒的，不是静默丢的）');
});

/* ⑦ 工具层：同一个口径（报错文案 + schema 描述） */
await ok('⑦ hub_plan 工具：不带 rev 的报错带 id / 当前 rev / 先 read，schema 描述不再是「省略保持旧行为」', async () => {
	const tool = createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' }).find(
		(item) => item.name === 'hub_plan',
	);
	const plan = await makePlan('K19 夹具：工具层不带 rev');
	const error = await rejectionCode(() => tool.execute('x', { op: 'update', plan: plan.id, step: 'develop', note: '没带 rev' }), 'E_PLAN_REV_REQUIRED');
	assert.ok(error.message.includes(plan.id), `报错要带计划 id：${error.message}`);
	assert.match(error.message, new RegExp(`rev=${plan.rev}(?!\\d)`), `报错要带当前 rev：${error.message}`);
	assert.match(error.message, /hub_plan read/, `报错要指路先 read：${error.message}`);
	// 工具描述也要说清（描述是模型唯一能看到的契约）。
	const revDoc = String(tool.parameters?.properties?.rev?.description ?? '');
	assert.match(revDoc, /REQUIRED/, `rev 描述要写必传：${revDoc}`);
	assert.match(revDoc, /E_PLAN_REV_REQUIRED/, `rev 描述要写不带会报什么：${revDoc}`);
	assert.doesNotMatch(revDoc, /Omit to keep the old behavior/, `不能再说「省略保持旧行为」：${revDoc}`);
	assert.ok(
		tool.promptGuidelines.some((line) => /rev/.test(line) && /E_PLAN_REV_REQUIRED/.test(line)),
		'promptGuidelines 要告诉主脑 rev 必传 / 不带会报什么',
	);
});

rmSync(sandbox, { recursive: true, force: true });
console.log(`\n${passed} 项通过，${failures.length} 项失败`);
if (failures.length) {
	console.error('失败项：', failures.join(' | '));
}

await reportGate({
	name: 'check-hub-plan-rev-required',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
});
