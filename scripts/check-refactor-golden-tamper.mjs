#!/usr/bin/env node
/**
 * 回归检查：冻结基线抓不抓得住「system prompt 改了一个字节」（反向用例）。
 *
 *   node scripts/check-refactor-golden-tamper.mjs
 *
 * 为什么需要它：`check-refactor-golden` 的红曾经被 `--record` 一按就洗掉。重录本身不是错，
 * 但必须证明两件事：① 改一个字节真的会红（基线不是摆设）；② 重录有闸门（tools / specHash /
 * omitted 变了要单独审）且理由写进 fixture。
 *
 * 做法：把当前工作树复制到临时目录（不含 .git / node_modules，node_modules 用软链），
 * 在副本里跑真的 `check-refactor-golden.mjs`，不动本工作树：
 *   ① 原样副本 → passed（证明后面的红是那一字节造成的，不是副本坏了）；
 *   ② 把 cred_use 的一条 prompt guideline 改一个字符 → failed，且问题是 systemSha；
 *   ③ 把副本 fixture 的 domain.specHash 改一个字符 → `--record --reason` 必须拒绝（真变更需单独审），
 *      并且 fixture 不能被覆盖；
 *   ④ 只改 system prompt 的副本 → `--record --reason "..."` 能重录，理由写进 fixture.history，
 *      重录后比对通过（证明闸门没把合法的文案重录也堵死）。
 *
 * 退出码：任何一项失败 → 1。
 */
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';
import { runScript } from './gate.mjs';
import { goldenDiff, specChangeProblems } from './lib/golden-record.mjs';

const tree = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-golden-tamper-'));
const fixtureRel = join('scripts', 'fixtures', 'assembly-golden.json');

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

/** 子进程用的干净环境：本机 shell 里的 PI_* 会改脚本读的目录，结果就不可比了。 */
function cleanEnv(extra = {}) {
	const env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!key.startsWith('PI_')) env[key] = value;
	}
	return { ...env, TMPDIR: '/tmp', ...extra };
}

/** 复制工作树（不带 .git / node_modules），node_modules 用软链指回真树。 */
function copyTree(tag) {
	const dest = join(sandbox, tag);
	mkdirSync(dest, { recursive: true });
	cpSync(tree, dest, {
		recursive: true,
		filter: (src) => {
			const name = src.split('/').pop();
			return name !== 'node_modules' && name !== '.git';
		},
	});
	symlinkSync(join(tree, 'node_modules'), join(dest, 'node_modules'), 'dir');
	return dest;
}

/** 跑副本里的真检查脚本。 */
function runGolden(dir, args = []) {
	return runScript(join(dir, 'scripts', 'check-refactor-golden.mjs'), args, { cwd: dir, env: cleanEnv() });
}

/* ------------------------------ ① 原样副本 → passed（红来自那一字节） */

await ok('① 原样副本 → passed（副本本身不是红的来源）', () => {
	const copy = copyTree('pristine');
	const result = runGolden(copy);
	assert(result.status === 'passed', `原样副本应该 passed，实际 ${result.status}（${result.reason}）`);
});

/* ---------------------- ② 改 system prompt 一个字节 → failed（systemSha） */

await ok('② cred_use 的 prompt 文案改一个字节 → failed，问题指向 systemSha', () => {
	const copy = copyTree('tampered');
	const file = join(copy, 'server', 'custom-tools.ts');
	const source = readFileSync(file, 'utf8');
	const needle = "'cred_use requires human approval";
	const at = source.indexOf(needle);
	assert(at >= 0, '夹具失效：找不到 cred_use 的 prompt 文案（换文案了就把夹具一起更新）');
	// 只改一个字节：human → humaN，落在 system prompt 的 guideline 里。
	const tampered = `${source.slice(0, at + needle.length - 2)}N${source.slice(at + needle.length - 1)}`;
	assert(tampered !== source, '一个字节都没改到，这条反向用例等于没写');
	writeFileSync(file, tampered, 'utf8');
	const result = runGolden(copy);
	assert(result.status === 'failed', `改了一个字节应该 failed，实际 ${result.status}（${result.reason}）`);
	const problems = JSON.stringify(result.details?.problems ?? []);
	assert(/systemSha/.test(problems), `问题必须指向 systemSha：${problems.slice(0, 400)}`);
	// 一个字节的文案改动不该动 tools / specHash / omitted（否则说明它碰的不是提示词）。
	assert(!/(specHash|omitted)/.test(problems), `不该报 tools/specHash/omitted：${problems.slice(0, 400)}`);
});

/* ------------------- ③ 真变更（specHash）→ --record 拒绝，fixture 不被覆盖 */

await ok('③ 差异里有 specHash → --record 拒绝重录，fixture 保持原样', () => {
	const copy = copyTree('spec-change');
	const fixturePath = join(copy, fixtureRel);
	const before = readFileSync(fixturePath, 'utf8');
	const fixture = JSON.parse(before);
	// 伪造一个「真变更」：把基线里的 specHash 改一个字符，比对时就会报 specHash 变了。
	fixture.cases.domain.specHash = `${fixture.cases.domain.specHash.slice(0, -1)}0`;
	writeFileSync(fixturePath, `${JSON.stringify(fixture, null, '\t')}\n`, 'utf8');
	const result = runGolden(copy, ['--record', '--reason', 'tamper 反向用例']);
	assert(result.status === 'failed', `真变更时 --record 必须拒绝，实际 ${result.status}（${result.reason}）`);
	assert(/真变更/.test(result.reason), `reason 要说清是真变更需单独审：${result.reason}`);
	const after = JSON.parse(readFileSync(fixturePath, 'utf8'));
	assert(
		after.cases.domain.specHash === fixture.cases.domain.specHash,
		'拒绝重录时 fixture 不能被覆盖（现在被写掉了）',
	);
});

/* ------------ ④ 只改文案 → --record --reason 能重录，理由进 history，随后比对通过 */

await ok('④ 只改 system prompt → --record --reason 重录成功，理由写进 history，随后比对通过', () => {
	const copy = copyTree('rerecord');
	const file = join(copy, 'server', 'custom-tools.ts');
	const source = readFileSync(file, 'utf8');
	const needle = "'cred_use requires human approval";
	const at = source.indexOf(needle);
	assert(at >= 0, '夹具失效：找不到 cred_use 的 prompt 文案');
	writeFileSync(file, `${source.slice(0, at + needle.length - 2)}N${source.slice(at + needle.length - 1)}`, 'utf8');
	const fixturePath = join(copy, fixtureRel);
	const before = JSON.parse(readFileSync(fixturePath, 'utf8'));
	const recorded = runGolden(copy, ['--record', '--reason', 'tamper 用例：确认只改了提示词文案']);
	assert(recorded.status === 'passed', `合法重录应该 passed，实际 ${recorded.status}（${recorded.reason}）`);
	const after = JSON.parse(readFileSync(fixturePath, 'utf8'));
	assert(Array.isArray(after.history) && after.history.length === (before.history?.length ?? 0) + 1, '重录必须追加一条 history');
	const entry = after.history.at(-1);
	assert(entry.reason === 'tamper 用例：确认只改了提示词文案', `history 里要有重录理由：${JSON.stringify(entry)}`);
	assert(entry.changed.length > 0 && entry.changed.every((item) => item.key === 'systemSha'), `只该记 systemSha 的变化：${JSON.stringify(entry.changed)}`);
	const recheck = runGolden(copy);
	assert(recheck.status === 'passed', `重录后比对应该通过，实际 ${recheck.status}（${recheck.reason}）`);
});

/* ------------------- ⑤ 闸门本身：specChangeProblems 只拦 tools/specHash/omitted */

await ok('⑤ specChangeProblems 只把 tools / specHash / omitted 当真变更', () => {
	const onlyPrompt = goldenDiff(
		{ domain: { tools: ['read'], systemSha: 'a', specHash: 'h', omitted: [] } },
		{ domain: { tools: ['read'], systemSha: 'b', specHash: 'h', omitted: [] } },
	);
	assert.equal(onlyPrompt.length, 1, `只该有 1 项差异：${JSON.stringify(onlyPrompt)}`);
	assert.deepEqual(specChangeProblems(onlyPrompt), [], '只改 systemSha 不该被当成真变更');
	for (const key of ['tools', 'specHash', 'omitted']) {
		const diff = goldenDiff({ domain: { [key]: 'old' } }, { domain: { [key]: 'new' } });
		assert.ok(specChangeProblems(diff).length === 1, `${key} 变了必须算真变更：${JSON.stringify(diff)}`);
	}
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) console.error(`\ngolden-tamper check: ${failures.length} 项失败`);
const okLine = `golden-tamper check: ok (${passed}/${passed})`;
if (!failures.length) console.log(`\n${okLine}`);

await reportGate({
	name: 'check-refactor-golden-tamper',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : okLine,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : okLine },
});
