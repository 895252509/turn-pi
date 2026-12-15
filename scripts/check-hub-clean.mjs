#!/usr/bin/env node
/**
 * 不变量检查：一个计划名下的清理真的干净了吗（P2b）。
 *
 *   node scripts/check-hub-clean.mjs --plan p-xxxx [--workspace turn-pi] [--ignore-task t-xxx]
 *   node scripts/check-hub-clean.mjs [--workspace turn-pi] [--strict]   # 工作区体检（不带 --plan）
 *   node scripts/check-hub-clean.mjs --selftest
 *
 * 只读：不写盘、不改注册表；远端用 `git ls-remote`（`--no-network` 时改看本地 ref 并标 `unknown`）。
 * 判据（详见 docs/known-issues.md「清理 / 取消级联 / 会话归档 / 暂停矩阵 / 主脑工作模式 / playbook」）：
 *   1. 该计划名下没有 `state !== 'removed'` 的 worktree；
 *   2. 对应本地 / 远端分支不存在（远端以 ls-remote 为准；查不到 → `unknown`，点名但不算失败）；
 *   3. 注册表与磁盘一致：没有幽灵条目，也没有未登记的目录；
 *   4. 归属漂移：非 removed 却既没有 planId 也没有 taskId。只看 `--workspace`（默认 turn-pi）
 *      自己的树；带 --plan 时降为说明（工作区级问题，不是本计划的账），不带 --plan 才警告（exit 3）；
 *   5. 该计划下没有 running / awaiting_accept（reported）任务 —— 但 cleanup 步骤自己的任务
 *      （正在跑这次收尾的那个）与 `--ignore-task` 点名的不算：否则 verify 永远不可能绿；
 *   6. 本地 tracking ref（refs/remotes/origin/<branch>）不残留 —— 独立一条：
 *      远端删了本地引用还在，就算分支真删干净了也会永远报违反（P2c 的误报根因）；
 *   7. 会话归档：该计划下 `cancelled / failed` 任务的会话三件套必须已进
 *      `sessions/archive/<YYYY-MM>/`，根目录还留着就是违反（给出 taskId + sessionId + 建议命令）。
 *      带 `--plan` 时只管本计划的账；不带 `--plan` 的工作区体检里，这些残留默认只算警告，
 *      加 `--strict` 后「无主（planId 为空）未归档会话」升级为违反（exit 1）——
 *      它对应 `hub-clean --workspace` 的收口范围。归属漂移在 `--strict` 下仍是警告：那不是能自动修的。
 *      done / reported / running 的会话**不在不变量里**（它们可能还要回看）。
 *
 * 退出码：0 = 干净；1 = 有违反项；3 = 只有警告（如归属漂移 / 远端 unknown）。
 *
 * `--selftest` 用 mkdtemp 造假 `runtime/`（tasks / worktrees.json），覆盖
 * 「干净 / 有活树 / 注册表不一致 / 归属漂移 / tracking ref 残留」五种判定，
 * 外加「cleanup 任务自身 running 不算违反」的自引用回归、
 * 「同 workspace 其他计划的漂移树 + --plan → 只进说明（exit 0）」与
 * 「不同 workspaceId 的漂移树 → 完全不出现」，
 * 并用桩 + 注入依赖断言 hub-clean 的远端决策：tip 已合并 → delete、tip 未合并 → skip、
 * 本地 tracking ref 陈旧但远端已合并 → 仍 delete、无凭据 → skipped-needs-credentials。
 * 另有放弃口径六条（a–f）：cancelled / failed 任务名下未并入的树 / 分支 → remove（reason 带
 * 「放弃处理」与 tip）、活任务照旧 skip、已并入的任何状态 → 照旧 remove、
 * 查不到归属（t-ghost / 无归属树）保守 skip（docs/known-issues.md「清理 / 取消级联 / 会话归档 / 暂停矩阵 / 主脑工作模式 / playbook」）。
 * selftest 的 ok() 收集失败而不是 fail-fast：跑完整套再统一 exit 1，变异证据才能覆盖全部用例。
 * 全程不碰真仓库、不联网、不调 API、不删树、不 push。
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { reportGate } from './lib/gate.mjs';
import { readTasksFromHub } from './lib/task-read.mjs';
import { writeTaskFixtures } from './lib/task-fixture.mjs';
import {
	applyCleanup,
	ARCHIVABLE_STATUSES,
	archiveSessionObjects,
	cleanupExitCode,
	collectPlanResources,
	collectSessionTargets,
	collectWorkspaceResources,
	gatherSessionFacts,
	isOrphanTask,
	lsRemote,
	planCleanup,
	probeRemoteBranch,
	summarize,
} from './hub-clean-core.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

/** 任务还活着 / 还等着验收的状态：计划收尾时不该存在。 */
const OPEN_TASK_STATUSES = ['queued', 'running', 'waiting', 'blocked', 'exhausted', 'closing', 'reported'];

export function defaultRuntimeDir() {
	return process.env.PI_RUNTIME_DIR ? resolve(process.env.PI_RUNTIME_DIR) : join(REPO_ROOT, 'runtime');
}

function readJson(file, fallback) {
	try {
		return JSON.parse(readFileSync(file, 'utf8'));
	} catch {
		return fallback;
	}
}

/** 计划里的步骤：只为认 cleanup 步骤（它名下的任务就是正在跑这次收尾的任务）。 */
function readPlanSteps(hubDir, planId) {
	if (!planId) return [];
	const plan = readJson(join(hubDir, 'plans', `${planId}.json`), null);
	return Array.isArray(plan?.steps) ? plan.steps : [];
}

/** 本地 git 视角的分支 / tracking ref；不联网。 */
async function localProbe(root, branch, remote = 'origin') {
	const probe = async (ref) => {
		if (!root) return null;
		try {
			const { stdout } = await execFileAsync('git', ['-C', root, 'rev-parse', '--verify', '--quiet', ref], {
				timeout: 10_000,
				env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
			});
			return Boolean(String(stdout).trim());
		} catch (error) {
			if (error?.code === 1) return false;
			return null;
		}
	};
	return { local: await probe(`refs/heads/${branch}`), tracking: await probe(`refs/remotes/${remote}/${branch}`) };
}

/**
 * 默认探针：本地 ref + `ls-remote`（远端权威）。`--no-network` 时不查远端，标 `unknown`。
 * `probe(branch) -> { local, tracking, remote, tip }`，三处都可以是 true/false/null。
 */
function defaultProbe(root, { remote = 'origin', network = true } = {}) {
	return async (branch) => {
		const state = await localProbe(root, branch, remote);
		if (!network) return { ...state, remote: 'unknown', tip: null, detail: null };
		const probed = await lsRemote(root, remote, branch);
		return { ...state, remote: probed.status, tip: probed.tip ?? null, detail: probed.detail ?? null };
	};
}

/**
 * 跑一次检查（不写盘）。`planId` 可以不给：那就是工作区体检（不查计划资源）。
 * `probe(branch) -> { local: bool|null, tracking: bool|null, remote: 'present'|'absent'|'needs-credentials'|'unknown', tip?: string|null }`。
 */
export async function runCheck(options = {}) {
	const planId = options.planId ?? null;
	// 默认只对自己工作区负责：别的 workspace 的树不参与任何判定（尤其归属漂移）。
	const workspaceId = options.workspaceId ?? 'turn-pi';
	const ignoreTaskIds = new Set(options.ignoreTasks ?? []);
	const runtimeDir = resolve(options.runtimeDir ?? defaultRuntimeDir());
	const hubDir = options.hubDir ?? (process.env.PI_HUB_DIR ? resolve(process.env.PI_HUB_DIR) : join(runtimeDir, 'hub'));
	const worktreesFile = options.worktreesFile ?? (process.env.PI_WORKTREES_FILE ? resolve(process.env.PI_WORKTREES_FILE) : join(runtimeDir, 'worktrees.json'));
	const workspacesFile = options.workspacesFile ?? (process.env.PI_WORKSPACES_FILE ? resolve(process.env.PI_WORKSPACES_FILE) : join(runtimeDir, 'workspaces.json'));
	const worktreeRoot = options.worktreeRoot ?? join(runtimeDir, 'worktrees');
	// 会话目录：可注入假目录（测试），只读，不存在就当空。
	const sessionsRoot =
		options.sessionsRoot ??
		(process.env.PI_SESSION_DIR ? resolve(process.env.PI_SESSION_DIR) : join(runtimeDir, 'sessions'));

	const registry = readJson(worktreesFile, { version: 1, worktrees: [] });
	const worktrees = Array.isArray(registry.worktrees) ? registry.worktrees : [];
	const tasks = await readTasksFromHub(hubDir);
	const workspace = (readJson(workspacesFile, { workspaces: [] }).workspaces ?? []).find((item) => item.id === workspaceId);
	const root = workspace?.root ?? null;
	const remote = options.remote ?? 'origin';
	const network = options.network !== false;
	const probe = options.probe ?? defaultProbe(root, { remote, network });

	const violations = [];
	const warnings = [];
	const notes = [];

	// 不带 --plan 就是工作区体检：没有「本计划资源」这回事，1 / 2 / 5 都无从谈起。
	const resources = planId
		? collectPlanResources({ planId, workspaceId, tasks, worktrees })
		: { planId: null, workspaceId, worktrees: [], tasks: [], notes: [] };
	for (const note of resources.notes) notes.push(note);

	// 1. 该计划名下不能还有活树。
	for (const worktree of resources.worktrees) {
		if (worktree.state !== 'removed') {
			violations.push(`worktree ${worktree.id}（${worktree.branch || '无分支'}）state=${worktree.state} 仍未删除`);
		}
	}

	// 2. 分支不该还在：本地 refs/heads + 远端 ls-remote（`--no-network` 就标 unknown）。
	//    「远端删了但本地 tracking ref 还在」单列一条：它跟「远端分支还在」是两件事，
	//    混在一起就会把已删干净的远端误报成违反。
	const branches = [...new Set(resources.worktrees.map((worktree) => worktree.branch).filter(Boolean))];
	for (const branch of branches) {
		const state = (await probe(branch)) ?? {};
		const trackingRef = `refs/remotes/${remote}/${branch}`;
		if (state.local === true) violations.push(`本地分支 ${branch} 还在`);
		else if (state.local == null) warnings.push(`本地分支 ${branch} 判定不了（git 不可用）`);
		const tip = typeof state.tip === 'string' && state.tip ? `（tip ${state.tip.slice(0, 8)}）` : '';
		if (state.remote === 'present') violations.push(`远端分支 ${branch} 还在${tip}`);
		else if (state.remote === 'needs-credentials') {
			warnings.push(`远端分支 ${branch}：ls-remote 需要凭据，未判定（cred_use 后重跑）`);
		} else if (state.remote !== 'absent') {
			notes.push(`远端分支 ${branch}：unknown（--no-network 或 ls-remote 没结论，不算失败）`);
		}
		const fix = `git -C <工作区根> update-ref -d ${trackingRef}`;
		if (state.tracking === true) {
			if (state.remote === 'present') {
				notes.push(`本地 tracking ref ${trackingRef} 与远端一致，正常`);
			} else if (state.remote === 'absent') {
				violations.push(`本地 tracking ref ${trackingRef} 残留（远端已无此分支）—— 修复：${fix}`);
			} else {
				warnings.push(`本地 tracking ref ${trackingRef} 残留（远端未判定）—— 确认远端已删后：${fix}`);
			}
		} else if (state.tracking == null) {
			warnings.push(`本地 tracking ref ${trackingRef} 判定不了（git 不可用）`);
		}
	}

	// 3. 注册表 vs 磁盘。
	const registered = new Set();
	for (const worktree of worktrees) {
		if (typeof worktree.id !== 'string') continue;
		const exists = Boolean(worktree.path && existsSync(worktree.path));
		if (worktree.state === 'removed') {
			if (exists) violations.push(`注册表说 removed，目录却在：${worktree.id} ${worktree.path}`);
			continue;
		}
		registered.add(worktree.id);
		if (!exists) violations.push(`幽灵条目：${worktree.id}（state=${worktree.state}）目录不存在 ${worktree.path ?? '-'}`);
	}
	for (const dir of listWorktreeDirs(worktreeRoot)) {
		if (!registered.has(dir.id)) violations.push(`未登记的目录：${dir.path}`);
	}

	// 4. 归属漂移：活着却既没有 planId 也没有 taskId。
	//    作用域只到自己工作区：检查 A 计划 / A 工作区时不为别的 workspace 的树负责。
	//    带 --plan 时它只是工作区级噪音（不是本计划的账）→ notes，不影响退出码；
	//    不带 --plan（工作区体检）才值得警告 / exit 3。
	for (const worktree of worktrees) {
		if (worktree.state === 'removed') continue;
		if ((worktree.workspaceId ?? null) !== workspaceId) continue;
		if (worktree.planId || worktree.taskId) continue;
		const text = `归属漂移（工作区 ${workspaceId}${planId ? '，非本计划' : ''}）：${worktree.id}（${worktree.branch || '无分支'}）既无 planId 也无 taskId`;
		if (planId) notes.push(text);
		else warnings.push(text);
	}

	// 5. 该计划下不该有活任务；cleanup 步骤自己的任务与 `--ignore-task` 点名的除外。
	//    自引用：cleanup 步骤的 verify 就是那个任务在跑，它此刻必然 running/reported，
	//    把它算进来就等于让收尾永远绿不了（死锁）。排除只进 notes，不算警告。
	const cleanupSteps = readPlanSteps(hubDir, planId).filter((step) => step?.kind === 'cleanup');
	const cleanupStepIds = new Set(cleanupSteps.map((step) => step.id).filter(Boolean));
	const cleanupTaskIds = new Set(cleanupSteps.flatMap((step) => (Array.isArray(step.taskIds) ? step.taskIds : [])));
	const rawTaskById = new Map(tasks.filter((one) => one?.id).map((one) => [one.id, one]));
	const isCleanupStepTask = (raw) =>
		cleanupTaskIds.has(raw.id) || (typeof raw.stepId === 'string' && cleanupStepIds.has(raw.stepId));
	for (const task of resources.tasks) {
		const raw = rawTaskById.get(task.id) ?? task;
		if (ignoreTaskIds.has(task.id)) {
			notes.push(`已按 --ignore-task 排除任务 ${task.id}`);
			continue;
		}
		if (isCleanupStepTask(raw)) {
			notes.push(`已排除 cleanup 步骤自身的任务 ${task.id}`);
			continue;
		}
		if (OPEN_TASK_STATUSES.includes(task.status)) {
			const label = task.status === 'reported' ? 'reported（等验收）' : task.status;
			violations.push(`任务 ${task.id} 还在 ${label}`);
		} else if (task.status === 'interrupted') {
			warnings.push(`任务 ${task.id} 是 interrupted：进程已停，但可能需要主脑补记账`);
		}
	}

	// 6. 会话归档：cancelled / failed 任务的会话三件套必须在 sessions/archive/<YYYY-MM>/。
	//    根目录还留着 → 违反（带 --plan：本计划的账）/ 警告（工作区体检）。
	//    `--strict`（只用于工作区体检）：无主（planId 为空）且属于本 workspace 的残留升级为违反。
	//    归属漂移等其他警告不升级：那不是 hub-clean 能自动修的。
	//    done / reported / running 的会话一律不查：它们可能还要回看，没被要求归档。
	const strict = options.strict === true;
	const sessionCandidates = tasks.filter((raw) => raw?.id && ARCHIVABLE_STATUSES.includes(raw.status));
	if (sessionCandidates.length) {
		const sessionFacts = await gatherSessionFacts({
			targets: sessionCandidates.map((raw) => ({
				taskId: raw.id,
				sessionId: typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : null,
				status: raw.status,
				planId: raw.planId ?? null,
				workspaceId: raw.workspaceId ?? null,
				endedAt: typeof raw.endedAt === 'number' ? raw.endedAt : null,
				updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : null,
			})),
			root: sessionsRoot,
		});
		const planTaskIds = new Set(resources.tasks.map((one) => one.id));
		for (const entry of sessionFacts.entries) {
			if (ignoreTaskIds.has(entry.taskId)) continue;
			// --plan 语境只管本计划的账；不带 --plan（工作区体检）才看全量。
			const mine = planId ? entry.planId === planId || planTaskIds.has(entry.taskId) : false;
			if (planId && !mine) continue;
			// 「无主」= planId 为空的无主账 —— 那正是 `hub-clean --workspace` 的收口范围。
			const orphan = !entry.planId;
			const orphanMine = orphan && isOrphanTask(entry, workspaceId);
			if (!planId && strict && orphan && !orphanMine && entry.state === 'root') {
				// 别的 workspace 的无主账不归本次体检升级：叫人用那个 workspace 跑。
				notes.push(
					`任务 ${entry.taskId} 是无主任务但 workspaceId=${entry.workspaceId} 不是 ${workspaceId}：--strict 不升级`,
				);
			}
			if (entry.state === 'root') {
				const label = entry.files.length ? entry.files.join('、') : '（文件名列不出来）';
				// 无主会话只能靠工作区模式收口，建议命令也换成工作区模式。
				const fix = entry.planId
					? `node scripts/hub-clean.mjs --workspace ${workspaceId} --plan ${entry.planId} --yes`
					: `node scripts/hub-clean.mjs --workspace ${workspaceId} --yes`;
				const text =
					`任务 ${entry.taskId}（${entry.status}）${orphan ? '无主任务' : ''}的会话 ${entry.sessionId} 还没归档：` +
					`${entry.files.length} 个对象在 ${sessionsRoot} 根（${label}）—— 修复：${fix}`;
				if (mine || (!planId && strict && orphanMine)) violations.push(text);
				else warnings.push(text);
			} else if (entry.state === 'none') {
				const why = entry.sessionId ? '会话文件不存在（根与 archive/ 都没有）' : '任务没有 sessionId';
				notes.push(`任务 ${entry.taskId} 已 ${entry.status}，但${why}，无会话要归档`);
			}
		}
	}

	const exitCode = violations.length ? 1 : warnings.length ? 3 : 0;
	const lines = [
		...violations.map((text) => `违反：${text}`),
		...warnings.map((text) => `警告：${text}`),
		...notes.map((text) => `说明：${text}`),
	];
	return { planId, workspaceId, runtimeDir, sessionsRoot, exitCode, violations, warnings, notes, lines };
}

/** `<worktreeRoot>/<workspaceId>/<worktreeId>` 两级；只列目录。 */
function listWorktreeDirs(worktreeRoot) {
	const out = [];
	let workspaces = [];
	try {
		workspaces = readdirSync(worktreeRoot, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const ws of workspaces) {
		if (!ws.isDirectory()) continue;
		const wsPath = join(worktreeRoot, ws.name);
		let entries = [];
		try {
			entries = readdirSync(wsPath, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			out.push({ id: entry.name, path: join(wsPath, entry.name) });
		}
	}
	return out;
}

/* ------------------------------------------------------------------ selftest */

let passed = 0;
const failures = [];
// 收集失败而不是 fail-fast：一条变异要能把整套用例跑完，把所有红点一次暴完
// （fail-fast 时一条变异只暴露第一个红点，后面的用例等于没验）。
async function ok(name, fn) {
	try {
		await fn();
		passed += 1;
		console.log('ok  :', name);
	} catch (error) {
		failures.push(name);
		console.error('FAIL:', name);
		console.error('     ', error instanceof Error ? error.message : String(error));
	}
}

async function makeFixture({ tasks = [], worktrees = [], workspaces = [], dirs = [], plans = [], sessions = [], archived = {} }) {
	const sandbox = mkdtempSync(join(tmpdir(), 'turnpi-hub-clean-'));
	const hubDir = join(sandbox, 'hub');
	const tasksDir = join(hubDir, 'tasks');
	const plansDir = join(hubDir, 'plans');
	const root = join(sandbox, 'worktrees');
	const sessionsDir = join(sandbox, 'sessions');
	mkdirSync(tasksDir, { recursive: true });
	mkdirSync(plansDir, { recursive: true });
	mkdirSync(root, { recursive: true });
	mkdirSync(sessionsDir, { recursive: true });
	await writeTaskFixtures(tasksDir, tasks);
	for (const plan of plans) writeFileSync(join(plansDir, `${plan.id}.json`), JSON.stringify(plan), 'utf8');
	writeFileSync(join(sandbox, 'worktrees.json'), JSON.stringify({ version: 1, worktrees }), 'utf8');
	writeFileSync(join(sandbox, 'workspaces.json'), JSON.stringify({ version: 1, workspaces }), 'utf8');
	for (const dir of dirs) mkdirSync(join(root, dir), { recursive: true });
	// 假会话目录：`sessions/` 根 + `sessions/archive/<YYYY-MM>/`，不碰真会话。
	for (const name of sessions) writeFileSync(join(sessionsDir, name), '', 'utf8');
	for (const [month, names] of Object.entries(archived)) {
		const monthDir = join(sessionsDir, 'archive', month);
		mkdirSync(monthDir, { recursive: true });
		for (const name of names) writeFileSync(join(monthDir, name), '', 'utf8');
	}
	return { sandbox, runtimeDir: sandbox, hubDir, worktreeRoot: root, sessionsRoot: sessionsDir };
}

const tree = (extra = {}) => ({
	id: 'wt_aaaaaaaa',
	workspaceId: 'turn-pi',
	path: '/tmp/does-not-exist-wt_aaaaaaaa',
	branch: 'pi/turn-pi/aaaaaaaa',
	baseRef: 'HEAD',
	baseCommit: 'a7072d1',
	state: 'ready',
	createdAt: '2026-01-01T00:00:00.000Z',
	lastUsedAt: '2026-01-01T00:00:00.000Z',
	...extra,
});

const task = (extra = {}) => ({
	id: 't-aaaaaaaa-0001',
	status: 'done',
	planId: 'p-aaaa0000-0001',
	worktreeId: 'wt_aaaaaaaa',
	...extra,
});

async function selftest() {
	const probeNone = async () => ({ local: false, tracking: false, remote: 'absent', tip: null });

	await ok('检查器：干净（树 removed、分支都没了）→ exit 0', async () => {
		const fx = await makeFixture({
			tasks: [task()],
			worktrees: [tree({ state: 'removed', removedAt: '2026-01-02T00:00:00.000Z' })],
		});
		const result = await runCheck({ planId: 'p-aaaa0000-0001', workspaceId: 'turn-pi', ...fx, probe: probeNone });
		assert.equal(result.exitCode, 0, result.lines.join('\n'));
		assert.deepEqual(result.violations, []);
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	await ok('检查器：有活树 + 分支还在 + 任务 reported → exit 1 并逐条点名', async () => {
		const fx = await makeFixture({
			tasks: [task({ status: 'reported' })],
			worktrees: [tree()],
			dirs: ['turn-pi/wt_aaaaaaaa'],
		});
		// 目录要真的存在（否则先报幽灵条目，掩盖要断言的项）
		writeFileSync(join(fx.worktreeRoot, 'turn-pi', 'wt_aaaaaaaa', 'keep'), '', 'utf8');
		const result = await runCheck({
			planId: 'p-aaaa0000-0001',
			workspaceId: 'turn-pi',
			...fx,
			probe: async () => ({ local: true, tracking: true, remote: 'present', tip: '71b1220aaaaaaaa' }),
		});
		assert.equal(result.exitCode, 1);
		const text = result.lines.join('\n');
		assert.match(text, /worktree wt_aaaaaaaa（pi\/turn-pi\/aaaaaaaa）state=ready 仍未删除/);
		assert.match(text, /本地分支 pi\/turn-pi\/aaaaaaaa 还在/);
		assert.match(text, /远端分支 pi\/turn-pi\/aaaaaaaa 还在（tip 71b1220a）/);
		assert.match(text, /任务 t-aaaaaaaa-0001 还在 reported（等验收）/);
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	await ok('检查器：远端已删但本地 tracking ref 残留 → 独立违反项 + 修复命令', async () => {
		// 这就是 P2c 实战的误报现场：远端分支删掉了，refs/remotes/origin/<branch> 还在。
		const fx = await makeFixture({
			tasks: [task()],
			worktrees: [tree({ state: 'removed', removedAt: '2026-01-02T00:00:00.000Z' })],
		});
		const result = await runCheck({
			planId: 'p-aaaa0000-0001',
			workspaceId: 'turn-pi',
			...fx,
			probe: async () => ({ local: false, tracking: true, remote: 'absent', tip: null }),
		});
		assert.equal(result.exitCode, 1, result.lines.join('\n'));
		const text = result.lines.join('\n');
		assert.match(text, /违反：本地 tracking ref refs\/remotes\/origin\/pi\/turn-pi\/aaaaaaaa 残留（远端已无此分支）/);
		assert.match(text, /修复：git -C <工作区根> update-ref -d refs\/remotes\/origin\/pi\/turn-pi\/aaaaaaaa/);
		assert.ok(!/远端分支 pi\/turn-pi\/aaaaaaaa 还在/.test(text), '远端已删就不该报「远端分支还在」');
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	await ok('检查器：--no-network 时远端记 unknown、tracking ref 残留只警告（exit 3）', async () => {
		const fx = await makeFixture({
			tasks: [task()],
			worktrees: [tree({ state: 'removed', removedAt: '2026-01-02T00:00:00.000Z' })],
		});
		const result = await runCheck({
			planId: 'p-aaaa0000-0001',
			workspaceId: 'turn-pi',
			...fx,
			network: false,
			probe: async () => ({ local: false, tracking: true, remote: 'unknown', tip: null }),
		});
		assert.equal(result.exitCode, 3, result.lines.join('\n'));
		assert.deepEqual(result.violations, []);
		assert.match(result.lines.join('\n'), /远端分支 pi\/turn-pi\/aaaaaaaa：unknown/);
		assert.match(result.lines.join('\n'), /本地 tracking ref refs\/remotes\/origin\/pi\/turn-pi\/aaaaaaaa 残留（远端未判定）/);
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	await ok('检查器：注册表与磁盘不一致（幽灵条目 + 未登记目录 + removed 却还在）→ exit 1', async () => {
		const fx = await makeFixture({
			tasks: [task()],
			worktrees: [
				tree({ state: 'removed' }),
				tree({ id: 'wt_bbbbbbbb', branch: 'pi/turn-pi/bbbbbbbb', state: 'ready' }),
				tree({ id: 'wt_cccccccc', branch: 'pi/turn-pi/cccccccc', state: 'removed', path: join('/tmp', 'placeholder') }),
			],
		});
		// wt_cccccccc 说 removed 但目录真的在；wt_dddddddd 目录在磁盘上却没人登记。
		const ghostDir = join(fx.worktreeRoot, 'turn-pi', 'wt_cccccccc');
		mkdirSync(ghostDir, { recursive: true });
		const strayDir = join(fx.worktreeRoot, 'turn-pi', 'wt_dddddddd');
		mkdirSync(strayDir, { recursive: true });
		const registryFile = join(fx.sandbox, 'worktrees.json');
		const registry = JSON.parse(readFileSync(registryFile, 'utf8'));
		registry.worktrees.find((item) => item.id === 'wt_cccccccc').path = ghostDir;
		writeFileSync(registryFile, JSON.stringify(registry), 'utf8');

		const result = await runCheck({ planId: 'p-aaaa0000-0001', workspaceId: 'turn-pi', ...fx, probe: probeNone });
		assert.equal(result.exitCode, 1);
		const text = result.lines.join('\n');
		assert.match(text, /幽灵条目：wt_bbbbbbbb/);
		assert.match(text, /注册表说 removed，目录却在：wt_cccccccc/);
		assert.match(text, new RegExp(`未登记的目录：${strayDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	/** 把注册表里的 path 指向真实存在的目录，免得住得先报「幽灵条目」掩盖要断言的项。 */
	const placeTree = (fx, id) => {
		const registryFile = join(fx.sandbox, 'worktrees.json');
		const registry = JSON.parse(readFileSync(registryFile, 'utf8'));
		const item = registry.worktrees.find((one) => one.id === id);
		const dir = join(fx.worktreeRoot, item.workspaceId, id);
		mkdirSync(dir, { recursive: true });
		item.path = dir;
		writeFileSync(registryFile, JSON.stringify(registry), 'utf8');
		return dir;
	};

	await ok('检查器：工作区体检（不带 --plan）的归属漂移 → 警告 exit 3', async () => {
		const fx = await makeFixture({
			worktrees: [tree({ id: 'wt_eeeeeeee', branch: 'pi/turn-pi/eeeeeeee', path: join(tmpdir(), 'x') })],
		});
		placeTree(fx, 'wt_eeeeeeee');
		const result = await runCheck({ workspaceId: 'turn-pi', ...fx, probe: probeNone });
		assert.equal(result.exitCode, 3, result.lines.join('\n'));
		assert.deepEqual(result.violations, []);
		assert.match(result.lines.join('\n'), /警告：归属漂移（工作区 turn-pi）：wt_eeeeeeee/);
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	await ok('检查器：同 workspace 别人的漂移树 + 指定 --plan → 只进说明，exit 0', async () => {
		// 检查 A 计划不该为 B 的漂移树负责；它只是工作区级噪音，不是本计划的账。
		const fx = await makeFixture({
			tasks: [task()],
			worktrees: [
				tree({ state: 'removed', removedAt: '2026-01-02T00:00:00.000Z' }),
				tree({ id: 'wt_bbbbbbbb', branch: 'pi/turn-pi/bbbbbbbb', path: join(tmpdir(), 'x') }),
			],
		});
		placeTree(fx, 'wt_bbbbbbbb');
		const result = await runCheck({ planId: 'p-aaaa0000-0001', workspaceId: 'turn-pi', ...fx, probe: probeNone });
		assert.equal(result.exitCode, 0, result.lines.join('\n'));
		assert.deepEqual(result.violations, []);
		assert.deepEqual(result.warnings, []);
		assert.match(result.lines.join('\n'), /说明：归属漂移（工作区 turn-pi，非本计划）：wt_bbbbbbbb/);
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	await ok('检查器：不同 workspaceId 的漂移树 → 完全不出现', async () => {
		const fx = await makeFixture({
			tasks: [task()],
			worktrees: [
				tree({ state: 'removed', removedAt: '2026-01-02T00:00:00.000Z' }),
				tree({
					id: 'wt_ffffffff',
					workspaceId: 'llamacpp-monitor',
					branch: 'pi/llamacpp-monitor/ffffffff',
					path: join(tmpdir(), 'x'),
				}),
			],
		});
		placeTree(fx, 'wt_ffffffff');
		const result = await runCheck({ planId: 'p-aaaa0000-0001', workspaceId: 'turn-pi', ...fx, probe: probeNone });
		assert.equal(result.exitCode, 0, result.lines.join('\n'));
		assert.ok(!result.lines.join('\n').includes('wt_ffffffff'), '不同 workspace 的树不该出现在报文里');
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	/* ---- 任务自引用：cleanup 步骤自己的任务不能算违反（否则 verify 死锁） ---- */

	const planWithCleanup = (cleanupTaskId) => ({
		id: 'p-aaaa0000-0001',
		steps: [
			{ id: 'develop', kind: 'develop', owner: 'worker', status: 'done', taskIds: ['t-aaaaaaaa-0001'] },
			{ id: 'cleanup', kind: 'cleanup', owner: 'main', status: 'running', taskIds: [cleanupTaskId] },
		],
	});

	await ok('检查器：cleanup 步骤的任务自身 running → 仍 exit 0，只在说明里排除', async () => {
		const fx = await makeFixture({
			tasks: [task(), task({ id: 't-aaaaaaaa-9999', status: 'running', stepId: 'cleanup', worktreeId: null })],
			worktrees: [tree({ state: 'removed', removedAt: '2026-01-02T00:00:00.000Z' })],
			plans: [planWithCleanup('t-aaaaaaaa-9999')],
		});
		const result = await runCheck({ planId: 'p-aaaa0000-0001', workspaceId: 'turn-pi', ...fx, probe: probeNone });
		assert.equal(result.exitCode, 0, result.lines.join('\n'));
		assert.deepEqual(result.violations, []);
		assert.deepEqual(result.warnings, []);
		assert.match(result.lines.join('\n'), /说明：已排除 cleanup 步骤自身的任务 t-aaaaaaaa-9999/);
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	await ok('检查器：--ignore-task 点名的任务 running → 只进说明，不算违反', async () => {
		const fx = await makeFixture({
			tasks: [task({ id: 't-aaaaaaaa-0002', status: 'reported' })],
			worktrees: [tree({ state: 'removed', removedAt: '2026-01-02T00:00:00.000Z' })],
		});
		const result = await runCheck({
			planId: 'p-aaaa0000-0001',
			workspaceId: 'turn-pi',
			...fx,
			probe: probeNone,
			ignoreTasks: ['t-aaaaaaaa-0002'],
		});
		assert.equal(result.exitCode, 0, result.lines.join('\n'));
		assert.deepEqual(result.violations, []);
		assert.match(result.lines.join('\n'), /说明：已按 --ignore-task 排除任务 t-aaaaaaaa-0002/);
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	await ok('检查器：非 cleanup 步骤的 running 任务仍算违反（规则不放松）', async () => {
		const fx = await makeFixture({
			tasks: [task(), task({ id: 't-aaaaaaaa-0003', status: 'running', stepId: 'develop' })],
			worktrees: [tree({ state: 'removed', removedAt: '2026-01-02T00:00:00.000Z' })],
			plans: [planWithCleanup('t-aaaaaaaa-9999')],
		});
		const result = await runCheck({ planId: 'p-aaaa0000-0001', workspaceId: 'turn-pi', ...fx, probe: probeNone });
		assert.equal(result.exitCode, 1, result.lines.join('\n'));
		assert.match(result.lines.join('\n'), /任务 t-aaaaaaaa-0003 还在 running/);
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	/* ---- 会话归档不变量：cancelled/failed 必须已归档，done 不管 ---- */

	const sidOf = (n) => `01a1e795-3e0e-71c0-91ab-6740092bec7${n}`;
	const triplet = (sessionId, base = '2026-11-17T03-38-00-078Z') => [
		`${base}_${sessionId}.jsonl`,
		`${base}_${sessionId}.jsonl.calls.ndjson`,
		`${base}_${sessionId}.jsonl.payloads`,
	];

	await ok('检查器：cancelled 任务的会话还在根目录 → 违反 exit 1（点名 taskId + sessionId）', async () => {
		const sid = sidOf('1');
		const fx = await makeFixture({
			tasks: [task({ id: 't-cancel0001', status: 'cancelled', sessionId: sid })],
			worktrees: [tree({ state: 'removed', removedAt: '2026-01-02T00:00:00.000Z' })],
			sessions: triplet(sid),
		});
		const result = await runCheck({ planId: 'p-aaaa0000-0001', workspaceId: 'turn-pi', ...fx, probe: probeNone });
		assert.equal(result.exitCode, 1, result.lines.join('\n'));
		const text = result.lines.join('\n');
		assert.match(text, new RegExp(`违反：任务 t-cancel0001（cancelled）的会话 ${sid} 还没归档：3 个对象`));
		assert.match(text, /修复：node scripts\/hub-clean\.mjs --workspace turn-pi --plan p-aaaa0000-0001 --yes/);
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	await ok('检查器：会话已归档 → exit 0', async () => {
		const sid = sidOf('2');
		const fx = await makeFixture({
			tasks: [task({ id: 't-failed0002', status: 'failed', sessionId: sid })],
			worktrees: [tree({ state: 'removed', removedAt: '2026-01-02T00:00:00.000Z' })],
			archived: { '2026-11': triplet(sid) },
		});
		const result = await runCheck({ planId: 'p-aaaa0000-0001', workspaceId: 'turn-pi', ...fx, probe: probeNone });
		assert.equal(result.exitCode, 0, result.lines.join('\n'));
		assert.deepEqual(result.violations, []);
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	await ok('检查器：done 任务的会话仍在根目录 → 不算违反（没有过度扩张）', async () => {
		const sid = sidOf('3');
		const fx = await makeFixture({
			tasks: [task({ id: 't-done0003', status: 'done', sessionId: sid })],
			worktrees: [tree({ state: 'removed', removedAt: '2026-01-02T00:00:00.000Z' })],
			sessions: triplet(sid),
		});
		const result = await runCheck({ planId: 'p-aaaa0000-0001', workspaceId: 'turn-pi', ...fx, probe: probeNone });
		assert.equal(result.exitCode, 0, result.lines.join('\n'));
		assert.deepEqual(result.violations, []);
		assert.ok(!result.lines.join('\n').includes('还没归档'), 'done 任务的会话不该出现在报文里');
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	await ok('检查器（工作区体检）：别的计划还剩未归档会话 → 只警告 exit 3', async () => {
		const sid = sidOf('4');
		const fx = await makeFixture({
			tasks: [task({ id: 't-cancel0004', status: 'cancelled', sessionId: sid, planId: 'p-bbbb0000-0002' })],
			sessions: triplet(sid),
		});
		const result = await runCheck({ workspaceId: 'turn-pi', ...fx, probe: probeNone });
		assert.equal(result.exitCode, 3, result.lines.join('\n'));
		assert.deepEqual(result.violations, []);
		assert.match(result.lines.join('\n'), /警告：任务 t-cancel0004（cancelled）的会话 .* 还没归档/);
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	/* ---- 无主会话（planId 为空）：--strict 升级 + 工作区模式收口 ---- */

	const orphanTask = (extra = {}) =>
		task({ id: 't-orphan0001', status: 'cancelled', planId: null, workspaceId: 'turn-pi', worktreeId: null, ...extra });

	await ok('检查器（工作区体检 --strict）：无主 cancelled 会话在根 → 违反 exit 1，点名 taskId', async () => {
		const sid = sidOf('7');
		const fx = await makeFixture({ tasks: [orphanTask({ sessionId: sid })], sessions: triplet(sid) });
		const result = await runCheck({ workspaceId: 'turn-pi', strict: true, ...fx, probe: probeNone });
		assert.equal(result.exitCode, 1, result.lines.join('\n'));
		const text = result.lines.join('\n');
		assert.match(text, new RegExp(`违反：任务 t-orphan0001（cancelled）无主任务的会话 ${sid} 还没归档：3 个对象`));
		// 无主账只能靠工作区模式收口，建议命令不该再带 --plan。
		assert.match(text, /修复：node scripts\/hub-clean\.mjs --workspace turn-pi --yes/);
		assert.ok(!/--plan/.test(text.split('修复：')[1] ?? ''), '无主会话的建议命令不该带 --plan');
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	await ok('检查器（工作区体检）：同一现场不带 --strict → 仍是警告 exit 3', async () => {
		const sid = sidOf('8');
		const fx = await makeFixture({ tasks: [orphanTask({ sessionId: sid })], sessions: triplet(sid) });
		const result = await runCheck({ workspaceId: 'turn-pi', ...fx, probe: probeNone });
		assert.equal(result.exitCode, 3, result.lines.join('\n'));
		assert.deepEqual(result.violations, []);
		assert.match(result.lines.join('\n'), /警告：任务 t-orphan0001（cancelled）无主任务的会话 .* 还没归档/);
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	await ok('检查器（工作区体检 --strict）：无主会话归档后 → exit 0', async () => {
		const sid = sidOf('9');
		const fx = await makeFixture({ tasks: [orphanTask({ sessionId: sid })], archived: { '2026-11': triplet(sid) } });
		const result = await runCheck({ workspaceId: 'turn-pi', strict: true, ...fx, probe: probeNone });
		assert.equal(result.exitCode, 0, result.lines.join('\n'));
		assert.deepEqual(result.violations, []);
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	await ok('检查器（工作区体检 --strict）：归属漂移仍只算警告 exit 3（不升级）', async () => {
		// 归属漂移不是 hub-clean 能自动修的，--strict 也不能把它变成违反。
		const fx = await makeFixture({
			worktrees: [tree({ id: 'wt_eeeeeeee', branch: 'pi/turn-pi/eeeeeeee', path: join(tmpdir(), 'x') })],
		});
		placeTree(fx, 'wt_eeeeeeee');
		const result = await runCheck({ workspaceId: 'turn-pi', strict: true, ...fx, probe: probeNone });
		assert.equal(result.exitCode, 3, result.lines.join('\n'));
		assert.deepEqual(result.violations, []);
		assert.match(result.lines.join('\n'), /警告：归属漂移（工作区 turn-pi）：wt_eeeeeeee/);
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	await ok('工作区模式：带 planId 的 cancelled 任务不进清单、不被归档', async () => {
		// 口径分工：计划名下的账归 --plan，工作区模式只收 planId 为空的无主任务。
		const orphanSid = sidOf('a');
		const planSid = sidOf('b');
		const tasks = [
			orphanTask({ sessionId: orphanSid }),
			task({ id: 't-planned0002', status: 'cancelled', sessionId: planSid }),
		];
		const resources = collectWorkspaceResources({ workspaceId: 'turn-pi', tasks });
		assert.deepEqual(
			resources.tasks.map((one) => one.id),
			['t-orphan0001'],
			'工作区模式只收无主任务',
		);
		assert.ok(
			resources.notes.some((note) => note.includes('t-planned0002') && note.includes('--plan 模式')),
			'带 planId 的任务要在说明里点名「归 --plan」',
		);
		const fx = await makeFixture({ tasks, sessions: [...triplet(orphanSid), ...triplet(planSid)] });
		const plan = planCleanup({
			resources,
			facts: {},
			sessions: await gatherSessionFacts({ targets: collectSessionTargets(resources), root: fx.sessionsRoot }),
		});
		assert.equal(plan.mode, 'workspace');
		const report = await applyCleanup(plan, {
			archiveSession: (item) => archiveSessionObjects({ root: fx.sessionsRoot, item }),
		});
		const summary = summarize(report);
		assert.equal(summary.mode, 'workspace');
		assert.deepEqual(
			summary.changed.map((item) => item.taskId),
			['t-orphan0001'],
			'changed 里不该有带 planId 的任务',
		);
		assert.ok(
			!summary.changed.some((item) => item.taskId === 't-planned0002'),
			'带 planId 的任务不能被工作区模式处理',
		);
		assert.equal(existsSync(join(fx.sessionsRoot, triplet(planSid)[0])), true, '计划名下的会话不该被搬走');
		assert.equal(existsSync(join(fx.sessionsRoot, triplet(orphanSid)[0])), false, '无主会话应搬进 archive/');

		// 幂等：第二遍 changed 为空，只有 skip(already-archived|no-session)。
		const plan2 = planCleanup({
			resources,
			facts: {},
			sessions: await gatherSessionFacts({ targets: collectSessionTargets(resources), root: fx.sessionsRoot }),
		});
		const report2 = await applyCleanup(plan2, {
			archiveSession: (item) => archiveSessionObjects({ root: fx.sessionsRoot, item }),
		});
		const summary2 = summarize(report2);
		assert.deepEqual(summary2.changed, []);
		assert.ok(summary2.skipped.every((item) => ['already-archived', 'no-session'].includes(item.code)));
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	/* ---- hub-clean 的决策部分：假数据 + 桩，不真删树、不真调 API ---- */

	const sessionResources = (planTasks) =>
		collectPlanResources({ planId: 'p-aaaa0000-0001', workspaceId: 'turn-pi', tasks: planTasks, worktrees: [] });
	const SID = sidOf('5');
	const SID2 = sidOf('6');

	const resourcesOf = (worktrees, tasks = [task()]) =>
		collectPlanResources({ planId: 'p-aaaa0000-0001', workspaceId: 'turn-pi', tasks, worktrees });

	const BRANCH = 'pi/turn-pi/aaaaaaaa';
	const factsOf = ({
		merged = true,
		local = true,
		remote = 'present',
		remoteMerged = merged,
		tip = '71b1220aaaaaaaa',
		baseHead = 'a7072d1aaaaaaa',
	} = {}) => ({
		baseHead,
		// 真实 gatherFacts 总能给出本地 tip；放弃口径的 reason 要带它，夹具不能缺。
		branchTip: { [BRANCH]: tip },
		branchMerged: { [BRANCH]: merged },
		localBranch: { [BRANCH]: local },
		remoteBranch: { [BRANCH]: remote },
		remoteMerged: { [BRANCH]: remoteMerged },
		remoteTip: { [BRANCH]: tip },
	});

	await ok('决策：已合并 → 删树 + 删本地分支 + 删远端分支', async () => {
		const plan = planCleanup({ resources: resourcesOf([tree()]), facts: factsOf() });
		const removes = plan.items.filter((item) => item.plan === 'remove');
		assert.deepEqual(
			removes.map((item) => item.kind),
			['worktree', 'local-branch', 'remote-branch'],
		);
		const calls = [];
		const report = await applyCleanup(plan, {
			removeViaApi: async (id) => {
				calls.push(`api:${id}`);
				return { id, state: 'removed', removedAt: '2026-01-02T00:00:00.000Z' };
			},
			deleteLocalBranch: async (branch) => calls.push(`local:${branch}`),
			deleteRemoteBranch: async (branch) => calls.push(`remote:${branch}`),
		});
		const summary = summarize(report);
		assert.deepEqual(summary.changed.map((item) => item.kind), ['worktree', 'local-branch', 'remote-branch']);
		assert.deepEqual(calls, [
			'api:wt_aaaaaaaa',
			'local:pi/turn-pi/aaaaaaaa',
			'remote:pi/turn-pi/aaaaaaaa',
		]);
		assert.equal(cleanupExitCode(summary), 0);
	});

	await ok('决策：第二遍全部 skip(already-clean)，changed 为空', async () => {
		const plan = planCleanup({
			resources: resourcesOf([tree({ state: 'removed' })]),
			facts: factsOf({ local: false, remote: 'absent' }),
		});
		assert.equal(plan.items.filter((item) => item.plan === 'remove').length, 0);
		let called = 0;
		const report = await applyCleanup(plan, {
			removeViaApi: async () => {
				called += 1;
				return { state: 'removed' };
			},
			deleteLocalBranch: async () => {
				called += 1;
			},
			deleteRemoteBranch: async () => {
				called += 1;
			},
		});
		const summary = summarize(report);
		assert.equal(called, 0, '第二遍不该调任何删除函数');
		assert.deepEqual(summary.changed, []);
		assert.ok(summary.skipped.every((item) => ['already-clean', 'already-archived', 'no-session'].includes(item.code)));
		assert.equal(cleanupExitCode(summary), 0);
	});

	await ok('决策：活任务（done）分支未并入 base → skip(unmerged)，不动手', async () => {
		const plan = planCleanup({ resources: resourcesOf([tree()]), facts: factsOf({ merged: false }) });
		assert.equal(plan.items.filter((item) => item.plan === 'remove').length, 0);
		assert.ok(plan.items.filter((item) => item.kind !== 'session').every((item) => item.code === 'unmerged'));
		let called = 0;
		const report = await applyCleanup(plan, {
			removeViaApi: async () => {
				called += 1;
			},
			deleteLocalBranch: async () => {
				called += 1;
			},
			deleteRemoteBranch: async () => {
				called += 1;
			},
		});
		assert.equal(called, 0);
		assert.deepEqual(summarize(report).changed, []);
	});

	await ok('决策：API 失败 → failed + exit 2，本地分支也不动', async () => {
		const plan = planCleanup({ resources: resourcesOf([tree()]), facts: factsOf() });
		const calls = [];
		const report = await applyCleanup(plan, {
			removeViaApi: async () => {
				throw new Error('API 409：worktree 还有会话在生成');
			},
			deleteLocalBranch: async (branch) => calls.push(branch),
			deleteRemoteBranch: async (branch) => calls.push(branch),
		});
		const summary = summarize(report);
		assert.equal(summary.failed.length, 1);
		assert.match(summary.failed[0].detail, /API 409/);
		assert.deepEqual(calls, []);
		assert.equal(cleanupExitCode(summary), 2);
	});

	await ok('决策：树里有未提交改动 → blocked + exit 2，不下手', async () => {
		const facts = { ...factsOf(), worktreeDirty: { wt_aaaaaaaa: true } };
		const plan = planCleanup({ resources: resourcesOf([tree()]), facts });
		const worktreeItem = plan.items.find((item) => item.kind === 'worktree');
		assert.equal(worktreeItem.code, 'dirty-worktree');
		let called = 0;
		const report = await applyCleanup(plan, {
			removeViaApi: async () => {
				called += 1;
			},
		});
		const summary = summarize(report);
		assert.equal(called, 0);
		assert.deepEqual(summary.failed, []);
		assert.deepEqual(
			summary.blocked.map((item) => item.kind),
			['worktree'],
		);
		assert.equal(cleanupExitCode(summary), 2);
	});

	await ok('决策：远端没凭据 → skipped-needs-credentials（既非 success 也非 error）', async () => {
		// 入口 A：ls-remote 就报凭据 → 决策层直接 skip，并指路 cred_use / PI_CRED_LEASE。
		const plan = planCleanup({
			resources: resourcesOf([tree({ state: 'removed' })]),
			facts: factsOf({ local: false, remote: 'needs-credentials' }),
		});
		const remote = plan.items.find((item) => item.kind === 'remote-branch');
		assert.equal(remote.code, 'skipped-needs-credentials');
		assert.match(remote.reason, /PI_CRED_LEASE/);
		assert.match(remote.reason, /git-credential-pi\.mjs/);
		// 入口 B：决策时还判得了，push 时才被拒 → 仍是 skipped-needs-credentials，不记 failed。
		const plan2 = planCleanup({ resources: resourcesOf([tree({ state: 'removed' })]), facts: factsOf({ local: false }) });
		let pruned = 0;
		const report = await applyCleanup(plan2, {
			deleteRemoteBranch: async () => {
				throw new Error('fatal: could not read Username for https://git.example: terminal prompts disabled');
			},
			pruneTrackingRef: async () => {
				pruned += 1;
			},
		});
		const summary = summarize(report);
		assert.deepEqual(summary.failed, []);
		assert.equal(summary.skipped.find((item) => item.kind === 'remote-branch').code, 'skipped-needs-credentials');
		assert.equal(pruned, 0, '没删成远端就不该去清 tracking ref');
		assert.equal(cleanupExitCode(summary), 0);
	});

	/* ---- 远端判定：依赖全部注入（lsRemote / mergeBaseIsAncestor / fetchBranch），不联网 ---- */

	await ok('远端：ls-remote tip 已合并 → 删远端分支并清本地 tracking ref', async () => {
		const tip = '71b1220bcccc';
		const plan = planCleanup({
			resources: resourcesOf([tree({ state: 'removed' })]),
			facts: factsOf({ local: false, tip }),
		});
		const item = plan.items.find((one) => one.kind === 'remote-branch');
		assert.equal(item.plan, 'remove');
		assert.match(item.reason, /远端 tip 71b1220b 已并入 base/);
		const calls = [];
		const report = await applyCleanup(plan, {
			deleteRemoteBranch: async (branch) => calls.push(`delete:${branch}`),
			pruneTrackingRef: async (branch) => calls.push(`prune:${branch}`),
			confirmMerged: async () => true,
		});
		assert.deepEqual(calls, [`delete:${BRANCH}`, `prune:${BRANCH}`]);
		assert.deepEqual(
			summarize(report).changed.map((entry) => entry.kind),
			['remote-branch'],
		);
	});

	await ok('远端：tip 真领先 base → skip(unmerged)，不删也不清 ref', async () => {
		const tip = 'deadbeef1234';
		const plan = planCleanup({
			resources: resourcesOf([tree({ state: 'removed' })]),
			facts: factsOf({ local: false, remoteMerged: false, tip }),
		});
		const item = plan.items.find((one) => one.kind === 'remote-branch');
		assert.equal(item.plan, 'skip');
		assert.equal(item.code, 'unmerged');
		assert.match(item.reason, /远端 tip deadbeef 未并入 base/);
		let called = 0;
		const report = await applyCleanup(plan, {
			deleteRemoteBranch: async () => {
				called += 1;
			},
			pruneTrackingRef: async () => {
				called += 1;
			},
		});
		assert.equal(called, 0);
		assert.deepEqual(summarize(report).changed, []);
	});

	await ok('远端（回归）：本地 tracking ref 陈旧、commit 本地没有，但远端 tip 已合并 → 仍然删', async () => {
		// P2c 实战现场：refs/remotes/origin/<branch> 停在旧 commit（未并入 base），
		// 远端真实 tip 已并入。旧实现拿本地 ref 判定 → 误判 unmerged。
		const tip = '71b1220bdddd';
		let fetched = false;
		const deps = {
			// ls-remote 给出远端真实 tip。
			lsRemote: async () => ({ status: 'present', tip, detail: null }),
			// 那个 commit 本地一开始没有（null）→ fetch 之后才判得了。
			mergeBaseIsAncestor: async (_root, commit) => (commit === tip && fetched ? true : null),
			fetchBranch: async () => {
				fetched = true;
				return { ok: true, detail: null };
			},
		};
		const probed = await probeRemoteBranch({ root: '/tmp/fake-root', remote: 'origin', branch: BRANCH, baseHead: 'a4770838', deps });
		assert.equal(probed.status, 'present');
		assert.equal(probed.tip, tip);
		assert.equal(probed.merged, true);
		assert.equal(fetched, true, 'commit 本地没有时应先 fetch');
		// 再把这份事实交给决策层：远端条目必须是 remove。
		const plan = planCleanup({
			resources: resourcesOf([tree({ state: 'removed' })]),
			facts: {
				baseHead: 'a4770838',
				branchMerged: { [BRANCH]: false },
				localBranch: { [BRANCH]: false },
				remoteBranch: { [BRANCH]: probed.status },
				remoteMerged: { [BRANCH]: probed.merged },
				remoteTip: { [BRANCH]: probed.tip },
			},
		});
		const item = plan.items.find((one) => one.kind === 'remote-branch');
		assert.equal(item.plan, 'remove', '本地 tracking ref 陈旧不该影响远端判定');
		assert.match(item.reason, /远端 tip 71b1220b 已并入 base/);
		const calls = [];
		await applyCleanup(plan, {
			deleteRemoteBranch: async (branch) => calls.push(`delete:${branch}`),
			pruneTrackingRef: async (branch) => calls.push(`prune:${branch}`),
			confirmMerged: async () => true,
		});
		assert.deepEqual(calls, [`delete:${BRANCH}`, `prune:${BRANCH}`]);
	});

	await ok('远端：tracking ref 清理失败只告警，不算失败', async () => {
		const plan = planCleanup({ resources: resourcesOf([tree({ state: 'removed' })]), facts: factsOf({ local: false }) });
		const report = await applyCleanup(plan, {
			deleteRemoteBranch: async () => {},
			pruneTrackingRef: async () => ({ ok: false, detail: 'fatal: update_ref failed' }),
			confirmMerged: async () => true,
		});
		const summary = summarize(report);
		assert.deepEqual(summary.failed, []);
		assert.equal(summary.changed.length, 1);
		assert.match(summary.changed[0].warning, /本地 tracking ref 未清理：fatal: update_ref failed/);
		assert.equal(cleanupExitCode(summary), 0);
	});

	await ok('决策：动手前复核已不在 base → skip，不删', async () => {
		const plan = planCleanup({ resources: resourcesOf([tree({ state: 'removed' })]), facts: factsOf() });
		const calls = [];
		const report = await applyCleanup(plan, {
			removeViaApi: async () => ({ state: 'removed' }),
			confirmMerged: async () => false,
			deleteLocalBranch: async (branch) => calls.push(branch),
			deleteRemoteBranch: async (branch) => calls.push(branch),
		});
		assert.deepEqual(calls, []);
		assert.ok(report.results.filter((item) => item.status === 'skipped').length >= 2);
	});

	/* ---- 放弃口径（docs/known-issues.md「清理 / 取消级联 / 会话归档 / 暂停矩阵 / 主脑工作模式 / playbook」）：状态 ∈ {cancelled, failed} 的未并入产物也删 ---- */

	const ABANDON_TIP = 'e4dede69cccc0000111122223333444455556666';

	await ok('决策 a：cancelled 任务 + 未合并分支 → worktree / 本地 / 远端一律 remove，reason 带「放弃处理」与 tip', async () => {
		const plan = planCleanup({
			resources: resourcesOf([tree()], [task({ status: 'cancelled' })]),
			facts: factsOf({ merged: false, remoteMerged: false, tip: ABANDON_TIP }),
		});
		const removes = plan.items.filter((item) => item.plan === 'remove');
		assert.deepEqual(
			removes.map((item) => item.kind),
			['worktree', 'local-branch', 'remote-branch'],
			'cancelled 名下未并入的三类资源都应 remove',
		);
		for (const item of removes) {
			assert.match(item.reason, /放弃处理/, item.reason);
			assert.match(item.reason, new RegExp(ABANDON_TIP), `reason 必须带 tip sha：${item.reason}`);
			assert.equal(item.taskStatus, 'cancelled');
		}
		assert.match(plan.items.find((item) => item.kind === 'worktree').reason, /任务已取消/);
		// 动手时「已并入 base」复核必然为假（它们本来就没并入）—— 放弃口径不走这道复核，否则永远删不掉。
		const calls = [];
		const report = await applyCleanup(plan, {
			removeViaApi: async (id) => {
				calls.push(`api:${id}`);
				return { state: 'removed' };
			},
			deleteLocalBranch: async (branch) => calls.push(`local:${branch}`),
			deleteRemoteBranch: async (branch) => calls.push(`remote:${branch}`),
			confirmMerged: async () => false,
		});
		assert.deepEqual(calls, [`api:wt_aaaaaaaa`, `local:${BRANCH}`, `remote:${BRANCH}`]);
		assert.deepEqual(summarize(report).failed, []);
	});

	await ok('决策 b：failed 任务 + 未合并分支 → 同 a（remove，reason 写「任务已失败」）', async () => {
		const plan = planCleanup({
			resources: resourcesOf([tree()], [task({ status: 'failed' })]),
			facts: factsOf({ merged: false, remoteMerged: false, tip: ABANDON_TIP }),
		});
		const removes = plan.items.filter((item) => item.plan === 'remove');
		assert.deepEqual(
			removes.map((item) => item.kind),
			['worktree', 'local-branch', 'remote-branch'],
		);
		for (const item of removes) {
			assert.match(item.reason, /放弃处理/, item.reason);
			assert.match(item.reason, new RegExp(ABANDON_TIP), item.reason);
		}
		assert.match(plan.items.find((item) => item.kind === 'worktree').reason, /任务已失败/);
		const report = await applyCleanup(plan, {
			removeViaApi: async () => ({ state: 'removed' }),
			deleteLocalBranch: async () => {},
			deleteRemoteBranch: async () => {},
			confirmMerged: async () => false,
		});
		assert.deepEqual(summarize(report).failed, []);
		assert.equal(summarize(report).changed.length, 3);
	});

	await ok('决策 c：活任务（running / reported）+ 未合并分支 → 仍 skip(unmerged)，不动手', async () => {
		for (const status of ['running', 'reported']) {
			const plan = planCleanup({
				resources: resourcesOf([tree()], [task({ status })]),
				facts: factsOf({ merged: false, remoteMerged: false, tip: ABANDON_TIP }),
			});
			assert.equal(plan.items.filter((item) => item.plan === 'remove').length, 0, `${status} 是活任务，不该 remove`);
			const nonSession = plan.items.filter((item) => item.kind !== 'session');
			assert.ok(nonSession.every((item) => item.code === 'unmerged'), `${status} 未并入应全记 unmerged`);
			let called = 0;
			const report = await applyCleanup(plan, {
				removeViaApi: async () => {
					called += 1;
				},
				deleteLocalBranch: async () => {
					called += 1;
				},
				deleteRemoteBranch: async () => {
					called += 1;
				},
			});
			assert.equal(called, 0, `${status} 的未并入分支不许动手`);
			assert.deepEqual(summarize(report).changed, []);
		}
	});

	await ok('决策 d：已并入 base（任何状态，含 cancelled）→ 照旧 remove，行为不变', async () => {
		for (const status of ['done', 'cancelled', 'failed']) {
			const plan = planCleanup({
				resources: resourcesOf([tree()], [task({ status })]),
				facts: factsOf({ merged: true, tip: ABANDON_TIP }),
			});
			assert.deepEqual(
				plan.items.filter((item) => item.plan === 'remove').map((item) => item.kind),
				['worktree', 'local-branch', 'remote-branch'],
				`${status} + 已并入：照旧全删`,
			);
			for (const item of plan.items.filter((entry) => entry.plan === 'remove' && entry.kind !== 'session')) {
				assert.doesNotMatch(item.reason, /放弃处理/, '已并入走的是原口径，不该写「放弃处理」');
			}
		}
	});

	await ok('决策（远端同口径）：cancelled 任务远端 needs-credentials → 仍 skip 但 reason 带 tip，不留给人猜', async () => {
		const facts = { ...factsOf({ local: false, remote: 'needs-credentials', remoteMerged: null, tip: null }), branchTip: { [BRANCH]: ABANDON_TIP } };
		const plan = planCleanup({ resources: resourcesOf([tree({ state: 'removed' })], [task({ status: 'cancelled' })]), facts });
		const remote = plan.items.find((item) => item.kind === 'remote-branch');
		assert.equal(remote.plan, 'skip');
		assert.equal(remote.code, 'skipped-needs-credentials');
		assert.match(remote.reason, /PI_CRED_LEASE/, '仍要给凭据出路');
		assert.match(remote.reason, new RegExp(ABANDON_TIP), `没凭据也要写清删的是什么：${remote.reason}`);
		assert.ok(remote.reason.includes(BRANCH), `remote.reason 要点名分支：${remote.reason}`);
	});

	// 放弃口径的安全边界：整条口径靠「查得到归属」才敢删；查不到就当活任务（保守 skip）。
	// 树能归属到本计划（P1.5+ 的树带 planId），但两条状态反查（树.taskId → 任务 / 任务.worktreeId → 树）
	// 都落空 —— 这才是「查不到归属」的真实形态。
	// 没有这两条，把 plan-resources.ts abandonedOf 的 null 兑底改成 'cancelled'（查不到=放弃）零红灯。
	await ok('决策 e：树 taskId 指向任务表里不存在的任务（t-ghost）→ 查不到归属，必须 skip，不动手', async () => {
		const plan = planCleanup({
			resources: resourcesOf(
				[tree({ taskId: 't-ghost', planId: 'p-aaaa0000-0001' })],
				[task({ id: 't-other0001', status: 'cancelled', worktreeId: 'wt_other' })],
			),
			facts: factsOf({ merged: false, remoteMerged: false, tip: ABANDON_TIP }),
		});
		assert.equal(plan.items.filter((item) => item.plan === 'remove').length, 0, '查不到归属 ≠ 放弃，不该 remove');
		const nonSession = plan.items.filter((item) => item.kind !== 'session');
		assert.ok(nonSession.length > 0, '夹具至少要有 worktree / 本地 / 远端三条');
		assert.ok(nonSession.every((item) => item.code === 'unmerged'), '未并入且无归属 → 应全记 unmerged');
		let called = 0;
		const report = await applyCleanup(plan, {
			removeViaApi: async () => { called += 1; },
			deleteLocalBranch: async () => { called += 1; },
			deleteRemoteBranch: async () => { called += 1; },
		});
		assert.equal(called, 0, 't-ghost 树不许动手');
		assert.deepEqual(summarize(report).changed, []);
	});

	await ok('决策 f：树既无 taskId、也没有任务 worktreeId 指向它 → 查不到归属，同 e 必须 skip', async () => {
		const plan = planCleanup({
			resources: resourcesOf(
				[tree({ planId: 'p-aaaa0000-0001' })],
				[task({ id: 't-other0002', status: 'cancelled', worktreeId: 'wt_other' })],
			),
			facts: factsOf({ merged: false, remoteMerged: false, tip: ABANDON_TIP }),
		});
		assert.equal(plan.items.filter((item) => item.plan === 'remove').length, 0, '无归属的树不是放弃，不该 remove');
		const nonSession = plan.items.filter((item) => item.kind !== 'session');
		assert.ok(nonSession.length > 0);
		assert.ok(nonSession.every((item) => item.code === 'unmerged'));
		let called = 0;
		const report = await applyCleanup(plan, {
			removeViaApi: async () => { called += 1; },
			deleteLocalBranch: async () => { called += 1; },
			deleteRemoteBranch: async () => { called += 1; },
		});
		assert.equal(called, 0, '无归属树不许动手');
		assert.deepEqual(summarize(report).changed, []);
	});

	await ok('会话：三态（根有 / 已归档 / 不存在）与 done 任务不碰', async () => {
		const tasks = [
			task({ id: 't-cancel0001', status: 'cancelled', sessionId: SID }),
			task({ id: 't-failed0002', status: 'failed', sessionId: SID2 }),
			task({ id: 't-cancel0003', status: 'cancelled', sessionId: 'cccc-never-started' }),
			task({ id: 't-cancel0004', status: 'cancelled', sessionId: null }),
			task({ id: 't-done0005', status: 'done', sessionId: 'dddd-live' }),
		];
		const resources = sessionResources(tasks);
		const targets = collectSessionTargets(resources);
		assert.equal(targets.length, 4, '只挑 cancelled/failed 的任务');
		const fx = await makeFixture({
			tasks,
			sessions: [...triplet(SID), ...triplet('dddd-live')],
			archived: { '2026-11': triplet(SID2) },
		});
		const plan = planCleanup({
			resources,
			facts: {},
			sessions: await gatherSessionFacts({ targets, root: fx.sessionsRoot }),
		});
		const byTask = new Map(plan.items.filter((item) => item.kind === 'session').map((item) => [item.taskId, item]));
		assert.equal(byTask.get('t-cancel0001').plan, 'archive');
		assert.equal(byTask.get('t-cancel0001').month, '2026-11');
		assert.equal(byTask.get('t-cancel0001').files.length, 3);
		assert.equal(byTask.get('t-failed0002').code, 'already-archived', '已在 archive → skip');
		assert.equal(byTask.get('t-cancel0003').code, 'no-session', '文件从未存在 → skip(no-session)');
		assert.equal(byTask.get('t-cancel0004').code, 'no-session', '没有 sessionId → skip(no-session)');
		assert.ok(!byTask.has('t-done0005'), 'done 任务的会话不该出现在清单里');

		const report = await applyCleanup(plan, {
			archiveSession: (item) => archiveSessionObjects({ root: fx.sessionsRoot, item }),
		});
		const archived = report.results.find((item) => item.taskId === 't-cancel0001');
		assert.equal(archived.status, 'archived');
		assert.equal(existsSync(join(fx.sessionsRoot, 'archive', '2026-11', triplet(SID)[0])), true, '应搬到 archive/2026-11/');
		assert.equal(existsSync(join(fx.sessionsRoot, triplet(SID)[0])), false, '根目录不该还有');
		assert.equal(existsSync(join(fx.sessionsRoot, triplet('dddd-live')[0])), true, 'done 任务的会话不该动');
		assert.equal(summarize(report).changed.filter((item) => item.kind === 'session').length, 1);

		// 第二遍：那条会话已在 archive → skip(already-archived)，changed 为空。
		const plan2 = planCleanup({
			resources,
			facts: {},
			sessions: await gatherSessionFacts({ targets, root: fx.sessionsRoot }),
		});
		assert.equal(plan2.items.filter((item) => item.kind === 'session' && item.plan === 'archive').length, 0);
		const report2 = await applyCleanup(plan2, {
			archiveSession: (item) => archiveSessionObjects({ root: fx.sessionsRoot, item }),
		});
		assert.deepEqual(summarize(report2).changed, []);
		assert.equal(plan2.items.find((item) => item.taskId === 't-cancel0001').code, 'already-archived');
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	await ok('会话：archive 里已有同名对象 → 跳过不覆盖（重名不重复移动）', async () => {
		const fx = await makeFixture({ sessions: triplet(SID), archived: { '2026-11': [triplet(SID)[0]] } });
		const name = triplet(SID)[0];
		writeFileSync(join(fx.sessionsRoot, name), 'root', 'utf8');
		writeFileSync(join(fx.sessionsRoot, 'archive', '2026-11', name), 'archived', 'utf8');
		const item = { month: '2026-11', sessionId: SID, files: triplet(SID) };
		const out = await archiveSessionObjects({ root: fx.sessionsRoot, item });
		assert.deepEqual(out.skipped, [name], '目标已有同名对象 → 跳过');
		assert.deepEqual(out.moved, triplet(SID).slice(1), '其余两个对象照常搬');
		assert.equal(readFileSync(join(fx.sessionsRoot, 'archive', '2026-11', name), 'utf8'), 'archived', '绝不覆盖已有对象');
		assert.equal(existsSync(join(fx.sessionsRoot, name)), true, '同名对象留在根里（不删）');
		const again = await archiveSessionObjects({ root: fx.sessionsRoot, item });
		assert.deepEqual(again.moved, [], '重跑不再搬');
		assert.equal(again.skipped.length, 3);
		rmSync(fx.sandbox, { recursive: true, force: true });
	});

	if (failures.length > 0) {
		console.error(
			`\n[check-hub-clean --selftest] ${passed} 过 / ${failures.length} 失败（共 ${passed + failures.length} 项，全部跑完）：\n  - ${failures.join('\n  - ')}`,
		);
		return 1;
	}
	console.log(`\n[check-hub-clean --selftest] ${passed} 项全过`);
	return 0;
}

/* ---------------------------------------------------------------------- CLI */

async function main(argv) {
	if (argv.includes('--selftest')) {
		const code = await selftest();
		return {
			exitCode: code,
			reason:
				code === 0
					? `selftest 全过（${passed} 项）`
					: `selftest 失败：${failures.length} / ${passed + failures.length} 项（${failures.join('；')}）`,
			details: { mode: 'selftest', passed, failed: failures },
		};
	}
	const options = { planId: null, workspaceId: null, runtimeDir: null, network: true, ignoreTasks: [], strict: false };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const value = () => {
			const next = argv[i + 1];
			if (next == null || next.startsWith('--')) throw new Error(`${arg} 缺少值`);
			i += 1;
			return next;
		};
		if (arg === '--plan') options.planId = value();
		else if (arg === '--workspace') options.workspaceId = value();
		else if (arg === '--runtime') options.runtimeDir = resolve(value());
		else if (arg === '--ignore-task') options.ignoreTasks.push(value());
		else if (arg === '--strict') options.strict = true;
		else if (arg === '--no-network') options.network = false;
		else if (arg === '--json') continue; // 门禁契约的机读开关，由 lib/gate.mjs 消费
		else if (arg === '-h' || arg === '--help') {
			process.stdout.write(
				'用法：node scripts/check-hub-clean.mjs --plan p-xxxx [--workspace turn-pi] [--runtime dir] [--no-network] [--ignore-task t-xxx] [--selftest]\n' +
					'      node scripts/check-hub-clean.mjs [--workspace turn-pi] [--strict] [--runtime dir]   # 工作区体检（不带 --plan）\n' +
					'  --workspace   默认 turn-pi；别的 workspace 的树不参与判定\n' +
					'  --strict      只用于工作区体检：无主（planId 为空）未归档会话算违反（exit 1）；\n' +
					'                归属漂移等其他警告不升级（不是能自动修的）\n' +
					'  --ignore-task  不算违反的任务 id（可重复；cleanup 步骤自身的任务已默认排除）\n' +
					'  --no-network  不动网络：远端只标 unknown（不再看本地 refs/remotes 当结论）\n',
			);
			return { exitCode: 0, reason: '打印用法', details: { mode: 'help' } };
		} else throw new Error(`未知参数：${arg}`);
	}

	const result = await runCheck(options);
	for (const line of result.lines) process.stdout.write(`${line}\n`);
	const summary = result.exitCode === 0 ? 'ok' : result.exitCode === 1 ? 'FAIL' : 'WARN';
	const subject = result.planId
		? `计划 ${result.planId}`
		: `工作区 ${result.workspaceId}（体检${options.strict && !result.planId ? '，--strict' : ''}）`;
	process.stdout.write(
		`[check-hub-clean] ${summary} ${subject}：${result.violations.length} 条违反、${result.warnings.length} 条警告、${result.notes.length} 条说明\n`,
	);
	return {
		exitCode: result.exitCode,
		reason: `${summary} ${subject}：${result.violations.length} 条违反、${result.warnings.length} 条警告、${result.notes.length} 条说明`,
		details: { violations: result.violations, warnings: result.warnings, notes: result.notes },
	};
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
	// 三档退出码原样保留：0=passed / 3=warned / 1=failed（无其他档）。
	const gateStatus = (code) => (code === 0 ? 'passed' : code === 3 ? 'warned' : 'failed');
	main(process.argv.slice(2)).then(
		(result) =>
			reportGate({
				name: 'check-hub-clean',
				status: gateStatus(result.exitCode),
				reason: result.reason,
				exitCode: result.exitCode,
				details: result.details,
			}),
		(error) => {
			process.stderr.write(`[check-hub-clean] ${error instanceof Error ? error.message : String(error)}\n`);
			return reportGate({
				name: 'check-hub-clean',
				status: 'failed',
				reason: error instanceof Error ? error.message : String(error),
				exitCode: 1,
				details: { stage: 'cli' },
			});
		},
	);
}
