#!/usr/bin/env node
/**
 * 回归检查：中枢的收件箱（只留结果/通知类消息：ask / report / system）。
 *
 *   node scripts/check-hub-inbox.mjs
 *
 * 为什么要它：收件箱只承载「结果 / 通知」——同一条去重键、report 按任务合并、未读计数
 * 全靠约定，写错一处就是消息被静默吞掉。删掉的旧类型（say / answer、merged 合并字段）
 * 反向断言不再被读回。这些是纯逻辑（落盘 + 文本），不需要模型 / 凭据 / 真会话。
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

const hubInbox = await import(join(root, 'server/hub/inbox.ts'));
const hubSpawn = await import(join(root, 'server/hub/spawn.ts'));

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

const system = (id, text, overrides = {}) => ({
	v: 2,
	id,
	kind: 'system',
	seq: 0,
	at: Date.now(),
	taskId: 't-inbox-1',
	agent: 'agent-ci',
	text,
	...overrides,
});

await ok('消息按 id 去重，seq 单调递增', async () => {
	await hubInbox.appendInbox('s-inbox-1', system('msg-1', '第一句'));
	await hubInbox.appendInbox('s-inbox-1', system('msg-1', '重复投递'));
	await hubInbox.appendInbox('s-inbox-1', system('msg-2', '第二句'));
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

await ok('drain 全量返回，只有 report 按任务合并；ask / system 一条都不丢', async () => {
	await hubInbox.appendInbox('s-inbox-2', system('msg-a', '提醒一'));
	await hubInbox.appendInbox('s-inbox-2', { v: 2, id: 'msg-ask-1', kind: 'ask', seq: 0, at: Date.now(), taskId: 't-inbox-1', text: '问你' });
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
	assert.equal(drained.length, 3, 'system + ask 都要在，report 合成一条');
	assert.deepEqual(
		drained.filter((entry) => entry.kind === 'system').map((entry) => entry.text),
		['提醒一'],
	);
	assert.equal(drained.find((entry) => entry.kind === 'report').outcome, 'done', 'report 取最新');
	assert.equal((await hubInbox.inboxCounts())['s-inbox-2'], undefined, '排空后这个会话归零');
});

await ok('peek 不消费；未读按条数算', async () => {
	await hubInbox.appendInbox('s-inbox-3', system('msg-x', '一'));
	await hubInbox.appendInbox('s-inbox-3', system('msg-y', '二'));
	const peeked = await hubInbox.peekInbox('s-inbox-3', 1);
	assert.equal(peeked.length, 1, 'limit 生效');
	assert.equal(peeked[0].text, '二', 'peek 取最近的');
	assert.equal((await hubInbox.inboxCounts())['s-inbox-3'], 2, 'peek 不能标记成已读');
	await hubInbox.drainInbox('s-inbox-3');
});

await ok('upsert 同 id 只改内容（系统提醒同键更新用），不堆条数', async () => {
	await hubInbox.upsertInboxEntry('s-inbox-upsert', system('msg-sys-1', '第一版'));
	await hubInbox.upsertInboxEntry('s-inbox-upsert', system('msg-sys-1', '第二版'));
	const entries = await hubInbox.peekInbox('s-inbox-upsert', 10);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].text, '第二版');
	await hubInbox.drainInbox('s-inbox-upsert');
});

await ok('v1 旧行：补 legacy id、当 report、仍然算未读', async () => {
	await hubInbox.appendInbox('s-inbox-4', { v: 1, taskId: 't-old', agent: 'agent-ci', outcome: 'done', text: '老结果', at: 1 });
	const [entry] = await hubInbox.peekInbox('s-inbox-4', 5);
	assert.equal(entry.kind, 'report');
	assert.match(entry.id, /^legacy-/);
	assert.equal((await hubInbox.inboxCounts())['s-inbox-4'], 1);
	await hubInbox.drainInbox('s-inbox-4');
});

await ok('旧 say / answer / merged 字段已删：读回不认旧 kind，也不带 merged', async () => {
	await hubInbox.appendInbox('s-inbox-old', {
		v: 2,
		id: 'msg-old-1',
		kind: 'say',
		seq: 1,
		at: 1,
		text: '进度',
		merged: 3,
	});
	const [entry] = await hubInbox.peekInbox('s-inbox-old', 5);
	assert.equal(entry.kind, 'report', '不认识的旧 kind 归一成 report');
	assert.equal('merged' in entry, false, 'merged 字段已删');
	await hubInbox.drainInbox('s-inbox-old');
});

await ok('hub_say 底层入口已删（sayToTask 不再存在）', async () => {
	assert.equal('sayToTask' in hubSpawn, false, 'sayToTask 已删');
});

await ok('唤醒文案是摘要：说清几条、谁发的，完整内容仍在 inbox', async () => {
	const summary = hubInbox.renderInboxSummary(
		[
			system('msg-s1', '第一行\n第二行不该出现', { taskId: 't-a' }),
			{ v: 2, id: 'msg-r1', kind: 'report', seq: 2, at: Date.now(), taskId: 't-b', text: '做完了', outcome: 'done' },
		],
		5,
	);
	assert.ok(summary.includes('5 条'), summary);
	assert.ok(summary.includes('t-a') && summary.includes('system'), summary);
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
