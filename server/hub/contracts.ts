/**
 * 中枢与会话层的契约（依赖倒置点）。
 *
 * `hub/*` 不 import `chat/*` / `agents.ts`：那会形成环，也会让离线检查拉起整个 SDK。
 * 这里只声明中枢需要的形状，由 `index.ts` 在 `initHub` 时注入。
 */
import { hubError } from './util.ts';
import { initInbox } from './inbox.ts';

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
	on?(event: 'settled', listener: () => void): () => void;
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
}

export interface HubDeps {
	registry: HubRegistry;
	wire(chat: HubChat): void;
	readCard(id: string): Promise<HubCard | undefined>;
	listCards(): Promise<HubCard[]>;
	forkCard(input: { from: 'base'; name: string; domain: string; description: string; prompt: string }): Promise<HubCard>;
	countAgents(): Promise<number>;
	/** 不给 id = 默认工作区。 */
	workspaceInfo(id?: string): { id: string; kind: string; readonly: boolean } | undefined;
	/** 实时判定：工作区此刻是不是 git。缓存里的 `kind` 会过期（用户刚初始化过仓库）。 */
	isGitWorkspace?(id?: string): Promise<boolean>;
	isWriteTool(name: string): boolean;
	isApprovalPending(sessionId: string): boolean;
	emit(event: 'hub_task' | 'hub_message' | 'hub_decision', payload: unknown): void;
}

let hubDeps: HubDeps | null = null;

export function initHub(next: HubDeps): void {
	hubDeps = next;
	initInbox({ emit: next.emit });
}

export function deps(): HubDeps {
	if (!hubDeps) throw hubError('E_NO_HUB', '中枢未初始化：先调用 initHub()');
	return hubDeps;
}

