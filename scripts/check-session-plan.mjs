#!/usr/bin/env node
/**
 * 回归检查：会话计划（`plan` 工具）。
 *
 *   node --experimental-strip-types --no-warnings scripts/check-session-plan.mjs
 *
 * 为什么要它：这个模块的全部价值在「落盘形状 + 动作语义」——一个会话只允许一个
 * 激活计划、项只能标记不能删、完成后锁死、写坏一行 JSONL 不能让整份计划消失。
 * 这些全靠约定，写错一处就是计划静默丢失或状态漂移。
 * 还钉住两个 review 抓出来的真 bug 的回归：
 *   - `index: null` 曾经被 `Number(null) === 0` 夹到队首（应视为「未传」）；
 *   - 空更新（把项标成它已经是的状态）曾经报 changed 并白 append 一条快照。
 * 全部纯逻辑 + 临时文件，不需要模型或真会话。
 *
 * 退出码：任何断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-session-plan-'));
// 必须在 import 之前定好运行态根：paths.ts 的常量是模块级求值。
process.env.PI_RUNTIME_DIR = sandbox;

const plan = await import(join(root, 'server/session-plan.ts'));
const { PLAN_LIMITS, parsePlan, readSessionPlanFile, runPlanAction, renderPlan } = plan;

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

/** 建一份带两项的激活计划，返回 (plan, 第一项 id)。 */
function seeded() {
	const result = runPlanAction(
		{ action: 'create', title: '重构登录', items: [{ title: '抽离 token 校验', body: 'middleware' }, { title: '补测试' }] },
		null,
	);
	assert.equal(result.changed, true);
	assert.equal(result.plan.items.length, 2);
	return [result.plan, result.plan.items[0].id];
}

// ---------- create ----------

await ok('create：建计划并生成项 id', () => {
	const [built] = seeded();
	assert.equal(built.status, 'active');
	assert.match(built.items[0].id, /^it-[0-9a-f]{4}$/);
	assert.notEqual(built.items[0].id, built.items[1].id);
});

await ok('create：已有激活计划时拒绝，且不改状态', () => {
	const [current] = seeded();
	const result = runPlanAction({ action: 'create', title: '另一个' }, current);
	assert.equal(result.changed, false);
	assert.ok(result.text.includes('已有进行中'));
	assert.equal(result.plan, current);
});

await ok('create：缺 title 抛错', () => {
	assert.throws(() => runPlanAction({ action: 'create' }, null), /title/);
});

await ok('create：完成后可以建新计划（新 id、active）', () => {
	const [done] = seeded();
	const completed = runPlanAction({ action: 'complete' }, done).plan;
	const next = runPlanAction({ action: 'create', title: '下一个' }, completed);
	assert.equal(next.changed, true);
	assert.notEqual(next.plan.id, completed.id);
	assert.equal(next.plan.status, 'active');
});

await ok('create：items 超过单次上限被拒', () => {
	const items = Array.from({ length: PLAN_LIMITS.maxItemsPerCall + 1 }, (_, index) => ({ title: `项${index}` }));
	assert.throws(() => runPlanAction({ action: 'create', title: 't', items }, null), /最多带/);
});

// ---------- read ----------

await ok('read：没有计划返回空态文案，不改状态', () => {
	const result = runPlanAction({ action: 'read' }, null);
	assert.equal(result.changed, false);
	assert.ok(renderPlan(null).includes('还没有计划'));
});

// ---------- insert ----------

await ok('insert：index 插到中间，越界夹到末尾，缺省追加', () => {
	const [current] = seeded();
	const mid = runPlanAction({ action: 'insert', items: [{ title: '灰度开关' }], index: 1 }, current);
	assert.deepEqual(mid.plan.items.map((item) => item.title), ['抽离 token 校验', '灰度开关', '补测试']);
	const over = runPlanAction({ action: 'insert', items: [{ title: '尾部' }], index: 99 }, current);
	assert.equal(over.plan.items.at(-1).title, '尾部');
	const tail = runPlanAction({ action: 'insert', items: [{ title: '追加' }] }, current);
	assert.equal(tail.plan.items.at(-1).title, '追加');
});

await ok('insert：index null 视为未传（回归：曾经 Number(null)=0 插到队首）', () => {
	const [current] = seeded();
	const result = runPlanAction({ action: 'insert', items: [{ title: 'X' }], index: null }, current);
	assert.deepEqual(result.plan.items.map((item) => item.title), ['抽离 token 校验', '补测试', 'X']);
});

await ok('insert：无计划 / 缺 items 抛错', () => {
	assert.throws(() => runPlanAction({ action: 'insert', items: [{ title: 'x' }] }, null), /先 action=create/);
	const [current] = seeded();
	assert.throws(() => runPlanAction({ action: 'insert', items: [] }, current), /非空/);
});

await ok('insert：已完成计划拒绝插入', () => {
	const [done] = seeded();
	const completed = runPlanAction({ action: 'complete' }, done).plan;
	const result = runPlanAction({ action: 'insert', items: [{ title: 'x' }] }, completed);
	assert.equal(result.changed, false);
	assert.ok(result.text.includes('已完成'));
});

// ---------- update ----------

await ok('update：批量改状态；未知 id 逐项报错、其余照改', () => {
	const [current, firstId] = seeded();
	const result = runPlanAction(
		{ action: 'update', updates: [{ id: firstId, status: 'done' }, { id: 'it-nope', status: 'done' }] },
		current,
	);
	assert.equal(result.changed, true);
	assert.equal(result.plan.items[0].status, 'done');
	assert.ok(result.text.includes('找不到'));
});

await ok('update：可以撤销（done → pending）', () => {
	const [current, firstId] = seeded();
	const done = runPlanAction({ action: 'update', updates: [{ id: firstId, status: 'done' }] }, current).plan;
	const back = runPlanAction({ action: 'update', updates: [{ id: firstId, status: 'pending' }] }, done);
	assert.equal(back.plan.items[0].status, 'pending');
});

await ok('update：没有删除动作——项只能变状态', () => {
	const [current] = seeded();
	const result = runPlanAction({ action: 'update', updates: [{ id: current.items[0].id, status: 'cancelled' }] }, current);
	assert.equal(result.plan.items.length, 2);
	assert.equal(result.plan.items[0].status, 'cancelled');
});

await ok('update：空更新不报 changed、不落新快照（回归：曾经 applied 照计）', () => {
	const [current, firstId] = seeded();
	const done = runPlanAction({ action: 'update', updates: [{ id: firstId, status: 'done' }] }, current).plan;
	const again = runPlanAction({ action: 'update', updates: [{ id: firstId, status: 'done' }] }, done);
	assert.equal(again.changed, false);
	assert.equal(again.plan, done);
	assert.ok(again.text.includes('没有改动'));
});

await ok('update：非法状态是参数错误，抛错', () => {
	const [current, firstId] = seeded();
	assert.throws(
		() => runPlanAction({ action: 'update', updates: [{ id: firstId, status: 'weird' }] }, current),
		/没有改动/,
	);
	assert.throws(
		() => runPlanAction({ action: 'update', updates: [{ id: 'it-nope', status: 'weird' }] }, current),
		/没有改动/,
	);
});

await ok('update：无 updates / 无计划抛错', () => {
	assert.throws(() => runPlanAction({ action: 'update' }, null), /先 action=create/);
	const [current] = seeded();
	assert.throws(() => runPlanAction({ action: 'update', updates: [] }, current), /updates/);
});

// ---------- complete ----------

await ok('complete：标记完成并报剩余项数', () => {
	const [current] = seeded();
	const result = runPlanAction({ action: 'complete' }, current);
	assert.equal(result.plan.status, 'completed');
	assert.ok(result.text.includes('2 项待办'));
});

await ok('complete：重复 complete 不改状态', () => {
	const [done] = seeded();
	const completed = runPlanAction({ action: 'complete' }, done).plan;
	const again = runPlanAction({ action: 'complete' }, completed);
	assert.equal(again.changed, false);
});

await ok('complete：完成后 update / insert 都被拒', () => {
	const [done] = seeded();
	const completed = runPlanAction({ action: 'complete' }, done).plan;
	assert.equal(runPlanAction({ action: 'update', updates: [{ id: completed.items[0].id, status: 'done' }] }, completed).changed, false);
	assert.equal(runPlanAction({ action: 'insert', items: [{ title: 'x' }] }, completed).changed, false);
});

// ---------- 未知 action ----------

await ok('未知 action 抛错', () => {
	assert.throws(() => runPlanAction({ action: 'delete' }, null), /create \/ read \/ insert \/ update \/ complete/);
});

// ---------- 落盘与读回 ----------

await ok('落盘读回：session-plan custom entry 最后一条即当前状态；坏行不致命', async () => {
	const file = join(sandbox, 's1.jsonl');
	let seq = 0;
	const append = (data) =>
		appendFileSync(file, JSON.stringify({ type: 'custom', id: `e${++seq}`, customType: 'session-plan', data }) + '\n');
	append(seeded()[0]);
	const stored0 = await readSessionPlanFile(file);
	assert.ok(stored0);
	append(runPlanAction({ action: 'update', updates: [{ id: stored0.items[0].id, status: 'done' }] }, stored0).plan);
	// 中间混一行坏 JSON 和一条别的 custom entry：读回必须跳过。
	appendFileSync(file, '{ 坏行\n');
	appendFileSync(file, JSON.stringify({ type: 'custom', id: 'e99', customType: 'agent-assembly', data: {} }) + '\n');
	const stored = await readSessionPlanFile(file);
	assert.ok(stored);
	assert.equal(stored.items.length, 2);
	assert.equal(stored.items[0].status, 'done');
	assert.equal(await readSessionPlanFile(join(sandbox, 'not-exists.jsonl')), null);
});

await ok('parsePlan：清洗标题/状态，丢弃无名项；v 不匹配返回 null', () => {
	const parsed = parsePlan({ v: 1, title: '  标题  ', items: [{ title: 'a', status: 'weird' }, { nope: 1 }], status: 'active' });
	assert.equal(parsed.items.length, 1);
	assert.equal(parsed.items[0].status, 'pending');
	assert.equal(parsePlan({ v: 2, title: 'x' }), null);
	assert.equal(parsePlan(null), null);
});

// ---------- 工具执行链（stub host）----------

await ok('工具链：create → 落盘 + SSE 事件；appendEntry 失败时不发事件、文案带警告', async () => {
	const { createCustomTools } = await import(join(root, 'server/custom-tools.ts'));
	const { clearPlanCache } = plan;
	const file = join(sandbox, 's2.jsonl');
	const events = [];
	let seq = 0;
	let persistFails = false;
	const makeHost = () => ({
		chatId: 'check',
		sessionId: 'sess-check',
		cwd: sandbox,
		emit: (event, payload) => events.push({ event, payload }),
		turn: () => 1,
		sessionPath: () => file,
		appendEntry: (type, data) => {
			if (persistFails) return false;
			appendFileSync(file, JSON.stringify({ type: 'custom', id: `e${++seq}`, customType: type, data }) + '\n');
			return true;
		},
	});
	const tool = createCustomTools(makeHost()).find((item) => item.name === 'plan');
	assert.ok(tool, 'plan 工具已注册');
	const run = async (params) => (await tool.execute('call', params)).content[0].text;

	const created = await run({ action: 'create', title: '修 bug', items: [{ title: '复现' }] });
	assert.ok(created.includes('已创建计划'));
	assert.ok(events.some((event) => event.event === 'plan' && event.payload.plan?.items.length === 1));

	// 换一个干净文件再验落盘失败路径：无旧计划 → create 会走 appendEntry（此时返回 false）。
	clearPlanCache('sess-check');
	rmSync(file, { force: true });
	persistFails = true;
	const before = events.length;
	const text = await run({ action: 'create', title: '落盘失败测试' });
	assert.ok(text.includes('落盘失败'), '失败要告诉模型');
	assert.equal(events.length, before, '失败不发 SSE 事件');
	persistFails = false;
	clearPlanCache('sess-check');
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-session-plan',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `\n${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});