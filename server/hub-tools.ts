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
import { cancelTask, pauseTask, reportTask, resolveSpawnBinding, sendToTask, spawnTask } from './hub/spawn.ts';
import type { PauseReceipt, SpawnResult } from './hub/spawn.ts';
import { acceptTask, rejectTask } from './hub/accept.ts';
import { deps } from './hub/contracts.ts';
import { cancelStep, closePlan, createPlan, doneStep, getPlan, listPlans, reopenStep, updatePlan } from './hub/plan-store.ts';
import type { HubPlan, PlanClosedBy, PlanView } from './hub/plan-store.ts';
import { planDivergence } from './hub/reconcile.ts';
import { getTask, listTasks, taskForSession } from './hub/task-store.ts';
import { hubError } from './hub/util.ts';
import { can, principalOf } from './hub/can.ts';
import type { Principal, PrincipalKind } from './hub/can.ts';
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
	'hub_spawn 之前先用 hub_status roster:true 确认现有岗位里没有更合适的（看 description / domain），没有再从 base fork；fork 太便宜，会很快长出一堆没人认识的岗位。',
	'hub_spawn 的 goal 要写清「做什么 + 验收标准」：worker 只看得到这一段，不会自动继承你脑子里的上下文。',
	'hub_spawn 派代码类任务时让 worker 在 worktree 里跑（默认有写工具就会开）；不要向 worker 转述凭据，它有自己的 cred_list / cred_use。',
	'hub_spawn 默认继承你自己的工作区；目标在已注册的子工作区时，先查 runtime/workspaces.json 拿到 workspaceId 再显式传入，不要因为目标路径在子目录就默认落到父目录的 shared。',
	'hub_spawn 一个任务只做一件事：需要并行的拆成多个任务，别把三件事塞进一个 goal。',
	'hub_spawn 的返回里带 isolation：mode=worktree 才是真隔离；mode=shared 表示这个工作区不是 git，写任务只能一个一个来（后到的会排队，不会报错）。',
	'hub_spawn 返回 isolation.mode=shared 而你想并行时：先 hub_ask 问用户要不要把这个目录纳入 git，同意了再派一个执行者去建仓库，收到它的 hub_report 之后再派并行任务；不要自己 git init。',
	'hub_spawn 的 allowShared 不要用来绕过隔离：两个写任务改同一棵树，后收尾的会覆盖前一个，而且两份 report 都会写成功。',
	'hub_spawn 的 git 交付走五步：派活 → 开发（worktree + 测试 + commit + push 分支 + 提 PR（五段描述），只报 PR #/分支/commit 与一句话，不合并、不碰 base）→ 验收/审核（直接派发会话转达；独立临时树复验 PR 当前 head SHA，四段结论贴 PR 评论或 Hub 报告，通过结论绑定被审 head SHA；审核者只审不合）→ 合并（授权合并角色在 base 共享目录只做机械合并：核对 PR head SHA == 审核通过 SHA、mergeable、合成面已收敛，以 merge commit 合并，禁止 squash/rebase/删分支，不重审、不改业务代码；冲突/被拒/API 异常立即 blocked 且不动 base，交派活者转开发者回原树解决）→ 清理。非 git 交付走四步：派活 → 开发 → 验收 → 清理，没有合并/PR。',
	'hub_spawn 派 git 开发任务时传 delivery:\'git\' 和 stage:\'develop\'，并显式传 workspaceId；不要让它在非 git 工作区静默退成 shared。合并任务用 delivery:\'git\' + stage:\'merge\'（在 base 共享目录跑，不再开 worktree），清理任务用 stage:\'cleanup\'。',
	'hub_spawn 的合并冲突回退：merge 任务应 report blocked（PR #、当前 base SHA、冲突文件）且不动 base；主脑先把 develop step 重开为 running，再 hub_spawn({delivery:\'git\', stage:\'develop\', intoWorktree:<原开发树>, planId, stepId:\'develop\'}) 让原开发者在原 worktree/原分支优先 git merge origin/<base>（如 rebase 必须 --force-with-lease）、测试、push 同一分支更新同一 PR；旧 head 审核通过自动失效，必须独立增量复审并绑定新 head SHA，验收后再重试 merge。',
	'hub_spawn 的 planId + stepId 是可选的显式归属：缺任意一个会自动建 ownerTaskId=caller.taskId（main 为 null）的最简计划（step id=work）并绑定；显式给了就校验计划存在 / 未关闭 / delivery 一致 / 步骤存在未终结且当前会话有权（main 全部；worker 只能自己拥有的计划或自己正在执行的步骤）。',
	'hub_spawn 并发只受全局 maxLive 与工作区写锁串行约束：同一张卡可以并行多个班次；工作区写锁忙时共享写任务自动排队（FIFO），不报错。',
	'hub_spawn 的 fork.from 可以是任意已有卡：一次性复制父卡配置并快照父卡 MEMORY.md，生成普通新卡（不复制 experience.jsonl；没有临时卡生命周期/自动合并/退役/深度限制）；description 必填（为什么 fork、只做哪一件事）。首次用 fork 前先 hub_status roster:true 看现有岗位。',
];

const ASK_GUIDELINES = [
	'hub_ask 是交棒，不是阻塞：发出去本轮就结束（后续工具一律被拒），答案回来会开新一轮。一次把要问的问清楚。',
	'hub_ask 一次最多 4 题，且每题必须互相独立；有依赖的（先选 A/B，再定 A 的细节）要分两次问，否则答案会互相矛盾。',
	'hub_ask 能自己决定的技术细节自己定，不要问；只有「需要授权」或「用户偏好」才上行。问的时候用 defaultOptionId 给出你倾向的推荐项（只作推荐、不会自动生效）。',
	'hub_ask 的 worker 只能 to=parent（问派活者）；需要用户拍板由主脑 to=user 或 hub_forward。不自动过期：不答就一直等，直到父处理或取消。',
	'hub_ask 的 details 是给人和派活者看的背景（可选），不要把密钥或整段日志塞进去。',
];

const ANSWER_GUIDELINES = [
	'hub_answer 只能答 to 指向你的决策；问用户的那类只能 hub_forward，不能代答。',
	'hub_answer 的 text 是补充约束（和选项一起用时以文字为准），不是装饰：写清范围、例外、验收标准。',
	'hub_answer 要么选一个选项、要么写一句话；两个都不给是空回答（答不了用 hub_forward）。',
	'hub_answer 答完就是最终答案：同一批只 resume 一次，之后不能再改。',
];

const FORWARD_GUIDELINES = [
	'hub_forward 用于「我答不了」：原样上浮给派活者或用户，保留 requestId，不换 id、不改写问题；worker 只能上浮给 parent。',
	'hub_forward 可以用 note 补充上下文，也可以用 defaultOptionId 标出推荐的默认项（必须是原问题已有 option id，只作推荐、不会自动生效）；不能收窄或新增选项。',
	'hub_forward 之前先确认自己是不是真答不了：技术细节、命名、实现取舍由你决定，不要把球踢给用户。',
];

const SEND_GUIDELINES = [
	'hub_send 只给自己派出的班次发话；任务结束后不能续写，要接着干就新开一个任务（hub_spawn）。',
	'hub_send 在班次生成中时排队（followUp），不会打断当前轮。',
	'hub_send 只恢复 waiting(action=send) 等可恢复等待；等决策答案（waiting action=answer）会被拒绝（E_STATE），请用 hub_answer / hub_forward。',
];

const CANCEL_GUIDELINES = [
	'hub_cancel 取消是不可逆的：任务落 cancelled，班次会话保留可看，但不能再 hub_report。',
	'hub_cancel 用于派错了（岗位不对、目标写错）：先取消再重派，不要用 hub_send 硬掰。',
	'hub_cancel 会级联取消未终态后代任务，并递归关闭后代任务名下的活跃计划为 cancelled；计划 step 保留不动。',
];

const PAUSE_GUIDELINES = [
	'hub_pause 立即 abort 当前轮并把任务转成 waiting{by:main,action:send}：会话与模型上下文都保留。',
	'hub_pause 只接受 running；queued 还没起会话，要放弃用 hub_cancel；hub_pause 在已在等待（action=send）的任务上再调是幂等（不报错）。',
	'hub_pause 会级联暂停 running/queued 后代（waitingFor.ref 记 pausedBy=<根任务 id>）；已是 waiting 的后代不动。恢复不自动级联，由父任务 hub_status 后决定 send/accept/cancel。',
	'hub_pause 暂停后用 hub_send 恢复，断点摘要由系统自动带上，不用手写前情；暂停会腾出并发额度，但班次仍是 live。',
];

const hubSpawnMeta = {
	name: 'hub_spawn',
	label: 'Delegate a task to a worker agent',
	description:
		'Spawn a worker agent session for one task. fork creates a normal card (from base or any existing card) by copying the parent config once and snapshotting the parent MEMORY.md. Returns a taskId and sessionId immediately; the worker runs in the background.',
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
							"Any existing card id to fork from (default 'base'). Fork copies the parent config once and snapshots its MEMORY.md into a normal new card.",
					}),
				),
				name: Type.String({ description: 'Slug for the new agent id (agent-<name>).' }),
				domain: Type.String({ description: 'Short domain label, e.g. ci, docs, frontend.' }),
				description: Type.String({
					description:
						'Required. Why this fork exists and the one thing it does; it becomes the roster line for the new card.',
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
					'git = worktree develop + push branch + PR / independent review / mechanical merge commit; shared = non-git serial directory. Default: inferred from workspace and stage.',
			}),
		),
		stage: Type.Optional(
			Type.Union([Type.Literal('develop'), Type.Literal('merge'), Type.Literal('cleanup')], {
				description:
					'develop = code + tests + commit + push branch + PR in worktree; merge = verify approved head SHA + mechanical merge commit in base; cleanup = remove worktree/branches.',
			}),
		),
		planId: Type.Optional(
			Type.String({
				description:
					'Plan id (p-...). Optional: with stepId it binds explicitly; if either is omitted a minimal plan (ownerTaskId=caller.taskId, main null; step id=work) is created and bound.',
			}),
		),
		stepId: Type.Optional(
			Type.String({
				description:
					'Plan step id. Optional: with planId it binds explicitly (plan must exist, be open, match delivery, and step must be non-terminal); if either is omitted a minimal plan is created and bound.',
			}),
		),
		allowShared: Type.Optional(
			Type.Boolean({
				description:
					'Allow a write task to run without isolation while another writer runs in the same directory. Off by default; only with explicit user consent.',
			}),
		),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const PLAN_GUIDELINES = [
	'hub_plan 是计划的唯一写入口，op 只有 create / read / update / done / reopen / cancel / close；main 可管所有计划，worker 只能操作 ownerTaskId 属于自己会话任务的计划。',
	'hub_plan 的计划是显式清单：plan.json 只有 {id,goal,ownerTaskId,delivery,steps:[{id,title,owner,verify,dependsOn,note,doneAt,cancelledAt}],closed}；步骤状态只看 doneAt / cancelledAt。',
	'hub_plan 步骤是否终结只看 doneAt / cancelledAt：done 写 doneAt（该 step 上有非终态任务或活跃子计划时拒绝并列出）；reopen 清 doneAt 与 cancelledAt；cancel 写 cancelledAt 并级联取消该 step 未终态任务、递归关闭子计划为 cancelled。',
	'hub_plan cancel 只取消一个步骤（plan+step 必填），不是在关闭整个计划；要关整个计划用 close outcome=cancelled。',
	'hub_plan close 写 closed={outcome,reason,at,by} 并做资源闭环：done 要求所有 step 已终结且无活跃（含后代）子计划；blocked 只记录并列出未清理资源；cancelled 先级联取消未终态任务与子计划，且必须确认后代全关、无未终态任务（级联失败/禁用不清理不写 closed）；已关闭只读，要接着干请新开计划并用 supersedes 指过去。',
	'hub_plan close 与 update/done/reopen/cancel 共享计划写锁：关闭校验/清理期间步骤操作、rawClosePlanCancelled 与在关闭计划下新建子计划都会被拒绝/忽略（E_PLAN_CLOSING），最终锁内复查步骤仍全终结、无未关闭后代、无活跃任务/会话后才提交 closed 与 closed:true 审计；cleanup.json 审计落盘失败同样阻止写 closed。',
	'hub_plan close 清理计划及已关闭后代计划的资源：归档所有未归档且非 busy 的终态会话（含 failed/cancelled 任务会话与 worktree 目录下残留会话；主脑/父派发/别计划会话不碰）；对计划拥有的 worktree 现查 git 状态，干净且分支已并入 base 的自动删目录+已合并的本地 pi 分支并标 removed；有活跃任务/busy 会话时任何模式都拒绝且不删；旧数据共享树若仍被其他计划任务/活跃会话引用，任何模式都不删并按冲突保留报出。',
	'hub_plan close 遇异常 worktree（脏/未跟踪、未合并独有提交、detached HEAD、分支不匹配、删除失败等）默认保留并报 E_PLAN_RESIDUE 逐项列出父计划/worktree/路径/分支/原因/关联任务；派活者重试时可传 abnormal=backup（先打包 git bundle 含分支与 detached HEAD 临时 ref+二进制 patch+未跟踪文件+manifest/sha256 并校验可还原，再 force 删除，备份路径在返回/错误/计划 cleanup.json 审计里）或 abnormal=discard（明确授权无备份强制清理）。',
	'hub_plan 的计划由 hub_spawn 显式绑定 planId+stepId 或自动建最简计划（ownerTaskId=caller.taskId，main 为 null；step id=work）产生；显式给时校验计划/步骤存在、未关闭、未终结且当前会话有权。',
	'hub_plan 步骤写了 verify 时，hub_accept 收尾会在 worktree/base 跑它，非 0 转 waiting 等决策；没写 verify 就不验证。',
	'hub_plan 子计划关系由 ownerTaskId → 任务所属 (planId,stepId) 推导；任务拥有计划（ownerTaskId=task.id）时，accept 前必须先把这些计划 close，否则拒绝并列出。',
];

const hubPlanMeta = {
	name: 'hub_plan',
	label: 'Create, read or update the orchestrator plan',
	description:
		'Explicit checklist plan (plan.json): create / read / update / done / reopen / cancel / close. Main can operate on any plan; a worker can only operate plans whose ownerTaskId belongs to its own session task. No task/accept/closing tool writes steps automatically.',
	promptSnippet: 'create or update the orchestrator plan',
	promptGuidelines: PLAN_GUIDELINES,
	parameters: Type.Object({
		op: Type.Union(
			[
				Type.Literal('create'),
				Type.Literal('read'),
				Type.Literal('update'),
				Type.Literal('done'),
				Type.Literal('reopen'),
				Type.Literal('cancel'),
				Type.Literal('close'),
			],
			{
				description:
					'create = new explicit checklist; read = view plan(s); update = write goal/delivery/steps or one step field; done/reopen/cancel = explicit step terminal state; close = terminal plan state (read-only afterwards).',
			},
		),
		plan: Type.Optional(Type.String({ description: 'Plan id (p-...). Required for update/done/reopen/cancel/close; optional for read.' })),
		goal: Type.Optional(Type.String({ description: 'Plan goal (required for create; update may rewrite it).' })),
		delivery: Type.Optional(
			Type.Union([Type.Literal('git'), Type.Literal('shared')], {
				description: 'git / shared workflow. Defaults to shared when omitted on create.',
			}),
		),
		steps: Type.Optional(
			Type.Array(
				Type.Object({
					id: Type.Optional(Type.String({ description: 'Step id (lowercase letters / digits / hyphen). Omit to auto-generate step-N.' })),
					title: Type.String({ description: 'Step title.' }),
					owner: Type.Optional(
						Type.Union([Type.Literal('main'), Type.Literal('worker'), Type.Literal('system')]),
					),
					verify: Type.Optional(Type.String({ description: 'Command that must exit 0 at accept time (worktree/base); empty = no verification.' })),
					dependsOn: Type.Optional(Type.Array(Type.String())),
					note: Type.Optional(Type.String()),
				}),
				{ description: 'create / update: explicit step list (replaces the whole list on update; doneAt/cancelledAt of same ids are preserved).' },
			),
		),
		step: Type.Optional(Type.String({ description: 'Step id for update patch and required for done / reopen / cancel.' })),
		title: Type.Optional(Type.String({ description: 'update one step: replace title.' })),
		owner: Type.Optional(
			Type.Union([Type.Literal('main'), Type.Literal('worker'), Type.Literal('system')], {
				description: 'update one step: replace owner.',
			}),
		),
		verify: Type.Optional(Type.String({ description: 'update one step: replace verify command (empty = none).' })),
		dependsOn: Type.Optional(Type.Array(Type.String(), { description: 'update one step: replace dependsOn list.' })),
		note: Type.Optional(Type.String({ description: 'update one step: replace note.' })),
		supersedes: Type.Optional(
			Type.String({ description: 'create: id of a CLOSED plan this one takes over (history link; target must exist and be closed).' }),
		),
		outcome: Type.Optional(
			Type.Union([Type.Literal('done'), Type.Literal('blocked'), Type.Literal('cancelled')], {
				description: 'close: final outcome written to closed={outcome,reason,at,by}.',
			}),
		),
		reason: Type.Optional(Type.String({ description: 'close / cancel: why (required for close; optional for cancel cascade message).' })),
		abnormal: Type.Optional(
			Type.Union([Type.Literal('backup'), Type.Literal('discard')], {
				description:
					'close only: how to handle abnormal worktrees (dirty/untracked, unmerged commits, detached HEAD, branch mismatch). Omit = keep and reject with E_PLAN_RESIDUE; backup = full verified backup (git bundle including branches + detached HEAD temp ref + binary patch + untracked files + manifest/sha256 under hub/plans/<planId>/cleanup-backup/) then force-remove; discard = force-remove with no backup. Active tasks / busy sessions always reject.',
			}),
		),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const hubAskMeta = {
	name: 'hub_ask',
	label: 'Ask the orchestrator (or user) for a decision, ending this turn',
	description:
		'Ask 1–4 independent questions and end this turn. Workers can only ask their parent; main can ask the user. The task goes to waiting; when the answers come back a new turn starts. Use only for authorisation or user preference, not for things you can decide yourself.',
	promptSnippet: 'ask for a decision and end this turn',
	promptGuidelines: ASK_GUIDELINES,
	parameters: Type.Object({
		to: Type.Optional(
			Type.Union([Type.Literal('parent'), Type.Literal('user')], {
				description: 'parent (default) = whoever spawned you (worker must use parent); user = the human decision page (main only).',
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
					Type.String({ description: 'Recommended default option (must be an existing option id). Recommendation only; never auto-applied.' }),
				),
			}),
			{ description: '1–4 questions. Each must be independent of the others.' },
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
		'Answer one or more pending decision requests that are addressed to this session. Pick options and/or write text; text overrides options where they conflict.',
	promptSnippet: 'answer a decision request addressed to me',
	promptGuidelines: ANSWER_GUIDELINES,
	parameters: Type.Object({
		ids: Type.Array(Type.String(), { description: 'Decision request ids (req-...), usually one batch.' }),
		optionIds: Type.Optional(Type.Array(Type.String(), { description: 'Chosen option ids. Single-choice questions take at most one.' })),
		text: Type.Optional(Type.String({ description: 'Extra constraint or free-form answer. ≤2000 chars.' })),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const hubForwardMeta = {
	name: 'hub_forward',
	label: 'Forward a decision to my parent or the user',
	description:
		'Pass a decision request upward unchanged (same id, recorded path). Use when you cannot answer it. Workers can only forward to their parent; main can forward to the user. You may add a note and recommend a defaultOptionId (an existing option id), never narrow or add options.',
	promptSnippet: 'forward a decision I cannot answer',
	promptGuidelines: FORWARD_GUIDELINES,
	parameters: Type.Object({
		ids: Type.Array(Type.String(), { description: 'Decision request ids to forward (keep the same ids).' }),
		to: Type.Optional(
			Type.Union([Type.Literal('parent'), Type.Literal('user')], { description: 'parent (worker must use parent; main defaults to user)' }),
		),
		note: Type.Optional(Type.String({ description: 'Context for the next reader. ≤500 chars. Do not restate the question.' })),
		defaultOptionId: Type.Optional(
			Type.String({ description: 'Recommended default option (must be an existing option id from the original question). Recommendation only; never auto-applied.' }),
		),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const hubSendMeta = {
	name: 'hub_send',
	label: 'Send a message to a worker session',
	description:
		'Send a follow-up instruction to a task you spawned. Queues as followUp when the worker is busy; resumes waiting tasks only when waitingFor.action is send (waiting for a decision answer is rejected with E_STATE).',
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
	label: 'Pause a worker task (abort the current turn, keep the session)',
	description:
		'Pause a running task immediately: the current turn is aborted, the task becomes waiting (waitingFor action=send), the session and model context are kept, and hub_send resumes it with the same context plus an automatic progress summary. running/queued descendants are cascade-paused with waitingFor.ref=pausedBy=<root task id>; resume is not cascaded.',
	promptSnippet: 'pause a worker task',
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
	'hub_status roster:true 派活前先看：已有岗位的描述和最近记忆比「新 fork 一个」便宜得多（可用 query 过滤 id / domain / description）。',
	'hub_status roster:true 里的「最近」是它上一次收尾自述的结论；没有记忆说明它还没真正干过活。',
	'hub_status roster:true 里不可派活的卡（status=inactive）要先把卡改回 active，或者换一张卡。',
];

const hubStatusMeta = {
	name: 'hub_status',
	label: 'List task status or the agent roster',
	description:
		'Show recent tasks (or one task) with status, agent, elapsed time, token usage and errors; roster:true lists agent cards with domain, description, active task count and the last thing they learned (query filters id / domain / description).',
	promptSnippet: 'list task status or the agent roster',
	promptGuidelines: STATUS_GUIDELINES,
	parameters: Type.Object({
		task: Type.Optional(Type.String({ description: 'Task id (t-...). Omit for the 20 most recent tasks.' })),
		roster: Type.Optional(Type.Boolean({ description: 'true = list the agent roster instead of tasks.' })),
		query: Type.Optional(Type.String({ description: 'Substring filter over roster id / domain / description.' })),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const REPORT_GUIDELINES = [
	'hub_report 收尾必须调用：不调用任务会一直停在 running，派活者也收不到结果。',
	'hub_report 的 did 写交付了什么；how 写下次能复用的做法；pitfalls 写踩过的坑；tools 写实际用到的工具组合；lessons 写可复用经验的候选条目。',
	'hub_report 是交卷，不是完成：状态落在 reported 等直接派发会话验收；被 reject 会带着反馈回到 running。lessons 只在验收通过（任务 done）或 failed 终态由服务端写进 experience.jsonl；reject / cancelled 不写。',
	'hub_report 里不确定的事实不要写成结论；证据给文件路径、命令或链接，验收的人会核对。',
	'hub_report 的证据支持 kind=file + line + contains：声明「第 12 行应该有 X」后，收尾时会真的打开文件核；行号错了/条款变了会被拦下来，比事后人工逐条读便宜。',
];

const hubReportMeta = {
	name: 'hub_report',
	label: 'Report the task result and propose lessons',
	description:
		'Close the task this session was given: outcome, what you delivered, how you did it, pitfalls, tools, lessons. Lessons are queued for the server-side experience ledger and written only when the task is accepted (done) or ends failed. Queues the result for the orchestrator.',
	promptSnippet: 'report the task result and propose reusable lessons',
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
		lessons: Type.Optional(
			Type.Array(Type.String(), { description: 'Reusable lessons for this agent. Saved to experience.jsonl only on accept (done) or failed terminal.' }),
		),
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
	'hub_accept 只能由这个任务的直接派发会话调用（主脑或领任务的 worker）：不能越级验孙任务、跨会话、或自己验自己；internal 任务由系统自动收尾。',
	'hub_accept 要看证据：报告里的文件、命令、链接要能对上目标；对不上就 reject，不要替它补结论。',
	'hub_accept 收尾会自动跑 verify（步骤里写了 verify 才有）和 evidence 机检；verify 不过转 waiting 等决策并给出原因，evidence 对不上只记 warning 不拦收尾。要让 worker 改完再交卷用 hub_send。',
	'hub_accept 打回有上限（默认 3 次，PI_HUB_MAX_REJECTS）：到上限还不过说明目标写错了，改目标重派比再返修一轮便宜。',
	'hub_accept 的 note 是 worker 唯一能看到的反馈：写要求、写判据，不写情绪。',
];

const hubAcceptMeta = {
	name: 'hub_accept',
	label: 'Accept or reject a reported task',
	description:
		'Review a task that a worker reported (only the task\'s direct dispatcher session may do this): accept to run the closing pipeline (memory, cleanup, done), or reject with a note to send it back to running.',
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


/** 目录顺序 = 模型看到的声明顺序；放在自定义工具末尾，默认不开启。 */
export const HUB_TOOL_META: ToolMeta[] = [
	hubSpawnMeta,
	hubStatusMeta,
	hubSendMeta,
	hubCancelMeta,
	hubPauseMeta,
	hubReportMeta,
	hubAcceptMeta,
	hubPlanMeta,
	hubAskMeta,
	hubAnswerMeta,
	hubForwardMeta,
];

export const HUB_TOOL_NAMES: string[] = HUB_TOOL_META.map((tool) => tool.name);

function hostKind(host: HubToolHost): PrincipalKind {
	return host.cardKind === 'orchestrator' ? 'main' : 'worker';
}

function hostPrincipal(host: HubToolHost, taskId?: string | null): Principal {
	return principalOf({
		sessionId: host.sessionId,
		kind: hostKind(host),
		taskId: taskId ?? host.taskId ?? null,
		agent: host.agentId ?? null,
	});
}

function hostCaller(host: HubToolHost, taskId?: string | null) {
	return {
		sessionId: host.sessionId,
		kind: hostKind(host),
		taskId: taskId ?? host.taskId ?? null,
		agent: host.agentId ?? null,
	};
}

function text(value: string) {
	return { content: [{ type: 'text', text: value }], details: undefined };
}

/**
 * `hub_pause` 的结构化回执（P1 新语义）：任务转成 `waiting{by:'main', action:'send'}`。
 * 中文句子照旧放在前面给人读，这一行单独成行、以 `{` 开头。
 */
function renderPauseReceipt(result: PauseReceipt): string {
	return JSON.stringify({
		taskId: result.taskId,
		status: result.status,
		waitingFor: result.waitingFor,
		...(result.cascade ? { cascade: result.cascade } : {}),
	});
}

function emitPlan(type: 'created' | 'updated', plan: PlanView): void {
	try {
		deps().emit('hub_plan', { type, plan });
	} catch {
		// 工具测试 / 独立调用可能没有 initHub；UI 还有 10s 轮询兜底。
	}
}

function renderCleanupSummary(cleanup: PlanView['cleanup']): string {
	if (!cleanup) return '';
	const lines: string[] = [];
	if (!cleanup.cleaned && cleanup.outcome === 'blocked') {
		const counts = cleanup.resources
			? `计划 ${cleanup.resources.plans.length} 个 / 任务 ${cleanup.resources.tasks} 个 / worktree ${cleanup.resources.worktrees.length} 个 / 会话 ${cleanup.resources.sessions} 个`
			: '未知';
		lines.push(`未清理资源：${counts}（blocked 只记录关闭，不清理）`);
		return lines.join('\n');
	}
	lines.push(
		`清理摘要：归档会话 ${cleanup.sessions.archived.length} 个（已归档 ${cleanup.sessions.alreadyArchived.length} 个跳过）；` +
			`删除 worktree ${cleanup.worktrees.removed.length} 个；保留 worktree ${cleanup.worktrees.kept.length} 个；` +
			`备份路径：${cleanup.backups.length ? cleanup.backups.join('、') : '无'}`,
	);
	if (cleanup.note) lines.push(`清理说明：${cleanup.note}`);
	for (const residue of cleanup.residue) {
		lines.push(
			`- 异常 worktree：计划 ${residue.planId} · ${residue.worktreeId} · path=${residue.path} · branch=${residue.branch} · task=${residue.taskIds.join(',') || '无'} · ${residue.reasons.join('；')}`,
		);
	}
	for (const failure of cleanup.failures) {
		lines.push(`- 清理失败（${failure.kind}）${failure.id}：${failure.message}`);
	}
	return lines.join('\n');
}

function renderPlan(plan: PlanView): string {
	const delivery = plan.delivery === 'git' ? 'git' : 'shared';
	const closed = plan.closed ? `closed:${plan.closed.outcome} · ` : '';
	const closable = plan.needsClose;
	const lines = [
		`计划 ${plan.id} · ${delivery} · ${closed}${plan.status}` +
			` · ${plan.progress.done}/${plan.progress.total}${closable ? ' · [待关闭]' : ''}`,
		`目标：${plan.goal}`,
		`ownerTaskId：${plan.ownerTaskId ?? 'null（main）'}`,
	];
	if (plan.supersedesPlanId) lines.push(`历史：接替已关闭的计划 ${plan.supersedesPlanId}`);
	if (plan.closed) {
		lines.push(
			`已关闭：${plan.closed.outcome} · by ${plan.closed.by} · ${new Date(plan.closed.at).toISOString()}`,
			`关闭理由：${plan.closed.reason}`,
			'关闭后只读：要接着干请新开计划（supersedes 指过去）。',
		);
	}
	if (plan.children.length) {
		lines.push(
			`子计划：${plan.children
				.map((child) => `${child.planId}（step=${child.stepId ?? '?'} · ${child.closed ? 'closed' : '活跃'}）`)
				.join('、')}`,
		);
	}
	const cleanupText = renderCleanupSummary(plan.cleanup);
	if (cleanupText) lines.push(cleanupText);
	if (closable) {
		lines.push(
			`[待关闭] 所有步骤已终结但还没关闭：hub_plan close plan=${plan.id} outcome=done reason=...（不会自动关）`,
		);
	}
	for (const step of plan.steps) {
		const bound = step.taskIds.length ? ` · task=${step.taskIds.join(',')}` : '';
		const deps = step.dependsOn.length ? ` · depends=${step.dependsOn.join(',')}` : '';
		lines.push(`- [${step.status}] ${step.id} ${step.title}（${step.owner}${bound}${deps}）`);
		if (step.doneAt) lines.push(`  doneAt：${new Date(step.doneAt).toISOString()}`);
		if (step.cancelledAt) lines.push(`  cancelledAt：${new Date(step.cancelledAt).toISOString()}`);
		if (step.verify) lines.push(`  验证命令：${step.verify}`);
		if (step.note) lines.push(`  备注：${step.note}`);
	}
	return lines.join('\n');
}

/** 计划 + 任务对账：进入工具结果的文本里，主脑不用手算两张表。 */
async function renderPlanWithReality(plan: HubPlan): Promise<string> {
	const text = renderPlan(plan);
	const diff = await planDivergence(plan).catch(() => []);
	return diff.length
		? `${text}\n\n计划与任务对不上（以任务状态为准，改计划用 hub_plan update）：\n${diff.map((line) => `- ${line}`).join('\n')}`
		: text;
}

/** 等待语义的一句话：回执必须照实说在等谁、做什么，不能一律说「已收尾」。 */
export function waitingForLine(waitingFor: Task['waitingFor']): string {
	if (!waitingFor) return '等待后续处理';
	const reason = waitingFor.reason ? `（${waitingFor.reason}）` : '';
	return `等 ${waitingFor.by} 的 ${waitingFor.action}${reason}`;
}

/**
 * `hub_accept` 的工具回执：只依据真实返回的 Task 状态说事。
 * - done：验收通过、收尾流水线完成、终态经验按规则落账；
 * - waiting：验收后停下等某方动作（main answer / worker decide / user decide…），尚未归档、尚未落账；
 * - failed：收尾失败，尚未归档，不写成已落账。
 */
export function renderAcceptReceipt(task: Task): string {
	const warning = task.result?.warning ? `\n警告：${task.result.warning}` : '';
	if (task.status === 'done') {
		return `已验收：${task.id}（done）。收尾流水线已完成，经验已按终态落账本岗位。${warning}`;
	}
	if (task.status === 'waiting') {
		return `已验收，但收尾未完成：${task.id}（waiting，${waitingForLine(task.waitingFor)}）。尚未归档，经验尚未落账；按等待事项处理后再继续。${warning}`;
	}
	if (task.status === 'failed') {
		const detail = task.error ? `：${task.error}` : '';
		return `验收后收尾失败：${task.id}（failed${detail}）。尚未归档，收尾未完成。${warning}`;
	}
	return `已验收：${task.id}（${task.status}）。${warning}`;
}

/** `hub_report` 的工具回执：reported / waiting(blocked) / failed / done 各自如实说，不能一律「已收尾」。 */
export function renderReportReceipt(result: { taskId: string; status: string }, task?: Task): string {
	if (result.status === 'reported') {
		return `已交卷：${result.taskId}（reported）。经验只在验收通过或 failed 终态由服务端落账；被 reject 会收到反馈。`;
	}
	if (result.status === 'waiting') {
		return `已交卷，但未完成：${result.taskId}（waiting，${waitingForLine(task?.waitingFor ?? null)}）。任务未落地，经验尚未落账；按等待事项处理后再继续。`;
	}
	if (result.status === 'failed') {
		return `已交卷：${result.taskId}（failed）。worker 自报失败，任务落 failed；未进入验收收尾。`;
	}
	return `已收尾：${result.taskId}（${result.status}）。`;
}

/** 派活结果里的计划归属行。 */
function spawnPlanLine(result: SpawnResult): string[] {
	if (!result.planId || !result.stepId) return [];
	return [`计划：${result.planId}/${result.stepId}；步骤终态用 hub_plan done/reopen/cancel，验收走 hub_accept。`];
}

async function canReadPlan(
	principal: ReturnType<typeof principalOf>,
	plan: Pick<PlanView, 'id' | 'ownerTaskId'>,
	claimedTask: Task | undefined,
): Promise<boolean> {
	if (principal.kind === 'main') return true;
	const ownerTask =
		plan.ownerTaskId && claimedTask && claimedTask.id === plan.ownerTaskId
			? claimedTask
			: plan.ownerTaskId
				? await getTask(plan.ownerTaskId).catch(() => undefined)
				: undefined;
	return can(principal, 'plan', { plan: { id: plan.id, ownerTaskId: plan.ownerTaskId }, ownerTask: ownerTask ?? null });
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
			const caller = {
				sessionId: host.sessionId,
				kind: hostKind(host),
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
			const claimedTask = claimed();
			const principal = hostPrincipal(host, claimedTask?.id ?? null);
			const actor = hostCaller(host, claimedTask?.id ?? null);
			const planId = typeof params?.plan === 'string' ? params.plan.trim() : '';
			const by: PlanClosedBy = hostKind(host) === 'main' ? 'main' : 'worker';
			if (op === 'close') {
				if (!planId) throw new Error('close 需要 plan id');
				const closed = await closePlan(planId, {
					outcome: params?.outcome,
					reason: String(params?.reason ?? ''),
					by,
					actorSessionId: host.sessionId,
					actor,
					abnormal:
						params?.abnormal === 'backup' || params?.abnormal === 'discard'
							? params.abnormal
							: params?.abnormal === undefined || params?.abnormal === null
								? undefined
								: String(params.abnormal),
				});
				emitPlan('updated', closed);
				const activeChildren = closed.children.filter((child) => !child.closed);
				const childLine =
					closed.closed?.outcome === 'blocked' && activeChildren.length
						? `活跃子计划：${activeChildren.map((child) => child.planId).join('、')}\n`
						: '';
				const summaryLine = renderCleanupSummary(closed.cleanup);
				return text(
					`已关闭计划 ${closed.id}（${closed.closed?.outcome}），之后只读。\n${childLine}` +
						`${summaryLine ? `${summaryLine}\n` : ''}${await renderPlanWithReality(closed)}`,
				);
			}
			if (op === 'create') {
				const ownerTaskId = hostKind(host) === 'main' ? null : (claimedTask?.id ?? null);
				if (hostKind(host) !== 'main' && !ownerTaskId) {
					throw hubError('E_PLAN_FORBIDDEN', 'worker 建计划必须绑定自己的任务（当前会话没有领任务）');
				}
				const created = await createPlan({
					goal: String(params?.goal ?? ''),
					delivery: params?.delivery,
					ownerTaskId,
					supersedesPlanId: typeof params?.supersedes === 'string' ? params.supersedes.trim() || null : null,
					steps: Array.isArray(params?.steps)
						? params.steps.map((step: any) => ({
								id: step?.id,
								title: String(step?.title ?? ''),
								owner: step?.owner,
								verify: step?.verify,
								dependsOn: step?.dependsOn,
								note: step?.note,
							}))
						: undefined,
					actor,
				});
				emitPlan('created', created);
				return text(`已建计划。\n${await renderPlanWithReality(created)}`);
			}
			if (op === 'update') {
				if (!planId) throw new Error('update 需要 plan id');
				const existing = await getPlan(planId);
				if (!existing || !(await canReadPlan(principal, existing, claimedTask))) {
					throw hubError('E_FORBIDDEN', `计划不存在或不属于当前会话：${planId}`);
				}
				const updated = await updatePlan(planId, {
					goal: typeof params?.goal === 'string' ? params.goal : undefined,
					delivery: params?.delivery === 'git' || params?.delivery === 'shared' ? params.delivery : undefined,
					steps: Array.isArray(params?.steps)
						? params.steps.map((step: any) => ({
								id: step?.id,
								title: String(step?.title ?? ''),
								owner: step?.owner,
								verify: step?.verify,
								dependsOn: step?.dependsOn,
								note: step?.note,
							}))
						: undefined,
					step: typeof params?.step === 'string' ? params.step.trim() || undefined : undefined,
					title: typeof params?.title === 'string' ? params.title : undefined,
					owner: params?.owner,
					verify: typeof params?.verify === 'string' ? params.verify : undefined,
					dependsOn: Array.isArray(params?.dependsOn) ? params.dependsOn.map(String) : undefined,
					note: typeof params?.note === 'string' ? params.note : undefined,
					actor,
				});
				emitPlan('updated', updated);
				return text(`已更新计划。\n${await renderPlanWithReality(updated)}`);
			}
			if (op === 'done' || op === 'reopen' || op === 'cancel') {
				if (!planId) throw new Error(`${op} 需要 plan id`);
				const stepId = typeof params?.step === 'string' ? params.step.trim() : '';
				if (!stepId) throw new Error(`${op} 需要 step id`);
				const input = {
					actor,
					by,
					actorSessionId: host.sessionId,
					reason: typeof params?.reason === 'string' ? params.reason : undefined,
				};
				const updated =
					op === 'done'
						? await doneStep(planId, stepId, input)
						: op === 'reopen'
							? await reopenStep(planId, stepId, input)
							: await cancelStep(planId, stepId, input);
				emitPlan('updated', updated);
				return text(`已${op === 'done' ? '标记步骤 done' : op === 'reopen' ? '重开步骤' : '取消步骤'}：${stepId}。\n${await renderPlanWithReality(updated)}`);
			}
			if (op === 'read') {
				if (planId) {
					const found = await getPlan(planId);
					if (!found || !(await canReadPlan(principal, found, claimedTask))) {
						throw hubError('E_FORBIDDEN', `计划不存在或不属于当前会话：${planId}`);
					}
					return text(await renderPlanWithReality(found));
				}
				const all = await listPlans({ limit: 1000 });
				const visible: HubPlan[] = [];
				for (const item of all) {
					if (await canReadPlan(principal, item, claimedTask)) visible.push(item);
					if (visible.length >= 20) break;
				}
				if (!visible.length) return text('当前会话还没有计划。');
				const rendered: string[] = [];
				for (const item of visible) rendered.push(await renderPlanWithReality(item));
				return text(rendered.join('\n\n'));
			}
			throw new Error(`未知操作：${String(op)}；允许 create / read / update / done / reopen / cancel / close`);
		},
	};

	const ask = {
		...hubAskMeta,
		async execute(_toolCallId: string, params: any) {
			const result = await askDecisions(
				{
					to: params?.to === 'user' ? 'user' : params?.to === 'parent' ? 'parent' : undefined,
					questions: Array.isArray(params?.questions) ? params.questions : [],
					evidence: params?.evidence,
				},
				{
					sessionId: host.sessionId,
					taskId: claimed()?.id ?? null,
					role: hostKind(host),
					agent: host.agentId ?? null,
				},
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
				},
				{ sessionId: host.sessionId, kind: 'agent', role: hostKind(host) },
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
					defaultOptionId:
						typeof params?.defaultOptionId === 'string' ? params.defaultOptionId : undefined,
				},
				{
					sessionId: host.sessionId,
					taskId: claimed()?.id ?? null,
					agent: host.agentId ?? null,
					role: hostKind(host),
				},
			);
			return text(`已转发：${result.ids.join('、')} → ${result.to === 'user' ? '用户' : '派活者'}。`);
		},
	};

	const send = {
		...hubSendMeta,
		async execute(_toolCallId: string, params: any) {
			const result = await sendToTask(
				{
					task: String(params?.task ?? '').trim(),
					text: String(params?.text ?? ''),
					mode:
						params?.mode === 'steer' || params?.mode === 'followUp' || params?.mode === 'prompt'
							? params.mode
							: undefined,
				},
				hostCaller(host, claimed()?.id ?? null),
			);
			return text(`已发送到 ${result.taskId}（${result.mode}）。`);
		},
	};

	const cancel = {
		...hubCancelMeta,
		async execute(_toolCallId: string, params: any) {
			const task = await cancelTask(
				String(params?.task ?? '').trim(),
				hostCaller(host, claimed()?.id ?? null),
			);
			const cascade = task.cascade;
			// 让人看见「顺带停了几个」：主脑取消根任务时，派生出来的活一起停了（P2d2）。
			const extra =
				cascade && (cascade.tasks > 0 || cascade.plans.length > 0)
					? ` 级联取消 ${cascade.tasks} 个任务（${cascade.plans.length} 个计划）` +
						(cascade.plans.length ? `：${cascade.plans.join('、')}（子计划已级联关闭为 cancelled）。` : '。')
					: '';
			return text(`任务 ${task.id} 已取消（${task.status}）。${extra}`);
		},
	};

	const pause = {
		...hubPauseMeta,
		async execute(_toolCallId: string, params: any) {
			const result = await pauseTask(
				{
					task: String(params?.task ?? '').trim(),
					reason: typeof params?.reason === 'string' ? params.reason : undefined,
				},
				hostCaller(host, claimed()?.id ?? null),
			);
			const cascadeLine = result.cascade?.tasks
				? `；级联暂停 ${result.cascade.tasks} 个后代（不自动恢复）`
				: '';
			return text(
				[
					`已暂停 ${result.taskId}：当前轮已停、会话保留；任务转 waiting（等主脑发话），恢复用 hub_send。已在等待时幂等（不重复写事件）${cascadeLine}。`,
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
					lessons: params?.lessons,
				},
				{ sessionId: host.sessionId, taskId: task.id, kind: hostKind(host), agent: host.agentId ?? null },
			);
			const view = await getTask(result.taskId).catch(() => undefined);
			return text(renderReportReceipt(result, view));
		},
	};

	const accept = {
		...hubAcceptMeta,
		async execute(_toolCallId: string, params: any) {
			const taskId = String(params?.task ?? '').trim();
			if (!taskId) throw new Error('要给出任务 id');
			const note = typeof params?.note === 'string' ? params.note : undefined;
			const caller = hostCaller(host, claimed()?.id ?? null);
			if (params?.decision === 'reject') {
				const task = await rejectTask(taskId, caller, note);
				return text(`已打回：${task.id}（第 ${task.rejects} 次），任务回到 running，反馈会发给 worker。`);
			}
			const task = await acceptTask(taskId, caller);
			return text(renderAcceptReceipt(task));
		},
	};

	const status = {
		...hubStatusMeta,
		async execute(_toolCallId: string, params: any) {
			const principal = hostPrincipal(host, claimed()?.id ?? null);
			// 岗位表只读查询：任意会话可用；query 过滤 id / domain / description。
			if (params?.roster === true) {
				const query = typeof params?.query === 'string' ? params.query : '';
				return text(renderRoster(await roster(query)));
			}
			const id = typeof params?.task === 'string' ? params.task.trim() : '';
			if (id) {
				const task = await getTask(id);
				if (!task) throw new Error(`任务不存在：${id}`);
				// worker 只能看到自己领的任务或自己会话派生的任务；主脑全部可见。
				if (!can(principal, 'status', { task })) {
					throw hubError('E_FORBIDDEN', `任务不在当前会话可见范围：${id}`);
				}
				return text(renderStatus([task], { detail: true }));
			}
			if (can(principal, 'status', {})) return text(renderStatus(await listTasks({ limit: 20 })));
			const visible = (await listTasks({ limit: 1000 }))
				.filter((task) => can(principal, 'status', { task }))
				.slice(0, 20);
			return text(renderStatus(visible));
		},
	};

	// 返回顺序必须与 HUB_TOOL_META 一致：注册表顺序就是模型看到的声明顺序，
	// 两边错位时 CUSTOM_TOOL_META 按下标配到的 description / parameters 会张冠李戴。
	return [spawn, status, send, cancel, pause, report, accept, plan, ask, answer, forward];
}
