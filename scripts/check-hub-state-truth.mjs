#!/usr/bin/env node
/**
 * 回归检查：同一事实只能有一套算法（0.3.0 清单 #2 / #3 / #5 / #12 / #20）。
 *
 *   node scripts/check-hub-state-truth.mjs
 *
 * 这一族是同一个病：**同一件事在两处各算一遍，或者「没测到」被写成「测到了」**。
 * 所以一个探针锁五条：
 *   ① #2 计时四态分开：未开始 / 计时中 / 已量到 / 未挂上；旧任务（盘上没有 timerAttached
 *      字段）仍是「未知」，不硬猜成未挂上；
 *   ② #3 「活动」与预算判定同源：展示（hub_status 文字 + TaskView）都用 `activeMsOf`
 *      （含当前在飞这一轮），不是盘上已结算的那一段；前端也不许自己再乘除一遍；
 *   ③ #5 重启对账清 `turnStartedAt` 时同一次写里标 `timerAttached=false`，并在事实层
 *      留一条「丢掉一段」的原因 —— 不再「少一段却仍写已量到」；
 *   ④ #12（P1 改口径）没有暂停计时了：`elapsedMs` = 墙钟，等待时长只不进 `activeMs`
 *      （`pausedMs + (now - pausedAt)`），冻结越久数字不变；
 *   ⑤ #20 版本号单一真相：MCP 客户端版本从 package.json 派生，源码里不再有第二处字面量。
 *
 * 为什么用动态 import + 判空：修前这些模块 / 函数不存在，直接静态 import 会以
 * `ERR_MODULE_NOT_FOUND` 崩掉，红是红了但说不清哪条断言守不住。这里让每条断言自己报。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';
import { writeTaskFixture } from './lib/task-fixture.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-state-truth-'));
process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_SESSION_DIR = join(dir, 'sessions');
process.env.PI_MCP = '0';
delete process.env.PI_HUB_AUTO_RESUME;
delete process.env.PI_HUB_STARTUP_RECOVER;
delete process.env.PI_HUB_BUDGET_ENFORCE;
mkdirSync(process.env.PI_RUNTIME_DIR, { recursive: true });
mkdirSync(process.env.PI_SESSION_DIR, { recursive: true });

const hubFlow = await import(join(root, 'server/hub/decisions-flow.ts'));
const hubMetrics = await import(join(root, 'server/hub/metrics.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));
const hubView = await import(join(root, 'server/hub/task-view.ts'));
// 下面三个是这一批新增的「唯一入口」；修前不存在，单独判空（见文件头）。
const hubTimer = await import(join(root, 'server/hub/timer.ts')).catch(() => null);
const appVersion = await import(join(root, 'server/app-version.ts')).catch(() => null);
const webTime = await import(join(root, 'web/src/lib/hub-time.ts')).catch(() => null);

/* ------------------------------ 断言工具 ------------------------------ */

let passed = 0;
const failures = [];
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

const parent = { sessionId: 'web-state-truth', taskId: null };
const T = Date.now();
const MIN = 60_000;
const taskFile = (id) => join(process.env.PI_HUB_DIR, 'tasks', `${id}.json`);

/** 造一条任务；`status` 给了就顺手迁移（迁移会写 startedAt）。 */
async function make(goal, status = null, at = T) {
	const task = await hubStore.createTask({ goal, agent: 'agent-truth', parent, now: at });
	if (!status) return task;
	return hubStore.transition(task.id, status, status === 'running' ? { sessionId: `s-${task.id}` } : {}, at);
}

/* ------------------------------ ① #2 计时四态 ------------------------------ */

await ok('① #2 四态分开：未开始 / 计时中 / 已量到 / 未挂上', async () => {
	// 未开始：新建任务明确写 timerAttached=null，从没起跑。
	const idle = await make('还没起跑');
	assert.equal(idle.timerAttached, null);
	assert.match(hubFlow.renderStatus([idle], { detail: true, at: T }), /计时=未开始/, '新建任务该说「未开始」');

	// 计时中：turnStartedAt 非空、这一轮还没结算。修前这里只会说「未知」。
	const running = await make('第一轮在跑', 'running', T - 10 * MIN);
	await hubStore.startTurn(running.id, T - 30_000);
	const runningNow = await hubStore.getTask(running.id);
	const runningLine = hubFlow.renderStatus([runningNow], { detail: true, at: T });
	assert.match(runningLine, /计时=计时中（这一轮 30s）/, `正在跑要单独一档，实际：${runningLine}`);

	// 已量到：至少结算过一轮。
	const measured = await make('量到过一轮', 'running', T - 10 * MIN);
	await hubStore.startTurn(measured.id, T - 3 * MIN);
	await hubStore.endTurn(measured.id, T - 2 * MIN);
	const measuredNow = await hubStore.getTask(measured.id);
	assert.match(hubFlow.renderStatus([measuredNow], { detail: true, at: T }), /计时=已量到/);

	// 未挂上：钩子没挂 / 这一轮没记到。
	const unhooked = await make('钩子没挂上');
	await hubStore.patchTask(unhooked.id, { timerAttached: false });
	const unhookedNow = await hubStore.getTask(unhooked.id);
	assert.match(hubFlow.renderStatus([unhookedNow], { detail: true, at: T }), /计时=未挂上/);

	// 四档都在同一个入口里派生（不是 v-if 拼字符串）。
	assert.ok(hubTimer?.timerStateOf, '缺少 server/hub/timer.ts 的 timerStateOf（计时口径唯一入口）');
	assert.equal(hubTimer.timerStateOf(idle), 'idle');
	assert.equal(hubTimer.timerStateOf(runningNow), 'running');
	assert.equal(hubTimer.timerStateOf(measuredNow), 'measured');
	assert.equal(hubTimer.timerStateOf(unhookedNow), 'unhooked');
});

await ok('①b #2 旧任务（盘上没有 timerAttached 字段）仍是「未知」，不硬猜成未挂上', async () => {
	// 真实现场：老任务的 JSON 里根本没有这个键；新建任务会显式写 null。
	const legacy = await make('老任务样本', 'running', T - 5 * MIN);
	// 老记录：**没有** timerAttached 这个键 → 事件日志里也就没有 `patched.timerTracked`。
	await writeTaskFixture(join(process.env.PI_HUB_DIR, 'tasks'), {
		id: legacy.id,
		goal: '老任务样本',
		agent: legacy.agent,
		parent: legacy.parent,
		status: 'running',
		sessionId: legacy.sessionId,
		createdAt: legacy.createdAt,
		startedAt: legacy.startedAt ?? T - 5 * MIN,
		history: [{ t: T - 5 * MIN, s: 'running', by: 'system' }],
	});
	await hubStore.loadTasks();
	const loaded = await hubStore.getTask(legacy.id);
	assert.equal(loaded.timerAttached, null, '读不到就是 null（不知道）');
	assert.match(hubFlow.renderStatus([loaded], { detail: true, at: T }), /计时=未知（旧任务没记）/);
	assert.ok(hubTimer?.timerStateOf, '缺少 server/hub/timer.ts 的 timerStateOf');
	assert.equal(hubTimer.timerStateOf(loaded), 'unknown', '老任务不许被猜成未开始 / 未挂上');
});

/* ------------------------------ ② #3 活动同源 ------------------------------ */

await ok('② #3 「活动」= activeMsOf（含在飞这一轮），文字 / TaskView / metrics 逐位相同', async () => {
	const task = await make('跑到一半', 'running', T - 10 * MIN);
	await hubStore.startTurn(task.id, T - 60_000);
	await hubStore.endTurn(task.id, T); // 已结算 60s
	await hubStore.startTurn(task.id, T); // 新的一轮又跑了 180s
	const at = T + 3 * MIN;
	const current = await hubStore.getTask(task.id);
	const expected = hubStore.activeMsOf(current, at);
	assert.equal(expected, 240_000, `activeMsOf 应该 60s + 180s，实际 ${expected}`);

	const line = hubFlow.renderStatus([current], { at });
	assert.match(line, /活动 4m/, `展示要走 activeMsOf（修前只写已结算的 1m），实际：${line}`);
	assert.equal(hubView.taskView(current, at).activeMs, expected, 'TaskView 下发的 activeMs 必须同源（前端就读它）');
	assert.equal(hubMetrics.rowFromTask(current, at).activeMs, expected, 'metrics 行也必须同源');

	// 前端不许自己再算一遍：直接用服务端下发的 activeMs 做展示。
	const view = readFileSync(join(root, 'web/src/components/HubView.tsx'), 'utf8');
	assert.match(view, /formatDuration\(task\.activeMs\)/, '前端「已跑」要用服务端的 activeMs，不再自己乘除');
	assert.doesNotMatch(view, /Math\.round\(task\.activeMs \/ 60_000\)/, '前端旧口径必须删掉');
});

/* ------------------------------ ③ #5 重启对账 ------------------------------ */

await ok('③ #5 重启丢掉在飞那一轮：标 timerAttached=false + 事实层留原因', async () => {
	const task = await make('重启打断', 'running', T - 10 * MIN);
	await hubStore.startTurn(task.id, T - 10 * MIN);
	await hubStore.endTurn(task.id, T - 8 * MIN); // 已结算 2m，timerAttached=true
	await hubStore.startTurn(task.id, T - 5 * MIN); // 在飞 5m，重启后这段算不清
	// 已结算 = 那 2 分钟（T-10m → T-8m）；注意 activeMsOf 把「在飞这一轮」也算进去，
	// 所以对账**前**读到的 activeMs 是 2m + 5m（在飞段），不能用它当「已结算」的期望值。
	const settledActiveMs = 2 * MIN;
	await hubStore.reconcileTasks(T);
	const after = await hubStore.getTask(task.id);
	// P1：interrupted 不再是公开状态——公开是 waiting + 内部标记 interrupted。
	assert.equal(after.status, 'waiting');
	assert.equal(after.interrupted, true, 'interrupted 变成内部标记');
	assert.equal(after.waitingFor?.action, 'resume', '等系统续跑');
	assert.equal(after.turnStartedAt, null, '在飞那一轮要清掉（停机时间不能算成在干活）');
	assert.equal(after.activeMs, settledActiveMs, '已结算的那段保留');
	assert.equal(after.timerAttached, false, '丢掉一段之后不许再写「已量到」');
	const last = after.history.at(-1);
	assert.equal(last.ref, 'process-restart');
	assert.match(String(last.reason), /丢掉.*5m|5m.*丢掉/, `事实层要留下「丢掉一段」的原因，实际：${JSON.stringify(last)}`);
	const line = hubFlow.renderStatus([after], { detail: true, at: T });
	assert.match(line, /计时=未挂上/, `重启后展示该是未挂上，实际：${line}`);
	assert.doesNotMatch(line, /计时=已量到/);
});

/* ------------------------------ ④ #12 耗时口径（P1） ------------------------------ */

await ok('④ #12（P1 改口径）没有暂停计时：elapsedMs = 墙钟，等待时长只不进 activeMs', async () => {
	// 旧断言（冻结段不涨 / pausedMsOf 同式）随暂停计时一起删：P1 的 elapsedMs 就是墙钟，
	// 「等待不算在跑」由 activeMs 只累计轮次接住（check-hub-active-ms 锁轮次结算）。
	const spawnSrc = readFileSync(join(root, 'server/hub/spawn.ts'), 'utf8');
	assert.doesNotMatch(spawnSrc, /pausedMs/, 'spawn 里不许再有暂停计时');
	const foldSrc = readFileSync(join(root, 'server/hub/task-fold.ts'), 'utf8');
	assert.doesNotMatch(foldSrc, /draft\.pausedMs/, 'fold 里不许再有冻结累计');
	const timerSrc = readFileSync(join(root, 'server/hub/timer.ts'), 'utf8');
	assert.doesNotMatch(timerSrc, /pausedMsOf/, 'timer 里的 pausedMsOf 已删');
	const view = readFileSync(join(root, 'web/src/components/HubView.tsx'), 'utf8');
	assert.doesNotMatch(view, /pausedMs/, '前端不许再有暂停计时');
	assert.match(view, /from '@\/lib\/hub-time'/, '前端 elapsed 要来自共享模块');
	assert.ok(webTime, '缺少 web/src/lib/hub-time.ts（前端耗时口径唯一入口）');

	// 前端 elapsedMs = 墙钟：起跑 → 现在（没结束）。
	const wall = { createdAt: T - 3 * 60 * MIN, startedAt: T - 3 * 60 * MIN, endedAt: null };
	assert.equal(webTime.elapsedMs(wall, T), 3 * 60 * MIN);
	assert.equal(webTime.elapsedMs(wall, T + 10 * MIN), 3 * 60 * MIN + 10 * MIN, '等待 / 冻结都是普通墙钟的一部分');
	assert.equal(webTime.elapsedMs({ ...wall, endedAt: T - MIN }, T), 3 * 60 * MIN - MIN, '落地后不再涨');

	// 等待中的任务：elapsedMs 照涨，activeMs 只算跑过的轮次（两个口径都同源到服务端）。
	const task = await make('等着的任务', 'running', T - 3 * 60 * MIN);
	await hubStore.startTurn(task.id, T - 90_000);
	await hubStore.endTurn(task.id, T - 60_000); // 结算 30s
	await hubStore.transition(task.id, 'waiting', { waitingFor: { by: 'main', action: 'send', reason: '夹具暂停' } }, T - 30_000);
	const cur = await hubStore.getTask(task.id);
	assert.equal(hubStore.activeMsOf(cur, T), 30_000, 'activeMs 只累计轮次，不含等待段');
	assert.equal(hubMetrics.rowFromTask(cur, T).activeMs, 30_000, 'metrics 行同源');
	assert.equal(webTime.elapsedMs({ createdAt: cur.createdAt, startedAt: cur.startedAt, endedAt: cur.endedAt }, T), T - (cur.startedAt ?? cur.createdAt), '前端墙钟同式');
});

/* ------------------------------ ⑤ #20 版本单一真相 ------------------------------ */

await ok('⑤ #20 版本号只有一个真相：从 package.json 派生', async () => {
	const mcp = readFileSync(join(root, 'server/mcp.ts'), 'utf8');
	assert.doesNotMatch(mcp, /version:\s*['"]\d+\.\d+\.\d+['"]/, 'MCP 客户端版本不许再硬编码字面量');
	const index = readFileSync(join(root, 'server/index.ts'), 'utf8');
	assert.doesNotMatch(index, /function readAppVersion/, 'index.ts 不该再各存一份读法（会漂）');
	assert.ok(appVersion, '缺少 server/app-version.ts（版本读取唯一入口）');
	const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
	assert.equal(appVersion.readAppVersion(), pkg.version, '读出来的版本要和 package.json 一致');
	assert.equal(appVersion.APP_VERSION, pkg.version, '共享常量同一次读取');
	assert.match(mcp, /APP_VERSION/, 'MCP 客户端版本要从共享常量取');
	assert.match(index, /from '\.\/app-version\.ts'/, 'index.ts 也要走共享入口');
	// 源码里不再有第二个版本字面量（版本值本身不在这里断言：发版时才 bump）。
	// 只认带引号的版本串：`192.0.2.0` 这种 IP 是合法内容，不能误报。
	const needle = ['0', '2', '0'].join('.');
	const needleRe = new RegExp(`['"]${needle.replace(/\./g, '\\.')}['"]`);
	const hits = [];
	const walk = (dirPath) => {
		for (const name of readdirSync(dirPath)) {
			if (name === 'node_modules' || name.startsWith('.')) continue;
			const path = join(dirPath, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (/\.(ts|tsx)$/.test(name) && needleRe.test(readFileSync(path, 'utf8'))) hits.push(path);
		}
	};
	walk(join(root, 'server'));
	walk(join(root, 'web/src'));
	assert.deepEqual(hits, [], `源码里还有硬编码版本 ${needle}：${hits.join(', ')}`);
});

/* ------------------------------ 收尾 ------------------------------ */

rmSync(dir, { recursive: true, force: true });

if (failures.length) console.error(`\n${failures.length} 项失败，${passed} 项通过`);

await reportGate({
	name: 'check-hub-state-truth',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败，${passed} 项通过` : `\n全部通过（${passed} 项）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n全部通过（${passed} 项）` },
});
