# Agent 模板（CARD）· 已实现部分

> 状态：已落地（`#/agents` 模块 + `/api/agents/*` + 会话按 CARD 装载）
> 范围：手工组装岗位、预览、fork / 合并回、新对话选模板
> 未做（明确留白）：记忆合并、lease / 多激活、订阅与线程
> **已过期的一句**：原文这里的「派活的剩余部分（完整 AgentHub 本体）」不再是留白——派活/收尾/决策/预算/验收
> 都已落地，见 `docs/hub.md` 与 `docs/hub-rollout-plan.md`；本文只负责「卡片」这一半。
> 派活与记忆：`docs/hub.md`（第一步已实现）。完整 AgentHub 本体（lease / thread / trigger / 记忆合并）仍未实现，别按旧草案当成已有能力。

---

## 0. 一页结论

- **唯一真相是磁盘上的 `CARD.md`**。页面只是它的编辑器，不建 `state.json`、不在内存里存"当前值"。
- **预览必须来自真实装载**：建一个 `SessionManager.inMemory()` 的 dry-run 会话，读 `session.systemPrompt` / `getActiveToolNames()` / `getAllTools()`。前端不重拼提示词 —— 拼两遍必然分叉，而分叉正是这个页面要消除的东西。
- **fork 有方向，合并只有一个方向**：`base → domain`（永不并回）、`domain|variant → variant`（可并回父模板）；`base` 永远不能作为合并目标，`main` 永远不能 fork。
- **合并只并配置**（工具 / MCP / 技能 / 提示词 / 模型 / 思考 / 说明 / 域）。岗位记忆已有存储（`MEMORY.md` + journal），但记忆合并仍未做，不假装能做。
- 工具的真相在代码里（`PI_TOOLS` + SDK 注册表），CARD 只是"选择"。两边会静默分叉 —— 由 `npm run check:agent-card` 兜住。
- **CARD.md 是 `docs/agent-spec.md` 那份 spec 的序列化格式**，不是第二套配置。翻译层 `server/agent-spec.ts` 已接进 `agent-assembly.ts`，靠 `npm run check:agent-spec` 与现有装配逐字节对比钉住等价（见 §6）。

## 1. 文件与接口

| 件 | 作用 |
|---|---|
| `server/agent-cards.ts` | CARD 的发现 / 解析 / 校验 / 原子写 / fork / 合并 |
| `server/agent-spec.ts` | CARD → spec 的纯翻译；段表 / 指纹 |
| `server/agent-assembly.ts` | live 与 dry-run 共用的装配路径（`resolveAssembly` / `createAssemblySession`） |
| `server/agents.ts` | dry-run 预览（`previewAgent`）+ 旧入口 re-export |
| `server/tool-discovery.ts` | 工具注册表发现与磁盘缓存 |
| `server/session-config.ts` | **装载配置的唯一组装路径**：`appendSystemPrompt`、codemode 强制段、skillsOverride、扩展 |
| `server/engine/session.ts` | `Session.create({ card })`：按 CARD 装配会话；模板 id 写进 session custom entry |
| `web/src/components/AgentsView.tsx` | 三列：模板列表 / 编辑器 / 预览 |
| `scripts/check-agent-card.mjs` | CI：CARD 声明的工具必须真的注册过 |

| 接口 | 说明 |
|---|---|
| `GET /api/agents` | `{ agents, tools, skills, pinnedTools }`；`skills` 是技能库里的条目 |
| `POST /api/agents/preview` | 入参 `{ card, facts? }`（`facts` 目前只有 `{ task?: boolean }`），返回 dry-run 的 system / toolsText / skills / token 估算 / warnings |
| `POST /api/agents/save` | 入参 `{ card }`；写 `CARD.md`（`.tmp` + rename）；返回卡片 + warnings |
| `POST /api/agents/fork` | 入参 `{ id, name?, domain? }` |
| `POST /api/agents/merge-diff` | 与父模板比较，返回 `changes[]` 或 `blocked` |
| `POST /api/agents/merge` | 入参 `{ id, fields? }`，把选中字段写回父模板 |
| `GET /api/agents/memory?id=` | 岗位记忆：`{ doc, chars, max, entries }`；只有 domain / variant 有 |
| `POST /api/agents/memory` | 入参 `{ id, doc }`；空正文 = 清空 MEMORY.md（旧版留 `.bak`，同时在版本树里记一版 `clear`） |
| `GET /api/agents/<id>/memory/history?limit=50` | 版本树倒序列表（不含正文）：`{ id, versions:[{ id, at, hash, chars, bytes, reason, parent, rollbackOf?, available }] }`；`available:false` = 内容文件已被保留策略清理，取不回正文 |
| `GET /api/agents/<id>/memory/history/<versionId>` | 那一版的逐字节正文：`{ id, versionId, text, bytes }`；没有这版 → 404 `E_VERSION`，正文被清理 → 410 `E_VERSION_PRUNED` |
| `POST /api/agents/<id>/memory/rollback` | 入参 `{ versionId }`；**追加**一版（`reason='rollback'`、`rollbackOf=<目标>`）并原子替换 MEMORY.md，历史永不改写。目标就是当前版也允许（返回 `idempotent:true`） |
| `POST /api/agents/shared-sections` | 入参 `{ name, text }`，新增/覆盖全局共享段；返回更新后的 `sharedSections` |
| `POST /api/agents/shared-sections/delete` | 入参 `{ name }`；还有卡在用则 409，不静默打断引用 |
| `POST /api/agents/shared-sections/promote` | 入参 `{ id, name, text }`，把卡自定义段升级为共享段 |

## 2. CARD 字段

```yaml
---
id: agent-hr
kind: domain            # base | domain | variant | orchestrator | environment（environment 是保留 id）
domain: hr
appliesTo: [hr, payroll]
tools: [read, grep, find, ls, bash, edit, write]
mcp: [github]                # 选中的 MCP 服务器；翻译成 mcp__github__* 后进 allowlist
skills: [pdf@sha256:9f2c…]   # 钉住的技能引用（treeHash 前缀）；空 = 没有技能
sections: [docs, agent]      # 提示词段（注册表里的名字 + 卡自定义段）；空/省略 = 不覆盖，pi 基线原样保留
sectionTexts:                # 可选：卡自定义段的正文；注册表里没有的段靠它生效
  product-facts: |-
    只认已记录的口径。
model: opencode-go/deepseek-v4.1-flash
thinking: high
description: 薪酬分摊              # 新增：新对话选择器里的一行说明
parent: base
forkedAt: 2026-11-06T…
forkOffset: 0
expiresAt: null
external: false
maxActive: 1
status: active
---
岗位说明正文 = 追加到系统提示词的片段。
```

五处容易误解的地方：

1. **`tools` 是“模型可见的工具集”，不是“注册表”**。没出现在 `PI_TOOLS` 里的名字不会注册，CARD 里写了也没用（页面会标「未注册」，`check:agent-card` 会报错）。
2. **`skills` 是这个岗位的全部技能**：`skills: []` = 一个都不装。没有全局组合、没有按域自动授权 —— v1 那套全局 `selection.refs`（曾经让 `skills: []` 的岗位也看到全局那份）已拆，启动时迁到 `environment` 卡。
   引用格式 `name` 或 `name@sha256:<treeHash 前缀>`，hash 决定「钉的是哪一份」，对不上就当没钉（不静默换成别的版本）。
   **技能正文不注入**：system prompt 里只有 name + description + 绝对路径，模型用 `read` 自己读——所以钉了技能却没有 `read` / `bash` 的卡，预览会告警。
3. **`cred_list / cred_use` 关不掉**。它们是产品固定出口，建会话时总会被加回 allowlist（页面显示「固定」）。
4. **`sections` 是「覆盖/追加段」，不是「追加正文」**。`[]` = 一个段都不动，pi 的 `<docs>` 等基线原样保留（改 pi 本体的会话就该这样）；选了 `docs` 才把 pi 的文档指针换成 `server/prompt-sections.ts` 里那份 turn-pi 文档地图。内置段文本在代码里，卡里只写名字，免得 10 张卡 10 份副本各自漂移。需要岗位专属文案时用 `sectionTexts`（Agent 页可新增自定义段）：正文跟着这张卡走，同名时优先于注册表，fork 复制、合并可选。需要多张卡共用一份文案时用**共享段**（`<runtime>/prompt-sections.json`，只能从「共享段管理」弹窗改），卡里同样只写名字；卡自定义段可以「升级为共享」，升级后正文只剩全局一份。`worktree` 不是可选项——它由会话事实自动注入，写进 CARD 会报错。`docs` 是替换 pi 的内置 `<docs>`（原位），`agent` 没有内置同名段所以只能追加在内置段之后；内置 `<docs>` 删不掉（空串会被跳过），细节见 [`agent-spec.md` §5.5](agent-spec.md#55-段的边界能覆盖什么不能覆盖什么) / §5.6 / §5.7。
5. **中枢工具只给主脑**：`hub_spawn / hub_plan / hub_send / hub_status / hub_roster / hub_cancel` 只应出现在 `kind: orchestrator` 的卡上；`hub_report` **不写进 CARD**，由 resolver 按会话的任务注入。

## 2.1 base 的正文是**岗位基线**，不是维护说明

`runtime/agents/base/CARD.md` 的正文会被 fork **原样继承**（`forkAgent` 是 `{...parent}` 复制），
而正文 = 写进系统提示词的 `<addendum>`。所以 base 的正文必须是**给模型看的岗位通用规则**。

它曾经写的是"这个文件该怎么改""只允许被 fork"之类的维护说明 —— 那 249 字符会让**每一个**
新岗位的系统提示词都带上一段描述 base 自己的元信息（约 63 tokens 纯噪声，语义还是错的）。
现在挪到这里：

| base 的规则 | 属于 |
|---|---|
| 只读、不可激活（`maxActive: 0`）、只能被 fork、记忆恒为空 | **本文**（维护约束） |
| 从 base fork 出的子模板 `kind=domain`，永不 merge-back | **本文** §2.1 |
| 改 base 等于改所有**未来**岗位的默认值，已派生岗位持有副本不自动跟 | **本文** |
| 先读再改 / 口径只认已记录 / 留下可复用做法 / 说清边界 / 解释改动 | **CARD 正文**（模型可见） |

判定"新建岗位默认 fork base"是安全的：线上 `runtime/agents/` 只有 `base`，`kind=base` 全库唯一，
且 `maxActive: 0` 表明它不可激活。fork 后 `kind` 自动变 `domain`、`maxActive` 变 1。

## 3. 会话怎么用上 CARD

```ts
// server/index.ts —— POST /api/chat
const card = requestedAgent ? await cardById(requestedAgent) : undefined;
if (requestedAgent && !card) return 400;          // 选了但不存在 = 报错，不静默回退
```

- 没选模板 = **环境工具集**（`environment`）：磁盘上有 `runtime/agents/environment/CARD.md` 就按它装；没有就由 `PI_TOOLS` + 默认自定义工具 + 固定出口合成一张（与改造前逐字节等价），第一次在 Agent 页保存才落盘。环境卡不写 `agent-template` entry，不可 fork / 合并。
- 选了模板：`desiredTools = card.tools + 固定出口`；模型 / 思考级别 / 系统提示词 / 技能都按 CARD。
- 模板 id 作为 `agent-template` custom entry 写进 session（不参与上下文），**重开 / 服务重启后按它恢复**；否则重开一个 CARD 会话会悄悄退回环境默认工具集。
- 会话内改不了模板：换工具集等于重建提示词，prompt cache 全掉。要换就新建会话。

## 4. 预览：两层，一层都不省

预览回答的不是「这张卡选了什么」，而是「这张卡这么跑起来会拿到什么」。所以分两层：

| 层 | 来源 | 页面 |
|---|---|---|
| 卡选定 | `resolveToolSelection`（`CARD.tools` + 固定出口 + 排除/未知） | 工具数里的「卡选定 N」 |
| 按事实生效 | `resolveCapabilities`（`taskId` / readonly / codemode / mcp-off；与真会话同一个入口） | 实际列表 + 「选了但不生效」的灰条与原因 |

跑法用预览面板的开关切：**默认「人开的会话」**（你从新对话挑这张卡跑起来的样子），勾上「派活班次」= 主脑派活时的样子——多一个 `hub_report`，且首条消息是 `taskPrompt()`（任务 + 收尾要求），预览会把那段也显示出来。

`readonly` / MCP 开关在 Agent 页还不知道（工作区还没选），所以不做成勾选，只在页面上提示「只读工作区会再摘掉写工具」。`cwd` 也不做选择：预览没有工作区上下文，固定用服务端默认值（`process.cwd()`），不按真实工作区伪造。

预览不调用模型，**凭据问题通常不会在这里暴露**；模型解析失败（例如未知模型）直接返回 400，页面显示错误、不出预览。只有 dry-run 会话装载失败（loader / SDK / 内部结构）时，预览才走 `degraded`：字段说明"下面是按文本长度估算的"，页面用黄色条显示。

`npm run check:assembly` 钉住这条：卡上没写 `hub_report` 时，人开的会话不装它；切到班次才多一个，且首条消息里必须有收尾要求。

## 5. 已知留白（别顺手补成半套）

- **派活已经实现**：`mainAgent/CARD.md` 里的旧名字 `dispatch / send / status / remember` 换成了 `hub_*`（见 [`docs/hub.md`](docs/hub.md)）。`npm run check:agent-card` 仍然会抓「卡里写了但注册表没有」的工具。
- **岗位记忆**：收尾自述已接（`memory/journal.jsonl`，只追加）；Agent 页可编辑 `MEMORY.md`，journal 只读；**合并仍只并配置**，记忆合并在第三步。
- **lease / 多激活 / 订阅**：属于 `agent-hub.md` 的本体，等有真实岗位跑起来再定。
- **新对话选择器的能力摘要**（工具数 / token）：只有 `N 工具 · M 技能`，token 要等选完才在预览里看。
- **预览待决项**：缓存键、`assumed`、`cwd`（已决定用服务端默认，不修）；记录见 [`agent-preview-deferred.md`](agent-preview-deferred.md)。

## 6. 与 AgentSpec 的关系

同一个东西的两个视角，不是两份配置：

| | 回答什么 | 在哪 |
|---|---|---|
| `docs/agent-spec.md` | **这个 agent 怎么装**（字段 → pi 入参） | `server/agent-spec.ts`（纯翻译，已接进装配路径） |
| 治理说明（待补） | **谁从谁来、怎么并回去、版本怎么管** | `server/agent-cards.ts`（fork / merge）+ 待做的基线 |
| 本文 | **谁可以 fork 谁、并回哪里、页面怎么编辑** | `server/agent-cards.ts` + `#/agents` |

CARD frontmatter 里 `kind / domain / appliesTo / parent / expiresAt / maxActive / status` 属于编排元数据，
pi 不认识；`prompt / tools / skills / model / thinking` 才是 spec 字段。新增字段时两边都要动：
`parseCard` / `serializeCard` / `mergeDiff`（漏一处 = 保存一次就抹掉），再同步 spec 的翻译与对比用例。

`npm run check:agent-spec` 的三组断言（映射 / 未注册名字报错 / 逐字节对比）就是为了让"配置写了"和
"会话真的装了"这两件事在对不上时立刻红 —— 和 `check:agent-card` 同一套思路，只是管的是另一段。
