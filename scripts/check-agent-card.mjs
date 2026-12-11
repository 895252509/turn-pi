/**
 * 回归检查：每个 AgentTemplate（CARD.md）声明的工具必须真的存在。
 *
 *   node scripts/check-agent-card.mjs            # 检查 runtime/ 下的所有模板
 *   node scripts/check-agent-card.mjs --fix-tools # 顺手把未注册的工具从 CARD 里删掉
 *
 * 为什么需要它：CARD 是手写的，工具名是代码里注册的，两者能静默分叉 ——
 * `runtime/mainAgent/CARD.md` 当年声明过 dispatch/send/status/remember 四个不存在的工具，
 * base 正文也承诺过 `record_method`。那时候没有任何地方会报错：
 * 会话照旧用环境默认工具集跑，看起来一切正常。现在这四个名字换成了 `hub_*`，
 * 但同样的分叉还会以别的名字出现，所以这条检查保留。
 *
 * 退出码：有未注册工具 / 模板结构错误 → 1。
 *
 * 缺席 ≠ 通过：`runtime/` 是运行态（gitignored），干净的 worktree / CI 里整个目录都不存在，
 * 这时一个模板都没有可校验的，必须声明 `skipped`（探针在 `probeDir()`，reason 里写清探的路径）。
 * 目录在但读不了（权限、ENOTDIR…）仍然是 `failed` —— 那是坏，不是缺席。
 *
 * 什么算模板：**有 `CARD.md` 才是模板**，判据与 `server/agent-cards.ts` 的 `readCards()` 对齐
 * （它 stat 到普通文件才 parse，读不到 CARD.md 的目录直接跳过）。所以 `runtime/agents/web-*`
 * 这类只有 `memory/` 的记忆目录（`server/hub/memory.ts:38` 把记忆写在 `<agents>/<agentId>/memory/`）
 * 不是「缺 CARD.md 的模板」，不能报红。反过来，缺 CARD.md 又不像记忆目录的（空目录、只剩
 * `lineage.json` 的半成品、混着别的文件）仍然是坏模板，照旧报红 —— 这条不是放宽判据。
 *
 * `.` 开头的目录一律跳过（当前是 `runtime/agents/.trash/`，见 `cardFiles()` 里的注释）。
 * 只跳过点目录，别的一律不放宽。反向用例见 `scripts/check-agent-card-templates.mjs`。
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportGate } from './lib/gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const runtime = process.env.PI_RUNTIME_DIR ?? join(root, 'runtime');
const agentsDir = process.env.PI_AGENTS_DIR ?? join(runtime, 'agents');
const mainDir = process.env.PI_MAIN_AGENT_DIR ?? join(runtime, 'mainAgent');

const { parseFrontmatter } = await import('@earendil-works/pi-coding-agent');
// 只读注册表，不建会话：这里要能在没有模型/凭据的 CI 里跑。
// known 取并集：静态段（内置 + SDK 自定义）∪ PI_TOOLS（可能额外加了扩展工具名）。
const { TOOLS } = await import(join(root, 'server/agent-defaults.ts'));
const { staticToolSpecs } = await import(join(root, 'server/tools.ts'));

const PINNED = ['cred_list', 'cred_use'];

/**
 * 探针：卡目录在不在、能不能读。
 *
 * 只有 `ENOENT` 算缺席（整个 runtime 不存在 = 这份部署没有卡）；
 * `EACCES` / `ENOTDIR` / 别的一律是读失败，交给调用方判红 —— 把错误当缺席就是假绿。
 */
async function probeDir(path) {
	try {
		const info = await stat(path);
		return { path, state: info.isDirectory() ? 'dir' : 'not-directory' };
	} catch (error) {
		if (error?.code === 'ENOENT') return { path, state: 'absent' };
		return { path, state: 'error', error: `${error?.code ?? ''} ${error?.message ?? error}`.trim() };
	}
}

const probes = { agents: await probeDir(agentsDir), main: await probeDir(mainDir) };
const stateText = (probe) => (probe.state === 'error' ? `读失败 ${probe.error}` : probe.state);

// 结构坏（路径是文件 / 读失败）：红。绝不能因为「没读到卡」就当成缺席。
const broken = Object.values(probes).filter((probe) => probe.state === 'error' || probe.state === 'not-directory');
if (broken.length) {
	const reason = `读不了卡目录：${broken.map((probe) => `${probe.path}（${stateText(probe)}）`).join('、')}`;
	await reportGate({
		name: 'check-agent-card',
		status: 'failed',
		reason,
		exitCode: 1,
		details: { probes },
		human: { stderr: reason },
	});
}

// 两个卡目录都不存在 = 这台机器没有 runtime，没有模板可校验。
if (Object.values(probes).every((probe) => probe.state === 'absent')) {
	const reason = `没有 agent 模板可校验：探到 ${agentsDir} 与 ${mainDir} 都不存在（ENOENT）`;
	await reportGate({
		name: 'check-agent-card',
		status: 'skipped',
		reason,
		exitCode: 0,
		details: { probes },
		human: `跳过：${reason}`,
	});
}

/**
 * 运行时记忆目录：除了一个 `memory/` 子目录什么都没有。
 *
 * 这是 `server/hub/memory.ts:38` 的记忆落点，不是模板目录。判定故意写得窄：
 * 空目录、带 `lineage.json`（模板的 sidecar）、混着别的文件 —— 都不算，交给调用方报红。
 * 隐藏文件（.DS_Store 之类）不参与判断，免得换台机器就变红。
 */
async function isMemoryOnly(path) {
	const entries = await readdir(path, { withFileTypes: true });
	const visible = entries.filter((entry) => !entry.name.startsWith('.'));
	if (visible.length !== 1) return false;
	const [only] = visible;
	return only.name === 'memory' && only.isDirectory();
}

async function cardFiles() {
	const files = [];
	if (probes.main.state === 'dir') {
		const main = join(mainDir, 'CARD.md');
		try {
			await readFile(main, 'utf8');
			files.push(main);
		} catch (error) {
			// 没有 mainAgent 的部署也合法；但读失败（EISDIR / EACCES）不是「没有」。
			if (error?.code !== 'ENOENT') throw new Error(`读不了 ${main}：${error?.code ?? ''} ${error?.message ?? error}`.trim());
		}
	}
	if (probes.agents.state === 'dir') {
		const entries = await readdir(agentsDir, { withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			// `.` 开头的目录不是卡模板，直接跳过。当前唯一的是 `runtime/agents/.trash/`：
			// `server/agent/cards.ts` 的 `TRASH_DIR`（`trashCard()` / `drainTrash()` 往里搬待回收的卡）。
			// 为什么不能按模板校验：卡目录以 `CARD.md` 为存在标志，但回收站里的东西可能是「删一半」的
			// （CARD.md 已经搬走、只剩 lineage.json / memory/），拿模板判据去量它必然报「缺 CARD.md」。
			// 那是清理动作把门禁弄红，不是卡坏了 —— 于是清理单一动回收站，gate 就红。
			// 同口径的先例：`cards.ts` 的 `scanOrphanCardDirs()` 也只报告非点目录。
			// 只跳点目录：普通目录缺 CARD.md 仍旧是坏模板（反向用例 ⑨）。
			if (entry.name.startsWith('.')) continue;
			const dir = join(agentsDir, entry.name);
			const card = join(dir, 'CARD.md');
			let info;
			try {
				info = await stat(card);
			} catch (error) {
				// 读失败（EACCES / ENOTDIR…）不是「没有卡」：交给调用方判红。
				if (error?.code !== 'ENOENT') throw new Error(`读不了 ${card}：${error?.code ?? ''} ${error?.message ?? error}`.trim());
				// CARD.md 缺席：记忆目录不是模板；其它目录是坏模板，照样报红。
				if (await isMemoryOnly(dir)) continue;
				problems.push({ file: card, message: '目录存在但没有 CARD.md' });
				continue;
			}
			// readCards 只 parse 普通文件；CARD.md 是目录/设备文件同样是坏卡，不能静默跳过。
			if (!info.isFile()) {
				problems.push({ file: card, message: 'CARD.md 不是普通文件' });
				continue;
			}
			files.push(card);
		}
	}
	return files;
}

const asList = (value) => {
	const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
	return raw.map((item) => String(item).trim()).filter(Boolean);
};

const problems = [];
const known = new Set([...staticToolSpecs().map((tool) => tool.name), ...TOOLS]);
let files;
try {
	files = await cardFiles();
} catch (error) {
	const reason = `读取卡目录失败：${error instanceof Error ? error.message : String(error)}`;
	await reportGate({ name: 'check-agent-card', status: 'failed', reason, exitCode: 1, details: { probes }, human: { stderr: reason } });
}
for (const file of files) {
	let text;
	try {
		text = await readFile(file, 'utf8');
	} catch (error) {
		// 走到这里说明 stat 认过是普通文件，却读不出来（EACCES 之类）：读失败仍红。
		problems.push({ file, message: `读不了 CARD.md：${error?.code ?? ''} ${error?.message ?? error}`.trim() });
		continue;
	}
	// 有卡：逐条校验结构（判定口径不动）。
	const { frontmatter } = parseFrontmatter(text);
	const id = String(frontmatter.id ?? '').trim();
	if (!id) problems.push({ file, message: 'CARD 缺少 id' });

	// `dispatch: true`（YAML 里会被解析成 boolean）是最容易写错的一种：工具是字符串列表。
	const toolsValue = frontmatter.tools;
	const tools = asList(toolsValue);
	if (toolsValue != null && !Array.isArray(toolsValue) && typeof toolsValue !== 'string') {
		problems.push({ file, message: `tools 不是列表：${JSON.stringify(toolsValue)}` });
	}
	for (const name of tools) {
		if (known.has(name) || PINNED.includes(name)) continue;
		problems.push({ file, message: `工具 ${name} 未注册（PI_TOOLS 里没有，也不是内置工具）` });
	}

	if (!tools.length) problems.push({ file, message: 'tools 为空：这个模板建出来的会话没有工具' });
	const kind = String(frontmatter.kind ?? '');
	if (!['base', 'domain', 'variant', 'orchestrator', 'environment'].includes(kind)) {
		problems.push({ file, message: `kind 不合法：${kind || '(空)'}` });
	}
	// 中枢工具只给主脑；worker 的 hub_report 由 resolver 按 taskId 注入，不该写进卡。
	const orchestratorOnly = new Set(['hub_spawn', 'hub_plan', 'hub_send', 'hub_status', 'hub_roster', 'hub_cancel']);
	if (kind !== 'orchestrator' && tools.some((name) => orchestratorOnly.has(name))) {
		problems.push({ file, message: `中枢工具只给 orchestrator，${kind} 卡里出现了：${tools.filter((name) => orchestratorOnly.has(name)).join(',')}` });
	}
	if (tools.includes('hub_report')) {
		problems.push({ file, message: 'hub_report 由 resolver 按 taskId 注入，不要写进 CARD' });
	}
	if (id === 'main') {
		if (kind !== 'orchestrator') problems.push({ file, message: `main 必须是 orchestrator，实际是 ${kind || '(空)'}` });
		if (!tools.includes('hub_spawn')) problems.push({ file, message: 'main 没有 hub_spawn：主脑不能派活等于没有主脑' });
	}

	const model = String(frontmatter.model ?? '').trim();
	// 环境卡的 model/thinking 空 = 继承环境默认，是合法状态；普通模板空着才是坑。
	if (!model && kind !== 'environment') problems.push({ file, message: 'model 为空：会静默回落到环境默认模型' });

	const label = id || file;
	if (tools.length) console.log(`${label.padEnd(24)} kind=${kind.padEnd(12)} tools=${tools.join(',')}`);
}

if (problems.length) {
	console.error(`\n${problems.length} 个问题：`);
	for (const problem of problems) console.error(`  ${problem.file}\n    ${problem.message}`);
}

await reportGate({
	name: 'check-agent-card',
	status: problems.length ? 'failed' : 'passed',
	reason: problems.length ? `${problems.length} 个问题` : '\nCARD 与工具注册表一致',
	exitCode: problems.length ? 1 : 0,
	details: { problems, probes, templates: files.length },
	human: { stdout: problems.length ? '' : '\nCARD 与工具注册表一致' },
});
