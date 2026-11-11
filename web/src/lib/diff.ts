/**
 * unified diff 的纯前端解析：服务端只给 patch 文本，行号/增删在这里算。
 *
 * 只覆盖两种来源：
 *   - `git diff`（有 `diff --git` 头、`@@` hunk、`Binary files ...`）；
 *   - Pi `edit` 工具的 patch（没有 `diff --git`，直接从 `---` / `+++` 开始）。
 *
 * 不做词级 diff、不做重命名推断；渲染层只认 hunk 里的增/删/上下文。
 */

export type DiffLineKind = 'add' | 'del' | 'ctx' | 'meta';

export interface DiffLine {
	kind: DiffLineKind;
	/** 去掉前缀之后的正文（meta 行保留原文） */
	text: string;
	oldNo?: number;
	newNo?: number;
}

export interface DiffHunk {
	header: string;
	lines: DiffLine[];
}

export interface DiffFile {
	oldPath?: string;
	newPath?: string;
	/** hunk 之前的原始行：diff --git / index / mode / --- / +++ */
	header: string[];
	hunks: DiffHunk[];
	binary: boolean;
}

export interface ParsedPatch {
	files: DiffFile[];
	additions: number;
	deletions: number;
}

const HUNK_HEADER = /^@@+ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** `--- a/foo` / `+++ b/foo` / `--- /dev/null` / Pi 的绝对路径 → 可读路径。 */
function parseHeaderPath(raw: string): string | undefined {
	let path = String(raw).split('\t')[0]?.trim() ?? '';
	if (!path || path === '/dev/null') return undefined;
	// git 会给带特殊字符的路径加 C 风格引号；能还原就还原，失败就取里面那段。
	if (path.startsWith('"') && path.endsWith('"')) {
		try {
			path = JSON.parse(path);
		} catch {
			path = path.slice(1, -1);
		}
	}
	// 标准 git diff 前缀；只剥一层，`a/a/foo` 剥完是 `a/foo`。
	path = path.replace(/^[ab]\//, '');
	return path || undefined;
}

/** 比较/匹配用的路径：统一斜杠、去掉 `./` 与开头的 `/`。 */
export function diffPathKey(path: string): string {
	return String(path ?? '')
		.replace(/\\/g, '/')
		.replace(/^(?:\.\/)+/, '')
		.replace(/^\/+/, '');
}

/** 文件展示名：优先新路径，删除时退回旧路径。 */
export function diffFileDisplayName(file: DiffFile): string {
	return file.newPath ?? file.oldPath ?? '（未知文件）';
}

export function parsePatch(text: string): ParsedPatch {
	const lines = String(text ?? '')
		.replace(/\r\n/g, '\n')
		.split('\n');
	const files: DiffFile[] = [];
	let current: DiffFile | null = null;
	let hunk: DiffHunk | null = null;
	let oldNo = 0;
	let newNo = 0;
	let additions = 0;
	let deletions = 0;

	const startFile = (): DiffFile => {
		const file: DiffFile = { header: [], hunks: [], binary: false };
		files.push(file);
		current = file;
		hunk = null;
		return file;
	};

	for (const line of lines) {
		if (line.startsWith('diff --git ')) {
			startFile().header.push(line);
			continue;
		}

		// Pi 的 edit patch 没有 diff --git，第一行就是 ---。
		if (!current && (line.startsWith('--- ') || line.startsWith('+++ '))) startFile();
		// startFile 在闭包里赋值，TS 的控制流分析看不到，这里显式收敛成 DiffFile。
		const file = current as DiffFile | null;
		if (!file) {
			if (line.trim()) {
				const created = startFile();
				if (/^Binary files .* differ$/.test(line) || line === 'GIT binary patch') created.binary = true;
				created.header.push(line);
			}
			continue;
		}

		if (line.startsWith('@@')) {
			const match = HUNK_HEADER.exec(line);
			if (match) {
				hunk = { header: line, lines: [] };
				file.hunks.push(hunk);
				oldNo = Number(match[1]) || 0;
				newNo = Number(match[2]) || 0;
				continue;
			}
			hunk = null;
			file.header.push(line);
			continue;
		}

		if (hunk) {
			const active = hunk;
			if (line.startsWith('+')) {
				active.lines.push({ kind: 'add', text: line.slice(1), newNo: newNo++ });
				additions += 1;
				continue;
			}
			if (line.startsWith('-')) {
				active.lines.push({ kind: 'del', text: line.slice(1), oldNo: oldNo++ });
				deletions += 1;
				continue;
			}
			if (line.startsWith('\\')) {
				active.lines.push({ kind: 'meta', text: line });
				continue;
			}
			if (line.startsWith(' ')) {
				active.lines.push({ kind: 'ctx', text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
				continue;
			}
			if (line === '') {
				// 有些工具会省略上下文行首的空格；按上下文处理，行号两边都 +1。
				active.lines.push({ kind: 'ctx', text: '', oldNo: oldNo++, newNo: newNo++ });
				continue;
			}
			// hunk 中间出现非 diff 行：当作这个 hunk 已经结束。
			hunk = null;
		}

		if (line.startsWith('--- ')) {
			file.oldPath = parseHeaderPath(line.slice(4));
			file.header.push(line);
			continue;
		}
		if (line.startsWith('+++ ')) {
			file.newPath = parseHeaderPath(line.slice(4));
			file.header.push(line);
			continue;
		}
		if (/^Binary files .* differ$/.test(line) || line === 'GIT binary patch') {
			file.binary = true;
			file.header.push(line);
			continue;
		}
		if (line.trim()) file.header.push(line);
	}

	return { files, additions, deletions };
}

/** 一段 patch 里出现过的文件路径（用于把 edit 调用挂到汇报的文件上）。 */
export function patchPaths(patch: string): string[] {
	const seen = new Set<string>();
	const paths: string[] = [];
	for (const file of parsePatch(patch).files) {
		for (const raw of [file.newPath, file.oldPath]) {
			const path = raw ? diffPathKey(raw) : '';
			if (!path || seen.has(path)) continue;
			seen.add(path);
			paths.push(path);
		}
	}
	return paths;
}
