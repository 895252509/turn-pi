# 文档索引（docs/ · 最小索引）

> 文档整理（2026-12）后，`docs/` 只保留：
> **路线图（roadmap）· 已知问题/契约/决策归档（known-issues）· 未完成/未着手计划（plan_*.md）· 素材（assets/、brand/）**。
> 旧文档仍有效的约束、坑、决策已摘录进 `roadmap.md`、`known-issues.md` 或对应的 `plan_*.md` 后再删除；原文件路径只作为历史映射保留（不再是链接目标）。
>
> 门禁：`npm run check:docs-index`（覆盖 / 链接可达 / 状态列合法；**不判状态对不对**，那是人的活）。
> 状态口径见文末「状态怎么判的」。

## 图例

| 标记 | 含义 |
|---|---|
| 🟡 | **进行中 / 部分实现**：明确有一部分落地、有一部分没做（表里写清哪部分） |
| ⬜ | **未着手**：设计稿 / 讨论稿，**一行代码没动** |
| 📌 | **记录类**：路线图、已知问题/契约/决策归档、素材说明 —— 不是待办设计，没有实施状态 |

---

## 1. 进行中（🟡 有一部分没做）

| 状态 | 主题 | 文档 | 一句话 | 还没做的部分 |
|---|---|---|---|---|
| 🟡 | hub | [plan_hub-card-fork-merge.md](plan_hub-card-fork-merge.md) | 临时卡生命周期：fork 任意父卡 + 合并回父卡（A+B 已落地） | C「单卡恒 1 限流语义」未动；自动过期回收未做；回收泄漏路径见 teardown/autofork |
| 🟡 | hub | [plan_hub-card-teardown.md](plan_hub-card-teardown.md) | 临时卡收尾：卡级搬 journal + 零配置差异进回收站（任务 0–4 已落地） | 泄漏 ④（blocked/exhausted 永不 finalize）、UI 标记、`MEMORY.md` 整合（归姊妹稿） |
| 🟡 | hub | [plan_agenthub-autonomy.md](plan_agenthub-autonomy.md) | AgentHub 第二步：叫醒、排队与自主派活 | 叫醒/排队/记忆两层/roster 已落地；worker 互派、fan-out、定时记忆整理仍未做（目标 4 已被反转） |
| 🟡 | 重构 | [plan_refactor-s7.md](plan_refactor-s7.md) | S7：session-engine 与两条边 | S7-0…S7-3 ✅、**S7-4 部分**、**S7-5 未开始**（收口：删兼容 re-export） |
| 🟡 | worktree | [plan_workspace-worktree.md](plan_workspace-worktree.md) | Workspace v1 + Worktree v1（创建 / 绑定 / diff / 合并 / GC） | §5.5 收尸三层（闸门 / 工具 / 归档）未实施，讨论见 §11（未拍板） |
| 🟡 | worktree | [plan_worktree-deps.md](plan_worktree-deps.md) | 依赖共享 P0：`node_modules` 符号链接 + 安装拦截 | P1 / P2（独立安装、只读挂载、多生态）未实现 |
| 🟡 | diff | [plan_diff-view.md](plan_diff-view.md) | A 版已落地：提交 / 工作区 / edit 汇总 | **B 版**（每轮开始的工作区快照 + 净 diff）仍是设计 |
| 🟡 | 凭据 | [plan_credential-manager.md](plan_credential-manager.md) | 加密 vault + 热更新 + scoped 代理（P0–P2 已实现） | **P3 未做**（OAuth 设备码、SSH / git push 支持、独立 sidecar 隔离） |
| 🟡 | 工具 | [plan_turn-file-cards.md](plan_turn-file-cards.md) | `report_files` + sidecar + 轮末卡片（P0 已落地） | **P1 / P2 仍是设计** |
| 🟡 | MCP | [plan_mcp.md](plan_mcp.md) | MCP 接入 M0 + M1（配置、装载、reload、管理界面） | `direct` exposure、OAuth 登录、`mcp.log` 尾巴未做 |

---

## 2. 未着手（⬜ 一行代码没动）

| 状态 | 主题 | 文档 | 一句话 | 备注 |
|---|---|---|---|---|
| ⬜ | hub | [plan_hub-minimal.md](plan_hub-minimal.md) | hub 最小核心目标 spec：7 状态 / 11 工具 / 清单化计划 / 卡记忆 experience.jsonl / can() 权限 | 待按 P1–P7 实施；迁移映射、删除清单与阶段验收见本文 §G–§J |
| ⬜ | hub | [plan_hub-card-autofork.md](plan_hub-card-autofork.md) | 卡忙自动 fork（把 fork/merge 变成 card 的基本能力） | 前置是它自己 §3 的回收泄漏；顺序不能反 |
| ⬜ | hub | [plan_hub-card-memory-merge.md](plan_hub-card-memory-merge.md) | fork 复制父卡 MEMORY.md + 差分归档 incoming + 空闲时起会话让模型自己整合 | 与「临时卡收尾」拆开的另一半；**不依赖它**，可独立上线；§9 五个未拍板（注意文内 §7.1/§11 已有早期落地记录，未完成项以文首与 §9/§10 为准） |
| ⬜ | 工具 | [plan_tool-policy-gate.md](plan_tool-policy-gate.md) | 配置页 + 正则规则引擎控制工具调用 | 前置：先做 worktree 那三条硬规则（§6 的落地顺序） |

---

## 3. 记录类（📌 路线图 / 已知问题 / 素材）

| 状态 | 主题 | 文档 | 一句话 | 备注 |
|---|---|---|---|---|
| 📌 | 路线 | [roadmap.md](roadmap.md) | 四个阶段：去哪、什么顺序、谁阻塞谁（含已完成设计归档） | "哪里有问题"在 known-issues；未完成计划在 plan_*.md |
| 📌 | hub | [known-issues.md](known-issues.md) | 已知问题清单（K11…）+ 门禁对齐表 + 原文档要点归档 + ADR 决策表 | **下次开工先看这里**；原 `docs/hub-known-issues.md` 改名 |
| 📌 | 素材 | [brand/README.md](brand/README.md) | 图标构成（红 T + 上游 Pi 黑色 28%）与各 svg 变体用法 | `assets/` 下是截图与 `architecture-layers.svg` |

---

## 4. 旧文档 → 新位置映射

### 4.1 改名 / 合并保留

- `docs/hub-known-issues.md` → [`known-issues.md`](known-issues.md)（内容保留并补归档）
- `docs/refactor-s7-plan.md` → [`plan_refactor-s7.md`](plan_refactor-s7.md)
- `docs/workspace-and-worktree.md` + `docs/superpowers/specs/2026-12-08-worktree-cleanup-discussion.md` → [`plan_workspace-worktree.md`](plan_workspace-worktree.md)（后者并入 §11）
- `docs/worktree-deps.md` → [`plan_worktree-deps.md`](plan_worktree-deps.md)
- `docs/diff-view.md` → [`plan_diff-view.md`](plan_diff-view.md)
- `docs/credential-manager.md` → [`plan_credential-manager.md`](plan_credential-manager.md)
- `docs/turn-file-cards.md` → [`plan_turn-file-cards.md`](plan_turn-file-cards.md)
- `docs/mcp.md` → [`plan_mcp.md`](plan_mcp.md)
- `docs/hub-card-fork-merge.md` → [`plan_hub-card-fork-merge.md`](plan_hub-card-fork-merge.md)
- `docs/hub-card-autofork.md` → [`plan_hub-card-autofork.md`](plan_hub-card-autofork.md)
- `docs/superpowers/specs/2026-11-12-agenthub-autonomy-design.md` → [`plan_agenthub-autonomy.md`](plan_agenthub-autonomy.md)
- `docs/superpowers/specs/2026-12-09-fork-merge-teardown-design.md` + `docs/superpowers/plans/2026-12-09-fork-merge-teardown-phase1.md` → [`plan_hub-card-teardown.md`](plan_hub-card-teardown.md)（后者残留并入 §11）
- `docs/superpowers/specs/2026-12-09-card-memory-merge-design.md` → [`plan_hub-card-memory-merge.md`](plan_hub-card-memory-merge.md)
- `docs/superpowers/specs/2026-12-08-tool-policy-gate-design.md` → [`plan_tool-policy-gate.md`](plan_tool-policy-gate.md)
- `docs/architecture-layers.svg` → [`assets/architecture-layers.svg`](assets/architecture-layers.svg)

### 4.2 已删文档 → 摘录去向

- `docs/adr/0001-hub-deps-injection.md`、`0002-commit-phases.md`、`0003-golden-behavior-freeze.md` → [`known-issues.md`](known-issues.md) 表 4（ADR-0001–0003）与「原 ADR 摘要」
- `docs/gate.md` → [`known-issues.md`](known-issues.md)「门禁结果契约」
- `docs/hub.md` → [`known-issues.md`](known-issues.md)「中枢语义 / 工具 / 状态机」+「门禁对齐表 · 步骤 kind ↔ 允许的 stage」
- `docs/hub-task-storage.md` → [`known-issues.md`](known-issues.md)「门禁对齐表 · 任务情形 ↔ (debt, exec, outcome)」+ `resumed.lostMs` / `patched` 能力边界
- `docs/hub-ui-status.md` → [`known-issues.md`](known-issues.md)「门禁对齐表 · UI 状态口径」
- `docs/hub-plan-storage.md`、`docs/hub-plan-status-model.md`、`docs/hub-plan-judgments.md`、`docs/hub-plan-tree.md` → [`known-issues.md`](known-issues.md)「计划存储 / 状态模型 / 判断 / 计划树」
- `docs/hub-decisions.md`、`docs/hub-lead-model.md`、`docs/hub-workflow-playbook.md`、`docs/hub-clean.md`、`docs/hub-cancel-cascade.md`、`docs/hub-session-archive.md`、`docs/hub-pause-v1-matrix.md` → [`known-issues.md`](known-issues.md)「清理 / 取消级联 / 会话归档 / 暂停矩阵 / 主脑工作模式 / playbook」
- `docs/hub-rollout-plan.md`、`docs/superpowers/specs/2026-11-10-agent-unification-design.md`、`docs/superpowers/specs/2026-11-11-agenthub-task-loop-design.md`、`docs/superpowers/specs/2026-12-08-html-preview-interactive-bridge-design.md`、`docs/superpowers/plans/2026-12-08-html-preview-bridge-phase1.md`、`docs/superpowers/plans/2026-12-08-url-proxy-phase2.md`、`docs/superpowers/specs/2026-12-09-session-plan-tool-design.md`、`docs/refactor-architecture.md` → [`roadmap.md`](roadmap.md)「已完成设计与实施计划归档」+ [`known-issues.md`](known-issues.md)（硬规则 / 契约摘要）
- `docs/agent-spec.md`、`docs/agent-templates.md`、`docs/agent-preview-deferred.md`、`docs/agent-ui-protocols.md` → [`known-issues.md`](known-issues.md)「Agent 装配 / 模板 / 预览 / UI 协议」
- `docs/app-shell.md`、`docs/git-panel.md`、`docs/input-triggers.md` → [`known-issues.md`](known-issues.md)「前端外壳 / Git 面板 / 输入触发器」
- `docs/skills-integration.md`、`docs/web-search.md`、`docs/wakeme.md`、`docs/health.md`、`docs/release-0.3.0.md`、`docs/release-0.3.0-checklist.md` → [`known-issues.md`](known-issues.md)「技能库 / 联网搜索 / 预约唤醒 / 健康检查 / 发布与重构」

---

## 状态怎么判的

1. **优先看文档自己的文头状态行**（`> 状态：…`）；
2. 文头过期或缺失的，看代码入口是否存在 + 文内「未做 / 未实现」小节（"还没做的部分"一列据此填）；
3. **🟡 的判据**：文档自己声明的范围内明确还有没做的部分（有 → 🟡，不因为"主体已落地"就标 ✅）；
4. 本表**只标整体进度**，逐条细节在 `known-issues.md` 与 `roadmap.md` / 各 `plan_*.md`；
5. 改完一份文档对应的实现，请同步改这一行**并把它挪到「记录类」或删掉/改写为归档**，别只改标记；
6. 行号一律不写进本表（会漂，认符号名）。
