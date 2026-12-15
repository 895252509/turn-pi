#!/usr/bin/env node
/**
 * 效率报表：读 `runtime/hub/metrics.jsonl`，按 CARD / stage / stepId / planId / rootPlanId 五维打印。
 *
 *   node scripts/report-hub-metrics.mjs                 # 最近 30 天
 *   node scripts/report-hub-metrics.mjs --days 7
 *   node scripts/report-hub-metrics.mjs --agent backend --stage develop
 *   node scripts/report-hub-metrics.mjs --json          # 给脚本 / 模型读
 *
 * 数据由 `server/hub/metrics.ts` 在任务进终态时追加；这里只读，不写盘。
 * 评估口径见 docs/known-issues.md（原 docs/hub.md）「效率统计」：每 CARD 的 tokens/分钟、单任务 calls 中位数、
 * 各 stage 的 token 占比、同一步的 rejects 次数（rejects 最能反映目标写得清不清楚）。
 */

import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const metrics = await import(join(root, 'server/hub/metrics.ts'));

function parseArgs(argv) {
	const args = { days: 30, agent: null, stage: null, json: false };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--json') args.json = true;
		else if (arg === '--days') args.days = Number.parseInt(argv[++i] ?? '', 10) || 30;
		else if (arg.startsWith('--days=')) args.days = Number.parseInt(arg.slice('--days='.length), 10) || 30;
		else if (arg === '--agent') args.agent = argv[++i] ?? null;
		else if (arg.startsWith('--agent=')) args.agent = arg.slice('--agent='.length) || null;
		else if (arg === '--stage') args.stage = argv[++i] ?? null;
		else if (arg.startsWith('--stage=')) args.stage = arg.slice('--stage='.length) || null;
		else if (arg === '-h' || arg === '--help') {
			console.log('用法: node scripts/report-hub-metrics.mjs [--days N] [--agent CARD] [--stage develop|merge|cleanup] [--json]');
			process.exit(0);
		} else {
			console.error(`不认识的参数：${arg}`);
			process.exit(2);
		}
	}
	if (!Number.isFinite(args.days) || args.days <= 0) args.days = 30;
	return args;
}

/* ------------------------------ 格式化 ------------------------------ */

/** 中日韩字符占两列：不对齐的表在终端里就是一团。 */
function displayWidth(text) {
	let width = 0;
	for (const char of String(text)) {
		const code = char.codePointAt(0) ?? 0;
		width += code > 0x2e7f && code < 0xff61 ? 2 : 1;
	}
	return width;
}

function pad(text, width) {
	const value = String(text);
	return value + ' '.repeat(Math.max(0, width - displayWidth(value)));
}

/** 缺值统一显示成 `—`：`-` 太容易和「真的等于 0」混淆，也不能让 0.0 冒充真实值。 */
const MISSING = '—';

function fmtInt(value) {
	return Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : MISSING;
}

function fmtK(value) {
	if (!Number.isFinite(value) || value === 0) return MISSING;
	if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
	if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
	return String(Math.round(value));
}

function fmtMinutes(ms) {
	// activeMs = 0 / 缺失 = 没测到：显示占位符，不要 0.0m。
	if (!Number.isFinite(ms) || ms <= 0) return MISSING;
	const minutes = ms / 60_000;
	return minutes >= 10 ? `${Math.round(minutes)}m` : `${minutes.toFixed(1)}m`;
}

function fmtRate(rate) {
	return Number.isFinite(rate) ? `${Math.round(rate * 100)}%` : MISSING;
}

function fmtTokensPerMinute(value) {
	// 算不出来（没 tokens / 没 active 时长）就是 null：`—`，不是 Infinity / 0.0/m。
	return Number.isFinite(value) && value > 0 ? `${fmtK(value)}/m` : MISSING;
}

/** 一维一张表：列固定，别按数据变——五张表能竖着对比才有用。 */
const TABLE_COLUMNS = [
	{ title: '名称', get: (bucket) => bucket.key },
	{ title: '任务', get: (bucket) => fmtInt(bucket.tasks), right: true },
	{ title: '完成', get: (bucket) => fmtInt(bucket.done), right: true },
	{ title: '失败', get: (bucket) => fmtInt(bucket.failed), right: true },
	{ title: '取消', get: (bucket) => fmtInt(bucket.cancelled), right: true },
	{ title: '成功率', get: (bucket) => fmtRate(bucket.successRate), right: true },
	{ title: 'tokens/任务', get: (bucket) => fmtK(bucket.tokensMean), right: true },
	{ title: 'tokens/分钟', get: (bucket) => fmtTokensPerMinute(bucket.tokensPerMinute), right: true },
	{ title: 'calls/任务', get: (bucket) => (Number.isFinite(bucket.callsMean) ? bucket.callsMean.toFixed(1) : MISSING), right: true },
	{ title: 'active 均值', get: (bucket) => fmtMinutes(bucket.activeMsMean), right: true },
	{ title: 'rejects', get: (bucket) => fmtInt(bucket.rejects), right: true },
];

function printTable(title, buckets) {
	console.log(`\n${title}`);
	if (!buckets.length) {
		console.log('  （没有数据）');
		return;
	}
	const rows = buckets.map((bucket) => TABLE_COLUMNS.map((column) => String(column.get(bucket))));
	const widths = TABLE_COLUMNS.map((column, index) =>
		Math.max(displayWidth(column.title), ...rows.map((row) => displayWidth(row[index]))),
	);
	const line = (cells) =>
		cells
			.map((cell, index) => (TABLE_COLUMNS[index].right ? ' '.repeat(widths[index] - displayWidth(cell)) + cell : pad(cell, widths[index])))
			.join('  ')
			.trimEnd();
	console.log(`  ${line(TABLE_COLUMNS.map((column) => column.title))}`);
	console.log(`  ${widths.map((width) => '-'.repeat(width)).join('  ')}`);
	for (const row of rows) console.log(`  ${line(row)}`);
}

function fmtTime(value) {
	if (!value) return '-';
	const date = new Date(value);
	const pad2 = (num) => String(num).padStart(2, '0');
	return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function printRecent(rows) {
	console.log('\n最近 10 条明细');
	if (!rows.length) {
		console.log('  （没有数据）');
		return;
	}
	const recent = [...rows].sort((a, b) => (b.endedAt ?? b.createdAt ?? 0) - (a.endedAt ?? a.createdAt ?? 0)).slice(0, 10);
	// `主脑` 是单独一列（K3）：与班次 tokens 并列，**不相加**；取不到就是 `—`，不是 0。
	const header = ['结束', '任务', '岗位', '阶段', '状态', 'tokens', '主脑', 'calls', 'active', 'rejects'];
	const body = recent.map((row) => [
		fmtTime(row.endedAt ?? row.createdAt),
		row.taskId,
		row.agent || '-',
		row.stage || '-',
		row.status,
		fmtK(row.tokens),
		fmtK(row.parentUsage?.total ?? null),
		fmtInt(row.calls),
		fmtMinutes(row.activeMs),
		fmtInt(row.rejects),
	]);
	const widths = header.map((title, index) => Math.max(displayWidth(title), ...body.map((cells) => displayWidth(cells[index]))));
	const line = (cells) => cells.map((cell, index) => pad(cell, widths[index])).join('  ').trimEnd();
	console.log(`  ${line(header)}`);
	console.log(`  ${widths.map((width) => '-'.repeat(width)).join('  ')}`);
	for (const cells of body) console.log(`  ${line(cells)}`);
}

/* ------------------------------ 主流程 ------------------------------ */

const args = parseArgs(process.argv.slice(2));
const since = Date.now() - args.days * 86_400_000;
const { rows, skipped } = await metrics.readMetrics({ since });
const filtered = rows.filter(
	(row) => (!args.agent || row.agent === args.agent) && (!args.stage || row.stage === args.stage),
);
const summary = metrics.summarize(filtered);

if (args.json) {
	console.log(
		JSON.stringify(
			{
				days: args.days,
				since,
				skipped,
				filter: { agent: args.agent, stage: args.stage },
				recent: [...filtered]
					.sort((a, b) => (b.endedAt ?? b.createdAt ?? 0) - (a.endedAt ?? a.createdAt ?? 0))
					.slice(0, 10),
				...summary,
			},
			null,
			2,
		),
	);
	process.exit(0);
}

const scope = [
	`最近 ${args.days} 天`,
	args.agent ? `岗位=${args.agent}` : '',
	args.stage ? `阶段=${args.stage}` : '',
	`共 ${summary.total} 个终态任务`,
	skipped ? `跳过 ${skipped} 行脏数据` : '',
]
	.filter(Boolean)
	.join(' · ');
console.log(scope);
if (!summary.total) {
	console.log('\n还没有效率数据：任务进终态（done / failed / cancelled）后才会写 metrics.jsonl。');
	process.exit(0);
}
printTable('按岗位（CARD）', summary.agent);
printTable('按阶段（stage）', summary.stage);
printTable('按步骤（stepId）', summary.stepId);
printTable('按计划（planId）', summary.planId);
printTable('按根计划（rootPlanId）', summary.rootPlanId);
// 主脑开销（K3）：单独一行，与上面五张表的班次 tokens 并列，**不混加**。
console.log(
	`\n主脑（派活者）开销：${fmtK(summary.parent.tokens)}${summary.parent.tokens == null ? '' : ' tokens'}（与班次并列、不混加；${summary.parent.unknown} 单没取到或旧行未记）`,
);
printRecent(filtered);
