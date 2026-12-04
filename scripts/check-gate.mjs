#!/usr/bin/env node
/**
 * 回归检查：门禁契约本身（scripts/lib/gate.mjs + scripts/gate.mjs）。
 *
 *   node scripts/check-gate.mjs
 *
 * 为什么需要它：统一契约最容易变成「形式统一、语义放水」——
 *   脚本没接契约、没声明 status、声明了但退出码对不上，都可能被汇总运行器当 green 放过去。
 * 这里锁四条：
 *   1. 完整性：scripts/check-*.mjs 全部接入 reportGate（等价于 `grep -L reportGate` 为空），
 *      且全部登记在 scripts/gate.mjs 的 REGISTRY 里（没登记的不许被 --all 静默跳过）；
 *   2. 未声明 status / 未给 exitCode / 干脆没接契约的脚本，一律不会被当 passed 放行；
 *   3. warned / failed 的退出码映射：warned 不算失败（聚合退出码 0），failed 才非零；
 *      check-hub-clean 的三档 0=passed / 3=warned / 1=failed 原样保留；
 *   4. 人读输出不退化（不加 --json 仍有原来的可读摘要），加了 --json 只输出一行 JSON。
 *
 * 退出码：任何一项失败 → 1（自身也走同一份契约）。
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GATE_STATUSES, reportGate } from './lib/gate.mjs';
import { writeTaskFixtures } from './lib/task-fixture.mjs';
import { REGISTRY, SUITES, markRegistered, scriptsOnDisk, summarize, runScript } from './gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const scriptsDir = join(root, 'scripts');
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-gate-check-'));

const failures = [];
let passed = 0;

async function ok(name, fn) {
	try {
		await fn();
		passed += 1;
		console.log(`ok  : ${name}`);
	} catch (error) {
		failures.push(`${name} —— ${error instanceof Error ? error.message : String(error)}`);
		console.error(`FAIL: ${name}`);
		console.error(`      ${error instanceof Error ? error.message : String(error)}`);
	}
}

function assert(condition, message) {
	if (!condition) throw new Error(message);
}

/** 子进程用的干净环境：本机 shell 里的 PI_* 会改脚本读的目录，两次结果就不可比了。 */
function cleanEnv(extra = {}) {
	const env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!key.startsWith('PI_')) env[key] = value;
	}
	return { ...env, ...extra };
}

/** 写一个临时门禁脚本，内容由 body 决定（用来演没接契约 / 没声明 status 等情形）。 */
function fixtureScript(name, body) {
	const file = join(sandbox, `${name}.mjs`);
	writeFileSync(file, `import { reportGate } from ${JSON.stringify(join(scriptsDir, 'lib', 'gate.mjs'))};\n${body}\n`, 'utf8');
	return file;
}

/* ------------------------------------------------------------------ 1. 完整性 */

await ok('完整性：每个 check-*.mjs 都接入了 reportGate（grep -L 为空）', () => {
	const files = readdirSync(scriptsDir).filter((name) => /^check-.*\.mjs$/.test(name));
	assert(files.length >= 60, `脚本数量不对：${files.length} 个（分母是不是被改小了？）`);
	const missing = files.filter((name) => !readFileSync(join(scriptsDir, name), 'utf8').includes('reportGate'));
	assert(missing.length === 0, `还没接入契约：${missing.join(', ')}`);
});

await ok('完整性：`grep -L reportGate scripts/check-*.mjs` 输出为空', () => {
	// 报告里要贴的就是这条命令；脚本里直接跑同一句，别让人肉再验一遍。
	let output = '';
	try {
		output = execFileSync('bash', ['-lc', 'grep -L reportGate scripts/check-*.mjs'], { cwd: root, encoding: 'utf8' });
	} catch (error) {
		// grep 有命中时退出码是 1，stdout 里就是漏掉的清单。
		output = String(error.stdout ?? '');
	}
	assert(output.trim() === '', `还有脚本没迁移：\n${output}`);
});

await ok('完整性：每个门禁脚本都登记在 gate.mjs 的 REGISTRY 里', () => {
	const onDisk = scriptsOnDisk();
	const missing = onDisk.filter((name) => !Object.hasOwn(REGISTRY, name));
	assert(missing.length === 0, `没登记：${missing.join(', ')}（--all 会把它判成 failed）`);
	const stale = Object.keys(REGISTRY).filter((name) => !onDisk.includes(name));
	assert(stale.length === 0, `登记了但盘上没有：${stale.join(', ')}`);
});

await ok('完整性：每套名单里的脚本都存在且已登记', () => {
	for (const [suite, names] of Object.entries(SUITES)) {
		for (const name of names) {
			assert(Object.hasOwn(REGISTRY, name), `名单 ${suite} 里的 ${name} 没登记`);
			assert(scriptsOnDisk().includes(name), `名单 ${suite} 里的 ${name} 盘上没有`);
		}
	}
});

/* --------------------------------------------------------- 2. 不许默认 passed */

await ok('契约：reportGate 缺 status → failed + 退出码 1（不许默认 passed）', () => {
	const file = fixtureScript('no-status', "await reportGate({ name: 'no-status', reason: '忘了写 status', exitCode: 0 });");
	const result = runScript(file, [], { env: cleanEnv() });
	assert(result.status === 'failed', `status 应该是 failed，实际 ${result.status}`);
	assert(result.exitCode === 1, `退出码应该是 1，实际 ${result.exitCode}`);
	assert(/契约违约/.test(result.reason), `reason 要说清是契约违约：${result.reason}`);
});

await ok('契约：status 不在集合里（unknown/pass）→ failed', () => {
	const file = fixtureScript('bad-status', "await reportGate({ name: 'bad-status', status: 'pass', exitCode: 0 });");
	const result = runScript(file, [], { env: cleanEnv() });
	assert(result.status === 'failed', `status 应该是 failed，实际 ${result.status}`);
	assert(result.exitCode === 1, `退出码应该是 1，实际 ${result.exitCode}`);
});

await ok('契约：不给 exitCode → failed + 退出码 1（退出码只能由调用方显式给）', () => {
	const file = fixtureScript('no-exit', "await reportGate({ name: 'no-exit', status: 'passed' });");
	const result = runScript(file, [], { env: cleanEnv() });
	assert(result.status === 'failed', `status 应该是 failed，实际 ${result.status}`);
	assert(result.exitCode === 1, `退出码应该是 1，实际 ${result.exitCode}`);
});

await ok('契约：没接 reportGate 的老式脚本（打印 ok 后 exit 0）不算 passed', () => {
	const file = join(sandbox, 'legacy.mjs');
	writeFileSync(file, "console.log('ok: 我是老脚本');\nprocess.exit(0);\n", 'utf8');
	const result = runScript(file, [], { env: cleanEnv() });
	assert(result.status === 'failed', `status 应该是 failed，实际 ${result.status}`);
	assert(/没有 reportGate 声明/.test(result.reason), `reason 要说清没接契约：${result.reason}`);
});

await ok('契约：没登记在 REGISTRY 的脚本不会被当通过', () => {
	const file = fixtureScript('not-registered', "await reportGate({ name: 'not-registered', status: 'passed', exitCode: 0 });");
	const result = markRegistered(runScript(file, [], { env: cleanEnv() }), REGISTRY);
	assert(result.registered === false, '应该被判未登记');
	assert(result.status === 'failed', `未登记要改写为 failed，实际 ${result.status}`);
	assert(/未登记/.test(result.reason), `reason 要说明未登记：${result.reason}`);
	assert(result.ok === false, '未登记不能算 ok');
});

await ok('契约：声明 exitCode 与进程真实退出码不一致 → failed', () => {
	// 绕过 lib 直接伪造一行 JSON：这正是「输出通路说谎」时要抓的情形。
	const file = join(sandbox, 'liar.mjs');
	writeFileSync(
		file,
		`process.stdout.write(JSON.stringify({ name: 'liar', status: 'passed', reason: '我说我过了', exitCode: 0 }) + '\\n');\nprocess.exit(3);\n`,
		'utf8',
	);
	const result = runScript(file, [], { env: cleanEnv() });
	assert(result.status === 'failed', `status 应该是 failed，实际 ${result.status}`);
	assert(/不一致/.test(result.reason), `reason 要点名退出码不一致：${result.reason}`);
});

/* ---------------------------------------------------- 3. warned / failed 映射 */

await ok('映射：warned 不算失败（聚合退出码 0），failed 才非零', () => {
	const warned = markRegistered(
		runScript(fixtureScript('warned-gate', "await reportGate({ name: 'warned-gate', status: 'warned', reason: '只有警告', exitCode: 3 });"), [], {
			env: cleanEnv(),
		}),
		{ 'warned-gate': {} },
	);
	assert(warned.status === 'warned', `status 应该是 warned，实际 ${warned.status}`);
	assert(warned.exitCode === 3, `声明的 exitCode 要原样保留 3，实际 ${warned.exitCode}`);
	const failed = markRegistered(
		runScript(fixtureScript('failed-gate', "await reportGate({ name: 'failed-gate', status: 'failed', reason: '断言失败', exitCode: 1 });"), [], {
			env: cleanEnv(),
		}),
		{ 'failed-gate': {} },
	);
	assert(failed.status === 'failed', `status 应该是 failed，实际 ${failed.status}`);
	const onlyWarned = summarize([warned]);
	assert(onlyWarned.exitCode === 0, `只有 warned 时聚合退出码应该是 0，实际 ${onlyWarned.exitCode}`);
	const withFailed = summarize([warned, failed]);
	assert(withFailed.exitCode === 1, `有 failed 时聚合退出码应该是 1，实际 ${withFailed.exitCode}`);
	assert(withFailed.counts.warned === 1 && withFailed.counts.failed === 1, `计数不对：${JSON.stringify(withFailed.counts)}`);
	const skipped = summarize([{ ...warned, status: 'skipped' }]);
	assert(skipped.exitCode === 0, 'skipped 也不算失败');
});

await ok('映射：status 语义（passed/warned/failed/skipped）都在合法集合里', () => {
	for (const status of GATE_STATUSES) assert(['passed', 'warned', 'failed', 'skipped'].includes(status), `非法 status：${status}`);
	assert(GATE_STATUSES.length === 4, `status 集合应该是 4 个，实际 ${GATE_STATUSES.join('/')}`);
});

/* --------------------------------------- check-hub-clean 三档（0/3/1 原样保留） */

async function hubCleanRuntime({ tasks = [], worktrees = [], dirs = [] }) {
	const dir = mkdtempSync(join(tmpdir(), 'turnpi-gate-hubclean-'));
	mkdirSync(join(dir, 'hub', 'tasks'), { recursive: true });
	mkdirSync(join(dir, 'hub', 'plans'), { recursive: true });
	mkdirSync(join(dir, 'worktrees'), { recursive: true });
	mkdirSync(join(dir, 'sessions'), { recursive: true });
	writeFileSync(join(dir, 'worktrees.json'), JSON.stringify({ version: 1, worktrees }), 'utf8');
	writeFileSync(join(dir, 'workspaces.json'), JSON.stringify({ version: 1, workspaces: [] }), 'utf8');
	await writeTaskFixtures(join(dir, 'hub', 'tasks'), tasks);
	for (const sub of dirs) mkdirSync(join(dir, 'worktrees', sub), { recursive: true });
	return dir;
}

function hubClean(runtimeDir, extraArgs = []) {
	return runScript('check-hub-clean', ['--runtime', runtimeDir, '--no-network', ...extraArgs], { env: cleanEnv() });
}

await ok('check-hub-clean：干净 → status=passed / exitCode=0', async () => {
	const dir = await hubCleanRuntime({});
	const result = hubClean(dir);
	assert(result.status === 'passed', `status 应该是 passed，实际 ${result.status}（${result.reason}）`);
	assert(result.exitCode === 0, `exitCode 应该是 0，实际 ${result.exitCode}`);
	assert(result.declaredExitCode === result.actualExitCode, '声明与真实退出码要一致');
	rmSync(dir, { recursive: true, force: true });
});

await ok('check-hub-clean：只有警告（归属漂移）→ status=warned / exitCode=3', async () => {
	const dir = await hubCleanRuntime({
		worktrees: [
			{
				id: 'wt_gate0001',
				workspaceId: 'turn-pi',
				path: join(sandbox, 'drift-tree'),
				branch: null,
				state: 'ready',
				createdAt: '2026-01-01T00:00:00.000Z',
			},
		],
		dirs: ['turn-pi/wt_gate0001'],
	});
	// 路径必须是真实存在的目录（否则先报「幽灵条目」违反，掩盖警告）
	const registered = JSON.parse(readFileSync(join(dir, 'worktrees.json'), 'utf8'));
	registered.worktrees[0].path = join(dir, 'worktrees', 'turn-pi', 'wt_gate0001');
	writeFileSync(join(dir, 'worktrees.json'), JSON.stringify(registered), 'utf8');
	const result = hubClean(dir);
	assert(result.status === 'warned', `status 应该是 warned，实际 ${result.status}（${result.reason}）`);
	assert(result.exitCode === 3, `exitCode 必须是 3，实际 ${result.exitCode}`);
	assert(
		Array.isArray(result.details.warnings) && result.details.warnings.some((line) => /归属漂移/.test(line)),
		`明细里要有归属漂移警告：${JSON.stringify(result.details.warnings)}`,
	);
	rmSync(dir, { recursive: true, force: true });
});

await ok('check-hub-clean：有违反（reported 任务）→ status=failed / exitCode=1', async () => {
	const dir = await hubCleanRuntime({
		tasks: [{ id: 't-gate0001', status: 'reported', planId: 'p-gate0001', workspaceId: 'turn-pi' }],
	});
	const result = hubClean(dir, ['--plan', 'p-gate0001']);
	assert(result.status === 'failed', `status 应该是 failed，实际 ${result.status}（${result.reason}）`);
	assert(result.exitCode === 1, `exitCode 必须是 1，实际 ${result.exitCode}`);
	assert(
		Array.isArray(result.details.violations) && result.details.violations.some((line) => /reported/.test(line)),
		`明细里要点名 reported 任务：${JSON.stringify(result.details.violations)}`,
	);
	rmSync(dir, { recursive: true, force: true });
});

await ok('check-hub-clean：--selftest 全过（内部仍断言 0/1/3 三档）', () => {
	const result = runScript('check-hub-clean', ['--selftest'], { env: cleanEnv() });
	assert(result.status === 'passed', `status 应该是 passed，实际 ${result.status}（${result.reason}）`);
	assert(result.exitCode === 0, `exitCode 应该是 0，实际 ${result.exitCode}`);
});

/* --------------------------------------------- 4. 人读输出不退化 / --json 一行 */

await ok('人读输出：不加 --json 仍有原来的摘要行', () => {
	const script = join(scriptsDir, 'check-hub-aging.mjs');
	const out = execFileSync(process.execPath, [script], { cwd: root, encoding: 'utf8', env: cleanEnv() });
	assert(/hub-aging check: ok \(\d+\/\d+\)/.test(out), `人读摘要不见了：${out.slice(-200)}`);
});

await ok('--json：只输出一行，且字段齐全', () => {
	const proc = execFileSync(process.execPath, [join(scriptsDir, 'check-hub-aging.mjs'), '--json'], {
		cwd: root,
		encoding: 'utf8',
		env: cleanEnv(),
	});
	const lines = proc.split('\n').filter(Boolean);
	assert(lines.length === 1, `--json 应该只有一行，实际 ${lines.length} 行：\n${proc}`);
	const parsed = JSON.parse(lines[0]);
	for (const key of ['name', 'status', 'reason', 'exitCode', 'details']) {
		assert(key in parsed, `--json 缺字段 ${key}`);
	}
	assert(parsed.status === 'passed' && parsed.exitCode === 0, `status/exitCode 不对：${lines[0]}`);
});

rmSync(sandbox, { recursive: true, force: true });

/* ---------------------------------------------------------------- 结果 */

if (failures.length) {
	console.error(`\n${failures.length} 项失败：`);
	for (const failure of failures) console.error(`  - ${failure}`);
}
const okLine = `\n门禁契约自检通过（${passed} 项）`;
if (!failures.length) console.log(okLine);

await reportGate({
	name: 'check-gate',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : '门禁契约自检通过',
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
});
