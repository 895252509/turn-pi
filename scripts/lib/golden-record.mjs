/**
 * 冻结基线的重录工具：逐项差异 + 「真变更」闸门。
 *
 * 为什么重录要单独抽出来：`--record` 一按就把当前行为写成「正确」。如果它静默覆盖，
 * 任何行为漂移（工具集变了、specHash 变了）都会跟着一起被洗白。这里把两件事分开：
 *   - `goldenDiff`：逐项列出「哪几个 key 变了、旧值→新值」（重录时必须打给人看）；
 *   - `specChangeProblems`：`tools` / `specHash` / `omitted` 的变化是真变更，必须单独审，
 *     不许被「顺手 --record」带过去（脚本里要用 `--allow-spec-change` 显式承认）。
 *
 * 只比 key、不猜语义：值一律 `JSON.stringify` 后比较，数组/对象也按字面逐字比。
 */
export const SPEC_KEYS = Object.freeze(['tools', 'specHash', 'omitted']);

/** 逐项差异：`[{ case, key, from, to }]`，顺序稳定（case / key 都排序）。 */
export function goldenDiff(expected, observed) {
	const diff = [];
	const names = [...new Set([...Object.keys(expected ?? {}), ...Object.keys(observed ?? {})])].sort();
	for (const name of names) {
		const before = expected?.[name] ?? {};
		const after = observed?.[name] ?? {};
		const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
		for (const key of keys) {
			const from = JSON.stringify(before[key]);
			const to = JSON.stringify(after[key]);
			if (from !== to) diff.push({ case: name, key, from, to });
		}
	}
	return diff;
}

/** 差异里有没有「真变更」（tools / specHash / omitted）。返回人读清单，空数组 = 只是 system prompt 文案变了。 */
export function specChangeProblems(diff) {
	return diff
		.filter((item) => SPEC_KEYS.includes(item.key))
		.map((item) => `${item.case}.${item.key}：旧 ${item.from} → 新 ${item.to}`);
}
