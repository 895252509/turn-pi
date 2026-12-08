/**
 * 设置 → 通用设置 → 网页代理。
 *
 * 只做一件事：改「代理监听端口」。保存后 server 立刻重绑监听（不重启进程、不断现有请求），
 * 所有已打开的代理预览会重新注册、iframe 换到新 origin（`bumpProxyEpoch`），不用手动刷新。
 *
 * 不管什么：容器 / 反向代理把端口发布出去是部署的事（compose 默认已发布 44101）。
 * 端口被占用或无权限时，server 保留原监听，把原因显示在这里。
 */

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useStore } from '@/lib/store';

interface ProxyConfigView {
	/** 当前实际监听的端口；0 = 未监听（改端口失败或部署层禁用了代理）。 */
	port: number;
	listening: boolean;
	/** 面板拼 iframe 基址用的 origin（部署层配了外部地址时是那个地址）。 */
	origin: string;
	/** 落盘的配置；`port` 为空表示还在用环境变量 / PORT+1。 */
	configured?: { port?: number; origin?: string };
}

export function ProxyPreviewSettings() {
	const bumpProxyEpoch = useStore((s) => s.bumpProxyEpoch);
	const showToast = useStore((s) => s.showToast);
	const [view, setView] = useState<ProxyConfigView | null>(null);
	const [port, setPort] = useState('');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');

	const apply = (data: ProxyConfigView) => {
		setView(data);
		const current = data.configured?.port ?? data.port;
		setPort(current ? String(current) : '');
	};

	useEffect(() => {
		void api<ProxyConfigView>('/api/preview/proxy-config')
			.then(apply)
			.catch((failure) => setError(failure instanceof Error ? failure.message : String(failure)));
	}, []);

	const save = async () => {
		if (!port.trim() || busy) return;
		setBusy(true);
		setError('');
		try {
			const data = await api<ProxyConfigView & { ok: boolean }>('/api/preview/proxy-config', { port: port.trim() });
			apply(data);
			// 端口变了：让已打开的代理预览重新注册，iframe 换到新 origin。
			bumpProxyEpoch();
			showToast(`代理端口已切到 ${data.port}`);
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
		} finally {
			setBusy(false);
		}
	};

	const status = view ? (view.listening ? `监听中 ${view.origin}` : '未监听') : '读取中…';

	return (
		<div className="settings-section">
			<h3>网页代理</h3>
			<div className="settings-card">
				<div className="settings-field">
					<label htmlFor="settings-proxy-port">代理监听端口</label>
					<input
						id="settings-proxy-port"
						inputMode="numeric"
						spellCheck={false}
						placeholder="44101"
						value={port}
						disabled={busy}
						onChange={(event) => setPort(event.target.value.replace(/[^\d]/g, ''))}
						onKeyDown={(event) => {
							if (event.key === 'Enter') void save();
						}}
					/>
					<p className="settings-note">当前状态：{status}</p>
				</div>
				<div className="settings-row">
					<span className="settings-row-copy">
						<strong>保存后立刻生效</strong>
						<small>server 现场重绑监听；已打开的代理预览会自动重连</small>
					</span>
					<button
						id="settings-proxy-save"
						type="button"
						className="ghost small"
						disabled={busy || !port.trim()}
						onClick={() => void save()}
					>
						保存
					</button>
				</div>
			</div>
			{error ? <p className="proxy-picker-error">{error}</p> : null}
			<p className="settings-note">
				只影响 node 的监听端口；容器或反向代理要把这个端口发布出去（compose 默认发布 44101）。
				右侧面板的「网页代理」预览走这个端口，与主应用不同端口因而不同源。
			</p>
		</div>
	);
}
