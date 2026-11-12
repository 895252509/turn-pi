/**
 * 技能在 Agent 页上的展示层。
 *
 * 技能只有一条投递通道：技能库的内容寻址 store → `server/skills.ts` 的
 * `loadSkillComposition(refs)` → loader 的 `additionalSkillPaths`（原生、按需）。
 * 曾经还有第二条"把 SKILL.md 全文注入一条消息"的通道，已删：
 *   - 同一份内容会被送两遍（一份全文 + 一个按需入口）；
 *   - 它的 `@sha256` 校验比的是 SKILL.md 内容 hash，而引用里存的是 store 的 treeHash，
 *     两者语义不同 → 带 hash 的引用永远判"不符"、静默跳过；
 *   - hash 的归属本来就该在组合层：`resolveRef` 按 treeHash 前缀选具体那份（见 skills.ts）。
 */

import { listSkills } from './skills.ts';

/** 模板页的技能勾选项（/api/agents 用）。
 *
 * 不报 `injected`："这个技能是否生效"只由当前那张卡的 `skills` 回答，库级没有"谁在用"这回事。
 */
export async function availableSkills(): Promise<
	{ id: string; state: string; version: string; main: string }[]
> {
	const snapshot = await listSkills();
	return snapshot.entries.map((entry) => ({
		id: entry.name,
		// trust 直接当状态展示：audited / unreviewed / blocked
		state: entry.trust,
		version: entry.treeHash.slice(0, 12),
		main: entry.specFields.description || entry.name,
	}));
}
