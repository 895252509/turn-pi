/**
 * 回归检查：前端 unified diff 解析（web/src/lib/diff.ts）。
 *
 *   node scripts/check-diff.mjs
 *
 * 不依赖浏览器：diff 渲染是纯函数，parser 错了行号/增删就会全错。
 */
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const repoDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const { parsePatch, patchPaths, diffPathKey } = await import(join(repoDir, 'web/src/lib/diff.ts'));
const { pathForWorkspace } = await import(join(repoDir, 'web/src/lib/workspacePath.ts'));

let failed = 0;
let total = 0;
const check = (ok, message, extra) => {
	total += 1;
	if (ok) return;
	failed += 1;
	console.error(`FAIL: ${message}${extra === undefined ? '' : ` → ${JSON.stringify(extra)}`}`);
};

// ---------- 1. 标准 git diff ----------
const single = `diff --git a/x.ts b/x.ts
index 1111111..2222222 100644
--- a/x.ts
+++ b/x.ts
@@ -1,3 +1,4 @@
 a
-b
+c
+d`;
const one = parsePatch(single);
check(one.files.length === 1, '单个文件', one.files.length);
check(one.files[0].oldPath === 'x.ts' && one.files[0].newPath === 'x.ts', '--- / +++ 路径可读');
check(one.files[0].hunks.length === 1, '一个 hunk');
check(one.additions === 2 && one.deletions === 1, '增删行数', {
	additions: one.additions,
	deletions: one.deletions,
});
const lines = one.files[0].hunks[0].lines;
check(lines[0].kind === 'ctx' && lines[0].oldNo === 1 && lines[0].newNo === 1, '上下文行两边行号', lines[0]);
check(lines[1].kind === 'del' && lines[1].oldNo === 2 && lines[1].newNo === undefined, '删除行只有旧行号', lines[1]);
check(lines[2].kind === 'add' && lines[2].newNo === 2 && lines[2].oldNo === undefined, '新增行只有新行号', lines[2]);
check(lines[3].kind === 'add' && lines[3].newNo === 3, '连续新增行号递增', lines[3]);
check(one.files[0].binary === false, '文本 diff 不标二进制');

// ---------- 2. Pi edit patch：没有 diff --git ----------
const piPatch = `--- /workspace/project/a.ts
+++ /workspace/project/a.ts
@@ -10,2 +10,3 @@
 old
+new
+new2`;
const pi = parsePatch(piPatch);
check(pi.files.length === 1, 'Pi patch 也能起一个文件', pi.files.length);
check(pi.files[0].newPath === '/workspace/project/a.ts', '绝对路径原样保留');
check(pi.files[0].hunks[0].lines[0].newNo === 10, 'hunk 起始行号', pi.files[0].hunks[0].lines[0].newNo);
check(pi.additions === 2 && pi.deletions === 0, 'Pi patch 增删统计');
check(patchPaths(piPatch)[0] === 'workspace/project/a.ts', '匹配用路径去掉开头 /', patchPaths(piPatch));

// ---------- 3. 多文件 ----------
const multi = `${single}
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye`;
const many = parsePatch(multi);
check(many.files.length === 2, '多文件 patch 拆成两段', many.files.length);
check(many.files[1].oldPath === 'gone.txt' && many.files[1].newPath === undefined, '删除文件没有 newPath');
check(many.additions === 2 && many.deletions === 2, '多文件增删汇总', {
	additions: many.additions,
	deletions: many.deletions,
});

// ---------- 4. 二进制 / 空 patch ----------
check(parsePatch('Binary files a/x.bin and b/x.bin differ').files[0].binary === true, '裸二进制行也识别');
check(parsePatch('').files.length === 0, '空 patch 不造文件');

// ---------- 5. `\ No newline at end of file` 与 CRLF ----------
const noNewline = `--- a/x
+++ b/x
@@ -1 +1 @@
-a
\\ No newline at end of file
+b`;
const meta = parsePatch(noNewline);
const metaLines = meta.files[0].hunks[0].lines;
check(metaLines[1].kind === 'meta' && metaLines[1].text.startsWith('\\ No newline'), 'no-newline 标成 meta', metaLines[1]);
check(parsePatch(noNewline.replace(/\n/g, '\r\n')).additions === 1, 'CRLF 归一化后仍能解析');

// ---------- 6. 路径比较 ----------
check(diffPathKey('./a\\b.ts') === 'a/b.ts', '反斜杠 / ./ 归一化', diffPathKey('./a\\b.ts'));
check(diffPathKey('/workspace/a.ts') === 'workspace/a.ts', '去掉开头的 /', diffPathKey('/workspace/a.ts'));

// ---------- 7. 被去掉 `/` 的绝对路径仍能映射回 root 内相对路径 ----------
// 回归：edit patch 头 `/workspace/repo/a.ts` 被 diffPathKey 变成
// `workspace/repo/a.ts`，再按相对路径解析会拼成 root + `workspace/repo/a.ts`。
const repoRoot = '/workspace/turn-pi';
check(
	pathForWorkspace('workspace/turn-pi/web/src/app.css', repoRoot) === 'web/src/app.css',
	'补回 `/` 后按绝对路径解析',
	pathForWorkspace('workspace/turn-pi/web/src/app.css', repoRoot),
);
check(
	pathForWorkspace('/workspace/turn-pi/web/src/app.css', repoRoot) === 'web/src/app.css',
	'保留 `/` 的绝对路径正常映射',
	pathForWorkspace('/workspace/turn-pi/web/src/app.css', repoRoot),
);
check(
	pathForWorkspace('web/src/app.css', repoRoot) === 'web/src/app.css',
	'普通相对路径不受影响',
	pathForWorkspace('web/src/app.css', repoRoot),
);

if (failed) {
	console.error(`diff check: ${failed} 项失败`);
}

await reportGate({
	name: 'check-diff',
	status: failed ? 'failed' : 'passed',
	reason: failed ? `${failed} 项失败` : `diff check: ok (${total}/${total})`,
	exitCode: failed ? 1 : 0,
	details: { total, failed },
	human: { stdout: failed ? '' : `diff check: ok (${total}/${total})` },
});
