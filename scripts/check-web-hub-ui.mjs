#!/usr/bin/env node
/**
 * 回归检查：中枢前端「不许把不知道画成 0 / 空 / 生英文」（0.3.0 清单 #7 #8 #10 #11 #13 #14）。
 *
 *   node scripts/check-web-hub-ui.mjs
 *
 * 为什么能跑：`web/src/lib/hub-status.ts` 与 `web/src/lib/api.ts` 都是**零依赖纯模块**，
 * node 22 剥掉类型后可以直接 import。断言打在函数上，不靠读 JSX 文本猜行为；
 * 只有「组件有没有消费这些函数」这一层才读源码（和 smoke.mjs 同样的做法）。
 *
 * 断言：
 *   ① #7  `api()`：200 + 非 JSON / 空 body → 抛错（不是 `{}`）；204 → undefined；
 *        非 2xx 仍优先服务端人话；`web/src` 里不再有 `.json().catch(() => ({}))` 这种写法；
 *   ② #8  首屏三态：没快照 = loading，不是「没有任务」；请求真的挂了超时；
 *   ③ #10 `waitingOn` 有一句中文（含未知 kind 兜底），组件确实渲染了它；
 *   ④ #11 状态标签覆盖服务端 `TaskStatus` **全部**值（含 paused）；未知状态有中文兜底；
 *   ⑤ #13 收件箱徽标 = 列表行数（审批 + 有结果的任务），不是未读消息数；
 *   ⑥ #14 决策批次不写「已答 x/N」；只有响应里真有已答的题时才说「待答 M」。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const read = (relative) => readFileSync(join(root, relative), 'utf8');

/* --------------------------- 动态 import（给出可读的失败） --------------------------- */

let hub = null;
let apiModule = null;
try {
	hub = await import(join(root, 'web/src/lib/hub-status.ts'));
} catch (error) {
	console.error('找不到 web/src/lib/hub-status.ts（纯逻辑的唯一入口）：', error.message);
}
try {
	apiModule = await import(join(root, 'web/src/lib/api.ts'));
} catch (error) {
	console.error('import web/src/lib/api.ts 失败：', error.message);
}

/* ------------------------------ 断言工具 ------------------------------ */

let passed = 0;
const failures = [];
async function ok(name, fn) {
	try {
		if (!hub || !apiModule) throw new Error('缺少 web/src/lib 的纯逻辑模块（hub-status.ts / api.ts）');
		await fn();
		passed += 1;
		console.log('ok  :', name);
	} catch (error) {
		failures.push(name);
		console.error('FAIL:', name);
		console.error('     ', error instanceof Error ? error.message : String(error));
	}
}

/* ------------------------------ ① #7 响应体 ------------------------------ */

/** 把全局 fetch 换成一个返回固定响应的假实现；返回恢复函数。 */
function stubFetch(handler) {
	const original = globalThis.fetch;
	const calls = [];
	globalThis.fetch = async (url, init = {}) => {
		calls.push({ url: String(url), init });
		return handler(String(url), init);
	};
	return { calls, restore: () => (globalThis.fetch = original) };
}

await ok('① #7 200 但不是 JSON → 抛错，不再当成 `{}` 返回', async () => {
	const stub = stubFetch(async () => new Response('<html>proxy error</html>', { status: 200 }));
	try {
		await assert.rejects(
			() => apiModule.api('/api/hub'),
			(error) => {
				assert.match(error.message, /响应不是 JSON/);
				assert.match(error.message, /HTTP 200 \/api\/hub/);
				assert.match(error.message, /proxy error/);
				return true;
			},
			'200 + HTML 必须抛错（修前会 resolve 成 `{}`）',
		);
	} finally {
		stub.restore();
	}
});

await ok('①b #7 200 但 body 为空 → 抛错；204 才是合法的空', async () => {
	let stub = stubFetch(async () => new Response('', { status: 200 }));
	try {
		await assert.rejects(() => apiModule.api('/api/hub'), /响应是空的/);
	} finally {
		stub.restore();
	}
	stub = stubFetch(async () => new Response(null, { status: 204 }));
	try {
		assert.equal(await apiModule.api('/api/hub/cancel', { id: 't-1' }), undefined, '204 明确没有 body，返回 undefined');
	} finally {
		stub.restore();
	}
});

await ok('①c #7 非 2xx：仍优先用服务端人话，拿不到才回落状态码', async () => {
	let stub = stubFetch(async () => new Response(JSON.stringify({ error: '任务已结束（done）' }), { status: 409 }));
	try {
		await assert.rejects(() => apiModule.api('/api/hub/resume', { id: 'x' }), /任务已结束（done）/);
	} finally {
		stub.restore();
	}
	stub = stubFetch(async () => new Response('oops', { status: 502 }));
	try {
		await assert.rejects(
			() => apiModule.api('/api/hub'),
			(error) => {
				assert.match(error.message, /502/);
				assert.match(error.message, /响应体不是 JSON/);
				return true;
			},
		);
	} finally {
		stub.restore();
	}
});

await ok('①d #7 正常的 JSON 照旧返回；`web/src` 里不再有 `.json().catch(() => ({}))`', async () => {
	const stub = stubFetch(async () => new Response(JSON.stringify({ tasks: [1] }), { status: 200 }));
	try {
		const data = await apiModule.api('/api/hub');
		assert.deepEqual(data, { tasks: [1] });
	} finally {
		stub.restore();
	}
	const hits = [];
	const walk = (dir) => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (/\.(ts|tsx)$/.test(name)) {
				// 只看真代码：注释里写着旧写法不算调用点。
				const code = readFileSync(path, 'utf8')
					.split('\n')
					.filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
					.join('\n');
				if (/\.json\(\)\s*\.catch\(/.test(code)) hits.push(path.replace(`${root}/`, ''));
			}
		}
	};
	walk(join(root, 'web/src'));
	assert.deepEqual(hits, [], `还有把解析失败当成空对象的调用点：${hits.join(', ')}`);
	assert.match(read('web/src/lib/files.ts'), /readResponseBody\(/, '/api/files/* 也要走同一个判定的入口');
});

/* ------------------------------ ② #8 loading / 超时 ------------------------------ */

await ok('② #8 没快照 = loading（不是「没有数据」）；请求真的会超时', async () => {
	assert.equal(hub.hubLoadState(null, null), 'loading', 'snapshot 还没到必须是 loading');
	assert.equal(hub.hubLoadState(null, '网络炸了'), 'error', '有错误优先报错');
	assert.equal(hub.hubLoadState({ tasks: [] }, null), 'ready', '拿到快照才算读完（空是结论）');
	assert.ok(hub.HUB_LOADING_TEXT && !/没有|还没有/.test(hub.HUB_LOADING_TEXT), 'loading 文案不能和空状态共用');

	let captured = null;
	const stub = stubFetch((url, init) => {
		captured = init;
		return new Promise((_, reject) => {
			init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
		});
	});
	try {
		await assert.rejects(() => apiModule.api('/api/hub', undefined, { timeoutMs: 1500 }), /请求超时（1\.5s）：\/api\/hub/);
	} finally {
		stub.restore();
	}
	assert.ok(captured?.signal instanceof AbortSignal, 'fetch 必须带上超时信号（清单 #8：挂着的请求要有出口）');
	// 写请求不给默认超时：客户端 abort 后服务端可能已经写完了，重试会变成重复提交。
	let writeInit = null;
	const writeStub = stubFetch((url, init) => {
		writeInit = init;
		return new Response(JSON.stringify({ ok: true }), { status: 200 });
	});
	try {
		await apiModule.api('/api/hub/decision', { id: 'd-1' });
	} finally {
		writeStub.restore();
	}
	assert.equal(writeInit?.signal, undefined, 'POST 不带默认超时信号（只读请求才自动超时）');
	// 组件这一层：没拿到快照（首屏 / 首屏失败）时不许渲染「还没有任务」这类结论。
	const view = read('web/src/components/HubView.tsx');
	assert.match(view, /const settled = snapshot !== null/, '要能区分「没读到」和「读到了是空的」');
	assert.match(view, /读取失败，见上方错误/, '首屏失败要说明读取失败，而不是画空状态');
	assert.doesNotMatch(view, /loading \? null :/, '空状态不能只由 loading 把关（首屏失败时 loading=false）');
});

/* ------------------------------ ③ #10 waitingOn ------------------------------ */

await ok('③ #10 waitingOn 有一句中文，未知 kind 也有兜底', async () => {
	const since = Date.now();
	assert.equal(hub.waitingLabel(null), null, '没在等就不渲染');
	assert.equal(hub.waitingLabel({ kind: 'approval', owner: 'user', since }), '审批（要在前台点）');
	assert.equal(hub.waitingLabel({ kind: 'decision', owner: 'user', since }), '用户决策');
	assert.equal(hub.waitingLabel({ kind: 'decision', owner: 'main', since }), '派活者决策');
	assert.equal(hub.waitingLabel({ kind: 'budget', owner: 'user', since }), '用户定预算');
	assert.equal(hub.waitingLabel({ kind: 'queue', ref: 't-1', owner: 'worker', since }), 't-1 收尾');
	assert.equal(hub.waitingLabel({ kind: 'worker', ref: 't-2', owner: 'worker', since }), '执行者 t-2');
	const unknown = hub.waitingLabel({ kind: 'brand_new_kind', owner: 'nobody', since });
	assert.match(unknown, /未知等待原因/, `未知 kind 要有中文兜底，实际：${unknown}`);
	const view = read('web/src/components/HubView.tsx');
	assert.match(view, /waitingOn\?:/, 'HubTask 类型必须有 waitingOn（清单 #10）');
	assert.match(view, /waitingLine\(task\.waitingOn\)/, '任务行必须真的把它渲染出来');
});

/* ------------------------------ ④ #11 状态标签 ------------------------------ */

await ok('④ #11 状态标签覆盖服务端 TaskStatus 全部值（含 paused），未知状态有中文兜底', async () => {
	// 真相在服务端：直接从联合类型源码取值，前端漏一个就红（加新状态也会被抓到）。
	const store = read('server/hub/task-store.ts');
	const union = store.match(/export type TaskStatus =([\s\S]*?);/);
	assert.ok(union, '找不到 server/hub/task-store.ts 的 TaskStatus 联合类型');
	const statuses = [...union[1].matchAll(/'([a-zA-Z_]+)'/g)].map((match) => match[1]);
	assert.ok(statuses.includes('paused'), `服务端 TaskStatus 里应该还有 paused，实际：${statuses.join(',')}`);
	assert.ok(statuses.length >= 12, `服务端状态至少 12 个，实际 ${statuses.length}`);
	for (const status of statuses) {
		assert.ok(hub.TASK_STATUS_LABELS[status], `前端 STATUS_LABELS 缺 ${status}（清单 #11）`);
		assert.match(hub.statusLabel(status), /[\u4e00-\u9fa5]/, `${status} 的标签必须是中文`);
	}
	assert.equal(hub.statusLabel('paused'), '已暂停');
	assert.equal(hub.statusLabel('brand_new_status'), hub.UNKNOWN_STATUS_LABEL, '新状态不许直接显示生英文');
	assert.doesNotMatch(hub.statusLabel('brand_new_status'), /brand_new_status/, '兜底文案里不许出现机器 token');
	assert.match(hub.statusHint('brand_new_status'), /brand_new_status/, '原文放进 title 给排查的人看');
	assert.equal(hub.statusHint('running'), undefined, '认识的状态不需要 title');
	const view = read('web/src/components/HubView.tsx');
	assert.match(view, /\{statusLabel\(task\.status\)\}/, '任务行要用 statusLabel，不许回落到生英文');
	assert.doesNotMatch(view, /\bSTATUS_LABELS\[/, '本地捡一份标签表会漂，删掉');
	assert.match(view, /canResumeTask\(task\)/, '暂停的班次要能续跑（清单 #11：以前只认 interrupted / blocked）');
	assert.equal(hub.canResumeTask({ status: 'paused', sessionId: 's-1' }), true);
	assert.equal(hub.canResumeTask({ status: 'paused', sessionId: null }), false, '没有会话就没法续跑');
	assert.equal(hub.canCancelTask('paused'), true, '冻结的班次要能取消（与 server/hub/cascade.ts 同一份清单）');
});

/* ------------------------------ ⑤ #13 收件箱口径 ------------------------------ */

await ok('⑤ #13 收件箱徽标 = 列表行数（审批 + 有结果的任务），不是未读消息数', async () => {
	const tasks = [{ outcome: 'done' }, { outcome: null }, { outcome: 'failed' }, {}];
	assert.equal(hub.inboxEntryCount({ approvals: [{}], tasks }), 3, '1 条审批 + 2 条有结果的任务');
	assert.equal(hub.inboxEntryCount({ approvals: [], tasks: [] }), 0);
	const view = read('web/src/components/HubView.tsx');
	assert.match(view, /inboxEntryCount\(\{ approvals, tasks: reported \}\)/, '徽标要数列表里的行');
	assert.doesNotMatch(view, /unread \+ approvals\.length/, '旧口径（未读消息数 + 审批）必须删掉');
	assert.match(view, /条未读消息（在父会话里读）/, '未读消息要单独说明它不在这个列表里');
	assert.match(view, /\['inbox', '收件箱', inboxEntries\]/, 'tab 徽标与列表同一口径');
});

/* ------------------------------ ⑥ #14 决策批次 ------------------------------ */

await ok('⑥ #14 只有 pending 时不说「已答 x/N」；真有已答才说待答 M', async () => {
	const allPending = hub.decisionBatchCounts([{ status: 'pending' }, { status: 'pending' }, { status: 'pending' }]);
	assert.deepEqual(allPending, { total: 3, pending: 3, answered: 0, partial: false });
	const headline = hub.decisionBatchHeadline(allPending);
	assert.equal(headline, '3 题 · 全部待答');
	assert.doesNotMatch(headline, /已答/, '恒为 0 的「已答 x/N」不许再出现');
	assert.equal(hub.decisionBatchPartialNote(allPending), null, '全部待答时不说「已提交的部分不会被重复发送」');
	// 服务端将来把整批（含已答）一起返回时，这段是诚实的；现在它只是不伪造。
	const partial = hub.decisionBatchCounts([{ status: 'answered' }, { status: 'pending' }]);
	assert.equal(hub.decisionBatchHeadline(partial), '2 题 · 待答 1 题');
	assert.equal(hub.decisionBatchPartialNote(partial), '已提交的部分不会被重复发送');
	assert.equal(hub.decisionBatchHeadline(hub.decisionBatchCounts([{ status: 'pending' }])), '1 题');
	const view = read('web/src/components/HubView.tsx');
	assert.doesNotMatch(view, /answeredCount/, '前端不再自己算「已答」');
	assert.doesNotMatch(view, /\/\$\{batch\.length\} 已答/, '不再拼「x/N 已答」');
});

/* ------------------------------ 收尾 ------------------------------ */

if (failures.length) console.error(`\n${failures.length} 项失败，${passed} 项通过`);

await reportGate({
	name: 'check-web-hub-ui',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败，${passed} 项通过` : `全部通过（${passed} 项）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `全部通过（${passed} 项）` },
});
