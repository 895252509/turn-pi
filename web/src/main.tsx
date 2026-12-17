import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { installCodeCopy } from './lib/codeCopy';
import { installDiag } from './lib/diag';
import { migrateLegacyStorageKeys } from './lib/legacyStorage';
import { dismissSplash } from './lib/splash';

// 改名前的老键（pi-webchat-*）迁到 turnpi-*，必须在任何读取本地设置的模块跑之前。
migrateLegacyStorageKeys();

// 代码块复制按钮：markdown 渲染产物里只有结构，事件在这里挂一次全局委托。
installCodeCopy();

// Tailwind/shadcn 在前；app.css 是旧站样式，保持原样（不加 layer，优先级最高）。
import './styles/tailwind.css';
import './styles/app.css';
import './styles/chat.css';
import './styles/diff.css';
import './styles/splitter.css';
import './styles/skills.css';
import './styles/agents.css';
import './styles/teachers.css';
import './styles/hub.css';
import './styles/mcp.css';
import './styles/theme.css';

createRoot(document.getElementById('root')!).render(
	<StrictMode>
		<App />
	</StrictMode>,
);

// 真机诊断浮层：只在 URL 带 `?diag=1` 时挂载（普通用户看不到），挂到 body 上，不进 .app 布局。
installDiag();

// 等这一帧真正提交（首屏 DOM 已经在屏幕上）再收启动画面，避免出现白屏的中间态。
// 双重 rAF：第一次是提交后、第二次是下一次绘制前。
requestAnimationFrame(() => {
	requestAnimationFrame(() => dismissSplash());
});
