#!/usr/bin/env node
/**
 * 回归检查：中枢的收件箱（消息流）与 `hub_say`。
 *
 *   node scripts/check-hub-inbox.mjs
 *
 * 为什么要它：inbox 原来是「一个任务一条结果」的收集器，现在要承载「随时交流」——
 * 同一条去重键、合并规则、未读计数、限频窗口全靠约定，写错一处就是消息被静默吞掉。
 * 这些都是纯逻辑（落盘 + 文本），不需要模型、凭据或真会话，所以放离线检查。
 *
 * 退出码：任何断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-inbox-'));
// 必须在 import 之前定好运行态根：hub.ts 的常量是模块级求值。
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = join(sandbox, 'hub');

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubInbox = await import(join(root, 'server/hub/inbox.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));

const failures = [];
let passed = 0;
async function ok(name, fn) {
	try {
		await fn();
		passed += 1;
		console.log('ok  :', name);
	} catch (error) {
		failures.push({ name, error });
		console.error('FAIL:', name);
		console.error('     ', error instanceof Error ? error.message : String(error));
	}
}

const say = (id, text, overrides = {}) => ({
	v: 2,
	id,
	kind: 'say',
	seq: 0,
	at: Date.now(),
	taskId: 't-inbox-1',
	agent: 'agent-ci',
	text,
	...overrides,
});

await ok('消息按 id 去重，seq 单调递增', async () => {
	await hubInbox.appendInbox('s-inbox-1', say('msg-1', '第一句'));
	await hubInbox.appendInbox('s-inbox-1', say('msg-1', '重复投递'));
	await hubInbox.appendInbox('s-inbox-1', say('msg-2', '第二句'));
	const entries = await hubInbox.peekInbox('s-inbox-1', 10);
	assert.equal(entries.length, 2, '同 id 只留一条');
	assert.deepEqual(
		entries.map((entry) => entry.seq),
		[...entries.map((entry) => entry.seq)].sort((a, b) => a - b),
		'seq 要递增',
	);
	assert.ok(entries[0].seq < entries[1].seq);
	assert.equal(entries[0].text, '第一句', '重复投递不能改写已有内容');
});

await ok('drain 全量返回，只有 report 按任务合并', async () => {
	await hubInbox.appendInbox('s-inbox-2', say('msg-a', '进度一'));
	await hubInbox.appendInbox('s-inbox-2', say('msg-b', '进度二'));
	await hubInbox.appendInbox('s-inbox-2', {
		v: 2,
		id: 'msg-report-t-inbox-1-blocked',
		kind: 'report',
		seq: 0,
		at: Date.now(),
		taskId: 't-inbox-1',
		agent: 'agent-ci',
		outcome: 'blocked',
		text: '卡住了',
	});
	await hubInbox.appendInbox('s-inbox-2', {
		v: 2,
		id: 'msg-report-t-inbox-1-done',
		kind: 'report',
		seq: 0,
		at: Date.now(),
		taskId: 't-inbox-1',
		agent: 'agent-ci',
		outcome: 'done',
		text: '做完了',
	});
	const drained = await hubInbox.drainInbox('s-inbox-2');
	assert.equal(drained.length, 3, '两条 say 都要在，report 合成一条');
	assert.deepEqual(
		drained.filter((entry) => entry.kind === 'say').map((entry) => entry.text),
		['进度一', '进度二'],
	);
	assert.equal(drained.find((entry) => entry.kind === 'report').outcome, 'done', 'report 取最新');
	assert.equal((await hubInbox.inboxCounts())['s-inbox-2'], undefined, '排空后这个会话归零');
});

await ok('peek 不消费；未读按条数算', async () => {
	await hubInbox.appendInbox('s-inbox-3', say('msg-x', '一'));
	await hubInbox.appendInbox('s-inbox-3', say('msg-y', '二'));
	const peeked = await hubInbox.peekInbox('s-inbox-3', 1);
	assert.equal(peeked.length, 1, 'limit 生效');
	assert.equal(peeked[0].text, '二', 'peek 取最近的');
	assert.equal((await hubInbox.inboxCounts())['s-inbox-3'], 2, 'peek 不能标记成已读');
	await hubInbox.drainInbox('s-inbox-3');
});

await ok('v1 旧行：补 legacy id、当 report、仍然算未读', async () => {
	await hubInbox.appendInbox('s-inbox-4', { v: 1, taskId: 't-old', agent: 'agent-ci', outcome: 'done', text: '老结果', at: 1 });
	const [entry] = await hubInbox.peekInbox('s-inbox-4', 5);
	assert.equal(entry.kind, 'report');
	assert.match(entry.id, /^legacy-/);
	assert.equal((await hubInbox.inboxCounts())['s-inbox-4'], 1);
	await hubInbox.drainInbox('s-inbox-4');
});

/* ------------------------------- hub_say ------------------------------- */

const sent = [];
let wakes = 0;
const parentChat = {
	id: 'hub:wake',
	sessionId: 's-parent',
	busy: false,
	async prompt(text, mode) {
		sent.push({ text, mode });
	},
	async abort() {},
	setHubLocked() {},
	async wake() {
		wakes += 1;
	},
};

function initSayHub() {
	hubContracts.initHub({
		registry: {
			async start() {
				throw new Error('not used');
			},
			async open() {
				return parentChat;
			},
			find() {
				return undefined;
			},
		},
		wire() {},
		readCard: async () => undefined,
		listCards: async () => [],
		forkCard: async () => ({ id: 'agent-x', kind: 'domain', maxActive: 1, tools: [] }),
		countAgents: async () => 1,
		workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false }),
		isGitWorkspace: async () => true,
		isWriteTool: () => false,
		isApprovalPending: () => false,
		emit() {},
	});
}

await ok('hub_say：进父会话 inbox、默认不叫醒、不动任务状态', async () => {
	initSayHub();
	const task = await hubStore.createTask({
		goal: '写点东西',
		agent: 'agent-ci',
		parent: { sessionId: 's-parent', agent: 'main' },
		workspaceId: 'ws',
	});
	await hubStore.transition(task.id, 'running', { sessionId: 's-worker' });
	const before = wakes;
	const result = await hubSpawn.sayToTask({ text: '找到了：问题在 parser' }, { sessionId: 's-worker', taskId: task.id });
	assert.equal(result.notify, 'later');
	assert.equal(wakes, before, 'later 不该叫醒');
	const entries = await hubInbox.peekInbox('s-parent', 10);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].kind, 'say');
	assert.equal(entries[0].taskId, task.id);
	assert.equal((await hubStore.getTask(task.id)).status, 'running', 'say 不改任务状态');
	await hubInbox.drainInbox('s-parent');
});

await ok('hub_say：2 分钟窗口内合并成一条（保留最新 + 计数）', async () => {
	initSayHub();
	const task = await hubStore.createTask({ goal: '写点东西', agent: 'agent-ci', parent: { sessionId: 's-parent', agent: 'main' } });
	await hubStore.transition(task.id, 'running', { sessionId: 's-worker' });
	const first = await hubSpawn.sayToTask({ text: '第一步' }, { sessionId: 's-worker', taskId: task.id });
	const second = await hubSpawn.sayToTask({ text: '第二步' }, { sessionId: 's-worker', taskId: task.id });
	assert.equal(second.merged, true);
	assert.equal(second.id, first.id, '窗口内是同一条消息');
	const entries = await hubInbox.peekInbox('s-parent', 10);
	assert.equal(entries.length, 1, '不该堆成两条');
	assert.equal(entries[0].text, '第二步', '保留最新内容');
	assert.equal(entries[0].merged, 2);
	await hubInbox.drainInbox('s-parent');
});

// P1：`hub_say` 的 now 配额从 HUB_LIMITS 删除（工具本身 P2 才删），spawn 用模块常量顶住原默认值。
const SAY_NOW_QUOTA = 5;
await ok('hub_say：notify=now 立刻叫醒，配额用完降级成 later', async () => {
	initSayHub();
	const task = await hubStore.createTask({ goal: '写点东西', agent: 'agent-ci', parent: { sessionId: 's-parent', agent: 'main' } });
	await hubStore.transition(task.id, 'running', { sessionId: 's-worker' });
	const before = wakes;
	const results = [];
	for (let index = 0; index < SAY_NOW_QUOTA + 2; index += 1) {
		results.push(await hubSpawn.sayToTask({ text: `第 ${index} 条`, notify: 'now' }, { sessionId: 's-worker', taskId: task.id }));
	}
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(wakes, before + SAY_NOW_QUOTA, '只有配额内的会叫醒');
	assert.equal(results.at(-1).notify, 'later', '配额用完自动降级');
	await hubInbox.drainInbox('s-parent');
});

await ok('hub_say：限长、限证据条数、密钥拒发', async () => {
	initSayHub();
	const task = await hubStore.createTask({ goal: '写点东西', agent: 'agent-ci', parent: { sessionId: 's-parent', agent: 'main' } });
	await hubStore.transition(task.id, 'running', { sessionId: 's-worker' });
	const long = 'x'.repeat(900);
	await hubSpawn.sayToTask(
		{
			text: long,
			evidence: Array.from({ length: 20 }, (_, index) => ({ kind: 'file', ref: `server/f${index}.ts` })),
		},
		{ sessionId: 's-worker', taskId: task.id },
	);
	const peeked = await hubInbox.peekInbox('s-parent', 5);
	assert.equal(peeked.length, 1, `应该只有一条消息，实际 ${peeked.map((item) => `${item.id}:${item.text.slice(0, 20)}`).join(' | ')}`);
	const [entry] = peeked;
	assert.ok(entry.text.length <= 500, `文本要截到 500 字内，实际 ${entry.text.length}`);
	assert.equal(entry.evidence.length, 8, '证据最多 8 条');
	assert.equal(entry.evidence[0].kind, 'file');
	await assert.rejects(
		() => hubSpawn.sayToTask({ text: 'token 是 sk-abcdefghijklmnopqrstuvwx' }, { sessionId: 's-worker', taskId: task.id }),
		(error) => error?.code === 'E_SECRET',
	);
	await hubInbox.drainInbox('s-parent');
});

await ok('hub_say：不在班次里调用会被拒（身份零参数，但不是谁都能发）', async () => {
	initSayHub();
	await assert.rejects(
		() => hubSpawn.sayToTask({ text: '我是谁' }, { sessionId: 's-other', taskId: null }),
		(error) => error?.code === 'E_NO_TASK',
	);
});

await ok('唤醒文案是摘要：说清几条、谁发的，完整内容仍在 inbox', async () => {
	const summary = hubInbox.renderInboxSummary(
		[
			say('msg-s1', '第一行\n第二行不该出现', { taskId: 't-a' }),
			{ v: 2, id: 'msg-r1', kind: 'report', seq: 2, at: Date.now(), taskId: 't-b', text: '做完了', outcome: 'done' },
		],
		5,
	);
	assert.ok(summary.includes('5 条'), summary);
	assert.ok(summary.includes('t-a') && summary.includes('say'), summary);
	assert.ok(!summary.includes('第二行'), '摘要只取第一行');
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-inbox',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `\n${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
