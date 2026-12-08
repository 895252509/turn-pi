# 工具调用拦截策略（配置页 + 规则引擎）设计稿

> 状态：**设计稿，未拍板、未实施**（2026-12-08）。
> 灵感来源：worktree 收尸讨论稿 §2 的运行时闸门（`docs/superpowers/specs/2026-12-08-worktree-cleanup-discussion.md`）。
> 那份里闸门规则是硬编码在 `server/engine/gates.ts` 的两条；本文讨论把它变成**用户在页面上配的规则**。

---

## 0. 结论先行

**可行，而且落点已经存在** —— 不是"要新写扩展"，是我们**已经有那个钩子**：

```ts
// server/engine/session.ts:646
const gates = createToolGates({ awaitingDecision: ..., cwd: () => self.cwd });
pi.on('tool_call', gates.toolCall);   // 现有两条硬规则就在这里
```

但**实现路径和"写扩展文件"的直觉不一样**，见 §1.2。另外有三个真正决定成败的难点（正则匹配什么、
ReDoS、死规则），见 §3。

| 判断 | 说明 |
|---|---|
| 机制 | ✅ `tool_call` 能拦、能改参数（文档 `extensions.md:969`） |
| 落点 | ✅ 已有 `pi.on('tool_call', ...)` 注入点 |
| 磁盘扩展文件 | ❌ 走不通（SDK 会话不自动发现），但不需要它 |
| 配置页 | ✅ 成本很低，`JobSettings.tsx` 是现成模板 |
| 是不是安全边界 | ❌ **不是**，定位同 worktree 闸门：把"顺手做"变成"必须故意做" |

---

## 1. 机制确认（带坐标）

### 1.1 pi 的 `tool_call` 能力

`docs/extensions.md` §Tool Events：

- **能拦**：返回 `{ block: true, reason?, terminate? }`；`reason` 作为工具结果回到模型 ——
  **这是唯一能"教模型正确做法"的通道**，也是本方案的主要价值来源。
- **能改**：`event.input` 可变。文档原话「Mutations to `event.input` affect the actual tool execution」
  「Later `tool_call` handlers see mutations made by earlier handlers」。
- 并行模式下：同一条 assistant 消息的兄弟工具调用是**顺序 preflight、并发执行**；
  `tool_call` **不保证**看到兄弟的结果。
- 另有 `tool_result` 中间件（可改结果、链式）→ 将来做"输出脱敏"用同一机制。

### 1.2 磁盘扩展文件走不通（但不用它）

扩展自动发现（`~/.pi/agent/extensions/*.ts`、`.pi/extensions/`）是 **CLI 的能力**。本仓走 SDK 内嵌：

```ts
// server/session-config.ts:91 注释原文
// codemode 是 CLI 的内置扩展，SDK 会话不会自动带上（docs/sdk.md:116），得自己注册。
extensionFactories: [...(options.extraFactories ?? []), createCodemodeExtension({ mode: 'on' }), ...]
```

实测 `/root/.pi/agent/` 只有 `auth.json` / `bin` / `mcp-auth.json` / `models-store.json` —— 丢 `.ts` 进去不会生效。

**但这不是损失**：SDK 路径下"扩展"就是一个工厂函数（`createCodemodeExtension` / `createMcpExtension` 皆然），
策略引擎做成一个 in-process 工厂即可。附带两个好处：

1. **改配置立刻生效**（读内存 + mtime），不用 reload 会话；
2. 不用处理扩展加载顺序与信任（project-local 扩展要 project trusted 才加载）。

---

## 2. 架构

```
web/src/components/ToolPolicySettings.tsx   规则表 + 试跑框（照 JobSettings.tsx 的 fields 模式）
        │ POST /api/tool-policy/save
        ▼
runtime/tool-policy.json                    规则数组（存储先例：server/preview/proxy-config.ts）
        │ 读内存 + mtime 失效
        ▼
server/tool-policy.ts                       evaluatePolicy(event, ctx) → match | undefined   ← 纯函数
        │
        ▼
server/engine/gates.ts  toolCall            ① 内置硬规则（不可配置、不可关闭）
                                            ② 策略规则（本方案）
        │ 命中即写
        ▼
runtime/tool-audit.jsonl                    命中记录（先例：credential-audit / search-audit）
```

四层各一件事：**页面只写规则、判定只吃事实、闸门只管顺序、审计只管留痕**。

---

## 3. 三个决定成败的难点

### 3.1 「一条正则匹配整个工具调用」是错的抽象

`bash` 有一个 `command` 字符串，正则天然合适；但其它工具的关键字段完全不同：

| 工具 | 关键字段 | 正则适合吗 |
|---|---|---|
| `bash` | `input.command` | ✅ 最适合 |
| `read` / `write` / `edit` | `input.path` | ⚠️ 该匹配路径，不是整个 JSON |
| `codemode` | `input.code`（任意 JS） | ❌ 只能碰运气 |
| MCP / 自定义工具 | schema 各不相同 | ⚠️ 需要逐工具声明字段 |

所以规则形状必须是 **工具 + 字段 + 正则 + 动作**，而不是「一条正则扫全局」：

```ts
interface PolicyRule {
  id: string;                       // 稳定 id，审计引用它
  tool: string | '*';               // 'bash' | 'codemode' | 具体工具名 | '*'
  field: string;                    // 'command' | 'path' | 'code' | '*'（序列化成 JSON 再匹配）
  pattern: string;                  // 正则源文本
  action: 'block' | 'rewrite' | 'warn' | 'log';
  reason?: string;                  // block/warn 时回给模型的文案（必须说"该怎么做"）
  rewrite?: unknown;                // action='rewrite' 时的新 input（只替换声明的字段）
  enabled: boolean;
  scope?: { agentId?: string; workspaceId?: string };   // 不写 = 全局
}
```

**匹配前必须规范化**，否则一条规则能被空格和大小写打穿：

- 多行命令 → `s` 标志（`.` 要能跨行）；
- 大小写不敏感默认开（`i`）；
- 可选 `normalize`：去引号、合并空白（`rm  -rf` 也算）。

**匹配顺序**：内置硬规则先跑；策略规则「第一条命中即止」；`log` 动作可以多命中。

### 3.2 ReDoS —— 比"模型绕过"现实得多的风险

Node 的**同步正则回溯不可中断**。用户在页面写一条灾难性正则（嵌套量词），就能把整个 server 卡死 ——
而且这个页面是给用户用的，不是只给维护者看。必须的防护：

1. 保存时校验：`new RegExp(pattern)` 失败 → 拒绝保存（见 §3.3）；
2. 保存时**试跑**：用一个样例串跑一次，记录耗时；超过阈值（如 50ms）给警告但允许保存（用户要负责）；
3. 限制 `pattern` 长度（如 ≤ 512）与规则条数（如 ≤ 50）；
4. 运行时：整体超时保护 + 单条异常即跳过并记 `policy-error`（**一条坏规则不能拖垮一条工具调用**）。

### 3.3 死规则必须"存不进去"

一条静默不匹配的规则是最糟的：用户以为挡住了，实际一条都没挡过。所以：

- `new RegExp()` 失败 → **保存时**报错，不是运行时静默跳过；
- 页面显示「最近 24h 命中 N 次」，**0 次的规则要标灰**；
- 提供「试跑」输入框：粘一条命令，立刻看到命中哪条规则、什么动作。

> 这三条不是加分项。配置页面的失败模式是"看起来在防，其实没防"，比没有页面更危险。

---

## 4. 定位（必须写死，和 worktree 闸门同一结论）

正则闸门**不是安全边界**。绕过方式随手可列：

| 绕过 | 说明 |
|---|---|
| `codemode` 的 `child_process` | 完全不经过 `bash` 工具的命令串 |
| 脚本文件 / `eval(atob(...))` | 正则看到的只是"调用了 codemode" |
| 等价命令 | `rm -r -f /`、`find … -delete`、`python -c "shutil.rmtree"` |
| MCP server 内部行为 | 它的 input schema 由第三方决定 |
| 模型换措辞 | 拦截文案能教，但教不住 |

它的价值只有三条（同 worktree 讨论稿 §2.4）：

1. 把「顺手做」变成「必须故意做」；
2. 拦截文案把模型引到正确工具 / 正确做法；
3. 命中留痕，事后可追责。

真边界仍然是 `docs/roadmap.md:19` 的 ①B-1（uid / mount 隔离）——「worktree 只是默认工作目录，不是边界」
这句话对本文同样成立：**策略只是默认策略，不是边界**。

---

## 5. 两条设计原则（建议直接写进代码注释）

### 5.1 策略只能收紧，不能放宽

规则**不能**让只读工作区获得写工具 —— 那是 `WRITE_TOOLS` / `readonlyWorkspace()` 过滤器的职责
（`server/workspaces.ts`、`server/tools.ts` 的 `tags` 判定）。否则配置页面就成了**权限后门**：
一条 `action:'rewrite'` 把 `readonly:true` 改掉，整套只读保证就废了。

具体：`rewrite` 只允许**替换声明字段的值**，不允许增删工具、不允许改 `facts`。

### 5.2 内置硬规则不可被配置关掉

worktree 那三条（讨论稿 §2.3）属于"平台纪律"，不是"用户偏好"：

- `git worktree remove` / `prune` → 指向 `worktree_remove`；
- `rm -rf` 命中 `runtime/worktrees/` → 同上；
- `hub_ask` 之后不许动手（已有）；
- worktree 里装共享依赖（已有，`worktrees.ts:432`）。

页面上这些**不显示**（或只读显示 + 标注"内置"），避免用户把它们关掉。

---

## 6. 与 worktree 闸门的关系（落地顺序的关键）

| 步 | 内容 | 依赖 | 验收 |
|---|---|---|---|
| 1 | 先做 worktree 那三条**内置硬规则**（`gates.ts` 硬编码，无配置） | — | 单元断言：命中命令被 block、`reason` 含工具名 |
| 2 | `server/tool-policy.ts`（`evaluatePolicy` 纯函数）+ fixture 门禁 | — | 新 `check-tool-policy.mjs`（照 `check-worktree-tools` 的临时 `PI_RUNTIME_DIR` 套路） |
| 3 | `runtime/tool-policy.json` + `POST /api/tool-policy/{list,save,test}` | 2 | 保存校验：非法正则 400；试跑返回命中详情 |
| 4 | `ToolPolicySettings.tsx`（挂进 `SettingsDialog`）+ 审计 + 「命中 0 次标灰」 | 3 | 手跑：加一条规则 → 触发 → 页面显示命中数 |

**第 1 步单独就有价值**，而且它回答了一个前置问题：**拦截文案到底能不能改变模型行为？**
如果硬编码的三条规则跑一段时间发现模型照样绕，那配置页面做得再漂亮也是在放大一个没用的机制。
所以建议顺序不要倒。

---

## 7. 门禁

新增 `scripts/check-tool-policy.mjs`（按 `scripts/lib/gate.mjs` 的 `reportGate` 契约，
并在 `scripts/gate.mjs` 的 `REGISTRY` 登记，否则 `--all` 判 failed）。

fixture（纯函数 + 临时 `PI_RUNTIME_DIR`，不碰真实会话）：

1. `bash` + `command` 字段命中 → `{action:'block', reason}`；
2. `field:'*'` 序列化成 JSON 后匹配 → 命中；
3. 规范化：`rm  -rf` / `RM -RF` 与 `rm -rf` 同样命中；
4. 多行命令（`&&` 换行）用 `s` 标志命中；
5. `scope` 不匹配 → 不命中（别的 agent 不受影响）；
6. `enabled:false` → 不命中；
7. 坏正则**在 parse 阶段就报错**（不进运行时）；
8. ReDoS 样例串在阈值内被超时中断（不是无限挂）；
9. `rewrite` 只替换声明字段，**改不动 `facts` / 工具集**（§5.1）；
10. 内置硬规则**无法**被策略规则关闭（顺序断言）。

静态断言：`server/engine/gates.ts` 里内置规则列表不含 `'enabled'` 字段（保证不可配置关闭）。

---

## 8. 未拍板

1. **要不要 `rewrite` 动作**？它比 `block` 危险（改参数 = 平台替模型做决定），但也比一刀切拒绝实用。
   我倾向：先只做 `block` / `warn` / `log`，`rewrite` 留到有真实需求再说。
2. **规则粒度**：`tool + field + pattern` 够不够，还是要支持 `field` 的多字段组合（AND/OR）？
   我倾向不支持组合 —— 组合一旦开放，页面复杂度和测试成本翻倍。
3. **作用域**：只有 `agentId` / `workspaceId`，还是要到 `cardId` / `delivery`（班次 vs 手动会话）？
4. **规则来源**：只有管理员在页面配，还是允许仓库里放一份 `runtime/tool-policy.defaults.json`
   作为"出厂规则"（升级时不被用户改动覆盖）？
5. **审计里的敏感信息**：`tool-audit.jsonl` 现在刻意**不记参数**（`server/tool-audit.ts` 头部注释：
   「凭据工具的入参可能含敏感信息」）。策略命中要记命令原文吗？我建议**记**（否则没法追责），
   但与凭据相关的工具例外 —— 需要一条明确的例外清单。
6. **默认规则包**：上线时是否自带那三条 worktree 规则作为可见示例（而不是内置不可见）？
   与 §5.2 冲突，需要你定"平台纪律要不要对用户可见"。

---

## 9. 非目标

- ❌ 不宣称能阻止模型绕过（§4 已列清单；真边界是 roadmap ①B-1）。
- ❌ 不做通用"权限系统"（谁能调什么工具已经是 `PINNED_TOOLS` / `WRITE_TOOLS` / 卡片工具勾选的事）。
- ❌ 不做正则组合语言（AND/OR/分组条件），只做单字段单正则。
- ❌ 不引入磁盘扩展加载（§1.2 说明走不通且不需要）。
- ❌ 不改 `tool_result`（本期只用 `tool_call`；结果脱敏另案）。
