#!/usr/bin/env node
/**
 * 回归检查：任务卡片上的「等谁」由 fold 的 `debt.owedBy` 驱动，不是从状态词猜出来的。
 *
 *   node scripts/check-web-hub-debt.mjs
 *
 * 为什么单独一个门禁：状态词（「已暂停」「等决策」）只是 fold 的**投影标签**，它回答不了
 * 「该谁动手」——「已暂停」可能是等主脑 `hub_send`，也可能是等系统续跑。真正的语义在
 * `(debt, exec, outcome)` 三个字段里（`server/hub/task-fold.ts`），映射纯函数是
 * `web/src/lib/hub-debt.ts`（零依赖，node 22 剥类型后可直接 import）。
 *
 * 断言：
 *   ① 12 个情形（+ 交棒 owedBy=user 的变体）→ `word` / `who` / `next` 逐行对得上；
 *   ② 反向：`status` **不参与**「等谁」的判断（同一个 shape 换 12 个状态词，输出必须一字不差）；
 *      源码里也不许出现按状态分支的写法（真红，不是靠读注释）；
 *   ③ 未知：拿不到 `debt` / `exec` / `outcome` 时是「未知（无状态依据）」，不猜成某个状态、
 *      不省略、也不回落到旧状态词；HubView 把这三个字段原样传进去（`outcome: task.final`）；
 *   ④ 颜色仍是 `hub-tone.ts` 的语义分档（`taskTone` 由 debt / exec / outcome 推出），
 *      未知不上色；文字本身能独立识别（每个状态词都是中文、非空）；
 *   ⑤ 状态词与 `hub-status.ts` 的 `TASK_STATUS_LABELS` 一致（两份表不许漂），
 *      文档 `docs/known-issues.md` 的「门禁对齐表 · UI 状态口径」在且把「投影 / 等谁」写清楚（该小节 ≤60 行）。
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

/* ------------------------------ ① 12 情形 → 文案 ------------------------------ */

/** 情形（服务端 `TASK_SITUATION_SHAPE`）→ 期望文案。表就是验收判据。 */
const EXPECT = {
	queued: ['排队', '等系统起会话', '系统会自动起会话，不用催'],
	running: ['在跑', '执行中', '等这一轮跑完'],
	paused: ['已暂停', '等主脑恢复', 'hub_send 一句就能续'],
	waiting: ['等决策', '等主脑答', '答完自动续跑'],
	blocked: ['等决定', '等你决定', '给出决定后解挂'],
	exhausted: ['预算用尽', '等你决定', '加时 / 收尾 / 放弃'],
	reported: ['待验收', '等主脑验收', '主脑验收通过后进收尾'],
	closing: ['收尾中', '系统在收尾', '合并与清理自动跑，不用催'],
	interrupted: ['已中断', '等系统续跑', '重启后自动续跑或补记账'],
	done: ['完成', null, null],
	failed: ['失败', null, null],
	cancelled: ['已取消', null, null],
};

/** 情形 → `debtLabel` 的入参（debt 用服务端映射表那一行的 owedBy / actions）。 */
function shapeInput(status) {
	const shape = fold.TASK_SITUATION_SHAPE[status];
	assert.ok(shape, `服务端没有情形 ${status}`);
	return {
		status,
		exec: shape.exec,
		outcome: shape.outcome,
		debt: shape.owedBy ? { owedBy: shape.owedBy, actions: [...shape.actions], since: 0 } : null,
	};
}

await ok('① 12 个情形 → word / who / next 逐行对得上', () => {
	assert.deepEqual(
		Object.keys(EXPECT).sort(),
		[...fold.TASK_SITUATIONS].sort(),
		'期望表要覆盖服务端情形的全部 12 个值（加情形必须同时加一行文案）',
	);
	for (const [status, [word, who, next]] of Object.entries(EXPECT)) {
		assert.deepEqual(debt.debtLabel(shapeInput(status)), { word, who, next }, `情形 ${status} 的文案`);
	}
});

await ok('①b 交棒（waiting）由事件细化 owedBy：main → 等主脑答 / user → 等你答', () => {
	const frozen = { status: 'waiting', exec: 'frozen', outcome: null };
	assert.deepEqual(debt.debtLabel({ ...frozen, debt: { owedBy: 'user', actions: ['answer'], since: 0 } }), {
		word: '等决策',
		who: '等你答',
		next: '答完自动续跑',
	});
	// 挂住（blocked）也可能是主脑侧的问题，谁动手看 debt，不看状态词。
	assert.deepEqual(debt.debtLabel({ status: 'blocked', exec: 'none', outcome: null, debt: { owedBy: 'main', actions: ['decide'] } }), {
		word: '等决定',
		who: '等主脑决定',
		next: '给出决定后解挂',
	});
});

await ok('①c 每个状态词都是中文且非空（颜色不是唯一信号：文字自己就能读出来）', () => {
	for (const [status] of Object.entries(EXPECT)) {
		const label = debt.debtLabel(shapeInput(status));
		assert.ok(label.word && label.word.trim(), `${status} 的 word 不许为空`);
		assert.match(label.word, /[\u4e00-\u9fa5]/, `${status} 的 word 必须是中文：${label.word}`);
	}
});

/* ------------------------------ ② 反向：不许按 status 猜 ------------------------------ */

await ok('② 反向：同一个 shape 换 12 个状态词，`who` / `next` / `word` 一字不差（status 不参与判断）', () => {
	const shape = shapeInput('paused');
	const base = debt.debtLabel(shape);
	for (const status of fold.TASK_SITUATIONS) {
		assert.deepEqual(
			debt.debtLabel({ ...shape, status }),
			base,
			`status=${status} 把「等谁」改掉了：说明有人在按状态词猜 owedBy`,
		);
	}
	// 状态词与 debt 冲突时，以 debt 为准（fold 的投影才是真相）。
	assert.deepEqual(debt.debtLabel({ status: 'reported', exec: 'frozen', outcome: null, debt: { owedBy: 'user', actions: ['answer'] } }), {
		word: '等决策',
		who: '等你答',
		next: '答完自动续跑',
	});
});

await ok('②b 反向源码：hub-debt.ts 里没有按状态分支的写法', () => {
	const source = read('web/src/lib/hub-debt.ts');
	// 类型守卫（`typeof …status === 'string'`）是允许的：它只判「有没有给」，不判「给了哪个」。
	const code = source
		.split('\n')
		.filter((line) => !/typeof\s+\S*status/.test(line))
		.join('\n');
	assert.doesNotMatch(code, /status\s*(===|==|!==|!=)\s*['"]/, '不许把状态词当分支键：判断该谁动手只能读 debt / exec / outcome');
	assert.doesNotMatch(source, /switch\s*\(\s*status\s*\)/, '不许 switch 状态词');
	assert.doesNotMatch(source, /TASK_STATUS_LABELS/, '「等谁」不该回落到状态标签表');
	assert.doesNotMatch(source, /\[\s*(input\?\.)?status\s*\]/, '不许拿状态词去查表');
	// 非终态、也不是 exec / outcome 值的那 8 个旧名：在这个文件里一个都不该出现。
	for (const status of ['queued', 'paused', 'waiting', 'blocked', 'exhausted', 'reported', 'closing', 'interrupted']) {
		assert.doesNotMatch(source, new RegExp(`\\b${status}\\b`), `hub-debt.ts 里不许出现状态字面量 ${status}（判断该谁动手不读状态词）`);
	}
});

/* ------------------------------ ③ 未知就显示未知 ------------------------------ */

/** 缺任一依据的输入：必须显示未知（不许拿状态词兜底）。 */
const UNKNOWN_INPUTS = [
	{ status: 'paused' }, // 旧服务：只有状态词
	{ status: 'paused', debt: null }, // 有状态词、没 exec / outcome
	{ status: 'done', exec: 'none', debt: null }, // 缺 outcome：不许猜成「完成」
	{ status: 'running', debt: { owedBy: 'executor', actions: ['execute'] } }, // 缺 exec / outcome
	{ status: 'reported', exec: 'none' }, // 连 debt 字段都没有（旧服务）
	{},
	null,
	undefined,
];

await ok('③ 拿不到 debt / exec / outcome → 「未知（无状态依据）」，不猜、不省略', () => {
	for (const input of UNKNOWN_INPUTS) {
		const label = debt.debtLabel(input);
		assert.equal(label.word, debt.DEBT_UNKNOWN_LABEL, `${JSON.stringify(input)} 必须显示未知文案`);
		assert.match(label.word, /无状态依据/, '未知文案要说明「没有依据」');
		assert.equal(label.who, null, '未知时不编「等谁」');
	}
	// 反向：旧服务给的 paused 不许被当成「已暂停 · 等主脑恢复」
	const legacy = debt.debtLabel({ status: 'paused' });
	assert.notEqual(legacy.word, hub.TASK_STATUS_LABELS.paused, '旧服务只有状态词时不许回落成「已暂停」');
	assert.notEqual(legacy.who, '等主脑恢复', '旧服务不许猜成等主脑');
	// 缺 status 但有依据：判断照旧（不是「未知」）。
	const noStatus = debt.debtLabel({ exec: 'frozen', debt: { owedBy: 'main', actions: ['send'] }, outcome: null });
	assert.deepEqual(noStatus, { word: '已暂停', who: '等主脑恢复', next: 'hub_send 一句就能续' });
});

await ok('③b HubView 把 fold 的三个字段原样传给 debtLabel（outcome: task.final）', () => {
	const view = read('web/src/components/HubView.tsx');
	assert.match(view, /debtLabel\(\{[\s\S]{0,200}?status: task\.status/, '任务行要用 debtLabel');
	assert.match(view, /debtLabel\(\{[\s\S]{0,200}?debt: task\.debt/, 'debt 要原样传（缺字段靠 undefined 判未知）');
	assert.match(view, /debtLabel\(\{[\s\S]{0,200}?exec: task\.exec/, 'exec 要原样传');
	assert.match(view, /debtLabel\(\{[\s\S]{0,200}?outcome: task\.final/, '落地结果读 fold 的 final（不是 worker 自述的 outcome）');
	assert.match(view, /\{label\.word\}/, '徽标要渲染 word');
	assert.match(view, /label\.who/, '徽标要把 who 渲染出来（只有列表行才允许省，且 title 里必须有）');
	assert.match(view, /debtTooltip\(label\)/, 'title / tooltip 必须带全（word · who · next）');
	assert.doesNotMatch(view, /statusLabel\(task\.status\)/, '状态徽标不再只显示状态词');
});

/* ------------------------------ ④ 颜色语义分档 ------------------------------ */

await ok('④ 任务色仍是 hub-tone 的语义分档，未知不上色', () => {
	assert.equal(tone.taskTone({ exec: 'running', debt: { owedBy: 'executor', actions: ['execute'] }, outcome: null }), 'accent');
	assert.equal(tone.taskTone({ exec: 'frozen', debt: { owedBy: 'main', actions: ['send'] }, outcome: null }), 'warn');
	assert.equal(tone.taskTone({ exec: 'none', debt: { owedBy: 'user', actions: ['decide'] }, outcome: null }), 'warn');
	assert.equal(tone.taskTone({ exec: 'none', debt: null, outcome: 'done' }), 'ok');
	assert.equal(tone.taskTone({ exec: 'none', debt: null, outcome: 'failed' }), 'err');
	assert.equal(tone.taskTone({}), 'none', '未知 / 缺字段不上色');
	assert.equal(tone.taskTone(null), 'none');
	const view = read('web/src/components/HubView.tsx');
	assert.match(
		view,
		/withTone\('hub-status', taskTone\(\{ exec: task\.exec, debt: task\.debt, outcome: task\.final \}\)\)/,
		'徽标颜色来自 taskTone，且 outcome 读 fold 的 final（不是 worker 自述）',
	);
});

/* ------------------------------ ⑤ 标签表不漂 + 文档 ------------------------------ */

await ok('⑤ 状态词与 hub-status.ts 的 TASK_STATUS_LABELS 一致（两份表不许漂）', () => {
	for (const [status, [word]] of Object.entries(EXPECT)) {
		assert.equal(word, hub.TASK_STATUS_LABELS[status], `${status} 的 word 要与 TASK_STATUS_LABELS 一致`);
	}
	assert.ok(!Object.values(hub.TASK_STATUS_LABELS).includes(debt.DEBT_UNKNOWN_LABEL), '未知文案不该混进正常标签表');
});

await ok('⑤b docs/known-issues.md「门禁对齐表 · UI 状态口径」：状态词 = 投影，等谁 = debt.owedBy', () => {
	assert.ok(exists('docs/known-issues.md'), '缺少 docs/known-issues.md（门禁对齐表与 UI 状态口径）');
	const doc = read('docs/known-issues.md');
	const start = doc.indexOf('### UI 状态口径');
	assert.ok(start >= 0, 'docs/known-issues.md 缺少「### UI 状态口径」小节（原 docs/hub-ui-status.md 已并入文档整理后的门禁对齐表）');
	const rest = doc.slice(start + 1);
	const next = rest.search(/\n#{2,3} /);
	const section = next >= 0 ? rest.slice(0, next + 1) : rest;
	assert.match(section, /投影/, 'UI 状态口径要写清状态词是投影');
	assert.match(section, /debt\.owedBy/, 'UI 状态口径要写清「等谁」来自 debt.owedBy');
	for (const status of fold.TASK_SITUATIONS) {
		assert.match(section, new RegExp(`\\b${status}\\b`), `UI 状态口径要写清 ${status} 显示什么`);
	}
	assert.match(section, /未知（无状态依据）/, 'UI 状态口径要写清未知规则');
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
