# 0001 中枢与会话层用依赖注入，不用 import

- 状态：已接受
- 日期：2026-11-20
- 相关：`server/hub/contracts.ts`、`scripts/check-architecture.mjs` R2

## 背景

中枢要「起一个会话去干活」：建会话、发首条消息、监听 settled、唤醒、投递决策答案。
最直接的写法是 `server/hub/spawn.ts` 里 `import { registry } from '../chat.ts'`。

但依赖方向是反的：会话层已经会用到中枢（工具、注入钩子、收件箱），
一旦 hub import chat，就形成 `hub ⇄ chat ⇄ agents` 的环。

还有第二个代价：`chat.ts` 一旦被 import，整个 SDK、模型运行时、凭据管理都会被拉起来，
于是「读一个任务文件」这种纯逻辑检查也必须先有模型和凭据 —— 而 `check-hub.mjs`
的全部意义就是在没有模型的 CI 里跑。

## 决策

中枢**只声明它需要的形状**，不 import 会话层：

```ts
// server/hub/contracts.ts
export interface HubChat { prompt(...); abort(); wake?(...); deliver?(...); ... }
export interface HubDeps { registry; wire; readCard; emit; ... }
```

`index.ts` 在启动时 `initHub({...})` 注入真实实现；`check-hub*.mjs` 注入假实现。
`deps()` 返回冻结对象，没注入就抛 `E_NO_HUB`，不静默降级。

边界由 `check-architecture.mjs` 的 R2 静态守住：`server/hub/**` 不得出现
指向 `chat` / `agents.ts` 的 import（含动态 import）。

## 后果

- 离线检查不需要模型、凭据、会话。
- 新增一个中枢需要的能力 = 往 `HubDeps` 加一个字段 + 在 `index.ts` 注入一处。
- **代价**：`deps()` 是模块级单例，`spawn.ts` / `decisions-flow.ts` 共 16 处读取。
  把它改成参数要动 110 个外部调用点；收益只是「显式」。测试的注入点本来也只有一处，
  所以选择保留单例，但**注入后冻结**、**没注入就报错**。
- 真实的顺序耦合不在 deps，而在 `paths.ts`：常量在模块求值时定型，
  所以测试必须先设 `PI_RUNTIME_DIR` 再 import。这是已知成本，写在脚本头部。

## 备选方案

1. **hub import chat**：形成环，且离线检查拉起整个 SDK。否决。
2. **参数透传 HubDeps**：126 处改动，收益是把「注入」变「传参」。暂不采用。
3. **全局容器（DI 框架）**：为一个进程、一个实例引入容器，成本大于收益。否决。
