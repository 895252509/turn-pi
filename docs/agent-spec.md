# AgentSpec · 装载契约与提示词段

> 状态：**已实现**（服务端 + Agent 页；worktree 段已从强制替换迁到段）。
> 范围：CARD → spec 的字段契约；提示词段的注册/覆盖/缓存语义；`docs` / `agent` 段进 spec；worktree 段迁移。
> 前置：`docs/superpowers/specs/2026-11-10-agent-unification-design.md`（工具入口唯一、环境卡、装配审计，已落地）、`docs/agent-templates.md`（CARD 序列化格式）。
> 实现入口见 §2 与 §5.3；行号会漂移，优先认符号名。

---

## 1. 意图

一张 CARD 决定一个会话装什么：工具、自定义工具、MCP、技能、提示词、模型、思考。这件事必须只有**一条**翻译路径，因为「卡里写了什么」和「会话真的装了什么」分叉过两次（`PI_TOOLS` vs 设置勾选；`mainAgent/CARD.md` 声明了根本不存在的工具）。

`server/agent-spec.ts` 是这条路径：**纯函数**，不读盘、不建会话、不碰模型。盘上的东西（技能路径、worktree 事实）由调用方通过 `SpecContext` 传进来，所以它能在 CI 里跑，也能被逐字节对比。

第二条要求是**预览等于会话**。`previewAgent` 必须走同一个 `resolveAgentSpec` / `specLoaderOptions`，因为它存在的唯一意义就是消除分叉。

## 2. 现状

已接线（live 与 dry-run 共用 `server/agent-assembly.ts`）：

| 入口 | 用到的部分 |
|---|---|
| `server/engine/session.ts`（`Session.init`） | `resolveAssembly` → `createAssemblySession`；`specLoaderOptions` → `createSessionLoader` |
| `server/agents.ts`（`previewAgent`） | 同一条路径；`SessionManager.inMemory()` + stub host，读 `session.systemPrompt` |
| `server/engine/session.ts`（装配审计） | `specFingerprint` → `assemblyHash`，只比对、不恢复 |

已接线细节：

- `SECTIONS` 由 `server/prompt-sections.ts` 的 `SECTION_TEXT` 注册（当前 `docs` / `agent`）；共享段由 `server/shared-sections.ts` 启动时注册进同一张表。
- `resolveAgentSpec` 已映射 `sections` / `sectionTexts`，`parseCard` / `serializeCard` 也认这两个字段。
- `createAssemblySession` 在 live / dry-run 都挂 `createSpecSectionsApplier(sectionTable)`；live 额外挂注入器。
- `specLoaderOptions` 已透传 `extraFactories`，段表能进 loader。

仍未从 CARD frontmatter 解析的只有 `systemPrompt` / `excludeTools` / `customTools` / `extensions`（见 §4）。

## 3. 提示词段机制

内置段由 pi 在 `dist/core/system-prompt.js` 拼出来，顺序固定：`preamble`（无标签）、`tools`、`rules`、`docs`、`addendum`、`project_context`、`skills`、`cwd`，然后是自定义段。

四条必须记住的语义：

1. **自定义段在内置段之后赋值**（`system-prompt.js:110`），所以同名即覆盖。`sections.docs = "…"` 会顶掉 pi 的文档指针，且**留在原位置**（JS 对象重复赋值不改键序）——这决定了前端不能自己拼段。
2. **空串删不掉段**：`if (content)` 跳过空值，内置 `docs` 已经赋过值，所以 `sections.docs = ""` 等于没写。真要「删掉且不替换」只能整份替换 `systemPrompt`（`systemPromptOverride` / `forceSystemPrompt`），代价是 `<tools>` `<rules>` 一起没了 —— 明确不做。
3. **段是「声明期望状态」，不是「注入事件」**。`diffSystemPromptSections` 是 pi 内部行为：它拿 transcript 里模型当前的段，和这一轮的期望段比对，变了才生成 patch；没变连 system message 都不发。扩展从来没控制过「发不发」。
4. **写一次 ≠ 一次性生效**。`emitBeforeAgentStart` 每轮从 base 复制一份 options（`runner.js:1122`），这一轮没写 = 这个段不存在 = `patch[name] = null`，下一轮就把文本**改回 pi 的原文**。所以声明必须每轮都发生；能稳定的是**输出**，不是「跑了几次」。

### 3.1 价格：段变化 = 缓存从 token 0 重投影

`supportsMidConvoSystemMessages` 默认 `false`（`docs/models-configuration.md:132`），`/root/.pi/agent/models-store.json` 没有覆盖 → 段一变，补丁被折进头部，整份 leading system message 重投影：system + tools + 历史前缀全部 miss。只有显式开启这个能力的模型才是「追加一条、前缀不动」。

所以不是「不能变」，而是「变要付一次全量重投影」。这把段分成三类，**按段定策略**，不要一刀切：

| 类别 | 例子 | 策略 |
|---|---|---|
| 身份 / 环境 | `docs`、`agent`、worktree 绑定 | 冻结：建会话时算一次，之后每轮写回同一份常量 |
| 条件出现 | 只读工作区才有的段、领了任务才有的 `task` 段 | 条件不变 → 不产生 patch；翻转时才 miss 一次 |
| 真·逐轮 | 进度、临时状态、当前 worktree 状态 | 不进系统提示词，走尾部 custom message |

### 3.2 不变量：同一个 session，每 run 的组装结果逐字节相同

这是唯一需要守住的东西，也是 `createSpecSectionsApplier` 存在的原因：

- 渲染（含 `facts`）只做一次，结果 `Object.freeze`；
- 每轮只是 `target[name] = frozen[name]`，纯赋值，不读盘、不查注册表、不看时间；
- 段渲染函数**禁止**读会变的东西（`Date.now()`、worktree 注册表、UI 状态）；`facts` 只在建表时取一次；
- 动态段必须在 `SECTIONS` 里显式标注理由，默认路径是冻结表。

断言方式：同一份冻结表连写两轮，`diffSystemPromptSections` 必须返回 `undefined`（见 §6）。

`docs` 段本身约 1185 字符 / 350–450 tokens，每轮都在。它只对「改 pi 本体 / 写扩展 / 配 provider」有用；对业务改动是恒定的噪声。

## 4. CARD ↔ spec 字段对照

| CARD 字段 | spec 字段 | 落到哪 | 状态 |
|---|---|---|---|
| `tools` | `tools` | `createAgentSession({ tools })` allowlist | 已接线 |
| — | `excludeTools` | allowlist 减法（环境限制，非岗位选择） | 装配已支持；CARD 不是字段 |
| — | `customTools` | `createAgentSession({ customTools })`；`null` = 现状全开 | CARD 不是字段；4 个可选工具当前恒开 |
| `skills` | `skills` | `additionalSkillPaths`（按 `id@sha256` 钉版本） | 已接线 |
| 正文 | `prompt` | `appendSystemPrompt[0]` → `<addendum>` | 已接线 |
| — | `systemPrompt` | 整份替换（`systemPromptOverride`） | 未实现；CARD 不是字段 |
| **`sections`** | **`sections`** | **`systemPromptOptions.sections`（同名覆盖）** | **已接线** |
| — | `extensions` | `extensionFactories` | 未实现；CARD 不是字段（codemode 由会话 mode 控制） |
| `model` | `model` | `createAgentSession({ model })` | 已接线 |
| `thinking` | `thinking` | `createAgentSession({ thinkingLevel })` | 已接线 |

`specFingerprint` 覆盖会影响行为的字段（含 `sections` 名单与技能内容 sha），不含 `description` / `appliesTo` / `status` 这类编排字段。指纹只比对、不恢复：改了提示词应该报「装配变了」，不该悄悄把旧配置写回卡里。

## 5. 设计：`docs` / `agent` 段进 spec

### 5.1 默认保持 pi 基线

- CARD 加 `sections?: string[]`，默认 `[]`。
- `[]` = 一个段都不覆盖 → 内置 `<docs>` 原样留着。**改 pi harness 的会话（没接 CARD / 用环境卡）不需要改任何东西。**
- 只有 CARD 明确写了 `sections: [docs]` 才换成 turn-pi 自己的文本；这是唯一触发路径。

### 5.2 段文本住在代码里

`server/prompt-sections.ts` 里放**纯常量**（无 I/O，除了模块加载时判一次 pi 文档目录在不在），`agent-spec.ts` 把它们包成 `SECTIONS` 的渲染函数：

| 段名 | 内容 | 作用 |
|---|---|---|
| `docs` | turn-pi 自己的文档地图：`docs/` 里每份文档管什么、代码在哪、`check:*` 是什么；pi 文档指针降级成最后一行 | 覆盖内置 pi 文档指针 |
| `agent` | 这个 agent 在网页里怎么被使用：轨迹、文件卡、Git tab、服务端压缩、凭据租约、cwd（刻意不复述工具语义） | 新增独立段 |

`worktree` **不在**这张表里：它由会话事实注入，注册进 `SECTIONS` 会让 CARD 以为可以选。`SESSION_FACT_SECTIONS = ['worktree']` 把它挡住——CARD 写了直接报错。

CARD 默认**只写名字，不带文本**。理由：文本进 CARD 就是 10 张卡 10 份副本，一定漂移；要全局复用就注册新段，宁可多一个键。

需要岗位专属文案时用卡自定义段（`sectionTexts`，见 §5.6）：正文只属于这张卡，fork 会复制，合并时可选择是否并回父模板。`specProblems` 的判定因此变成「注册表里有，或者卡里带非空正文」；两样都没有才报错。

`docs` / `agent` 默认只在声明时启用，所以文本可以放心写成 turn-pi 专用的；按 §3.2 的不变量，它们必须是**纯常量**（不读任何逐 run 事实）。

### 5.3 生效路径

```
CARD.sections → resolveAgentSpec → spec.sections
             → specSections(spec, facts)          // 建会话时渲染一次（静态段，facts 不用）
             + worktreeSections(cwd)              // 会话事实段（不在 CARD 里）
             → createSpecSectionsApplier(table)   // 冻结表，每轮原样写回 systemPromptOptions.sections
             → extraFactories                     // createAssemblySession 统一挂 applier
```

`createAssemblySession` 统一把 `createSpecSectionsApplier(sectionTable)` 追加进 `extraFactories`；live 的 `Session.init` 再额外传注入器，`previewAgent` 不挂监听器。`previewAgent` 在 `setActiveToolsByName` 之后把同一份冻结表写进 dry-run 的 base options、用 `session.systemPrompt` 重算一次全文（见 §5.4）。挂同一个 applier 是为了"装配路径只有一条"。

### 5.4 预览能看到什么

约束：pi 没有公开的 renderer。包的 `exports` 只有 `.` 和 `./rpc-entry`，`buildSystemPrompt` 没有导出；`emitBeforeAgentStart` 需要 `BuildSystemPromptOptions`，而 dry-run 会话里 `session_start` / `resources_discover` 都不触发，`ctx.getSystemPromptOptions()` 拿不到东西（已实测）。所以 dry-run 的 `session.systemPrompt` 天然不含扩展在 run 里注入的段 —— 页面上「选了 `docs`」而「全文还是 pi 文档」就这么来的。

现在的做法：dry-run 建完会话、`setActiveToolsByName` 之后，把同一份冻结表 `Object.assign` 进会话内部的 `_baseSystemPromptOptions.sections`，再读公开 getter `session.systemPrompt`（内部就是 `buildSystemPrompt`）。得到的是 pi 自己渲染的合并结果：

- 同名段**原位覆盖**（`<docs>` 留在原来的位置，不挪到末尾）；
- 新段（`agent`）追加在内置段之后，与 `buildSystemPromptSections` 里「custom sections 最后赋值」的顺序一致。

这和真会话在 `before_agent_start` 里写 `systemPromptOptions.sections` 之后的渲染，是同一个函数、同一份段表 —— 唯一的差别是写入时机（预览写在 base options，运行时写进每轮复制出来的 options）。

代价：读了 pi 的一个内部字段 `_baseSystemPromptOptions`。SDK 改了形状时自动退回旧行为（`system` 不含段）并加一条 warning，不装作已合并；pi 在 `package.json` 里是精确版本，升级时先跑 `check:agent-spec`。

`AgentPreview` 仍然返回 `sections: { name: string; text: string }[]`（同一份冻结表），AgentsView 在 `system` 下面单独一块列段文本（方便 diff），并标注「已合并进全文」。

- 备选 **B**（仍不做）：绝对路径 `import` pi 的 `dist/core/system-prompt.js` 拿 `buildSystemPrompt` 自己渲染。现在不需要——会话 getter 已经调的是同一个渲染器。
- 仍然拒绝：前端自己拼 `<tag>\n文本\n</tag>` 和顺序。覆盖段留在原位置，前端拼只能追加到末尾，必然与运行时不同 —— 又是一次「拼两遍」。

### 5.5 段的边界：能覆盖什么、不能覆盖什么

| | `docs` | `agent` |
|---|---|---|
| pi 有内置段吗 | 有（`<docs>`） | 没有 |
| 写入后的位置 | 原位替换，不挪位置 | 追加在内置段之后 |
| 按卡可配的 | 选不选它（CARD `sections`） | 选不选它 |
| 文本来源 | `server/prompt-sections.ts` 里的一份常量 | 同左 |

两条硬边界（不是实现偷懒，是 pi 的渲染语义）：

- **段文本是全局的**。CARD 只带段名不带正文（§5.2 的反漂移约束），所以所有勾了 `docs` 的卡拿到的是同一份文本。想「A 卡用完整文档地图、B 卡只留一句话」需要另加一个 spec 字段来选渲染器（例如 `docs: full|brief`），当前不做。
- **删不掉内置 `<docs>`**。`buildSystemPromptSections` 在非 `customPrompt` 分支里无条件写 `promptSections.docs`；自定义段只是「同名赋值」，`''` 和纯空白都会被 `if (content)` 跳过，等于没写（实测 `sections: { docs: '' }` 仍然是 pi 原文）。要彻底没有 `<docs>`，只有 `customPrompt` / `forceSystemPrompt` 整份替换——代价是 `<tools>` / `<rules>` 一起丢——或者等 pi 上游提供「删除内置段」的语义。
- **首句 `preamble` 不可覆盖**。`preamble` 是 SDK 保留段名，写进 `sections` 直接抛 `Invalid system prompt section name: preamble`；`You are a coding assistant running inside pi…` 这句只能随整份替换一起换。`AgentSpec.systemPrompt` 字段是为整份替换预留的，但 CARD 还没有对应字段，`specLoaderOptions` 也没透传 `systemPromptOverride`；目前恒为 `null`。

## 5.6 卡自定义段：`sectionTexts`

Agent 页的「提示词段」允许新增段名 + 正文，存在 CARD frontmatter 的 `sectionTexts` 里：

```yaml
sections: [docs, product-facts]
sectionTexts:
  product-facts: |-
    这个岗位只认已记录的口径。
    拿不准时先列出两种解释，再问主脑。
```

规则：

- 段名仍受 SDK 约束（`^[a-z][a-z0-9_-]*$`，`preamble` 保留），`worktree` 不能由卡提供正文。
- 卡正文**优先于**同名注册段；没写正文的名字才回落到 `SECTIONS`。
- 正文和注册段一样在建会话时渲染一次、之后每轮原样写回。它进 `specFingerprint`，改一句话 = 装配变了。
- 空正文等于没写：`specSections` 不会产出空块，`specProblems` 会把它当未注册段报出来。
- 代价是放弃了「一份文本全局维护」：只在确实需要岗位专属口径时用，通用文案仍应注册成段。
- 序列化用 YAML 块标量 `|-4`（显式缩进指示器），保证正文里的空行、`---`、行首缩进都能原样往返。

## 5.7 共享段：全局一份，卡里只勾选

共享段是卡自定义段的另一极：**定义一次，所有勾选它的卡共用**。存在
`<runtime>/prompt-sections.json`（`{ version: 1, sections: { name: text } }`），由
`server/shared-sections.ts` 管理，启动时注册进 `SECTIONS`，所以预览和真会话走同一张表。

- Agent 页的「共享段管理」弹窗负责新增 / 编辑 / 删除；提示词段列表里只勾选和预览，正文不可就地编辑。
- 段名不能占用内置段（`docs` / `agent`）、`worktree`、`preamble`；正文 1–20000 字符，最多 50 段。
- 改共享段正文会同时改变所有勾选它的卡：`specFingerprint` 因 `SECTIONS` 文本变化而变，预览缓存键也带段文本。
- 还有卡在用共享段时禁止删除（服务端 409 并列出卡 id）；先在那些卡里取消勾选。
- 卡自定义段可「升级为共享」：正文搬到全局、CARD 的 `sectionTexts` 删掉、`sections` 保留名字。写入顺序是先共享段再改 CARD，CARD 失败会回滚共享段；成功之后只能到共享段管理里改。

## 6. 验收与检查脚本

`scripts/check-agent-spec.mjs`（`npm run check:agent-spec`）现在 64 项离线和 4 项逐字节断言；共享段的落盘 / 名字边界在 `scripts/check-shared-sections.mjs`（`npm run check:shared-sections`）。相关的是这几组：

1. **默认不动**：`sections: []` 的 spec → applier 冻结表为空、不注册钩子 → 装配出的提示词与改动前逐字节相同（含 `<docs>`）。
2. **声明即覆盖**：`sections: [docs]` → `specSections()` 的文本等于注册表文本；`sections.docs` 与内置文本不同、与注册表逐字节相同。
3. **空串语义**：注册表返回空白 → 不入表（`specSections` 不写空串），因此不会误删内置段。
4. **指纹**：改 CARD 的 `sections` 名单 → 指纹变；改 `description` → 不变。
5. **不变量**（§3.2）：同一份冻结表连写两轮 → `diffSystemPromptSections` 返回 `undefined`。真实 `docs` 段和合成段各断言一遍。

段文本进指纹这条也已经在断言里：改 `prompt-sections.ts` 里的一句话 → 指纹变，所有会话报「装配变了」（这是想要的：换的是 agent 本身）。

`scripts/check-assembly.mjs`（真会话，关 MCP）：用 `Session.create` 建真会话，和 `specLoaderOptions` 直接建的 dry-run 会话比较 `systemPrompt` 逐字节。当前 fixture 不声明段，所以这条钉的是 **prompt + 技能 + codemode 的基线**；段的合并由 `check:agent-spec` 的预览侧断言覆盖。

预览侧的合并也在 `check:agent-spec` 里钉住（5 项）：`docs` 原位覆盖、全文不再出现 pi 文档指针、`agent` 追加、顺序（`docs` 在 `<cwd>` 前、`agent` 在 `<cwd>` 后）、冻结段表仍然单独返回。

## 7. worktree 段迁移

迁移前：`createWorktreeGuidanceExtension` 在 `before_agent_start` 里返回 `{ systemPrompt }`，SDK 直接写 `currentOptions.forceSystemPrompt`（`runner.js:1147`）→ **整份强制替换**，靠 `WORKTREE_PROMPT_MARKER` 去重。结构上退化了：没有独立段、不享受 diff、每轮读 `event.systemPrompt`（**会触发整份 prompt 渲染**）再拼字符串，也看不见 spec 的世界（预览/指纹/fork 都不认它）。

迁移后：`server/worktree-guidance.ts` 导出 `worktreeSections(cwd, mode)`，返回 `{}` 或 `{ worktree: buildWorktreePrompt(...) }`；`engine/session.ts` 把它并进段表交给同一个 applier。`forceSystemPrompt` 返回值和 marker 去重都删了（marker 保留为段首句，检查脚本还用它断言）。

段名 `worktree`，渲染函数就是 `buildWorktreePrompt`。

**为什么当初没进段（留档）**：`agent-spec.ts:53` 那句注释是唯一留下的理由——「空表 + 未知名字直接报错，好过留一段谁都说不清是否生效的文本」。当时 sections 链没接线，注册进去文本也送不达 prompt；加上注入条件是逐 run 的会话事实（cwd 可能在 `init` 后被改写）、还需要幂等去重，扩展改 `systemPrompt` 是当时唯一能真送达的路。`SpecFacts` 里预留的 `worktreePath / branch / baseRef` 说明后来已经打算搬（那是推断，不是记录：git 只有一个 squash commit，没有逐文件历史）。现在可以搬的依据是 §3.2：cwd 在 `Session.init` 里就定稿了，不需要逐 run 重算。

归类（§3.1 的表）：**「条件出现」+ 「身份/环境」**——普通会话没有这个段；worktree 会话内它是冻结的。

四件事：

1. **判定与渲染都在建会话时**，不是首个 run。`Session.init` 在 `server/engine/session.ts` 已经把 cwd 定稿（`sessionManager.getCwd()`），之后才建 loader，所以 `worktreeForCwd(this.cwd)` 在那一刻就是最终值。把 `cwd: () => this.cwd` 的函数式写法收掉，直接用值。
2. **worktree 状态变化不反映进段**。worktree 被删、状态从 `ready` 变成 `missing`，段文本不变（它描述的是「你将在这个检出里工作」，中途改会让模型前后矛盾）。需要提醒时发尾部 custom message，不改段——一次 miss 换不来这点信息。
3. **指纹不吃会话事实**。`specFingerprint` 只看 CARD 声明的段**名**和它们的文本；worktree 段不在 `spec.sections` 里，既不参与指纹也不参与段文本 hash。
4. **策略仍是会话事实**。`worktreeNotes` 的 `auto|off` 不进 spec；`worktreeSections` 接 mode 参数，`off` 时返回 `{}` → 段不存在 → 零成本。

`scripts/check-worktree-guidance.mjs` 已改：`buildWorktreePrompt` 的纯函数断言不动；marker 那条改成"段首句"断言；新增「真 worktree 产出一个段」「两轮写回逐字节相同」「off / 普通会话不产出段」「CARD 写 worktree 报错」（28 项）。

## 8. 改动清单

| 文件 | 改动 |
|---|---|
| `server/prompt-sections.ts` | 新建：`docs` / `agent` 段文本（纯常量）；头部说明卡自定义段 / 共享段的边界 |
| `server/shared-sections.ts` | 共享段读写（`prompt-sections.json`）、启动注册、名字 / 正文校验 |
| `server/agent-spec.ts` | 注册 `SECTIONS`；`SESSION_FACT_SECTIONS`；`resolveAgentSpec` 映射 `sections` / `sectionTexts`；指纹并入段文本 hash |
| `server/agent-types.ts` | `AgentCard.sections?` / `sectionTexts?` |
| `server/agent-cards.ts` | `parseCard` / `serializeCard` / `normalizeForWrite`、`mergeDiff` / `mergeApply` 加 `sections` / `sectionTexts` |
| `server/agent-assembly.ts` | live / dry-run 共用装配；统一挂 `createSpecSectionsApplier` |
| `server/agents.ts` | `previewAgent` 走 `agent-assembly`，返回合并后的 `system` 与冻结段表 |
| `server/index.ts` | `GET /api/agents` 返回 `promptSections`（内置名单）+ `sharedSections`；共享段增删改 / 升级路由 |
| `server/engine/session.ts` | `Session.init` 走 `resolveAssembly` / `createAssemblySession`；段表并入 worktree 段 |
| `web/src/lib/types.ts` | `AgentSummary.sections?`、`AgentPreview.sections` |
| `web/src/components/AgentsView.tsx` | 段多选 + 预览里的段文本面板 |
| `server/worktree-guidance.ts` | `worktreeSections()` 取代扩展；删 `forceSystemPrompt` 路径 |
| `docs/agent-templates.md` | CARD 字段表补 `sections` |
| `scripts/check-agent-spec.mjs` / `check-worktree-guidance.mjs` | 见 §6 / §7 |

## 9. 不做

- 不做整份 `systemPrompt` 替换（会连 `<tools>` / `<rules>` 一起丢掉）。
- 不让 CARD 自带段文本（10 份副本必然漂移）。
- 不把每 run 变化的内容放进段（整份重投影）；worktree 状态变化也不反射进段（见 §7 第 2 条）。
- 不做「用段关掉 `<tools>` / `<rules>`」的开关：那不是覆盖，是拆提示词结构。
- 第一版不深引 pi 内部 renderer（§5.4 备选 B 只是留档）。
- 不动 `mainAgent` 与 hub 的派活逻辑：本文只改提示词的装载位置。
- 不为了「只跑一次」而把段文本拼进 `appendSystemPrompt`：位置错、删不掉内置 `<docs>`。
