#!/usr/bin/env node
/**
 * 回归检查：卡记忆的 fork 复制 + 来源指纹（`docs/superpowers/specs/2026-12-09-card-memory-merge-design.md` §3.1）。
 *
 *   node scripts/check-hub-memory-merge.mjs
 *
 * 这一单只做 S1（复制 + 指纹）；差分过滤（§3.2）、`archiveIncoming`、整合会话都还没做，
 * 所以这里**只钉住「复制得对不对、指纹记得住记不住」**，不碰归档与整合。
 *
 * 守住的边界（设计稿 §7 的编号，只实施本单落地的 ①⑩ + 一条指纹一致性）：
 *  ①  fork 后子卡 `memory/MEMORY.md` **存在且与父卡逐字节相同**；`memoryDocFrom` / `memoryDocHash` 已记；
 *  ⑩  `base` fork 出来的新岗位：`base` 没有 `MEMORY.md` → 子卡也不该有（不制造空文件）；
 *      只含空白 / 换行的文件同样算「没有」（它注入时读成 undefined，却会带着指纹落盘）；
 *  ①+ 指纹一致性：卡上的 `memoryDocHash` == sha256(**子卡**那份字节)。
 *      这条与 ① 分开写：① 只证「复制对了」，证不了「记的 hash 是这份内容的 hash」——
 *      把 hash 算在父卡之外的东西上（比如算在 trim 后的字符串上）① 照样绿。
 *
 * 另外三条是这一单的「静默失败」防线（字段往返，不在 §7 编号里，但错起来一样没有红灯）：
 *  ②  写盘再读回一致：frontmatter 真写了这两个键、`patchCardMeta` 重写一遍字段不变、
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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

/* ------------------------------ ② 字段往返 ------------------------------ */

await ok('② 写盘 → 读回一致；patchCardMeta 重写一遍字段不变；老卡缺键 → null', async () => {
	writeMemoryDoc('agent-parent', PARENT_DOC);
	const before = await agentCards.cardById('agent-parent');
	assert.deepEqual(
		{ from: before.memoryDocFrom, hash: before.memoryDocHash },
		{ from: null, hash: null },
		'② 夹具：老卡（CARD.md 里没这两个键）必须读回 null，不是空串',
	);

	const child = await agentCards.forkAgent('agent-parent', { domain: 'docs', name: 'roundtrip' });
	const written = { from: child.memoryDocFrom, hash: child.memoryDocHash };
	assert.ok(written.from && written.hash, '② 夹具：这一条要有指纹可测');

	// 系统记账那次重写（`finalizeForkCard` 走的就是它）不许把指纹抹掉。
	const patched = await agentCards.patchCardMeta(child.id, { forkTaskId: 't-memory-merge-1' });
	assert.deepEqual({ from: patched.memoryDocFrom, hash: patched.memoryDocHash }, written, '②：patchCardMeta 之后指纹变了');

	const reloaded = await agentCards.cardById(child.id);
	assert.deepEqual({ from: reloaded.memoryDocFrom, hash: reloaded.memoryDocHash }, written, '②：读回的值与写进去的不是同一份');
	assert.equal(typeof reloaded.memoryDocFrom, 'string', '②：from 读回来不是字符串');
	assert.ok(typeof reloaded.memoryDocHash === 'string' && reloaded.memoryDocHash, '②：hash 读回来不是字符串');

	// 页面保存一张卡（走 normalizeForWrite）同样不许抹掉指纹。
	const saved = await agentCards.saveAgent({ ...reloaded, description: '改过说明的卡' });
	const again = await agentCards.cardById(child.id);
	assert.deepEqual({ from: again.memoryDocFrom, hash: again.memoryDocHash }, written, '②：saveAgent 把指纹抹了（差分过滤会因此失据）');
	assert.equal(again.description, '改过说明的卡', '② 夹具：saveAgent 确实写进去了');
});

rmSync(sandbox, { recursive: true, force: true });
if (failures.length) {
	console.error(`\n${failures.length} 项失败 / ${passed + failures.length} 项`);
}

await reportGate({
	name: 'check-hub-memory-merge',
	status: failures.length ? 'failed' : 'passed',
	reason: failures.length ? `${failures.length} 项失败：${failures.join('；')}` : `${passed} 项通过（S1：复制 + 指纹；差分过滤未做）`,
	exitCode: failures.length ? 1 : 0,
	details: { passed, failures },
	human: { stdout: failures.length ? '' : `\n${passed} 项通过` },
});
