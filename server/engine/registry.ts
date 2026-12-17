/**
 * 会话注册表（S7-4d）：会话生命周期的唯一所有者。
 *
 * 从 `session.ts` 搬出来：`Session` 是「一段对话」，注册表是「现在有哪些对话在内存里」。
 * 两件事的变化轴不同——前者随执行逻辑改（S7-4 还要继续搬），后者几乎不动。
 *
 * 这里只依赖 `Session` 的构造与查找，不认识 hub：hub 拿到的是 `Engine`（本类的实例），
 * `sessionId` 就是全部契约。
 */
import type { AgentCardSpec } from '../agent/types.ts';
import type { CodemodeMode } from '../session-config.ts';
import { Session } from './session.ts';
import { findSessionInfo } from '../chat/catalog.ts';

export class ChatRegistry {
	/** 键是 pi sessionId：同一段对话无论谁在看都只有一份，切走不销毁。 */
	private chats = new Map<string, Session>();
	private clientIds = new Map<string, string>();
	/** 正在按磁盘会话捞回来的 Session：并发请求共用同一个 Promise，别建两份。 */
	private resuming = new Map<string, Promise<Session | undefined>>();
	private sweeper?: NodeJS.Timeout;

	/** 新建对话：还没有 sessionId，先建再用 chat.sessionId 登记 */
	async start(options: {
		clientId: string;
		agentId: string;
		domain: string;
		workspaceId?: string;
		worktree?: {
			baseRef?: string;
			planId?: string;
			stepId?: string;
			taskId?: string;
			sessionId?: string;
		};
		/** 复用已有 worktree（收尾冲突处理）。 */
		worktreeId?: string;
		/** 树与计划的归属（新树 / 复用树都在启动时写全）。 */
		worktreeLink?: { planId?: string; stepId?: string; taskId?: string };
		codemode?: CodemodeMode;
		card?: AgentCardSpec;
		/** 中枢派活：班次归属。 */
		hub?: { taskId: string; parentSessionId: string; depth: number };
		/** 首条消息前在 UI 选定的模型；新会话用它覆盖默认/模板模型。 */
		model?: string;
		/** 首条消息前在 UI 选定的思考等级；新会话用它覆盖模板默认。 */
		thinking?: string;
	}): Promise<Session> {
		const chat = await Session.create({
			id: options.clientId,
			agentId: options.agentId,
			domain: options.domain,
			workspaceId: options.workspaceId,
			worktree: options.worktree,
			worktreeId: options.worktreeId,
			worktreeLink: options.worktreeLink,
			codemode: options.codemode,
			card: options.card,
			hub: options.hub,
			model: options.model,
			thinking: options.thinking,
		});
		this.register(options.clientId, chat);
		return chat;
	}

	/** 打开已有对话：按 sessionId 找文件 */
	async open(options: { clientId: string; agentId: string; domain: string; sessionId: string; card?: AgentCardSpec }): Promise<Session> {
		const existing = this.chats.get(options.sessionId);
		if (existing) {
			this.clientIds.set(options.clientId, options.sessionId);
			return existing;
		}
		const entry = await findSessionInfo(options.sessionId);
		if (!entry) throw new Error(`session not found: ${options.sessionId}`);
		const chat = await Session.create({
			id: options.clientId,
			agentId: options.agentId,
			domain: options.domain,
			sessionPath: entry.path,
			card: options.card,
		});
		this.register(options.clientId, chat);
		return chat;
	}

	/**
	 * 需要 Session 的接口（切模型 / 改思考等级 / 压上下文）走这个：会话可能已被空闲 sweeper 回收，
	 * 或者服务重启后内存里根本没建过。这两件事用户都看不见，所以按磁盘会话把 Session 捞回来，
	 * 而不是把 "session not found" 抛给 UI（rename 早就是这么兜的，这里补齐）。
	 */
	async resume(options: { sessionId: string; agentId?: string; domain?: string }): Promise<Session | undefined> {
		const existing = this.chats.get(options.sessionId);
		if (existing) return existing;
		const inflight = this.resuming.get(options.sessionId);
		if (inflight) return inflight;
		const task = (async () => {
			const entry = await findSessionInfo(options.sessionId);
			if (!entry) return undefined;
			// 用独立 id 注册：别覆盖当前标签页 clientId → chat 的映射（那是 /api/session/open 的活）。
			return await this.open({
				clientId: `resume-${entry.id.slice(0, 8)}`,
				agentId: options.agentId ?? `web-${entry.id.slice(0, 8)}`,
				domain: options.domain ?? 'general',
				sessionId: entry.id,
			});
		})().finally(() => {
			this.resuming.delete(options.sessionId);
		});
		this.resuming.set(options.sessionId, task);
		return task;
	}

	private register(clientId: string, chat: Session) {
		this.chats.set(chat.sessionId, chat);
		this.clientIds.set(clientId, chat.sessionId);
		this.chats.set(clientId, chat); // 兼容按 clientId 查找（同一 chat 实例）
		this.startSweeper();
	}

	find(clientIdOrSessionId: string): Session | undefined {
		return this.chats.get(clientIdOrSessionId);
	}

	/** 后台清理：空闲超过 30 分钟且不在生成的会话 */
	private startSweeper() {
		if (this.sweeper) return;
		this.sweeper = setInterval(() => {
			const cutoff = Date.now() - 30 * 60_000;
			for (const [key, chat] of [...this.chats.entries()]) {
				if (chat.busy || chat.hubLocked || chat.lastActiveAt > cutoff) continue;
				chat.dispose('idle');
				for (const [k, v] of [...this.chats.entries()]) if (v === chat) this.chats.delete(k);
				for (const [k, v] of [...this.clientIds.entries()]) if (v === chat.sessionId) this.clientIds.delete(k);
			}
		}, 5 * 60_000);
		this.sweeper.unref?.();
	}

	all(): Session[] {
		return [...new Set(this.chats.values())];
	}

	disposeAll() {
		for (const chat of this.all()) chat.dispose('shutdown');
		this.chats.clear();
		this.clientIds.clear();
	}
}
