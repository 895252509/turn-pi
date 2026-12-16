/**
 * 中枢与会话层的契约（依赖倒置点）。
 *
 * `hub/*` 不 import `chat/*` / `agents.ts`：那会形成环，也会让离线检查拉起整个 SDK。
 * 这里只声明中枢需要的形状，由 `index.ts` 在 `initHub` 时注入。
 */
import { hubError } from './util.ts';
import { initInbox } from './inbox.ts';
import type { Task } from './task-store.ts';
import type { CardMetaPatch } from '../agent/types.ts';

/* ------------------------------ 运行时（S2） ------------------------------ */

/**
 * 中枢不 import `chat.ts` / `agents.ts`：那会形成 hub ⇄ chat ⇄ agents 的环，
 * 也会让离线检查把整个 SDK 拉起来。这里只声明它需要的形状，由 `index.ts` 注入。
 */
export interface HubChat {
	readonly id: string;
	readonly sessionId: string;
	readonly busy: boolean;
	readonly worktreeId?: string;
	prompt(text: string, mode?: 'prompt' | 'steer' | 'followUp', images?: unknown, references?: unknown): Promise<void>;
	abort(): Promise<void>;
	setHubLocked?(locked: boolean): void;
	/** 用量：`usage` 是会话累计 token（数字或 SDK 的 totals 对象），不是上下文占用。 */
	stats?(): { usage?: number | { total?: number }; toolCalls?: number };
	/** 中枢只关心两个边界：一轮开始（turn）和一轮结束（settled）。 */
	on?(event: 'turn', listener: (payload: { at: number }) => void): () => void;
	/** `outcome` 缺省按 completed 处理（旧假会话只发空事件）；真会话总是带本轮真实结果。 */
	on?(
		event: 'settled',
		listener: (payload?: { outcome?: 'completed' | 'error' | 'aborted' }) => void,
	): () => void;
	/** 中枢叫醒：有子任务结果就起一轮；忙时只记 pending。urgent = 跳过前导节流。 */
	wake?(options?: { urgent?: boolean }): Promise<void>;
	/** 决策交棒后的投递：不走 HTTP 的 hubLocked 限制；忙就 steer，闲就 prompt。 */
	deliver?(text: string): Promise<void>;
	/** `hub_ask` 之后本轮工具闸门：true = 后续工具调用一律拒绝。 */
	setAwaitingDecision?(value: boolean): void;
}

export interface HubRegistry {
	start(options: any): Promise<HubChat>;
	open(options: any): Promise<HubChat>;
	find(key: string): HubChat | undefined;
}

export interface HubCard {
	id: string;
	kind: string;
	domain?: string;
	maxActive: number;
	tools: string[];
	/**
	 * fork / 合并元数据（临时卡生命周期，见 `docs/plan_hub-card-fork-merge.md`）。
	 * 可选：离线检查的假 deps 只给前五个字段也能跑——缺 = 老卡（不是临时卡、没退役）。
	 */
	forkOf?: string | null;
	ephemeral?: boolean;
	forkTaskId?: string | null;
	mergedInto?: string | null;
	mergedAt?: string | null;
	mergedFrom?: string | null;
	mergedPartial?: boolean;
	retired?: boolean;
	/** 待合回的字段名（finalize 的「有差异」分支）。 */
	pendingConfigMerge?: string[] | null;
}

export interface HubDeps {
	registry: HubRegistry;
	wire(chat: HubChat): void;
	readCard(id: string): Promise<HubCard | undefined>;
	listCards(): Promise<HubCard[]>;
	/**
	 * `from` 是**任意已有卡 id**（默认 base）：非 base 的 fork 出临时卡（`forkOf` / `ephemeral`），
	 * base 的 fork 出新岗位（永不合并回 base）。
	 */
	forkCard(input: {
		from: string;
		name: string;
		domain: string;
		description: string;
		prompt: string;
	}): Promise<HubCard>;
	/**
	 * 写卡的 fork / 合并元数据（只碰 frontmatter 这几项，不碰正文）：由 `index.ts` 落到 `patchCardMeta`。
	 * 可选：假 deps 不给时合并路径只跳过（旧用例里没有临时卡，不该为此改 40 个脚本）。
	 */
	patchCardMeta?(id: string, patch: CardMetaPatch): Promise<HubCard | undefined>;
	countAgents(): Promise<number>;
	/** 不给 id = 默认工作区。 */
	workspaceInfo(id?: string): { id: string; kind: string; readonly: boolean; root?: string } | undefined;
	/** 实时判定：工作区此刻是不是 git。缓存里的 `kind` 会过期（用户刚初始化过仓库）。 */
	isGitWorkspace?(id?: string): Promise<boolean>;
	isWriteTool(name: string): boolean;
	isApprovalPending(sessionId: string): boolean;
	/**
	 * 给班次会话挂轮次钩子（`spawn.ts` 的 `attachTaskLifecycle`）：turn / settled 记账、暂停消化、
	 * 没交卷提醒、用量回收都在那里面。**启动自动续跑（K12）重开的会话也必须挂回同一套**，
	 * 否则续跑出来的任务不记 activeMs、不催收尾，和正常派活的班次行为不一致。
	 *
	 * 放在注入点而不是直接 import：中枢不允许 import `spawn.ts`（会成环）。可选：
	 * 离线检查的假 deps 不给也能跑（空的不是错误，只是没钩子）。
	 */
	attachTaskSession?(task: Task, chat: HubChat): void;
	/** 收尾归档：写会话侧的 UI 元数据（hub 不认识 catalog）。 */
	archiveSession?(sessionId: string): Promise<unknown>;
	/**
	 * 子卡相对父卡的**配置**差异字段名（空数组 = 无差异）。注入 `mergeDiff().changes.map(c => c.field)`。
	 * 没注入 / 抛错 = 「算不出来」→ finalize **一律保留**（只有确证零差异才删）。
	 */
	configChanges?(id: string): Promise<string[]>;
	/**
	 * 把整张卡目录移进回收站（`runtime/agents/.trash/<id>-<ts>`）。守卫四条在实现里（`agent/cards.ts`）。
	 * 没注入 → finalize 退回「只标 `retired`、不删」（旧用例里没有临时卡，不该为此改 40 个脚本）。
	 */
	trashCard?(id: string): Promise<{ ok: boolean; reason?: string; trashed?: string }>;
	/**
	 * 把子卡的 `MEMORY.md` + journal 副本 + `meta.json` 送进父卡 `incoming/<id>/`。
	 * 删卡的前置条件（D6）：送不到就不删。
	 *
	 * **差分过滤**：子卡的 `MEMORY.md` 与卡上 `memoryDocHash` 逐字节相同时返回
	 * `{ delivered: true, reason: 'unchanged' }` 且**什么都不写**（设计稿 §3.2）。调用方照常往下走：
	 * 它不是失败，而是「本就不必归档」——`trashCard` 守卫 3 对这个态开了口子。
	 */
	deliverIncomingMemory?(id: string): Promise<{ delivered: boolean; reason?: string }>;
	emit(event: 'hub_task' | 'hub_message' | 'hub_decision' | 'hub_plan', payload: unknown): void;
}

/**
 * 组合根：`index.ts` 注入一次真实实现；`scripts/check-hub*.mjs` 每个用例注入一份假实现。
 *
 * 为什么仍然是模块级单例，而不是把 `HubDeps` 一路透传成参数：
 * 中枢是单进程单实例的领域（一个 runtime 目录、一份任务索引、一个串行闸门），
 * 而 `deps()` 在 `spawn.ts` / `decisions-flow.ts` 里有 16 处读取，外部调用点 110 处。
 * 参数化的收益是「显式」，成本是把这 126 处全部改一遍、并让每个调用方都得自己
 * 拿到 deps —— 而真正需要换实现的只有测试，测试的注入点也只有一个。
 *
 * 守住的边界：
 *  - **注入后不可变**：`Object.freeze`，防止运行期某个分支悄悄改掉 `emit` / `registry`；
 *  - **没注入就报错**：`deps()` 抛 `E_NO_HUB`，不静默降级；
 *  - **允许重复注入**：测试按用例换假实现；生产只有 `index.ts` 一处调用。
 *
 * 顺序耦合的真实来源不是这里，而是 `paths.ts` 的模块级常量：测试必须先设
 * `PI_RUNTIME_DIR` 再 import（见 `scripts/check-hub.mjs` 头部）。
 */
let hubDeps: Readonly<HubDeps> | null = null;

export function initHub(next: HubDeps): void {
	hubDeps = Object.freeze({ ...next });
	initInbox({ emit: next.emit });
}

export function deps(): Readonly<HubDeps> {
	if (!hubDeps) throw hubError('E_NO_HUB', '中枢未初始化：先调用 initHub()');
	return hubDeps;
}

