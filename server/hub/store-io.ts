/**
 * 存储层的写盘与告警（**只有 store 用**；`fold` / `format` 层不许 import 它）。
 *
 * 为什么单独一个文件：任务事件（`tasks/<id>.jsonl`）与计划判断（`judgments.jsonl`）是**两份只追加的账本**，
 * 「一行一条、写完 fsync 再关」这条纪律以前在两个 store 里各抄了一遍；抄第二遍就会漂
 * （一边 fsync 一边不 fsync 的账本，重启后对不上，而且没人看得出来）。
 */
import { open } from 'node:fs/promises';

/** 每个 store 一份的「同一句告警只吵一次」（去重表不跨 store 共享：两个目录的告警各算各的）。 */
export function warner(): (key: string, error: unknown) => void {
	const warned = new Set<string>();
	return (key, error) => {
		if (warned.has(key)) return;
		warned.add(key);
		process.stderr.write(`[hub] ${key}：${error instanceof Error ? error.message : String(error)}\n`);
	};
}

/**
 * 写一段文本 + `fsync` 再关：**落盘才算数**。
 *
 * `'a'` 用于只追加的历史（一行一条，永不重写已有行）；`'w'` 用于结构这类整份写的文档
 * （调用方自己 `rename` 做原子换）。两者共用这一条，别再各写一遍 open/try/finally。
 */
export async function writeAndSync(path: string, text: string, flags: 'a' | 'w'): Promise<void> {
	const handle = await open(path, flags);
	try {
		await handle.write(text);
		await handle.sync();
	} finally {
		await handle.close();
	}
}
