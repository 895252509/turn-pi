/**
 * 工具参数 / patch 路径 → 某个 workspace root 下的相对路径。
 *
 * 单独成文件（不依赖 browser API），`scripts/check-diff.mjs` 可以直接跑回归。
 */

/** POSIX 规范化；空字符串表示工作区根。`..` 逃出根时返回 null。 */
export function normalizeWorkspacePath(input: string): string | null {
	let path = String(input ?? '').replace(/\\/g, '/').trim();
	if (!path) return '';
	// 工具可能传绝对路径；只接受工作区内的绝对路径
	path = path.replace(/^\/+/, '');
	if (path === 'workspace') return '';
	if (path.startsWith('workspace/')) path = path.slice('workspace/'.length);
	const parts: string[] = [];
	for (const part of path.split('/')) {
		if (!part || part === '.') continue;
		if (part === '..') {
			if (!parts.length) return null;
			parts.pop();
			continue;
		}
		parts.push(part);
	}
	return parts.join('/');
}

/**
 * 把工具参数里的路径映射到指定 workspace 根下的相对路径。
 * 绝对路径必须落在 root 内；相对路径按 cwd=root 解释。
 * 返回 null 表示不属于这个 workspace。
 */
export function pathForWorkspace(input: string, rootPath: string): string | null {
	let path = String(input ?? '').replace(/\\/g, '/').trim();
	if (!path) return '';
	const root = String(rootPath ?? '').replace(/\/+$/, '') || '/';

	if (!path.startsWith('/')) {
		if (path === 'workspace') return '';
		// 有些 patch 头会把绝对路径开头的 `/` 去掉（`/workspace/repo/a.ts` →
		// `workspace/repo/a.ts`）；补回 `/` 正好落在当前 root 内时按绝对路径处理，
		// 否则会把 root 前缀再拼一遍，打开时报“文件不存在”。
		const asAbsolute = `/${path}`;
		if (root !== '/' && asAbsolute.startsWith(`${root}/`)) {
			return normalizeWorkspacePath(asAbsolute.slice(root.length + 1));
		}
		if (path.startsWith('workspace/') && root === '/workspace') path = path.slice('workspace/'.length);
		return normalizeWorkspacePath(path);
	}

	if (path === root) return '';
	if (root !== '/' && path.startsWith(root + '/')) return normalizeWorkspacePath(path.slice(root.length + 1));
	// 兼容旧前端：绝对路径 /workspace/foo 视为默认 workspace 的相对路径。
	if (root === '/workspace' && path.startsWith('/workspace/')) {
		return normalizeWorkspacePath(path.slice('/workspace/'.length));
	}
	return null;
}
