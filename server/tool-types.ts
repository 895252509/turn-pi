/**
 * 工具元数据类型：注册表（server/tools.ts）、自定义工具（server/custom-tools.ts）、
 * 解析器（server/tools.ts）共用的形状。
 *
 * 为什么单独一个文件：`custom-tools.ts` 和 `tools.ts` 互相需要对方的类型，
 * 类型放在任一边都会形成环。这里只有类型，没有运行时依赖，`scripts/check-tools.mjs`
 * 也能放心 import。
 */

export type ToolKind = 'builtin' | 'sdk' | 'extension' | 'mcp';

/** 能力标签：只读工作区/权限判断只认它，不再硬编码工具名。 */
export type ToolTag = 'write' | 'network' | 'credential' | 'meta';

export type ToolStatus = 'available' | 'not-connected' | 'unknown';

/** 注册表里的静态元数据（不依赖会话）。 */
export interface ToolMeta {
	name: string;
	label?: string;
	description?: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters?: unknown;
	kind: ToolKind;
	tags: ToolTag[];
	/** 发现段新增的工具没有可信标签：只读工作区按“未知能力”保守处理。static 段可以缺省（= known）。 */
	tagsKnown?: boolean;
	/** 产品固定出口：卡关不掉。 */
	pinned?: boolean;
	/** 默认卡合成时的初始值；空 = 不默认开启。 */
	defaultOn?: boolean;
	/** 只有领了任务的班次才有（resolver 按 facts.taskId 注入，不写进 CARD）。 */
	requiresTask?: boolean;
	/** 只有 domain / variant 岗位才有（resolver 按 facts.memoryAgentId 注入，不写进 CARD）。 */
	requiresMemory?: boolean;
	/** 只能从 codemode 脚本调用（含 toolExposure 里单工具覆盖成 codemode 的 MCP 服务器）。 */
	requiresCodemode?: boolean;
	/** 来源说明（扩展路径 / MCP server / builtin:codemode）。 */
	source?: string;
	/** SDK exposure：direct / model-only / codemode / deferred / hidden。静态段可空。 */
	exposure?: string;
	/** SDK 原生分组，仅展示用。 */
	namespace?: { name: string; description?: string };
}

/** 目录条目 = 静态元数据 + 当前可用状态。 */
export interface ToolSpec extends ToolMeta {
	status: ToolStatus;
}
