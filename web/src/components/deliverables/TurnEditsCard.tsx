import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FileDiff } from 'lucide-react';
import { DiffPatch } from '@/components/diff/DiffPatch';
import { diffPathKey, parsePatch, patchPaths } from '@/lib/diff';
import type { Item, ToolRow } from '@/lib/types';

type TurnItem = Extract<Item, { kind: 'turn' }>;

interface EditGroup {
	path: string;
	patches: string[];
	additions: number;
	deletions: number;
}

/** edit 工具参数里的 path；args 可能被截断，JSON.parse 失败时退回正则。 */
function toolPathOf(tool: ToolRow): string | undefined {
	if (!tool.args) return undefined;
	try {
		const parsed = JSON.parse(tool.args);
		if (parsed && typeof parsed.path === 'string' && parsed.path.trim()) return parsed.path.trim();
	} catch {
		/* 截断的 JSON：继续用正则兜底 */
	}
	const match = /"path"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(tool.args);
	if (!match) return undefined;
	try {
		return JSON.parse(`"${match[1]}"`);
	} catch {
		return match[1];
	}
}

/**
 * 一个 edit patch 的解析结果按 tool 对象缓存：流式输出时正文每个 token
 * 都会重建 turn，但工具对象引用不变，没必要反复解析同一段 patch。
 */
const editMetaCache = new WeakMap<ToolRow, { path: string; additions: number; deletions: number } | null>();

function editMeta(tool: ToolRow): { path: string; additions: number; deletions: number } | null {
	if (editMetaCache.has(tool)) return editMetaCache.get(tool) ?? null;
	if (tool.name !== 'edit' || !tool.patch?.trim()) {
		editMetaCache.set(tool, null);
		return null;
	}
	const parsed = parsePatch(tool.patch);
	if (!parsed.files.length) {
		editMetaCache.set(tool, null);
		return null;
	}
	const path = diffPathKey(patchPaths(tool.patch)[0] ?? toolPathOf(tool) ?? '（未知文件）');
	const meta = path ? { path, additions: parsed.additions, deletions: parsed.deletions } : null;
	editMetaCache.set(tool, meta);
	return meta;
}

/**
 * 本轮 edit 调用的 patch，按文件归组。
 *
 * 只覆盖 edit —— write / bash 改的文件没有 patch，这是 A 版明确的边界；
 * 想要“整轮净 diff”需要快照基线（B 版）。
 */
function collectTurnEdits(turn: TurnItem): EditGroup[] {
	const groups = new Map<string, EditGroup>();
	for (const part of turn.parts) {
		if (part.kind !== 'tools') continue;
		for (const tool of part.tools) {
			const meta = editMeta(tool);
			if (!meta || !tool.patch) continue;
			const group = groups.get(meta.path) ?? { path: meta.path, patches: [], additions: 0, deletions: 0 };
			group.patches.push(tool.patch);
			group.additions += meta.additions;
			group.deletions += meta.deletions;
			groups.set(meta.path, group);
		}
	}
	return [...groups.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * 轮次末尾的「edit 汇总」：不依赖 agent 是否 report_files。
 *
 * 默认收成一行；展开后每个文件可单独看 patch。它是“调用级改动”的拼接，
 * 不是净 diff：同一文件改几次就有几段。
 */
export function TurnEditsCard({ turn }: { turn: TurnItem }) {
	const groups = useMemo(() => collectTurnEdits(turn), [turn]);
	const [open, setOpen] = useState(false);
	const [expanded, setExpanded] = useState<Set<string>>(new Set());

	if (!groups.length) return null;

	const additions = groups.reduce((sum, group) => sum + group.additions, 0);
	const deletions = groups.reduce((sum, group) => sum + group.deletions, 0);
	const toggleFile = (path: string) => {
		setExpanded((previous) => {
			const next = new Set(previous);
			if (next.has(path)) next.delete(path);
			else next.add(path);
			return next;
		});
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
						: '展开本轮 edit 改动；按调用累加，不是净 diff（write / bash 的改动不在这里）'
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
					{groups.map((group) => {
						const isOpen = expanded.has(group.path);
						return (
							<li key={group.path}>
								<button
									type="button"
									className="turn-edits-file"
									aria-expanded={isOpen}
									title={group.path}
									onClick={() => toggleFile(group.path)}
								>
									{isOpen ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
									<span className="turn-edits-path">{group.path}</span>
									<span className="turn-edits-file-stats">
										<span className="diff-add-stat">+{group.additions}</span>
										<span className="diff-del-stat">−{group.deletions}</span>
									</span>
									{group.patches.length > 1 ? (
										<span className="turn-edits-count">{group.patches.length} 次</span>
									) : null}
								</button>
								{isOpen ? (
									<div className="turn-edits-patches">
										{group.patches.map((patch, index) => (
											<div className="turn-edit-patch" key={index}>
												{group.patches.length > 1 ? (
													<span className="turn-edit-index">第 {index + 1} 次 edit</span>
												) : null}
												<DiffPatch patch={patch} />
											</div>
										))}
									</div>
								) : null}
							</li>
						);
					})}
				</ul>
			) : null}
		</div>
	);
}
