import { useMemo } from 'react';
import { diffFileDisplayName, parsePatch, type DiffLine } from '@/lib/diff';

const SIGN: Record<DiffLine['kind'], string> = {
	add: '+',
	del: '-',
	ctx: ' ',
	meta: '',
};

/**
 * 只读 unified diff：服务端给 patch，这里按 hunk 画行号与红绿底。
 *
 * 刻意不做语法高亮 / 词级 diff / 左右并排——先把“改了什么”看清，
 * 需要更强的对比再换 CodeMirror Merge。
 */
export function DiffPatch({ patch, wrap = false }: { patch: string; wrap?: boolean }) {
	const parsed = useMemo(() => parsePatch(patch), [patch]);

	if (!patch.trim()) {
		return <p className="diff-empty">没有差异（工作区内容与比较基准一致）。</p>;
	}
	if (!parsed.files.length) {
		return <pre className="diff-raw">{patch}</pre>;
	}

	return (
		<div className={`diff-patch${wrap ? ' wrap' : ''}`} data-diff>
			{parsed.files.map((file, fileIndex) => {
				const name = diffFileDisplayName(file);
				const additions = file.hunks.reduce(
					(sum, hunk) => sum + hunk.lines.filter((line) => line.kind === 'add').length,
					0,
				);
				const deletions = file.hunks.reduce(
					(sum, hunk) => sum + hunk.lines.filter((line) => line.kind === 'del').length,
					0,
				);
				return (
					<div className="diff-file" key={`${name}:${fileIndex}`}>
						<div className="diff-file-head">
							<span className="diff-file-name" title={name}>
								{name}
							</span>
							{file.binary ? (
								<span className="diff-file-tag">二进制</span>
							) : (
								<span className="diff-file-stats">
									<span className="diff-add-stat">+{additions}</span>
									<span className="diff-del-stat">−{deletions}</span>
								</span>
							)}
						</div>
						{file.binary ? (
							<p className="diff-binary">二进制文件，不显示内容 diff。</p>
						) : file.hunks.length ? (
							file.hunks.map((hunk, hunkIndex) => (
								<div className="diff-hunk" key={`${hunk.header}:${hunkIndex}`}>
									<div className="diff-hunk-head">{hunk.header}</div>
									{hunk.lines.map((line, lineIndex) => (
										<div className={`diff-line ${line.kind}`} key={lineIndex}>
											{line.kind === 'meta' ? (
												<span className="diff-meta">{line.text}</span>
											) : (
												<>
													<span className="diff-ln" aria-hidden="true">
														{line.oldNo ?? ''}
													</span>
													<span className="diff-ln" aria-hidden="true">
														{line.newNo ?? ''}
													</span>
													<span className="diff-sign" aria-hidden="true">
														{SIGN[line.kind]}
													</span>
													<span className="diff-code">{line.text}</span>
												</>
											)}
										</div>
									))}
								</div>
							))
						) : (
							<p className="diff-binary">这个文件没有可显示的行级差异。</p>
						)}
					</div>
				);
			})}
		</div>
	);
}
