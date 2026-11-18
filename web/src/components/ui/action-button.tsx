import * as React from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/**
 * 紧凑行内动作按钮：图标 + 文本（或纯图标）共用一套盒子。
 *
 * Agent 页的新按钮一开始各自写 padding / font-size，结果并排时大小、边距、
 * 图标基线全对不上。这里把「紧凑动作」收成组件：11px 字、4×9 内边距、
 * inline-flex + 居中 + gap，hover 同时给边框/文字/淡背景，禁用态统一。
 *
 * 不放进 `Button` 的 variant：`Button` 的盒子对齐的是 app.css 的 `button.ghost`，
 * 而这里是更小一档的操作条。需要旧站按钮时继续用 `Button variant="unstyled" className="ghost"`。
 */
export interface ActionButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
	/** primary = 主操作；danger = 删除类；默认 ghost */
	tone?: 'ghost' | 'primary' | 'danger';
	/** 只放图标：固定正方形，不靠 padding 猜大小 */
	iconOnly?: boolean;
	asChild?: boolean;
}

const ActionButton = React.forwardRef<HTMLButtonElement, ActionButtonProps>(
	({ className, tone = 'ghost', iconOnly = false, asChild = false, ...props }, ref) => (
		<Button
			ref={ref}
			asChild={asChild}
			variant="unstyled"
			className={cn(
				'ui-action',
				tone !== 'ghost' && `ui-action-${tone}`,
				iconOnly && 'ui-action-icon',
				className,
			)}
			{...props}
		/>
	),
);
ActionButton.displayName = 'ActionButton';

export { ActionButton };
