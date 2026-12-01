#!/usr/bin/env node
/**
 * 回归检查：凭据的审批策略开关（ask / auto-read / auto）。
 *
 *   node scripts/check-credential-policy.mjs
 *
 * 为什么要它：`auto` 等于把审批这道闸门关掉。它是配置里的一次点击，行为却横跨
 * 「要不要前端在线 → 要不要弹审批 → 租约能不能写 → 审计记什么」四处，任何一处
 * 写错都表现为「以前要审批，现在不要了」，而且很难靠看代码发现。
 *
 * 锁五件事：
 *   1. policy=auto：没有前端在线也能拿租约，decision=auto，可写（readOnly=false）；
 *   2. policy=auto-read + 只读 scope：免审批、readOnly=true；
 *   3. policy=auto-read + 写 scope：仍然 403（逼近回审批路径）；
 *   4. policy=ask：没有前端在线 → 403，不会静默放行；
 *   5. 审计里留下 decision 记录（auto / auto-read / deny），事后能回看是谁放开的。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'turnpi-cred-policy-'));
// 必须早于 import：凭据的路径常量是模块级求值。
process.env.PI_RUNTIME_DIR = dir;
process.env.PI_CREDENTIALS_FILE = join(dir, 'credentials.json');
process.env.PI_CREDENTIAL_KEY_FILE = join(dir, 'credentials.key');
process.env.PI_CREDENTIAL_AUDIT = join(dir, 'credential-audit.jsonl');
process.env.PI_CREDENTIAL_AUDIT_MAX = String(1024 * 1024);

const cred = await import(join(root, 'server/credentials.ts'));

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

// 刻意让「前端不在线」：这正是 auto 要解决的场景（CLI / 后台班次）。
cred.setApprovalOnlineProbe(() => false);
await cred.initCredentials();

function card(name, policy, scopes) {
	return {
		name,
		kind: 'bearer',
		tier: 'scoped',
		baseUrl: 'https://git.example.com',
		allowedHosts: ['git.example.com'],
		allowedMethods: ['GET', 'POST', 'DELETE'],
		scopes,
		policy,
		secret: `token-${name}`,
	};
}

await cred.saveCredential(card('policy-auto', 'auto', ['gitea:git:write', 'gitea:issue:read']));
await cred.saveCredential(card('policy-read', 'auto-read', ['gitea:issue:read', 'gitea:issue:write']));
await cred.saveCredential(card('policy-ask', 'ask', ['gitea:issue:read']));

function use(name, scope, sessionId) {
	return cred.authorizeCredentialUse({
		name,
		reason: '回归检查',
		sessionId,
		chatId: `${sessionId}-chat`,
		scope: [scope],
	});
}

await ok('policy=auto：没有前端在线也能拿租约，可写、decision=auto', async () => {
	const result = await use('policy-auto', 'gitea:git:write', 's-auto');
	const lease = cred.getLease(result.lease);
	assert.ok(lease, '要真的有租约');
	assert.equal(lease.decision, 'auto');
	assert.equal(lease.readOnly, false, 'auto 不该被当成只读租约');
	assert.ok(lease.expiresAt !== null, 'auto 是有 TTL 的租约，不是永久会话授权');
	assert.ok(result.git?.helper, 'git scope 要给 helper 用法');
});

await ok('policy=auto-read + 只读 scope：免审批但只读', async () => {
	const result = await use('policy-read', 'gitea:issue:read', 's-read');
	const lease = cred.getLease(result.lease);
	assert.ok(lease);
	assert.equal(lease.decision, 'auto-read');
	assert.equal(lease.readOnly, true);
});

await ok('policy=auto-read + 写 scope：仍然要审批（没前端在线就 403）', async () => {
	await assert.rejects(() => use('policy-read', 'gitea:issue:write', 's-read-write'), /没有前端在线/);
});

await ok('policy=ask：没有前端在线 → 403，不会静默放行', async () => {
	await assert.rejects(() => use('policy-ask', 'gitea:issue:read', 's-ask'), /没有前端在线/);
});

await ok('审计：免审批路径也留下 decision 记录', async () => {
	// 审计是排队异步写的（appendAudit 不等），这里等它落盘再断言。
	let audit = [];
	for (let attempt = 0; attempt < 50; attempt += 1) {
		audit = await cred.readAudit(200);
		if (audit.length >= 3) break;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	assert.ok(audit.some((entry) => entry.credential === 'policy-auto' && entry.decision === 'auto'));
	assert.ok(audit.some((entry) => entry.credential === 'policy-read' && entry.decision === 'auto-read'));
	assert.ok(audit.some((entry) => entry.credential === 'policy-ask' && entry.decision === 'deny'));
});

await ok('策略解析：未知值落回 ask（不会被配置里的错字放开）', () => {
	assert.equal(cred.parsePolicy('auto'), 'auto');
	assert.equal(cred.parsePolicy('auto-read'), 'auto-read');
	assert.equal(cred.parsePolicy('auto-all'), 'ask');
	assert.equal(cred.parsePolicy(undefined), 'ask');
});

if (failures.length) {
	console.error(`credential-policy check: ${failures.length} 项失败`);
}

await reportGate({
	name: 'check-credential-policy',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `credential-policy check: ok (${passed}/${passed})`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `credential-policy check: ok (${passed}/${passed})` },
});
