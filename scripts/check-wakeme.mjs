#!/usr/bin/env node
/**
 * 回归检查：预约唤醒（`wake_me`）。
 *
 *   node scripts/check-wakeme.mjs
 *
 * 为什么要它：这个工具的全部价值在「进程会被重启」——记录必须落盘、开机必须补臂、
 * 到点只能投递一次、失败要有退避和上限。这些全靠约定，写错一处就是便条静默消失
 * （或者更糟：把一个已经结束的会话叫起来重新干活）。全是纯逻辑，不需要模型或真会话。
 *
 * 退出码：任何断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-wakeme-'));
// 必须在 import 之前定好运行态根：paths.ts 的常量是模块级求值。
process.env.PI_RUNTIME_DIR = sandbox;

const store = await import(join(root, 'server/wake-store.ts'));
const wakeme = await import(join(root, 'server/engine/wakeme.ts'));
const tools = await import(join(root, 'server/tools.ts'));

const { WAKE_LIMITS, initWakeStore, scheduleWake, dueWakes, claimWake } = store;
const WAKES_DIR = join(sandbox, 'wakes');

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

const files = () => (existsSync(WAKES_DIR) ? readdirSync(WAKES_DIR).sort() : []);

/** 每个用例都从空目录开始：上一个用例留下的记录会按自己的 dueAt 抢在本次前面投递。 */
async function reset(now) {
	fake.chats.clear();
	for (const name of files()) rmSync(join(WAKES_DIR, name), { force: true });
	await initWakeStore(now);
	assert.deepEqual(files(), []);
}

/** 假会话：`prompt` 只记录，不跑轮次。 */
function makeChat(sessionId, options = {}) {
	const prompts = [];
	const chat = {
		id: `chat-${sessionId}`,
		sessionId,
		busy: Boolean(options.busy),
		get hubLocked() {
			return Boolean(options.hubLocked);
		},
		async prompt(text, mode) {
			prompts.push({ text, mode });
		},
		prompts,
	};
	return chat;
}

const fake = {
	/** ok = open 成功；throw = 会话文件已经没了。 */
	mode: 'ok',
	chats: new Map(),
	opened: [],
	openOptions: [],
	upgrades: [],
};
const registry = {
	find: (key) => fake.chats.get(key),
	open: async (options) => {
		fake.opened.push(options.sessionId);
		fake.openOptions.push(options);
		if (fake.mode === 'throw') throw new Error('session not found');
		const chat = makeChat(options.sessionId);
		fake.chats.set(options.sessionId, chat);
		return chat;
	},
};
const wire = (chat) => fake.upgrades.push(chat.sessionId);

const deps = { registry, wire };
const base = Date.now();
// 开机：从空目录开始，起 1 秒一轮的 sweep（测试里直接调 sweepWakes，不等定时器）。
await wakeme.initWakeme(deps, base);

await ok('sweep 间隔 ≤1s：定时用法要秒级精度', async () => {
	assert.ok(wakeme.WAKE_SWEEP_MS <= 1_000, `WAKE_SWEEP_MS=${wakeme.WAKE_SWEEP_MS}`);
});

await ok('预约落盘：文件名是 sessionId，延迟按秒算', async () => {
	const now = base;
	const { record, replaced } = await scheduleWake(
		{ sessionId: 's-wake-1', agent: 'agent-ci', domain: 'docs', delaySeconds: 90, prompt: '确认服务起来了再继续' },
		now,
	);
	assert.equal(replaced, false);
	assert.equal(record.dueAt, now + 90_000);
	assert.deepEqual(files(), ['s-wake-1.json']);
	assert.equal(dueWakes(now).length, 0, '没到点不该出现在待投递里');
	assert.equal(dueWakes(now + 90_000).length, 1);
	assert.equal(record.agent, 'agent-ci');
	assert.equal(record.domain, 'docs');
});

await ok('再预约覆盖上一条（同会话只有一条）', async () => {
	const now = base + 1_000;
	const { replaced } = await scheduleWake(
		{ sessionId: 's-wake-1', delaySeconds: 60, prompt: '改过的提示词' },
		now,
	);
	assert.equal(replaced, true);
	assert.deepEqual(files(), ['s-wake-1.json']);
	const { getWake } = store;
	assert.equal(getWake('s-wake-1').prompt, '改过的提示词');
});

await ok('延迟夹到 [10s, 3600s]', async () => {
	const now = base + 2_000;
	const fast = await scheduleWake({ sessionId: 's-clamp-1', delaySeconds: 1, prompt: 'x' }, now);
	assert.equal(fast.record.dueAt - now, WAKE_LIMITS.minDelayMs);
	const slow = await scheduleWake({ sessionId: 's-clamp-2', delaySeconds: 99_999, prompt: 'x' }, now);
	assert.equal(slow.record.dueAt - now, WAKE_LIMITS.maxDelayMs);
});

await ok('非法输入被拒：空 prompt / 密钥 / 非数字延迟 / 坏 sessionId', async () => {
	await assert.rejects(
		() => scheduleWake({ sessionId: 's-bad-1', delaySeconds: 30, prompt: '   ' }, base),
		/E_PROMPT|prompt 不能为空/,
	);
	await assert.rejects(
		() => scheduleWake({ sessionId: 's-bad-2', delaySeconds: 30, prompt: 'token: ghp_abcdefghijklmnopqrstuvwx' }, base),
		(error) => error?.code === 'E_SECRET',
	);
	await assert.rejects(
		() => scheduleWake({ sessionId: 's-bad-3', delaySeconds: Number.NaN, prompt: 'x' }, base),
		(error) => error?.code === 'E_DELAY',
	);
	await assert.rejects(
		() => scheduleWake({ sessionId: '../escape', delaySeconds: 30, prompt: 'x' }, base),
		(error) => error?.code === 'E_SESSION',
	);
	assert.deepEqual(files().filter((name) => name.startsWith('s-bad')), []);
});

await ok('开机补臂：重启前写的记录还在，坏文件和过期的清掉', async () => {
	const now = base + 10_000;
	await reset(now);
	// 上一条进程留下的记录（不是本进程的 bootId）。
	writeFileSync(
		join(WAKES_DIR, 's-boot-1.json'),
		JSON.stringify({
			v: 1,
			id: 'wake-old',
			sessionId: 's-boot-1',
			prompt: '重启后继续合并',
			createdAt: now - 60_000,
			dueAt: now + 5_000,
			bootId: 'b-old-process',
			attempts: 0,
		}),
	);
	writeFileSync(join(WAKES_DIR, 's-boot-broken.json'), '{ 不是 JSON');
	// 认领后进程退出 / 写了一半：开机时当残骸清掉，不再投递（at-most-once）。
	writeFileSync(join(WAKES_DIR, 's-boot-claimed.firing'), JSON.stringify({ sessionId: 's-boot-claimed' }));
	writeFileSync(join(WAKES_DIR, 's-boot-tmp.json.1234.tmp'), '{}');
	writeFileSync(
		join(WAKES_DIR, 's-boot-stale.json'),
		JSON.stringify({
			v: 1,
			id: 'wake-stale',
			sessionId: 's-boot-stale',
			prompt: '过期一天的便条',
			createdAt: now - WAKE_LIMITS.staleMs - 90_000,
			dueAt: now - WAKE_LIMITS.staleMs - 60_000,
			bootId: 'b-old-process',
			attempts: 0,
		}),
	);
	const restored = await initWakeStore(now);
	assert.equal(restored, 1, `只有一条是有效的，实际恢复 ${restored}`);
	assert.equal(store.getWake('s-boot-1')?.bootId, 'b-old-process');
	assert.equal(store.getWake('s-boot-broken'), undefined);
	assert.equal(store.getWake('s-boot-stale'), undefined, '过期超 24h 的直接丢');
	assert.ok(!files().includes('s-boot-broken.json'), '坏文件要清掉，否则每 5 秒重试一次');
	assert.ok(!files().includes('s-boot-stale.json'));
	assert.ok(!files().includes('s-boot-claimed.firing'), '认领后进程退出的残骸要清掉');
	assert.ok(!files().includes('s-boot-tmp.json.1234.tmp'), '写了一半的临时文件要清掉');
	await wakeme.initWakeme(deps, now);
});

await ok('到点投递：跨过重启的便条带 boot 对比，投完删文件', async () => {
	const now = base + 20_000;
	await reset(now);
	// 重启前那条（bootId 属于上一个进程）重新写一遍：reset 清过目录。
	writeFileSync(
		join(WAKES_DIR, 's-boot-1.json'),
		JSON.stringify({
			v: 1,
			id: 'wake-old',
			sessionId: 's-boot-1',
			prompt: '重启后继续合并',
			createdAt: now - 5_000,
			dueAt: now + 5_000,
			bootId: 'b-old-process',
			attempts: 0,
		}),
	);
	await initWakeStore(now);
	const chat = makeChat('s-boot-1');
	fake.chats.set('s-boot-1', chat);
	assert.deepEqual(await wakeme.sweepWakes(now), [], '没到点不投');
	const sent = await wakeme.sweepWakes(now + 5_000);
	assert.deepEqual(sent, ['s-boot-1']);
	assert.equal(chat.prompts.length, 1);
	const text = chat.prompts[0].text;
	assert.ok(text.startsWith('[预约唤醒 ·'), text);
	assert.ok(text.includes('服务在约'), '跨重启要说明服务重启过');
	assert.ok(text.includes('重启后继续合并'), '原提示词要原样带回');
	assert.ok(text.includes('不是用户新发的消息'), '要标明这条不是用户说的');
	assert.equal(chat.prompts[0].mode, 'prompt');
	assert.ok(!files().includes('s-boot-1.json'), '投完要删记录');
	assert.ok(!files().includes('s-boot-1.firing'));
	assert.ok(fake.upgrades.includes('s-boot-1'), '新开的会话要接上事件出口');
});

await ok('没重启也投递，但文案要说清楚（不静默丢）', async () => {
	const now = base + 30_000;
	await reset(now);
	await scheduleWake({ sessionId: 's-same-boot', delaySeconds: 10, prompt: '接着改' }, now);
	const chat = makeChat('s-same-boot');
	fake.chats.set('s-same-boot', chat);
	assert.deepEqual(await wakeme.sweepWakes(now + 10_000), ['s-same-boot']);
	assert.ok(chat.prompts[0].text.includes('没有观察到进程重启'), chat.prompts[0].text);
	assert.ok(!chat.prompts[0].text.includes('改动可能没触发'), '定时唤醒不能被说成「改动没生效」');
});

await ok('活着的会话直接用 find，不去重开会话', async () => {
	const now = base + 40_000;
	await reset(now);
	await scheduleWake({ sessionId: 's-live', delaySeconds: 10, prompt: '继续' }, now);
	const chat = makeChat('s-live');
	fake.chats.set('s-live', chat);
	const before = fake.opened.length;
	await wakeme.sweepWakes(now + 10_000);
	assert.equal(fake.opened.length, before, '内存里有会话就不该 open');
});

await ok('会话忙就用 followUp 排队，不打断当前轮', async () => {
	const now = base + 50_000;
	await reset(now);
	await scheduleWake({ sessionId: 's-busy', delaySeconds: 10, prompt: '做完这个再看' }, now);
	const chat = makeChat('s-busy', { busy: true });
	fake.chats.set('s-busy', chat);
	await wakeme.sweepWakes(now + 10_000);
	assert.equal(chat.prompts[0].mode, 'followUp');
});

await ok('认领是原子的：并发 sweep 只投一次', async () => {
	const now = base + 60_000;
	await reset(now);
	const { record } = await scheduleWake({ sessionId: 's-once', delaySeconds: 10, prompt: '只醒一次' }, now);
	const chat = makeChat('s-once');
	fake.chats.set('s-once', chat);
	assert.equal(await claimWake({ ...record, sessionId: 's-nowhere' }), false, '没有文件认领不到');
	const [, second] = await Promise.all([
		wakeme.sweepWakes(now + 10_000),
		wakeme.sweepWakes(now + 10_000),
	]);
	assert.equal(chat.prompts.length, 1, `只该投一次，实际 ${chat.prompts.length}`);
	assert.deepEqual(second, [], '并发的那一轮要直接返回');
	assert.equal(await claimWake(record), false, '投过的记录不能再被认领');
});

await ok('打不开会话：退避重试，次数用完就丢', async () => {
	const now = base + 70_000;
	await reset(now);
	await scheduleWake({ sessionId: 's-gone', delaySeconds: 10, prompt: '会话已经没了' }, now);
	fake.mode = 'throw';
	await wakeme.sweepWakes(now + 10_000);
	const retried = store.getWake('s-gone');
	assert.equal(retried.attempts, 1);
	assert.equal(retried.dueAt, now + 10_000 + WAKE_LIMITS.retryDelayMs);
	assert.ok(retried.lastError.includes('session not found'));
	for (let i = 1; i < WAKE_LIMITS.maxAttempts; i += 1) {
		await wakeme.sweepWakes(now + 10_000 + i * (WAKE_LIMITS.retryDelayMs + 1_000));
	}
	fake.mode = 'ok';
	assert.equal(store.getWake('s-gone'), undefined, '用完次数要从索引里消失');
	assert.ok(!files().includes('s-gone.json'), '用完次数要把文件删掉');
	assert.ok(!files().includes('s-gone.firing'));
});

await ok('班次会话（hubLocked）直接丢弃，不叫醒', async () => {
	const now = base + 80_000;
	await reset(now);
	await scheduleWake({ sessionId: 's-locked', delaySeconds: 10, prompt: '不该发生' }, now);
	const chat = makeChat('s-locked', { hubLocked: true });
	fake.chats.set('s-locked', chat);
	const sent = await wakeme.sweepWakes(now + 10_000);
	assert.deepEqual(sent, []);
	assert.equal(chat.prompts.length, 0, 'hubLocked 会话不能靠便条续跑');
	assert.equal(store.getWake('s-locked'), undefined);
});

await ok('班次会话装配时拿不到 wake_me（notForTask）', async () => {
	const specs = tools.staticToolSpecs();
	const selection = tools.resolveToolSelection({ tools: ['read', 'wake_me'], registry: specs }, specs);
	const asTask = tools.applyToolFacts(selection, { codemode: 'auto', taskId: 't-abc' }, specs);
	assert.ok(!asTask.tools.includes('wake_me'), asTask.tools.join(','));
	assert.ok(
		asTask.omitted.some((item) => item.name === 'wake_me' && item.reason === 'task-session'),
		JSON.stringify(asTask.omitted),
	);
	const plain = tools.applyToolFacts(selection, { codemode: 'auto' }, specs);
	assert.ok(plain.tools.includes('wake_me'), plain.tools.join(','));
});

await ok('唤醒文案：首行是标记，末行声明来源', async () => {
	const text = wakeme.renderWakePrompt(
		{
			v: 1,
			id: 'wake-x',
			sessionId: 's-render',
			prompt: '第一件事\n第二件事',
			createdAt: 0,
			dueAt: 1_763_000_000_000,
			bootId: 'b-old',
			attempts: 0,
		},
		{ bootId: 'b-new', restarted: true, uptimeMs: 72_000 },
	);
	const lines = text.split('\n');
	assert.ok(lines[0].startsWith('[预约唤醒 · '), lines[0]);
	assert.ok(lines[1].includes('72 秒前重启过'), lines[1]);
	assert.ok(text.includes('第一件事\n第二件事'), '原提示词要整段保留');
	assert.ok(text.trimEnd().endsWith('（这条是定时器送达的提醒，不是用户新发的消息。）'), text);
});

wakeme.stopWakeme();
rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-wakeme',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `\n${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
