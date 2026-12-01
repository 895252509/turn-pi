#!/usr/bin/env node
/**
 * 回归检查：本轮上下文契约（S7-3）。
 *
 *   node scripts/check-turn-context.mjs
 *
 * 为什么需要它：收件箱、岗位记忆以前是 `chat.ts` 直接 import 的 hub 模块。
 * S7-3 把它倒过来——hub 提供「一段文本 + 失败怎么还回去」，chat 只决定时机。
 * 这个检查锁住三条最容易拆坏的语义：
 *
 *   1. 没有未读就不注入（不要凭空多一条空消息）；
 *   2. 排空 → 发话失败 → 恰好回滚一次，内容回到盘上，不丢也不重复；
 *   3. 记忆摘要按 agentId 取，未知岗位返回 undefined（不写空内容）。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-context-'));
process.env.PI_SESSION_DIR = join(dir, 'sessions');
process.env.PI_WORKSPACE = join(dir, 'ws');
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_TOOLS_CACHE_FILE = join(dir, 'tools-cache.json');
process.env.PI_TOOL_AUDIT_FILE = join(dir, 'tool-audit.jsonl');
process.env.PI_MCP = '0';
mkdirSync(process.env.PI_SESSION_DIR, { recursive: true });
mkdirSync(process.env.PI_WORKSPACE, { recursive: true });

const { fauxAssistantMessage, fauxProvider } = await import('@earendil-works/pi-ai');
const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1', name: 'Faux', contextWindow: 128000, maxTokens: 4096 }] });
const chatModule = await import(join(root, 'server/engine/session.ts'));
const { getRuntime } = await import(join(root, 'server/model-runtime.ts'));
const { listSessions } = await import(join(root, 'server/chat/catalog.ts'));
const hubInbox = await import(join(root, 'server/hub/inbox.ts'));
const hubMemory = await import(join(root, 'server/hub/memory.ts'));
const { wireSessionContext } = await import(join(root, 'server/engine/wire.ts'));

const runtime = await getRuntime();
runtime.registerNativeProvider(faux.provider);
const wired = wireSessionContext();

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

let seq = 0;
/** report 按 task 合并（同一条任务只留最新），所以要两条就换 taskId。 */
function entry(text, taskId = `t-ctx-${seq + 1}`) {
	seq += 1;
	return {
		v: 2,
		id: `task:${taskId}:report:${seq}`,
		kind: 'report',
		seq,
		at: Date.now(),
		taskId,
		agent: 'agent-child',
		text,
	};
}

await ok('没有未读：不产生上下文', async () => {
	assert.equal(await wired.turnContext('s-empty'), null);
});

await ok('排空 → 渲染：两条都在，回滚后回到盘上且不重复', async () => {
	const sessionId = 's-ctx-1';
	await hubInbox.appendInbox(sessionId, entry('第一条：改了 a.ts'));
	await hubInbox.appendInbox(sessionId, entry('第二条：测试通过'));
	const context = await wired.turnContext(sessionId);
	assert.ok(context, '要有上下文');
	assert.match(context.text, /第一条/);
	assert.match(context.text, /第二条/);
	assert.equal((await hubInbox.drainInbox(sessionId)).length, 0, '排空后盘上是空的');
	await context.rollback();
	const restored = await hubInbox.drainInbox(sessionId);
	assert.equal(restored.length, 2, '回滚要原样还回去');
	assert.equal(restored.length, 2);
	assert.deepEqual(restored.map((item) => item.text).sort(), ['第一条：改了 a.ts', '第二条：测试通过'].sort());
});

await ok('发话失败：恰好回滚一次，内容回到盘上', async () => {
	let rollbacks = 0;
	chatModule.setTurnContextProvider(async (id) => {
		const context = await wired.turnContext(id);
		if (!context) return null;
		return {
			text: context.text,
			rollback: async () => {
				rollbacks += 1;
				await context.rollback();
			},
		};
	});
	const chat = await chatModule.Session.create({
		id: 'ctx-fail',
		agentId: 'agent-ctx',
		domain: 'general',
		model: 'faux/faux-1',
	});
	// prompt 失败会 emit('error')：EventEmitter 没有监听者会 throw，生产里 index 有监听。
	chat.on('error', () => undefined);
	await hubInbox.appendInbox(chat.sessionId, entry('要还回去的消息'));
	try {
		let prompted = false;
		// 模拟「排空了但发不出去」：session.prompt 直接抛。
		chat.session.prompt = async () => {
			prompted = true;
			throw new Error('模拟 provider 拒绝');
		};
		await chat.prompt('继续');
		assert.equal(prompted, true, '确实走到发话');
		assert.equal(rollbacks, 1, '只回滚一次');
		const restored = await hubInbox.drainInbox(chat.sessionId);
		assert.deepEqual(restored.map((item) => item.text), ['要还回去的消息']);
	} finally {
		// 换回官方接线，避免影响后面的会话。
		chatModule.setTurnContextProvider(wired.turnContext);
		await chat.dispose('ctx');
	}
});

await ok('成功发话：上下文进了模型，盘上不再留', async () => {
	const chat = await chatModule.Session.create({
		id: 'ctx-ok',
		agentId: 'agent-ctx',
		domain: 'general',
		model: 'faux/faux-1',
	});
	// 收件箱按真正的 sessionId 存：先建会话再写。
	await hubInbox.appendInbox(chat.sessionId, entry('成功路径的消息'));
	try {
		let captured;
		faux.setResponses([
			(context) => {
				captured = context;
				return fauxAssistantMessage('好');
			},
		]);
		await chat.prompt('开始');
		const seen = (captured?.messages ?? []).map((message) => JSON.stringify(message.content)).join('\n');
		assert.match(seen, /成功路径的消息/, '内容要进这一轮的上下文');
		assert.equal((await hubInbox.drainInbox(chat.sessionId)).length, 0, '发出去之后盘上不留');
	} finally {
		await chat.dispose('ctx');
	}
});

await ok('记忆摘要：按 agentId 取；未知岗位返回 undefined', async () => {
	await hubMemory.writeMemoryDoc('agent-ctx-mem', '先跑 check:architecture。');
	assert.match(String(await wired.memoryDigest('agent-ctx-mem')), /check:architecture/);
	assert.equal(await wired.memoryDigest('agent-nobody'), undefined);
});

rmSync(dir, { recursive: true, force: true });
if (failures.length) {
	console.error(`turn-context check: ${failures.length} 项失败`);
}

await reportGate({
	name: 'check-turn-context',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `turn-context check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `turn-context check: ok (${passed}/${passed})` },
});
