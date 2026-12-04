#!/usr/bin/env node
/**
 * 回归检查：列表被截断时不许报成总数（清单 #9）。
 *
 *   node scripts/check-hub-list-totals.mjs
 *
 * 为什么：`/api/hub` 只取最近 50 单 / 20 个计划，响应里没有「一共多少 / 是不是截断了」，
 * 前端就把 `tasks.length` 当总数印出来——部署态 224 单 / 89 个计划，页面写「50 条 / 20 个计划」，
 * 剩下的既看不见也没有「还有更多」。
 *
 * 守住的边界：
 *  ① 计数与分页各算各的：`countTasks` / `countPlans` 是**全体**（带同样的过滤条件），
 *    `listTasks` / `listPlanViews` 仍是最近 N 条（默认 limit 没被顺手改大）；
 *  ② `listPage` 的截断标记：给满 / 超额 / 空集三种情况都要对，且 `truncated` 只在真被截断时为 true；
 *  ③ `/api/hub` 的响应里真的带了 `totals`（源码接线：`countTasks` / `countPlans` / `listPage`）；
 *  ④ 前端不再把 `length` 当总数：`HubView` 消费 `totals`（缺字段时回落到旧写法，不崩）。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-list-totals-'));
const hubDir = join(sandbox, 'hub');
mkdirSync(join(hubDir, 'tasks'), { recursive: true });
mkdirSync(join(hubDir, 'plans'), { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;

const taskStore = await import(join(root, 'server/hub/task-store.ts'));
const planStore = await import(join(root, 'server/hub/plan-store.ts'));
const util = await import(join(root, 'server/hub/util.ts'));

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

/* ------------------------------ 夹具：真的比一页多 ------------------------------ */

const TASKS = 60;
const PLANS = 25;
const parent = { sessionId: 'web-main', taskId: null };
for (let index = 0; index < TASKS; index += 1) {
	await taskStore.createTask({ goal: `分页夹具 ${index}`, agent: 'agent-dev', parent, workspaceId: 'ws' });
}
for (let index = 0; index < PLANS; index += 1) {
	await planStore.createPlan({ parentSessionId: 'web-main', goal: `分页计划 ${index}`, delivery: 'shared' });
}

await ok('① 计数是全体，分页还是最近 N 条（默认 limit 没被改大）', async () => {
	const tasks = await taskStore.listTasks({ limit: 50 });
	const plans = await planStore.listPlanViews({ limit: 20 });
	assert.equal(typeof taskStore.countTasks, 'function', 'task-store 要提供 countTasks（总数唯一入口）');
	assert.equal(typeof planStore.countPlans, 'function', 'plan-store 要提供 countPlans（总数唯一入口）');
	assert.equal(tasks.length, 50, '默认一页仍是 50 单');
	assert.equal(plans.length, 20, '默认一页仍是 20 个计划');
	assert.equal(await taskStore.countTasks(), TASKS, 'countTasks 数的是全体，不是这一页');
	assert.equal(await planStore.countPlans(), PLANS, 'countPlans 数的是全体，不是这一页');
	// 过滤条件要跟 listTasks 同口径：状态过滤后计数跟着变。
	assert.equal(await taskStore.countTasks({ status: 'running' }), 0);
	assert.equal((await taskStore.listTasks({ status: 'running', limit: 50 })).length, 0);
});

await ok('② listPage：截断标记只在真被截断时为 true', async () => {
	assert.equal(typeof util.listPage, 'function', 'hub/util 要提供 listPage（截断读数唯一入口）');
	assert.deepEqual(util.listPage(50, 224), { listed: 50, total: 224, truncated: true });
	assert.deepEqual(util.listPage(20, 20), { listed: 20, total: 20, truncated: false });
	assert.deepEqual(util.listPage(0, 0), { listed: 0, total: 0, truncated: false });
	// 一页装得下的情况：总数小于 limit 时不许写「被截断」。
	assert.deepEqual(util.listPage(3, 3), { listed: 3, total: 3, truncated: false });
	// 口径打起来（total 比 listed 还小）时按已列出的算，不虚报一个更小的总数。
	assert.deepEqual(util.listPage(5, 2), { listed: 5, total: 5, truncated: false });
});

await ok('③ /api/hub 真的把 totals 带出来（源码接线，不是只加了个工具函数）', async () => {
	const index = readFileSync(join(root, 'server/index.ts'), 'utf8');
	const start = index.indexOf("path === '/api/hub'");
	assert.ok(start > 0, '找不到 /api/hub 分支');
	const branch = index.slice(start, start + 2400);
	assert.match(branch, /countTasks\(/, '/api/hub 要算任务总数');
	assert.match(branch, /countPlans\(/, '/api/hub 要算计划总数');
	assert.match(branch, /listPage\(/, '截断标记要走同一套算法');
	assert.match(branch, /\btotals[,:]/, '响应里要有 totals 字段');
	assert.match(branch, /listTasks\(\{ limit: 50 \}\)/, '默认一页仍是 50（别顺手把 224 单一次吐给浏览器）');
	assert.match(branch, /listPlanViews\(\{ limit: 20 \}\)/, '计划默认一页仍是 20');
});

await ok('④ 前端消费 totals（缺字段回落旧写法，不把 length 当总数印死）', async () => {
	const view = readFileSync(join(root, 'web/src/components/HubView.tsx'), 'utf8');
	assert.match(view, /totals\??:/, 'HubSnapshot 要声明 totals');
	assert.match(view, /totals\?\.tasks/, '任务标题要读 totals.tasks');
	assert.match(view, /totals\?\.plans/, '计划标题要读 totals.plans');
	// 截断时要把「一共多少」写出来，而不是只写这一页有几条。
	assert.match(view, /truncated/, '前端的显示要能区分「被截断」');
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-list-totals',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败：${failures.join('；')}` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
