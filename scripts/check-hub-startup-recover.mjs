#!/usr/bin/env node
/**
 * 回归检查：启动归一（只记账）+ 启动自动续跑（K12）。
 *
 *   node scripts/check-hub-startup-recover.mjs
 *
 * 改 `server/**` 触发 node --watch 重启，正在跑的班次当场死掉，任务停在 `interrupted`。
 * 启动时两步：
 *   - `recoverInterruptedTasks()`：**已经交过卷**（`result.did` 有正文）的 → 补回 `reported`，
 *     它绝不唤醒会话（不起 turn、不 hub_send、不发消息）；
 *   - `autoResumeInterrupted()`：**没交卷**（干到一半）的 → 重开会话 + 注入一句话（只有一句）
 *     → `interrupted → running`（`ref=auto-resume`）；不设配额上限，但尊重 `PI_HUB_MAX_LIVE`。
 *
 * 锁这些事：
 *   1. interrupted + 有 result + 新鲜 → reported；
 *   2. interrupted + 无 result → 启动归一不动（只列进 skipped）；
 *   3. interrupted + 有 result + 超时效 → 状态不动，只打 `staleAt`；
 *   4. 超过单次上限 → 不处理（deferred），保持 interrupted；
 *   5. `PI_HUB_STARTUP_RECOVER=off` → 启动归一什么都不做，也不产生会话；
 *   6. ① 无正文的 interrupted → 会话被 reopen、注入文本正是那**一句**、状态回 running；
 *   7. ② 有正文的仍走 reported（不回归旧行为）；
 *   8. ③ `PI_HUB_AUTO_RESUME=off` → 零动作（状态保持 interrupted）；
 *   9. ④ 槽满 → 留 interrupted + deferred，腾槽后由 pump 路径补拉；
 *  10. ⑤ 没有被打断任务 → 不开核对轮（假注册表：open / prompt 次数均为 0）；
 *  11. ⑥ 真有被打断任务 → 给派活会话开**一轮**极短提示（不列任务）；同一进程只开一轮；
 *  12. ⑦ 派活者的 `parent.agent` 是**客户端 id**（`web-d17d19a6` 这类，不是角色名）→ 提示仍要发到
 *      `parent.sessionId`（P14：拿 agent 名当角色判据会把主脑自己派的任务全滤掉）；同一会话派的多个
 *      任务只发**一条**；
 *  13. ⑧ 两个不同的派活会话 → 各发各的（没记 domain 的回落 general）；
 *  14. ⑨ `parent.sessionId` 就是任务自己的 `sessionId`（不该发生）→ 跳过，不发提示。
 *  15. ⑩ 重启残留 `running` + 会话能重开 → **只记 `resumed`，一条 `session_lost` 都没有**；
 *      `debt.since` 仍是第一次起跑时刻（续跑不重开账）。
 *  16. ⑩b 残留 running + 停机时在飞的那一轮 → 零时长结掉（`startTurn` 能写新起点，`activeMs` 不吃停机）。
 *  17. ⑪ 重启残留 `running` + 会话打不开 → 记 `session_lost` + 明确欠账（system 的 resume），不写 `resumed`。
 *  18. ⑫ 槽满的残留 → 对账先落 `session_lost`，腾槽后补拉成 `resumed`（不多写丢失）。
 *  19. ⑬ 残留 running + 已交卷 + 超时效 → 不续跑，记 `session_lost` + `staleAt`。
 *  20. ⑭ 残留 running + 已交卷 + 新鲜 → 补成 `reported`，同时结掉在飞那一轮（不写 `session_lost`）。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-startup-recover-'));
const sessionDir = join(dir, 'sessions');

process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'runtime', 'hub');
process.env.PI_SESSION_DIR = sessionDir;
process.env.PI_MCP = '0';
for (const path of [process.env.PI_RUNTIME_DIR, sessionDir]) mkdirSync(path, { recursive: true });
delete process.env.PI_HUB_STARTUP_RECOVER;
delete process.env.PI_HUB_STARTUP_RECOVER_MAX;
delete process.env.PI_HUB_STARTUP_RECOVER_STALE_MS;
delete process.env.PI_HUB_AUTO_RESUME;

const hubStore = await import(join(root, 'server/hub/task-store.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubClosing = await import(join(root, 'server/hub/closing.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubDecisions = await import(join(root, 'server/hub/decisions.ts'));
const hubFlow = await import(join(root, 'server/hub/decisions-flow.ts'));
const hubAccept = await import(join(root, 'server/hub/accept.ts'));

/* --------------------- 假会话层（只记调用，不建真会话） --------------------- */

const opened = [];
const prompted = [];
/** 重开的班次会话有没有挂回轮次钩子（正常派活的那一套）。 */
const attached = [];

function resetCalls() {
	opened.length = 0;
	prompted.length = 0;
	attached.length = 0;
}

hubContracts.initHub({
	registry: {
		// 自动续跑只重开已有会话，起新会话就是错的。
		start: async () => {
			throw new Error('自动续跑不该起新会话');
		},
		open: async (options) => {
			opened.push({ ...options });
			// 构造「会话打不开」的现场（会话文件没了 / 损坏）：这是「无法恢复」的唯一入口。
			if (String(options.sessionId ?? '').includes('missing')) {
				throw new Error(`ENOENT：会话文件不存在（${options.sessionId}）`);
			}
			return {
				id: options.clientId,
				sessionId: options.sessionId,
				busy: false,
				async prompt(text) {
					prompted.push({ sessionId: options.sessionId, text });
				},
				async abort() {},
			};
		},
		find: () => undefined,
	},
	wire: () => {},
	readCard: async (id) => ({ id, kind: 'domain', domain: 'docs', tools: [] }),
	listCards: async () => [],
	forkCard: async () => {
		throw new Error('no fork');
	},
	countAgents: async () => 0,
	workspaceInfo: () => undefined,
	isWriteTool: () => false,
	attachTaskSession: (task, chat) => {
		attached.push({ taskId: task.id, sessionId: chat.sessionId });
	},
	isApprovalPending: () => false,
	emit: () => {},
});

let passed = 0;
const failures = [];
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

/** 造一个「被重启打断」的任务：running → 可选写 result → session_lost（P1：落盘形状 = waiting + interrupted 标记）。 */
async function interruptedTask(goal, { result = null, startedAgo = 60_000, parent = { sessionId: 's-parent' } } = {}) {
	const started = Date.now() - startedAgo;
	const task = await hubStore.createTask({
		goal,
		agent: 'agent-recover',
		parent,
		now: started,
	});
	await hubStore.transition(task.id, 'running', { sessionId: `s-${task.id}` }, started);
	if (result) await hubStore.patchTask(task.id, { result });
	await hubStore.transition(task.id, 'session_lost', { error: 'process-restart' }, Date.now());
	return task.id;
}

/**
 * 造一个「进程重启后残留」的任务：还在 running，**没有** `session_lost`（新流程第一步之前的现场）。
 * 以前 `reconcileTasks` 一启动就把它写成 interrupted；现在要先尝试续跑，失败才记丢失。
 */
async function restartLeftover(goal, { sessionId = null, result = null, startedAgo = 60_000, parent = { sessionId: 's-parent' } } = {}) {
	const started = Date.now() - startedAgo;
	const task = await hubStore.createTask({ goal, agent: 'agent-recover', parent, now: started });
	await hubStore.transition(task.id, 'running', { sessionId: sessionId ?? `s-${task.id}` }, started);
	if (result) await hubStore.patchTask(task.id, { result });
	return task.id;
}

/**
 * 清场：前面用例留下的 interrupted / 占槽任务会干扰后面的断言（上限、并发槽都被吃掉）。
 * `cancelled` 是终态，归一 / 续跑都不会再碰它们。
 */
async function settleLeftovers() {
	for (const task of await hubStore.listTasks({ limit: 1000 })) {
		// P1：被打断 = waiting + interrupted 内部标记；一律取消清场。
		if (task.status === 'running' || task.status === 'waiting') {
			await hubStore.transition(task.id, 'cancelled', { error: null });
		}
	}
}

function reportResult(did) {
	return { outcome: 'done', did, how: 'h', pitfalls: [], tools: [], evidence: [] };
}

/** 会话目录必须一直是空的：归一不能起 turn、不能给会话发消息。 */
function assertNoSessionFiles() {
	assert.deepEqual(readdirSync(sessionDir), [], '启动归一不该产生/唤醒任何会话');
}

await ok('interrupted + 有 result + 新鲜 → reported（只记账）', async () => {
	const fresh = await interruptedTask('已交卷但被重启打断', { result: reportResult('写完了') });
	const missing = await interruptedTask('干到一半被打断');

	const out = await hubStore.recoverInterruptedTasks();
	assert.ok(out.reported.includes(fresh), `新鲜的已交卷任务该补成 reported，实际：${JSON.stringify(out)}`);
	const after = await hubStore.getTask(fresh);
	assert.equal(after.status, 'reported');
	assert.equal(after.error, null, '补记账后 environment 的 process-restart 不该留着');
	assert.equal(after.turnStartedAt, null, '归一不跑 turn');
	assert.equal(after.result.did, '写完了', '报的内容原样保留');
	// P1 复审：session_lost → reported 后 interrupted 必须清（否则 plan-hints 归回
	// interrupted 分组、canCancelTask 被错误置灰、hub_status 还说「等续跑」）。
	assert.equal(after.interrupted, false, 'reported 后 interrupted 必须清');

	// 没有 report 正文的：状态不动，只列进 skipped。
	assert.ok(out.skipped.includes(missing), '没有 result 的该列进 skipped');
	const untouched = await hubStore.getTask(missing);
	assert.equal(untouched.status, 'waiting', '没交卷的任务一律不动');
	assert.equal(untouched.interrupted, true, '被打断的内部标记要在');
	assert.equal(untouched.error, 'process-restart');
	assert.equal(untouched.staleAt ?? null, null, '没交卷的也不该被打 stale');
	assertNoSessionFiles();
});

await ok('interrupted + 有 result + 超时效 → 状态不动，只打 staleAt', async () => {
	process.env.PI_HUB_STARTUP_RECOVER_STALE_MS = '1000';
	try {
		const old = await interruptedTask('两分钟前就开始的旧打断', {
			result: reportResult('旧结论'),
			startedAgo: 120_000,
		});
		const out = await hubStore.recoverInterruptedTasks();
		assert.ok(out.stale.includes(old), `超时效的该标 stale，实际：${JSON.stringify(out)}`);
		const after = await hubStore.getTask(old);
		assert.equal(after.status, 'waiting', '超时效的连情形都不改');
		assert.equal(after.interrupted, true);
		assert.equal(typeof after.staleAt, 'number', '要留下 staleAt 标记');
		assert.equal(after.result.did, '旧结论', '不改报的内容');
		assertNoSessionFiles();
	} finally {
		delete process.env.PI_HUB_STARTUP_RECOVER_STALE_MS;
	}
});

await ok('超过单次上限 → 只处理前 N 条，其余保持 interrupted', async () => {
	// 先把前面用例留下的 interrupted 清掉（取消是终态，归一不会再碰），免得上限被它们吃掉。
	for (const leftover of await hubStore.listTasks({ status: 'waiting', limit: 100 })) {
		await hubStore.transition(leftover.id, 'cancelled', { error: null });
	}
	process.env.PI_HUB_STARTUP_RECOVER_MAX = '1';
	try {
		const first = await interruptedTask('上限内的第一条', { result: reportResult('一') });
		const second = await interruptedTask('上限外的第二条', { result: reportResult('二') });
		const out = await hubStore.recoverInterruptedTasks();
		assert.deepEqual(out.reported, [first], `上限 1 时只该处理最早的一条，实际：${JSON.stringify(out)}`);
		assert.deepEqual(out.deferred, [second], '超出上限的列进 deferred');
		assert.equal((await hubStore.getTask(second)).status, 'waiting', '超出上限的不处理');
		assert.equal((await hubStore.getTask(second)).interrupted, true);
		assertNoSessionFiles();
	} finally {
		delete process.env.PI_HUB_STARTUP_RECOVER_MAX;
	}
});

await ok('PI_HUB_STARTUP_RECOVER=off → 什么都不做', async () => {
	process.env.PI_HUB_STARTUP_RECOVER = 'off';
	try {
		const task = await interruptedTask('开关关掉时不处理', { result: reportResult('关') });
		const out = await hubStore.recoverInterruptedTasks();
		assert.equal(out.disabled, true);
		assert.deepEqual(out.reported, [], '关掉时不该补记账');
		assert.equal((await hubStore.getTask(task)).status, 'waiting');
		assertNoSessionFiles();
	} finally {
		delete process.env.PI_HUB_STARTUP_RECOVER;
	}
});

/* ------------------------- 启动自动续跑（K12） ------------------------- */

await ok('① 无正文 interrupted → 重开会话 + 只注入一句 + 回 running（ref=auto-resume）', async () => {
	await settleLeftovers();
	resetCalls();
	const goal = '重启后该被自动续跑的任务（目标不该出现在提示里）';
	const id = await interruptedTask(goal);
	const out = await hubStore.autoResumeInterrupted();
	assert.deepEqual(out.interrupted, [id], `该判出这一条，实际：${JSON.stringify(out)}`);
	assert.deepEqual(out.resumed, [id]);
	assert.deepEqual(out.deferred, []);
	assert.equal(out.disabled, false);

	// 会话被「重开」，不是新建：用的是任务自己的 sessionId / 岗位。
	const reopened = opened.filter((call) => call.sessionId === `s-${id}`);
	assert.equal(reopened.length, 1, `该按 task.sessionId 重开会话，实际：${JSON.stringify(opened)}`);
	assert.equal(reopened[0].agentId, 'agent-recover', '按任务上的岗位重开');
	// 重开的会话要挂回正常派活那套轮次钩子（activeMs / 用量 / 暂停消化 / 没交卷提醒），
	// 不然续跑出来的任务变成「在跑但没人记账」。
	assert.equal(attached.filter((item) => item.taskId === id).length, 1, '重开的会话要挂轮次钩子');
	assert.equal(attached.find((item) => item.taskId === id).sessionId, `s-${id}`);

	// 注入的就是那一句：只有一句、不含目标 / 判据字样。
	const injected = prompted.filter((item) => item.sessionId === `s-${id}`);
	assert.equal(injected.length, 1, '一个任务只注入一条提示');
	assert.equal(injected[0].text, hubStore.AUTO_RESUME_PROMPT);
	assert.equal(injected[0].text, '服务重启了，继续执行。');
	assert.equal(injected[0].text.split(/[。！？]/).filter(Boolean).length, 1, '只能有一句');
	assert.ok(!injected[0].text.includes(goal), '不能拼任务目标');
	for (const banned of ['目标', '验收', '判据', '步骤', '计划', 't-']) {
		assert.ok(!injected[0].text.includes(banned), `提示里不该出现「${banned}」`);
	}

	const after = await hubStore.getTask(id);
	assert.equal(after.status, 'running', '拉起来后该回 running');
	assert.equal(after.error, null, '续跑后 process-restart 那条原因就不成立了');
	// 续跑成功不写 session_lost：旧数据那一条保留，不能因为「又续跑了」再多一条。
	const events = await hubStore.getTaskEvents(id);
	assert.equal(events.filter((event) => event.kind === 'session_lost').length, 1, '不许追加新的 session_lost');
	const last = after.history.at(-1);
	assert.equal(last.s, 'running');
	assert.equal(last.by, 'system');
	assert.equal(last.ref, 'auto-resume');
	assert.equal(last.reason, 'process-restart', 'resumed 的 reason 要说清是进程重启');

	// 末条 history 不是 process-restart 的 interrupted（手动 / 别的原因打断）不归这里管：
	// 不能把「不是重启弄断的」任务自作主张拉起来。
	await settleLeftovers();
	resetCalls();
	const manual = await hubStore.createTask({ goal: '不是重启打断的', agent: 'agent-recover', parent: { sessionId: 's-parent' } });
	await hubStore.transition(manual.id, 'running', { sessionId: `s-${manual.id}` });
	await hubStore.transition(manual.id, 'session_lost', { error: null });
	const manualOut = await hubStore.autoResumeInterrupted();
	assert.deepEqual(manualOut.interrupted, [], `末条 ref 不是 process-restart 的不该被续跑，实际：${JSON.stringify(manualOut)}`);
	assert.equal((await hubStore.getTask(manual.id)).status, 'waiting');
	assert.equal((await hubStore.getTask(manual.id)).interrupted, true);
	assert.equal(opened.length, 0);
});

await ok('② 有正文 → 仍走 reported（不回归旧行为，也不续跑）', async () => {
	await settleLeftovers();
	resetCalls();
	const id = await interruptedTask('已经交过卷、被重启打断', { result: reportResult('写完了') });
	const recovered = await hubStore.recoverInterruptedTasks();
	assert.ok(recovered.reported.includes(id), `有正文的该补成 reported，实际：${JSON.stringify(recovered)}`);
	const out = await hubStore.autoResumeInterrupted();
	assert.deepEqual(out.interrupted, [], '已经 reported 的不归自动续跑管');
	assert.deepEqual(out.resumed, []);
	assert.equal((await hubStore.getTask(id)).status, 'reported', '有正文的仍走 reported');
	assert.equal(opened.length, 0, '不回归：没交卷才续跑，交过卷的不该碰会话');
	assert.equal(prompted.length, 0);

	// 有正文但过了时效（启动归一不补记账、仍停在 interrupted）的也不能续跑：
	// 那是「已经做完了、只是旧了」，拉起来等于重做。
	await settleLeftovers();
	resetCalls();
	process.env.PI_HUB_STARTUP_RECOVER_STALE_MS = '1000';
	try {
		const stale = await interruptedTask('旧打断但已交卷', { result: reportResult('旧结论'), startedAgo: 120_000 });
		const staleOut = await hubStore.recoverInterruptedTasks();
		assert.ok(staleOut.stale.includes(stale), `该标 stale，实际：${JSON.stringify(staleOut)}`);
		const autoOut = await hubStore.autoResumeInterrupted();
		assert.deepEqual(autoOut.interrupted, [], '有正文的（哪怕停在 interrupted）不归自动续跑管');
		assert.deepEqual(autoOut.resumed, []);
		assert.equal((await hubStore.getTask(stale)).status, 'waiting', '有正文的不拉起');
		assert.equal(opened.length, 0);
	} finally {
		delete process.env.PI_HUB_STARTUP_RECOVER_STALE_MS;
	}
});

await ok('③ PI_HUB_AUTO_RESUME=off → 零动作（状态保持 interrupted）', async () => {
	await settleLeftovers();
	resetCalls();
	process.env.PI_HUB_AUTO_RESUME = 'off';
	try {
		const id = await interruptedTask('开关关掉时不续跑');
		const out = await hubStore.autoResumeInterrupted();
		assert.equal(out.disabled, true);
		assert.deepEqual(out.resumed, [], '关掉时不该拉起任何任务');
		assert.deepEqual(out.deferred, []);
		const after = await hubStore.getTask(id);
		assert.equal(after.status, 'waiting', '关掉时状态完全不动');
		assert.equal(after.history.at(-1).ref, 'process-restart', '末条仍是重启打断，没被续跑改写');
		assert.equal(opened.length, 0, '关掉时连会话都不该打开');
		assert.equal(prompted.length, 0);
		assert.deepEqual(await hubStore.retryDeferredResumes(), [], '关掉时补拉也是零动作');
	} finally {
		delete process.env.PI_HUB_AUTO_RESUME;
	}
});

await ok('④ 槽满 → 留 interrupted + deferred，腾槽后由 pump 路径补拉', async () => {
	await settleLeftovers();
	resetCalls();
	// 占满并发槽：只有 running / waiting 占（occupiesSlot）。用 `waiting` 占位而不是 `running`：
	// 新流程里「重启残留的 running」本身就是待续跑的候选，拿它当纯占位会把「谁真的槽满」搅浑。
	const fillers = [];
	for (let index = 0; index < hubStore.HUB_LIMITS.maxLive; index += 1) {
		const filler = await hubStore.createTask({ goal: `占槽 ${index}`, agent: 'agent-fill', parent: { sessionId: 's-fill' } });
		await hubStore.transition(filler.id, 'running', { sessionId: `s-fill-${index}` });
		// P1：占并发额度的是 running 与 waiting{action:'answer'}（等答案随时会被叫起来跑）。
		await hubStore.transition(filler.id, 'waiting', {
			waitingFor: { by: 'main', action: 'answer', ref: `batch-${index}` },
		});
		fillers.push(filler.id);
	}
	const id = await interruptedTask('槽满时先等着');
	const out = await hubStore.autoResumeInterrupted();
	assert.deepEqual(out.interrupted, [id]);
	assert.deepEqual(out.resumed, [], '槽满时不该拉起');
	assert.deepEqual(out.deferred, [id], `槽满的该记进 deferred，实际：${JSON.stringify(out)}`);
	assert.equal((await hubStore.getTask(id)).status, 'waiting', '槽满留 waiting（等补拉）');
	assert.equal((await hubStore.getTask(id)).interrupted, true);
	assert.equal(opened.filter((call) => call.sessionId === `s-${id}`).length, 0, '槽满时不碰会话');

	// 腾槽：pump 路径（任务收尾 / 取消腾出额度）里的补拉要真的把它拉起来。
	for (const filler of fillers) await hubStore.transition(filler, 'cancelled', { error: null });
	const pumped = await hubStore.retryDeferredResumes();
	assert.deepEqual(pumped, [id], `腾槽后该补拉，实际：${JSON.stringify(pumped)}`);
	assert.equal((await hubStore.getTask(id)).status, 'running');
	assert.equal(prompted.filter((item) => item.sessionId === `s-${id}`).length, 1);

	// pump 路径确实接了补拉（不然 deferred 永远等不到人）。
	const spawnSource = readFileSync(join(root, 'server/hub/spawn.ts'), 'utf8');
	assert.match(spawnSource, /retryDeferredResumes/, '任务收尾腾槽的 pump 路径要补一次续跑');
});

await ok('⑤ 没有被打断任务 → 不开主脑轮（open / prompt 次数均为 0）', async () => {
	await settleLeftovers();
	resetCalls();
	const out = await hubStore.autoResumeInterrupted();
	assert.deepEqual(out.interrupted, []);
	assert.deepEqual(out.resumed, []);
	assert.deepEqual(out.notified, [], '没有被打断任务就不该开核对轮');
	assert.equal(opened.length, 0, '没有被打断任务时不该开任何会话');
	assert.equal(prompted.length, 0, '没有被打断任务时不该发任何提示');
});

await ok('⑥ 有被打断任务 → 给派活会话开一轮极短提示（只一轮）', async () => {
	await settleLeftovers();
	resetCalls();
	// 前面几条用例的启动也真发了提示（修好后「谁派的活谁被告知」对所有被打断任务都成立），
	// 所以这里把「本次启动已告知」标记清回来，否则这一条测不到东西。
	hubStore.resetResumeNotice?.();
	const id = await interruptedTask('主脑派的活被重启打断', {
		parent: { sessionId: 's-main', agent: 'main', domain: 'ops' },
	});
	const out = await hubStore.autoResumeInterrupted();
	assert.deepEqual(out.resumed, [id]);
	assert.deepEqual(out.notified, ['s-main'], `该给主脑会话开一轮，实际：${JSON.stringify(out)}`);
	const noticeOpen = opened.filter((call) => call.sessionId === 's-main');
	assert.equal(noticeOpen.length, 1, '主脑会话只该开一次');
	assert.equal(noticeOpen[0].agentId, 'main');
	assert.equal(noticeOpen[0].domain, 'ops', '沿用派活时记的 domain');
	const notice = prompted.filter((item) => item.sessionId === 's-main');
	assert.equal(notice.length, 1, '主脑只开一轮');
	assert.match(notice[0].text, /^服务刚重启：1 个任务被打断，已自动续跑 1 个，0 个等空位/);
	assert.equal(notice[0].text.split('\n').length, 1, '一句话，不列任务');
	assert.ok(!notice[0].text.includes(id), '不把任务 id 拼进去');

	// 再调一次也不再打扰（同一进程只开一轮）。
	const again = await hubStore.autoResumeInterrupted();
	assert.deepEqual(again.notified, []);
	assert.equal(prompted.filter((item) => item.sessionId === 's-main').length, 1);
});

await ok('⑦ 派活者 agent 是客户端 id（web-xxxx）→ 提示仍发到它的会话；同会话多条只发一条', async () => {
	await settleLeftovers();
	resetCalls();
	// 反例现场（P14）：主脑从 Hub 页开的会话，`parent.agent` 记的是 `web-<clientId>`，不是 `main`。
	// 修前 notifyOrchestrators 用 `parent.agent === 'main'` 白名单，一条提示都发不出去。
	hubStore.resetResumeNotice?.();
	const MAIN = 's-main-web';
	const a = await interruptedTask('主脑派的活 A（agent 记成 web 客户端 id）', {
		parent: { sessionId: MAIN, agent: 'web-d17d19a6', domain: 'ops' },
	});
	const b = await interruptedTask('主脑派的活 B（同一个会话，agent 又记成另一个 web id）', {
		parent: { sessionId: MAIN, agent: 'web-f792612a' },
	});
	const out = await hubStore.autoResumeInterrupted();
	assert.deepEqual(out.resumed, [a, b], '续跑本身不能连带退化');
	assert.deepEqual(out.notified, [MAIN], `按派活会话去重后通知，实际：${JSON.stringify(out)}`);

	// 「发给谁」看 sessionId：派活会话一条，班次自己的会话只有续跑那一句。
	const notices = prompted.filter((item) => item.sessionId === MAIN);
	assert.equal(notices.length, 1, `同一会话派的两个任务只发一条，实际：${JSON.stringify(prompted)}`);
	for (const id of [a, b]) {
		const toWorker = prompted.filter((item) => item.sessionId === `s-${id}`);
		assert.equal(toWorker.length, 1, `班次会话只该收到续跑那一句：${id}`);
		assert.equal(toWorker[0].text, hubStore.AUTO_RESUME_PROMPT);
	}
	const noticeOpen = opened.filter((call) => call.clientId.startsWith('hub:resume-notice'));
	assert.deepEqual(noticeOpen.map((call) => call.sessionId), [MAIN], '核对轮只开给派活会话');
	assert.equal(noticeOpen[0].agentId, 'main', '按主脑身份打开派活会话');
	assert.equal(noticeOpen[0].domain, 'ops', '沿用派活时记的 domain（A 记了 ops）');

	// 文案还是那一句：数量按被打断 / 已续跑 / 等空位算，不列任务、不拼会话语。
	const text = notices[0].text;
	assert.equal(text, '服务刚重启：2 个任务被打断，已自动续跑 2 个，0 个等空位');
	assert.ok(!text.includes(a) && !text.includes(MAIN), '提示里不拼任务 id / 会话 id');
});

await ok('⑧ 两个不同的派活会话 → 各发各的（没记 domain 的回落 general）', async () => {
	await settleLeftovers();
	resetCalls();
	hubStore.resetResumeNotice?.();
	const one = await interruptedTask('会话一派的活', { parent: { sessionId: 's-main-a', agent: 'web-d17d19a6' } });
	const two = await interruptedTask('会话二派的活', { parent: { sessionId: 's-main-b', agent: 'web-8af7109f' } });
	const out = await hubStore.autoResumeInterrupted();
	assert.deepEqual(out.resumed, [one, two]);
	assert.deepEqual(out.notified, ['s-main-a', 's-main-b'], `两个派活会话各一条，实际：${JSON.stringify(out)}`);
	assert.equal(prompted.filter((item) => item.sessionId === 's-main-a').length, 1);
	assert.equal(prompted.filter((item) => item.sessionId === 's-main-b').length, 1);
	const noticeOpen = opened.filter((call) => call.clientId.startsWith('hub:resume-notice'));
	assert.equal(noticeOpen.length, 2);
	for (const call of noticeOpen) assert.equal(call.domain, 'general', '没记 domain 就用 general');
});

await ok('⑨ parent.sessionId 就是任务自己的 sessionId → 跳过，不发核对提示', async () => {
	await settleLeftovers();
	resetCalls();
	hubStore.resetResumeNotice?.();
	const id = await interruptedTask('派活会话记成了自己（脏数据）');
	// 把派活会话改成它自己的会话：没有「谁该被通知」这回事，跳过。
	await hubStore.patchTask(id, { parent: { sessionId: `s-${id}`, taskId: null, agent: 'web-d17d19a6', domain: null } });
	const out = await hubStore.autoResumeInterrupted();
	assert.deepEqual(out.resumed, [id], '续跑照旧（只跳通知，不影响拉起）');
	assert.deepEqual(out.notified, [], `派活会话就是自己时不该通知任何人，实际：${JSON.stringify(out)}`);
	assert.equal(opened.filter((call) => call.clientId.startsWith('hub:resume-notice')).length, 0);
	assert.equal(prompted.length, 1, '只该有续跑那一句');
	assert.equal(prompted[0].text, hubStore.AUTO_RESUME_PROMPT);
});

await ok('⑩ 重启残留 running + 会话能重开 → 只记 resumed，不写 session_lost；对账也不再记丢失', async () => {
	await settleLeftovers();
	resetCalls();
	const started = Date.now() - 60_000;
	const id = await restartLeftover('干到一半被重启（会话还能打开）');
	const autoOut = await hubStore.autoResumeInterrupted();
	assert.deepEqual(autoOut.interrupted, [id]);
	assert.deepEqual(autoOut.resumed, [id], `残留 running 该被拉起，实际 ${JSON.stringify(autoOut)}`);

	// 事件层：只有 resumed，**一条 session_lost 都没有**（事件不能说话）。
	const events = await hubStore.getTaskEvents(id);
	assert.equal(events.filter((event) => event.kind === 'session_lost').length, 0, '续跑成功不许写 session_lost');
	const resumed = events.filter((event) => event.kind === 'resumed');
	assert.equal(resumed.length, 1, '只追加一条 resumed');
	assert.equal(resumed[0].by, 'system');
	assert.equal(resumed[0].reason, 'process-restart', 'reason 要说清是进程重启');
	assert.equal(resumed[0].ref, 'auto-resume');

	// P1：debt 账本已删——续跑成功后不挂任何等待语义（旧 debt.since「不重开账」的性质由
	// 「waitingFor 清空」接住：没有账本就没有重开一说）。
	const after = await hubStore.getTask(id);
	assert.equal(after.status, 'running');
	assert.equal(after.waitingFor, null, '续跑成功就不该还挂着等待');
	assert.ok(Math.abs(after.startedAt - started) < 5_000, '确实是用旧现场造的');

	// 第三步对账：本轮已续跑的不能又被判成丢了。
	const reconciled = await hubStore.reconcileTasks(undefined, { except: autoOut.resumed });
	assert.equal(reconciled.interrupted.includes(id), false, '已续跑的不该再落 session_lost');
	assert.equal((await hubStore.getTaskEvents(id)).filter((event) => event.kind === 'session_lost').length, 0);
});

await ok('⑩b 残留 running + 停机时在飞的那一轮 → 零时长结掉（startTurn 能写新起点，activeMs 不吃停机）', async () => {
	await settleLeftovers();
	resetCalls();
	const id = await restartLeftover('停机时正跑到一半', { startedAgo: 10 * 60_000 });
	const turnAt = Date.now() - 5 * 60_000;
	await hubStore.startTurn(id, turnAt);
	assert.equal((await hubStore.getTask(id)).turnStartedAt, turnAt);

	const autoOut = await hubStore.autoResumeInterrupted();
	assert.deepEqual(autoOut.resumed, [id]);
	const after = await hubStore.getTask(id);
	assert.equal(after.turnStartedAt, null, '停机前那一轮要结掉，不能挂旧起跑点');
	assert.equal(after.activeMs, 0, '停机时间不能算成在干活');
	assert.equal(after.timerAttached, false, '丢了一段计时 → 不能再写「已量到」');

	// 结掉的那个 turn:end 落在旧起跑点（零时长），不是「重启时刻」。
	const events = await hubStore.getTaskEvents(id);
	const turnEnd = events.filter((event) => event.kind === 'turn' && event.phase === 'end');
	assert.equal(turnEnd.length, 1);
	assert.equal(turnEnd[0].at, turnAt, '旧的 beginning 就结束，不把停机算进去');
	assert.match(String(turnEnd[0].reason), /重启|丢掉/, '事件要说清这一段丢了');

	// 清掉旧起点后，新的一轮才能真的记到起跑：这是 startTurn 的前置条件。
	await hubStore.startTurn(id, Date.now());
	assert.ok((await hubStore.getTask(id)).turnStartedAt > 0, '续跑后必须能写新的 turn:start');
});

await ok('⑪ 重启残留 running + 会话打不开 → session_lost + 明确欠账（system 的 resume），不写 resumed', async () => {
	await settleLeftovers();
	resetCalls();
	const id = await restartLeftover('会话文件没了，续跑不起来', { sessionId: 's-missing-restart' });
	const autoOut = await hubStore.autoResumeInterrupted();
	assert.deepEqual(autoOut.failed, [id], `打不开该记 failed，实际 ${JSON.stringify(autoOut)}`);
	assert.deepEqual(autoOut.resumed, []);

	const events = await hubStore.getTaskEvents(id);
	assert.equal(events.filter((event) => event.kind === 'resumed').length, 0, '恢复失败就不能写 resumed');
	const lost = events.filter((event) => event.kind === 'session_lost');
	assert.equal(lost.length, 1, '失败时记**恰好一条** session_lost');
	assert.equal(lost[0].ref, 'process-restart');
	assert.match(String(lost[0].reason), /自动续跑失败|会话/, `事件要写清为什么接不回来，实际：${lost[0].reason}`);

	const after = await hubStore.getTask(id);
	assert.equal(after.status, 'waiting', '接不回来就要落到明确欠账，不能继续假装在跑');
	assert.equal(after.interrupted, true);
	// P1：欠账不再是 debt 账本，而是 waitingFor{by:'system',action:'resume'}。
	assert.equal(after.waitingFor.by, 'system', '归系统（续跑 / 补记账）');
	assert.equal(after.waitingFor.action, 'resume', '动作要写清：resume');
	assert.equal(after.waitingFor.since, lost[0].at, 'since 就是这条 session_lost 的开账时刻');

	// 第三步对账幂等：已经记过丢失的不再写第二条。
	const reconciled = await hubStore.reconcileTasks(undefined, { except: autoOut.resumed });
	assert.equal(reconciled.interrupted.includes(id), false);
	assert.equal((await hubStore.getTaskEvents(id)).filter((event) => event.kind === 'session_lost').length, 1);
});

await ok('⑫ 槽满的残留 → 先落 session_lost，腾槽后补拉成 resumed（不多写丢失）', async () => {
	await settleLeftovers();
	resetCalls();
	const fillers = [];
	for (let index = 0; index < hubStore.HUB_LIMITS.maxLive; index += 1) {
		const filler = await hubStore.createTask({ goal: `占槽 ${index}`, agent: 'agent-fill', parent: { sessionId: 's-fill' } });
		await hubStore.transition(filler.id, 'running', { sessionId: `s-fill-${index}` });
		// 同上：用 waiting 占槽，别把「本进程里真在跑的」当成重启残留。
		// P1：占并发额度的是 running 与 waiting{action:'answer'}（等答案随时会被叫起来跑）。
		await hubStore.transition(filler.id, 'waiting', {
			waitingFor: { by: 'main', action: 'answer', ref: `batch-${index}` },
		});
		fillers.push(filler.id);
	}
	const id = await restartLeftover('槽满时先等着');
	const autoOut = await hubStore.autoResumeInterrupted();
	assert.deepEqual(autoOut.deferred, [id]);
	assert.equal((await hubStore.getTask(id)).status, 'running', '续跑还没发生：它仍是 running');
	assert.equal((await hubStore.getTaskEvents(id)).filter((event) => event.kind === 'session_lost').length, 0);

	// 第三步对账：槽满没拉起来的，此刻确实接不回来 → 落成 interrupted（system 的 resume）。
	const reconciled = await hubStore.reconcileTasks(undefined, { except: autoOut.resumed });
	assert.ok(reconciled.interrupted.includes(id), `槽满的该被对账记丢失，实际 ${JSON.stringify(reconciled)}`);
	const waiting = await hubStore.getTask(id);
	assert.equal(waiting.status, 'waiting');
	assert.equal(waiting.interrupted, true);
	assert.equal(waiting.waitingFor.by, 'system');
	assert.equal(waiting.waitingFor.action, 'resume');

	for (const filler of fillers) await hubStore.transition(filler, 'cancelled', { error: null });
	const pumped = await hubStore.retryDeferredResumes();
	assert.deepEqual(pumped, [id], `腾槽后该补拉，实际 ${JSON.stringify(pumped)}`);
	assert.equal((await hubStore.getTask(id)).status, 'running');
	assert.equal((await hubStore.getTaskEvents(id)).filter((event) => event.kind === 'session_lost').length, 1, '补拉成功不多写丢失');
});

await ok('⑬ 残留 running + 已交卷 + 超时效 → 不续跑，记 session_lost + staleAt', async () => {
	await settleLeftovers();
	resetCalls();
	process.env.PI_HUB_STARTUP_RECOVER_STALE_MS = '1000';
	try {
		const id = await restartLeftover('残留但早就交过卷', { result: reportResult('旧结论'), startedAgo: 120_000 });
		const recovered = await hubStore.recoverInterruptedTasks();
		assert.ok(recovered.stale.includes(id), `该标 stale，实际 ${JSON.stringify(recovered)}`);
		const events = await hubStore.getTaskEvents(id);
		assert.equal(events.filter((event) => event.kind === 'resumed').length, 0, '过期的不能再拉起来');
		assert.equal(events.filter((event) => event.kind === 'session_lost').length, 1, '过期不补记账，但也不能假装还在跑');
		const after = await hubStore.getTask(id);
		assert.equal(after.status, 'waiting');
		assert.equal(after.waitingFor.by, 'system');
		assert.equal(typeof after.staleAt, 'number');
		assert.equal(opened.length, 0, '归一绝不唤醒会话');
	} finally {
		delete process.env.PI_HUB_STARTUP_RECOVER_STALE_MS;
	}
});

await ok('⑭ 残留 running + 已交卷 + 新鲜 → reported（先结掉在飞那一轮，不写 session_lost）', async () => {
	await settleLeftovers();
	resetCalls();
	const id = await restartLeftover('干完交卷了但进程重启了', { result: reportResult('写完了') });
	const turnAt = Date.now() - 1000;
	await hubStore.startTurn(id, turnAt);
	const recovered = await hubStore.recoverInterruptedTasks();
	assert.ok(recovered.reported.includes(id), `该补成 reported，实际 ${JSON.stringify(recovered)}`);
	const after = await hubStore.getTask(id);
	assert.equal(after.status, 'reported');
	assert.equal(after.result.did, '写完了');
	assert.equal(after.turnStartedAt, null, '停机前的在飞一轮要结掉（否则会永远显示「计时中」）');
	assert.equal(after.timerAttached, false, '丢了一段计时就不能再写「已量到」');
	assert.equal((await hubStore.getTaskEvents(id)).filter((event) => event.kind === 'session_lost').length, 0, '只差记账不算会话丢失');
});

/* ------------------------- 迁移 → 真实启动顺序（P7） ------------------------- */

/**
 * 按 server/index.ts 的真实顺序跑一遍启动对账：
 * recoverInterruptedTasks → autoResumeInterrupted → reconcileTasks → 收尾对账 runClosing。
 * 收尾步骤在测试里注入成只记账的假步骤（验证副作用只执行一次、不会被恢复流程重复触发）。
 */
async function runStartupSequence() {
	const recovered = await hubStore.recoverInterruptedTasks();
	const auto = await hubStore.autoResumeInterrupted();
	const reconciled = await hubStore.reconcileTasks(undefined, { except: auto.resumed });
	for (const id of reconciled.closing) await hubClosing.runClosing(id);
	const swept = await hubFlow.sweepDecisions();
	return { recovered, auto, reconciled, swept };
}

function migrateLegacyRuntime() {
	return spawnSync(
		process.execPath,
		[join(root, 'scripts/migrate-hub-minimal-tasks.mjs'), '--runtime', process.env.PI_RUNTIME_DIR, '--yes'],
		{
			encoding: 'utf8',
			env: { ...process.env, PI_RUNTIME_DIR: process.env.PI_RUNTIME_DIR, PI_HUB_DIR: process.env.PI_HUB_DIR },
		},
	);
}

function writeLegacyTask(id, events) {
	const tasksDir = join(process.env.PI_HUB_DIR, 'tasks');
	mkdirSync(tasksDir, { recursive: true });
	writeFileSync(join(tasksDir, `${id}.jsonl`), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8');
}

function legacyReport(at, did = '交卷') {
	return { kind: 'reported', at, by: 'worker', outcome: 'done', did, how: 'h', pitfalls: [], tools: [], evidence: [] };
}

await ok('P7① 迁移 → 真实启动顺序：closing 新鲜/过期都不补报/不落 waiting；收尾对账接手且重复启动不重复副作用', async () => {
	await settleLeftovers();
	resetCalls();
	hubStore.resetResumeNotice?.();
	const now = Date.now();
	const head = (id, at) => [
		{ kind: 'created', at, by: 'system', ref: 'created', id, goal: '旧收尾夹具', agent: 'agent-recover', parentSessionId: 's-p7-parent', sessionId: `s-${id}` },
		{ kind: 'started', at: at + 10, by: 'system', sessionId: `s-${id}` },
	];
	const freshId = 't-p7-closing-fresh';
	const staleId = 't-p7-closing-stale';
	// 新鲜：起步 150ms 前；过期：起步 60s 前。两者旧日志都是 reported→closing → 迁移后 running+closing。
	writeLegacyTask(freshId, [
		...head(freshId, now - 150),
		legacyReport(now - 120),
		{ kind: 'closing', at: now - 100, by: 'system', stage: 'merge' },
	]);
	writeLegacyTask(staleId, [
		...head(staleId, now - 60_000),
		legacyReport(now - 58_000),
		{ kind: 'closing', at: now - 57_000, by: 'system', stage: 'merge' },
	]);

	const migration = spawnSync(
		process.execPath,
		[join(root, 'scripts/migrate-hub-minimal-tasks.mjs'), '--runtime', process.env.PI_RUNTIME_DIR, '--yes'],
		{
			encoding: 'utf8',
			env: {
				...process.env,
				PI_RUNTIME_DIR: process.env.PI_RUNTIME_DIR,
				PI_HUB_DIR: process.env.PI_HUB_DIR,
			},
		},
	);
	assert.equal(migration.status, 0, `${migration.stdout ?? ''}${migration.stderr ?? ''}`);
	await hubStore.reloadTasks();
	for (const id of [freshId, staleId]) {
		const before = await hubStore.getTask(id);
		assert.equal(before.status, 'running', `${id}：旧 closing 迁移后公开情形 running`);
		assert.equal(before.closing, true, `${id}：closing 标记保留给收尾对账`);
		assert.equal(before.resultFresh, true, `${id}：旧报告仍是本轮交卷事实`);
	}

	const sideEffects = [];
	const fakeStep = {
		name: 'effect',
		async run({ task }) {
			sideEffects.push(task.id);
			return { kind: 'done' };
		},
	};
	process.env.PI_HUB_STARTUP_RECOVER_STALE_MS = '1000';
	hubClosing.setClosingSteps(() => [fakeStep]);
	try {
		const first = await runStartupSequence();
		assert.equal(first.recovered.reported.includes(freshId), false, 'closing 新鲜也不许启动补报');
		assert.equal(first.recovered.stale.includes(staleId), false, 'closing 过期也不许落 stale/session_lost');
		assert.equal(first.auto.resumed.includes(freshId), false, 'closing 不归自动续跑');
		assert.equal(first.auto.resumed.includes(staleId), false, '过期 closing 也不归自动续跑');
		assert.ok(first.reconciled.closing.includes(freshId), '新鲜 closing 交给收尾对账');
		assert.ok(first.reconciled.closing.includes(staleId), '过期 closing 也交给收尾对账');
		for (const id of [freshId, staleId]) {
			const after = await hubStore.getTask(id);
			assert.equal(after.status, 'done', `${id}：收尾对账跑完落 done`);
			assert.equal(after.staleAt ?? null, null, `${id}：不当成过期补记账处理`);
			const events = await hubStore.getTaskEvents(id);
			assert.equal(events.filter((event) => event.kind === 'session_lost').length, 0, `${id}：不得写 session_lost`);
			assert.equal(events.filter((event) => event.kind === 'reported').length, 1, `${id}：不得再补一条 reported`);
		}
		assert.deepEqual(sideEffects.slice().sort(), [freshId, staleId].sort(), '每个 closing 的收尾副作用恰好执行一次');
		assert.equal(opened.length, 0, 'closing 不唤醒会话');
		assert.equal(prompted.length, 0, 'closing 不给会话发消息');

		// 重复启动：已经 done 的收尾不再执行副作用，状态/事件不变。
		const beforeEvents = Object.fromEntries(
			await Promise.all([freshId, staleId].map(async (id) => [id, (await hubStore.getTaskEvents(id)).length])),
		);
		const second = await runStartupSequence();
		assert.deepEqual(second.recovered.reported, []);
		assert.deepEqual(second.recovered.stale, []);
		assert.deepEqual(second.auto.resumed, []);
		assert.deepEqual(second.reconciled.closing, []);
		assert.deepEqual(sideEffects.slice().sort(), [freshId, staleId].sort(), '重复启动不重复执行收尾副作用');
		for (const id of [freshId, staleId]) {
			assert.equal((await hubStore.getTask(id)).status, 'done');
			assert.equal((await hubStore.getTaskEvents(id)).length, beforeEvents[id], `${id}：重复启动不再写事件`);
		}
	} finally {
		delete process.env.PI_HUB_STARTUP_RECOVER_STALE_MS;
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}
});

await ok('P7①b 真正保留等待的 closing：启动序列不催收尾、不改 waitingFor、重复启动零动作', async () => {
	await settleLeftovers();
	resetCalls();
	const task = await hubStore.createTask({ goal: '收尾等决策', agent: 'agent-recover', parent: { sessionId: 's-p7-parent' } });
	await hubStore.transition(task.id, 'running', { sessionId: `s-${task.id}` });
	await hubStore.transition(task.id, 'reported', {
		result: { outcome: 'done', did: '稿子', how: 'h', pitfalls: [], tools: [], evidence: [] },
	});
	await hubStore.transition(task.id, 'closing', {});
	await hubStore.transition(task.id, 'waiting', { waitingFor: { by: 'main', action: 'answer', ref: 'batch-p7' } });
	const before = await hubStore.getTask(task.id);
	assert.equal(before.status, 'waiting');
	assert.equal(before.closing, true, '收尾中的等待要保留 closing 标记');
	const beforeEvents = (await hubStore.getTaskEvents(task.id)).length;
	const sideEffects = [];
	hubClosing.setClosingSteps(() => [
		{
			name: 'should-not-run',
			async run({ task: current }) {
				sideEffects.push(current.id);
				return { kind: 'done' };
			},
		},
	]);
	try {
		for (let index = 0; index < 2; index += 1) {
			const out = await runStartupSequence();
			assert.equal(out.reconciled.closing.includes(task.id), false, '在等答案的 closing 不该被收尾对账推着跑');
			assert.equal(out.auto.resumed.includes(task.id), false, 'closing 的 waiting 不归自动续跑');
			const after = await hubStore.getTask(task.id);
			assert.equal(after.status, 'waiting');
			assert.equal(after.closing, true);
			assert.equal(after.waitingFor?.by, 'main');
			assert.equal(after.waitingFor?.action, 'answer');
			assert.equal(after.waitingFor?.ref, 'batch-p7');
		}
		assert.deepEqual(sideEffects, [], '等待中的收尾不执行任何步骤');
		assert.equal((await hubStore.getTaskEvents(task.id)).length, beforeEvents, '重复启动不写事件');
		assert.equal(opened.length, 0);
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}
});

await ok('P7② 迁移/新任务的返工 running：旧报告不补报、不挡续跑；后续真交卷仍有效', async () => {
	await settleLeftovers();
	resetCalls();
	hubStore.resetResumeNotice?.();
	const now = Date.now();
	const oldId = 't-p7-rework-old';
	// 旧日志：已交卷 → 打回（started + patched rejects=1）；旧 fold 下仍是 running + 旧 result。
	writeLegacyTask(oldId, [
		{ kind: 'created', at: now - 10_000, by: 'system', ref: 'created', id: oldId, goal: '旧返工夹具', agent: 'agent-recover', parentSessionId: 's-p7-parent', sessionId: `s-${oldId}` },
		{ kind: 'started', at: now - 9_000, by: 'system', sessionId: `s-${oldId}` },
		legacyReport(now - 8_000, '旧报告'),
		{ kind: 'started', at: now - 7_000, by: 'system' },
		{ kind: 'patched', at: now - 7_000, by: 'system', fields: { rejects: 1 } },
	]);
	const migration = spawnSync(
		process.execPath,
		[join(root, 'scripts/migrate-hub-minimal-tasks.mjs'), '--runtime', process.env.PI_RUNTIME_DIR, '--yes'],
		{
			encoding: 'utf8',
			env: { ...process.env, PI_RUNTIME_DIR: process.env.PI_RUNTIME_DIR, PI_HUB_DIR: process.env.PI_HUB_DIR },
		},
	);
	assert.equal(migration.status, 0, `${migration.stdout ?? ''}${migration.stderr ?? ''}`);
	await hubStore.reloadTasks();

	const before = await hubStore.getTask(oldId);
	assert.equal(before.status, 'running', '返工任务是 running');
	assert.equal(before.rejects, 1);
	assert.equal(before.resultFresh, false, '打回后旧结果不再算本轮有效交卷（按事件先后判）');
	// 旧日志迁移保留了 result 事实（回放要对得上），但不能被当成待验收。
	assert.equal(before.result?.did, '旧报告');

	// 只跑启动归一：两次都不该把旧报告补成 reported，也不新增事件。
	const oldLines = (await hubStore.getTaskEvents(oldId)).length;
	for (let index = 0; index < 2; index += 1) {
		const recovered = await hubStore.recoverInterruptedTasks();
		assert.equal(recovered.reported.includes(oldId), false, '旧报告不得恢复成待验收');
		assert.equal(recovered.stale.includes(oldId), false);
		assert.equal((await hubStore.getTask(oldId)).status, 'running');
		assert.equal((await hubStore.getTaskEvents(oldId)).length, oldLines, '重复恢复不写事件');
	}

	// 再走完整启动：旧报告不挡自动续跑。
	const startup = await runStartupSequence();
	assert.ok(startup.auto.resumed.includes(oldId), '旧日志返工任务不能被旧报告挡住自动续跑');
	assert.equal(opened.filter((call) => call.sessionId === `s-${oldId}`).length, 1, '按原会话重开一次');
	assert.equal(prompted.filter((item) => item.sessionId === `s-${oldId}`).length, 1, '注入一句续跑');
	assert.equal((await hubStore.getTask(oldId)).status, 'running');
	assert.equal((await hubStore.getTaskEvents(oldId)).filter((event) => event.kind === 'reported').length, 1, '没有多补 reported');

	// 后续真正交卷：本轮结果有效，不能再因 rejects>0 被判成旧报告。
	const reported = await hubSpawn.reportTask(
		{ outcome: 'done', did: '第二版', how: '按反馈修完', pitfalls: [], tools: [], evidence: [] },
		{ sessionId: `s-${oldId}`, taskId: oldId },
	);
	assert.equal(reported.status, 'reported');
	const afterReport = await hubStore.getTask(oldId);
	assert.equal(afterReport.resultFresh, true, '最新真交卷有效（不是只看 rejects>0）');
	assert.equal(afterReport.result?.did, '第二版');
	assert.equal(afterReport.rejects, 1, '打回次数保留');
	// 已 reported 后不再被启动归一/续跑改写。
	const again = await hubStore.recoverInterruptedTasks();
	const autoAgain = await hubStore.autoResumeInterrupted();
	assert.equal(again.reported.includes(oldId), false);
	assert.equal(autoAgain.resumed.includes(oldId), false);
	assert.equal((await hubStore.getTask(oldId)).status, 'reported');

	// 新任务同形（新代码 rejectTask 写 started + patched result:null/rejects）：同样不补报、不挡续跑。
	await settleLeftovers();
	resetCalls();
	hubStore.resetResumeNotice?.();
	const newTask = await hubStore.createTask({ goal: '新返工夹具', agent: 'agent-recover', parent: { sessionId: 's-p7-parent' } });
	await hubStore.transition(newTask.id, 'running', { sessionId: `s-${newTask.id}` });
	await hubStore.transition(newTask.id, 'reported', {
		result: { outcome: 'done', did: '旧报告', how: 'h', pitfalls: [], tools: [], evidence: [] },
	});
	await hubStore.transition(newTask.id, 'running', { error: null, result: null, rejects: 1 });
	const newBefore = await hubStore.getTask(newTask.id);
	assert.equal(newBefore.resultFresh, false, '新任务打回后旧结果无效');
	const newRecover = await hubStore.recoverInterruptedTasks();
	assert.equal(newRecover.reported.includes(newTask.id), false, '新任务旧报告不得恢复成待验收');
	const newStartup = await runStartupSequence();
	assert.ok(newStartup.auto.resumed.includes(newTask.id), '新任务返工不能被旧结果挡住自动续跑');
	assert.equal(prompted.filter((item) => item.sessionId === `s-${newTask.id}`).length, 1);
	assert.equal((await hubStore.getTaskEvents(newTask.id)).filter((event) => event.kind === 'reported').length, 1);
});

await ok('P7③ 迁移 → 启动：旧合法 reported→closing→blocked 落等待且保留责任/原因/错误，不自动继续收尾', async () => {
	await settleLeftovers();
	resetCalls();
	hubStore.resetResumeNotice?.();
	const now = Date.now();
	const id = 't-p7-blocked-old';
	writeLegacyTask(id, [
		{ kind: 'created', at: now - 5_000, by: 'system', ref: 'created', id, goal: '旧阻塞夹具', agent: 'agent-recover', parentSessionId: 's-p7-parent', sessionId: `s-${id}` },
		{ kind: 'started', at: now - 4_900, by: 'system', sessionId: `s-${id}` },
		legacyReport(now - 4_000, '旧稿'),
		{ kind: 'closing', at: now - 3_000, by: 'system', stage: 'merge' },
		{ kind: 'blocked', at: now - 2_000, by: 'system', owedBy: 'main', reason: 'merge conflict' },
	]);
	const migration = spawnSync(
		process.execPath,
		[join(root, 'scripts/migrate-hub-minimal-tasks.mjs'), '--runtime', process.env.PI_RUNTIME_DIR, '--yes'],
		{
			encoding: 'utf8',
			env: { ...process.env, PI_RUNTIME_DIR: process.env.PI_RUNTIME_DIR, PI_HUB_DIR: process.env.PI_HUB_DIR },
		},
	);
	assert.equal(migration.status, 0, `${migration.stdout ?? ''}${migration.stderr ?? ''}`);
	await hubStore.reloadTasks();
	const migrated = await hubStore.getTask(id);
	assert.equal(migrated.status, 'waiting');
	assert.equal(migrated.closing, false, '离开收尾流水线');
	assert.equal(migrated.waitingFor?.by, 'main', '责任方保留');
	assert.equal(migrated.waitingFor?.action, 'decide', '正确恢复动作');
	assert.equal(migrated.waitingFor?.reason, 'merge conflict', '等待原因保留');
	assert.equal(migrated.error, 'merge conflict', '错误保留');

	const sideEffects = [];
	hubClosing.setClosingSteps(() => [
		{
			name: 'must-not-run',
			async run({ task }) {
				sideEffects.push(task.id);
				return { kind: 'done' };
			},
		},
	]);
	try {
		for (let index = 0; index < 2; index += 1) {
			const out = await runStartupSequence();
			assert.equal(out.recovered.reported.includes(id), false, 'blocked 不补成 reported');
			assert.equal(out.auto.resumed.includes(id), false, 'blocked 不自动唤醒');
			assert.equal(out.reconciled.closing.includes(id), false, 'blocked 不自动继续收尾');
			const after = await hubStore.getTask(id);
			assert.equal(after.status, 'waiting');
			assert.equal(after.closing, false);
			assert.equal(after.waitingFor?.by, 'main');
			assert.equal(after.waitingFor?.action, 'decide');
			assert.equal(after.waitingFor?.reason, 'merge conflict');
			assert.equal(after.error, 'merge conflict');
		}
		assert.deepEqual(sideEffects, [], '不自动执行任何收尾步骤');
		assert.equal(opened.length, 0, '不唤醒会话');
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}
});

await ok('P7④ 迁移 → 启动：旧 closing 等决策保留 waiting+closing+since，两次启动不推收尾/不误清决策，答完只推进一次', async () => {
	await settleLeftovers();
	resetCalls();
	hubStore.resetResumeNotice?.();
	const now = Date.now();
	const id = 't-p7-closing-decision';
	const asked = await hubDecisions.askBatch(
		{ to: 'parent', questions: [{ question: '旧收尾冲突怎么处理？', options: [{ id: 'retry', label: '重试' }] }] },
		{
			sessionId: `s-${id}`,
			taskId: id,
			agent: 'agent-recover',
			depth: 1,
			parentSessionId: 's-p7-parent',
		},
	);
	const requestId = asked.requests[0].id;
	const waitSince = now - 2_300;
	writeLegacyTask(id, [
		{
			kind: 'created',
			at: now - 5_000,
			by: 'system',
			ref: 'created',
			id,
			goal: '旧收尾等决策夹具',
			agent: 'agent-recover',
			parent: { sessionId: 's-p7-parent', taskId: null, agent: 'main' },
			parentSessionId: 's-p7-parent',
			depth: 1,
			sessionId: `s-${id}`,
			delivery: 'shared',
			stage: 'develop',
		},
		{ kind: 'started', at: now - 4_900, by: 'system', sessionId: `s-${id}` },
		legacyReport(now - 4_000, '旧稿'),
		{ kind: 'closing', at: now - 3_000, by: 'system', stage: 'freeze' },
		{
			kind: 'patched',
			at: waitSince,
			by: 'system',
			fields: { waitingOn: { kind: 'decision', owner: 'main', since: waitSince, ref: asked.batchId } },
		},
	]);
	const migration = migrateLegacyRuntime();
	assert.equal(migration.status, 0, `${migration.stdout ?? ''}${migration.stderr ?? ''}`);
	await hubStore.reloadTasks();
	const migrated = await hubStore.getTask(id);
	assert.equal(migrated.status, 'waiting', '旧 closing 等决策迁成公开 waiting');
	assert.equal(migrated.closing, true, '内部 closing 标记保留');
	assert.deepEqual(
		migrated.waitingFor,
		{ by: 'main', action: 'answer', ref: asked.batchId, since: waitSince },
		'责任 / 动作 / ref / since 全保留',
	);
	const beforeEvents = await hubStore.getTaskEvents(id);
	const closingEvent = beforeEvents.filter((event) => event.kind === 'closing').at(-1);
	assert.equal(closingEvent?.stage, 'freeze', '实际步骤保留在 closing 事件');
	assert.equal(beforeEvents.at(-1)?.kind, 'waiting');

	const sideEffects = [];
	hubClosing.setClosingSteps(() => [
		{
			name: 'freeze',
			async run({ task }) {
				sideEffects.push(task.id);
				return { kind: 'done' };
			},
		},
	]);
	try {
		for (let index = 0; index < 2; index += 1) {
			const out = await runStartupSequence();
			assert.equal(out.recovered.reported.includes(id), false, '旧 closing 等待不补成 reported');
			assert.equal(out.auto.resumed.includes(id), false, '旧 closing 等待不归自动续跑');
			assert.equal(out.reconciled.closing.includes(id), false, '在等决策的 closing 不该被收尾对账推着跑');
			const after = await hubStore.getTask(id);
			assert.equal(after.status, 'waiting');
			assert.equal(after.closing, true);
			assert.deepEqual(after.waitingFor, { by: 'main', action: 'answer', ref: asked.batchId, since: waitSince });
			assert.equal((await hubDecisions.getRequest(requestId)).status, 'pending', '仍然在等这批答案的决策不能被误清');
		}
		assert.deepEqual(sideEffects, [], '重复启动零收尾副作用');
		assert.equal((await hubStore.getTaskEvents(id)).length, beforeEvents.length, '重复启动不写事件');

		// 重复验收也不能越过未答决策：被 E_STATE 拦住且不写事件/不跑步骤。
		const repeated = await hubAccept.acceptTask(id, { sessionId: 's-p7-parent' }).then(() => null).catch((error) => error);
		assert.equal(repeated?.code, 'E_STATE');
		assert.equal((await hubStore.getTask(id)).status, 'waiting');
		assert.equal((await hubStore.getTaskEvents(id)).length, beforeEvents.length);
		assert.deepEqual(sideEffects, []);

		await hubFlow.answerDecisions({ ids: [requestId], optionIds: ['retry'] }, { sessionId: 'web-main', kind: 'user' });
		const done = await hubStore.getTask(id);
		assert.equal(done.status, 'done');
		assert.equal(done.closing, false);
		assert.equal(done.waitingFor, null);
		assert.deepEqual(sideEffects, [id], '答案解除后收尾只推进一次');
		assert.equal((await hubDecisions.getRequest(requestId)).status, 'answered');

		for (let index = 0; index < 2; index += 1) await runStartupSequence();
		assert.deepEqual(sideEffects, [id], '落地后重复启动不重复收尾副作用');
		assert.equal((await hubStore.getTask(id)).status, 'done');
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}
});

await ok('P7⑤ 迁移 → 启动：旧 closing 等子任务保留 waiting(worker,decide,child,closing:step)+closing+since，两次启动不推收尾，子任务验收后父收尾只推进一次', async () => {
	await settleLeftovers();
	resetCalls();
	hubStore.resetResumeNotice?.();
	const now = Date.now();
	const id = 't-p7-closing-worker';
	const child = await hubStore.createTask({
		goal: '解冲突子任务',
		agent: 'agent-recover',
		parent: { sessionId: 's-p7-parent', taskId: id, agent: 'main' },
	});
	await hubStore.transition(child.id, 'running', { sessionId: `s-${child.id}` });
	await hubStore.transition(child.id, 'reported', {
		result: { outcome: 'done', did: '冲突解决', how: 'h', pitfalls: [], tools: [], evidence: [] },
	});
	const waitSince = now - 1_700;
	writeLegacyTask(id, [
		{
			kind: 'created',
			at: now - 5_000,
			by: 'system',
			ref: 'created',
			id,
			goal: '旧收尾等子任务夹具',
			agent: 'agent-recover',
			parent: { sessionId: 's-p7-parent', taskId: null, agent: 'main' },
			parentSessionId: 's-p7-parent',
			depth: 1,
			sessionId: `s-${id}`,
			delivery: 'shared',
			stage: 'merge',
		},
		{ kind: 'started', at: now - 4_900, by: 'system', sessionId: `s-${id}` },
		legacyReport(now - 4_000, '旧稿'),
		{ kind: 'closing', at: now - 3_000, by: 'system', stage: 'merge' },
		{
			kind: 'patched',
			at: waitSince,
			by: 'system',
			fields: { waitingOn: { kind: 'worker', owner: 'worker', since: waitSince, ref: child.id } },
		},
	]);
	const migration = migrateLegacyRuntime();
	assert.equal(migration.status, 0, `${migration.stdout ?? ''}${migration.stderr ?? ''}`);
	await hubStore.reloadTasks();
	const migrated = await hubStore.getTask(id);
	assert.equal(migrated.status, 'waiting', '旧 closing 等子任务迁成公开 waiting');
	assert.equal(migrated.closing, true, '内部 closing 标记保留');
	assert.deepEqual(
		migrated.waitingFor,
		{ by: 'worker', action: 'decide', ref: child.id, reason: 'closing:merge', since: waitSince },
		'责任 / 动作 / 子任务 ref / 对应步骤 reason / since 全保留',
	);
	const beforeEvents = await hubStore.getTaskEvents(id);
	const closingEvent = beforeEvents.filter((event) => event.kind === 'closing').at(-1);
	assert.equal(closingEvent?.stage, 'merge', '实际步骤保留在 closing 事件');

	const sideEffects = [];
	hubClosing.setClosingSteps(() => [
		{
			name: 'merge',
			async run({ task }) {
				sideEffects.push(task.id);
				return { kind: 'done' };
			},
		},
	]);
	try {
		for (let index = 0; index < 2; index += 1) {
			const out = await runStartupSequence();
			assert.equal(out.recovered.reported.includes(id), false, '旧 closing 等待不补成 reported');
			assert.equal(out.auto.resumed.includes(id), false, '旧 closing 等待不归自动续跑');
			assert.equal(out.reconciled.closing.includes(id), false, '在等子任务的 closing 不该被收尾对账推着跑');
			const after = await hubStore.getTask(id);
			assert.equal(after.status, 'waiting');
			assert.equal(after.closing, true);
			assert.deepEqual(after.waitingFor, {
				by: 'worker',
				action: 'decide',
				ref: child.id,
				reason: 'closing:merge',
				since: waitSince,
			});
		}
		assert.deepEqual(sideEffects, [], '重复启动零收尾副作用');
		assert.equal((await hubStore.getTaskEvents(id)).length, beforeEvents.length, '重复启动不写事件');

		// 子任务还是 reported（未验收）时，直接派发者重复验收父任务不能推进/覆盖等待/写事件。
		const parentRetry = await hubAccept.acceptTask(id, { sessionId: 's-p7-parent' });
		assert.equal(parentRetry.status, 'waiting');
		assert.deepEqual(parentRetry.waitingFor, {
			by: 'worker',
			action: 'decide',
			ref: child.id,
			reason: 'closing:merge',
			since: waitSince,
		});
		assert.equal((await hubStore.getTaskEvents(id)).length, beforeEvents.length);
		assert.deepEqual(sideEffects, []);

		const accepted = await hubAccept.acceptTask(child.id, { sessionId: 's-p7-parent' });
		assert.equal(accepted.status, 'done');
		const parentDone = await hubStore.getTask(id);
		assert.equal(parentDone.status, 'done', '子任务交卷验收后父任务恢复收尾落地');
		assert.equal(parentDone.closing, false);
		assert.equal(parentDone.waitingFor, null);
		assert.deepEqual(sideEffects, [child.id, id], '解除后收尾只推进一次（子任务收尾 → 父收尾）');

		// 幂等：再验收一次 / 再启动两次都不重复推进父任务收尾。
		await hubAccept.acceptTask(child.id, { sessionId: 's-p7-parent' });
		for (let index = 0; index < 2; index += 1) await runStartupSequence();
		assert.deepEqual(sideEffects, [child.id, id], '落地后重复验收/启动不重复收尾副作用');
		assert.equal((await hubStore.getTask(id)).status, 'done');
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}
});

await ok('P7⑥ manual 凭据落盘但 waiting 未写：启动对账先补人工等待，不跑步骤；显式验收才解除', async () => {
	await settleLeftovers();
	resetCalls();
	hubStore.resetResumeNotice?.();
	const task = await hubStore.createTask({ goal: 'manual 前缀启动恢复', agent: 'agent-recover', parent: { sessionId: 's-p7-parent', taskId: null } });
	await hubStore.transition(task.id, 'running', { sessionId: `s-${task.id}` });
	await hubStore.transition(task.id, 'reported', {
		result: { outcome: 'done', did: '原稿', how: 'h', pitfalls: [], tools: [], evidence: [] },
	});
	await hubStore.transition(task.id, 'closing', {}, Date.now(), { stage: 'merge' });
	const reason = 'merge 冲突待人工处理；worktree 保留，处理完再验收';
	await hubStore.patchTask(task.id, {
		closingPending: {
			picks: { verify: { optionIds: ['retry'], batchId: 'batch-p7-keep' } },
			manual: { step: 'merge', reason },
		},
	});
	const sideEffects = [];
	const steps = [
		{
			name: 'merge',
			async run({ task: current }) {
				sideEffects.push(current.id);
				return { kind: 'done' };
			},
		},
	];
	hubClosing.setClosingSteps(() => steps);
	try {
		const out = await runStartupSequence();
		assert.ok(out.reconciled.closing.includes(task.id), '无 waiting 的 manual 前缀交给收尾对账');
		const restored = await hubStore.getTask(task.id);
		assert.equal(restored.status, 'waiting');
		assert.equal(restored.closing, true);
		assert.equal(restored.waitingFor?.by, 'user');
		assert.equal(restored.waitingFor?.action, 'decide');
		assert.equal(restored.waitingFor?.reason, reason);
		assert.deepEqual(restored.closingPending?.manual, { step: 'merge', reason }, 'manual 凭据保留');
		assert.deepEqual(restored.closingPending?.picks?.verify?.optionIds, ['retry'], '其他选择不丢');
		assert.deepEqual(sideEffects, [], '未获显式重验不执行任何收尾步骤');
		const eventsAfter = (await hubStore.getTaskEvents(task.id)).length;
		for (let index = 0; index < 2; index += 1) {
			const repeated = await runStartupSequence();
			assert.equal(repeated.reconciled.closing.includes(task.id), false, '已恢复人工等待后启动不再推');
		}
		assert.equal((await hubStore.getTaskEvents(task.id)).length, eventsAfter, '重复启动不写事件');
		assert.deepEqual(sideEffects, []);

		// 直接派发会话显式重验才解除 manual 并跑收尾一次。
		const done = await hubAccept.acceptTask(task.id, { sessionId: 's-p7-parent', kind: 'worker' });
		assert.equal(done.status, 'done');
		assert.equal(done.closingPending?.manual, undefined);
		assert.deepEqual(sideEffects, [task.id], '显式重验后只推进一次');
		for (let index = 0; index < 2; index += 1) await runStartupSequence();
		assert.deepEqual(sideEffects, [task.id], '落地后重复启动零副作用');
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}
});

await ok('P7⑦ 已验子任务/已答决策窗口：启动只放行关联一致或批次已答的等待，重复启动只推进一次', async () => {
	await settleLeftovers();
	resetCalls();
	hubStore.resetResumeNotice?.();
	const makeClosingTask = async (goal) => {
		const task = await hubStore.createTask({ goal, agent: 'agent-recover', parent: { sessionId: 's-p7-parent', taskId: null } });
		await hubStore.transition(task.id, 'running', { sessionId: `s-${task.id}` });
		await hubStore.transition(task.id, 'reported', {
			result: { outcome: 'done', did: '原稿', how: 'h', pitfalls: [], tools: [], evidence: [] },
		});
		await hubStore.transition(task.id, 'closing', {}, Date.now(), { stage: 'merge' });
		return task.id;
	};
	const makeDoneChild = async (parentId, goal) => {
		const child = await hubStore.createTask({
			goal,
			agent: 'agent-recover',
			parent: { sessionId: 's-p7-parent', taskId: parentId },
		});
		await hubStore.transition(child.id, 'running', { sessionId: `s-${child.id}` });
		await hubStore.transition(child.id, 'reported', {
			result: { outcome: 'done', did: goal, how: 'h', pitfalls: [], tools: [], evidence: [] },
		});
		await hubClosing.runClosing(child.id, { steps: [{ name: 'finish', async run() { return { kind: 'done' }; } }] });
		assert.equal((await hubStore.getTask(child.id)).status, 'done');
		return child.id;
	};

	const sideEffects = [];
	const seenAnswers = [];
	const steps = [
		{
			name: 'merge',
			async run({ task, answer }) {
				sideEffects.push(task.id);
				seenAnswers.push(answer?.optionIds?.[0] ?? null);
				return { kind: 'done' };
			},
		},
	];
	hubClosing.setClosingSteps(() => steps);
	try {
		// 1) 等待的指定子任务已验收 done，且委托关联一致 → 启动放行父收尾一次。
		const parentDoneChild = await makeClosingTask('等待已验子任务');
		const doneChildId = await makeDoneChild(parentDoneChild, '已验子任务');
		await hubStore.patchTask(parentDoneChild, {
			closingPending: { delegation: { step: 'merge', id: 'd-done', childTaskId: doneChildId } },
		});
		await hubStore.transition(parentDoneChild, 'waiting', {
			waitingFor: { by: 'worker', action: 'decide', ref: doneChildId, reason: 'closing:merge' },
		});

		// 2) 等待的子任务已 done，但落盘委托指向别的子任务 → 关联不符，不推进。
		const parentMismatch = await makeClosingTask('等待关联不符');
		await hubStore.patchTask(parentMismatch, {
			closingPending: { delegation: { step: 'merge', id: 'd-other', childTaskId: 't-other-child' } },
		});
		await hubStore.transition(parentMismatch, 'waiting', {
			waitingFor: { by: 'worker', action: 'decide', ref: doneChildId, reason: 'closing:merge' },
		});

		// 3) 等待决策批次已答（answerRequest 落盘但 runClosing 前中断）→ 启动回放同一步一次。
		const parentAnswered = await makeClosingTask('等待已答决策');
		const asked = await hubDecisions.askBatch(
			{
				to: 'parent',
				questions: [{ question: '怎么处理？', options: [{ id: 'abandon', label: '放弃合并（保树）' }] }],
			},
			{ sessionId: `s-${parentAnswered}`, taskId: parentAnswered, agent: 'agent-recover', depth: 1, parentSessionId: 's-p7-parent' },
		);
		await hubStore.transition(parentAnswered, 'waiting', {
			waitingFor: { by: 'main', action: 'answer', ref: asked.batchId },
		});
		await hubDecisions.answerRequest(
			asked.requests[0].id,
			{ optionIds: ['abandon'] },
			{ sessionId: 's-p7-parent', kind: 'user', role: 'main' },
		);
		assert.equal((await hubDecisions.getRequest(asked.requests[0].id)).status, 'answered');
		assert.equal((await hubStore.getTask(parentAnswered)).status, 'waiting', 'answerRequest 本身不推进任务');

		// 4) 等待决策仍未答 → 启动不动。
		const parentPending = await makeClosingTask('等待未答决策');
		const pendingAsk = await hubDecisions.askBatch(
			{
				to: 'parent',
				questions: [{ question: '还在等？', options: [{ id: 'abandon', label: '放弃' }] }],
			},
			{ sessionId: `s-${parentPending}`, taskId: parentPending, agent: 'agent-recover', depth: 1, parentSessionId: 's-p7-parent' },
		);
		await hubStore.transition(parentPending, 'waiting', {
			waitingFor: { by: 'main', action: 'answer', ref: pendingAsk.batchId },
		});

		const first = await runStartupSequence();
		assert.ok(first.reconciled.closing.includes(parentDoneChild), '已验指定子任务放行父收尾');
		assert.equal(first.reconciled.closing.includes(parentMismatch), false, '委托关联不符不推');
		assert.ok(first.reconciled.closing.includes(parentAnswered), '已答决策批次放行收尾');
		assert.equal(first.reconciled.closing.includes(parentPending), false, '未答决策仍等待');
		assert.equal((await hubStore.getTask(parentDoneChild)).status, 'done');
		assert.equal((await hubStore.getTask(parentDoneChild)).closingPending?.delegation, undefined);
		assert.equal((await hubStore.getTask(parentAnswered)).status, 'done');
		assert.deepEqual(seenAnswers.filter((value) => value === 'abandon'), ['abandon'], '已答的 abandon 回放同一步且不丢');
		assert.equal((await hubStore.getTask(parentMismatch)).status, 'waiting');
		assert.equal((await hubStore.getTask(parentMismatch)).waitingFor?.ref, doneChildId);
		assert.equal((await hubStore.getTask(parentPending)).status, 'waiting');
		assert.deepEqual(sideEffects.slice().sort(), [parentDoneChild, parentAnswered].sort(), '只推进应放行的两条');

		// 重复启动不重复推进、不改等待中的事件。
		const mismatchEvents = (await hubStore.getTaskEvents(parentMismatch)).length;
		const pendingEvents = (await hubStore.getTaskEvents(parentPending)).length;
		const doneEvents = (await hubStore.getTaskEvents(parentDoneChild)).length;
		const answeredEvents = (await hubStore.getTaskEvents(parentAnswered)).length;
		for (let index = 0; index < 2; index += 1) {
			const repeated = await runStartupSequence();
			assert.equal(repeated.reconciled.closing.includes(parentMismatch), false);
			assert.equal(repeated.reconciled.closing.includes(parentPending), false);
		}
		assert.deepEqual(sideEffects.slice().sort(), [parentDoneChild, parentAnswered].sort());
		assert.equal((await hubStore.getTaskEvents(parentMismatch)).length, mismatchEvents);
		assert.equal((await hubStore.getTaskEvents(parentPending)).length, pendingEvents);
		assert.equal((await hubStore.getTaskEvents(parentDoneChild)).length, doneEvents);
		assert.equal((await hubStore.getTaskEvents(parentAnswered)).length, answeredEvents);
	} finally {
		hubClosing.setClosingSteps(() => hubClosing.DEFAULT_CLOSING_STEPS);
	}
});

await ok('启动日志带可核对的计数行，且序列是「先恢复、后记丢失」', async () => {
	const source = readFileSync(join(root, 'server/index.ts'), 'utf8');
	assert.match(source, /\[hub\] 启动归一：reported=\$\{recovered\.reported\.length\} stale=/, '启动时要落一行计数日志');
	assert.match(source, /\[hub\] 自动续跑：resumed=\$\{autoResumed\.resumed\.length\}/, '自动续跑也要落一行计数日志');
	const store = readFileSync(join(root, 'server/hub/task-store.ts'), 'utf8');
	assert.match(store, /PI_HUB_AUTO_RESUME/, '开关名要能被 env 覆盖');

	// 顺序：recover（补记账）→ autoResume（试续跑）→ reconcile（剩下的才记丢失）。
	const recoverAt = source.indexOf('await recoverInterruptedTasks()');
	const autoAt = source.indexOf('await autoResumeInterrupted()');
	const reconcileAt = source.indexOf('await reconcileTasks(');
	assert.ok(recoverAt > 0 && autoAt > recoverAt, '启动序列该先补记账、再尝试续跑');
	assert.ok(reconcileAt > autoAt, '只有续跑没接住的才允许落 session_lost（对账在续跑之后）');
	assert.match(source, /except: autoResumed\.resumed/, '对账要排除本轮已续跑的，不能再判成丢失');
});

rmSync(dir, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败，${passed} 项通过`);
}

await reportGate({
	name: 'check-hub-startup-recover',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败，${passed} 项通过` : `\n全部通过（${passed} 项）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n全部通过（${passed} 项）` },
});
