#!/usr/bin/env node
/**
 * 回归检查：P3 显式清单后 adhoc 旧写法彻底退场（不再读写 adhoc 字段，旧文件由迁移脚本丢弃）。
 *
 *   node scripts/check-hub-adhoc.mjs
 *
 * 守住的边界：
 *  - 新计划没有 adhoc / adhocReason / template / v 字段，传旧入参也不落盘；
 *  - 带 adhoc 标记的旧 plan.json 不被新代码加载（拒绝旧格式，提示迁移）；
 *  - `migrate-hub-minimal-plans.mjs` 把带 adhoc 的旧计划迁移成显式清单、丢弃标记后能读；
 *  - server/** 里 `adhoc` 只剩 plan-format 的旧格式拒绝标记（没有写入 / 读兼容路径）。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-adhoc-'));
const hubDir = join(sandbox, 'hub');
const plansDir = join(hubDir, 'plans');
mkdirSync(plansDir, { recursive: true });
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DIR = hubDir;

const planStore = await import(join(root, 'server/hub/plan-store.ts'));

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

await ok('新计划没有 adhoc / adhocReason / template 字段（旧入参被忽略，不落盘）', async () => {
	const fresh = await planStore.createPlan({ goal: '正常计划', delivery: 'shared' });
	assert.equal('adhoc' in fresh, false);
	assert.equal('adhocReason' in fresh, false);
	const file = join(plansDir, fresh.id, 'plan.json');
	const raw = JSON.parse(readFileSync(file, 'utf8'));
	for (const field of ['adhoc', 'adhocReason', 'template', 'v']) assert.equal(field in raw, false, `不应有 ${field}`);
	const ignored = await planStore.createPlan({
		goal: '带旧入参的新计划',
		delivery: 'shared',
		adhoc: true,
		adhocReason: '老代码还在传',
	});
	const ignoredRaw = JSON.parse(readFileSync(join(plansDir, ignored.id, 'plan.json'), 'utf8'));
	assert.equal('adhoc' in ignoredRaw, false, '旧入参不落盘');
});

await ok('带 adhoc 标记的旧 plan.json 不被加载；迁移脚本丢弃标记后可读', async () => {
	const id = 'p-old-adhoc';
	const dir = join(plansDir, id);
	mkdirSync(dir, { recursive: true });
	const legacy = {
		v: 1,
		id,
		parentSessionId: 'web-main',
		goal: '退役前的 adhoc 计划',
		delivery: 'shared',
		parentPlanId: null,
		parentStepId: null,
		rootPlanId: id,
		createdAt: 1_000,
		updatedAt: 1_000,
		createdBy: { sessionId: 'web-main', taskId: null, agent: 'main' },
		context: null,
		template: 'adhoc',
		rev: 1,
		nudgeAt: null,
		adhoc: true,
		adhocReason: 'hub_spawn 没给 planId，服务补的归属',
		steps: [{ id: 'task', kind: 'develop', title: '开发（ad-hoc 派活）', owner: 'worker', dependsOn: [], criteria: [], verify: '', note: '' }],
	};
	writeFileSync(join(dir, 'plan.json'), `${JSON.stringify(legacy, null, 2)}\n`, 'utf8');
	writeFileSync(join(dir, 'judgments.jsonl'), '', 'utf8');
	await planStore.reloadPlans();
	assert.equal(await planStore.getPlan(id), undefined, '带 adhoc 的旧格式不加载');

	const childEnv = { ...process.env, PI_RUNTIME_DIR: sandbox, PI_HUB_DIR: hubDir };
	const dry = execFileSync(process.execPath, [join(root, 'scripts/migrate-hub-minimal-plans.mjs'), '--runtime', sandbox, '--plan', id], {
		encoding: 'utf8',
		env: childEnv,
	});
	assert.match(dry, /dry-run：没有写盘/, dry);
	assert.equal(await planStore.getPlan(id), undefined, 'dry-run 不写盘');
	execFileSync(process.execPath, [join(root, 'scripts/migrate-hub-minimal-plans.mjs'), '--runtime', sandbox, '--plan', id, '--yes'], {
		encoding: 'utf8',
		env: childEnv,
	});
	await planStore.reloadPlans();
	const migrated = await planStore.getPlan(id);
	assert.ok(migrated, '迁移后能读');
	assert.equal('adhoc' in migrated, false);
	assert.equal('template' in migrated, false);
	assert.equal(migrated.steps.length, 1);
	assert.equal(migrated.steps[0].id, 'task');
});

await ok('server/** 里不再有 adhoc 写入 / 读兼容（只剩旧格式拒绝标记）', () => {
	let output = '';
	try {
		output = execFileSync('grep', ['-rn', 'adhoc', 'server/'], { cwd: root, encoding: 'utf8' });
	} catch (error) {
		if (error?.status !== 1) throw error;
		output = '';
	}
	const hits = output.split('\n').filter(Boolean);
	const allowed = [/^server\/hub\/plan-format\.ts:\d+:\s*'adhoc',$/];
	const bad = hits.filter((line) => !allowed.some((pattern) => pattern.test(line)));
	assert.deepEqual(bad, [], `adhoc 只允许出现在旧格式拒绝标记里：\n${bad.join('\n')}`);
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-adhoc',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
