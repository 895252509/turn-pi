import { useEffect, useState } from 'react';
import { CheckSquare, Circle, CircleSlash } from 'lucide-react';
import { useStore } from '@/lib/store';

/**
 * 【待办】tab：会话待办（todo 工具维护）的只读展示。
 *
 * 状态只能由模型通过 todo 工具改，这里没有任何写入口。
 * 数据来自 store 的 `sessionTodo`：切到 tab / 切会话时主动拉一次兜底，
 * 会话跑着的时候靠 SSE 的 `todo` 事件实时刷新。
 */
export function TodoView() {
	const sessionId = useStore((s) => s.sessionId);
	const todo = useStore((s) => s.sessionTodo);
	const loadSessionTodo = useStore((s) => s.loadSessionTodo);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [expanded, setExpanded] = useState<Set<string>>(new Set());

	// 切会话 / 首次打开：拉一次。进行中的更新由 SSE 推。
	useEffect(() => {
		let cancelled = false;
		setError(null);
		setLoading(true);
		loadSessionTodo()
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
	}, [sessionId, loadSessionTodo]);

	const toggle = (id: string) =>
		setExpanded((current) => {
			const next = new Set(current);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});

	if (!sessionId) {
		return (
			<div className="todo-view">
				<div className="traj-empty">先发一条消息，待办会从这里开始。</div>
			</div>
		);
	}

	const done = todo?.items.filter((item) => item.status === 'done').length ?? 0;
	const cancelled = todo?.items.filter((item) => item.status === 'cancelled').length ?? 0;

	return (
		<div className="todo-view">
			{error ? <div className="traj-error">待办加载失败：{error}</div> : null}

			{!todo ? (
				loading ? (
					<div className="traj-empty">加载待办…</div>
				) : (
					<div className="traj-empty">本会话还没有待办。让模型用 todo 工具建一个。</div>
				)
			) : (
				<div className="todo-inner">
					<header className="todo-head">
						<h2 className="todo-title">{todo.title}</h2>
						{todo.status === 'completed' ? (
							<span className="todo-state done">待办已全部完成</span>
						) : (
							<span className="todo-state">
								{done}/{todo.items.length} 完成
								{cancelled ? ` · ${cancelled} 取消` : ''}
							</span>
						)}
					</header>

					{todo.items.length === 0 ? (
						<div className="traj-empty">待办还没有项。</div>
					) : (
						<ol className="todo-items">
							{todo.items.map((item, index) => {
								const Icon =
									item.status === 'done' ? CheckSquare : item.status === 'cancelled' ? CircleSlash : Circle;
								const open = expanded.has(item.id);
								return (
									<li key={item.id} className={`todo-item ${item.status}`}>
										<button
											type="button"
											className="todo-item-row"
											onClick={() => (item.body ? toggle(item.id) : undefined)}
											aria-expanded={item.body ? open : undefined}
										>
											<span className="todo-item-index">{index + 1}.</span>
											<Icon className="todo-item-icon" aria-hidden="true" />
											<span className="todo-item-title">{item.title}</span>
											{item.body ? <span className="todo-item-toggle">{open ? '收起' : '详情'}</span> : null}
										</button>
										{item.body && open ? <div className="todo-item-body">{item.body}</div> : null}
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
