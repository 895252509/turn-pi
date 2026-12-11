import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	AlertTriangle,
	ArrowUpRight,
	Bot,
	Brain,
	Check,
	FileText,
	GitFork,
	Layers,
	Merge,
	Plus,
	RefreshCw,
	Save,
	Share2,
	Sparkles,
	Trash2,
	Wrench,
} from 'lucide-react';
import { MemoryHistoryTree } from '@/components/agents/MemoryHistoryTree';
import { MobileModuleStrip } from '@/components/MobileModuleStrip';
import { SharedSectionsDialog } from '@/components/SharedSectionsDialog';
import { SkillDocDialog } from '@/components/SkillDocDialog';
import { ActionButton } from '@/components/ui/action-button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useIsMobile } from '@/hooks/use-mobile';
import { api } from '@/lib/api';
import { useStore } from '@/lib/store';
import type {
	AgentMemory,
	AgentMergeChange,
	AgentPreview,
	AgentSharedSection,
	AgentSkillRef,
	AgentSummary,
	AgentToolInfo,
} from '@/lib/types';

interface AgentsPayload {
	agents: AgentSummary[];
	tools: AgentToolInfo[];
	skills: AgentSkillRef[];
	pinnedTools: string[];
	/** 服务端内置段名，前端只负责勾选 */
	promptSections?: string[];
	/** 全局共享段：正文只读，编辑走「共享段管理」弹窗 */
	sharedSections?: AgentSharedSection[];
}

interface Draft {
	id: string;
	description: string;
	kind: AgentSummary['kind'];
	domain: string;
	tools: string[];
	mcp: string[];
	skills: string[];
	/** 提示词段名（服务端注册表 + 卡自定义段）；空 = 不覆盖，pi 基线保留 */
	sections: string[];
	/** 卡自定义段正文：name → text */
	sectionTexts: Record<string, string>;
	model: string;
	thinking: string;
	prompt: string;
	parent: string | null;
	maxActive: number;
	external: boolean;
	status: string;
	writable: boolean;
	/** 还没落盘（fork 之后在编辑，或者刚打开"新建"） */
	isNew: boolean;
}

const THINKING_LEVELS = ['off', 'low', 'medium', 'high'];

/** 段名 → 页面标签。未登记的段名回落显示原名（服务端加了段，这里不改也不会崩）。 */
const SECTION_LABELS: Record<string, string> = {
	docs: '产品文档（替换 pi 文档指针）',
	agent: '本产品的 agent 说明',
};

const SECTION_HINTS: Record<string, string> = {
	docs: '把「pi 有哪些文档」换成 turn-pi 自己的文档地图：改这个产品时才需要',
	agent: '这个 agent 在网页里怎么被使用：轨迹、文件卡、Git tab、压缩、凭据租约',
};

/** 和服务端 `SECTION_NAME_RE` 同一条规则：SDK 只接受小写段名。 */
const SECTION_NAME_RE = /^[a-z][a-z0-9_-]*$/;
/** 会话事实段 / SDK 保留段：卡里写了也不会生效。 */
const RESERVED_SECTIONS = new Set(['preamble', 'worktree']);

function toDraft(card: AgentSummary): Draft {
	return {
		id: card.id,
		description: card.description ?? '',
		kind: card.kind,
		domain: card.domain,
		tools: [...card.tools],
		mcp: [...(card.mcp ?? [])],
		skills: [...card.skills],
		sections: [...(card.sections ?? [])],
		sectionTexts: { ...(card.sectionTexts ?? {}) },
		model: card.model,
		thinking: card.thinking || 'high',
		prompt: card.prompt ?? '',
		parent: card.parent ?? null,
		maxActive: card.maxActive ?? 1,
		external: Boolean(card.external),
		status: card.status || 'active',
		writable: card.writable !== false,
		isNew: false,
	};
}

const KIND_LABELS: Record<Draft['kind'], string> = {
	base: '原型',
	domain: '岗位',
	variant: '临时工',
	orchestrator: '主脑',
	environment: '环境',
};

function k(value: number): string {
	if (!Number.isFinite(value)) return '—';
	if (value < 1000) return String(Math.round(value));
	return `${(value / 1000).toFixed(value < 10000 ? 1 : 0)}k`;
}

/** 被事实摘掉的原因：文案跟着 `server/tools.ts` 的 `OmitReason` 走。 */
function omittedLabel(reason: string): string {
	const labels: Record<string, string> = {
		'no-task': '任务注入 · 没领任务',
		'task-session': '班次会话不装',
		'no-agent-memory': '记忆注入 · 没有岗位记忆',
		readonly: '只读工作区',
		'codemode-off': 'codemode 关着',
		'mcp-off': 'MCP 没接',
		unknown: '未注册',
		'not-connected': 'MCP 未连接',
		deferred: '需要 tool_search',
		excluded: '显式排除',
		'discovery-unavailable': '发现段不可用',
	};
	return labels[reason] ?? reason;
}

/** 三列：模板列表 / 编辑器 / 预览。预览来自服务端 dry-run 会话，不是前端重拼。 */
export function AgentsView() {
	const isMobile = useIsMobile();
	const models = useStore((s) => s.models);
	const setAgentTemplate = useStore((s) => s.setAgentTemplate);
	const selectAgentTemplate = useStore((s) => s.agentTemplateId);
	const setView = useStore((s) => s.setView);
	const showToast = useStore((s) => s.showToast);

	const [payload, setPayload] = useState<AgentsPayload | null>(null);
	const [selected, setSelected] = useState<string | null>(null);
	const [draft, setDraft] = useState<Draft | null>(null);
	const [saved, setSaved] = useState<Draft | null>(null);
	const [preview, setPreview] = useState<AgentPreview | null>(null);
	// 技能正文弹窗：只存技能名，内容由 SkillDocDialog 自己拉
	const [skillDoc, setSkillDoc] = useState<string | null>(null);
	/** 共享段管理弹窗 */
	const [sharedOpen, setSharedOpen] = useState(false);
	/** 列表里展开预览的共享段名；null = 都收起 */
	const [sharedPreview, setSharedPreview] = useState<string | null>(null);
	/** 共享段正文变了：预览缓存按服务端数据走，这里给一个重算信号 */
	const [sharedRevision, setSharedRevision] = useState(0);
	/** 岗位记忆：MEMORY.md 独立于 CARD 保存，journal 只读 */
	const [memory, setMemory] = useState<AgentMemory | null>(null);
	const [memoryDoc, setMemoryDoc] = useState('');
	const [memoryError, setMemoryError] = useState<string | null>(null);
	const [memoryLoading, setMemoryLoading] = useState(false);
	const [memorySaving, setMemorySaving] = useState(false);
	/** 记忆被写过（保存 / 清空）就 +1：「自演进」历史树据此重拉版本列表，不用刷新页面。 */
	const [memoryRevision, setMemoryRevision] = useState(0);
	/** 正在新建的自定义段（name + 正文）；null = 没有在编辑 */
	const [newSection, setNewSection] = useState<{ name: string; text: string } | null>(null);
	const [previewError, setPreviewError] = useState<string | null>(null);
	const [previewCodemode, setPreviewCodemode] = useState(false);
	/** 预览的是哪种跑法：false = 人开的会话（默认，也是绝大多数情况），true = 主脑派活的班次。 */
	const [previewTask, setPreviewTask] = useState(false);
	const [saving, setSaving] = useState(false);
	const [loading, setLoading] = useState(true);
	const [forkName, setForkName] = useState('');
	const [merge, setMerge] = useState<{ changes: AgentMergeChange[]; blocked?: string } | null>(null);
	const [mergePicked, setMergePicked] = useState<string[]>([]);
	const [error, setError] = useState<string | null>(null);
	/** 移动端一次只显示一块：模板 / 编辑 / 预览（桌面端忽略） */
	const [pane, setPane] = useState<'list' | 'edit' | 'preview'>('list');
	const previewSeq = useRef(0);
	const memorySeq = useRef(0);

	const load = useCallback(async (select?: string) => {
		setLoading(true);
		try {
			const data = await api<AgentsPayload>('/api/agents');
			setPayload(data);
			// 默认落在可用的岗位上：main 是主脑（不直接执行），base 是只读原型，
			// 默认打开它们只会让人看到一堆不能动的东西。
			// 环境卡是默认入口，排最前；其余按可编辑程度排序。
			const rank = (kind: string) =>
				kind === 'environment' ? 0 : kind === 'domain' ? 1 : kind === 'variant' ? 2 : kind === 'orchestrator' ? 3 : 4;
			const preferred = [...data.agents].sort((a, b) => rank(a.kind) - rank(b.kind))[0]?.id ?? null;
			const next = select ?? selected ?? preferred;
			setSelected(next);
			const card = data.agents.find((agent) => agent.id === next);
			if (card) {
				setDraft(toDraft(card));
				setSaved(toDraft(card));
			} else {
				setDraft(null);
				setSaved(null);
			}
			setError(null);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setLoading(false);
		}
	}, [selected]);

	useEffect(() => {
		load().catch(() => {});
		// 只在挂载时拉一次；后续刷新走显式按钮
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// 记忆只对岗位（domain / variant）存在；换模板或换类型时重新读，编辑 CARD 不触发。
	// 单独抽成回调：回滚之后要重读一次快照（版本树自己会重拉列表）。
	const loadMemory = useCallback(async (id: string) => {
		const seq = ++memorySeq.current;
		setMemoryLoading(true);
		try {
			const data = await api<AgentMemory>(`/api/agents/memory?id=${encodeURIComponent(id)}`);
			if (seq !== memorySeq.current) return;
			setMemory(data);
			setMemoryDoc(data.doc);
			setMemoryError(null);
		} catch (err) {
			if (seq !== memorySeq.current) return;
			setMemory(null);
			setMemoryDoc('');
			setMemoryError(err instanceof Error ? err.message : String(err));
		} finally {
			if (seq === memorySeq.current) setMemoryLoading(false);
		}
	}, []);

	useEffect(() => {
		const id = draft?.id;
		const kind = draft?.kind;
		if (!id || (kind !== 'domain' && kind !== 'variant')) {
			memorySeq.current += 1;
			setMemory(null);
			setMemoryDoc('');
			setMemoryError(null);
			setMemoryLoading(false);
			return;
		}
		void loadMemory(id);
	}, [draft?.id, draft?.kind, loadMemory]);

	const dirty = useMemo(() => {
		if (!draft || !saved) return false;
		return JSON.stringify({ ...draft, writable: 0 }) !== JSON.stringify({ ...saved, writable: 0 });
	}, [draft, saved]);

	// 预览：防抖 + 序号防串（比 AbortController 简单，也够用）
	useEffect(() => {
		if (!draft) return;
		const seq = ++previewSeq.current;
		const timer = window.setTimeout(() => {
			api<AgentPreview>('/api/agents/preview', {
				card: { ...draft, codemode: previewCodemode ? 'on' : 'auto' },
				facts: { task: previewTask },
			})
				.then((data) => {
					if (seq !== previewSeq.current) return;
					setPreview(data);
					setPreviewError(null);
				})
				.catch((err) => {
					if (seq !== previewSeq.current) return;
					setPreview(null);
					setPreviewError(err instanceof Error ? err.message : String(err));
				});
		}, 400);
		return () => window.clearTimeout(timer);
	}, [draft, previewCodemode, previewTask, sharedRevision]);

	const tools = useMemo(() => {
		const list = payload?.tools ?? [];
		const pinned = payload?.pinnedTools ?? [];
		const known = new Set(list.map((tool) => tool.name));
		// 声明了但注册表里没有的工具也要列出来：它们正是“配了却不生效”的来源。
		const extra: AgentToolInfo[] = (draft?.tools ?? [])
			.filter((name) => !known.has(name) && !pinned.includes(name))
			.map((name) => ({ name }));
		return [...list, ...extra];
	}, [payload, draft]);

	function patch(next: Partial<Draft>) {
		setDraft((current) => (current ? { ...current, ...next } : current));
	}

	function toggleTool(name: string) {
		if (!draft) return;
		const has = draft.tools.includes(name);
		patch({ tools: has ? draft.tools.filter((item) => item !== name) : [...draft.tools, name] });
	}

	/** MCP 以服务器为单位选择：Catalog 里一条 = 一个命名空间。 */
	function mcpServerOf(tool: AgentToolInfo): string | undefined {
		if (tool.kind !== 'mcp') return undefined;
		if (tool.source?.startsWith('mcp:')) return tool.source.slice(4);
		return tool.name.split('__')[1];
	}

	function toolDisabledReason(tool: AgentToolInfo): string | undefined {
		if ((payload?.pinnedTools ?? []).includes(tool.name)) return '固定出口，CARD 关不掉';
		if (tool.exposure === 'deferred') return '需要 tool_search，本版本未加载';
		if (tool.status === 'not-connected') return 'MCP 服务器未连接';
		if (tool.tagsKnown === false) return '发现段工具：能力标签未知，只读工作区默认不装';
		return undefined;
	}

	function isToolActive(tool: AgentToolInfo): boolean {
		const server = mcpServerOf(tool);
		if (server) return Boolean(draft?.mcp.includes(server));
		if ((payload?.pinnedTools ?? []).includes(tool.name)) return true;
		return Boolean(draft?.tools.includes(tool.name));
	}

	function toggleToolItem(tool: AgentToolInfo) {
		const server = mcpServerOf(tool);
		if (server && draft) {
			const has = draft.mcp.includes(server);
			patch({ mcp: has ? draft.mcp.filter((item) => item !== server) : [...draft.mcp, server] });
			return;
		}
		toggleTool(tool.name);
	}

	/** 组勾选 = 把当前成员一次性写入（快照），不引入“组引用”。 */
	function toggleGroup(members: AgentToolInfo[]) {
		if (!draft) return;
		const actionable = members.filter((tool) => !toolDisabledReason(tool));
		if (!actionable.length) return;
		const allOn = actionable.every(isToolActive);
		const tools = new Set(draft.tools);
		const mcp = new Set(draft.mcp);
		for (const tool of actionable) {
			const server = mcpServerOf(tool);
			if (server) {
				if (allOn) mcp.delete(server);
				else mcp.add(server);
			} else if (allOn) tools.delete(tool.name);
			else tools.add(tool.name);
		}
		patch({ tools: [...tools], mcp: [...mcp] });
	}

	function toolGroups(list: AgentToolInfo[]) {
		const groups = new Map<string, { id: string; label: string; rank: number; members: AgentToolInfo[] }>();
		const add = (id: string, label: string, rank: number, tool: AgentToolInfo) => {
			const group = groups.get(id) ?? { id, label, rank, members: [] };
			group.members.push(tool);
			groups.set(id, group);
		};
		for (const tool of list) {
			const pinned = (payload?.pinnedTools ?? []).includes(tool.name);
			if (pinned) add('pinned', '固定出口', 0, tool);
			else if (tool.kind === 'mcp') {
				const server = mcpServerOf(tool) ?? tool.name;
				add(`mcp:${server}`, `MCP · ${server}`, 5, tool);
			} else if (tool.kind === 'extension') add('extension', '扩展工具', 4, tool);
			else if (['web_search', 'web_fetch', 'read_fetched'].includes(tool.name)) add('web', '联网', 2, tool);
			else if (tool.name === 'report_files') add('deliver', '交付', 3, tool);
			else add('builtin', '内置', 1, tool);
		}
		return [...groups.values()].sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label));
	}

	function toggleSkill(id: string) {
		if (!draft) return;
		const has = draft.skills.some((ref) => ref.split('@')[0] === id);
		patch({
			skills: has
				? draft.skills.filter((ref) => ref.split('@')[0] !== id)
				: [...draft.skills, id],
		});
	}

	function toggleSection(name: string) {
		if (!draft) return;
		patch({
			sections: draft.sections.includes(name)
				? draft.sections.filter((item) => item !== name)
				: [...draft.sections, name],
		});
	}

	/** 卡自定义段：正文跟着 CARD 走，名字仍然只能是小写段名。 */
	function addSection() {
		if (!draft || !newSection) return;
		const name = newSection.name.trim();
		const text = newSection.text.trim();
		if (!SECTION_NAME_RE.test(name)) {
			showToast('段名不合法：小写字母开头，只能有小写字母、数字、- 和 _');
			return;
		}
		if (RESERVED_SECTIONS.has(name)) {
			showToast(`${name} 是保留段名：preamble 由 SDK 固定，worktree 由会话事实注入`);
			return;
		}
		if ((payload?.promptSections ?? []).includes(name)) {
			showToast(`${name} 是内置段名：直接在上面勾选它`);
			return;
		}
		if ((payload?.sharedSections ?? []).some((section) => section.name === name)) {
			showToast(`${name} 已经是共享段：直接在上面勾选它`);
			return;
		}
		if (draft.sectionTexts[name]) {
			showToast(`自定义段 ${name} 已经存在`);
			return;
		}
		if (!text) {
			showToast('自定义段的正文不能为空');
			return;
		}
		patch({
			sectionTexts: { ...draft.sectionTexts, [name]: text },
			sections: draft.sections.includes(name) ? draft.sections : [...draft.sections, name],
		});
		setNewSection(null);
	}

	function updateSectionText(name: string, text: string) {
		if (!draft) return;
		patch({ sectionTexts: { ...draft.sectionTexts, [name]: text } });
	}

	function removeSection(name: string) {
		if (!draft) return;
		const next = { ...draft.sectionTexts };
		delete next[name];
		patch({ sectionTexts: next, sections: draft.sections.filter((item) => item !== name) });
	}

	/**
	 * 升级为共享段：正文搬到全局，卡里只留引用。
	 *
	 * 用当前草稿的正文，不是磁盘上的旧版本：用户刚改过、还没保存 CARD 时，
	 * 升级的应该是他眼前这一份。服务器会先写共享段，再从 CARD 里删正文。
	 */
	async function promoteSection(name: string) {
		if (!draft) return;
		const text = draft.sectionTexts[name] ?? '';
		if (!text.trim()) {
			showToast('正文为空：先写点内容再升级');
			return;
		}
		if ((payload?.sharedSections ?? []).some((section) => section.name === name)) {
			showToast(`${name} 已经是共享段`);
			return;
		}
		if (
			!window.confirm(
				`把 ${name} 升级为共享段？\n\n正文会移到全局，所有勾选它的 agent 共用；之后只能到「共享段管理」里改。`,
			)
		) {
			return;
		}
		try {
			const data = await api<{ card: AgentSummary; sharedSections: AgentSharedSection[] }>(
				'/api/agents/shared-sections/promote',
				{ id: draft.id, name, text },
			);
			setDraft((current) => {
				if (!current) return current;
				const sectionTexts = { ...current.sectionTexts };
				delete sectionTexts[name];
				return {
					...current,
					sectionTexts,
					sections: current.sections.includes(name) ? current.sections : [...current.sections, name],
				};
			});
			// 磁盘上的 CARD 已经改了：保存基线跟着服务端返回的卡走，其他未保存改动仍然保留。
			setSaved(toDraft(data.card));
			setPayload((current) =>
				current
					? {
							...current,
							sharedSections: data.sharedSections,
							agents: current.agents.map((card) => (card.id === data.card.id ? { ...card, ...data.card } : card)),
						}
					: current,
			);
			setSharedRevision((value) => value + 1);
			setSharedPreview(name);
			showToast(`已升级为共享段 ${name}：以后到「共享段管理」里改`);
		} catch (err) {
			showToast(`升级失败：${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/** 共享段弹窗改了内容：同步列表 + 让预览重算；删掉的段同时从当前草稿里摘掉。 */
	function handleSharedChanged(next: AgentSharedSection[]) {
		const previous = payload?.sharedSections ?? [];
		const removed = previous.filter((section) => !next.some((item) => item.name === section.name)).map((section) => section.name);
		if (removed.length) {
			const strip = (current: Draft): Draft => ({
				...current,
				sections: current.sections.filter((name) => !removed.includes(name)),
			});
			setDraft((current) => (current ? strip(current) : current));
			setSaved((current) => (current ? strip(current) : current));
			setSharedPreview((current) => (current && removed.includes(current) ? null : current));
		}
		setPayload((current) => (current ? { ...current, sharedSections: next } : current));
		setSharedRevision((value) => value + 1);
	}

	async function saveMemory(doc = memoryDoc) {
		if (!draft) return;
		setMemorySaving(true);
		try {
			const data = await api<AgentMemory>('/api/agents/memory', { id: draft.id, doc });
			setMemory(data);
			setMemoryDoc(data.doc);
			setMemoryError(null);
			// 这次保存/清空也是一版历史：让版本树重拉，新那版当场出现。
			setMemoryRevision((value) => value + 1);
			showToast(data.doc ? `已保存 ${draft.id} 的岗位记忆` : `已清空 ${draft.id} 的岗位记忆`);
		} catch (err) {
			showToast(`记忆保存失败：${err instanceof Error ? err.message : String(err)}`);
		} finally {
			setMemorySaving(false);
		}
	}

	async function clearMemory() {
		if (!draft) return;
		if (!window.confirm(`清空 ${draft.id} 的 MEMORY.md？旧版本会留一份 .bak。`)) return;
		await saveMemory('');
	}

	async function save() {
		if (!draft) return;
		setSaving(true);
		try {
			// 自定义段正文被清空 = 删掉这个段；否则会留下一个看不见的空引用。
			const sectionTexts = Object.fromEntries(
				Object.entries(draft.sectionTexts).filter(([, text]) => text.trim()),
			);
			const card = await api<AgentSummary>('/api/agents/save', {
				card: {
					...draft,
					sectionTexts,
					sections: draft.sections.filter((name) => !draft.sectionTexts[name] || sectionTexts[name]),
				},
			});
			showToast(`已保存 ${card.id}（CARD.md）`);
			await load(card.id);
		} catch (err) {
			showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
		} finally {
			setSaving(false);
		}
	}

	async function fork() {
		if (!draft) return;
		try {
			const card = await api<AgentSummary>('/api/agents/fork', { id: draft.id, name: forkName.trim() || undefined });
			setForkName('');
			showToast(`已 fork ${card.id}（${KIND_LABELS[card.kind]}）`);
			await load(card.id);
		} catch (err) {
			showToast(`fork 失败：${err instanceof Error ? err.message : String(err)}`);
		}
	}

	async function openMerge() {
		if (!draft) return;
		try {
			const diff = await api<{ changes: AgentMergeChange[]; blocked?: string }>('/api/agents/merge-diff', { id: draft.id });
			setMerge(diff);
			setMergePicked(diff.changes.map((change) => change.field));
		} catch (err) {
			showToast(`读取差异失败：${err instanceof Error ? err.message : String(err)}`);
		}
	}

	async function applyMerge() {
		if (!draft) return;
		try {
			await api('/api/agents/merge', { id: draft.id, fields: mergePicked });
			setMerge(null);
			showToast('已合并回父模板');
			await load(draft.parent ?? draft.id);
		} catch (err) {
			showToast(`合并失败：${err instanceof Error ? err.message : String(err)}`);
		}
	}

	function useInNewChat() {
		if (!draft) return;
		if (draft.kind === 'base') {
			showToast('base 是原型，不能直接激活：先 fork 出一个岗位');
			return;
		}
		// 环境卡就是"默认"：选择器里用 null 表示，不把它当普通模板 id。
		setAgentTemplate(draft.kind === 'environment' ? null : draft.id);
		setView('chat');
		showToast(draft.kind === 'environment' ? '下一条新对话使用环境工具集' : `下一条新对话使用 ${draft.id}`);
	}

	const total = preview?.tokens.total ?? 0;
	const contextWindow = preview?.contextWindow ?? 0;
	const skills = payload?.skills ?? [];
	// 兼容旧服务端 / smoke mock：新字段可能缺席。
	const compositionSkills = preview?.compositionSkills ?? [];
	const memoryKind = draft?.kind === 'domain' || draft?.kind === 'variant';

	return (
		<main className="agents-view" id="module-agents" data-pane={pane}>
			{isMobile ? <MobileModuleStrip /> : null}
			{/* 移动端三块堆在一列里必然互相挤：改成一次只看一块 */}
			{isMobile ? (
				<div className="agents-tabs" role="tablist" aria-label="Agent 面板">
					{(
						[
							{ id: 'list' as const, label: '模板', badge: `${payload?.agents.length ?? 0}` },
							{ id: 'edit' as const, label: '编辑', badge: draft?.id ?? '' },
							{ id: 'preview' as const, label: '预览', badge: preview ? k(preview.tokens.total) : '—' },
						]
					).map((tab) => (
						<button
							key={tab.id}
							type="button"
							role="tab"
							aria-selected={pane === tab.id}
							className={`agents-tab${pane === tab.id ? ' on' : ''}`}
							onClick={() => setPane(tab.id)}
						>
							<span>{tab.label}</span>
							{tab.badge ? <small>{tab.badge}</small> : null}
						</button>
					))}
				</div>
			) : null}

			<aside className="agents-list" aria-label="Agent 模板列表">
				<div className="agents-list-head">
					<h1>Agent</h1>
					<button type="button" className="ghost" onClick={() => load().catch(() => {})} title="重新读取 CARD.md">
						<RefreshCw aria-hidden="true" />
					</button>
				</div>
				{loading ? <p className="agents-hint">读取中…</p> : null}
				{error ? <p className="agents-error">{error}</p> : null}
				<ul>
					{(payload?.agents ?? []).map((card) => (
						<li key={card.id}>
							<button
								type="button"
								className={`agents-pick${selected === card.id ? ' on' : ''}`}
								onClick={() => {
									setSelected(card.id);
									setDraft(toDraft(card));
									setSaved(toDraft(card));
									setMerge(null);
									// 手机上点模板 = 要看它，直接进编辑，不用再点一次 tab
									if (isMobile) setPane('edit');
								}}
							>
								<span className="agents-pick-id">
									{card.id}
									{card.kind === 'environment'
										? selectAgentTemplate === null
											? <Check aria-hidden="true" />
											: null
										: selectAgentTemplate === card.id
											? <Check aria-hidden="true" />
											: null}
								</span>
								<span className="agents-pick-meta">
									{KIND_LABELS[card.kind]} · {card.tools.length} 工具 · {card.skills.length} 技能
								</span>
								{card.description ? <span className="agents-pick-desc">{card.description}</span> : null}
							</button>
						</li>
					))}
				</ul>
				<div className="agents-fork">
					<label htmlFor="agents-fork-name">从当前模板 fork</label>
					<div>
						<input
							id="agents-fork-name"
							className="agents-input"
							value={forkName}
							placeholder="新岗位名，如 hr"
							spellCheck={false}
							onChange={(event) => setForkName(event.target.value)}
						/>
						<button
							type="button"
							className="ghost"
							onClick={fork}
							disabled={!draft || draft.kind === 'environment' || draft.kind === 'orchestrator'}
							title={
								draft?.kind === 'environment'
									? '环境工具集不可 fork'
									: draft?.kind === 'orchestrator'
										? '主脑不可 fork：要分化就 fork 一个岗位'
										: 'fork 当前模板'
							}
						>
							<GitFork aria-hidden="true" />
						</button>
					</div>
					<p className="agents-hint">
						base → 岗位（永不并回）；岗位 → 临时工（可并回父模板）
					</p>
				</div>
			</aside>

			<section className="agents-editor">
				{!draft ? (
					<div className="agents-empty">
						<Bot aria-hidden="true" />
						<p>挑一个模板，或者从列表底部 fork 一个。</p>
					</div>
				) : (
					<>
						<header className="agents-head">
							<div>
								<h2>
									{draft.id}
									<span className={`agents-kind kind-${draft.kind}`}>{KIND_LABELS[draft.kind]}</span>
									{dirty ? <span className="agents-dirty">未保存</span> : null}
								</h2>
								<p>
									声明与生效都来自这一份 CARD.md：保存后新会话才生效；已有会话不换工具集。
								</p>
							</div>
							<div className="agents-head-actions">
								<button type="button" className="ghost" onClick={openMerge} disabled={!draft.parent || draft.kind === 'environment'}>
									<Merge aria-hidden="true" />
									合并回
								</button>
								<button type="button" className="primary" onClick={save} disabled={!draft.writable || saving}>
									<Save aria-hidden="true" />
									{saving ? '保存中…' : '保存'}
								</button>
								<button type="button" className="primary agents-cta" onClick={useInNewChat}>
									<Plus aria-hidden="true" />
									{draft.kind === 'environment' ? '设为默认（新对话）' : '用这个开新对话'}
								</button>
							</div>
						</header>

						{draft.kind === 'base' ? (
							<p className="agents-note">
								base 是只读原型：所有岗位从这里 fork，改这里等于改所有未来岗位的默认值。
							</p>
						) : null}
						{draft.kind === 'environment' ? (
							<p className="agents-note">
								环境工具集：没选模板的会话都按这份卡装载。不可 fork、不可合并；保存后新会话生效。
							</p>
						) : null}

						<div className="agents-form">
							<div className="agents-row">
								<label htmlFor="agent-desc">说明</label>
								<input
									id="agent-desc"
									className="agents-input"
									value={draft.description}
									placeholder="一行说明（新对话选择器里也会显示）"
									onChange={(event) => patch({ description: event.target.value })}
								/>
							</div>
							<div className="agents-row">
								<label htmlFor="agent-domain">域</label>
								<input
									id="agent-domain"
									className="agents-input"
									value={draft.domain}
									spellCheck={false}
									onChange={(event) => patch({ domain: event.target.value })}
								/>
								<span className="agents-hint">技能来自技能库；钉几个就用几个，一个都不钉就不注入。</span>
							</div>
							<div className="agents-row">
								<label htmlFor="agent-model">模型</label>
								<input
									id="agent-model"
									className="agents-input"
									value={draft.model}
									list="agents-model-options"
									spellCheck={false}
									onChange={(event) => patch({ model: event.target.value })}
								/>
								<datalist id="agents-model-options">
									{models.map((model) => (
										<option key={model.key} value={model.key}>
											{model.name}
										</option>
									))}
								</datalist>
								<label htmlFor="agent-thinking" className="agents-inline">
									思考
								</label>
								<select
									id="agent-thinking"
									className="select"
									value={draft.thinking}
									onChange={(event) => patch({ thinking: event.target.value })}
								>
									{THINKING_LEVELS.map((level) => (
										<option key={level} value={level}>
											{level}
										</option>
									))}
								</select>
							</div>
						</div>

						<div className="agents-block">
							<h3>
								<Wrench aria-hidden="true" />
								工具
								<span>
									{draft.tools.length} 个{draft.mcp.length ? ` · ${draft.mcp.length} MCP` : ''}
								</span>
							</h3>
							{toolGroups(tools).map((group) => {
								const actionable = group.members.filter((tool) => !toolDisabledReason(tool));
								const activeCount = actionable.filter(isToolActive).length;
								const allOn = actionable.length > 0 && activeCount === actionable.length;
								return (
									<div key={group.id} className="tool-group">
										<label className="tool-group-head">
											<input
												type="checkbox"
												checked={allOn}
												disabled={!actionable.length}
												ref={(el) => {
													if (el) el.indeterminate = activeCount > 0 && !allOn;
												}}
												onChange={() => toggleGroup(group.members)}
											/>
											<strong>{group.label}</strong>
											<small>{group.members.length}</small>
										</label>
										<div className="tools-toggle">
											{group.members.map((tool) => {
												const pinned = (payload?.pinnedTools ?? []).includes(tool.name);
												const active = isToolActive(tool);
												const disabledReason = toolDisabledReason(tool);
												const unknown = !(payload?.tools ?? []).some((known) => known.name === tool.name) && !pinned;
												return (
													<label
														key={tool.name}
														className={`tool-toggle${active ? ' on' : ''}${pinned ? ' pinned' : ''}${unknown ? ' missing' : ''}`}
														title={disabledReason ?? tool.description ?? undefined}
													>
														<input
															type="checkbox"
															checked={active}
															disabled={Boolean(disabledReason)}
															onChange={() => toggleToolItem(tool)}
														/>
														<span>{tool.name}</span>
														{pinned ? <small className="agents-badge">固定</small> : null}
														{tool.kind === 'mcp' && tool.exposure ? <small className="agents-badge">{tool.exposure}</small> : null}
														{tool.exposure === 'deferred' ? <small className="agents-badge">需 tool_search</small> : null}
														{unknown ? <small className="agents-badge missing">未注册</small> : null}
													</label>
												);
											})}
										</div>
									</div>
								);
							})}
							<p className="agents-hint">
								codemode 也在这里开：不开的会话里模型看不到脚本入口；强制走脚本由新对话的 codemode 策略决定。
							</p>
						</div>

						<div className="agents-block">
							<h3>
								<Sparkles aria-hidden="true" />
								技能
								<span>{skills.length} 个可用</span>
							</h3>
							{skills.length ? (
								<div className="agents-skill-list">
									{skills.map((skill) => {
										const active = draft.skills.some((ref) => ref.split('@')[0] === skill.id);
										return (
											<div key={skill.id} className={`agents-skill-row${active ? ' on' : ''}`}>
												<label className="agents-skill-main">
													<input type="checkbox" checked={active} onChange={() => toggleSkill(skill.id)} />
													<span className="agents-skill-name">{skill.id}</span>
													<small className="agents-badge">{skill.state}</small>
												</label>
												<button
													type="button"
													className="agents-skill-open"
													onClick={() => setSkillDoc(skill.id)}
													title="查看 SKILL.md 原文与中文对照"
												>
													<FileText aria-hidden="true" />
													查看
												</button>
											</div>
										);
									})}
								</div>
							) : (
								<p className="agents-hint">技能库还是空的，先去左侧「技能」模块装一个。</p>
							)}
							<p className="agents-hint">
								钉住之后只注入这几个（写 id，运行时校验内容）；一个都不选 = 跟域自动授权。
							</p>
						</div>

						<div className="agents-block">
							<h3>
								<Brain aria-hidden="true" />
								岗位记忆
								<span>
									{memoryKind
										? memoryLoading
											? '读取中…'
											: memory
												? `${memory.chars} / ${memory.max} 字符`
												: 'MEMORY.md'
										: '只对岗位生效'}
								</span>
							</h3>
							{memoryKind ? (
								<>
									<Textarea
										id="agent-memory"
										className="agents-textarea agents-memory-textarea"
										value={memoryDoc}
										rows={8}
										spellCheck={false}
										disabled={memoryLoading || memorySaving}
										placeholder="可复用的做法、坑、工具组合和偏好。不要写这次任务的流水账。"
										onChange={(event) => setMemoryDoc(event.target.value)}
									/>
									{memoryError ? <p className="agents-error">{memoryError}</p> : null}
									<div className="agents-memory-actions">
										<span className="agents-hint">
											MEMORY.md 在新会话开始时注入一次（上限 {memory?.max ?? 4096} 字符）；这里保存后，下一个班次生效。
										</span>
										<ActionButton
											onClick={clearMemory}
											disabled={!memory || memorySaving || (!memoryDoc && !memory.doc)}
										>
											<Trash2 aria-hidden="true" />
											清空
										</ActionButton>
										<ActionButton
											tone="primary"
											onClick={() => saveMemory()}
											disabled={!memory || memorySaving || memoryDoc.trim() === memory.doc.trim()}
										>
											<Save aria-hidden="true" />
											{memorySaving ? '保存中…' : '保存记忆'}
										</ActionButton>
									</div>
									{memoryKind && draft ? (
										<MemoryHistoryTree
											agentId={draft.id}
											revision={memoryRevision}
											onRolledBack={() => void loadMemory(draft.id)}
										/>
									) : null}
									{memory?.entries.length ? (
										<details className="agents-preview-block agents-memory-log">
											<summary>最近任务 {memory.entries.length} 条（journal 只读）</summary>
											<ul>
												{memory.entries.map((entry) => (
													<li key={`${entry.taskId}:${entry.outcome}:${entry.ts}`}>
														<div className="agents-memory-log-head">
															<strong>{entry.taskId}</strong>
															<small>
																{entry.outcome} · {new Date(entry.ts).toISOString().slice(0, 10)}
															</small>
														</div>
														<p>{entry.did}</p>
														{entry.how ? <p className="dim">做法：{entry.how}</p> : null}
														{entry.pitfalls.length ? <p className="dim">坑：{entry.pitfalls.join('；')}</p> : null}
													</li>
												))}
											</ul>
										</details>
									) : (
										<p className="agents-hint">还没有任务记录：收尾（hub_report）后才会写 journal。</p>
									)}
								</>
							) : (
								<p className="agents-hint">只有岗位（domain / variant）有记忆；base / 环境 / 主脑不写记忆。</p>
							)}
						</div>

						<div className="agents-block">
							<h3>
								<Layers aria-hidden="true" />
								提示词段
								<span>{draft.sections.length ? `${draft.sections.length} 个生效` : '不覆盖'}</span>
								<ActionButton
									className="agents-shared-manage"
									onClick={() => setSharedOpen(true)}
									title="管理全局共享段：新增、编辑、删除"
								>
									<Share2 aria-hidden="true" />
									共享段管理
								</ActionButton>
							</h3>
							{(payload?.promptSections ?? []).length ? (
								<div className="tools-toggle">
									{(payload?.promptSections ?? []).map((name) => {
										const active = draft.sections.includes(name);
										return (
											<label key={name} className={`tool-toggle${active ? ' on' : ''}`} title={SECTION_HINTS[name] ?? undefined}>
												<input type="checkbox" checked={active} onChange={() => toggleSection(name)} />
												<span>{SECTION_LABELS[name] ?? name}</span>
											</label>
										);
									})}
								</div>
							) : (
								<p className="agents-hint">服务端没有注册任何提示词段。</p>
							)}
							{(payload?.sharedSections ?? []).length ? (
								<div className="agents-shared-sections">
									<p className="agents-section-subtitle">共享段（正文全局一份，只能到管理弹窗里改）</p>
									{(payload?.sharedSections ?? []).map((section) => {
										const active = draft.sections.includes(section.name);
										const open = sharedPreview === section.name;
										return (
											<div key={section.name} className={`agents-shared-section${active ? ' on' : ''}`}>
												<div className="agents-shared-section-head">
													<label className="agents-inline">
														<input type="checkbox" checked={active} onChange={() => toggleSection(section.name)} />
														<strong>{section.name}</strong>
														<span className="agents-badge">共享</span>
														<small>
															{section.chars} 字符
															{section.usedBy.length ? ` · ${section.usedBy.length} 张卡在用` : ''}
														</small>
													</label>
													<ActionButton
														className="agents-shared-preview"
														onClick={() => setSharedPreview(open ? null : section.name)}
													>
														{open ? '收起' : '预览'}
													</ActionButton>
												</div>
												{open ? <pre className="agents-pre">{section.text}</pre> : null}
											</div>
										);
									})}
								</div>
							) : null}
							{Object.keys(draft.sectionTexts).length ? (
								<div className="agents-custom-sections">
									{Object.entries(draft.sectionTexts).map(([name, text]) => (
										<div key={name} className={`agents-custom-section${draft.sections.includes(name) ? ' on' : ''}`}>
											<div className="agents-custom-section-head">
												<label className="agents-inline">
													<input
														type="checkbox"
														checked={draft.sections.includes(name)}
														onChange={() => toggleSection(name)}
													/>
													<strong>{name}</strong>
												</label>
												<span className="agents-badge">{Math.ceil(text.length / 4)} tokens</span>
												<ActionButton
													className="agents-promote-section"
													onClick={() => promoteSection(name)}
													title="升级为共享段：正文移到全局，之后只能在共享段管理里改"
												>
													<ArrowUpRight aria-hidden="true" />
													升级为共享
												</ActionButton>
												<ActionButton
													tone="danger"
													iconOnly
													onClick={() => removeSection(name)}
													title="删除这个自定义段（正文和引用一起删）"
													aria-label={`删除自定义段 ${name}`}
												>
													<Trash2 aria-hidden="true" />
												</ActionButton>
											</div>
											<Textarea
												className="agents-textarea"
												value={text}
												rows={5}
												spellCheck={false}
												placeholder="段正文：会作为独立的系统提示词段写回。"
												onChange={(event) => updateSectionText(name, event.target.value)}
											/>
										</div>
									))}
								</div>
							) : null}
							{newSection ? (
								<div className="agents-custom-section on">
									<div className="agents-row">
										<label htmlFor="agent-section-name">段名</label>
										<Input
											id="agent-section-name"
											className="agents-input"
											value={newSection.name}
											placeholder="如 product-facts"
											spellCheck={false}
											onChange={(event) => setNewSection({ ...newSection, name: event.target.value })}
										/>
									</div>
									<Textarea
										className="agents-textarea"
										value={newSection.text}
										rows={5}
										spellCheck={false}
										placeholder="段正文：写进系统提示词的独立块，适合岗位专属的口径、边界、检查清单。"
										onChange={(event) => setNewSection({ ...newSection, text: event.target.value })}
									/>
									<div className="agents-memory-actions">
										<span className="agents-hint">
											段名会成为系统提示词的 &lt;name&gt; 块；只能小写字母开头，避免和内置段重名。
										</span>
										<ActionButton onClick={() => setNewSection(null)}>取消</ActionButton>
										<ActionButton tone="primary" onClick={addSection}>
											加入这张卡
										</ActionButton>
									</div>
								</div>
							) : (
								<ActionButton
									className="agents-add-section"
									onClick={() => setNewSection({ name: '', text: '' })}
								>
									<Plus aria-hidden="true" />
									新增自定义段
								</ActionButton>
							)}

							<p className="agents-hint">
								一个都不选 = pi 的默认提示词原样保留（改 pi 本体的会话应该保持这样）。选中的段在建会话时渲染一次，
								之后每轮原样写回 —— 段文本稳定，前缀缓存不掉。 自定义段的正文跟着这张卡走（CARD 的 sectionTexts），fork 会复制一份。
							</p>
						</div>

						<div className="agents-block">
							<h3>系统提示词</h3>
							<textarea
								id="agent-prompt"
								className="agents-textarea"
								value={draft.prompt}
								rows={10}
								spellCheck={false}
								placeholder="岗位说明：它负责什么、边界在哪、拿不准时怎么办。"
								onChange={(event) => patch({ prompt: event.target.value })}
							/>
							<p className="agents-hint">
								{Math.ceil(draft.prompt.length / 4)} tokens · 追加在 SDK 基础提示词之后（
								{isMobile ? '「预览」里能看到全文' : '右侧能看到全文'}）
							</p>
						</div>

						{merge ? (
							<div className="agents-merge">
								<h3>合并回 {draft.parent}</h3>
								{merge.blocked ? <p className="agents-warn">{merge.blocked}</p> : null}
								{merge.changes.map((change) => (
									<label key={change.field} className="agents-merge-row">
										<input
											type="checkbox"
											checked={mergePicked.includes(change.field)}
											onChange={() =>
												setMergePicked((current) =>
													current.includes(change.field)
														? current.filter((field) => field !== change.field)
														: [...current, change.field],
												)
											}
										/>
										<span>
											<strong>{change.label}</strong>
											<small className="agents-diff-from">{change.from}</small>
											<small className="agents-diff-to">{change.to}</small>
										</span>
									</label>
								))}
								<div className="agents-merge-actions">
									<button type="button" className="ghost" onClick={() => setMerge(null)}>
										取消
									</button>
									<button
										type="button"
										className="primary"
										disabled={Boolean(merge.blocked) || !mergePicked.length}
										onClick={applyMerge}
									>
										合并选中项
									</button>
								</div>
							</div>
						) : null}
					</>
				)}
			</section>

			<aside className="agents-preview" aria-label="模型实际收到的内容">
				<div className="agents-preview-head">
					<h2>预览</h2>
					<label className="agents-inline" title="切到主脑派活时，同一个岗位多一个 hub_report、首条消息是任务">
						<input
							type="checkbox"
							checked={previewTask}
							onChange={(event) => setPreviewTask(event.target.checked)}
						/>
						派活班次
					</label>
					<label className="agents-inline">
						<input
							type="checkbox"
							checked={previewCodemode}
							onChange={(event) => setPreviewCodemode(event.target.checked)}
						/>
						codemode 强制
					</label>
				</div>
				{previewError ? <p className="agents-error">{previewError}</p> : null}
				{!preview && !previewError ? <p className="agents-hint">生成中…</p> : null}
				{preview ? (
					<>
						{preview.degraded ? <p className="agents-warn">{preview.degraded}</p> : null}
						<div className="agents-budget">
							{/* 外层长度 = 占上下文的比例（留 2% 下限否则看不见），内层按 token 切三段 */}
							<div className="agents-budget-bar">
								<span
									className="agents-budget-fill"
									style={{ width: `${contextWindow > 0 ? Math.max(2, Math.min(100, (total / contextWindow) * 100)) : 100}%` }}
								>
									<i className="seg-system" style={{ flex: `${preview.tokens.system} 1 0` }} />
									<i className="seg-tools" style={{ flex: `${preview.tokens.tools} 1 0` }} />
									<i className="seg-skills" style={{ flex: `${preview.tokens.skills} 1 0` }} />
								</span>
							</div>
							<p>
								<strong>{k(total)}</strong> / {k(contextWindow)} tokens
								{contextWindow > 0 ? `（占上下文 ${((total / contextWindow) * 100).toFixed(total / contextWindow < 0.1 ? 2 : 1)}%）` : ''}
							</p>
							<ul>
								<li>
									<i className="seg-system" /> system {k(preview.tokens.system)}
								</li>
								<li>
									<i className="seg-tools" /> tools {k(preview.tokens.tools)}
								</li>
								<li>
									<i className="seg-skills" /> skills {k(preview.tokens.skills)}
								</li>
							</ul>
						</div>

						<details className="agents-preview-block" open>
							<summary>
								工具 {preview.activeTools.length} 个生效 · 卡选定 {preview.selectedTools.length} 个
								{preview.omitted.length ? ` · ${preview.omitted.length} 个未生效` : ''}
							</summary>
							<ul className="agents-token-list">
								{preview.tools.map((tool) => (
									<li key={tool.name}>
										<span>{tool.name}</span>
										<small>{k(tool.tokens)}</small>
									</li>
								))}
								{preview.pinnedTools.map((name) => (
									<li key={name} className="dim">
										<span>{name}</span>
										<small>固定</small>
									</li>
								))}
							</ul>
							{preview.omitted.length ? (
								<>
									<p className="agents-hint">选了但不生效：</p>
									<ul className="agents-token-list">
										{preview.omitted.map((item) => (
											<li key={`${item.name}:${item.reason}`} className="dim">
												<span>{item.name}</span>
												<small>{omittedLabel(item.reason)}</small>
											</li>
										))}
									</ul>
								</>
							) : null}
							<p className="agents-hint">
								固定工具（cred_list / cred_use）不计入上面的估算。只读工作区会再摘掉写工具，预览算不了（工作区还没选）。
							</p>
						</details>

						{preview.taskPrompt ? (
							<details className="agents-preview-block" open>
								<summary>班次首条消息（人开的会话没有）</summary>
								<pre className="agents-pre">{preview.taskPrompt}</pre>
							</details>
						) : null}

						<details className="agents-preview-block">
							<summary>技能：按需可用 {compositionSkills.length} 个（不占上下文）</summary>
							{compositionSkills.length ? (
								<>
									<p className="agents-hint">
										名字 + 描述在系统提示词里（已计入 system），正文模型需要时自己读 SKILL.md。
									</p>
									<ul className="agents-token-list">
										{compositionSkills.map((skill) => (
											<li key={skill.id} className="dim">
												<span>{skill.id}</span>
												<small>{k(skill.tokens)}</small>
											</li>
										))}
									</ul>
								</>
							) : (
								<p className="agents-hint">这张卡一个技能也没钉 —— 会话里就没有可用的 skill。</p>
							)}
						</details>

						{preview.sections?.length ? (
							<details className="agents-preview-block" open>
								<summary>提示词段 {preview.sections.length} 个（已合并进下面的全文）</summary>
								<p className="agents-hint">
									段在建会话时渲染一次，由 pi 合并进系统提示词：同名段原位替换（docs 段不会挪位置），新段追加在内置段之后。这里单独列出来方便 diff。
								</p>
								{preview.sections.map((section) => (
									<div key={section.name}>
										<h4>{SECTION_LABELS[section.name] ?? section.name}</h4>
										<pre className="agents-pre">{section.text}</pre>
									</div>
								))}
							</details>
						) : null}

						<details className="agents-preview-block">
							<summary>系统提示词（dry-run 真实文本）</summary>
							<pre className="agents-pre">{preview.system}</pre>
						</details>

						<details className="agents-preview-block">
							<summary>工具 schema（发给模型的 JSON，不含固定工具）</summary>
							<pre className="agents-pre">{preview.toolsText}</pre>
						</details>

						{preview.warnings.length ? (
							<div className="agents-warn">
								<AlertTriangle aria-hidden="true" />
								<ul>
									{preview.warnings.map((warning) => (
										<li key={warning}>{warning}</li>
									))}
								</ul>
							</div>
						) : null}
					</>
				) : null}
			</aside>
			{skillDoc ? <SkillDocDialog name={skillDoc} onClose={() => setSkillDoc(null)} /> : null}
			{sharedOpen ? (
				<SharedSectionsDialog
					sections={payload?.sharedSections ?? []}
					onClose={() => setSharedOpen(false)}
					onChanged={handleSharedChanged}
				/>
			) : null}
		</main>
	);
}

