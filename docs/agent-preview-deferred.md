# Agent 预览：三个已知问题（两个搁置，一个已决定）

> 状态：**两个搁置，一个已决定**（2026-11-22）。只记录，不修。
> 范围：`previewAgent` 的缓存键、事实假设 `assumed`、预览 `cwd`。
> 相关：`server/agents.ts`、`server/capabilities.ts`、`server/agent-types.ts`、`docs/agent-templates.md` §4、`docs/agent-spec.md` §5.4。

| # | 问题 | 状态 |
|---|---|---|
| 1 | 预览缓存键不完整 | 搁置 |
| 2 | `assumed` 有计算、没有出口 | 搁置 |
| 3 | 预览 `cwd` 用服务端默认值 | 已决定：保持默认，不修 |

---

## 1. 预览缓存键不完整（搁置）

**位置**：`server/agents.ts` 的 `previewAgent`，`previewCache` + `createHash('sha256')` 那段。

**现状**：`previewAgent` 用一份 JSON 的 SHA-256 作为 key，命中就直接返回上次的 `AgentPreview`，不再建 dry-run 会话。key 已覆盖 `prompt / tools / skills / sections / sectionTexts / 段正文 / codemode / asTask / mcp / excludeTools / kind / model / skillPaths / skillTrust`。

**缺口**：

- **`id` 没有始终进 key**：只有 `domain` / `variant` 通过 `memoryAgentId` 带上了 id；`base` / `orchestrator` 的 id 不参与。两张只有 id 不同的 base 卡会命中同一份预览，第二次返回第一次的 `preview.id`。
- **`thinking` 没有进 key**：同一张卡 high → low，第二次仍然返回 high 的预览。当前 UI 没直接用 `preview.thinking`，所以暂时不显眼。
- **工具注册表状态没有进 key**：key 不看 `cachedToolSpecs()`。安装扩展 / 工具发现刷新后，同一张卡可能继续命中旧工具集。
- **没有 TTL / 主动失效**：只有 `previewCache.size > 16` 时整表清空；`degraded` 结果也会被缓存，一次临时失败可能在缓存里留很久。

**影响**：`preview.id` / `preview.thinking` 的 API 语义会错；更实际的是扩展工具变化后预览可能过期。

**修法（未做）**：key 补 `id`、`thinking`、工具注册表指纹/版本；`discoverToolSpecs()` 成功后清缓存；不缓存 `degraded`。或者直接去掉缓存，预览只在编辑时防抖请求。

**为什么先搁置**：当前 UI 不依赖 `preview.id` / `preview.thinking`，工具注册表变化也不频繁；等出现“预览工具集和实际不一致”或 UI 开始用这些字段再修。

---

## 2. `assumed` 有计算、没有出口（搁置）

**位置**：`server/capabilities.ts` 的 `CapabilityResult.assumed`，以及 `server/agents.ts` 返回的 `AgentPreview`。

**现状**：`resolveCapabilities` 把工具结果分成三类：

- `tools`：最终保留；
- `omitted`：事实明确，工具被摘掉；
- `assumed`：事实未知，工具**按假设保留**，并记录假设原因。

filter 规则的 `drop()` 返回 `null` 时，工具会留在 `tools`，同时往 `assumed` 里塞一条：

```ts
const drop = rule.drop(facts);
if (drop === true) omitted.push({ name, reason: rule.reason });
else {
  next.push(name);
  if (drop === null) assumed.push({ name, reason: rule.reason });
}
```

预览传的是未知事实：

```ts
facts: { readonly: null, mcpEnabled: null, ... }
```

所以写工具会进 `assumed`（`readonly`），MCP namespace 也会进 `assumed`（`mcp-off`；`tagsKnown: false` 时还会再命中 `readonly`，同一个工具可能出现两条）。

**问题**：`AgentPreview` 只有 `omitted`，没有 `assumed`（`server/agent-types.ts`）；`previewAgent` 返回对象时也没带它。页面只能看到：

```
生效 4 个 · 卡选定 5 个 · 未生效 0 个
```

中间那个 MCP namespace 既不在生效列表，也不在未生效列表，只能靠顶部 warning 猜。

**修法（未做）**：`AgentPreview` 增加 `assumed`，UI 单独显示“按假设保留（未确认）”；或者预览里直接把 MCP 标成 `not-connected` 进 `omitted`，不要让它悬空。

**为什么先搁置**：这是展示层的完整性问题，不影响 live 会话；当前 warning 已经提示 MCP 未计入 schema/token。

---

## 3. 预览 `cwd` 用服务端默认值（已决定，不修）

**位置**：`server/agents.ts` 的 `previewAgent`。

**现状**：预览固定传 `cwd: process.cwd()`；live 会话用工作区 / worktree 的 cwd。两边 `<cwd>` 段因此天然不同。

**决定**：**不修**。预览没有工作区上下文，按真实工作区伪造反而是假精确；固定用服务端默认值，UI 不提供 cwd 选择。

**已同步**：

- `server/agents.ts` 注释写明“预览没有工作区上下文，cwd 固定用服务端默认值”。
- `server/agent-types.ts` 的 `PreviewFacts` 注释写明 cwd 不做开关。
- `docs/agent-templates.md` §4 与 `docs/refactor-architecture.md` §3.2 已按这个口径写明。
