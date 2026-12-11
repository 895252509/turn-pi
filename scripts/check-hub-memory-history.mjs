#!/usr/bin/env node
/**
 * 回归检查：`MEMORY.md` 的版本树（append-only）+ 回滚 + 失败不记账。
 *
 *   node scripts/check-hub-memory-history.mjs
 *
 * 为什么需要它：`MEMORY.md` 原来只留一层 `.bak` —— **写第二次，第一版就永远没了**。
 * 而模型今天就在自己改 `MEMORY.md`（`hub_memory` 工具那条路），整合会话还要接着改。
 * 这一单的判据只有一条：**`MEMORY.md` 的任何字节变化都必须伴随一条 index 记录**。
 *
 * 断言编号（每条都要能单独红）：
 *  ①  写一次 → `history/` 多一份内容文件 + `index.jsonl` 多一行，且
 *      `sha256(内容文件) == index.hash == sha256(MEMORY.md)`；
 *  ②  连写三次 → 三版都在，且**旧两版字节不变**（写后复算 sha256 与写前相同）；
 *  ③  回滚 → `MEMORY.md` 与目标版**逐字节**相同（Buffer.equals），新版本 `reason=rollback`
 *      且 `rollbackOf` 指对；
 *  ④  回滚不改历史：回滚后所有旧版本文件的 sha256 全不变；
 *  ⑤  失败写不记账：空 / 超长 / 含密钥被拒 → history 条数不变、`MEMORY.md` 不变；
 *  ⑥  fork-copy 留痕：fork 出的子卡 index 第一行 `reason=fork-copy`、`note` 里有父卡 id；
 *  ⑦  index 只追加：两路并发写，两行都在且都是合法 JSON（O_APPEND + 整行落盘）；
 *  ⑧  老卡兼容：没有 `history/` 的卡读 `MEMORY.md` 正常，第一次写才创建 `history/`；
 *  ⑨  清空留痕：`clear` 那一版记的是**被清掉的正文**（回滚到它 = 撤销清空），不是空内容；
 *  ⑩  保留策略：超上限只删**最老且不是当前版**的内容文件，**index 行一行不少**，
 *      读侧对缺失那版报 `available:false`，取正文报 `E_VERSION_PRUNED`；
 *  ⑪  路由接线：三个 API（history 列表 / 单版正文 / rollback）真的注册在 `server/index.ts` 里
 *      —— 函数实现了但没接路由，页面只会拿到 404，这是没有红灯的那种错。
 *
 * 用**真的** `hub/memory.ts` 与 `agent/cards.ts`（`PI_AGENTS_DIR` 指临时目录，卡与记忆都真落盘）。
 * 不起 HTTP 服务：⑪ 是静态接线断言，真起服务属于 `check-server` 那一层。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-memory-history-'));
const agentsDir = join(sandbox, 'agents');
process.env.PI_AGENTS_DIR = agentsDir;
process.env.PI_RUNTIME_DIR = sandbox;

const paths = await import(join(root, 'server/paths.ts'));
const memory = await import(join(root, 'server/hub/memory.ts'));
const agentCards = await import(join(root, 'server/agent/cards.ts'));
const memoryHistory = await import(join(root, 'server/memory-history.ts'));

/* ------------------------------ 红线自证 ------------------------------ */

assert.equal(paths.AGENTS_DIR, resolve(agentsDir), '夹具前提：AGENTS_DIR 必须落在临时沙箱里（不许写 runtime/）');
assert.equal(typeof memory.writeMemoryDoc, 'function', '缺少 writeMemoryDoc');
assert.equal(typeof memory.rollbackMemoryDoc, 'function', '缺少 rollbackMemoryDoc（本单的核心）');
assert.equal(typeof memory.readMemoryDocVersions, 'function', '缺少 readMemoryDocVersions');
assert.equal(memory.MEMORY_DOC_MAX, 4096, 'MEMORY_DOC_MAX 变了：⑤⑩ 的边界要跟着改');
assert.equal(typeof memoryHistory.pruneMemoryHistory, 'function', '缺少 pruneMemoryHistory（⑩ 要能直接验保留策略）');
assert.equal(memoryHistory.MEMORY_VERSION_MAX, 500, '保留策略上限变了：⑩ 的说明与任务书要跟着改');
assert.equal(memoryHistory.MEMORY_HISTORY_MAX_BYTES, 1024 * 1024, '保留策略上限变了：⑩ 的说明与任务书要跟着改');

/* ------------------------------ 夹具 ------------------------------ */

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
		console.error('     ', error instanceof Error ? error.stack ?? error.message : String(error));
	}
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const historyDir = (id) => join(paths.AGENTS_DIR, id, 'memory', 'history');
const memoryDoc = (id) => join(paths.AGENTS_DIR, id, 'memory', 'MEMORY.md');
const indexFile = (id) => join(historyDir(id), 'index.jsonl');
const readIndex = (id) =>
	existsSync(indexFile(id))
		? readFileSync(indexFile(id), 'utf8')
				.split('\n')
				.filter((line) => line.trim())
				.map((line) => JSON.parse(line))
		: [];
const contentFiles = (id) => (existsSync(historyDir(id)) ? readdirSync(historyDir(id)).filter((name) => name.endsWith('.md')) : []);

/** 写一张真 CARD.md（fork 那条断言要用真的 `forkAgent`）。 */
function writeCard(id, { kind = 'domain', domain = 'docs', body = '夹具卡正文。' } = {}) {
	const dir = join(paths.AGENTS_DIR, id);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, 'CARD.md'),
		[
			'---',
			`id: ${id}`,
			`kind: ${kind}`,
			`domain: ${domain}`,
			'appliesTo: []',
			'tools: [read, bash]',
			'mcp: []',
			'skills: []',
			'model: ""',
			'thinking: high',
			`description: "${id} 的夹具说明"`,
			'parent: null',
			'forkedAt: null',
			'forkOffset: 0',
			'expiresAt: null',
			'external: false',
			'maxActive: 1',
			'status: active',
			'---',
			'',
			body,
			'',
		].join('\n'),
		'utf8',
	);
}

const DOC_A = '# 岗位记忆\n\n- 先跑基线闸门';
const DOC_B = '# 岗位记忆\n\n- 基线数字每单都不同\n- 别照记忆写';
const DOC_C = '# 岗位记忆\n\n## 坑\n- .bak 只有一层，第二次写就丢史';
/** `writeMemoryDoc` 落盘的字节：trim 后的正文 + 一个末行换行（与实现同口径）。 */
const bytesOf = (text) => Buffer.from(`${String(text).trim()}\n`, 'utf8');

/* ------------------------------ ① 写一次就留档 ------------------------------ */

let firstAgent = 'agent-hist-1';
await ok('① 写一次 → 内容文件 + index 行都在，hash == sha256(内容) == sha256(MEMORY.md)', async () => {
	writeCard(firstAgent);
	const result = await memory.writeMemoryDoc(firstAgent, DOC_A);
	const files = contentFiles(firstAgent);
	assert.equal(files.length, 1, `①：history/ 该有 1 份内容文件，实际 ${files.length} 份`);
	const rows = readIndex(firstAgent);
	assert.equal(rows.length, 1, `①：index.jsonl 该有 1 行，实际 ${rows.length} 行`);
	const row = rows[0];
	const body = readFileSync(join(historyDir(firstAgent), `${row.id}.md`));
	const current = readFileSync(memoryDoc(firstAgent));
	assert.deepEqual(body, current, '①：内容文件与 MEMORY.md 不是逐字节相同');
	assert.equal(row.hash, sha256(body), '①：index.hash ≠ sha256(内容文件)');
	assert.equal(row.hash, sha256(current), '①：index.hash ≠ sha256(MEMORY.md)');
	assert.equal(row.reason, 'manual', `①：默认 reason 该是 manual，实际 ${JSON.stringify(row.reason)}`);
	assert.equal(row.parent, null, '①：第一版的 parent 该是 null');
	assert.match(row.id, /^\d+-[0-9a-f]{8}$/, `①：id 该是 <epochms>-<sha8>，实际 ${JSON.stringify(row.id)}`);
	assert.equal(row.id.split('-')[1], row.hash.slice(0, 8), '①：id 里的 sha8 要与 hash 前 8 位一致');
	assert.equal(row.chars, bytesOf(DOC_A).toString('utf8').length, `①：chars 该是 ${DOC_A.length}，实际 ${row.chars}`);
	assert.ok(result.versionId, '①：writeMemoryDoc 要回 versionId（页面写完要能定位这一版）');
	assert.equal(result.versionId, row.id, '①：回的 versionId 与 index 里那一行不是同一版');
	assert.equal(await memory.readMemoryDoc(firstAgent), DOC_A, '①：写完之后正文读回来还是它自己（readMemoryDoc 会 trim）');
});

/* ------------------------------ ② 连写三版，旧版字节不变 ------------------------------ */

await ok('② 连写三次 → 三版都在，旧两版字节不变（sha256 写后 == 写前）', async () => {
	const agent = 'agent-hist-2';
	writeCard(agent);
	await memory.writeMemoryDoc(agent, DOC_A);
	await memory.writeMemoryDoc(agent, DOC_B);
	const before = new Map(contentFiles(agent).map((name) => [name, sha256(readFileSync(join(historyDir(agent), name)))]));
	assert.equal(before.size, 2, `② 夹具：第二次写之后该有 2 版，实际 ${before.size}`);
	const third = await memory.writeMemoryDoc(agent, DOC_C);
	const after = new Map(contentFiles(agent).map((name) => [name, sha256(readFileSync(join(historyDir(agent), name)))]));
	assert.equal(after.size, 3, `②：第三次写之后该有 3 版，实际 ${after.size}（这就是 .bak 只有一层会丢的那种史）`);
	for (const [name, digest] of before) {
		assert.ok(after.has(name), `②：旧版本 ${name} 的内容文件不见了`);
		assert.equal(after.get(name), digest, `②：旧版本 ${name} 的字节被改了`);
	}
	const rows = readIndex(agent);
	assert.equal(rows.length, 3, `②：index 该有 3 行，实际 ${rows.length}`);
	assert.deepEqual(rows.map((row) => row.id).sort(), rows.map((row) => row.id).sort(), '② 夹具：index 可读');
	assert.equal(rows[2].id, third.versionId, '②：最新一版就是刚写的那版');
	assert.equal(rows[2].parent, rows[1].id, `②：parent 该指上一版 ${rows[1].id}，实际 ${rows[2].parent}`);
	assert.equal(rows[1].parent, rows[0].id, '②：第二版的 parent 指第一版');
	assert.deepEqual(
		rows.map((row) => row.hash),
		[sha256(bytesOf(DOC_A)), sha256(bytesOf(DOC_B)), sha256(bytesOf(DOC_C))],
		'②：三版的 hash 该依次对应三份正文',
	);
});

/* ------------------------------ ③④ 回滚 ------------------------------ */

let rollbackAgent = 'agent-hist-3';
let targetVersion = null;
await ok('③ 回滚 → MEMORY.md 与目标版逐字节相同，新版本 reason=rollback 且 rollbackOf 指对', async () => {
	writeCard(rollbackAgent);
	await memory.writeMemoryDoc(rollbackAgent, DOC_A);
	const first = readIndex(rollbackAgent)[0];
	await memory.writeMemoryDoc(rollbackAgent, DOC_B);
	await memory.writeMemoryDoc(rollbackAgent, DOC_C);
	const result = await memory.rollbackMemoryDoc(rollbackAgent, first.id);
	targetVersion = first.id;

	const current = readFileSync(memoryDoc(rollbackAgent));
	const targetBytes = readFileSync(join(historyDir(rollbackAgent), `${first.id}.md`));
	assert.ok(current.equals(targetBytes), `③：回滚后的 MEMORY.md 与目标版不是逐字节相同（${current.length} vs ${targetBytes.length} 字节）`);
	const rows = readIndex(rollbackAgent);
	assert.equal(rows.length, 4, `③：回滚要**追加**一版，index 该有 4 行，实际 ${rows.length}`);
	const last = rows[rows.length - 1];
	assert.equal(last.reason, 'rollback', `③：新版本的 reason 该是 rollback，实际 ${JSON.stringify(last.reason)}`);
	assert.equal(last.rollbackOf, first.id, `③：rollbackOf 该指 ${first.id}，实际 ${JSON.stringify(last.rollbackOf)}`);
	assert.equal(last.hash, first.hash, '③：新版本的 hash 该等于目标版的 hash');
	assert.equal(result.idempotent, false, '③：回滚到别的版本不该被标成幂等');

	// 只追加、不改写：前三行的字节必须还是原来那三行。
	const rawLines = readFileSync(indexFile(rollbackAgent), 'utf8').split('\n').filter(Boolean);
	assert.equal(rawLines.length, 4, '③：index 该是 4 行');
	const head = rawLines.slice(0, 3).map((line) => JSON.parse(line));
	assert.deepEqual(head.map((row) => row.hash), rows.slice(0, 3).map((row) => row.hash), '③：旧 index 行被改写了');

	// 回滚到当前版也允许（幂等追加）：拒绝它只会让调用方去猜。
	const again = await memory.rollbackMemoryDoc(rollbackAgent, last.id);
	assert.equal(again.idempotent, true, '③：回滚到当前版该被标成幂等追加');
	assert.equal(readIndex(rollbackAgent).length, 5, '③：幂等回滚也要追加一版（历史不许被跳过）');
});

await ok('④ 回滚不改历史：旧版本文件的 sha256 全不变', async () => {
	const before = new Map(contentFiles(rollbackAgent).map((name) => [name, sha256(readFileSync(join(historyDir(rollbackAgent), name)))]));
	await memory.rollbackMemoryDoc(rollbackAgent, targetVersion);
	const after = new Map(contentFiles(rollbackAgent).map((name) => [name, sha256(readFileSync(join(historyDir(rollbackAgent), name)))]));
	for (const [name, digest] of before) {
		assert.ok(after.has(name), `④：旧版本 ${name} 的内容文件被删了`);
		assert.equal(after.get(name), digest, `④：旧版本 ${name} 的字节被改了`);
	}
	// 回滚本身会多一版，但那必须是**新文件**，不许覆盖任何旧文件。
	assert.ok(after.size > before.size, '④：回滚该新增一份内容文件');
});

/* ------------------------------ ⑤ 失败不记账 ------------------------------ */

await ok('⑤ 失败写不记账：空 / 超长 / 含密钥被拒 → history 条数不变、MEMORY.md 不变', async () => {
	const agent = 'agent-hist-4';
	writeCard(agent);
	await memory.writeMemoryDoc(agent, DOC_A);
	const beforeFiles = contentFiles(agent).slice().sort();
	const beforeIndex = readFileSync(indexFile(agent), 'utf8');
	const beforeDoc = readFileSync(memoryDoc(agent), 'utf8');

	const rejects = [
		['   ', 'E_EMPTY'],
		['x'.repeat(memory.MEMORY_DOC_MAX + 1), 'E_MEMORY_LONG'],
		['token ghp_abcdefghijklmnopqrstuvwx', 'E_SECRET'],
	];
	for (const [text, code] of rejects) {
		await assert.rejects(() => memory.writeMemoryDoc(agent, text), (error) => {
			assert.equal(error.code, code, `⑤：期望 ${code}，实际 ${error.code}（${error.message}）`);
			return true;
		}, `⑤：${code} 必须被拒`);
	}
	assert.deepEqual(contentFiles(agent).slice().sort(), beforeFiles, '⑤：被拒的写入留下了内容文件');
	assert.equal(readFileSync(indexFile(agent), 'utf8'), beforeIndex, '⑤：被拒的写入往 index 里记了账');
	assert.equal(readFileSync(memoryDoc(agent), 'utf8'), beforeDoc, '⑤：被拒的写入动了 MEMORY.md');

	// 回滚到不存在的版本也不许记账。
	await assert.rejects(() => memory.rollbackMemoryDoc(agent, '1700000000000-deadbeef'), (error) => {
		assert.equal(error.code, 'E_VERSION', `⑤：期望 E_VERSION，实际 ${error.code}`);
		assert.equal(Number(error.status), 404, '⑤：版本不存在要 404');
		return true;
	});
	assert.equal(readFileSync(indexFile(agent), 'utf8'), beforeIndex, '⑤：失败的回滚往 index 里记了账');
});

/* ------------------------------ ⑥ fork-copy 留痕 ------------------------------ */

await ok('⑥ fork-copy 留痕：子卡 index 第一行 reason=fork-copy，note 里有父卡 id', async () => {
	const parent = 'agent-hist-parent';
	writeCard(parent);
	await memory.writeMemoryDoc(parent, DOC_B);
	const child = await agentCards.forkAgent(parent, { domain: 'docs', name: 'hist-fork' });
	const rows = readIndex(child.id);
	assert.ok(rows.length >= 1, '⑥：子卡该有版本树（fork 复制过去的那份也是 MEMORY.md 的一版）');
	const first = rows[0];
	assert.equal(first.reason, 'fork-copy', `⑥：子卡第一行 reason 该是 fork-copy，实际 ${JSON.stringify(first.reason)}`);
	assert.match(String(first.note ?? ''), new RegExp(parent), `⑥：note 里要有父卡 id ${parent}，实际 ${JSON.stringify(first.note)}`);
	assert.equal(first.hash, sha256(readFileSync(memoryDoc(child.id))), '⑥：fork-copy 那版的 hash 该等于子卡 MEMORY.md 的 sha256');
	assert.deepEqual(
		readFileSync(join(historyDir(child.id), `${first.id}.md`)),
		readFileSync(memoryDoc(child.id)),
		'⑥：fork-copy 的内容文件该与子卡 MEMORY.md 逐字节相同',
	);
	// 父卡没有记忆时不建文件、也不该记账（不制造空版本）。
	writeCard('agent-hist-5');
	const bare = await agentCards.forkAgent('agent-hist-5', { domain: 'docs', name: 'hist-fork-bare' });
	assert.equal(existsSync(indexFile(bare.id)), false, '⑥：父卡没有 MEMORY.md，子卡不该有 history/');
});

/* ------------------------------ ⑦ index 只追加（并发） ------------------------------ */

await ok('⑦ index 只追加：两路并发写，两行都在且都是合法 JSON', async () => {
	const agent = 'agent-hist-6';
	writeCard(agent);
	const writes = [DOC_A, DOC_B, DOC_C].map((text) => memory.writeMemoryDoc(agent, text));
	await Promise.all(writes);
	const raw = readFileSync(indexFile(agent), 'utf8');
	const lines = raw.split('\n');
	assert.equal(lines[lines.length - 1], '', '⑦：index 每行都要以换行结尾（最后一行是空串）');
	const rows = lines.filter(Boolean).map((line) => {
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch (error) {
			assert.fail(`⑦：index 里有一行不是合法 JSON（并发写把行写坏了）：${line}`);
		}
		return parsed;
	});
	assert.equal(rows.length, 3, `⑦：并发写三次该有三行，实际 ${rows.length} 行`);
	const hashes = new Set(rows.map((row) => row.hash));
	assert.equal(hashes.size, 3, '⑦：三份正文该留下三行（互相覆盖 = 静默丢史）');
	assert.deepEqual(
		[...hashes].sort(),
		[sha256(bytesOf(DOC_A)), sha256(bytesOf(DOC_B)), sha256(bytesOf(DOC_C))].sort(),
		'⑦：留下的三行不是这三份正文',
	);
	// 每份内容文件都得在（同毫秒 + 不同内容 → 不同 sha8，不该互相覆盖）。
	assert.equal(contentFiles(agent).length, 3, `⑦：该有 3 份内容文件，实际 ${contentFiles(agent).length}`);
});

/* ------------------------------ ⑧ 老卡兼容 ------------------------------ */

await ok('⑧ 老卡兼容：没有 history/ 的卡读 MEMORY.md 正常，第一次写才创建 history/', async () => {
	const agent = 'agent-hist-7';
	// 老卡：只有 MEMORY.md（人工放进来的），没有 history/、没有 index。
	const dir = join(paths.AGENTS_DIR, agent, 'memory');
	mkdirSync(dir, { recursive: true });
	writeFileSync(memoryDoc(agent), DOC_B, 'utf8');
	assert.equal(existsSync(historyDir(agent)), false, '⑧ 夹具：老卡不该有 history/');
	assert.equal(await memory.readMemoryDoc(agent), DOC_B, '⑧：老卡的 MEMORY.md 照样读得出来');
	assert.deepEqual(await memory.readMemoryDocVersions(agent), [], '⑧：没有历史就是空列表（不报错）');
	await memory.writeMemoryDoc(agent, DOC_A);
	assert.ok(existsSync(indexFile(agent)), '⑧：第一次写才创建 history/index.jsonl');
	assert.equal(readIndex(agent).length, 1, '⑧：老卡的第一次写只该有一行');
	assert.equal(readIndex(agent)[0].parent, null, '⑧：老卡的第一版没有 parent');
	// 非法岗位 id：读侧回空列表，也绝不建目录（历史不能成为新的写入口子）。
	assert.deepEqual(await memory.readMemoryDocVersions('../etc'), [], '⑧：非法岗位 id 该回空列表');
	assert.equal(existsSync(join(paths.AGENTS_DIR, '..', 'etc', 'memory', 'history')), false, '⑧：非法 id 不该建出 history/');
});

/* ------------------------------ ⑨ 清空留痕 ------------------------------ */

await ok('⑨ 清空留痕：clear 那一版记的是被清掉的正文，回滚到它 = 撤销清空', async () => {
	const agent = 'agent-hist-8';
	writeCard(agent);
	await memory.writeMemoryDoc(agent, DOC_A);
	await memory.clearMemoryDoc(agent);
	assert.equal(existsSync(memoryDoc(agent)), false, '⑨：清空之后 MEMORY.md 该没了');
	const rows = readIndex(agent);
	assert.equal(rows.length, 2, `⑨：清空要留一版，index 该有 2 行，实际 ${rows.length}`);
	const clearRow = rows[rows.length - 1];
	assert.equal(clearRow.reason, 'clear', `⑨：reason 该是 clear，实际 ${JSON.stringify(clearRow.reason)}`);
	const body = readFileSync(join(historyDir(agent), `${clearRow.id}.md`));
	assert.deepEqual(body, bytesOf(DOC_A), '⑨：clear 那版该记被清掉的正文（记空内容会让回滚变成非法写）');
	assert.ok(body.length > 0, '⑨：clear 那版不该是空内容');
	const back = await memory.rollbackMemoryDoc(agent, clearRow.id);
	assert.equal(back.idempotent, false, '⑨ 夹具：清空后当前版本已不是它');
	assert.equal(await memory.readMemoryDoc(agent), DOC_A, '⑨：回滚到 clear 那版要能撤销清空');
	// 没有旧版时清空是 no-op：不该记一版空内容。
	const bare = 'agent-hist-8b';
	writeCard(bare);
	await memory.clearMemoryDoc(bare);
	assert.equal(existsSync(indexFile(bare)), false, '⑨：没有旧版时清空不该记账');
});

/* ------------------------------ ⑩ 保留策略 ------------------------------ */

await ok('⑩ 保留策略：只删最老且不是当前版的内容文件，index 行一行不少，缺失那版报 available:false', async () => {
	const agent = 'agent-hist-9';
	writeCard(agent);
	const dir = memoryHistory.memoryHistoryDir(join(paths.AGENTS_DIR, agent, 'memory'));
	for (const text of [DOC_A, DOC_B, DOC_C, '# 岗位记忆\n\n- 第四版']) await memory.writeMemoryDoc(agent, text);
	const rows = readIndex(agent);
	assert.equal(rows.length, 4, `⑩ 夹具：先有四版，实际 ${rows.length}`);
	assert.equal(contentFiles(agent).length, 4, '⑩ 夹具：四份内容文件都在');

	// 上限压低到 2 版（生产用 500 版 / 1MB；造 501 版太慢，判据一样）。
	const removed = await memoryHistory.pruneMemoryHistory(dir, rows[3].id, { max: 2, maxBytes: 1024 * 1024 });
	assert.equal(removed.length, 2, `⑩：上限 2 版时该删掉最老的 2 版，实际删了 ${removed.length} 版`);
	assert.deepEqual(removed, [rows[0].id, rows[1].id], '⑩：该删的是最老的两版');
	assert.ok(existsSync(join(historyDir(agent), `${rows[2].id}.md`)), '⑩：较新的那版被删了');
	assert.ok(existsSync(join(historyDir(agent), `${rows[3].id}.md`)), '⑩：当前版被删了（当前版永不删）');
	// index 一行都不许少：删了行就真的不知道曾经有过哪些版本了。
	assert.equal(readIndex(agent).length, 4, '⑩：保留策略把 index 行也删了（append-only 被自己破坏）');

	const list = await memory.readMemoryDocVersions(agent, 50);
	assert.equal(list.length, 4, `⑩：列表该按 index 全量给（4 行），实际 ${list.length}`);
	assert.deepEqual(
		list.map((row) => row.id),
		rows.map((row) => row.id).slice().reverse(),
		'⑩：列表该是倒序（新在前）且与 index 同源',
	);
	assert.equal(list.find((row) => row.id === rows[0].id).available, false, '⑩：内容文件没了要报 available:false（不能假装它还在）');
	assert.equal(list.find((row) => row.id === rows[3].id).available, true, '⑩：还在的那版要报 available:true');
	await assert.rejects(() => memory.readMemoryDocVersion(agent, rows[0].id), (error) => {
		assert.equal(error.code, 'E_VERSION_PRUNED', `⑩：期望 E_VERSION_PRUNED，实际 ${error.code}`);
		return true;
	}, '⑩：取不回正文要明说，绝不返回空内容冒充「那一版是空的」');
	// 正文还在的版本照样取得回来，且逐字节等于当初写进去的那份。
	const kept = await memory.readMemoryDocVersion(agent, rows[2].id);
	assert.deepEqual(kept.bytes, bytesOf(DOC_C), '⑩：没被删的那版正文被改动了');
});

/* ------------------------------ ⑪ 路由接线 ------------------------------ */

await ok('⑪ 路由接线：history 列表 / 单版正文 / rollback 都注册在 server/index.ts', () => {
	const source = readFileSync(join(root, 'server/index.ts'), 'utf8');
	// 用 includes 而不是正则：要匹配的源码里全是反斜杠，正则转义只会把断言本身写错。
	for (const [needle, label] of [
		['/memory\\/history(?:\\/([^/]+))?$/', 'GET /api/agents/<id>/memory/history[/<versionId>] 的匹配式'],
		['/memory\\/rollback$/', 'POST /api/agents/<id>/memory/rollback 的匹配式'],
	]) {
		assert.ok(source.includes(needle), `⑪：server/index.ts 里没有 ${label}（函数实现了但没接 = 页面只会拿到 404）`);
	}
	for (const [name, label] of [
		['rollbackMemoryDoc', 'POST rollback'],
		['readMemoryDocVersions', 'GET history 列表'],
		['readMemoryDocVersion', 'GET 单版正文'],
	]) {
		assert.ok(source.includes(name), `⑪：server/index.ts 没有调用 ${name}（${label} 没接线）`);
	}
	// 页面保存那条路也要带上「谁改的」（index 的 by）。
	assert.ok(/writeMemoryDoc\(card\.id, doc,[^)]*agent:/.test(source), '⑪：页面保存 MEMORY.md 时没带 by.agent');
	// 写入口也要接上：模型工具那条路要带上「谁改的 + 哪个任务」。
	const tools = readFileSync(join(root, 'server/hub-tools.ts'), 'utf8');
	assert.match(tools, /writeMemoryDoc\([\s\S]{0,240}?taskId/, '⑪：hub_memory 工具写记忆时没带 taskId（index 的 by.taskId 会永远是 null）');
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-memory-history',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length
		? `${failures.length} 项失败：${failures.join('；')}`
		: `${passed} 项通过（版本树 append-only / 回滚逐字节 / 失败不记账 / fork-copy 与 clear 留痕 / 保留策略只删内容文件）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});