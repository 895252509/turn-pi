/**
 * 旧 `journal.jsonl` → 新 `experience.jsonl` 的翻译核心（纯函数，不写盘）。
 *
 * `scripts/migrate-hub-minimal-memory.mjs`（正常卡记忆）与
 * `scripts/migrate-hub-minimal-cards.mjs`（`incoming/`、`.trash/` 里的旧子卡 journal）
 * 必须用同一份映射，否则同一类旧记录会因入口不同长出两种形状。
 *
 * 映射口径（docs/plan_hub-minimal.md §G.3 / §D.2）：
 *   {v:1, taskId, agent, at:ts, outcome, index, text:<did+how+pitfalls 摘要>}
 *  - `idx` 按 (taskId) 递增，已有 experience 的同 (taskId,index) 不覆盖；
 *  - 无法识别的行（坏 JSON / 缺 taskId / 非已知 outcome / 缺 ts / 空 did）**原样**保留到
 *    `experience.unmigrated.jsonl`，不丢证据也不硬猜。
 */

const TASK_ID_RE = /^t-[a-z0-9-]{4,40}$/;
const AGENT_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const OUTCOMES = new Set(['done', 'partial', 'blocked', 'failed']);
export const EXPERIENCE_TEXT_MAX = 2000;

function clip(value, max) {
	const text = String(value ?? '').trim();
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function keyOfTaskIndex(taskId, index) {
	return `${taskId}\u0000${index}`;
}

/** 一条旧 journal 的 did/how/pitfalls → experience 文本（与服务端 lessons 兜底摘要同格式）。 */
export function experienceTextFromJournal(entry) {
	const parts = [`结论：${String(entry.did).trim()}`];
	const how = typeof entry.how === 'string' ? entry.how.trim() : '';
	if (how) parts.push(`做法：${how}`);
	const pitfalls = Array.isArray(entry.pitfalls)
		? entry.pitfalls.map((item) => String(item ?? '').trim()).filter(Boolean)
		: [];
	if (pitfalls.length) parts.push(`坑：${pitfalls.join('；')}`);
	return clip(parts.join(' ｜ '), EXPERIENCE_TEXT_MAX);
}

/**
 * 解析 journal 文本。
 * 返回 `{ entries, unmigrated, recognized, total }`；entries 还不带 index（由上层按已有账本分配）。
 */
export function mapJournalText(rawText, agentId) {
	const entries = [];
	const unmigrated = [];
	let total = 0;
	for (const line of String(rawText ?? '').split('\n')) {
		if (!line.trim()) continue;
		total += 1;
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			unmigrated.push(line);
			continue;
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			unmigrated.push(line);
			continue;
		}
		const taskId = parsed.taskId;
		const outcome = parsed.outcome;
		const ts = Number(parsed.ts);
		const did = typeof parsed.did === 'string' ? parsed.did.trim() : '';
		const howOk = parsed.how === undefined || typeof parsed.how === 'string';
		const pitfallsOk = parsed.pitfalls === undefined || Array.isArray(parsed.pitfalls);
		if (
			typeof taskId !== 'string' ||
			!TASK_ID_RE.test(taskId) ||
			!OUTCOMES.has(outcome) ||
			!Number.isFinite(ts) ||
			ts <= 0 ||
			!did ||
			!howOk ||
			!pitfallsOk
		) {
			unmigrated.push(line);
			continue;
		}
		const agent =
			typeof parsed.agent === 'string' && AGENT_ID_RE.test(parsed.agent) ? parsed.agent : agentId;
		entries.push({
			v: 1,
			taskId,
			agent,
			at: ts,
			outcome,
			text: experienceTextFromJournal({ ...parsed, did }),
		});
	}
	return { entries, unmigrated, recognized: entries.length, total };
}

/** 读已有 experience 文本里的条目；坏行不挡迁移（但保留原文件字节，只追加新行）。 */
export function parseExistingExperience(rawText) {
	const entries = [];
	const usedIndexes = new Map();
	const contentKeys = new Set();
	for (const line of String(rawText ?? '').split('\n')) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line);
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
			entries.push(parsed);
			if (typeof parsed.taskId === 'string') {
				const index = Number(parsed.index);
				if (Number.isInteger(index) && index >= 0) {
					if (!usedIndexes.has(parsed.taskId)) usedIndexes.set(parsed.taskId, new Set());
					usedIndexes.get(parsed.taskId).add(index);
				}
				contentKeys.add(
					[parsed.taskId, parsed.at, parsed.outcome, parsed.text].map((value) => String(value ?? '')).join('\u0000'),
				);
			}
		} catch {
			/* 奇形行原样保留：迁移只追加，不改已有账本 */
		}
	}
	return { entries, usedIndexes, contentKeys };
}

function nextIndex(usedIndexes, taskId) {
	const used = usedIndexes.get(taskId) ?? new Set();
	let index = 0;
	while (used.has(index)) index += 1;
	used.add(index);
	usedIndexes.set(taskId, used);
	return index;
}

/**
 * 把一批 journal 映射结果并入已有账本状态（纯函数会修改传入的 ledger 状态，调用方按目标卡维护一份）。
 * `ledger` 形状：`{ usedIndexes: Map, contentKeys: Set }`。
 * 返回 `{ addedEntries, addedUnmigrated }`；重复迁移（同内容已在账本）不会新增。
 */
export function applyMappedToLedger(ledger, mapped, existingUnmigrated = []) {
	const addedEntries = [];
	const addedUnmigrated = [];
	const unmigratedSeen = new Set(existingUnmigrated);
	for (const raw of mapped.unmigrated) {
		if (unmigratedSeen.has(raw)) continue;
		unmigratedSeen.add(raw);
		addedUnmigrated.push(raw);
	}
	for (const entry of mapped.entries) {
		const contentKey = [entry.taskId, entry.at, entry.outcome, entry.text].map((value) => String(value ?? '')).join('\u0000');
		if (ledger.contentKeys.has(contentKey)) continue;
		ledger.contentKeys.add(contentKey);
		const index = nextIndex(ledger.usedIndexes, entry.taskId);
		addedEntries.push({
			v: 1,
			taskId: entry.taskId,
			agent: entry.agent,
			at: entry.at,
			outcome: entry.outcome,
			index,
			text: entry.text,
		});
	}
	return { addedEntries, addedUnmigrated };
}

export { keyOfTaskIndex };
