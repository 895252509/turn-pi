#!/usr/bin/env node
/**
 * 回归检查：计划终态化（P1.5）—— close / 冻结 / supersedes / main 步骤派生 / rev 乐观锁 / 待关闭提示。
 *
 *   node scripts/check-hub-plan-close.mjs
 *
 * 守住的边界：
 *  - close 必填（outcome 枚举 + reason）、落 close.outcome / derivedAtClose / by / at；
 *  - 关闭后一律只读：update（含 note / acceptance / verify）、挂子计划、派任务全部 E_PLAN_CLOSED；
 *  - 子计划没全终态时不许关父计划（E_PLAN_OPEN_CHILDREN）；
 *  - worker 只能关自己的子计划（顶层 / 别人的 → E_PLAN_FORBIDDEN）；
 *  - `owner=main` 的步骤：有证据 + 状态显式写过 → 派生 done，否则 pending；
 *  - rev 乐观锁：**必传**（K19）——不符 → E_PLAN_STALE（报文给当前 rev），缺了 → E_PLAN_REV_REQUIRED；
 *  - `[待关闭]` 判定与「只提一次」的收件箱提示（绝不自动关闭）；
 *  - 补录脚本默认 dry-run、需要 --write。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-plan-close-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
const tasksDir = join(hubDir, 'tasks');
const inboxDir = join(hubDir, 'inbox');
mkdirSync(plansDir, { recursive: true });
mkdirSync(tasksDir, { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;
process.env.PI_HUB_PLAN_MAX_DEPTH = '3';
process.env.PI_HUB_PLAN_MAX_FANOUT = '4';
// 补录脚本的备份落点：别写真的 /runtime/archive。
process.env.PI_ARCHIVE_DIR = join(sandbox, 'archive');

const derive = await import(join(root, 'server/hub/plan-derive.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));

/**
 * K19：`updatePlan` / `closePlan` 的 `rev` 必传——夹具跟工具调用方一样，写之前先「read」拿最新 rev。
 * 想显式测旧 / 错版本时在 input 里自带 `rev`（显式值优先）。
 */
const revOf = async (id) => (await planStore.getPlan(id)).rev;
const updatePlan = async (id, input) => planStore.updatePlan(id, { rev: await revOf(id), ...input });
const closePlan = async (id, input) => planStore.closePlan(id, { rev: await revOf(id), ...input });

const planTree = await import(join(root, 'server/hub/plan-tree.ts'));
const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const { createHubTools } = await import(join(root, 'server/hub-tools.ts'));

// spawn 的绑定校验要一个（假的）中枢：不建模型、不碰真 git / worktree。
const cards = {
	'agent-dev': { id: 'agent-dev', kind: 'domain', domain: 'ci', maxActive: 2, tools: ['read', 'bash', 'edit'] },
};
hubContracts.initHub({
	registry: {
		async start() {
			throw new Error('这个测试不应该真起会话');
		},
		async open() {},
		find() {
			return undefined;
		},
	},
	wire() {},
	readCard: async (id) => cards[id],
	listCards: async () => Object.values(cards),
	forkCard: async () => cards['agent-dev'],
	countAgents: async () => 1,
	workspaceInfo: (id) => ({ id: id ?? 'ws', kind: 'git', readonly: false, root: '/tmp/ws' }),
	isGitWorkspace: async () => true,
	isWriteTool: (name) => ['bash', 'edit', 'write'].includes(name),
	isApprovalPending: () => false,
	emit() {},
});
const caller = { sessionId: 'web-main', taskId: null, workspaceId: 'ws' };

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
		assert.equal(error?.code, code, `期望 ${code}，实际 ${error?.code ?? error}`);
		return error;
	}
	throw new Error(`期望抛 ${code}，实际成功`);
}

const toolOf = (sessionId, cardKind = 'orchestrator') =>
	createHubTools({ sessionId, cardKind, agentId: 'main' }).find((item) => item.name === 'hub_plan');
const readText = async (planId, sessionId = 'web-main') =>
	(await toolOf(sessionId).execute('x', { op: 'read', plan: planId })).content[0].text;

/** 把每一步都判 accepted（P3：状态不能手写，判断必须逐步给）。 */
async function acceptAll(planId, evidence = ['主脑逐条核对']) {
	const plan = await planStore.getPlan(planId);
	for (const step of plan.steps) {
		await updatePlan(planId, { step: step.id, acceptance: 'accepted', evidence });
	}
	return planStore.getPlan(planId);
}

/** 一个「活着的 5 步计划」：每步都有判断（accepted）+ 可核对的证据。 */
async function liveGitPlan(goal, extra = {}) {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal, delivery: 'git', ...extra });
	const evidence = {
		dispatch: ['派活记录：t-xxx'],
		accept: ['主脑逐条核对 diff'],
		develop: ['commit abc1234'],
		merge: ['PR #1 merged', 'merge commit 0123456789abcdef0123456789abcdef01234567'],
		cleanup: ['分支已删'],
	};
	for (const step of plan.steps) {
		await updatePlan(plan.id, { step: step.id, acceptance: 'accepted', evidence: evidence[step.id] });
	}
	return planStore.getPlan(plan.id);
}

await ok('close 必填：outcome 必须合法，reason 不能空（E_PLAN_CLOSE）', async () => {
	const plan = await planStore.createPlan({ parentSessionId: 'web-main', goal: '必填校验', delivery: 'shared' });
	const bad = await rejectionCode(
		() => closePlan(plan.id, { outcome: 'finished', reason: 'x', by: 'main', actorSessionId: 'web-main' }),
		'E_PLAN_CLOSE',
	);
	assert.match(bad.message, /done \/ blocked \/ cancelled/, bad.message);
	await rejectionCode(
		() => closePlan(plan.id, { outcome: 'done', reason: '   ', by: 'main', actorSessionId: 'web-main' }),
		'E_PLAN_CLOSE',
	);
	// 校验失败不能留下半截 close。
	const after = await planStore.getPlan(plan.id);
	assert.equal(after.close, null, '拒绝的 close 不能落盘');
});

await ok('close 成功：outcome/derivedAtClose 都留痕，closed=true，rev +1', async () => {
	const plan = await liveGitPlan('终态化：关闭留痕');
	const before = plan.rev;
	const derivedBefore = derive.planDerivedStatus(plan, new Map()).status;
	assert.equal(derivedBefore, 'done', 'main 步骤有证据 + 显式 done 时计划派生 done');
	const closed = await closePlan(plan.id, {
		outcome: 'done',
		reason: 'PR 已合并，清理已完成',
		evidence: ['PR #111', 'merge commit 0123456'],
		by: 'main',
		actorSessionId: 'web-main',
		now: 1700000000000,
	});
	assert.equal(closed.close.outcome, 'done');
	assert.equal(closed.close.reason, 'PR 已合并，清理已完成');
	assert.deepEqual(closed.close.evidence, ['PR #111', 'merge commit 0123456']);
	// derivedAtClose 是进度层快照（phase + counts），不是手写的状态字符串。
	assert.equal(closed.close.derivedAtClose.phase, 'settled', '关那一刻的进度投影是 settled');
	assert.deepEqual(
		Object.keys(closed.close.derivedAtClose.counts).sort(),
		['awaitingAccept', 'cancelledAfterReport', 'cancelledBare', 'done', 'failed', 'running'],
		'快照带 counts 六项',
	);
	assert.equal(closed.close.by, 'main');
	assert.equal(closed.close.at, 1700000000000);
	assert.equal(closed.rev, before + 1, '写盘 rev +1');
	assert.equal(planStore.planView(closed).closed, true, 'planView.closed 为 true');
	// 只有 close 能改状态：outcome 不改写记录值（记录值是历史，不动）。
	assert.equal(closed.status, plan.status, 'close 不改手写 status（判断在 close.outcome 里）');

	const text = await readText(plan.id);
	assert.match(text, /closed:done/, text);
	assert.match(text, /关闭理由：PR 已合并，清理已完成/, text);
	assert.match(text, /关闭时进度 settled/, text);
	assert.doesNotMatch(text, /\[待关闭\]/, '关了就不再提示待关闭');
	// 重开也只读：再关一次是 E_PLAN_CLOSED。
	await rejectionCode(
		() => closePlan(plan.id, { outcome: 'cancelled', reason: 'x', by: 'main', actorSessionId: 'web-main' }),
		'E_PLAN_CLOSED',
	);
});

await ok('关闭后只读：update（含 note/acceptance/verify）→ E_PLAN_CLOSED', async () => {
	const plan = await liveGitPlan('关闭后拒改');
	await closePlan(plan.id, { outcome: 'done', reason: '收口', by: 'main', actorSessionId: 'web-main' });
	for (const input of [
		{ note: '事后补一句' },
		{ step: 'develop', note: '事后补一句' },
		{ step: 'develop', acceptance: ['新验收'] },
		{ step: 'develop', verify: 'npm test' },
		{ step: 'develop', status: 'running' },
		{ planStatus: 'active' },
	]) {
		const error = await rejectionCode(() => updatePlan(plan.id, input), 'E_PLAN_CLOSED');
		assert.match(error.message, /关闭后一律只读/, error.message);
	}
	// 历史就是历史：磁盘上的记录值没被改成 running。
	const raw = JSON.parse(readFileSync(join(plansDir, `${plan.id}.json`), 'utf8'));
	assert.equal(raw.steps.find((step) => step.id === 'develop').status, 'done');
	assert.equal(raw.close.outcome, 'done');
});

await ok('冻结：已关闭计划不能再挂子计划（E_PLAN_CLOSED）', async () => {
	const parent = await liveGitPlan('已关闭的父计划');
	await closePlan(parent.id, { outcome: 'done', reason: '完成', by: 'main', actorSessionId: 'web-main' });
	const error = await rejectionCode(
		() =>
			planStore.createPlan({
				parentSessionId: 'web-main',
				goal: '挂到已关闭计划下',
				delivery: 'shared',
				parentPlanId: parent.id,
				parentStepId: 'develop',
			}),
		'E_PLAN_CLOSED',
	);
	assert.match(error.message, /不能再挂子计划/, error.message);
});

await ok('冻结：往已关闭的计划派任务 → E_PLAN_CLOSED（spawn 真跑，不是看源码）', async () => {
	const plan = await liveGitPlan('已关闭计划不能派活');
	// 五步都 done 时 plan.status 已经是 done；关之前先确认一下，免得测的是 E_PLAN_STATE。
	assert.equal(plan.status, 'done');
	await closePlan(plan.id, { outcome: 'done', reason: '收口', by: 'main', actorSessionId: 'web-main' });
	const error = await rejectionCode(
		() =>
			hubSpawn.spawnTask(
				{ planId: plan.id, stepId: 'develop' },
				{ goal: 'x', agent: 'agent-dev', delivery: 'git', stage: 'develop' },
				caller,
			),
		'E_PLAN_CLOSED',
	);
	assert.match(error.message, /已关闭/, error.message);
	assert.match(error.message, /新开计划/, error.message);
});

await ok('子计划没全终态时不许关父计划（E_PLAN_OPEN_CHILDREN）', async () => {
	const parent = await liveGitPlan('父计划');
	const child = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '子计划',
		delivery: 'shared',
		parentPlanId: parent.id,
		parentStepId: 'develop',
	});
	const error = await rejectionCode(
		() => closePlan(parent.id, { outcome: 'done', reason: '父先关', by: 'main', actorSessionId: 'web-main' }),
		'E_PLAN_OPEN_CHILDREN',
	);
	assert.match(error.message, new RegExp(child.id), error.message);
	// 子计划先关（先补判断），父计划就能关。
	await acceptAll(child.id);
	await closePlan(child.id, { outcome: 'done', reason: '子做完了', by: 'main', actorSessionId: 'web-main' });
	const closedParent = await closePlan(parent.id, {
		outcome: 'done',
		reason: '子计划已终态',
		by: 'main',
		actorSessionId: 'web-main',
	});
	assert.equal(closedParent.close.outcome, 'done');
});

await ok('worker 只能关自己的子计划：顶层 / 别人的 → E_PLAN_FORBIDDEN', async () => {
	// 顶层计划：worker 不能关。
	const top = await planStore.createPlan({ parentSessionId: 'web-main', goal: '顶层', delivery: 'shared' });
	const error = await rejectionCode(
		() => closePlan(top.id, { outcome: 'cancelled', reason: '不想干了', by: 'worker', actorSessionId: 's-work-1' }),
		'E_PLAN_FORBIDDEN',
	);
	assert.match(error.message, /worker 只能关自己的子计划/, error.message);

	// 子计划：worker 建的就是它的；别人的不行。
	const parent = await planStore.createPlan({ parentSessionId: 'web-main', goal: '父', delivery: 'shared' });
	const own = await planStore.createPlan({
		parentSessionId: 's-work-1',
		goal: 'worker 自己的子计划',
		delivery: 'shared',
		parentPlanId: parent.id,
		parentStepId: 'develop',
	});
	const other = await planStore.createPlan({
		parentSessionId: 's-work-2',
		goal: '别人的子计划',
		delivery: 'shared',
		parentPlanId: parent.id,
		parentStepId: 'develop',
	});
	await rejectionCode(
		() => closePlan(other.id, { outcome: 'done', reason: 'x', by: 'worker', actorSessionId: 's-work-1' }),
		'E_PLAN_FORBIDDEN',
	);
	// 关计划要求每一步都有判断：worker 关自己的子计划前也要有（它自己能写自己的计划）。
	await acceptAll(own.id, ['worker 自查通过']);
	const closed = await closePlan(own.id, {
		outcome: 'cancelled',
		reason: '子任务不需要了',
		by: 'worker',
		actorSessionId: 's-work-1',
	});
	assert.equal(closed.close.by, 'worker');
	assert.equal(closed.close.outcome, 'cancelled');
	// 主脑关别人的计划也不行（工具层已经挡过一次，这里守 store）。
	await rejectionCode(
		() => closePlan(other.id, { outcome: 'done', reason: 'x', by: 'main', actorSessionId: 'web-main' }),
		'E_PLAN_FORBIDDEN',
	);
});

await ok('owner=main 步骤派生：只看判断（accepted → done，rejected → blocked，pending → pending）', () => {
	const empty = new Map();
	assert.equal(derive.deriveStepStatus({ taskIds: [], acceptance: { state: 'accepted' } }, empty), 'done');
	assert.equal(derive.deriveStepStatus({ taskIds: [], acceptance: { state: 'rejected' } }, empty), 'blocked');
	// 记录值不再参与派生：光写过 status=done 不算数（P3 起也不允许写）。
	assert.equal(derive.deriveStepStatus({ taskIds: [], status: 'done', evidence: ['x'] }, empty), 'pending');
	// 绑了任务的步骤：事实比判断强——任务还在跑，判 accepted 也不能变 done。
	assert.equal(
		derive.deriveStepStatus({ taskIds: ['t-a'], acceptance: { state: 'accepted' } }, new Map([['t-a', 'running']])),
		'running',
	);
	// 任务全 done 但还没下判断 → awaiting_accept；judged rejected → blocked。
	assert.equal(derive.deriveStepStatus({ taskIds: ['t-a'] }, new Map([['t-a', 'done']])), 'awaiting_accept');
	assert.equal(
		derive.deriveStepStatus({ taskIds: ['t-a'], acceptance: { state: 'rejected' } }, new Map([['t-a', 'done']])),
		'blocked',
	);
	// 计划级：5 步 git 模板，全部有判断 accepted、任务都 done → done。
	const steps = [
		{ taskIds: [], acceptance: { state: 'accepted' } },
		{ taskIds: ['t-dev'], acceptance: { state: 'accepted' } },
		{ taskIds: [], acceptance: { state: 'accepted' } },
		{ taskIds: ['t-merge'], acceptance: { state: 'accepted' } },
		{ taskIds: [], acceptance: { state: 'accepted' } },
	];
	const statuses = new Map([['t-dev', 'done'], ['t-merge', 'done']]);
	assert.equal(
		derive.derivePlanStatus(steps.map((step) => derive.deriveStepStatus(step, statuses))),
		'done',
	);
});

await ok('rev 乐观锁：rev 不符 → E_PLAN_STALE；缺 rev → E_PLAN_REV_REQUIRED（K19 不再「不带就跳过」）', async () => {
	const plan = await liveGitPlan('乐观锁');
	const rev = (await planStore.getPlan(plan.id)).rev;
	const error = await rejectionCode(() => updatePlan(plan.id, { note: '并发写入', rev: rev + 99 }), 'E_PLAN_STALE');
	assert.match(error.message, new RegExp(`rev=${rev}`), error.message);
	assert.match(error.message, /hub_plan read/, error.message);
	// 带对的 rev 能写，写完 rev+1。
	const okPlan = await updatePlan(plan.id, { step: 'cleanup', note: '带 rev 写入', rev });
	assert.equal(okPlan.rev, rev + 1);
	// 不带 rev：K19 起直接拒（上面这个 updatePlan 夹具会自动补 rev，所以这里走裸入口）。
	const missing = await rejectionCode(
		() => planStore.updatePlan(plan.id, { step: 'cleanup', note: '不带 rev' }),
		'E_PLAN_REV_REQUIRED',
	);
	assert.match(missing.message, /hub_plan read/, missing.message);
	assert.equal((await planStore.getPlan(plan.id)).rev, rev + 1, '被拒的写入不能推进 rev');
	// read 输出里要能看到 rev。
	const text = await readText(plan.id);
	assert.match(text, new RegExp(`rev ${rev + 1}`), text);
});

await ok('supersedes：只能指向已关闭的计划，树里只是 history 链接（不是子节点）', async () => {
	const open = await planStore.createPlan({ parentSessionId: 'web-main', goal: '还没关的旧计划', delivery: 'shared' });
	await rejectionCode(
		() =>
			planStore.createPlan({
				parentSessionId: 'web-main',
				goal: '接替一个没关的计划',
				delivery: 'shared',
				supersedesPlanId: open.id,
			}),
		'E_PLAN_SUPERSEDES',
	);
	await rejectionCode(
		() => planStore.createPlan({ parentSessionId: 'web-main', goal: 'x', delivery: 'shared', supersedesPlanId: 'p-nope-0001' }),
		'E_PLAN_SUPERSEDES',
	);
	const old = await liveGitPlan('旧计划');
	await closePlan(old.id, { outcome: 'done', reason: '旧目标已完成', by: 'main', actorSessionId: 'web-main' });
	const next = await planStore.createPlan({
		parentSessionId: 'web-main',
		goal: '新计划（接着干）',
		delivery: 'shared',
		supersedesPlanId: old.id,
	});
	assert.equal(next.supersedesPlanId, old.id);
	assert.equal(next.parentPlanId, null, 'supersedes 不是父子关系');
	const tree = planTree.assemblePlanTree([await planStore.getPlan(old.id), next], [], { includeDone: true });
	const node = tree.plans.find((item) => item.id === next.id);
	assert.deepEqual(node.history, [old.id], 'tree 里作为 history 链接显示');
	const oldNode = tree.plans.find((item) => item.id === old.id);
	assert.equal(oldNode.closed, true, '关闭的计划在树里可见（includeDone=1）');
	assert.equal(oldNode.close.outcome, 'done');
	assert.match(await readText(next.id), new RegExp(`接替已关闭的计划 ${old.id}`));
	// 默认树不输出已关闭计划（它是历史）。
	const filtered = planTree.assemblePlanTree([await planStore.getPlan(old.id), next], [], {});
	assert.equal(filtered.plans.some((item) => item.id === old.id), false);
});

await ok('[待关闭]：全部生效状态 done/skipped 且没关 → 提示；关了就不提示', async () => {
	assert.equal(derive.planNeedsClose(['done', 'skipped']), true);
	assert.equal(derive.planNeedsClose(['done', 'pending']), false);
	assert.equal(derive.planNeedsClose([]), false);

	const plan = await liveGitPlan('待关闭提示');
	const text = await readText(plan.id);
	assert.match(text, /\[待关闭\]/, text);
	const tree = planTree.assemblePlanTree([plan], [], { includeDone: true });
	assert.equal(tree.plans[0].needsClose, true);
	// 关了就都不提示。
	await closePlan(plan.id, { outcome: 'done', reason: '收口', by: 'main', actorSessionId: 'web-main' });
	assert.doesNotMatch(await readText(plan.id), /\[待关闭\]/);
	const closedTree = planTree.assemblePlanTree([await planStore.getPlan(plan.id)], [], { includeDone: true });
	assert.equal(closedTree.plans[0].needsClose, false);
});

await ok('启动提示只提一次：nudgeAt 去重，且绝不自动关闭', async () => {
	const plan = await liveGitPlan('只提一次');
	const first = await planStore.nudgeClosablePlans(1700000001000);
	assert.ok(first.includes(plan.id), `第一轮要提醒 ${plan.id}，实际 ${first.join(',')}`);
	const after = await planStore.getPlan(plan.id);
	assert.equal(after.nudgeAt, 1700000001000, '用 nudgeAt 去重');
	assert.equal(after.close, null, '绝不自动关闭');
	const inbox = readFileSync(join(inboxDir, 'web-main.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
	const hit = inbox.filter((entry) => entry.id === `msg-plan-closable-${plan.id}`);
	assert.equal(hit.length, 1, '收件箱里只有一条');
	assert.match(hit[0].text, /hub_plan close/);
	const second = await planStore.nudgeClosablePlans(1700000002000);
	assert.equal(second.includes(plan.id), false, '第二轮不再提');
});

await ok('补录脚本：默认 dry-run 不落盘，5 个目标各一条', async () => {
	const fixture = join(sandbox, 'backfill-runtime');
	const fixturePlans = join(fixture, 'hub', 'plans');
	mkdirSync(fixturePlans, { recursive: true });
	const ids = ['p-mwuk50c8-e358', 'p-mwuni7n3-9260', 'p-mwvfu33r-f096', 'p-mwvhd05l-a8fe', 'p-mwvid5qp-8c8d'];
	ids.forEach((id, index) => {
		const pr = [105, 106, 107, 109, 110][index];
		writeFileSync(
			join(fixturePlans, `${id}.json`),
			JSON.stringify({
				v: 1,
				id,
				parentSessionId: 'web-main',
				goal: `历史计划 ${pr}`,
				delivery: 'git',
				status: 'done',
				rev: 7,
				steps: [
					{ id: 'merge', title: '合并', kind: 'merge', owner: 'worker', status: 'done', taskIds: [], dependsOn: [], acceptance: [], note: '', evidence: [`PR #${pr} https://gitea.example/x/y/pulls/${pr}`] },
				],
				createdAt: 1,
				updatedAt: 1,
			}),
			'utf8',
		);
	});
	const script = join(root, 'scripts/hub-plan-close-backfill.mjs');
	const childEnv = { ...process.env, PI_HUB_DIR: join(fixture, 'hub') };
	const output = execFileSync(process.execPath, [script, '--runtime', fixture], { encoding: 'utf8', env: childEnv });
	for (const id of ids) assert.match(output, new RegExp(`\\[plan\\] ${id}`), output);
	assert.match(output, /需补录 5 个/);
	assert.match(output, /dry-run：没有写盘/);
	const untouched = JSON.parse(readFileSync(join(fixturePlans, `${ids[0]}.json`), 'utf8'));
	assert.equal(untouched.close, undefined, 'dry-run 不能写 close');

	// 同一条名单再跑一次 dry-run 也幂等（没有 close 就还是 5 个）。
	const again = execFileSync(process.execPath, [script, '--runtime', fixture], { encoding: 'utf8', env: childEnv });
	assert.match(again, /需补录 5 个/);
	assert.equal(existsSync(join(sandbox, 'archive', 'x')), false, 'dry-run 不产生备份');
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败：`);
	for (const name of failures) console.error(' - ' + name);
}

await reportGate({
	name: 'check-hub-plan-close',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `\n${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
