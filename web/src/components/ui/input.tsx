import * as React from 'react';
import { cn } from '@/lib/utils';

/**
 * 主题输入框。
 *
 * 和 `Button` 一样：「外观只有一份定义」。这里用的是 app.css 的 `.field-input`
 * （设置页 / Agent / MCP 都在用），不是再起一套 Tailwind 刻度——旧站控件是
 * 12px 字、`--panel-2` 底、1px `--line` 边、9px 圆角，focus 时边框换 `--accent`。
 * 组件只负责「一定是 input + 一定带那个 class + 透传 ref/属性」，
 * 各模块自己管宽度和间距（布局归模块，外观归这里）。
 *
 * 需要等宽（命令、路径、args）时传 `mono`：那是 `.field-input.mono` 的 11px 变体。
 */
export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
	mono?: boolean;
}

const Input = React.forwardRef<HTMLInputElement, InputProps>(({ className, mono, ...props }, ref) => (
	<input ref={ref} className={cn('field-input', mono && 'mono', className)} {...props} />
));
Input.displayName = 'Input';

export { Input };
