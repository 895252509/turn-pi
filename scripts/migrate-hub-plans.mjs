#!/usr/bin/env node
/**
 * 计划存储迁移：旧格式（一份 JSON 里既有结构又有状态）→ 新布局「结构 + 判断日志」。
 *
 *   node scripts/migrate-hub-plans.mjs                       # dry-run（默认）：只打印会发生什么
 *   node scripts/migrate-hub-plans.mjs --yes                 # 真落盘（写前逐个备份）
 *   node scripts/migrate-hub-plans.mjs --runtime /workspace/turn-pi/runtime
 *   node scripts/migrate-hub-plans.mjs --plan p-mx8w76v5-d289  # 只迁一个计划
 *
 * 旧 → 新对照（见 docs/known-issues.md「计划存储 / 状态模型 / 判断 / 计划树」）：
 *
 *   plans/<id>.json               → plans/<id>/plan.json（结构）
 *   steps[].status                → 丢掉：状态不落盘，读时由 fold 从（结构 + 判断 + 任务事实）算
 *   steps[].acceptance{state,…}   → 一条 kind:'acceptance' 判断（状态不是 pending 时；不凭空造判断）
 *   steps[].judgments[]           → 原样搬成 kind:'acceptance' 判断（ref 搬成 evidence）
 *   steps[].evidence / note       → evidence 并入**最后一条** accepted 判断（它没有证据时）；
 *                                   note 留在结构里（`plan.json` 的 `steps[].note`，它是说明不是判断）
 *   steps[].taskIds / taskId      → 丢掉：任务归属只看任务侧（task.planId / task.stepId）
 *   structureLog[]                → kind:'structure' 判断（op / step / reason / at / by）
 *   close{outcome,reason,…}       → kind:'close' 判断；close.cleanup → kind:'cleanup' 判断
 *   judgments[resources-waived]   → 并进 close 判断的 resourcesWaived（没 close 时给一条 close 之外的豁免？没有，见下）
 *   adhoc / adhocReason           → 丢掉（退役写法的只读标记；收尾动作靠 close 判断）
 *   status（计划级）              → 丢掉：计划状态由 close.outcome / 每步生效值算
 *
 * 纪律：
 *  - **默认 dry-run**；`--yes` 才写盘；
 *  - 写前备份：`plans/<id>.bak-<ts>`（旧平铺文件）或 `plans/<id>/plan.json.bak-<ts>`（目录内的旧格式）；
 *  - **幂等**：已经是新格式的计划直接 skip（`skip: already-new`），再跑一次什么都不写；
 *  - 只翻译**盘上已有的**记录，不替主脑补判断（没有判断的步在迁移后仍然是 pending）；
 *  - 迁移失败就停：认不出的形状 / 写盘失败 → 记 error 并退出码 1，不写半份。
 */
import { copyFile, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseArgs(argv) {
	const args = { yes: false, runtime: null, plan: null, help: false };
	const missing = (flag) => {
		console.error(`${flag} 需要一个非空值`);
		process.exit(2);
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--yes' || arg === '--write') args.yes = true;
		else if (arg === '--runtime') {
			const value = argv[++i];
			if (value === undefined || value === '' || value.startsWith('--')) missing('--runtime');
			args.runtime = value;
		} else if (arg.startsWith('--runtime=')) {
			const value = arg.slice('--runtime='.length);
			if (!value) missing('--runtime');
			args.runtime = value;
		} else if (arg === '--plan') {
			const value = argv[++i];
			if (value === undefined || value === '' || value.startsWith('--')) missing('--plan');
			args.plan = value;
		} else if (arg.startsWith('--plan=')) {
			const value = arg.slice('--plan='.length);
			if (!value) missing('--plan');
			args.plan = value;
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
	console.log('用法：node scripts/migrate-hub-plans.mjs [--yes] [--runtime <PI_RUNTIME_DIR>] [--plan <planId>]');
	process.exit(0);
}
const runtimeDir = resolve(args.runtime ?? process.env.PI_RUNTIME_DIR ?? join(root, 'runtime'));
// 显式 --runtime 时只认它，环境变量不能把读/写带偏。
const hubDir = args.runtime ? join(hubDirOf(runtimeDir)) : process.env.PI_HUB_DIR ? resolve(process.env.PI_HUB_DIR) : join(hubDirOf(runtimeDir));
const plansDir = join(hubDir, 'plans');

function hubDirOf(runtime) {
	return join(runtime, 'hub');
}

function stamp() {
	return new Date().toISOString().replace(/[:.]/g, '-');
}

function clip(value, max) {
	return String(value ?? '').slice(0, max);
}

function stringList(value, max, itemMax) {
	if (!Array.isArray(value)) return [];
	return value
		.map((item) => clip(item, itemMax))
		.filter(Boolean)
		.slice(0, max);
}

const PLAN_ID_RE = /^p-[a-z0-9]+-[a-z0-9]+$/;
const STEP_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;
const KINDS = ['dispatch', 'develop', 'accept', 'merge', 'cleanup', 'review', 'investigate', 'verify', 'spike'];

/** 旧格式的判据列表：P3 之前 `acceptance` 就是字符串数组。 */
function criteriaOf(step) {
	if (Array.isArray(step.criteria) && step.criteria.length) return stringList(step.criteria, 10, 200);
	if (Array.isArray(step.acceptance)) return stringList(step.acceptance, 10, 200);
	return [];
}

function isNewFormat(raw) {
	if (!raw || typeof raw !== 'object' || raw.v !== 1) return false;
	if ('status' in raw || 'close' in raw || 'structureLog' in raw || 'adhoc' in raw) return false;
	if (!Array.isArray(raw.steps)) return false;
	return raw.steps.every((step) => {
		if (!step || typeof step !== 'object') return false;
		for (const marker of ['status', 'acceptance', 'judgments', 'override', 'taskIds', 'taskId', 'evidence']) {
			if (marker in step) return false;
		}
		return true;
	});
}

/** 旧计划 → { structure, judgments, notes[] }（纯函数，不写盘）。 */
function translate(raw, id) {
	const notes = [];
	const createdAt = Number(raw.createdAt) || 0;
	const updatedAt = Number(raw.updatedAt) || createdAt;
	const planRev = Math.max(1, Math.trunc(Number(raw.rev) || 1));
	const judgments = [];
	const steps = (Array.isArray(raw.steps) ? raw.steps : []).map((step, index) => {
		const stepId = typeof step.id === 'string' && STEP_ID_RE.test(step.id) ? step.id : `step-${index + 1}`;
		const kind = KINDS.includes(step.kind) ? step.kind : 'develop';
		const removed =
			step.removed && typeof step.removed === 'object' && String(step.removed.reason ?? '').trim()
				? { at: Number(step.removed.at) || 0, reason: clip(step.removed.reason, 500) }
				: undefined;
		// ① 已有的判断日志：原样搬（`ref` 是旧字段，搬到 evidence）。
		const oldJudgments = Array.isArray(step.judgments) ? step.judgments : [];
		const legacyEvidence = stringList(step.evidence, 20, 300);
		let acceptedJudgments = 0;
		for (const entry of oldJudgments) {
			if (!entry || !['accepted', 'rejected', 'waived'].includes(entry.value)) continue;
			const evidence = stringList(entry.evidence, 20, 300);
			const ref = clip(entry.ref, 300);
			if (!evidence.length && ref) evidence.push(ref);
			const reason = clip(entry.reason, 500);
			judgments.push({
				kind: 'acceptance',
				step: stepId,
				value: entry.value,
				...(reason ? { reason } : {}),
				...(evidence.length ? { evidence } : {}),
				at: Number(entry.at) || updatedAt,
				by: entry.by === 'user' || entry.by === 'migrated' || entry.by === 'system' ? entry.by : 'main',
				rev: Math.max(1, Math.trunc(Number(entry.rev) || planRev)),
			});
			if (entry.value === 'accepted') acceptedJudgments += 1;
		}
		// ② 没有日志但有判断对象：翻译成一条 by='migrated' 的判断（at 用记录里的 at，没有就用计划 updatedAt）。
		const acceptance = step.acceptance && typeof step.acceptance === 'object' && !Array.isArray(step.acceptance) ? step.acceptance : null;
		if (!oldJudgments.length && acceptance && ['accepted', 'rejected', 'waived'].includes(acceptance.state)) {
			const evidence = stringList(acceptance.evidence, 20, 300);
			const merged = evidence.length ? evidence : legacyEvidence;
			judgments.push({
				kind: 'acceptance',
				step: stepId,
				value: acceptance.state,
				...(String(acceptance.reason ?? '').trim() ? { reason: clip(acceptance.reason, 500) } : {}),
				...(merged.length ? { evidence: merged } : {}),
				at: Number(acceptance.at) || updatedAt,
				// 记录里的作者是「当时谁判的」；没有就记 migrated（读的人要能看出这一条是翻译来的）。
				by: acceptance.by === 'user' || acceptance.by === 'main' ? acceptance.by : 'migrated',
				rev: planRev,
			});
		}
		// ③ 旧的步级 evidence：并入最后一条 accepted 判断（它自己没有证据时）。
		if (legacyEvidence.length && acceptedJudgments > 0) {
			const target = [...judgments].reverse().find((entry) => entry.kind === 'acceptance' && entry.step === stepId && entry.value === 'accepted');
			if (target && !target.evidence) target.evidence = legacyEvidence;
		}
		// ④ 步级 evidence 但没有任何 accepted 判断：新格式没有地方放（evidence 是判断的依据）。
		if (legacyEvidence.length && acceptedJudgments === 0 && !(acceptance && acceptance.state === 'accepted')) {
			notes.push(`${stepId}：旧 evidence ${legacyEvidence.length} 条无法翻译（没有 accepted 判断可挂），已留在备份里`);
		}
		return {
			id: stepId,
			kind,
			title: clip(step.title || kind, 80) || kind,
			owner: step.owner === 'worker' || step.owner === 'system' ? step.owner : kind === 'develop' || kind === 'merge' ? 'worker' : 'main',
			dependsOn: stringList(step.dependsOn, 10, 30),
			criteria: criteriaOf(step),
			verify: clip(step.verify, 500),
			note: clip(step.note, 1000),
			...(removed ? { removed } : {}),
		};
	});
	// 旧的显式绑定：只报告与新归属不一致的那些（归属以任务侧为准）。
	const explicit = [];
	for (const step of Array.isArray(raw.steps) ? raw.steps : []) {
		for (const taskId of Array.isArray(step.taskIds) ? step.taskIds : []) explicit.push({ taskId, stepId: step.id });
		if (typeof step.taskId === 'string' && step.taskId) explicit.push({ taskId: step.taskId, stepId: step.id });
	}
	if (explicit.length) {
		notes.push(`旧计划里显式绑定 ${explicit.length} 条：新模型只认任务侧（task.planId / task.stepId），这些字段已丢弃`);
	}
	// ⑤ 结构日志 → structure 判断。
	for (const entry of Array.isArray(raw.structureLog) ? raw.structureLog : []) {
		if (!entry || (entry.op !== 'add' && entry.op !== 'drop') || typeof entry.step !== 'string') continue;
		judgments.push({
			kind: 'structure',
			op: entry.op,
			step: entry.step,
			reason: clip(entry.reason, 500),
			at: Number(entry.at) || updatedAt,
			by: entry.by === 'user' ? 'user' : 'main',
			rev: Math.max(1, Math.trunc(Number(entry.rev) || planRev)),
		});
	}
	// ⑥ 关闭：close → close 判断，close.cleanup → cleanup 判断。
	const resourcesWaived = [...(Array.isArray(raw.judgments) ? raw.judgments : [])]
		.filter((entry) => entry && entry.kind === 'resources-waived')
		.map((entry) => clip(entry.reason, 500))
		.filter(Boolean)
		.at(-1);
	if (raw.close && typeof raw.close === 'object' && ['done', 'blocked', 'cancelled'].includes(raw.close.outcome)) {
		const closedAt = Number(raw.close.at) || updatedAt;
		const cleanup = raw.close.cleanup;
		if (cleanup && typeof cleanup === 'object') {
			const items = (value) =>
				(Array.isArray(value) ? value : [])
					.filter((item) => item && typeof item === 'object' && typeof item.kind === 'string')
					.map((item) => ({
						kind: String(item.kind),
						target: String(item.target ?? ''),
						branch: typeof item.branch === 'string' ? item.branch : null,
						tip: typeof item.tip === 'string' ? item.tip : null,
						state: typeof item.state === 'string' ? item.state : 'ready',
						code: typeof item.code === 'string' ? item.code : null,
						reason: clip(item.reason, 300),
					}));
			judgments.push({
				kind: 'cleanup',
				ledger: {
					baseHead: typeof cleanup.baseHead === 'string' ? cleanup.baseHead : null,
					removed: items(cleanup.removed),
					skipped: items(cleanup.skipped),
					blocked: items(cleanup.blocked),
				},
				at: closedAt,
				by: raw.close.by === 'user' || raw.close.by === 'worker' ? raw.close.by : 'main',
				rev: planRev,
			});
		}
		judgments.push({
			kind: 'close',
			outcome: raw.close.outcome,
			reason: clip(raw.close.reason, 1000),
			...(stringList(raw.close.evidence, 20, 300).length ? { evidence: stringList(raw.close.evidence, 20, 300) } : {}),
			...(resourcesWaived ? { resourcesWaived } : {}),
			at: closedAt,
			by: raw.close.by === 'user' || raw.close.by === 'worker' ? raw.close.by : 'main',
			rev: planRev,
		});
		// close.derivedAtClose 是旧格式的进度快照：新模型不落快照（进度随时可重算），这里只提示。
		if (raw.close.derivedAtClose) notes.push('close.derivedAtClose 已丢弃（新模型不落进度快照，读时重算）');
	}
	const structure = {
		v: 1,
		id,
		parentSessionId: String(raw.parentSessionId ?? ''),
		goal: clip(raw.goal, 4000),
		delivery: raw.delivery === 'shared' ? 'shared' : 'git',
		parentPlanId: typeof raw.parentPlanId === 'string' && PLAN_ID_RE.test(raw.parentPlanId) ? raw.parentPlanId : null,
		parentStepId: typeof raw.parentStepId === 'string' && raw.parentStepId ? raw.parentStepId : null,
		supersedesPlanId:
			typeof raw.supersedesPlanId === 'string' && PLAN_ID_RE.test(raw.supersedesPlanId) ? raw.supersedesPlanId : null,
		createdAt,
		updatedAt,
		createdBy:
			raw.createdBy && typeof raw.createdBy === 'object' && raw.createdBy.sessionId
				? {
						sessionId: String(raw.createdBy.sessionId),
						taskId: typeof raw.createdBy.taskId === 'string' ? raw.createdBy.taskId : null,
						agent: typeof raw.createdBy.agent === 'string' ? raw.createdBy.agent : null,
					}
				: null,
		context: raw.context && typeof raw.context === 'object' ? raw.context : null,
		template: typeof raw.template === 'string' && raw.template ? clip(raw.template, 80) : null,
		rootPlanId: typeof raw.rootPlanId === 'string' && PLAN_ID_RE.test(raw.rootPlanId) ? raw.rootPlanId : id,
		rev: planRev,
		nudgeAt: Number(raw.nudgeAt) || null,
		steps,
	};
	// 判断按 at 稳定排序（账本只关心顺序，fold 取同类最后一条）。
	judgments.sort((a, b) => a.at - b.at);
	if (raw.adhoc === true) notes.push('adhoc 标记已丢弃（退役写法，新模型不再有「自动生成的计划」）');
	return { structure, judgments, notes };
}

async function readJson(path) {
	return JSON.parse(await readFile(path, 'utf8'));
}

async function listPlanSources() {
	let entries = [];
	try {
		entries = await readdir(plansDir);
	} catch (error) {
		if (error?.code === 'ENOENT') return [];
		throw error;
	}
	const out = [];
	for (const name of entries) {
		if (name.endsWith('.json')) {
			const id = name.slice(0, -'.json'.length);
			if (!PLAN_ID_RE.test(id)) continue;
			out.push({ id, kind: 'flat', path: join(plansDir, name) });
			continue;
		}
		if (!PLAN_ID_RE.test(name)) continue;
		out.push({ id: name, kind: 'dir', path: join(plansDir, name, 'plan.json') });
	}
	return out.filter((item) => !args.plan || item.id === args.plan).sort((a, b) => a.id.localeCompare(b.id));
}

const sources = await listPlanSources();
const summary = { scanned: sources.length, migrated: [], skipped: [], errors: [] };
const ts = stamp();

for (const source of sources) {
	let raw;
	try {
		raw = await readJson(source.path);
	} catch (error) {
		summary.errors.push(`${source.id}：读不出来（${error.message}）`);
		continue;
	}
	if (isNewFormat(raw)) {
		summary.skipped.push(source.id);
		continue;
	}
	let translated;
	try {
		translated = translate(raw, source.id);
	} catch (error) {
		summary.errors.push(`${source.id}：翻译失败（${error.message}）`);
		continue;
	}
	const { structure, judgments, notes } = translated;
	summary.migrated.push({ id: source.id, from: source.kind, steps: structure.steps.length, judgments: judgments.length, notes });
	console.log(
		`[plan] ${source.id}  ${source.kind === 'flat' ? '平铺' : '目录内旧格式'} → 结构 ${structure.steps.length} 步 · ` +
			`判断 ${judgments.length} 条（acceptance ${judgments.filter((entry) => entry.kind === 'acceptance').length} / ` +
			`structure ${judgments.filter((entry) => entry.kind === 'structure').length} / ` +
			`close ${judgments.filter((entry) => entry.kind === 'close').length} / ` +
			`cleanup ${judgments.filter((entry) => entry.kind === 'cleanup').length}）`,
	);
	for (const note of notes) console.log(`        · ${note}`);
	if (!args.yes) continue;
	try {
		const targetDir = join(plansDir, source.id);
		await mkdir(targetDir, { recursive: true });
		// 写前备份 + 清掉旧位置：
		//  - 平铺文件：rename 成 `<id>.bak-<ts>`（备份就是它本身，旧路径消失 → 第二次跑不会重复迁移）；
		//  - 目录内的旧格式：copy 成 `plan.json.bak-<ts>`，随后覆盖成新格式。
		const backupPath =
			source.kind === 'flat' ? join(plansDir, `${source.id}.bak-${ts}`) : join(targetDir, `plan.json.bak-${ts}`);
		if (source.kind === 'flat') await rename(source.path, backupPath);
		else await copyFile(source.path, backupPath);
		// 判断日志：整份写（迁移不是「追加」，是格式转换；已有日志由上面翻译进来）。
		await writeFile(join(targetDir, 'judgments.jsonl'), judgments.map((entry) => JSON.stringify(entry)).join('\n') + (judgments.length ? '\n' : ''), 'utf8');
		await writeFile(join(targetDir, 'plan.json'), `${JSON.stringify(structure, null, 2)}\n`, 'utf8');
		if (source.kind === 'flat') {
			console.log(`        已写 ${join(targetDir, 'plan.json')}（旧文件已移成 ${backupPath}）`);
		}
	} catch (error) {
		summary.errors.push(`${source.id}：写盘失败（${error.message}）`);
	}
}

console.log(
	`\n扫描 ${summary.scanned} 个计划 · 需要迁移 ${summary.migrated.length} · 已是新格式 ${summary.skipped.length} · 错误 ${summary.errors.length}`,
);
if (summary.errors.length) {
	for (const error of summary.errors) console.error(`  ✗ ${error}`);
}
if (!args.yes) {
	console.log('dry-run：没有写盘。确认无误后加 --yes 落盘（写前逐个备份）。');
} else {
	console.log(`已写 ${summary.migrated.length} 个计划（备份后缀 .bak-${ts}）。`);
}
process.exit(summary.errors.length ? 1 : 0);
