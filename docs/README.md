# 文档索引（docs/）

> 本表回答三个问题：**有哪些文档 · 它对应的东西做了没有 · 从哪读起**。
> 状态口径见文末「状态怎么判的」；**基线 `public/main` @ `4c723bb`（2026-12-08）**，共 53 篇。
> 新增文档请在本表登记一行 —— 漏登记等于不存在，这条由门禁钉着：
> `npm run check:docs-index`（覆盖 / 链接可达 / 状态列合法；**不判状态对不对**，那是人的活）。

## 图例

| 标记 | 含义 |
|---|---|
| ✅ | **已实现**：文档描述的行为已在代码里（文档本身就是当前实现的说明） |
| 🟡 | **部分实现**：明确有一部分落地、有一部分没做（表里写清哪部分） |
| ⬜ | **未着手**：设计稿 / 讨论稿，**一行代码没动** |
| 📌 | **记录类**：清单、路线图、事故记录、调查结论 —— 它本身不是"待实现的设计"，没有实施状态 |
| 🏛 | **ADR**：已接受的决策（记录"为什么这样"，不是待办） |

---

## 1. 中枢 / hub

| 状态 | 文档 | 一句话 | 未完成的部分 |
|---|---|---|---|
| ✅ | [hub.md](hub.md) | 中枢第一步：任务 / 派活 / 收尾自述 / 回音 / 面板 | 只覆盖第一步（选人排序、记忆合并、fan-out 另案） |
| ✅ | [hub-task-storage.md](hub-task-storage.md) | 任务存储 = 一份事件日志，只追加；状态由 `task-fold.ts` 现算 | — |
| ✅ | [hub-plan-storage.md](hub-plan-storage.md) | 计划存储：两个历史只追加；`plan-fold` 纯函数推状态 | — |
| ✅ | [hub-plan-status-model.md](hub-plan-status-model.md) | 三层状态模型：结构 / 判断 / 任务事实 | — |
| ✅ | [hub-plan-judgments.md](hub-plan-judgments.md) | 判断日志 `judgments.jsonl` 与第三态 `waived` | — |
| ✅ | [hub-plan-tree.md](hub-plan-tree.md) | 计划树只读 API（`GET /api/hub/tree`） | — |
| ✅ | [hub-ui-status.md](hub-ui-status.md) | 中枢页「状态词」与「等谁」的展示口径 | — |
| ✅ | [hub-cancel-cascade.md](hub-cancel-cascade.md) | 取消级联（P2d2）：不给子任务留孤儿 | — |
| ✅ | [hub-session-archive.md](hub-session-archive.md) | 会话归档保护：只拦，不给一键出路 | — |
| ✅ | [hub-clean.md](hub-clean.md) | `hub-clean`：一条幂等清理命令；`hub_plan close` 自承清理 | — |
| 🟡 | [hub-decisions.md](hub-decisions.md) | 决策 / 通信的设计**基线**（v0.1） | 文头「尚未实现」已过期：决策链路已落地（`server/hub/decisions-flow.ts`、`decision-clear.ts`）；以 [hub-rollout-plan.md](hub-rollout-plan.md) 的阶段标注为准 |
| 🟡 | [hub-rollout-plan.md](hub-rollout-plan.md) | 决策 / 通信的工程切分（P0–P5） | 只标了 **P0 / P1 / P2 已实现**；P3 预算、P4 收尾、P5 UI 未标注（代码入口已存在：`budget.ts` / `accept.ts` / `closing.ts` / `HubView.tsx`） |
| ⬜ | [hub-card-autofork.md](hub-card-autofork.md) | 卡忙自动 fork（把 fork/merge 变成 card 的基本能力） | **全部未实施**；前置是它自己 §3 的三条回收泄漏 |
| 🟡 | [hub-card-fork-merge.md](hub-card-fork-merge.md) | 临时卡生命周期：fork 任意父卡 + 合并回父卡（A+B 已实现 `bbb377b`） | C「单卡恒 1 限流语义」未动；临时卡自动过期回收未做；§3 三条泄漏路径未修 |
| 📌 | [hub-known-issues.md](hub-known-issues.md) | 已知问题清单（K11…，下次开工先看这里） | 清单，无实施状态 |
| 📌 | [hub-workflow-playbook.md](hub-workflow-playbook.md) | 派活 → 开发 → 验收 → 合并 → 清理的照抄模板 | playbook |
| 📌 | [hub-lead-model.md](hub-lead-model.md) | 主脑工作模式（判断 / 隔离 / 交棒 / 验收） | 行为稿；P2-9 / P5-5 的提示词落地另算 |
| 📌 | [hub-pause-v1-matrix.md](hub-pause-v1-matrix.md) | `hub_pause` V1 剩余分支实测矩阵（2026-11-27） | 实测记录；引用的行号已随存储重写过期 |

---

## 2. 工作区 / worktree / git

| 状态 | 文档 | 一句话 | 未完成的部分 |
|---|---|---|---|
| 🟡 | [workspace-and-worktree.md](workspace-and-worktree.md) | Workspace v1 + Worktree v1（创建 / 绑定 / diff / 合并 / GC） | §5.5 的收尸三层（闸门 / 工具 / 归档）未实施，见 [worktree-cleanup-discussion](superpowers/specs/2026-12-08-worktree-cleanup-discussion.md) |
| 🟡 | [worktree-deps.md](worktree-deps.md) | 依赖共享 P0：`node_modules` 符号链接 + 安装拦截 | P1 / P2（独立安装、只读挂载、多生态）未实现 |
| ⬜ | [worktree 收尸讨论](superpowers/specs/2026-12-08-worktree-cleanup-discussion.md) | 闸门 / `worktree_remove` 工具 / 与归档的关系 | 全部未实施 |
| ✅ | [git-panel.md](git-panel.md) | 对话标题栏的 git tabs（一个仓库一个 tab） | — |
| ✅ | [diff-view.md](diff-view.md) 的 A 版 | 提交 / 工作区 / edit 汇总 diff | **B 版**（每轮开始的工作区快照 + 净 diff）仍是设计 |

---

## 3. 会话 / agent / 提示词

| 状态 | 文档 | 一句话 | 未完成的部分 |
|---|---|---|---|
| ✅ | [agent-spec.md](agent-spec.md) | AgentSpec 装载契约与提示词段 | — |
| ✅ | [agent-templates.md](agent-templates.md) | Agent 模板（CARD）：手工组装、预览、fork、选模板 | 文内「未做」的 AgentHub 本体部分已迁到 hub 系文档 |
| ✅ | [wakeme.md](wakeme.md) | 预约唤醒 `wake_me`：工具 + 记录 + 开机补臂 | — |
| ✅ | [input-triggers.md](input-triggers.md) | `/` 命令与 `@` 会话引用（P1–P3） | — |
| ✅ | [skills-integration.md](skills-integration.md) | skill 全局存储 + 模板组合 + 技能市场 | — |
| ✅ | [app-shell.md](app-shell.md) | 应用外壳：路由 / 历史会话 / icon rail / 断点分级 | — |
| 📌 | [agent-ui-protocols.md](agent-ui-protocols.md) | AG-UI / A2UI 调查结论：**两个都不引入** | 调查记录 |
| 📌 | [agent-preview-deferred.md](agent-preview-deferred.md) | Agent 预览三个已知问题（两个搁置、一个已决定） | 明确「只记录，不修」 |

---

## 4. 工具 / 能力 / 安全

| 状态 | 文档 | 一句话 | 未完成的部分 |
|---|---|---|---|
| ✅ | [credential-manager.md](credential-manager.md) 的 P0–P2 | 凭据管理器：加密 vault + 热更新 + scoped 代理 | **P3 未做** |
| ✅ | [web-search.md](web-search.md) | `web_search` / `web_fetch`（M0–M2：降级、缓存、SSRF 防护） | — |
| ✅ | [turn-file-cards.md](turn-file-cards.md) 的 P0 | `report_files` + sidecar + 轮末卡片 | **P1 / P2 仍是设计** |
| 🟡 | [mcp.md](mcp.md) | MCP 接入 M0 + M1（配置、装载、reload、管理界面） | `direct` exposure、OAuth 登录、`mcp.log` 尾巴未做 |
| ⬜ | [工具调用拦截策略](superpowers/specs/2026-12-08-tool-policy-gate-design.md) | 配置页 + 正则规则引擎控制工具调用 | 全部未实施（前置：先做 worktree 那三条硬规则） |
| ✅ | [gate.md](gate.md) | 门禁结果契约：所有 `check-*.mjs` 只走 `reportGate` | 契约文档，无实施状态 |

---

## 5. 运维 / 发布 / 路线

| 状态 | 文档 | 一句话 | 备注 |
|---|---|---|---|
| ✅ | [health.md](health.md) | `/api/health` 的进程身份（回答「新代码在跑吗」） | — |
| 📌 | [roadmap.md](roadmap.md) | 四个阶段：去哪、什么顺序、谁阻塞谁 | 状态 v0.2（2026-12-03） |
| 📌 | [release-0.3.0.md](release-0.3.0.md) | 0.3.0 发布说明（修的是"读数"毛刺） | 逐条证据在 checklist |
| 📌 | [release-0.3.0-checklist.md](release-0.3.0-checklist.md) | 发布前细节巡检清单（18 条：已修 17 / 部分 1） | 每条带 `file:line` |

---

## 6. 重构（历史）

| 状态 | 文档 | 一句话 | 未完成的部分 |
|---|---|---|---|
| ✅ | [refactor-architecture.md](refactor-architecture.md) | 装配 / 会话 / 中枢重构目标架构（S0–S6 全部完成） | §2 是**重构前**快照，别当现状读 |
| 🟡 | [refactor-s7-plan.md](refactor-s7-plan.md) | S7：session-engine 与两条边 | S7-0…S7-3 ✅、**S7-4 部分**、**S7-5 未开始**（收口：删兼容 re-export） |

---

## 7. 设计与实施计划（`superpowers/`）

| 状态 | 文档 | 一句话 | 备注 |
|---|---|---|---|
| ✅ | [2026-11-10 Agent 装配统一](superpowers/specs/2026-11-10-agent-unification-design.md) | 环境卡 + 工具三层 + 装配审计 | **历史快照**：文头「待批准」已过期，实现早已落地 |
| ✅ | [2026-11-11 AgentHub 第一步](superpowers/specs/2026-11-11-agenthub-task-loop-design.md) | 任务闭环（派活 / 收尾自述 / 回音） | 已合并（PR #84）；文头「待批准」过期 |
| 🟡 | [2026-11-12 AgentHub 第二步](superpowers/specs/2026-11-12-agenthub-autonomy-design.md) | 叫醒、排队与自主派活 | 叫醒（`wake_me` ✅）、工作区自动同步（`server/hub/auto-sync.ts` ✅）已落地；文头「设计待批」过期，未逐项复核 |
| ✅ | [2026-12-08 HTML 预览 + bridge](superpowers/specs/2026-12-08-html-preview-interactive-bridge-design.md) | 预览渲染 + 可交互 bridge + URL 代理 | 第一步 PR #196、第二步 PR #197、加固 PR #198 已合并 |
| ✅ | [实施计划 · 第一步](superpowers/plans/2026-12-08-html-preview-bridge-phase1.md) | 任务 1–8 | 全部完成 |
| ✅ | [实施计划 · 第二步](superpowers/plans/2026-12-08-url-proxy-phase2.md) | 任务 9–14（URL 代理） | 全部完成 |
| ⬜ | [2026-12-08 worktree 收尸](superpowers/specs/2026-12-08-worktree-cleanup-discussion.md) | 见 §2 | 讨论稿 |
| ⬜ | [2026-12-08 工具拦截策略](superpowers/specs/2026-12-08-tool-policy-gate-design.md) | 见 §4 | 设计稿 |

---

## 8. 品牌素材（`brand/`）

| 状态 | 文档 | 一句话 | 备注 |
|---|---|---|---|
| ✅ | [brand/README.md](brand/README.md) | 图标构成（红 T + 上游 Pi 黑色 28%）与各 svg 变体用法 | 素材说明；`assets/` 下是截图（无 .md） |

---

## 9. ADR（`adr/`）

| 状态 | 文档 | 决策 |
|---|---|---|
| 🏛 | [0001 中枢与会话层用依赖注入](adr/0001-hub-deps-injection.md) | 不用 import（`deps()` / `HubDeps`） |
| 🏛 | [0002 收尾副作用分三阶段提交](adr/0002-commit-phases.md) | 不做状态钩子（`closing` 步骤表） |
| 🏛 | [0003 行为冻结用 golden](adr/0003-golden-behavior-freeze.md) | 不重写单测（`check:chat-golden` / `check:gate-golden`） |

---

## 状态怎么判的

1. **优先看文档自己的文头状态行**（`> 状态：…`）——大多数文档都诚实标了；
2. 文头**过期或缺失**的，看代码入口是否存在 + 文内「未做 / 未实现」小节（本表"未完成的部分"一列就是据此填的）；
3. 本表**只标整体进度**，逐条细节在各文档内部（尤其 [hub-known-issues.md](hub-known-issues.md) 与 [roadmap.md](roadmap.md)）；
4. **状态会变**：改完一份文档对应的实现，请同步改这一行；行号一律不写进本表（会漂，认符号名）。
