/**
 * 代码交付任务的已审核技能按需读取（当前只有 `pr-delivery`）。
 *
 * 为什么单独一层：
 *   - 新 fork 的卡只写一个**卡级引用**（`deliverySkill: pr-delivery`），历史卡没有这个字段，
 *     不靠 `parent` / `forkedAt` / 时间猜测；从已 fork 的卡再 fork 也会重新写上；
 *   - 只在真正属于代码交付的 Hub 任务**首次任务提示装配**时调用；普通聊天、internal
 *     压缩任务、shared 交付或无关任务都不会走到这里；
 *   - 只读技能库索引与磁盘快照：不调用 `listSkills()`（它会刷新并回写索引）、不自动审计、
 *     不改全局组合 / 卡 / 策略、不执行技能里的脚本；
 *   - 注入前逐项核对：存在、可用、trust=audited、未 blocked、当前实际内容与 `treeHash`
 *     一致、`disable-model-invocation` 未开。任何一项不满足都返回可区分的状态，不注入正文。
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readSkillIndexReadonly, type SkillEntry } from './skills.ts';

/** 新 fork 卡写入的卡级引用；同时也是技能库里的技能名。 */
export const PR_DELIVERY_SKILL = 'pr-delivery';

export type DeliverySkillStatus =
	| 'ready'
	| 'missing'
	| 'modified'
	| 'unreviewed'
	| 'blocked'
	| 'manual-only'
	| 'unavailable';

export interface DeliverySkillResolution {
	status: DeliverySkillStatus;
	name: string;
	reason: string;
	treeHash?: string;
	content?: string;
	description?: string;
}

interface SkillSnapshotFile {
	rel: string;
	content: Buffer;
}

function sha256(value: string | Buffer): string {
	return createHash('sha256').update(value).digest('hex');
}

async function walkFiles(root: string, relative = ''): Promise<SkillSnapshotFile[]> {
	const dir = join(root, relative);
	const entries = await readdir(dir, { withFileTypes: true });
	const files: SkillSnapshotFile[] = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (entry.name === '.git' || entry.name === 'node_modules') continue;
		const rel = relative ? join(relative, entry.name) : entry.name;
		const full = join(root, rel);
		if (entry.isDirectory()) {
			files.push(...await walkFiles(root, rel));
			continue;
		}
		if (!entry.isFile()) continue;
		files.push({ rel: rel.split('\\').join('/'), content: await readFile(full) });
	}
	return files;
}

/** 与 `server/skills.ts` 的 `hashTree` 保持同一算法：覆盖整目录，不只是 SKILL.md。 */
async function readSkillSnapshot(dir: string): Promise<{ treeHash: string; skillText: string } | null> {
	const files = await walkFiles(dir);
	if (!files.length) return null;
	const treeHash = sha256(
		files
			.map((file) => `${file.rel}\0${sha256(file.content)}\n`)
			.join(''),
	);
	const skill = files.find((file) => file.rel === 'SKILL.md');
	if (!skill) return null;
	return { treeHash, skillText: skill.content.toString('utf8') };
}

function parseSkillFrontmatter(text: string): { name?: string; description?: string; disableModelInvocation?: boolean } {
	const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
	if (!match) return {};
	const fields: { name?: string; description?: string; disableModelInvocation?: boolean } = {};
	for (const line of match[1].split(/\r?\n/)) {
		const pair = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
		if (!pair) continue;
		const key = pair[1].toLowerCase();
		const value = pair[2].trim().replace(/^(['"])(.*)\1$/, '$2');
		if (key === 'name') fields.name = value;
		else if (key === 'description') fields.description = value;
		else if (key === 'disable-model-invocation' || key === 'disable_model_invocation') {
			fields.disableModelInvocation = /^(true|yes|1)$/i.test(value);
		}
	}
	return fields;
}

function parseRef(ref: string): { name: string; hash?: string } {
	const trimmed = ref.trim();
	const at = trimmed.lastIndexOf('@');
	if (at <= 0) return { name: trimmed };
	const hashPart = trimmed.slice(at + 1).replace(/^sha256:/, '');
	if (!/^[a-f0-9]{8,64}$/i.test(hashPart)) return { name: trimmed };
	return { name: trimmed.slice(0, at), hash: hashPart.toLowerCase() };
}

function pickEntry(entries: SkillEntry[], ref: string): SkillEntry | undefined {
	const { name, hash } = parseRef(ref);
	const candidates = entries.filter((entry) => entry.name === name);
	if (!hash) {
		return candidates.sort(
			(a, b) => Number(b.available !== false) - Number(a.available !== false) || b.installedAt - a.installedAt,
		)[0];
	}
	return candidates.find((entry) => entry.treeHash.startsWith(hash));
}

/**
 * 只读解析一个已审核技能。**绝不写索引**：走 `readSkillIndexReadonly()`（不调用会回写刷新
 * 结果的 `listSkills()`），再对当前磁盘目录现算 treeHash，与索引里的审核哈希比对。
 */
export async function resolveApprovedSkill(ref: string): Promise<DeliverySkillResolution> {
	const trimmed = String(ref ?? '').trim();
	const { name } = parseRef(trimmed);
	if (!name) return { status: 'missing', name: trimmed, reason: '技能引用为空' };

	let snapshot: { entries: SkillEntry[]; selection?: any };
	try {
		snapshot = await readSkillIndexReadonly();
	} catch (error) {
		return {
			status: 'unavailable',
			name,
			reason: `技能库索引不可读：${error instanceof Error ? error.message : String(error)}`,
		};
	}

	const entries: SkillEntry[] = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
	const policy = snapshot?.selection?.policy;
	const entry = pickEntry(entries, trimmed);
	if (!entry) return { status: 'missing', name, reason: '技能库里没有这个技能' };
	if (entry.available === false) return { status: 'unavailable', name, reason: '技能来源当前不可用' };
	if (entry.trust === 'blocked') return { status: 'blocked', name, reason: '技能已被禁用（blocked）' };
	if (entry.trust !== 'audited') {
		return {
			status: 'unreviewed',
			name,
			reason: `技能未审核（trust=${entry.trust}${policy?.unreviewed === 'manual-only' ? '，当前策略为手动限定' : ''}）`,
		};
	}
	if (entry.specFields?.disableModelInvocation === true) {
		return { status: 'manual-only', name, reason: '技能设置为仅手动调用（disable-model-invocation）' };
	}

	let onDisk: { treeHash: string; skillText: string } | null;
	try {
		onDisk = await readSkillSnapshot(entry.dir);
	} catch (error) {
		return {
			status: 'missing',
			name,
			reason: `技能目录不可读：${error instanceof Error ? error.message : String(error)}`,
		};
	}
	if (!onDisk) return { status: 'missing', name, reason: '技能目录里没有 SKILL.md' };
	if (onDisk.treeHash !== entry.treeHash) {
		return {
			status: 'modified',
			name,
			reason: `当前内容（${onDisk.treeHash.slice(0, 12)}）与审核哈希（${entry.treeHash.slice(0, 12)}）不一致：修改后尚未重新审核`,
			treeHash: onDisk.treeHash,
		};
	}
	const audits = Array.isArray(entry.audits) ? entry.audits : [];
	// 只认本仓 auditSkill 正常流程写出的 `{ by: 'owner', treeHash }` 记录；
	// 记录丢失 / 空数组 / 错版本 / 非 owner 都不能只凭 trust 字段放行。
	if (!audits.some((audit) => audit?.by === 'owner' && audit?.treeHash === onDisk.treeHash)) {
		return {
			status: 'unreviewed',
			name,
			reason: '缺少 owner 对该 treeHash 的审核记录（记录丢失/空数组/错版本均不自动读取）',
			treeHash: onDisk.treeHash,
		};
	}

	const parsed = parseSkillFrontmatter(onDisk.skillText);
	if (entry.specFields?.disableModelInvocation === true || parsed.disableModelInvocation === true) {
		return { status: 'manual-only', name, reason: '技能设置为仅手动调用（disable-model-invocation）' };
	}
	if (parsed.name && parsed.name !== name) {
		return { status: 'modified', name, reason: `技能 frontmatter.name=${parsed.name} 与引用名不一致` };
	}
	return {
		status: 'ready',
		name,
		reason: '已审核且内容与哈希一致',
		treeHash: onDisk.treeHash,
		content: onDisk.skillText,
		description: parsed.description ?? entry.specFields?.description,
	};
}
