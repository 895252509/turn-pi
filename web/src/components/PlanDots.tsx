import { useState } from 'react';
import { createPortal } from 'react-dom';
import type { FocusEvent, MouseEvent } from 'react';
import { useStore } from '@/lib/store';

/**
 * 对话 tab 里的计划点状态：有激活计划时，每一项一个点。
 *
 * 状态：done（完成）/ cancelled（取消）/ running（进行中：会话在跑，
 * 计划里第一个没标 done/cancelled 的项——plan 工具没有「进行中」状态，
 * 这是前端按 busy 推出来的）/ pending（未开始）。
 * hover / 键盘聚焦显示标题与状态。计划收尾（completed）后整块不再显示。
 *
 * 浮层挂到 `document.body`（createPortal，与 StatusBar / SettingsDialog 一致）：
 * `.plan-dots` 靠 `transform: translateX(-50%)` 居中，而**非 none 的 transform
 * 会让它成为 fixed 后代的包含块**——浮层若是它的子元素，`getBoundingClientRect()`
 * 算出的视口坐标就会被当成相对胶囊的坐标，整个浮层偏掉。
 */

/** 浮层的最大宽度：CSS 用同一个值做 max-width，这里的常量只用来算横向夹取。 */
const TIP_MAX_WIDTH = 260;
const TIP_EDGE = 8;

interface PlanTip {
	title: string;
	status: string;
	left: number;
	top: number;
}

export function PlanDots() {
	const plan = useStore((s) => s.sessionPlan);
	const busy = useStore((s) => s.busy);
	const historyLoading = useStore((s) => s.historyLoading || s.historyLoadingInitial);
	const [tip, setTip] = useState<PlanTip | null>(null);

	// 加载中：`.history-loading` 的胶囊就贴在同一个位置（居中 + head-h + 8px），
	// 两个一起出现会互相盖住，这时让位给加载提示。
	if (!plan || plan.status === 'completed' || plan.items.length === 0 || historyLoading) return null;

	// 进行中的项：busy 时第一个未收尾的项；会话空闲时不猜。
	const runningIndex = busy ? plan.items.findIndex((item) => item.status === 'pending') : -1;

	const showTip = (event: MouseEvent<HTMLElement> | FocusEvent<HTMLElement>, title: string, status: string) => {
		const rect = event.currentTarget.getBoundingClientRect();
		// 横向夹取用「最大可能宽度」：实际宽度只会更小，而 CSS 的 translateX(-50%)
		// 按真实宽度居中，所以按上限夹一定安全，不需要等浮层渲染出来再量。
		const halfWidth = Math.min(TIP_MAX_WIDTH, window.innerWidth - TIP_EDGE * 2) / 2;
		const left = Math.min(Math.max(rect.left + rect.width / 2, halfWidth + TIP_EDGE), window.innerWidth - halfWidth - TIP_EDGE);
		// 纵向贴在点的下方：胶囊本来就在视口顶部，往下放不用估算浮层高度。
		setTip({ title, status, left, top: rect.bottom + TIP_EDGE });
	};

	return (
		<>
			<div className="plan-dots" aria-label="会话计划进度">
				{plan.items.map((item, index) => {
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
							// 只是状态标记：不是按钮（没有点击行为），但保留 tabindex 让键盘用户也能唤出浮层。
							role="img"
							tabIndex={0}
							className={`plan-dot ${status}`}
							aria-label={`${index + 1}. ${item.title}（${label}）`}
							onMouseEnter={(event) => showTip(event, item.title, label)}
							onMouseLeave={() => setTip(null)}
							onFocus={(event) => showTip(event, item.title, label)}
							onBlur={() => setTip(null)}
						/>
					);
				})}
			</div>
			{tip
				? createPortal(
						<div className="plan-dots-tip" role="tooltip" style={{ left: tip.left, top: tip.top }}>
							<div className="plan-dots-tip-title">{tip.title}</div>
							<div className="plan-dots-tip-status">{tip.status}</div>
						</div>,
						document.body,
					)
				: null}
		</>
	);
}