# 状态模型：结构 / 判断 / 任务事实（fold 出来的状态）

计划以前有三套状态：主脑在 `hub_plan update` 里手写的、写盘时刷新的「记录值」、读时算出来的「派生值」。
三套迟早对不上（现场：任务在跑、步骤写着 done；系统补了一条 waived 判断、记录值还停在 pending）。
2026-12 的重写把「记录值」整层删掉：**磁盘上只有结构和判断，状态每次读都由 `plan-fold.ts` 现算**。

| 层 | 落在哪 | 谁写 | 用来回答 |
| --- | --- | --- | --- |
| 结构 | `runtime/hub/plans/<id>/plan.json` | 主脑（`hub_plan create` / `update addStep\|dropStep\|note\|criteria\|verify`） | 这个计划要干什么、哪几步、每步的判据与验证命令 |
| 判断 | `runtime/hub/plans/<id>/judgments.jsonl` | 主脑 / 人（`acceptance` / `structure` / `close` / `cleanup` 四种记录，只追加） | 谁在什么时候说了什么（过没过、做不做、为什么关） |
| 事实 | `runtime/hub/tasks/<id>.json`（`status` / `history` / `planId` / `stepId`） | **只有系统**（状态机；`hub_spawn` 写归属） | 任务发生过什么、这一步派了哪些任务 |
| 视图 | 读时算出来的（`foldPlan(structure, judgments, tasks)`） | 纯函数 | 步骤现在什么状态、计划到哪了、能不能关 |

一句话：**结构只有定义，判断只有结论，状态一个字节都不落盘。**

## 1. 结构（`plan.json`）

```ts
interface PlanStructure {
  v: 1;
  id: string;
  parentSessionId: string;          // 计划主人（主脑会话）
  goal: string;
  delivery: 'git' | 'shared';
  parentPlanId: string | null;      // 子计划：父计划 / 父步骤
  parentStepId: string | null;
  supersedesPlanId: string | null;  // 接替哪个**已关闭**的计划（历史链接，不是父子关系）
  createdAt: number;
  updatedAt: number;
  createdBy: { sessionId, taskId, agent } | null;
  context: PlanContext | null;      // 工作区 / baseCommit 快照 / 深度 / 扇出上限
  template: string | null;
  rootPlanId: string;               // 创建时的树根快照（只在树过滤里用；查询走父链）
  rev: number;                      // 乐观锁版本号（不是状态）
  nudgeAt: number | null;           // 「已完成未关闭」只提示一次的去重标记
  steps: {
    id, kind, title, owner,
    dependsOn: string[], criteria: string[], verify: string,
    note: string,                   // 主脑对这一步的说明（不是判断，可单独改）
    removed?: { at, reason },       // 软删：判断原样保留，不再参与派生 / close 检查
  }[];
}
```

写盘只有这一个文件 + 判断日志；`status` / `acceptance` / `judgments` / `close` / `structureLog` /
`taskIds` / `override` 这些字段**结构里一个都没有**。旧格式带上其中任何一个 → 新代码不加载
（`plan-store.ts` 吵一声并提示跑迁移），由 `scripts/migrate-hub-plans.mjs` 翻译。

### 任务归属：只有任务侧一份

`step.taskIds` 不再落盘，也不再有「主脑手绑 taskId」这条路（传 `taskId` → `E_PLAN_TASK`）。
归属只来自任务自己记的 `planId` + `stepId`（`hub_spawn plan=… step=…` 写的），
`foldPlan` 把它们投影成 `step.taskIds`。这样同一件事只有一份真相：
以前「显式 taskIds 优先」会让另一个指向同一步的任务不被计数（真实语料里 152 处）。

## 2. 判断（`judgments.jsonl`，只追加）

一行一条 JSON，四种记录（`kind`）：`acceptance` / `structure` / `close` / `cleanup`。完整字段与
迁移对照见 `docs/hub-plan-storage.md`。要点：

- **只追加**：撤回判断 = 再追加一条，旧条目永远留着（账本不可改）；
- `acceptance`：这一步过没过 / 做不做（`accepted|rejected|waived` + `reason` + `evidence`），
  `rejected` / `waived` 必须带 `reason`（否则 `E_PLAN_ACCEPTANCE` / `E_PLAN_WAIVED_REASON`）；
  `develop` / `merge` 判 `accepted` 要带 `evidence`（或步上有 `note`），否则 `E_PLAN_EVIDENCE`；
- `structure`：`addStep` / `dropStep` 必须带 `reason`（加步到全 done 的计划 = 重新打开范围）；
- `close` + `cleanup`：关闭只落这两条——`outcome` / `reason` / `evidence` / 资源豁免是判断，
  `cleanup` 是关那一刻做了什么清理（事实）。**不落进度快照**：进度随时可重算；
- 判断里不带 `note`：`note` 是「这一步的说明」，留在结构里（一个内容只有一个家；
  取消级联要往计划上写说明，不能为此编一条判断）。

判断的 `by` 有四种：`main` / `user` / `system`（按事实自动记，例如资源已空 → cleanup 步跳过）/
`migrated`（迁移翻译来的，读的人要能看出底下没人在这一刻按过手印）。

## 3. 状态 = fold（`server/hub/plan-fold.ts`）

`foldPlan({ structure, judgments, tasks })` 是纯函数（零 IO、零 env），规则写死：

**步骤状态 `stepStatusOf`（`plan-derive.ts` 的 `deriveStepStatus`）**

| 输入 | 生效状态 |
| --- | --- |
| 步已软删（`removed`） | `skipped`（不进完成度分母，不卡 close） |
| 判断 `waived` 且没有活任务 | `skipped`（判断是 waived，状态是 skipped） |
| 绑了任务：全 `done` + 判断 `accepted` | `done` |
| 绑了任务：全 `done` + 判断 `rejected` | `blocked` |
| 绑了任务：全 `done` + 没判断 | `awaiting_accept` |
| 有 `reported` | `awaiting_accept` |
| 有 `queued` / `running` / `waiting` / `closing` | `running` |
| 有 `blocked` / `exhausted` / `interrupted` / `paused` / `failed` / `cancelled` | `blocked` |
| 没任务：只看判断 | `accepted` → `done`、`rejected` → `blocked`、`pending` → `pending` |

事实比判断强：任务还在跑时，谁判 `accepted` 都不能把它变成 `done`。
`ready` 保留在枚举里但**没有生产者**：ready 是主脑对依赖的判断，任务事实推不出来。

**计划状态 `derivedStatus`**：有 `close` 判断 → `close.outcome`；否则每步都 `done|skipped` → `done`、
有 `blocked` 且没有 `running` → `blocked`、其余 `active`。`derivedPhase` 同样的口径给出
`idle|active|settled`（"待关闭"提示 = 没 close 且每步都终态）。

**进度**（`plan-progress.ts`）仍是事实投影：`step.progress` 从这一步任务的 `history` 算
（`done` → settled、`failed` → failed、取消分「收过口 / 裸取消」、其余 active），
计划级 counts 是各步相加。它是**事实**，不参与 `stepStatusOf` 的判断。

**读路径同一套**：`/api/hub` 的 `listPlanViews`、`hub_plan read`、`/api/hub/tree`、
「计划与任务对不上」清单都吃 `foldPlan` 的输出，没有第二套算法。

**每一步还带依据**：`step.why = { judgments:[{line,kind,at,by,summary}], facts:[{taskId,status}], summary }`
—— 行号指向 `judgments.jsonl` 的具体行，回答「这步为什么是现在这个状态」（见 `docs/hub-plan-storage.md` §3）。
计划级 `why` 指回 `close` / `cleanup` 两行。

## 4. `hub_plan update` 语义

| 传什么 | 结果 |
| --- | --- |
| `status` / `planStatus` | `E_PLAN_DERIVED`：状态是 fold 出来的，要表达判断请用 `acceptance` |
| `override` | `E_PLAN_OVERRIDE`：没有「记录值」可盖（旧 override 概念随重写删除） |
| `taskId` | `E_PLAN_TASK`：归属只由 `hub_spawn` 写在任务侧 |
| `acceptance` | 追加一条判断（见 §2） |
| `evidence` | 只能跟 `acceptance` 一起写（单独写 → `E_PLAN_EVIDENCE`：它是判断的依据） |
| `note` / `criteria` / `verify` | 改结构里的字段（`note` 可以单独写） |
| `addStep` | 加一步 + **`reason` 必填**（记一条 `structure` 判断）；加到全 done 的计划 = 重新打开范围 |
| `dropStep` | 软删 + **`reason` 必填**；有活任务 → `E_PLAN_STEP_BUSY`，已 `done` → `E_PLAN_STEP_DONE` |
| `rev` | **必传**（K19）：缺 → `E_PLAN_REV_REQUIRED`，不符 → `E_PLAN_STALE` |

## 5. 关计划的前置（`closePlan`）

四条按顺序判：

1. 每个非 `cleanup`、未软删的步都有终态判断（`accepted|rejected|waived`）→ 否则 `E_PLAN_ACCEPTANCE`
   （列出还 pending 的 step id）。`cleanup` 步的完成条件就是资源账（④），资源已空时它按**事实**
   记一条 `by: 'system'` 的 `waived`，不逼人下判断；
2. 名下没有 `running` / `reported` 任务 → 否则 `E_PLAN_OPEN_TASKS`；
3. 子计划全部终态 → 否则 `E_PLAN_OPEN_CHILDREN`；
4. 资源账清空（`plan-resources.ts`）→ 否则 `E_PLAN_RESOURCES`（能清的清掉，清不掉逐条列
   `ready` / `unmerged` / `dirty` / `remote-skip`）；`dryRun` 只报账，`resourcesWaived:{reason}`
   决定不清（理由进 `close` 判断）。其中 cancelled / failed 任务名下未并入的资源按「产物放弃」
   直接清（口径与理由见 `docs/hub-clean.md`「已取消 / 失败任务的产物」）。

关闭只写两条判断：`cleanup`（清理账）+ `close`（outcome / reason / evidence / 豁免）。
关闭后一律只读：判断不能再追加，要接着干请新开计划 `supersedes` 指过来。

## 6. 迁移

旧格式（一份 JSON 里既有结构又有状态）→ 新布局，两个脚本分工：

```bash
node scripts/migrate-hub-plans.mjs            # 计划：结构 + 判断（默认 dry-run，--yes 落盘，写前备份）
node scripts/hub-plan-status-migrate.mjs      # 任务：补 history（默认 dry-run，--write 落盘，写前备份）
```

对照表、幂等与回滚见 `docs/hub-plan-storage.md`。迁移**不替主脑站台**：旧记录里没有判断的步
迁移后仍是 pending，由主脑逐个补。

## 7. 检查

```bash
node scripts/check-hub-plan-fold.mjs      # fold 纯函数 + why 行号 + 迁移幂等 + 隔离实例端到端
node scripts/check-hub-plan-status.mjs    # history / 进度 / 判断 + 事实 → 生效状态
node scripts/check-hub-plan-judgments.mjs # 判断日志 append-only + 盘上没有状态字段
node scripts/check-hub-plan-structure.mjs # addStep / dropStep + 结构判断
```

相关：`docs/hub-plan-storage.md`（布局 / 判断种类 / 迁移回滚）、`docs/hub-plan-tree.md`（计划树）、
`docs/hub.md`（任务状态机）。
