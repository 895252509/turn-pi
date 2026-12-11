#!/usr/bin/env node
/**
 * 回归检查：会话待办（`todo` 工具；旧名 `plan`，2026-12 全量改名，持久化键也一起改成
 * `session-todo`——改之前核对过现有会话 JSONL：旧键 `session-plan` 真条目 0 条）。
 *
 *   node --experimental-strip-types --no-warnings scripts/check-session-todo.mjs
 *
 * 为什么要它：这个模块的全部价值在「落盘形状 + 动作语义」——一个会话只允许一个
 * 激活待办、项只能标记不能删、完成后锁死、写坏一行 JSONL 不能让整份待办消失。
 * 这些全靠约定，写错一处就是待办静默丢失或状态漂移。
 * 还钉住四个 review 抓出来的真 bug 的回归：
 *   - `index: null` 曾经被 `Number(null) === 0` 夹到队首（应视为「未传」）；
 *   - 空更新（把项标成它已经是的状态）曾经报 changed 并白 append 一条快照；
 *   - `insert` 夹位置曾经一声不吞（传 index: 99 静默落到末尾，调用方以为插到了中间）；
 *   - 已关闭的清单被 `read` 原样吐回，上下文压缩后看着像「活还没干完」。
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
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-session-todo-'));
// 必须在 import 之前定好运行态根：paths.ts 的常量是模块级求值。
process.env.PI_RUNTIME_DIR = sandbox;

const todo = await import(join(root, 'server/session-todo.ts'));
const { TODO_LIMITS, parseTodo, readSessionTodoFile, runTodoAction, renderTodo } = todo;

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

/** 建一份带两项的激活待办，返回 (todo, 第一项 id)。 */
function seeded() {
	const result = runTodoAction(
		{ action: 'create', title: '重构登录', items: [{ title: '抽离 token 校验', body: 'middleware' }, { title: '补测试' }] },
		null,
	);
	assert.equal(result.changed, true);
	assert.equal(result.todo.items.length, 2);
	return [result.todo, result.todo.items[0].id];
}

// ---------- create ----------

await ok('create：建待办并生成项 id', () => {
	const [built] = seeded();
	assert.equal(built.status, 'active');
	assert.match(built.items[0].id, /^it-[0-9a-f]{4}$/);
	assert.notEqual(built.items[0].id, built.items[1].id);
});

await ok('create：已有激活待办时拒绝，且不改状态', () => {
	const [current] = seeded();
	const result = runTodoAction({ action: 'create', title: '另一个' }, current);
	assert.equal(result.changed, false);
	assert.ok(result.text.includes('已有进行中'));
	assert.equal(result.todo, current);
});

await ok('create：缺 title 抛错', () => {
	assert.throws(() => runTodoAction({ action: 'create' }, null), /title/);
});

await ok('create：完成后可以建新待办（新 id、active）', () => {
	const [done] = seeded();
	const completed = runTodoAction({ action: 'complete' }, done).todo;
	const next = runTodoAction({ action: 'create', title: '下一个' }, completed);
	assert.equal(next.changed, true);
	assert.notEqual(next.todo.id, completed.id);
	assert.equal(next.todo.status, 'active');
});

await ok('create：items 超过单次上限被拒', () => {
	const items = Array.from({ length: TODO_LIMITS.maxItemsPerCall + 1 }, (_, index) => ({ title: `项${index}` }));
	assert.throws(() => runTodoAction({ action: 'create', title: 't', items }, null), /最多带/);
});

// ---------- read ----------

await ok('read：没有待办返回空态文案，不改状态', () => {
	const result = runTodoAction({ action: 'read' }, null);
	assert.equal(result.changed, false);
	assert.ok(renderTodo(null).includes('还没有待办'));
});

await ok('read：已关闭的清单要明说「不是进行中的待办」（回归：曾经原样吐回）', () => {
	const [current] = seeded();
	const completed = runTodoAction({ action: 'complete' }, current).todo;
	const closed = runTodoAction({ action: 'read' }, completed);
	assert.equal(closed.changed, false);
	assert.ok(closed.text.includes('没有进行中的待办'), closed.text);
	// 历史清单的内容不能因此消失：还是要能回看。
	assert.ok(closed.text.includes('抽离 token 校验'), closed.text);
	// 进行中的清单不能出现这句：否则模型会以为自己手上没活。
	const active = runTodoAction({ action: 'read' }, current);
	assert.ok(!active.text.includes('没有进行中的待办'), active.text);
});

// ---------- insert ----------

await ok('insert：index 插到中间，越界夹到末尾，缺省追加', () => {
	const [current] = seeded();
	const mid = runTodoAction({ action: 'insert', items: [{ title: '灰度开关' }], index: 1 }, current);
	assert.deepEqual(mid.todo.items.map((item) => item.title), ['抽离 token 校验', '灰度开关', '补测试']);
	const over = runTodoAction({ action: 'insert', items: [{ title: '尾部' }], index: 99 }, current);
	assert.equal(over.todo.items.at(-1).title, '尾部');
	const tail = runTodoAction({ action: 'insert', items: [{ title: '追加' }] }, current);
	assert.equal(tail.todo.items.at(-1).title, '追加');
});

await ok('insert：index null 视为未传（回归：曾经 Number(null)=0 插到队首）', () => {
	const [current] = seeded();
	const result = runTodoAction({ action: 'insert', items: [{ title: 'X' }], index: null }, current);
	assert.deepEqual(result.todo.items.map((item) => item.title), ['抽离 token 校验', '补测试', 'X']);
});

await ok('insert：夹过位置要写进文案（回归：曾经静默 clamp）', () => {
	const [current] = seeded(); // 2 项
	const over = runTodoAction({ action: 'insert', items: [{ title: '尾' }], index: 99 }, current);
	assert.ok(over.text.includes('index 99 超出 0\u20132 的范围'), over.text);
	assert.ok(over.text.includes('已追加到末尾'), over.text);
	const under = runTodoAction({ action: 'insert', items: [{ title: '头' }], index: -3 }, current);
	assert.ok(under.text.includes('已插到最前'), under.text);
	assert.equal(under.todo.items[0].title, '头');
	// 合法位置 / 没传位置一律不许提示，否则每次插入都多一句废话。
	for (const params of [{ index: 1 }, { index: 2 }, {}, { index: null }]) {
		const result = runTodoAction({ action: 'insert', items: [{ title: 'n' }], ...params }, current);
		assert.ok(!result.text.includes('超出'), `不该提示：${JSON.stringify(params)} → ${result.text.split('\n')[0]}`);
	}
});

await ok('insert：无待办 / 缺 items 抛错', () => {
	assert.throws(() => runTodoAction({ action: 'insert', items: [{ title: 'x' }] }, null), /先 action=create/);
	const [current] = seeded();
	assert.throws(() => runTodoAction({ action: 'insert', items: [] }, current), /非空/);
});

await ok('insert：已完成待办拒绝插入', () => {
	const [done] = seeded();
	const completed = runTodoAction({ action: 'complete' }, done).todo;
	const result = runTodoAction({ action: 'insert', items: [{ title: 'x' }] }, completed);
	assert.equal(result.changed, false);
	assert.ok(result.text.includes('已完成'));
});

// ---------- update ----------

await ok('update：批量改状态；未知 id 逐项报错、其余照改', () => {
	const [current, firstId] = seeded();
	const result = runTodoAction(
		{ action: 'update', updates: [{ id: firstId, status: 'done' }, { id: 'it-nope', status: 'done' }] },
		current,
	);
	assert.equal(result.changed, true);
	assert.equal(result.todo.items[0].status, 'done');
	assert.ok(result.text.includes('找不到'));
});

await ok('update：可以撤销（done → pending）', () => {
	const [current, firstId] = seeded();
	const done = runTodoAction({ action: 'update', updates: [{ id: firstId, status: 'done' }] }, current).todo;
	const back = runTodoAction({ action: 'update', updates: [{ id: firstId, status: 'pending' }] }, done);
	assert.equal(back.todo.items[0].status, 'pending');
});

await ok('update：没有删除动作——项只能变状态', () => {
	const [current] = seeded();
	const result = runTodoAction({ action: 'update', updates: [{ id: current.items[0].id, status: 'cancelled' }] }, current);
	assert.equal(result.todo.items.length, 2);
	assert.equal(result.todo.items[0].status, 'cancelled');
});

await ok('update：空更新不报 changed、不落新快照（回归：曾经 applied 照计）', () => {
	const [current, firstId] = seeded();
	const done = runTodoAction({ action: 'update', updates: [{ id: firstId, status: 'done' }] }, current).todo;
	const again = runTodoAction({ action: 'update', updates: [{ id: firstId, status: 'done' }] }, done);
	assert.equal(again.changed, false);
	assert.equal(again.todo, done);
	assert.ok(again.text.includes('没有改动'));
});

await ok('update：非法状态是参数错误，抛错', () => {
	const [current, firstId] = seeded();
	assert.throws(
		() => runTodoAction({ action: 'update', updates: [{ id: firstId, status: 'weird' }] }, current),
		/没有改动/,
	);
	assert.throws(
		() => runTodoAction({ action: 'update', updates: [{ id: 'it-nope', status: 'weird' }] }, current),
		/没有改动/,
	);
});

await ok('update：无 updates / 无待办抛错', () => {
	assert.throws(() => runTodoAction({ action: 'update' }, null), /先 action=create/);
	const [current] = seeded();
	assert.throws(() => runTodoAction({ action: 'update', updates: [] }, current), /updates/);
});

// ---------- complete ----------

await ok('complete：标记完成并报剩余项数', () => {
	const [current] = seeded();
	const result = runTodoAction({ action: 'complete' }, current);
	assert.equal(result.todo.status, 'completed');
	assert.ok(result.text.includes('2 项待办'));
});

await ok('complete：重复 complete 不改状态', () => {
	const [done] = seeded();
	const completed = runTodoAction({ action: 'complete' }, done).todo;
	const again = runTodoAction({ action: 'complete' }, completed);
	assert.equal(again.changed, false);
});

await ok('complete：完成后 update / insert 都被拒', () => {
	const [done] = seeded();
	const completed = runTodoAction({ action: 'complete' }, done).todo;
	assert.equal(runTodoAction({ action: 'update', updates: [{ id: completed.items[0].id, status: 'done' }] }, completed).changed, false);
	assert.equal(runTodoAction({ action: 'insert', items: [{ title: 'x' }] }, completed).changed, false);
});

// ---------- 未知 action ----------

await ok('未知 action 抛错', () => {
	assert.throws(() => runTodoAction({ action: 'delete' }, null), /create \/ read \/ insert \/ update \/ complete/);
});

// ---------- 落盘与读回 ----------

await ok('落盘读回：session-todo custom entry 最后一条即当前状态；坏行不致命', async () => {
	const file = join(sandbox, 's1.jsonl');
	let seq = 0;
	const append = (data) =>
		appendFileSync(file, JSON.stringify({ type: 'custom', id: `e${++seq}`, customType: 'session-todo', data }) + '\n');
	append(seeded()[0]);
	const stored0 = await readSessionTodoFile(file);
	assert.ok(stored0);
	append(runTodoAction({ action: 'update', updates: [{ id: stored0.items[0].id, status: 'done' }] }, stored0).todo);
	// 中间混一行坏 JSON 和一条别的 custom entry：读回必须跳过。
	appendFileSync(file, '{ 坏行\n');
	appendFileSync(file, JSON.stringify({ type: 'custom', id: 'e99', customType: 'agent-assembly', data: {} }) + '\n');
	const stored = await readSessionTodoFile(file);
	assert.ok(stored);
	assert.equal(stored.items.length, 2);
	assert.equal(stored.items[0].status, 'done');
	assert.equal(await readSessionTodoFile(join(sandbox, 'not-exists.jsonl')), null);
});

await ok('parseTodo：清洗标题/状态，丢弃无名项；v 不匹配返回 null', () => {
	const parsed = parseTodo({ v: 1, title: '  标题  ', items: [{ title: 'a', status: 'weird' }, { nope: 1 }], status: 'active' });
	assert.equal(parsed.items.length, 1);
	assert.equal(parsed.items[0].status, 'pending');
	assert.equal(parseTodo({ v: 2, title: 'x' }), null);
	assert.equal(parseTodo(null), null);
});

// ---------- 改名收口（plan → todo）----------

// 旧工具名与旧持久化键单独放在一处：断言要钉住它们「不再存在」，又不能让这份回归自己
// 变成「全仓已经搜不到旧名」的反例。
const LEGACY_TOOL_NAME = 'plan';
const LEGACY_ENTRY_TYPE = 'session-plan';

await ok('工具名只有 todo：旧名 plan 已不存在，不许两个名字并存', async () => {
	const { createCustomTools } = await import(join(root, 'server/custom-tools.ts'));
	const names = createCustomTools({
		chatId: 'check',
		sessionId: 'sess-check',
		cwd: sandbox,
		emit() {},
		turn: () => 1,
	}).map((item) => item.name);
	assert.ok(names.includes('todo'), `todo 应已注册：${names.join(',')}`);
	assert.equal(names.filter((name) => name === LEGACY_TOOL_NAME).length, 0, `${LEGACY_TOOL_NAME} 不该再注册：${names.join(',')}`);
});

await ok('持久化键已改成 session-todo：旧键不再被读回（改前核对过历史条目 0 条）', async () => {
	const { SESSION_TODO_ENTRY_TYPE } = await import(join(root, 'server/chat/session-meta.ts'));
	assert.equal(SESSION_TODO_ENTRY_TYPE, 'session-todo');
	const data = seeded()[0];
	const file = join(sandbox, 'legacy-key.jsonl');
	// 旧键的一条合法快照：新代码不认它（历史数据为 0，不做兼容分支）。
	appendFileSync(file, JSON.stringify({ type: 'custom', id: 'e1', customType: LEGACY_ENTRY_TYPE, data }) + '\n');
	assert.equal(await readSessionTodoFile(file), null, '旧键不该被读回来');
	// 新键：同一条数据读得回来。
	appendFileSync(file, JSON.stringify({ type: 'custom', id: 'e2', customType: SESSION_TODO_ENTRY_TYPE, data }) + '\n');
	const read = await readSessionTodoFile(file);
	assert.ok(read && read.items.length === 2, '新键应读回');
});

// ---------- 工具执行链（stub host）----------

await ok('工具链：create → 落盘 + SSE 事件；appendEntry 失败时不发事件、文案带警告', async () => {
	const { createCustomTools } = await import(join(root, 'server/custom-tools.ts'));
	const { clearTodoCache } = todo;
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
	const tool = createCustomTools(makeHost()).find((item) => item.name === 'todo');
	assert.ok(tool, 'todo 工具已注册');
	const run = async (params) => (await tool.execute('call', params)).content[0].text;

	const created = await run({ action: 'create', title: '修 bug', items: [{ title: '复现' }] });
	assert.ok(created.includes('已创建待办'));
	assert.ok(events.some((event) => event.event === 'todo' && event.payload.todo?.items.length === 1));

	// 换一个干净文件再验落盘失败路径：无旧待办 → create 会走 appendEntry（此时返回 false）。
	clearTodoCache('sess-check');
	rmSync(file, { force: true });
	persistFails = true;
	const before = events.length;
	const text = await run({ action: 'create', title: '落盘失败测试' });
	assert.ok(text.includes('落盘失败'), '失败要告诉模型');
	assert.equal(events.length, before, '失败不发 SSE 事件');
	persistFails = false;
	clearTodoCache('sess-check');
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-session-todo',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `\n${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});