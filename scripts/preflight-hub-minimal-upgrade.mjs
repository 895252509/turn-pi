#!/usr/bin/env node
/**
 * P7 离线升级预检（**只读**）：停写快照在迁移与启动对账之前先跑这一关。
 *
 *   node scripts/preflight-hub-minimal-upgrade.mjs --runtime <停写快照>
 *
 * 为什么需要它：旧模型（dd2835c 的 12 情形事件日志）和已经带 `created.v=2` 的新格式日志里，
 * 都可能出现「父任务已经进入收尾（旧 closing / 新 closing=true），父日志没有等待
 * （旧 waitingOn=null / 新 waitingFor=null），也没有可核对的委托绑定，但同一棵 worktree
 * 上还有同一个父派出的非终态子任务（活跃 / 待验收）」的现场。迁移只翻译单份日志，启动
 * 对账会把这种父任务当成「收尾里没在等谁」直接交给 runClosing；在旧版与候选里都会认领它，
 * 继续重派同树写子任务，或在冲突已被消除时直接合并并删树。
 *
 * 本脚本只读 `runtime/hub/tasks/*.jsonl`，不加载 task-store、不调用迁移/收尾/派工、不写盘，
 * 发现歧义或坏输入一律非零退出并点名父任务、子任务与 worktree。显式 --runtime 必须是存在的
 * 快照根目录且含 hub/tasks 与至少一份可识别任务日志，否则同样非零（不把错快照当通过）。
 * 父已有等待时也只认其明确指名的那个子任务；同父同树其余未绑定非终态子任务仍报。
 * waitingFor.ref 与 delegation.childTaskId 同时存在却指向不同子任务视为矛盾证据，非零阻断，
 * 不用并集放行。合法单一明确绑定等待 / 完整 delegation 指定的子、两者同指一子、终态任务、
 * 普通无关任务不报。
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const TASK_ID_RE = /^t-[a-z0-9-]{4,40}$/;
const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const FORMAT_VERSION = 2;
const OLD_EVENT_KINDS = new Set([
	'created',
	'started',
	'froze',
	'thawed',
	'asked',
	'answered',
	'budget_exhausted',
	'budget_granted',
	'reported',
	'blocked',
	'unblocked',
	'session_lost',
	'resumed',
	'closing',
	'closed',
	'usage',
	'turn',
	'patched',
]);

function parseArgs(argv) {
	const args = { runtime: null, help: false };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--runtime') {
			const value = argv[++i];
			if (value === undefined || value === '' || value.startsWith('--')) {
				console.error('--runtime 需要一个非空值');
				process.exit(2);
			}
			args.runtime = value;
		} else if (arg.startsWith('--runtime=')) {
			const value = arg.slice('--runtime='.length);
			if (!value) {
				console.error('--runtime 需要一个非空值');
				process.exit(2);
			}
			args.runtime = value;
		} else if (arg === '--help' || arg === '-h') {
			args.help = true;
		} else {
			console.error(`未知参数：${arg}`);
			process.exit(2);
		}
	}
	return args;
}

/** 旧 12 情形日志里与「收尾 / 等待 / 父子 / 树」有关的投影（与 dd2835c 旧 fold 同口径）。 */
function reduceOld(events) {
	const first = events[0];
	let status = 'queued';
	let waitingOn = null;
	let worktreeId = typeof first.worktreeId === 'string' && first.worktreeId ? first.worktreeId : null;
	let parent = {
		sessionId: typeof first.parentSessionId === 'string' ? first.parentSessionId : '',
		taskId: typeof first.parent?.taskId === 'string' && first.parent.taskId ? first.parent.taskId : null,
	};
	const applyPatched = (fields) => {
		if (!fields || typeof fields !== 'object') return;
		if (fields.parent && typeof fields.parent === 'object' && typeof fields.parent.sessionId === 'string' && fields.parent.sessionId) {
			parent = {
				sessionId: fields.parent.sessionId,
				taskId: typeof fields.parent.taskId === 'string' && fields.parent.taskId ? fields.parent.taskId : null,
			};
		}
		if (Object.hasOwn(fields, 'worktreeId')) {
			worktreeId = typeof fields.worktreeId === 'string' && fields.worktreeId ? fields.worktreeId : null;
		}
		if (Object.hasOwn(fields, 'waitingOn')) waitingOn = fields.waitingOn ?? null;
	};
	for (let i = 1; i < events.length; i += 1) {
		const event = events[i];
		if (!event || typeof event !== 'object' || !OLD_EVENT_KINDS.has(event.kind)) {
			throw new Error(`第 ${i + 1} 行事件 kind 不认识：${JSON.stringify(event?.kind ?? null)}`);
		}
		if (event.kind === 'patched') {
			applyPatched(event.fields);
			continue;
		}
		if (TERMINAL.has(status)) continue;
		switch (event.kind) {
			case 'started':
			case 'thawed':
			case 'answered':
			case 'unblocked':
			case 'budget_granted':
			case 'resumed':
				status = 'running';
				break;
			case 'froze':
				status = 'paused';
				break;
			case 'asked':
				status = 'waiting';
				waitingOn = event.waitingOn ?? {
					kind: 'decision',
					ref: event.requestId,
					owner: event.owedBy === 'user' ? 'user' : 'main',
					since: event.at,
				};
				break;
			case 'blocked':
				status = 'blocked';
				if (event.waitingOn) waitingOn = event.waitingOn;
				break;
			case 'budget_exhausted':
				status = 'exhausted';
				break;
			case 'reported':
				status = 'reported';
				break;
			case 'session_lost':
				status = 'interrupted';
				break;
			case 'closing':
				status = 'closing';
				waitingOn = null;
				break;
			case 'closed':
				status = event.outcome === 'done' ? 'done' : event.outcome === 'cancelled' ? 'cancelled' : 'failed';
				waitingOn = null;
				break;
			default:
				break;
		}
	}
	return {
		id: String(first.id),
		format: 'old',
		status,
		closing: status === 'closing',
		waitingOn: waitingOn && typeof waitingOn === 'object' ? waitingOn : null,
		manualStep: null,
		delegationStep: null,
		delegationChildId: null,
		parentTaskId: parent.taskId,
		parentSessionId: parent.sessionId,
		worktreeId,
	};
}

function fromNewView(view) {
	const delegation = view.closingPending?.delegation;
	const delegationStep = typeof delegation?.step === 'string' && delegation.step.trim() ? delegation.step : null;
	const delegationId = typeof delegation?.id === 'string' && delegation.id.trim() ? delegation.id : null;
	const delegationChildId =
		delegationStep && delegationId && typeof delegation?.childTaskId === 'string' && delegation.childTaskId.trim()
			? delegation.childTaskId
			: null;
	const manualStep =
		typeof view.closingPending?.manual?.step === 'string' && view.closingPending.manual.step.trim()
			? view.closingPending.manual.step
			: null;
	return {
		id: view.id,
		format: 'v2',
		status: view.status,
		closing: view.closing === true,
		waitingFor: view.waitingFor ?? null,
		manualStep,
		delegationStep,
		delegationChildId,
		parentTaskId: typeof view.parent?.taskId === 'string' && view.parent.taskId ? view.parent.taskId : null,
		parentSessionId: typeof view.parent?.sessionId === 'string' ? view.parent.sessionId : '',
		worktreeId: typeof view.worktreeId === 'string' && view.worktreeId ? view.worktreeId : null,
	};
}

function parseTaskLog(name, text) {
	const id = name.slice(0, -'.jsonl'.length);
	const lines = text.split('\n');
	const events = [];
	for (let i = 0; i < lines.length; i += 1) {
		if (!lines[i].trim()) continue;
		try {
			events.push(JSON.parse(lines[i]));
		} catch (error) {
			throw new Error(`第 ${i + 1} 行不是 JSON（${error.message}）`);
		}
	}
	if (!events.length) throw new Error('空日志（缺少 created 事件）');
	const first = events[0];
	if (!first || typeof first !== 'object' || Array.isArray(first) || first.kind !== 'created') {
		throw new Error('首条事件不是 created（无法校验 created.id）');
	}
	if (first.id !== id) {
		throw new Error(`created.id=${JSON.stringify(first.id ?? null)} 与文件名不一致`);
	}
	return { id, events };
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
	console.log('用法：node scripts/preflight-hub-minimal-upgrade.mjs --runtime <停写快照>');
	console.log('  只读扫描 <停写快照>/hub/tasks/*.jsonl（旧格式与 v2），发现未绑定的同树收尾父子歧义即非零退出。');
	process.exit(0);
}
if (!args.runtime) {
	console.error('需要 --runtime <停写快照>（预检只读，必须显式指定快照目录）');
	process.exit(2);
}

const runtimeDir = resolve(args.runtime);
const tasksDir = join(runtimeDir, 'hub', 'tasks');
const inputErrors = [];
let entries = [];
let runtimeInfo = null;
try {
	runtimeInfo = await stat(runtimeDir);
} catch (error) {
	inputErrors.push(`--runtime 路径不存在或不可读：${runtimeDir}（${error?.code ?? error?.message ?? error}）`);
}
if (runtimeInfo && !runtimeInfo.isDirectory()) {
	inputErrors.push(`--runtime 不是目录：${runtimeDir}（应指向停写快照根目录，例如 <snapshot>，而不是文件或 <snapshot>/hub）`);
}
if (!inputErrors.length) {
	let tasksInfo = null;
	try {
		tasksInfo = await stat(tasksDir);
	} catch (error) {
		inputErrors.push(`缺少任务目录：${tasksDir}（--runtime 应指向包含 hub/tasks 的快照根；${error?.code ?? error?.message ?? error}）`);
	}
	if (tasksInfo && !tasksInfo.isDirectory()) {
		inputErrors.push(`任务路径不是目录：${tasksDir}`);
	}
	if (!inputErrors.length) {
		try {
			entries = await readdir(tasksDir);
		} catch (error) {
			inputErrors.push(`任务目录不可读：${tasksDir}（${error?.code ?? error?.message ?? error}）`);
		}
	}
}
if (inputErrors.length) {
	for (const message of inputErrors) console.error(`  ✗ ${message}`);
	console.error('升级预检未通过：无法检查指定快照（不能当作已通过；源文件未改动）。');
	process.exit(1);
}

const { foldTask } = await import(join(root, 'server/hub/task-fold.ts'));
const errors = [];
const records = new Map();
let oldCount = 0;
let v2Count = 0;
const jsonlNames = entries.filter((name) => name.endsWith('.jsonl')).sort();
for (const name of jsonlNames) {
	const id = name.slice(0, -'.jsonl'.length);
	if (!TASK_ID_RE.test(id)) {
		errors.push(`${name}：任务文件名不合法（期望 t-[a-z0-9-]{4,40}.jsonl）`);
		continue;
	}
	let parsed;
	try {
		parsed = parseTaskLog(name, await readFile(join(tasksDir, name), 'utf8'));
	} catch (error) {
		errors.push(`${id}：读不出来（${error.message}）`);
		continue;
	}
	const isV2 = parsed.events[0].v === FORMAT_VERSION;
	try {
		let record;
		if (isV2) {
			record = fromNewView(foldTask(parsed.events));
			v2Count += 1;
		} else {
			record = reduceOld(parsed.events);
			oldCount += 1;
		}
		records.set(id, record);
	} catch (error) {
		errors.push(`${id}：fold 失败（${error.message}）`);
	}
}
if (records.size === 0) {
	errors.push(`没有任何可识别的任务日志：${tasksDir} 下没有合法的 t-*.jsonl 任务（本次升级以已有数据为准，空目录或错目录不能当作通过）`);
}

const all = [...records.values()];
const ambiguous = [];
const conflicts = [];
for (const parent of all) {
	if (!parent.closing || TERMINAL.has(parent.status)) continue;
	const worktreeId = parent.worktreeId;
	if (!worktreeId) continue;
	// 只把父日志里明确指定的那一个子任务算已绑定：旧 waitingOn(kind=worker,ref=子) /
	// 新 waitingFor(by=worker,action=decide,ref=子) / 完整 closingPending.delegation。
	// 两条证据同时存在却指向不同子任务 = 矛盾证据，不能用并集当两个都绑定。
	let waitingBoundChildId = null;
	let delegationBoundChildId = null;
	if (parent.format === 'old') {
		const waitingOn = parent.waitingOn;
		if (waitingOn?.kind === 'worker' && typeof waitingOn.ref === 'string' && waitingOn.ref) {
			waitingBoundChildId = waitingOn.ref;
		}
	} else {
		const waitingFor = parent.waitingFor;
		if (
			waitingFor?.by === 'worker' &&
			waitingFor?.action === 'decide' &&
			typeof waitingFor.ref === 'string' &&
			waitingFor.ref
		) {
			waitingBoundChildId = waitingFor.ref;
		}
		if (parent.delegationStep && parent.delegationChildId) delegationBoundChildId = parent.delegationChildId;
	}
	const bindingConflict =
		Boolean(waitingBoundChildId) &&
		Boolean(delegationBoundChildId) &&
		waitingBoundChildId !== delegationBoundChildId;
	if (bindingConflict) {
		conflicts.push({
			parent,
			waitingChildId: waitingBoundChildId,
			delegationChildId: delegationBoundChildId,
			worktreeId,
		});
	}
	const boundChildIds = new Set();
	if (!bindingConflict) {
		if (waitingBoundChildId) boundChildIds.add(waitingBoundChildId);
		if (delegationBoundChildId) boundChildIds.add(delegationBoundChildId);
	}
	const children = all
		.filter(
			(child) =>
				child.id !== parent.id &&
				child.parentTaskId === parent.id &&
				child.worktreeId === worktreeId &&
				!TERMINAL.has(child.status),
		)
		.sort((a, b) => a.id.localeCompare(b.id));
	for (const child of children) {
		if (boundChildIds.has(child.id)) continue;
		ambiguous.push({ parent, child, worktreeId });
	}
}

console.log(
	`升级预检：扫描 ${records.size} 个任务（旧格式 ${oldCount} · v2 ${v2Count}）· 同树收尾歧义 ${ambiguous.length} 组 · 绑定冲突 ${conflicts.length} 组 · 输入错误 ${errors.length}`,
);
for (const error of errors) console.error(`  ✗ ${error}`);
if (conflicts.length) {
	console.error('阻断：父任务收尾等待与委托绑定指向不同子任务（矛盾证据，禁止用并集放行）：');
	for (const { parent, waitingChildId, delegationChildId, worktreeId } of conflicts) {
		console.error(
			`  ✗ 父任务 ${parent.id}（v2，状态 ${parent.status}，收尾中） waitingFor.ref=${waitingChildId} ≠ closingPending.delegation.childTaskId=${delegationChildId}（同父同树 worktree=${worktreeId}；涉及子任务 ${waitingChildId}、${delegationChildId}）`,
		);
	}
}
if (ambiguous.length) {
	console.error('阻断：发现未绑定的同树收尾父子任务，不能在迁移或启动对账时自动接管：');
	for (const { parent, child, worktreeId } of ambiguous) {
		const waitingText =
			parent.format === 'v2'
				? parent.waitingFor
					? `waitingFor=${parent.waitingFor.by}/${parent.waitingFor.action}${parent.waitingFor.ref ? `:${parent.waitingFor.ref}` : ''}`
					: 'waitingFor=null'
				: parent.waitingOn
					? `waitingOn=${parent.waitingOn.kind}${parent.waitingOn.ref ? `:${parent.waitingOn.ref}` : ''}`
					: 'waitingOn=null';
		const delegationText =
			parent.format === 'v2'
				? parent.delegationStep
					? `delegation=${parent.delegationStep}:${parent.delegationChildId ?? '未落盘子任务'}`
					: '无有效 delegation'
				: '旧模型无 delegation 凭据';
		const manualText = parent.manualStep ? `，manual=${parent.manualStep}` : '';
		console.error(
			`  ✗ 父任务 ${parent.id}（${parent.format}，状态 ${parent.status}，收尾中，${waitingText}，${delegationText}${manualText}） ↔ 未绑定子任务 ${child.id}（${child.status}，同父同树 worktree=${worktreeId}）`,
		);
	}
	console.error('处理要求：先停写保留 worktree，由人工核对父子任务与树；禁止认领、重派、自动合并或删树。源文件未改动。');
}
if (errors.length || ambiguous.length || conflicts.length) {
	if (errors.length && !ambiguous.length && !conflicts.length) console.error('升级预检未通过：输入有错误，先修好再迁移；源文件未改动。');
	process.exit(1);
}
console.log('升级预检通过：未发现未绑定的同树收尾父子任务。');
process.exit(0);
