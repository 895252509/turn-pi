import { useEffect, useState } from 'react';
import { AlertTriangle, Languages, Sparkles, X } from 'lucide-react';
import { api } from '@/lib/api';
import { renderMarkdown } from '@/lib/markdown';

/**
 * 已安装技能的正文弹窗：左原文、右中文对照。
 *
 * 和市场详情用同一套 `.skill-detail*` / `.skill-markdown` 样式，但数据来源是本地技能库
 * （`/api/skills/content`、`/api/skills/translate`），不依赖 GitHub、离线也能打开。
 *
 * 只读：这里看到的内容不会因此进入上下文 —— 模型仍然要自己 `read` SKILL.md。
 */
export function SkillDocDialog({ name, onClose }: { name: string; onClose: () => void }) {
	const [content, setContent] = useState<string | null>(null);
	const [contentError, setContentError] = useState<string | null>(null);
	const [translation, setTranslation] = useState('');
	const [translationError, setTranslationError] = useState<string | null>(null);
	const [translationModel, setTranslationModel] = useState<string | null>(null);
	const [translating, setTranslating] = useState(false);

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== 'Escape') return;
			// 别让 Esc 同时把左栏抽屉一起关掉：这里先吃掉这次按键
			event.stopPropagation();
			onClose();
		};
		window.addEventListener('keydown', onKey, true);
		return () => window.removeEventListener('keydown', onKey, true);
	}, [onClose]);

	useEffect(() => {
		let cancelled = false;
		let loaded = false;
		setContent(null);
		setContentError(null);
		setTranslation('');
		setTranslationError(null);
		setTranslationModel(null);
		setTranslating(false);

		api<{ name: string; dir: string; content: string }>(`/api/skills/content?name=${encodeURIComponent(name)}`)
			.then((data) => {
				if (cancelled) return;
				loaded = true;
				setContent(data.content);
				setTranslating(true);
				return api<{ translation: string; cached: boolean; model: string }>('/api/skills/translate', { name });
			})
			.then((result) => {
				if (cancelled || !result) return;
				setTranslation(result.translation);
				setTranslationModel(result.model);
			})
			.catch((error) => {
				if (cancelled) return;
				const message = error instanceof Error ? error.message : String(error);
				if (!loaded) setContentError(message);
				else setTranslationError(message);
			})
			.finally(() => {
				if (!cancelled) setTranslating(false);
			});

		return () => {
			cancelled = true;
		};
	}, [name]);

	async function retryTranslation() {
		setTranslating(true);
		setTranslationError(null);
		try {
			const result = await api<{ translation: string; cached: boolean; model: string }>('/api/skills/translate', { name });
			setTranslation(result.translation);
			setTranslationModel(result.model);
		} catch (error) {
			setTranslationError(error instanceof Error ? error.message : String(error));
		} finally {
			setTranslating(false);
		}
	}

	return (
		<div
			className="skill-detail-backdrop"
			role="dialog"
			aria-modal="true"
			aria-label={`${name} 技能详情`}
			onClick={onClose}
		>
			<div className="skill-detail" onClick={(event) => event.stopPropagation()}>
				<header className="skill-detail-head">
					<div className="skill-detail-title">
						<span className="skill-detail-icon"><Sparkles aria-hidden="true" /></span>
						<div>
							<h2>{name}</h2>
							<p>已安装技能 · 原文与中文对照（只读，不影响这张卡的组合）</p>
						</div>
					</div>
					<button type="button" className="icon-btn skill-detail-close" aria-label="关闭技能详情" onClick={onClose}>
						<X aria-hidden="true" />
					</button>
				</header>

				{contentError ? (
					<div className="skills-banner err inline">
						<AlertTriangle aria-hidden="true" />
						<span>{contentError}</span>
					</div>
				) : null}

				<div className="skill-detail-panes">
					<section className="skill-detail-pane">
						<header>
							<span>原文 · SKILL.md</span>
							<small>{content ? `${content.length} chars` : '读取中…'}</small>
						</header>
						<div className="skill-markdown">
							{content ? (
								<div dangerouslySetInnerHTML={{ __html: renderMarkdown(content) }} />
							) : (
								<p className="skills-hint">{contentError ?? '正在读取技能文件…'}</p>
							)}
						</div>
					</section>
					<section className="skill-detail-pane translated">
						<header>
							<span><Languages aria-hidden="true" /> 中文对照</span>
							<small>{translating ? '默认模型翻译中…' : translationModel ? `by ${translationModel}` : '等待翻译'}</small>
							{translationError ? (
								<button type="button" className="ghost small" onClick={() => void retryTranslation()}>
									重试
								</button>
							) : null}
						</header>
						<div className="skill-markdown">
							{translation ? (
								<div dangerouslySetInnerHTML={{ __html: renderMarkdown(translation) }} />
							) : (
								<p className="skills-hint">
									{translating ? '正在用默认大模型翻译，长文档会分块处理…' : translationError ?? '还没有翻译。'}
								</p>
							)}
						</div>
					</section>
				</div>
			</div>
		</div>
	);
}
