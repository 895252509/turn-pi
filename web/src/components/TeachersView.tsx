import { useCallback, useEffect, useMemo, useState } from 'react';
import { GraduationCap, Plus, RefreshCw, Save, Trash2 } from 'lucide-react';
import { MobileModuleStrip } from '@/components/MobileModuleStrip';
import { useIsMobile } from '@/hooks/use-mobile';
import { api } from '@/lib/api';
import { useStore } from '@/lib/store';

interface TeacherView {
	id: string;
	name: string;
	description: string;
	model: string;
	thinking?: string;
	systemPrompt: string;
	skills: string[];
	enabled: boolean;
	maxOutputTokens: number;
	updatedAt?: number;
	supportsImages: boolean;
	skillCount: number;
	estimatedInjectedTokens: number;
	tokenBreakdown: { platform: number; systemPrompt: number; skills: number; total: number };
	modelWarning?: string;
	skillWarnings: string[];
	tokenWarning?: string;
	overTokenWarning: boolean;
}

interface TeacherLimits {
	perTurnLimitMin: number;
	perTurnLimitMax: number;
	defaultPerTurnLimit: number;
	maxOutputTokensMin: number;
	maxOutputTokensMax: number;
	defaultMaxOutputTokens: number;
	maxImages: number;
	maxImageBytes: number;
	skillCountMax: number;
	briefMax: number;
	tokenWarnThreshold: number;
	callLogLimit: number;
	platformTokens?: number;
}

interface TeachersPayload {
	version: number;
	perTurnLimit: number;
	teachers: TeacherView[];
	limits: TeacherLimits;
}

interface TeacherCallRecord {
	at: number;
	sessionId: string;
	taskId?: string;
	teacherId: string;
	model: string;
	brief: string;
	ok: boolean;
	output?: string;
	error?: string;
	imageCount: number;
	durationMs: number;
}

interface SkillEntry {
	name: string;
	available?: boolean;
	trust?: string;
	specFields?: { description?: string };
}

interface Draft {
	id: string;
	name: string;
	description: string;
	model: string;
	thinking: string;
	systemPrompt: string;
	skills: string[];
	enabled: boolean;
	maxOutputTokens: number;
	isNew: boolean;
}

const THINKING_OPTIONS: Array<{ value: string; label: string }> = [
	{ value: '', label: '继承默认' },
	{ value: 'off', label: 'off（关闭思考）' },
	{ value: 'minimal', label: 'minimal' },
	{ value: 'low', label: 'low' },
	{ value: 'medium', label: 'medium' },
	{ value: 'high', label: 'high' },
];

const DEFAULT_LIMITS: TeacherLimits = {
	perTurnLimitMin: 0,
	perTurnLimitMax: 5,
	defaultPerTurnLimit: 2,
	maxOutputTokensMin: 64,
	maxOutputTokensMax: 32768,
	defaultMaxOutputTokens: 1024,
	maxImages: 4,
	maxImageBytes: 5 * 1024 * 1024,
	skillCountMax: 20,
	briefMax: 12000,
	tokenWarnThreshold: 8000,
	callLogLimit: 200,
	platformTokens: 120,
};

function toDraft(teacher: TeacherView): Draft {
	return {
		id: teacher.id,
		name: teacher.name,
		description: teacher.description ?? '',
		model: teacher.model,
		thinking: teacher.thinking ?? '',
		systemPrompt: teacher.systemPrompt ?? '',
		skills: [...(teacher.skills ?? [])],
		enabled: teacher.enabled !== false,
		maxOutputTokens: teacher.maxOutputTokens,
		isNew: false,
	};
}

function formatTime(at: number): string {
	if (!Number.isFinite(at)) return '—';
	try {
		return new Date(at).toLocaleString('zh-CN', { hour12: false });
	} catch {
		return new Date(at).toISOString();
	}
}

function estimateTokens(chars: number): number {
	return Math.ceil(Math.max(0, chars) / 4);
}

export function TeachersView() {
	const isMobile = useIsMobile();
	const models = useStore((s) => s.models);
	const showToast = useStore((s) => s.showToast);

	const [payload, setPayload] = useState<TeachersPayload | null>(null);
	const [limits, setLimits] = useState<TeacherLimits>(DEFAULT_LIMITS);
	const [selected, setSelected] = useState<string | null>(null);
	const [draft, setDraft] = useState<Draft | null>(null);
	const [skills, setSkills] = useState<SkillEntry[]>([]);
	const [skillContents, setSkillContents] = useState<Record<string, string>>({});
	const [limitValue, setLimitValue] = useState('2');
	const [calls, setCalls] = useState<TeacherCallRecord[]>([]);
	const [loading, setLoading] = useState(true);
	const [saving, setSaving] = useState(false);
	const [limitSaving, setLimitSaving] = useState(false);
	const [logsLoading, setLogsLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const loadSkills = useCallback(async () => {
		try {
			const snapshot = await api<{ entries?: SkillEntry[] }>('/api/skills');
			const entries = (Array.isArray(snapshot?.entries) ? snapshot.entries : []).filter(
				(entry) => entry && entry.name && entry.available !== false,
			);
			setSkills(entries);
		} catch {
			setSkills([]);
		}
	}, []);

	const loadCalls = useCallback(async () => {
		setLogsLoading(true);
		try {
			const data = await api<{ calls: TeacherCallRecord[] }>('/api/teachers/calls');
			setCalls(Array.isArray(data?.calls) ? data.calls : []);
		} catch (err) {
			showToast(`读取调用记录失败：${err instanceof Error ? err.message : String(err)}`);
		} finally {
			setLogsLoading(false);
		}
	}, [showToast]);

	const load = useCallback(
		async (select?: string) => {
			setLoading(true);
			try {
				const data = await api<TeachersPayload>('/api/teachers');
				setPayload(data);
				if (data.limits) setLimits(data.limits);
				setLimitValue(String(data.perTurnLimit ?? 2));
				const next = select ?? selected ?? data.teachers[0]?.id ?? null;
				setSelected(next);
				const teacher = data.teachers.find((item) => item.id === next);
				if (teacher) setDraft(toDraft(teacher));
				else if (!select) setDraft(null);
				setError(null);
			} catch (err) {
				setError(err instanceof Error ? err.message : String(err));
			} finally {
				setLoading(false);
			}
		},
		[selected],
	);

	useEffect(() => {
		void load();
		void loadSkills();
		void loadCalls();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// 所选技能的 SKILL.md 正文：用于客户端实时估算注入 token（与保存后的服务端值同口径）。
	useEffect(() => {
		const needed = (draft?.skills ?? []).filter((name) => !(name in skillContents));
		if (!needed.length) return;
		let cancelled = false;
		void (async () => {
			const entries: Record<string, string> = {};
			for (const name of needed) {
				try {
					const data = await api<{ content?: string }>(`/api/skills/content?name=${encodeURIComponent(name)}`);
					entries[name] = String(data?.content ?? '');
				} catch {
					entries[name] = '';
				}
			}
			if (cancelled) return;
			setSkillContents((current) => ({ ...current, ...entries }));
		})();
		return () => {
			cancelled = true;
		};
	}, [draft?.skills, skillContents]);

	const selectedTeacher = useMemo(
		() => payload?.teachers.find((item) => item.id === draft?.id),
		[payload, draft?.id],
	);

	const tokenEstimate = useMemo(() => {
		const platform = limits.platformTokens ?? 120;
		const systemPrompt = estimateTokens((draft?.systemPrompt ?? '').trim().length);
		let skillsTokens = 0;
		for (const name of draft?.skills ?? []) {
			const content = skillContents[name];
			if (content) skillsTokens += estimateTokens(`## 技能正文：${name}\n${content.trim()}`.length);
			else skillsTokens += estimateTokens(`## 技能正文：${name}\n`.length);
		}
		return { platform, systemPrompt, skills: skillsTokens, total: platform + systemPrompt + skillsTokens };
	}, [draft?.systemPrompt, draft?.skills, skillContents, limits.platformTokens]);

	const overWarning = tokenEstimate.total > limits.tokenWarnThreshold;

	function newTeacher() {
		setSelected(null);
		setDraft({
			id: '',
			name: '',
			description: '',
			model: models[0]?.key ?? '',
			thinking: '',
			systemPrompt: '',
			skills: [],
			enabled: true,
			maxOutputTokens: limits.defaultMaxOutputTokens ?? 1024,
			isNew: true,
		});
	}

	function patch(next: Partial<Draft>) {
		setDraft((current) => (current ? { ...current, ...next } : current));
	}

	function toggleSkill(name: string) {
		if (!draft) return;
		const has = draft.skills.includes(name);
		if (!has && draft.skills.length >= limits.skillCountMax) {
			showToast(`最多选择 ${limits.skillCountMax} 个技能`);
			return;
		}
		patch({ skills: has ? draft.skills.filter((item) => item !== name) : [...draft.skills, name] });
	}

	async function saveTeacher() {
		if (!draft) return;
		setSaving(true);
		try {
			const body = {
				teacher: {
					...(draft.id.trim() ? { id: draft.id.trim() } : {}),
					name: draft.name,
					description: draft.description,
					model: draft.model,
					...(draft.thinking ? { thinking: draft.thinking } : {}),
					systemPrompt: draft.systemPrompt,
					skills: draft.skills,
					enabled: draft.enabled,
					maxOutputTokens: Number(draft.maxOutputTokens),
				},
			};
			const data = await api<TeachersPayload & { ok: boolean; saved?: TeacherView }>('/api/teachers/save', body);
			setPayload(data);
			if (data.limits) setLimits(data.limits);
			const saved = data.saved ?? data.teachers.find((item) => item.id === draft.id);
			const nextId = saved?.id ?? draft.id;
			setSelected(nextId);
			if (saved) setDraft(toDraft(saved));
			showToast(`已保存老师 ${nextId}`);
		} catch (err) {
			showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
		} finally {
			setSaving(false);
		}
	}

	async function removeTeacher() {
		if (!draft) return;
		if (!draft.id.trim()) {
			setDraft(null);
			setSelected(null);
			return;
		}
		setSaving(true);
		try {
			const data = await api<TeachersPayload & { ok: boolean }>('/api/teachers/delete', { id: draft.id });
			setPayload(data);
			if (data.limits) setLimits(data.limits);
			setSelected(null);
			setDraft(null);
			showToast(`已删除老师 ${draft.id}`);
		} catch (err) {
			showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`);
		} finally {
			setSaving(false);
		}
	}

	async function saveLimit() {
		const parsed = Number(limitValue);
		setLimitSaving(true);
		try {
			const data = await api<TeachersPayload & { ok: boolean }>('/api/teachers/limit', { perTurnLimit: parsed });
			setPayload(data);
			if (data.limits) setLimits(data.limits);
			setLimitValue(String(data.perTurnLimit));
			showToast(`每轮老师咨询上限已设为 ${data.perTurnLimit}${data.perTurnLimit === 0 ? '（已禁用）' : ''}`);
		} catch (err) {
			showToast(`保存上限失败：${err instanceof Error ? err.message : String(err)}`);
		} finally {
			setLimitSaving(false);
		}
	}

	async function clearCalls() {
		setLogsLoading(true);
		try {
			await api('/api/teachers/calls/clear', {});
			setCalls([]);
			showToast('已清空老师调用记录');
		} catch (err) {
			showToast(`清空失败：${err instanceof Error ? err.message : String(err)}`);
		} finally {
			setLogsLoading(false);
		}
	}

	const modelOptions = models ?? [];

	return (
		<main className="teachers-view" id="module-teachers">
			{isMobile ? <MobileModuleStrip /> : null}
			<aside className="teachers-list" aria-label="老师列表">
				<div className="teachers-list-head">
					<h1>老师</h1>
					<div>
						<button type="button" id="teacher-new" className="ghost" onClick={newTeacher} title="新建老师">
							<Plus aria-hidden="true" />
							新建
						</button>
						<button
							type="button"
							className="ghost"
							onClick={() => void load().catch(() => {})}
							title="重新读取 teachers.json"
						>
							<RefreshCw aria-hidden="true" />
						</button>
					</div>
				</div>
				{loading ? <p className="teachers-hint">读取中…</p> : null}
				{error ? <p className="teachers-error">{error}</p> : null}
				{(payload?.teachers.length ?? 0) === 0 && !loading && !draft ? (
					<p className="teachers-empty-list">还没有老师，点击「新建」创建第一个。</p>
				) : null}
				<ul>
					{(payload?.teachers ?? []).map((teacher) => (
						<li key={teacher.id}>
							<button
								type="button"
								className={`teachers-pick${selected === teacher.id ? ' on' : ''}`}
								onClick={() => {
									setSelected(teacher.id);
									setDraft(toDraft(teacher));
								}}
							>
								<span className="teachers-pick-name">
									{teacher.name}
									{!teacher.enabled ? <small className="teachers-badge">停用</small> : null}
								</span>
								<span className="teachers-pick-meta">
									{teacher.id} · {teacher.model}
								</span>
								{teacher.modelWarning ? (
									<span className="teachers-pick-warn">{teacher.modelWarning}</span>
								) : null}
								{teacher.description ? <span className="teachers-pick-desc">{teacher.description}</span> : null}
							</button>
						</li>
					))}
				</ul>
			</aside>

			<section className="teachers-editor">
				<header className="teachers-head">
					<div>
						<h2>
							<GraduationCap aria-hidden="true" />
							{draft ? (draft.isNew ? '新建老师' : draft.id) : '老师'}
						</h2>
						<p>一次性咨询的指导与评审模型：独立于 Agent 模板配置，不预置任何老师。</p>
					</div>
				</header>

				<div className="teachers-block teachers-limit-block">
					<h3>全局每轮咨询上限</h3>
					<div className="teachers-limit-row">
						<input
							id="teachers-limit"
							className="teachers-input"
							type="number"
							min={limits.perTurnLimitMin}
							max={limits.perTurnLimitMax}
							step={1}
							value={limitValue}
							onChange={(event) => setLimitValue(event.target.value)}
						/>
						<button
							type="button"
							id="teachers-limit-save"
							className="teachers-btn teachers-btn-primary"
							onClick={() => void saveLimit()}
							disabled={limitSaving}
						>
							<Save aria-hidden="true" />
							{limitSaving ? '保存中…' : '保存上限'}
						</button>
						<span className="teachers-hint">
							0–{limits.perTurnLimitMax} 的整数，默认 {limits.defaultPerTurnLimit}；0 表示禁用老师咨询。额度按外部输入触发的执行轮次重置。
						</span>
					</div>
				</div>

				{!draft ? (
					<div className="teachers-empty">
						<GraduationCap aria-hidden="true" />
						<p>
							{(payload?.teachers.length ?? 0) === 0
								? '还没有老师：点击左侧「新建」创建一个一次性咨询的老师。'
								: '从左侧选择一位老师，或点击「新建」。'}
						</p>
					</div>
				) : (
					<>
						<div className="teachers-block">
							<h3>基本信息</h3>
							<div className="teachers-row">
								<label htmlFor="teacher-id">ID</label>
								<input
									id="teacher-id"
									className="teachers-input"
									value={draft.id}
									spellCheck={false}
									disabled={!draft.isNew}
									placeholder="新建可留空自动生成（小写字母/数字/._-）"
									onChange={(event) => patch({ id: event.target.value })}
								/>
							</div>
							<div className="teachers-row">
								<label htmlFor="teacher-name">名称</label>
								<input
									id="teacher-name"
									className="teachers-input"
									value={draft.name}
									placeholder="如：严格评审老师"
									onChange={(event) => patch({ name: event.target.value })}
								/>
							</div>
							<div className="teachers-row">
								<label htmlFor="teacher-description">描述</label>
								<input
									id="teacher-description"
									className="teachers-input"
									value={draft.description}
									placeholder="一行说明：擅长评审什么、适合什么场景"
									onChange={(event) => patch({ description: event.target.value })}
								/>
							</div>
							<div className="teachers-row">
								<label htmlFor="teacher-model">模型</label>
								<select
									id="teacher-model"
									className="select teachers-select"
									value={draft.model}
									onChange={(event) => patch({ model: event.target.value })}
								>
									{modelOptions.length === 0 ? <option value="">（没有可见且已启用的模型）</option> : null}
									{modelOptions.map((model) => (
										<option key={model.key} value={model.key}>
											{model.key} · {model.name}
											{model.supportsImages ? ' · 支持视觉' : ''}
										</option>
									))}
								</select>
								<span className="teachers-hint">只列出当前可见且已启用的模型；仅支持视觉的模型能携带图片。</span>
							</div>
							<div className="teachers-row">
								<label htmlFor="teacher-thinking">思考等级</label>
								<select
									id="teacher-thinking"
									className="select teachers-select"
									value={draft.thinking}
									onChange={(event) => patch({ thinking: event.target.value })}
								>
									{THINKING_OPTIONS.map((option) => (
										<option key={option.value} value={option.value}>
											{option.label}
										</option>
									))}
								</select>
							</div>
							<div className="teachers-row">
								<label htmlFor="teacher-max-output">最大输出 tokens</label>
								<input
									id="teacher-max-output"
									className="teachers-input"
									type="number"
									min={limits.maxOutputTokensMin}
									max={limits.maxOutputTokensMax}
									step={1}
									value={draft.maxOutputTokens}
									onChange={(event) => patch({ maxOutputTokens: Number(event.target.value) })}
								/>
								<span className="teachers-hint">
									范围 {limits.maxOutputTokensMin}–{limits.maxOutputTokensMax}，默认 {limits.defaultMaxOutputTokens}（保守值）
								</span>
							</div>
							<label className="teachers-check">
								<input
									id="teacher-enabled"
									type="checkbox"
									checked={draft.enabled}
									onChange={(event) => patch({ enabled: event.target.checked })}
								/>
								启用这位老师（停用后 teacher_list 不显示，teacher_consult 拒绝调用）
							</label>
						</div>

						<div className="teachers-block">
							<h3>系统提示词</h3>
							<textarea
								id="teacher-prompt"
								className="teachers-textarea"
								rows={9}
								spellCheck={false}
								value={draft.systemPrompt}
								placeholder="这位老师的评审/指导口径：关注什么、如何给建议。"
								onChange={(event) => patch({ systemPrompt: event.target.value })}
							/>
							<p className="teachers-hint">
								固定注入顺序：平台约束 → 老师系统提示词 → 所选技能正文 → 执行模型的 brief → 可选图片。
							</p>
						</div>

						<div className="teachers-block">
							<h3>
								技能
								<span>
									{draft.skills.length}/{limits.skillCountMax}
								</span>
							</h3>
							{skills.length ? (
								<div className="teachers-skill-list">
									{skills.map((skill) => {
										const checked = draft.skills.includes(skill.name);
										return (
											<label key={skill.name} className={`teachers-skill-row${checked ? ' on' : ''}`}>
												<input
													type="checkbox"
													className="teachers-skill-checkbox"
													data-skill={skill.name}
													checked={checked}
													onChange={() => toggleSkill(skill.name)}
												/>
												<span className="teachers-skill-name">{skill.name}</span>
												<span className="teachers-badge">{skill.trust ?? 'installed'}</span>
												{skill.specFields?.description ? (
													<small>{skill.specFields.description}</small>
												) : null}
											</label>
										);
									})}
								</div>
							) : (
								<p className="teachers-hint">技能库还没有已安装技能；老师不选技能也能工作。</p>
							)}
							<p className="teachers-note">
								只把所选技能的 <code>SKILL.md</code> 正文拼进这次调用的上下文；不会加载技能目录里的{' '}
								<code>references/</code>、<code>scripts/</code> 等额外文件，老师无工具、不能自己去读。
							</p>
						</div>

						<div className="teachers-token-panel">
							<div className="teachers-token-estimate">
								预计注入 <strong>{tokenEstimate.total}</strong> tokens（平台 {tokenEstimate.platform} + 系统提示词{' '}
								{tokenEstimate.systemPrompt} + 技能 {tokenEstimate.skills}；不含 brief 与图片）
							</div>
							{overWarning ? (
								<div className="teachers-token-warning">
									注入偏长：超过 {limits.tokenWarnThreshold} tokens 警戒线，建议精简系统提示词或减少技能。
								</div>
							) : null}
							{selectedTeacher?.modelWarning ? (
								<div className="teachers-token-warning">{selectedTeacher.modelWarning}</div>
							) : null}
							{(selectedTeacher?.skillWarnings ?? []).map((warning) => (
								<div key={warning} className="teachers-token-warning">
									{warning}
								</div>
							))}
						</div>

						<p className="teachers-note">
							老师是一次性、无工具的咨询模型：服务端只做单轮模型调用，不注入会话历史，也不注入任何岗位模板、规则或环境变量。
						</p>

						<div className="teachers-actions">
							<button
								type="button"
								id="teacher-save"
								className="teachers-btn teachers-btn-primary"
								onClick={() => void saveTeacher()}
								disabled={saving}
							>
								<Save aria-hidden="true" />
								{saving ? '保存中…' : '保存老师'}
							</button>
							<button
								type="button"
								id="teacher-delete"
								className="teachers-btn teachers-btn-danger"
								onClick={() => void removeTeacher()}
								disabled={saving || (!draft.isNew && !draft.id)}
							>
								<Trash2 aria-hidden="true" />
								删除
							</button>
						</div>
					</>
				)}

				<div className="teachers-block teachers-logs">
					<h3>
						调用记录
						<span>最近 {limits.callLogLimit} 条</span>
						<button
							type="button"
							className="teachers-btn teachers-logs-refresh"
							onClick={() => void loadCalls()}
							disabled={logsLoading}
						>
							<RefreshCw aria-hidden="true" />
							刷新
						</button>
						<button
							type="button"
							className="teachers-btn teachers-logs-clear"
							onClick={() => void clearCalls()}
							disabled={logsLoading || calls.length === 0}
						>
							<Trash2 aria-hidden="true" />
							清空
						</button>
					</h3>
					{calls.length === 0 ? (
						<p className="teachers-hint">还没有调用记录。</p>
					) : (
						<div className="teachers-call-list">
							{calls.map((call, index) => (
								<div key={`${call.at}:${call.teacherId}:${index}`} className={`teachers-call${call.ok ? '' : ' failed'}`}>
									<div className="teachers-call-head">
										<strong>{call.teacherId}</strong>
										<span className="teachers-badge">{call.ok ? '成功' : '失败'}</span>
										<small>
											{call.model} · {formatTime(call.at)} · {call.durationMs}ms · 图片 {call.imageCount}
											{call.taskId ? ` · 任务 ${call.taskId}` : ''}
										</small>
									</div>
									<p className="teachers-call-brief">brief：{call.brief}</p>
									{call.ok ? (
										<pre className="teachers-call-output">{call.output ?? ''}</pre>
									) : (
										<p className="teachers-call-error">错误：{call.error ?? '未知错误'}</p>
									)}
								</div>
							))}
						</div>
					)}
				</div>
			</section>
		</main>
	);
}
