#!/usr/bin/env node
/**
 * 回归检查：列表被截断时不许报成总数（清单 #9），以及翻页能翻到全部（#9 后半）。
 *
 *   node scripts/check-hub-list-totals.mjs
 *
 * 为什么：`/api/hub` 默认只取最近 50 单 / 20 个计划，响应里没有「一共多少 / 是不是截断了」时，
 * 前端就把 `tasks.length` 当总数印出来——部署态 224 单 / 89 个计划，页面写「50 条 / 20 个计划」，
 * 剩下的既看不见也没有「还有更多」。补了 `totals` 之后还要能**翻页翻到底**：`taskLimit/Offset`。
 *
 * 守住的边界：
 *  ① 计数与分页各算各的：`countTasks` / `countPlans` 是**全体**（带同样的过滤条件），
 *    `listTasks` / `listPlanViews` 默认仍是最近 N 条（默认 limit 没被顺手改大）；
 *  ② `listPage` 的读数：`truncated` 按 `offset + listed < total` 算，且 `total` **不是** `listed`；
 *  ③ HTTP 分页参数收敛：缺省 / 空串 / 非数字 / 负值 / 超大 都不许抛，`0` 合法；
 *  ④ 存储层的 limit / offset 兜底：负值 / 非数字按默认 / 0 读，不抛；
 *  ⑤ 真翻页：`offset` 切出来的页**不重不漏**，`offset >= total` 给空页，`limit=0` 给空页；
 *  ⑥ `/api/hub` 的接线：四个参数、默认值、硬上限、`listPage(..., offset)`；
 *  ⑦ 前端纯逻辑：`mergeById` 去重（两次相同请求不出重影）、页窗切分、读数写「已加载 X / 共 N」、
 *    总数拿不到写「—」；
 *  ⑧ 组件真的消费它们，且刷新不把「已加载多少」降回第一页（`loadedRef` + 请求序号）。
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
// 前端纯逻辑（零依赖模块，node 22 剥类型后直接跑）。缺文件时给断言红，不给 ERR_MODULE_NOT_FOUND。
const paging = await import(join(root, 'web/src/lib/hub-paging.ts')).catch(() => null);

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

const taskIds = async (options) => (await taskStore.listTasks(options)).map((task) => task.id);
const planIds = async (options) => (await planStore.listPlanViews(options)).map((plan) => plan.id);

await ok('① 计数是全体，分页还是最近 N 条（默认 limit 没被改大）', async () => {
	const tasks = await taskStore.listTasks({ limit: 50 });
	const plans = await planStore.listPlanViews({ limit: 20 });
	assert.equal(typeof taskStore.countTasks, 'function', 'task-store 要提供 countTasks（总数唯一入口）');
	assert.equal(typeof planStore.countPlans, 'function', 'plan-store 要提供 countPlans（总数唯一入口）');
	assert.equal(tasks.length, 50, '默认一页仍是 50 单');
	assert.equal(plans.length, 20, '默认一页仍是 20 个计划');
	assert.equal(await taskStore.countTasks(), TASKS, 'countTasks 数的是全体，不是这一页');
	assert.equal(await planStore.countPlans(), PLANS, 'countPlans 数的是全体，不是这一页');
	// 不带 offset 等价于 offset=0：老调用点的行为不许变。
	assert.deepEqual(await taskIds({ limit: 50 }), await taskIds({ limit: 50, offset: 0 }), 'offset 缺省 = 0');
	assert.deepEqual(await planIds({ limit: 20 }), await planIds({ limit: 20, offset: 0 }), '计划 offset 缺省 = 0');
	// 过滤条件要跟 listTasks 同口径：状态过滤后计数跟着变。
	assert.equal(await taskStore.countTasks({ status: 'running' }), 0);
	assert.equal((await taskStore.listTasks({ status: 'running', limit: 50 })).length, 0);
});

await ok('② listPage：截断标记只在真被截断时为 true，且带上 offset', async () => {
	assert.equal(typeof util.listPage, 'function', 'hub/util 要提供 listPage（截断读数唯一入口）');
	assert.deepEqual(util.listPage(50, 224), { listed: 50, total: 224, truncated: true, offset: 0 });
	assert.deepEqual(util.listPage(20, 20), { listed: 20, total: 20, truncated: false, offset: 0 });
	assert.deepEqual(util.listPage(0, 0), { listed: 0, total: 0, truncated: false, offset: 0 });
	// 一页装得下的情况：总数小于 limit 时不许写「被截断」。
	assert.deepEqual(util.listPage(3, 3), { listed: 3, total: 3, truncated: false, offset: 0 });
	// 口径打起来（total 比 listed 还小）时按已列出的算，不虚报一个更小的总数。
	assert.deepEqual(util.listPage(5, 2), { listed: 5, total: 5, truncated: false, offset: 0 });
	// 翻页：截断按 offset + listed < total 算，不是只看 listed < total。
	assert.deepEqual(util.listPage(50, 224, 50), { listed: 50, total: 224, truncated: true, offset: 50 });
	assert.deepEqual(util.listPage(24, 224, 200), { listed: 24, total: 224, truncated: false, offset: 200 });
	assert.deepEqual(util.listPage(50, 60, 20), { listed: 50, total: 60, truncated: false, offset: 20 });
	// offset 越过总数：一看就没下一页，不报「还有更多」，也不把 total 写成 0。
	assert.deepEqual(util.listPage(0, 224, 300), { listed: 0, total: 224, truncated: false, offset: 300 });
	assert.deepEqual(util.listPage(0, 224, 224), { listed: 0, total: 224, truncated: false, offset: 224 });
});

await ok('③ pageParam：非法值收敛到默认，超上限夹到上限，0 合法（不许 500）', async () => {
	assert.equal(typeof util.pageParam, 'function', 'hub/util 要提供 pageParam（HTTP 分页参数的唯一入口）');
	assert.equal(typeof util.HUB_PAGE_DEFAULT, 'object', '默认页大小要有唯一真相（HUB_PAGE_DEFAULT）');
	assert.equal(typeof util.HUB_PAGE_MAX, 'object', '单页硬上限要有唯一真相（HUB_PAGE_MAX）');
	assert.equal(util.HUB_PAGE_DEFAULT.tasks, 50, '任务默认页大小仍是 50');
	assert.equal(util.HUB_PAGE_DEFAULT.plans, 20, '计划默认页大小仍是 20');
	assert.ok(util.HUB_PAGE_MAX.tasks > 50 && util.HUB_PAGE_MAX.tasks <= 200, '任务单页上限要 > 默认且 ≤ 200');
	assert.ok(util.HUB_PAGE_MAX.plans > 20 && util.HUB_PAGE_MAX.plans <= 200, '计划单页上限要 > 默认且 ≤ 200');
	// 缺省 / 空串 / 非数字 / 负值 / Infinity → 默认值（不是 0，也不是 500）。
	for (const raw of [null, undefined, '', '   ', 'abc', '1.5.2', '-5', '-0.5', 'NaN', 'Infinity', '-Infinity']) {
		assert.equal(util.pageParam(raw, 50, 200), 50, `pageParam(${JSON.stringify(raw)}) 要收敛到默认 50`);
	}
	// 超上限：夹到上限（要 500 就给 200，别悄悄退成 50）。
	assert.equal(util.pageParam('500', 50, 200), 200);
	assert.equal(util.pageParam('1e9', 20, 100), 100);
	// 0 是合法的「只要计数、不要行」。
	assert.equal(util.pageParam('0', 50, 200), 0);
	// 正常值 / 小数向下取整。
	assert.equal(util.pageParam('50', 20, 200), 50);
	assert.equal(util.pageParam('7.9', 20, 200), 7);
});

await ok('④ pageLimit / pageOffset：存储层自己也兜底，脏值不抛', async () => {
	assert.equal(typeof util.pageLimit, 'function', 'hub/util 要提供 pageLimit');
	assert.equal(typeof util.pageOffset, 'function', 'hub/util 要提供 pageOffset');
	assert.equal(util.pageLimit(undefined, 50), 50);
	assert.equal(util.pageLimit(0, 50), 0, 'limit=0 是合法的空页');
	assert.equal(util.pageLimit(-3, 50), 50, '负 limit 回默认');
	assert.equal(util.pageLimit(Number.NaN, 50), 50, 'NaN limit 回默认');
	assert.equal(util.pageLimit(10.7, 50), 10, '小数向下取整');
	assert.equal(util.pageOffset(undefined), 0);
	assert.equal(util.pageOffset(-3), 0);
	assert.equal(util.pageOffset(Number.NaN), 0);
	assert.equal(util.pageOffset(50.9), 50);
});

await ok('⑤ 真翻页：offset 切出来的页不重不漏，越过总数 / limit=0 给空页', async () => {
	const all = await taskIds({ limit: 1000 });
	assert.equal(all.length, TASKS, '夹具：全量读得到 60 单');
	const first = await taskIds({ limit: 50, offset: 0 });
	const second = await taskIds({ limit: 50, offset: 50 });
	assert.equal(first.length, 50, '第一页 50 单');
	assert.equal(second.length, TASKS - 50, '第二页只剩 10 单（不是又给 50）');
	assert.deepEqual([...first, ...second], all, '两页拼起来正好是全量，顺序也不变（不重不漏）');
	assert.equal(new Set([...first, ...second]).size, TASKS, '两页之间没有重复 id');
	assert.deepEqual(await taskIds({ limit: 50, offset: 50 }), second, '同一个请求再来一次：id 序列完全一样');
	assert.deepEqual(await taskIds({ limit: 50, offset: TASKS }), [], 'offset = total 给空页');
	assert.deepEqual(await taskIds({ limit: 50, offset: 999 }), [], 'offset > total 给空页，不抛');
	assert.deepEqual(await taskIds({ limit: 0 }), [], 'limit=0 给空页（只要计数用）');
	assert.equal(await taskStore.countTasks(), TASKS, 'limit=0 时总数照样读得到');

	const allPlans = await planIds({ limit: 1000 });
	const planPage1 = await planIds({ limit: 20, offset: 0 });
	const planPage2 = await planIds({ limit: 20, offset: 20 });
	assert.deepEqual([...planPage1, ...planPage2], allPlans, '计划两页拼起来是全量');
	assert.deepEqual(await planIds({ limit: 20, offset: PLANS }), [], '计划 offset = total 给空页');
	assert.deepEqual(await planIds({ limit: 20, offset: 500 }), [], '计划 offset > total 给空页');
	assert.deepEqual(await planIds({ limit: 0 }), [], '计划 limit=0 给空页');

	// 正向判据：`total` 不许被写成 `listed`。
	const tasks = await taskStore.listTasks({ limit: 50, offset: 0 });
	const page = util.listPage(tasks.length, await taskStore.countTasks(), 0);
	assert.equal(page.listed, 50, 'listed = 这一页给了多少');
	assert.equal(page.total, TASKS, 'total = 全量（不是 listed）');
	assert.equal(page.truncated, true, '还有 10 单没给 → truncated');
	const lastPage = util.listPage((await taskStore.listTasks({ limit: 50, offset: 50 })).length, await taskStore.countTasks(), 50);
	assert.deepEqual(lastPage, { listed: 10, total: TASKS, truncated: false, offset: 50 }, '最后一页：listed=10 / total=60');
});

await ok('⑥ /api/hub 真的接受分页参数，且默认值不变（源码接线，不是只加了个工具函数）', async () => {
	const index = readFileSync(join(root, 'server/index.ts'), 'utf8');
	const start = index.indexOf("path === '/api/hub'");
	assert.ok(start > 0, '找不到 /api/hub 分支');
	const end = index.indexOf("path === '/api/hub/tree'", start);
	const branch = index.slice(start, end > start ? end : start + 4000);
	assert.match(branch, /countTasks\(/, '/api/hub 要算任务总数');
	assert.match(branch, /countPlans\(/, '/api/hub 要算计划总数');
	assert.match(branch, /listPage\(/, '截断标记要走同一套算法');
	assert.match(branch, /\btotals[,:]/, '响应里要有 totals 字段');
	// 四个分页参数都要读，并且都过收敛函数（非法值不许 500）。
	for (const name of ['taskLimit', 'taskOffset', 'planLimit', 'planOffset']) {
		assert.match(branch, new RegExp(`'${name}'`), `/api/hub 要读 ?${name}=`);
	}
	assert.match(branch, /pageParam\(/, '参数要走 pageParam 收敛（NaN / 负 / 空串 / 超大）');
	// 默认值仍是 50 / 20（别顺手把 224 单一次吐给浏览器），上限来自 HUB_PAGE_MAX。
	assert.match(branch, /HUB_PAGE_DEFAULT\.tasks/, '任务默认页大小走 HUB_PAGE_DEFAULT.tasks（50）');
	assert.match(branch, /HUB_PAGE_DEFAULT\.plans/, '计划默认页大小走 HUB_PAGE_DEFAULT.plans（20）');
	assert.match(branch, /HUB_PAGE_MAX\.tasks/, '任务单页上限走 HUB_PAGE_MAX.tasks');
	assert.match(branch, /HUB_PAGE_MAX\.plans/, '计划单页上限走 HUB_PAGE_MAX.plans');
	assert.doesNotMatch(branch, /listTasks\(\{ limit: 50 \}\)/, '默认值不许写死（走 HUB_PAGE_DEFAULT）');
	assert.match(branch, /listTasks\(\{[^}]*offset: taskOffset/, 'listTasks 要把 offset 传进存储层');
	assert.match(branch, /listPlanViews\(\{[^}]*offset: planOffset/, 'listPlanViews 要把 offset 传进存储层');
	assert.match(branch, /listPage\(tasks\.length, await countTasks\(\), taskOffset\)/, 'totals 的 listed = 本次返回条数、offset 一起下发');
	assert.match(branch, /listPage\(plans\.length, await countPlans\(\), planOffset\)/, '计划同理');
	// 不许用巨量 limit 绕过分页。
	assert.doesNotMatch(branch, /limit:\s*(1[0-9]{3,}|[1-9][0-9]{4,})/, '/api/hub 不许一次读 1000+ 条来绕过分页');
});

await ok('⑦ 前端纯逻辑：合并去重 / 页窗切分 / 读数写「已加载 X / 共 N」', async () => {
	assert.ok(paging, '缺少 web/src/lib/hub-paging.ts（分页纯逻辑的唯一入口）');
	assert.equal(typeof paging.mergeById, 'function');
	assert.equal(typeof paging.pageWindows, 'function');
	assert.equal(typeof paging.nextLoaded, 'function');
	assert.equal(typeof paging.hasMore, 'function');
	assert.equal(typeof paging.loadedBadge, 'function');

	// 合并去重：两页之间有重叠也不许出重影（这就是不能 concat 的原因）。
	const page1 = [{ id: 'a' }, { id: 'b' }];
	const page2 = [{ id: 'b', fresh: true }, { id: 'c' }];
	const merged = paging.mergeById(page1, page2);
	assert.deepEqual(merged.map((row) => row.id), ['a', 'b', 'c'], '按 base 顺序 + 追加新 id');
	assert.deepEqual(merged[1], { id: 'b', fresh: true }, '重复 id 用后到的那份内容（更鲜）');
	assert.equal(merged.length, 3, '不是 concat（那会是 4 条，b 出现两次）');
	// 同一个请求发两次（模拟轮询 / 重复点击）：合并结果不变、没有重复 id。
	const twice = paging.mergeById(paging.mergeById(page1, page2), page2);
	assert.deepEqual(twice, merged, '同一段数据合并两次 = 合并一次');
	assert.equal(new Set(paging.mergeById([...page1, ...page1], page2).map((row) => row.id)).size, 3, 'base 里自己重复也会被压掉');
	assert.deepEqual(paging.mergeById([], page1), page1, '空 base 直接拿 more');
	assert.deepEqual(paging.mergeById(page1, []), page1, '空 more 不改 base');
	assert.deepEqual(page1, [{ id: 'a' }, { id: 'b' }], '纯函数：不改入参');

	// 页窗：一次要 224 行必须切成 200 + 24（服务端单页上限），否则永远差 24 行。
	assert.deepEqual(paging.pageWindows(224, 200), [
		{ offset: 0, limit: 200 },
		{ offset: 200, limit: 24 },
	]);
	assert.deepEqual(paging.pageWindows(50, 200), [{ offset: 0, limit: 50 }], '首屏只发一个请求');
	assert.deepEqual(paging.pageWindows(0, 200), [], '不要行就不发请求');
	assert.deepEqual(paging.pageWindows(200, 200), [{ offset: 0, limit: 200 }], '正好一页');

	// 加载更多：一次一页，到总数就停，且不会倒退。
	assert.equal(paging.nextLoaded(50, { total: 224 }, 50), 100);
	assert.equal(paging.nextLoaded(200, { total: 224 }, 50), 224);
	assert.equal(paging.nextLoaded(224, { total: 224 }, 50), 224, '到底了不再涨');
	assert.equal(paging.nextLoaded(50, undefined, 50), 100, '总数不知道也允许再来一页');
	assert.equal(paging.nextLoaded(50, { total: 10 }, 50), 50, '总数比已加载还小：保持原值，不越点越少');

	// 还有没有下一页。
	assert.equal(paging.hasMore({ total: 224, truncated: true }, 50), true);
	assert.equal(paging.hasMore({ total: 224, truncated: false }, 50), true, 'truncated 缺失/过时也要按总数判断');
	assert.equal(paging.hasMore({ total: 224, truncated: false }, 224), false);
	assert.equal(paging.hasMore(undefined, 50), false, '总数不知道就不给按钮');
	assert.equal(paging.hasMore({ total: 50, truncated: false }, 50), false);

	// 读数：说「已加载 X / 共 N」；N 拿不到写「—」，不写 0。
	assert.equal(paging.loadedBadge({ listed: 50, total: 224, truncated: true, offset: 0 }, 50, '条'), '已加载 50 / 共 224 条');
	assert.equal(paging.loadedBadge({ listed: 224, total: 224, truncated: false, offset: 0 }, 224, '条'), '已加载 224 / 共 224 条');
	assert.equal(paging.loadedBadge({ listed: 0, total: 0, truncated: false, offset: 0 }, 0, '个计划'), '已加载 0 / 共 0 个计划');
	const unknownTotal = paging.loadedBadge(undefined, 50, '条');
	assert.match(unknownTotal, /—/, '总数拿不到要写「—」');
	assert.doesNotMatch(unknownTotal, /共 0/, '总数拿不到不许写成 0');
	// listed 缺失 → 用调用方手里的实际行数兜底，不写成 0。
	assert.equal(paging.loadedBadge({ total: 224 }, 50, '条'), '已加载 50 / 共 224 条');
});

await ok('⑧ HubView：接上「加载更多」+ 按 id 合并去重 + 刷新不把已加载降回第一页', async () => {
	const view = readFileSync(join(root, 'web/src/components/HubView.tsx'), 'utf8');
	assert.match(view, /@\/lib\/hub-paging/, 'HubView 要 import 分页纯逻辑（别在 JSX 里另写一份）');
	assert.match(view, /loadedBadge\(/, '读数要说「已加载 X / 共 N」');
	assert.match(view, /hasMore\(/, '到底了要把「加载更多」收掉');
	assert.match(view, /nextLoaded\(/, '加载更多按页涨，不越点越少');
	assert.match(view, /mergeById\(/, '多页结果按 id 合并去重');
	assert.match(view, /pageWindows\(/, '页窗按服务端上限切，不是一次要 100000 行');
	assert.match(view, /加载更多/, '按钮得在页面上');
	// 刷新（10 秒轮询 / SSE）不许把已加载条数降回 50：条数存在 ref 里，请求按它走。
	assert.match(view, /loadedRef/, '已加载条数要作为本地状态跨刷新保留');
	assert.match(view, /requestSeq/, '晚到的旧请求不许覆盖已翻到的页');
	assert.match(view, /taskLimit=\$\{/, '请求要带 taskLimit');
	assert.match(view, /taskOffset=\$\{/, '请求要带 taskOffset');
	assert.doesNotMatch(view, /api<HubSnapshot>\('\/api\/hub'\)/, 'refresh 不能再请求不带分页参数的第一页');
	// 不重置滚动位置：合并 / 刷新里不许有滚动跳转。
	assert.doesNotMatch(view, /scrollTo|scrollTop|scrollIntoView/, '刷新 / 合并不许动滚动位置');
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
