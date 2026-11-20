/**
 * 调用统计与原始 payload 的落盘 / 读取。
 *
 * 从 `chat.ts` 拆出来的理由：这是**每会话一份的写入队列**，不是会话生命周期。
 * 三条队列（call stats / payload / ring 清理）以前和 prompt、工具装配混在一个文件里，
 * 改其中一个都要读 3000 行。
 *
 * 接口只暴露行为，不暴露队列：调用方拿不到 `callStatsQueue`，也就不会在别处
 * 再起一条队列、写出两份顺序不一致的记录。
 */
import { appendFile, mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readSessionEntries } from './session-meta.ts';
import { timestampMs, usageOf } from './history.ts';

/** 原始 payload 只保留最近 N 步：再多也没人会翻。 */
const PAYLOAD_RING_SIZE = 20;

function callStatsPathFor(sessionPath: string): string {
	return `${sessionPath}.calls.ndjson`;
}

function payloadDirFor(sessionPath: string): string {
	return `${sessionPath}.payloads`;
}

function payloadFileKey(value: string): string {
	return value.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'unknown';
}

export interface PayloadRecorderContext {
	sessionId(): string;
	/** 会话文件路径；还没落盘时返回 undefined（记录直接跳过）。 */
	sessionPath(): string | undefined;
}

export function createPayloadRecorder(ctx: PayloadRecorderContext) {
	let payloadQueue: Promise<void> = Promise.resolve();
	let callStatsQueue: Promise<void> = Promise.resolve();

	/** assistant message_end 后调用：记录这次调用的耗时、TTFT、用量和 TPS。 */
	function recordCall(
		pending: { startedAt: number; firstTokenAt?: number; model?: string },
		message: any,
	): void {
		const path = ctx.sessionPath();
		if (!path) return;
		const endedAt = Date.now();
		const durationMs = Math.max(0, endedAt - pending.startedAt);
		const ttftMs = pending.firstTokenAt != null ? Math.max(0, pending.firstTokenAt - pending.startedAt) : undefined;
		const generationMs = pending.firstTokenAt != null ? Math.max(0, endedAt - pending.firstTokenAt) : durationMs;
		const usage = usageOf(message) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		const tps = usage.output > 0 && generationMs > 0
			? Number((usage.output / (generationMs / 1000)).toFixed(1))
			: undefined;
		const record = {
			responseId: typeof message?.responseId === 'string' ? message.responseId : undefined,
			startedAt: pending.startedAt,
			firstTokenAt: pending.firstTokenAt,
			endedAt,
			durationMs,
			ttftMs,
			generationMs,
			tps,
			usage,
			model: [message?.provider, message?.model].filter(Boolean).join('/') || pending.model,
		};
		callStatsQueue = callStatsQueue
			.then(() => appendFile(callStatsPathFor(path), `${JSON.stringify(record)}\n`))
			.catch(() => {
				/* 统计写失败不影响主流程 */
			});
	}

	async function readCallStats(path: string): Promise<Map<string, any>> {
		const map = new Map<string, any>();
		try {
			const raw = await readFile(callStatsPathFor(path), 'utf8');
			for (const line of raw.split('\n')) {
				if (!line.trim()) continue;
				try {
					const record = JSON.parse(line);
					if (record?.responseId) map.set(record.responseId, record);
				} catch {
					/* 半行/坏行跳过 */
				}
			}
		} catch {
			/* 还没有调用统计 */
		}
		return map;
	}

	function attachCallStats(data: any, stats: Map<string, any>): void {
		for (const turn of data?.turns ?? []) {
			for (const step of turn.steps ?? []) {
				if (step.responseId && stats.has(step.responseId)) {
					step.call = stats.get(step.responseId);
					continue;
				}
				// 功能上线前的历史调用没有 TTFT；用 session 里的用量/耗时补一个明确标记的估算值。
				if (!step.usage || step.finishedAt == null) continue;
				const startedAt = step.startedAt ?? step.timestamp ?? step.finishedAt;
				const durationMs = Math.max(0, Number(step.finishedAt) - Number(startedAt));
				const output = Number(step.usage.output ?? 0);
				step.call = {
					responseId: step.responseId,
					startedAt,
					endedAt: step.finishedAt,
					durationMs,
					generationMs: durationMs,
					tps: output > 0 && durationMs > 0 ? Number((output / (durationMs / 1000)).toFixed(1)) : undefined,
					usage: step.usage,
					model: step.model,
					approximate: true,
				};
			}
		}
	}

	/** assistant message_end 后调用：写一份原始 payload，并只保留最近 20 个。 */
	function recordPayload(
		pending: { at: number; model?: string; payload: unknown },
		message: any,
	): void {
		const path = ctx.sessionPath();
		if (!path) return;
		const responseId = typeof message?.responseId === 'string' ? message.responseId : '';
		const at = pending.at;
		const model = [message?.provider, message?.model].filter(Boolean).join('/') || pending.model;
		const key = payloadFileKey(responseId || String(at));
		const name = `${String(at).padStart(13, '0')}-${key}.json`;
		const dir = payloadDirFor(path);
		payloadQueue = payloadQueue
			.then(async () => {
				let body: string;
				try {
					body = JSON.stringify({ at, responseId, model, bytes: 0, payload: pending.payload });
					// bytes 要在序列化后才知道，重写一次代价很小；也可以由读取端算
					const bytes = Buffer.byteLength(body);
					body = JSON.stringify({ at, responseId, model, bytes, payload: pending.payload });
				} catch {
					return;
				}
				await mkdir(dir, { recursive: true });
				await writeFile(join(dir, name), body);
				const files = (await readdir(dir)).filter((file) => file.endsWith('.json')).sort();
				for (const old of files.slice(0, Math.max(0, files.length - PAYLOAD_RING_SIZE))) {
					await unlink(join(dir, old)).catch(() => {});
				}
			})
			.catch(() => {
				/* payload 落盘失败不影响主流程 */
			});
	}

	/** 某个思考步对应的原始 provider payload（只有最近 20 步）。 */
	async function trajectoryPayload(stepId: string) {
		const path = ctx.sessionPath();
		let target: any;
		let entries: any[] = [];
		if (path) {
			try {
				entries = await readSessionEntries(path);
			} catch {
				entries = [];
			}
		}
		target = entries.find((entry) => entry?.type === 'message' && entry?.id === stepId);
		const responseId = typeof target?.message?.responseId === 'string' ? target.message.responseId : '';
		const targetTime = timestampMs(target?.timestamp) ?? timestampMs(target?.message?.timestamp);
		const dir = path ? payloadDirFor(path) : '';
		let record: any;
		if (dir) {
			try {
				const files = (await readdir(dir)).filter((file) => file.endsWith('.json')).sort().reverse();
				const wanted = responseId ? `-${payloadFileKey(responseId)}.json` : '';
				const exact = wanted ? files.find((file) => file.endsWith(wanted)) : undefined;
				// responseId 精确匹配不到就视为已移出 20 步窗口，不能拿最近时间硬凑
				const candidates = exact ? [exact] : responseId ? [] : files;
				let bestDiff = Number.POSITIVE_INFINITY;
				for (const file of candidates) {
					try {
						const parsed = JSON.parse(await readFile(join(dir, file), 'utf8'));
						if (exact) {
							record = parsed;
							break;
						}
						if (!targetTime || !Number.isFinite(Number(parsed.at))) continue;
						const diff = Math.abs(Number(parsed.at) - targetTime);
						if (diff <= 10 * 60 * 1000 && diff < bestDiff) {
							bestDiff = diff;
							record = parsed;
						}
					} catch {
						/* 单个坏文件跳过 */
					}
				}
			} catch {
				/* 没有 payload 目录就是未记录 */
			}
		}
		if (!record?.payload) {
			return {
				sessionId: ctx.sessionId(),
				stepId,
				targetFound: Boolean(target),
				available: false,
				reason: '原始 payload 只保留最近 20 步；该步未记录（功能上线前或已被移出）。',
			};
		}
		return {
			sessionId: ctx.sessionId(),
			stepId,
			targetFound: Boolean(target),
			available: true,
			responseId: record.responseId,
			at: record.at,
			model: record.model,
			bytes: record.bytes ?? Buffer.byteLength(JSON.stringify(record.payload)),
			payload: record.payload,
		};
	}

	return { recordCall, readCallStats, attachCallStats, recordPayload, trajectoryPayload };
}
