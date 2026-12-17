#!/usr/bin/env node
/**
 * P4b 最小核心迁移：旧岗位记忆（`memory/journal.jsonl` + 版本树/.bak）→ 新记忆模型。
 *
 *   node scripts/migrate-hub-minimal-memory.mjs                      # dry-run（默认）
 *   node scripts/migrate-hub-minimal-memory.mjs --dry-run            # 显式 dry-run（= 默认）
 *   node scripts/migrate-hub-minimal-memory.mjs --yes                # 真落盘（写前整批备份）
 *   node scripts/migrate-hub-minimal-memory.mjs --runtime <dir>      # 指定 runtime 根
 *   node scripts/migrate-hub-minimal-memory.mjs --backup[=<dir>]     # 指定备份位置
 *
 * 迁移内容（docs/plan_hub-minimal.md §G.3）：
 *  - `memory/journal.jsonl` 逐行映射为 `experience.jsonl`：
 *      `{v:1,taskId,agent,at:ts,outcome,index,text:<did+how+pitfalls 摘要>}`
 *    无法识别的行原样写入 `experience.unmigrated.jsonl`；
 *  - `memory/history/`、`*.bak`、`index.jsonl` 永久删除（先备份）；
 *  - `journal.jsonl` 迁移完成后删除（原文在备份里；旧文件不再留在运行目录误导读取）。
 *
 * 纪律：
 *  - 默认 dry-run；`--yes` 才写盘；
 *  - 两遍式：第一遍全量读 + 映射 + 形状校验，**一个 error 就整批不写**（备份目录也不建）；
 *  - 写前把会改/删的原始文件按 runtime 相对路径复制到
 *    `runtime/.migration-backup-<ts>/`（或 `--backup=<dir>`）；无改动不建备份；
 *  - 幂等：已迁移过的卡没有 journal / 版本树 / .bak 时直接 skip，二次 0 变更。
 */
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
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
		'用法：node scripts/migrate-hub-minimal-memory.mjs [--dry-run|--yes] [--backup[=<dir>]] [--runtime <PI_RUNTIME_DIR>]' +
			'\n  写盘前整批备份是固定行为；--backup=<dir> 可指定备份目录。',
	);
	process.exit(0);
}

const runtimeDir = resolve(args.runtime ?? process.env.PI_RUNTIME_DIR ?? join(root, 'runtime'));
const agentsDir = args.runtime
	? join(runtimeDir, 'agents')
	: process.env.PI_AGENTS_DIR
		? resolve(process.env.PI_AGENTS_DIR)
		: join(runtimeDir, 'agents');
const ts = new Date().toISOString().replace(/[:.]/g, '-');
const backupDir =
	args.backupDir !== null ? resolve(runtimeDir, args.backupDir || `.migration-backup-${ts}`) : join(runtimeDir, `.migration-backup-${ts}`);

async function pathInfo(path) {
	try {
		return await stat(path);
	} catch (error) {
		if (error?.code === 'ENOENT') return null;
		throw error;
	}
}

/** 递归列出目录下的普通文件（用于备份）。 */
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

async function readTextIfExists(path, errors, label) {
	const info = await pathInfo(path);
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

let agentEntries = [];
try {
	agentEntries = (await readdir(agentsDir, { withFileTypes: true }))
		.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
		.map((entry) => entry.name)
		.sort();
} catch (error) {
	if (error?.code === 'ENOENT') {
		console.log(`没有岗位目录（${agentsDir}），无事可做。`);
		process.exit(0);
	}
	throw error;
}

const plan = { changed: [], unchanged: 0, errors: [], scanned: 0 };
const backupPaths = new Set();
function wantBackup(path) {
	const rel = relative(runtimeDir, path);
	if (!rel || rel.startsWith('..') || rel.split(sep).includes('..')) return;
	backupPaths.add(rel);
}

for (const agentId of agentEntries) {
	const agentDir = join(agentsDir, agentId);
	const memoryDir = join(agentDir, 'memory');
	const memoryInfo = await pathInfo(memoryDir).catch((error) => ({ error }));
	if (memoryInfo?.error) {
		plan.errors.push(`${agentId}：读不到 memory 目录（${memoryInfo.error.message}）`);
		continue;
	}
	if (!memoryInfo) continue;
	if (!memoryInfo.isDirectory()) {
		plan.errors.push(`${agentId}：${memoryDir} 不是目录`);
		continue;
	}
	plan.scanned += 1;

	const journalPath = join(memoryDir, 'journal.jsonl');
	const experiencePath = join(memoryDir, 'experience.jsonl');
	const unmigratedPath = join(memoryDir, 'experience.unmigrated.jsonl');
	const errorsBefore = plan.errors.length;

	const journalInfo = await pathInfo(journalPath).catch((error) => ({ error }));
	if (journalInfo?.error) plan.errors.push(`${agentId}：读不到 journal.jsonl（${journalInfo.error.message}）`);
	else if (journalInfo && !journalInfo.isFile()) plan.errors.push(`${agentId}：journal.jsonl 不是普通文件`);
	const journalRaw = journalInfo?.isFile ? await readTextIfExists(journalPath, plan.errors, agentId) : null;

	const experienceRaw = await readTextIfExists(experiencePath, plan.errors, agentId);
	const unmigratedRaw = await readTextIfExists(unmigratedPath, plan.errors, agentId);

	// 版本树 / .bak / index.jsonl：永久删除前逐个文件备份。
	const historyPath = join(memoryDir, 'history');
	const historyInfo = await pathInfo(historyPath).catch((error) => ({ error }));
	if (historyInfo?.error) {
		plan.errors.push(`${agentId}：读不到 memory/history（${historyInfo.error.message}）`);
	} else if (historyInfo && !historyInfo.isDirectory()) {
		plan.errors.push(`${agentId}：memory/history 不是目录`);
	}

	const cleanupFiles = [];
	const cleanupDirs = [];
	if (historyInfo?.isDirectory()) {
		cleanupDirs.push(historyPath);
		for (const file of await walkFiles(historyPath)) cleanupFiles.push(file);
	}
	let memoryEntries = [];
	try {
		memoryEntries = await readdir(memoryDir, { withFileTypes: true });
	} catch (error) {
		plan.errors.push(`${agentId}：读不到 memory 目录内容（${error.message}）`);
	}
	for (const entry of memoryEntries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (entry.name === 'history') continue;
		if (entry.name !== 'index.jsonl' && !entry.name.endsWith('.bak')) continue;
		const path = join(memoryDir, entry.name);
		const info = await pathInfo(path).catch(() => null);
		if (!info) continue;
		if (info.isDirectory()) cleanupDirs.push(path);
		else cleanupFiles.push(path);
		for (const file of info.isDirectory() ? await walkFiles(path) : [path]) cleanupFiles.push(file);
	}
	// 去重（目录里的文件可能已被列过）。
	const uniqueCleanupFiles = [...new Set(cleanupFiles)].sort();
	const uniqueCleanupDirs = [...new Set(cleanupDirs)].sort();

	if (plan.errors.length > errorsBefore) continue;

	let addedEntries = [];
	let addedUnmigrated = [];
	let journalTotal = 0;
	let journalRecognized = 0;
	let mappedUnmigrated = 0;
	if (journalRaw !== null) {
		const mapped = mapJournalText(journalRaw, agentId);
		journalTotal = mapped.total;
		journalRecognized = mapped.recognized;
		mappedUnmigrated = mapped.unmigrated.length;
		const existing = parseExistingExperience(experienceRaw ?? '');
		const existingUnmigrated = String(unmigratedRaw ?? '')
			.split('\n')
			.filter((line) => line.trim());
		const applied = applyMappedToLedger(
			{ usedIndexes: existing.usedIndexes, contentKeys: existing.contentKeys },
			mapped,
			existingUnmigrated,
		);
		addedEntries = applied.addedEntries;
		addedUnmigrated = applied.addedUnmigrated;
	}

	const changes = [];
	if (journalRaw !== null) changes.push(`删除 journal.jsonl（${journalTotal} 行）`);
	if (addedEntries.length) changes.push(`experience.jsonl +${addedEntries.length} 条`);
	if (addedUnmigrated.length) changes.push(`experience.unmigrated.jsonl +${addedUnmigrated.length} 行`);
	if (uniqueCleanupDirs.length) changes.push(`删除 ${uniqueCleanupDirs.map((path) => relative(memoryDir, path)).join('、')}/`);
	if (uniqueCleanupFiles.length) changes.push(`删除 ${uniqueCleanupFiles.map((path) => relative(memoryDir, path)).join('、')}`);
	if (uniqueCleanupDirs.some((path) => path.endsWith(`${sep}history`))) {
		// 上面的 changes 已经概括了 history；不重复计数。
	}

	if (!changes.length) {
		plan.unchanged += 1;
		continue;
	}

	// 备份清单：改动/删除涉及的原文件。
	if (journalRaw !== null) wantBackup(journalPath);
	if (addedEntries.length && experienceRaw !== null) wantBackup(experiencePath);
	if (addedUnmigrated.length && unmigratedRaw !== null) wantBackup(unmigratedPath);
	for (const file of uniqueCleanupFiles) wantBackup(file);

	plan.changed.push({
		agentId,
		memoryDir,
		journalPath,
		experiencePath,
		unmigratedPath,
		hasJournal: journalRaw !== null,
		experienceRaw,
		unmigratedRaw,
		addedEntries,
		addedUnmigrated,
		cleanupFiles: uniqueCleanupFiles,
		cleanupDirs: uniqueCleanupDirs,
		journalTotal,
		journalRecognized,
		mappedUnmigrated,
		changes,
	});
	console.log(
		`[memory] ${agentId}  journal ${journalTotal} 行（识别 ${journalRecognized} / 未识别 ${mappedUnmigrated}） · ${changes.join(' · ')}`,
	);
}

console.log(
	`\n扫描 ${plan.scanned} 张卡 · 需要迁移 ${plan.changed.length} · 无需迁移 ${plan.unchanged} · 错误 ${plan.errors.length}`,
);
for (const error of plan.errors) console.error(`  ✗ ${error}`);
if (plan.errors.length) {
	console.error('有记忆数据校验失败：整批没有写盘（备份目录也没有建）。修好再跑。');
	process.exit(1);
}

if (!args.yes) {
	console.log('dry-run：没有写盘。确认无误后加 --yes 落盘（写前整批备份到 runtime/.migration-backup-<ts>/）。');
	process.exit(0);
}

if (!plan.changed.length) {
	console.log('没有需要迁移的记忆，没有写盘。');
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
	for (const item of plan.changed) {
		if (item.addedEntries.length) {
			const lines = item.addedEntries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
			const existing = item.experienceRaw ?? '';
			const next = `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${lines}`;
			const tmp = `${item.experiencePath}.${process.pid}.tmp`;
			await writeFile(tmp, next, 'utf8');
			await rename(tmp, item.experiencePath);
		}
		if (item.addedUnmigrated.length) {
			const lines = item.addedUnmigrated.join('\n') + '\n';
			const existing = item.unmigratedRaw ?? '';
			const next = `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${lines}`;
			const tmp = `${item.unmigratedPath}.${process.pid}.tmp`;
			await writeFile(tmp, next, 'utf8');
			await rename(tmp, item.unmigratedPath);
		}
		for (const dir of item.cleanupDirs) await rm(dir, { recursive: true, force: true });
		for (const file of item.cleanupFiles) {
			await unlink(file).catch((error) => {
				if (error?.code !== 'ENOENT') throw error;
			});
		}
		if (item.hasJournal) {
			await unlink(item.journalPath).catch((error) => {
				if (error?.code !== 'ENOENT') throw error;
			});
		}
		written += 1;
	}
} catch (error) {
	console.error(`  ✗ 写盘失败（${error.message}）：已写 ${written}/${plan.changed.length}，停手；备份目录 ${backupDir} 里的原文可以整批拷回去。`);
	process.exit(1);
}
console.log(`已写 ${written} 张卡（备份目录 ${backupDir}）。`);
process.exit(0);
