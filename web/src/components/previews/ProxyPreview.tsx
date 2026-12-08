import { useCallback, useEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { api } from '@/lib/api';
import type { PanelTab } from '@/lib/panel';
import { useStore } from '@/lib/store';
import { BridgeMarkOverlay, useBridgePreview } from '@/components/previews/useBridgePreview';

type ProxyTab = Extract<PanelTab, { kind: 'proxy' }>;

interface PreviewTarget {
	id: string;
	label: string;
	baseUrl: string;
	credential?: string;
	insecure?: boolean;
	createdAt: number;
}

/**
 * URL 代理预览：把用户自部署的容器页面接进右栏。
 *
 * 两个形态：
 * - 选择器（无 targetId）：目标列表 + 新建表单。目标只能用户显式配置——
 *   这是 SSRF 防线，agent 工具只接受已打开的预览会话，不接触 URL。
 * - 目标页（有 targetId）：iframe 指向代理源 /t/<id>/…，bridge 注入后
 *   agent 可操作、用户可标定；页面自己存 Cookie（表单登录的前提），
 *   与主应用不同 origin，彼此隔离。
 */
export function ProxyPreview({ tab }: { tab: ProxyTab }) {
	return tab.targetId ? <ProxyFrame tab={tab} key={tab.targetId} /> : <ProxyPicker />;
}

/* ------------------------------------------------------------------ *
 * 选择器形态
 * ------------------------------------------------------------------ */

function ProxyPicker() {
	const openProxyTarget = useStore((s) => s.openProxyTarget);
	const [targets, setTargets] = useState<PreviewTarget[] | null>(null);
	const [credentials, setCredentials] = useState<Array<{ name: string; label?: string }>>([]);
	const [showForm, setShowForm] = useState(false);
	const [error, setError] = useState('');

	const refresh = useCallback(async () => {
		try {
			const data = await api<{ targets: PreviewTarget[] }>('/api/preview/targets');
			setTargets(data.targets ?? []);
		} catch (failure) {
			setTargets([]);
			setError(failure instanceof Error ? failure.message : String(failure));
		}
	}, []);

	useEffect(() => {
		void refresh();
		void api<{ credentials?: Array<{ name: string; label?: string }> }>('/api/credentials')
			.then((data) => setCredentials(data.credentials ?? []))
			.catch(() => setCredentials([]));
	}, [refresh]);

	const remove = async (target: PreviewTarget) => {
		await api('/api/preview/targets/delete', { id: target.id }).catch(() => undefined);
		void refresh();
	};

	return (
		<div className="proxy-picker">
			<div className="proxy-picker-head">
				<strong>网页代理</strong>
				<button type="button" className="preview-action" onClick={() => setShowForm((value) => !value)}>
					<Plus aria-hidden="true" /> 新建目标
				</button>
			</div>
			<p className="proxy-picker-hint">
				只代理你在这里显式配置的地址；页面里的登录、Cookie 都由页面自己处理，agent 拿到的是已打开的会话。
			</p>
			{error ? <div className="proxy-picker-error">{error}</div> : null}
			{showForm ? (
				<TargetForm
					credentials={credentials}
					onCreated={async (target) => {
						setShowForm(false);
						void refresh();
						openProxyTarget(target.id);
					}}
				/>
			) : null}
			{targets === null ? (
				<div className="preview-loading">
					<span className="spinner" aria-hidden="true" />
					加载中…
				</div>
			) : targets.length === 0 && !showForm ? (
				<div className="proxy-picker-empty">还没有代理目标，点「新建目标」添加。</div>
			) : (
				<ul className="proxy-target-list">
					{(targets ?? []).map((target) => (
						<li key={target.id} className="proxy-target-item">
							<button type="button" className="proxy-target-open" onClick={() => openProxyTarget(target.id)}>
								<span className="proxy-target-label">{target.label}</span>
								<span className="proxy-target-url">{target.baseUrl}</span>
							</button>
							{target.credential ? <span className="proxy-target-cred" title={`绑定凭据：${target.credential}`}>🔑</span> : null}
							<button
								type="button"
								className="preview-action proxy-target-delete"
								title="删除目标"
								aria-label={`删除 ${target.label}`}
								onClick={() => void remove(target)}
							>
								<Trash2 aria-hidden="true" />
							</button>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

function TargetForm({
	credentials,
	onCreated,
}: {
	credentials: Array<{ name: string; label?: string }>;
	onCreated: (target: PreviewTarget) => void;
}) {
	const [label, setLabel] = useState('');
	const [baseUrl, setBaseUrl] = useState('');
	const [credential, setCredential] = useState('');
	const [insecure, setInsecure] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');

	const submit = async () => {
		if (busy) return;
		setBusy(true);
		setError('');
		try {
			const data = await api<{ target: PreviewTarget }>('/api/preview/targets', {
				label: label.trim() || baseUrl.trim(),
				baseUrl: baseUrl.trim(),
				...(credential ? { credential } : {}),
				...(insecure ? { insecure: true } : {}),
			});
			onCreated(data.target);
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
			setBusy(false);
		}
	};

	return (
		<div className="proxy-target-form">
			<label>
				名称
				<input value={label} onChange={(event) => setLabel(event.target.value)} placeholder="我的容器" />
			</label>
			<label>
				地址
				<input
					value={baseUrl}
					onChange={(event) => setBaseUrl(event.target.value)}
					placeholder="http://192.168.1.10:8080"
				/>
			</label>
			<label>
				凭据（可选，转发时注入，密码不进模型）
				<select value={credential} onChange={(event) => setCredential(event.target.value)}>
					<option value="">无</option>
					{credentials.map((item) => (
						<option key={item.name} value={item.name}>
							{item.label || item.name}
						</option>
					))}
				</select>
			</label>
			<label className="proxy-target-insecure">
				<input type="checkbox" checked={insecure} onChange={(event) => setInsecure(event.target.checked)} />
				跳过 TLS 证书校验（自签证书用）
			</label>
			{error ? <div className="proxy-picker-error">{error}</div> : null}
			<button type="button" className="preview-action" disabled={busy || !baseUrl.trim()} onClick={() => void submit()}>
				创建并打开
			</button>
		</div>
	);
}

/* ------------------------------------------------------------------ *
 * 目标页形态
 * ------------------------------------------------------------------ */

function ProxyFrame({ tab }: { tab: ProxyTab }) {
	const [target, setTarget] = useState<PreviewTarget | null>(null);
	const targetId = tab.targetId ?? '';

	useEffect(() => {
		let cancelled = false;
		void api<{ targets: PreviewTarget[] }>('/api/preview/targets')
			.then((data) => {
				if (cancelled) return;
				setTarget((data.targets ?? []).find((item) => item.id === targetId) ?? null);
			})
			.catch(() => {
				if (!cancelled) setTarget(null);
			});
		return () => {
			cancelled = true;
		};
	}, [targetId]);

	const preview = useBridgePreview({
		root: '',
		path: target ? `proxy:${target.label}` : `proxy:${targetId}`,
		resolveSrc: (registration) => {
			if (!registration?.proxyOrigin || !target) return null;
			const path = (tab.path ?? '').replace(/^\/+/, '');
			const query = new URLSearchParams({ pt: registration.token });
			return `${registration.proxyOrigin}/t/${encodeURIComponent(target.id)}/${path}?${query.toString()}`;
		},
		title: `代理预览：${target?.label ?? targetId}`,
	});

	if (!target) {
		return (
			<div className="preview-loading">
				<span className="spinner" aria-hidden="true" />
				加载代理目标…
			</div>
		);
	}
	if (!preview.src) {
		return (
			<div className="preview-loading">
				<span className="spinner" aria-hidden="true" />
				连接代理源…
			</div>
		);
	}

	return (
		<div className="preview-html-wrap">
			{/* 隔离靠独立 origin；sandbox 只用来收窄「代理页能对宿主做什么」：
			    - 必须带 allow-same-origin：去掉就成不透明源，页面自己存不了 Cookie（登录态全丢）；
			    - 不能给 allow-top-navigation：否则页面一句 top.location = … 就能把整个应用带走；
			    - allow-modals 是实用项：很多容器页面用 alert/confirm，不给就静默失效。 */}
			<iframe
				ref={preview.iframeRef}
				className="preview-html-frame"
				title={preview.title}
				src={preview.src}
				sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-modals"
			/>
			<BridgeMarkOverlay {...preview} />
		</div>
	);
}
