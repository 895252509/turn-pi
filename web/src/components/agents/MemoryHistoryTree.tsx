import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { History, RotateCcw, X } from 'lucide-react';
import { DiffPatch } from '@/components/diff/DiffPatch';
import { api } from '@/lib/api';
import { useStore } from '@/lib/store';
import type { AgentMemoryRollback, AgentMemoryVersion, AgentMemoryVersionBody, AgentMemoryHistory } from '@/lib/types';
import type { MemoryPredecessor } from '@/lib/memory-history';
import {
	absoluteTimeText,
	buildMemoryDiffPatch,
	charChangeText,
	firstLineSummary,
	isSelfEvolving,
	memoryPredecessor,
	memoryReasonBadge,
	prunedMemoryText,
	relativeTimeText,
} from '@/lib/memory-history';
import { parsePatch } from '@/lib/diff';

/**
 * Agent 页「岗位记忆」里的**自演进历史时间树**。
 *
 * 每写一次 `MEMORY.md` 就有一版（服务端 `server/memory-history.ts` 是 append-only 的），
 * 这一栏回答三个问题：谁在什么时候改的、改多了多少、能不能回到那一版。
 *
 * 三条不能省的规矩（每一条都对应一个真实的错法）：
 *   1. **徽章按 `reason` 一一对应**，未知 reason 显示「未知来源（x）」，绝不回落成「手动」——
 *      回落就是把模型自己写的整合说成有人动过手；
 *   2. **回滚要二次确认**：它是一次写（会改当前 `MEMORY.md`），确认文案里必须写明
 *      「回滚会追加一版新的历史，旧版本不会消失」，否则人会以为回滚会抹掉历史；
 *   3. **`available:false` 是第三种状态**，不是「这一版是空的」：正文被保留策略清掉了，
 *      能看见、能说明、但**不能回滚**（按钮禁用并说清原因）。
 *
 * diff 复用既有的 `DiffPatch` + `parsePatch`（`web/src/lib/diff.ts`），**没有另造渲染器**：
 * 仓库里那套 diff 明确不做左右并排（要词级对比得换 CodeMirror Merge），
 * 所以这里是 unified 视图；好处是行上的 `+3 −1` 与展开画出来的红绿行永远同一个口径。
 */

type BodyState =
	| { status: 'loading' }
	| { status: 'ok'; text: string }
	| { status: 'pruned' }
	| { status: 'error'; message: string };

/** 正文按 id 缓存后并发拉；一版一个请求（正文不在 index 里），并发压到 4 以免刷爆本地服务。 */
const BODY_CONCURRENCY = 4;
const HISTORY_LIMIT = 50;

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function rowDiff(
	version: AgentMemoryVersion,
	body: BodyState | undefined,
	predecessor: MemoryPredecessor,
	previous: AgentMemoryVersion | undefined,
	previousBody: BodyState | undefined,
): { kind: 'pruned' } | { kind: 'body-error'; message: string } | { kind: 'loading' } | { kind: 'first' } | { kind: 'previous-missing' } | { kind: 'previous-pruned' } | { kind: 'same' } | { kind: 'diff'; patch: string; additions: number; deletions: number } {
	if (!version.available) return { kind: 'pruned' };
	if (body?.status === 'error') return { kind: 'body-error', message: body.message };
	if (body?.status !== 'ok') return { kind: 'loading' };
	if (predecessor.state === 'first') return { kind: 'first' };
	if (predecessor.state === 'missing') return { kind: 'previous-missing' };
	if (!previous) return { kind: 'previous-missing' };
	if (!previous.available) return { kind: 'previous-pruned' };
	if (previousBody?.status !== 'ok') return { kind: 'loading' };
	const patch = buildMemoryDiffPatch(previousBody.text, body.text);
	if (!patch) return { kind: 'same' };
	const parsed = parsePatch(patch);
	return { kind: 'diff', patch, additions: parsed.additions, deletions: parsed.deletions };
}

function diffLabel(diff: ReturnType<typeof rowDiff>): string {
	switch (diff.kind) {
		case 'pruned':
			return '正文已清理';
		case 'body-error':
			return '读不到';
		case 'loading':
			return '…';
		case 'first':
			return '—';
		case 'previous-missing':
			return '上一版不在本页';
		case 'previous-pruned':
			return '上一版已清理';
		case 'same':
			return '无差异';
		default:
			return `+${diff.additions} −${diff.deletions}`;
	}
}

export function MemoryHistoryTree({
	agentId,
	revision,
	onRolledBack,
}: {
	agentId: string;
	/** 记忆被写过（保存 / 清空）之后 +1：这里重新拉一次列表，不用刷新页面。 */
	revision: number;
	/** 回滚成功之后回调（父组件重读 MEMORY.md 快照）。 */
	onRolledBack?: () => void;
}) {
	const showToast = useStore((state) => state.showToast);
	const [versions, setVersions] = useState<AgentMemoryVersion[] | null>(null);
	const [historyError, setHistoryError] = useState('');
	const [bodies, setBodies] = useState<Record<string, BodyState>>({});
	const [open, setOpen] = useState<string | null>(null);
	/** 正在二次确认的版本 id；null = 没有在确认 */
	const [confirming, setConfirming] = useState<string | null>(null);
	/** 只看【整合 / 回滚】= 自演进的那部分 */
	const [selfOnly, setSelfOnly] = useState(false);
	const [rollingBack, setRollingBack] = useState(false);
	const [retry, setRetry] = useState(0);
	const seq = useRef(0);
	const bodyCache = useRef<Map<string, BodyState>>(new Map());

	const flushBodies = useCallback(() => {
		setBodies(Object.fromEntries(bodyCache.current.entries()));
	}, []);

	const loadHistory = useCallback(async (): Promise<AgentMemoryVersion[]> => {
		const current = ++seq.current;
		try {
			const data = await api<AgentMemoryHistory>(
				`/api/agents/${encodeURIComponent(agentId)}/memory/history?limit=${HISTORY_LIMIT}`,
			);
			const list = Array.isArray(data?.versions) ? data.versions : [];
			if (current !== seq.current) return [];
			setVersions(list);
			setHistoryError('');
			return list;
		} catch (err) {
			if (current !== seq.current) return [];
			setVersions(null);
			setHistoryError(errorMessage(err));
			return [];
		}
	}, [agentId]);

	// 换卡 / 被写过 / 手动重试：清掉正文缓存重新拉（正文按 id 不可变，但卡换了就该重来）。
	useEffect(() => {
		bodyCache.current.clear();
		setBodies({});
		setOpen(null);
		setConfirming(null);
		void loadHistory();
	}, [agentId, revision, retry, loadHistory]);

	const loadBodies = useCallback(
		async (list: AgentMemoryVersion[]) => {
			const pending = list.filter((version) => version.available && !bodyCache.current.has(version.id));
			if (!pending.length) return;
			for (const version of pending) bodyCache.current.set(version.id, { status: 'loading' });
			flushBodies();
			let cursor = 0;
			const worker = async () => {
				while (cursor < pending.length) {
					const version = pending[cursor];
					cursor += 1;
					try {
						const data = await api<AgentMemoryVersionBody>(
							`/api/agents/${encodeURIComponent(agentId)}/memory/history/${encodeURIComponent(version.id)}`,
						);
						bodyCache.current.set(version.id, { status: 'ok', text: String(data?.text ?? '') });
					} catch (err) {
						// 410 / 404 = 服务端说这一版取不回正文：与 `available:false` 同一种表达，
						// 绝不能当成「这一版是空的」（那会让人回滚出一个空 MEMORY.md）。
						const status = (err as { status?: number })?.status;
						bodyCache.current.set(
							version.id,
							status === 404 || status === 410 ? { status: 'pruned' } : { status: 'error', message: errorMessage(err) },
						);
					}
				}
			};
			await Promise.all(Array.from({ length: Math.min(BODY_CONCURRENCY, pending.length) }, worker));
			flushBodies();
		},
		[agentId, flushBodies],
	);

	useEffect(() => {
		if (versions?.length) void loadBodies(versions);
	}, [versions, loadBodies]);

	const selfCount = useMemo(() => (versions ?? []).filter((version) => isSelfEvolving(version.reason)).length, [versions]);

	async function rollback(version: AgentMemoryVersion) {
		if (rollingBack) return;
		setRollingBack(true);
		try {
			const data = await api<AgentMemoryRollback>(`/api/agents/${encodeURIComponent(agentId)}/memory/rollback`, {
				versionId: version.id,
			});
			setConfirming(null);
			// 回滚是**追加**：立刻重拉列表，新那版（reason=rollback、rollbackOf=目标）当场出现在树顶，
			// 不需要人刷新页面 —— 刷新才让人怀疑「我刚才到底点没点成」。
			const next = data?.versionId ? String(data.versionId) : '';
			if (next) setOpen(next);
			showToast(
				`已回滚到 ${version.id}：追加了一版新的历史，旧版本都还在${data?.idempotent ? '（目标已等于当前版，这次是幂等追加）' : ''}`,
			);
			onRolledBack?.();
			const list = await loadHistory();
			void loadBodies(list);
		} catch (err) {
			setConfirming(null);
			showToast(`回滚失败：${errorMessage(err)}`);
		} finally {
			setRollingBack(false);
		}
	}

	if (historyError) {
		return (
			<details className="agents-preview-block agents-memory-history" open data-history-state="error">
				<summary>
					<History aria-hidden="true" /> 自演进历史
				</summary>
				<p className="agents-error">
					读不到历史：{historyError}{' '}
					<button type="button" className="agents-mem-retry" onClick={() => setRetry((value) => value + 1)}>
						重试
					</button>
				</p>
			</details>
		);
	}

	return (
		<details
			className="agents-preview-block agents-memory-history"
			data-history-state={versions === null ? 'loading' : versions.length ? 'ready' : 'empty'}
		>
			<summary>
				<History aria-hidden="true" /> 自演进历史
				<span className="agents-memory-history-count">
					{versions === null ? '读取中…' : `${versions.length} 版${selfCount ? ` · 自演进 ${selfCount}` : ''}`}
				</span>
			</summary>
			{versions === null ? (
				<p className="agents-hint">正在读 MEMORY.md 的版本树…</p>
			) : !versions.length ? (
				<p className="agents-hint" data-history-empty="1">
					还没有历史：这张卡的 MEMORY.md 一次都没被写过。第一次写入（手动保存 / 整合 / 回滚 / fork 复制）之后，
					这里会一版一版列出来。
				</p>
			) : (
				<>
					<div className="agents-memory-history-tools">
						<button
							type="button"
							className="agents-mem-filter"
							aria-pressed={selfOnly}
							onClick={() => setSelfOnly((value) => !value)}
						>
							只看自演进（整合 / 回滚）
						</button>
						<span className="agents-hint">
							回滚只会追加一版，旧版本不会消失；正文被保留策略清掉的版本看得见、回不去。
						</span>
					</div>
					{selfOnly && !selfCount ? (
						<p className="agents-hint" data-history-filtered-empty="1">
							这张卡还没有自演进过的版本（没有整合、也没有回滚）。
						</p>
					) : null}
					<ul className="agents-memory-history-list">
						{versions.map((version, index) => {
							if (selfOnly && !isSelfEvolving(version.reason)) return null;
							const badge = memoryReasonBadge(version.reason);
							const predecessor = memoryPredecessor(versions, index);
							const previous = predecessor.state === 'found' ? versions[predecessor.index] : undefined;
							const body = bodies[version.id];
							const previousBody = previous ? bodies[previous.id] : undefined;
							const diff = rowDiff(version, body, predecessor, previous, previousBody);
							const isOpen = open === version.id;
							const chars =
								predecessor.state === 'first'
									? '首版'
									: predecessor.state === 'missing'
										? '上一版不在本页'
										: charChangeText(version.chars, previous?.chars);
							const summary =
								body?.status === 'ok'
									? firstLineSummary(body.text)
									: version.available
										? body?.status === 'error'
											? `正文读不到：${body.message}`
											: '正文读取中…'
										: prunedMemoryText();
							return (
								<li
									key={version.id}
									className={`agents-memory-version${isOpen ? ' open' : ''}${version.available ? '' : ' pruned'}`}
									data-version-id={version.id}
									data-reason={version.reason}
									data-self-evolving={isSelfEvolving(version.reason) ? '1' : '0'}
									data-available={version.available ? '1' : '0'}
								>
									<button
										type="button"
										className="agents-memory-version-head"
										aria-expanded={isOpen}
										title={absoluteTimeText(version.at)}
										onClick={() => {
											setOpen(isOpen ? null : version.id);
											setConfirming(null);
										}}
									>
										<span className="agents-memory-version-time" data-at={version.at}>
											{relativeTimeText(version.at)}
										</span>
										<span
											className={`agents-badge agents-memory-version-badge ${badge.className}${badge.known ? '' : ' unknown'}`}
											data-badge-known={badge.known ? '1' : '0'}
											title={badge.title}
										>
											{badge.label}
										</span>
										<span className="agents-memory-version-chars">{chars}</span>
										<span className="agents-memory-version-diff" data-diff-kind={diff.kind}>
											{diffLabel(diff)}
										</span>
										<span className="agents-memory-version-summary">{summary}</span>
									</button>
									{isOpen ? (
										<div className="agents-memory-version-body">
											<dl className="agents-memory-version-meta">
												<div>
													<dt>版本</dt>
													<dd>
														<code>{version.id}</code>
													</dd>
												</div>
												<div>
													<dt>时间</dt>
													<dd>{absoluteTimeText(version.at)}</dd>
												</div>
												<div>
													<dt>来源</dt>
													<dd title={badge.title}>
														{badge.label}
														{version.rollbackOf ? (
															<>
																{' '}
																→ 回滚目标 <code>{version.rollbackOf}</code>
															</>
														) : null}
													</dd>
												</div>
												<div>
													<dt>由谁</dt>
													<dd>
														{version.by?.agent || '（未记）'}
														{version.by?.taskId ? ` · ${version.by.taskId}` : ''}
													</dd>
												</div>
												<div>
													<dt>正文字符</dt>
													<dd>{version.chars}</dd>
												</div>
												{version.note ? (
													<div>
														<dt>备注</dt>
														<dd>{version.note}</dd>
													</div>
												) : null}
											</dl>
											{!version.available ? (
												<p className="agents-memory-version-pruned" data-pruned="1">
													{prunedMemoryText()}
												</p>
											) : body?.status === 'error' ? (
												<p className="agents-error">这一版正文读不到：{body.message}</p>
											) : body?.status !== 'ok' ? (
												<p className="agents-hint">正在读这一版的正文…</p>
											) : diff.kind === 'diff' ? (
												<div className="agents-memory-version-diffview" data-diff-additions={diff.additions} data-diff-deletions={diff.deletions}>
													<DiffPatch patch={diff.patch} wrap />
												</div>
											) : diff.kind === 'same' ? (
												<p className="agents-hint">与上一版逐字节相同，没有可显示的行级差异。</p>
											) : diff.kind === 'first' ? (
												<p className="agents-hint">这是第一版，没有可对比的上一版。</p>
											) : diff.kind === 'body-error' ? (
												<p className="agents-hint">这一版的正文读不到，比不出改了哪几行。</p>
											) : (
												<p className="agents-hint" data-diff-blocked={diff.kind}>
													{diff.kind === 'previous-pruned'
														? '上一版的正文已被清理，比不出这一版改了哪几行。'
														: '上一版不在这份列表里（版本太多被截断），比不出这一版改了哪几行。'}
												</p>
											)}
											{version.available ? (
												confirming === version.id ? (
													<div className="agents-memory-version-confirm" role="alertdialog" data-confirm="1">
														<p>
															回滚到 <code>{version.id}</code>（{badge.label} · {absoluteTimeText(version.at)}）会把{' '}
															<code>MEMORY.md</code> 换成那一版的正文。
															<strong>回滚会追加一版新的历史，旧版本不会消失。</strong>
														</p>
														<div className="agents-memory-version-confirm-actions">
															<button
																type="button"
																className="agents-mem-confirm-no"
																disabled={rollingBack}
																onClick={() => setConfirming(null)}
															>
																<X aria-hidden="true" />
																取消
															</button>
															<button
																type="button"
																className="agents-mem-confirm-yes ui-action"
																disabled={rollingBack}
																onClick={() => void rollback(version)}
															>
																<RotateCcw aria-hidden="true" />
																{rollingBack ? '回滚中…' : '确认回滚'}
															</button>
														</div>
													</div>
												) : (
													<button
														type="button"
														className="agents-memory-version-rollback ui-action"
														onClick={() => setConfirming(version.id)}
													>
														<RotateCcw aria-hidden="true" />
														回滚到此版本
													</button>
												)
											) : (
												<p className="agents-hint" data-rollback-blocked="1">
													这一版不能回滚：正文已被保留策略清理（历史行还在，但取不回内容）。
												</p>
											)}
										</div>
									) : null}
								</li>
							);
						})}
					</ul>
				</>
			)}
		</details>
	);
}