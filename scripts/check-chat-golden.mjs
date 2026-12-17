#!/usr/bin/env node
/**
 * 行为快照（golden）：一轮对话「模型看到了什么」+「SSE 事件按什么顺序发」。
 *
 *   node scripts/check-chat-golden.mjs            # 比对
 *   UPDATE_GOLDEN=1 node scripts/check-chat-golden.mjs   # 重录基线
 *
 * 为什么需要它：`check:golden` 只覆盖装配/预览，覆盖不到提示词与首轮注入。
 * PR #100 合并后连炸三次（clipText 未定义、ticker 未定义、导入漏项），
 * 都是「语法没问题、执行到才报」。S7 要把 prompt 循环、闸门、注入搬进 engine，
 * 没有这层快照就是盲搬。
 *
 * 固定什么：
 *   1. 模型收到的消息序列（角色 / 自定义段标签 / 文本开头）——注入顺序一变就红；
 *   2. 系统提示词的段结构（段名顺序 + 工具名集合）——注入从 user 侧跑到 system 侧会红；
 *      工具名集合必须逐项相等（顺序无关）：只比条数时，换掉一个工具名（删一个补一个）照样绿。
 *   3. Chat 发出的事件顺序（stats 忽略、delta 折叠）——事件搬错位置会红。
 *
 * 不固定什么：具体文案、token 数、时间戳、路径。那些一变就红，快照会失去意义。
 *
 * 用 pi-ai 自带的 faux provider 驱动，不连网、不要凭据、不写仓库 runtime。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const FIXTURE = join(root, 'scripts/fixtures/chat-golden.json');
const UPDATE = process.env.UPDATE_GOLDEN === '1';

/**
 * 重录记录（重录时必须更新）：`UPDATE_GOLDEN=1` 没有 `--reason` 闸门（对比
 * `check-refactor-golden.mjs`），所以把「上一次为什么重录」跟着基线一起写进 fixture 的
 * `$note`，而不是只活在提交信息里 —— 数字变了却查不到原因，等于把没人审过的行为变更洗绿。
 *
 * 2026-12-10（第二次）：会话级工具 `plan` 改名 `todo`（工具名集合 plan→todo，条数仍 20，
 *   没有别的行为变更：描述 / promptGuidelines 里的措辞随之从「计划」改成「待办」）。
 *   持久化 custom entry 同批从 `session-plan` 改成 `session-todo`（改前核对历史条目 0 条）；
 *   它不在基线里，基线本身只变了工具名。
 *
 * 2026-12-10（第一次）：`main.system.tools` 14 → 20，同时开始快照工具名集合。
 *   - PR #196 `feat(preview)`（merge 7ce0634；内层 0c0da91 加 browser_snapshot / browser_click /
 *     browser_fill / browser_scroll，eeccbaa 加 browser_fill_secret）：14 → 19；
 *   - PR #200 `feat(session)`（merge b8d36fc；内层 e06f708 加 plan）：19 → 20。
 * 六个工具进的是默认集（`server/agent/spec.ts` 的 `DEFAULT_CUSTOM_TOOLS` =
 * `Object.keys(CUSTOM_TOOLS)`，运行时真身），不是写死的条数。
 * `worker` 场景那 12 条是显式卡（tools: [read, grep, find, ls] + 固定自定义工具），未变。
 */
const RECORD_NOTE = [
	'2026-12-17（老师基础设施）teacher_list / teacher_consult 进默认自定义工具（main 场景 20→22 个工具，worker 显式卡不变）：system.toolNames 增两项；',
	'重录命令：env -u PI_TOOLS -u PI_MODEL -u PI_PROVIDER -u PI_RUNTIME_DIR UPDATE_GOLDEN=1 node scripts/check-chat-golden.mjs',
	'',
	'2026-12-16（P2c）can() 权限收敛：hub_accept 也对领了任务的班次注入（派活者验收自己派生的子任务，worker 工具集 10→11），hub_plan 描述/指南与 CARD 同步权限语义；',
	'重录命令：env -u PI_TOOLS -u PI_MODEL -u PI_PROVIDER -u PI_RUNTIME_DIR UPDATE_GOLDEN=1 node scripts/check-chat-golden.mjs',
	'',
	'2026-12-16（P2b）收件箱只剩 ask/report/system（旧 say 夹具改 system），所以 worker 第二轮的 hub-result 标签变成【系统】；',
	'重录命令：env -u PI_TOOLS -u PI_MODEL -u PI_PROVIDER -u PI_RUNTIME_DIR UPDATE_GOLDEN=1 node scripts/check-chat-golden.mjs',
	'',
	'2026-12-16（P2a）hub 工具面收敛为 11 个：worker 会话不再有 hub_memory / hub_say（12→10 个工具），roster 并入 hub_status；',
	'重录命令：env -u PI_TOOLS -u PI_MODEL -u PI_PROVIDER -u PI_RUNTIME_DIR UPDATE_GOLDEN=1 node scripts/check-chat-golden.mjs',
	'',
	'2026-12-10（第二次）会话级 plan 工具改名 todo：main.system.toolNames 里 plan→todo，条数仍 20；',
	'同一次改名把工具描述 / promptGuidelines 的措辞从「计划」改成「待办」，没有别的行为变更。',
	'持久化 custom entry 同批 session-plan→session-todo（改前核对历史条目 0 条），不在基线里。',
	'重录命令：env -u PI_TOOLS -u PI_MODEL -u PI_PROVIDER UPDATE_GOLDEN=1 node scripts/check-chat-golden.mjs',
	'',
	'上一次（2026-12-10）system.tools 14→20（main 场景；worker 显式卡 12 条未变），同时开始快照工具名集合。',
	'原因：PR #196 feat(preview) 让 browser_snapshot/browser_click/browser_fill/browser_scroll（0c0da91）',
	'与 browser_fill_secret（eeccbaa）进默认工具集（14→19）；PR #200 feat(session) 让 plan（e06f708）进默认工具集（19→20）。',
].join('\n');

/** 一次运行一个干净沙箱：会话目录/工作区/运行态/工具缓存都隔离。 */
function sandbox() {
	const dir = mkdtempSync(join(tmpdir(), 'turnpi-chat-golden-'));
	process.env.PI_SESSION_DIR = join(dir, 'sessions');
	process.env.PI_WORKSPACE = join(dir, 'ws');
	process.env.PI_RUNTIME_DIR = join(dir, 'runtime');
	process.env.PI_AGENT_DIR = join(dir, 'runtime', 'agents');
	process.env.PI_TOOLS_CACHE_FILE = join(dir, 'tools-cache.json');
	process.env.PI_TOOL_AUDIT_FILE = join(dir, 'tool-audit.jsonl');
	// MCP 有自己的检查；这里关掉，保证提示词里的 servers 段稳定。
	process.env.PI_MCP = '0';
	// 工作区目录必须先存在：reloadWorkspaces 会把不存在的目录标成 unavailable。
	mkdirSync(process.env.PI_WORKSPACE, { recursive: true });
	mkdirSync(process.env.PI_SESSION_DIR, { recursive: true });
	return dir;
}

const dir = sandbox();
const { fauxAssistantMessage, fauxProvider } = await import('@earendil-works/pi-ai');
const { Session } = await import(join(root, 'server/engine/session.ts'));
const { getRuntime } = await import(join(root, 'server/model-runtime.ts'));
const cards = await import(join(root, 'server/agent/cards.ts'));
const hubInbox = await import(join(root, 'server/hub/inbox.ts'));
const hubMemory = await import(join(root, 'server/hub/memory.ts'));
// 与生产同一套接线：归属 / 收件箱 / 记忆 / 叫醒节流。
const { wireSessionContext } = await import(join(root, 'server/engine/wire.ts'));
wireSessionContext();

const faux = fauxProvider({
	provider: 'faux',
	models: [{ id: 'faux-1', name: 'Faux', contextWindow: 128000, maxTokens: 4096 }],
});
const runtime = await getRuntime();
runtime.registerNativeProvider(faux.provider);

/** 文本归一化：路径、时间戳、纯数字都抹掉，只留结构。 */
function norm(value) {
	return String(value ?? '')
		.replaceAll(dir, '<tmp>')
		.replace(/\/tmp\/[A-Za-z0-9._-]+/g, '<tmp>')
		.replace(/\b\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?\b/g, '<time>')
		.replace(/\b\d{10,13}\b/g, '<ts>')
		.replace(/\s+/g, ' ')
		.trim();
}

/** 把模型看到的 messages 压成「角色 + 自定义段标签 + 文本开头」。 */
function snapshotMessages(messages) {
	return (messages ?? []).map((message) => {
		const parts = Array.isArray(message.content)
			? message.content
			: typeof message.content === 'string'
				? [{ type: 'text', text: message.content }]
				: [];
		const text = parts
			.filter((part) => part?.type === 'text')
			.map((part) => part.text)
			.join('\n');
		const tag = /^\s*<([a-z-]+)>/.exec(text)?.[1];
		const item = { role: message.role };
		if (tag) item.tag = tag;
		item.head = norm(text.replace(/^\s*<[a-z-]+>/, '')).slice(0, 60);
		return item;
	});
}

/**
 * 系统提示词只看结构：段名顺序 + 工具名集合。
 *
 * pi 把工具段渲染成逐行 `- <name>: <snippet>`（一个都没有时是 `(none)`），名字取行首冒号前。
 * 名字集合**排序后**存，比对就与顺序无关；条数由集合长度得出——条数相等是集合相等的
 * 自然结果，反过来不成立（删一个补一个，条数不变但已经不是同一套工具）。
 */
function snapshotSystem(message) {
	const sections = message?.sections && typeof message.sections === 'object' ? message.sections : null;
	if (!sections) return { sections: [], tools: 0, toolNames: [] };
	const toolsText = typeof sections.tools === 'string' ? sections.tools : '';
	const toolNames = [...toolsText.matchAll(/^- ([^:\s]+):/gm)].map((match) => match[1]).sort();
	return {
		sections: Object.keys(sections),
		tools: toolNames.length,
		toolNames,
	};
}

/** 事件序列：忽略 stats，delta 折叠成 delta×N（分块大小不是行为）。 */
function snapshotEvents(events) {
	const out = [];
	for (const name of events) {
		if (name === 'stats') continue;
		const last = out[out.length - 1];
		if (name === 'delta' && last?.startsWith('delta')) {
			const count = Number(/×(\d+)$/.exec(last)?.[1] ?? 1) + 1;
			out[out.length - 1] = `delta×${count}`;
			continue;
		}
		out.push(name);
	}
	return out;
}

function observe(chat, sink) {
	for (const name of ['turn', 'delta', 'tool', 'retry', 'settled', 'error', 'notice', 'queue', 'user']) {
		chat.on(name, () => sink.events.push(name));
	}
}

/** 每次响应前把「模型看到的上下文」截下来。 */
function capture(sink, reply = '收到') {
	faux.setResponses([
		(context) => {
			sink.contexts.push(context);
			return fauxAssistantMessage(reply);
		},
	]);
}

const scenarios = {
	/** 主脑会话：无卡、无 hub、无记忆。 */
	async main() {
		const sink = { events: [], contexts: [] };
		const chat = await Session.create({ id: 'golden-main', agentId: 'web-golden-main', domain: 'general', model: 'faux/faux-1' });
		try {
			observe(chat, sink);
			capture(sink);
			await chat.prompt('看看现在的仓库结构');
		} finally {
			await chat.dispose('golden');
		}
		return snapshot(sink);
	},

	/** 班次会话：domain 卡 + 岗位记忆 + 收件箱，验证注入顺序与三段来源。 */
	async worker() {
		await cards.saveAgent({ id: 'agent-golden', kind: 'domain', domain: 'general', tools: ['read', 'grep', 'find', 'ls'] });
		const card = await cards.cardById('agent-golden');
		assert.ok(card, '测试卡应能读回');
		await hubMemory.writeMemoryDoc('agent-golden', '搬函数前先跑 check:architecture。');
		const sink = { events: [], contexts: [] };
		const chat = await Session.create({
			id: 'golden-worker',
			agentId: 'agent-golden',
			domain: 'general',
			model: 'faux/faux-1',
			card,
			hub: { taskId: 't-golden01', parentSessionId: 'web-parent', depth: 1 },
		});
		try {
			observe(chat, sink);
			await hubInbox.appendInbox(chat.sessionId, {
				v: 2,
				id: 'task:t-golden01:done',
				kind: 'report',
				seq: 1,
				at: Date.now(),
				taskId: 't-golden01',
				agent: 'agent-child',
				outcome: 'done',
				text: '子任务完成：改了 server/tools.ts',
			});
			capture(sink);
			await chat.prompt('继续');
			// 第二轮：记忆不再重复注入，新的 inbox 才进来。
			await hubInbox.appendInbox(chat.sessionId, {
				v: 2,
				id: 'task:t-golden01:system:1',
				kind: 'system',
				seq: 2,
				at: Date.now(),
				taskId: 't-golden01',
				agent: 'agent-child',
				text: '补充：测试也一起改了',
			});
			capture(sink, '好');
			await chat.prompt('再说说');
		} finally {
			await chat.dispose('golden');
		}
		return snapshot(sink);
	},
};

function snapshot(sink) {
	return {
		events: snapshotEvents(sink.events),
		system: snapshotSystem(sink.contexts[0]?.messages?.[0]),
		turns: sink.contexts.map((context) => snapshotMessages(context.messages)),
	};
}

const actual = {};
// 场景自身抛错（不是快照不一致）也要算失败：原来靠 process.exitCode = 1 撑住退出码，
// 现在聚到同一个出口，退出码仍然是 1。
let crashed = 0;
for (const [name, run] of Object.entries(scenarios)) {
	try {
		actual[name] = await run();
		console.log(`ok  : ${name}`);
	} catch (error) {
		console.error(`FAIL: ${name} —— ${error instanceof Error ? error.message : String(error)}`);
		crashed += 1;
	}
}

if (UPDATE) {
	writeFileSync(FIXTURE, `${JSON.stringify({ $note: RECORD_NOTE, ...actual }, null, '\t')}\n`);
	console.log(`已重录基线：${FIXTURE}`);
	rmSync(dir, { recursive: true, force: true });
	// 重录模式：写盘成功就是 passed，退出码 0。
	await reportGate({
		name: 'check-chat-golden',
		status: 'passed',
		reason: `已重录基线：${FIXTURE}`,
		exitCode: 0,
		details: { recorded: Object.keys(actual).length },
	});
}

const expected = JSON.parse(readFileSync(FIXTURE, 'utf8'));
/** `$` 开头的是基线元数据（`$note`：上一次为什么重录），不参与场景比对。 */
const scenarioNames = Object.keys(expected).filter((name) => !name.startsWith('$'));
let failed = 0;
for (const name of scenarioNames) {
	try {
		// 工具名集合是这层护栏的主判据：旧格式基线只有条数，等于「换一套工具也绿」。
		assert.ok(
			Array.isArray(expected[name]?.system?.toolNames),
			`${name}: 基线缺 system.toolNames（旧格式只有条数）——用 UPDATE_GOLDEN=1 重录`,
		);
		assert.deepEqual(actual[name]?.system?.toolNames, expected[name].system.toolNames, `${name} 的工具名集合变了`);
		assert.deepEqual(actual[name], expected[name], `${name} 的行为快照变了`);
		console.log(`ok  : 快照一致 · ${name}`);
	} catch (error) {
		failed += 1;
		console.error(`FAIL: ${name}`);
		// 断言自己的一句话原因先打出来：不然「缺 toolNames」和「快照真的变了」在输出里长得一样。
		console.error(`  原因 ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
		console.error(`  期望 ${JSON.stringify(expected[name])}`);
		console.error(`  实际 ${JSON.stringify(actual[name])}`);
	}
}
rmSync(dir, { recursive: true, force: true });
if (failed) {
	console.error(`chat-golden check: ${failed} 项失败（确认是有意的行为变化后，用 UPDATE_GOLDEN=1 重录）`);
}
const okLine = `chat-golden check: ok (${scenarioNames.length} 个场景)`;
if (!failed && !crashed) console.log(okLine);

await reportGate({
	name: 'check-chat-golden',
	status: failed || crashed ? 'failed' : 'passed',
	reason: failed || crashed ? `${failed} 项快照不一致、${crashed} 个场景抛错` : okLine,
	exitCode: failed || crashed ? 1 : 0,
	details: { scenarios: scenarioNames.length, failed, crashed },
});
