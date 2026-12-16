/**
 * 收尾流水线（P4-3）。
 *
 * 一个任务验收通过后要走若干步：freeze → verify → merge → remove → memory → archive。
 * 例外：stage=develop 的 git 任务跳过 merge（merge 是独立步骤），只冻结/验证/保留 worktree。
 * 关键设计：**步骤只回答「做完了 / 失败 / 需要谁」，不认识状态机**。
 *
 *   done            → 记下交接数据，继续下一步
 *   failed          → 可重试就重试，超过次数落 failed
 *   needs-decision  → 挂 `waitingOn: decision` + 建卡，等人答完**重跑这一步**
 *   needs-worker    → 委托一个子任务（同一个 worktree），挂 `waitingOn: worker`，交卷后重跑
 *
 * 为什么不是状态钩子：merge、删 worktree 都有副作用，必须能重试、能续跑；
 * 钩子失败一次就会把任务卡在半个终态（见 docs/known-issues.md「中枢语义 / 工具 / 状态机」）。
 *
 * 为什么不是通用插件框架：步骤表是固定数组。要的只是「同一流程装不同步骤」，
 * 不是「步骤可以来自任何地方」。
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { deps } from './contracts.ts';
import { askBatch, batchRequests } from './decisions.ts';
import { getPlan } from './plan-store.ts';
import { emitTask } from './task-view.ts';
import { activeTasksInWorktree, awaitsAcceptance, getTask, getTaskEvents, inClosing, patchTask, transition } from './task-store.ts';
import { freezeWorktree, getWorktree, mergeWorktree, removeWorktree, worktreeRecoveryFact } from '../worktrees.ts';
import { REPO_ROOT } from '../paths.ts';
import type { ClosingPending } from './task-fold.ts';
import type { Task } from './task-store.ts';
import { clip, hubError } from './util.ts';

const execFileAsync = promisify(execFile);

export type StepOutcome =
	| { kind: 'done'; data?: Record<string, unknown> }
	| { kind: 'failed'; error: string; retryable?: boolean }
	| {
			kind: 'needs-decision';
			question: string;
			details?: string;
			options: { id: string; label: string; hint?: string }[];
	  }
	| { kind: 'needs-worker'; goal: string; agent?: string }
	/** 停下来等人动手（例如 merge 冲突要人工处理）：任务进 blocked，worktree 保留。 */
	| { kind: 'blocked'; reason: string };

export interface ClosingContext {
	task: Task;
	step: string;
	/** 前面步骤留下的交接数据（只读拷贝）。 */
	data: Record<string, unknown>;
	/** 上一次 `needs-decision` 的答案；没有就是 undefined（第一次跑）。 */
	answer?: { optionIds: string[]; text?: string };
	/** 写交接数据；下一步能读到。 */
	setData(patch: Record<string, unknown>): Promise<void>;
}

export interface ClosingStep {
	name: string;
	run(ctx: ClosingContext): Promise<StepOutcome>;
}

/** 一个步骤最多重试几次；超过就落 failed，别无限重试掩盖问题。 */
export const MAX_STEP_RETRIES = 2;

export interface ClosingOptions {
	steps: ClosingStep[];
	/** 决策答完后的重跑：把答案带进来，让步骤知道人选了什么。 */
	answer?: { optionIds: string[]; text?: string };
	/** 答案所属的决策批次；必须与任务当前等待的批次一致才解除，不能凭选项名猜。 */
	answerBatchId?: string;
	/** 谁在推进这次收尾（写进事实层 history）：hub_accept 按调用方身份传 main / worker，其余默认 system。 */
	historyBy?: 'main' | 'worker' | 'system';
	/** 事实层的 reason：主脑/人推进时必须给（见 `transition` 的 meta）。 */
	historyReason?: string;
	/** `needs-worker` 的落点：默认由 accept.ts 起一个同 worktree 的子任务。 */
	delegate?: (input: {
		task: Task;
		step: string;
		goal: string;
		agent?: string;
		/** 本轮委托标识（父任务持久化用；恢复时按它和子任务 id 认领，不靠标题猜）。 */
		delegationId?: string;
		/** 子任务建好、发首条 prompt 前调用：把 childTaskId 落进父任务日志。 */
		onSpawned?: (childTaskId: string) => Promise<void>;
	}) => Promise<{ taskId: string }>;
	/** 直接派发会话的显式重新验收：只解除有明确步骤依据的人工等待，不解除等子任务/决策/缺树核对。 */
	manualReaccept?: boolean;
}

/**
 * 经验账本是服务端单写者：只在 accept→done / failed 终态由 `transition` 从 `result.lessons` 落账
 * （§D.2）；打回 / cancelled / 收尾中都不写。这里保留步骤名以维持收尾步骤表顺序。
 */
export const memoryStep: ClosingStep = {
	name: 'memory',
	async run() {
		return { kind: 'done' };
	},
};

/** 冻结未提交改动：merge 只看提交，worker 忘 commit 的改动会凭空消失。 */
export const freezeStep: ClosingStep = {
	name: 'freeze',
	async run({ task, setData }) {
		if (!task.worktreeId) return { kind: 'done', data: { freeze: 'no-worktree' } };
		const result = await freezeWorktree(task.worktreeId, `hub: freeze ${task.title || task.id}`).catch((error) => {
			throw new Error(`冻结 worktree 失败：${error instanceof Error ? error.message : String(error)}`);
		});
		if (result.dirty) await setData({ freezeCommit: result.commit });
		return { kind: 'done', data: { freeze: result.dirty ? 'committed' : 'clean' } };
	},
};

/**
 * 一步的验证命令：只取 `plan.steps[stepId].verify`（P3 删掉 PI_HUB_VERIFY_CMD 兜底；
 * 步骤没写 verify 就不验证）。
 */
async function stepVerifyCommand(task: Task): Promise<string | undefined> {
	if (!task.planId || !task.stepId) return undefined;
	const plan = await getPlan(task.planId).catch(() => undefined);
	return plan?.steps.find((step) => step.id === task.stepId)?.verify?.trim() || undefined;
}

/**
 * 把 ref 拆成「路径 + 行号」；没有行号就只验存在性。
 *
 * 要容忍的写法都是实跑里真出现过的噪声：
 *   - `file:` / `file://` 前缀（`file:docs/x.md:12`、`file:///workspace/x.md:12`）；
 *   - 行号后缀 `:12`；
 *   - Windows 盘符（`C:\repo\a.ts`）：盘符后面的冒号不是行号分隔符，
 *     旧正则会把 `C:12` 拆成「路径 `C` 的第 12 行」，那是另一回事（盘符相对路径）。
 */
function parseRef(ref: string): { path: string; line?: number } {
	let value = String(ref ?? '').trim();
	// `file:///C:/x` 这类 URI：剥掉 scheme 之后还要补回被 `file://` 吃掉那个斜杠。
	if (/^file:\/\//i.test(value)) {
		value = value.slice('file://'.length);
		if (/^[A-Za-z]:[\\/]/.test(value)) value = value.replace(/^\/+/, '');
	} else if (/^file:/i.test(value)) {
		value = value.slice('file:'.length);
	}
	const match = /^(.*\S):(\d{1,7})$/.exec(value);
	if (!match) return { path: value };
	// 单字母 + 冒号是盘符（`C:12`），不是行号：整串当路径。
	if (/^[A-Za-z]$/.test(match[1])) return { path: value };
	return { path: match[1], line: Number(match[2]) };
}

/** 一个候选根；`label` 只用于报文（一条都没命中时要能看出试过哪几家）。 */
interface EvidenceRoot {
	label: string;
	root: string;
}

/**
 * 证据 ref 的候选根，按「先私有、后共享」排：
 *
 *   1. 绝对的 ref 直接用（走 `evidenceStep` 里的 `isAbsolute` 分支），不拼根；
 *   2. 任务自己的 worktree：本任务的产物优先在这里找；
 *   3. base / 仓库根（`REPO_ROOT`，生产就是 `/workspace/turn-pi`）：`runtime/` 是 gitignored、
 *      压根不进 worktree，而任务书与主脑写 evidence 用的是 **base 相对路径**（正常写法）。
 *      2026-11-30 那次「证据核对失败（6/8）」全是这一类：旧实现只拿 worktree 根拼，于是假失败；
 *   4. 任务的工作区根：shared 任务没有 worktree，产物直接落在工作区里。
 *
 * 顺序不能反：同一相对路径在 worktree 与 base 里都存在时，要报工作区（任务自己的活）那一份；
 * base 是所有人共享的账本，只在更私有的根都没有时才兜底。
 */
function evidenceCandidates(task: Task): EvidenceRoot[] {
	const { workspaceInfo } = deps();
	const worktree = task.worktreeId ? getWorktree(task.worktreeId) : undefined;
	const workspace = workspaceInfo(task.workspaceId ?? undefined);
	const wanted: EvidenceRoot[] = [
		{ label: 'worktree', root: worktree?.path ?? '' },
		{ label: 'base', root: REPO_ROOT },
		{ label: 'workspace', root: workspace?.root ?? '' },
	];
	// 同一个目录只试一次（生产里 REPO_ROOT 就是工作区根）：报文别把同一路径列两遍。
	const seen = new Set<string>();
	const list: EvidenceRoot[] = [];
	for (const item of wanted) {
		if (!item.root) continue;
		const root = resolve(item.root);
		if (seen.has(root)) continue;
		seen.add(root);
		list.push({ label: item.label, root });
	}
	return list;
}

/** 一次探测的两种结果：找到了可读的普通文件，或者为什么没找到（报文要照抄这句）。 */
type Probe = { abs: string } | { state: string };

/**
 * `stat` 失败的两种性质：ENOENT 是真的没有（缺席）；其它（EACCES / ENOTDIR / ELOOP…）是**读不了**。
 *
 * 清单 #16：以前 `catch { return { state: '不存在' } }` 把两者合成一句——与 `docs/known-issues.md「门禁结果契约」` 的规矩 2
 * （「探到了但不能读仍算 failed」）相反；报文里四个字「文件不存在」还让主脑花了一整轮去猜是哪个根错了。
 * 只认 ENOENT 为缺席，其它如实报「读不了（errno）」。
 */
async function probeEvidenceFile(abs: string): Promise<Probe> {
	try {
		const info = await stat(abs);
		// 证据只该指向代码/文档：几十 MB 的产物不该在这个步骤里整份读进内存。
		if (!info.isFile()) return { state: '不是普通文件' };
		if (info.size > 2 * 1024 * 1024) return { state: '超过 2MB' };
		return { abs };
	} catch (error) {
		const code = String((error as NodeJS.ErrnoException)?.code ?? '').trim();
		if (code === 'ENOENT') return { state: '不存在' };
		// 没拿到 errno 也是「不知道」，不能当成「不存在」（没测到 ≠ 测到了）。
		return { state: code ? `读不了（${code}）` : `读不了（${(error as Error)?.message ?? '未知错误'}）` };
	}
}

/**
 * 证据机检：只验「便宜且确定」的那一半。
 *
 * 文档类任务的自述里全是 `文件:行号`，以前只能主脑逐条 read 去核（实跑里 131 条）。
 * 真发生过「行号在范围内但指向另一行」（worker 写 493、主脑记成 495）。这里做三件事：
 * 文件在不在、行号在不在范围内、声明的 `contains` 在不在那一行里。更贵的语义判断仍归主脑。
 *
 * 失败**不拦收尾**：只把一条 `warning` 写到 `task.result`（和 `closing.data`），任务照常往 done 走。
 * 以前失败落 `blocked`，整个任务从「已交卷」掉进 blocked，主脑又被预算/状态机卡住，
 * 最后只能 cancel 一个已经干完的活（实跑里一天两次）。活是不是真白干，归验收者判断。
 * 两者区别要保住：`verify` 命令跑失败仍然是真失败（挂决策卡），不跟这里混。
 *
 * ref 不是只对一个根：绝对路径 → 任务自己的 worktree → base / 仓库根 → 工作区根，命中即通过
 * （顺序与理由见 `evidenceCandidates`）。一条都没命中时，报文要把「试过哪些根、各自拼出的绝对路径」
 * 全写出来：现场里「文件不存在」这四个字让主脑花了一整轮去猜是哪个根错了。
 */
/**
 * 证据允许引用的运行目录（工作区之外）。
 *
 * 实跑里 `PI_RUNTIME_DIR`、`PI_SESSION_DIR` 是 bind mount（容器内 `/runtime`、`/sessions`），
 * 压根不在 worktree / 工作区里；跨挂载任务的证据就只能写这些目录，旧规则一律报「跑出了工作区」，
 * warning 直接变成背景噪音。这里给一份可配置白名单：`PI_HUB_EVIDENCE_ROOTS`（冒号或逗号分隔），
 * 缺省 `/runtime`、`/sessions`。**每一项都 `resolve()`**：容器内与宿主机的路径不一样，不能硬编码。
 */
const DEFAULT_EVIDENCE_ROOTS = ['/runtime', '/sessions'];

/** 现读环境变量（不在模块级缓存）：测试与运维都能在运行期改。 */
function evidenceRoots(): string[] {
	const configured = (process.env.PI_HUB_EVIDENCE_ROOTS ?? '')
		.split(/[:,]/)
		.map((item) => item.trim())
		.filter(Boolean);
	return (configured.length ? configured : DEFAULT_EVIDENCE_ROOTS).map((item) => resolve(item));
}

export const evidenceStep: ClosingStep = {
	name: 'evidence',
	async run({ task }) {
		const items = (task.result?.evidence ?? []).filter((item) => item.kind === 'file');
		if (!items.length) return { kind: 'done', data: { evidence: 'none' } };
		const candidates = evidenceCandidates(task);
		if (!candidates.length) return { kind: 'done', data: { evidence: 'skipped（找不到目录）' } };
		const allowed = evidenceRoots();
		const inside = (abs: string, dir: string) => abs === dir || abs.startsWith(dir + sep);
		const problems: string[] = [];
		let checked = 0;
		for (const item of items.slice(0, 20)) {
			const parsed = parseRef(item.ref);
			const line = item.line ?? parsed.line;
			// 每条 ref 试过哪几家、各自拼出的绝对路径与结果：一条都没命中时要原样进报文。
			const tried: { label: string; abs: string; state: string }[] = [];
			let abs: string | undefined;
			if (isAbsolute(parsed.path)) {
				// 绝对路径直接用。放宽的只有「在不在哪个目录」这一条；
				// 下面的普通文件 / 2MB / 行号 / contains 检查照旧。
				const target = resolve(parsed.path);
				if (!candidates.some((each) => inside(target, each.root)) && !allowed.some((dir) => inside(target, dir))) {
					problems.push(`${item.ref}：路径跑出了工作区（也不在允许的运行目录内）`);
					continue;
				}
				const probe = await probeEvidenceFile(target);
				tried.push({ label: '绝对路径', abs: target, state: 'abs' in probe ? '命中' : probe.state });
				if ('abs' in probe) abs = probe.abs;
			} else {
				// 相对路径按候选根依次尝试，命中即通过（见 `evidenceCandidates` 的顺序）。
				for (const candidate of candidates) {
					const target = resolve(candidate.root, parsed.path);
					const probe = await probeEvidenceFile(target);
					tried.push({ label: candidate.label, abs: target, state: 'abs' in probe ? '命中' : probe.state });
					if ('abs' in probe) {
						abs = probe.abs;
						break;
					}
				}
			}
			if (!abs) {
				// 报文要能自证：只写「文件不存在」会逼着人猜是哪个根拼错了（2026-11-30 就花了一轮）。
				const where = tried.map((each) => `${each.label} ${each.abs}（${each.state}）`).join('、');
				// 「读不了」排第一档：这种不是路径拼错，是权限 / 路径中间段不是目录——四个字「不存在」会把方向带反。
				const unreadable = tried.find((each) => each.state.startsWith('读不了'));
				const unusable = tried.find((each) => each.state !== '不存在' && each.state !== '命中');
				problems.push(
					unreadable
						? `${item.ref}：${unreadable.state}（探到了但读不了，不是不存在；命中位置 ${unreadable.abs}）；试过：${where}`
						: unusable
							? `${item.ref}：${unusable.state}，不适合作为行级证据；试过：${where}`
							: `${item.ref}：文件不存在；试过：${where}`,
				);
				continue;
			}
			let body: string;
			try {
				body = await readFile(abs, 'utf8');
			} catch {
				problems.push(`${item.ref}：文件读不了（${abs}）`);
				continue;
			}
			const lines = body.split('\n');
			if (line !== undefined) {
				if (!Number.isFinite(line) || line < 1 || line > lines.length) {
					problems.push(`${item.ref}：行号超出范围（${abs} 只有 ${lines.length} 行）`);
					continue;
				}
				if (item.contains && !lines[line - 1].includes(item.contains)) {
					problems.push(`${item.ref}：那一行没有「${clip(item.contains, 60)}」`);
					continue;
				}
			}
			checked += 1;
		}
		if (!problems.length) return { kind: 'done', data: { evidence: `${checked} 条通过` } };
		// 对不上只提醒：活已经干完，自述里一条证据写错不该把任务判死。
		// 报文留宽一点：多根解析后一条里带着三个绝对路径（一条就能到 300 字），
		// 旧的 280 会把「试过哪些根」截掉一半，等于换了个地方继续让人猜。
		const warning = `证据核对失败（${problems.length}/${items.length}）：${clip(problems.slice(0, 3).join('；'), 900)}`;
		if (task.result) await patchTask(task.id, { result: { ...task.result, warning } });
		process.stderr.write(`[hub] 证据核对有出入（${task.id}）：${clip(warning, 280)}\n`);
		return {
			kind: 'done',
			data: { evidence: `核对未通过（${problems.length}/${items.length}），已改为警告`, warning },
		};
	},
};

/**
 * 验证（P4-3）：跑计划步骤里的 verify 命令；步骤没写 verify 就跳过（不再有全局 env 兜底）。
 */
export const verifyStep: ClosingStep = {
	name: 'verify',
	async run({ task, answer }) {
		const command = await stepVerifyCommand(task);
		if (!command) return { kind: 'done', data: { verify: 'skipped' } };
		const choice = answer?.optionIds?.[0];
		if (choice === 'manual') return { kind: 'blocked', reason: '验证未通过，等人工处理' };
		if (choice === 'abandon') return { kind: 'failed', error: '验证未通过，按用户选择放弃', retryable: false };
		const { workspaceInfo } = deps();
		const worktree = task.worktreeId ? getWorktree(task.worktreeId) : undefined;
		const cwd = worktree?.path ?? workspaceInfo(task.workspaceId ?? undefined)?.root;
		if (!cwd) return { kind: 'failed', error: '找不到验证目录（工作区/ worktree 都没了）', retryable: false };
		try {
			await execFileAsync('bash', ['-lc', command], { cwd, timeout: 10 * 60_000, maxBuffer: 10 * 1024 * 1024 });
			return { kind: 'done', data: { verify: 'passed', verifyCmd: command } };
		} catch (error: any) {
			const detail = String(error?.stderr || error?.stdout || error?.message || error).trim();
			return {
				kind: 'needs-decision',
				question: `验证命令失败：${clip(detail || command, 200)}`,
				details: `命令：${command}\n目录：${cwd}\n修完再选「再跑一次」；也可以保留现场人工处理。`,
				options: [
					{ id: 'retry', label: '再跑一次' },
					{ id: 'manual', label: '保留现场，我人工处理' },
					{ id: 'abandon', label: '放弃这个任务' },
				],
			};
		}
	},
};

/**
 * 清理 worktree（P4-3）：**只有真合过才删**。
 *
 * 没合过就删等于把活干没了；merge 被放弃时保留现场，让人还能进去看。
 */
export const removeStep: ClosingStep = {
	name: 'remove',
	async run({ task, data }) {
		if (!task.worktreeId) return { kind: 'done', data: { remove: 'no-worktree' } };
		const merged = Boolean(data.mergeCommit);
		if (!merged) return { kind: 'done', data: { remove: 'kept（未合并）' } };
		// 这棵树可能还归别人：委托出去的解冲突任务和父任务共用一个 worktree，
		// 子任务先收尾时不能把父任务还要用的现场删了。
		const shared = await activeTasksInWorktree(task.worktreeId, task.id);
		if (shared.length) {
			return { kind: 'done', data: { remove: `kept（共享给 ${shared.map((other) => other.id).join('、')}）` } };
		}
		try {
			await removeWorktree(task.worktreeId);
		} catch (error) {
			// 合并已经成功，回收失败不该把「活干完了」打成 failed：leave it to GC，
			// 但把原因留在交接数据里，别静默。
			const message = error instanceof Error ? error.message : String(error);
			process.stderr.write(`[hub] worktree 回收失败 ${task.worktreeId}：${message}（交给 GC）\n`);
			return { kind: 'done', data: { remove: `kept: ${clip(message, 160)}` } };
		}
		return { kind: 'done', data: { remove: 'removed' } };
	},
};

/**
 * 归档会话（P4-3）：只是 UI 元数据，失败不影响任务终态。
 *
 * 注意：任务日志里没有「归档已调用」的持久凭据（游标/成功标记都不落盘），
 * 所以「归档完成后、closed 写入前」再次中断时，重启会再调一次归档——不能承诺恰好一次。
 * 生产实现 `setSessionArchived(sessionId, true)` 是幂等的（写同一份归档记录），重入安全。
 */
export const archiveStep: ClosingStep = {
	name: 'archive',
	async run({ task }) {
		if (!task.sessionId) return { kind: 'done', data: { archive: 'no-session' } };
		await deps().archiveSession?.(task.sessionId).catch(() => undefined);
		return { kind: 'done', data: { archive: 'ok' } };
	},
};

/**
 * 合并 worktree（P4-4）：干净合入、测试通过就继续直接做；技术冲突默认委托同 worktree 的
 * 执行者解冲突（`needs-worker`），不把「怎么解代码冲突」抛成用户决策卡。
 *
 * decision 只用于业务确认（例如旧卡/明确业务选择里的 abandon 放弃合并、manual 保留树），
 * 仍严格绑定 merge 步骤，不被 verify 的 retry 等其它步骤答复越权。
 */
function conflictWorkerGoal(task: Task, files: string[]): string {
	return `合并 ${task.worktreeId} 有冲突（${files.join('、') || '未知文件'}）：先把主工作区的当前分支合进这棵 worktree（git merge 主分支）再解冲突——只在树上改文件不够，回到主工作区还会再冲一次。不要 force、不要改主工作区；机械可解的合并直接做，改完运行测试并调用 hub_report，写清楚保留了哪边的实现和为什么。`;
}

export const mergeStep: ClosingStep = {
	name: 'merge',
	async run({ task, data, answer, setData }) {
		if (!task.worktreeId) return { kind: 'done', data: { merge: 'no-worktree' } };
		// 熔断：`PI_HUB_CLOSING_MERGE=off` 时只冻结与记账，不合并不删，现场留给人。
		if (process.env.PI_HUB_CLOSING_MERGE === 'off') {
			return { kind: 'done', data: { merge: 'skipped（PI_HUB_CLOSING_MERGE=off）' } };
		}
		const choice = answer?.optionIds?.[0];
		if (choice === 'abandon') return { kind: 'done', data: { merge: 'skipped' } };
		if (choice === 'delegate') {
			// 旧业务/旧决策卡兼容：已回答过 delegate 时同样走委托，不重新问卡。
			// P1：handoff 只在一次收尾调用内传递——conflictFiles 可能已经丢了。重跑一次
			// mergeWorktree 把冲突文件捞回来（冲突时它自己会 `merge --abort`，主工作区不落痕；
			// 万一这期间已经被人工合掉，就按已合并收尾）。
			const rerun = await mergeWorktree(task.worktreeId);
			if (rerun.status === 'merged') return { kind: 'done', data: { mergeCommit: rerun.commit, alreadyMerged: rerun.alreadyMerged } };
			const files = Array.isArray(data.conflictFiles) && data.conflictFiles.length
				? (data.conflictFiles as string[])
				: rerun.status === 'conflict'
					? rerun.files
					: [];
			return { kind: 'needs-worker', goal: conflictWorkerGoal(task, files), agent: task.agent };
		}
		if (choice === 'manual') {
			return { kind: 'blocked', reason: 'merge 冲突待人工处理；worktree 保留，处理完再验收' };
		}
		const result = await mergeWorktree(task.worktreeId);
		if (result.status === 'merged') {
			return { kind: 'done', data: { mergeCommit: result.commit, alreadyMerged: result.alreadyMerged } };
		}
		if (result.status === 'conflict') {
			await setData({ conflictFiles: result.files });
			// 技术冲突默认派同 worktree 的执行者解冲突；不创建用户决策卡。
			return { kind: 'needs-worker', goal: conflictWorkerGoal(task, result.files), agent: task.agent };
		}
		return { kind: 'failed', error: result.error, retryable: true };
	},
};

export const DEFAULT_CLOSING_STEPS: ClosingStep[] = [
	freezeStep,
	verifyStep,
	// 证据在合并之前核：worktree 还在，发现错行只要改文档，不用重走合并。
	evidenceStep,
	mergeStep,
	removeStep,
	memoryStep,
	archiveStep,
];

/**
 * 树已合并且已移除时，默认流水线里这些步骤属于已完成的前缀：重启后不能再跑——
 * freeze 会因 removed 抛错把已合任务误判 failed，merge/remove 会重复副作用，
 * verify/evidence 也没了现场。只有「确属收尾中断恢复 + 注册表 removed 且目录确实不在 +
 * 分支已合进主工作区 HEAD + 本任务事件日志里逐步完成凭据齐全」才跳过；否则转人工核对。
 */
const SKIPPED_WHEN_REMOVED_AND_MERGED = new Set(['freeze', 'verify', 'evidence', 'merge', 'remove']);
const STEP_DONE_REF_PREFIX = 'closing-step:done:';

function stepDoneRef(name: string): string {
	return `${STEP_DONE_REF_PREFIX}${name}`;
}

/** 读本任务事件日志里落过盘的「该步已完成」凭据（只认 closing 事件的专用 ref，不猜旧日志）。 */
async function completedClosingSteps(taskId: string): Promise<Set<string>> {
	const events = await getTaskEvents(taskId);
	const done = new Set<string>();
	for (const event of events) {
		if (event.kind !== 'closing' || typeof event.ref !== 'string') continue;
		if (event.ref.startsWith(STEP_DONE_REF_PREFIX)) done.add(event.ref.slice(STEP_DONE_REF_PREFIX.length));
	}
	return done;
}

/**
 * 步骤表是**应用配置**，不是每次调用传进来的参数：决策答完、子任务交卷后要「重跑同一步」，
 * 那些恢复路径拿不到当初调用者的参数。所以默认表用注入的方式给（检查脚本会临时换掉它）。
 */
let stepsProvider: () => ClosingStep[] = () => DEFAULT_CLOSING_STEPS;

/**
 * 委托入口也是应用配置：决策答完的恢复路径拿不到调用者参数，只能走注入。
 * accept.ts 在加载时注册「同 worktree 起子任务」。
 */
let delegateProvider: ClosingOptions['delegate'];

export function setClosingDelegate(fn: ClosingOptions['delegate']): void {
	delegateProvider = fn;
}

export function setClosingSteps(provider: () => ClosingStep[]): void {
	stepsProvider = provider;
}

export function closingSteps(): ClosingStep[] {
	return stepsProvider();
}

function nextStepName(steps: readonly ClosingStep[], current: string): string {
	const index = steps.findIndex((step) => step.name === current);
	if (index === -1) return steps[0]?.name ?? 'done';
	return steps[index + 1]?.name ?? 'done';
}

/**
 * 当前这次「收尾等待」允许解除的证据（没有就保持等待，绝不跑步骤）。
 *
 * 等待分四种，前三种有可核对的解除事实：
 *  - 等决策：`waitingFor{by:'main',action:'answer',ref:批次}` 必须对应**已全部答完**的同一批次，
 *    且实际发问步骤能从任务事件日志里确认（上一条 `closing` 事件的 stage——迁移旧任务同样保留），
 *    答案只交给这一步；
 *  - 等子任务：`waitingFor{by:'worker',action:'decide',ref:子任务,reason:'closing:<步骤>'}` 要求
 *    指定子任务本身已经验收完成（done）且确实挂在当前任务名下，步骤有效；
 *  - 等人工（blocked）：`waitingFor{by:'user',action:'decide'}` 且落盘 manual 凭据的步骤/原因、
 *    最近 closing 步骤都一致，并带调用方的显式重新验收授权（`manualReaccept`）；
 *  - 其它（人工核对 / 缺批次或步骤 / 普通发话）：不是自动解除，保持原等待。
 */
type ClosingRelease =
	| { kind: 'decision'; step: string; answer: { optionIds: string[]; text?: string }; batchId: string }
	| { kind: 'worker'; step: string }
	| { kind: 'manual'; step: string };

function makeClosingPending(
	picks: ClosingPending['picks'],
	manual?: ClosingPending['manual'] | null,
	mergeRequired?: boolean,
	delegation?: ClosingPending['delegation'] | null,
): ClosingPending {
	const out: ClosingPending = { picks };
	if (manual?.step) out.manual = { ...manual };
	if (mergeRequired === true) out.mergeRequired = true;
	if (delegation?.step && delegation?.id) {
		out.delegation = {
			step: delegation.step,
			id: delegation.id,
			...(delegation.childTaskId ? { childTaskId: delegation.childTaskId } : {}),
		};
	}
	return out;
}

function normalizeClosingPending(task: Pick<Task, 'closingPending'>): ClosingPending {
	const picks: ClosingPending['picks'] = {};
	for (const [step, pick] of Object.entries(task.closingPending?.picks ?? {})) {
		picks[step] = {
			optionIds: [...(pick?.optionIds ?? [])],
			...(pick?.text ? { text: pick.text } : {}),
			...(pick?.batchId ? { batchId: pick.batchId } : {}),
		};
	}
	return makeClosingPending(
		picks,
		task.closingPending?.manual,
		task.closingPending?.mergeRequired,
		task.closingPending?.delegation,
	);
}

function closingPendingKey(pending: ClosingPending): string {
	const picks = Object.keys(pending.picks)
		.sort()
		.map((step) => [
			step,
			{
				optionIds: pending.picks[step].optionIds,
				...(pending.picks[step].text ? { text: pending.picks[step].text } : {}),
				...(pending.picks[step].batchId ? { batchId: pending.picks[step].batchId } : {}),
			},
		]);
	return JSON.stringify({
		picks,
		manual: pending.manual ?? null,
		mergeRequired: pending.mergeRequired === true,
		delegation: pending.delegation
			? {
					step: pending.delegation.step,
					id: pending.delegation.id,
					childTaskId: pending.delegation.childTaskId ?? null,
				}
			: null,
	});
}

async function persistClosingPending(task: Task, pending: ClosingPending): Promise<Task> {
	if (closingPendingKey(normalizeClosingPending(task)) === closingPendingKey(pending)) return task;
	const empty =
		!Object.keys(pending.picks).length &&
		!pending.manual?.step &&
		pending.mergeRequired !== true &&
		!pending.delegation?.step;
	return patchTask(task.id, { closingPending: empty ? null : pending });
}

async function lastClosingStep(taskId: string): Promise<string | null> {
	const events = await getTaskEvents(taskId);
	for (let index = events.length - 1; index >= 0; index -= 1) {
		const event = events[index];
		if (event.kind !== 'closing') continue;
		const stage = typeof event.stage === 'string' ? event.stage.trim() : '';
		if (!stage || stage === 'undefined') return null;
		return stage;
	}
	return null;
}

async function resolveClosingRelease(
	task: Task,
	steps: readonly ClosingStep[],
	options: Partial<ClosingOptions>,
): Promise<ClosingRelease | null> {
	if (!inClosing(task)) return null;
	const waiting = task.waitingFor;
	if (task.status === 'waiting' && waiting) {
		if (waiting.by === 'main' && waiting.action === 'answer' && waiting.ref) {
			const batchId = waiting.ref;
			// 答案带了批次就核批次；没带批次但调用方硬塞答案（没有已答事实支撑）不解除。
			if ((options.answer || options.answerBatchId) && options.answerBatchId !== batchId) return null;
			const requests = await batchRequests(batchId);
			if (!requests.length) return null;
			if (!requests.every((request) => request.status === 'answered')) return null;
			const step = await lastClosingStep(task.id);
			if (!step || !steps.some((candidate) => candidate.name === step)) return null;
			const answer = options.answer ?? requests.find((request) => request.answer)?.answer;
			if (!answer) return null;
			return { kind: 'decision', step, answer, batchId };
		}
		if (waiting.by === 'worker' && waiting.action === 'decide' && waiting.ref) {
			const reason = String(waiting.reason ?? '');
			if (!reason.startsWith('closing:')) return null;
			const step = reason.slice('closing:'.length).trim();
			if (!step || !steps.some((candidate) => candidate.name === step)) return null;
			// 已落盘的委托关联必须与这次等待的指定子任务/步骤一致；不准拿同树别的子任务或标题猜。
			const delegation = task.closingPending?.delegation;
			if (delegation && (delegation.step !== step || delegation.childTaskId !== waiting.ref)) return null;
			const child = await getTask(waiting.ref);
			if (!child || child.status !== 'done' || child.parent.taskId !== task.id) return null;
			return { kind: 'worker', step };
		}
		// 人工处理（blocked）：只有直接派发会话显式重新验收、且等人工的步骤/原因与落盘凭据、
		// 实际发问步骤一致才解除；等决策/坏批次/缺树核对/旧日志无步骤依据都不走这条路。
		if (options.manualReaccept === true && waiting.by === 'user' && waiting.action === 'decide') {
			const manual = task.closingPending?.manual;
			if (!manual?.step) return null;
			if (!steps.some((candidate) => candidate.name === manual.step)) return null;
			if ((manual.reason ?? '') !== (waiting.reason ?? '')) return null;
			if ((await lastClosingStep(task.id)) !== manual.step) return null;
			return { kind: 'manual', step: manual.step };
		}
		return null;
	}
	// manual 已落盘、waiting 还没写成（closing 中途断点）：直接派发会话显式重验可以授权解除；
	// 步骤依据必须有效，绝不凭调用方的空 options 解除。
	if (task.status === 'running' && !waiting && options.manualReaccept === true) {
		const manual = task.closingPending?.manual;
		if (!manual?.step) return null;
		if (!steps.some((candidate) => candidate.name === manual.step)) return null;
		return { kind: 'manual', step: manual.step };
	}
	return null;
}

/** 事实不清时保树安全等待：不派工、不合并、不删树，交给主脑人工核对。 */
async function waitForManualReview(task: Task, message: string): Promise<Task> {
	const waiting = await transition(
		task.id,
		'waiting',
		{
			waitingFor: { by: 'main', action: 'decide', reason: clip(message, 200) },
			error: clip(message, 500),
		},
		Date.now(),
		{ reason: clip(message, 300) },
	);
	emitTask(waiting, 'waiting');
	return waiting;
}

/** 人工凭据已落盘但 waiting 还没写成：先补回同一人工等待（不执行任何步骤，不丢 manual/picks）。 */
async function restoreManualWaiting(task: Task, manual: NonNullable<ClosingPending['manual']>): Promise<Task> {
	const reason = manual.reason ?? '';
	if ((await lastClosingStep(task.id)) !== manual.step) {
		task = await transition(task.id, 'closing', {}, Date.now(), { ref: 'closing-blocked', stage: manual.step });
	}
	const blocked = await transition(
		task.id,
		'waiting',
		{
			waitingFor: {
				by: 'user',
				action: 'decide',
				...(reason ? { reason: clip(reason, 200) } : {}),
			},
			...(reason ? { error: clip(reason, 300) } : {}),
		},
		Date.now(),
		reason ? { reason: clip(reason, 300) } : {},
	);
	emitTask(blocked, 'waiting');
	return blocked;
}

/** 恢复一个已落盘的收尾委托：复用指定子任务，未解除绝不重派/合并/删树。 */
async function recoverClosingDelegation(
	task: Task,
	delegation: NonNullable<ClosingPending['delegation']>,
	steps: readonly ClosingStep[],
): Promise<{ action: 'resolved' } | { action: 'waiting'; task: Task }> {
	const stepOk = steps.some((candidate) => candidate.name === delegation.step);
	if (!stepOk) {
		return {
			action: 'waiting',
			task: await waitForManualReview(
				task,
				`收尾委托恢复需要人工核对：步骤 ${delegation.step || '（空）'} 不在当前收尾步骤表里；worktree 保留，不重复派发也不继续合并/删树`,
			),
		};
	}
	if (!delegation.childTaskId) {
		return {
			action: 'waiting',
			task: await waitForManualReview(
				task,
				`收尾委托恢复需要人工核对：步骤 ${delegation.step} 的委托已发起但没落盘子任务 id，无法确认是否已派工；worktree 保留，不重复派发也不继续合并/删树`,
			),
		};
	}
	const child = await getTask(delegation.childTaskId);
	if (!child || child.parent.taskId !== task.id) {
		return {
			action: 'waiting',
			task: await waitForManualReview(
				task,
				`收尾委托恢复需要人工核对：步骤 ${delegation.step} 关联的子任务 ${delegation.childTaskId} 不存在或不属于本任务；worktree 保留，不重复派发也不继续合并/删树`,
			),
		};
	}
	if (child.status === 'done') return { action: 'resolved' };
	if (child.status === 'failed' || child.status === 'cancelled') {
		return {
			action: 'waiting',
			task: await waitForManualReview(
				task,
				`收尾委托恢复需要人工核对：步骤 ${delegation.step} 的子任务 ${child.id} 已 ${child.status}，不能确认解除；worktree 保留，不重复派发也不继续合并/删树`,
			),
		};
	}
	const waiting = await transition(task.id, 'waiting', {
		waitingFor: { by: 'worker', action: 'decide', ref: child.id, reason: `closing:${delegation.step}` },
	});
	emitTask(waiting, 'waiting');
	return { action: 'waiting', task: waiting };
}

/**
 * 跑收尾。幂等：已在 done 直接返回；从游标处接着跑（重启也成立）。
 *
 * `steps` 由调用方给——生产用 `DEFAULT_CLOSING_STEPS`，检查用假步骤证明机制不是 merge 形状。
 */
const activeClosing = new Map<string, Promise<Task>>();

/** 同一任务的收尾单飞：重入（重复验收/并发恢复）共用同一次推进，不重复跑副作用/落账。 */
export function runClosing(taskId: string, options: Partial<ClosingOptions> = {}): Promise<Task> {
	const running = activeClosing.get(taskId);
	if (running) return running;
	let promise: Promise<Task>;
	promise = runClosingOnce(taskId, options).finally(() => {
		if (activeClosing.get(taskId) === promise) activeClosing.delete(taskId);
	});
	activeClosing.set(taskId, promise);
	return promise;
}

async function runClosingOnce(taskId: string, options: Partial<ClosingOptions> = {}): Promise<Task> {
	const baseSteps = options.steps ?? stepsProvider();
	if (!baseSteps.length) throw hubError('E_ARGS', '收尾步骤不能为空');
	let task = await getTask(taskId);
	if (!task) throw hubError('E_NOT_FOUND', `任务不存在：${taskId}`);
	if (task.status === 'done') return task;
	// 收尾中正在等：解除必须有可核对的证据（匹配的决策批次/指定子任务完成验收/显式人工重验 + 有效步骤）。
	// 重复验收、错子、未验、未解除重启等只能保持等待，不能清等待/跑步骤/归档/落经验。
	const closingWait = inClosing(task) && task.status === 'waiting';
	const interruptedManualPrefix = inClosing(task) && task.status === 'running' && !task.waitingFor;
	const release =
		closingWait || interruptedManualPrefix ? await resolveClosingRelease(task, baseSteps, options) : null;
	if (closingWait && !release) return task;
	// 人工凭据已落盘但等待还没写成：没有直接派发会话的显式重验授权时，先补回同一人工等待。
	// manual 必须跨每个持久化断点有效，不能因为后面两条事件还没写就去合并/删树。
	if (interruptedManualPrefix && !release && task.closingPending?.manual?.step) {
		const manual = task.closingPending.manual;
		if (!baseSteps.some((candidate) => candidate.name === manual.step)) {
			return waitForManualReview(
				task,
				`收尾人工等待恢复需要人工核对：步骤 ${manual.step} 不在当前收尾步骤表里；worktree 保留，不自动继续收尾`,
			);
		}
		// 未获授权：补回 waiting(user,decide)，保留 manual/picks/delegation 原样。
		return restoreManualWaiting(task, manual);
	}
	let steps = baseSteps;
	// git 开发任务的 merge 是单独的合并步骤，不在 accept 时自动合。
	// 只在生产默认步骤表上生效；检查/测试显式注入的步骤表就是它自己的流程，
	// 不能因为任务字段被悄悄裁掉。
	const usingDefaultSteps = !options.steps && baseSteps === DEFAULT_CLOSING_STEPS;
	// 恢复守卫看的是「默认步骤表本身」（显式传入 DEFAULT_CLOSING_STEPS 也算），在 develop 过滤之前记下。
	const defaultPipeline = baseSteps === DEFAULT_CLOSING_STEPS;
	// 真实中断恢复的入口判据必须在本次 transition 之前取：调用进来时已经是 closing+运行中+没在等谁，
	// 才是 reconcile 接手的中断现场；普通首次 accept（reported→closing）或等待后恢复都不算。
	const interruptedClosingRecovery = inClosing(task) && task.status === 'running' && !task.waitingFor;
	// P1：收尾游标不再落盘（`closing` 只是布尔标记），游标是**本次调用内的局部量**：
	// 重启 / 等答案后的恢复都从头重跑——步骤按约定必须幂等（下面重试注释同一条理由）。
	// 但跨批次/跨重启还没消费的步骤选择必须留住：例如 merge 答了 abandon/manual 后 verify 又失败
	// 挂新卡，下次只答 verify 时必须仍按 merge 的原选择走，绝不能默认放行合并/删树。
	let pending = normalizeClosingPending(task);
	let pendingChanged = false;
	// 委托已落盘、父等待还没写成（closing 中途断点）：先按落盘的指定子任务恢复/复用；
	// 未解除前保持等待，绝不再次派发同树子任务，也不继续合并/删树。
	if (inClosing(task) && task.status === 'running' && !task.waitingFor && !release && pending.delegation) {
		const recovered = await recoverClosingDelegation(task, pending.delegation, baseSteps);
		if (recovered.action === 'waiting') return recovered.task;
		// 子任务已验收完成：清掉这次委托关联再按幂等流程继续。
		pending = makeClosingPending(pending.picks, pending.manual, pending.mergeRequired, null);
		pendingChanged = true;
	}
	if (release?.kind === 'decision') {
		const pick = {
			optionIds: [...release.answer.optionIds],
			...(release.answer.text ? { text: release.answer.text } : {}),
			batchId: release.batchId,
		};
		const previous = pending.picks[release.step];
		if (!previous || closingPendingKey(makeClosingPending({ [release.step]: previous })) !== closingPendingKey(makeClosingPending({ [release.step]: pick }))) {
			pending = makeClosingPending(
				{ ...pending.picks, [release.step]: pick },
				pending.manual,
				pending.mergeRequired,
				pending.delegation,
			);
			pendingChanged = true;
		}
	}
	if (release?.kind === 'worker') {
		const delegation = pending.delegation;
		if (
			delegation &&
			delegation.step === release.step &&
			delegation.childTaskId === task.waitingFor?.ref
		) {
			pending = makeClosingPending(pending.picks, pending.manual, pending.mergeRequired, null);
			pendingChanged = true;
		}
	}
	// develop 任务只有在「确实欠 merge」时才保留 merge 步骤，绝不能凭调用方带了任意
	// `options.answer` 就开启合并（verify 的 retry 也可能带 answer；否则 verify 通过后会误合并/删树）：
	//  ① 等子任务委托解除（`waitingFor.reason = 'closing:merge'`）：子任务交卷后要重跑 mergeStep；
	//  ② 已确认绑定到 merge 的决策答复/人工重验/旧任务（release.step='merge'）；
	//  ③ 持久化的未消费 merge 选择 / 人工标记 / 上一次合法 merge 欠账。
	// 绑定到 verify 等其他步骤的答复（含 retry）只解除那一步，不把 merge 放回来。
	const mergeDebt = String(task.waitingFor?.reason ?? '') === 'closing:merge';
	const decisionMergeDebt = release?.kind === 'decision' && release.step === 'merge';
	const manualMergeDebt = release?.kind === 'manual' && release.step === 'merge';
	const pendingMergeDebt =
		Boolean(pending.picks.merge) || pending.manual?.step === 'merge' || pending.mergeRequired === true;
	if (usingDefaultSteps && task.delivery === 'git' && task.stage === 'develop') {
		if (!mergeDebt && !decisionMergeDebt && !manualMergeDebt && !pendingMergeDebt) {
			steps = steps.filter((step) => step.name !== 'merge');
		} else if (pending.mergeRequired !== true) {
			pending = makeClosingPending(pending.picks, pending.manual, true, pending.delegation);
			pendingChanged = true;
		}
	}
	if (pendingChanged) task = await persistClosingPending(task, pending);
	// reported 是正常入口；迁移期的 legacy-exhausted（预算烧完但稿子在手上）也能直接验收。
	const history = { by: options.historyBy ?? ('system' as const), reason: options.historyReason };
	// 等答案 / 等子任务 / legacy-exhausted 的收尾恢复路径：先回 running（resumed），再进流水线。
	// legacy-exhausted 的欠账记在 waitingFor 里，resume 会把它清掉：先记下「能不能直接验收」，
	// 否则迁移期的预算任务 resume 后就再也进不了收尾（旧模型里 exhausted 能直接 accept）。
	const acceptableAfterResume = awaitsAcceptance(task);
	if (task.status === 'waiting') {
		task = await transition(task.id, 'running', task.error ? { error: null } : {}, Date.now(), { by: 'system', ref: 'closing-resume' });
		emitTask(task, 'resumed');
	}
	if (release?.kind === 'manual') {
		// 人工等待已获显式重新验收授权（含 manual 已落盘但 waiting 还没写的中断前缀）：
		// 清掉步骤选择与人工标记，只重跑对应步骤（verify/merge 正常重验）。
		const picks = { ...pending.picks };
		delete picks[release.step];
		pending = makeClosingPending(picks, null, pending.mergeRequired, pending.delegation);
		task = await persistClosingPending(task, pending);
	}
	// 等验收的欠账（`reported` = 等直接派发会话验收）能直接进收尾：问 fold 的 `accept`，不列状态字面量。
	if (awaitsAcceptance(task) || acceptableAfterResume) {
		task = await transition(task.id, 'closing', {}, undefined, history);
		emitTask(task, 'closing');
	}
	if (!inClosing(task)) throw hubError('E_STATE', `任务在 ${task.status}，不能在收尾`);

	// 收尾重启恢复（it-0431）：默认流水线里 worktree 不可用时，先安全停住，不能盲跳也不能误判 failed。
	// 跳过 freeze/verify/evidence/merge/remove 必须同时满足：
	//   1) 调用进来时本来就是 closing+running+无等待（真实中断恢复入口，不是首次验收）；
	//   2) 证据一致：registry removed 且目录确实不在（矛盾/仅目录缺失都不算）；
	//   3) git 事实：分支真实存在且已合进主工作区 HEAD；
	//   4) 本任务事件日志里对每个将要跳过的步骤都有落盘的完成凭据。
	// 其余一律转 waiting(main,decide) 人工核对；不猜成功、不落 failed、不丢等待、不绕过验收。
	if (defaultPipeline && task.worktreeId) {
		const fact = await worktreeRecoveryFact(task.worktreeId);
		const treeAvailable = fact.known && fact.state !== 'removed' && fact.pathExists;
		if (!treeAvailable) {
			const skipNames = steps.filter((step) => SKIPPED_WHEN_REMOVED_AND_MERGED.has(step.name)).map((step) => step.name);
			const completed = await completedClosingSteps(task.id);
			const missingSteps = skipNames.filter((name) => !completed.has(name));
			const explicitRemoved = fact.known && fact.state === 'removed' && fact.removedBy === 'explicit';
			const consistentRemoved = explicitRemoved && !fact.pathExists;
			let why: string | null = null;
			if (!fact.known) {
				why = `worktree ${task.worktreeId} 在注册表里找不到记录`;
			} else if (fact.state === 'removed' && fact.pathExists) {
				why = `worktree ${task.worktreeId} 证据矛盾（registry=removed 但目录仍存在）`;
			} else if (!consistentRemoved) {
				why =
					fact.state === 'removed'
						? `worktree ${task.worktreeId} 仅目录不存在，注册表 removedBy=${fact.removedBy ?? '缺失'} 不是显式移除凭据`
						: `worktree ${task.worktreeId} 仅目录不存在但注册表状态为 ${fact.state ?? '未知'}（未确认由本任务收尾移除）`;
			} else if (!interruptedClosingRecovery) {
				why = `worktree ${task.worktreeId} 已移除，但本次不是中断恢复入口（首次验收/普通执行不能跳过收尾步骤）`;
			} else if (!fact.merged) {
				why = `worktree ${task.worktreeId} 已移除，但${fact.detail}`;
			} else if (missingSteps.length) {
				why = `worktree ${task.worktreeId} 已移除且分支已合并，但缺少本任务已完成步骤凭据：${missingSteps.join('、')}`;
			}
			if (why) {
				const message = `收尾恢复需要人工核对：${why}；请确认合并与归档结果后再处理`;
				const waiting = await transition(
					task.id,
					'waiting',
					{
						waitingFor: { by: 'main', action: 'decide', reason: clip(message, 200) },
						error: clip(message, 500),
					},
					Date.now(),
					{ reason: clip(message, 300) },
				);
				emitTask(waiting, 'waiting');
				return waiting;
			}
			steps = steps.filter((step) => !SKIPPED_WHEN_REMOVED_AND_MERGED.has(step.name));
		}
	}

	/** 本次调用的游标（不落盘；见上）。 */
	const cursor: { step: string; retries: number } = { step: steps[0].name, retries: 0 };
	/** 本次调用内的交接数据：跨步骤累积，重启即丢（步骤按幂等约定可重跑）。 */
	const handoff: Record<string, unknown> = {};
	for (;;) {
		const index = steps.findIndex((step) => step.name === cursor.step);

		// `done` 是游标的终点（不是步骤名）；步骤名不认识（旧版本步骤表）→ 从头重跑，步骤按约定必须幂等。
		if (cursor.step === 'done') break;
		if (index === -1) {
			cursor.step = steps[0].name;
			cursor.retries = 0;
			continue;
		}

		const step = steps[index];
		// P1：交接数据是**本次调用内**的内存量（不落盘），但要跨步骤累积：
		// setData 写进去的字段下一步能读到（旧模型靠 task.closing.data 落盘实现同一件事）。
		const data = handoff;
		const stepPick = pending.picks[step.name];
		const stepAnswer = stepPick
			? { optionIds: [...stepPick.optionIds], ...(stepPick.text ? { text: stepPick.text } : {}) }
			: undefined;
		const ctx: ClosingContext = {
			task,
			step: step.name,
			data,
			...(stepAnswer ? { answer: stepAnswer } : {}),
			async setData(patch) {
				Object.assign(data, patch);
			},
		};

		let outcome: StepOutcome;
		try {
			outcome = await step.run(ctx);
		} catch (error) {
			// 抛异常（git 失败、目录没了）和 `failed` 走同一条重试路：绕过游标重试会让
			// 一次临时故障直接卡死收尾，只能靠人改磁盘。
			const message = error instanceof Error ? error.message : String(error);
			process.stderr.write(`[hub] 收尾步骤 ${step.name} 抛错（${task.id}）：${message}\n`);
			outcome = { kind: 'failed', error: clip(message, 300), retryable: true };
		}
		// 人工处理（blocked）：删除该步的选择（人工已消费，重验不能再自动套用 manual），
		// 落盘步骤依据与原因，再进 waiting(user,decide)。没有凭据的旧等待不会因此被放行。
		if (outcome.kind === 'blocked') {
			const picks = { ...pending.picks };
			delete picks[step.name];
			pending = makeClosingPending(
				picks,
				{ step: step.name, reason: clip(outcome.reason, 200) },
				pending.mergeRequired,
				pending.delegation,
			);
			task = await persistClosingPending(task, pending);
			task = await transition(task.id, 'closing', {}, Date.now(), { ref: 'closing-blocked', stage: step.name });
			const blocked = await transition(
				task.id,
				'waiting',
				{ waitingFor: { by: 'user', action: 'decide', reason: clip(outcome.reason, 200) }, error: clip(outcome.reason, 300) },
				Date.now(),
				{ reason: clip(outcome.reason, 300) },
			);
			emitTask(blocked, 'waiting');
			return blocked;
		}
		// 步骤已经跑过：消费该步选择，防止历史答案套到以后的新问题上；
		// 唯一例外是 done + abandon（放弃/跳过是安全承诺：重启重跑时仍必须保持不合并/不执行）。
		if (Object.hasOwn(pending.picks, step.name)) {
			const picked = pending.picks[step.name]!;
			const keepPick = outcome.kind === 'done' && picked.optionIds.includes('abandon');
			if (!keepPick) {
				const picks = { ...pending.picks };
				delete picks[step.name];
				pending = makeClosingPending(picks, pending.manual, pending.mergeRequired, pending.delegation);
				task = await persistClosingPending(task, pending);
			}
		}
		if (outcome.kind === 'done') {
			// 步骤自己交回来的 data（如 mergeStep 的 mergeCommit）也要进 handoff：
			// 下一步（remove）靠它判断「合过才删」——旧模型靠 closing.data 落盘实现同一件事。
			if (outcome.data && typeof outcome.data === 'object') Object.assign(handoff, outcome.data);
			// 落盘的步骤完成凭据：只在真正跳过会用到的默认步骤名上记，供中断恢复核对；
			// ref 专用前缀不会与旧迁移的 closing ref 混淆，等价于「每步一条 closing」模型。
			// remove 只在真的删了树（data.remove === 'removed'）时记——kept 不是「树已移除」凭据。
			const removeCredential =
				step.name !== 'remove' || (outcome.data as { remove?: unknown } | undefined)?.remove === 'removed';
			if (SKIPPED_WHEN_REMOVED_AND_MERGED.has(step.name) && removeCredential) {
				task = await transition(task.id, 'closing', {}, Date.now(), { ref: stepDoneRef(step.name) });
			}
			cursor.step = nextStepName(steps, step.name);
			cursor.retries = 0;
			continue;
		}

		if (outcome.kind === 'failed') {
			const retries = cursor.retries + 1;
			if (outcome.retryable !== false && retries <= MAX_STEP_RETRIES) {
				cursor.retries = retries;
				continue;
			}
			const failed = await transition(task.id, 'failed', { error: clip(outcome.error, 500) });
			emitTask(failed, 'failed');
			return failed;
		}

		if (outcome.kind === 'needs-decision') {
			const { registry } = deps();
			const asked = await askBatch(
				{
					to: 'parent',
					questions: [
						{
							question: clip(outcome.question, 300),
							...(outcome.details ? { details: outcome.details } : {}),
							options: outcome.options,
						},
					],
				},
				{
					sessionId: task.sessionId ?? `task-${task.id}`,
					taskId: task.id,
					agent: task.agent,
					depth: task.depth,
					parentSessionId: task.parent.sessionId,
				},
			);
			// 把「实际发问步骤」落成一条 closing 事件，紧挨着等待事件：恢复时按 (
			// waitingFor.ref 批次, 最后一条 closing.stage 步骤) 绑定，答案只回交这一步。
			task = await transition(task.id, 'closing', {}, Date.now(), { stage: step.name });
			const waiting = await transition(task.id, 'waiting', {
				waitingFor: { by: 'main', action: 'answer', ref: asked.batchId },
			});
			emitTask(waiting, 'waiting');
			return waiting;
		}

		// needs-worker：委托出去，父任务等它交卷后重跑同一步。
		const delegate = options.delegate ?? delegateProvider;
		if (!delegate) {
			const failed = await transition(task.id, 'failed', { error: '收尾需要执行者，但没有可用的委托入口' });
			emitTask(failed, 'failed');
			return failed;
		}
		// 未解除的旧委托不能重派（正常入口已在开头恢复/解除；这里只做最后一道安全闸）。
		if (pending.delegation) {
			return waitForManualReview(
				task,
				`收尾委托 ${pending.delegation.step} 尚未解除（关联子任务 ${pending.delegation.childTaskId ?? '未落盘'}）：不能再次派发、合并或删树；worktree 保留待人工核对`,
			);
		}
		const delegationId = `d-${randomUUID()}`;
		// 先落盘本次委托标识与步骤，再创建子任务：即使创建过程中断，恢复端也能知道「已经派过/可能派过」，
		// 而不是直接再派一个同树写任务。
		pending = makeClosingPending(pending.picks, pending.manual, pending.mergeRequired, {
			step: step.name,
			id: delegationId,
			childTaskId: null,
		});
		task = await persistClosingPending(task, pending);
		let recordedChildId: string | null = null;
		const recordChild = async (childTaskId: string): Promise<void> => {
			const id = String(childTaskId ?? '').trim();
			if (!id) throw hubError('E_STATE', '收尾委托没有返回子任务 id');
			if (recordedChildId === id && pending.delegation?.childTaskId === id) return;
			// 重新读当前视图再 patch：生产路径在子任务发首条 prompt 之前走到这里。
			const latest = (await getTask(task.id)) ?? task;
			pending = makeClosingPending(pending.picks, pending.manual, pending.mergeRequired, {
				step: step.name,
				id: delegationId,
				childTaskId: id,
			});
			task = await persistClosingPending(latest, pending);
			recordedChildId = id;
		};
		const child = await delegate({
			task,
			step: step.name,
			goal: outcome.goal,
			agent: outcome.agent,
			delegationId,
			onSpawned: recordChild,
		});
		if (!recordedChildId) {
			await recordChild(child.taskId);
		} else if (recordedChildId !== child.taskId) {
			return waitForManualReview(
				task,
				`收尾委托恢复需要人工核对：已落盘子任务 ${recordedChildId} 与委派返回 ${child.taskId} 不一致；worktree 保留，不重复派发也不继续合并/删树`,
			);
		}
		const waiting = await transition(task.id, 'waiting', {
			// reason 记「欠哪一步」：子任务交卷后父任务恢复收尾，得知道要重跑的是哪一步。
			waitingFor: { by: 'worker', action: 'decide', ref: child.taskId, reason: `closing:${step.name}` },
		});
		emitTask(waiting, 'waiting');
		return waiting;
	}

	const done = await transition(task.id, 'done', {}, undefined, history);
	emitTask(done, 'done');
	return done;
}
