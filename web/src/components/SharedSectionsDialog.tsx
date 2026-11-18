import { useEffect, useState } from 'react';
import { Plus, Save, Share2, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ActionButton } from '@/components/ui/action-button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { api } from '@/lib/api';
import type { AgentSharedSection } from '@/lib/types';

/**
 * 共享提示词段管理：全局一份正文，所有 agent 共用。
 *
 * 为什么单独做成弹窗：提示词段列表里只负责「选不选 + 看一眼」，
 * 编辑必须集中在一个地方，否则「这张卡改了共享段」会变成另一份卡内副本。
 */
export function SharedSectionsDialog({
	sections,
	onClose,
	onChanged,
}: {
	sections: AgentSharedSection[];
	onClose: () => void;
	onChanged: (next: AgentSharedSection[]) => void;
}) {
	const [items, setItems] = useState(sections);
	const [drafts, setDrafts] = useState<Record<string, string>>(() =>
		Object.fromEntries(sections.map((section) => [section.name, section.text])),
	);
	const [newName, setNewName] = useState('');
	const [newText, setNewText] = useState('');
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== 'Escape') return;
			event.stopPropagation();
			onClose();
		};
		window.addEventListener('keydown', onKey, true);
		return () => window.removeEventListener('keydown', onKey, true);
	}, [onClose]);

	function sync(next: AgentSharedSection[]) {
		setItems(next);
		setDrafts(Object.fromEntries(next.map((section) => [section.name, section.text])));
		onChanged(next);
	}

	async function save(name: string) {
		setBusy(name);
		setError(null);
		try {
			const data = await api<{ sharedSections: AgentSharedSection[] }>('/api/agents/shared-sections', {
				name,
				text: drafts[name] ?? '',
			});
			sync(data.sharedSections);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	}

	async function remove(name: string) {
		if (!window.confirm(`删除共享段 ${name}？只有没有卡在用时才能删。`)) return;
		setBusy(name);
		setError(null);
		try {
			const data = await api<{ sharedSections: AgentSharedSection[] }>('/api/agents/shared-sections/delete', {
				name,
			});
			sync(data.sharedSections);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	}

	async function create() {
		setBusy('__new__');
		setError(null);
		try {
			const data = await api<{ sharedSections: AgentSharedSection[] }>('/api/agents/shared-sections', {
				name: newName.trim(),
				text: newText,
			});
			sync(data.sharedSections);
			setNewName('');
			setNewText('');
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	}

	return (
		<div
			className="skill-detail-backdrop"
			role="dialog"
			aria-modal="true"
			aria-label="共享提示词段管理"
			onClick={onClose}
		>
			<div className="skill-detail shared-sections-dialog" onClick={(event) => event.stopPropagation()}>
				<header className="skill-detail-head">
					<div className="skill-detail-title">
						<span className="skill-detail-icon">
							<Share2 aria-hidden="true" />
						</span>
						<div>
							<h2>共享提示词段</h2>
							<p>全局一份正文。勾选它的 agent 共用；改这里会影响所有使用方，下一轮预览 / 新会话生效。</p>
						</div>
					</div>
					<Button
						variant="unstyled"
						className="icon-btn skill-detail-close"
						aria-label="关闭共享段管理"
						onClick={onClose}
					>
						<X aria-hidden="true" />
					</Button>
				</header>

				<div className="shared-sections-body">
					{error ? <p className="agents-error">{error}</p> : null}
					{items.length ? (
						items.map((section) => {
							const text = drafts[section.name] ?? section.text;
							const changed = text.trim() !== section.text.trim();
							const disabled = busy !== null;
							return (
								<section className="shared-section-row" key={section.name}>
									<div className="shared-section-head">
										<div className="shared-section-name">
											<strong>{section.name}</strong>
											<span className="agents-badge">共享</span>
										</div>
										<small>
											{section.chars} 字符 ·{' '}
											{section.usedBy.length ? `${section.usedBy.length} 张卡在用` : '没有卡在用'}
										</small>
										<ActionButton
											tone="danger"
											onClick={() => remove(section.name)}
											disabled={disabled || section.usedBy.length > 0}
											title={
												section.usedBy.length
													? `还有卡在用：${section.usedBy.join(', ')}；先取消勾选再删`
													: '删除这个共享段'
											}
										>
											<Trash2 aria-hidden="true" />
											删除
										</ActionButton>
										<ActionButton
											tone="primary"
											onClick={() => save(section.name)}
											disabled={disabled || !changed}
										>
											<Save aria-hidden="true" />
											{busy === section.name ? '保存中…' : '保存'}
										</ActionButton>
									</div>
									<Textarea
										className="agents-textarea"
										value={text}
										rows={6}
										spellCheck={false}
										onChange={(event) =>
											setDrafts((current) => ({ ...current, [section.name]: event.target.value }))
										}
									/>
									{section.usedBy.length ? (
										<p className="agents-hint">使用中：{section.usedBy.join(', ')}</p>
									) : null}
								</section>
							);
						})
					) : (
						<p className="agents-hint">还没有共享段。下面新增一个，所有 agent 就都能勾选。</p>
					)}

					<section className="shared-section-row new">
						<div className="shared-section-head">
							<div className="shared-section-name">
								<Plus aria-hidden="true" />
								<strong>新增共享段</strong>
							</div>
						</div>
						<div className="agents-row">
							<label htmlFor="shared-section-name">段名</label>
							<Input
								id="shared-section-name"
								className="agents-input"
								value={newName}
								placeholder="如 product-facts"
								spellCheck={false}
								onChange={(event) => setNewName(event.target.value)}
							/>
						</div>
						<Textarea
							className="agents-textarea"
							value={newText}
							rows={5}
							spellCheck={false}
							placeholder="段正文：全局一份，所有勾选它的 agent 都会收到。"
							onChange={(event) => setNewText(event.target.value)}
						/>
						<div className="shared-section-actions">
							<span className="agents-hint">小写字母开头；内置段名（docs / agent）不能占用。</span>
							<ActionButton
								tone="primary"
								onClick={create}
								disabled={busy !== null || !newName.trim() || !newText.trim()}
							>
								<Plus aria-hidden="true" />
								{busy === '__new__' ? '新增中…' : '新增共享段'}
							</ActionButton>
						</div>
					</section>
				</div>
			</div>
		</div>
	);
}
