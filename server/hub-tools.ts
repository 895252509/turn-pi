/**
 * 主脑侧的中枢工具（S2：派活 / 发话 / 取消）。
 *
 * 为什么单独一个文件：`custom-tools.ts` 已经在管凭据、报告、搜索四类工具，
 * 中枢工具的增长速度会比它们快；定义留在同一个注册表里（`CUSTOM_TOOL_META`），
 * 执行器分开放，注册表 / Agent 页 / 预览仍然只有一份 schema。
 *
 * 这里只做「参数 → 中枢调用」的翻译：身份校验（是不是主脑、任务是不是它派的）
 * 在 `server/hub.ts` 里也有一份，工具层先挡一次，错误信息更贴近模型。
 */

import { Type } from 'typebox';
import { cancelTask, sendToTask, spawnTask } from './hub.ts';
import type { ToolMeta } from './tool-types.ts';

/** 工具执行需要的会话事实；`CustomToolHost` 结构上满足它。 */
export interface HubToolHost {
	sessionId: string;
	cardKind?: string;
	taskId?: string;
	workspaceId?: string;
}

const SPAWN_GUIDELINES = [
	'派活前先确认现有岗位里没有更合适的（看 description / domain），没有再从 base fork；fork 太便宜，会很快长出一堆没人认识的岗位。',
	'goal 要写清「做什么 + 验收标准」：worker 只看得到这一段，不会自动继承你脑子里的上下文。',
	'代码类任务让 worker 在 worktree 里跑（默认有写工具就会开）；不要向 worker 转述凭据，它有自己的 cred_list / cred_use。',
	'一个任务只做一件事。需要并行的拆成多个任务，别把三件事塞进一个 goal。',
];

const SEND_GUIDELINES = [
	'只给自己派出的班次发话；任务结束后不能续写，要接着干就新开一个任务。',
	'班次在生成中时消息会排队（followUp），不会打断当前轮。',
];

const CANCEL_GUIDELINES = [
	'取消是不可逆的：任务落 cancelled，班次会话保留可看，但不能再 hub_report。',
	'发现派错了（岗位不对、目标写错）先取消再重派，不要用 hub_send 硬掰。',
];

const hubSpawnMeta = {
	name: 'hub_spawn',
	label: 'Delegate a task to a worker agent',
	description:
		'Spawn a worker agent session for one task, or fork a new agent from base first. Returns a taskId and sessionId immediately; the worker runs in the background.',
	promptSnippet: 'spawn a worker agent session for one task',
	promptGuidelines: SPAWN_GUIDELINES,
	parameters: Type.Object({
		goal: Type.String({ description: 'What to do and how it will be judged; the worker sees only this.' }),
		title: Type.Optional(Type.String({ description: 'One-line label for the Hub task list.' })),
		agent: Type.Optional(Type.String({ description: 'Existing agent card id. Mutually exclusive with fork.' })),
		fork: Type.Optional(
			Type.Object({
				from: Type.Optional(Type.Literal('base')),
				name: Type.String({ description: 'Slug for the new agent id (agent-<name>).' }),
				domain: Type.String({ description: 'Short domain label, e.g. ci, docs, frontend.' }),
				description: Type.String({ description: 'One line shown in the roster; this is how the next task finds it.' }),
				prompt: Type.String({ description: 'Role instructions appended to the new agent system prompt.' }),
			}),
		),
		worktree: Type.Optional(
			Type.Boolean({ description: 'Run in an isolated git worktree. Default: on when the card has write tools.' }),
		),
		budget: Type.Optional(
			Type.Object({
				maxMs: Type.Optional(Type.Number({ description: 'Wall-clock budget in milliseconds.' })),
				maxTokens: Type.Optional(Type.Number({ description: 'Soft token budget; checked between turns.' })),
			}),
		),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const hubSendMeta = {
	name: 'hub_send',
	label: 'Send a message to a worker session',
	description:
		'Send a follow-up instruction to a task you spawned. Queues as followUp when the worker is busy; resumes blocked or interrupted tasks.',
	promptSnippet: 'send a follow-up to a worker session',
	promptGuidelines: SEND_GUIDELINES,
	parameters: Type.Object({
		task: Type.String({ description: 'Task id returned by hub_spawn (t-...).' }),
		text: Type.String({ description: 'The instruction. Be specific; it lands in the worker conversation.' }),
		mode: Type.Optional(
			Type.Union([Type.Literal('prompt'), Type.Literal('steer'), Type.Literal('followUp')], {
				description: 'Default: prompt when idle, followUp when busy.',
			}),
		),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

const hubCancelMeta = {
	name: 'hub_cancel',
	label: 'Cancel a worker task',
	description: 'Cancel a task you spawned. Aborts the current turn if it is running; the session file stays readable.',
	promptSnippet: 'cancel a worker task',
	promptGuidelines: CANCEL_GUIDELINES,
	parameters: Type.Object({
		task: Type.String({ description: 'Task id returned by hub_spawn (t-...).' }),
	}),
	kind: 'sdk',
	tags: ['meta'],
	defaultOn: false,
} satisfies ToolMeta;

/** 目录顺序 = 模型看到的声明顺序；放在自定义工具末尾，默认不开启。 */
export const HUB_TOOL_META: ToolMeta[] = [hubSpawnMeta, hubSendMeta, hubCancelMeta];

export const HUB_TOOL_NAMES: string[] = HUB_TOOL_META.map((tool) => tool.name);

function assertOrchestrator(host: HubToolHost): void {
	if (host.cardKind !== 'orchestrator') {
		throw new Error('只有主脑（kind=orchestrator）能派活；执行岗位请把结果交给主脑');
	}
}

function text(value: string) {
	return { content: [{ type: 'text', text: value }], details: undefined };
}

export function createHubTools(host: HubToolHost) {
	const spawn = {
		...hubSpawnMeta,
		async execute(_toolCallId: string, params: any) {
			assertOrchestrator(host);
			const result = await spawnTask(
				{
					goal: String(params?.goal ?? ''),
					title: typeof params?.title === 'string' ? params.title : undefined,
					agent: typeof params?.agent === 'string' ? params.agent.trim() || undefined : undefined,
					fork: params?.fork && typeof params.fork === 'object' ? params.fork : undefined,
					worktree: typeof params?.worktree === 'boolean' ? params.worktree : undefined,
					budget:
						params?.budget && typeof params.budget === 'object'
							? { maxMs: Number(params.budget.maxMs) || undefined, maxTokens: Number(params.budget.maxTokens) || undefined }
							: undefined,
				},
				{ sessionId: host.sessionId, taskId: host.taskId ?? null, workspaceId: host.workspaceId ?? null },
			);
			return text(
				[
					`已派活：${result.taskId}`,
					`岗位：${result.agent}`,
					`会话：${result.sessionId}`,
					'worker 在后台跑；进度用 hub_status 查，别在这里等它跑完。',
				].join('\n'),
			);
		},
	};

	const send = {
		...hubSendMeta,
		async execute(_toolCallId: string, params: any) {
			assertOrchestrator(host);
			const result = await sendToTask(
				{
					task: String(params?.task ?? '').trim(),
					text: String(params?.text ?? ''),
					mode:
						params?.mode === 'steer' || params?.mode === 'followUp' || params?.mode === 'prompt'
							? params.mode
							: undefined,
				},
				{ sessionId: host.sessionId },
			);
			return text(`已发送到 ${result.taskId}（${result.mode}）。`);
		},
	};

	const cancel = {
		...hubCancelMeta,
		async execute(_toolCallId: string, params: any) {
			assertOrchestrator(host);
			const task = await cancelTask(String(params?.task ?? '').trim(), { sessionId: host.sessionId });
			return text(`任务 ${task.id} 已取消（${task.status}）。`);
		},
	};

	return [spawn, send, cancel];
}
