#!/usr/bin/env node
/**
 * 回归检查：blocked 的两条出路 —— **A 解死锁（能不能派活）** + **C 读侧给出路（提示真可用）**。
 *
 *   node scripts/check-hub-blocked-hints.mjs
 *
 * 背景死锁（A）：计划派生 `blocked` 时 `validateSpawnBinding` 拦了 `status !== 'active'`，
 * 于是「计划 blocked → 禁止派活 → 产生不了 running 步 → `derivePlanStatus` 的 `&& !running`
 * 永远成立 → 永远 blocked」。步骤层本来就不拦 blocked 步，计划层这一行是多拦的一层。
 *
 * 背景幻觉（C）：读侧只给 `blocked` 不给「为什么 + 能做什么」，人只能自己翻任务历史；
 * 而随手编一句出路（对终态任务提示 `hub_send`）是假话——终态唤不醒（`E_TERMINAL`）。
 *
 * 守住的边界（改一条就在这里加一条）：
 *  ① blocked 计划可以派活（修前：`E_PLAN_STATE`）；
 *  ② 派进去之后该步派生 `running`、计划派生回 `active`（记录值没人改：不用谁去「解除 blocked」）；
 *  ③ `done` / `cancelled` / 已关闭的计划**仍然**被拦（不许把闸门全拆了）；
 *  ④ 六种任务情形（interrupted / paused / exhausted / blocked / cancelled / failed）各自给出正确提示；
 *     其中 interrupted 分三种形态：普通（可续跑，末条 `process-restart` 的还能等自动续跑）、
 *     已经自动续跑过一次（history 里有 `ref=auto-resume`）、已经交过卷（`result.did` 有正文 → 验收）；
 *     P1 起 interrupted/paused/exhausted/blocked 都是 waiting 的细分，文案里「处于」写公开状态；
 *     exhausted 只剩迁移别名（legacy-exhausted）：出路是 hub_send 续跑 / hub_accept 验收；
 *  ⑤ 反向断言：`cancelled` / `failed` / `done` 的提示里**不得出现 `hub_send`**（终态唤不醒），
 *     已经交过卷的 `interrupted` / `exhausted` 也不得出现（发话会清掉 / 白烧预算，出路是验收）；
 *  ⑥ 提示里出现的每个 `hub_*` 都是 `hub-tools.ts` 里真实注册的工具名；
 *  ⑦ `hub_plan read` 真的把「卡住原因 + 现在能做」渲染出来（含计划级「直接派新任务」那条）；
 *  ⑧ 判断 `rejected` 同样给出路（只能再判一次），`done` / 任务记录查不到的事实也不许提示 `hub_send`。
 *
 * 不建模型、不碰真 git / worktree：registry / workspace 都是假的。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-blocked-hints-'));
const hubDir = join(sandbox, 'hub');
mkdirSync(join(hubDir, 'plans'), { recursive: true });
mkdirSync(join(hubDir, 'tasks'), { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;

const derive = await import(join(root, 'server/hub/plan-derive.ts'));
const hints = await import(join(root, 'server/hub/plan-hints.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));
const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const { createHubTools } = await import(join(root, 'server/hub-tools.ts'));

/** K19：update / close 的 `rev` 必传——夹具跟工具调用方一样，写之前先 read 拿最新 rev。 */
const revOf = async (id) => (await planStore.getPlan(id)).rev;
const updatePlan = async (id, input) => planStore.updatePlan(id, { rev: await revOf(id), ...input });
const closePlan = async (id, input) => planStore.closePlan(id, { rev: await revOf(id), ...input });

/* ------------------------------ 夹具 ------------------------------ */

const state = { git: false, kind: 'dir' };
const cards = {
	'agent-dev': { id: 'agent-dev', kind: 'domain', domain: 'ci', maxActive: 2, tools: ['read', 'bash', 'edit'] },
	'agent-read': { id: 'agent-read', kind: 'domain', domain: 'docs', maxActive: 2, tools: ['read'] },
};
const chats = [];
const registry = {
	async start(options) {
		const chat = {
			id: `hub:${options.hub?.taskId ?? 'x'}`,
			sessionId: `s-${chats.length + 1}`,
			busy: false,
			async prompt() {},
			async abort() {},
			setHubLocked() {},
			on() {
				return () => {};
			},
		};
		chats.push(chat);
		return chat;
	},
	async open() {
		return chats.at(-1);
	},
	find() {
		return undefined;
	},
};

hubContracts.initHub({
	registry,
	wire() {},
	readCard: async (id) => cards[id],
	listCards: async () => Object.values(cards),
	forkCard: async () => cards['agent-dev'],
	countAgents: async () => 2,
	workspaceInfo: (id) => ({ id: id ?? 'ws', kind: state.kind, readonly: false, root: '/tmp/ws' }),
	isGitWorkspace: async () => state.git,
	isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
	isApprovalPending: () => false,
	emit() {},
});

const caller = { sessionId: 'web-main', taskId: null, workspaceId: 'ws' };
const tools = createHubTools({ sessionId: 'web-main', cardKind: 'orchestrator', agentId: 'main' });
const planTool = tools.find((item) => item.name === 'hub_plan');
const readText = async (planId) => (await planTool.execute('x', { op: 'read', plan: planId })).content[0].text;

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
		assert.equal(error?.code, code, `期望 ${code}，实际 ${error?.code ?? error}`);
		return error;
	}
	throw new Error(`期望抛 ${code}，实际成功`);
}

/** 造一个绑在 develop 上的任务，推到指定状态（capable 的迁移链写死在这里）。 */
async function taskAt(planId, stepId, status, reason) {
	const task = await taskStore.createTask({
		goal: `夹具任务（${status}）`,
		agent: 'agent-dev',
		parent: { sessionId: 'web-main' },
		workspaceId: 'ws',
		planId,
		stepId,
	});
	await taskStore.transition(task.id, 'running', {});
	if (status === 'running') return task;
	// P1：blocked / paused / exhausted 都折叠成 waiting + waitingFor 的细分；
	// interrupted 走 session_lost（waiting + interrupted 标记）。
	const waitingForOf = {
		blocked: { by: 'user', action: 'decide' },
		exhausted: { by: 'main', action: 'decide', reason: 'legacy-exhausted' },
		paused: { by: 'main', action: 'send' },
	};
	if (status === 'blocked' || status === 'exhausted' || status === 'paused') {
		await taskStore.transition(task.id, 'waiting', { waitingFor: waitingForOf[status], error: reason }, Date.now(), { reason });
	} else if (status === 'cancelled' || status === 'failed') {
		await taskStore.transition(task.id, status, { error: reason }, Date.now(), { reason });
	} else if (status === 'interrupted') {
		// 重启打断：`ref=process-restart` 就是 `autoResumable` 认的那个口径。
		await taskStore.transition(task.id, 'session_lost', { error: 'process-restart' }, Date.now(), { by: 'system', ref: 'process-restart' });
	} else if (status === 'done') {
		await taskStore.transition(task.id, 'closing', {});
		await taskStore.transition(task.id, 'done', {});
	}
	return taskStore.getTask(task.id);
}

const cleanup = async (id) => {
	const task = await taskStore.getTask(id);
	if (task && !taskStore.isTerminal(task.status)) await hubSpawn.cancelTask(id, { sessionId: 'web-main' }).catch(() => undefined);
};

/* ------------------------------ ④ 提示文案（纯函数） ------------------------------ */

/** 一条事实 → 提示原文。状态说明见任务书表格。 */
const reasonOf = {
	interrupted: 'process-restart',
	paused: '主脑要求暂停：等用户确认口径',
	exhausted: 'token 预算用尽（200000/200000）',
	blocked: 'worker 未调用 hub_report',
	cancelled: '派错了岗：应该给 docs 卡',
	failed: '起会话失败：session 打不开',
	done: undefined,
};

/**
 * 夹具要给 fold 的投影（P1：`status` / `waitingFor` / `interrupted`），提示层按它们选出路：
 * 这里只写「某个情形」→ 那一格投影，**不复制** `task-fold.ts` 的业务判断
 * （判定在 `hintSituationOf` 里，本表只是让夹具摆得出那个情形）。
 */
const projectionOf = (status) => {
	switch (status) {
		case 'interrupted':
			return { status: 'waiting', waitingFor: { by: 'system', action: 'resume', reason: 'process-restart' }, interrupted: true };
		case 'paused':
			return { status: 'waiting', waitingFor: { by: 'main', action: 'send' } };
		case 'exhausted':
			return { status: 'waiting', waitingFor: { by: 'main', action: 'decide', reason: 'legacy-exhausted' } };
		case 'blocked':
			return { status: 'waiting', waitingFor: { by: 'user', action: 'decide' } };
		default:
			return { status };
	}
};

function hintTextFor(status, { task: patch = {}, ...extra } = {}) {
	const task = { id: 't-hint', status, ...projectionOf(status), error: reasonOf[status], ...patch };
	if (patch.history) task.history = patch.history;
	else if (status === 'interrupted') task.history = [{ s: 'running' }, { s: 'waiting', ref: 'process-restart' }];
	return hints
		.blockedStepHints({
			planId: 'p-hint',
			stepId: 'develop',
			tasks: [hints.hintFactOf(task)],
			judgment: 'pending',
			planBlocked: false,
			...extra,
		})
		.join('\n');
}

/* ------------------------------ 用例 ------------------------------ */

await ok('① blocked 计划可以派活（修前：E_PLAN_STATE 死锁）', async () => {
	const plan = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: 'blocked 计划也要能往卡住的步派解阻塞任务',
		delivery: 'shared',
	});
	// 状态不落盘：一个 blocked 任务、没有 running 步 → 计划（读时）就是 blocked（死锁现场）。
	const stuck = await taskAt(plan.id, 'develop', 'blocked', 'worker 未调用 hub_report');
	const before = await planStore.getPlan(plan.id);
	assert.equal(before.steps.find((step) => step.id === 'develop').status, 'blocked', '夹具：develop 步是 blocked');
	assert.equal(before.status, 'blocked', '夹具：计划也是 blocked（没有 running 步）');

	const spawned = await hubSpawn.spawnTask(
		{ planId: plan.id, stepId: 'develop' },
		{ goal: '解阻塞：照 reason 修前提后继续', agent: 'agent-read', delivery: 'shared' },
		caller,
	);
	assert.equal(spawned.planId, plan.id, '必须真的派进这个计划');
	assert.equal(spawned.stepId, 'develop');
	assert.equal(spawned.status, 'running');

	// ② 状态自己动：不用任何人去「解除 blocked」（没有记录值可改，读时就是新事实算出来的）。
	const after = await planStore.getPlan(plan.id);
	assert.equal(after.steps.find((step) => step.id === 'develop').status, 'running', '该步是 running（blocked + running 混合同步：running 优先）');
	assert.equal(after.status, 'active', '计划回 active（derivePlanStatus 的 && !running 不再成立）');
	await cleanup(spawned.taskId);
	await cleanup(stuck.id);
});

await ok('② 派进去后 read 也一致：该步派生 running、计划派生 active', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '读侧同一口径', delivery: 'shared' });
	const stuck = await taskAt(plan.id, 'develop', 'blocked', 'worker 未调用 hub_report');
	const blockedText = await readText(plan.id);
	assert.match(blockedText, /- \[blocked\] develop /, blockedText);
	const spawned = await hubSpawn.spawnTask(
		{ planId: plan.id, stepId: 'develop' },
		{ goal: '解阻塞任务', agent: 'agent-read', delivery: 'shared' },
		caller,
	);
	const text = await readText(plan.id);
	assert.match(text, /- \[running\] develop /, text);
	// #6 起语义变了：这一步派生 running，但里面那个 blocked 任务**仍然停着** —— 读侧照样给它出路，
	// 所以「有没有卡住原因」不再是判据。要守的是「别把这一步说成 blocked」这一层：
	// 步头不许出现「派生 blocked」，计划级那条「派新任务解锁」也不许出现。
	assert.doesNotMatch(text, /- \[blocked\] develop/, '步不在 blocked 上了，就不该再说它是 blocked');
	assert.doesNotMatch(text, /计划派生 blocked 且没有 running 步/, '计划已经不 blocked，就不该给「派新任务解锁」那条');
	// 混合步（清单 #6）：停住的那个任务必须看得到原因 + 出路。
	assert.match(text, /停住的任务（这一步派生 running，不是 blocked）/, `混合步里的 blocked 任务仍要有出路：\n${text}`);
	assert.match(text, /卡住原因：任务 t-[\w-]+ 处于 waiting/, '停住的那个任务原因照旧从事实里读');
	// 出去的路真的写在这里：这一步现在在跑，计划就不该再显示阻塞结局。
	assert.match(text, /计划 .*· active ·/, text);
	cleanup(stuck.id);
	cleanup(spawned.taskId);
});

await ok('③ 全部步骤终态的计划（派生 done）仍然被拦；已关闭的按 E_PLAN_CLOSED 拦（闸门没全拆）', async () => {
	// 计划状态是派生的：所有步都判了终态判断 → 计划派生 done → spawn 报 E_PLAN_STATE。
	const plan = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '终态计划不能派活（done）',
		delivery: 'shared',
		steps: [{ id: 'develop', title: '开发', kind: 'develop', owner: 'worker' }],
	});
	await updatePlan(plan.id, { step: 'develop', acceptance: 'waived', reason: '这次不做了' });
	const donePlan = await planStore.getPlan(plan.id);
	assert.equal(donePlan.status, 'done', '夹具：每步终态 → 计划 done');
	const stateError = await rejectionCode(
		() => hubSpawn.spawnTask({ planId: plan.id, stepId: 'develop' }, { goal: 'x', agent: 'agent-read', delivery: 'shared' }, caller),
		'E_PLAN_STATE',
	);
	assert.match(stateError.message, /done/, `报文要说清是哪个终态：${stateError.message}`);
	// 已关闭：更早一步按 close 拦（E_PLAN_CLOSED），与 E_PLAN_STATE 不混。
	const closedPlan = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '已关闭计划不能派活',
		delivery: 'shared',
		steps: [{ id: 'develop', title: '开发', kind: 'develop', owner: 'worker' }],
	});
	await updatePlan(closedPlan.id, { step: 'develop', acceptance: 'waived', reason: '这次不做了' });
	await closePlan(closedPlan.id, { outcome: 'done', reason: '范围取消，计划收口', by: 'main', actorSessionId: 'web-main' });
	const error = await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ planId: closedPlan.id, stepId: 'develop' },
				{ goal: 'x', agent: 'agent-read', delivery: 'shared' },
				caller,
			),
		'E_PLAN_CLOSED',
	);
	assert.match(error.message, /已关闭/, error.message);
});

await ok('④ interrupted：hub_send 续跑，原因带原文', async () => {
	const text = hintTextFor('interrupted');
	assert.match(text, /卡住原因：任务 t-hint 处于 waiting（原始记录：process-restart）/, text);
	assert.match(text, /现在能做：hub_send task=t-hint text=… 续跑/, text);
	// 末条 `ref=process-restart` 才是 `autoResumable` 认的口径：这种才能等自动续跑。
	assert.match(text, /也可以等系统自动续跑/, text);
});

await ok('④ interrupted（已经自动续跑过一次）：提示要能从 history 看出「试过了」', async () => {
	// 事实来源：history 里有一条 `ref=auto-resume`（`resumeInterrupted` 写的那条），不是猜状态。
	const text = hintTextFor('interrupted', {
		task: {
			history: [
				{ s: 'running' },
				{ s: 'waiting', ref: 'process-restart' },
				{ s: 'running', ref: 'auto-resume' },
				{ s: 'waiting', ref: 'process-restart' },
			],
		},
	});
	assert.match(text, /history 里有 ref=auto-resume：已经试过自动续跑/, text);
	assert.match(text, /现在能做：hub_send task=t-hint text=… 续跑/, text);
	// 没这条记录就不许写「已试过」（否则是凭状态编的）。
	assert.doesNotMatch(hintTextFor('interrupted'), /已经试过自动续跑/);
});

await ok('④ interrupted（末条不是 process-restart）：别让人干等自动续跑', async () => {
	const text = hintTextFor('interrupted', { task: { history: [{ s: 'running' }, { s: 'waiting', ref: 'hub-cancel' }] } });
	assert.match(text, /末条 history 不是 process-restart，自动续跑不会再拉它，只能 hub_send/, text);
	assert.doesNotMatch(text, /也可以等系统自动续跑/, text);
});

await ok('④ interrupted（已交卷）：不许再发话，出路是等启动归一再 hub_accept', async () => {
	// 事实：`result.did` 有正文。续跑迁移写 `result: null`（spawn.ts 的 interrupted 分支）会扔掉这份报告；
	// `hub_accept` 只认 reported / exhausted（accept.ts 报 E_STATE），所以先等启动归一。
	const text = hintTextFor('interrupted', { task: { result: { did: '交付了什么：改了 plan-hints 的 interrupted 分支' } } });
	assert.match(text, /任务已经交过卷（原始记录 result.did 有正文/, text);
	assert.match(text, /hub_accept 只认 reported \/ exhausted（现在调会报 E_STATE）/, text);
	assert.match(text, /再 hub_accept task=t-hint/, text);
	assert.doesNotMatch(text, /hub_send/, `已交卷的不许让人去 hub_send（续跑会清掉报告）：\n${text}`);
});

await ok('④ paused：hub_send 恢复（断点摘要自动带上）', async () => {
	const text = hintTextFor('paused');
	assert.match(text, /处于 waiting（原始记录：主脑要求暂停：等用户确认口径）/, text);
	assert.match(text, /现在能做：hub_send task=t-hint text=… 恢复/, text);
	assert.doesNotMatch(text, /hub_budget/, '暂停不需要加预算');
});

await ok('④ exhausted（legacy 别名）：hub_send 直接续跑，或 hub_accept 直接验收', async () => {
	// P1：hub_budget / E_BUDGET 已删——这个分组的出路只剩 hub_send 续跑 / hub_accept 验收。
	const text = hintTextFor('exhausted');
	assert.match(text, /处于 waiting（原始记录：token 预算用尽/, text);
	assert.match(text, /现在能做：任务停在等待（预算用尽的迁移别名）：hub_send task=t-hint text=… 直接续跑/, text);
	assert.match(text, /只想让它收尾就 hub_accept task=… 直接验收/, text);
	assert.doesNotMatch(text, /hub_budget|E_BUDGET/, '已删的动作不许再出现');
});

await ok('④ exhausted（已交卷）：hub_accept 直接收（acceptTask 认这个别名）', async () => {
	const text = hintTextFor('exhausted', { task: { result: { did: '交付了什么：烧完预算那轮已经交了卷' } } });
	assert.match(text, /任务已经交过卷（原始记录 result.did 有正文）但停在等待（预算用尽的迁移别名）/, text);
	assert.match(text, /hub_accept task=t-hint decision=accept 直接验收（acceptTask 认这个别名）/, text);
	// 出路是验收 / 打回，不是直接发话（发话会清掉报告）。
	assert.doesNotMatch(text, /hub_send/, `已交卷的 exhausted 不许让人直接 hub_send：\n${text}`);
});

await ok('④ blocked（worker 报的）：先看 reason 修前提，修完续跑，或 waived + 新步承接', async () => {
	const text = hintTextFor('blocked');
	assert.match(text, /处于 waiting（原始记录：worker 未调用 hub_report）/, text);
	assert.match(text, /现在能做：先照原始 reason 修前提，修完 hub_send task=t-hint 续跑/, text);
	assert.match(text, /acceptance=waived reason=… 再用 addStep 新步承接/, text);
});

await ok('④ cancelled：终态唤不醒——只能 waived + addStep 承接，或 dropStep', async () => {
	const text = hintTextFor('cancelled');
	assert.match(text, /处于 cancelled（原始记录：派错了岗：应该给 docs 卡）/, text);
	assert.match(text, /任务是终态（cancelled），唤不醒/, text);
	assert.match(text, /acceptance=waived reason=… 再用 addStep 新步承接/, text);
	assert.match(text, /dropStep=develop reason=… 丢掉这一步/, text);
});

await ok('④ failed：同上（终态）', async () => {
	const text = hintTextFor('failed');
	assert.match(text, /处于 failed（原始记录：起会话失败：session 打不开）/, text);
	assert.match(text, /任务是终态（failed），唤不醒/, text);
	assert.match(text, /acceptance=waived reason=… 再用 addStep 新步承接/, text);
});

await ok('⑤ 反向断言：终态 / 已交卷的提示里不许出现 hub_send', async () => {
	for (const status of ['cancelled', 'failed', 'done']) {
		const text = hintTextFor(status);
		assert.ok(text.length > 0, `${status} 必须有提示`);
		assert.ok(!text.includes('hub_send'), `${status} 的提示里出现了 hub_send（假出路）：\n${text}`);
	}
	// 已交卷的停住状态：发话不是出路（interrupted 会清掉报告，exhausted 先撞 E_BUDGET）。
	for (const status of ['interrupted', 'exhausted']) {
		const text = hintTextFor(status, { task: { result: { did: '交付了什么：成果已经有了' } } });
		assert.ok(!text.includes('hub_send'), `${status}（已交卷）的提示里出现了 hub_send：\n${text}`);
	}
	// 终态 + 计划级出路：可以「派新任务进这一步」，但仍然不许对**这个任务**说 hub_send。
	const withPlan = hintTextFor('cancelled', { planBlocked: true });
	assert.match(withPlan, /hub_spawn planId=p-hint stepId=develop/, withPlan);
	assert.ok(!withPlan.includes('hub_send'), `加计划级提示后仍然不许出现 hub_send：\n${withPlan}`);
	// 对照组：还活着的状态就该给 hub_send（否则上面的反向断言靠「全都不给」也能过）。
	for (const status of ['interrupted', 'paused', 'blocked']) {
		assert.ok(hintTextFor(status).includes('hub_send'), `${status} 必须提示 hub_send`);
	}
});

await ok('⑥ 提示里的动作名都是真实工具名（对着 hub-tools.ts 的清单核）', async () => {
	const names = new Set(tools.map((item) => item.name));
	// 覆盖所有分支：七种任务状态（含 interrupted / exhausted 的已交卷形态）+ done / 查不到 + 判断 rejected + 计划级出路。
	const texts = [
		...['interrupted', 'paused', 'exhausted', 'blocked', 'cancelled', 'failed', 'done'].map((status) => hintTextFor(status)),
		hintTextFor('interrupted', { task: { result: { did: '交付了什么：已交卷' } } }),
		hintTextFor('exhausted', { task: { result: { did: '交付了什么：已交卷' } } }),
		hintTextFor('missing', { tasks: [hints.hintFactOf({ id: 't-hint', status: 'missing' })] }),
		hintTextFor('paused', { judgment: 'rejected', judgmentReason: '验收没通过：缺证据', planBlocked: true }),
	];
	const mentioned = new Set();
	for (const text of texts) {
		for (const token of text.match(/hub_[a-z_]+/g) ?? []) mentioned.add(token);
	}
	// 每条出路的核心动作都得提到（否则「一个都不提」也能过）。
	// P1：hub_budget 已删，不再要求提示里出现。
	for (const action of ['hub_send', 'hub_plan', 'hub_spawn', 'hub_status', 'hub_accept', 'hub_cancel']) {
		assert.ok(mentioned.has(action), `提示里缺动作 ${action}：${[...mentioned].join(',')}`);
	}
	for (const token of mentioned) assert.ok(names.has(token), `提示里提到了不存在的工具：${token}（真实：${[...names].join(', ')}）`);
});

await ok('⑦ hub_plan read 真的渲染「卡住原因 + 现在能做」，含计划级「直接派新任务」', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '读侧给出路', delivery: 'shared' });
	const stuck = await taskAt(plan.id, 'develop', 'blocked', 'worker 未调用 hub_report');
	const text = await readText(plan.id);
	assert.match(text, /- \[blocked\] develop /, text);
	assert.match(text, /卡住原因：任务 t-[\w-]+ 处于 waiting（原始记录：worker 未调用 hub_report）/, text);
	assert.match(text, /现在能做：先照原始 reason 修前提，修完 hub_send task=t-[\w-]+ 续跑/, text);
	// A 之后成立的那条出路：计划级 blocked 且没有 running 步 → 直接派新任务，进来自动回 active。
	assert.match(text, /现在能做：计划派生 blocked 且没有 running 步——直接 hub_spawn planId=[\w-]+ stepId=develop 派新任务/, text);
	assert.match(text, /派进去这一步就派生 running、计划自动回 active/, text);
	cleanup(stuck.id);
	// 对照：没有卡点的计划不产出「卡住原因」（提示只跟着 blocked 步走）。
	const clean = await planStore.createPlan({ parentSessionId: 'web-main', goal: '没有卡点', delivery: 'shared' });
	const cleanText = await readText(clean.id);
	assert.doesNotMatch(cleanText, /卡住原因/, cleanText);
});

await ok('⑧ 判断 rejected：只能再判一次（accepted / waived）', async () => {
	const text = hintTextFor('done', { judgment: 'rejected', judgmentReason: '验收没通过：缺证据' });
	assert.match(text, /卡住原因：这一步的判断是 rejected（原始记录：验收没通过：缺证据）/, text);
	assert.match(text, /判断只能追加——hub_plan update plan=p-hint step=develop acceptance=accepted reason=… 再判一次/, text);
	// done 的事实本身也不该被提示 hub_send（终态）；它的出路是判断。
	assert.ok(!hintTextFor('done').includes('hub_send'), 'done 是终态，不许提示 hub_send');
	assert.match(hintTextFor('done'), /任务已经 done，卡在判断/, hintTextFor('done'));
	// 任务记录查不到：不猜状态，先核对。
	assert.match(
		hintTextFor('missing', { tasks: [{ id: 't-gone', situation: 'missing', status: 'missing' }] }),
		/任务记录查不到/,
		'查不到也要给出路',
	);
});

await ok('⑨ hub_plan read：interrupted 已交卷的真实任务，出路指向 hub_accept（不提示 hub_send）', async () => {
	// 真实任务记录（不是纯函数夹具）：`hintFactOf` 必须从任务的 `result.did` / `history` 读出这两件事。
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '重启打断但已经交卷', delivery: 'shared' });
	const task = await taskAt(plan.id, 'develop', 'interrupted', 'process-restart');
	await taskStore.patchTask(task.id, {
		result: { outcome: 'done', did: '交付了什么：改了读侧提示', how: '先读被调方', pitfalls: [], tools: ['edit'], evidence: [] },
	});
	const text = await readText(plan.id);
	assert.match(text, /- \[blocked\] develop /, text);
	assert.match(text, /卡住原因：任务 t-[\w-]+ 处于 waiting（原始记录：process-restart）/, text);
	assert.match(text, /已经交过卷/, text);
	assert.match(text, /hub_accept task=t-[\w-]+/, text);
	assert.ok(!text.includes('hub_send'), `已交卷的 interrupted 不许提示 hub_send：\n${text}`);
	cleanup(task.id);
});

await ok('⑩ 混合步（running + exhausted/interrupted）：派生 running 时也要给停住的任务出路', async () => {
	// 清单 #6：`deriveStepStatus` 先判 running，于是「同一步里一个还在跑、另一个已经 exhausted / interrupted」
	// 派生 running，提示一条都不出。话术早就在 `plan-hints.ts` 里，缺的是入口。
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '混合步也要给出路', delivery: 'shared' });
	const running = await taskAt(plan.id, 'develop', 'running');
	const burned = await taskAt(plan.id, 'develop', 'exhausted', 'token 预算用尽（200000/200000）');
	const broken = await taskAt(plan.id, 'develop', 'interrupted', 'process-restart');
	const before = await planStore.getPlan(plan.id);
	assert.equal(before.steps.find((step) => step.id === 'develop').status, 'running', '夹具：同一步里 running 优先');
	assert.equal(
		before.steps.some((item) => item.status === 'blocked'),
		false,
		'夹具：这一步是 running，所以一个 blocked 步都没有（修前提示全被跳过）',
	);
	const text = await readText(plan.id);
	// 修前：`blockedStepHints` 只在派生 blocked 时调用 → 下面每一条都不出现。
	assert.match(text, /停住的任务（这一步派生 running，不是 blocked）/, text);
	assert.match(text, new RegExp(`卡住原因：任务 ${burned.id} 处于 waiting（原始记录：token 预算用尽`), text);
	assert.match(text, new RegExp(`任务停在等待（预算用尽的迁移别名）：hub_send task=${burned.id}`), text);
	assert.match(text, new RegExp(`卡住原因：任务 ${broken.id} 处于 waiting（原始记录：process-restart）`), text);
	assert.match(text, new RegExp(`hub_send task=${broken.id} text=… 续跑`), text);
	// 还活着的任务不是「停住」：running 的那一条不许出现在提示里（提示只跟停住的任务走）。
	assert.doesNotMatch(text, new RegExp(`${running.id} 处于 running`), `在跑的任务不该进「停住」提示：\n${text}`);
	// 计划没派生 blocked，计划级「直接派新任务」那条不该出现（它的前提是「没有 running 步」）。
	assert.doesNotMatch(text, /计划派生 blocked 且没有 running 步/, text);
	await cleanup(running.id);
	await cleanup(burned.id);
	await cleanup(broken.id);
});

await ok('⑩ 混合步（running + 已交卷的 interrupted）：出路是验收，不是发话', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '混合步里的已交卷任务', delivery: 'shared' });
	const running = await taskAt(plan.id, 'develop', 'running');
	const broken = await taskAt(plan.id, 'develop', 'interrupted', 'process-restart');
	await taskStore.patchTask(broken.id, {
		result: { outcome: 'done', did: '交付了什么：报告已经在手上', how: 'h', pitfalls: [], tools: [], evidence: [] },
	});
	const text = await readText(plan.id);
	assert.match(text, /停住的任务（这一步派生 running，不是 blocked）/, text);
	assert.match(text, /已经交过卷/, text);
	assert.match(text, new RegExp(`hub_accept task=${broken.id}`), text);
	// 反向：已交卷的 interrupted 不许提示 hub_send（续跑会清掉报告）。
	assert.doesNotMatch(text, /hub_send/, `已交卷的混合步不许提示 hub_send：\n${text}`);
	await cleanup(running.id);
	await cleanup(broken.id);
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-blocked-hints',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败：${failures.join('；')}` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
