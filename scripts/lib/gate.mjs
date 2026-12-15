/**
 * 门禁结果契约：`scripts/check-*.mjs` 的统一出口。
 *
 *   import { reportGate } from './lib/gate.mjs';
 *   await reportGate({ name, status, reason, exitCode, details, human });
 *
 * 契约（docs/known-issues.md（原 docs/gate.md））：
 *   1. `status` 必须显式声明，取值 `passed | warned | failed | skipped`。
 *      没声明 = 契约违约 → 一律按 failed 处理、退出码 1。**绝不默认 passed**。
 *   2. `exitCode` 必须由调用方显式给。库不会按 status 推算再覆盖 ——
 *      否则 `check-hub-clean` 的 `0=passed / 3=warned / 1=failed` 会被悄悄改掉。
 *   3. 默认输出人读文本（`human`，沿用各脚本原来的措辞）；
 *      带 `--json` 时只输出一行 JSON：`{name,status,reason,exitCode,details}`。
 *
 * `human` 可以是字符串（走 stdout），也可以是 `{ stdout, stderr }`：
 * 失败时的错误行原本就走 stderr，保持同一个流，读日志的人不会突然找不到。
 * 调用方用 `human.stdout: cond ? '' : '...'` 的写法保留「失败时不打印成功摘要」。
 */

/** 合法 status：少一个都算契约违约。 */
export const GATE_STATUSES = Object.freeze(['passed', 'warned', 'failed', 'skipped']);

const rawStdout = process.stdout.write.bind(process.stdout);
const rawStderr = process.stderr.write.bind(process.stderr);

/** 带 --json 时进入机读模式：人读输出全部静音，只留一行 JSON。 */
const JSON_MODE = process.argv.includes('--json');

if (JSON_MODE) {
	// 静音 console.* / process.stdout.write / process.stderr.write：
	// 脚本里原有的 print 一律保留在代码里（人读模式照旧），机读模式只让出 JSON 一行。
	const drop = () => true;
	process.stdout.write = drop;
	process.stderr.write = drop;
	// 静音之后崩溃信息会一起消失，必须换成结构化失败，退出码保持 1（与 Node 默认一致）。
	const onCrash = (error) => {
		const reason = `未捕获异常：${error instanceof Error ? error.message : String(error)}`;
		rawStdout(
			`${JSON.stringify({ name: '(crash)', status: 'failed', reason, exitCode: 1, details: { stack: error instanceof Error ? error.stack : null } })}\n`,
		);
		process.exit(1);
	};
	process.on('uncaughtException', onCrash);
	process.on('unhandledRejection', onCrash);
}

/**
 * 取「去掉 --json 的位置参数」。
 *
 * 有几个脚本把 argv 当路径列表用（check-server 的 roots、check-worktree-guidance 的目录），
 * 直接把 `--json` 当路径吃进去会变成「检查 0 个文件 → 绿」，必须在这里滤掉。
 */
export function gateArgs(argv = process.argv.slice(2)) {
	return argv.filter((arg) => arg !== '--json');
}

/** 把 human 归一成 { stdout, stderr }。 */
function humanText(human) {
	if (human == null) return { stdout: '', stderr: '' };
	if (typeof human === 'string') return { stdout: human, stderr: '' };
	return { stdout: human.stdout ?? '', stderr: human.stderr ?? '' };
}

function normalizeText(text) {
	if (!text) return '';
	return text.endsWith('\n') ? text : `${text}\n`;
}

/**
 * 输出门禁结果并退出。**永不返回**（返回的 Promise 不会 resolve），
 * 所以调用点之后的行不会执行 —— 提前退出（skip / 模式分支）直接 await 它即可。
 */
export async function reportGate(result = {}) {
	const { name, status, reason, exitCode, details, human } = result;

	// 契约校验：不合格一律 fail-closed，不看调用方给的退出码（否则等于默认放行）。
	const problems = [];
	if (typeof name !== 'string' || !name) problems.push('缺少 name');
	if (!GATE_STATUSES.includes(status)) {
		problems.push(`status 缺失或非法（${JSON.stringify(status ?? null)}）：只接受 ${GATE_STATUSES.join(' / ')}，不许默认 passed`);
	}
	if (!Number.isInteger(exitCode)) {
		problems.push(`exitCode 缺失或非法（${JSON.stringify(exitCode ?? null)}）：必须由调用方显式给`);
	}

	const finalStatus = problems.length ? 'failed' : status;
	const finalCode = problems.length ? 1 : exitCode;
	const payload = {
		name: typeof name === 'string' && name ? name : '(未命名)',
		status: finalStatus,
		reason: typeof reason === 'string' && reason ? reason : String(finalStatus),
		exitCode: finalCode,
		details: details ?? {},
	};
	if (problems.length) {
		// 声明过的东西留在 details 里，方便定位是谁的契约违约。
		payload.reason = `契约违约：${problems.join('；')}`;
		payload.details = { ...payload.details, contractProblems: problems, declared: { status, exitCode, reason } };
	}

	const out = humanText(human);
	if (JSON_MODE) {
		rawStdout(`${JSON.stringify(payload)}\n`);
	} else {
		if (problems.length) rawStderr(normalizeText(`[gate] ${payload.name} 契约违约：${problems.join('；')}`));
		if (out.stdout) rawStdout(normalizeText(out.stdout));
		if (out.stderr) rawStderr(normalizeText(out.stderr));
	}

	// 先把 stdout/stderr 的队列冲干净再退出：process.exit 会丢管道里没写出去的数据。
	// 兜底：exitCode 已经挂到 process.exitCode 上，哪怕回调不来，自然退出也是正确的码。
	process.exitCode = finalCode;
	await new Promise((done) => {
		const timer = setTimeout(done, 1500);
		timer.unref();
		try {
			rawStdout('', () => {
				clearTimeout(timer);
				done();
			});
		} catch {
			clearTimeout(timer);
			done();
		}
	});
	process.exit(finalCode);
}
