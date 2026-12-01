#!/usr/bin/env node
/**
 * 回归检查：证据机检的路径白名单（运行目录）。
 *
 *   node scripts/check-hub-evidence-roots.mjs
 *
 * 实跑里 `/runtime`、`/sessions` 是 bind mount，不在 worktree / 工作区里；以前证据一律要求落在
 * root 内，跨挂载任务的证据必然报「跑出了工作区」，warning 成了背景噪音。现在放宽到
 * 「root 内 **或** 允许的运行目录内」（`PI_HUB_EVIDENCE_ROOTS`，冒号/逗号分隔，缺省 `/runtime`、`/sessions`）。
 *
 * 锁四件事：
 *   1. root 内文件照常通过；
 *   2. 白名单里的运行目录内文件不报「跑出了工作区」；
 *   3. 完全无关的路径仍然报（且文案能跟配置缺失区分开）；
 *   4. 未设 env 时缺省包含 `/runtime`、`/sessions`；放宽路径不放宽普通文件/行号/contains 检查。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-evroots-'));
const ws = join(dir, 'ws');
// 造一个「运行目录」：它像 bind mount 一样在工作区之外。
const runDir = join(dir, 'runtime-mount');
const strayDir = join(dir, 'stray');

process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
process.env.PI_HUB_DIR = join(dir, 'hub');
process.env.PI_MCP = '0';
delete process.env.PI_HUB_EVIDENCE_ROOTS;
for (const path of [ws, runDir, strayDir, process.env.PI_RUNTIME_DIR]) mkdirSync(path, { recursive: true });

const hubContracts = await import(join(root, 'server/hub/contracts.ts'));
const hubClosing = await import(join(root, 'server/hub/closing.ts'));
const hubStore = await import(join(root, 'server/hub/task-store.ts'));

hubContracts.initHub({
	registry: {
		start: async () => ({}),
		open: async () => ({}),
		find: () => undefined,
	},
	wire() {},
	readCard: async () => undefined,
	listCards: async () => [],
	forkCard: async () => undefined,
	countAgents: async () => 1,
	workspaceInfo: () => ({ id: 'ws', kind: 'git', readonly: false, root: ws }),
	isWriteTool: () => false,
	isApprovalPending: () => false,
	emit() {},
});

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

/** 真开一个任务再跑 evidenceStep：失败路径会 patchTask 写 warning，任务必须真的存在。 */
async function runEvidence(evidence) {
	const task = await hubStore.createTask({ goal: '证据路径', agent: 'agent-evidence', parent: { sessionId: 's-evidence' } });
	await hubStore.transition(task.id, 'running', { sessionId: 's-evidence' });
	await hubStore.patchTask(task.id, {
		result: { outcome: 'done', did: 'd', how: 'h', pitfalls: [], tools: [], evidence },
	});
	const current = await hubStore.getTask(task.id);
	return hubClosing.evidenceStep.run({ task: current, step: 'evidence', data: {}, setData: async () => {} });
}

writeFileSync(join(ws, 'a.ts'), 'export const PORT = 8080;\n', 'utf8');
writeFileSync(join(runDir, 'session.jsonl'), '{"type":"turn"}\n', 'utf8');
writeFileSync(join(strayDir, 'elsewhere.txt'), '无关注释\n', 'utf8');

await ok('root 内文件 → 通过', async () => {
	const out = await runEvidence([{ kind: 'file', ref: 'a.ts:1', line: 1, contains: 'PORT' }]);
	assert.equal(out.kind, 'done');
	assert.equal(out.data.evidence, '1 条通过');
	assert.equal(out.data.warning ?? null, null, 'root 内不该有任何警告');
});

await ok('白名单运行目录内文件（env 指定）→ 不报「跑出了工作区」', async () => {
	process.env.PI_HUB_EVIDENCE_ROOTS = `${runDir},${join(dir, 'other-mount')}`;
	try {
		const out = await runEvidence([{ kind: 'file', ref: `${join(runDir, 'session.jsonl')}:1`, line: 1, contains: 'turn' }]);
		assert.equal(out.kind, 'done');
		assert.equal(out.data.evidence, '1 条通过', `运行目录里的文件该通过，实际：${JSON.stringify(out.data)}`);
		assert.equal(out.data.warning ?? null, null);
	} finally {
		delete process.env.PI_HUB_EVIDENCE_ROOTS;
	}
});

await ok('完全无关的路径 → 仍然报，且文案点明「也不在允许的运行目录内」', async () => {
	// strayDir 不在 root、也不在白名单（env 已删，缺省只有 /runtime 与 /sessions）。
	const out = await runEvidence([{ kind: 'file', ref: `${join(strayDir, 'elsewhere.txt')}:1`, line: 1, contains: '无关注释' }]);
	assert.equal(out.kind, 'done');
	assert.match(String(out.data.warning ?? ''), /跑出了工作区（也不在允许的运行目录内）/);
});

await ok('未设 env 时缺省包含 /runtime、/sessions', async () => {
	delete process.env.PI_HUB_EVIDENCE_ROOTS;
	for (const path of ['/runtime/__no_such_evidence__.ts', '/sessions/__no_such_evidence__.jsonl']) {
		const out = await runEvidence([{ kind: 'file', ref: `${path}:1`, line: 1 }]);
		const warning = String(out.data.warning ?? '');
		assert.ok(warning, `${path} 该走到后续检查（文件不存在）而不是路径白名单`);
		assert.doesNotMatch(warning, /跑出了工作区/, `${path} 属于缺省白名单，不该报路径越界：${warning}`);
		assert.match(warning, /文件不存在/, `${path} 该按普通文件检查报缺失：${warning}`);
	}
});

await ok('放宽路径不放宽其余检查：白名单目录里的行号/contains 照样卡', async () => {
	process.env.PI_HUB_EVIDENCE_ROOTS = runDir;
	try {
		const bad = await runEvidence([{ kind: 'file', ref: `${join(runDir, 'session.jsonl')}:99`, line: 99, contains: 'turn' }]);
		const warning = String(bad.data.warning ?? '');
		assert.match(warning, /行号超出范围/, `白名单只放宽路径，行号检查照旧：${warning}`);
		assert.doesNotMatch(warning, /跑出了工作区/);

		const wrong = await runEvidence([
			{ kind: 'file', ref: `${join(runDir, 'session.jsonl')}:1`, line: 1, contains: '不存在的关键词' },
		]);
		assert.match(String(wrong.data.warning ?? ''), /那一行没有/, 'contains 检查照旧');
	} finally {
		delete process.env.PI_HUB_EVIDENCE_ROOTS;
	}
});

rmSync(dir, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败，${passed} 项通过`);
}

await reportGate({
	name: 'check-hub-evidence-roots',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败，${passed} 项通过` : `\n全部通过（${passed} 项）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n全部通过（${passed} 项）` },
});
