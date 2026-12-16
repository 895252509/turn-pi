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
 *   ③ #10 `waitingFor` 有一句中文（含未知 action 兜底），组件确实渲染了它；
 *   ④ #11 状态标签覆盖服务端**全部 7 个公开状态**；未知状态有中文兜底；
 *   ⑤ #13 收件箱徽标 = 列表行数（审批 + 有落地结果的任务），不是未读消息数；
 *   ⑥ #14 决策批次不写「已答 x/N」；只有响应里真有已答的题时才说「待答 M」。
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
const existsSyncForCheck = (path) => existsSync(path);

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

await ok('③ #10 waitingFor 同时说等谁 / 等什么，未知 action/by 也有兜底，组件带 reason', async () => {
	assert.equal(hub.waitingLabel(null), null, '没在等就不渲染');
	// P1：细分语义在 `waitingFor{by, action}` 里（send / answer / decide / fix / resume）。
	assert.equal(hub.waitingLabel({ action: 'send', by: 'main' }), '等主脑恢复（hub_send 一句就能续）');
	assert.equal(hub.waitingLabel({ action: 'answer', by: 'user' }), '等你答题');
	assert.equal(hub.waitingLabel({ action: 'answer', by: 'main' }), '等主脑答题');
	assert.equal(hub.waitingLabel({ action: 'decide', by: 'user' }), '等你决定');
	assert.equal(hub.waitingLabel({ action: 'decide', by: 'worker' }), '等执行者决定');
	assert.equal(hub.waitingLabel({ action: 'fix', by: 'user' }), '等你补齐材料');
	assert.equal(hub.waitingLabel({ action: 'resume', by: 'system' }), '等系统续跑');
	const unknown = hub.waitingLabel({ action: 'brand_new_action', by: 'nobody' });
	assert.match(unknown, /未知等待原因/, `未知 action 要有中文兜底，实际：${unknown}`);
	const unknownBy = hub.waitingLabel({ action: 'answer', by: 'nobody' });
	assert.match(unknownBy, /未知对象（nobody）/, `未知 by 要说不认识原值，实际：${unknownBy}`);
	assert.match(hub.waitingLabel({ action: '', by: '' }), /等待中（未知原因）/, '缺 action / by 也要有中文兜底');
	const view = read('web/src/components/HubView.tsx');
	assert.match(view, /waitingFor\?:/, 'HubTask 类型必须有 waitingFor（清单 #10）');
	assert.match(view, /waitingLine\(task\.waitingFor\)/, '任务行必须真的把它渲染出来');
	assert.match(view, /原因：\$\{reason\}/, 'waiting 行要带上 waitingFor.reason（等什么 / 为什么等）');
});

/* ------------------------------ ④ #11 状态标签 ------------------------------ */

await ok('④ #11 状态标签覆盖服务端 7 个公开状态，未知状态有中文兜底', async () => {
	// 真相在服务端：公开状态的**值域**在 `task-fold.ts` 的 `TASK_SITUATIONS`
	// 里（P1 起就是 7 个），前端漏一个就红（加新状态也会被抓到）。**不落盘**：这里读的是源码里的那一个数组。
	const fold = read('server/hub/task-fold.ts');
	const list = fold.match(/export const TASK_SITUATIONS[^=]*=\s*\[([\s\S]*?)\]/);
	assert.ok(list, '找不到 server/hub/task-fold.ts 的 TASK_SITUATIONS 值域');
	const statuses = [...list[1].matchAll(/'([a-zA-Z_]+)'/g)].map((match) => match[1]);
	assert.deepEqual(statuses, ['queued', 'running', 'waiting', 'reported', 'done', 'failed', 'cancelled'], '公开状态就是这 7 个');
	for (const status of statuses) {
		assert.ok(hub.TASK_STATUS_LABELS[status], `前端 TASK_STATUS_LABELS 缺 ${status}（清单 #11）`);
		assert.match(hub.statusLabel(status), /[\u4e00-\u9fa5]/, `${status} 的标签必须是中文`);
	}
	// 旧 12 状态词退场：paused / blocked / exhausted 等不再是合法状态。
	for (const legacy of ['paused', 'blocked', 'exhausted', 'closing', 'interrupted']) {
		assert.ok(!statuses.includes(legacy), `旧状态词 ${legacy} 不该还在公开状态值域里`);
	}
	assert.equal(hub.statusLabel('brand_new_status'), hub.UNKNOWN_STATUS_LABEL, '新状态不许直接显示生英文');
	assert.doesNotMatch(hub.statusLabel('brand_new_status'), /brand_new_status/, '兜底文案里不许出现机器 token');
	assert.match(hub.statusHint('brand_new_status'), /brand_new_status/, '原文放进 title 给排查的人看');
	assert.equal(hub.statusHint('running'), undefined, '认识的状态不需要 title');
	const view = read('web/src/components/HubView.tsx');
	// 状态词现在由 `hub-debt.ts` 的 `debtLabel` 统一给（word 与 TASK_STATUS_LABELS 同值，
	// 新门禁 `check-web-hub-debt.mjs` 逐行比对），任务徽标不再直接写状态词。
	assert.match(view, /\{label\.word\}/, '任务行要渲染状态词（来自 debtLabel，不许回落到生英文）');
	assert.match(view, /debtLabel\(\{/, '状态词 + 等谁出自 hub-debt 的 debtLabel');
	assert.doesNotMatch(view, /\bSTATUS_LABELS\[/, '本地捡一份标签表会漂，删掉');
	// 续跑 / 暂停 / 取消按钮问 fold 的投影（final / waitingFor / 内部标记），不读旧 12 状态。
	assert.match(view, /canResumeTask\(task\)/, '可恢复的等待要能续跑（清单 #11）');
	assert.match(view, /canPauseTask\(task\)/, 'running 任务要有暂停入口');
	assert.match(view, /api\('\/api\/hub\/pause'/, '暂停入口走 /api/hub/pause（服务端 pauseTask：abort 后转 waiting）');
	assert.equal(
		hub.canResumeTask({ final: null, status: 'waiting', waitingFor: { action: 'send' }, sessionId: 's-1' }),
		true,
		'waiting+send 能续跑',
	);
	assert.equal(
		hub.canResumeTask({ final: null, status: 'waiting', waitingFor: { action: 'answer' }, sessionId: 's-1' }),
		false,
		'waiting+answer 只能 answer / forward，hub_send 会拒绝 E_STATE',
	);
	assert.equal(hub.canResumeTask({ final: null, status: 'running', sessionId: 's-1' }), false, 'running 不需要续跑按钮');
	assert.equal(
		hub.canResumeTask({ final: null, status: 'waiting', waitingFor: { action: 'send' }, sessionId: null }),
		false,
		'没有会话就没法续跑',
	);
	assert.equal(
		hub.canResumeTask({ final: 'done', status: 'waiting', waitingFor: { action: 'send' }, sessionId: 's-1' }),
		false,
		'落地了不能再续跑',
	);
	assert.equal(hub.canPauseTask({ status: 'running' }), true, 'running 可以暂停');
	assert.equal(hub.canPauseTask({ status: 'running', closing: true }), false, '收尾流水线中不打断');
	assert.equal(hub.canPauseTask({ status: 'waiting' }), false, 'waiting 不再暂停');
	assert.equal(hub.canPauseTask({ status: 'running', final: 'done' }), false, '终态不暂停');
	// P1：canCancel 只看 final + 内部标记（收尾中 / 等系统续跑时取消会和服务端打架）。
	assert.equal(hub.canCancelTask({ final: null }), true, '还没落地的班次要能取消（与 server/hub/task-fold.ts 的 canCancel 同一口径）');
	assert.equal(hub.canCancelTask({ final: 'done' }), false, '落地了不能再取消');
	assert.equal(hub.canCancelTask({ final: null, closing: true }), false, '收尾流水线在跑时置灰');
	assert.equal(hub.canCancelTask({ final: null, interrupted: true }), false, '等系统续跑时置灰');
});

/* ------------------------------ ⑤ #13 收件箱口径 ------------------------------ */

await ok('⑤ #13 收件箱徽标 = 列表行数（审批 + 有结果的任务），不是未读消息数', async () => {
	// P1：「有结果」= fold 的 final 落地（done / failed / cancelled），outcome 三元组已删。
	const tasks = [{ final: 'done' }, { final: null }, { final: 'failed' }, {}];
	assert.equal(hub.inboxEntryCount({ approvals: [{}], tasks }), 3, '1 条审批 + 2 条有落地结果的任务');
	assert.equal(hub.inboxEntryCount({ approvals: [], tasks: [] }), 0);
	const view = read('web/src/components/HubView.tsx');
	assert.match(view, /inboxEntryCount\(\{ approvals, tasks: reported \}\)/, '徽标要数列表里的行');
	assert.match(view, /tasks\.filter\(\(task\) => Boolean\(task\.final\)\)/, '「有结果」按 fold 的 final 判，不按 worker 自述 outcome');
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

/* ------------------------------ ⑦ C 语义色类别 ------------------------------ */

let tone = null;
try {
	tone = await import(join(root, 'web/src/lib/hub-tone.ts'));
} catch (error) {
	console.error('找不到 web/src/lib/hub-tone.ts（状态 → 语义类别的唯一映射）：', error.message);
}

await ok('⑦ 计划状态 → 类别：进行中=强调 / 完成=绿 / 阻塞=红 / 取消=橙 / pending 不上色', async () => {
	if (!tone) throw new Error('缺少 web/src/lib/hub-tone.ts');
	assert.equal(tone.planStatusTone('active'), 'accent');
	assert.equal(tone.planStatusTone('done'), 'ok');
	assert.equal(tone.planStatusTone('blocked'), 'err');
	assert.equal(tone.planStatusTone('cancelled'), 'warn');
	assert.equal(tone.planStatusTone('pending'), 'none', 'pending 不上色');
	assert.equal(tone.planStatusTone('unknown-status'), 'none', '不认识的状态保持中性，不假装是某种结论');
});

await ok('⑦b 计划步骤显式清单 → 四态（todo/doing/done/cancelled）+ 语义色', async () => {
	if (!tone) throw new Error('缺少 web/src/lib/hub-tone.ts');
	assert.equal(tone.planStepTone('todo'), 'muted');
	assert.equal(tone.planStepTone('doing'), 'accent');
	assert.equal(tone.planStepTone('done'), 'ok');
	assert.equal(tone.planStepTone('cancelled'), 'warn');
	assert.equal(tone.planStepTone('unknown'), 'none');
	// 四态来自 doneAt / cancelledAt + 服务端活动事实；不再有 judgments / acceptance / 派生 status。
	assert.equal(hub.planStepStatus({ doneAt: 123, cancelledAt: null }), 'done');
	assert.equal(hub.planStepStatus({ doneAt: null, cancelledAt: 123 }), 'cancelled');
	assert.equal(hub.planStepStatus({ doneAt: 123, cancelledAt: null, activeTaskIds: ['t-active'] }), 'done', '显式 doneAt 优先于活动事实');
	assert.equal(hub.planStepStatus({ doneAt: null, cancelledAt: 123, activeTaskIds: ['t-active'] }), 'cancelled', '显式 cancelledAt 优先于活动事实');
	// 跨页唯一活跃任务：服务端投影的 activeTaskIds 是完整事实，当前页 linkedTasks 为空也照样进行中。
	assert.equal(hub.planStepStatus({ activeTaskIds: ['t-offpage'] }, []), 'doing', '跨页唯一活跃任务不因任务页缺失误判未开始');
	assert.equal(hub.planStepStatus({ activeTaskIds: ['t-offpage'] }, [{ status: 'done', final: 'done' }]), 'doing', '服务端活动事实不被当前页任务覆盖');
	assert.equal(hub.planStepStatus({ activeTaskIds: [] }, [{ status: 'running', final: null }]), 'todo', '服务端明确无活动任务时不以当前页任务猜测');
	assert.equal(hub.planStepStatus({ activeTaskIds: [] }, []), 'todo', '空步骤 → 未开始');
	assert.equal(hub.planStepStatus({}, [{ status: 'running', final: null }]), 'doing', '旧后端缺 activeTaskIds 时才回落当前页任务事实');
	assert.equal(hub.planStepStatus({}, [{ status: 'waiting', final: null }]), 'doing');
	assert.equal(hub.planStepStatus({}, [{ status: 'done', final: 'done' }]), 'todo', '任务全终态但步骤没显式 done → 未开始');
	assert.equal(hub.planStepStatus({}, []), 'todo');
	for (const [status, word] of Object.entries(hub.PLAN_STEP_STATUS_LABELS)) {
		assert.match(word, /[\u4e00-\u9fa5]/, `${status} 的状态词必须是中文`);
	}
	assert.equal(hub.planStepStatusLabel('brand-new'), '未识别状态', '未知步骤状态不直接吐英文 token');
});

await ok('⑦c 类别只认令牌：不写死十六进制，两套主题都有这些变量', async () => {
	if (!tone) throw new Error('缺少 web/src/lib/hub-tone.ts');
	const css = read('web/src/styles/hub.css');
	const app = read('web/src/styles/app.css');
	const theme = read('web/src/styles/theme.css');
	for (const variable of Object.values(tone.HUB_TONE_VARS)) {
		assert.match(app, new RegExp(`${variable}:\\s*#`), `${variable} 要在 app.css 的 :root 里定义`);
		assert.match(theme, new RegExp(`${variable}:\\s*#`), `${variable} 要在 theme.css 的亮色块里覆盖`);
	}
	const rules = css.match(/[^{}]*\.hub-tone-[^{}]*\{[^}]*\}/g) ?? [];
	assert.ok(rules.length >= 5, '类别色要真的落在 hub.css 里');
	for (const rule of rules) {
		assert.doesNotMatch(rule, /#[0-9a-fA-F]{3,8}\b/, `类别色不许写死十六进制：${rule.trim()}`);
	}
	assert.equal(tone.toneClass('none'), '');
	assert.equal(tone.withTone('hub-status', 'none'), 'hub-status');
	assert.equal(tone.withTone('hub-status', 'ok'), 'hub-status hub-tone-ok');
	const view = read('web/src/components/HubView.tsx');
	assert.match(view, /withTone\('hub-status', planStatusTone\(plan\.status\)\)/, '计划状态的颜色来自 planStatusTone');
	assert.match(view, /withTone\('hub-status', planStepTone\(stepStatus\)\)/, '步骤状态的颜色来自 planStepTone');
	assert.doesNotMatch(view, /hub-status status-\$\{plan\.status\}/, '计划状态不再走旧的 status-* 上色');
});

await ok('⑦d 计划页只画显式清单：verify/note/owner/dependsOn/doneAt/cancelledAt + 任务事实；旧判断层整层删掉', async () => {
	const view = read('web/src/components/HubView.tsx');
	// 显式清单字段与四态真的消费了。
	assert.match(view, /activeTaskIds\?: string\[\]/, 'HubView 类型接收服务端完整步骤活动事实');
	assert.match(view, /planStepStatus\(step, linkedTasks\)/, '步骤状态由 doneAt/cancelledAt + 服务端活动事实推出（linkedTasks 仅作旧后端回落）');
	assert.match(view, /PLAN_STEP_STATUS_LABELS\[stepStatus\]/, '四态状态词来自统一表');
	assert.match(view, /校验命令：\{step\.verify\}/, '显示 verify 命令');
	assert.match(view, /依赖：\{step\.dependsOn\.join/, '显示 dependsOn');
	assert.match(view, /备注：\{step\.note\}/, '显示 note');
	assert.match(view, /PLAN_OWNER_LABELS\[step\.owner/, '显示 owner');
	assert.match(view, /step\.doneAt \?\? step\.cancelledAt/, '显示 doneAt / cancelledAt');
	assert.match(view, /outcome: 'done' \| 'blocked' \| 'cancelled'/, '新模型 closed={outcome,reason,at,by}');
	assert.match(view, /closed\?: HubPlanClosed/, '关闭记录读 closed，不读旧 close 字段');
	assert.match(view, /hub_plan close plan=\{plan\.id\}/, '待关闭给 hub_plan close 下一步');
	assert.match(view, /plan\.supersedesPlanId/, '接替历史计划可见');
	assert.match(view, /plan\.children/, '子计划由 ownerTaskId 推导展示');
	// 旧判断层 / 结构日志 / 清理账 / 计划树字段整层删掉（不是藏起来）。
	for (const legacy of [
		'judgmentOf',
		'judgmentCountText',
		'acceptanceTone',
		'stepProgressTone',
		'criteria',
		'waived',
		'structureLog',
		'resourcesWaived',
		'HubCleanup',
		'acceptance',
		'judgments',
		'parentSessionId',
		'PLAN_STEP_KIND_LABELS',
		'PLAN_STEP_STATUS_LABELS.*pending',
	]) {
		assert.doesNotMatch(view, new RegExp(legacy), `HubView 不该再保留旧计划展示：${legacy}`);
	}
	assert.doesNotMatch(read('web/src/lib/hub-tone.ts'), /acceptanceTone|stepProgressTone/, 'hub-tone 旧判断/进度投影映射已删');
});

await ok('⑦e 已删视图 / 接口不留前端残留：budget/roster 独立块、记忆版本树、计划树', async () => {
	for (const file of ['web/src/components/agents/MemoryHistoryTree.tsx', 'web/src/lib/memory-history.ts']) {
		assert.equal(existsSyncForCheck(join(root, file)), false, `${file} 应已删除`);
	}
	const walk = (dir, out = []) => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path, out);
			else if (/\.(ts|tsx)$/.test(name)) out.push(path.replace(`${root}/`, ''));
		}
		return out;
	};
	const files = walk(join(root, 'web/src'));
	const banned = ['MemoryHistoryTree', 'memory-history', '/memory/history', '/memory/rollback', '/memory/clear', '/api/hub/tree'];
	for (const file of files) {
		const source = read(file);
		for (const token of banned) {
			assert.equal(source.includes(token), false, `${file} 不该残留已删入口 ${token}`);
		}
	}
	const hubView = read('web/src/components/HubView.tsx');
	assert.doesNotMatch(hubView, /hub_budget|hub_roster|\bbudget\b|\broster\b/, 'HubView 不再有 budget/roster 独立视图');
});

/* ------------------------------ ⑧ 决策：只显示活着 pending + forward ------------------------------ */

await ok('⑧ A 决策 tab 只显示活着的 pending（死决策自动消失），清除 / defer 入口已删', async () => {
	const view = read('web/src/components/HubView.tsx');
	assert.match(
		view,
		/\(snapshot\?\.decisions \?\? \[\]\)\.filter\(\(item\) => item\.status === 'pending'\)/,
		'决策列表要过滤 status=pending（旧死决策不渲染）',
	);
	assert.doesNotMatch(view, /clearDecision/, '清除入口删除');
	assert.doesNotMatch(view, /decision\.clear\?\.eligible/, '不再画清除按钮');
	assert.doesNotMatch(view, /defer: true/, 'defer 入口删除');
	assert.doesNotMatch(view, /暂不决定/, '「暂不决定」按钮删除');
	assert.doesNotMatch(view, /clear: true/, '不再向 /api/hub/decision 发 clear');
});

await ok('⑧b defaultOptionId 只作推荐展示；forward 入口带 note 与 defaultOptionId', async () => {
	const view = read('web/src/components/HubView.tsx');
	assert.match(view, /defaultOptionId/, 'defaultOptionId 推荐项要展示');
	assert.match(view, /推荐默认项/, '推荐默认项有中文说明');
	assert.match(view, /仅推荐，不会自动作答/, '推荐不自动生效要写清');
	assert.match(view, /data-recommended=/, '推荐项有可核对标记');
	assert.match(view, /forward: true/, 'forward 入口走 forward:true');
	assert.match(view, /defaultOptionId: draft\.defaultOptionId/, 'forward 请求带上 defaultOptionId 推荐');
	assert.match(view, /note: draft\.note\.trim\(\)/, 'forward 请求带上 note');
	assert.match(view, /step\.note/, '转发 path.note 在卡片上展示');
});

/* ------------------------------ ⑨ 11 工具口径 ------------------------------ */

await ok('⑨ 中枢工具面是 11 个；web 里不再出现已删工具名', async () => {
	const tools = read('server/hub-tools.ts');
	const names = [...tools.matchAll(/\bname:\s*'(hub_[a-z_]+)'/g)].map((match) => match[1]).sort();
	const expected = [
		'hub_spawn',
		'hub_status',
		'hub_send',
		'hub_cancel',
		'hub_pause',
		'hub_report',
		'hub_accept',
		'hub_plan',
		'hub_ask',
		'hub_answer',
		'hub_forward',
	].sort();
	assert.deepEqual(names, expected, 'HUB_TOOL_META 必须正好是 11 个工具（删 say/roster/budget/memory）');
	const removed = ['hub_say', 'hub_roster', 'hub_budget', 'hub_memory', 'hub_reject'];
	const sources = [];
	const walk = (dir) => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (/\.(ts|tsx)$/.test(name)) sources.push([path.replace(`${root}/`, ''), readFileSync(path, 'utf8')]);
		}
	};
	walk(join(root, 'web/src'));
	for (const [file, source] of sources) {
		for (const name of removed) {
			assert.doesNotMatch(source, new RegExp(`\\b${name}\\b`), `${file} 不该再出现已删工具 ${name}`);
		}
	}
	const statusSource = read('web/src/lib/hub-status.ts');
	assert.match(statusSource, /hub_send/, '文案只引用 11 工具里的真实工具名（如 hub_send）');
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
