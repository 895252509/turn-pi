#!/usr/bin/env node
/**
 * 回归检查：历史渲染的纯函数（`server/chat/history.ts`）。
 *
 *   node scripts/check-history.mjs
 *
 * 为什么单独有这个脚本：`chat/history.ts` 是分层重构里最大的一个切片（828 行），
 * 而它在 2026-11-20 之前**没有任何行为测试** —— 只有静态扫描（`check-server-undefined`）。
 * 结果就是重构漏了一个 `clipText` 导入，一发生工具调用整轮对话直接失败。
 * 这里的函数全是纯函数（输入 entries/messages → 输出渲染数据），不需要模型、凭据、
 * 会话，也不碰磁盘，所以是最便宜的测试面。
 *
 * 覆盖的是**接口契约**，不是实现细节：截断格式、工具参数挑哪个字段、
 * 失败重试怎么折叠、toolResult 怎么挂回 toolCall。
 *
 * 退出码：任何断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const h = await import(join(root, 'server/chat/history.ts'));

const failures = [];
let passed = 0;
async function ok(name, fn) {
	try {
		await fn();
		passed += 1;
		console.log('ok  :', name);
	} catch (error) {
		failures.push({ name, error });
		console.error('FAIL:', name, '\n      ' + (error instanceof Error ? error.message : String(error)));
	}
}

/* ------------------------------- 文本与截断 ------------------------------- */

await ok('clipText：短文本原样，长文本带截断说明', () => {
	assert.equal(h.clipText('abc', 10), 'abc');
	assert.equal(h.clipText('abcdef', 3), 'abc\n\n… 已截断 3 字符');
	assert.equal(h.clipText(null, 5), '');
	assert.equal(h.clipText(123, 5), '123');
});

await ok('textBlocks：字符串直通，数组只取 text part，其它返回空串', () => {
	assert.equal(h.textBlocks('hello'), 'hello');
	assert.equal(
		h.textBlocks([{ type: 'text', text: 'a' }, { type: 'image', data: 'x' }, { type: 'text', text: 'b' }]),
		'ab',
	);
	assert.equal(h.textBlocks({ type: 'text', text: 'a' }), '');
	assert.equal(h.textBlocks(undefined), '');
});

await ok('contentChars：text/thinking 按字符、image 按 4800、toolCall 算 name+args', () => {
	assert.equal(h.contentChars('abcd'), 4);
	assert.equal(h.contentChars([{ type: 'text', text: 'abc' }, { type: 'thinking', thinking: 'de' }]), 5);
	assert.equal(h.contentChars([{ type: 'image', data: 'x' }]), 4800);
	assert.equal(h.contentChars([{ type: 'toolCall', name: 'read', arguments: { path: 'a' } }]), 'read'.length + '{"path":"a"}'.length);
	assert.equal(h.contentChars(null), 0);
});

await ok('messageChars：assistant 走 content，bashExecution 走 command+output', () => {
	assert.equal(h.messageChars({ role: 'assistant', content: [{ type: 'text', text: 'abc' }] }), 3);
	assert.equal(h.messageChars({ role: 'bashExecution', command: 'ls', output: 'ok' }), 4);
	assert.equal(h.messageChars({ role: 'compactionSummary', summary: 'sum' }), 3);
	assert.equal(h.messageChars(null), 0);
});

await ok('timestampMs：数字与可解析字符串通过，垃圾值 undefined', () => {
	assert.equal(h.timestampMs(1700000000000), 1700000000000);
	assert.equal(h.timestampMs('2026-11-20T00:00:00Z'), Date.parse('2026-11-20T00:00:00Z'));
	assert.equal(h.timestampMs('不是时间'), undefined);
	assert.equal(h.timestampMs(null), undefined);
});

await ok('usageOf：没有 usage 返回 undefined，total 缺省时按四项相加', () => {
	assert.equal(h.usageOf({}), undefined);
	assert.deepEqual(h.usageOf({ usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } }), {
		input: 1,
		output: 2,
		cacheRead: 3,
		cacheWrite: 4,
		total: 10,
	});
	assert.equal(h.usageOf({ usage: { input: 1, output: 1, totalTokens: 99 } }).total, 99);
});

/* ------------------------------ 工具参数与预览 ----------------------------- */

await ok('toolArgsText：null 空串、字符串原样、对象转两空格缩进 JSON', () => {
	assert.equal(h.toolArgsText(null), '');
	assert.equal(h.toolArgsText('raw'), 'raw');
	assert.equal(h.toolArgsText({ a: 1 }), '{\n  "a": 1\n}');
});

await ok('toolArgsFor：codemode 显示脚本原文，其它工具仍是 JSON', () => {
	const code = 'await tools.read({ path: "a" });';
	assert.equal(h.toolArgsFor('codemode', { code }), code);
	assert.equal(h.toolArgsFor('read', { path: 'a' }), '{\n  "path": "a"\n}');
});

await ok('codemodeCode：只有对象里的字符串 code 才算', () => {
	assert.equal(h.codemodeCode({ code: 'x' }), 'x');
	assert.equal(h.codemodeCode({ code: 1 }), undefined);
	assert.equal(h.codemodeCode('x'), undefined);
	assert.equal(h.codemodeCode(null), undefined);
});

await ok('scriptPreview：取第一行非空内容，去掉首尾空白，最多 120 字', () => {
	assert.equal(h.scriptPreview('\n\n  const a = 1;\nconst b = 2;'), 'const a = 1;');
	assert.equal(h.scriptPreview('x'.repeat(200)).length, 120);
	assert.equal(h.scriptPreview(''), '');
});

await ok('editPatchOf：只有 edit 的 details.patch 算 patch，且截断到 60000', () => {
	assert.equal(h.editPatchOf('write', { patch: 'p' }), undefined);
	assert.equal(h.editPatchOf('edit', { patch: '  --- a\n+++ b  ' }), '--- a\n+++ b');
	assert.equal(h.editPatchOf('edit', { patch: '' }), undefined);
	assert.equal(h.editPatchOf('edit', { patch: 'p'.repeat(70000) }).length < 70000, true);
});

await ok('nestedCallsOf：最多 40 条、状态白名单、args/error 分别截到 400/300', () => {
	assert.equal(h.nestedCallsOf({}), undefined);
	assert.equal(h.nestedCallsOf({ calls: [] }), undefined);
	const many = h.nestedCallsOf({ calls: Array.from({ length: 60 }, (_, i) => ({ name: `t${i}` })) });
	assert.equal(many.length, 40);
	const [call] = h.nestedCallsOf({
		calls: [{ name: 'read', args: 'a'.repeat(500), status: 'weird', error: 'e'.repeat(400), durationMs: 5 }],
	});
	assert.equal(call.status, 'ok');
	assert.ok(call.args.length < 500);
	assert.ok(call.error.length < 400);
	assert.equal(call.durationMs, 5);
});

/* ------------------------------ 消息 → 历史条目 ---------------------------- */

await ok('historyItemOf(user)：多段文本换行拼接，图片带默认 mimeType，时间戳落到 at', () => {
	const item = h.historyItemOf({
		role: 'user',
		timestamp: 1700000000000,
		content: [
			{ type: 'text', text: '第一行' },
			{ type: 'image', data: 'base64' },
			{ type: 'text', text: '第二行' },
		],
	});
	assert.equal(item.role, 'user');
	assert.equal(item.text, '第一行\n第二行');
	assert.deepEqual(item.images, [{ mimeType: 'image/png', data: 'base64' }]);
	assert.equal(item.at, 1700000000000);
});

await ok('historyItemOf(assistant)：text/thinking 分开，工具行挑最有信息量的字段', () => {
	const item = h.historyItemOf({
		role: 'assistant',
		content: [
			{ type: 'thinking', thinking: '想一想' },
			{ type: 'text', text: '结论' },
			{ type: 'toolCall', id: 't1', name: 'read', arguments: { path: '/a/b.txt', other: 1 } },
			{ type: 'toolCall', id: 't2', name: 'bash', arguments: { command: 'ls   -la' } },
			{ type: 'toolCall', id: 't3', name: 'codemode', arguments: { code: '\n tools.read({path:"x"})' } },
		],
	});
	assert.equal(item.text, '结论');
	assert.equal(item.thinking, '想一想');
	assert.deepEqual(
		item.tools.map((tool) => [tool.id, tool.name, tool.detail]),
		[
			['t1', 'read', '/a/b.txt'],
			['t2', 'bash', 'ls -la'],
			['t3', 'codemode', 'tools.read({path:"x"})'],
		],
	);
	assert.equal(item.retryFailure, undefined);
});

await ok('historyItemOf(assistant)：空内容返回 null；error 只在 stopReason=error 且带文本时保留', () => {
	assert.equal(h.historyItemOf({ role: 'assistant', content: [] }), null);
	const failed = h.historyItemOf({
		role: 'assistant',
		content: [],
		stopReason: 'error',
		errorMessage: '  超时  ',
	});
	assert.equal(failed.error, '超时');
	assert.equal(failed.retryFailure, true);
	const notError = h.historyItemOf({ role: 'assistant', content: [{ type: 'text', text: 'x' }], stopReason: 'error' });
	assert.equal(notError.error, undefined);
});

await ok('historyItemOf：非 user/assistant 角色不产生条目', () => {
	assert.equal(h.historyItemOf({ role: 'toolResult' }), null);
	assert.equal(h.historyItemOf({ role: 'system' }), null);
});

/* ------------------------- toolResult 挂回 toolCall ------------------------ */

const toolCallMessages = [
	{
		role: 'assistant',
		timestamp: 1000,
		durationMs: 10,
		content: [{ type: 'toolCall', id: 'c1', name: 'edit', arguments: { path: 'a.ts' } }],
	},
	{
		role: 'toolResult',
		toolCallId: 'c1',
		toolName: 'edit',
		isError: false,
		durationMs: 7,
		content: [{ type: 'text', text: '改好了' }],
		details: { patch: '--- a\n+++ b' },
	},
];

await ok('toolResultsById：按 toolCallId 建索引，带 patch 与耗时', () => {
	const results = h.toolResultsById(toolCallMessages);
	const hit = results.get('c1');
	assert.equal(hit.text, '改好了');
	assert.equal(hit.isError, false);
	assert.equal(hit.durationMs, 7);
	assert.equal(hit.patch, '--- a\n+++ b');
});

await ok('attachToolResults：把结果与 patch 挂回对应工具行，找不到就原样保留', () => {
	const items = h.historyFromMessages(toolCallMessages);
	assert.equal(items.length, 1);
	const [tool] = items[0].tools;
	assert.equal(tool.ok, true);
	assert.equal(tool.result, '改好了');
	assert.equal(tool.durationMs, 7);
	assert.equal(tool.patch, '--- a\n+++ b');

	const orphan = h.attachToolResults([{ role: 'assistant', tools: [{ id: 'nope', name: 'read' }] }], new Map());
	assert.deepEqual(orphan[0].tools, [{ id: 'nope', name: 'read' }]);
});

await ok('失败结果标 ok=false，错误文本进 result', () => {
	const items = h.historyFromMessages([
		{ role: 'assistant', content: [{ type: 'toolCall', id: 'e1', name: 'bash', arguments: { command: 'false' } }] },
		{ role: 'toolResult', toolCallId: 'e1', toolName: 'bash', isError: true, content: [{ type: 'text', text: 'boom' }] },
	]);
	assert.equal(items[0].tools[0].ok, false);
	assert.equal(items[0].tools[0].result, 'boom');
});

/* --------------------------- 重试失败的折叠规则 --------------------------- */

await ok('pruneRecoveredRetries：被后续成功救回的错误全部隐藏', () => {
	const items = [
		{ role: 'user' },
		{ role: 'assistant', retryFailure: true },
		{ role: 'assistant', text: 'ok' },
	];
	assert.deepEqual(h.pruneRecoveredRetries(items).map((item) => item.role + (item.text ? ':' + item.text : '')), ['user', 'assistant:ok']);
});

await ok('pruneRecoveredRetries：整轮都失败时只留最后一条错误', () => {
	const items = [
		{ role: 'user' },
		{ role: 'assistant', retryFailure: true, error: 'a' },
		{ role: 'assistant', retryFailure: true, error: 'b' },
	];
	const kept = h.pruneRecoveredRetries(items).filter((item) => item.retryFailure);
	assert.equal(kept.length, 1);
	assert.equal(kept[0].error, 'b');
});

await ok('pruneRecoveredRetries：user 是分块边界，每轮各自判定', () => {
	// 第一轮：失败后被成功救回 → 隐藏；第二轮：两次都失败 → 只留最后一条
	const items = [
		{ role: 'user' },
		{ role: 'assistant', retryFailure: true, error: 'recovered' },
		{ role: 'assistant', text: 'ok' },
		{ role: 'user' },
		{ role: 'assistant', retryFailure: true, error: 'first' },
		{ role: 'assistant', retryFailure: true, error: 'last' },
	];
	const kept = h.pruneRecoveredRetries(items).filter((item) => item.retryFailure);
	assert.deepEqual(kept.map((item) => item.error), ['last']);
});

/* ------------------------------- entries 入口 ----------------------------- */

await ok('historyFromEntries：只认 type=message，完成时间取 entry.timestamp', () => {
	const items = h.historyFromEntries([
		{ type: 'system', message: { role: 'user', content: 'x' } },
		{ type: 'message', timestamp: 5000, message: { role: 'user', content: '你好', timestamp: 4000 } },
		{ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: '在' }] } },
	]);
	assert.equal(items.length, 2);
	assert.equal(items[0].at, 4000);
	assert.equal(items[1].completedAt, undefined);
});

await ok('messagesAsEntries：兜底包装保留 timestamp，缺省时 undefined', () => {
	const entries = h.messagesAsEntries([{ role: 'user', content: 'a', timestamp: 7 }, { role: 'user', content: 'b' }]);
	assert.equal(entries[0].type, 'message');
	assert.equal(entries[0].timestamp, 7);
	assert.equal(entries[1].timestamp, undefined);
});

/* ------------------------------ 上下文视图 ------------------------------- */

await ok('systemTextFromMessage：sections 按值拼接并去空，否则退回 content', () => {
	assert.equal(h.systemTextFromMessage({ sections: { a: ' x ', b: '', c: 'y' } }), 'x\n\ny');
	assert.equal(h.systemTextFromMessage({ content: ' 直接  ' }), '直接');
});

await ok('messageContextText：assistant 依次输出思考/正文/工具调用；toolResult 带成功失败标签', () => {
	const text = h.messageContextText({
		role: 'assistant',
		content: [
			{ type: 'thinking', thinking: '想一想' },
			{ type: 'text', text: '说' },
			{ type: 'toolCall', name: 'read', arguments: { path: 'a' } },
		],
	});
	assert.equal(text, '思考：\n想一想\n\n说\n\n调用工具 read\n{\n  "path": "a"\n}');
	assert.equal(h.messageContextText({ role: 'toolResult', toolName: 'bash', isError: true, content: [{ type: 'text', text: 'boom' }] }), '[bash 失败]\nboom');
	assert.equal(h.messageContextText(null), '');
});

await ok('customMessageText：字符串或 text part 数组，其它为空', () => {
	assert.equal(h.customMessageText('a'), 'a');
	assert.equal(h.customMessageText([{ type: 'text', text: 'a' }, { type: 'image' }]), 'a');
	assert.equal(h.customMessageText({ text: 'a' }), '');
});

await ok('skillListingText：只列名字与描述，不注入正文；空名字被过滤', () => {
	assert.equal(
		h.skillListingText([{ name: 'deploy', specFields: { description: '发布' } }, { name: '' }, { name: 'audit' }]),
		'- deploy：发布\n- audit',
	);
});

await ok('contextChars：字符数四项求和，token 按 /4 向上取整', () => {
	const out = h.contextChars('abcd', 'ab', '', 'abcde');
	assert.deepEqual(out.chars, { system: 4, tools: 2, skills: 0, messages: 5, total: 11 });
	assert.deepEqual(out.tokens, { system: 1, tools: 1, skills: 0, messages: 2, total: 3 });
});

/* -------------------------------- 结果 ---------------------------------- */

if (failures.length) {
	console.error(`\n历史渲染检查失败：${failures.length} 项（通过 ${passed} 项）`);
}

await reportGate({
	name: 'check-history',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败（通过 ${passed} 项）` : `\n${passed} 项通过：历史渲染的纯函数契约`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过：历史渲染的纯函数契约` },
});
