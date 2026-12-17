/**
 * 中枢写进会话的提示词：任务首条消息。
 *
 * 放这里而不是 spawn.ts：它是**文案**，会随产品定位改（比如 P4 的验收/收尾流程），
 * 和派活/串行/超时的状态机没有关系。agents.ts 预览也要用同一份，不能各写一遍。
 */
import type { Task } from './task-store.ts';

type PromptTask = Pick<Task, 'id' | 'title' | 'goal'> &
	Partial<Pick<Task, 'delivery' | 'stage' | 'planId' | 'stepId'>>;

export interface PromptContext {
	/** 计划里这一步骤的验收判据（派活者/计划写的）：worker 看不到计划，必须拼进来。 */
	acceptance?: readonly string[];
	/** 派活当时读到的现场（base / worktree / 上游）；见 handoff.ts。 */
	handoff?: readonly string[];
	/** 代码交付任务开工时按需读取的已审核技能正文（不是只列名称）。 */
	deliverySkill?: { name: string; treeHash: string; content: string };
	/** 卡引用了交付技能但当前不可自动注入时的可区分提示（未注入正文）。 */
	deliverySkillNotice?: string;
}

/** base / worktree 的未提交改动不属于执行者：这条写死在每个 git 步骤里。 */
const LEAVE_WORKING_TREE_ALONE =
	'工作区里已有的未提交改动不是你的：不要 stash / checkout -- / reset --hard / clean，也不要为了「干净」把它们删掉或提交。要动先问主脑。';

export function taskPrompt(task: PromptTask, context: PromptContext = {}): string {
	const lines = [
		`任务 ${task.id}：${task.title}`,
		'',
		task.goal,
		'',
		'你是这个任务的执行者：只做这件事，不顺手扩大范围；需要人决定就停下来说明原因。',
	];

	if (task.planId && task.stepId) {
		lines.push(
			`计划：${task.planId} / ${task.stepId}。计划由主脑亲自回写，你不要改计划，也不要替主脑标记步骤完成。`,
		);
	}

	if (context.acceptance?.length) {
		lines.push('', '验收判据（派活者定的，交卷前按这几条自查）：');
		for (const item of context.acceptance.slice(0, 10)) lines.push(`- ${item}`);
	}

	if (context.handoff?.length) {
		lines.push('', '现场快照（平台在派活时读出来的事实，不是结论；按它判断，不要凭想象写前提）：');
		for (const item of context.handoff.slice(0, 12)) lines.push(`- ${item}`);
	}

	if (context.deliverySkill?.content.trim()) {
		const { name, treeHash, content } = context.deliverySkill;
		const body = content.trim();
		// 去重：goal 里若已带同一份正文，不再重复一遍。
		if (!task.goal.includes(body)) {
			lines.push(
				'',
				`已审核交付技能（${name} @ ${treeHash.slice(0, 12)}）：以下是技能库里通过审核的同一份正文，只在本次任务开工时按需读取；不要改写它，也不要自动执行其中的脚本。`,
				body,
			);
		}
	}
	if (context.deliverySkillNotice) {
		lines.push('', `交付技能提示：${context.deliverySkillNotice}`);
	}

	if (task.delivery === 'git' && task.stage === 'develop') {
		lines.push(
			'这是 git 开发步骤：在独立 worktree 里改代码、跑测试、commit；随后推送开发分支（全限定 HEAD:refs/heads/<branch>，ls-remote 复核 sha）并创建 PR（五段描述：做了什么 / 怎么验的 / 踩了什么坑 / 主动放弃了什么 / 已知遗留）。不要改 base，不要合并；hub_report 写 PR #、分支/commit、测试命令与关键输出、一句话结论。打回后在同一 worktree / 同一分支 / 同一 PR 继续改并 push，不新建 PR；push 或 PR API 失败按交付回退通道写清分支/commit 与阻断原因。',
			LEAVE_WORKING_TREE_ALONE,
			'引用 `文件:行号` 时用 `sed -n \'<行>p\'` 复核那一行是不是你要说的内容；行数用 `wc -l` / `awk`，不要用 read 工具回报的「还有 N 行」（它会多算一行）。',
		);
	} else if (task.delivery === 'git' && task.stage === 'merge') {
		lines.push(
			'这是合并步骤（授权合并角色）：在 base 共享目录操作，PR 已由开发创建。不要 checkout / 切换 base 当前分支；严格档须独立复审通过并取得合并授权后再合，审核通过不等于合并授权。只做机械合并：核对 PR 当前 head SHA 等于审核通过 SHA、mergeable 且合成面已收敛（交集已复审或为空），不重审；以 merge commit 合并（禁止 squash / rebase、不删分支），POST /merge 返回 200 空 body 必须 GET 复核 merged:true 与 merge_commit_sha；不要改业务代码，不要新开 worktree。',
			'同步 base 的方式按现场快照决定：base 落后 origin 就先取；base 有自己的未提交改动就别用会覆盖它们的命令；能不能 `--ff-only` 由实际状态说了算，不是默认就能。拿不准就 hub_report(blocked)。',
			LEAVE_WORKING_TREE_ALONE,
			'hub_report 写 PR URL、审核通过 SHA 与授权状态、merge commit（如已合并）和验证结果。',
			'遇到 PR 冲突 / merge 被拒 / API 异常：不要自己解冲突，不要动 base 工作区；立即 hub_report(outcome:\'blocked\', did:\'合并受阻：…\', evidence:[PR #、当前 base SHA、冲突文件、审核通过 SHA])，交直接派发会话协调原开发步骤回原 worktree/原分支解决；技术冲突不要直接问用户。',
		);
	} else if (task.delivery === 'git' && task.stage === 'cleanup') {
		lines.push(
			'这是清理步骤：只在合并成功后删除开发 worktree、清理本地/远端分支，并确认 base 干净。',
			'先做不要凭据的本地段（删 worktree、删本地分支、前后快照对比），再处理远端分支：卡在审批上时，本地那半已经交付了。',
			LEAVE_WORKING_TREE_ALONE,
			'base 的 HEAD 和文件内容在清理前后必须一致：删完自己再核对一遍，别只写「已清理」。',
		);
	} else if (task.delivery === 'shared' && task.stage === 'develop') {
		lines.push(
			'这是 shared 开发步骤：直接改共享目录，写任务一次只有一个；没有 PR / 合并。hub_report 写清改了哪些文件、怎么验证。',
			'共享目录里可能有别人的改动：不要 stash / checkout -- / reset --hard 掉它们。',
			'引用 `文件:行号` 时用 `sed -n \'<行>p\'` 复核内容；行数用 `wc -l` / `awk`。',
		);
	} else if (task.delivery === 'shared' && task.stage === 'cleanup') {
		lines.push('这是 shared 清理步骤：确认没有残留的排队写任务和临时文件，再把现场交回。');
	}

	lines.push(
		'收尾必须调用 hub_report：写下结论、做法、踩过的坑和用到的工具组合；不调用任务会一直停在 running。',
		'证据给能核对的东西（`文件:行号`、命令、PR 链接）；写了 `文件:行号` 就要保证那一行真是你说的内容——验收的派活会话会按内容核对，不只是看行号在不在范围里。',
		'如果这次学到可复用的做法/坑，写进 hub_report 的 how / pitfalls。',
	);
	return lines.join('\n');
}
