/**
 * 主脑侧的中枢工具（S2：计划 / 派活 / 发话 / 验收 / 取消）。
 *
 * 为什么单独一个文件：`custom-tools.ts` 已经在管凭据、报告、搜索四类工具，
 * 中枢工具的增长速度会比它们快；定义留在同一个注册表里（`CUSTOM_TOOL_META`），
 * 执行器分开放，注册表 / Agent 页 / 预览仍然只有一份 schema。
 *
 * 这里只做「参数 → 中枢调用」的翻译：身份校验（是不是主脑、任务是不是它派的）
 * 在 `server/hub/util.ts` 里也有一份，工具层先挡一次，错误信息更贴近模型。
 */

import { Type } from 'typebox';
import { answerDecisions, askDecisions, forwardDecisions, renderRoster, renderStatus, roster } from './hub/decisions-flow.ts';
import { readMemoryBrief, writeMemoryDoc } from './hub/memory.ts';
import { cancelTask, orphanNote, orphanOf, pauseTask, reportTask, resolveSpawnBinding, sayToTask, sendToTask, spawnTask } from './hub/spawn.ts';
import type { PauseResult, SpawnResult } from './hub/spawn.ts';
import { acceptTask, rejectTask } from './hub/accept.ts';
import { budgetTask } from './hub/budget.ts';
import { deps } from './hub/contracts.ts';
import { MEMORY_INTEGRATION_CALLER_SESSION } from './hub/memory-integration.ts';
import { isStoppedStatus } from './hub/plan-derive.ts';
import { blockedStepHints, hintFactOf } from './hub/plan-hints.ts';
import { closePlan, createPlan, getPlan, listPlans, planTaskFacts, updatePlan } from './hub/plan-store.ts';
import type { HubPlan, PlanClosedBy, PlanView } from './hub/plan-store.ts';
import { planDivergence } from './hub/reconcile.ts';
import { getTask, listTasks, taskForSession } from './hub/task-store.ts';
import type { Task } from './hub/task-store.ts';
import type { ToolMeta } from './tool-types.ts';

/** 工具执行需要的会话事实；`CustomToolHost` 结构上满足它。 */
export interface HubToolHost {
	sessionId: string;
	cardKind?: string;
	taskId?: string;
	workspaceId?: string;
	/** 派活者身份：写进 task.parent，父会话不在内存时叫醒要用。 */
	agentId?: string;
	domain?: string;
}

const SPAWN_GUIDELINES = [
	'hub_spawn 之前先用 hub_roster 确认现有岗位里没有更合适的（看 description / domain），没有再从 base fork；fork 太便宜，会很快长出一堆没人认识的岗位。',
	'hub_spawn 的 goal 要写清「做什么 + 验收标准」：worker 只看得到这一段，不会自动继承你脑子里的上下文。',
	'hub_spawn 派代码类任务时让 worker 在 worktree 里跑（默认有写工具就会开）；不要向 worker 转述凭据，它有自己的 cred_list / cred_use。',
	'hub_spawn 默认继承你自己的工作区；目标在已注册的子工作区时，先查 runtime/workspaces.json 拿到 workspaceId 再显式传入，不要因为目标路径在子目录就默认落到父目录的 shared。',
	'hub_spawn 一个任务只做一件事：需要并行的拆成多个任务，别把三件事塞进一个 goal。',
	'hub_spawn 的返回里带 isolation：mode=worktree 才是真隔离；mode=shared 表示这个工作区不是 git，写任务只能一个一个来（后到的会排队，不会报错）。',
	'hub_spawn 返回 isolation.mode=shared 而你想并行时：先 hub_ask 问用户要不要把这个目录纳入 git，同意了再派一个执行者去建仓库，收到它的 hub_report 之后再派并行任务；不要自己 git init。',
	'hub_spawn 的 allowShared 不要用来绕过隔离：两个写任务改同一棵树，后收尾的会覆盖前一个，而且两份 report 都会写成功。',
	'hub_spawn 的 git 交付走五步：派活 → 开发（worktree + 测试 + commit）→ 验收 → 合并（push + PR + 合并执行者 + base 验证）→ 清理。非 git 交付走四步：派活 → 开发 → 验收 → 清理，没有合并/PR。',
	'hub_spawn 派 git 开发任务时传 delivery:\'git\' 和 stage:\'develop\'，并显式传 workspaceId；不要让它在非 git 工作区静默退成 shared。合并任务用 delivery:\'git\' + stage:\'merge\'（在 base 共享目录跑，不再开 worktree），清理任务用 stage:\'cleanup\'。',
	'hub_spawn 的合并冲突回退：merge 任务应 report blocked 且不动 base；主脑先把 develop step 重开为 running，再 hub_spawn({delivery:\'git\', stage:\'develop\', intoWorktree:<原开发树>, planId, stepId:\'develop\'}) 派冲突任务，验收后再重试 merge。',
	'hub_spawn 必须带 planId + stepId：不带 planId 报 E_PLAN_REQUIRED（报文列最近 3 个 active 计划），带了 planId 缺 stepId 报 E_PLAN_STEP_REQUIRED（列该计划所有未终态步骤）。运行期不再自动建计划、也不默认绑第一个步骤——缺什么就按报文补齐，别猜。',
	'hub_spawn 的卡忙（同一张卡已有活班次，单卡恒 1）一律报 E_LIMIT_AGENT-BUSY，报文给三条出路：fork 一张临时卡（`fork:{from:<那张卡>}`，最后一个任务收尾时记忆自动合并回父卡并 retired）/ queue:true 显式排队 / hub_roster 换一张已有卡。工作区写锁忙是另一回事：那种排队仍然自动发生，不报错。',
	'hub_spawn 的 fork.from 可以是任意已有卡：非 base 的 fork 出**临时卡**（ephemeral，fork 深度限 1，最后一个任务收尾——done 或 cancelled 都算——自动把记忆 append 回父卡并 retired）；description 必填（为什么 fork、只做哪一件事）。首次用 fork 前先 hub_roster，退役卡（retired）不能派活，去它的父卡。',
];

const SAY_GUIDELINES = [
	'hub_say 是给派活者的非阻塞进度：发现、结论、踩到的坑。它不改任务状态、不写记忆；收尾还是要 hub_report。',
	'hub_say 默认不叫醒派活者（notify=later）：消息进收件箱，等它下一次说话时一起带上。只有真的需要它现在就知道才用 notify=now，每个任务最多 5 次。',
	'hub_say 每 2 分钟最多一条：窗口内的新内容会合并进同一条（保留最新 + 计数），不要为了绕过限频反复调用。',
	'hub_say 的 text 控制在 500 字内；要指路就带 evidence（file / cmd / url / session），别把整段输出粘进来。',
];

const ASK_GUIDELINES = [
	'hub_ask 是交棒，不是阻塞：发出去本轮就结束（后续工具一律被拒），答案回来会开新一轮。一次把要问的问清楚。',
	'hub_ask 一次最多 4 题，且每题必须互相独立；有依赖的（先选 A/B，再定 A 的细节）要分两次问，否则答案会互相矛盾。',
	'hub_ask 能自己决定的技术细节自己定，不要问；只有「需要授权」或「用户偏好」才上行。问的时候给出你倾向的默认选项。',
	'hub_ask 不填 expiresAt 就一直等（等待期间不计时）；填了就必须同时给 defaultOptionId，否则过期只会标 stale，等于白问。',
	'hub_ask 的 details 是给人和派活者看的背景（可选），不要把密钥或整段日志塞进去。',
];

const ANSWER_GUIDELINES = [
	'hub_answer 只能答 to 指向你的决策；问用户的那类只能 hub_forward，不能代答。',
	'hub_answer 的 text 是补充约束（和选项一起用时以文字为准），不是装饰：写清范围、例外、验收标准。',
	'hub_answer 要么选一个选项、要么写一句话；两个都不给就等于空回答，要跳过请显式 defer:true。',
	'hub_answer 答完就是最终答案：同一批只 resume 一次，之后不能再改；不确定就 defer，不要猜。',
];

const FORWARD_GUIDELINES = [
	'hub_forward 用于「我答不了」：原样上浮给派活者或用户，保留 requestId，不换 id、不改写问题。',
	'hub_forward 可以用 note 补充上下文、可以收窄选项（去掉明显不可行的），但绝不能新增选项。',
	'hub_forward 之前先确认自己是不是真答不了：技术细节、命名、实现取舍由你决定，不要把球踢给用户。',
];

const SEND_GUIDELINES = [
	'hub_send 只给自己派出的班次发话；任务结束后不能续写，要接着干就新开一个任务（hub_spawn）。',
	'hub_send 在班次生成中时排队（followUp），不会打断当前轮。',
];

const CANCEL_GUIDELINES = [
	'hub_cancel 取消是不可逆的：任务落 cancelled，班次会话保留可看，但不能再 hub_report。',
	'hub_cancel 用于派错了（岗位不对、目标写错）：先取消再重派，不要用 hub_send 硬掰。',
	'hub_cancel 会级联取消它派生出来的子计划里的活（queued/running/waiting/blocked/exhausted/paused）；reported 不动，子计划也不自动 close。',
];

const PAUSE_GUIDELINES = [
	'hub_pause 是安全点冻结：不 abort 正在进行的调用，等这一轮自然结束再停（中断会留下半截产物）。',
	'hub_pause 只接受 running；queued 还没起会话，要放弃用 hub_cancel；paused 上再调是幂等（不报错）。',
	'hub_pause 冻结后会话与模型上下文都还在，恢复用 hub_send，断点摘要由系统自动带上，不用手写前情。',
	'hub_pause 冻结会腾出并发额度（可以派别的活），但班次仍是 live：同一个活不要再派一次。',
];

const hubSpawnMeta = {
	name: 'hub_spawn',
	label: 'Delegate a task to a worker agent',
	description:
		'Spawn a worker agent session for one task. fork creates a temporary card (from base or any existing card): it merges its memory back to the parent card and retires when its last task settles. Returns a taskId and sessionId immediately; the worker runs in the background.',
	promptSnippet: 'spawn a worker agent session for one task',
	promptGuidelines: SPAWN_GUIDELINES,
	parameters: Type.Object({
		goal: Type.String({ description: 'What to do and how it will be judged; the worker sees only this.' }),
		title: Type.Optional(Type.String({ description: 'One-line label for the Hub task list.' })),
		agent: Type.Optional(Type.String({ description: 'Existing agent card id. Mutually exclusive with fork.' })),
		fork: Type.Optional(
			Type.Object({
				from: Type.Optional(
					Type.String({
						description:
							"Any existing card id to fork from (default 'base'). Non-base forks create a temporary card: ephemeral, fork depth 1, memory merged back to the parent and retired after its last task settles.",
					}),
				),
				name: Type.String({ description: 'Slug for the new agent id (agent-<name>).' }),
				domain: Type.String({ description: 'Short domain label, e.g. ci, docs, frontend.' }),
				description: Type.String({
					description:
						'Required. Why this fork exists and the one thing it does; it becomes the roster line and is carried into the parent card memory when it retires.',
				}),
				prompt: Type.String({ description: 'Role instructions appended to the new agent system prompt.' }),
			}),
		),
		worktree: Type.Optional(
			Type.Boolean({ description: 'Run in an isolated git worktree. Default: on when the card has write tools.' }),
		),
		intoWorktree: Type.Optional(
			Type.String({
				description:
					'Reuse an existing develop worktree instead of creating a new one: conflict fallback resolves the conflict in the original worktree. Only valid with stage:develop; omit it and a new worktree is created.',
			}),
		),
		workspaceId: Type.Optional(
			Type.String({
				description:
					'Target workspace id (e.g. turn-pi). Default: same workspace as you. If the target is a registered git sub-workspace, pass its id explicitly; otherwise a write task may fall back to shared. Must not be read-only.',
			}),
		),
		delivery: Type.Optional(
			Type.Union([Type.Literal('git'), Type.Literal('shared')], {
				description:
					'git = worktree develop + PR/merge; shared = non-git serial directory. Default: inferred from workspace and stage.',
			}),
		),
		stage: Type.Optional(
			Type.Union([Type.Literal('develop'), Type.Literal('merge'), Type.Literal('cleanup')], {
				description:
					'develop = code + tests + commit in worktree; merge = push/PR/merge in base; cleanup = remove worktree/branches.',
			}),
		),
		planId: Type.Optional(
			Type.String({
				description:
					'Plan id (p-...). Required: without it the spawn fails with E_PLAN_REQUIRED listing the last 3 active plans (no plan is created for you). Must be active and not closed.',
			}),
		),
		stepId: Type.Optional(
			Type.String({
				description:
					'Plan step id. Required together with planId: with planId but no stepId the spawn fails with E_PLAN_STEP_REQUIRED listing every non-terminal step. Nothing is auto-bound.',
			}),
		),
		queue: Type.Optional(
			Type.Boolean({
				description:
					'Queue instead of failing when the card is busy (single card = 1 running task). Default false: E_LIMIT_AGENT-BUSY with the three ways out (fork / queue:true / another card).',
			}),
		),
		allowShared: Type.Optional(
			Type.Boolean({
				description:
					'Allow a write task to run without isolation while another writer runs in the same directory. Off by default; only with explicit user consent.',
			}),
		),
		budget: Type.Optional(
			Type.Object({
				maxMs: Type.Optional(Type.Number({ description: 'Wall-clock budget in milliseconds.' })),
				maxTokens: Type.Optional(Type.Number({ description: 'Soft token budget; checked between turns.' })),
			}),
		),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const PLAN_GUIDELINES = [
	'hub_plan 是计划的唯一写入口，只有主脑能调；hub_spawn / hub_accept / hub_reject / hub_cancel / closing 都不会自动改计划。',
	'hub_plan 的步骤归属只由 hub_spawn plan=… step=… 写在任务侧（task.planId / task.stepId）；计划侧不存 taskIds，也没有「事后绑 taskId」这条路（传 taskId 报 E_PLAN_TASK）。步骤的 running / done 由判断 + 任务事实算出来，不用也不能手写（传 status 报 E_PLAN_DERIVED）。',
	'hub_plan 的 git 计划是五步：dispatch → develop → accept → merge → cleanup；shared 计划是四步：dispatch → develop → accept → cleanup。PR 属于 merge 步骤，不单独拆一步。',
	'hub_plan 的 planId / stepId 绑定只由 hub_spawn 做校验和任务追溯，不会替你写计划；工具结果里的提醒不是可选项。',
	'hub_plan 的判断是 judgments.jsonl 里只追加的记录：hub_plan update step=<id> acceptance=accepted|rejected|waived（rejected / waived 必须写 reason）；develop / merge 判 accepted 要带 evidence=[…] 或 note，否则 E_PLAN_EVIDENCE。evidence 是「这条判断的依据」，只能跟判断一起写。',
	'hub_plan 的判断只能追加：撤回判断 = 再判一次（旧判断留在 judgments.jsonl 里，read 显示最后一条 + 判过几次）；状态不落盘，每次读都由结构 + 判断 + 任务事实重新 fold。',
	'hub_plan 的 read / update 会附带「计划与任务对不上」清单（step 写着 awaiting_accept 但任务其实 running 等）；以任务状态为准，用 update 改计划。',
	'hub_plan 的状态是三层投影：事实（任务 history）→ 进度（done/running/失败计数）→ 判断（judgments 最后一条）；read 会显示判过几次与最后一条，不一致时以任务事实为准。',
	'hub_plan 建子计划要同时给 parentPlan + parentStep：子计划不需要审批，但受父计划的 maxDepth / maxFanout 限制；主脑收到的是收件箱汇总，不是决策卡。',
	'hub_plan 的步骤可以写 verify（一条命令）：验收时在 worktree / base 里跑，退出码非 0 就挂决策卡。文档类任务可以不写，要跑测试的仓库应该写。',
	'hub_plan 的合并冲突回退：merge 任务 failed / cancelled 时派生 blocked；起解冲突任务并绑到 merge step 后重新派生 running，不用手写状态。',
	'hub_plan 的完成不等于关闭：全部步骤 done 后要显式 hub_plan close（outcome + reason + evidence）；服务只会在收件箱提醒一次 [待关闭]，绝不自动关。',
	'hub_plan 关闭后一律只读：加 steps / 派任务 / 建子计划 / update（含 note、acceptance、verify）全部拒绝（E_PLAN_CLOSED）；要接着干请新开计划并 supersedes 指过去。',
	'hub_plan close 只落两条判断：close（outcome / reason / evidence / 资源豁免）与 cleanup（删了什么 / 跳过什么）；不存进度快照（进度随时可重算）。还有步骤没终态判断（accepted / rejected / waived）报 E_PLAN_ACCEPTANCE，还有 running/reported 任务报 E_PLAN_OPEN_TASKS，子计划没全终态报 E_PLAN_OPEN_CHILDREN。',
	'hub_plan close 承担清理（P4）：先派生该计划名下的 worktree / 本地分支 / 远端分支 / 残留会话；能删的删掉（已并入 base），删不掉或判不了的报 E_PLAN_RESOURCES 并逐条列树 / 分支与原因。清什么落 close.cleanup 快照；dryRun:true 只报账（会删 / 会跳过 / 为什么跳过），不删也不关。',
	'hub_plan close 的 cleanup 步不用人下判断：资源账已空时它按事实自动 skipped（系统记 by=system 的 waived）。资源还在但决定不清时，close 带 resourcesWaived:{reason:"…"}（必须写理由，落进 close 判断，read 里显示「主脑决定不清资源」）。',
	'hub_plan update / close 必须带 rev（read 输出里有，每次写入 +1）：不带 → E_PLAN_REV_REQUIRED，对不上磁盘 rev → E_PLAN_STALE。先 read 拿最新 rev 再改，别拿旧版本覆盖别人的写入；并发写同一个 rev 只有一个能落盘，其余收 E_PLAN_STALE（修前不带 rev 就跳过校验，4 个并行写只有 1 个落盘、其余静默丢）。',
	'hub_plan 没有 override 通道（E_PLAN_OVERRIDE）：状态没有「记录值」可盖，要表达判断请用 acceptance。',
	'hub_plan update 可以事后加一步：addStep={kind,title,dependsOn?,criteria?,verify?} + reason（必填，写一条 structure 判断）；id 省略按 kind 自动生成（verify / verify-2 …，结果会告知新 id）。加到「各步都 done/skipped」的计划 = 重新打开范围：派生值从 done 回到 active，新步立即需要一条终态判断（否则 close 报 E_PLAN_ACCEPTANCE）。kind 不合法 / id 冲突 / dependsOn 指向不存在的步 / title 空 → E_PLAN_STRUCTURE。',
	'hub_plan update 的 dropStep=<step> + reason 是软删：步上写 removed（read 显示「已移除（理由…）」），判断一条不少；已移除的步不参与 close 的 pending 检查与派生。删还有活任务的步 → E_PLAN_STEP_BUSY；删已 done 的步 → E_PLAN_STEP_DONE（做完的步不能删，要表达「后面不做了」用 acceptance=waived）。',
];

const PLAN_STEP_KINDS = [
	Type.Literal('dispatch'),
	Type.Literal('develop'),
	Type.Literal('accept'),
	Type.Literal('merge'),
	Type.Literal('cleanup'),
	Type.Literal('review'),
	Type.Literal('investigate'),
	Type.Literal('verify'),
	Type.Literal('spike'),
] as const;

/** 步骤 kind 枚举：`steps[]`（create）与 `addStep`（update）共用一份，别写两遍。 */
const planStepKindSchema = Type.Union([...PLAN_STEP_KINDS]);

const hubPlanMeta = {
	name: 'hub_plan',
	label: 'Create, read or update the orchestrator plan',
	description:
		'Main orchestrator only: create a flat five-step (git) or four-step (shared) plan, or explicitly update one step. No task/accept/closing tool writes the plan automatically.',
	promptSnippet: 'create or update the orchestrator plan',
	promptGuidelines: PLAN_GUIDELINES,
	parameters: Type.Object({
		op: Type.Union([Type.Literal('create'), Type.Literal('read'), Type.Literal('update'), Type.Literal('close')], {
			description: 'create = new plan; read = current plan(s); update = explicit step/plan write; close = terminal, read-only afterwards.',
		}),
		plan: Type.Optional(Type.String({ description: 'Plan id (p-...). Required for update, optional for read.' })),
		goal: Type.Optional(Type.String({ description: 'Required for create: one deliverable and how it is judged.' })),
		delivery: Type.Optional(
			Type.Union([Type.Literal('git'), Type.Literal('shared')], {
				description: 'git = five-step workflow with PR/merge; shared = four-step workflow without merge.',
			}),
		),
		steps: Type.Optional(
			Type.Array(
				Type.Object({
					title: Type.String({ description: 'Step title.' }),
					kind: planStepKindSchema,
					owner: Type.Optional(
						Type.Union([Type.Literal('main'), Type.Literal('worker'), Type.Literal('system')]),
					),
					dependsOn: Type.Optional(Type.Array(Type.String())),
					acceptance: Type.Optional(Type.Array(Type.String())),
					verify: Type.Optional(
						Type.String({ description: 'Command that must exit 0 for this step (runs in the worktree/base). Empty = no verification.' }),
					),
				}),
				{ description: 'Optional custom steps. Omit to use the fixed workflow template.' },
			),
		),
		step: Type.Optional(Type.String({ description: 'Step id for update, e.g. develop / accept / merge / cleanup.' })),
		addStep: Type.Optional(
			Type.Object(
				{
					id: Type.Optional(
						Type.String({
							description:
								'Step id (lowercase letters / digits / hyphen). Omit to auto-generate: <kind>, then <kind>-2 / <kind>-3 when taken (the result tells you the new id).',
						}),
					),
					kind: planStepKindSchema,
					title: Type.String({ description: 'Step title (required, non-empty).' }),
					dependsOn: Type.Optional(
						Type.Array(Type.String(), { description: 'Step ids this step depends on; they must already exist.' }),
					),
					acceptance: Type.Optional(
						Type.Array(Type.String(), { description: 'Acceptance criteria (how this step is judged).' }),
					),
					verify: Type.Optional(Type.String({ description: 'Command that must exit 0 for this step.' })),
				},
				{
					description:
						'update: add one step (structure change). reason is REQUIRED and is written as a `structure` judgment. Adding a step to an all-done plan reopens its scope (derived done → active) and the new step owes a judgment. Invalid kind / id conflict / unknown dependsOn / empty title → E_PLAN_STRUCTURE.',
				},
			),
		),
		dropStep: Type.Optional(
			Type.String({
				description:
					'update: soft-remove one step (reason REQUIRED, written as a `structure` judgment). The step keeps its judgments / history; read shows 「已移除（理由…）」. Removed steps no longer block close and do not count in derivation. Fails with E_PLAN_STEP_BUSY while the step still has live tasks, E_PLAN_STEP_DONE once it is done.',
			}),
		),
		parentPlan: Type.Optional(
			Type.String({ description: 'Create a sub-plan under this plan id (pair with parentStep). Sub-plans need no approval.' }),
		),
		parentStep: Type.Optional(
			Type.String({ description: 'Parent step id that owns the sub-plan (pair with parentPlan).' }),
		),
		supersedes: Type.Optional(
			Type.String({
				description:
					'create: id of a CLOSED plan this one takes over (history link only, not a parent). Plans are not a growing tree: close then start a new plan.',
			}),
		),
		outcome: Type.Optional(
			Type.Union([Type.Literal('done'), Type.Literal('blocked'), Type.Literal('cancelled')], {
				description:
					'close: the judgment for this plan. Records two judgments: close (outcome / reason / evidence) and cleanup (what was removed / skipped); no progress snapshot is stored.',
			}),
		),
		reason: Type.Optional(Type.String({ description: 'update / close: why. Required for rejected and waived (waived = why it is not being done).' })),
		rev: Type.Optional(
			Type.Number({
				description:
					'update / close: REQUIRED optimistic lock. Pass the rev from your last hub_plan read; mismatch → E_PLAN_STALE, omitted → E_PLAN_REV_REQUIRED (read again, then retry with the current rev). Writes that concurrently claim the same rev: only one lands, the rest get E_PLAN_STALE.',
			}),
		),
		dryRun: Type.Optional(
			Type.Boolean({
				description:
					'close: only report the resource ledger (what would be removed / skipped and why). Nothing is deleted and the plan is not closed.',
			}),
		),
		resourcesWaived: Type.Optional(
			Type.Object(
				{ reason: Type.String({ description: 'Why the remaining resources are being left alone (required).' }) },
				{ description: 'close: resources still exist but you decide NOT to clean them; the reason is recorded in the close judgment.' },
			),
		),
		status: Type.Optional(
			Type.String({
				description:
					'DEPRECATED: step status is derived (task facts + acceptance) and cannot be written; passing it returns E_PLAN_DERIVED. Use acceptance instead.',
			}),
		),
		planStatus: Type.Optional(
			Type.String({
				description:
					'DEPRECATED: plan status is derived (per-step effective status, or close.outcome) and cannot be written; passing it returns E_PLAN_DERIVED.',
			}),
		),
		taskId: Type.Optional(
			Type.String({
				description:
					'DEPRECATED: step ownership lives on the task (task.planId / task.stepId, written by hub_spawn); passing taskId returns E_PLAN_TASK.',
			}),
		),
		evidence: Type.Optional(
			Type.Array(Type.String(), {
				description: 'Commit / command / PR evidence for THIS judgment; only accepted together with acceptance (else E_PLAN_EVIDENCE).',
			}),
		),
		note: Type.Optional(
			Type.String({
				description: 'Step note (structure field, not a judgment): what is being done here, blockers, handoff notes. Can be updated on its own.',
			}),
		),
		acceptance: Type.Optional(
			Type.Union([Type.Literal('accepted'), Type.Literal('rejected'), Type.Literal('waived')], {
				description:
					'update: the judgment for this step. accepted / rejected / waived (waived = decided not to do it, reason required; the step derives skipped). Facts stay in task history — never written by hand.',
			}),
		),
		criteria: Type.Optional(
			Type.Array(Type.String(), { description: 'update: replace the step acceptance criteria list (how it is judged).' }),
		),
		verify: Type.Optional(
			Type.String({
				description:
					'Step verification command, run at accept time in the worktree/base. Takes precedence over PI_HUB_VERIFY_CMD. Empty string = no verification.',
			}),
		),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const hubSayMeta = {
	name: 'hub_say',
	label: 'Send a non-blocking progress note to the orchestrator',
	description:
		'Send a short progress note or finding to the session that spawned you. Does not change task state and does not close the task; by default it does not wake the orchestrator.',
	promptSnippet: 'send a short progress note to the orchestrator',
	promptGuidelines: SAY_GUIDELINES,
	parameters: Type.Object({
		text: Type.String({ description: 'What to say. ≤500 chars; the current state or finding, not a full log.' }),
		notify: Type.Optional(
			Type.Union([Type.Literal('later'), Type.Literal('now')], {
				description: 'later (default) = inbox only; now = wake the orchestrator (max 5 per task).',
			}),
		),
		evidence: Type.Optional(
			Type.Array(
				Type.Object({
					kind: Type.Union([Type.Literal('file'), Type.Literal('cmd'), Type.Literal('url'), Type.Literal('session')]),
					ref: Type.String({ description: 'Path, command, URL or session id.' }),
					note: Type.Optional(Type.String({ description: 'One line on why it matters.' })),
				}),
				{ description: 'At most 8 items.' },
			),
		),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
	requiresTask: true,
} satisfies ToolMeta;

const hubAskMeta = {
	name: 'hub_ask',
	label: 'Ask the orchestrator (or user) for a decision, ending this turn',
	description:
		'Ask 1–4 independent questions and end this turn. The task goes to waiting; when the answers come back a new turn starts. Use only for authorisation or user preference, not for things you can decide yourself.',
	promptSnippet: 'ask for a decision and end this turn',
	promptGuidelines: ASK_GUIDELINES,
	parameters: Type.Object({
		to: Type.Optional(
			Type.Union([Type.Literal('parent'), Type.Literal('user')], {
				description: 'parent (default) = whoever spawned you; user = the human decision page. No parent means user.',
			}),
		),
		questions: Type.Array(
			Type.Object({
				question: Type.String({ description: 'One sentence question. ≤300 chars.' }),
				details: Type.Optional(Type.String({ description: 'Background for the reader (untrusted model text). ≤2000 chars.' })),
				options: Type.Optional(
					Type.Array(
						Type.Object({
							id: Type.Optional(Type.String({ description: 'Stable id, e.g. "ff" / "merge". Auto o1..o6 if omitted.' })),
							label: Type.String({ description: 'What this option does.' }),
							hint: Type.Optional(Type.String({ description: 'Trade-off or consequence.' })),
						}),
						{ description: '0–6 options. Empty = open question.' },
					),
				),
				multi: Type.Optional(Type.Boolean({ description: 'Allow several options (default false).' })),
				defaultOptionId: Type.Optional(
					Type.String({ description: 'Option answered automatically when expiresAt passes. Silence is never consent without this.' }),
				),
			}),
			{ description: '1–4 questions. Each must be independent of the others.' },
		),
		expiresAt: Type.Optional(
			Type.Number({ description: 'Optional epoch ms. Without it the request waits forever (the clock pauses).' }),
		),
		evidence: Type.Optional(
			Type.Array(
				Type.Object({
					kind: Type.Union([Type.Literal('file'), Type.Literal('cmd'), Type.Literal('url'), Type.Literal('session')]),
					ref: Type.String({ description: 'Path, command, URL or session id.' }),
					note: Type.Optional(Type.String({ description: 'One line on why it matters.' })),
				}),
				{ description: 'At most 8 items.' },
			),
		),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const hubAnswerMeta = {
	name: 'hub_answer',
	label: 'Answer a decision request addressed to you',
	description:
		'Answer one or more pending decision requests that are addressed to this session. Pick options and/or write text; text overrides options where they conflict. defer = deliberately do not decide.',
	promptSnippet: 'answer a decision request addressed to me',
	promptGuidelines: ANSWER_GUIDELINES,
	parameters: Type.Object({
		ids: Type.Array(Type.String(), { description: 'Decision request ids (req-...), usually one batch.' }),
		optionIds: Type.Optional(Type.Array(Type.String(), { description: 'Chosen option ids. Single-choice questions take at most one.' })),
		text: Type.Optional(Type.String({ description: 'Extra constraint or free-form answer. ≤2000 chars.' })),
		defer: Type.Optional(Type.Boolean({ description: 'Deliberately not deciding now (task stays waiting).' })),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const hubForwardMeta = {
	name: 'hub_forward',
	label: 'Forward a decision to my parent or the user',
	description:
		'Pass a decision request upward unchanged (same id, recorded path). Use when you cannot answer it. You may add a note and narrow the options, never add new ones.',
	promptSnippet: 'forward a decision I cannot answer',
	promptGuidelines: FORWARD_GUIDELINES,
	parameters: Type.Object({
		ids: Type.Array(Type.String(), { description: 'Decision request ids to forward (keep the same ids).' }),
		to: Type.Optional(
			Type.Union([Type.Literal('parent'), Type.Literal('user')], { description: 'parent (default, or user when you have no parent)' }),
		),
		note: Type.Optional(Type.String({ description: 'Context for the next reader. ≤500 chars. Do not restate the question.' })),
		optionIds: Type.Optional(Type.Array(Type.String(), { description: 'Optional: narrow to these existing option ids (never add).' })),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const hubSendMeta = {
	name: 'hub_send',
	label: 'Send a message to a worker session',
	description:
		'Send a follow-up instruction to a task you spawned. Queues as followUp when the worker is busy; resumes blocked or interrupted tasks.',
	promptSnippet: 'send a follow-up to a worker session',
	promptGuidelines: SEND_GUIDELINES,
	parameters: Type.Object({
		task: Type.String({ description: 'Task id returned by hub_spawn (t-...).' }),
		text: Type.String({ description: 'The instruction. Be specific; it lands in the worker conversation.' }),
		mode: Type.Optional(
			Type.Union([Type.Literal('prompt'), Type.Literal('steer'), Type.Literal('followUp')], {
				description: 'Default: prompt when idle, followUp when busy.',
			}),
		),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const hubCancelMeta = {
	name: 'hub_cancel',
	label: 'Cancel a worker task',
	description: 'Cancel a task you spawned. Aborts the current turn if it is running; the session file stays readable.',
	promptSnippet: 'cancel a worker task',
	promptGuidelines: CANCEL_GUIDELINES,
	parameters: Type.Object({
		task: Type.String({ description: 'Task id returned by hub_spawn (t-...).' }),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const hubPauseMeta = {
	name: 'hub_pause',
	label: 'Freeze a worker task at a safe point',
	description:
		'Pause a running task at a safe point: the current turn finishes (no abort), the session is kept, and hub_send resumes it with the same context plus an automatic progress summary.',
	promptSnippet: 'freeze a worker task at a safe point',
	promptGuidelines: PAUSE_GUIDELINES,
	parameters: Type.Object({
		task: Type.String({ description: 'Task id returned by hub_spawn (t-...).' }),
		reason: Type.Optional(
			Type.String({ description: 'Why it is paused; carried into the resume summary. ≤200 chars.' }),
		),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const STATUS_GUIDELINES = [
	'查进度用 hub_status，不要在 hub_spawn 之后反复 hub_send 催。',
	'hub_status 不用轮询：结果到了会进你的收件箱，下一次你运行时自动带上。',
];

const ROSTER_GUIDELINES = [
	'hub_roster 派活前先看：已有岗位的描述和最近记忆比「新 fork 一个」便宜得多。',
	'hub_roster 里的「最近」是它上一次收尾自述的结论；没有记忆说明它还没真正干过活。',
	'hub_roster 里标 `临时（fork of <父卡>）` 的是一次性卡：最后一个任务收尾时记忆自动合并回父卡并 retired，不要拿它当长期岗位。',
	'hub_roster 里标 `retired · 已合并 → <父卡>` 的卡不能派活（会报 E_AGENT_RETIRED）：它的经验已经在父卡，去父卡派活。',
];

const hubStatusMeta = {
	name: 'hub_status',
	label: 'List task status',
	description: 'Show recent tasks (or one task) with status, agent, elapsed time, token usage and errors.',
	promptSnippet: 'list task status',
	promptGuidelines: STATUS_GUIDELINES,
	parameters: Type.Object({
		task: Type.Optional(Type.String({ description: 'Task id (t-...). Omit for the 20 most recent tasks.' })),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const hubRosterMeta = {
	name: 'hub_roster',
	label: 'List agent roster',
	description:
		'List agent cards with domain, description, active task count, whether a card is a temporary fork (and its parent) or retired, and the last thing they learned.',
	promptSnippet: 'list the agent roster and what each one has done',
	promptGuidelines: ROSTER_GUIDELINES,
	parameters: Type.Object({
		query: Type.Optional(Type.String({ description: 'Substring filter over id / domain / description.' })),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const REPORT_GUIDELINES = [
	'hub_report 收尾必须调用：不调用任务会一直停在 running，主脑也收不到结果。',
	'hub_report 的 did 写交付了什么；how 写下次能复用的做法；pitfalls 写踩过的坑；tools 写实际用到的工具组合。',
	'hub_report 是交卷，不是完成：状态落在 reported 等主脑验收；被 reject 会带着反馈回到 running。',
	'hub_report 里不确定的事实不要写成结论；证据给文件路径、命令或链接，验收的人会核对。',
	'hub_report 的证据支持 kind=file + line + contains：声明「第 12 行应该有 X」后，收尾时会真的打开文件核；行号错了/条款变了会被拦下来，比事后人工逐条读便宜。',
];

const hubReportMeta = {
	name: 'hub_report',
	label: 'Report the task result and write agent memory',
	description:
		'Close the task this session was given: outcome, what you delivered, how you did it, pitfalls, tools. Writes one memory line for this agent and queues the result for the orchestrator.',
	promptSnippet: 'report the task result and write it to agent memory',
	promptGuidelines: REPORT_GUIDELINES,
	parameters: Type.Object({
		outcome: Type.Union(
			[Type.Literal('done'), Type.Literal('partial'), Type.Literal('blocked'), Type.Literal('failed')],
			{ description: 'blocked = 需要人/主脑决定才能继续；failed = 这次没做成。' },
		),
		did: Type.String({ description: 'What was delivered or concluded. Required.' }),
		how: Type.String({ description: 'The reusable approach: what worked, in what order.' }),
		pitfalls: Type.Optional(Type.Array(Type.String(), { description: 'What went wrong or would trip the next run.' })),
		tools: Type.Optional(Type.Array(Type.String(), { description: 'Tool names actually used (the combo worth reusing).' })),
		evidence: Type.Optional(
			Type.Array(
				Type.Object({
					kind: Type.Optional(Type.Union([Type.Literal('file'), Type.Literal('cmd'), Type.Literal('url'), Type.Literal('session')])),
					ref: Type.String({ description: 'Path, command, URL or session id. Indexed `path:12` is fine too.' }),
					line: Type.Optional(
						Type.Number({ description: 'For kind=file: the line you are citing. Checked against the real file at accept time.' }),
					),
					contains: Type.Optional(
						Type.String({ description: 'For kind=file + line: a token that line must contain (so a wrong line is caught, not just an out-of-range one).' }),
					),
				}),
			),
		),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
	requiresTask: true,
} satisfies ToolMeta;

const ACCEPT_GUIDELINES = [
	'hub_accept：worker 交卷后是 reported，不是完成；accept 才收尾，reject 要写清楚改什么。',
	'hub_accept 要看证据：报告里的文件、命令、链接要能对上目标；对不上就 reject，不要替它补结论。',
	'hub_accept 收尾会自动跑 verify（步骤里写了 verify 才有）和 evidence 机检；两道题不过会落到 blocked 并给出原因，用 hub_send 让 worker 改完再交卷。',
	'hub_accept 打回有上限（默认 3 次，PI_HUB_MAX_REJECTS）：到上限还不过说明目标写错了，改目标重派比再返修一轮便宜。',
	'hub_accept 的 note 是 worker 唯一能看到的反馈：写要求、写判据，不写情绪。',
];

const hubAcceptMeta = {
	name: 'hub_accept',
	label: 'Accept or reject a reported task',
	description:
		'Review a task that a worker reported: accept to run the closing pipeline (memory, cleanup, done), or reject with a note to send it back to running.',
	promptSnippet: 'accept or reject a reported task',
	promptGuidelines: ACCEPT_GUIDELINES,
	parameters: Type.Object({
		task: Type.String({ description: 'Task id to review.' }),
		decision: Type.Union([Type.Literal('accept'), Type.Literal('reject')], {
			description: 'accept = 收尾进 done；reject = 打回 running 并带上反馈。',
		}),
		note: Type.Optional(
			Type.String({ description: 'Reject 时必填：要改什么、按什么判据；worker 只能看到这段。' }),
		),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const BUDGET_GUIDELINES = [
	'hub_budget 是主脑自己给额度，不用等人点决策卡：只对自己派出的任务生效，状态只能 running / exhausted。',
	'hub_budget 的 addTokens / addMs 从 max(当前上限, 已用) 起算：worker 已经超支时，只给常量等于空操作。',
	'hub_budget 的 wrap:true 只给「够跑完 hub_report」的余量；想让它接着干就用 addTokens / addMs。',
	'hub_budget 的 message 会直接投给 worker（带上下文说「接着干什么」）；这条路径不受 token 预算拦截。',
	'hub_budget 把 exhausted 拉回 running 时，会关掉那张 pending 的预算卡（标 deferred），不会两笔额度一起加。',
];

const hubBudgetMeta = {
	name: 'hub_budget',
	label: 'Raise or set the budget of a task you spawned',
	description:
		'Main orchestrator only: add or set tokens / minutes on a task you spawned, optionally wrap up (grace only) and deliver a message. Pulls an exhausted task back to running and closes its pending budget card.',
	promptSnippet: 'raise the budget of a task I spawned',
	promptGuidelines: BUDGET_GUIDELINES,
	parameters: Type.Object({
		task: Type.String({ description: 'Task id (must be one you spawned).' }),
		addTokens: Type.Optional(
			Type.Number({ description: 'Tokens to add on top of max(current maxTokens, tokens used).' }),
		),
		addMs: Type.Optional(
			Type.Number({ description: 'Milliseconds of active time to add on top of max(current maxMs, activeMs).' }),
		),
		setTokens: Type.Optional(
			Type.Number({ description: 'Set the token cap outright (raised to tokens used if lower).' }),
		),
		setMs: Type.Optional(
			Type.Number({ description: 'Set the active-time cap outright (raised to activeMs if lower).' }),
		),
		wrap: Type.Optional(
			Type.Boolean({ description: 'Only grant the closing grace (enough to run hub_report), not more work.' }),
		),
		message: Type.Optional(
			Type.String({ description: 'Thrown to the worker verbatim: what to do next. Bypasses the token gate.' }),
		),
		reason: Type.Optional(Type.String({ description: 'Why the budget changed; recorded in the inbox note.' })),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const MEMORY_GUIDELINES = [
	'hub_memory 写的 MEMORY.md 是给下一个班次看的：写可复用的做法、坑、工具组合和偏好，不写这次任务的流水账。',
	'hub_memory 的 write 是覆盖写：先 read，再把旧内容里有用的合并进来；上限 4096 字符，超了先删过时的。',
	'hub_memory 只能写自己的岗位记忆；别的岗位的记忆看不到也改不了。',
	'hub_memory 写完只对下一个班次生效；这一轮你刚写的内容就在工具结果里，不用重复读。',
];

const hubMemoryMeta = {
	name: 'hub_memory',
	label: "Read or update this agent's long-term memory",
	description:
		"Read this agent's MEMORY.md plus its recent task lines, or overwrite MEMORY.md with a curated version (max 4096 chars). Use it when a task taught you something reusable.",
	promptSnippet: "read or update this agent's MEMORY.md",
	promptGuidelines: MEMORY_GUIDELINES,
	parameters: Type.Object({
		op: Type.Union([Type.Literal('read'), Type.Literal('write')], { description: 'read = show current memory; write = replace MEMORY.md.' }),
		text: Type.Optional(Type.String({ description: 'Required for write: the full new MEMORY.md body.' })),
		reason: Type.Optional(
			Type.Union([Type.Literal('manual'), Type.Literal('integration')], {
				description: "write only: 'manual' (default), or 'integration' — only allowed inside a 记忆整合 task; shows an 整合 badge in the version tree.",
			}),
		),
		note: Type.Optional(Type.String({ description: "write only: short provenance note for the version record, e.g. '吸收了 3 份：t-a,t-b'." })),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
	requiresMemory: true,
} satisfies ToolMeta;

/** 目录顺序 = 模型看到的声明顺序；放在自定义工具末尾，默认不开启。 */
export const HUB_TOOL_META: ToolMeta[] = [
	hubSpawnMeta,
	hubPlanMeta,
	hubSendMeta,
	hubStatusMeta,
	hubRosterMeta,
	hubCancelMeta,
	hubPauseMeta,
	hubReportMeta,
	hubAcceptMeta,
	hubBudgetMeta,
	hubSayMeta,
	hubAskMeta,
	hubAnswerMeta,
	hubForwardMeta,
	hubMemoryMeta,
];

export const HUB_TOOL_NAMES: string[] = HUB_TOOL_META.map((tool) => tool.name);

function assertOrchestrator(host: HubToolHost): void {
	if (host.cardKind !== 'orchestrator') {
		throw new Error('只有主脑（kind=orchestrator）能派活；执行岗位请把结果交给主脑');
	}
}

function text(value: string) {
	return { content: [{ type: 'text', text: value }], details: undefined };
}

/**
 * `hub_pause` 的结构化回执（K5）：调用方按字段判断「请求了没 / 真的冻了没 / 注入了没」，
 * 不用解析中文也不用手翻会话 jsonl。中文句子照旧放在前面给人读，这一行单独成行、以 `{` 开头，
 * 取值全部来自 `pauseTask` 带出的任务 JSON 原值。
 */
function renderPauseReceipt(result: PauseResult): string {
	return JSON.stringify({
		taskId: result.taskId,
		status: result.status,
		taskStatus: result.taskStatus,
		already: result.already,
		injected: result.injected,
		pauseRequestedAt: result.pauseRequestedAt,
		pausedAt: result.pausedAt,
		...(result.reason ? { reason: result.reason } : {}),
	});
}

function emitPlan(type: 'created' | 'updated', plan: PlanView): void {
	try {
		deps().emit('hub_plan', { type, plan });
	} catch {
		// 工具测试 / 独立调用可能没有 initHub；UI 还有 10s 轮询兜底。
	}
}

function renderPlan(
	plan: PlanView,
	// 任务事实（id → 任务）：blocked 步的「卡住原因」只能从它读，不在这里另查一次盘。
	tasks?: Map<string, Task>,
): string {
	const delivery = plan.delivery === 'git' ? 'git 五步' : 'shared 四步';
	const closed = plan.close ? `closed:${plan.close.outcome} · ` : '';
	// 「已完成未关闭」：只提示，绝不自动关（outcome 是判断，服务没有这个判断）。
	const closable = plan.needsClose;
	const lines = [
		`计划 ${plan.id} · ${delivery} · ${closed}${plan.status}` +
			` · ${plan.progress.done}/${plan.progress.total} · rev ${plan.rev}${closable ? ' · [待关闭]' : ''}`,
		`目标：${plan.goal}`,
		`主脑会话：${plan.parentSessionId}`,
	];
	// 结构判断（append-only）：加 / 软删步骤都留痕，read 必须看得见。
	for (const entry of plan.structureLog) {
		const day = new Date(entry.at).toISOString().slice(0, 10);
		lines.push(`结构变更：${day} ${entry.op === 'add' ? '+' : '-'} ${entry.step}（${entry.reason}）`);
	}
	if (plan.close) {
		lines.push(
			`已关闭：${plan.close.outcome} · by ${plan.close.by} · ${new Date(plan.close.at).toISOString()}`,
			`关闭理由：${plan.close.reason}`,
			...(plan.close.evidence.length ? [`关闭证据：${plan.close.evidence.join('；')}`] : []),
		);
		// 资源豁免是一条判断（跟步骤 waived 同一条规矩），读的时候必须看得见。
		if (plan.close.resourcesWaived) {
			lines.push(`资源：主脑决定不清资源（理由：${plan.close.resourcesWaived}）`);
		}
		lines.push('关闭后只读：要接着干请新开计划（supersedes 指过来），不做「复活」。');
		// 清理账（cleanup 判断）：close 承担清理，删了什么 / 跳过什么 / 卡在哪都要能回看。
		const cleanup = plan.close.cleanup;
		if (cleanup) {
			const base = cleanup.baseHead ? ` · base ${cleanup.baseHead.slice(0, 8)}` : '';
			lines.push(
				`清理账：removed ${cleanup.removed.length} / skipped ${cleanup.skipped.length} / ` +
					`blocked ${cleanup.blocked.length}${base}`,
			);
			for (const item of cleanup.blocked) {
				lines.push(`  阻塞：${item.kind} ${item.target}（${item.state}）${item.reason ? `：${item.reason}` : ''}`);
			}
			for (const item of cleanup.removed) {
				lines.push(`  已清理：${item.kind} ${item.target}${item.tip ? `（tip ${String(item.tip).slice(0, 8)}）` : ''}`);
			}
		}
	}
	if (plan.supersedesPlanId) lines.push(`历史：接替已关闭的计划 ${plan.supersedesPlanId}`);
	if (closable) {
		lines.push(
			`[待关闭] 所有步骤已完成但还没关闭：hub_plan close plan=${plan.id} outcome=done reason=...（不会自动关）`,
		);
	}
	for (const step of plan.steps) {
		// 已移除（软删）：历史与判断都还在，只是不再参与派生 / close；显示清楚，别让人以为步丢了。
		if (step.removed) {
			lines.push(`- [已移除] ${step.id} ${step.title}（${step.kind}/${step.owner}）`);
			lines.push(
				`  已移除（理由：${step.removed.reason} · ${new Date(step.removed.at).toISOString().slice(0, 16)}）`,
			);
			if (step.acceptance.count) {
				const cited = step.why.judgments.at(-1);
				lines.push(
					`  判断：${step.acceptance.state}（${step.acceptance.count} 条记录保留，不参与派生 / close` +
						`${cited ? ` · 依据 judgments.jsonl:${cited.line}` : ''}）`,
				);
			}
			continue;
		}
		const status = step.status;
		// 任务集合由 fold 从任务侧归属算出来（计划侧没有第二份绑定）。
		const bound = step.taskIds;
		const task = bound.length ? ` · task=${bound.join(',')}` : '';
		const deps = step.dependsOn.length ? ` · depends=${step.dependsOn.join(',')}` : '';
		lines.push(`- [${status}] ${step.id} ${step.title}（${step.kind}/${step.owner}${task}${deps}）`);
		// 判断摘要走 fold 的 acceptance（append-only 日志为真相）：能看出「判过几次」，不只有最后值。
		// `why.judgments` 带行号：状态能指回 judgments.jsonl 的具体行（审计视图，不是「算出来的」）。
		const judgment = step.acceptance;
		if (judgment.count && judgment.last) {
			const stamp = new Date(judgment.last.at).toISOString().slice(0, 16);
			const cited = step.why.judgments.at(-1);
			lines.push(
				`  判断：${judgment.state}（by ${judgment.last.by} · ${judgment.count} 条记录 · 最后一条 ${stamp}` +
					`${judgment.last.reason ? ` · ${judgment.last.reason}` : ''}` +
					`${cited ? ` · 依据 judgments.jsonl:${cited.line}` : ''}）`,
			);
		} else {
			lines.push(`  判断：${judgment.state}（还没人下判断）`);
		}
		// 状态依据：一句话说清「为什么是现在这个状态」（判断行 + 任务事实），必要时能顺着行号回查。
		if (step.status !== 'pending' || step.why.facts.length) lines.push(`  依据：${step.why.summary}`);
		if (step.criteria.length) lines.push(`  验收判据：${step.criteria.join('；')}`);
		const stepProgress = step.progress;
		const c = stepProgress.counts;
		lines.push(
			`  进度：${stepProgress.phase}（done ${c.done} / 跑 ${c.running} / 待验收 ${c.awaitingAccept}` +
				` / 失败 ${c.failed} / 取消 ${c.cancelledAfterReport + c.cancelledBare}）`,
		);
		if (step.verify) lines.push(`  验证命令：${step.verify}`);
		// evidence 挂在判断上（它是「这条判断的依据」），不在步上单独存一份。
		if (judgment.evidence.length) lines.push(`  证据：${judgment.evidence.join('；')}`);
		if (step.note) lines.push(`  备注：${step.note}`);
		// blocked 步：不给「为什么卡住 + 现在能做什么」，读的人只能自己翻任务历史。
		// 原因与出路全部来自事实（任务状态 + 任务里的原始 error / history reason / ref + 判断记录），
		// 动作可用性由 `plan-hints.ts` 一处负责（终态不许提示 hub_send 之类的硬约束也在那里）。
		const hintFacts = bound
			.map((id) => tasks?.get(id))
			.filter((item): item is Task => Boolean(item))
			.map(hintFactOf);
		const hintInput = {
			planId: plan.id,
			stepId: step.id,
			judgment: judgment.state,
			judgmentReason: judgment.last?.reason ?? null,
			// 计划派生 blocked = 有 blocked 步且没有 running 步（`derivePlanStatus` 的 `&& !running`）。
			planBlocked: plan.status === 'blocked',
		};
		if (status === 'blocked') {
			for (const line of blockedStepHints({ ...hintInput, tasks: hintFacts })) {
				lines.push(`  ${line}`);
			}
		} else {
			// 清单 #6：同一步里既有 running 又有 exhausted / interrupted 时，`deriveStepStatus` 先判 running，
			// 于是派生值不是 blocked、上面那一支不会走——停住的那个任务一条出路都没有。
			const stopped = hintFacts.filter((fact) => isStoppedStatus(fact.status));
			if (stopped.length) {
				lines.push(`  停住的任务（这一步派生 ${status}，不是 blocked）：`);
				for (const line of blockedStepHints({ ...hintInput, tasks: stopped })) {
					lines.push(`  ${line}`);
				}
			}
		}
	}
	return lines.join('\n');
}

/** 计划 + 任务对账：进入工具结果的文本里，主脑不用手算两张表。 */
async function renderPlanWithReality(plan: HubPlan): Promise<string> {
	// 任务事实只读一遍：卡点提示（原因 / 出路）用这份，不在这里另查一次盘。
	const facts = await planTaskFacts(plan);
	const text = renderPlan(plan, facts.tasks);
	const diff = await planDivergence(plan).catch(() => []);
	return diff.length
		? `${text}\n\n计划与任务对不上（以任务状态为准，改计划用 hub_plan update）：\n${diff.map((line) => `- ${line}`).join('\n')}`
		: text;
}

/** 派活结果里的计划归属行（`direct` 派活没有归属，不显示）。 */
function spawnPlanLine(result: SpawnResult): string[] {
	if (!result.planId || !result.stepId) return [];
	return [`计划：${result.planId}/${result.stepId}；步骤状态是派生值不要手写，验收走 hub_accept。`];
}

export function createHubTools(host: HubToolHost) {
	/**
	 * 本会话领的任务：按 sessionId 反查，不再让 Session 转交 taskId。
	 * 反过来也成立——fork 出来的会话查不到，不用额外校验。
	 */
	const claimed = () => taskForSession(host.sessionId);
	const spawn = {
		...hubSpawnMeta,
		async execute(_toolCallId: string, params: any) {
			assertOrchestrator(host);
			const caller = {
				sessionId: host.sessionId,
				taskId: claimed()?.id ?? null,
				workspaceId: host.workspaceId ?? null,
				agent: host.agentId ?? null,
				domain: host.domain ?? null,
			};
			// 参数 → 归属：缺 planId / stepId 在这里一次说清（列候选），spawn 只接收不决定。
			const binding = await resolveSpawnBinding(
				{
					planId: typeof params?.planId === 'string' ? params.planId.trim() || undefined : undefined,
					stepId: typeof params?.stepId === 'string' ? params.stepId.trim() || undefined : undefined,
				},
				caller,
			);
			const result = await spawnTask(
				binding,
				{
					goal: String(params?.goal ?? ''),
					title: typeof params?.title === 'string' ? params.title : undefined,
					agent: typeof params?.agent === 'string' ? params.agent.trim() || undefined : undefined,
					fork: params?.fork && typeof params.fork === 'object' ? params.fork : undefined,
					worktree: typeof params?.worktree === 'boolean' ? params.worktree : undefined,
					intoWorktree: typeof params?.intoWorktree === 'string' ? params.intoWorktree.trim() || undefined : undefined,
					workspaceId: typeof params?.workspaceId === 'string' ? params.workspaceId.trim() || undefined : undefined,
					delivery:
						params?.delivery === 'git' || params?.delivery === 'shared' ? params.delivery : undefined,
					stage:
						params?.stage === 'develop' || params?.stage === 'merge' || params?.stage === 'cleanup'
							? params.stage
							: undefined,
					allowShared: params?.allowShared === true,
					queue: params?.queue === true,
					budget:
						params?.budget && typeof params.budget === 'object'
							? { maxMs: Number(params.budget.maxMs) || undefined, maxTokens: Number(params.budget.maxTokens) || undefined }
							: undefined,
				},
				caller,
			);
			if (result.queued) {
				return text(
					[
						`已排队：${result.taskId}`,
						`岗位：${result.agent}`,
						`为什么排队：${result.isolation.reason}；前面还有 ${result.isolation.blockedBy} 在跑。`,
						'前一个写任务收尾后会自动起这个；进度用 hub_status 查。不要重复派同一个任务。',
						...spawnPlanLine(result),
					].join('\n'),
				);
			}
			const isolation =
				result.isolation.mode === 'worktree'
					? `隔离：worktree（${result.worktreeId ?? '创建中'}）—— 可以并行派下一个`
					: `隔离：shared（${result.isolation.reason}）—— 写任务一次只能一个，下一个会排队；要并行先问用户是否把这个目录纳入 git`;
			return text(
				[
					`已派活：${result.taskId}`,
					`岗位：${result.agent}`,
					`会话：${result.sessionId}`,
					isolation,
					...spawnPlanLine(result),
					'worker 在后台跑；进度用 hub_status 查，别在这里等它跑完。',
				].join('\n'),
			);
		},
	};

	const plan = {
		...hubPlanMeta,
		async execute(_toolCallId: string, params: any) {
			const op = params?.op;
			// close 是唯一允许活着的班次（worker）调的 op：它只能关自己的子计划，
			// 能不能关由 closePlan 判（父计划 / 别人的计划一律 E_PLAN_FORBIDDEN）。
			if (op !== 'close') assertOrchestrator(host);
			if (op === 'close') {
				const planId = String(params?.plan ?? '').trim();
				if (!planId) throw new Error('close 需要 plan id');
				const by: PlanClosedBy = host.cardKind === 'orchestrator' ? 'main' : 'worker';
				let closed: HubPlan;
				try {
					closed = await closePlan(planId, {
						outcome: params?.outcome,
						reason: String(params?.reason ?? ''),
						evidence: Array.isArray(params?.evidence) ? params.evidence.map(String) : [],
						by,
						actorSessionId: host.sessionId,
						rev: typeof params?.rev === 'number' ? params.rev : undefined,
						dryRun: params?.dryRun === true,
						resourcesWaived:
							params?.resourcesWaived && typeof params.resourcesWaived === 'object'
								? { reason: String(params.resourcesWaived.reason ?? '') }
								: undefined,
					});
				} catch (error: any) {
					// dryRun 是「只报账」，不是失败：把清单当正常结果给出去。
					if (error?.code === 'E_PLAN_CLOSE_DRYRUN') return text(error.message);
					throw error;
				}
				emitPlan('updated', closed);
				const cleaned = closed.close?.cleanup;
				const cleanupLine = cleaned
					? `清理：removed ${cleaned.removed.length} / skipped ${cleaned.skipped.length} / blocked ${cleaned.blocked.length}。\n`
					: '';
				return text(
					`已关闭计划 ${closed.id}（${closed.close?.outcome}），之后只读。\n${cleanupLine}` +
						`${await renderPlanWithReality(closed)}`,
				);
			}
			if (op === 'create') {
				const created = await createPlan({
					parentSessionId: host.sessionId,
					goal: String(params?.goal ?? ''),
					delivery: params?.delivery,
					parentPlanId: typeof params?.parentPlan === 'string' ? params.parentPlan.trim() || null : null,
					parentStepId: typeof params?.parentStep === 'string' ? params.parentStep.trim() || null : null,
					supersedesPlanId: typeof params?.supersedes === 'string' ? params.supersedes.trim() || null : null,
					createdBy: {
						sessionId: host.sessionId,
						taskId: claimed()?.id ?? null,
						agent: host.agentId ?? null,
					},
					context: host.workspaceId ? { workspaceId: host.workspaceId } : null,
					steps: Array.isArray(params?.steps)
						? params.steps.map((step: any) => ({
							title: String(step?.title ?? ''),
							kind: step?.kind,
							owner: step?.owner,
							dependsOn: step?.dependsOn,
							criteria: Array.isArray(step?.criteria) ? step.criteria : step?.acceptance,
							verify: step?.verify,
							}))
						: undefined,
				});
				emitPlan('created', created);
				return text(`已建计划。\n${await renderPlanWithReality(created)}`);
			}
			if (op === 'update') {
				const planId = String(params?.plan ?? '').trim();
				if (!planId) throw new Error('update 需要 plan id');
				const existing = await getPlan(planId);
				if (!existing || existing.parentSessionId !== host.sessionId) {
					throw new Error(`计划不存在或不属于当前主脑会话：${planId}`);
				}
				const before = new Set((existing.steps ?? []).map((step) => step.id));
				const updated = await updatePlan(planId, {
					step: typeof params?.step === 'string' ? params.step.trim() || undefined : undefined,
					// 状态是派生值，传了就由 store 报 E_PLAN_DERIVED（这里不悄悄忽略）。
					status: params?.status,
					// 计划状态也是派生值：传 planStatus 同样报 E_PLAN_DERIVED。
					planStatus: params?.planStatus,
					// 归属只能在任务侧：传了 taskId 由 store 报 E_PLAN_TASK（不悄悄忽略）。
					taskId: params?.taskId,
					// evidence 是判断的依据：只能跟 acceptance 一起写（单独传 → E_PLAN_EVIDENCE）。
					evidence: Array.isArray(params?.evidence) ? params.evidence.map(String) : undefined,
					note: typeof params?.note === 'string' ? params.note : undefined,
					acceptance:
						params?.acceptance === 'accepted' || params?.acceptance === 'rejected' || params?.acceptance === 'waived'
							? params.acceptance
							: undefined,
					reason: typeof params?.reason === 'string' ? params.reason : undefined,
					criteria: Array.isArray(params?.criteria) ? params.criteria.map(String) : undefined,
					verify: typeof params?.verify === 'string' ? params.verify : undefined,
					addStep: params?.addStep && typeof params.addStep === 'object' ? params.addStep : undefined,
					dropStep: typeof params?.dropStep === 'string' ? params.dropStep.trim() || undefined : undefined,
					rev: typeof params?.rev === 'number' ? params.rev : undefined,
				});
				emitPlan('updated', updated);
				// 结构变更要自己说清楚改了哪一步（新生成的 id 不告知，调用方只能到 read 里猜）。
				const added = params?.addStep
					? updated.steps.filter((step) => !before.has(step.id)).map((step) => step.id)
					: [];
				const dropped =
					typeof params?.dropStep === 'string'
						? updated.steps.filter((step) => step.removed).map((step) => step.id)
						: [];
				const structureLine =
					added.length || dropped.length
						? `结构变更：${[...added.map((id) => `+ ${id}`), ...dropped.map((id) => `- ${id}（已移除）`)].join('；')}` +
							`（已记 structure 判断，rev ${updated.rev}）\n`
						: '';
				return text(`${structureLine}已更新计划（rev → ${updated.rev}）。\n${await renderPlanWithReality(updated)}`);
			}
			if (op === 'read') {
				const planId = typeof params?.plan === 'string' ? params.plan.trim() : '';
				if (planId) {
					const found = await getPlan(planId);
					if (!found || found.parentSessionId !== host.sessionId) {
						throw new Error(`计划不存在或不属于当前主脑会话：${planId}`);
					}
					return text(await renderPlanWithReality(found));
				}
				const plans = await listPlans({ parentSessionId: host.sessionId, limit: 20 });
				if (!plans.length) return text('当前主脑会话还没有计划。');
				const rendered: string[] = [];
				for (const item of plans) rendered.push(await renderPlanWithReality(item));
				return text(rendered.join('\n\n'));
			}
			throw new Error(`未知操作：${String(op)}；允许 create / read / update / close`);
		},
	};

	const say = {
		...hubSayMeta,
		async execute(_toolCallId: string, params: any) {
			const task = claimed();
			if (!task) throw new Error('这个会话没有领任务；hub_say 只给班次会话用');
			const result = await sayToTask(
				{
					text: String(params?.text ?? ''),
					notify: params?.notify === 'now' ? 'now' : 'later',
					evidence: params?.evidence,
				},
				{ sessionId: host.sessionId, taskId: task.id },
			);
			const tail =
				result.notify === 'now'
					? '已通知派活者。'
					: '已进派活者收件箱，它下次说话时会看到（没有叫醒它）。';
			const merged = result.merged ? '（合并进窗口内的上一条）' : '';
			return text(`已记录 ${result.id}${merged}。${tail}`);
		},
	};

	const ask = {
		...hubAskMeta,
		async execute(_toolCallId: string, params: any) {
			const result = await askDecisions(
				{
					to: params?.to === 'user' ? 'user' : 'parent',
					questions: Array.isArray(params?.questions) ? params.questions : [],
					expiresAt: typeof params?.expiresAt === 'number' ? params.expiresAt : undefined,
					evidence: params?.evidence,
				},
				{ sessionId: host.sessionId, taskId: claimed()?.id ?? null },
			);
			return text(
				[
					`已交棒：${result.batchId}（${result.ids.length} 题，问 ${result.to === 'user' ? '用户' : '派活者'}）`,
					`${result.ids.join('、')}`,
					'本轮到此结束：不要再调用工具。答案回来后会开新一轮。',
				].join('\n'),
			);
		},
	};

	const answer = {
		...hubAnswerMeta,
		async execute(_toolCallId: string, params: any) {
			const result = await answerDecisions(
				{
					ids: Array.isArray(params?.ids) ? params.ids.map(String) : [],
					optionIds: Array.isArray(params?.optionIds) ? params.optionIds.map(String) : undefined,
					text: typeof params?.text === 'string' ? params.text : undefined,
					defer: params?.defer === true,
				},
				{ sessionId: host.sessionId, kind: 'agent' },
			);
			return text(`已记录回答：${result.ids.join('、')}。对应的班次会收到答复。`);
		},
	};

	const forward = {
		...hubForwardMeta,
		async execute(_toolCallId: string, params: any) {
			const result = await forwardDecisions(
				{
					ids: Array.isArray(params?.ids) ? params.ids.map(String) : [],
					to: params?.to === 'user' ? 'user' : params?.to === 'parent' ? 'parent' : undefined,
					note: typeof params?.note === 'string' ? params.note : undefined,
					optionIds: Array.isArray(params?.optionIds) ? params.optionIds.map(String) : undefined,
				},
				{ sessionId: host.sessionId, taskId: claimed()?.id ?? null, agent: host.agentId ?? null },
			);
			return text(`已转发：${result.ids.join('、')} → ${result.to === 'user' ? '用户' : '派活者'}。`);
		},
	};

	const send = {
		...hubSendMeta,
		async execute(_toolCallId: string, params: any) {
			assertOrchestrator(host);
			const result = await sendToTask(
				{
					task: String(params?.task ?? '').trim(),
					text: String(params?.text ?? ''),
					mode:
						params?.mode === 'steer' || params?.mode === 'followUp' || params?.mode === 'prompt'
							? params.mode
							: undefined,
				},
				{ sessionId: host.sessionId },
			);
			return text(`已发送到 ${result.taskId}（${result.mode}）。`);
		},
	};

	const budget = {
		...hubBudgetMeta,
		async execute(_toolCallId: string, params: any) {
			assertOrchestrator(host);
			const result = await budgetTask(
				{
					task: String(params?.task ?? '').trim(),
					addTokens: params?.addTokens,
					addMs: params?.addMs,
					setTokens: params?.setTokens,
					setMs: params?.setMs,
					wrap: params?.wrap === true,
					message: typeof params?.message === 'string' ? params.message : undefined,
					reason: typeof params?.reason === 'string' ? params.reason : undefined,
				},
				{ sessionId: host.sessionId },
			);
			return text(
				[
					`${result.taskId}：${result.status}；额度 ${result.note}`,
					`token 上限 ${result.budget.maxTokens || '不限'}（已用 ${result.usage.tokens ?? '未知'}），时间上限 ${Math.round(result.budget.maxMs / 60_000)} 分钟（已跑 ${Math.round(result.usage.activeMs / 60_000)} 分钟）`,
					...(result.status === 'running' ? ['worker 已解锁，接着干；进度用 hub_status 查。'] : []),
				].join('\n'),
			);
		},
	};

	const cancel = {
		...hubCancelMeta,
		async execute(_toolCallId: string, params: any) {
			assertOrchestrator(host);
			const task = await cancelTask(String(params?.task ?? '').trim(), { sessionId: host.sessionId });
			const cascade = task.cascade;
			// 让人看见「顺带停了几个」：主脑取消根任务时，派生出来的活一起停了（P2d2）。
			const extra =
				cascade && (cascade.tasks > 0 || cascade.plans.length > 0)
					? ` 级联取消 ${cascade.tasks} 个任务（${cascade.plans.length} 个计划）` +
						(cascade.plans.length ? `：${cascade.plans.join('、')}；子计划未自动关闭，请判断是否 close。` : '。')
					: '';
			return text(`任务 ${task.id} 已取消（${task.status}）。${extra}`);
		},
	};

	const pause = {
		...hubPauseMeta,
		async execute(_toolCallId: string, params: any) {
			assertOrchestrator(host);
			const result = await pauseTask(
				{
					task: String(params?.task ?? '').trim(),
					reason: typeof params?.reason === 'string' ? params.reason : undefined,
				},
				{ sessionId: host.sessionId },
			);
			if (result.already) {
				return text(
					[
						result.taskStatus === 'paused'
							? `任务 ${result.taskId} 已经暂停（幂等：没有重复注入）。`
							: `任务 ${result.taskId} 已经请求过暂停，正在等这一轮停稳；到点没停会自动 abort。`,
						renderPauseReceipt(result),
					].join('\n'),
				);
			}
			return text(
				[
					result.injected
						? `已请求暂停 ${result.taskId}：这一轮结束（下一次模型调用前）会冻结；会话保留，恢复用 hub_send。到点没停会自动 abort。`
						: `任务 ${result.taskId} 当时没有在跑，已直接冻结；会话保留，恢复用 hub_send。`,
					renderPauseReceipt(result),
				].join('\n'),
			);
		},
	};

	const report = {
		...hubReportMeta,
		async execute(_toolCallId: string, params: any) {
			const task = claimed();
			if (!task) {
				throw new Error('这个会话没有领任务；hub_report 只给班次会话用');
			}
			const result = await reportTask(
				{
					outcome: params?.outcome,
					did: String(params?.did ?? ''),
					how: String(params?.how ?? ''),
					pitfalls: params?.pitfalls,
					tools: params?.tools,
					evidence: params?.evidence,
				},
				{ sessionId: host.sessionId, taskId: task.id },
			);
			return text(
				result.status === 'reported'
					? `已交卷：${result.taskId}（reported）。主脑验收通过后才写记忆；被 reject 会收到反馈。`
					: `已收尾：${result.taskId}（${result.status}）。记忆已写入本岗位。`,
			);
		},
	};

	const accept = {
		...hubAcceptMeta,
		async execute(_toolCallId: string, params: any) {
			assertOrchestrator(host);
			const taskId = String(params?.task ?? '').trim();
			if (!taskId) throw new Error('要给出任务 id');
			const note = typeof params?.note === 'string' ? params.note : undefined;
			if (params?.decision === 'reject') {
				const task = await rejectTask(taskId, { sessionId: host.sessionId }, note);
				return text(`已打回：${task.id}（第 ${task.rejects} 次），反馈已投递给 worker。`);
			}
			const task = await acceptTask(taskId, { sessionId: host.sessionId });
			// 机检有出入但不拦收尾时，这里必须把它说出来：不然主脑只看到「已验收」，
			// 把一条错证据当成核过的（以前失败直接进 blocked，现在改成警告）。
			const warning = task.result?.warning ? `\n警告：${task.result.warning}` : '';
			return text(`已验收：${task.id}（${task.status}）。记忆已写入本岗位。${warning}`);
		},
	};

	const status = {
		...hubStatusMeta,
		async execute(_toolCallId: string, params: any) {
			assertOrchestrator(host);
			const id = typeof params?.task === 'string' ? params.task.trim() : '';
			if (id) {
				const task = await getTask(id);
				if (!task) throw new Error(`任务不存在：${id}`);
				// 孤儿（K11）：父任务已终态 / 已不在盘上，或派活的是同角色（main）的另一个会话
				// （parent.taskId === null）——多渲染一行，说清「不归你管但能收尸」。
				// 纯展示：不据此改状态，也不动守卫（能取消不能发话）。
				const orphan = await orphanOf(task, { sessionId: host.sessionId });
				const notes = orphan ? new Map([[task.id, orphanNote(orphan)]]) : undefined;
				return text(renderStatus([task], { detail: true, ...(notes ? { notes } : {}) }));
			}
			return text(renderStatus(await listTasks({ limit: 20 })));
		},
	};

	const listRoster = {
		...hubRosterMeta,
		async execute(_toolCallId: string, params: any) {
			assertOrchestrator(host);
			return text(renderRoster(await roster(typeof params?.query === 'string' ? params.query : '')));
		},
	};

	const memory = {
		...hubMemoryMeta,
		async execute(_toolCallId: string, params: any) {
			const agentId = host.agentId?.trim();
			if (!agentId) throw new Error('这个会话没有岗位记忆（只有 domain / variant 岗位有）');
			if (params?.op === 'write') {
				// 版本树要记「谁改的」：index 的 `by` 不进正文（正文有 4096 硬上限），
				// 但没它就分不出这一版是模型自己写的还是整合会话改的。
				// `reason='integration'` 会在 Agent 页显示成「整合」徽章（S3b）：只认系统起的
				// 整合任务（派活会话 = `MEMORY_INTEGRATION_CALLER_SESSION`）。**不认标题前缀**：
				// 标题是任务自己起的，任何会话 hub_spawn 时都能带一样的标题 —— 认标题 = 防冒领
				// 形同虚设；`parent.sessionId` 只有平台侧 spawn 能写，才挡得住冒领。
				const reason = params?.reason === 'integration' ? 'integration' : 'manual';
				const taskId = host.taskId ?? null;
				if (reason === 'integration') {
					const bound = taskId ? await getTask(taskId) : undefined;
					if (!bound || bound.parent?.sessionId !== MEMORY_INTEGRATION_CALLER_SESSION) {
						throw new Error(`reason="integration" 只能在系统起的「记忆整合」任务里用（派活会话 = ${MEMORY_INTEGRATION_CALLER_SESSION}）；普通写用默认 manual`);
					}
				}
				const note = typeof params?.note === 'string' && params.note.trim() ? params.note.trim().slice(0, 200) : null;
				const result = await writeMemoryDoc(agentId, String(params?.text ?? ''), {
					reason,
					agent: agentId,
					taskId,
					...(note ? { note } : {}),
				});
				return text(`已写入 MEMORY.md（${result.chars} 字符，版本 ${result.versionId}）。下一个班次生效。`);
			}
			return text(await readMemoryBrief(agentId));
		},
	};

	// 返回顺序必须与 HUB_TOOL_META 一致：注册表顺序就是模型看到的声明顺序，
	// 两边错位时 CUSTOM_TOOL_META 按下标配到的 description / parameters 会张冠李戴。
	return [spawn, plan, send, status, listRoster, cancel, pause, report, accept, budget, say, ask, answer, forward, memory];
}
