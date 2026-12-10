import { useState } from 'react';
import type { MouseEvent, FocusEvent } from 'react';
import { useStore } from '@/lib/store';

/**
 * 对话 tab 里的计划点状态：有激活计划时，每一项一个点。
 *
 * 状态：done（完成）/ cancelled（取消）/ running（进行中：会话在跑，
 * 计划里第一个没标 done/cancelled 的项——plan 工具没有「进行中」状态，
 * 这是前端按 busy 推出来的）/ pending（未开始）。
 * hover / 键盘聚焦显示标题与状态。计划收尾（completed）后整块不再显示。
 */

const TIP_ESTIMATED_HEIGHT = 80;
const TIP_WIDTH = 260;

interface PlanTip {
	title: string;
	status: string;
	left: number;
	top: number;
}

export function PlanDots() {
	const plan = useStore((s) => s.sessionPlan);
	const busy = useStore((s) => s.busy);
	const [tip, setTip] = useState<PlanTip | null>(null);

	if (!plan || plan.status === 'completed' || plan.items.length === 0) return null;

	// 进行中的项：busy 时第一个未收尾的项；会话空闲时不猜。
	const runningIndex = busy ? plan.items.findIndex((item) => item.status === 'pending') : -1;

	const showTip = (
		event: MouseEvent<HTMLButtonElement> | FocusEvent<HTMLButtonElement>,
		title: string,
		status: string,
	) => {
		const rect = event.currentTarget.getBoundingClientRect();
		const top = Math.max(8, rect.top - TIP_ESTIMATED_HEIGHT - 8);
		const left = Math.max(8, Math.min(window.innerWidth - TIP_WIDTH - 8, rect.left + rect.width / 2 - TIP_WIDTH / 2));
		setTip({ title, status, left, top });
	};

	return (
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
					<button
						key={item.id}
						type="button"
						className={`plan-dot ${status}`}
						aria-label={`${index + 1}. ${item.title}（${label}）`}
						onMouseEnter={(event) => showTip(event, item.title, label)}
						onMouseLeave={() => setTip(null)}
						onFocus={(event) => showTip(event, item.title, label)}
						onBlur={() => setTip(null)}
					/>
				);
			})}
			{tip ? (
				<div className="plan-dots-tip" role="tooltip" style={{ left: tip.left, top: tip.top }}>
					<div className="plan-dots-tip-title">{tip.title}</div>
					<div className="plan-dots-tip-status">{tip.status}</div>
				</div>
			) : null}
		</div>
	);
}