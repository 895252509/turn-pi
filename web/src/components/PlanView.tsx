import { useEffect, useState } from 'react';
import { CheckSquare, Circle, CircleSlash } from 'lucide-react';
import { useStore } from '@/lib/store';

/**
 * 【计划】tab：会话计划（plan 工具维护）的只读展示。
 *
 * 状态只能由模型通过 plan 工具改，这里没有任何写入口。
 * 数据来自 store 的 `sessionPlan`：切到 tab / 切会话时主动拉一次兜底，
 * 会话跑着的时候靠 SSE 的 `plan` 事件实时刷新。
 */
export function PlanView() {
	const sessionId = useStore((s) => s.sessionId);
	const plan = useStore((s) => s.sessionPlan);
	const loadSessionPlan = useStore((s) => s.loadSessionPlan);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [expanded, setExpanded] = useState<Set<string>>(new Set());

	// 切会话 / 首次打开：拉一次。进行中的更新由 SSE 推。
	useEffect(() => {
		let cancelled = false;
		setError(null);
		setLoading(true);
		loadSessionPlan()
			.then(() => {
				if (!cancelled) setLoading(false);
			})
			.catch((failure: unknown) => {
				if (!cancelled) {
					setLoading(false);
					setError(failure instanceof Error ? failure.message : String(failure));
				}
			});
		return () => {
			cancelled = true;
		};
	}, [sessionId, loadSessionPlan]);

	const toggle = (id: string) =>
		setExpanded((current) => {
			const next = new Set(current);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});

	if (!sessionId) {
		return (
			<div className="plan-view">
				<div className="traj-empty">先发一条消息，计划会从这里开始。</div>
			</div>
		);
	}

	const done = plan?.items.filter((item) => item.status === 'done').length ?? 0;
	const cancelled = plan?.items.filter((item) => item.status === 'cancelled').length ?? 0;

	return (
		<div className="plan-view">
			{error ? <div className="traj-error">计划加载失败：{error}</div> : null}

			{!plan ? (
				loading ? (
					<div className="traj-empty">加载计划…</div>
				) : (
					<div className="traj-empty">本会话还没有计划。让模型用 plan 工具建一个。</div>
				)
			) : (
				<div className="plan-inner">
					<header className="plan-head">
						<h2 className="plan-title">{plan.title}</h2>
						{plan.status === 'completed' ? (
							<span className="plan-state done">计划已完成</span>
						) : (
							<span className="plan-state">
								{done}/{plan.items.length} 完成
								{cancelled ? ` · ${cancelled} 取消` : ''}
							</span>
						)}
					</header>

					{plan.items.length === 0 ? (
						<div className="traj-empty">计划还没有项。</div>
					) : (
						<ol className="plan-items">
							{plan.items.map((item, index) => {
								const Icon =
									item.status === 'done' ? CheckSquare : item.status === 'cancelled' ? CircleSlash : Circle;
								const open = expanded.has(item.id);
								return (
									<li key={item.id} className={`plan-item ${item.status}`}>
										<button
											type="button"
											className="plan-item-row"
											onClick={() => (item.body ? toggle(item.id) : undefined)}
											aria-expanded={item.body ? open : undefined}
										>
											<span className="plan-item-index">{index + 1}.</span>
											<Icon className="plan-item-icon" aria-hidden="true" />
											<span className="plan-item-title">{item.title}</span>
											{item.body ? <span className="plan-item-toggle">{open ? '收起' : '详情'}</span> : null}
										</button>
										{item.body && open ? <div className="plan-item-body">{item.body}</div> : null}
									</li>
								);
							})}
						</ol>
					)}
				</div>
			)}
		</div>
	);
}
