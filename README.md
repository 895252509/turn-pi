<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/turnpi-icon-inverse.svg">
    <img src="docs/brand/turnpi-icon.svg" alt="Turn Pi" width="112">
  </picture>
</p>

<h1 align="center">Turn Pi</h1>

<p align="center"><strong>一个支持多 Agent 协作、专家咨询和代码审查的自托管 AI 工作台</strong></p>

<p align="center">
  <a href="#快速开始">快速开始</a> · <a href="#老师与技能">老师与技能</a> · <a href="#多-agent-协作">多 Agent 协作</a> · <a href="#升级与备份">升级与备份</a> · <a href="https://github.com/895252509/turn-pi/releases/tag/v0.3.1">v0.3.1 发布说明</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshot-dark.png">
    <img src="docs/assets/screenshot-light.png" alt="Turn Pi 主界面：左栏会话与工作区，中间对话与工作区选择，右栏文件/检索" width="880">
  </picture>
</p>

Turn Pi 把 [Pi Coding Agent](https://github.com/earendil-works/pi) 接到你的工作区。你可以在浏览器里交代任务，看 Agent 执行了哪些命令，预览生成的页面，再对照 Git 差异决定是否接受改动。

一个会话就能完成日常开发。需要第二意见时，让 **老师** 看一段代码或一张截图；需要有人实际改代码、跑测试时，通过 **中枢（Hub）** 把任务派给不同岗位。

> **已有部署？** 从旧版升级到 v0.3.1 前，请先看[升级与备份](#升级与备份)，尤其是有历史 Hub 任务的实例。

## 快速开始

### Docker Compose（推荐）

宿主机需要 Git、Node.js 22.18 或更高版本、npm 和 Docker Compose。默认配置将宿主机的 `web/dist` 挂载到容器，因此首次启动前要先构建前端。

```bash
git clone https://github.com/895252509/turn-pi.git
cd turn-pi
cp .env.example .env
```

在 `.env` 中填入 `OPENCODE_API_KEY`，或启动后在「设置 → 模型供应商」中配置其他供应商。首次体验可保留默认工作区，无需挂载自己的整个项目目录。

```bash
npm ci --include=dev
npm run build:web:swap
docker compose up -d --build
docker compose logs --tail=100
```

安装了 Make 的用户也可以在准备好 `.env` 后用 `make up` 代替安装、构建和启动三步，再用 `make logs` 查看日志。

1. 打开 [http://localhost:44100](http://localhost:44100)，输入启动日志中的访问令牌。也可以直接打开日志中 `[auth] open` 后的完整链接。验证通过后浏览器用 Cookie 保持登录。
2. 选择已配置的模型和工作区，新建会话。试着发送：**「在当前目录创建 hello.html，写上 Hello, Turn Pi，并把文件交给我预览。」**
3. 在执行轨迹里检查写入操作，点开文件查看渲染结果，再切到源码核对内容。如果工作区是 Git 仓库，还可以在 Git 页查看改动。

**请保护启动日志和登录链接。** 默认 Compose 发布主应用端口 44100 和网页代理端口 44101。仅供本机使用时，建议将两项端口映射都绑定到 127.0.0.1，避免其他设备直接访问。

### 不用容器

在仓库根目录运行以下命令。这里显式指定工作区和会话目录，避免依赖容器挂载路径。

```bash
npm ci --include=dev
npm run build:web:swap
mkdir -p data/workspace runtime/sessions
HOST=127.0.0.1 PI_WORKSPACE="$PWD/data/workspace" \
  PI_RUNTIME_DIR="$PWD/runtime" PI_SESSION_DIR="$PWD/runtime/sessions" \
  node --env-file=.env server/index.ts
```

## 老师与技能

**老师提供一次性的独立意见，不接管会话。** 它只能看到本次咨询材料、指定的提示词和技能正文，不能读取聊天历史、打开路径或执行命令。配置老师时可以指定模型、专业方向、技能和输出上限。

### 例子：请老师评审两张截图

1. 在「老师」页创建并启用一位设计评审老师，选择支持图片的模型。老师由每个实例自行配置，源码不包含预设的私人老师列表。
2. 确认执行 Agent 可以使用 `teacher_list` 和 `teacher_consult`。让它先列出可用老师，核对视觉能力和本轮剩余额度。
3. 把两张脱敏截图放在会话工作目录中，向 Agent 发送：

> 请把 before.png 和 after.png 按顺序交给设计老师。目标是让用户更容易找到「保存」。请指出新版改善或退步最明显的一处，说明截图中的依据，再给出一个需要实际操作才能验证的问题。先不要改代码。

支持视觉的老师每次最多接收 4 张图，可使用会话工作目录内的图片或最近一条用户消息上传的图片。咨询默认每轮最多 2 次，可设为 0–5 次。**老师的意见不是测试结果**，执行 Agent 仍需验证建议。

### 给执行 Agent 配置技能

技能用 `SKILL.md` 描述工作方法，工具决定 Agent 能执行哪些操作。在「技能」页安装并审核技能，再在 Agent 卡中选用。安装、审核和选用是不同步骤。

v0.3.1 附带 [提问的艺术](skills/art-of-asking/SKILL.md)。它指导 Agent 先查可验证的事实，只向用户追问会改变下一步行动的问题，咨询老师时带上目标、证据和已尝试的方法。

**容器安装示例：** 将仓库中的 `skills/art-of-asking/` 复制到默认宿主工作区 `data/workspace/` 下，然后在技能页用容器路径 `/workspace/art-of-asking` 作为本地来源。使用自定义挂载时按实际路径调整。

## 多 Agent 协作

用 Agent 卡定义各岗位的模型、工具、提示词、技能及 MCP 服务。主脑负责派工和决策，岗位会话负责执行。中枢页面集中显示计划、任务、待决策事项和收件箱。

例如，要给列表页加搜索框，可以让一个岗位实现筛选，另一个岗位验证空结果、清空输入和键盘操作。派工时写清要交付哪些文件、怎样复现和什么算通过。

| 阶段 | 谁做什么 |
|---|---|
| 派发 | 主脑通过 `hub_spawn` 派发任务。需要并行修改同一仓库时，使用独立 Git worktree。 |
| 执行 | 岗位在自己的会话中使用工具，遇到需要取舍的问题可通过 `hub_ask` 请求决策。 |
| 交付 | 岗位用 `hub_report` 报告结果、验证证据和遗留问题。已交卷不等于已验收。 |
| 验收 | 由直接派发该任务的会话使用 `hub_accept` 验收。可以带反馈退回，或通过后进入验证、合并、清理等收尾步骤。 |

查看完整的[中枢设计](docs/plan_hub-minimal.md)和[领域术语](GLOSSARY.md)。

## 工作台功能

| 想做什么 | 从哪里开始 |
|---|---|
| 追踪执行过程 | 在对话里展开工具调用；在轨迹中查看耗时、上下文和请求内容。生成中可插话或排队。 |
| 检查代码和交付物 | 在 Git 页看分支图、提交和工作区差异；右栏可预览 Markdown、代码、HTML、图片、SVG 和 PDF。 |
| 连接其他模型 | 在供应商设置中启停供应商、选择可见模型、测试连接。部分供应商支持余额或额度查询。 |
| 扩展工具 | 接入 stdio 或 Streamable HTTP MCP 服务。默认通过 `codemode` 调用 MCP 工具，在 QuickJS 中批量处理结果。 |
| 管理凭据 | 在凭据库中设置授权范围与审批策略。对受支持的请求，使用短期租约和代理注入密钥，支持撤销、轮换与审计。 |
| 安排后续工作 | 用定时任务安排周期工作，或让当前会话预约一次唤醒。调度器随服务进程运行。 |

## 配置与安全边界

| 配置 | 用途 | 默认 Compose 行为 |
|---|---|---|
| `PI_PROVIDER` / `PI_MODEL` | 初始供应商和模型 | `opencode-go` / `deepseek-v4.1-flash` |
| `PI_WORKSPACE_PATH` | 允许 Agent 读写的宿主目录 | `./data/workspace` → `/workspace` |
| `PI_ACCESS_TOKEN` | 固定访问令牌 | 未指定时自动生成并持久化 |
| `PI_RUNTIME_DIR` | 角色、凭据、老师、技能和任务等状态 | `./runtime` → `/runtime` |
| `PI_SESSION_DIR` | JSONL 会话历史 | `./runtime/sessions` → `/sessions` |
| `PI_TOOLS` | 基础工具集 | `read,grep,find,ls,bash,edit,write,codemode` |

更多选项见 [.env.example](.env.example) 和 [Compose 配置](docker-compose.yml)。更改工作区挂载后需重新创建容器。

- **单用户部署。** 多个 Agent 共用一个运行环境，不支持按用户隔离权限。Git worktree 隔离工作文件，不隔离进程、网络或凭据。停止临时实例时应按 PID 操作。
- **最小权限。** 只挂载必要目录。默认不挂载 Docker socket；`make up-docker` 会授予容器接近宿主机 root 的权限，普通使用无需开启。
- **自托管不等于离线。** 模型供应商会收到请求内容，咨询老师时还可能包含图片。默认联网搜索会向 Exa 发送查询；可配置 `PI_SEARXNG_URL` 或其他搜索供应商。不要把令牌、私钥或未获授权的材料发给外部服务。

## 升级与备份

全新安装无需迁移。已有实例从旧版升级到 v0.3.1 时：

1. 停止写入（Compose 部署可用 `docker compose stop`）。备份完整的 `runtime/`、`.env`、工作区和自定义挂载目录，另存当前代码版本。备份中可能含凭据和加密密钥，请限制访问。
2. 如果旧实例有 Hub 任务日志，**在迁移或首次启动新版之前**，使用新版源码对停写快照运行[只读预检](scripts/preflight-hub-minimal-upgrade.mjs)。路径指向含 `hub/tasks/` 的运行态根目录，不是任务目录本身。

```bash
node scripts/preflight-hub-minimal-upgrade.mjs --runtime /path/to/runtime-snapshot
```

3. 非零退出时先检查快照路径和报告中的任务、工作树关系，不要直接启动新版。预检不执行迁移。结合[中枢设计](docs/plan_hub-minimal.md)核对旧数据格式与迁移需求。
4. 完成所需迁移后，重新安装依赖、构建前端并启动服务。用 `/api/health` 核对版本，再抽查历史会话、工作区和中枢任务。需要回退时使用相匹配的旧版代码与备份。

## 架构

```mermaid
flowchart TD
    UI[React 工作台] -->|HTTP| API[Node.js 服务]
    API -->|SSE| UI
    API --> Chat[会话管理]
    API --> Hub[中枢与任务调度]
    Chat --> Engine[Pi Agent 会话]
    Hub --> Engine
    Engine --> Model[模型供应商]
    Engine --> Tools[文件 · Git · 命令 · MCP]
    Engine -->|单次咨询| Teacher[老师模型 · 无工具]
    API --> Store[本地文件与会话历史]
```

前端使用 React、Vite 和 Zustand，构建产物由同一 Node.js 进程托管。运行状态写入本地文件，不需要独立数据库。当前设计面向单实例，避免多个服务进程同时写同一份运行数据。

| 代码入口 | 职责 |
|---|---|
| [web/src](web/src/) | 对话、执行轨迹、中枢、文件和 Git 界面 |
| [server/index.ts](server/index.ts) | HTTP 路由、静态资源与事件流 |
| [server/chat](server/chat/) · [server/engine](server/engine/) | 历史记录、会话装配、执行和事件转发 |
| [server/hub](server/hub/) | 计划、任务、决策、交付和验收 |
| [server/teachers.ts](server/teachers.ts) · [server/skills.ts](server/skills.ts) | 老师咨询与技能管理 |

## 开发与自检

```bash
node scripts/check-server.mjs  # 服务端语法
node scripts/check-routes.mjs  # 前后端路由一致性
npm run check:teachers         # 老师配置、咨询、视觉输入、额度
npm run check:skills           # 技能管理
npm run check:hub              # 中枢任务
npm run check:web              # 类型、构建、冒烟和中枢界面检查
```

建议在独立开发副本中运行检查。线上容器挂载 `web/dist` 时，更新前端用 `make build-web`，不要直接清空挂载目录。更多命令见 [package.json](package.json) 和 [Makefile](Makefile)。

## 文档与参与

- [文档索引](docs/README.md) · [已知问题与设计决策](docs/known-issues.md) · [路线图](docs/roadmap.md)
- [工作区与 worktree](docs/plan_workspace-worktree.md) · [依赖共享](docs/plan_worktree-deps.md) · [凭据管理](docs/plan_credential-manager.md) · [MCP](docs/plan_mcp.md)
- [贡献指南](CONTRIBUTING.md) · [安全报告](SECURITY.md) · [行为准则](CODE_OF_CONDUCT.md)

## 许可

[MIT](LICENSE)。
