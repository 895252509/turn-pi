#!/usr/bin/env node
/**
 * 回归检查：岗位记忆的「自演进」版本历史入口已按 hub 最小核心（docs/plan_hub-minimal.md §D.2/§H）
 * 从 Web UI 彻底删除。
 *
 *   node scripts/check-web-memory-history.mjs
 *
 * 断言（每条都能单独红）：
 *   ① `MemoryHistoryTree.tsx` / `memory-history.ts` 已不存在；
 *   ② web/src 里不再引用版本树 / 历史 / 回滚 / 清空入口（含 `/memory/history`、`/memory/rollback`、
 *      `MemoryHistoryTree`、`clearMemory` 等符号），也不再提 `journal` 作为记忆账本；
 *   ③ `AgentsView.tsx` 仍保留 MEMORY.md 编辑保存入口（`/api/agents/memory`），删的只是版本历史；
 *   ④ `types.ts` 不再声明版本树 / 回滚响应类型。
 *
 * 退出码：断言失败 → 1。
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const read = (relative) => readFileSync(join(root, relative), 'utf8');
const exists = (relative) => existsSync(join(root, relative));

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

await ok('① MemoryHistoryTree / memory-history.ts 已删除', () => {
	assert.equal(exists('web/src/components/agents/MemoryHistoryTree.tsx'), false, 'MemoryHistoryTree.tsx 不该还在');
	assert.equal(exists('web/src/lib/memory-history.ts'), false, 'memory-history.ts 不该还在');
});

await ok('② web/src 不再引用记忆版本历史 / 回滚 / 清空入口', () => {
	const hits = [];
	const banned = [
		/MemoryHistoryTree/,
		/memory-history/,
		/\/memory\/history/,
		/\/memory\/rollback/,
		/\bclearMemory\b/,
		/\brollbackMemory/,
		/\bAgentMemoryHistory\b/,
		/\bAgentMemoryVersion\b/,
		/\bAgentMemoryRollback\b/,
	];
	const walk = (dir) => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (/\.(ts|tsx|css)$/.test(name)) {
				const relative = path.replace(`${root}/`, '');
				const code = readFileSync(path, 'utf8')
					.split('\n')
					.filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
					.join('\n');
				for (const re of banned) if (re.test(code)) hits.push(`${relative}: ${re}`);
			}
		}
	};
	walk(join(root, 'web/src'));
	assert.deepEqual(hits, [], `还有记忆版本历史 / 回滚 / 清空的残留引用：${hits.join('；')}`);
});

await ok('③ AgentsView 仍保留 MEMORY.md 编辑保存（只删版本历史入口）', () => {
	const view = read('web/src/components/AgentsView.tsx');
	assert.match(view, /\/api\/agents\/memory/, 'MEMORY.md 保存仍走 /api/agents/memory');
	assert.match(view, /saveMemory/, '保存入口仍存在');
	assert.match(view, /agents-memory-textarea/, '记忆编辑框仍存在');
	assert.match(view, /最近经验/, 'experience 账本只读视图文案同步新模型');
	assert.doesNotMatch(view, /journal/, '不再把 experience 叫 journal');
});

await ok('④ types.ts 不再声明记忆版本树 / 回滚响应类型', () => {
	const types = read('web/src/lib/types.ts');
	for (const name of ['AgentMemoryVersion', 'AgentMemoryHistory', 'AgentMemoryVersionBody', 'AgentMemoryRollback']) {
		assert.equal(new RegExp(`\\b${name}\\b`).test(types), false, `types.ts 不该再声明 ${name}`);
	}
});

if (failures.length) console.error(`\n${failures.length} 项失败，${passed} 项通过`);

await reportGate({
	name: 'check-web-memory-history',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length
		? `${failures.length} 项失败：${failures.join('；')}`
		: `全部通过（${passed} 项）：MemoryHistoryTree / memory-history / rollback / clear 入口已删，MEMORY.md 编辑保留`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `全部通过（${passed} 项）` },
});
process.exitCode = failures.length ? 1 : 0;
