#!/usr/bin/env node
/**
 * 回归检查：决策请求的存储与状态机（`server/hub/decisions.ts`）。
 *
 *   node scripts/check-hub-decisions.mjs
 *
 * 为什么要它：决策是「一问一答」，答案要走 ACL、要能被转发。这些是纯逻辑（落盘 + 校验），
 * 错了就是「替用户拍板」或者「答案丢了」，所以放离线检查。
 *
 * P2b 语义：
 *  - 决策只留 `pending / answered / cleared`（删 deferred/expired/stale）；
 *  - 删 expiresAt 自动答、defer、optionIds 收窄、retract；
 *  - `defaultOptionId` 只是推荐（ask 校验选项存在；forward 可带且必须是原问题已有 option id）；
 *  - 只有 `parent` / `user` 两个去向。
 *
 * 退出码：任何断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-decisions-'));
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_HUB_DECISIONS_DIR = join(sandbox, 'hub', 'decisions');

const decisions = await import(join(root, 'server/hub/decisions.ts'));

const failures = [];
let passed = 0;
async function ok(name, fn) {
	try {
		await fn();
		passed += 1;
		console.log('ok  :', name);
	} catch (error) {
		failures.push({ name, error });
		console.error('FAIL:', name);
		console.error('     ', error instanceof Error ? error.message : String(error));
	}
}

const worker = { sessionId: 's-worker', taskId: 't-1', agent: 'agent-ci', depth: 2, parentSessionId: 's-parent' };
const parent = { sessionId: 's-parent', taskId: null, agent: 'main', depth: 1 };

await ok('批量是信封：一题一条 request，共享 batchId；不再落 expiresAt', async () => {
	const { batchId, requests } = await decisions.askBatch(
		{
			to: 'parent',
			questions: [
				{ question: '用哪个分支？', options: [{ id: 'main', label: 'main' }, { id: 'dev', label: 'dev' }] },
				{ question: '提交信息写什么？' },
			],
		},
		worker,
	);
	assert.equal(requests.length, 2);
	assert.equal(requests[0].batchId, batchId);
	assert.notEqual(requests[0].id, requests[1].id, '每題自己的 id');
	assert.equal(requests[0].toSessionId, 's-parent', 'to=parent 解析成派活者会话');
	assert.equal('expiresAt' in requests[0], false, 'expiresAt 已删，不落盘');
	assert.equal((await decisions.getRequest(requests[0].id)).question, '用哪个分支？', '要真的落盘');
});

await ok('校验：题数 / 选项数 / 默认值 / 空选项 label / 密钥', async () => {
	const five = Array.from({ length: 5 }, (_, index) => ({ question: `q${index}` }));
	await assert.rejects(() => decisions.askBatch({ questions: five }, worker), (error) => error.code === 'E_QUESTION');
	await assert.rejects(() => decisions.askBatch({ questions: [] }, worker), (error) => error.code === 'E_QUESTION');
	const manyOptions = {
		question: '选一个',
		options: Array.from({ length: 7 }, (_, index) => ({ label: `o${index}` })),
	};
	await assert.rejects(() => decisions.askBatch({ questions: [manyOptions] }, worker), (error) => error.code === 'E_OPTION');
	await assert.rejects(
		() => decisions.askBatch({ questions: [{ question: 'q', options: [{ id: 'a', label: 'A' }], defaultOptionId: 'zzz' }] }, worker),
		(error) => error.code === 'E_OPTION',
	);
	await assert.rejects(
		() => decisions.askBatch({ questions: [{ question: 'q', options: [{ id: 'a', label: '' }] }] }, worker),
		(error) => error.code === 'E_OPTION',
	);
	await assert.rejects(
		() => decisions.askBatch({ questions: [{ question: 'token 是 sk-abcdefghijklmnopqrstuvwx 怎么用' }] }, worker),
		(error) => error.code === 'E_SECRET',
	);
});

await ok('路由：to 只留 parent / user；没有派活者的会话只能问用户', async () => {
	await assert.rejects(() => decisions.askBatch({ questions: [{ question: 'q' }] }, parent), (error) => error.code === 'E_NO_PARENT');
	const { requests } = await decisions.askBatch({ to: 'user', questions: [{ question: 'q' }] }, parent);
	assert.equal(requests[0].to, 'user');
	assert.equal(requests[0].toSessionId, null);
	// 旧的 session:<id> 去向已删：落到 parent/user，不再认 session 前缀。
	const legacy = await decisions.askBatch({ to: 'session:s-x', questions: [{ question: 'q' }] }, worker);
	assert.equal(legacy.requests[0].to, 'parent');
});

await ok('回答：选项回显、文字永不改写、textBy 留出处', async () => {
	const { requests } = await decisions.askBatch(
		{ to: 'parent', questions: [{ question: '走哪条？', options: [{ id: 'ff', label: 'fast-forward' }, { id: 'merge', label: 'merge' }] }] },
		worker,
	);
	const [request] = requests;
	const answered = await decisions.answerRequest(
		request.id,
		{ optionIds: ['merge'], text: '  只在这个仓库用 merge，别动别的项目  ' },
		{ sessionId: 's-parent', kind: 'agent' },
	);
	assert.equal(answered.status, 'answered');
	assert.deepEqual(answered.answer.optionIds, ['merge']);
	assert.equal(answered.answer.text, '只在这个仓库用 merge，别动别的项目', '要 trim，但不能摘要/改写');
	assert.equal(answered.answer.textBy, 'agent');
	assert.equal(answered.answeredBy.kind, 'agent');
});

await ok('ACL：只有 to 指向的会话能答；问用户的三方不能代答', async () => {
	const { requests } = await decisions.askBatch({ to: 'parent', questions: [{ question: 'q' }] }, worker);
	await assert.rejects(
		() => decisions.answerRequest(requests[0].id, { text: '我替你答' }, { sessionId: 's-other', kind: 'agent' }),
		(error) => error.code === 'E_FORBIDDEN',
	);
	const userAsk = await decisions.askBatch({ to: 'user', questions: [{ question: 'q' }] }, worker);
	await assert.rejects(
		() => decisions.answerRequest(userAsk.requests[0].id, { text: '代答' }, { sessionId: 's-parent', kind: 'agent' }),
		(error) => error.code === 'E_FORBIDDEN',
	);
	const byUser = await decisions.answerRequest(userAsk.requests[0].id, { text: '用户自己答' }, { sessionId: 'web', kind: 'user' });
	assert.equal(byUser.answer.textBy, 'user');
});

await ok('回答有效性：空答案无效（没有 defer）、单选不能给两个、未知选项拒绝', async () => {
	const { requests } = await decisions.askBatch(
		{ to: 'parent', questions: [{ question: 'q', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }] },
		worker,
	);
	const id = requests[0].id;
	await assert.rejects(() => decisions.answerRequest(id, {}, { sessionId: 's-parent', kind: 'agent' }), (error) => error.code === 'E_ANSWER');
	await assert.rejects(
		() => decisions.answerRequest(id, { defer: true }, { sessionId: 's-parent', kind: 'agent' }),
		(error) => error.code === 'E_ANSWER',
		'defer 已删：传了也不认，按空答案拒绝',
	);
	await assert.rejects(
		() => decisions.answerRequest(id, { optionIds: ['a', 'b'] }, { sessionId: 's-parent', kind: 'agent' }),
		(error) => error.code === 'E_OPTION',
	);
	await assert.rejects(
		() => decisions.answerRequest(id, { optionIds: ['zzz'] }, { sessionId: 's-parent', kind: 'agent' }),
		(error) => error.code === 'E_OPTION',
	);
});

await ok('forward：不换 id、记 path + note、defaultOptionId 只推荐且必须已有；不收窄选项', async () => {
	const { requests } = await decisions.askBatch(
		{ to: 'parent', questions: [{ question: 'q', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }] }] },
		worker,
	);
	const id = requests[0].id;
	await assert.rejects(
		() =>
			decisions.forwardRequest(
				id,
				{ to: 'user', defaultOptionId: 'zzz' },
				{ sessionId: 's-parent', kind: 'agent', agent: 'main' },
			),
		(error) => error.code === 'E_OPTION',
		'defaultOptionId 不能瞎编',
	);
	const forwarded = await decisions.forwardRequest(
		id,
		{ to: 'user', note: '这个得用户拍板', defaultOptionId: 'c', optionIds: ['a'] },
		{ sessionId: 's-parent', kind: 'agent', agent: 'main' },
	);
	assert.equal(forwarded.id, id, 'id 不能换');
	assert.equal(forwarded.to, 'user');
	assert.deepEqual(forwarded.options.map((option) => option.id), ['a', 'b', 'c'], '不再支持 optionIds 收窄');
	assert.equal(forwarded.defaultOptionId, 'c', '只作推荐，原样记下');
	assert.equal(forwarded.status, 'pending', '不会自动生效');
	assert.equal(forwarded.path.length, 1);
	assert.equal(forwarded.path[0].sessionId, 's-parent');
	assert.equal(forwarded.path[0].note, '这个得用户拍板');
});

await ok('批量落定与交棒文案', async () => {
	const { batchId, requests } = await decisions.askBatch(
		{
			to: 'parent',
			questions: [{ question: '分支？', options: [{ id: 'main', label: 'main' }] }, { question: '谁来合？' }],
		},
		worker,
	);
	assert.equal(decisions.batchSettled(requests), false);
	await decisions.answerRequest(requests[0].id, { optionIds: ['main'] }, { sessionId: 's-parent', kind: 'agent' });
	const settledPartially = await decisions.batchRequests(batchId);
	assert.equal(decisions.batchSettled(settledPartially), false, '还有一题没落定');
	await decisions.answerRequest(requests[1].id, { text: '我来合' }, { sessionId: 's-parent', kind: 'agent' });
	const settled = await decisions.batchRequests(batchId);
	assert.equal(decisions.batchSettled(settled), true);
	const resume = decisions.renderDecisionResume(settled);
	assert.ok(resume.startsWith('<decision>') && resume.endsWith('</decision>'), resume);
	assert.ok(resume.includes('不是新任务'), '必须声明这不是新任务');
	assert.ok(resume.includes('main') && resume.includes('我来合'), resume);
});

await ok('决策 id 会拼进路径：非法 id 一律读不到', async () => {
	assert.equal(await decisions.getRequest('../etc/passwd'), undefined);
	assert.equal(await decisions.getRequest('req-../../x'), undefined);
	await assert.rejects(
		() => decisions.answerRequest('../etc/passwd', { text: 'x' }, { sessionId: 's-parent', kind: 'agent' }),
		(error) => error.code === 'E_NOT_FOUND',
	);
});

rmSync(sandbox, { recursive: true, force: true });

if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-decisions',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败` : `\n${passed} 项通过`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
