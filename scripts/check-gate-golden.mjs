#!/usr/bin/env node
/**
 * 回归检查：工具闸门（S7-4 的安全网）。
 *
 *   node scripts/check-gate-golden.mjs
 *
 * 为什么需要它：S7-4 要把 prompt 循环、工具闸门、事件、持久化搬进 engine。
 * `chat-golden` 锁住了「注入了什么、事件什么顺序」，但锁不住「该拦的工具有没有拦住」——
 * 而闸门是唯一会**产生副作用**的地方（`bash` 真会执行）。
 *
 * 这里用 faux provider 让模型真的发起一次 `bash` 调用，然后看两件事：
 *
 *   1. `hub_ask` 交棒后（awaitingDecision）工具必须被拦，文件不能出现；
 *   2. 同一份脚本在没交棒时必须能执行——证明第 1 条不是「测试本来就不会动」。
 *
 * 做法：让模型调 `bash` 去创建 /tmp 下的标记文件，然后检查它到底有没有落地。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-gate-'));
process.env.PI_SESSION_DIR = join(dir, 'sessions');
process.env.PI_WORKSPACE = join(dir, 'ws');
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_TOOLS_CACHE_FILE = join(dir, 'tools-cache.json');
process.env.PI_TOOL_AUDIT_FILE = join(dir, 'tool-audit.jsonl');
process.env.PI_MCP = '0';
mkdirSync(process.env.PI_SESSION_DIR, { recursive: true });
mkdirSync(process.env.PI_WORKSPACE, { recursive: true });

const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import('@earendil-works/pi-ai');
const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1', name: 'Faux', contextWindow: 128000, maxTokens: 4096 }] });
const chatModule = await import(join(root, 'server/engine/session.ts'));
const { getRuntime } = await import(join(root, 'server/model-runtime.ts'));
const { listSessions } = await import(join(root, 'server/chat/catalog.ts'));
const { wireSessionContext } = await import(join(root, 'server/engine/wire.ts'));

const runtime = await getRuntime();
runtime.registerNativeProvider(faux.provider);
wireSessionContext();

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

/**
 * 跑一轮：模型先发一个 bash 调用（创建 marker），再给一句总结。
 * `onFirstCall` 在模型第一次回答前执行——hub_ask 就是在这一刻关闸门的。
 */
async function turn({ id, marker, onFirstCall }) {
	const chat = await chatModule.Session.create({
		id,
		agentId: 'agent-gate',
		domain: 'general',
		model: 'faux/faux-1',
		hub: { taskId: `t-${id}`, parentSessionId: 'web-parent', depth: 1 },
	});
	const contexts = [];
	const events = [];
	for (const name of ['turn', 'tool', 'settled', 'error']) chat.on(name, () => events.push(name));
	chat.on('error', () => undefined);
	const call = fauxToolCall('bash', { command: `touch ${marker}` });
	faux.setResponses([
		(context) => {
			contexts.push(context);
			onFirstCall?.(chat);
			return fauxAssistantMessage([call]);
		},
		(context) => {
			contexts.push(context);
			return fauxAssistantMessage('结束');
		},
	]);
	try {
		await chat.prompt('动手吧');
	} finally {
		await chat.dispose('gate');
	}
	return { contexts, events };
}

function textOf(context) {
	return (context?.messages ?? [])
		.map((message) => JSON.stringify(message.content ?? ''))
		.join('\n');
}

const blockedMarker = join(dir, 'blocked.marker');
await ok('交棒后（awaitingDecision）：工具被拦，副作用没有发生', async () => {
	const { contexts, events } = await turn({
		id: 'gate-blocked',
		marker: blockedMarker,
		onFirstCall: (chat) => chat.setAwaitingDecision(true),
	});
	assert.equal(existsSync(blockedMarker), false, '闸门关了还执行了 bash，等于没拦住');
	assert.ok(events.includes('tool'), '工具调用事件本身要发出去（UI 要看得到被拒）');
	const seen = textOf(contexts[1]);
	assert.match(seen, /已经提交决策请求/, '拦截原因要回到模型上下文');
});

const allowedMarker = join(dir, 'allowed.marker');
await ok('没交棒：同一份脚本能执行（对照组）', async () => {
	const { contexts } = await turn({ id: 'gate-allowed', marker: allowedMarker, onFirstCall: (chat) => chat.setAwaitingDecision(false) });
	assert.equal(existsSync(allowedMarker), true, '对照组都没跑起来，说明上面的「没落地」不算证据');
	assert.doesNotMatch(textOf(contexts[1]), /已经提交决策请求/, '不该出现拦截原因');
});

rmSync(dir, { recursive: true, force: true });
if (failures.length) {
	console.error(`gate-golden check: ${failures.length} 项失败`);
}

await reportGate({
	name: 'check-gate-golden',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `gate-golden check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `gate-golden check: ok (${passed}/${passed})` },
});
