# URL 代理预览（第二步）实施计划

> 依据：`docs/superpowers/specs/2026-12-08-html-preview-interactive-bridge-design.md` §5–§7
> 目标：把用户自部署的容器页面（http/https，可能有表单登录）接进同一套预览 + bridge。
>
> **状态：任务 9–13 全部完成（2026-12-08）。** 端到端：`npm run smoke:preview`（30 项断言），
> 含表单登录全程（fill+click → 302 → Set-Cookie → 受保护页）与容器 basic auth 凭据注入。
> 实施偏差：① 代理 iframe 不加 sandbox（隔离靠独立 origin，页面要自己存 Cookie）；
> ② broker 保留空 root（代理会话 root 为空串，web-mark 引用同源）；
> ③ 代理监听鉴权直接复用 pi_access Cookie（同 host 不同 port 是 same-site，不丢 Cookie）。

## 任务 9：代理目标管理（server）

`server/preview/targets.ts`：目标 = { id, label, baseUrl, credential?, insecure? }，
持久化到 `RUNTIME_DIR/preview-targets.json`。API（现有鉴权下）：
`GET/POST /api/preview/targets`、`POST /api/preview/targets/delete`。
baseUrl 只收 http/https；id 用随机短串。

## 任务 10：转发核心（server）

独立监听 `PI_PREVIEW_PROXY_PORT`（默认 PORT+1），路径 `/t/<targetId>/<rest…>`。
- 监听器复用 pi_access Cookie 鉴权（同 host 不同 port = same-site，iframe 及其
  子资源都会带 Cookie——第一步的教训是沙箱不透明源才会丢）。
- 转发：method/body/headers（去 hop-by-hop），带目标 Cookie（按 path 作用域隔离）。
- 改写：HTML 的 href/src/action/srcset（目标绝对地址→去 origin；根相对→加前缀）、
  CSS url()、3xx Location、Set-Cookie（去 Domain、Path 加前缀实现按目标隔离）。
- 只缓冲改写 text/html 与 text/css（解压 gzip/deflate/br），其余流式直通。
- 凭据注入：目标绑定 credential 时按 kind（basic/bearer/api-key/query）注入，
  复用 credentials.ts 的 injectionFor；明文不出 server。
- 不做 WebSocket 升级（v1 明确排除）。

## 任务 11：bridge 注入 + 会话接入（server + web）

- 代理请求带 `?pt=`（面板注册预览后拼上）→ 注入
  `<script src="/t/<id>/__pi__/bridge.js?pt=…">`；`__pi__` 前缀在代理层拦截本地返回。
- 注册：root 为空、path 记 `proxy:<label>`；register 响应加 `proxyOrigin`
  （server 按请求 Host + 代理端口拼出，供面板做 iframe 基址）。
- web-mark 对代理页面可用（root 已允许为空）。

## 任务 12：面板 UI（web）

- 新 panel tab kind `proxy`：无目标时显示表单（新建/选目标 + 路径 + 打开），
  有目标时 iframe + 标定（复用 bridge-client；标定/iframe 逻辑与 HtmlPreview 共享提取）。
- panel.ts：createProxyTab / 持久化 / tabTitle / 图标。

## 任务 13：端到端冒烟（web/scripts/preview-smoke.mjs 扩展）

本地起一个「容器」测试服务（表单登录 + 受保护页 + 绝对链接 + gzip），经代理断言：
页面渲染、样式生效、**表单登录全流程（fill_secret/click → cookie 落地 → 受保护页可访问）**、
标定 token 可解析、会话释放。

## 验收

- 容器登录场景全程密码不过模型（工具结果与日志无明文）。
- 第一步的 18 项断言不回归。
- check:* 套件全绿（既有环境性失败除外）。