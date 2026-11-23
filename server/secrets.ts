/**
 * 疑似密钥的唯一正则。
 *
 * 为什么单独一个文件：记忆、决策、收件箱、唤醒记录都要在**落盘前**挡一遍，
 * 以前 `hub/memory.ts` 和 `hub/decisions.ts` 各抄了一份——改一处忘另一处，
 * 第二份就成了泄漏面。这里是叶子模块（R1 意义上），不 import 任何 server 模块，
 * 所以 engine 侧也能直接用，不用为了一个正则把 hub 拉进会话层的依赖图。
 */

/** `sk-…` / `ghp_…` / `xoxb-…` / `Bearer …`：出现就当密钥，拒绝落盘。 */
export const SECRET_RE =
	/(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|xoxb-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._-]{20,})/;

/** 一眼可读的判定；比到处写 `SECRET_RE.test(...)` 少一次「这里是不是漏了 /g」的怀疑。 */
export function looksLikeSecret(text: string): boolean {
	return SECRET_RE.test(text);
}
