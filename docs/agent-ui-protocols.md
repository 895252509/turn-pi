# Agent UI 协议调查：AG-UI 与 A2UI

> 状态：**调查结论，两个都不引入**（2026-11-16）。AG-UI 记为「暂不引入」，A2UI 记为「不进运行时，方向借鉴」。
> 范围：只回答三件事——要不要引 AG-UI、能不能不引 AG-UI 而单引 A2UI、`report_files` 算不算 A2UI。
> 目标读者：做决定的人和接手的工程师。
> 数据来源：本机实测（GitHub API / npm registry / 官方博客 / 扒 npm 包产物），日期见第 6 节。

**目录**：[1. 结论](#1-结论) · [2. 两个协议在解决什么](#2-两个协议在解决什么) · [3. AG-UI 为什么不引](#3-ag-ui-为什么不引) · [4. A2UI 能不能不用 AG-UI 单独引](#4-a2ui-能不能不用-ag-ui-单独引) · [5. report_files 是不是 A2UI](#5-report_files-是不是-a2ui) · [6. 实测数据快照](#6-实测数据快照) · [7. 建议路线](#7-建议路线) · [8. 延伸：System 1 方向](#8-延伸system-1-方向)

---

## 1. 结论

1. **AG-UI：不引。** 它的价值是「让任意 agent 后端接上任意第三方前端」，我们两端都是自己写的（`server/index.ts` 的 SSE + `web/src/lib/store.ts` 的 EventSource），这笔钱花不出去。真正缺的能力只有断线重放和并行流归属两条，而**断线重放恰恰是 AG-UI 至今没定义的部分**（issue #2105 仍 open）。引入它是净增代码：约 300 行翻译层 + 360 行 store 重写。
2. **A2UI 可以脱离 AG-UI 单独引。** A2UI 与传输无关（A2A / MCP / AG-UI / WebSocket 任选），我们的 SSE `data:` 帧就能装。但官方 JS 包还在 0.x（`@a2ui/react@0.15.0`，对应 0.9.1 代 API），spec 1.0 刚发 5 天。
3. **`report_files` 是 A2UI 的退化特例**：单组件 catalog + 静态 props + 无数据绑定 + 无 action 回写。它证明这条架构能跑，但它不是 A2UI，也还不该往 A2UI 上搬。
4. **该做的是「卡片目录化」**：把现在的 1 张固定卡片扩成 N 张白名单卡片（discriminated union 的工具参数），拿 A2UI 的**思想**（catalog 白名单、声明式、服务端校验）而不拿它的**协议和运行时**。这步不依赖任何外部包，且是将来真要上 A2UI 时的前置工作。

**回访条件**（满足任一再重新评估，否则别回头看这篇）：

- 断线/刷新恢复成为真实痛点（现在靠 `/api/session/snapshot` 打快照能糊住）；
- 需要 3 种以上卡片，且需要 agent 在卡片里做**组合布局或数据绑定**；
- 要把 turn-pi 的后端接给别人写的客户端，或把第三方 agent 接进 turn-pi；
- A2UI 的 `@a2ui/react` 发布 1.x，且 SwiftUI/Compose 之外的主流渲染器全部对齐 1.0；
- **System 1 路线成熟**（见第 8 节）：出现了不用 LLM 现场生成、而是「从 catalog 里挑 + 服务端填参」的可用实现。

## 2. 两个协议在解决什么

不在同一层，**不是竞品**：

- **AG-UI**（CopilotKit 主导，1.0 于 2026-09-30）= **事件协议**。定义 agent 后端↔前端之间流什么事件：`RUN_STARTED`/`TEXT_MESSAGE_*`/`TOOL_CALL_*`/`STATE_SNAPSHOT|DELTA`/`ACTIVITY_*`/interrupt 等 30 个类型，走 SSE 或 protobuf。它管「怎么传输状态变化」。
- **A2UI**（Google 开源，1.0 于 2026-11-11）= **UI 描述格式**。agent 输出「客户端 catalog 里的组件组成的扁平 JSON」，客户端用自己的原生组件画。核心是 `createSurface` / `updateComponents` / `updateDataModel` / `deleteSurface` 四条消息 + `@path` 数据绑定 + `action` 回写。

标准组合是 **AG-UI 传、A2UI 画**（A2UI 官方把 AG-UI 列为兼容传输；AG-UI 仓库 2026-11-12 的 commit 也在升级自家 dojo 的 A2UI 依赖）。两者可以拆开用。

## 3. AG-UI 为什么不引

### 3.1 我们已经有传输层，AG-UI 不优化它

`server/index.ts` 的 `attach()` 已经是生产级 SSE：`retry: 1500` 提示、15s keepalive、按会话广播、断线时补发待审批事件。AG-UI 不改变帧格式、带宽、延迟；protobuf 通道对本地回环无意义。

### 3.2 我们的事件面 vs 它的 schema：主干能对上，7/13 只能塞泛化容器

`server/chat.ts:372` 的 `ChatEvents` 有 13 个键，实测出点：`chat.ts` 15 处 `this.emit(`，加 `index.ts` 8 处 → 共 23 个。

| 我们的事件 | AG-UI 归宿 | 质量 |
|---|---|---|
| `delta{text}` | `TEXT_MESSAGE_START/CONTENT/END` | 干净，但要造 `messageId` |
| `thinking{text}` | `REASONING_*` | 干净，它有专门的 reasoning 事件 |
| `tool{ToolCallEvent}` | `TOOL_CALL_START/ARGS/END/RESULT` | 1 个变 3–4 个；`args` 现在整块下发，要补 `parentMessageId` |
| `settled` / `error` | `RUN_FINISHED` / `RUN_ERROR` | 干净 |
| `credential_request` | `RUN_FINISHED{outcome:interrupt}` + `resume[]` | **唯一真收益**，替掉 `index.ts:286` 的特例补发 |
| `stats` / `presented` / `search_sources` / `queue` | `ACTIVITY_SNAPSHOT/DELTA` | 有容器，但 `content: Record<string, any>`，schema 等于没约束 |
| `retry` / `notice` | `CUSTOM{name, value}` | 没有标准事件 |

结论：被 schema 真正管住的只有 6 种主干；我们信息密度最高的那 4 个状态事件只是「有个合法笼子」。**引入不等于省代码。**

### 3.3 想要的断线重放，它没有

实测（`@ag-ui/encoder@1.0.4`、`@ag-ui/client@1.0.4` 产物）：

- `encodeSSE` 只写 `data:` 帧，产物里 `id:` 出现 **0 次** —— SSE 自带的 `id:` 槽位没用。
- `parseSSEStream` 明确忽略 `event` / `id` / `retry`。
- `HttpAgent` 没有 `connect()`，无重连路径。

上游对应：**issue #2105「Design: how should the reserved 'resumable' transport (stream resumption via sequence numbers) work?」2026-07-02 提出，至今 open**（原文：「`BaseEvent` 今天是 `{type, timestamp?, rawEvent?}` —— 没有 sequence number……`TransportCapabilities.resumable` 在 spec 里保留了，但线上契约不存在」）。原 #1852 已被关成 #2105 的重复。issue 里已有两家生产用户各自糊了一套。

即：**这块只能自研，AG-UI 帮不上忙**，而且它自己的设计还没定稿（sequence 放事件还是传输信封、`Last-Event-ID` 还是 `resumeFrom`、环形缓冲驱逐后回落到 `MESSAGES_SNAPSHOT`+`STATE_SNAPSHOT`），现在跟着做将来大概率返工。

### 3.4 成本

- 运行时依赖：`@ag-ui/core@1.0.4` 把 zod 设成 peerDependency（`^3.25.18 || ^4.0.0`），内部 `import zod/v4`。项目现在没有 zod（用 typebox）。
- 服务端：新增翻译层约 300 行；23 个出点每个改 1–3 行。
- 前端：`store.ts:2561` 起的一个 EventSource 挂了 15 个 `addEventListener`，到 2920 行约 360 行基本重写。若在 store 内做反向映射，UI 组件可零改动。
- 还要新增现在没有的事件：`RUN_STARTED`、`MESSAGES_SNAPSHOT`（历史现在走 REST `/api/session/snapshot`，`index.ts:1264`）。
- 帧格式还会退化：AG-UI 走单 `data:` + 内部 `type` 分发，弃用 `event:` 名字，等于放弃现在的分类订阅。

**合计 1–2 天的纯翻译工作，换不到我们现阶段用不上的互操作能力。**

## 4. A2UI 能不能不用 AG-UI 单独引

**能。** A2UI 明确与传输无关（官方列了 A2A / MCP / AG-UI / WebSocket）。它需要的只是一条能送 JSON 信封的管子，我们现在就有：`event: a2ui` + `data: {"version":"1.0","updateComponents":{...}}` 完全成立。

最小落地路径（不需要 AG-UI，也不需要它的 DSL/编译器）：

1. 写 `catalog.json`：把我们的卡片当组件（`FileCard`、`Table`、`Diff`、`Choices`…），props 用 JSON Schema 描述。
2. **跳过 Express DSL 和 skill generator**：让工具参数直接就是 A2UI 消息体（`present_surface({components, dataModel})`），靠工具参数的 JSON Schema 约束模型输出，校验强度等价甚至更强，也不给 coding agent 的提示词再加一套语法。
3. 前端挂渲染器：`@a2ui/react@0.15.0`（0.9.1 代 API，283k 周下载）或 `@copilotkit/a2ui-renderer@1.88.0`（React 侧显式支持 1.0，698k 周下载，用 zod 定义 catalog）。
4. 回写通道：把 `action` 包成一次用户消息，或自定义事件。
5. 持久化自己扛：规范没定义 surface 存储，`report_files` 的 sidecar 模式（`<sessions>/.presented/<sessionId>.json`）可以照抄。

**但现阶段不该做**：

- 官方 JS 包还在 0.x 且 API 是 0.9.1 代，spec 1.0 发布 5 天；SwiftUI/Compose 仍停在 0.9.1，ByteDance 的 Lynx 渲染器也还在 0.9；Google 自家 Gemini 目前「支持 0.9.1」。
- 引入后最大风险不是协议，是**让模型自由组合布局**：token 成本上涨、版式失控、可访问性退化。现在 `report_files` 用「固定形状 + 服务端校验 + 最多 8 条」压住了这个问题，换成组件树等于把闸门打开。
- 成本 3–5 天起，不含调模型输出质量的时间。

**结论：能力上可行，时机不对。**

### 4.3 为什么概念好、落地总差一口气

这不是宣传和数据的问题，是这套东西的内在张力。四条：

1. **它收的税比它省的力气多。** 省的是「多问一轮对话」，收的是「设计并维护一个 catalog、教会模型、跨端同步、版本治理」。只有在超高频固定形状的场景里 ROI 才正——而这正好解释了为什么现在所有公开案例都是同一个形状：Jira 的追问卡、Alation 的指标卡、Gemini Notebook 的选项卡，**全是确认 / 选择 / 结果呈现，没有一个在「自由造界面」**。

2. **最贵的那道题它留给了使用者。** catalog 该多大？太小模型拼不出有用的界面（退回文本墙），太大模型选错组件、拼出版式垃圾、参数填错。A2UI 只给协议，不给答案，而真实经验是「小而专」（十几二十个领域组件）——这跟「通用跨端协议」的叙事本身就有张力。

3. **它自己的官方方案在往「不生成」退。** 1.0 主推的两条路是 A2UI Express（压缩语法）和决策模型（Jev 这类「挑组件 + 填参，不写文本」），还有 Python Macros 做服务端程序化展开。这三样翻译过来就是：**纯 LLM 生成 UI 不可靠，得靠分类 + 填空 + 模板兜底**。而一旦退到「分类 + 填参」，它和 dialog flow / 表单引擎的区别就只剩 JSON 外壳了。

4. **自己家的端都没统一。** spec 1.0 发布了，`@a2ui/react` 还是 0.15.0；SwiftUI / Compose / ByteDance 的 Lynx 全停在 0.9.1；Google 自家 Gemini 也只「支持 0.9.1」。一个主打跨端统一的协议，第一方还没对齐，surface 的持久化和恢复干脆没定义（各实现自己做）。

所以「差一口气」的准确描述是：**它宣传的是「生成能力」，实际能交付的是「约束机制」。** 真正的价值在后者——一旦把 UI 表达限定在 catalog 内，就同时拿到安全（无代码）、品牌一致、可访问性、可测试、可审计。这是**治理**，不是**生成**。指望它每次给用户造一个恰好的界面，会一直失望；把它当成「agent 只能在盒子里挑盒子」的护栏，就很好用。

对 turn-pi 的推论：coding agent 的产出形状本来就固定（文件、diff、命令输出、表格、选择），我们不需要生成能力，只需要「选型 + 填参」。所以 A2UI 的思想该拿，协议和运行时不该拿——这正是第 7 节「卡片目录化」的依据。

## 5. `report_files` 是不是 A2UI

### 5.1 对照

| 维度 | A2UI | 我们的 `report_files` |
|---|---|---|
| payload 形状 | 扁平组件邻接表 + dataModel，必须有 `id: "root"` | 固定形状数组：`path/description/change/importance/line`（`server/custom-tools.ts:91`） |
| 组件来源 | catalog 白名单，可组合、可嵌套 | **只有一个隐式组件** `FileCard`（`web/src/components/deliverables/ReportedFilesCard.tsx`） |
| 数据绑定 | `{"@path": "/x"}` 双向绑定，本地改值不发网 | 无，全部是终态值 |
| 交互回写 | Button → `action` 消息 → agent | 无。点击只在前端打开右栏（`pi-resource://`），不进上下文 |
| 生命周期 | `createSurface` / `updateComponents` / `updateDataModel` / `deleteSurface` | 每轮一份 payload，sidecar 保留最近 50 轮（`MAX_TURNS`） |
| 校验 | 按 catalog 的 JSON Schema + compiler | 手写 `normalizeReported`：逐条校验、**部分成功**（合法进 `files`，非法进 `rejected`） |
| 限额 | 无（由 catalog 作者决定） | `MAX_FILES = 8`、`MAX_DESCRIPTION = 200` |
| 持久化回放 | 规范未定义，各家自实现 | `<sessions>/.presented/<sessionId>.json` |
| 传输 | 与传输无关 | 自定义 SSE 事件 `presented`（`chat.ts:390`、`store.ts:2828`） |

### 5.2 判断

**它是 A2UI 的退化特例**，精确地说：一个只有单一组件、没有 dataModel、没有 bindings、没有 action、没有 surface 生命周期的 A2UI。共同点只有最外层那个想法——**agent 不返回文本或代码，只返回声明式数据，由客户端用自己的组件渲染**。

继承下来的好处是实的：模型输出被 schema 约束、服务端做安全校验（只接受 cwd 内普通文件、`realpath` 防穿越）、失败可降级（`rejected`）、刷新可回放。缺的三样（组合、绑定、回写）才是 A2UI 真正贵的地方。

所以：**别把 `report_files` 叫作 A2UI —— 它是一条已验证的架构路线，A2UI 是这条路线的完整版。** 现在用不着完整版，但这个方向值得继续走，且下一步是**目录化**，不是换协议。

## 6. 实测数据快照

抓取时间 2026-11-16。

| 指标 | 值 |
|---|---|
| `a2ui-project/a2ui` | 17,444 stars，最后 push 2026-11-14 |
| A2UI 1.0 发布 | 2026-11-11（双向函数调用、`@accessibility`、extensions；SDK: Python/TS/Dart；React/Angular/Lit/Flutter 到 1.0，SwiftUI/Compose 仍 0.9.1） |
| `ag-ui-protocol/ag-ui` | 17,970 stars，最后 push 2026-11-15，每周一个 `release/*` tag |
| AG-UI 1.0 发布 | 2026-09-30 |
| `@a2ui/react` | 0.15.0（2026-11-02），283k 周下载 |
| `@copilotkit/a2ui-renderer` | 1.88.0，698k 周下载 |
| `@ag-ui/core` / `@ag-ui/client` | 1.0.4（2026-11-05），6.07M / 2.23M 周下载 |
| HN 讨论度 | A2UI 首发 164 pts / 75 comments（2025-12-16）；**A2UI 1.0 仅 43 pts（2026-11-12）** |
| AG-UI 可恢复性 | issue #2105 open（2026-07-02 起），#1852 已并 |
| A2UI 生产用户 | Atlassian(Jira)、Alation、Bloomberg、ByteDance(Lynx，仍 0.9)；Google 自家 Gemini Notebook 也还是 0.9.1 |

复现命令：

```bash
curl -s https://api.github.com/repos/ag-ui-protocol/ag-ui/issues/2105 | jq '.state,.title'
npm view @a2ui/react version; npm view @ag-ui/core version
npm pack @ag-ui/encoder && tar xzf ag-ui-encoder-*.tgz && grep -c "id:" package/dist/index.mjs   # → 0
```

注：`x.com` 正文无法抓取（需登录；Nitter 实例全挂，fxtwitter API 返回 404，Bluesky 公共 API 从本机 403），所以本节不含 X 上的讨论数据。

## 7. 建议路线

### 现在做：卡片目录化（不引入任何协议包）

把「一个固定形状的 `report_files`」升级成「N 个白名单卡片」。这只是 A2UI 的**思想**，不是它的协议：

```ts
// 示意：一个工具，discriminated union 的卡片目录
present_cards({ cards: [{ type: 'files' | 'table' | 'diff' | 'choices' | 'confirm', ... }] })
```

- 每种 `type` 对应前端一个固定组件（都是我们现在手写的那类卡片），**不做自由组合、不做布局树**；
- 服务端按类型分别校验 + 部分成功降级（照抄 `normalizeReported` 的模式）；
- 持久化沿用 sidecar，按轮存；
- `presented` 事件扩成 `presented { cards: [...] }`，前端按 `type` 分发。

这一步顺手解决三个真问题：现在只能汇报文件、卡片不能回传选择、加一种卡片要动一次工具定义。

### 先做一步小的（可选，独立于此调查）

断线恢复从「快照」改成「事件日志 + `seq` + `Last-Event-ID`」，因为这是唯一一条 AG-UI 帮不上、而我们自己有真实收益的缺口。做的时候按 issue #2105 的方向预留（`seq` 单调 per run、SSE 用 `id:` 槽位、被驱逐后回落到 `MESSAGES_SNAPSHOT`+`STATE_SNAPSHOT`），将来对齐零返工。**不引任何包。**

### 不做

- 引 `@ag-ui/core`（含 zod 运行时依赖）；
- 引 `@a2ui/react` / `@copilotkit/a2ui-renderer`；
- 给提示词加 A2UI Express DSL。

---

参考：https://a2ui.org/concepts/overview · https://a2ui.org/concepts/messages · https://developers.googleblog.com/en/a2ui-10-build-delightful-fast-reliable-agentic-experiences · https://docs.ag-ui.com/concepts/events · https://github.com/ag-ui-protocol/ag-ui/issues/2105

## 8. 延伸：System 1 方向

§4.3 说 A2UI 官方在往「不生成、只挑」退，这块值得单独记一笔，因为它才是这套概念将来可能真落地的形态。

### 8.1 是什么

名字取自 Kahneman 的双系统。**System 1 = 快、直觉、无推导的窄判断；System 2 = 慢、有中间步骤的推理。** 落到具体接口上，它不是「更快的 LLM」，而是换了任务类型——从「生成」变成「选择题 / 打分题」：

```
输入：state（要判断的文本或数据） + typed question（instruction + 一组 options）
输出：{ choice, probabilities: {...}, confidence }
```

三种题面：`choice`（哪一项）、`score`（几档，可返回 2.4 这种中间值）、`noul`（是不是，返回 0–1 概率）。没有 system prompt、没有格式规则、没有「求你别破坏 JSON」的祈祷，也没有事后 parser。

代表实现：**TypeSafe AI 的 Jev**（2026-09-15 发布，`jev-1.13.0`）。零训练数据即可用、几百毫秒返回、自带完整概率分布，官方报价 $0.042 / 百万输入 token、输出免费。

### 8.2 为什么对 UI 生成是关键

| 能力 | LLM 现场生成 | System 1 选择 |
|---|---|---|
| 输出空间 | 开放，可能造出不存在的组件、版式失控、JSON 语法错 | **闭合在 catalog 枚举里**，物理上不可能幻觉 |
| 延迟 | 秒级，输入框里不可用 | 几百毫秒，可以在用户打字时跑 |
| 置信度 | 概率是「生成」出来的文本，含义要自己定义 | 真实分布，**可做阈值降级**（不确定就退回文本或追问） |
| 成本 | 按 token 线性涨 | 低一到两个数量级 |
| 前提 | 提示词工程 | 无训练数据；代价是只能做窄判断 |

Google 2026-10-27 那篇数字：换成 A2UI Express 格式延迟约降 **3×**，换成决策模型约降 **80×**。注意两个保留：那是团队自测不是独立 benchmark；Express 要等整段输出完才编译，**不支持逐块流式**（直出 JSON 才支持），所以「3×」是有代价的。

### 8.3 对我们的意义（不需要 Jev）

我们的「该不该出卡片、出哪种卡片」**本质就是一道 `choice` 题**，现在由主模型在几万 token 的长上下文里顺手决定——贵、且不稳定（所以 `report_files` 得靠 7 条 `promptGuidelines` 硬拽）。System 1 的轻量版根本不花钱：

1. **规则优先**：`edit` 成功 → 出 edits 卡；调了 `report_files` → 出文件卡；纯对话轮 → 不出。这是 90% 的情况，零延迟零成本。
2. **参数填充走 schema**：已经做了（tool 参数的 JSON Schema + `normalizeReported` 校验）。
3. **真需要判断时**才上小模型（分类器 / 本地小 embedder），几十毫秒，且带概率可以做阈值。

也就是说：第 7 节的「卡片目录化」解决**能出什么卡**，System 1 思路解决**谁决定出哪张卡**。两半合起来才是完整的落点。

### 8.4 边界

品类太新，别当银弹：Jev 2026-09 才发布，注册一度因需求暂停；INNOQ 的实测里它的判断质量在德语测试中**还不如**对比的语言模型（概率校准也要用自己的数据验）；已有若干开源复刻，但跑在小模型上，数字不可比。它解决的是「窄判断 + 低延迟」，不解决「理解用户到底想要什么」。

来源：https://www.innoq.com/en/blog/2026/09/jev-system-one-models-intelligente-formulare-und-uis · https://developers.googleblog.com/en/fast-reliable-a2ui · https://a2ui.org/concepts/inference-formats
