/**
 * `MEMORY.md` 的版本树（append-only）。
 *
 *   runtime/agents/<id>/memory/
 *     MEMORY.md              当前版（原子写：tmp + rename，由调用方负责）
 *     MEMORY.md.bak          最近一版（兼容旧行为，仍由调用方写）
 *     history/
 *       index.jsonl          一行一版，**只追加**
 *       <epochms>-<sha8>.md  那一版的逐字节内容
 *
 * 为什么要有它：写 `MEMORY.md` 的地方原来只留一层 `.bak` —— 写第二次，第一版就永远没了。
 * 而模型今天就在自己改 `MEMORY.md`（`hub_memory` 工具那条路），整合会话还要接着改。
 * 版本树的判据只有一条：**`MEMORY.md` 的任何字节变化都必须伴随一条 index 记录**。
 *
 * 这个模块只管「目录 + 字节 + 索引」，不认识岗位、不认识卡、不认识任务：
 * `hub/memory.ts`（覆盖写 / 清空 / 回滚）与 `agent/cards.ts`（fork 复制）都按**记忆目录**
 * 调它，谁都不必知道另一边的布局 —— 两处各写一遍就会有一份先过期。
 *
 * 两条刻意的顺序：
 *  1. **先写内容文件，再追加 index 行**。反过来的话 index 会引用一个不存在的版本；
 *  2. **先记账，再改 `MEMORY.md`**（由调用方保证）。记账失败时旧正文还在；
 *     反过来是「文件变了、史没了」——那是唯一没有红灯的错误。
 */
import { createHash, randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// 版本目录名（`.gitignore` 里已挡 `runtime/agents/<id>/memory/history/`）。
// 这一行**不能写成块注释**：路径里的 `*` 紧跟 `/` 会把注释提前关掉，语法当场就炸。
export const MEMORY_HISTORY_DIR = 'history';
export const MEMORY_INDEX_FILE = 'index.jsonl';

/** 保留策略：每张卡最多 500 版内容文件 / 合计 1MB，先到先算。 */
export const MEMORY_VERSION_MAX = 500;
export const MEMORY_HISTORY_MAX_BYTES = 1024 * 1024;

/** 这一版是怎么来的。`clear` 记的是**被清掉的那份正文**（见 `recordMemoryVersion`）。 */
export type MemoryVersionReason = 'manual' | 'fork-copy' | 'integration' | 'rollback' | 'clear';

export interface MemoryVersionRecord {
	v: 1;
	/** `<epochms>-<sha8>`：时间可排序，hash 可校验内容。 */
	id: string;
	at: number;
	/** 内容文件的 sha256（十六进制）。 */
	hash: string;
	/**
	 * 这一版**内容**的字符数 —— **含末行换行**：4096 字符的正文落盘时带一个 `\n`，这里记 4097。
	 * `MEMORY_DOC_MAX` 比的**不是**它，而是 trim 之后的正文长度（`hub/memory.ts` 的 `assertMemoryBody`）。
	 * Agent 页显示的就是这个字段，所以它与编辑器的计数会差 1 个换行 —— 口径写在这里，别照着它改上限判定。
	 */
	chars: number;
	/** 内容文件字节数。保留策略按字节算，有了它就不必 stat 500 个文件。 */
	bytes: number;
	/** 上一版 id；第一版是 `null`。并发写时可能指向稍早的那一版（best-effort）。 */
	parent: string | null;
	reason: MemoryVersionReason;
	by: { agent: string | null; taskId: string | null };
	/** 只在 `reason='rollback'` 时出现：回滚的目标版本 id。 */
	rollbackOf?: string;
	note?: string;
}

/** 列表用：不含正文，多一个「内容文件还在不在」（保留策略会删最老的内容文件）。 */
export type MemoryVersionSummary = Omit<MemoryVersionRecord, 'v'> & { available: boolean };

const REASONS: readonly string[] = ['manual', 'fork-copy', 'integration', 'rollback', 'clear'];

export function memoryHistoryError(code: string, message: string, status: number): Error {
	return Object.assign(new Error(message), { code, status });
}

export function memoryHistoryDir(memoryDir: string): string {
	return join(memoryDir, MEMORY_HISTORY_DIR);
}

function versionFileIn(dir: string, id: string): string {
	return join(dir, `${id}.md`);
}

function indexFileIn(dir: string): string {
	return join(dir, MEMORY_INDEX_FILE);
}

/** id 里的时间戳前缀（`<epochms>-<sha8>`）。取不出来算 0，坏 id 排到最前。 */
function versionTime(id: string): number {
	const head = Number(id.split('-')[0]);
	return Number.isFinite(head) ? head : 0;
}

/** 按时间排序（同毫秒再按 id）：index 是按写入顺序追加的，但保留策略要按时间挑最老的。 */
function byTime(a: MemoryVersionRecord, b: MemoryVersionRecord): number {
	return a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** 解析 index；坏行跳过（一条脏数据不该让整棵历史读不出来）。 */
export function parseMemoryIndex(raw: string): MemoryVersionRecord[] {
	const out: MemoryVersionRecord[] = [];
	for (const line of String(raw ?? '').split('\n')) {
		if (!line.trim()) continue;
		try {
			const record = JSON.parse(line);
			if (!record || typeof record.id !== 'string' || typeof record.hash !== 'string') continue;
			out.push(record as MemoryVersionRecord);
		} catch {
			/* 坏行跳过 */
		}
	}
	return out;
}

/**
 * 追加一版。**只追加**：不改旧行、不改旧内容文件。
 *
 * `bytes` 是这一版的逐字节内容 —— 调用方传「即将写进 `MEMORY.md` 的那份字节」，
 * 于是 `sha256(内容文件) == hash == sha256(MEMORY.md)`，回滚也就有得可比。
 * `reason='clear'` 时传的同样是**被清掉的那份**正文：清空之后没有可写回的字节，
 * 记空内容会让「回滚到这一版」变成一次非法写。
 */
export async function recordMemoryVersion(
	memoryDir: string,
	bytes: Buffer | string,
	meta: {
		reason: MemoryVersionReason;
		agent?: string | null;
		taskId?: string | null;
		rollbackOf?: string | null;
		note?: string | null;
		at?: number;
	},
): Promise<MemoryVersionRecord> {
	if (!REASONS.includes(String(meta?.reason))) throw new Error(`未知的版本原因：${String(meta?.reason)}`);
	const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes ?? ''), 'utf8');
	const dir = memoryHistoryDir(memoryDir);
	await mkdir(dir, { recursive: true });
	const hash = createHash('sha256').update(buf).digest('hex');
	const at = Number(meta?.at) > 0 ? Math.floor(Number(meta.at)) : Date.now();
	const id = `${at}-${hash.slice(0, 8)}`;

	const previous = parseMemoryIndex(await readFile(indexFileIn(dir), 'utf8').catch(() => ''));
	const record: MemoryVersionRecord = {
		v: 1,
		id,
		at,
		hash,
		chars: buf.toString('utf8').length,
		bytes: buf.length,
		parent: previous.length ? previous[previous.length - 1].id : null,
		reason: meta.reason,
		by: { agent: meta?.agent ?? null, taskId: meta?.taskId ?? null },
		...(meta?.rollbackOf ? { rollbackOf: String(meta.rollbackOf) } : {}),
		...(meta?.note ? { note: String(meta.note) } : {}),
	};

	// 先内容文件：index 引用的版本必须存在。
	// 同毫秒 + 同内容 → 同 id（内容也相同），第二次 `wx` 报 EEXIST，直接当已写好。
	const file = versionFileIn(dir, id);
	try {
		await writeFile(file, buf, { flag: 'wx' });
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
	}
	// 再 index 行。`appendFile` 走 O_APPEND，一次 write 落一行 —— 两路并发写不会互相覆盖。
	await appendFile(indexFileIn(dir), `${JSON.stringify(record)}\n`, 'utf8');
	await pruneMemoryHistory(dir, record.id);
	return record;
}

export interface MemoryRetentionLimits {
	/** 内容文件个数上限。 */
	max: number;
	/** 内容文件合计字节上限。 */
	maxBytes: number;
}

export const MEMORY_RETENTION: MemoryRetentionLimits = { max: MEMORY_VERSION_MAX, maxBytes: MEMORY_HISTORY_MAX_BYTES };

/**
 * 保留策略：内容文件超过 `limits.max` 个或合计超过 `limits.maxBytes`，删**最老且不是当前版**的那些。
 * 上限做成参数是为了能被门禁直接验（拿 500 版造场景太慢），生产路径一律用默认值。
 *
 * **只删内容文件，index 行一律留着**：删了行就真的不知道曾经有过哪些版本了
 * （`append-only` 会被自己破坏）；留着行则历史仍可枚举，只是那一版取不回正文 ——
 * 读侧用 `available:false` 明说「已被保留策略清理，不可回滚」，而不是假装它还在。
 */
export async function pruneMemoryHistory(dir: string, keepId: string, limits: MemoryRetentionLimits = MEMORY_RETENTION): Promise<string[]> {
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return [];
	}
	const records = parseMemoryIndex(await readFile(indexFileIn(dir), 'utf8').catch(() => '')).sort(byTime);
	const present = new Set(names.filter((name) => name.endsWith('.md')));
	let total = 0;
	for (const record of records) {
		if (present.has(`${record.id}.md`)) total += record.bytes || 0;
	}
	const removed: string[] = [];
	if (present.size <= limits.max && total <= limits.maxBytes) return removed;
	for (const record of records) {
		if (present.size <= limits.max && total <= limits.maxBytes) break;
		// 当前版永不删：删了当前版就没人能证明 `MEMORY.md` 是哪一版。
		if (record.id === keepId) continue;
		if (!present.has(`${record.id}.md`)) continue;
		await unlink(versionFileIn(dir, record.id)).catch(() => undefined);
		present.delete(`${record.id}.md`);
		total -= record.bytes || 0;
		removed.push(record.id);
	}
	return removed;
}

/** 版本列表（**倒序**，新在前）；不含正文。 */
export async function listMemoryVersions(memoryDir: string, limit = 50): Promise<MemoryVersionSummary[]> {
	const dir = memoryHistoryDir(memoryDir);
	const records = parseMemoryIndex(await readFile(indexFileIn(dir), 'utf8').catch(() => ''));
	const take = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(Math.floor(Number(limit)), 500) : 50;
	if (!records.length) return [];
	let names = new Set<string>();
	try {
		names = new Set((await readdir(dir)).filter((name) => name.endsWith('.md')));
	} catch {
		/* history/ 不在 = 一张都没有 */
	}
	return records
		.slice()
		.sort(byTime)
		.reverse()
		.slice(0, take)
		.map((record) => {
			const { v: _v, ...rest } = record;
			return { ...rest, available: names.has(`${record.id}.md`) };
		});
}

/** 最新一版 id（没有历史 = `null`）。回滚「到当前版」与 fork 的 note 都要它。 */
export async function latestMemoryVersionId(memoryDir: string): Promise<string | null> {
	const dir = memoryHistoryDir(memoryDir);
	const records = parseMemoryIndex(await readFile(indexFileIn(dir), 'utf8').catch(() => ''));
	return records.length ? records[records.length - 1].id : null;
}

/** 取一版的元数据（不含正文）；没有这一版 → `null`。 */
export async function findMemoryVersion(memoryDir: string, versionId: string): Promise<MemoryVersionRecord | null> {
	const id = String(versionId ?? '').trim();
	if (!id) return null;
	const dir = memoryHistoryDir(memoryDir);
	const records = parseMemoryIndex(await readFile(indexFileIn(dir), 'utf8').catch(() => ''));
	return records.find((record) => record.id === id) ?? null;
}

/**
 * 取一版的**逐字节**正文。
 * 没有这一版 → `E_VERSION`(404)；有记录但内容文件被保留策略删了 → `E_VERSION_PRUNED`(410)。
 * 两种都拒绝，绝不返回空 Buffer 冒充「那一版是空的」。
 */
export async function readMemoryVersionBody(memoryDir: string, versionId: string): Promise<Buffer> {
	const id = String(versionId ?? '').trim();
	const record = await findMemoryVersion(memoryDir, id);
	if (!record) throw memoryHistoryError('E_VERSION', `版本不存在：${id || '(空)'}`, 404);
	try {
		return await readFile(versionFileIn(memoryHistoryDir(memoryDir), record.id));
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
			throw memoryHistoryError('E_VERSION_PRUNED', `${id} 的内容已被保留策略清理（历史行仍在，取不回正文）`, 410);
		}
		throw error;
	}
}

/**
 * 原子替换 `MEMORY.md`：tmp + rename。
 * 放在这里是因为**回滚**要用同一套写法 —— 「先清空再写」会在中间留下一个空文件。
 */
export async function writeMemoryDocAtomic(memoryDir: string, bytes: Buffer): Promise<void> {
	await mkdir(memoryDir, { recursive: true });
	const file = join(memoryDir, 'MEMORY.md');
	// tmp 名必须全局唯一：同一毫秒里两路并发写（门禁 ⑦）会拿到同一个名字，
	// 第一路 rename 之后第二路 rename 就 ENOENT —— 那是真存在的事故形状，不是假想。
	const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`;
	try {
		await writeFile(tmp, bytes);
		await rename(tmp, file);
	} catch (error) {
		await unlink(tmp).catch(() => undefined);
		throw error;
	}
}