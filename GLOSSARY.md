# 术语表

Turn Pi 的领域词。**只放「这个词指什么」**，不放实现细节、不放设计理由（理由在 `docs/known-issues.md` 的决策表（原 ADR 0001–0003 已并入））。
写代码、写文档、提 issue 时按这里的说法；发现说法不一致就改这里，别在代码里各叫一套。

## 会话与人格

**会话（Session）**
一次可恢复的对话线程，落盘为 JSONL。会话有 id、工作区、绑定的卡。重启服务后仍能打开。

**卡（Card / Agent Card）**
一份人格与能力的声明，落盘为 `CARD.md`。卡的字段决定：用哪个模型、能拿哪些工具、注入哪些提示词段、钉哪些技能。

**主脑（Lead / orchestrator）**
`kind: orchestrator` 的卡。它派活、收报告、做决策，不直接干细活。文档里也称「主脑」，代码里是 `orchestrator`。

**岗位（Domain card）**
`kind: domain` 的卡。它干活、写岗位记忆。一个岗位可以被派多个班次。

**环境卡（Environment card）**
`kind: base` 的卡，是没有人格声明的默认会话。**不写记忆**，也不接受派活。

**变体（Variant）**
从非 `base` 父卡 fork 出来的普通卡（一次性配置复制 + 父卡 `MEMORY.md` 快照，不复制 `experience.jsonl`）。

## 中枢

**中枢（Hub）**
派活、收报告、收集件箱、管决策的那一层。代码在 `server/hub/`。它不 import 会话层，靠 `HubDeps` 注入（见 ADR 0001）。

**任务（Task）**
中枢里的一条工作记录，落盘为 `runtime/hub/tasks/<id>.json`。有状态机、用量、隔离信息、父子关系。文档里也说「班次」——指同一条记录的**运行期**；记录本身一律叫任务。

**派活（Spawn）**
主脑创建任务并起一个会话去跑它。工具名 `hub_spawn`。

**任务状态（Task status）**
公开状态只有 7 个：`queued` / `running` / `waiting` / `reported` / `done` / `failed` / `cancelled`（`closing` / `interrupted` 是内部标记）；等待语义由 `waitingFor{by,action,reason?,ref?}` 表达。迁移由 `task-store.ts` 的迁移表裁定，非法迁移直接拒绝。

**隔离（Isolation）**
任务在文件系统上的隔离方式：`shared`（共享工作区）或 `worktree`（独立 git worktree）。`hub_spawn` 会把判定结果连同理由一起返回，老任务没有记录时按 `shared` 只读处理。

**收件箱（Inbox）**
主脑侧的消息流，落盘为 `runtime/hub/inbox/<session>.jsonl`。v2 条目有 `id/kind/seq/at/evidence`；按消息 id 去重，所以重投幂等。

**报告（Report）**
班次收尾时写回主脑的那条收件箱消息。工具名 `hub_report`。写报告是**显式操作**，副作用分三阶段提交（见 ADR 0002）。

**发话（Send）**
主脑给派出的班次追加一条消息（`hub_send`）；`hub_send` 也可恢复 `waiting{action:'send'}` 的暂停任务。

**唤醒（Wake）**
让主脑起一轮去处理收件箱。有前导节流与窗口计数，避免刷屏。

**决策（Decision）**
主脑或班次向人提出的选择题，落盘为 `runtime/hub/decisions/<id>.json`。一组决策叫**批次（batch）**。

**交棒（Forward）**
把决策转交给另一个会话去答。

**串行闸门（Serial gate）**
共享工作区上的写任务必须排队：同一工作区同一时刻只有一个写任务在跑，其余 `queued`，前一个收尾后自动提队首。

**心跳（Ticker）**
中枢的定时任务（默认 60 秒一跳）：扫超时、补跑串行队列、过期决策扫描。跨模块的跳由 `index.ts` 注入，避免循环依赖。

## 装配与能力

**装配（Assembly）**
从卡 + 事实算出「这次会话用哪些工具、注入哪些段、钉哪些技能」，并真正建出会话。live 与预览走**同一条**装配路径。

**能力（Capability）**
「这个会话能拿到哪些工具」的规则层。规则两种：`grant`（事实满足就授予，即使卡没选）与 `filter`（只在已选范围内过滤）。

**事实（Facts）**
装配时用来判定的输入：是否只读、codemode 模式、MCP 是否开启、任务 id、卡类型、记忆归属。事实由调用方实时提供；`null` 表示「这个调用方不知道」，不是 `false`。

**省略（Omitted / Assumed）**
被规则摘掉的工具及其理由。`assumed` 是「因为事实未知而按假设处理」的那部分，UI 上与已确认的分开显示。

**提示词段（Section）**
系统提示词里可插拔的一段。可以在卡里自定义正文（`sectionTexts`），也可以升级为**共享段**（全局注册，多张卡引用）。

**技能（Skill）**
按需加载的能力包，走 SDK 原生通道，system prompt 里只有名字与描述，正文由模型自己读。

## 历史与上下文

**条目（Entry）**
session JSONL 里的一行。`type: message` 的条目才会变成时间线。

**时间线（History）**
用户看到的对话流：每条消息 → 文本 / 思考 / 工具行 / 图片 / 错误。纯函数渲染，见 `server/chat/history.ts`。

**工具行（Tool row）**
时间线里一次工具调用的展示：名字 + 一行预览（路径/命令/脚本首行），展开后是完整参数与结果。

**重试折叠（Retry pruning）**
自动重试期间同一轮可能落盘多条错误消息；被后续成功救回的错误全部隐藏，整轮都失败时只留最后一条。

**轨迹（Trajectory）**
按轮次聚合的执行过程视图（每轮用了什么工具、多少 token、多久）。

**会话待办（Session todo，旧名「会话计划 / Session plan」）**
会话内由 `todo` 工具维护的轻量清单（工具旧名 `plan`，2026-12 全量改名；tab 文案随之从「计划」改成「待办」）：一个会话同时最多一个激活待办，项只能标记（done / cancelled / pending）、不能删除。落盘为 session JSONL 的 `session-todo` custom entry（最后一条即当前状态；**键也随改名从 `session-plan` 改过来**，改前核对过现有会话 JSONL（按 inode 去重后 474 个文件 / 95039 行）里旧键真条目 0 条，所以不留兼容分支），【待办】tab 只读展示。与中枢的 `hub_plan` 无关。

**上下文账（Context breakdown）**
系统提示词 / 工具 / 技能 / 消息四部分的字符与 token 估算，用于上下文占用显示。

## 凭据与工作区

**凭据（Credential）**
需要人批准才能用的外部访问凭据。按作用域与允许的方法发放**租约（lease）**，请求经代理注入真实密钥，agent 永远看不到明文。

**工作区（Workspace）**
会话的工作目录。可能是只读的、可能不是 git 仓库。

**worktree 隔离**
每个任务一个独立 git worktree，只隔离文件，**不隔离进程**（同一容器内）。
