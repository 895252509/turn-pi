# HTML 预览 + 可交互页面桥接（bridge）设计

> 2026-12-08 · 状态：待批准
> 相关：`web/src/components/previews/`、`server/files.ts`、`server/custom-tools.ts`、`server/credentials.ts`

## 意图与背景

右侧面板目前把 `html`/`htm` 当纯文本显示源码（`web/src/lib/fileKinds.ts` 的 TEXT 集合），
agent 生成的 HTML 报告、以及部署到容器里的 web 应用，都无法在面板里以渲染形态查看，
更谈不上交互。目标分两层：

1. **看得见**：HTML 文件在右侧以渲染形态预览（可切回源码），和现有 markdown/svg 的
   「预览 ⇄ 源码」体验对齐。
2. **动得了**：在预览页面里，用户可以直接点击操作、标定问题（点选元素 + 评语）发进
   会话；agent 也能对同一页面做 DOM 级操作——点按钮、填表单、读页面结构，
   类似 browser-use 的体验，但载体是面板内页面而非外部浏览器。

典型场景（已与用户确认）：
- agent 生成的 HTML 报告 / 仓库里的静态 HTML（自包含或带相对路径资源）；
- 用户自己部署的 web 应用：可能是 agent 起的 dev server，也可能是用户 CI/CD 发到
  独立容器的服务——两者对代理而言都只是「一个可访问的 HTTP 地址」，不做特判；
- 目标容器**有登录门槛**（表单用户名/密码），登录必须是通用 DOM 操作，不做业务绑定。

## 目标 / 非目标

**目标**
- HTML 文件渲染预览 + 源码切换（第一步）。
- 页面内 bridge：用户点选标定问题 → 经现有引用机制进入会话；agent 经工具对页面做
  snapshot / click / fill / fill_secret / scroll（第一步覆盖文件页面，第二步覆盖代理页面）。
- URL 代理：任意用户配置的目标地址 → 同源可嵌入页面 + bridge 注入（第二步）。
- 登录：零专门代码。登录就是页面上的普通表单，agent 用通用操作工具填写提交；
  密码不进模型上下文（`fill_secret` 通道）。

**非目标（本期不做，不排除后续）**
- 外部公开网站（X-Frame-Options / CSP frame-ancestors 防嵌站点）；如需覆盖，
  另立项目走服务端 headless 浏览器（Playwright/CDP）+ 画面流方案，本项目已有
  `playwright-core` 依赖可起步。
- 多标签页、下载、弹窗接管。
- 代理层代管 cookie / 登录状态机——已明确否决：登录状态由页面自身会话管理，
  代理只做无状态转发。

## 约束

- **安全边界**：被预览/代理的页面内容是不可信第三方内容。agent 可操作它，
  但它不得触达主应用 DOM、凭据明文、其他会话数据。
- **密码不过模型**：任何凭证值不得出现在模型上下文（工具参数、结果、对话日志）。
- **SSRF**：URL 代理转发目标是用户配置项，**不接受 agent 传入任意 URL**；
  agent 只能操作「已在面板中打开的预览会话」。
- 服务端 → 浏览器现有通道是 SSE、浏览器 → 服务端是 POST（`server/index.ts` 头部注释），
  新通道沿用这个形态，不引入 WebSocket 依赖。

## 方案取舍

| 方案 | 结论 |
|------|------|
| srcdoc iframe（前端拼装） | 否决：相对路径资源全部断裂，且无法注入 bridge 到独立源。 |
| iframe 直连 raw 文件 URL（沙箱、不透明源） | 第一步采用：静态报告类页面够用；带相对资源需服务端配合改写。 |
| iframe 直连目标容器（不代理） | 否决：bridge 无法注入，agent 失去 DOM 通道。 |
| 服务端 headless 浏览器（CDP） | 本期非目标；是覆盖外部网站的正解，另立项目。 |
| 代理 + bridge 注入（独立源） | 第二步采用，见下。 |

## 总体架构

```
┌─ 浏览器 ─────────────────────────────────────────────┐
│  右侧面板 PreviewView                                 │
│   ├─ HtmlPreview: <iframe src=…> + 预览/源码切换       │
│   └─ bridge-client: 与 iframe 内 bridge 的 postMessage │
│        协议端；与 server 的 SSE/POST 通道端            │
└──────────┬──────────────────────────┬────────────────┘
           │ postMessage（跨源）        │ SSE ↓ / POST ↑
┌─ server ─┴──────────────┐   ┌───────┴────────────────┐
│ 预览代理 / files 渲染通道 │   │ preview-broker（新）    │
│  · 转发 + 链接改写        │   │  · 每预览会话一个通道    │
│  · bridge 脚本注入        │   │  · agent 工具 → 浏览器   │
│  · 同源/独立源下发         │   │  · 浏览器 → 工具结果     │
└──────────────────────────┘   └───────┬────────────────┘
                                       │ customTools
                              ┌────────┴────────┐
                              │ agent 会话       │
                              └─────────────────┘
```

三个新组件：**bridge 脚本**（跑在被预览页面里）、**preview-broker**（server 侧，
把 agent 工具调用经 SSE/POST 通道路由到用户浏览器里的 iframe）、**预览代理**
（第二步）。

## 第一步：HTML 文件预览 + bridge + 标定

### 1. kind 识别

- `web/src/lib/fileKinds.ts` 与 `server/files.ts` 的 `kindOf` 同步增加
  `html` kind（扩展名 `html`/`htm` 从 TEXT 移出）；`FileKind` 类型加 `'html'`。
- 服务端 raw 通道对 `html` kind：以 `text/html; charset=utf-8` inline 下发，
  参照现有 svg 的处理挂 CSP（初始 `default-src 'self'` 起步，具体值 builder 定，
  原则是允许页面自身内联资源运行、禁止外联）。

### 2. HtmlPreview 组件

- 新组件 `web/src/components/previews/HtmlPreview.tsx`，`PreviewView.tsx` 接入。
- 工具栏复用 `canSource` 模式：默认渲染视图，可切源码（源码走现有 TextPreview）。
- 渲染视图 = `<iframe>` 指向服务端渲染通道（带 version 参数做缓存失效），
  `sandbox="allow-scripts allow-forms"`（**不含** `allow-same-origin`，页面拿到
  不透明源，碰不到主应用）。
- 相对路径资源：iframe src 的 query 形态导致相对引用无法解析，服务端需要
  支持路径形态的资源寻址（如 `/api/files/raw/<root>/<path>`）或注入 `<base>`，
  **具体取哪种由 builder 定**，验收标准是同目录相对引用的 css/js/图片能加载。

### 3. bridge 脚本与标定

- 渲染通道下发 HTML 时注入一小段 bridge 脚本（server 侧拼接，独立文件维护）。
- bridge ↔ 面板通过 `postMessage` 通信，双向校验 origin + 每预览实例一个随机 token
  （server 生成、注入时写入），防第三方页面冒充。
- bridge 能力（第一步）：
  - **标定模式**：面板开启后，用户点页面元素 → bridge 计算元素稳定选择器路径、
    截取 outerHTML 摘要、bounding rect，连同用户在面板里写的评语，经
    bridge-client 送回 → 按现有 draft reference 机制插入输入框
    （新增一种引用类型 `web-mark`，token 里带 root/页面标识 + 选择器 + 摘要，
    agent 侧展开为可读文本）。
  - **snapshot**：返回页面可交互元素的摘要列表（选择器、tag、文本、rect），
    给 agent 定位用；不做全量 DOM dump。
  - **act**：click / fill / scroll / focus，按选择器执行，返回执行结果与执行后
    的局部状态。
- 用户自己也能直接在 iframe 里点击操作（沙箱不拦用户交互），无需模式开关；
  标定模式是唯一的模式开关。

### 4. agent 工具

`server/custom-tools.ts` 注册（经 preview-broker 路由到面板）：
- `browser_snapshot`、`browser_click`、`browser_fill`、`browser_scroll`
- `browser_fill_secret(credential, selector)`：server 从 credential 库解析明文，
  经 broker → 面板 → bridge 直接写入 input value（用原生 setter + input 事件，
  兼容受控组件），工具结果只回「已填入」。**明文不经过模型、不进日志**
  （沿用 credential 模块的 redact）。

## 第二步：URL 代理

### 5. 预览代理

- server 新增代理路由：用户在面板配置目标地址（如 `http://192.168.x.x:8080`），
  服务端转发并按需改写 HTML 中的链接与 `Location` 头，使页面流量都留在代理路径内。
- **目标地址白名单**：只有面板中用户显式配置过的目标可代理；agent 工具只接受
  「已打开的预览会话 id」，不能传 URL（SSRF 防线）。
- **独立源下发**：代理页面不经主 origin 下发，而是在独立源（同 host 不同端口的
  第二监听器，端口可配）上提供。理由：表单登录需要页面源能存 cookie，
  沙箱不透明源存不住；若与主应用同源，注入页面的脚本将拥有主应用 DOM 权限，
  不可接受。独立源（同 host 不同端口属 same-site）cookie 可正常写入。
  bridge 跨源 postMessage 不受影响。
- bridge 注入点：代理响应的 HTML 统一注入同一份 bridge 脚本；此时 iframe 可以
  不加沙箱（页面源本身已与主应用隔离），否则 cookie 又被沙箱禁掉——安全边界
  从「沙箱」换成「独立源 + bridge 消息协议校验」。
- 代理对目标容器的认证透传：转发时按目标配置注入认证信息。第一版支持
  复用现有 credential 的 `basic`/`bearer`/`api-key` 注入（HTTP 层）；
  **表单登录不在代理做**，由 agent/用户在页面里操作（见下）。

### 6. 登录（无专门代码）

- 会话过期、跳回登录页时，页面显示什么 agent 就操作什么：`browser_snapshot`
  看到表单 → `browser_fill` 填用户名 → `browser_fill_secret` 填密码 →
  `browser_click` 提交。cookie 由页面源自己维护，server 无状态。
- 凭证存储：沿用 `server/credentials.ts` 的 scoped credential；预览目标可以
  关联一个 credential（用户名/密码），`fill_secret` 按名取用。
- 用户也可亲自在面板里输密码（面板 iframe 对用户交互开放），agent 只点提交。

### 7. 并发与状态

- agent 操作与用户操作可能同时发生：broker 对每个预览会话串行化 agent 动作队列；
  agent 操作期间面板显示「Agent 正在操作」角标；不阻止用户插话，冲突靠
  snapshot 的时效性（每次 act 前 agent 应重新 snapshot）兜底。

## 工作量评估

- 第一步：kind 通道 + HtmlPreview + bridge/标定 + 4~5 个工具，中等偏小，
  纯 TypeScript，无新依赖。
- 第二步：代理（转发 + 改写）+ 独立源监听 + 目标配置 UI，中等；broker 通道
  第一步已建好，增量主要是代理本身。

## 留给 builder 的部分

- 相对资源寻址的具体形态（路径式 raw 端点 vs `<base>` 注入）。
- 渲染通道 CSP 的具体值；bridge 脚本的打包/下发方式（独立静态文件 vs 内联）。
- `web-mark` 引用 token 的具体格式（沿用 `lib/references/` 现有结构扩展）。
- bridge 选择器算法（稳定路径 vs CSS selector 生成）与 snapshot 摘要的字段集。
- 代理链接改写的范围（HTML/CSS/JS 内绝对 URL 是否全改，第一版可只改
  HTML + Location + CSS url()）。
- 独立源端口的默认值与配置项命名。

## 验收

- 第一步：打开任意含相对 css/图片的本地 HTML 文件 → 渲染正确；可切源码；
  可开启标定模式点选元素并把标记发进会话；agent 能 snapshot 并点击/填写页面。
- 第二步：配置一个带表单登录的内网目标 → 面板打开 → agent 完成登录 →
  登录后页面状态在刷新/重开后仍保持（cookie 生效）→ 全程密码未出现在对话。