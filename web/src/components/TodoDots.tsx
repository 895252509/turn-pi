import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CSSProperties, FocusEvent, KeyboardEvent, MouseEvent } from 'react';
import { useStore } from '@/lib/store';

/**
 * 对话 tab 里的待办点状态：有激活待办时，每一项一个点。
 *
 * 状态：done（完成）/ cancelled（取消）/ running（进行中：会话在跑，
 * 待办里第一个没标 done/cancelled 的项——todo 工具没有「进行中」状态，
 * 这是前端按 busy 推出来的）/ pending（未开始）。
 * hover / 键盘聚焦显示标题与状态。待办收尾（completed）后整块不再显示。
 *
 * 浮层挂到 `document.body`（createPortal，与 StatusBar / SettingsDialog 一致）：
 * `.todo-dots` 靠 `transform: translateX(-50%)` 居中，而**非 none 的 transform
 * 会让它成为 fixed 后代的包含块**——浮层若是它的子元素，`getBoundingClientRect()`
 * 算出的视口坐标就会被当成相对胶囊的坐标，整个浮层偏掉。
 *
 * 浮层的横向夹取（别贴边出屏）在 CSS 里做（`left: clamp(...)`），JS 只给锚点
 * 位置：这样最大宽度只有 CSS 一处定义，不会出现「JS 常量和 CSS 数值各改一边」。
 */

interface TodoTip {
	title: string;
	status: string;
	/** 锚点：点在视口里的水平中心。夹取与居中交给 CSS 的 clamp + translateX。 */
	anchor: number;
	top: number;
}

export function TodoDots() {
	const todo = useStore((s) => s.sessionTodo);
	const busy = useStore((s) => s.busy);
	const historyLoading = useStore((s) => s.historyLoading || s.historyLoadingInitial);
	const [tip, setTip] = useState<TodoTip | null>(null);
	/**
	 * 胶囊整条只占**一个** tab stop（roving tabindex）：项数不限，100 项就是
	 * 100 个 tab stop，键盘用户得按 100 次 Tab 才能过标题栏。方向键在点之间移动。
	 */
	const [focusIndex, setFocusIndex] = useState(0);
	const dotRefs = useRef<Array<HTMLSpanElement | null>>([]);

	// 加载中：`.history-loading` 的胶囊就贴在同一个位置（居中 + head-h + 8px），
	// 两个一起出现会互相盖住，这时让位给加载提示。
	if (!todo || todo.status === 'completed' || todo.items.length === 0 || historyLoading) return null;

	// 进行中的项：busy 时第一个未收尾的项；会话空闲时不猜。
	const runningIndex = busy ? todo.items.findIndex((item) => item.status === 'pending') : -1;

	// 待办换了一份（切会话、或模型建了新待办）项数可能变少，而 focusIndex 是组件
	// 状态、切会话不重挂：停在末尾之外时整条胶囊会一个 tab stop 都没有（键盘进不来）。
	// 夹到有效范围里，不额外写回 state——下次方向键会把它纠正。
	const activeIndex = Math.min(focusIndex, todo.items.length - 1);

	const showTip = (event: MouseEvent<HTMLElement> | FocusEvent<HTMLElement>, title: string, status: string) => {
		const rect = event.currentTarget.getBoundingClientRect();
		setTip({ title, status, anchor: rect.left + rect.width / 2, top: rect.bottom + 8 });
	};

	const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>, index: number) => {
		const last = todo.items.length - 1;
		let next: number | null = null;
		if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = index === last ? 0 : index + 1;
		else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = index === 0 ? last : index - 1;
		else if (event.key === 'Home') next = 0;
		else if (event.key === 'End') next = last;
		if (next === null) return;
		event.preventDefault();
		setFocusIndex(next);
		dotRefs.current[next]?.focus();
	};

	return (
		<>
			<div className="todo-dots" role="group" aria-label="会话待办进度">
				{todo.items.map((item, index) => {
					const status =
						item.status !== 'pending'
							? item.status
							: index === runningIndex
								? 'running'
								: 'pending';
					const label =
						status === 'done' ? '完成' : status === 'cancelled' ? '取消' : status === 'running' ? '进行中' : '未开始';
					return (
						<span
							key={item.id}
							ref={(element) => {
								dotRefs.current[index] = element;
							}}
							// 只是状态标记：不是按钮（没有点击行为），但保留键盘可达性让浮层能被唤出。
							role="img"
							tabIndex={index === activeIndex ? 0 : -1}
							className={`todo-dot ${status}`}
							aria-label={`${index + 1} / ${todo.items.length}. ${item.title}（${label}）`}
							onMouseEnter={(event) => showTip(event, item.title, label)}
							onMouseLeave={() => setTip(null)}
							onFocus={(event) => {
								setFocusIndex(index);
								showTip(event, item.title, label);
							}}
							onBlur={() => setTip(null)}
							onKeyDown={(event) => onKeyDown(event, index)}
						/>
					);
				})}
			</div>
			{tip
				? createPortal(
						<div
							className="todo-dots-tip"
							role="tooltip"
							// 只给锚点自定义属性，不写内联 left：内联会盖掉 CSS 的 clamp 夹取
							style={{ '--tip-anchor': `${tip.anchor}px`, top: tip.top } as CSSProperties}
						>
							<div className="todo-dots-tip-title">{tip.title}</div>
							<div className="todo-dots-tip-status">{tip.status}</div>
						</div>,
						document.body,
					)
				: null}
		</>
	);
}

