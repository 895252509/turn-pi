import * as React from 'react';
import { cn } from '@/lib/utils';

/**
 * 主题多行输入。外观仍只有一份：app.css 的 `.field-textarea`（和 `.agents-textarea` 同一组规则）。
 * 各模块只传自己的布局 class（如 `agents-textarea` 的 min-height / 字体）。
 */
export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {}

const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(({ className, ...props }, ref) => (
	<textarea ref={ref} className={cn('field-textarea', className)} {...props} />
));
Textarea.displayName = 'Textarea';

export { Textarea };
