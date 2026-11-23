/**
 * 预约唤醒的投递端（工具 `wake_me`）：开机补臂 + 每 1 秒扫一次 + 到点把便条送回会话。
 *
 * 为什么在 engine 而不是 hub：到点要做两件只有会话层能做的事——
 * 「按 sessionId 从磁盘把会话捞回来」（`registry.open`）和「prompt 它」（`Session.prompt`）。
 * 这里不认识任务、收件箱和记忆，所以**不 import hub**；班次会话根本拿不到这个工具
 * （`tools.ts` 的 `notForTask`），重启中断的任务仍然由主脑 `hub_send` 续跑。
 *
 * 为什么不用 `bridge.wake()`：那是中枢叫醒（有未读才醒 + 2 分钟合并 + `hubLocked`
 * 直接 return）。这里的时间是模型自己点的，节流不该改写它；便条本身就是消息，
 * 不走收件箱，也就不会被「排空 → 注入 <hub-result>」那条链当成资料重排一遍。
 *
 * 记录在 `runtime/wakes/<sessionId>.json`（见 `server/wake-store.ts`），
 * 所以进程重启不丢：开机把索引读回来，到点照常投递。
 */

import {
	claimWake,
	dueWakes,
	currentBootId,
	dropWake,
	finishWake,
	initWakeStore,
	releaseWake,
	type WakeRecord,
} from '../wake-store.ts';

/** 建议的最小可用面：`Session` 结构上满足它，检查脚本可以给假实现。 */
export interface WakeChat {
	readonly id: string;
	readonly sessionId: string;
	readonly busy: boolean;
	/** 班次会话为 true：它不该有便条，真出现了也不要叫醒（它会绕过中枢的续跑流程）。 */
	readonly hubLocked?: boolean;
	prompt(text: string, mode?: 'prompt' | 'steer' | 'followUp'): Promise<void>;
}

export interface WakeRegistry {
	find(key: string): WakeChat | undefined;
	open(options: {
		clientId: string;
		agentId: string;
		domain: string;
		sessionId: string;
	}): Promise<WakeChat>;
}

export interface WakemeDeps {
	registry: WakeRegistry;
	/** 开出来的会话要接上事件出口，否则前端看不到它在跑。 */
	wire(chat: WakeChat): void;
}

/**
 * 扫描间隔：到点误差 0–1 秒。
 *
 * 定时用法（模型每轮末尾自己续约）要的是秒级精度：5 秒一轮的误差会一点点吃掉间隔，
 * 而且「600 秒减掉本轮耗时」这种估算也会被这 5 秒带偏。1 秒一轮并不贵——`dueWakes`
 * 只过滤内存索引，只有真到点才碰磁盘认领，单飞保证上一轮没跑完时不会叠第二轮。
 */
export const WAKE_SWEEP_MS = 1_000;

let deps: WakemeDeps | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
/** 单飞：上一轮还卡在 open / prompt 上时不再开一轮。 */
let sweeping = false;

export async function initWakeme(input: WakemeDeps, now = Date.now()): Promise<void> {
	deps = input;
	const restored = await initWakeStore(now);
	if (restored) {
		process.stdout.write(`[wake] 恢复 ${restored} 条预约唤醒（到点后回到各自会话）\n`);
	}
	if (timer) return;
	timer = setInterval(() => {
		void sweepWakes().catch((error) => {
			process.stderr.write(`[wake] 扫描失败：${errorText(error)}\n`);
		});
	}, WAKE_SWEEP_MS);
	timer.unref?.();
}

export function stopWakeme(): void {
	if (timer) clearInterval(timer);
	timer = undefined;
}

export type WakeFireOutcome = 'sent' | 'retry' | 'dropped' | 'skipped';

/** 把到点的记录送出去。返回本次真正唤醒的 sessionId（检查脚本用）。 */
export async function sweepWakes(now = Date.now()): Promise<string[]> {
	if (!deps || sweeping) return [];
	sweeping = true;
	const sent: string[] = [];
	try {
		for (const record of dueWakes(now)) {
			const outcome = await fireWake(record, now, deps);
			if (outcome === 'sent') sent.push(record.sessionId);
		}
	} finally {
		sweeping = false;
	}
	return sent;
}

async function fireWake(record: WakeRecord, now: number, injected: WakemeDeps): Promise<WakeFireOutcome> {
	if (!(await claimWake(record))) return 'skipped';

	let chat: WakeChat | undefined;
	try {
		chat =
			injected.registry.find(record.sessionId) ??
			(await injected.registry.open({
				clientId: `wake:${record.id}`,
				// 老会话可能没有 agent 记录：退回打开历史会话时用的兜底 id，仍然能按磁盘会话恢复。
				agentId: record.agent?.trim() || `web-${record.sessionId.slice(0, 8)}`,
				domain: record.domain?.trim() || 'general',
				sessionId: record.sessionId,
			}));
		injected.wire(chat);
	} catch (error) {
		const outcome = await releaseWake(record, errorText(error), now);
		if (outcome === 'dropped') {
			process.stderr.write(`[wake] 放弃 ${record.sessionId}：会话打不开（${errorText(error)}）\n`);
			return 'dropped';
		}
		return 'retry';
	}

	// 班次会话（hubLocked）没有这个工具；真出现记录就丢弃：绕过中枢续跑会留下一个
	// running 之外的任务状态，比不叫醒更糟。
	if (chat.hubLocked) {
		await dropWake(record);
		process.stderr.write(`[wake] 丢弃 ${record.id}：${record.sessionId} 是班次会话（重启续跑归中枢）\n`);
		return 'dropped';
	}

	const text = renderWakePrompt(record, {
		bootId: currentBootId(),
		restarted: record.bootId !== currentBootId(),
		uptimeMs: Math.round(process.uptime() * 1000),
	});
	try {
		// 不 await 整轮：`Session.prompt` 会等到这一轮结束才 resolve，sweep 不能被它拖住。
		// 忙的时候排队（followUp），别打断正在生成的轮次。
		void chat.prompt(text, chat.busy ? 'followUp' : 'prompt').catch((error) => {
			process.stderr.write(`[wake] 唤醒 ${record.sessionId} 失败：${errorText(error)}\n`);
		});
	} catch (error) {
		const outcome = await releaseWake(record, errorText(error), now);
		return outcome === 'dropped' ? 'dropped' : 'retry';
	}
	await finishWake(record);
	process.stdout.write(`[wake] 已唤醒 ${record.sessionId}（${record.id}）\n`);
	return 'sent';
}

export interface WakePromptInfo {
	bootId: string;
	restarted: boolean;
	uptimeMs: number;
}

/**
 * 到点投递的正文。第一行是标记（会话里一眼能看出它不是用户说的话），
 * 第二行回答「到底重启了没有」——模型据此决定要不要先确认服务在跑。
 */
export function renderWakePrompt(record: WakeRecord, info: WakePromptInfo): string {
	const lines = [`[预约唤醒 · ${new Date(record.dueAt).toISOString()}]`];
	if (info.restarted) {
		const seconds = Math.max(0, Math.round(info.uptimeMs / 1000));
		lines.push(
			`服务在约 ${seconds} 秒前重启过（预约时 boot=${record.bootId}，现在 ${info.bootId}）。`,
		);
	} else {
		// 定时唤醒是正当用法，别写成「没重启 = 改动没生效」：这行只报事实，
		// 要不要先确认服务在跑，由模型按自己留的 prompt 判断。
		lines.push('本次没有观察到进程重启（boot 未变：定时唤醒，或改动没触发 `node --watch`）。');
	}
	lines.push('你当时留的提示词：', record.prompt, '', '（这条是定时器送达的提醒，不是用户新发的消息。）');
	return lines.join('\n');
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
