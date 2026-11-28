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
 *  10. ⑤ 没有被打断任务 → 不开主脑轮（假注册表：open / prompt 次数均为 0）；
 *  11. ⑥ 真有被打断任务 → 给 main 会话开**一轮**极短提示（不列任务）。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-startup-recover-'));
const sessionDir = join(dir, 'sessions');

process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_SESSION_DIR = sessionDir;
process.env.PI_MCP = '0';
for (const path of [process.env.PI_RUNTIME_DIR, sessionDir]) mkdirSync(path, { recursive: true });
delete process.env.PI_HUB_STARTUP_RECOVER;
delete process.env.PI_HUB_STARTUP_RECOVER_MAX;
delete process.env.PI_HUB_STARTUP_RECOVER_STALE_MS;
delete process.env.PI_HUB_AUTO_RESUME;

const hubStore = await import(join(root, 'server/hub/task-store.ts'));
const hubContracts = await import(join(root, 'server/hub/contracts.ts'));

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
	readCard: async (id) => ({ id, kind: 'domain', domain: 'docs', maxActive: 1, tools: [] }),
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

/** 造一个「被重启打断」的任务：running → 可选写 result → interrupted。 */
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
	await hubStore.transition(task.id, 'interrupted', { error: 'process-restart' }, Date.now());
	return task.id;
}

/**
 * 清场：前面用例留下的 interrupted / 占槽任务会干扰后面的断言（上限、并发槽都被吃掉）。
 * `cancelled` 是终态，归一 / 续跑都不会再碰它们。
 */
async function settleLeftovers() {
	for (const task of await hubStore.listTasks({ limit: 1000 })) {
		if (task.status === 'interrupted' || task.status === 'running' || task.status === 'waiting') {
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

	// 没有 report 正文的：状态不动，只列进 skipped。
	assert.ok(out.skipped.includes(missing), '没有 result 的该列进 skipped');
	const untouched = await hubStore.getTask(missing);
	assert.equal(untouched.status, 'interrupted', '没交卷的任务一律不动');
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
		assert.equal(after.status, 'interrupted', '超时效的连状态都不改');
		assert.equal(typeof after.staleAt, 'number', '要留下 staleAt 标记');
		assert.equal(after.result.did, '旧结论', '不改报的内容');
		assertNoSessionFiles();
	} finally {
		delete process.env.PI_HUB_STARTUP_RECOVER_STALE_MS;
	}
});

await ok('超过单次上限 → 只处理前 N 条，其余保持 interrupted', async () => {
	// 先把前面用例留下的 interrupted 清掉（取消是终态，归一不会再碰），免得上限被它们吃掉。
	for (const leftover of await hubStore.listTasks({ status: 'interrupted', limit: 100 })) {
		await hubStore.transition(leftover.id, 'cancelled', { error: null });
	}
	process.env.PI_HUB_STARTUP_RECOVER_MAX = '1';
	try {
		const first = await interruptedTask('上限内的第一条', { result: reportResult('一') });
		const second = await interruptedTask('上限外的第二条', { result: reportResult('二') });
		const out = await hubStore.recoverInterruptedTasks();
		assert.deepEqual(out.reported, [first], `上限 1 时只该处理最早的一条，实际：${JSON.stringify(out)}`);
		assert.deepEqual(out.deferred, [second], '超出上限的列进 deferred');
		assert.equal((await hubStore.getTask(second)).status, 'interrupted', '超出上限的不处理');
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
		assert.equal((await hubStore.getTask(task)).status, 'interrupted');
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
	const last = after.history.at(-1);
	assert.equal(last.s, 'running');
	assert.equal(last.by, 'system');
	assert.equal(last.ref, 'auto-resume');

	// 末条 history 不是 process-restart 的 interrupted（手动 / 别的原因打断）不归这里管：
	// 不能把「不是重启弄断的」任务自作主张拉起来。
	await settleLeftovers();
	resetCalls();
	const manual = await hubStore.createTask({ goal: '不是重启打断的', agent: 'agent-recover', parent: { sessionId: 's-parent' } });
	await hubStore.transition(manual.id, 'running', { sessionId: `s-${manual.id}` });
	await hubStore.transition(manual.id, 'interrupted', { error: null });
	const manualOut = await hubStore.autoResumeInterrupted();
	assert.deepEqual(manualOut.interrupted, [], `末条 ref 不是 process-restart 的不该被续跑，实际：${JSON.stringify(manualOut)}`);
	assert.equal((await hubStore.getTask(manual.id)).status, 'interrupted');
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
		assert.equal((await hubStore.getTask(stale)).status, 'interrupted', '有正文的不拉起');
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
		assert.equal(after.status, 'interrupted', '关掉时状态完全不动');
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
	// 占满并发槽：只有 running / waiting 占（occupiesSlot）。
	const fillers = [];
	for (let index = 0; index < hubStore.HUB_LIMITS.maxLive; index += 1) {
		const filler = await hubStore.createTask({ goal: `占槽 ${index}`, agent: 'agent-fill', parent: { sessionId: 's-fill' } });
		await hubStore.transition(filler.id, 'running', { sessionId: `s-fill-${index}` });
		fillers.push(filler.id);
	}
	const id = await interruptedTask('槽满时先等着');
	const out = await hubStore.autoResumeInterrupted();
	assert.deepEqual(out.interrupted, [id]);
	assert.deepEqual(out.resumed, [], '槽满时不该拉起');
	assert.deepEqual(out.deferred, [id], `槽满的该记进 deferred，实际：${JSON.stringify(out)}`);
	assert.equal((await hubStore.getTask(id)).status, 'interrupted', '槽满留 interrupted');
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

await ok('⑥ 有被打断任务 → 给 main 会话开一轮极短提示（只一轮）', async () => {
	await settleLeftovers();
	resetCalls();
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

await ok('启动日志带可核对的计数行', async () => {
	const source = readFileSync(join(root, 'server/index.ts'), 'utf8');
	assert.match(source, /\[hub\] 启动归一：reported=\$\{recovered\.reported\.length\} stale=/, '启动时要落一行计数日志');
	assert.match(source, /\[hub\] 自动续跑：resumed=\$\{autoResumed\.resumed\.length\}/, '自动续跑也要落一行计数日志');
	const store = readFileSync(join(root, 'server/hub/task-store.ts'), 'utf8');
	assert.match(store, /PI_HUB_AUTO_RESUME/, '开关名要能被 env 覆盖');
});

rmSync(dir, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败，${passed} 项通过`);
	process.exit(1);
}
console.log(`\n全部通过（${passed} 项）`);
