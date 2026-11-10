/**
 * 工具装配审计：append-only JSONL，照 `credential-audit.jsonl` 的先例。
 *
 * 为什么需要它："卡里配了、实际没装上"在这个仓库出现过多次（PI_TOOLS vs 设置勾选、
 * mainAgent 声明不存在的工具）。stderr 重启就没了，也回答不了"上周那个会话为什么没有
 * web_search"。这里只记**装配结果与异常**，不记每次成功调用（callStats 已经管用量）。
 *
 * 不记参数：凭据工具的入参可能含敏感信息，审计文件不该成为第二份泄漏面。
 */

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const RUNTIME_DIR = resolve(process.env.PI_RUNTIME_DIR ?? join(import.meta.dirname ?? '.', '..', 'runtime'));

export const TOOL_AUDIT_FILE = resolve(process.env.PI_TOOL_AUDIT_FILE ?? join(RUNTIME_DIR, 'tool-audit.jsonl'));

/** 单个文件的上限；超过就滚动一份 `.1`（保留一份即可，便于排障，不追求长期归档）。 */
const MAX_BYTES = 5 * 1024 * 1024;
let warned = false;

export interface ToolAuditEntry {
	phase: 'create' | 'reopen' | 'reconcile' | 'runtime';
	sessionId?: string;
	chatId?: string;
	cardId?: string | null;
	specHash?: string;
	registry?: 'discovered' | 'static';
	omitted?: { name: string; reason: string }[];
	adjusted?: { name: string; from: string; to: string; reason: string }[];
	drift?: { from: string; to: string; at: number } | null;
	tool?: string;
	status?: string;
	message?: string;
	mcp?: unknown;
}

/** 追加一条审计。失败只吵一次：审计坏了不能拖垮会话。 */
export function appendToolAudit(entry: ToolAuditEntry): void {
	try {
		mkdirSync(dirname(TOOL_AUDIT_FILE), { recursive: true });
		try {
			if (statSync(TOOL_AUDIT_FILE).size > MAX_BYTES) renameSync(TOOL_AUDIT_FILE, `${TOOL_AUDIT_FILE}.1`);
		} catch {
			/* 文件还不存在 */
		}
		appendFileSync(TOOL_AUDIT_FILE, `${JSON.stringify({ at: Date.now(), ...entry })}\n`, 'utf8');
	} catch (error) {
		if (warned) return;
		warned = true;
		process.stderr.write(
			`[tool-audit] 写入失败，后续不再提示：${error instanceof Error ? error.message : String(error)}\n`,
		);
	}
}
