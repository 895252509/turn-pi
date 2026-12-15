# Diff 视图（A 版：提交 / 工作区 / edit 汇总）

> 状态：**A 版已落地**。B 版（每轮开始时的工作区快照 + 净 diff）仍为设计。
> 关联：`server/git.ts`（`/api/git/diff`）、`server/chat.ts`（edit patch）、
> `web/src/lib/diff.ts`、`web/src/components/diff/DiffPatch.tsx`、
> `web/src/components/previews/DiffView.tsx`、`web/src/lib/panel.ts`。
> 背景与取舍：`docs/known-issues.md（原 docs/git-panel.md）` §5.1、`docs/plan_turn-file-cards.md` §0。

## 1. 目标与边界

A 版回答三个问题：

1. **这次提交改了什么**：Git 面板点改动文件 → 右栏 diff 页；
2. **工作区相对 HEAD 改了什么**：点「未提交改动」里的文件 → 同一套 diff 页；
3. **这一轮 agent 用 `edit` 改了什么**：工具行展开直接看 patch，轮末卡片按文件汇总，
   点文件在右栏 diff 页看本轮 patch。

明确不做（留给 B 版）：

- **不做整轮净 diff**：没有轮次开始时的基线快照，`write` / `bash` / 格式化器 /
  `git checkout` 造成的改动都不在汇总里；
- 不做 stage / unstage、不做 hunk 级操作、不做左右并排；
- 不做 rename 推断（服务端统一 `--no-renames`，重命名拆成 A+D）；
- 不做历史 `write` 的 diff（JSONL 里没有旧内容）。

## 2. 数据来源

| 来源 | 生成方式 | 接口 |
|---|---|---|
| 提交里的文件 | `git diff <第一个父> <sha> -- <path>`；根提交用空树 | `GET /api/git/diff?scope=commit&sha=&path=` |
| 整次提交 | 同上，不传 `path` | `GET /api/git/diff?scope=commit&sha=` |
| 工作区文件 | `git diff HEAD -- <path>`（含 staged + unstaged） | `GET /api/git/diff?scope=worktree&path=` |
| 工作区未跟踪文件 | `git diff --no-index /dev/null <path>` | 同上，服务端自动识别 `??` |
| edit 工具的改动 | Pi `toolResult.details.patch` | 随 history / SSE 的 `tool.patch` 下发 |

约束：

- 只读；路径先 `realpath` + containment，`..` 越界 403，`:` 开头的 pathspec 魔法 400；
- 提交号只收 4~40 位十六进制；工作区 diff 的 pathspec 用 `GIT_LITERAL_PATHSPECS=1`；
- patch 上限 200k 字符，超出截断并标 `truncated`；`git diff` 输出缓冲 16MB，
  超过返回 413 `git/diff-too-large`；
- 二进制返回 `binary: true`（patch 里通常只有一行 `Binary files ... differ`）。

## 3. 前端

- `parsePatch()` 把 unified patch 拆成文件 / hunk / 行，算行号与增删数；
- `DiffPatch` 只读渲染：行号、`+` / `−`、hunk 头、文件头、二进制提示；
- 右栏 `diff` tab：`{ kind:'diff', source }`，来源为 `commit`、`worktree` 或 `turn`；
  `turn` 是轮末卡片点开的「本轮 edit 改动」，按 session + 轮次 + 路径识别，
  patch 不持久化：打开时先用内存副本，刷新后从已加载的会话历史还原；
  tab 持久化只存描述符（不存 patch）；
- 工作区 diff 在工具写盘后（`panelRefreshTick`）自动刷新；提交 diff 不重复拉；
- diff 页右上角有「打开文件内容」按钮（图标 + 文字），直接跳到右栏文件预览；
  文件被删除时按钮置灰；窄屏只留图标（文字隐藏）；
- 工具行展开时，在「结果」下面多一块「diff」；
- 轮末 `TurnEditsCard` 把所有 `edit` patch 按文件归组，默认收起文件列表；
  点文件**不再在消息里内联展开 patch**，而是在右栏 diff 页打开该文件的本轮改动
  （和 dsh 一样，改动详情留在文件预览区）；同一文件多次 edit 会保留多段调用级 patch，
  **不是净 diff**；
- Markdown 的 ` ```diff ` 围栏按行首字符上色（`add` / `del` / `hunk` / `meta`）；
- `npm run check:diff` 覆盖 parser，`npm run check:git-panel` 覆盖服务端 diff 接口，
  `npm run smoke:web` 覆盖右栏 / 工具行 / 卡片三处渲染。

## 4. 已知限制

- `edit` 的 patch 是**每次调用的局部改动**：改三次就是三段，改回去也各算一段；
- codemode 里嵌套的 `edit` 拿不到 patch（`details.calls` 只保留 args/status/error）；
- `bash`（sed / python / 格式化）与 `write` 的改动不会出现在轮次汇总里；
- 二进制只提示，不显示内容；
- 历史轮次的工具行 patch 依赖会话 JSONL 里的 `details.patch`，旧会话如果被别的
  客户端裁剪过就没有。

## 5. B 版（未做）

在 `Chat.prompt()` 开始 / 结束时，用一个独立 bare repo
（`PI_RUNTIME_DIR/turn-diffs/<session>.git`，`--work-tree=<cwd>`）各做一次
`git add -A` + `commit`；两棵快照树相减就是整轮净 diff。

已实测：20k 文件首轮约 0.7s、增量约 0.02s；不碰工作区、不写用户仓库、尊重 `.gitignore`。
已知坑：目录里嵌套未提交的 git 仓库会让 `git add -A` 失败，需要把它们写进
shadow repo 的 `info/exclude`；LFS / 大文件 / 磁盘占用要设上限。
