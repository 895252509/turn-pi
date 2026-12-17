#!/usr/bin/env node
/**
 * P4a/P4b 最小核心迁移：旧 CARD 字段 / incoming / .trash 清理。
 *
 *   node scripts/migrate-hub-minimal-cards.mjs                      # dry-run（默认）
 *   node scripts/migrate-hub-minimal-cards.mjs --dry-run            # 显式 dry-run（= 默认）
 *   node scripts/migrate-hub-minimal-cards.mjs --yes                # 真落盘（写前整批备份）
 *   node scripts/migrate-hub-minimal-cards.mjs --runtime <dir>
 *   node scripts/migrate-hub-minimal-cards.mjs --backup[=<dir>]
 *
 * 迁移内容（docs/plan_hub-minimal.md §G.3 / §D.1）：
 *  - 删除旧 CARD frontmatter 字段：
 *      ephemeral / forkOf / forkTaskId / mergedInto / mergedAt / mergedFrom / mergedPartial /
 *      retired / pendingConfigMerge / memoryDocFrom / memoryDocHash / maxActive
 *    `maxActive=0` 不再拦截、启停只看 status；旧 ephemeral 卡保留为普通新卡（不退役/不合并）；
 *  - `agents/<card>/incoming/<sub>/journal.jsonl` → 目标卡 `memory/experience.jsonl`
 *    （`MEMORY.md` / `meta.json` 等无法机械并入的留备份人工归档）；随后清理 `incoming/`；
 *  - `agents/.trash/` 里子卡 journal → 其父卡（mergedInto/forkOf/parent）experience；其余文件
 *    备份归档后清理整个 `.trash/`。
 *
 * 纪律：默认 dry-run；`--yes` 才写；两遍式（任一校验失败整批不写、不建备份）；
 * 写前整批备份到 runtime/.migration-backup-<ts>/（保留 runtime 相对路径）；幂等二次 0 变更。
 */
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMappedToLedger, mapJournalText, parseExistingExperience } from './lib/memory-migrate-core.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseArgs(argv) {
	const args = { yes: false, backupDir: null, runtime: null, help: false };
	const missing = (flag) => {
		console.error(`${flag} 需要一个非空值`);
		process.exit(2);
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--yes' || arg === '--write') args.yes = true;
		else if (arg === '--dry-run') args.yes = false;
		else if (arg === '--backup') args.backupDir = '';
		else if (arg.startsWith('--backup=')) {
			const value = arg.slice('--backup='.length);
			if (!value) missing('--backup=<dir>');
			args.backupDir = value;
		} else if (arg === '--runtime') {
			const value = argv[++i];
			if (value === undefined || value === '' || value.startsWith('--')) missing('--runtime');
			args.runtime = value;
		} else if (arg.startsWith('--runtime=')) {
			const value = arg.slice('--runtime='.length);
			if (!value) missing('--runtime');
			args.runtime = value;
		} else if (arg === '--help' || arg === '-h') args.help = true;
		else {
			console.error(`未知参数：${arg}`);
			process.exit(2);
		}
	}
	return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
	console.log(
		'用法：node scripts/migrate-hub-minimal-cards.mjs [--dry-run|--yes] [--backup[=<dir>]] [--runtime <PI_RUNTIME_DIR>]',
	);
	process.exit(0);
}

const runtimeDir = resolve(args.runtime ?? process.env.PI_RUNTIME_DIR ?? join(root, 'runtime'));
const agentsDir = args.runtime
	? join(runtimeDir, 'agents')
	: process.env.PI_AGENTS_DIR
		? resolve(process.env.PI_AGENTS_DIR)
		: join(runtimeDir, 'agents');
const mainAgentDir = args.runtime
	? join(runtimeDir, 'mainAgent')
	: process.env.PI_MAIN_AGENT_DIR
		? resolve(process.env.PI_MAIN_AGENT_DIR)
		: join(runtimeDir, 'mainAgent');
const ts = new Date().toISOString().replace(/[:.]/g, '-');
const backupDir =
	args.backupDir !== null ? resolve(runtimeDir, args.backupDir || `.migration-backup-${ts}`) : join(runtimeDir, `.migration-backup-${ts}`);

const LEGACY_FIELDS = new Set([
	'ephemeral',
	'forkOf',
	'forkTaskId',
	'mergedInto',
	'mergedAt',
	'mergedFrom',
	'mergedPartial',
	'retired',
	'pendingConfigMerge',
	'memoryDocFrom',
	'memoryDocHash',
	'maxActive',
]);

async function pathInfo(path) {
	try {
		return await stat(path);
	} catch (error) {
		if (error?.code === 'ENOENT') return null;
		throw error;
	}
}

async function walkFiles(dir) {
	const out = [];
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch (error) {
		if (error?.code === 'ENOENT') return out;
		throw error;
	}
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...(await walkFiles(path)));
		else if (entry.isFile()) out.push(path);
	}
	return out;
}

/** 去掉旧 frontmatter 字段，正文与其它行逐字保留。 */
function stripLegacyCard(text, label) {
	const lines = text.split('\n');
	if (lines[0]?.trim() !== '---') throw new Error(`${label}：CARD.md 缺少 frontmatter 起始 ---`);
	let end = -1;
	for (let i = 1; i < lines.length; i += 1) {
		if (lines[i].trim() === '---') {
			end = i;
			break;
		}
	}
	if (end < 0) throw new Error(`${label}：CARD.md 缺少闭合 frontmatter`);
	const removed = [];
	const kept = [lines[0]];
	for (let i = 1; i < end; i += 1) {
		const line = lines[i];
		const match = /^([A-Za-z0-9_-]+):/.exec(line);
		if (match && LEGACY_FIELDS.has(match[1])) {
			removed.push(match[1]);
			continue;
		}
		kept.push(line);
	}
	kept.push(...lines.slice(end));
	if (!removed.length) return { text, removed };
	// 反向自检：输出 frontmatter 里不能再残留旧字段。
	let nextEnd = kept.indexOf('---', 1);
	if (nextEnd < 0) nextEnd = kept.length;
	for (let i = 1; i < nextEnd; i += 1) {
		const match = /^([A-Za-z0-9_-]+):/.exec(kept[i]);
		if (match && LEGACY_FIELDS.has(match[1])) throw new Error(`${label}：去旧字段后仍残留 ${match[1]}`);
	}
	return { text: kept.join('\n'), removed };
}

function frontmatterValue(text, key) {
	const lines = text.split('\n');
	if (lines[0]?.trim() !== '---') return null;
	for (let i = 1; i < lines.length; i += 1) {
		if (lines[i].trim() === '---') break;
		const match = new RegExp(`^${key}:\\s*(.*)$`).exec(lines[i]);
		if (!match) continue;
		const raw = match[1].trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
		if (!raw || raw === 'null' || raw === '~') return null;
		return raw;
	}
	return null;
}

const failures = [];
const backupPaths = new Set();
function wantBackup(path) {
	const rel = relative(runtimeDir, path);
	if (!rel || rel.startsWith('..') || rel.split(sep).includes('..')) return;
	backupPaths.add(rel);
}

async function readOptionalText(path, label, errors) {
	const info = await pathInfo(path).catch((error) => ({ error }));
	if (info?.error) {
		errors.push(`${label}：读不到 ${path}（${info.error.message}）`);
		return null;
	}
	if (!info) return null;
	if (!info.isFile()) {
		errors.push(`${label}：${path} 不是普通文件`);
		return null;
	}
	try {
		return await readFile(path, 'utf8');
	} catch (error) {
		errors.push(`${label}：${path} 读不出来（${error.message}）`);
		return null;
	}
}

const cardFiles = [];
const mainCard = join(mainAgentDir, 'CARD.md');
const mainInfo = await pathInfo(mainCard).catch(() => null);
if (mainInfo?.isFile()) cardFiles.push({ id: 'main', path: mainCard, label: 'mainAgent/CARD.md' });
let agentEntries = [];
try {
	agentEntries = (await readdir(agentsDir, { withFileTypes: true }))
		.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
		.sort((a, b) => a.name.localeCompare(b.name));
} catch (error) {
	if (error?.code !== 'ENOENT') throw error;
}
for (const entry of agentEntries) {
	const path = join(agentsDir, entry.name, 'CARD.md');
	const info = await pathInfo(path).catch(() => null);
	if (info?.isFile()) cardFiles.push({ id: entry.name, path, label: `agents/${entry.name}/CARD.md` });
}

const cardRewritePlan = [];
for (const card of cardFiles) {
	const text = await readOptionalText(card.path, card.label, failures);
	if (text === null) continue;
	try {
		const stripped = stripLegacyCard(text, card.label);
		if (!stripped.removed.length) continue;
		cardRewritePlan.push({ ...card, oldText: text, newText: stripped.text, removed: stripped.removed });
		wantBackup(card.path);
		console.log(`[card] ${card.id}  去旧字段：${[...new Set(stripped.removed)].join('、')}`);
	} catch (error) {
		failures.push(error.message);
	}
}

/* ------------------------------ 记忆账本（目标卡） ------------------------------ */

const ledgers = new Map();
const ledgerOrder = [];
async function getLedger(cardId) {
	if (ledgers.has(cardId)) return ledgers.get(cardId);
	const agentsCardDir = join(agentsDir, cardId);
	if (!cardId || cardId.startsWith('.') || !(await pathInfo(agentsCardDir))?.isDirectory()) return null;
	const memoryDir = join(agentsCardDir, 'memory');
	const experiencePath = join(memoryDir, 'experience.jsonl');
	const unmigratedPath = join(memoryDir, 'experience.unmigrated.jsonl');
	const experienceRaw = await readOptionalText(experiencePath, `${cardId}/memory`, failures);
	const unmigratedRaw = await readOptionalText(unmigratedPath, `${cardId}/memory`, failures);
	const existing = parseExistingExperience(experienceRaw ?? '');
	const existingUnmigrated = String(unmigratedRaw ?? '')
		.split('\n')
		.filter((line) => line.trim());
	const ledger = {
		cardId,
		memoryDir,
		experiencePath,
		unmigratedPath,
		experienceRaw,
		unmigratedRaw,
		ledgerState: { usedIndexes: existing.usedIndexes, contentKeys: existing.contentKeys },
		existingUnmigrated,
		addedEntries: [],
		addedUnmigrated: [],
	};
	ledgers.set(cardId, ledger);
	ledgerOrder.push(ledger);
	return ledger;
}

async function migrateJournalInto(cardId, journalPath, label) {
	const ledger = await getLedger(cardId);
	if (!ledger) {
		console.log(`        · ${label}：目标卡 ${cardId} 不存在，只做备份人工归档`);
		return;
	}
	const raw = await readOptionalText(journalPath, label, failures);
	if (raw === null) return;
	const mapped = mapJournalText(raw, cardId);
	const applied = applyMappedToLedger(
		ledger.ledgerState,
		mapped,
		[...ledger.existingUnmigrated, ...ledger.addedUnmigrated],
	);
	ledger.addedEntries.push(...applied.addedEntries);
	ledger.addedUnmigrated.push(...applied.addedUnmigrated);
	console.log(
		`        · ${label} → ${cardId} experience +${applied.addedEntries.length} 条` +
			(applied.addedUnmigrated.length ? ` · 未识别 ${applied.addedUnmigrated.length} 行` : ''),
	);
}

/* ------------------------------ incoming/<sub>/ ------------------------------ */

const removals = [];
for (const entry of agentEntries) {
	const cardId = entry.name;
	const incomingDir = join(agentsDir, cardId, 'incoming');
	const info = await pathInfo(incomingDir).catch((error) => ({ error }));
	if (info?.error) {
		failures.push(`${cardId}/incoming：读不到目录（${info.error.message}）`);
		continue;
	}
	if (!info) continue;
	if (!info.isDirectory()) {
		failures.push(`${cardId}/incoming 不是目录`);
		continue;
	}
	const files = await walkFiles(incomingDir);
	for (const file of files) wantBackup(file);
	removals.push({ path: incomingDir, reason: `${cardId}/incoming` });
	let children = [];
	try {
		children = await readdir(incomingDir, { withFileTypes: true });
	} catch (error) {
		failures.push(`${cardId}/incoming：读不出来（${error.message}）`);
		continue;
	}
	let packages = 0;
	for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
		if (!child.isDirectory()) continue;
		packages += 1;
		const label = `${cardId}/incoming/${child.name}`;
		if (child.name === 'done') {
			console.log(`[incoming] ${label}  已处理归档包 → 备份人工归档后清理`);
			continue;
		}
		const packageDir = join(incomingDir, child.name);
		const journalPath = join(packageDir, 'journal.jsonl');
		const journalInfo = await pathInfo(journalPath).catch((error) => ({ error }));
		if (journalInfo?.error) {
			failures.push(`${label}：读不到 journal.jsonl（${journalInfo.error.message}）`);
			continue;
		}
		if (journalInfo) {
			if (!journalInfo.isFile()) {
				failures.push(`${label}：journal.jsonl 不是普通文件`);
				continue;
			}
			console.log(`[incoming] ${label}  journal.jsonl 迁入目标卡 ${cardId}`);
			await migrateJournalInto(cardId, journalPath, label);
		} else {
			console.log(`[incoming] ${label}  无 journal.jsonl → 备份人工归档后清理`);
		}
	}
	if (!packages) console.log(`[incoming] ${cardId}/incoming/ 空目录 → 清理`);
}

/* ------------------------------ .trash/ ------------------------------ */

const trashDir = join(agentsDir, '.trash');
const trashInfo = await pathInfo(trashDir).catch((error) => ({ error }));
if (trashInfo?.error) {
	failures.push(`agents/.trash：读不到目录（${trashInfo.error.message}）`);
} else if (trashInfo) {
	if (!trashInfo.isDirectory()) {
		failures.push('agents/.trash 不是目录');
	} else {
		const files = await walkFiles(trashDir);
		for (const file of files) wantBackup(file);
		removals.push({ path: trashDir, reason: 'agents/.trash' });
		let trashEntries = [];
		try {
			trashEntries = await readdir(trashDir, { withFileTypes: true });
		} catch (error) {
			failures.push(`agents/.trash：读不出来（${error.message}）`);
			trashEntries = [];
		}
		for (const entry of trashEntries.sort((a, b) => a.name.localeCompare(b.name))) {
			const entryPath = join(trashDir, entry.name);
			if (!entry.isDirectory()) {
				console.log(`[trash] .trash/${entry.name}  散文件 → 备份人工归档后清理`);
				continue;
			}
			let target = null;
			const cardText = await readOptionalText(join(entryPath, 'CARD.md'), `.trash/${entry.name}`, failures);
			if (cardText) {
				for (const field of ['mergedInto', 'forkOf', 'parent']) {
					const candidate = frontmatterValue(cardText, field);
					if (!candidate) continue;
					const info = await pathInfo(join(agentsDir, candidate, 'CARD.md')).catch(() => null);
					if (info?.isFile()) {
						target = candidate;
						break;
					}
				}
			}
			const journalPath = join(entryPath, 'memory', 'journal.jsonl');
			const journalInfo = await pathInfo(journalPath).catch((error) => ({ error }));
			if (journalInfo?.error) {
				failures.push(`.trash/${entry.name}：读不到 journal.jsonl（${journalInfo.error.message}）`);
				continue;
			}
			if (journalInfo && !journalInfo.isFile()) {
				failures.push(`.trash/${entry.name}：journal.jsonl 不是普通文件`);
				continue;
			}
			if (journalInfo && target) {
				console.log(`[trash] .trash/${entry.name}  journal.jsonl 迁入目标卡 ${target}`);
				await migrateJournalInto(target, journalPath, `.trash/${entry.name}`);
			} else if (journalInfo) {
				console.log(`[trash] .trash/${entry.name}  找不到存活目标卡 → 备份人工归档后清理`);
			} else {
				console.log(`[trash] .trash/${entry.name}  无 journal.jsonl → 备份人工归档后清理`);
			}
		}
	}
}

/* ------------------------------ 汇总 + 两遍式落盘 ------------------------------ */

const ledgerActions = [];
for (const ledger of ledgerOrder) {
	if (!ledger.addedEntries.length && !ledger.addedUnmigrated.length) continue;
	if (ledger.addedEntries.length && ledger.experienceRaw !== null) wantBackup(ledger.experiencePath);
	if (ledger.addedUnmigrated.length && ledger.unmigratedRaw !== null) wantBackup(ledger.unmigratedPath);
	ledgerActions.push(ledger);
}

const totalActions = cardRewritePlan.length + ledgerActions.length + removals.length;
console.log(
	`\n扫描 ${cardFiles.length} 张卡 · 需要迁移 ${totalActions} 项` +
		`（CARD ${cardRewritePlan.length} / 记忆账本 ${ledgerActions.length} / 清理目录 ${removals.length}） · 错误 ${failures.length}`,
);
for (const failure of failures) console.error(`  ✗ ${failure}`);
if (failures.length) {
	console.error('有卡片数据校验失败：整批没有写盘（备份目录也没有建）。修好再跑。');
	process.exit(1);
}

if (!args.yes) {
	console.log('dry-run：没有写盘。确认无误后加 --yes 落盘（写前整批备份到 runtime/.migration-backup-<ts>/）。');
	process.exit(0);
}
if (!totalActions) {
	console.log('没有需要迁移的卡片数据，没有写盘。');
	process.exit(0);
}

let written = 0;
try {
	await mkdir(backupDir, { recursive: true });
	for (const rel of [...backupPaths].sort()) {
		const from = join(runtimeDir, rel);
		const to = join(backupDir, rel);
		await mkdir(dirname(to), { recursive: true });
		await copyFile(from, to);
	}
	for (const ledger of ledgerActions) {
		await mkdir(ledger.memoryDir, { recursive: true });
		if (ledger.addedEntries.length) {
			const lines = ledger.addedEntries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
			const existing = ledger.experienceRaw ?? '';
			const next = `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${lines}`;
			const tmp = `${ledger.experiencePath}.${process.pid}.tmp`;
			await writeFile(tmp, next, 'utf8');
			await rename(tmp, ledger.experiencePath);
		}
		if (ledger.addedUnmigrated.length) {
			const lines = ledger.addedUnmigrated.join('\n') + '\n';
			const existing = ledger.unmigratedRaw ?? '';
			const next = `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${lines}`;
			const tmp = `${ledger.unmigratedPath}.${process.pid}.tmp`;
			await writeFile(tmp, next, 'utf8');
			await rename(tmp, ledger.unmigratedPath);
		}
		written += 1;
	}
	for (const card of cardRewritePlan) {
		const tmp = `${card.path}.${process.pid}.tmp`;
		await writeFile(tmp, card.newText, 'utf8');
		await rename(tmp, card.path);
		written += 1;
	}
	for (const removal of removals) {
		await rm(removal.path, { recursive: true, force: true });
		written += 1;
	}
} catch (error) {
	console.error(`  ✗ 写盘失败（${error.message}）：已写 ${written}/${totalActions}，停手；备份目录 ${backupDir} 里的原文可以整批拷回去。`);
	process.exit(1);
}
console.log(`已写 ${written} 项（备份目录 ${backupDir}）。`);
process.exit(0);
