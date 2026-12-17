#!/usr/bin/env node
/**
 * 门禁汇总运行器：把 `scripts/check-*.mjs` 的声明结果收成一张表。
 *
 *   node scripts/gate.mjs -- <脚本> [参数]      # 跑单个，转成结构化结果
 *   node scripts/gate.mjs --all                # 跑全部登记过的门禁
 *   node scripts/gate.mjs --suite hub          # 跑一套名单（hub / plan / worktree / static）
 *   node scripts/gate.mjs --all --json         # 聚合 JSON
 *
 * 规则：
 *   - 只看脚本自己 `reportGate` 声明的结果。**没声明的一律不算 passed**（标 failed/未登记）。
 *   - `warned` 不算失败（它的退出码通常是 3），只有 `failed`（含未登记、契约违约）才非零退出。
 *   - 每个脚本必须在下面的 REGISTRY 里登记：新加的 check-*.mjs 忘了登记会直接变红，
 *     不会被 --all 悄悄跳过。
 */

import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const scriptsDir = join(root, 'scripts');

/**
 * 登记表（唯一真相）：脚本名 → 默认参数与备注。
 * 加新门禁脚本必须在这里登记，并在它自己的结尾声明 status 语义。
 */
export const REGISTRY = {
	'check-agent-card': {},
	'check-agent-card-templates': { note: '记忆目录与点目录不算模板；缺 CARD.md 的坏模板仍红（反向用例）' },
	'check-agent-spec': {},
	'check-architecture': {},
	'check-assembly': { note: '装配只注册工具、不调模型；没有跳过这条路（模型名写错 → failed）' },
	'check-chat-golden': {},
	'check-closing-driver': {},
	'check-credential-policy': {},
	'check-credentials': {},
	'check-delivery-skill': { note: '新 fork 代码交付首次提示按需读取已审核 pr-delivery：旧卡/非交付/缺失/改动/未审核/禁用/手动限定不注入且只读' },
	'check-diff': {},
	'check-docs-index': { note: 'docs/README.md 索引页：覆盖全部文档 / 链接可达 / 状态列只用图例标记（不判状态对不对）' },
	'check-e2e': { note: '要真模型运行时，环境不具备时红（缺凭据 ≤5s 点名变量；跳过只认 PI_GATE_SKIP_E2E=1）' },
	'check-e2e-merge-timing': { note: 'develop 不合入 / merge 步才合入（反向：假 merge 步 advance 但没合 → 红）' },
	'check-e2e-requires-creds': { note: '无凭据必须 ≤5s 报红且点名变量；skipped 只允许 PI_GATE_SKIP_E2E=1（人工显式）' },
	'check-gate': { note: '门禁契约自检' },
	'check-gate-golden': {},
	'check-gate-skip-probe': { note: 'skipped 必须先探依赖（目录/错误码），blanket skip 会被拦' },
	'check-git-panel': {},
	'check-history': {},
	'check-hub': {},
	'check-hub-accept': {},
	'check-hub-active-ms': { note: '轮次计时（activeMs）在自动续跑 / hub_send 续跑 / 暂停恢复上都要记账；0 与「没测到」分开' },
	'check-hub-adhoc': {},
	'check-hub-aging': {},
	'check-hub-auto-sync': {},
	'check-hub-blocked-hints': { note: 'blocked 计划能否派活（A）+ 读侧出路提示是否真可用（C）' },
	'check-hub-can': { note: 'can(principal, action, resource) 权限矩阵：main 除普通任务 accept 外允许 / worker 自己派生任务·当前任务·拥有计划 / system 仅 internal' },
	'check-hub-cancel-cascade': {},
	'check-hub-clean': { args: ['--no-network'], note: '不带 --plan 的工作区体检；0=passed / 3=warned / 1=failed' },
	'check-hub-delivery-async': {
		note: '投递不许 await（await = 等对方跑完整轮，主脑 tool call 会被挂几分钟）：server/** 无 await chat.deliver(，server/hub/** 无 await chat.prompt(；带正反两条自检防假绿灯',
	},
	'check-hub-decisions': {},
	'check-hub-decision-clear': {
		note: '决策生命周期/自动清理：只有请求方任务仍在 waiting 等答案才算 pending；终态/丢失/会话不在/不再等答案由 sweep + 启动自动 clear；活着的 pending 不可清除',
	},
	'check-hub-evidence': {},
	'check-hub-evidence-roots': {},
	'check-hub-gate-messages': { note: '闸门类错误要给下一步（步骤终态 / 计划已关闭 / 未知岗位 / status=inactive），动作名必须是真实工具' },
	'check-hub-inbox': {},
	'check-hub-list-totals': { note: '列表被截断要带总数与截断标记（#9）：计数是全体、分页仍是最近 N 条' },
	'check-hub-metrics': {},
	'check-hub-memory-merge': {
		note: 'fork 一次性复制父卡配置 + 快照父卡 MEMORY.md（逐字节、无 MEMORY 不建空文件、不复制经验账本 experience.jsonl、不写临时生命周期/指纹字段）；卡字段与序列化不再含 maxActive/ephemeral/forkOf/retired/mergedInto/pendingConfigMerge/memoryDoc*',
	},
	'check-hub-memory-compaction': {
		note: 'P4b 记忆账本/压缩 job：MEMORY.md 全文注入 + experience.jsonl 只追加（不加 principal）+ state.json 水位线；未压缩 ≥20 或最老 >24h 且距上次 >6h；internal 班次（system 身份/默认不列/不占 maxLive/report 后自动 accept/不写 lessons）；只允许改 memory/MEMORY.md（其它文件 hash 校验），成功推进水位线、失败还原旧文件不推进；默认开启',
	},
	'check-hub-minimal-migrations': {
		note: 'P3/P4 旧数据迁移：memory journal→experience（未知行 unmigrated）、cards 删旧字段/incoming/.trash、decisions 形状归一+三条旧 pending clear；统一 dry-run/备份/幂等/混合失败整批不写；计划回放旧树对照按新口径解释且未解释差异/解析失败非零退出',
	},
	'check-hub-pause': {},
	'check-hub-plan': {},
	'check-hub-plan-binding': {},
	'check-hub-plan-fold': {},
	'check-hub-plan-p3a': { note: 'P3a 显式清单计划：ownerTaskId、done/reopen/cancel/close、spawn 自动计划、verify、accept 所有权门' },
	'check-hub-task-fold': {
		note: '任务侧事件日志 + fold：12 情形映射表 / 只追加（旧行字节不变）/ 迁移 dry-run+幂等+备份+by:migrated / 消费方不再列状态清单 / why 行号 / 隔离实例',
	},
	'check-hub-plan-close': {},
	'check-hub-plan-resources': {
		note: 'P4 计划关闭资源闭环：动态收集 tasks/worktrees/sessions；正常树自动清理+会话归档；异常默认 E_PLAN_RESIDUE，backup 校验 bundle/patch/untracked/manifest 后删、discard 无备份强删；活跃任务/busy 会话必拒；失败不写 closed、重试幂等',
	},
	'check-hub-startup-recover': {},
	'check-hub-state-truth': { note: '同一事实一套算法：计时四态 / 活动=activeMsOf / 重启丢段标未挂上 / 冻结含 pausedAt / 版本唯一真相' },
	'check-hub-ticker': {},
	'check-hub-usage': { note: '计量统一入口（K20）+ 主脑开销（K3）：同一时刻两处逐位相同 / 四项和等于 total / 没测到不写成 0' },
	'check-markdown': {},
	'check-mcp': {},
	'check-network': { note: 'docker 不可用时声明 skipped' },
	'check-provider-models': { note: '供应商模型与内置启用/勾选：上下文窗口/最大输出落盘校验、内置停用与隐藏模型黑名单、builtinOverrides 兼容/坏覆盖宽容、同 id 自定义优先、刷新与并发不丢失覆盖、/api/models 过滤' },
	'check-refactor-golden': { note: '装配基线；没有跳过这条路（不需要凭据/模型调用）' },
	'check-refactor-golden-tamper': { note: '反向：system prompt 改一字节 → 基线必须红；--record 拒绝 specHash 真变更' },
	'check-reference': {},
	'check-routes': {},
	'check-search': {},
	'check-server': {},
	'check-server-health': { note: '/api/health 要能证明新代码在跑（#18）：启动时刻 + pid + 启动时读到的 commit/branch/dirty' },
	'check-server-health-roots': { note: '代码身份多根解析（#18b）：按候选根依次试、回退、失败时列出试过的根；PI_CODE_ROOT 覆盖优先' },
	'check-server-undefined': {},
	'check-static-serve': {
		note: '原子换入（构建失败旧 dist 不变）+ 缺产物 503 可读页 + /api/<不存在> 仍 JSON 404',
	},
	'check-repo-root': { note: '仓库根解析：env / mountinfo 反推 / REPO_ROOT / cwd 依次试，name=turn-pi 才算；' + '容器里读到的是挂载源那份而不是镜像烘死的副本；全失败 → null + 原因' },
	'check-session-archive-guard': { note: '归档保护：busy / 队列插话 / running·waiting·paused 任务命中 → 409 且不写 marker；只拦不给出路（body 无 hint）；对照组必须真的落盘' },
	'check-session-claim': {},
	'check-session-todo': { note: '会话待办：一个激活待办 / 项只标不删 / 完成后锁死 / 落盘读回；钉住 index:null、空更新、insert 夹位置要提示、read 已关闭清单要明说四个回归；断言旧名 plan 与旧持久化键 session-plan 都不再存在' },
	'check-shared-sections': {},
	'check-skills': {},
	'check-teachers': { note: '老师基础设施：teachers.json 严格保存/坏数据宽容/原子并发、teacher_list/teacher_consult 请求形状与无工具无历史、技能 SKILL.md 注入与缺失警告、图片 cwd/视觉限制、调用日志 200 条与写失败隔离、Session 每轮额度边界（普通 prompt 与 hub goal/followUp/steer）' },
	'check-tools': {},
	'check-turn-context': {},
	'check-wakeme': {},
	'check-web-hub-debt': {
		note: '任务卡片的「等谁」= fold 的 waitingFor/状态依据（7 状态细分 → word/who/next 逐行）；reported 归直接派发会话；反向：status 不参与判断、缺字段必须显示未知、颜色仍走 hub-tone',
	},
	'check-web-hub-ui': {
		note: '中枢前端：状态标签（含 paused / 未知兜底）/ waitingOn 文案 / 收件箱徽标=列表行 / 决策批不伪造已答 / api 解析失败必须抛',
	},
	'check-workspace-tools': {},
	'check-worktree-deps': {},
	'check-worktree-guidance': {},
	'check-worktree-merge': {},
	'check-worktree-reconcile': {},
};

/** 一套名单：名字 → 脚本名列表（顺序即运行顺序）。 */
export const SUITES = {
	hub: Object.keys(REGISTRY).filter((name) => name.startsWith('check-hub')),
	plan: Object.keys(REGISTRY).filter((name) => name.startsWith('check-hub-plan')),
	worktree: Object.keys(REGISTRY).filter((name) => name.startsWith('check-worktree')),
	static: [
		'check-gate',
		'check-gate-skip-probe',
		'check-architecture',
		'check-server',
		'check-server-undefined',
		'check-tools',
		'check-routes',
		'check-agent-card',
		'check-agent-spec',
		'check-skills',
		'check-markdown',
		'check-diff',
		'check-history',
		'check-mcp',
		'check-docs-index',
	],
};

/** 盘上的全部门禁脚本（含没登记的 —— 那些会被判未登记，不会被静默跳过）。 */
export function scriptsOnDisk() {
	return readdirSync(scriptsDir)
		.filter((name) => /^check-.*\.mjs$/.test(name))
		.map((name) => name.replace(/\.mjs$/, ''))
		.sort();
}

/** 从子进程 stdout 里取最后一行合法 JSON 结果；取不到返回 null。 */
export function parseGateResult(stdout) {
	const lines = String(stdout ?? '')
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean);
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		let parsed;
		try {
			parsed = JSON.parse(lines[i]);
		} catch {
			continue;
		}
		if (parsed && typeof parsed === 'object' && typeof parsed.name === 'string' && 'exitCode' in parsed) return parsed;
	}
	return null;
}

/**
 * 跑一个脚本并归一成结构化结果。
 * `scriptPath` 可以是名字（check-xxx）、名字带 .mjs 或绝对路径（测试用）。
 */
export function runScript(scriptPath, args = [], options = {}) {
	const timeout = options.timeout ?? 300_000;
	const name = isAbsolute(scriptPath) ? basename(scriptPath).replace(/\.mjs$/, '') : scriptPath.replace(/\.mjs$/, '');
	const file = isAbsolute(scriptPath) ? scriptPath : join(scriptsDir, `${name}.mjs`);
	const startedAt = Date.now();
	const env = options.env ?? process.env;
	const proc = spawnSync(process.execPath, [file, ...args, '--json'], {
		cwd: options.cwd ?? root,
		encoding: 'utf8',
		timeout,
		env,
		maxBuffer: 32 * 1024 * 1024,
	});
	const durationMs = Date.now() - startedAt;
	const actual = typeof proc.status === 'number' ? proc.status : 1;
	const base = { script: name, declaredExitCode: null, actualExitCode: actual, durationMs };

	if (proc.error) {
		const timedOut = proc.error.code === 'ETIMEDOUT' || /timed? ?out/i.test(String(proc.error.message));
		return {
			...base,
			status: 'failed',
			reason: timedOut ? `超时（>${timeout}ms）` : `跑不起来：${proc.error.message}`,
			exitCode: actual,
			details: {},
		};
	}

	const declared = parseGateResult(proc.stdout);
	if (!declared) {
		// 没有 reportGate 声明：绝不当 passed。
		return {
			...base,
			status: 'failed',
			reason: '没有 reportGate 声明（不是合法 JSON 结果），不能当作通过',
			exitCode: actual || 1,
			details: { tail: String(proc.stdout ?? '').split('\n').slice(-3).join('\n') },
		};
	}
	if (declared.exitCode !== actual) {
		// 声明与真实退出码对不上：输出通路本身有问题，必须红。
		return {
			...base,
			declaredExitCode: declared.exitCode,
			status: 'failed',
			reason: `声明的 exitCode=${declared.exitCode} 与进程退出码 ${actual} 不一致`,
			exitCode: actual,
			details: declared.details ?? {},
		};
	}
	return {
		...base,
		declaredExitCode: declared.exitCode,
		status: declared.status,
		reason: declared.reason,
		exitCode: declared.exitCode,
		details: declared.details ?? {},
	};
}

/** 未登记 = 不算通过（状态改写为 failed，退出码保留它自己声明的）。 */
export function markRegistered(result, registry = REGISTRY) {
	if (Object.hasOwn(registry, result.script)) return { ...result, registered: true, ok: result.status !== 'failed' };
	return {
		...result,
		registered: false,
		status: 'failed',
		reason: `未登记在 scripts/gate.mjs 的 REGISTRY 里（脚本自报 status=${result.status}）`,
		ok: false,
	};
}

/** warned / skipped 不算失败；failed（含未登记、契约违约）才算。 */
export function summarize(results) {
	const counts = { passed: 0, warned: 0, failed: 0, skipped: 0 };
	for (const result of results) counts[result.status] = (counts[result.status] ?? 0) + 1;
	const failed = results.filter((result) => result.status === 'failed');
	return { counts, failed, exitCode: failed.length ? 1 : 0 };
}

function displayWidth(text) {
	// 中文按 2 列算，表格才对得齐（grep 出来的表要能直接贴进报告）。
	let width = 0;
	for (const char of text) {
		const code = char.codePointAt(0);
		width += code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)) ? 2 : 1;
	}
	return width;
}

/** 表格单元格：换行/多余空白压成一行，否则一行结果会被 reason 撑成两行。 */
function cellText(value) {
	return String(value ?? '')
		.replace(/\s*\n\s*/g, ' ')
		.trim();
}

export function renderTable(results) {
	const head = ['脚本', 'status', 'exitCode', 'reason'];
	const rows = results.map((result) => [cellText(result.script), cellText(result.status), cellText(result.exitCode), cellText(result.reason)]);
	const widths = head.map((cell, i) => Math.max(displayWidth(cell), ...rows.map((row) => displayWidth(row[i]))));
	const pad = (cell, width) => cell + ' '.repeat(Math.max(0, width - displayWidth(cell)));
	const line = (row) => row.map((cell, i) => pad(cell, widths[i])).join('  ').trimEnd();
	return [line(head), ...rows.map(line)].join('\n');
}

function parseArgs(argv) {
	const options = { all: false, suite: null, json: false, timeout: 300_000, single: null, singleArgs: [] };
	// 先收掉 --json：它永远属于运行器（子进程的 --json 由 runScript 自动追加），
	// 放在 `--` 后面也一样——不然后面的脚本会把它当自己的参数。
	const rest = argv.filter((arg) => {
		if (arg !== '--json') return true;
		options.json = true;
		return false;
	});
	const separator = rest.indexOf('--');
	const own = separator >= 0 ? rest.slice(0, separator) : rest;
	if (separator >= 0) {
		options.single = rest[separator + 1] ?? null;
		options.singleArgs = rest.slice(separator + 2);
	}
	for (let i = 0; i < own.length; i += 1) {
		const arg = own[i];
		if (arg === '--all') options.all = true;
		else if (arg === '--suite') options.suite = own[(i += 1)] ?? null;
		else if (arg === '--timeout') options.timeout = Number(own[(i += 1)]);
		else if (arg === '-h' || arg === '--help') options.help = true;
		else throw new Error(`未知参数：${arg}`);
	}
	return options;
}

function usage() {
	return [
		'用法：node scripts/gate.mjs -- <脚本> [参数]   跑单个（退出码跟随该脚本）',
		'      node scripts/gate.mjs --all            跑全部（含未登记检查）',
		'      node scripts/gate.mjs --suite <名字>   跑一套名单',
		'      --json  聚合 JSON；--timeout <ms> 单脚本超时（默认 300000）',
		`名单：all / ${Object.keys(SUITES).join(' / ')}`,
	].join('\n');
}

function main() {
	const options = parseArgs(process.argv.slice(2));
	if (options.help) {
		process.stdout.write(`${usage()}\n`);
		return 0;
	}

	if (options.single) {
		const result = markRegistered(runScript(options.single, options.singleArgs, options));
		if (options.json) process.stdout.write(`${JSON.stringify(result)}\n`);
		else process.stdout.write(`${renderTable([result])}\n`);
		return result.status === 'failed' ? 1 : result.exitCode;
	}

	let names;
	let suiteName;
	if (options.all) {
		// --all 取盘上的全集：没登记的会以 failed 露出来，不会被静默跳过。
		names = scriptsOnDisk();
		suiteName = 'all';
	} else if (options.suite) {
		if (!Object.hasOwn(SUITES, options.suite)) throw new Error(`没有这套名单：${options.suite}\n${usage()}`);
		names = SUITES[options.suite];
		suiteName = options.suite;
	} else {
		process.stdout.write(`${usage()}\n`);
		return 2;
	}

	const results = [];
	for (const name of names) {
		const registered = Object.hasOwn(REGISTRY, name);
		const args = registered ? (REGISTRY[name].args ?? []) : [];
		const result = markRegistered(runScript(name, args, options), REGISTRY);
		results.push(result);
		// 进度走 stderr（一套名单要跑几分钟），stdout 只留最终那张表。
		if (!options.json) process.stderr.write(`[gate] ${result.script} ${result.status}（exit ${result.exitCode}）\n`);
	}

	const { counts, failed, exitCode } = summarize(results);
	if (options.json) {
		process.stdout.write(
			`${JSON.stringify({
				suite: suiteName,
				total: results.length,
				counts,
				exitCode,
				failed: failed.map((result) => ({ script: result.script, status: result.status, reason: result.reason })),
				results,
			})}\n`,
		);
	} else {
		process.stdout.write(`${renderTable(results)}\n`);
		process.stdout.write(
			`\n[gate] ${suiteName}：${results.length} 个脚本 → ${counts.passed} passed / ${counts.warned} warned / ${counts.failed} failed / ${counts.skipped} skipped\n`,
		);
		if (failed.length) {
			process.stdout.write('[gate] 失败项：\n');
			for (const result of failed) process.stdout.write(`  - ${result.script}（exit ${result.exitCode}）：${result.reason}\n`);
		}
	}
	return exitCode;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
	try {
		process.exitCode = main();
	} catch (error) {
		process.stderr.write(`[gate] ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 2;
	}
}
