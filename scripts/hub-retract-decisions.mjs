#!/usr/bin/env node
/**
 * 收回（retract）自己发出去、已经没人会答的决策请求 —— **留痕的「不回答」**。
 *
 *   node scripts/hub-retract-decisions.mjs --retract <req-id>=<具体理由> [--retract ...] [--dir <目录>] [--yes]
 *
 * 为什么是脚本而不是 HTTP 接口：
 *   1. 收回是**请求方**（主脑会话）的权利，而 `/api/hub/decision` 是用户通道（kind:'user'），
 *      没有会话身份；要让主脑能撤自己的问题，就得在运行时里再加一个带 ACL 的端点，
 *      把「谁能撤别人的问题」变成鉴权问题 —— 为一次性清理不值得。
 *   2. 决策的真相在磁盘（`<runtime>/hub/decisions/<id>.json`，见 `server/hub/decisions.ts` 的
 *      「磁盘是真相」），服务端每次列表都重新读盘 → 外部改文件**立刻生效，不用重启**。
 *   3. 运维动作默认 dry-run、幂等（非 pending 跳过），比一个能被误触的接口安全。
 *
 * 落盘内容（与页面上的「清除」同一套语义，`server/hub/decisions.ts` 的 `clearRequest`）：
 *   - `status: 'deferred'`（所有「还在等答案」的读侧都按 pending 过滤 → 刷新/重启后不复现）；
 *   - `cleared: { at, cause: 'requester-retracted', reason, by: { kind: 'script', sessionId } }`；
 *   - `path` 追加一条 `{ sessionId, at, note: '收回（不回答）：<理由>' }`。
 *   **不改任何任务状态、不唤醒任何任务**（这个脚本只写决策文件）。
 *
 * 退出码：0 = 全部处理/跳过；1 = 有 id 找不到 / 文件坏 / 参数错。
 */

import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SESSION_ID = 'script:hub-retract-decisions';
const ID_RE = /^req-[a-z0-9-]{4,40}$/;

function usage(message) {
	if (message) console.error(`错误：${message}\n`);
	console.error(
		[
			'用法：node scripts/hub-retract-decisions.mjs --retract <req-id>=<理由> [--retract ...] [--dir <目录>] [--yes]',
			'',
			'  --retract id=理由  要收回的决策 + 具体理由（可重复；理由必须能看懂，不许统一一句）',
			'  --dir <目录>       决策目录（默认 PI_HUB_DECISIONS_DIR / PI_RUNTIME_DIR/hub/decisions / <repo>/runtime/hub/decisions）',
			'  --yes              真的落盘；不加就是 dry-run',
			'',
			'幂等：已经不是 pending 的会跳过，所以重复执行不会出错。',
		].join('\n'),
	);
	process.exit(1);
}

function parseArgs(argv) {
	const items = [];
	let dir = null;
	let yes = false;
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === '--yes') {
			yes = true;
			continue;
		}
		if (arg === '--dir') {
			dir = argv[index + 1] ?? null;
			if (!dir) usage('--dir 后面要跟目录');
			index += 1;
			continue;
		}
		if (arg === '--retract') {
			const raw = argv[index + 1] ?? '';
			index += 1;
			const split = raw.indexOf('=');
			if (split <= 0) usage(`--retract 要写成 <id>=<理由>，收到的是 ${JSON.stringify(raw)}`);
			const id = raw.slice(0, split).trim();
			const reason = raw.slice(split + 1).trim();
			if (!ID_RE.test(id)) usage(`不是合法的决策 id：${id}`);
			if (!reason) usage(`${id} 的理由是空的（理由要具体到能看懂）`);
			if (reason.length > 500) usage(`${id} 的理由超过 500 字`);
			items.push({ id, reason });
			continue;
		}
		if (arg === '--help' || arg === '-h') usage();
		usage(`不认识的参数：${arg}`);
	}
	if (!items.length) usage('至少要有一个 --retract <id>=<理由>');
	const seen = new Set();
	for (const item of items) {
		if (seen.has(item.id)) usage(`同一个 id 给了两次：${item.id}`);
		seen.add(item.id);
	}
	return { items, dir, yes };
}

/** 目录解析顺序与 `server/paths.ts` 一致（env 优先，其次仓库根的 runtime/）。 */
function decisionsDir(explicit) {
	if (explicit) return resolve(explicit);
	if (process.env.PI_HUB_DECISIONS_DIR) return resolve(process.env.PI_HUB_DECISIONS_DIR);
	const runtime = process.env.PI_RUNTIME_DIR ? resolve(process.env.PI_RUNTIME_DIR) : join(root, 'runtime');
	return join(runtime, 'hub', 'decisions');
}

const { items, dir: dirArg, yes } = parseArgs(process.argv.slice(2));
const dir = decisionsDir(dirArg);

console.log(`决策目录：${dir}`);
console.log(`模式：${yes ? '落盘（--yes）' : 'dry-run（加 --yes 才落盘）'}`);

let failed = 0;
const rows = [];
for (const { id, reason } of items) {
	const path = join(dir, `${id}.json`);
	let request;
	try {
		request = JSON.parse(readFileSync(path, 'utf8'));
	} catch (error) {
		failed += 1;
		rows.push({ id, status: '(读不到)', action: `FAIL：${error instanceof Error ? error.message : String(error)}`, reason });
		continue;
	}
	if (request?.id !== id) {
		failed += 1;
		rows.push({ id, status: String(request?.status ?? '?'), action: `FAIL：文件里的 id 是 ${String(request?.id)}`, reason });
		continue;
	}
	if (request.status !== 'pending') {
		// 幂等：已经落定（含之前清过）的跳过，不覆盖别人的答案 / 留痕。
		rows.push({ id, status: String(request.status), action: `skip（已经是 ${request.status}）`, reason });
		continue;
	}
	const at = Date.now();
	const next = {
		...request,
		status: 'deferred',
		cleared: { at, cause: 'requester-retracted', reason, by: { kind: 'script', sessionId: SESSION_ID } },
		path: [
			...(Array.isArray(request.path) ? request.path : []),
			{ sessionId: SESSION_ID, at, note: `收回（不回答）：${reason}` },
		],
		updatedAt: at,
	};
	if (yes) {
		// 与 `server/hub/decisions.ts` 的 save() 同样的原子写：.tmp + rename。
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
		renameSync(tmp, path);
		rows.push({ id, status: 'pending', action: 'deferred（已落盘）', reason });
	} else {
		rows.push({ id, status: 'pending', action: 'would defer（dry-run，未落盘）', reason });
	}
}

console.log('');
for (const row of rows) {
	console.log(`- ${row.id}  [${row.status}]  ${row.action}`);
	console.log(`    理由：${row.reason}`);
}

// 清完之后的 pending 一览：报告里的「清理前后对比」直接抄这里。
let pending = [];
try {
	pending = readdirSync(dir)
		.filter((name) => name.endsWith('.json'))
		.map((name) => {
			try {
				return JSON.parse(readFileSync(join(dir, name), 'utf8'));
			} catch {
				return null;
			}
		})
		.filter((request) => request?.status === 'pending')
		.map((request) => request.id)
		.sort();
} catch (error) {
	failed += 1;
	console.error(`读不了决策目录：${error instanceof Error ? error.message : String(error)}`);
}

console.log('');
console.log(`pending 还剩 ${pending.length} 条${pending.length ? `：${pending.join('  ')}` : ''}`);
if (failed) {
	console.error(`${failed} 条没处理成功`);
	process.exit(1);
}
