#!/usr/bin/env node
/**
 * 回归检查：共享提示词段的落盘、注册与边界。
 *
 *   node scripts/check-shared-sections.mjs
 *
 * 为什么需要它：共享段正文不在 CARD 里，改一次会影响所有勾选它的 agent。
 * 名字校验（内置段 / worktree / preamble）、读写回滚、删除后的注册表清理，
 * 任何一处松了都会变成「预览有、真会话没有」或者「删了还在提示词里」。
 *
 * 退出码：任何断言失败 → 1。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-shared-sections-'));
const file = join(sandbox, 'prompt-sections.json');
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_PROMPT_SECTIONS_FILE = file;

// 预置一份文件：一个合法段 + 三个应该被跳过的脏条目。
writeFileSync(
	file,
	JSON.stringify({
		version: 1,
		sections: {
			seed: '初始共享正文',
			docs: '内置段名不能占用',
			BROKEN: '大写段名',
			empty: '   ',
		},
	}),
	'utf8',
);

const shared = await import(join(root, 'server/shared-sections.ts'));
const { SECTIONS } = await import(join(root, 'server/agent/spec.ts'));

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
async function rejectionCode(fn, code) {
	try {
		await fn();
	} catch (error) {
		assert.equal(error?.code, code, `期望 ${code}，实际 ${error?.code ?? error?.message}`);
		return;
	}
	throw new Error(`期望抛 ${code}，实际成功`);
}

await ok('启动读盘：坏条目跳过，合法段注册进 SECTIONS', async () => {
	await shared.initSharedSections();
	const list = shared.listSharedSections();
	assert.deepEqual(list.map((item) => item.name), ['seed']);
	assert.equal(list[0].text, '初始共享正文');
	assert.equal(SECTIONS.seed?.({}), '初始共享正文');
});

await ok('新增：落盘 version=1，注册表立刻可用', async () => {
	await shared.saveSharedSection('new-one', '新共享正文');
	const raw = JSON.parse(readFileSync(file, 'utf8'));
	assert.equal(raw.version, 1);
	assert.equal(raw.sections['new-one'], '新共享正文');
	assert.equal(SECTIONS['new-one']?.({}), '新共享正文');
	assert.equal(shared.isSharedSectionName('new-one'), true);
});

await ok('覆盖：上一版留 .bak', async () => {
	await shared.saveSharedSection('new-one', '改过的正文');
	const backup = readFileSync(`${file}.bak`, 'utf8');
	assert.ok(backup.includes('新共享正文'), '.bak 里应是上一版');
	assert.equal(SECTIONS['new-one']?.({}), '改过的正文');
});

await ok('名字边界：内置段 / 会话事实段 / preamble / 大写都拒绝', async () => {
	await rejectionCode(() => shared.saveSharedSection('docs', 'x'), 'E_NAME');
	await rejectionCode(() => shared.saveSharedSection('worktree', 'x'), 'E_NAME');
	await rejectionCode(() => shared.saveSharedSection('preamble', 'x'), 'E_NAME');
	await rejectionCode(() => shared.saveSharedSection('Bad_Name', 'x'), 'E_NAME');
});

await ok('正文边界：空正文 / 超长拒绝，且不污染注册表', async () => {
	await rejectionCode(() => shared.saveSharedSection('blank', '   '), 'E_EMPTY');
	await rejectionCode(
		() => shared.saveSharedSection('huge', 'x'.repeat(shared.SHARED_SECTION_MAX + 1)),
		'E_LONG',
	);
	assert.equal(shared.isSharedSectionName('blank'), false);
	assert.equal(shared.isSharedSectionName('huge'), false);
});

await ok('删除：注册表同步清掉', async () => {
	await shared.deleteSharedSection('seed');
	assert.equal(shared.isSharedSectionName('seed'), false);
	assert.equal(SECTIONS.seed, undefined);
	await rejectionCode(() => shared.deleteSharedSection('seed'), 'E_NOT_FOUND');
});

if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}
rmSync(sandbox, { recursive: true, force: true });

await reportGate({
	name: 'check-shared-sections',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
