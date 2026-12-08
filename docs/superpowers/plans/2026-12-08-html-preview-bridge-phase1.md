# 实施计划：HTML 预览 + bridge + 标定（第一步）

> 依据：`docs/superpowers/specs/2026-12-08-html-preview-interactive-bridge-design.md`（已批准）
> 原则：每个任务独立可验证、可单独提交；顺序即依赖顺序。
>
> **状态：任务 1–8 全部完成（2026-12-08）。** 浏览器端到端：`npm run smoke:preview`（18 项断言）。
> 实施中的偏差：① 沙箱 iframe 子资源被浏览器记为 cross-site（Lax Cookie 不带），
> 资源通道改为预览 token 能力 URL（/preview/<pt>/…）；② render CSP 不用 'self'（对不透明源不匹配），
> 按请求 Host 显式注入 origin；③ fill_secret 明文不走 SSE（会被 redact），由面板经鉴权同源响应取密。

## 任务 1：`html` kind 端到端打通

**改什么**：让 `html`/`htm` 成为独立文件类型，不再落入纯文本。

- `server/files.ts`：
  - `FileKind` 联合类型加 `'html'`；`kindOf` 里 `html/htm` → `'html'`（从 TEXT 移出）；
  - `contentType`：`html` → `text/html; charset=utf-8`；
  - raw 通道：`html` 不 attachment（现状只拦 binary/unknown，确认即可）；
  - `readText` 的 notText 判定不受影响（源码视图仍要能读）。
- `web/src/lib/types.ts`：`FileKind` 加 `'html'`。
- `web/src/lib/fileKinds.ts`：新增 `HTML` 扩展名集合，`kindFromName` 识别；
  `isTextLike` 加入 `'html'`（源码切换与「换行」按钮依赖它）。
- 文件列表图标/标签处若有按 kind 分支的展示（`components/files/`），补 `html` 分支，
  缺省落到现有 unknown 样式即可，不强求图标。

**验收**：`stat` 一个 `.html` 文件返回 `kind:'html'`；raw URL 直接访问时浏览器
以 HTML 渲染（此阶段无 bridge、无 CSP 放宽）；右侧面板打开后行为不回归
（暂时仍走文本/未知分支也可接受，任务 3 才接入）。

## 任务 2：渲染通道（路径式端点 + 资源寻址 + 注入点）

**改什么**：解决「query 形态 URL 下相对资源无法解析」，并留好 bridge 注入位置。

- `server/files.ts` 新增**路径式** raw 端点：`/api/files/raw/<root>/<path...>`
  （与现有 query 形态并存；root 取现有根 id 语义，路径段做与 `fileStat` 相同的
  越界校验——**必须复用现有 root 解析与 realpath 防穿越逻辑，不另写一套**）。
- 新增渲染端点 `/api/files/render?root=&path=&version=`：
  - 读文件文本，注入 `<script src="/api/bridge/preview.js?token=…">` 与
    （如需）`<base>`，以 `text/html` 下发；
  - CSP 响应头：允许自身源脚本/样式/图片 + 内联样式，禁外联、禁表单外发
    （具体指令实现时定，验收见下）；
  - `?raw=1` 不注入（源码/下载语义）。
- 新文件 `server/preview/bridge.ts`（或 `web/public` 静态资产，二选一，倾向前者：
  token 生成与注入在同一处）：bridge 脚本第一版只做 `ping/pong` 回环 +
  origin/token 校验骨架，为任务 4/5 铺路。
- 路由挂载在 `server/files.ts` 现有 handler 内或 `server/index.ts`，跟随现有
  `/api/files/*` 的鉴权与错误包装。

**验收**：构造一个带同目录相对 `css`/`img` 引用的测试 HTML（放 `data/` 或临时
目录），iframe 加载渲染端点后样式与图片均正常；`view-source` 可见 bridge script 标签；
CSP 拒绝外链脚本。

## 任务 3：`HtmlPreview` 组件 + `PreviewView` 接入

**改什么**：右侧面板默认渲染 HTML，可切源码。

- 新组件 `web/src/components/previews/HtmlPreview.tsx`：
  - `<iframe>` 指向渲染端点（带 version 做缓存失效），
    `sandbox="allow-scripts allow-forms"`（**不含** `allow-same-origin`）；
  - 无 bridge 能力前就是纯渲染视图。
- `PreviewView.tsx`：
  - `kind === 'html'` 分支：默认 `HtmlPreview`，`source` 时走现有 `TextPreview`；
  - `canSource` 条件加 `html`（复用现有「预览 ⇄ 源码」按钮）。
- 样式：如需，`web/src/styles/` 下补少量 iframe 容器样式（无边框、填满）。

**验收**：打开 `.html` 文件 → 渲染显示；点「源码」→ 文本视图；点「预览」→ 回到渲染；
文件更新轮询后 iframe 带新 version 重载；markdown/svg/pdf/image 分支无回归。

## 任务 4：preview-broker（server ⇄ 面板通道）+ bridge-client

**改什么**：打通「agent 工具 → server → 用户浏览器 → iframe 内 bridge → 回传」链路。

- 新模块 `server/preview/broker.ts`：
  - 预览会话注册表：`{ previewId, chatId, sessionId, tab 标识, token }`；
    面板打开 HTML 渲染视图时通过 POST 注册（拿到 token 与 previewId），关闭时注销；
  - 命令下发：复用现有 SSE 事件流（`/api/events` 体系）推 `preview_command`；
    浏览器 POST 回 `preview_result`（带 requestId、超时清理）；
  - 每个预览会话同时只允许一个在途 agent 命令（串行队列，设计文档 §7）。
- 前端 `web/src/lib/preview/bridge-client.ts`：
  - 监听 SSE 命令 → 按 origin + token 校验 → `postMessage` 转给 iframe 内 bridge →
    收 bridge 应答 → POST 回 server；
  - 注册/注销挂在 `HtmlPreview` 组件生命周期上。
- bridge 脚本（任务 2 的骨架）实现 `ping` 往返。

**验收**：临时加一个调试工具或经现有通道手工注入：server 发出 `ping` 命令，
iframe 内 bridge 应答，结果回到 server 日志/工具结果；面板关闭后命令超时失败而非悬挂。

## 任务 5：bridge v1（snapshot + act）+ agent 工具

**改什么**：agent 获得对页面的真实 DOM 操作能力。

- bridge 脚本实现：
  - `snapshot`：可交互元素摘要列表（selector 稳定路径、tag、可见文本、rect、
    是否 disabled），限数量（如前 200 个），不做全量 dump；
  - `act`：`click / fill / scroll / focus`，按选择器执行；`fill` 用原生 value setter
    + `input`/`change` 事件（兼容 React 受控组件）；返回执行结果 + 页面标题/URL 摘要。
- `server/custom-tools.ts` 注册工具（schema 与现有工具同风格，含 promptGuidelines）：
  - `browser_snapshot(previewId?)`、`browser_click(previewId, selector)`、
    `browser_fill(previewId, selector, value)`、`browser_scroll(previewId, selector?)`；
  - `previewId` 省略时取该会话唯一打开的预览；多个时报错列出候选；
  - 工具经 `CustomToolHost` 注入的 broker 路由；无打开的预览时返回清晰错误
    （提示用户先在面板打开页面）。

**验收**：在面板打开一个带表单的测试页 → agent `browser_snapshot` 拿到元素清单 →
`browser_click`/`browser_fill` 成功改变页面状态（用测试页里的计数器/输入回显验证）。

## 任务 6：`browser_fill_secret`（密码不过模型）

**改什么**：凭证注入通道。

- `browser_fill_secret(previewId, credential, selector)`：
  - server 经 `resolveSecret` 解析明文（复用 `server/credentials.ts`，含 redact）；
  - 明文只出现在 broker → 面板 → bridge 的消息里；工具结果只回「已填入 <selector>」；
  - 检查 broker 的命令/结果日志路径不落明文（沿用 credential 审计的脱敏做法）。
- 凭据本身用现有 credential 设置界面录入，不新做 UI。

**验收**：预置一条测试 credential → 工具调用后输入框有值、工具结果与日志无明文；
凭据名不存在时报错信息不含猜测提示。

## 任务 7：标定模式 + `web-mark` 引用

**改什么**：用户点选页面元素 + 评语 → 进入会话，agent 可读。

- bridge：`mark` 模式——收到指令后进入拾取态（hover 高亮），用户点选 →
  计算稳定选择器路径 + outerHTML 摘要（截断）+ bounding rect → postMessage 回面板。
- 面板（`HtmlPreview` 工具栏）：「标定」开关；拾取到元素后弹出小输入框写评语 →
  组装 `web-mark` token 经现有 `insertDraftReference` 插入输入框。
- `web/src/lib/references/`：新增 `web-mark` 引用类型（token 编解码、label、
  解析），沿用 `file.ts` 的结构模式；composer 展示为可删除的 chip。
- server 侧：prompt 装配处把 `web-mark` 展开为可读文本
  （页面标识 + 选择器 + HTML 摘要 + 评语），与文件引用的展开方式对齐
  （`server/file-ref.ts` 一带的模式）。

**验收**：面板开标定 → 点选按钮元素 → 写评语 → 输入框出现标记 chip → 发送后
agent 收到的文本能唯一定位该元素并含评语。

## 任务 8：回归与端到端验证

- 扩展 `web/scripts/mobile-smoke.mjs` 或新增 `web/scripts/preview-smoke.mjs`
  （playwright-core + chromium，仓库已有先例）：自动打开含相对资源的 HTML →
  断言渲染、snapshot、click/fill、标定 token 生成。
- 手动清单：markdown/svg/image/pdf 预览回归；文件更新轮询；多标签页各开一个
  HTML 时 previewId 路由正确；沙箱下页面脚本无法访问 `parent.document`（测试页
  里放探测脚本验证）。
- 全部通过后才算第一步完成（verification-before-completion：跑过的命令和输出说话）。

## 风险与备忘

- **CSP 与 bridge 注入的兼容**：sandbox 不透明源里加载同源脚本可行，但 CSP 要
  放行；若 inline 注入遇阻，改为 `<script src>` 指向 server 端点（首选路径）。
- **受控组件 fill**：原生 setter + 事件序列在 React 17/18 上行为不同，测试页
  要同时覆盖普通 input 和 React 表单。
- **选择器稳定性**：第一版用「结构路径 + nth-of-type」即可，不引第三方库。
- **root 越界**：新路径式端点是攻击面，实装时对照 `fileStat` 的现有校验逐条核对。
- 提交粒度：任务 1–3 各一个 commit；4–7 各一个；8 随修复。