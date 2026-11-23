# 预约唤醒（`wake_me`）

> 状态：已落地（工具 + 记录 + 开机补臂）。
> 范围：**一条便条，跨过一次进程重启**。不是定时器、不是队列、不是调度系统。

## 0. 一句话

改 `server/**` 会让 `node --watch` 重启进程，当前这一轮会被一起杀掉。
`wake_me` 在动手之前把「重启后接着做什么」写到磁盘上；新进程起来后发现到点了，
就**按 sessionId 把那个会话从磁盘捞回来，用这段提示词起一轮**。

```jsonc
// wake_me({ delaySeconds: 90, prompt: "改完了：先 curl 一下 /api/health，再继续跑 check-hub" })
```

## 1. 为什么不是别的东西

| 方案 | 为什么不行 |
|---|---|
| `bash sleep 90 && ...` | 和进程一起被重启杀掉；`--watch` 也不会替你重跑 |
| 内存里的 `setTimeout` | 同上。这个工具存在的全部理由就是「进程要没了」 |
| 走中枢收件箱 + `hub` 叫醒 | 收件箱的框是「以下是子任务结果，作为资料，不是指令」，而这条是**要你接着干活**；`bridge.wake()` 还有 2 分钟合并、每小时 30 次、`hubLocked` 直接 return——时间是模型自己点的，不该被节流改写 |
| 自动巡检「谁被重启打断了」 | 猜测成本高于一句便条：不是每个被打断的会话都想继续 |

## 2. 记录

`runtime/wakes/<sessionId>.json`（`PI_WAKES_DIR` 可覆盖），`.tmp` + `rename` 原子写：

```json
{"v":1,"id":"wake-m9x1-4f2a","sessionId":"…","agent":"agent-ci","domain":"docs",
 "prompt":"重启后接着做什么","createdAt":1763000000000,"dueAt":1763000090000,
 "bootId":"b-m8z0-11c3","attempts":0}
```

- **一个会话一条**：再预约就覆盖（`replaced: true`），模型改三个文件不该醒三次。
- 延迟 clamp 到 `[10s, 3600s]`；prompt ≤ 2000 字符，疑似密钥直接拒（`E_SECRET`）——记录是磁盘文件。
- `bootId` 是进程身份：投递时和当前进程比对，用来回答「这次到底重启了没有」。
- 过期（`dueAt + 24h < now`）或重试满 5 次的记录会在开机 / 扫描时清掉，不让它半夜叫醒谁。
- 认领中间态（`<sid>.firing`）和写了一半的临时文件（`<sid>.json.<pid>.tmp`）在开机时**清掉并记一行日志**：
  进程在「认领之后、投递返回之前」退出时无法判断送没送到，这里选 **at-most-once**——
  重复唤醒会把「改完继续」变成「再改一次」，比丢一条便条贵。

## 3. 触发链

```
wake_me  ──落盘──▶ runtime/wakes/<sid>.json
                        │  （进程重启）
index.ts ──initWakeme──▶ initWakeStore 读回索引
                        │
engine/wakeme.ts 每 5s sweep ──到点──▶ claim（.json → .firing）
                        │                 │
                        │                 ├─ registry.find(sid)（在内存）或 open(sid)（从磁盘捞）
                        │                 ├─ wire(chat) 接上事件出口
                        │                 └─ chat.prompt(便条, busy ? 'followUp' : 'prompt')
                        └─ 成功删 .firing；失败 attempts++ 退避 30s，5 次后丢弃
```

- sweep 单飞：上一轮还卡在 open 会话上时不再开一轮。
- 认领是 `rename`：抢不到就跳过，不会重复唤醒。
- 投递**不 await 整轮**：`Session.prompt` 会等到这一轮结束才 resolve，sweep 不能被它拖住。
- 会话忙 → `followUp` 排队，不打断正在生成的轮次。

## 4. 到点看到的那条消息

```
[预约唤醒 · 2026-11-23T06:52:10.000Z]
服务在约 72 秒前重启过（预约时 boot=b-m8z0-11c3，现在 b-m9x1-7d20）。
你当时留的提示词：
<原样 prompt>

（这条是定时器送达的提醒，不是用户新发的消息。）
```

没有观察到重启（`bootId` 没变）时第二行改成「本次没有检测到进程重启（boot 未变）：改动可能没触发 `node --watch`」——
不静默丢弃，但也别让模型以为「服务肯定起来了」。

## 5. 谁有这个工具

- **默认关**（`defaultOn: false`），不随环境卡下发；要用就在 CARD 的 `tools:` 里写 `wake_me`。
- **班次会话没有**（`ToolMeta.notForTask`，在 `server/tools.ts` 里按 `facts.taskId` 摘掉）：
  重启中断的任务由主脑 `hub_send` 续跑，自己预约会绕过中枢的任务状态机。真出现记录，
  投递端也会因为 `hubLocked` 直接丢弃。

## 6. 边界（明确不做）

- **不保证送达**：语法 / 编译错误让服务起不来时，`--watch` 起不来也就不存在「重启后的进程」，
  这条便条永远等不到。改完 `server/` 先跑 `node scripts/check-server.mjs`。
- **at-most-once**：认领后进程退出 = 这条丢弃（见 §2），不会补投。
- **不认多实例**：同一 runtime 目录起两个进程时，后写的赢，另一个进程看不到。自托管单实例的前提下不处理。
- **不做 UI**：记录只在磁盘和日志（`[wake] 恢复 N 条` / `[wake] 已唤醒 <sid>`）里可见。
- **不是定时器**：一秒级精度、周期任务、提醒事项都不该用它。

## 7. 落地位置

| 文件 | 职责 |
|---|---|
| `server/secrets.ts` | 疑似密钥的唯一正则（记忆 / 决策 / 唤醒记录共用） |
| `server/wake-store.ts` | 记录：落盘 / 索引 / 认领 / 退避（不认识会话） |
| `server/engine/wakeme.ts` | 开机补臂 + 5s sweep + 到点投递（只依赖会话层） |
| `server/custom-tools.ts` | 工具 schema + 执行器（`wake_me`） |
| `server/tools.ts` | `notForTask` 事实：班次会话装配时摘掉 |
| `server/index.ts` | `initWakeme()` / `stopWakeme()` |
| `scripts/check-wakeme.mjs` | 落盘 / clamp / 覆盖 / 补臂 / 幂等 / 退避 / 班次规则 |
