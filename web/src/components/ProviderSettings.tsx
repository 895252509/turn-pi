import { useCallback, useEffect, useMemo, useState } from 'react';
import {
	AlertTriangle,
	ArrowLeft,
	Check,
	Download,
	Loader2,
	Pencil,
	Plus,
	RefreshCw,
	Search,
	Server,
	Trash2,
	Zap,
} from 'lucide-react';
import { ProviderMark, providerTone } from '@/components/ProviderMark';
import { CredentialEnvPicker } from '@/components/CredentialEnvPicker';
import { ProviderConnectivity, ProviderQuotaView } from '@/components/ProviderQuotaView';
import { api } from '@/lib/api';
import {
	buildQuotaRingLayers,
	quotaRingHeadline,
	quotaRingHot,
	updateQuotaRingPrefs,
	useQuotaRingPrefs,
} from '@/lib/quotaRing';
import { useStore } from '@/lib/store';
import type {
	CredentialCard,
	CredentialList,
	ProviderCard,
	ProviderConnectionResult,
	ProviderModelOption,
	ProviderModelsRefreshResult,
	ProviderModelsResult,
	ProviderQuota,
	ProviderQuotaWindow,
} from '@/lib/types';

const API_OPTIONS = [
	{ value: 'openai-completions', label: 'OpenAI · Chat Completions', hint: '兼容 /v1/chat/completions' },
	{ value: 'openai-responses', label: 'OpenAI · Responses', hint: '兼容 /v1/responses' },
	{ value: 'anthropic-messages', label: 'Anthropic · Messages', hint: '兼容 /v1/messages' },
	{ value: 'google-generative-ai', label: 'Google · Gemini', hint: '兼容 /v1beta/models' },
] as const;

const API_LABELS: Record<string, string> = Object.fromEntries(
	API_OPTIONS.map((option) => [option.value, option.label]),
);

/** 设置页预览用示意数据，避免和真实账号额度耦合。 */
const QUOTA_PREVIEW_WINDOWS: ProviderQuotaWindow[] = [
	{ label: '30d', percent: 54 },
	{ label: '7d', percent: 22 },
	{ label: '5h', percent: 8 },
];

interface ProviderPreset {
	key: string;
	id: string;
	name: string;
	api: string;
	baseUrl: string;
	apiKeyEnv: string;
	/** Pi 自带模型目录：保存时可以不拉取模型，直接沿用目录。 */
	builtin: boolean;
}

/**
 * 常用供应商预设。
 *
 * 选一个预设 → 协议 / Base URL / 默认环境变量名自动填好；
 * 内置供应商保存后直接使用 Pi 的模型目录，不需要先拉模型。
 */
const PROVIDER_PRESETS: ProviderPreset[] = [
	{
		key: 'openai',
		id: 'openai',
		name: 'OpenAI',
		api: 'openai-completions',
		baseUrl: 'https://api.openai.com/v1',
		apiKeyEnv: 'OPENAI_API_KEY',
		builtin: true,
	},
	{
		key: 'anthropic',
		id: 'anthropic',
		name: 'Anthropic',
		api: 'anthropic-messages',
		baseUrl: 'https://api.anthropic.com',
		apiKeyEnv: 'ANTHROPIC_API_KEY',
		builtin: true,
	},
	{
		key: 'google',
		id: 'google',
		name: 'Google Gemini',
		api: 'google-generative-ai',
		baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
		apiKeyEnv: 'GEMINI_API_KEY',
		builtin: true,
	},
	{
		key: 'openrouter',
		id: 'openrouter',
		name: 'OpenRouter',
		api: 'openai-completions',
		baseUrl: 'https://openrouter.ai/api/v1',
		apiKeyEnv: 'OPENROUTER_API_KEY',
		builtin: true,
	},
	{
		key: 'deepseek',
		id: 'deepseek',
		name: 'DeepSeek',
		api: 'openai-completions',
		baseUrl: 'https://api.deepseek.com',
		apiKeyEnv: 'DEEPSEEK_API_KEY',
		builtin: true,
	},
	{
		key: 'moonshot',
		id: 'moonshotai',
		name: 'Moonshot / Kimi',
		api: 'openai-completions',
		baseUrl: 'https://api.moonshot.ai/v1',
		apiKeyEnv: 'MOONSHOT_API_KEY',
		builtin: true,
	},
	{
		key: 'zai',
		id: 'zai',
		name: 'Z.ai / GLM',
		api: 'openai-completions',
		baseUrl: 'https://api.z.ai/api/coding/paas/v4',
		apiKeyEnv: 'ZAI_API_KEY',
		builtin: true,
	},
	{
		key: 'groq',
		id: 'groq',
		name: 'Groq',
		api: 'openai-completions',
		baseUrl: 'https://api.groq.com/openai/v1',
		apiKeyEnv: 'GROQ_API_KEY',
		builtin: true,
	},
	{
		key: 'xai',
		id: 'xai',
		name: 'xAI / Grok',
		api: 'openai-responses',
		baseUrl: 'https://api.x.ai/v1',
		apiKeyEnv: 'XAI_API_KEY',
		builtin: true,
	},
	{
		key: 'together',
		id: 'together',
		name: 'Together',
		api: 'openai-completions',
		baseUrl: 'https://api.together.ai/v1',
		apiKeyEnv: 'TOGETHER_API_KEY',
		builtin: true,
	},
	{
		key: 'fireworks',
		id: 'fireworks',
		name: 'Fireworks',
		api: 'openai-completions',
		baseUrl: 'https://api.fireworks.ai/inference',
		apiKeyEnv: 'FIREWORKS_API_KEY',
		builtin: true,
	},
	{
		key: 'cerebras',
		id: 'cerebras',
		name: 'Cerebras',
		api: 'openai-completions',
		baseUrl: 'https://api.cerebras.ai/v1',
		apiKeyEnv: 'CEREBRAS_API_KEY',
		builtin: true,
	},
];

const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

type Notice = { tone: 'ok' | 'error' | 'info'; text: string };

interface Draft {
	id: string;
	name: string;
	api: string;
	baseUrl: string;
	apiKeyEnv: string;
	models: ProviderModelOption[];
}

type Editor = { mode: 'add' } | { mode: 'edit'; provider: ProviderCard } | { mode: 'builtin'; provider: ProviderCard };

const EMPTY_DRAFT = (): Draft => ({
	id: '',
	name: '',
	api: 'openai-completions',
	baseUrl: '',
	apiKeyEnv: '',
	models: [],
});

function apiLabel(api?: string): string {
	if (!api) return '混合协议';
	return API_LABELS[api] ?? api;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** 卡片内联失败提示只给一句话，别把整段探测细节糊到 toast 上。 */
function shortErrorText(error: unknown): string {
	const text = errorText(error).replace(/\s+/g, ' ').trim();
	return text.length > 100 ? `${text.slice(0, 99)}…` : text;
}

function makeProviderId(name: string): string {
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 40);
	return slug || `custom-${Date.now().toString(36).slice(-6)}`;
}

function contextLabel(model: ProviderModelOption): string {
	return model.contextWindow ? `${Math.round(model.contextWindow / 1000)}k context` : '';
}

/** 与 server/providers.ts 的 FALLBACK_CONTEXT_WINDOW / FALLBACK_MAX_TOKENS 对应，仅用于文案。 */
const FALLBACK_CONTEXT_K = 128;

/** tokens → 展示文本（k 单位时去掉多余的尾零：131072 → 131.072）。 */
function limitToText(tokens: number, scale: number): string {
	return String(Number((tokens / scale).toFixed(3)));
}

interface ModelLimitFieldProps {
	id: string;
	label: string;
	/** draft 里保存的 tokens；undefined = 未声明。 */
	value: number | undefined;
	/** 展示与输入单位换算：上下文窗口按 k tokens（×1000），最大输出按 tokens（×1）。 */
	scale: number;
	unit: string;
	minTokens: number;
	maxTokens: number;
	placeholder: string;
	disabled: boolean;
	onChange: (tokens: number | undefined) => void;
}

/**
 * 模型行的「上下文窗口 / 最大输出」编辑框：
 * 合法输入才提交到 draft（非法只显示错误、不落盘）；空 = 未声明（占位文案明示运行时兜底）；
 * 提交 undefined 会显式覆盖 /models 返回值，重新拉取列表不会把手填值或清空抹掉。
 */
function ModelLimitField({ id, label, value, scale, unit, minTokens, maxTokens, placeholder, disabled, onChange }: ModelLimitFieldProps) {
	const [text, setText] = useState(() => (value === undefined ? '' : limitToText(value, scale)));
	const [invalid, setInvalid] = useState(false);
	const commit = (next: string) => {
		setText(next);
		const trimmed = next.trim();
		if (!trimmed) {
			setInvalid(false);
			onChange(undefined);
			return;
		}
		const parsed = /^\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : NaN;
		// 最大输出直接按 tokens 填：只收正整数；上下文窗口按 k 填，允许小数（如 131.072k）。
		const tokens = Number.isFinite(parsed) && !(scale === 1 && !Number.isInteger(parsed))
			? Math.round(parsed * scale)
			: NaN;
		if (!Number.isFinite(tokens) || tokens < minTokens || tokens > maxTokens) {
			setInvalid(true);
			return;
		}
		setInvalid(false);
		onChange(tokens);
	};
	const rangeText = `${minTokens / scale}–${maxTokens / scale}${unit}`;
	return (
		<span className={`provider-model-limit${invalid ? ' invalid' : ''}`}>
			<label htmlFor={id}>{label}</label>
			<input
				id={id}
				inputMode="decimal"
				value={text}
				placeholder={placeholder}
				disabled={disabled}
				aria-invalid={invalid}
				title={disabled ? '先勾选模型，再修改' : `单位 ${unit}，范围 ${rangeText}；留空 = 未声明`}
				autoComplete="off"
				spellCheck={false}
				onChange={(event) => commit(event.target.value)}
			/>
			{invalid ? (
				<em className="provider-model-limit-error" role="alert">
					需 {rangeText} 的正数
				</em>
			) : null}
		</span>
	);
}

function StatusDot({ ok }: { ok: boolean }) {
	return <span className={`provider-dot${ok ? ' ok' : ''}`} aria-hidden="true" />;
}

export function ProviderSettings() {
	const currentModel = useStore((s) => s.model);
	const loadModels = useStore((s) => s.loadModels);
	const showToast = useStore((s) => s.showToast);

	const [providers, setProviders] = useState<ProviderCard[]>([]);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [editor, setEditor] = useState<Editor | null>(null);
	const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
	const [selectedPreset, setSelectedPreset] = useState<string | null>(null);
	const [remoteModels, setRemoteModels] = useState<ProviderModelOption[]>([]);
	const [modelQuery, setModelQuery] = useState('');
	const [manualModel, setManualModel] = useState('');
	const [notice, setNotice] = useState<Notice | null>(null);
	const [busy, setBusy] = useState<'test' | 'fetch' | 'save' | 'delete' | 'toggle' | 'refresh' | null>(null);
	const [builtinModels, setBuiltinModels] = useState<ProviderModelOption[]>([]);
	const [builtinDisabled, setBuiltinDisabled] = useState<string[]>([]);
	const [quotas, setQuotas] = useState<Record<string, ProviderQuota>>({});
	const [quotaBusy, setQuotaBusy] = useState<Record<string, boolean>>({});
	const [credentialOptions, setCredentialOptions] = useState<CredentialCard[]>([]);

	const currentProvider = currentModel.split('/')[0] ?? '';
	const ringPrefs = useQuotaRingPrefs();

	const loadProviders = useCallback(async () => {
		setLoading(true);
		setLoadError(null);
		try {
			setProviders(await api<ProviderCard[]>('/api/providers'));
		} catch (error) {
			setLoadError(errorText(error));
		} finally {
			setLoading(false);
		}
	}, []);

	/** 手动刷新后静默更新卡片计数；失败保留旧列表，不清空。 */
	const reloadProviderCards = useCallback(async () => {
		try {
			setProviders(await api<ProviderCard[]>('/api/providers'));
		} catch {
			/* 保留现有卡片，下一次刷新再试 */
		}
	}, []);

	const reloadProviderData = useCallback(async () => {
		await Promise.allSettled([reloadProviderCards(), loadModels()]);
	}, [loadModels, reloadProviderCards]);

	const storeQuotaError = useCallback((providerId: string, error: unknown) => {
		setQuotas((current) => ({
			...current,
			[providerId]: {
				providerId,
				status: 'error',
				reachable: false,
				checkedAt: Date.now(),
				balances: [],
				windows: [],
				sources: [],
				warnings: [],
				error: errorText(error),
			},
		}));
	}, []);

	/** 自动加载只读额度 GET，不带 refresh=1，也不碰模型刷新接口。 */
	const loadQuota = useCallback(
		async (providerId: string) => {
			setQuotaBusy((current) => ({ ...current, [providerId]: true }));
			try {
				const quota = await api<ProviderQuota>(
					`/api/providers/quota?id=${encodeURIComponent(providerId)}`,
				);
				setQuotas((current) => ({ ...current, [providerId]: quota }));
			} catch (error) {
				storeQuotaError(providerId, error);
			} finally {
				setQuotaBusy((current) => ({ ...current, [providerId]: false }));
			}
		},
		[storeQuotaError],
	);

	/** 手动点「刷新额度」：额度 GET 与模型刷新 POST 并行发出，一边失败不拦另一边。 */
	const refreshProvider = useCallback(
		async (providerId: string) => {
			setQuotaBusy((current) => ({ ...current, [providerId]: true }));
			const [quotaOutcome, modelsOutcome] = await Promise.allSettled([
				api<ProviderQuota>(`/api/providers/quota?id=${encodeURIComponent(providerId)}&refresh=1`),
				api<ProviderModelsRefreshResult>('/api/providers/models/refresh', { id: providerId }),
			]);
			if (quotaOutcome.status === 'fulfilled') {
				setQuotas((current) => ({ ...current, [providerId]: quotaOutcome.value }));
			} else {
				storeQuotaError(providerId, quotaOutcome.reason);
				showToast(`额度刷新失败：${shortErrorText(quotaOutcome.reason)}`);
			}
			if (modelsOutcome.status === 'fulfilled') {
				const result = modelsOutcome.value;
				if (!result?.ok) showToast(`模型刷新失败：${shortErrorText(result?.error ?? '未知错误')}`);
			} else {
				showToast(`模型刷新失败：${shortErrorText(modelsOutcome.reason)}`);
			}
			try {
				// 两个接口互不阻断，完成后统一重载卡片计数与聊天模型选择器；失败也保留旧列表。
				await reloadProviderData();
			} finally {
				setQuotaBusy((current) => ({ ...current, [providerId]: false }));
			}
		},
		[reloadProviderData, showToast, storeQuotaError],
	);

	useEffect(() => {
		void loadProviders();
	}, [loadProviders]);

	const loadCredentialOptions = useCallback(async () => {
		try {
			const list = await api<CredentialList>('/api/credentials');
			setCredentialOptions(list.credentials.filter((item) => item.tier === 'env' && item.envName));
		} catch {
			// 凭据接口不可用时不影响供应商编辑，保留手动填写环境变量名。
		}
	}, []);

	useEffect(() => {
		void loadCredentialOptions();
	}, [loadCredentialOptions]);

	useEffect(() => {
		for (const provider of providers) {
			if (!provider.auth.configured || provider.enabled === false) continue;
			if (quotas[provider.id] || quotaBusy[provider.id]) continue;
			void loadQuota(provider.id);
		}
	}, [providers, loadQuota]);

	const openAdd = () => {
		void loadCredentialOptions();
		setDraft(EMPTY_DRAFT());
		setSelectedPreset(null);
		setRemoteModels([]);
		setModelQuery('');
		setManualModel('');
		setNotice(null);
		setEditor({ mode: 'add' });
	};

	const openEdit = (provider: ProviderCard) => {
		void loadCredentialOptions();
		const matching = PROVIDER_PRESETS.find((item) => item.id === provider.id);
		setSelectedPreset(matching?.key ?? null);
		setDraft({
			id: provider.id,
			name: provider.name,
			api: provider.api ?? 'openai-completions',
			baseUrl: provider.baseUrl ?? '',
			apiKeyEnv: provider.apiKeyEnv ?? '',
			models: provider.models ?? [],
		});
		setRemoteModels(provider.models ?? []);
		setModelQuery('');
		setManualModel('');
		setNotice(null);
		setEditor({ mode: 'edit', provider });
	};

	const openBuiltinEdit = (provider: ProviderCard) => {
		setBuiltinModels(provider.models ?? []);
		setBuiltinDisabled(provider.disabledModels ?? []);
		setModelQuery('');
		setNotice(null);
		setEditor({ mode: 'builtin', provider });
	};

	const choosePreset = (next: ProviderPreset | null) => {
		setSelectedPreset(next?.key ?? null);
		setDraft(
			next
				? {
						id: next.id,
						name: next.name,
						api: next.api,
						baseUrl: next.baseUrl,
						apiKeyEnv: next.apiKeyEnv,
						models: [],
					}
				: EMPTY_DRAFT(),
		);
		setRemoteModels([]);
		setModelQuery('');
		setManualModel('');
		setNotice(null);
	};

	const closeEditor = () => {
		if (busy === 'save') return;
		setEditor(null);
		setNotice(null);
	};

	/** 远程默认值 + 已保存/已编辑值合并；显式 false 与显式清空的 undefined 都必须覆盖远程返回值。 */
	const availableModels = useMemo(() => {
		const selected = new Map(draft.models.map((model) => [model.id, model]));
		const map = new Map<string, ProviderModelOption>();
		for (const model of remoteModels) {
			const saved = selected.get(model.id);
			map.set(model.id, saved ? { ...model, ...saved } : model);
		}
		// 已保存但远程未返回的模型也不能消失。
		for (const model of draft.models) if (!map.has(model.id)) map.set(model.id, model);
		return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
	}, [remoteModels, draft.models]);

	const filteredModels = useMemo(() => {
		const query = modelQuery.trim().toLowerCase();
		if (!query) return availableModels;
		return availableModels.filter(
			(model) => model.id.toLowerCase().includes(query) || model.name.toLowerCase().includes(query),
		);
	}, [availableModels, modelQuery]);

	const builtinAvailableModels = useMemo(
		() => [...builtinModels].sort((a, b) => a.id.localeCompare(b.id)),
		[builtinModels],
	);
	const builtinHidden = useMemo(() => new Set(builtinDisabled), [builtinDisabled]);
	const builtinFilteredModels = useMemo(() => {
		const query = modelQuery.trim().toLowerCase();
		if (!query) return builtinAvailableModels;
		return builtinAvailableModels.filter(
			(model) => model.id.toLowerCase().includes(query) || model.name.toLowerCase().includes(query),
		);
	}, [builtinAvailableModels, modelQuery]);
	const builtinEnabledCount = useMemo(
		() => builtinAvailableModels.filter((model) => !builtinHidden.has(model.id)).length,
		[builtinAvailableModels, builtinHidden],
	);

	const selectedIds = useMemo(() => new Set(draft.models.map((model) => model.id)), [draft.models]);
	const preset = useMemo(
		() => PROVIDER_PRESETS.find((item) => item.key === selectedPreset) ?? null,
		[selectedPreset],
	);
	const builtinCatalog = Boolean(preset?.builtin && draft.id.trim().toLowerCase() === preset.id);

	const patchDraft = (patch: Partial<Draft>) => {
		setDraft((current) => ({ ...current, ...patch }));
	};

	const forgetQuota = (providerId: string) => {
		setQuotas((current) => {
			const next = { ...current };
			delete next[providerId];
			return next;
		});
	};

	const toggleProvider = async (provider: ProviderCard, enabled: boolean) => {
		if (busy !== null) return;
		setBusy('toggle');
		try {
			const result = await api<{ ok: true; providers: ProviderCard[] }>('/api/providers/toggle', {
				id: provider.id,
				enabled,
			});
			setProviders(result.providers);
			forgetQuota(provider.id);
			await loadModels();
			showToast(
				enabled
					? `已启用供应商：${provider.name}`
					: currentProvider === provider.id
						? `已停用 ${provider.name}；当前会话仍指向该模型，请在输入框切换模型`
						: `已停用供应商：${provider.name}`,
			);
		} catch (error) {
			showToast(`切换失败：${errorText(error)}`);
		} finally {
			setBusy(null);
		}
	};

	const updateBuiltinHidden = (modelId: string, hidden: boolean) => {
		setBuiltinDisabled((current) => {
			if (hidden) return current.includes(modelId) ? current : [...current, modelId];
			return current.filter((id) => id !== modelId);
		});
	};

	/** 全选只清目录内 ID（隐藏名单中暂时不在目录的旧 ID 仍保留，避免刷新/保存时丢失）。 */
	const selectAllBuiltinModels = () => {
		const catalogIds = new Set(builtinAvailableModels.map((model) => model.id));
		setBuiltinDisabled((current) => current.filter((id) => !catalogIds.has(id)));
	};

	const clearAllBuiltinModels = () => {
		setBuiltinDisabled((current) => {
			const next = [...current];
			for (const model of builtinAvailableModels) if (!next.includes(model.id)) next.push(model.id);
			return next;
		});
	};

	const refreshBuiltinModels = async (providerId: string) => {
		if (busy !== null) return;
		setBusy('refresh');
		setNotice(null);
		try {
			const result = await api<ProviderModelsRefreshResult>('/api/providers/models/refresh', {
				id: providerId,
			});
			if (!result?.ok) {
				setNotice({ tone: 'error', text: `模型列表刷新失败：${errorText(result?.error ?? '未知错误')}` });
				return;
			}
			const cards = await api<ProviderCard[]>('/api/providers');
			setProviders(cards);
			const card = cards.find((item) => item.id === providerId);
			if (card?.models) setBuiltinModels(card.models);
			setNotice({
				tone: 'ok',
				text: result.added?.length
					? `已刷新模型列表：新增 ${result.added.length} 个模型（默认启用）`
					: '已刷新模型列表：没有新增模型',
			});
		} catch (error) {
			// 失败保留旧目录与当前勾选/隐藏集合。
			setNotice({ tone: 'error', text: `模型列表刷新失败：${errorText(error)}` });
		} finally {
			setBusy(null);
		}
	};

	const saveBuiltinModels = async () => {
		if (!editor || editor.mode !== 'builtin') return;
		const provider = editor.provider;
		setNotice(null);
		if (!builtinAvailableModels.length) {
			setNotice({ tone: 'error', text: '模型目录为空，无法保存；请先点击「刷新模型列表」拉取目录' });
			return;
		}
		if (builtinEnabledCount < 1) {
			setNotice({
				tone: 'error',
				text: '至少保留一个启用的模型；要完全停用该供应商，请使用卡片上的启用开关',
			});
			return;
		}
		setBusy('save');
		try {
			const result = await api<{ ok: true; providers: ProviderCard[] }>('/api/providers/builtin', {
				id: provider.id,
				disabledModels: builtinDisabled,
			});
			setProviders(result.providers);
			setEditor(null);
			await loadModels();
			showToast(`已保存内置模型设置：${provider.name}`);
		} catch (error) {
			// 保存失败保留编辑内容与当前勾选。
			setNotice({ tone: 'error', text: errorText(error) });
		} finally {
			setBusy(null);
		}
	};

	const validateDraft = (): string | null => {
		if (!draft.name.trim()) return '请填写供应商显示名称';
		if (!draft.baseUrl.trim()) return '请填写 Base URL';
		if (!/^https?:\/\//i.test(draft.baseUrl.trim())) return 'Base URL 需要以 http:// 或 https:// 开头';
		if (!ENV_RE.test(draft.apiKeyEnv.trim())) {
			return 'API Key 环境变量名只能包含字母、数字和下划线，且不能以数字开头';
		}
		if (!draft.models.length && !builtinCatalog) {
			return '自定义供应商至少需要一个模型：先获取模型列表，或手动添加模型 ID';
		}
		return null;
	};

	const connectionBody = () => ({
		api: draft.api,
		baseUrl: draft.baseUrl,
		apiKeyEnv: draft.apiKeyEnv,
	});

	const runTest = async () => {
		setNotice(null);
		const problem = !draft.baseUrl.trim()
			? '请先填写 Base URL'
			: !ENV_RE.test(draft.apiKeyEnv.trim())
				? '请先填写合法的 API Key 环境变量名'
				: null;
		if (problem) {
			setNotice({ tone: 'error', text: problem });
			return;
		}
		setBusy('test');
		try {
			const result = await api<ProviderConnectionResult>('/api/providers/test', connectionBody());
			setNotice({
				tone: 'ok',
				text: `连接成功 · ${result.latencyMs}ms · 发现 ${result.modelCount} 个模型 · ${result.endpoint}`,
			});
		} catch (error) {
			setNotice({ tone: 'error', text: errorText(error) });
		} finally {
			setBusy(null);
		}
	};

	const fetchModels = async () => {
		setNotice(null);
		const problem = !draft.baseUrl.trim()
			? '请先填写 Base URL'
			: !ENV_RE.test(draft.apiKeyEnv.trim())
				? '请先填写合法的 API Key 环境变量名'
				: null;
		if (problem) {
			setNotice({ tone: 'error', text: problem });
			return;
		}
		setBusy('fetch');
		try {
			const result = await api<ProviderModelsResult>('/api/providers/models', connectionBody());
			setRemoteModels(result.models);
			if (!result.models.length) {
				setNotice({ tone: 'info', text: '连接成功，但接口没有返回模型；可以在下方手动添加模型 ID。' });
			} else {
				// 小列表直接勾选，大目录交给用户筛选，避免一次注册几百个模型。
				setDraft((current) =>
					current.models.length || result.models.length > 50
						? current
						: { ...current, models: result.models },
				);
				setNotice({
					tone: 'ok',
					text:
						result.models.length > 50
							? `获取到 ${result.models.length} 个模型，请勾选要启用的项。`
							: `获取到 ${result.models.length} 个模型，已默认选中。`,
				});
			}
		} catch (error) {
			setNotice({ tone: 'error', text: errorText(error) });
		} finally {
			setBusy(null);
		}
	};

	const updateModelCapability = (id: string, key: 'reasoning' | 'supportsImages', value: boolean) => {
		patchDraft({
			models: draft.models.map((model) => (model.id === id ? { ...model, [key]: value } : model)),
		});
	};

	/** 上下文窗口 / 最大输出：tokens 或 undefined（未声明）。undefined 会显式覆盖 /models 返回值。 */
	const updateModelLimit = (id: string, key: 'contextWindow' | 'maxTokens', tokens: number | undefined) => {
		patchDraft({
			models: draft.models.map((model) => (model.id === id ? { ...model, [key]: tokens } : model)),
		});
	};

	const addManualModel = () => {
		const id = manualModel.trim();
		if (!id) return;
		if (selectedIds.has(id)) {
			setManualModel('');
			return;
		}
		patchDraft({ models: [...draft.models, { id, name: id }] });
		setManualModel('');
	};

	const saveProvider = async () => {
		const problem = validateDraft();
		if (problem) {
			setNotice({ tone: 'error', text: problem });
			return;
		}
		setBusy('save');
		setNotice(null);
		try {
			const id = draft.id.trim() || makeProviderId(draft.name);
			const result = await api<{ provider: { id: string }; providers: ProviderCard[] }>('/api/providers', {
				id,
				name: draft.name.trim(),
				api: draft.api,
				baseUrl: draft.baseUrl.trim(),
				apiKeyEnv: draft.apiKeyEnv.trim(),
				models: draft.models,
			});
			setProviders(result.providers);
			forgetQuota(result.provider.id);
			setEditor(null);
			await loadModels();
			showToast(`供应商已保存：${draft.name.trim()}`);
		} catch (error) {
			setNotice({ tone: 'error', text: errorText(error) });
		} finally {
			setBusy(null);
		}
	};

	const removeProvider = async (provider: ProviderCard) => {
		if (!window.confirm(`删除自定义供应商「${provider.name}」？`)) return;
		setBusy('delete');
		try {
			const result = await api<{ ok: true; providers: ProviderCard[] }>('/api/providers/delete', {
				id: provider.id,
			});
			setProviders(result.providers);
			forgetQuota(provider.id);
			await loadModels();
			showToast(
				currentProvider === provider.id
					? `已删除 ${provider.name}；当前会话仍指向该模型，请在输入框切换模型`
					: `已删除供应商：${provider.name}`,
			);
		} catch (error) {
			showToast(`删除失败：${errorText(error)}`);
		} finally {
			setBusy(null);
		}
	};

	const renderBuiltinEditor = () => {
		if (!editor || editor.mode !== 'builtin') return null;
		const provider = editor.provider;
		const disabledProvider = provider.enabled === false;
		return (
			<section
				id="provider-editor"
				className="provider-editor provider-builtin-editor"
				aria-labelledby="provider-editor-title"
			>
				<header className="provider-editor-head">
					<button
						id="provider-cancel-top"
						type="button"
						className="provider-back"
						aria-label="返回供应商列表"
						title={busy !== null ? '处理中…' : '返回供应商列表'}
						disabled={busy !== null}
						onClick={closeEditor}
					>
						<ArrowLeft aria-hidden="true" />
					</button>
					<ProviderMark providerId={provider.id} name={provider.name} />
					<div>
						<h3 id="provider-editor-title">编辑内置模型：{provider.name}</h3>
						<p>
							勾选要启用的模型；取消勾选的模型保存为隐藏名单，之后刷新发现的新模型默认启用。模型能力由 Pi
							内置目录提供，这里不修改上下文窗口、最大输出、思考或视觉能力。
						</p>
					</div>
				</header>

				<div className="provider-test-row">
					<button
						id="provider-refresh-models"
						type="button"
						className="ghost provider-secondary"
						disabled={busy !== null}
						aria-label="刷新模型列表"
						onClick={() => void refreshBuiltinModels(provider.id)}
					>
						{busy === 'refresh' ? (
							<Loader2 className="spin" aria-hidden="true" />
						) : (
							<RefreshCw aria-hidden="true" />
						)}
						刷新模型列表
					</button>
					<span className="provider-test-hint">
						{disabledProvider
							? '供应商已停用；刷新只更新模型目录，不改变启用开关。'
							: '从 Pi 内置目录拉取最新模型；已隐藏的模型保持不变。'}
					</span>
				</div>

				{notice ? (
					<div id="provider-notice" className={`provider-status ${notice.tone}`} role="status">
						{notice.tone === 'error' ? <AlertTriangle aria-hidden="true" /> : <Check aria-hidden="true" />}
						<span>{notice.text}</span>
					</div>
				) : null}

				<section className="provider-models" aria-labelledby="provider-models-title">
					<header className="provider-models-head">
						<h4 id="provider-models-title">模型列表</h4>
						<span>
							已勾选 <strong>{builtinEnabledCount}</strong> / 共 {builtinAvailableModels.length}
						</span>
					</header>
					<p className="provider-models-note">
						勾选表示启用该模型；取消勾选会加入隐藏名单。刷新或保存不会丢失暂时不在目录里的旧隐藏 ID。
					</p>

					{builtinAvailableModels.length ? (
						<>
							<div className="provider-model-tools">
								<div className="provider-model-search">
									<Search aria-hidden="true" />
									<input
										id="provider-model-search"
										value={modelQuery}
										placeholder="筛选模型 ID 或名称"
										aria-label="筛选模型 ID 或名称"
										autoComplete="off"
										spellCheck={false}
										onChange={(event) => setModelQuery(event.target.value)}
									/>
								</div>
								<button
									id="provider-select-all"
									type="button"
									className="provider-text-btn"
									disabled={busy !== null}
									onClick={selectAllBuiltinModels}
								>
									全选
								</button>
								<button
									id="provider-clear-all"
									type="button"
									className="provider-text-btn"
									disabled={busy !== null}
									onClick={clearAllBuiltinModels}
								>
									清空
								</button>
							</div>
							<div className="provider-model-list" id="provider-model-list">
								{builtinFilteredModels.map((model) => {
									const checked = !builtinHidden.has(model.id);
									const context = contextLabel(model);
									return (
										<div key={model.id} className={`provider-model-row${checked ? ' selected' : ''}`}>
											<label className="provider-model-select">
												<input
													type="checkbox"
													checked={checked}
													aria-label={`启用模型 ${model.id}`}
													onChange={() => updateBuiltinHidden(model.id, checked)}
												/>
												<span className="provider-model-check" aria-hidden="true">
													{checked ? <Check /> : null}
												</span>
												<span className="provider-model-copy">
													<strong>{model.name !== model.id ? model.name : model.id}</strong>
													<small>
														{model.name !== model.id ? `${model.id} · ` : ''}
														{context || `上下文未声明（运行时默认 ${FALLBACK_CONTEXT_K}k）`}
													</small>
												</span>
											</label>
										</div>
									);
								})}
								{!builtinFilteredModels.length ? <p className="provider-model-empty">没有匹配的模型</p> : null}
							</div>
						</>
					) : (
						<p className="provider-empty-note">
							模型目录为空，请点击「刷新模型列表」拉取目录；目录为空时无法保存启用设置。
						</p>
					)}
				</section>

				<footer className="provider-editor-footer">
					<button
						id="provider-cancel"
						type="button"
						className="ghost provider-cancel"
						disabled={busy !== null}
						onClick={closeEditor}
					>
						取消
					</button>
					<button
						id="provider-save"
						type="button"
						className="provider-primary"
						disabled={busy !== null}
						onClick={() => void saveBuiltinModels()}
					>
						{busy === 'save' ? <Loader2 className="spin" aria-hidden="true" /> : <Check aria-hidden="true" />}
						保存启用设置
					</button>
				</footer>
			</section>
		);
	};

	const renderEditor = () => {
		if (!editor) return null;
		const add = editor.mode === 'add';
		const option = API_OPTIONS.find((item) => item.value === draft.api) ?? API_OPTIONS[0];
		return (
			<section id="provider-editor" className="provider-editor" aria-labelledby="provider-editor-title">
				<header className="provider-editor-head">
					<button
						id="provider-cancel-top"
						type="button"
						className="provider-back"
						aria-label="返回供应商列表"
						title="返回供应商列表"
						onClick={closeEditor}
					>
						<ArrowLeft aria-hidden="true" />
					</button>
					<ProviderMark providerId={preset?.id ?? 'custom'} name={preset?.name ?? 'Custom'} />
					<div>
						<h3 id="provider-editor-title">{add ? '添加供应商' : `编辑：${editor.provider.name}`}</h3>
						<p>选择常用供应商预设，或手动填写协议与地址；密钥只保存环境变量名。</p>
					</div>
				</header>

				<section className="provider-presets" aria-labelledby="provider-presets-title">
					<div className="provider-presets-head">
						<div>
							<strong id="provider-presets-title">常用内置供应商</strong>
							<p>选一个预设，协议和 Base URL 会自动填好；通常只需要确认 API Key 环境变量名。</p>
						</div>
					</div>
					<div className="provider-preset-grid" role="radiogroup" aria-label="常用供应商">
						<button
							id="provider-preset-custom"
							type="button"
							role="radio"
							aria-checked={!preset}
							className={`provider-preset${!preset ? ' selected' : ''}`}
							onClick={() => choosePreset(null)}
						>
							<ProviderMark providerId="custom" name="自定义" size="sm" />
							<span className="provider-preset-copy">
								<strong>自定义</strong>
								<small>手动填写协议与地址</small>
							</span>
						</button>
						{PROVIDER_PRESETS.map((item) => (
							<button
								key={item.key}
								id={`provider-preset-${item.key}`}
								type="button"
								role="radio"
								aria-checked={preset?.key === item.key}
								className={`provider-preset${preset?.key === item.key ? ' selected' : ''}`}
								title={`${item.name} · ${item.apiKeyEnv}`}
								onClick={() => choosePreset(item)}
							>
								<ProviderMark providerId={item.id} name={item.name} size="sm" />
								<span className="provider-preset-copy">
									<strong>{item.name}</strong>
									<small>{item.apiKeyEnv}</small>
								</span>
							</button>
						))}
					</div>
					<p className="provider-preset-note">
						{preset
							? `已套用 ${preset.name} 预设：保存后直接使用 Pi 自带的模型目录，无需先拉取模型。`
							: '没有合适预设？保持「自定义」，手动填写协议、Base URL 和模型。'}
					</p>
				</section>

				<div className="provider-form-grid">
					<div className="settings-field provider-env-field">
						<label htmlFor="provider-env">API Key 环境变量</label>
						<CredentialEnvPicker
							id="provider-env"
							value={draft.apiKeyEnv}
							options={credentialOptions}
							placeholder="OPENAI_API_KEY，或选择凭据"
							onChange={(value) => patchDraft({ apiKeyEnv: value })}
						/>
						<p className="settings-note">
							可直接输入，也可从设置 → 凭据的 env 层条目选择；密钥值不写入供应商配置。
						</p>
					</div>
					<div className="settings-field">
						<label htmlFor="provider-name">显示名称</label>
						<input
							id="provider-name"
							value={draft.name}
							placeholder="例如：公司网关 / OpenRouter"
							autoComplete="off"
							spellCheck={false}
							onChange={(event) => patchDraft({ name: event.target.value })}
						/>
					</div>
				</div>

				<div className="provider-form-grid">
					<div className="settings-field">
						<label htmlFor="provider-id">供应商 ID</label>
						<input
							id="provider-id"
							value={draft.id}
							placeholder="留空自动生成"
							autoComplete="off"
							spellCheck={false}
							disabled={!add}
							onChange={(event) => patchDraft({ id: event.target.value.toLowerCase() })}
						/>
						<p className="settings-note">模型引用格式：{draft.id || 'provider-id'}/模型 ID</p>
					</div>
					<div className="settings-field">
						<label htmlFor="provider-api">API 协议</label>
						<select
							id="provider-api"
							className="select"
							value={draft.api}
							onChange={(event) => patchDraft({ api: event.target.value })}
						>
							{API_OPTIONS.map((item) => (
								<option key={item.value} value={item.value}>
									{item.label}
								</option>
							))}
						</select>
						<p className="settings-note">{option.hint}</p>
					</div>
				</div>

				<div className="settings-field">
					<label htmlFor="provider-base-url">Base URL</label>
					<input
						id="provider-base-url"
						value={draft.baseUrl}
						placeholder="https://api.openai.com/v1"
						autoComplete="off"
						spellCheck={false}
						onChange={(event) => patchDraft({ baseUrl: event.target.value })}
					/>
					<p className="settings-note">
						可填写站点根地址或带 /v1 的地址；连接时会自动尝试 /models 与 /v1/models。
					</p>
				</div>

				<div className="provider-test-row">
					<button
						id="provider-test"
						type="button"
						className="ghost provider-secondary"
						disabled={busy !== null}
						onClick={() => void runTest()}
					>
						{busy === 'test' ? <Loader2 className="spin" aria-hidden="true" /> : <Zap aria-hidden="true" />}
						测试连接
					</button>
					<button
						id="provider-fetch-models"
						type="button"
						className="ghost provider-secondary"
						disabled={busy !== null}
						onClick={() => void fetchModels()}
					>
						{busy === 'fetch' ? <Loader2 className="spin" aria-hidden="true" /> : <Download aria-hidden="true" />}
						获取模型列表
					</button>
					<span className="provider-test-hint">只读调用 /models，不产生对话费用</span>
				</div>

				{notice ? (
					<div id="provider-notice" className={`provider-status ${notice.tone}`} role="status">
						{notice.tone === 'error' ? <AlertTriangle aria-hidden="true" /> : <Check aria-hidden="true" />}
						<span>{notice.text}</span>
					</div>
				) : null}

				<section className="provider-models" aria-labelledby="provider-models-title">
					<header className="provider-models-head">
						<h4 id="provider-models-title">模型</h4>
						<span>
							{builtinCatalog && !draft.models.length ? (
								'使用内置模型目录'
							) : (
								<>
									已选 <strong>{draft.models.length}</strong> / 共 {availableModels.length}
								</>
							)}
						</span>
					</header>
					<p className="provider-models-note">思考 / 视觉默认取 /models 返回的能力；上下文窗口与最大输出可手动填写（上下文按 k tokens，例如填 1000 = 100 万）；勾选模型后可修改，保存后以这里为准。</p>

					{availableModels.length ? (
						<>
							<div className="provider-model-tools">
								<div className="provider-model-search">
									<Search aria-hidden="true" />
									<input
										id="provider-model-search"
										value={modelQuery}
										placeholder="筛选模型 ID 或名称"
										autoComplete="off"
										spellCheck={false}
										onChange={(event) => setModelQuery(event.target.value)}
									/>
								</div>
								<button
									type="button"
									className="provider-text-btn"
									onClick={() => patchDraft({ models: availableModels })}
								>
									全选
								</button>
								<button
									type="button"
									className="provider-text-btn"
									onClick={() => patchDraft({ models: [] })}
								>
									清空
								</button>
							</div>
							<div className="provider-model-list" id="provider-model-list">
								{filteredModels.map((model) => {
									const checked = selectedIds.has(model.id);
									const context = contextLabel(model);
									return (
										<div key={model.id} className={`provider-model-row${checked ? ' selected' : ''}`}>
											<label className="provider-model-select">
												<input
													type="checkbox"
													checked={checked}
													onChange={() => {
														patchDraft({
															models: checked
																? draft.models.filter((item) => item.id !== model.id)
																: [...draft.models, model],
														});
													}}
												/>
												<span className="provider-model-check" aria-hidden="true">
													{checked ? <Check /> : null}
												</span>
												<span className="provider-model-copy">
													<strong>{model.name !== model.id ? model.name : model.id}</strong>
													<small>
														{model.name !== model.id ? `${model.id} · ` : ''}
														{context || `上下文未声明（运行时默认 ${FALLBACK_CONTEXT_K}k）`}
													</small>
												</span>
											</label>
											<div className="provider-model-flags" aria-label={`${model.id} 模型能力`}>
												<button
													type="button"
													className={`provider-model-flag${model.reasoning === true ? ' active' : ''}`}
													aria-pressed={model.reasoning === true}
													disabled={!checked}
													title={checked ? '是否支持思考等级；保存后以这里为准' : '先勾选模型，再修改思考能力'}
													onClick={() => updateModelCapability(model.id, 'reasoning', model.reasoning !== true)}
												>
													思考
												</button>
												<button
													type="button"
													className={`provider-model-flag${model.supportsImages === true ? ' active' : ''}`}
													aria-pressed={model.supportsImages === true}
													disabled={!checked}
													title={checked ? '是否支持图片输入；保存后以这里为准' : '先勾选模型，再修改视觉能力'}
													onClick={() => updateModelCapability(model.id, 'supportsImages', model.supportsImages !== true)}
												>
													视觉
												</button>
											</div>
											<div className="provider-model-limits" aria-label={`${model.id} 容量`}>
												<ModelLimitField
													id={`provider-model-context-${encodeURIComponent(model.id)}`}
													label="上下文"
													value={model.contextWindow}
													scale={1000}
													unit="k"
													minTokens={1000}
													maxTokens={10_000_000}
													placeholder={`未声明（运行时默认 ${FALLBACK_CONTEXT_K}k）`}
													disabled={!checked}
													onChange={(tokens) => updateModelLimit(model.id, 'contextWindow', tokens)}
												/>
												<ModelLimitField
													id={`provider-model-max-tokens-${encodeURIComponent(model.id)}`}
													label="输出"
													value={model.maxTokens}
													scale={1}
													unit="tokens"
													minTokens={1}
													maxTokens={1_000_000}
													placeholder="未声明（默认 16k）"
													disabled={!checked}
													onChange={(tokens) => updateModelLimit(model.id, 'maxTokens', tokens)}
												/>
											</div>
										</div>
									);
								})}
								{!filteredModels.length ? <p className="provider-model-empty">没有匹配的模型</p> : null}
							</div>
						</>
					) : (
						<p className="provider-empty-note">
							{builtinCatalog
								? `将直接使用 Pi 内置的 ${preset?.name ?? ''} 模型目录，无需拉取；如需只开放部分模型，可点「获取模型列表」。`
								: '还没有模型。点击「获取模型列表」，或在下方手动添加模型 ID。'}
						</p>
					)}

					<div className="provider-manual-row">
						<input
							id="provider-manual-model"
							value={manualModel}
							placeholder="手动添加模型 ID，例如 gpt-4o-mini"
							autoComplete="off"
							spellCheck={false}
							onChange={(event) => setManualModel(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === 'Enter') {
									event.preventDefault();
									addManualModel();
								}
							}}
						/>
						<button
							type="button"
							className="ghost provider-secondary"
							disabled={!manualModel.trim()}
							onClick={addManualModel}
						>
							<Plus aria-hidden="true" />
							添加
						</button>
					</div>
				</section>

				<footer className="provider-editor-footer">
					<button id="provider-cancel" type="button" className="ghost provider-cancel" onClick={closeEditor}>
						取消
					</button>
					<button
						id="provider-save"
						type="button"
						className="provider-primary"
						disabled={busy !== null}
						onClick={() => void saveProvider()}
					>
						{busy === 'save' ? <Loader2 className="spin" aria-hidden="true" /> : <Check aria-hidden="true" />}
						保存供应商
					</button>
				</footer>
			</section>
		);
	};

	const previewLayers = buildQuotaRingLayers(QUOTA_PREVIEW_WINDOWS, ringPrefs);
	const previewPct = quotaRingHeadline(previewLayers, ringPrefs.metric);
	const previewHot = quotaRingHot(previewPct, ringPrefs.metric);

	return (
		<section
			id="settings-panel-providers"
			className="settings-panel provider-panel"
			role="tabpanel"
			aria-labelledby="settings-tab-providers"
		>
			{editor ? (
				editor.mode === 'builtin' ? (
					renderBuiltinEditor()
				) : (
					renderEditor()
				)
			) : (
				<>
					<div className="provider-toolbar">
						<div>
							<strong>{providers.length ? `${providers.length} 个供应商` : '供应商'}</strong>
							<p>卡片展示当前可用与自定义的模型供应商；内置供应商由服务端环境直接提供。</p>
						</div>
						<div className="provider-toolbar-actions">
							<button
								id="providers-refresh"
								type="button"
								className="provider-icon-btn"
								aria-label="刷新供应商"
								title="刷新供应商"
								onClick={() => void loadProviders()}
								disabled={loading}
							>
								<RefreshCw className={loading ? 'spin' : undefined} aria-hidden="true" />
							</button>
							<button id="providers-add" type="button" className="provider-primary" onClick={openAdd}>
								<Plus aria-hidden="true" />
								添加供应商
							</button>
						</div>
					</div>

					{loadError ? (
						<div className="provider-status error" role="alert">
							<AlertTriangle aria-hidden="true" />
							<span>{loadError}</span>
							<button type="button" className="provider-text-btn" onClick={() => void loadProviders()}>
								重试
							</button>
						</div>
					) : null}

					{loading && !providers.length ? (
						<div className="provider-loading">
							<Loader2 className="spin" aria-hidden="true" />
							正在读取供应商…
						</div>
					) : !providers.length && !loadError ? (
						<div className="provider-empty">
							<Server aria-hidden="true" />
							<strong>还没有可用供应商</strong>
							<p>内置供应商需要对应的 API Key 环境变量；也可以添加一个兼容 OpenAI / Anthropic 的自定义供应商。</p>
							<button type="button" className="provider-primary" onClick={openAdd}>
								<Plus aria-hidden="true" />
								添加第一个供应商
							</button>
						</div>
					) : (
						<div id="providers-list" className="provider-grid">
							{providers.map((provider) => {
								const custom = provider.kind === 'custom';
								const current = currentProvider === provider.id;
								const disabled = provider.enabled === false;
								const quota = quotas[provider.id];
								const quotaLoading = Boolean(quotaBusy[provider.id]);
								const credential = provider.apiKeyEnv || provider.auth.label || (provider.auth.configured ? '已配置' : '未配置');
								return (
									<article
										key={provider.id}
										className={`provider-card ${providerTone(provider.id)}${custom ? ' custom' : ''}${
											current ? ' current' : ''
										}${provider.auth.configured ? '' : ' unconfigured'}${disabled ? ' disabled' : ''}`}
										data-provider-id={provider.id}
									>
										<header className="provider-card-head">
											<ProviderMark providerId={provider.id} name={provider.name} />
											<div className="provider-card-title">
												<h3>{provider.name}</h3>
												<div className="provider-card-sub">
													<code>{provider.id}</code>
													<ProviderConnectivity
														quota={quota}
														loading={quotaLoading}
														configured={provider.auth.configured}
														enabled={!disabled}
													/>
												</div>
											</div>
											<span className={`provider-badge ${custom ? 'custom' : 'builtin'}${disabled ? ' disabled' : ''}`}>
												{disabled ? '已停用' : custom ? '自定义' : '内置'}
											</span>
										</header>

										{current ? <span className="provider-current">当前使用</span> : null}

										<dl className="provider-meta">
											<div>
												<dt>协议</dt>
												<dd title={provider.apis.map(apiLabel).join(' / ')}>
													{provider.api ? apiLabel(provider.api) : provider.apis.length ? `${provider.apis.length} 种协议` : '—'}
												</dd>
											</div>
											<div>
												<dt>模型</dt>
												<dd>
													{custom
														? `${provider.modelCount} 个`
														: `${provider.modelCount} 可用 / ${provider.modelTotal} 总计`}
												</dd>
											</div>
											<div className="wide">
												<dt>Base URL</dt>
												<dd title={provider.baseUrl || undefined}>
													{provider.baseUrl || '由内置 SDK 管理'}
												</dd>
											</div>
											<div className="wide">
												<dt>凭据</dt>
												<dd className="provider-credential">
													<StatusDot ok={provider.auth.configured} />
													<code>{credential}</code>
													<span className={provider.auth.configured ? 'ok' : 'missing'}>
														{provider.auth.configured ? '可用' : '缺少环境变量'}
													</span>
												</dd>
											</div>
										</dl>

										<ProviderQuotaView
											quota={quota}
											loading={quotaLoading}
											configured={provider.auth.configured}
											enabled={!disabled}
											onRefresh={() => void refreshProvider(provider.id)}
										/>

										<div className="provider-card-actions">
											<label
												className="provider-enable"
												title={disabled ? '重新启用供应商' : '停用供应商（保留配置）'}
											>
												<span className="settings-switch">
													<input
														type="checkbox"
														checked={!disabled}
														disabled={busy !== null}
														aria-label={`${disabled ? '启用' : '停用'}供应商 ${provider.name}`}
														onChange={(event) => void toggleProvider(provider, event.target.checked)}
													/>
													<span aria-hidden="true" />
												</span>
												<span>{disabled ? '已停用' : '启用'}</span>
											</label>
											<span className="provider-actions-spacer" />
											<button
												type="button"
												className="provider-card-btn"
												disabled={busy !== null}
												aria-label={custom ? `编辑供应商 ${provider.name}` : `编辑内置模型 ${provider.name}`}
												onClick={() => (custom ? openEdit(provider) : openBuiltinEdit(provider))}
											>
												<Pencil aria-hidden="true" />
												{custom ? '编辑' : '编辑模型'}
											</button>
											{custom ? (
												<button
													type="button"
													className="provider-card-btn danger"
													disabled={busy !== null}
													aria-label={`删除供应商 ${provider.name}`}
													onClick={() => void removeProvider(provider)}
												>
													<Trash2 aria-hidden="true" />
													删除
												</button>
											) : null}
										</div>
									</article>
								);
							})}
						</div>
					)}

					<section
						id="quota-ring-settings"
						className="quota-ring-settings"
						aria-labelledby="quota-ring-settings-title"
					>
						<div className="quota-ring-settings-head">
							<div className="quota-ring-settings-copy">
								<strong id="quota-ring-settings-title">订阅额度环</strong>
								<p>状态栏三层环的显示方式，只保存在本机浏览器。</p>
							</div>
							<div className={`quota-ring-preview${previewHot ? ' hot' : ''}`} aria-hidden="true">
								<div id="quota-ring-preview" className="ring quota">
									<svg viewBox="0 0 36 36">
										{previewLayers.map((layer) => (
											<g key={layer.key}>
												<circle className="ring-track" cx="18" cy="18" r={layer.radius} />
												<circle
													className={`ring-fill ${layer.className}${layer.limited ? ' limited' : ''}`}
													cx="18"
													cy="18"
													r={layer.radius}
													pathLength={100}
													strokeDasharray="100"
													strokeDashoffset={100 - layer.percent}
												/>
											</g>
										))}
									</svg>
									<span className="ring-val">{previewPct}</span>
								</div>
								<span className="quota-ring-preview-caption">预览</span>
							</div>
						</div>
						<div className="quota-ring-setting-row">
							<div className="quota-ring-setting-copy">
								<strong>内外圈顺序</strong>
								<small>按时间跨度从外到内，或把最短的 5h 放外层。</small>
							</div>
							<div className="quota-ring-segmented" role="group" aria-label="内外圈顺序">
								<button
									id="quota-ring-order-30d"
									type="button"
									className={ringPrefs.order === '30d-outer' ? 'active' : undefined}
									aria-pressed={ringPrefs.order === '30d-outer'}
									onClick={() => updateQuotaRingPrefs({ order: '30d-outer' })}
								>
									外 30d → 内 5h
								</button>
								<button
									id="quota-ring-order-5h"
									type="button"
									className={ringPrefs.order === '5h-outer' ? 'active' : undefined}
									aria-pressed={ringPrefs.order === '5h-outer'}
									onClick={() => updateQuotaRingPrefs({ order: '5h-outer' })}
								>
									外 5h → 内 30d
								</button>
							</div>
						</div>
						<div className="quota-ring-setting-row">
							<div className="quota-ring-setting-copy">
								<strong>显示数值</strong>
								<small>环和中心数字显示已用百分比，还是剩余百分比。</small>
							</div>
							<div className="quota-ring-segmented" role="group" aria-label="显示数值">
								<button
									id="quota-ring-metric-used"
									type="button"
									className={ringPrefs.metric === 'used' ? 'active' : undefined}
									aria-pressed={ringPrefs.metric === 'used'}
									onClick={() => updateQuotaRingPrefs({ metric: 'used' })}
								>
									用量
								</button>
								<button
									id="quota-ring-metric-remaining"
									type="button"
									className={ringPrefs.metric === 'remaining' ? 'active' : undefined}
									aria-pressed={ringPrefs.metric === 'remaining'}
									onClick={() => updateQuotaRingPrefs({ metric: 'remaining' })}
								>
									余量
								</button>
							</div>
						</div>
					</section>

					<p className="settings-note provider-footnote">
						自定义供应商保存后立即注册到当前进程；模型可在输入框的模型菜单或「模型与工具」里切换。
					</p>
				</>
			)}
		</section>
	);
}
