#!/usr/bin/env node
/**
 * 回归检查：卡记忆的 fork 复制 + 来源指纹 + 收尾差分过滤
 * （`docs/superpowers/specs/2026-12-09-card-memory-merge-design.md` §3.1 / §3.2）。
 *
 *   node scripts/check-hub-memory-merge.mjs
 *
 * 这一单做到 S2（复制 + 指纹 + **差分过滤**）；`archiveIncoming` 与整合会话（S3）还没做，
 * 所以这里钉住「复制得对不对、指纹记得住记不住、**该不该归档判得对不对**」。
 *
 * 守住的边界（设计稿 §7 的编号）：
 *  ①  fork 后子卡 `memory/MEMORY.md` **存在且与父卡逐字节相同**；`memoryDocFrom` / `memoryDocHash` 已记；
 *      且 `memoryDocHash` == sha256(**子卡**那份字节)（这条与「复制对了」分开判：
 *      把 hash 算在 trim 后的字符串上，逐字节比较照样绿，但差分过滤从此失据）；
 *  ②  子卡**没改过** `MEMORY.md` → 收尾后父卡 `incoming/` 是**空**的（过滤器生效，连空目录都不留）；
 *  ③  子卡**改过** → `incoming/<子卡>/` 有 `MEMORY.md` + `journal.jsonl` + `meta.json`，
 *      且 meta 的差异来源三件套都对（`memoryDocHashBase` == fork 时那份、`memoryDocHashNow` == 现在这份、
 *      `memoryDocChanged: true`）；`journal.jsonl` 与子卡原来那份逐字节相同；
 *  ③b 只差**末行换行 / 空白**也算「改过」→ 必须归档（`trim()` 后比较会把真经验当副本丢掉，且没有红灯）；
 *  ④  同一单重复合并两次 → `incoming/` 下**只有一份**（幂等键就是目录名，不带 ts）；
 *  ⑩  `base` fork 出来的新岗位：`base` 没有 `MEMORY.md` → 子卡也不该有（不制造空文件）；
 *      只含空白 / 换行的文件同样算「没有」（它注入时读成 undefined，却会带着指纹落盘）；
 *  ⑫  **老卡（无 `memoryDocHash`）保守归档**：没有指纹 ≠ 没改过，meta 里 `memoryDocHashBase` /
 *      `memoryDocChanged` 都是 `null`（判不出就写 null，不许写成 false 假装确证过）。
 *
 * 另外几条是「静默失败」防线（字段往返，编号带 c/b 以免与 §7 的正号撞车）：
 *  ①c 写盘再读回一致：frontmatter 真写了这两个键、`patchCardMeta` 重写一遍字段不变、
 *      `null` 读回 `null`（不是空串 —— 差分过滤拿它当判据，折掉就成「抄过但 hash 未知」）；
 *      老卡没有这两个键 → 读回 `null`，不需要迁移；
 *  ①b 父卡自己的指纹**不许**跟着 `...parent` 展开到子卡上（domain 卡也是从 base fork 的，
 *      那时它带着「base 的指纹」；子卡的指纹必须指它自己的父卡）；
 *  ⑩b 逐字节：源文件没有末行换行、有空行、有 CRLF 时，子卡与父卡仍逐字节相同
 *      （`readFile(...,'utf8')` + `trim()` 重写是最容易顺手写成这样的）。
 *
 * 用**真的** `agent/cards.ts`（`PI_AGENTS_DIR` 指临时目录，卡与记忆都真落盘）。
 * 没有假 deps：`forkAgent` 不依赖会话 / 任务表，造假的反而测不出「字节到底一不一样」。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-memory-merge-'));
const agentsDir = join(sandbox, 'agents');
process.env.PI_AGENTS_DIR = agentsDir;
process.env.PI_RUNTIME_DIR = sandbox;

const paths = await import(join(root, 'server/paths.ts'));
const agentCards = await import(join(root, 'server/agent/cards.ts'));

/* ------------------------------ 红线自证 ------------------------------ */

// 缺了新能力就当场报断言失败，而不是跑出一个「看起来红了」的 TypeError。
assert.equal(paths.AGENTS_DIR, resolve(agentsDir), '夹具前提：AGENTS_DIR 必须落在临时沙箱里（不许写 runtime/）');
assert.equal(typeof agentCards.forkAgent, 'function', '缺少 forkAgent');
assert.equal(typeof agentCards.patchCardMeta, 'function', '缺少只改元数据的写入口 patchCardMeta');
assert.equal(typeof agentCards.deliverIncomingMemory, 'function', '缺少 deliverIncomingMemory（差分过滤就写在它里）');
assert.equal(typeof agentCards.memoryDocState, 'function', '缺少 memoryDocState（三态判据；守卫 3 与归档共用它）');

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

/** 写一张真 CARD.md（`serializeCard` 的同一种写法；正文是最小的岗位说明）。 */
function writeCard(id, { kind = 'domain', domain = 'docs', body = '夹具卡正文。', ephemeral = false } = {}) {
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
			// 临时卡（`ephemeral`）只给夹具里要进回收站的那几张用：`trashCard` 的守卫 1 看它。
			`ephemeral: ${ephemeral}`,
			'status: active',
			'---',
			'',
			body,
			'',
		].join('\n'),
		'utf8',
	);
}

/** 给一张卡写 `memory/MEMORY.md`（按**字节**写，夹具要能造没有末行换行的源文件）。 */
function writeMemoryDoc(id, bytes) {
	const dir = join(paths.AGENTS_DIR, id, 'memory');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'MEMORY.md'), bytes);
	return join(dir, 'MEMORY.md');
}

const memoryDocOf = (id) => join(paths.AGENTS_DIR, id, 'memory', 'MEMORY.md');

writeCard('base', { kind: 'base', domain: 'general', body: 'base 原型：只读。' });
writeCard('agent-parent', { domain: 'docs' });

/* ------------------------------ ① fork 复制 + 指纹 ------------------------------ */

const PARENT_DOC = '# 岗位记忆\n\n## 做法\n- 先跑基线闸门\n- 别照记忆写基线数字\n';

await ok('① fork 后子卡 MEMORY.md 与父卡逐字节相同，memoryDocFrom / memoryDocHash 已记', async () => {
	writeMemoryDoc('agent-parent', PARENT_DOC);
	const child = await agentCards.forkAgent('agent-parent', { domain: 'docs', name: 'copy-fingerprint' });

	const onDisk = memoryDocOf(child.id);
	assert.ok(existsSync(onDisk), `①：子卡 ${child.id} 该有 memory/MEMORY.md，实际没有（父卡有 26 字节的方法论）`);
	const parentBytes = readFileSync(memoryDocOf('agent-parent'));
	const childBytes = readFileSync(onDisk);
	assert.deepEqual(
		childBytes,
		parentBytes,
		`①：子卡那份与父卡不逐字节相同（父 ${parentBytes.length} 字节 / 子 ${childBytes.length} 字节）`,
	);

	const reloaded = await agentCards.cardById(child.id);
	assert.equal(reloaded.memoryDocFrom, 'agent-parent', `①：memoryDocFrom 要记父卡 id，实际 ${JSON.stringify(reloaded.memoryDocFrom)}`);
	assert.equal(reloaded.memoryDocHash, sha256(parentBytes), '①：memoryDocHash 要记父卡那份的 sha256');

	// 指纹一致性（与 ① 分开判）：hash 必须等于**子卡这份内容**的 sha256。
	assert.equal(reloaded.memoryDocHash, sha256(childBytes), '①：memoryDocHash ≠ sha256(子卡 MEMORY.md 内容) —— 记的不是这份内容的指纹');

	// 指纹要在**磁盘**上，不能只在返回的对象里（返回值不落盘 = 下一个进程看不见）。
	const raw = readFileSync(join(paths.AGENTS_DIR, child.id, 'CARD.md'), 'utf8');
	assert.match(raw, /^memoryDocFrom: agent-parent$/m, '①：CARD.md 里没写 memoryDocFrom');
	assert.match(raw, new RegExp(`^memoryDocHash: ${reloaded.memoryDocHash}$`, 'm'), '①：CARD.md 里没写 memoryDocHash');
});

await ok('①b 父卡自己的指纹不许跟着 ...parent 展开到子卡上', async () => {
	// base 有方法论 → fork 出一张 domain（它自己带着「base 的指纹」）→ 再 fork 成临时卡。
	writeMemoryDoc('base', '# 原型方法论\n');
	const domain = await agentCards.forkAgent('base', { domain: 'frombase', name: 'grandparent' });
	assert.equal(domain.memoryDocFrom, 'base', '夹具：domain 卡的指纹该指 base');
	const variant = await agentCards.forkAgent(domain.id, { domain: 'frombase', name: 'grandchild' });
	const reloaded = await agentCards.cardById(variant.id);
	assert.equal(
		reloaded.memoryDocFrom,
		domain.id,
		`①b：临时卡的 memoryDocFrom 指到了 ${JSON.stringify(reloaded.memoryDocFrom)}（期望它自己的父卡 ${domain.id}）`,
	);
	assert.equal(reloaded.memoryDocHash, sha256(readFileSync(memoryDocOf(domain.id))), '①b：指纹要按本次复制的事实重算，不是抄父卡的');
});

await ok('⑩b 源文件没有末行换行 / 有空行 / 有 CRLF 时仍逐字节相同（不许 trim 后重写）', async () => {
	const odd = '\n\n# 记忆\r\n\r\n- 第一条\r\n- 第二条  ';
	writeMemoryDoc('agent-parent', odd);
	const child = await agentCards.forkAgent('agent-parent', { domain: 'docs', name: 'byte-exact' });
	assert.deepEqual(
		readFileSync(memoryDocOf(child.id)),
		Buffer.from(odd, 'utf8'),
		'⑩b：复制动过字节（trim / 换行归一化都会在这里露出来）',
	);
	const reloaded = await agentCards.cardById(child.id);
	assert.equal(reloaded.memoryDocHash, sha256(Buffer.from(odd, 'utf8')), '⑩b：指纹也要算原始字节，不是 trim 后的');
});

/* ------------------------------ ⑩ 父卡没有 → 子卡不建 ------------------------------ */

await ok('⑩ base 没有 MEMORY.md → fork 出来的新岗位也不该有（不制造空文件）', async () => {
	rmSync(memoryDocOf('base'), { force: true });
	const child = await agentCards.forkAgent('base', { domain: 'fresh', name: 'no-doc-parent' });
	assert.ok(existsSync(memoryDocOf(child.id)) === false, `⑩：父卡没有 MEMORY.md，却给子卡 ${child.id} 建了一份`);
	const reloaded = await agentCards.cardById(child.id);
	assert.equal(reloaded.memoryDocFrom, null, `⑩：memoryDocFrom 该是 null，实际 ${JSON.stringify(reloaded.memoryDocFrom)}`);
	assert.equal(reloaded.memoryDocHash, null, '⑩：memoryDocHash 该是 null');
	const raw = readFileSync(join(paths.AGENTS_DIR, child.id, 'CARD.md'), 'utf8');
	assert.match(raw, /^memoryDocFrom: null$/m, '⑩：null 也要写进 CARD.md（与 forkTaskId / mergedInto 同一个写法）');
	assert.match(raw, /^memoryDocHash: null$/m, '⑩：null 也要写进 CARD.md');
});

await ok('⑩a 父卡 MEMORY.md 只含空白 / 换行 → 同样不建文件（空文件不算「有」）', async () => {
	writeMemoryDoc('agent-parent', '\n\n   \n');
	const child = await agentCards.forkAgent('agent-parent', { domain: 'docs', name: 'blank-parent' });
	assert.ok(existsSync(memoryDocOf(child.id)) === false, '⑩a：只有空白的父卡文件被复制成了子卡的 MEMORY.md');
	const reloaded = await agentCards.cardById(child.id);
	assert.equal(reloaded.memoryDocFrom, null, '⑩a：空文件不该留下来源指纹');
	assert.equal(reloaded.memoryDocHash, null, '⑩a：空文件不该留下指纹');
});

/* ------------------------------ ①c 字段往返 ------------------------------ */

await ok('①c 写盘 → 读回一致；patchCardMeta 重写一遍字段不变；老卡缺键 → null', async () => {
	writeMemoryDoc('agent-parent', PARENT_DOC);
	const before = await agentCards.cardById('agent-parent');
	assert.deepEqual(
		{ from: before.memoryDocFrom, hash: before.memoryDocHash },
		{ from: null, hash: null },
		'①c 夹具：老卡（CARD.md 里没这两个键）必须读回 null，不是空串',
	);

	const child = await agentCards.forkAgent('agent-parent', { domain: 'docs', name: 'roundtrip' });
	const written = { from: child.memoryDocFrom, hash: child.memoryDocHash };
	assert.ok(written.from && written.hash, '①c 夹具：这一条要有指纹可测');

	// 系统记账那次重写（`finalizeForkCard` 走的就是它）不许把指纹抹掉。
	const patched = await agentCards.patchCardMeta(child.id, { forkTaskId: 't-memory-merge-1' });
	assert.deepEqual({ from: patched.memoryDocFrom, hash: patched.memoryDocHash }, written, '①c：patchCardMeta 之后指纹变了');

	const reloaded = await agentCards.cardById(child.id);
	assert.deepEqual({ from: reloaded.memoryDocFrom, hash: reloaded.memoryDocHash }, written, '①c：读回的值与写进去的不是同一份');
	assert.equal(typeof reloaded.memoryDocFrom, 'string', '①c：from 读回来不是字符串');
	assert.ok(typeof reloaded.memoryDocHash === 'string' && reloaded.memoryDocHash, '①c：hash 读回来不是字符串');

	// 页面保存一张卡（走 normalizeForWrite）同样不许抹掉指纹。
	const saved = await agentCards.saveAgent({ ...reloaded, description: '改过说明的卡' });
	const again = await agentCards.cardById(child.id);
	assert.deepEqual({ from: again.memoryDocFrom, hash: again.memoryDocHash }, written, '①c：saveAgent 把指纹抹了（差分过滤会因此失据）');
	assert.equal(again.description, '改过说明的卡', '①c 夹具：saveAgent 确实写进去了');
});

/* --------------------- ②③④⑩ 收尾差分过滤（§3.2） --------------------- */

/** 父卡 `incoming/` 下的包目录列表（目录不存在 → `[]`）。 */
function incomingPackages(parentId) {
	const dir = join(paths.AGENTS_DIR, parentId, 'incoming');
	if (!existsSync(dir)) return [];
	return readdirSync(dir).filter((name) => !name.startsWith('.'));
}

const readMeta = (parentId, childId) => JSON.parse(readFileSync(join(paths.AGENTS_DIR, parentId, 'incoming', childId, 'meta.json'), 'utf8'));
const journalOf = (id) => join(paths.AGENTS_DIR, id, 'memory', 'journal.jsonl');

/** 给一张卡写 `memory/journal.jsonl`（一行一条，字段按 `journalKeys` 认的 `taskId` / `outcome`）。 */
function writeJournal(id, lines) {
	const dir = join(paths.AGENTS_DIR, id, 'memory');
	mkdirSync(dir, { recursive: true });
	writeFileSync(journalOf(id), lines.map((line) => `${JSON.stringify(line)}\n`).join(''), 'utf8');
}

await ok('② 子卡没改过 MEMORY.md → 收尾后父卡 incoming/ 是空的（过滤器生效）', async () => {
	writeCard('p-unchanged');
	writeMemoryDoc('p-unchanged', PARENT_DOC);
	const child = await agentCards.forkAgent('p-unchanged', { domain: 'docs', name: 'untouched' });
	// 夹具前提：子卡这份确实是父卡那份的抄本（否则这一条就变成在测「改过」）。
	assert.deepEqual(readFileSync(memoryDocOf(child.id)), Buffer.from(PARENT_DOC, 'utf8'), '② 夹具前提：子卡该是逐字节抄本');
	const state = await agentCards.memoryDocState(await agentCards.cardById(child.id));
	assert.equal(state.delta, 'unchanged', `② 判据：抄本态该是 unchanged，实际 ${state.delta}`);

	const result = await agentCards.deliverIncomingMemory(child.id);
	assert.equal(result.delivered, true, `②：没归档也该算 delivered（收尾不该因此卡住）：${JSON.stringify(result)}`);
	assert.equal(result.reason, 'unchanged', `②：该给出 reason=unchanged，实际 ${JSON.stringify(result)}`);
	assert.deepEqual(
		incomingPackages('p-unchanged'),
		[],
		`②：过滤器没生效 —— 父卡 incoming/ 里出现了 ${JSON.stringify(incomingPackages('p-unchanged'))}（一份父卡自己的副本）`,
	);
	// 「先 mkdir 再决定不写」也是一种漏油：空目录会把 ② 的断言弄成假阴。
	assert.equal(existsSync(join(paths.AGENTS_DIR, 'p-unchanged', 'incoming', child.id)), false, '②：留下了一个空的 incoming/<子卡>/ 目录');
});

await ok('②b 没归档的抄本不能把卡扣在回收站外面（trashCard 守卫 3 的例外）', async () => {
	// 过滤器一上，「`incoming/` 里没这份 `MEMORY.md`」就不再等于「记忆没去处」。
	// 守卫 3 不跟着开口，则每一张没改过 `MEMORY.md` 的临时卡都删不掉（`.trash` 只增不减），
	// 而那正是过滤器上线后 90% 的那一类 —— 止了漏油、添了堵。
	writeCard('p-trashable');
	writeMemoryDoc('p-trashable', PARENT_DOC);
	const child = await agentCards.forkAgent('p-trashable', { domain: 'docs', name: 'trashable' });
	assert.deepEqual((await agentCards.mergeDiff(child.id)).changes, [], '②b 夹具前提：这张卡相对父卡零差异');
	assert.deepEqual(incomingPackages('p-trashable'), [], '②b 夹具前提：过滤器已经把它拦下了（incoming/ 空的）');

	const result = await agentCards.trashCard(child.id);
	assert.equal(
		result.ok,
		true,
		`②b：抄本态的卡被守卫 3 扣住了（reason=${result.reason}）—— 它本来就不必归档，不该因此永远删不掉`,
	);
	assert.equal(existsSync(join(paths.AGENTS_DIR, child.id, 'CARD.md')), false, '②b：卡目录该进回收站');

	// 守卫不能因此变松：真改过、又没归档的那张，依旧不能删（安全侧）。用一张**没有指纹**的老卡造。
	writeCard('p-guard-intact');
	writeCard('legacy-undelivered', { ephemeral: true });
	writeMemoryDoc('legacy-undelivered', '# 岗位记忆\n\n- 老卡自己攒的经验\n');
	await agentCards.patchCardMeta('legacy-undelivered', { mergedInto: 'p-guard-intact' });
	const intact = await agentCards.trashCard('legacy-undelivered');
	assert.equal(intact.ok, false, '②b：改过又没归档的卡不该能删');
	assert.equal(intact.reason, 'memory-doc-undelivered', `②b：守卫得原样拦住，实际 reason=${intact.reason}`);
	assert.ok(existsSync(join(paths.AGENTS_DIR, 'legacy-undelivered', 'CARD.md')), '②b：守卫拦住时卡目录必须还在');
});

await ok('③ 子卡改过 → 归档三件套 + meta 的差异来源三件套都对', async () => {
	writeCard('p-changed');
	writeMemoryDoc('p-changed', PARENT_DOC);
	const child = await agentCards.forkAgent('p-changed', { domain: 'docs', name: 'editor' });
	const baseBytes = readFileSync(memoryDocOf('p-changed'));
	// 子卡真的加工了：往末尾添一条经验（保留原字节，只追加）。
	const nowBytes = Buffer.concat([baseBytes, Buffer.from('- 基线闸门要串行跑\n', 'utf8')]);
	writeFileSync(memoryDocOf(child.id), nowBytes);
	const journalLines = [
		{ taskId: 't-s2-1', outcome: 'done', at: '2026-12-11T00:00:00.000Z', text: '第一条' },
		{ taskId: 't-s2-2', outcome: 'blocked', at: '2026-12-11T00:01:00.000Z', text: '第二条' },
	];
	writeJournal(child.id, journalLines);

	const result = await agentCards.deliverIncomingMemory(child.id);
	assert.equal(result.delivered, true, `③：改过的卡该归档：${JSON.stringify(result)}`);

	const pkg = join(paths.AGENTS_DIR, 'p-changed', 'incoming', child.id);
	for (const name of ['MEMORY.md', 'journal.jsonl', 'meta.json']) {
		assert.ok(existsSync(join(pkg, name)), `③：证据包里没有 ${name}（${JSON.stringify(incomingPackages('p-changed'))}）`);
	}
	// 归档的那两份要与子卡磁盘上的一致（逐字节，不是 trim 后的）。
	assert.deepEqual(readFileSync(join(pkg, 'MEMORY.md')), nowBytes, '③：归档的 MEMORY.md 与子卡那份不是同一字节');
	assert.deepEqual(readFileSync(join(pkg, 'journal.jsonl')), readFileSync(journalOf(child.id)), '③：journal 副本与子卡原来那份不逐字节相同');

	const meta = readMeta('p-changed', child.id);
	// 差异来源三件套：base == fork 时那份、now == 现在这份、changed == true。
	assert.equal(meta.memoryDocFrom, 'p-changed', `③：memoryDocFrom 该指父卡，实际 ${JSON.stringify(meta.memoryDocFrom)}`);
	assert.equal(meta.memoryDocHashBase, sha256(baseBytes), '③：memoryDocHashBase ≠ fork 时那份的 sha256（基准错了，“差在哪”就无从回答）');
	assert.equal(meta.memoryDocHashNow, sha256(nowBytes), '③：memoryDocHashNow ≠ 归档这份的 sha256');
	assert.equal(meta.memoryDocChanged, true, `③：memoryDocChanged 该是 true，实际 ${JSON.stringify(meta.memoryDocChanged)}`);
	// 夹具自证：两个 hash 必须不同 —— 相同的话上面三条断言在「基准算错但两边都错成同一个值」时也会绿。
	assert.notEqual(meta.memoryDocHashBase, meta.memoryDocHashNow, '③ 夹具前提：这一条得是真的改过');
	// 旧字段不能被本次改动抹掉（整合会话以后要回查「哪一单留下的」）。
	// 注意它的口径是 `(taskId, outcome)` 键（跟 `trashCard` 守卫 2 同一个），不是光 taskId。
	assert.deepEqual(meta.tasks, ['t-s2-1:done', 't-s2-2:blocked'], `③：tasks 该是 journal 里的 (taskId,outcome) 键，实际 ${JSON.stringify(meta.tasks)}`);
});

await ok('③b 只差末行换行 / 尾部空白也算改过 → 必须归档（不许 trim 后比）', async () => {
	writeCard('p-whitespace');
	writeMemoryDoc('p-whitespace', '# 岗位记忆\n- 第一条\n');
	const child = await agentCards.forkAgent('p-whitespace', { domain: 'docs', name: 'trim-trap' });
	// 子卡只在**末尾多了一个空白**：trim() 后两边相等，按字节则不等。
	writeFileSync(memoryDocOf(child.id), Buffer.from('# 岗位记忆\n- 第一条\n\n', 'utf8'));
	const state = await agentCards.memoryDocState(await agentCards.cardById(child.id));
	assert.equal(state.delta, 'changed', `③b：只差空白的两份被判成了同一份（${state.delta}）—— 真经验会被当副本丢掉`);
	const result = await agentCards.deliverIncomingMemory(child.id);
	assert.notEqual(result.reason, 'unchanged', `③b：只差空白的卡被过滤器当成抄本拦下了：${JSON.stringify(result)}`);
	assert.ok(existsSync(join(paths.AGENTS_DIR, 'p-whitespace', 'incoming', child.id, 'MEMORY.md')), '③b：该归档却没归档');
});

await ok('④ 同一单重复合并两次 → incoming/ 下只有一份（幂等）', async () => {
	writeCard('p-idem');
	writeMemoryDoc('p-idem', PARENT_DOC);
	const child = await agentCards.forkAgent('p-idem', { domain: 'docs', name: 'twice' });
	writeFileSync(memoryDocOf(child.id), Buffer.concat([readFileSync(memoryDocOf(child.id)), Buffer.from('- 重复收尾\n', 'utf8')]));
	writeJournal(child.id, [{ taskId: 't-s2-idem', outcome: 'done', at: '2026-12-11T00:00:00.000Z', text: 'x' }]);

	const first = await agentCards.deliverIncomingMemory(child.id);
	const packagesAfterFirst = incomingPackages('p-idem');
	const second = await agentCards.deliverIncomingMemory(child.id);
	const packagesAfterSecond = incomingPackages('p-idem');
	assert.equal(first.delivered, true, `④ 夹具：第一次该归档：${JSON.stringify(first)}`);
	assert.equal(second.delivered, true, `④ 夹具：第二次也该归档成功：${JSON.stringify(second)}`);
	assert.deepEqual(
		packagesAfterSecond,
		packagesAfterFirst,
		`④：重复收尾多出了包目录（${JSON.stringify(packagesAfterFirst)} → ${JSON.stringify(packagesAfterSecond)}）—— 幂等键带了 ts 就会只增不减`,
	);
	assert.equal(packagesAfterSecond.length, 1, `④：incoming/ 下该只有一份，实际 ${JSON.stringify(packagesAfterSecond)}`);
	assert.ok(existsSync(join(paths.AGENTS_DIR, 'p-idem', 'incoming', child.id, 'meta.json')), '④：重写一遍把 meta.json 弄丢了');
});

await ok('⑫ 老卡（无 memoryDocHash）→ 保守归档，meta 里 base / changed 都是 null', async () => {
	writeCard('p-legacy');
	writeMemoryDoc('p-legacy', PARENT_DOC);
	// S1 之前 fork 的临时卡：有 `MEMORY.md`、有父卡，但卡上**没有**指纹键。
	writeCard('legacy-child');
	writeMemoryDoc('legacy-child', '# 岗位记忆\n\n- 老卡自己攒的一条经验\n');
	await agentCards.patchCardMeta('legacy-child', { mergedInto: 'p-legacy' });

	const state = await agentCards.memoryDocState(await agentCards.cardById('legacy-child'));
	assert.equal(state.delta, 'unknown', `⑫ 判据：无指纹该是 unknown，实际 ${state.delta}`);
	const result = await agentCards.deliverIncomingMemory('legacy-child');
	assert.equal(result.delivered, true, `⑫：无指纹的老卡被过滤器丢了（没有指纹 ≠ 没改过）：${JSON.stringify(result)}`);
	const pkg = join(paths.AGENTS_DIR, 'p-legacy', 'incoming', 'legacy-child');
	assert.ok(existsSync(join(pkg, 'MEMORY.md')), `⑫：老卡的记忆没归档（incoming/ = ${JSON.stringify(incomingPackages('p-legacy'))}）`);
	const meta = readMeta('p-legacy', 'legacy-child');
	assert.equal(meta.memoryDocHashBase, null, `⑫：没有基准指纹就该写 null，实际 ${JSON.stringify(meta.memoryDocHashBase)}`);
	assert.equal(meta.memoryDocChanged, null, `⑫：判不出改没改时要写 null，不能写 false（那是「确证过没改」的意思）`);
	assert.equal(meta.memoryDocHashNow, sha256(readFileSync(memoryDocOf('legacy-child'))), '⑫：now 该是归档这份的 sha256');
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-memory-merge',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败：${failures.join('；')}` : `${passed} 项通过（S1+S2：复制 + 指纹 + 差分过滤）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
