/**
 * 环境默认值：模型、内置工具集、产品固定出口。
 *
 * 这些常量以前住在 `chat.ts` 顶层，脚本（`check-agent-card` / `check-agent-spec` /
 * `check-tools`）为了读一个 `TOOLS` 就把整个会话层拉起来。现在它们是叶子。
 */

export const PROVIDER = process.env.PI_PROVIDER ?? 'opencode-go';
export const MODEL_ID = process.env.PI_MODEL ?? 'deepseek-v4.1-flash';

/**
 * 内置工具集。名字与 SDK 的 base tools 一致；`codemode` 必须出现在创建期白名单里
 * 才会被注册：不在列表里 = 连 SDK 都不知道有这个工具。
 */
export const TOOLS = (process.env.PI_TOOLS ?? 'read,grep,find,ls,bash,edit,write,codemode')
	.split(',')
	.map((tool) => tool.trim())
	.filter(Boolean);

/** 产品固定出口：CARD 关不掉，显式 exclude 也摘不掉。 */
export const PINNED_TOOLS = ['cred_list', 'cred_use'];
