# hub 工作流 playbook（下次主脑照抄用）

本文只做一件事：把「派活 → 开发 → 验收 → 合并 → 清理」跑成能照抄的模板，并列出已经踩实的坑。
设计语义不在这里重复：任务状态机见 `docs/hub.md`，三层状态见 `docs/hub-plan-status-model.md`，
计划树见 `docs/hub-plan-tree.md`，清理命令见 `docs/hub-clean.md`，阶段划分见 `docs/hub-rollout-plan.md`。

数字口径：`runtime/hub/metrics.jsonl` 每个班次终结时追加一行（`server/hub/metrics.ts`），
本文所有 tokens / calls / wall 都从这 55 行里算，取数命令写在 §3。

## 1. 五步流程与角色

五步不是代码里的流水线，是计划模板里的数据：`PLAN_TEMPLATES.git`（`server/hub/plan-format.ts`）。
`kind` 是这一步在干什么，`owner` 是谁动手，`criteria` 就是「什么算过」——派活时随提示词注入执行者。

| 步 | kind | owner | 谁做 | 产出 | 什么算过 |
| --- | --- | --- | --- | --- | --- |
| 派活 | `dispatch` | `main` | 主脑 | 一个带 goal 的 develop 任务 | 工作区与隔离方式已确定；开发任务已启动 |
| 开发 | `develop` | `worker` | 执行者班次（worktree 里） | commit + `hub_report` | 代码已提交、测试可核对；改动只在 worktree 分支 |
| 验收 | `accept` | `main` | 主脑 | `hub_accept`，或 reject + 反馈 | 主脑核对证据并接受 |
| 合并 | `merge` | `worker` | 合并班次（base 里） | 分支 push + PR + 合并 + base 同步 | 分支已 push、PR 已合并、base 已同步、合并后验证通过 |
| 清理 | `cleanup` | `main` | 主脑跑 `hub-clean` | 第二遍 `changed:[]` + `check` exit 0 | 开发 worktree 已删、本地/远端分支已清、base 干净 |

三条最容易写错的边界：

- **develop 不 push、不开 PR。** develop 的判据只有「已提交 + 验证可核对」，push/PR 是 merge 步骤的判据
  （同一段模板，`plan-format.ts` 的 `PLAN_TEMPLATES.git`）。执行者在 worktree 里 commit 就交卷。
- **merge 在 base 跑。** 隔离按 delivery + stage 定：只有 `delivery === 'git'` 且 `stage === 'develop'`
  才开 worktree，其余一律 `shared`（`server/hub/spawn.ts:682-687`）。合并班次的 cwd 就是 base，
  `hub_accept` 之后的 `closing` 流水线负责 ff 与删树（见 `docs/hub.md`）。
- **cleanup 走 `hub-clean`，不手敲 git。** 删树必须 `POST /api/worktrees/remove`，裸
  `git worktree remove` 只动磁盘、注册表留幽灵条目（`scripts/hub-clean.mjs:13-14`）。用法见 §3.3。

**派活必须给归属**（P0b）：`spawnTask(binding, opts, caller)` 的第一个参数是
`SpawnBinding = {planId, stepId} | {direct:true}`，spawn 只接收、不决定、也不兜底建计划
（adhoc 计划已退役，老计划里的 `adhoc` / `adhocReason` 只读兼容）。缺参是**一次往返**报清：
没 `planId` → `E_PLAN_REQUIRED`（列最近 3 个 active 计划）、有 `planId` 没 `stepId` →
`E_PLAN_STEP_REQUIRED`（列该计划所有未终态步骤）；「默认绑第一个同 stage 未决步骤」的推定已删，
只有一个候选也不替你选。所以模板第一句永远是「先 `hub_plan create` 拿 `planId` + 步骤 id」。

## 2. 派活模板（照抄）

**执行者看不到你的上下文。** 它是一条新会话，输入只有 `goal` 加上平台注入的两块内容
（`server/hub/spawn.ts:437-450`）：该步骤的 `criteria`，以及 `handoff.ts` 的现场快照
（base 分支与短 HEAD、脏文件、与 upstream 的左右计数、本任务 worktree、合并/清理还带开发树与领先 commit，
`server/hub/handoff.ts:66-95`）。快照是 best-effort，git 读不到就不注入（`server/hub/handoff.ts:9-11`）。

| 内容 | 谁给 |
| --- | --- |
| 该步骤的验收判据 `criteria` | 计划里有就注入；`{direct:true}` 派活 / 没写 `criteria` 的任务没有，必须手写 |
| base 分支 / HEAD / 脏文件 / 上游左右计数 / worktree | 自动注入，别在手抄上浪费时间 |
| 目标、纪律（不许动什么）、验证命令、退出码取法 | 只能手写 |

goal 骨架：

```text
目标：<一句话：动完哪个文件/端点，行为变成什么样>
现状：base <分支>@<短 sha>；本任务在 worktree <wt_id>（分支 <branch>）。<仅当快照缺失时补这一行>
验收：<可机检的判据 1>；<判据 2>；<哪条命令 exit 0>
纪律：只改 <路径列表>；不 push、不开 PR、不碰 base、不碰 runtime 数据；
      工作区里的未提交改动不是你的，不 stash / checkout -- / reset --hard / clean
验证：<命令>；退出码按下面的取法贴
交卷：hub_report 写 commit hash、改动文件清单、验证命令与输出（≤10 行）
```

退出码必须这么取：

```bash
cmd > /tmp/o 2>&1; echo "exit=$?"; tail -5 /tmp/o
```

原因：`cmd | tail -5; echo $?` 拿的是 `tail` 的退出码；`echo "$$?"` 更糟——`$$` 展开成当前 shell 的 PID，
打印出 `490980?` 这种废值（本机实测）。要一条命令里拿管道退出码就 `set -o pipefail`，或干脆按上面的写法
先落文件再读。验证命令是判据的一部分：执行者贴不出 exit，就等于没验。

并行判据用文件交集，不用感觉：

```bash
comm -12 <(git diff --name-only <A分支> | sort) <(git diff --name-only <B分支> | sort)
```

为空才并行；非空就串行或并成一件。`package.json`、`server/hub.ts`、同一份 `docs/*.md` 这类热点几乎总是非空。

### 2.1 作业流程的档位与流转

> 本节的流程以 `skills/pr-delivery/SKILL.md` 为准，改流程要改那个文件并走 PR。下面保留一份就地摘要，方便读本文件的人不用跳转。

档位不决定「干不干」，只决定「证据落在哪、谁去验」。下面的判据对**任何 git 工作区**都成立，不依赖某个项目的目录结构。

#### 1. 两档，按变更性质判，不按路径

**严格档** —— 命中任意一条就走：

```text
改「唯一真相」的结构        持久化格式 / 事件与判断日志 / 迁移 / 字段语义
改别人依赖的对外形状        JSON 字段 / 错误码 / API / 模板变量 / CLI 参数
改判定 · 权限 · 限流 · 并发 · 顺序
错起来是静默的             少算、假绿灯、丢事件、看起来成功其实没做
难以回滚，或会碰到在跑的任务
需要「先构造红再改绿」才能证的事
```

**宽松档** —— 全部满足才走：

```text
只动文字 / 注释 / 文档 / 默认值 / 孤立的局部
对错读 diff 就能定
错了立刻可见，回滚成本约等于 0
```

给后来人的判断依据一句话：**路径不是判据**。同一个目录里可能只是改一行注释（宽松档），也可能重写状态派生（严格档）——看 diff 的性质，不看改了哪个目录。拿不准就按严格档走：升档只多花一次审核，降错档的代价是静默错误。

#### 2. 四格流转

两个维度：能不能提 PR（git 工作区 + 可推 remote + 凭据可用）× 档位。四格里每格都写清「谁做」和「证据落在哪」。

| | 严格 | 宽松 |
| --- | --- | --- |
| **能提 PR** | 开发提 PR → 审核在独立临时树验 + 贴评论 → 合并执行者只合不审 | 开发提 PR（描述必填）→ 主脑读 diff → 合并执行者只合不审 |
| **不能提 PR** | 开发交卷（带证据）→ 主脑按判据亲自验 → 收尾 | 现有文字流：交卷 → 主脑验收 → 收尾 |

证据落在哪，逐格写清：

- **能提 PR × 严格**：PR 评论（审核跑过的命令 + 输出 + 「我没有验的」清单）；合并那半段的证据在合并班次的报告里。
- **能提 PR × 宽松**：PR 描述本身就是证据（五段模板见本节第 6 条），主脑读 diff 即为验收判断。
- **不能提 PR × 严格**：交卷报告（`hub_report` 的结论 + 证据），主脑按判据逐条亲自跑一遍。
- **不能提 PR × 宽松**：现有文字流——`hub_report` 交卷，主脑给验收判断（`hub_accept` 或 reject + 反馈）。

**回退不等于降档**：没有 remote、凭据不可用、工作区根本不是 git，这些只是把证据从 PR 评论挪回交卷报告；判据一条不减，审核该跑的命令照样跑。反过来，能提 PR 也不自动升档——宽松档提了 PR，主脑读 diff 就够了。

#### 3. 三段式，以及第三段只能合并之后做

```text
① 开发   开发完 → 推分支 → 提 PR → 只报「PR #n 已提，branch=…」
② 审核   独立临时树 fetch 该分支 → 按判据跑 → 评论贴到 PR → 报「通过 / 需改」
③ 合并   机械动作：核 merged:true → ff base → 重启 → 部署态探针
```

必须写清的一点：**审核通过 ≠ 上线可用**。审核在一个隔离的临时树里做，它做不了下面这些事：

- 重启服务——重启会打断正在跑的班次（§4 表里那条「忘记合并 `server/**` 会让服务重启」）。
- 部署态探针——只有 base 合完、服务重启之后才存在那个状态。
- 线上数据——审核树里没有运行中的会话、任务、事件与判断日志。

所以 ② 的结论必须声明自己**没验什么**（审核评论的第三段就是干这个的），③ 的证据只能在合并后拿；把审核结论当上线证据用，就是假绿灯。

#### 4. 三条纪律

- **审核者只审不合，合并执行者只合不审。** 理由：既审又合时，人会先形成「我审过了」的印象再去做合并，判断被自己的动作污染。
- **档位由主脑判断，且必须留痕一行。** 派活时写 `档位：严格（理由：…）`，让人能当场反驳。不写这一行 = 黑箱，事后所有「这单为什么走了审核」都无从追溯。
- **档位可中途升，不许中途降。** 开发者说「我顺手改了判定逻辑」，或审核发现描述与代码不符 → 立即升档并补做审核。降档只允许在派活前（还没人动手时），开始动手之后再降就是拿证据换速度。

#### 5. 打回

```text
审核报「需改」→ 主脑打回（带审核的条目）→ 开发者回 running 继续改
同一单最多 2 次打回；第 3 次说明目标写错了，改目标重派，不再返修
```

打回要带审核的原始条目（哪条命令、什么输出、期望什么），不要转述成「再检查一下」。

**流程纪律：开发单在审核通过前不要 `hub_accept`。** 一旦 accept，任务就进收尾（`closing` → `done`）、班次会话解锁回收，之后的「需改」只能重派一单、让新班次 `checkout` 回原分支——**打回（`hub_accept decision:reject`）只在任务还是 `reported` 时有效**，那时它回 `running` 并让**同一个会话**接着改（反馈进那个会话），不重开、不重派、不多一个 worktree。审核任务本身也一样：审核单报「需改」时不要 accept，先打回开发单。

#### 6. 两份模板（直接复制）

**PR 描述（五段，缺一段等于没交卷）**

```markdown
## 做了什么
## 怎么验的            ← 命令 + 关键输出，不写「已测试」
## 踩了什么坑          ← 这段最有价值：写「我差点做错什么」
## 主动放弃了什么      ← 为什么不做，比做了什么更有信息
## 已知遗留
```

**审核评论（四段，缺一段等于没审）**

```markdown
## 我独立跑过的        ← 命令 → exit code / 关键输出
## 与描述不符的地方
## 我**没有**验的      ← 重启 / 部署态 / 线上数据（只能在合并后验）
## 结论：通过 / 需改（逐条，可执行）
```

这两份模板与 §1 的五步、§2 的 goal 骨架不重复：goal 骨架是**派活前**给执行者的输入，这两份是**交卷 / 审核后**要贴出来的产出。

## 3. 三条经济性结论

取数：

```bash
node -e 'const fs=require("fs");for(const l of fs.readFileSync("/runtime/hub/metrics.jsonl","utf8").trim().split("\n")){
const m=JSON.parse(l); console.log(m.taskId,m.stage,m.tokens,m.calls,Math.round(m.tokens/m.calls/1000)+"k/call",Math.round(m.wallMs/1000)+"s");}'
```

### 3.1 tokens ≈ 调用次数 × 每轮上下文

- `t-mwwzwuno-d5c6`（C：hub_spawn 强制依赖 + ad-hoc 计划）：7,067,825 tokens / 110 calls = **64.3k/轮**。
- `t-mwwwehf3-ab4c`（P3 三层状态模型）：13,669,216 / 126 = 108.5k/轮。
- 55 行里有 calls 的行整体：均值 42.2k/轮。

按成本排序的推论：

1. **轮数第一。** 64.3k/轮意味着少 10 轮就少 643k，比「少读一个文件」大两个数量级。催进度、反复 `hub_status`、
   一轮里做完再补一轮，都是在按轮计费。
2. **每轮上下文第二。** 同一班次里反复读同一份大文件、把整段日志粘进上下文，会被轮数乘一遍。
3. **输出不占。** metrics 不分 in/out，所以这条只能看形状：64.3k/轮≈单轮上下文规模，说明总量基本是
   「每轮重发一遍上下文」的累加。这是推论，不是实测拆分，别当数字引用。

### 3.2 一个班次一件事：省的是墙钟，不是 token

| 班次 | 项数 | tokens | calls | k/call | wall |
| --- | --- | --- | --- | --- | --- |
| P1.5 八项合一 `t-mwvtllf5-eed4` | 8 | 10,823,284 | 111 | 97.5 | 4881s |
| A `t-mwwz4vta-98b4` | 1 | 3,904,255 | 63 | 62.0 | 582s |
| B `t-mwwz56dl-9167` | 1 | 3,248,162 | 76 | 42.7 | 455s |
| C `t-mwwzwuno-d5c6` | 1 | 7,067,825 | 110 | 64.3 | 647s |
| D `t-mwx1hgme-4f8b` | 1 | 3,798,352 | 79 | 48.1 | 488s |
| E `t-mwwzx4bz-6af1` | 1 | 3,129,338 | 53 | 59.0 | 386s |

拆开之后 develop 合计 21,147,932 tokens / 381 calls，**比八项合一的 10,823,284 更高**：每拆一个班次都要重新
建立上下文，同一批文件被重新读一遍。所以拆分的收益不在 token 账上：

- 墙钟：A–E 并发跑，最长的 647s；P1.5 单班次 4881s。
- 返工面：一件被 reject 只重跑那一件，不连坐其它七项。
- 验收粒度：一件一个 `hub_accept`，不会因为别的项没做完而卡住判断。

结论：**「一个班次一件事」是并行与验收的需要，不是省 token 的手段**——同一批工作合并成一个班次在 token 上
更便宜。别拿「按项均摊更低」说服自己，实测是反的。真要并行，先按 §2 的 `comm -12` 算文件交集。

### 3.3 cleanup 可以降到近零：一条命令，不是班次

- hub-clean 合并（`a477083`，命令本体 `e28e0d6`）之前的 10 个 cleanup 班次
  （`t-mwvgfoth-7f66` 到 `t-mwvy0a2l-7405`）平均 **221k tokens/任务**：最小 84,667（`t-mwvhsaxg-b0d1`），
  最大 469,968（`t-mwvsqov3-15a7`）。口径变一下数字就变：全部 20 条 cleanup 班次均值 304k。
- 之后 metrics 里的 9 条 cleanup 班次（187k~766k）没有一条是「只跑 hub-clean」的：它们同时做了迁移、
  验收、体检、归档实测。**纯 hub-clean 不产生班次**——它在主脑自己的 turn 里跑一条命令，脚本不调模型
  （`docs/hub-clean.md`），所以 metrics 里没有它的行。
- 因此「近零」是结构性的：成本从「一个班次的上下文」变成「主脑 turn 里一次 tool call 的输出」，
  不随任务数线性增长。真实数字无法从 metrics 量（metrics 只记班次），别把它写成实测值。

每个计划固定三遍：

```bash
node scripts/hub-clean.mjs --workspace turn-pi --plan p-xxxx            # 1. dry-run 看 planned
node scripts/hub-clean.mjs --workspace turn-pi --plan p-xxxx --yes      # 2. 真删
node scripts/hub-clean.mjs --workspace turn-pi --plan p-xxxx --yes      # 3. 幂等自证
```

第三遍的 `changed` 必须是空数组；非空就说明第 2 步没做完（或期间又长出资源），不能收工。之后再跑
`node scripts/check-hub-clean.mjs --workspace turn-pi --plan p-xxxx` 取 exit 0（码表见 `docs/hub-clean.md`）。
远端分支删除要凭据，见 §4 第 1 条。

## 4. 已验证的坑

| 坑 | 后果 | 正确做法 | 来源 |
| --- | --- | --- | --- |
| `hub-clean` 只透传 `process.env`，自己的 git 调用不读额外 config | 删远端分支失败：`could not read Username` | 外层注入 `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0='!node scripts/git-credential-pi.mjs'` | `scripts/hub-clean-core.mjs:674`；`t-mwx0dq84-7d64`、`t-mww0kfkg-317a` 的 report |
| 裸 `git worktree remove` 删树 | 注册表留幽灵条目，Hub 面板与 `/api/health` 计数长期虚高 | 只走 `POST /api/worktrees/remove`（`hub-clean` 已封好，API 不通就 exit 2） | `scripts/hub-clean.mjs:13-14` |
| 把路径拼在 cred proxy URL 后面 | 目标被当成别的路径，401/404 | 目标只走 `x-pi-target: <完整 URL>` 头，proxy URL 本身不带后缀 | `docs/credential-manager.md:327`、`:355-357` |
| 以为 lease 会自动进环境 | `git-credential-pi` 直接 `exit 1`，git 报认证失败 | 显式加 `PI_CRED_LEASE=... PI_BASE_URL=...` 前缀 | `scripts/git-credential-pi.mjs:22-26` |
| shell 里 `export PI_SESSION_DIR=/sessions` 再跑 check | 测试不走沙箱，直接对真实会话目录读（甚至写） | 跑 check 前 `unset PI_SESSION_DIR`，或 `--sessions /tmp/...` 指假目录 | `scripts/check-hub-clean.mjs:149-151` |
| 班次已 `done/reported/cancelled` 还发 `hub_send` | `E_TERMINAL` 续不上；cancel 只记账，会话留在根目录 | 要接着干就新开任务；cancelled/failed 的会话靠 `hub-clean` 归档 | `server/hub/spawn.ts:796`、`docs/hub-clean.md:106` |
| 忘记合并 `server/**` 会让服务重启 | `node --watch-path=./server` 重载，正在跑的合并班次被打断 | 用 `hub_send` 续跑，不要重新 push 或重开 PR | `package.json:27`；`t-mwx1yau-9fba`、`t-mwx1s3op-b728` 标题都标了「会重启」 |
| 同一条 shell 里 `git push` 完立刻 `git fetch <新分支>` | 偶发 `couldn't find remote ref`（远端 ref 尚未进本地缓存），整条命令连退出码一起废 | 分开两条命令，或 `git fetch --prune origin <branch>` | 保险写法：本轮 `/tmp` 裸库最小复现（push 后立即 fetch）exit=0，没能复现——按分开跑做，别赌它一定失败 |
| 改 `runtime/**/CARD.md` 的合并直接 `git merge --ff-only` | 被本地活数据挡住（`would be overwritten by merge`），要么 ff 不了、要么 `checkout --` 丢了主脑刚存的工具/技能 | 备份 → `git checkout --` → ff → 把活数据语义叠回去，见 §4.2 | `t-mxhgxoof-d5bb`；`runtime/mainAgent/CARD.md` 的本地 `M` |
| 合并后先 `rm -rf web/dist` 再 `npm run build:web` | 构建那几十秒里服务用空 `web/dist` 对外服务，页面只显示 `{"error":"not found"}`（用户报的真故障） | **不许 `rm -rf web/dist` 再 build**：要清靠 vite 自己的 `emptyOutDir`；要发布走 `npm run build:web:swap`（原地换入，见 §4.1） | `docs/hub-known-issues.md` K30；`scripts/build-web-swap.mjs` |

### 4.1 前端发布：原地换入，不许先 `rm -rf web/dist`，也不许换掉目录本身

合并 `web/src` 之后重建产物是必须的（`web/dist` 不进 git，见 P11 / K30），但**姿势只有一种**：

```bash
# 在 base（不是 worktree）里，且只用这一条
npm run build:web:swap
```

- **不许 `rm -rf web/dist` 再 `npm run build:web`**。要清空就交给 vite 自己的 `emptyOutDir: true`
  （`web/vite.config.ts:22` 本来就有）：先删等于把「没有产物」的窗口从「vite 清空那一瞬间」拉长到「整个构建时长」。
- **不许 rename / 删掉整个 `web/dist` 目录**（第一版修法 `dist → dist.old`、`dist.next → dist`、删 `dist.old`
  已被审核打回）。线上形态是 `-v <宿主>/web/dist:/app/web/dist:ro`（`docker-compose.yml:69`，
  `mountinfo` 里 `/workspace/turn-pi/web/dist /app/web/dist ro`）：**容器按 inode 记住挂载目标**，不是每次按路径重查。
  宿主把 `dist` rename 走 → 容器还是旧 inode；再删掉 `dist.old` → 旧 inode 被 unlink，容器里的
  `/app/web/dist` 变成**空目录**，站点停在兜底页上，直到重启容器才重新解析挂载。
  这条在 docker 里可复现（`scripts/check-static-serve.mjs` 的 A9 就是这个构造用例）。
- **要发布就走原地换入** `npm run build:web:swap`（`scripts/build-web-swap.mjs`）：先构建到**挂载点之外**的
  `web/dist.next`；成功后把内容**逐个文件 rename 进 `web/dist` 目录内部**，顺序固定为
  **① 先加新（assets 等）→ ② 再换 `index.html` → ③ 最后删这次构建没有的旧文件**，
  `dist` 目录本身自始至终不动（inode 不变）。构建失败（或退出 0 但没 `index.html`）时
  **旧 `dist` 一个字节都不动**、连目录都不建、退非 0。
- `npm run build:web` 的语义没动（CI / `check:web` 还在用），但**它不是发布入口**；`make build-web` 已改指
  `build:web:swap`，线上发布只有这一条路。`web/dist.next` 已进 `.gitignore`。

为什么顺序不能换：任何时刻 `web/dist/index.html` 引用的资源都必须在盘上。先加新资源 → 旧 index 仍指向旧资源
（旧资源还没删）；换 index 之后 → 新 index 指向的资源**已经**全在；最后删旧。反过来「先换 index」就会有一瞬间
「新入口 + 缺资源」，浏览器直接白屏。中断了也不要紧：停在 ③ 之前只留下「新 + 旧」的超集，重跑一次就收敛。

成因一句话（「窗口」到底是谁拉长的）：`node --watch` 的重启是**瞬时**的，空 dist 的窗口完全取决于构建怎么排——
你 `rm -rf` 一次，窗口就从「vite 清空的一瞬间」变成「整个构建时长」，这期间每个刷新都只能拿到 `{"error":"not found"}`。
配套的纵深防御在 `server/index.ts`：整份产物缺失时非 API 路径回 **503 + 可读中文页**（不是 404 JSON），`/api/` 仍是 JSON 404。

### 4.2 一个文件两个所有者：`runtime/mainAgent/CARD.md` 与 `runtime/agents/base/CARD.md`

这两张卡**同时**是仓库内容（git 跟踪；`.gitignore:61` 的 `runtime/agents/*` 专门用 `!runtime/agents/base/` 给它开洞）和
运行时状态（`POST /api/agents/save`、Hub 设置页会改写同一份文件）。`/runtime` 是 base 的 `runtime/` 的 bind mount
（同 inode），所以「运行目录那张卡」和「仓库里的那张卡」是**同一份物理文件**，改哪边都是在改它。

**后果**：任何改这两份文件的合并都可能在 ff 时被本地活数据挡住。典型现象是
`git merge --ff-only origin/public/main` 报 `Your local changes to the following files would be overwritten by merge:
 runtime/mainAgent/CARD.md`。这份 `M` 不是垃圾：它是主脑刚存进去的工具（`wake_me` / `hub_pause`）和技能，
`git checkout --` 一次就没了。

**处置范式**（备份 → checkout → ff → 把活数据语义叠回去）：

```bash
cd /workspace/turn-pi
cp runtime/mainAgent/CARD.md /tmp/mainAgent-CARD.live.md       # ① 先备份活数据
cp runtime/mainAgent/CARD.md /tmp/mainAgent-CARD.final.md      # ② 用它做底，只把本次合并改掉的名字跟着改
git fetch origin public/main --prune                           # ③ fetch 不碰工作树，提前做完
# ④ 一条命令里 checkout → ff → 叠回，把活数据缺失的窗口压到 <1s
git checkout -- runtime/mainAgent/CARD.md && \
  git merge --ff-only origin/public/main && \
  cp /tmp/mainAgent-CARD.final.md runtime/mainAgent/CARD.md
```

- 叠回时**以备份为底**，只把这次合并改掉的几个名字跟着改（本例 `plan` → `todo`）。**改名类改动要一起改**：
  漏一处就是「卡里留着一个未注册的工具」，`check-agent-card` 立刻红。
- **改名类改动还要扫运行目录里的卡（不只在仓库里）**——因为 `gate` / `check-agent-card` 默认读 `/runtime`。
  做法：`find runtime -maxdepth 2 -name CARD.md` 逐张看 `tools:` 行，**只换列表里的旧工具名**（正文里叙述性的“计划”不要动）。
  2026-12 的 `plan` → `todo` 就是例子：仓库里两张卡合并修完后，`runtime/agents/environment/CARD.md` 仍写着 `plan`，
  `gate` 只剩下 `check-agent-card` 一条红，而红点根本不在仓库里。
- 两边都对才算成功：`diff -u 备份 现文件` 应只剩合并带来的那一处；`git diff -- runtime/mainAgent/CARD.md`
  （仓库 HEAD → 现在）应只剩活数据那几处。
- **判据**：`git status --porcelain -uall` 仍显示 `M runtime/mainAgent/CARD.md`（这是**故意的**活数据，
  不提交、不 `git add`）；`git rev-list --left-right --count HEAD...origin/public/main` 是 `0 0`；
  `node scripts/check-agent-card.mjs` 两条路（默认 / `env -u PI_RUNTIME_DIR`）都 exit=0。
- 改卡不会重启服务：dev 脚本是 `node --watch-path=./server`（`package.json:27`），`runtime/*.md` 不在监视范围；
  卡是每次读文件，没有内存缓存（`server/agent/cards.ts:5`）。

**反例**：把活数据 `git add` 进 PR —— 等于把「这台机器上主脑现在有 `wake_me` / `hub_pause` / 4 个技能」写进仓库，
别的部署跟着变；不备份就 `git checkout --` —— 直接丢活数据；`git stash pop` —— 还是同一行冲突，得手工并。

**哪些卡是仓库内容、哪些是纯运行态**（引用前先跑 `git ls-files runtime/`）：仓库里只有三个 ——
`runtime/agents/base/CARD.md`、`runtime/agents/base/lineage.json`、`runtime/mainAgent/CARD.md`。
其余（`environment`、派生出来的 domain / variant 卡）都在 `.gitignore:61` 的 `runtime/agents/*` 通配下（只给 `base/` 开了洞），
是**纯运行时数据**：改了不提交、也不该出现在 `git status`（`git check-ignore -v` 能当场证）。
它们的 `tools:` 写错了 merge / ff 永远不会替它改，只能就地改 —— 忘了这一步，`gate` 就会一直为它报红。

## 5. 三层状态模型的使用纪律

| 层 | 落在哪 | 谁写 | 回答什么 |
| --- | --- | --- | --- |
| 事实 | `task.history`（`runtime/hub/tasks/<id>.json`） | 只有系统（`transition()` 自动追加） | 这个任务发生过什么 |
| 进度 | `step.progress`（读时投影） | 纯函数从事实算 | 这步干到哪了 |
| 判断 | `runtime/hub/plans/<id>/judgments.jsonl`（读时折成 `step.acceptance`） | 主脑 / 人 | 这步过没过 |

状态不落盘：步骤 `status` / 计划 `status` 都是读时 `foldPlan(structure, judgments, tasks)` 现算的
（`docs/hub-plan-storage.md`）。

四条纪律（都不是建议，代码会拦）：

1. **主脑的意见永不进 history。** 事实层记「发生了什么」，意见写一条 `acceptance` 判断
   （`docs/hub-plan-status-model.md` §2）。想在 history 里留一段说明 = 改错层。
2. **`hub_plan update` 不接受手写 status。** 传 `status` / `planStatus` 一律 `E_PLAN_DERIVED`
   （`server/hub/plan-store.ts` 的 `updatePlan`），状态由判断 + 任务事实算出来。
   要表达判断就写 `acceptance`（`evidence` 只能跟判断一起写），要补说明就写 `note`。
3. **close 是显式动作，关闭后只读。** 三个前置齐了才能关（判据全给定、名下没有 running/reported、
   子计划全终态），关完再往里派任务是 `E_PLAN_CLOSED`（`server/hub/spawn.ts:228-233`）。
4. **要接着干就新开计划，用 `supersedesPlanId` 指过去。** 计划不是可生长的树，没有「复活」
   （`server/hub/plan-store.ts` 的 `createPlan` / `updatePlan` 都以 `close` 判断拦；挂子计划到已关闭父计划同样被拒）。

## 已知限制（引用数字前先看）

- `metrics.jsonl` 只记班次：主脑自己 turn 的开销不记，in/out 不拆分。所以「主脑 turn 省了多少」永远量不出来。
- cleanup 均值随集合变：hub-clean 之前 10 条 = 221k，全部 20 条 = 304k。引用时写清集合与命令，
  别只写一个「均值」。
- §3.2 的对比里 P1.5 与 A–E 的项数、难度都不同，只能当量级参考，不能当严格 A/B。
- 本文所有数字都来自 55 行 metrics（HEAD `38cb5ba` 时刻）；样本会随新班次增长。
