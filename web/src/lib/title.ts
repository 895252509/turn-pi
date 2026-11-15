/**
 * 浏览器标签页标题。
 *
 * 只允许这里写 `document.title`，其它地方（完成提醒、视图切换）改状态后由这里统一渲染，
 * 否则「未读标记」「当前会话」「正在生成」三处会互相覆盖，谁最后写谁赢。
 *
 * 形状：`(2) ✓ ● 会话名 · Turn Pi`
 *   - `(2) ✓` 后台完成的轮次数（回来时清掉）
 *   - `●`      正在生成
 *   - 会话名 / 模块名：同时开几个标签页时靠它区分；都没有时只剩品牌名
 */

export const APP_NAME = 'Turn Pi';

/** 会话名可能是一整句提问，太长会把品牌名挤出标签页可见范围 */
const MAX_CONTEXT_CHARS = 42;

let context = '';
let unread = 0;
let generating = false;

function clamp(value: string): string {
	const chars = [...value];
	if (chars.length <= MAX_CONTEXT_CHARS) return value;
	return `${chars.slice(0, MAX_CONTEXT_CHARS).join('')}…`;
}

function compose(): string {
	const marks: string[] = [];
	if (unread > 0) marks.push(`(${unread})`, '✓');
	if (generating) marks.push('●');
	const label = context ? `${context} · ${APP_NAME}` : APP_NAME;
	return marks.length ? `${marks.join(' ')} ${label}` : label;
}

function flush() {
	if (typeof document === 'undefined') return;
	const next = compose();
	if (document.title !== next) document.title = next;
}

/** 当前上下文：对话模块传会话名，其它模块传模块名；null / 空串回落到只有品牌名 */
export function setTitleContext(value: string | null | undefined) {
	const next = clamp((value ?? '').trim());
	if (next === context) return;
	context = next;
	flush();
}

/** 正在生成：标签页上带个 ●，切到别的标签也能看出它还在跑 */
export function setTitleGenerating(value: boolean) {
	if (value === generating) return;
	generating = value;
	flush();
}

/** 后台完成一轮：标题记未读数（由提醒模块在后台完成时调用） */
export function markTitleUnread() {
	unread += 1;
	flush();
}

/** 回到前台 / 打开会话时清掉未读标记 */
export function clearTitleUnread() {
	if (unread === 0) return;
	unread = 0;
	flush();
}
