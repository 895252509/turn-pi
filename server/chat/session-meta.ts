/**
 * 会话的 custom entry：codemode 策略、模板 id、班次归属、装配指纹。
 *
 * 这些是「会话元数据」，不进上下文、也不属于历史渲染。拆出来后 chat.ts 只负责
 * 读写它们（`persist*` 方法），解析逻辑不再散在 3000 行里。
 */
import { readFile } from 'node:fs/promises';
import { getSessionSnapshot } from '../session-snapshots.ts';
import type { CodemodeMode } from '../session-config.ts';

/** codemode 策略存在 session 自定义 entry 里（不参与上下文），会话内不允许再改。 */
export const CODEMODE_ENTRY_TYPE = 'codemode-mode';
/** 会话建在哪个 AgentTemplate 上（custom entry，不参与上下文）。 */
export const TEMPLATE_ENTRY_TYPE = 'agent-template';
/** 班次归属（custom entry，不参与上下文）：这个会话是哪个任务、谁派的。 */
export const HUB_TASK_ENTRY_TYPE = 'hub-task';
/**
 * 会话待办（custom entry，不参与上下文）：`todo` 工具的落盘载体，最后一条即当前状态。
 * 键名跟着工具一起从 `session-plan` 改成 `session-todo`（2026-12 全量改名）。改之前核对过
 * 现有会话：全部会话目录按 inode 去重后 474 个 JSONL / 95039 行里 `customType === 'session-plan'`
 * 的真条目 0 条，所以不留兼容分支；只有旧备份 / 导出的会话才会读到空待办。
 */
export const SESSION_TODO_ENTRY_TYPE = 'session-todo';

/** 从会话文件读回 AgentTemplate id：取最后一条记录；没有记录（旧会话 / 默认工具集）= undefined。 */
export async function readTemplateId(path: string): Promise<string | undefined> {
	return (await getSessionSnapshot(path))?.templateId;
}

/** 从会话文件读回班次任务 id：重开后 hub_report / 续跑靠它认领。 */
export async function readHubTaskId(path: string): Promise<string | undefined> {
	return (await getSessionSnapshot(path))?.hubTaskId;
}

/** 从会话文件读回装配指纹：取最后一条 `agent-assembly` custom entry。 */
export async function readAssemblyHash(path: string): Promise<string | undefined> {
	const entries = await readSessionEntries(path);
	let hash: string | undefined;
	for (const entry of entries) {
		if (entry?.type === 'custom' && entry.customType === 'agent-assembly' && typeof entry.data?.specHash === 'string') {
			hash = entry.data.specHash;
		}
	}
	return hash;
}

/** 从会话文件读回策略：取最后一条记录；没有记录（旧会话）= undefined。 */
export async function readCodemodeMode(path: string): Promise<CodemodeMode | undefined> {
	return (await getSessionSnapshot(path))?.codemode;
}

/** 读取 pi session JSONL；损坏的行直接跳过，不让整份轨迹失败。 */
export async function readSessionEntries(path: string): Promise<any[]> {
	const raw = await readFile(path, 'utf8');
	return raw
		.split('\n')
		.filter(Boolean)
		.map((line) => {
			try {
				return JSON.parse(line);
			} catch {
				return null;
			}
		})
		.filter(Boolean);
}

