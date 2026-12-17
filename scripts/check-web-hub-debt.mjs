#!/usr/bin/env node
/**
 * 回归检查：任务卡片上的「等谁」由 fold 的 `waitingFor` 驱动，不是从状态词猜出来的。
 *
 *   node scripts/check-web-hub-debt.mjs
 *
 * 为什么单独一个门禁：状态词（「在跑」「等待中」）只是 fold 的**公开状态**，它回答不了
 * 「该谁动手」——同一个 `waiting`，等主脑 `hub_send` 恢复和等你答题是两件事。真正的语义在
 * `(status, waitingFor, closing, interrupted, final)` 这几个字段里（`server/hub/task-fold.ts`），
 * 映射纯函数是 `web/src/lib/hub-debt.ts`（零依赖，node 22 剥类型后可直接 import）。
 *
 * 断言：
 *   ① 7 个公开状态 + `waitingFor` 细分（含 interrupted）→ `word` / `who` / `next` 逐行对得上；
 *   ② 反向：「等谁」不许按状态词猜（同一个 `waiting` 换 `waitingFor.by`，`who` 必须跟着变；
 *      不认识的 `by` 说未知，不猜）；源码里也不许出现旧 12 状态的字面量（真红，不是靠读注释）；
 *   ③ 未知：拿不到 `status`（旧服务 / 字段缺失）时是「未知（无状态依据）」，不猜、不省略；
 *      HubView 把 fold 的字段原样传进去；
 *   ④ 颜色仍是 `hub-tone.ts` 的语义分档（`taskTone` 由公开状态 + waitingFor / 标记推出），
 *      未知不上色；文字本身能独立识别（每个状态词都是中文、非空）；
 *   ⑤ 状态词与 `hub-status.ts` 的 `TASK_STATUS_LABELS` 一致（两份表不许漂），
 *      文档 `docs/known-issues.md` 的「门禁对齐表 · UI 状态口径」在且把「公开状态 / 等谁」写清楚（该小节 ≤60 行）。
 *
 * 退出码：断言失败 → 1。
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const read = (relative) => readFileSync(join(root, relative), 'utf8');
const exists = (relative) => existsSync(join(root, relative));

/* --------------------------- 动态 import（给出可读的失败） --------------------------- */

const missing = [];
const load = async (relative) => {
	try {
		return await import(join(root, relative));
	} catch (error) {
		missing.push(`${relative}（${error instanceof Error ? error.message.split('\n')[0] : String(error)}）`);
		return null;
	}
};

const debt = await load('web/src/lib/hub-debt.ts');
const hub = await load('web/src/lib/hub-status.ts');
const tone = await load('web/src/lib/hub-tone.ts');
const fold = await load('server/hub/task-fold.ts');
for (const line of missing) console.error('import 失败：', line);

/* ------------------------------ 断言工具 ------------------------------ */

let passed = 0;
const failures = [];
async function ok(name, fn) {
	try {
		if (!debt || !hub || !tone || !fold) throw new Error(`缺少被测纯逻辑模块：${missing.join('；') || '未知'}`);
		await fn();
		passed += 1;
		console.log('ok  :', name);
	} catch (error) {
		failures.push(name);
		console.error('FAIL:', name);
		console.error('     ', error instanceof Error ? error.message : String(error));
	}
}

/* ------------------------- ① 公开状态 + waitingFor 细分 → 文案 ------------------------- */

/**
 * 情形 → 期望文案 `{word, who, next}`。表就是验收判据。
 * 与 docs/known-issues.md「UI 状态口径」的映射表一一对应（那张表也逐行钉在这里）。
 */
const CASES = [
	{ name: 'queued', input: { status: 'queued' }, expect: { word: '排队', who: '等系统起会话', next: '系统会自动起会话，不用催' } },
	{ name: 'running', input: { status: 'running' }, expect: { word: '在跑', who: '执行中', next: '等这一轮跑完' } },
	{ name: 'running+closing', input: { status: 'running', closing: true }, expect: { word: '收尾中', who: '系统在收尾', next: '合并与清理自动跑，不用催' } },
	{ name: 'waiting+send', input: { status: 'waiting', waitingFor: { by: 'main', action: 'send' } }, expect: { word: '已暂停', who: '等主脑恢复', next: 'hub_send 一句就能续' } },
	{ name: 'waiting+answer(main)', input: { status: 'waiting', waitingFor: { by: 'main', action: 'answer' } }, expect: { word: '等决策', who: '等主脑答', next: '答完自动续跑' } },
	{ name: 'waiting+answer(user)', input: { status: 'waiting', waitingFor: { by: 'user', action: 'answer' } }, expect: { word: '等决策', who: '等你答', next: '答完自动续跑' } },
	{ name: 'waiting+decide(user)', input: { status: 'waiting', waitingFor: { by: 'user', action: 'decide' } }, expect: { word: '等决定', who: '等你决定', next: '给出决定后解挂' } },
	{ name: 'waiting+decide(worker)', input: { status: 'waiting', waitingFor: { by: 'worker', action: 'decide' } }, expect: { word: '等决定', who: '等执行者决定', next: '给出决定后解挂' } },
	{ name: 'waiting+decide(main,legacy-exhausted)', input: { status: 'waiting', waitingFor: { by: 'main', action: 'decide', reason: 'legacy-exhausted' } }, expect: { word: '等决定', who: '等主脑决定', next: '给出决定后解挂' } },
	{ name: 'waiting+fix', input: { status: 'waiting', waitingFor: { by: 'user', action: 'fix' } }, expect: { word: '等补齐', who: '等你补齐', next: '补齐材料后解挂' } },
	{ name: 'waiting+interrupted', input: { status: 'waiting', waitingFor: { by: 'system', action: 'resume' }, interrupted: true }, expect: { word: '已中断', who: '等系统续跑', next: '重启后自动续跑或补记账' } },
	{ name: 'reported', input: { status: 'reported' }, expect: { word: '待验收', who: '等直接派发会话验收', next: '验收通过后进收尾' } },
	{ name: 'done', input: { status: 'done' }, expect: { word: '完成', who: null, next: null } },
	{ name: 'failed', input: { status: 'failed' }, expect: { word: '失败', who: null, next: null } },
	{ name: 'cancelled', input: { status: 'cancelled' }, expect: { word: '已取消', who: null, next: null } },
	{ name: 'done+final', input: { status: 'done', final: 'done' }, expect: { word: '完成', who: null, next: null } },
	{ name: 'failed+final', input: { status: 'failed', final: 'failed' }, expect: { word: '失败', who: null, next: null } },
];

await ok('① 公开状态 + waitingFor 细分 → word / who / next 逐行对得上', () => {
	for (const { name, input, expect } of CASES) {
		assert.deepEqual(debt.debtLabel(input), expect, `情形 ${name} 的文案`);
	}
	// 公开状态只有 7 个：期望表里的 status 值不许超出这份清单（加情形必须同时加一行文案）。
	const allowed = new Set(fold.TASK_STATUSES ?? ['queued', 'running', 'waiting', 'reported', 'done', 'failed', 'cancelled']);
	for (const { name, input } of CASES) assert.ok(allowed.has(input.status), `情形 ${name} 用了不在 7 状态里的 ${input.status}`);
});

await ok('①a reported 归直接派发会话：A 主脑派 B、B 派 C 同一文案，不写成等主脑', () => {
	// A（主脑）派 B、B（worker）派 C：两个任务都是 reported，展示只认直接派发会话，
	// 不按派发者身份猜「等主脑」。
	for (const label of [debt.debtLabel({ status: 'reported' }), debt.debtLabel({ status: 'reported', closing: false })]) {
		assert.equal(label.word, '待验收');
		assert.equal(label.who, '等直接派发会话验收');
		assert.equal(label.next, '验收通过后进收尾');
		assert.doesNotMatch(label.who, /主脑/, 'reported 的「等谁」不能写等主脑（worker 派的子任务也一样）');
		assert.doesNotMatch(label.next ?? '', /主脑/, 'reported 的下一步不能写主脑验收');
	}
	// 两个 wait 状态各自的真实责任也逐条锁定。
	assert.deepEqual(debt.debtLabel({ status: 'waiting', waitingFor: { by: 'main', action: 'answer' } }), {
		word: '等决策',
		who: '等主脑答',
		next: '答完自动续跑',
	});
	assert.deepEqual(debt.debtLabel({ status: 'waiting', waitingFor: { by: 'worker', action: 'decide' } }), {
		word: '等决定',
		who: '等执行者决定',
		next: '给出决定后解挂',
	});
});

await ok('①b 「等谁」跟着 waitingFor.by 走：同一个 waiting，by 不同 who 就不同', () => {
	const base = { status: 'waiting', waitingFor: { action: 'answer' } };
	assert.equal(debt.debtLabel({ ...base, waitingFor: { by: 'main', action: 'answer' } }).who, '等主脑答');
	assert.equal(debt.debtLabel({ ...base, waitingFor: { by: 'user', action: 'answer' } }).who, '等你答');
	assert.equal(debt.debtLabel({ ...base, waitingFor: { by: 'system', action: 'answer' } }).who, '等系统');
	assert.equal(debt.debtLabel({ ...base, waitingFor: { by: 'worker', action: 'answer' } }).who, '等执行者答');
	// 不认识的 by：说未知，不猜归属。
	assert.match(debt.debtLabel({ ...base, waitingFor: { by: 'ghost', action: 'answer' } }).who, /未知/);
	// 等待没写 by：也是未知，不猜。
	assert.match(debt.debtLabel({ ...base, waitingFor: {} }).who, /未知/);
});

await ok('①c 每个状态词都是中文且非空（颜色不是唯一信号：文字自己就能读出来）', () => {
	for (const { name, input } of CASES) {
		const label = debt.debtLabel(input);
		assert.ok(label.word && label.word.trim(), `${name} 的 word 不许为空`);
		assert.match(label.word, /[\u4e00-\u9fa5]/, `${name} 的 word 必须是中文：${label.word}`);
	}
});

/* ------------------------- ② 反向：不许按状态词猜「等谁」 ------------------------- */

await ok('② 反向源码：hub-debt.ts 里没有旧 12 状态的字面量，也不按状态猜「等谁」', () => {
	const source = read('web/src/lib/hub-debt.ts');
	// 旧模型的状态名在这个文件里一个都不该出现（waitingFor.action 的取值不是状态名）。
	for (const legacy of ['paused', 'blocked', 'exhausted']) {
		assert.doesNotMatch(source, new RegExp(`'${legacy}'`), `hub-debt.ts 里不许出现旧状态字面量 '${legacy}'`);
	}
	// 「等谁」不许按状态词分支：who 的判断只读 waitingFor.by / interrupted（读源码里 whoOf 的实现体）。
	const whoFn = source.slice(source.indexOf('function whoOf'), source.indexOf('function nextOf'));
	assert.doesNotMatch(whoFn, /status/, 'whoOf 不许读 status：该谁动手只由 waitingFor.by 决定');
	assert.doesNotMatch(source, /TASK_STATUS_LABELS/, '「等谁」不该回落到状态标签表');
	assert.doesNotMatch(source, /debt\.owedBy|\.exec\b/, 'P1：debt / exec / outcome 投影已删，不许再读');
});

/* ------------------------------ ③ 未知就显示未知 ------------------------------ */

/** 缺依据的输入：必须显示未知（不许拿状态词兜底）。 */
const UNKNOWN_INPUTS = [
	{ final: 'done' }, // 旧服务：只有落地结果、没有 status？final 优先——但这是新契约，见下
	{ status: 'paused' }, // 旧 12 状态词：认不出来
	{ status: 'closing' }, // 同上：closing 是内部标记，不是状态
	{ status: '' },
	{},
	null,
	undefined,
];

await ok('③ 拿不到 status → 「未知（无状态依据）」，不猜、不省略', () => {
	for (const input of UNKNOWN_INPUTS.slice(1)) {
		const label = debt.debtLabel(input);
		assert.equal(label.word, debt.DEBT_UNKNOWN_LABEL, `${JSON.stringify(input)} 必须显示未知文案`);
		assert.match(label.word, /无状态依据/, '未知文案要说明「没有依据」');
		assert.equal(label.who, null, '未知时不编「等谁」');
	}
	// 反向：旧服务的 'paused' 不许被当成「已暂停 · 等主脑恢复」。
	const legacy = debt.debtLabel({ status: 'paused' });
	assert.notEqual(legacy.word, '已暂停', '旧状态词不许被翻回旧文案');
	assert.notEqual(legacy.who, '等主脑恢复', '旧状态词不许猜成等主脑');
	// 7 个公开状态之外的自造词也走未知。
	assert.equal(debt.debtLabel({ status: 'made-up' }).word, debt.DEBT_UNKNOWN_LABEL);
});

await ok('③b HubView 把 fold 的字段原样传给 debtLabel（含 final），taskTone 直接吃 task', () => {
	const view = read('web/src/components/HubView.tsx');
	assert.match(view, /debtLabel\(\{[\s\S]{0,200}?status: task\.status/, '任务行要用 debtLabel');
	assert.match(view, /debtLabel\(\{[\s\S]{0,200}?waitingFor: task\.waitingFor/, 'waitingFor 要原样传（缺字段靠 undefined 判未知）');
	assert.match(view, /debtLabel\(\{[\s\S]{0,200}?interrupted: task\.interrupted/, 'interrupted 要原样传');
	assert.match(view, /debtLabel\(\{[\s\S]{0,200}?final: task\.final/, '落地结果读 fold 的 final（不是 worker 自述的 outcome）');
	assert.match(view, /\{label\.word\}/, '徽标要渲染 word');
	assert.match(view, /label\.who/, '徽标要把 who 渲染出来（只有列表行才允许省，且 title 里必须有）');
	assert.match(view, /debtTooltip\(label\)/, 'title / tooltip 必须带全（word · who · next）');
	assert.match(view, /withTone\('hub-status', taskTone\(task\)\)/, '徽标颜色来自 taskTone(task)');
	assert.match(
		view,
		/task\.closing && !task\.waitingFor/,
		'收尾中「合并与清理自动跑」的提示不能在等待真实责任时继续显示（waitingFor 优先）',
	);
});

/* ------------------------------ ④ 颜色语义分档 ------------------------------ */

await ok('④ 任务色仍是 hub-tone 的语义分档，未知不上色', () => {
	assert.equal(tone.taskTone({ status: 'running' }), 'accent');
	assert.equal(tone.taskTone({ status: 'reported' }), 'accent');
	assert.equal(tone.taskTone({ status: 'queued' }), 'muted');
	assert.equal(tone.taskTone({ status: 'done' }), 'ok');
	assert.equal(tone.taskTone({ status: 'failed' }), 'err');
	assert.equal(tone.taskTone({ status: 'cancelled' }), 'warn');
	// 等人都要人动手（橙）；等系统续跑是故障（红）。
	assert.equal(tone.taskTone({ status: 'waiting', waitingFor: { by: 'main', action: 'send' } }), 'warn');
	assert.equal(tone.taskTone({ status: 'waiting', waitingFor: { by: 'user', action: 'decide' } }), 'warn');
	assert.equal(tone.taskTone({ status: 'waiting', waitingFor: { by: 'system', action: 'resume' }, interrupted: true }), 'err');
	assert.equal(tone.taskTone({ status: 'made-up' }), 'none', '认不出的状态不上色');
	assert.equal(tone.taskTone({}), 'none', '缺字段不上色');
	assert.equal(tone.taskTone(null), 'none');
});

/* --------------------------- ⑤ 标签表不漂 + 文档 --------------------------- */

await ok('⑤ 状态词与 hub-status.ts 的 TASK_STATUS_LABELS 一致（两份表不许漂）', () => {
	// 7 个公开状态的标签表：word 必须是中文、每个状态都有行。
	for (const status of ['queued', 'running', 'waiting', 'reported', 'done', 'failed', 'cancelled']) {
		const label = hub.TASK_STATUS_LABELS[status];
		assert.ok(label, `TASK_STATUS_LABELS 缺 ${status}`);
		assert.match(label, /[\u4e00-\u9fa5]/, `${status} 的标签必须是中文`);
	}
	assert.ok(!Object.values(hub.TASK_STATUS_LABELS).includes(debt.DEBT_UNKNOWN_LABEL), '未知文案不该混进正常标签表');
	// 旧 12 状态词从标签表里退场了。
	for (const legacy of ['paused', 'blocked', 'exhausted', 'closing', 'interrupted']) {
		assert.equal(legacy in hub.TASK_STATUS_LABELS, false, `旧状态词 ${legacy} 不该还在 TASK_STATUS_LABELS 里`);
	}
});

await ok('⑤b docs/known-issues.md「门禁对齐表 · UI 状态口径」：状态词 = 公开状态，等谁 = waitingFor.by', () => {
	assert.ok(exists('docs/known-issues.md'), '缺少 docs/known-issues.md（门禁对齐表与 UI 状态口径）');
	const doc = read('docs/known-issues.md');
	const start = doc.indexOf('### UI 状态口径');
	assert.ok(start >= 0, 'docs/known-issues.md 缺少「### UI 状态口径」小节');
	const rest = doc.slice(start + 1);
	const next = rest.search(/\n#{2,3} /);
	const section = next >= 0 ? rest.slice(0, next + 1) : rest;
	assert.match(section, /公开状态/, 'UI 状态口径要写清状态词是公开状态');
	assert.match(section, /waitingFor\.by/, 'UI 状态口径要写清「等谁」来自 waitingFor.by');
	for (const status of ['queued', 'running', 'waiting', 'reported', 'done', 'failed', 'cancelled']) {
		assert.match(section, new RegExp(`\\b${status}\\b`), `UI 状态口径要写清 ${status} 显示什么`);
	}
	assert.match(section, /未知（无状态依据）/, 'UI 状态口径要写清未知规则');
	assert.match(section, /\|\s*`reported`\s*\|\s*待验收 · 等直接派发会话验收\s*\|\s*验收通过后进收尾\s*\|/, 'UI 状态口径的 reported 行要与实现一致（直接派发会话验收）');
	assert.doesNotMatch(section, /等主脑验收|主脑验收通过后/, 'UI 状态口径不能再写 reported 等主脑验收');
	const lines = section.split('\n').length;
	assert.ok(lines <= 60, `UI 状态口径小节要 ≤60 行，实际 ${lines} 行`);
});

/* ------------------------------ 收尾 ------------------------------ */

if (failures.length) console.error(`\n${failures.length} 项失败，${passed} 项通过`);

await reportGate({
	name: 'check-web-hub-debt',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败，${passed} 项通过` : `全部通过（${passed} 项）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `全部通过（${passed} 项）` },
});