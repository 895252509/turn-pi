import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FileDiff } from 'lucide-react';
import { resolveOpenTarget, useStore } from '@/lib/store';
import { turnEditGroups, turnNumberOf, type EditGroup, type TurnItem } from '@/lib/turnEdits';

/**
 * 轮次末尾的「edit 汇总」：不依赖 agent 是否 report_files。
 *
 * 默认收成一行；展开后列出本轮改过的文件。点文件不在消息里展开 patch，
 * 而是把这一轮的 edit patch 作为 diff tab 打开到右栏——和 dsh 一样，
 * 改动详情留在文件预览区，聊天区只保留一行摘要。
 *
 * 它仍然是“调用级改动”的拼接，不是净 diff：同一文件改几次就有几段。
 */
export function TurnEditsCard({ turn }: { turn: TurnItem }) {
	const openDiff = useStore((s) => s.openDiff);
	const sessionId = useStore((s) => s.sessionId) ?? '';
	const currentTurns = useStore((s) => s.turns);
	const showToast = useStore((s) => s.showToast);
	const groups = useMemo(() => turnEditGroups(turn), [turn]);
	const [open, setOpen] = useState(false);

	if (!groups.length) return null;

	const additions = groups.reduce((sum, group) => sum + group.additions, 0);
	const deletions = groups.reduce((sum, group) => sum + group.deletions, 0);

	const openGroup = (group: EditGroup) => {
		const state = useStore.getState();
		// patch 头里可能是绝对路径（保留 `/`），比去前缀后的 group.path 更可靠。
		// 绝对路径如果不在任何已注册 root 里，就不要退回去掉 `/` 的相对路径，
		// 否则可能把同名文件开错。
		const candidates = group.openPath.startsWith('/')
			? [group.openPath]
			: [group.openPath, group.path].filter(Boolean);
		let target: ReturnType<typeof resolveOpenTarget> | null = null;
		let error = '';
		for (const candidate of candidates) {
			const next = resolveOpenTarget(state, candidate);
			if (!('error' in next)) {
				target = next;
				break;
			}
			error ||= next.error;
		}
		if (!target) {
			showToast(error || '无法打开文件');
			return;
		}
		// 生成中还没有 settled 统计：服务端 `turns` 已经包含当前这条用户消息。
		const turnNumber = turnNumberOf(turn) ?? Math.max(1, currentTurns);
		openDiff(
			{ kind: 'turn', sessionId, root: target.root, path: target.relative, turn: turnNumber },
			group.patches,
		);
	};

	return (
		<div className="turn-edits" data-turn-edits>
			<button
				type="button"
				className="turn-edits-head"
				aria-expanded={open}
				title={
					open
						? '收起本轮 edit 改动'
						: '展开本轮 edit 改动的文件列表；点文件在右栏看 diff（write / bash 的改动不在这里）'
				}
				onClick={() => setOpen((value) => !value)}
			>
				<FileDiff aria-hidden="true" />
				<strong>本轮编辑 {groups.length} 个文件</strong>
				<span className="turn-edits-stats">
					<span className="diff-add-stat">+{additions}</span>
					<span className="diff-del-stat">−{deletions}</span>
				</span>
				{open ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
			</button>
			{open ? (
				<ul className="turn-edits-list">
					{groups.map((group) => (
						<li key={group.path}>
							<button
								type="button"
								className="turn-edits-file"
								title={`在右栏查看 ${group.path} 的本轮改动`}
								onClick={() => openGroup(group)}
							>
								<FileDiff aria-hidden="true" />
								<span className="turn-edits-path">{group.path}</span>
								<span className="turn-edits-file-stats">
									<span className="diff-add-stat">+{group.additions}</span>
									<span className="diff-del-stat">−{group.deletions}</span>
								</span>
								{group.patches.length > 1 ? (
									<span className="turn-edits-count">{group.patches.length} 次</span>
								) : null}
								<span className="turn-edits-open" aria-hidden="true">
									↗
								</span>
							</button>
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}
