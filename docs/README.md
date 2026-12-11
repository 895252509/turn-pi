# 文档索引（docs/）

> 本表回答三个问题：**有哪些文档 · 它对应的东西做了没有 · 从哪读起**。
> **顺序即优先级**：进行中的在最前 → 未着手的在中间 → 已完成的放最后（记录类 / ADR 附在末尾）。
> 状态口径见文末「状态怎么判的」；**基线 `public/main` @ `fb1350e`（2026-12-08）**，共 56 篇。
> 新增文档请在本表登记一行 —— 漏登记等于不存在，这条由门禁钉着：
> `npm run check:docs-index`（覆盖 / 链接可达 / 状态列合法；**不判状态对不对**，那是人的活）。

## 图例

| 标记 | 含义 |
|---|---|
| 🟡 | **进行中 / 部分实现**：明确有一部分落地、有一部分没做（表里写清哪部分） |
| ⬜ | **未着手**：设计稿 / 讨论稿，**一行代码没动** |
| ✅ | **已实现**：文档描述的行为已在代码里（文档本身就是当前实现的说明） |
| 📌 | **记录类**：清单、路线图、事故记录、调查结论、素材说明 —— 本身不是"待实现的设计"，没有实施状态 |
| 🏛 | **ADR**：已接受的决策（记录"为什么这样"，不是待办） |

---

## 1. 进行中（🟡 有一部分没做）

| 状态 | 主题 | 文档 | 一句话 | 还没做的部分 |
|---|---|---|---|---|
| 🟡 | hub | [hub-card-fork-merge.md](hub-card-fork-merge.md) | 临时卡生命周期：fork 任意父卡 + 合并回父卡（A+B 已实现 `bbb377b`） | C「单卡恒 1 限流语义」未动；自动过期回收未做；三条回收泄漏路径未修（见 [hub-card-autofork](hub-card-autofork.md) §3） |
| 🟡 | hub | [2026-12-09 临时卡收尾与有条件删除](superpowers/specs/2026-12-09-fork-merge-teardown-design.md) | 合并改成卡级搬 journal + 零配置差异就进回收站 | **任务 0–4 已落地**（`moveCardMemory` / `finalizeForkCard` / 回收站 / 启动对账；闸门 ⑬–㉒ 分在两个脚本）。**没做**：泄漏 ④（blocked/exhausted 永不 finalize）、UI 标记、`MEMORY.md` 整合（归姊妹稿） |
| 🟡 | 计划 | [临时卡收尾 · 第一步](superpowers/plans/2026-12-09-fork-merge-teardown-phase1.md) | 任务 0–4：搬家 → 写入点 → 搬记忆 → finalize+回收站 → ② 定位 | 任务 0 在 #203；任务 1–4 在同一分支同一 PR（A+B 合一）；已知残留在计划末尾 |
| ✅ | hub | [hub-rollout-plan.md](hub-rollout-plan.md) | 决策 / 通信的工程切分（P0–P5） | P0–P5 六个阶段**都已标「已实现」**并附代码入口与断言脚本；顺手纠正两处断言文件名（P3 不是「扩 check-hub.mjs」、P4 的 `check-hub-closing.mjs` 实际叫 `check-closing-driver.mjs`） |
| 🟡 | 设计稿 | [2026-11-12 AgentHub 第二步](superpowers/specs/2026-11-12-agenthub-autonomy-design.md) | 叫醒、排队与自主派活 | 文头已改成逐项现状：叫醒 / 排队 / 记忆两层 / roster ✅；**目标 4「所有 agent 都能派活」后来被反转**（`adhoc` 退役，跨会话派活 `E_FORBIDDEN`）；worker 互派、fan-out、定时记忆整理仍未做 |
| 🟡 | 重构 | [refactor-s7-plan.md](refactor-s7-plan.md) | S7：session-engine 与两条边 | S7-0…S7-3 ✅、**S7-4 部分**、**S7-5 未开始**（收口：删兼容 re-export） |
| 🟡 | worktree | [workspace-and-worktree.md](workspace-and-worktree.md) | Workspace v1 + Worktree v1（创建 / 绑定 / diff / 合并 / GC） | §5.5 的收尸三层（闸门 / 工具 / 归档）未实施 → [worktree 收尸讨论](superpowers/specs/2026-12-08-worktree-cleanup-discussion.md) |
| 🟡 | worktree | [worktree-deps.md](worktree-deps.md) | 依赖共享 P0：`node_modules` 符号链接 + 安装拦截 | P1 / P2（独立安装、只读挂载、多生态）未实现 |
| 🟡 | diff | [diff-view.md](diff-view.md) | A 版已落地：提交 / 工作区 / edit 汇总 | **B 版**（每轮开始的工作区快照 + 净 diff）仍是设计 |
| 🟡 | 凭据 | [credential-manager.md](credential-manager.md) | 加密 vault + 热更新 + scoped 代理（P0–P2 已实现） | **P3 未做** |
| 🟡 | 工具 | [turn-file-cards.md](turn-file-cards.md) | `report_files` + sidecar + 轮末卡片（P0 已落地） | **P1 / P2 仍是设计** |
| 🟡 | MCP | [mcp.md](mcp.md) | MCP 接入 M0 + M1（配置、装载、reload、管理界面） | `direct` exposure、OAuth 登录、`mcp.log` 尾巴未做 |

---

## 2. 未着手（⬜ 一行代码没动）

| 状态 | 主题 | 文档 | 一句话 | 备注 |
|---|---|---|---|---|
| ⬜ | hub | [hub-card-autofork.md](hub-card-autofork.md) | 卡忙自动 fork（把 fork/merge 变成 card 的基本能力） | 前置是它自己 §3 的三条回收泄漏；顺序不能反 |
| ⬜ | hub | [2026-12-09 卡记忆双向传递](superpowers/specs/2026-12-09-card-memory-merge-design.md) | fork 复制父卡 MEMORY.md + 差分归档 incoming + 空闲时起会话让模型自己整合 | 与「临时卡收尾」拆开的另一半；**不依赖它**，可独立上线；§9 五个未拍板 |
| ⬜ | worktree | [2026-12-08 worktree 收尸](superpowers/specs/2026-12-08-worktree-cleanup-discussion.md) | 闸门 / `worktree_remove` 工具 / 与归档的关系 | 讨论稿；§7 有落地顺序、§8 六个未拍板 |
| ⬜ | 工具 | [2026-12-08 工具拦截策略](superpowers/specs/2026-12-08-tool-policy-gate-design.md) | 配置页 + 正则规则引擎控制工具调用 | 前置：先做 worktree 那三条硬规则（§6 的落地顺序） |

---

## 3. 已完成（✅ 描述的就是当前实现）

| 状态 | 主题 | 文档 | 一句话 | 备注 |
|---|---|---|---|---|
| ✅ | hub | [hub.md](hub.md) | 中枢第一步：任务 / 派活 / 收尾自述 / 回音 / 面板 | 只覆盖第一步（选人排序、记忆合并、fan-out 另案） |
| ✅ | hub | [hub-task-storage.md](hub-task-storage.md) | 任务存储 = 一份事件日志，只追加；状态由 `task-fold.ts` 现算 | — |
| ✅ | hub | [hub-plan-storage.md](hub-plan-storage.md) | 计划存储：两个历史只追加；`plan-fold` 纯函数推状态 | — |
| ✅ | hub | [hub-plan-status-model.md](hub-plan-status-model.md) | 三层状态模型：结构 / 判断 / 任务事实 | — |
| ✅ | hub | [hub-plan-judgments.md](hub-plan-judgments.md) | 判断日志 `judgments.jsonl` 与第三态 `waived` | — |
| ✅ | hub | [hub-plan-tree.md](hub-plan-tree.md) | 计划树只读 API（`GET /api/hub/tree`） | — |
| ✅ | hub | [hub-ui-status.md](hub-ui-status.md) | 中枢页「状态词」与「等谁」的展示口径 | — |
| ✅ | hub | [hub-cancel-cascade.md](hub-cancel-cascade.md) | 取消级联（P2d2）：不给子任务留孤儿 | — |
| ✅ | hub | [hub-session-archive.md](hub-session-archive.md) | 会话归档保护：只拦，不给一键出路 | — |
| ✅ | hub | [hub-clean.md](hub-clean.md) | `hub-clean`：一条幂等清理命令；`hub_plan close` 自承清理 | — |
| ✅ | hub | [hub-decisions.md](hub-decisions.md) | 决策 / 通信的设计**基线**（v0.1） | 文头已同步为「已实现」；**语义仍以本文为准**，进度看 [hub-rollout-plan](hub-rollout-plan.md) |
| ✅ | git | [git-panel.md](git-panel.md) | 对话标题栏的 git tabs（一个仓库一个 tab） | — |
| ✅ | agent | [agent-spec.md](agent-spec.md) | AgentSpec 装载契约与提示词段 | — |
| ✅ | agent | [agent-templates.md](agent-templates.md) | Agent 模板（CARD）：手工组装、预览、fork、选模板 | 文内留白已更新：「派活的剩余部分」不再是留白（已落地），本文只负责「卡片」这一半 |
| ✅ | agent | [app-shell.md](app-shell.md) | 应用外壳：路由 / 历史会话 / icon rail / 断点分级 | — |
| ✅ | agent | [wakeme.md](wakeme.md) | 预约唤醒 `wake_me`：工具 + 记录 + 开机补臂 | — |
| ✅ | agent | [input-triggers.md](input-triggers.md) | `/` 命令与 `@` 会话引用（P1–P3） | — |
| ✅ | 技能 | [skills-integration.md](skills-integration.md) | skill 全局存储 + 模板组合 + 技能市场 | — |
| ✅ | 搜索 | [web-search.md](web-search.md) | `web_search` / `web_fetch`（M0–M2：降级、缓存、SSRF 防护） | — |
| ✅ | 运维 | [health.md](health.md) | `/api/health` 的进程身份（回答「新代码在跑吗」） | — |
| ✅ | 重构 | [refactor-architecture.md](refactor-architecture.md) | 装配 / 会话 / 中枢重构目标架构（S0–S6 全部完成） | §2 是**重构前**快照，别当现状读 |
| ✅ | 设计稿 | [2026-11-10 Agent 装配统一](superpowers/specs/2026-11-10-agent-unification-design.md) | 环境卡 + 工具三层 + 装配审计 | **历史快照**：文头「待批准」已过期，实现早已落地 |
| ✅ | 设计稿 | [2026-11-11 AgentHub 第一步](superpowers/specs/2026-11-11-agenthub-task-loop-design.md) | 任务闭环（派活 / 收尾自述 / 回音） | 已合并（PR #84）；文头「待批准」过期 |
| ✅ | 设计稿 | [2026-12-08 HTML 预览 + bridge](superpowers/specs/2026-12-08-html-preview-interactive-bridge-design.md) | 预览渲染 + 可交互 bridge + URL 代理 | 第一步 PR #196、第二步 PR #197、加固 PR #198 已合并 |
| ✅ | 计划 | [实施计划 · 第一步](superpowers/plans/2026-12-08-html-preview-bridge-phase1.md) | 任务 1–8 | 全部完成 |
| ✅ | 计划 | [实施计划 · 第二步](superpowers/plans/2026-12-08-url-proxy-phase2.md) | 任务 9–14（URL 代理） | 全部完成 |
| ✅ | 设计稿 | [2026-12-09 会话计划工具](superpowers/specs/2026-12-09-session-plan-tool-design.md) | `todo` 工具（旧名 `plan`）+ session JSONL 落盘 + 【待办】tab（只读） | 文头「待批准」已过期，已按此实现；2026-12 全量改名 `plan`→`todo`（含持久化键 `session-plan`→`session-todo`，改前核对历史条目 0 条） |

---

## 4. 记录类（📌 清单 / 路线 / 调查 / 素材，没有"实施状态"）

| 状态 | 主题 | 文档 | 一句话 | 备注 |
|---|---|---|---|---|
| 📌 | 路线 | [roadmap.md](roadmap.md) | 四个阶段：去哪、什么顺序、谁阻塞谁 | 状态 v0.2（2026-12-03）；"哪里有问题"在 known-issues |
| 📌 | hub | [hub-known-issues.md](hub-known-issues.md) | 已知问题清单（K11…，**下次开工先看这里**） | 只说"哪里有问题"，顺序看 roadmap |
| 📌 | hub | [hub-workflow-playbook.md](hub-workflow-playbook.md) | 派活 → 开发 → 验收 → 合并 → 清理的照抄模板 | playbook |
| 📌 | hub | [hub-lead-model.md](hub-lead-model.md) | 主脑工作模式（判断 / 隔离 / 交棒 / 验收） | 文内已列出**哪些写进了 CARD**（验收 / 非 git 先问 / 计划回写 / accept / 冲突）与**还没写进的**（决策 aging 处置口径） |
| 📌 | hub | [hub-pause-v1-matrix.md](hub-pause-v1-matrix.md) | `hub_pause` V1 剩余分支实测矩阵（2026-11-27） | 实测记录；引用的行号已随存储重写过期 |
| 📌 | 契约 | [gate.md](gate.md) | 门禁结果契约：所有 `check-*.mjs` 只走 `reportGate` | 契约文档 |
| 📌 | 调查 | [agent-ui-protocols.md](agent-ui-protocols.md) | AG-UI / A2UI 调查结论：**两个都不引入** | 调查记录 |
| 📌 | 记录 | [agent-preview-deferred.md](agent-preview-deferred.md) | Agent 预览三个已知问题（两个搁置、一个已决定） | 明确「只记录，不修」 |
| 📌 | 发布 | [release-0.3.0.md](release-0.3.0.md) | 0.3.0 发布说明（修的是"读数"毛刺） | 逐条证据在 checklist |
| 📌 | 发布 | [release-0.3.0-checklist.md](release-0.3.0-checklist.md) | 发布前细节巡检清单（18 条：已修 17 / 部分 1） | 每条带 `file:line` |
| 📌 | 素材 | [brand/README.md](brand/README.md) | 图标构成（红 T + 上游 Pi 黑色 28%）与各 svg 变体用法 | `assets/` 下是截图（无 .md） |

---

## 5. ADR（🏛 已接受的决策）

| 状态 | 文档 | 决策 |
|---|---|---|
| 🏛 | [0001 中枢与会话层用依赖注入](adr/0001-hub-deps-injection.md) | 不用 import（`deps()` / `HubDeps`） |
| 🏛 | [0002 收尾副作用分三阶段提交](adr/0002-commit-phases.md) | 不做状态钩子（`closing` 步骤表） |
| 🏛 | [0003 行为冻结用 golden](adr/0003-golden-behavior-freeze.md) | 不重写单测（`check:chat-golden` / `check:gate-golden`） |

---

## 状态怎么判的

1. **优先看文档自己的文头状态行**（`> 状态：…`）——大多数文档都诚实标了；
2. 文头**过期或缺失**的，看代码入口是否存在 + 文内「未做 / 未实现」小节（"还没做的部分"一列据此填）；
3. **🟡 的判据**：文档自己声明的范围内明确还有没做的部分（有 → 🟡，不因为"主体已落地"就标 ✅）；
4. 本表**只标整体进度**，逐条细节在各文档内部（尤其 [hub-known-issues.md](hub-known-issues.md) 与 [roadmap.md](roadmap.md)）；
5. **状态会变**：改完一份文档对应的实现，请同步改这一行**并把它挪到「已完成」那一节**（顺序即优先级，别只改标记）；
6. 行号一律不写进本表（会漂，认符号名）。
