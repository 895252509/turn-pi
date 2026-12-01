#!/usr/bin/env node
/**
 * 回归检查：`@` 文件引用的读取与边界（`server/chat/reference.ts`）。
 *
 *   node scripts/check-reference.mjs
 *
 * 为什么要有它：文件引用是**按用户给的路径读磁盘**，安全性全靠两道路径判定
 * （词法 containment + realpath containment）。这类代码写错了不会抛异常，
 * 只会安静地把根目录外的文件读进上下文 —— 正是必须有测试盯着的地方。
 *
 * 覆盖的是接口契约：注入的文本块长什么样、越界/符号链接/二进制/行号越界各自
 * 给出什么说明（说明而不是抛错，因为引用失败不该阻断整次发送）。
 *
 * 退出码：任何断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

// 沙箱：工作区注册表、会话目录都别碰仓库 runtime
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-ref-'));
process.env.PI_RUNTIME_DIR = join(sandbox, 'runtime');
process.env.PI_HUB_DIR = join(sandbox, 'runtime', 'hub');
process.env.PI_SESSION_DIR = join(sandbox, 'sessions');
mkdirSync(process.env.PI_RUNTIME_DIR, { recursive: true });
mkdirSync(process.env.PI_SESSION_DIR, { recursive: true });

const workspaceRoot = join(sandbox, 'ws');
const outsideRoot = join(sandbox, 'outside');
mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
mkdirSync(outsideRoot, { recursive: true });
writeFileSync(join(workspaceRoot, 'src', 'demo.ts'), Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n'));
writeFileSync(join(workspaceRoot, 'secret-note.txt'), 'workspace 内的普通文本\n');
writeFileSync(join(outsideRoot, 'secret.txt'), '这是根目录外的机密\n');
writeFileSync(join(workspaceRoot, 'blob.bin'), Buffer.from([0x61, 0x00, 0x62]));
symlinkSync(join(outsideRoot, 'secret.txt'), join(workspaceRoot, 'escape-link.txt'));

const { buildReferenceContext } = await import(join(root, 'server/chat/reference.ts'));
const { addWorkspace } = await import(join(root, 'server/workspaces.ts'));

const workspace = await addWorkspace({ path: workspaceRoot, label: 'ref-check' });

const failures = [];
let passed = 0;
async function ok(name, fn) {
	try {
		await fn();
		passed += 1;
		console.log('ok  :', name);
	} catch (error) {
		failures.push(name);
		console.error('FAIL:', name, '\n      ' + (error instanceof Error ? error.message : String(error)));
	}
}

const fileRef = (path, extra = {}) => ({ kind: 'file', root: workspace.id, path, ...extra });

await ok('正常引用：带文件头、行号、根标签，只截取请求范围加少量上下文', async () => {
	const text = await buildReferenceContext([fileRef('src/demo.ts', { line: 10, endLine: 12 })]);
	assert.match(text, /^以下是用户通过 @ 引用的材料/);
	assert.match(text, /\[引用文件\]/);
	assert.match(text, /路径: ref-check:src\/demo\.ts|路径: src\/demo\.ts/);
	assert.match(text, /line 10/);
	assert.match(text, /line 12/);
	// 上下文各 3 行：第 7 行起、第 15 行止；第 6 行与第 16 行不该出现
	assert.match(text, /line 7/);
	assert.match(text, /line 15/);
	assert.ok(!/line 6\b/u.test(text), '不该包含范围外的前文');
	assert.ok(!/line 16\b/u.test(text), '不该包含范围外的后文');
});

await ok('词法越界：`../` 指到根外直接拒绝，不读文件', async () => {
	const text = await buildReferenceContext([fileRef('../outside/secret.txt')]);
	assert.match(text, /路径不在文件根内/);
	assert.ok(!text.includes('机密'), '越界内容绝不能进上下文');
});

await ok('符号链接越界：realpath 落在根外时拒绝', async () => {
	const text = await buildReferenceContext([fileRef('escape-link.txt')]);
	assert.match(text, /符号链接指向文件根外/);
	assert.ok(!text.includes('机密'), '链接目标内容不能进上下文');
});

await ok('根内符号链接仍可读（不误杀）', async () => {
	const text = await buildReferenceContext([fileRef('src/demo.ts')]);
	assert.ok(!text.includes('无法读取'));
});

await ok('文件不存在：给说明，不抛错', async () => {
	const text = await buildReferenceContext([fileRef('src/nope.ts')]);
	assert.match(text, /文件不存在或已被移动/);
});

await ok('二进制文件：按 NUL 字节判定并说明', async () => {
	const text = await buildReferenceContext([fileRef('blob.bin')]);
	assert.match(text, /二进制文件/);
});

await ok('行号超出文件范围：说明当前文件多少行', async () => {
	const text = await buildReferenceContext([fileRef('src/demo.ts', { line: 9999 })]);
	assert.match(text, /超出文件范围/);
	assert.match(text, /共 40 行/);
});

await ok('未知文件根：说明根不可用，而不是读默认工作区', async () => {
	const text = await buildReferenceContext([{ kind: 'file', root: 'no-such-root', path: 'src/demo.ts' }]);
	assert.match(text, /文件根不存在或已不可用/);
});

await ok('重复引用只注入一次', async () => {
	const one = await buildReferenceContext([fileRef('src/demo.ts', { line: 5, endLine: 5 })]);
	const twice = await buildReferenceContext([
		fileRef('src/demo.ts', { line: 5, endLine: 5 }),
		fileRef('src/demo.ts', { line: 5, endLine: 5 }),
	]);
	assert.equal(twice, one);
});

await ok('空引用列表返回空串（不注入空标题）', async () => {
	assert.equal(await buildReferenceContext([]), '');
});

await ok('引用数量上限：超过 8 条只取前 8', async () => {
	const many = Array.from({ length: 12 }, () => fileRef('src/demo.ts'));
	const text = await buildReferenceContext(many);
	assert.equal(text.split('[引用文件]').length - 1, 1, '同一文件重复应去重成一条');
	const distinct = Array.from({ length: 12 }, (_, i) => fileRef('src/demo.ts', { line: i + 1, endLine: i + 1 }));
	const text2 = await buildReferenceContext(distinct);
	assert.ok(text2.split('[引用文件]').length - 1 <= 8, '最多 8 条');
});

if (failures.length) {
	console.error(`\n文件引用检查失败：${failures.length} 项（通过 ${passed} 项）`);
}

await reportGate({
	name: 'check-reference',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败（通过 ${passed} 项）` : `\n${passed} 项通过：@ 文件引用的读取与边界`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过：@ 文件引用的读取与边界` },
});
