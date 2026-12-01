#!/usr/bin/env node
/**
 * 回归检查：`check-e2e` 没凭据时必须**快速报红**，跳过只能由人显式决定。
 *
 *   node scripts/check-e2e-requires-creds.mjs
 *
 * 为什么需要它：check-e2e 要真模型。以前没有 `OPENCODE_API_KEY` 之类的凭据时，
 * 它会沉默跑满 240s 的 deadline，最后报「worker 应该交卷（状态 running）」——
 * 这是**假红灯**：字面像是在说代码坏了，实际是环境缺 key；而且一次要 4 分钟。
 * 现在起 worker 之前先探（`scripts/lib/e2e-creds.mjs`），探不到就立刻 failed。
 *
 * 锁六件事：
 *   ① 干净环境（只有 PATH/HOME/TMPDIR，没有任何凭据）→ `failed`，**真实耗时 ≤5s**
 *      （用子进程前后计时断言，不看输出里自己写的时间）；
 *   ② `PI_GATE_SKIP_E2E=1` → `skipped`，reason 含「显式」与 `PI_GATE_SKIP_E2E`；
 *      而 `PI_GATE_SKIP_E2E=0` 仍是 `failed`（只有严格 `1` 才算人的决定）；
 *   ③ 报文点名真实变量名（从 pi-ai 的 provider 变量名表推出来，不是抄一段文案）：
 *      reason / details.missing / 人读输出三处都得有，防止以后改成「模型凭据」这种笼统说法；
 *   ④ 源码反向断言：`check-e2e.mjs` 里 `status: 'skipped'` 只出现一次，且它的守卫就是
 *      `if (probeSkipRequested()) {`（中间没有 try/catch）；探针调用在 `hubSpawn.spawnTask(`
 *      之前，failed 分支的守卫是 `probe.missing?.length`（没有「探不到 → skipped」这条路）；
 *   ⑤ 有凭据时探针不拦：`probeCredentials()` 拿到 key 就返回 ok（不真跑 240s 的 e2e）；
 *   ⑥ `probeSkipRequested()` 只认严格 `'1'`（读实现，行为由 ② 的 0 用例兜底）。
 *
 * 退出码：任何一项失败 → 1。
 */
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';
import { parseGateResult } from './gate.mjs';
import { SKIP_ENV, probeCredentials, probeTarget, providerEnvNames, probeSkipRequested } from './lib/e2e-creds.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const checkE2E = join(root, 'scripts', 'check-e2e.mjs');

/** 硬上限：e2e 自己的 deadline 是 240s，这里只给「起 worker 之前」的那段。 */
const FAIL_FAST_BUDGET_MS = 5_000;
/** 子进程总超时：旧行为（沉默跑 240s）会在这里被拦下，回归因此变红而不是挂 4 分钟。 */
const CHILD_TIMEOUT_MS = 30_000;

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

/**
 * 子进程环境：`env -i` 的等价物。
 * 只给跑起来必须的三项 —— 本机 shell 里的 `OPENCODE_API_KEY` 混进来就测不到「没凭据」。
 */
function bareEnv(extra = {}) {
	return {
		PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
		HOME: process.env.HOME ?? '/root',
		TMPDIR: process.env.TMPDIR ?? '/tmp',
		...extra,
	};
}

/** 跑真的 check-e2e（不是复制一份逻辑），用前后时钟量真实耗时。 */
function runE2E(extra, { json = true } = {}) {
	const started = Date.now();
	const proc = spawnSync(process.execPath, [checkE2E, ...(json ? ['--json'] : [])], {
		cwd: root,
		encoding: 'utf8',
		env: bareEnv(extra),
		timeout: CHILD_TIMEOUT_MS,
		maxBuffer: 8 * 1024 * 1024,
	});
	const elapsedMs = Date.now() - started;
	return {
		elapsedMs,
		code: proc.status,
		timedOut: proc.error?.code === 'ETIMEDOUT' || /timed? ?out/i.test(String(proc.error?.message ?? '')),
		stdout: proc.stdout ?? '',
		stderr: proc.stderr ?? '',
		error: proc.error,
	};
}

/** 探针应该点名哪个变量：跟实现同源（pi-ai 的 provider 变量名表），不在测试里硬编码。 */
const target = await probeTarget(root);
const expectedVars = providerEnvNames(target.probeProvider);
const varText = expectedVars.join(' / ');

let noCreds; // ① 的产物，③ 复用
await ok('① 干净环境（无凭据）→ failed，真实耗时 ≤5s', () => {
	noCreds = runE2E({});
	assert(!noCreds.timedOut, `子进程超时（>${CHILD_TIMEOUT_MS}ms）：旧行为是沉默跑到 240s deadline，现在必须立刻报`);
	assert(
		noCreds.elapsedMs <= FAIL_FAST_BUDGET_MS,
		`耗时 ${noCreds.elapsedMs}ms 超过 ${FAIL_FAST_BUDGET_MS}ms（要求 ≤5s；240s 的旧行为会在这里红）`,
	);
	const declared = parseGateResult(noCreds.stdout);
	assert(declared, `stdout 里没有 reportGate 的 JSON 声明：${noCreds.stdout.slice(0, 300)}`);
	assert(declared.status === 'failed', `status 应该是 failed，实际 ${declared.status}`);
	assert(declared.exitCode === 1, `exitCode 应该是 1，实际 ${declared.exitCode}`);
	assert(noCreds.code === 1, `进程退出码应该是 1，实际 ${noCreds.code}`);
});

await ok('② PI_GATE_SKIP_E2E=1 → skipped，reason 写明「人工显式」', () => {
	const run = runE2E({ [SKIP_ENV]: '1' });
	assert(run.elapsedMs <= FAIL_FAST_BUDGET_MS, `跳过也应该很快（实际 ${run.elapsedMs}ms）`);
	const declared = parseGateResult(run.stdout);
	assert(declared, `stdout 里没有 reportGate 的 JSON 声明：${run.stdout.slice(0, 300)}`);
	assert(declared.status === 'skipped', `status 应该是 skipped，实际 ${declared.status}`);
	assert(declared.exitCode === 0, `skipped 的退出码沿用既有约定 0，实际 ${declared.exitCode}`);
	assert(declared.reason.includes('显式'), `reason 必须写明这是人的显式决定：${declared.reason}`);
	assert(declared.reason.includes(SKIP_ENV), `reason 必须点名 ${SKIP_ENV}：${declared.reason}`);
	assert(run.code === 0, `进程退出码应该是 0，实际 ${run.code}`);
});

await ok(`②反 PI_GATE_SKIP_E2E=0 不算决定 → 仍是 failed`, () => {
	const run = runE2E({ [SKIP_ENV]: '0' });
	const declared = parseGateResult(run.stdout);
	assert(declared, `stdout 里没有 reportGate 的 JSON 声明：${run.stdout.slice(0, 300)}`);
	assert(declared.status === 'failed', `只有严格 1 才跳过；实际 ${declared.status}`);
	assert(run.code === 1, `进程退出码应该是 1，实际 ${run.code}`);
});

await ok('③ 报文点名真实变量名（reason / details / 人读输出）', () => {
	assert(expectedVars.length > 0, `provider ${target.probeProvider} 的变量名表是空的（pi-ai 变了吗？）`);
	for (const name of expectedVars) {
		assert(/^[A-Z][A-Z0-9_]*$/.test(name), `变量名不像真名：${name}`);
	}
	const declared = parseGateResult(noCreds.stdout);
	assert(declared, '① 的 JSON 声明丢了');
	assert(declared.reason.includes(varText), `reason 要点名 ${varText}，实际：${declared.reason}`);
	assert(
		JSON.stringify(declared.details?.missing ?? []).includes(expectedVars[0]),
		`details.missing 要点名 ${expectedVars[0]}，实际：${JSON.stringify(declared.details)}`,
	);
	const human = runE2E({}, { json: false });
	assert(!human.timedOut, '人读模式不该超时');
	assert(human.elapsedMs <= FAIL_FAST_BUDGET_MS, `人读模式耗时 ${human.elapsedMs}ms 超过 5s`);
	const text = `${human.stdout}${human.stderr}`;
	assert(text.includes(expectedVars[0]), `人读输出要点名 ${expectedVars[0]}：\n${text}`);
	assert(text.includes('故意的红'), `人读输出要说明「这是故意的红，不是代码坏了」：\n${text}`);
	assert(text.includes('不是代码坏了'), `人读输出要说明「不是代码坏了」：\n${text}`);
	assert(text.includes(SKIP_ENV), `人读输出要给「${SKIP_ENV}=1 显式跳过」这条出路：\n${text}`);
	assert(/带凭据再跑/.test(text), `人读输出要给「带凭据再跑」这条出路：\n${text}`);
});

await ok('④ 源码反向断言：skipped 只能挂在 probeSkipRequested() 下，探针在 spawn 之前', () => {
	const source = readFileSync(checkE2E, 'utf8');
	const lines = source.split('\n');
	const skipped = lines.map((line, i) => [i, line]).filter(([, line]) => /status:\s*'skipped'/.test(line));
	assert(skipped.length === 1, `check-e2e.mjs 里 status:'skipped' 应该只有一处（人工显式跳过），实际 ${skipped.length} 处`);
	const [skippedLine] = skipped[0];
	// 往上找最近的顶格 `if (`：跳过分支的守卫必须就是它。
	let guard = -1;
	for (let i = skippedLine; i >= 0; i -= 1) {
		if (/^if \(/.test(lines[i])) {
			guard = i;
			break;
		}
	}
	assert(guard >= 0, 'skipped 前面找不到守卫分支');
	assert(
		/^if \(probeSkipRequested\(\)\) \{$/.test(lines[guard]),
		`skipped 的守卫必须是 probeSkipRequested()，实际第 ${guard + 1} 行：${lines[guard]}`,
	);
	const between = lines.slice(guard, skippedLine).join('\n');
	assert(!/\b(catch|try)\b/.test(between), 'skipped 分支里出现了 try/catch（就是 blanket skip 的写法）');

	const probeAt = source.indexOf('probeCredentials(');
	const spawnAt = source.indexOf('hubSpawn.spawnTask(');
	assert(probeAt > 0, '源码里找不到 probeCredentials()');
	assert(spawnAt > probeAt, '凭据探针必须在 hubSpawn.spawnTask() 之前（否则 worker 已经起来了）');
	const failedAt = source.indexOf("status: 'failed'", probeAt);
	assert(failedAt > probeAt && failedAt < spawnAt, 'failed 分支必须夹在探针与 spawn 之间');
	const failBlock = source.slice(probeAt, failedAt);
	assert(
		/if \(probe\.missing\?\.length\) \{/.test(failBlock),
		'failed 分支的守卫必须是 probe.missing?.length（探不到 ≠ 跳过）',
	);
});

await ok('⑤ 有凭据时探针不拦（probeCredentials 拿到 key 就 ok）', () => {
	const probe = probeCredentials(target.probeProvider, { [expectedVars[0]]: 'dummy-key-for-probe' });
	assert(probe.ok === true, `有 ${expectedVars[0]} 时探针应放行，实际：${JSON.stringify(probe)}`);
	assert(probe.present.includes(expectedVars[0]), `present 要点名 ${expectedVars[0]}：${JSON.stringify(probe)}`);
});

await ok("⑥ probeSkipRequested() 只认严格 '1'", () => {
	assert(probeSkipRequested({ [SKIP_ENV]: '1' }) === true, `${SKIP_ENV}=1 应该跳过`);
	for (const value of ['0', 'true', 'yes', '', undefined]) {
		assert(probeSkipRequested({ [SKIP_ENV]: value }) === false, `${SKIP_ENV}=${value} 不该跳过（只认 1）`);
	}
});

if (failures.length) {
	console.error(`\n${failures.length} 个问题：`);
	for (const failure of failures) console.error(`  - ${failure}`);
}
const summary = failures.length
	? `check-e2e 凭据回归：${failures.length} 项失败 / ${passed} 项通过`
	: `check-e2e 凭据回归：ok (${passed}/${passed})；无凭据耗时 ${noCreds?.elapsedMs ?? '?'}ms`;
await reportGate({
	name: 'check-e2e-requires-creds',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : summary,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures, noCredsMs: noCreds?.elapsedMs, expectedVars, provider: target.probeProvider },
	human: { stdout: failures.length ? '' : summary, stderr: failures.length ? failures.map((f) => `  - ${f}`).join('\n') : '' },
});
