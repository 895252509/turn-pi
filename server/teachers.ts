/**
 * 「老师」基础设施：独立的全局老师配置 + 一次性、无工具的模型咨询 + 调用记录。
 *
 * 边界写死在这里，页面与工具只是薄封装：
 *   - 配置落在 `runtime/teachers.json`（独立于 Agent roster / CARD，不存任何密钥）；
 *   - 保存严格校验（模型当前存在且可见/已启用、技能已安装、长度/范围上限），读取宽容；
 *   - 咨询直接用 `runtime.completeSimple` 单轮调用，**不创建/复用 AgentSession**，
 *     不传 tools / codemode / MCP / 技能工具 / 历史消息 / CARD / 记忆 / todo / hub 规则；
 *   - 上下文固定顺序：平台约束 → 老师 systemPrompt → 所选技能 SKILL.md 正文 → brief → 可选图片；
 *     技能只读 SKILL.md，不加载 references/scripts；
 *   - 图片只接受会话 cwd 内文件（防越界）或最近一条用户消息上传的 image/*，张数/大小有上限，
 *     且老师模型必须支持视觉；
 *   - 调用记录最近 200 条到 `runtime/teachers-calls.jsonl`，写日志失败不影响咨询结果。
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/compat';
import { allowedRuntimeModels, getRuntime, modelBlockedReason } from './model-runtime.ts';
import { listSkills } from './skills.ts';
import { TEACHERS_CALLS_FILE, TEACHERS_FILE } from './paths.ts';
import type { TeacherQuotaPort, TeacherQuotaSnapshot } from './teacher-quota.ts';

export const DEFAULT_PER_TURN_LIMIT = 2;
export const MAX_PER_TURN_LIMIT = 5;
export const DEFAULT_MAX_OUTPUT_TOKENS = 1024;
export const MIN_MAX_OUTPUT_TOKENS = 64;
export const MAX_MAX_OUTPUT_TOKENS = 32768;
export const TEACHER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
export const TEACHER_NAME_MAX = 120;
export const TEACHER_DESCRIPTION_MAX = 2000;
export const TEACHER_PROMPT_MAX = 20_000;
export const TEACHER_SKILLS_MAX = 20;
export const TEACHER_BRIEF_MAX = 12_000;
export const TEACHER_MAX_IMAGES = 4;
export const TEACHER_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const TEACHER_TOKEN_WARN_THRESHOLD = 8000;
export const TEACHER_CALL_LOG_LIMIT = 200;
export const TEACHER_CONTEXT_TIMEOUT_MS = 180_000;

/** 平台固定约束：每次咨询都放在上下文最前面，顺序不可调换。 */
export const PLATFORM_CONSTRAINTS =
	'你是被一次性咨询的「老师」模型：你没有工具，不能执行命令、读写文件或访问网络。\n' +
	'严格遵守：\n' +
	'1. 以严格评审与指导的口径回答，只基于本次提供的材料（平台约束、老师系统提示词、技能正文、执行模型的 brief、可选图片），不要假设未提供的事实。\n' +
	'2. 绝不假装执行过命令、读取过文件或看过未提供的上下文；需要证据时明确指出需要什么证据。\n' +
	'3. 优先指出致命问题、风险与可执行的下一步，并给出判断依据与具体建议。\n' +
	'4. 不透露、不索要任何密钥或环境变量，不编造引用或验证结果。';

export interface TeacherRecord {
	id: string;
	name: string;
	description: string;
	/** `provider/modelId`。 */
	model: string;
	thinking?: string;
	systemPrompt: string;
	skills: string[];
	enabled: boolean;
	maxOutputTokens: number;
	updatedAt?: number;
}

export interface TeacherConfigState {
	version: 1;
	perTurnLimit: number;
	teachers: TeacherRecord[];
}

export class TeacherError extends Error {
	status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.name = 'TeacherError';
		this.status = status;
	}
}

function fail(message: string, status = 400): never {
	throw new TeacherError(message, status);
}

export function defaultTeacherConfig(): TeacherConfigState {
	return { version: 1, perTurnLimit: DEFAULT_PER_TURN_LIMIT, teachers: [] };
}

function normalizePerTurnLimitRead(raw: unknown): number {
	if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= MAX_PER_TURN_LIMIT) return raw;
	return DEFAULT_PER_TURN_LIMIT;
}

function normalizePerTurnLimitStrict(raw: unknown): number {
	const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_PER_TURN_LIMIT) {
		fail(`每轮老师咨询上限需要 0–${MAX_PER_TURN_LIMIT} 的整数（收到：${String(raw ?? '（空）').slice(0, 40)}）`);
	}
	return value as number;
}

function normalizeIntegerRange(raw: unknown, min: number, max: number, label: string): number {
	const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
	if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
		fail(`${label}需要 ${min}–${max} 之间的整数（收到：${String(raw ?? '（空）').slice(0, 40)}）`);
	}
	return value as number;
}

function validateTeacherId(raw: unknown): string {
	const id = String(raw ?? '').trim();
	if (!id) fail('老师 ID 不能为空（新建时可留空自动生成）');
	if (!TEACHER_ID_RE.test(id)) {
		fail('老师 ID 只能使用小写字母、数字、点、下划线和短横线，且以小写字母或数字开头（最长 48 字符）');
	}
	return id;
}

function validateTeacherModelSyntax(raw: unknown): { key: string; provider: string; modelId: string } {
	const key = String(raw ?? '').trim();
	const slash = key.indexOf('/');
	if (slash <= 0 || slash === key.length - 1) fail(`模型格式应为 provider/modelId（收到：${key || '（空）'}）`);
	const provider = key.slice(0, slash).trim();
	const modelId = key.slice(slash + 1).trim();
	if (!provider || !modelId || /[\s\x00-\x1f\x7f]/.test(key)) {
		fail(`模型格式不合法：${key || '（空）'}`);
	}
	return { key, provider, modelId };
}

async function resolveTeacherModel(raw: unknown): Promise<{ runtime: any; model: any; key: string }> {
	const { key, provider, modelId } = validateTeacherModelSyntax(raw);
	const runtime = await getRuntime();
	const model = runtime.getModel(provider, modelId);
	if (!model) fail(`模型不存在：${key}`);
	const blocked = await modelBlockedReason(provider, modelId);
	if (blocked) fail(`模型不可用：${key}（${blocked}）`);
	let visible = false;
	try {
		const available = await allowedRuntimeModels();
		visible = available.some((item: any) => String(item.provider ?? '') === provider && String(item.id ?? '') === modelId);
	} catch {
		visible = false;
	}
	if (!visible) fail(`模型不可用：${key}（当前不在可见/已启用模型列表中）`);
	return { runtime, model, key };
}

function normalizeTeacherRead(raw: any): TeacherRecord | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	try {
		const id = String(raw.id ?? '').trim();
		if (!TEACHER_ID_RE.test(id)) return null;
		const name = typeof raw.name === 'string' ? raw.name.trim() : '';
		if (!name || name.length > TEACHER_NAME_MAX) return null;
		const { key: model } = validateTeacherModelSyntax(raw.model);
		if (model.length > 240) return null;
		const systemPrompt = typeof raw.systemPrompt === 'string' ? raw.systemPrompt.replace(/\r\n/g, '\n') : null;
		if (systemPrompt === null || systemPrompt.length > TEACHER_PROMPT_MAX) return null;
		const description = typeof raw.description === 'string' ? raw.description.trim() : '';
		if (description.length > TEACHER_DESCRIPTION_MAX) return null;
		if (raw.skills !== undefined && !Array.isArray(raw.skills)) return null;
		const rawSkills = Array.isArray(raw.skills) ? raw.skills : [];
		const skills: string[] = [];
		for (const item of rawSkills) {
			if (typeof item !== 'string' || !item.trim()) return null;
			const value = item.trim();
			if (value.length > 200) return null;
			if (!skills.includes(value)) skills.push(value);
		}
		if (skills.length > TEACHER_SKILLS_MAX) skills.splice(TEACHER_SKILLS_MAX);
		const thinking =
			typeof raw.thinking === 'string' && raw.thinking.trim() && raw.thinking.trim().length <= 32
				? raw.thinking.trim()
				: undefined;
		const enabled = raw.enabled !== false;
		let maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS;
		if (raw.maxOutputTokens !== undefined) {
			const n = Number(raw.maxOutputTokens);
			if (Number.isInteger(n) && n >= MIN_MAX_OUTPUT_TOKENS && n <= MAX_MAX_OUTPUT_TOKENS) maxOutputTokens = n;
		}
		const updatedAt =
			typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? Math.trunc(raw.updatedAt) : undefined;
		const record: TeacherRecord = {
			id,
			name,
			description,
			model,
			...(thinking ? { thinking } : {}),
			systemPrompt,
			skills,
			enabled,
			maxOutputTokens,
		};
		if (updatedAt !== undefined) record.updatedAt = updatedAt;
		return record;
	} catch {
		return null;
	}
}

export async function readTeacherConfig(): Promise<TeacherConfigState> {
	try {
		const raw = await readFile(TEACHERS_FILE, 'utf8');
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaultTeacherConfig();
		const perTurnLimit = normalizePerTurnLimitRead(parsed.perTurnLimit);
		const list = Array.isArray(parsed.teachers) ? parsed.teachers : [];
		const seen = new Set<string>();
		const teachers: TeacherRecord[] = [];
		for (const item of list) {
			const record = normalizeTeacherRead(item);
			if (!record || seen.has(record.id)) continue;
			seen.add(record.id);
			teachers.push(record);
		}
		return { version: 1, perTurnLimit, teachers };
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return defaultTeacherConfig();
		process.stderr.write(
			`[teachers] 读取 ${TEACHERS_FILE} 失败，使用默认配置：${error instanceof Error ? error.message : String(error)}\n`,
		);
		return defaultTeacherConfig();
	}
}

let teachersWriteSeq = 0;

export async function writeTeacherConfig(state: TeacherConfigState): Promise<void> {
	await mkdir(dirname(TEACHERS_FILE), { recursive: true });
	const tmp = `${TEACHERS_FILE}.${process.pid}.${++teachersWriteSeq}.tmp`;
	const payload: TeacherConfigState = {
		version: 1,
		perTurnLimit: normalizePerTurnLimitRead(state.perTurnLimit),
		teachers: state.teachers,
	};
	await writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
	await rename(tmp, TEACHERS_FILE);
}

let teachersMutation: Promise<void> = Promise.resolve();

/** 配置读-改-写串行化：并发新建/改上限不会各持旧快照互相覆盖。 */
export function withTeachersLock<T>(task: () => Promise<T>): Promise<T> {
	const run = teachersMutation.then(task, task);
	teachersMutation = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

async function validateSkillsStrict(raw: unknown): Promise<string[]> {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) fail('skills 必须是已安装技能名数组');
	const names: string[] = [];
	for (const item of raw) {
		if (typeof item !== 'string' || !item.trim()) fail('skills 里的每一项都必须是非空技能名');
		const name = item.trim();
		if (name.length > 200) fail(`技能名过长：${name.slice(0, 60)}…`);
		if (!names.includes(name)) names.push(name);
	}
	if (names.length > TEACHER_SKILLS_MAX) fail(`最多只能选择 ${TEACHER_SKILLS_MAX} 个技能（收到 ${names.length} 个）`);
	if (!names.length) return names;
	let snapshot: Awaited<ReturnType<typeof listSkills>>;
	try {
		snapshot = await listSkills();
	} catch (error) {
		fail(`技能库读取失败，无法校验技能：${error instanceof Error ? error.message : String(error)}`);
	}
	const installed = new Map(snapshot.entries.map((entry) => [entry.name, entry]));
	const missing = names.filter((name) => {
		const entry = installed.get(name);
		return !entry || entry.available === false;
	});
	if (missing.length) fail(`技能未安装或不可用：${missing.join('、')}`);
	return names;
}

async function normalizeTeacherForWrite(
	input: any,
	options: { id: string; existing?: TeacherRecord; teachers: TeacherRecord[] },
): Promise<TeacherRecord> {
	if (!input || typeof input !== 'object') fail('老师配置必须是对象');
	const id = options.id;
	const name = String(input.name ?? '').trim();
	if (!name) fail('名称不能为空');
	if (name.length > TEACHER_NAME_MAX) fail(`名称太长（${name.length} 字符，上限 ${TEACHER_NAME_MAX}）`);
	const description = String(input.description ?? '').trim();
	if (description.length > TEACHER_DESCRIPTION_MAX) {
		fail(`描述太长（${description.length} 字符，上限 ${TEACHER_DESCRIPTION_MAX}）`);
	}
	const systemPromptRaw = typeof input.systemPrompt === 'string' ? input.systemPrompt : input.systemPrompt == null ? '' : null;
	if (systemPromptRaw === null) fail('systemPrompt 必须是字符串');
	const systemPrompt = String(systemPromptRaw ?? '').replace(/\r\n/g, '\n');
	if (systemPrompt.length > TEACHER_PROMPT_MAX) {
		fail(`系统提示词太长（${systemPrompt.length} 字符，上限 ${TEACHER_PROMPT_MAX}）`);
	}
	const { key: model } = validateTeacherModelSyntax(input.model);
	if (model.length > 240) fail('模型标识过长');
	const resolved = await resolveTeacherModel(model);
	const thinkingRaw = input.thinking == null ? '' : String(input.thinking).trim();
	let thinking: string | undefined;
	if (thinkingRaw) {
		let levels: string[] = [];
		try {
			levels = getSupportedThinkingLevels(resolved.model) as string[];
		} catch {
			levels = [];
		}
		if (thinkingRaw !== 'off' && !levels.includes(thinkingRaw)) {
			fail(`思考等级 ${thinkingRaw} 不被模型 ${model} 支持（可选：${levels.length ? levels.join('、') : 'off'}）`);
		}
		thinking = thinkingRaw;
	}
	const skills = await validateSkillsStrict(input.skills);
	const enabledRaw = input.enabled === undefined ? (options.existing?.enabled ?? true) : input.enabled;
	if (typeof enabledRaw !== 'boolean') fail('enabled 必须是布尔值');
	const maxRaw =
		input.maxOutputTokens === undefined
			? (options.existing?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS)
			: input.maxOutputTokens;
	const maxOutputTokens = normalizeIntegerRange(
		maxRaw,
		MIN_MAX_OUTPUT_TOKENS,
		MAX_MAX_OUTPUT_TOKENS,
		'最大输出 tokens',
	);
	const record: TeacherRecord = {
		id,
		name,
		description,
		model,
		...(thinking ? { thinking } : {}),
		systemPrompt,
		skills,
		enabled: enabledRaw,
		maxOutputTokens,
		updatedAt: Date.now(),
	};
	return record;
}

function generateTeacherId(): string {
	return `teacher-${randomBytes(4).toString('hex')}`;
}

export async function saveTeacher(input: any): Promise<{ teacher: TeacherRecord; config: TeacherConfigState }> {
	if (!input || typeof input !== 'object') fail('缺少老师配置');
	return withTeachersLock(async () => {
		const state = await readTeacherConfig();
		const rawId = input.id == null ? '' : String(input.id).trim();
		let id = rawId ? validateTeacherId(rawId) : generateTeacherId();
		if (!rawId) {
			while (state.teachers.some((teacher) => teacher.id === id)) id = generateTeacherId();
		}
		const existing = state.teachers.find((teacher) => teacher.id === id);
		const teacher = await normalizeTeacherForWrite(input, { id, existing, teachers: state.teachers });
		const teachers = existing
			? state.teachers.map((item) => (item.id === id ? teacher : item))
			: [...state.teachers, teacher];
		const next: TeacherConfigState = { version: 1, perTurnLimit: state.perTurnLimit, teachers };
		await writeTeacherConfig(next);
		return { teacher, config: next };
	});
}

export async function deleteTeacher(idRaw: unknown): Promise<TeacherConfigState> {
	const id = validateTeacherId(idRaw);
	return withTeachersLock(async () => {
		const state = await readTeacherConfig();
		if (!state.teachers.some((teacher) => teacher.id === id)) fail(`老师不存在：${id}`, 404);
		const next: TeacherConfigState = {
			version: 1,
			perTurnLimit: state.perTurnLimit,
			teachers: state.teachers.filter((teacher) => teacher.id !== id),
		};
		await writeTeacherConfig(next);
		return next;
	});
}

export async function updatePerTurnLimit(raw: unknown): Promise<TeacherConfigState> {
	const perTurnLimit = normalizePerTurnLimitStrict(raw);
	return withTeachersLock(async () => {
		const state = await readTeacherConfig();
		const next: TeacherConfigState = { version: 1, perTurnLimit, teachers: state.teachers };
		await writeTeacherConfig(next);
		return next;
	});
}

/* --------------------------- 技能正文 / token 估算 --------------------------- */

export interface TeacherSkillBlock {
	name: string;
	content: string;
}

export function estimateTokens(text: string): number {
	return Math.ceil(String(text ?? '').length / 4);
}

async function loadTeacherSkillBlocks(names: string[]): Promise<{
	blocks: TeacherSkillBlock[];
	warnings: string[];
}> {
	const blocks: TeacherSkillBlock[] = [];
	const warnings: string[] = [];
	if (!names.length) return { blocks, warnings };
	let snapshot: Awaited<ReturnType<typeof listSkills>>;
	try {
		snapshot = await listSkills();
	} catch (error) {
		warnings.push(`技能库读取失败，所选技能未注入：${error instanceof Error ? error.message : String(error)}`);
		return { blocks, warnings };
	}
	const installed = new Map(snapshot.entries.map((entry) => [entry.name, entry]));
	for (const name of names) {
		const entry = installed.get(name);
		if (!entry || entry.available === false) {
			warnings.push(`技能 ${name} 已不存在或不可用，未注入`);
			continue;
		}
		try {
			// 只读技能根目录的 SKILL.md；不加载 references/scripts 等额外文件。
			const content = await readFile(join(entry.dir, 'SKILL.md'), 'utf8');
			if (!content.trim()) {
				warnings.push(`技能 ${name} 的 SKILL.md 为空，未注入`);
				continue;
			}
			blocks.push({ name, content });
		} catch (error) {
			warnings.push(
				`技能 ${name} 的 SKILL.md 读取失败，未注入：${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return { blocks, warnings };
}

export function estimateInjectedTokens(
	systemPrompt: string,
	skillBlocks: TeacherSkillBlock[],
): { platform: number; systemPrompt: number; skills: number; total: number } {
	const platform = estimateTokens(PLATFORM_CONSTRAINTS);
	const prompt = estimateTokens(systemPrompt);
	const skills = skillBlocks.reduce((sum, block) => sum + estimateTokens(`## 技能正文：${block.name}\n${block.content.trim()}`), 0);
	return { platform, systemPrompt: prompt, skills, total: platform + prompt + skills };
}

export interface TeacherView extends TeacherRecord {
	supportsImages: boolean;
	skillCount: number;
	estimatedInjectedTokens: number;
	tokenBreakdown: { platform: number; systemPrompt: number; skills: number; total: number };
	modelWarning?: string;
	skillWarnings: string[];
	tokenWarning?: string;
	overTokenWarning: boolean;
}

async function buildTeacherView(teacher: TeacherRecord): Promise<TeacherView> {
	let supportsImages = false;
	let modelWarning: string | undefined;
	try {
		const { model } = await resolveTeacherModel(teacher.model);
		supportsImages = Array.isArray(model?.input) && model.input.includes('image');
	} catch (error) {
		modelWarning = error instanceof Error ? error.message : String(error);
		const { provider, modelId } = validateTeacherModelSyntax(teacher.model);
		const runtime = await getRuntime();
		const model = runtime.getModel(provider, modelId);
		supportsImages = Array.isArray(model?.input) && model.input.includes('image');
	}
	const { blocks, warnings: skillWarnings } = await loadTeacherSkillBlocks(teacher.skills);
	const tokenBreakdown = estimateInjectedTokens(teacher.systemPrompt, blocks);
	const overTokenWarning = tokenBreakdown.total > TEACHER_TOKEN_WARN_THRESHOLD;
	const tokenWarning = overTokenWarning
		? `预计注入 ${tokenBreakdown.total} tokens，超过 ${TEACHER_TOKEN_WARN_THRESHOLD} 警戒线，建议精简系统提示词或减少技能`
		: undefined;
	return {
		...teacher,
		supportsImages,
		skillCount: teacher.skills.length,
		estimatedInjectedTokens: tokenBreakdown.total,
		tokenBreakdown,
		...(modelWarning ? { modelWarning } : {}),
		skillWarnings,
		...(tokenWarning ? { tokenWarning } : {}),
		overTokenWarning,
	};
}

export interface TeacherPayload {
	version: 1;
	perTurnLimit: number;
	teachers: TeacherView[];
	limits: {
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
		platformTokens: number;
	};
}

export async function teachersPayload(): Promise<TeacherPayload> {
	const state = await readTeacherConfig();
	const teachers: TeacherView[] = [];
	for (const teacher of state.teachers) teachers.push(await buildTeacherView(teacher));
	return {
		version: 1,
		perTurnLimit: state.perTurnLimit,
		teachers,
		limits: {
			perTurnLimitMin: 0,
			perTurnLimitMax: MAX_PER_TURN_LIMIT,
			defaultPerTurnLimit: DEFAULT_PER_TURN_LIMIT,
			maxOutputTokensMin: MIN_MAX_OUTPUT_TOKENS,
			maxOutputTokensMax: MAX_MAX_OUTPUT_TOKENS,
			defaultMaxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
			maxImages: TEACHER_MAX_IMAGES,
			maxImageBytes: TEACHER_MAX_IMAGE_BYTES,
			skillCountMax: TEACHER_SKILLS_MAX,
			briefMax: TEACHER_BRIEF_MAX,
			tokenWarnThreshold: TEACHER_TOKEN_WARN_THRESHOLD,
			callLogLimit: TEACHER_CALL_LOG_LIMIT,
			platformTokens: estimateTokens(PLATFORM_CONSTRAINTS),
		},
	};
}

export async function teacherView(idRaw: unknown): Promise<TeacherView | undefined> {
	const id = String(idRaw ?? '').trim();
	const state = await readTeacherConfig();
	const teacher = state.teachers.find((item) => item.id === id);
	return teacher ? buildTeacherView(teacher) : undefined;
}

/* ------------------------------- 图片输入 ------------------------------- */

const IMAGE_MIME_BY_EXT: Record<string, string> = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.webp': 'image/webp',
};

function isWithin(root: string, target: string): boolean {
	return target === root || target.startsWith(root + sep);
}

function isImageMime(value: unknown): value is string {
	return typeof value === 'string' && value.startsWith('image/');
}

async function readImagePaths(cwd: string, rawPaths: unknown): Promise<Array<{ type: 'image'; data: string; mimeType: string }>> {
	if (rawPaths === undefined || rawPaths === null) return [];
	if (!Array.isArray(rawPaths)) fail('imagePaths 必须是字符串路径数组');
	if (rawPaths.length > TEACHER_MAX_IMAGES) {
		fail(`图片数量超过上限：最多 ${TEACHER_MAX_IMAGES} 张（imagePaths 收到 ${rawPaths.length} 个）`);
	}
	if (!rawPaths.length) return [];
	let root: string;
	try {
		root = await realpath(resolve(cwd));
	} catch {
		root = resolve(cwd);
	}
	const out: Array<{ type: 'image'; data: string; mimeType: string }> = [];
	for (const raw of rawPaths) {
		if (typeof raw !== 'string' || !raw.trim()) fail('imagePaths 里的每一项都必须是非空字符串路径');
		const value = raw.trim();
		if (value.includes('\0')) fail('图片路径包含非法字符');
		const absolute = isAbsolute(value) ? resolve(value) : resolve(root, value);
		if (!isWithin(root, absolute)) {
			fail(`图片路径超出会话 cwd（只允许 cwd 内的文件）：${value}`);
		}
		let real: string;
		try {
			real = await realpath(absolute);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') fail(`图片文件不存在：${value}`);
			fail(`无法读取图片文件：${value}`);
		}
		if (!isWithin(root, real)) {
			fail(`图片路径超出会话 cwd（symlink 指向 cwd 外）：${value}`);
		}
		const info = await stat(real);
		if (!info.isFile()) fail(`图片路径不是普通文件：${value}`);
		if (info.size <= 0) fail(`图片文件为空：${value}`);
		if (info.size > TEACHER_MAX_IMAGE_BYTES) {
			fail(`图片文件过大：${value}（${info.size} 字节，单张上限 ${TEACHER_MAX_IMAGE_BYTES} 字节）`);
		}
		const ext = extname(real).toLowerCase();
		const mimeType = IMAGE_MIME_BY_EXT[ext];
		if (!mimeType) {
			fail(`不支持的图片类型：${value}（仅支持 ${Object.keys(IMAGE_MIME_BY_EXT).join(' / ')}）`);
		}
		const buffer = await readFile(real);
		if (buffer.length > TEACHER_MAX_IMAGE_BYTES) {
			fail(`图片文件过大：${value}（单张上限 ${TEACHER_MAX_IMAGE_BYTES} 字节）`);
		}
		out.push({ type: 'image', data: buffer.toString('base64'), mimeType });
	}
	return out;
}

function normalizeLatestImages(raw: unknown): Array<{ type: 'image'; data: string; mimeType: string }> {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) fail('最近用户图片格式不合法');
	const out: Array<{ type: 'image'; data: string; mimeType: string }> = [];
	for (const item of raw) {
		if (!item || typeof item !== 'object') fail('最近用户图片格式不合法');
		const image = item as any;
		if (image.type !== 'image' || typeof image.data !== 'string' || !image.data || !isImageMime(image.mimeType)) {
			fail('最近用户图片只接受 image/* 类型且必须带数据');
		}
		const approxBytes = Math.floor((image.data.length * 3) / 4);
		if (approxBytes > TEACHER_MAX_IMAGE_BYTES) {
			fail(`最近用户图片过大（约 ${approxBytes} 字节，单张上限 ${TEACHER_MAX_IMAGE_BYTES} 字节）`);
		}
		out.push({ type: 'image', data: image.data, mimeType: image.mimeType });
	}
	return out;
}

/* ------------------------------- 咨询调用 ------------------------------- */

export interface TeacherConsultInput {
	teacherId: string;
	brief: string;
	imagePaths?: unknown;
	includeLatestUserImages?: boolean;
	latestUserImages?: unknown;
	cwd: string;
	sessionId: string;
	taskId?: string;
	quota: TeacherQuotaPort;
}

export interface TeacherCallUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	total?: number;
}

export interface TeacherCallRecord {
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
	usage?: TeacherCallUsage;
	warnings?: string[];
}

function numberOrUndefined(value: unknown): number | undefined {
	const n = Number(value);
	return Number.isFinite(n) ? n : undefined;
}

function extractUsage(message: any): TeacherCallUsage | undefined {
	const usage = message?.usage;
	if (!usage || typeof usage !== 'object') return undefined;
	const out: TeacherCallUsage = {};
	const input = numberOrUndefined(usage.input);
	const output = numberOrUndefined(usage.output);
	const cacheRead = numberOrUndefined(usage.cacheRead);
	const cacheWrite = numberOrUndefined(usage.cacheWrite);
	const total = numberOrUndefined(usage.totalTokens ?? usage.total);
	if (input !== undefined) out.input = input;
	if (output !== undefined) out.output = output;
	if (cacheRead !== undefined) out.cacheRead = cacheRead;
	if (cacheWrite !== undefined) out.cacheWrite = cacheWrite;
	if (total !== undefined) out.total = total;
	return Object.keys(out).length ? out : undefined;
}

function assistantText(message: any): string {
	if (message?.stopReason === 'error') throw new Error(message.errorMessage || '老师模型调用失败');
	if (message?.stopReason === 'aborted') throw new Error('老师模型调用被中断');
	const text = (Array.isArray(message?.content) ? message.content : [])
		.filter((block: any) => block?.type === 'text')
		.map((block: any) => String(block.text ?? ''))
		.join('')
		.trim();
	if (!text) throw new Error('老师模型返回了空回复');
	return text;
}

/** 构造发往 `completeSimple` 的唯一请求形状：固定顺序，只有一条 user 消息，无 tools/history。 */
export function buildTeacherRequest(
	teacher: Pick<TeacherRecord, 'systemPrompt'>,
	brief: string,
	skillBlocks: TeacherSkillBlock[],
	images: Array<{ type: 'image'; data: string; mimeType: string }>,
): { messages: Array<{ role: 'user'; content: any[] }> } {
	const content: any[] = [{ type: 'text', text: PLATFORM_CONSTRAINTS }];
	if (teacher.systemPrompt.trim()) {
		content.push({ type: 'text', text: `## 老师系统提示词\n${teacher.systemPrompt.trim()}` });
	}
	for (const skill of skillBlocks) {
		content.push({ type: 'text', text: `## 技能正文：${skill.name}\n${skill.content.trim()}` });
	}
	content.push({ type: 'text', text: `## 待咨询内容（来自执行模型）\n${brief.trim()}` });
	for (const image of images) {
		content.push({ type: 'image', data: image.data, mimeType: image.mimeType });
	}
	return { messages: [{ role: 'user', content }] };
}

function availableTeachersText(teachers: TeacherRecord[]): string {
	const enabled = teachers.filter((teacher) => teacher.enabled);
	if (!enabled.length) return '当前没有启用的老师，请先到「老师」页面新建并启用老师';
	return `可用老师：${enabled.map((teacher) => `${teacher.id}（${teacher.name}）`).join('、')}`;
}

/* ------------------------------- 调用日志 ------------------------------- */

let logWriteSeq = 0;
let logMutation: Promise<void> = Promise.resolve();

function withCallLogLock<T>(task: () => Promise<T>): Promise<T> {
	const run = logMutation.then(task, task);
	logMutation = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

async function readTeacherCallsRaw(): Promise<TeacherCallRecord[]> {
	try {
		const raw = await readFile(TEACHERS_CALLS_FILE, 'utf8');
		const records: TeacherCallRecord[] = [];
		for (const line of raw.split('\n')) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const parsed = JSON.parse(trimmed);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) records.push(parsed as TeacherCallRecord);
			} catch {
				/* 单行坏数据跳过，不影响其它记录 */
			}
		}
		return records;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
		throw error;
	}
}

export async function readTeacherCalls(): Promise<TeacherCallRecord[]> {
	return readTeacherCallsRaw();
}

export async function appendTeacherCall(record: TeacherCallRecord): Promise<void> {
	await withCallLogLock(async () => {
		const existing = await readTeacherCallsRaw().catch(() => []);
		const next = [...existing, record].slice(-TEACHER_CALL_LOG_LIMIT);
		await mkdir(dirname(TEACHERS_CALLS_FILE), { recursive: true });
		const tmp = `${TEACHERS_CALLS_FILE}.${process.pid}.${++logWriteSeq}.tmp`;
		const body = next.map((item) => JSON.stringify(item)).join('\n') + (next.length ? '\n' : '');
		await writeFile(tmp, body, 'utf8');
		await rename(tmp, TEACHERS_CALLS_FILE);
	});
}

export async function clearTeacherCalls(): Promise<void> {
	await withCallLogLock(async () => {
		await mkdir(dirname(TEACHERS_CALLS_FILE), { recursive: true });
		const tmp = `${TEACHERS_CALLS_FILE}.${process.pid}.${++logWriteSeq}.tmp`;
		await writeFile(tmp, '', 'utf8');
		await rename(tmp, TEACHERS_CALLS_FILE);
	});
}

async function safeAppendTeacherCall(record: TeacherCallRecord): Promise<void> {
	try {
		await appendTeacherCall(record);
	} catch (error) {
		// 写日志失败不影响咨询结果；只在 stderr 留一行。
		process.stderr.write(
			`[teachers] 写入调用记录失败：${error instanceof Error ? error.message : String(error)}\n`,
		);
	}
}

export async function consultTeacher(input: TeacherConsultInput): Promise<{
	teacher: TeacherRecord;
	output: string;
	warnings: string[];
	imageCount: number;
	usage?: TeacherCallUsage;
	durationMs: number;
	remaining: number;
	limit: number;
	turn: number;
}> {
	const teacherId = String(input.teacherId ?? '').trim();
	if (!teacherId) fail('teacher 不能为空（先用 teacher_list 看可用老师）');
	const brief = String(input.brief ?? '').trim();
	if (!brief) fail('brief 不能为空：请把要咨询的问题或材料写清楚');
	if (brief.length > TEACHER_BRIEF_MAX) {
		fail(`brief 太长（${brief.length} 字符，上限 ${TEACHER_BRIEF_MAX}）`);
	}
	const state = await readTeacherConfig();
	const teacher = state.teachers.find((item) => item.id === teacherId);
	if (!teacher) fail(`老师不存在：${teacherId}。${availableTeachersText(state.teachers)}`, 404);
	if (!teacher.enabled) fail(`老师 ${teacher.id} 已停用。${availableTeachersText(state.teachers)}`, 400);

	let resolved: { runtime: any; model: any; key: string };
	try {
		resolved = await resolveTeacherModel(teacher.model);
	} catch (error) {
		await safeAppendTeacherCall({
			at: Date.now(),
			sessionId: input.sessionId,
			...(input.taskId ? { taskId: input.taskId } : {}),
			teacherId: teacher.id,
			model: teacher.model,
			brief,
			ok: false,
			error: error instanceof Error ? error.message : String(error),
			imageCount: 0,
			durationMs: 0,
		});
		throw error;
	}

	const reservation = await input.quota.reserve();
	if (!reservation.ok) {
		const detail =
			reservation.reason === 'disabled'
				? `老师咨询已禁用（perTurnLimit=0，本轮剩余 0/${reservation.limit}）`
				: `本轮老师咨询次数已用完（已用 ${reservation.used}/${reservation.limit}，本轮剩余 0/${reservation.limit}）`;
		fail(`${detail}；下一条用户消息 / 班次外部输入会开启新一轮并重置额度`, 429);
	}
	const startedAt = Date.now();
	let imageCount = 0;
	let warnings: string[] = [];
	let output = '';
	let usage: TeacherCallUsage | undefined;
	try {
		const loaded = await loadTeacherSkillBlocks(teacher.skills);
		warnings = loaded.warnings;
		const pathImages = await readImagePaths(input.cwd, input.imagePaths);
		const latestImages = input.includeLatestUserImages ? normalizeLatestImages(input.latestUserImages) : [];
		const images = [...pathImages, ...latestImages];
		if (images.length > TEACHER_MAX_IMAGES) {
			fail(`图片数量超过上限：最多 ${TEACHER_MAX_IMAGES} 张（当前 ${images.length} 张）`);
		}
		const supportsImages = Array.isArray(resolved.model?.input) && resolved.model.input.includes('image');
		if (images.length && !supportsImages) {
			fail(`老师模型 ${teacher.model} 不支持视觉输入，不能携带图片；请去掉图片或换支持视觉的模型`);
		}
		imageCount = images.length;
		const request = buildTeacherRequest(teacher, brief, loaded.blocks, images);
		const options: Record<string, unknown> = {
			maxTokens: teacher.maxOutputTokens,
			signal: AbortSignal.timeout(TEACHER_CONTEXT_TIMEOUT_MS),
			sessionId: `pi-teacher-${randomBytes(8).toString('hex')}`,
		};
		if (teacher.thinking && teacher.thinking !== 'off') options.reasoning = teacher.thinking;
		const message = await resolved.runtime.completeSimple(resolved.model, request, options);
		output = assistantText(message);
		usage = extractUsage(message);
		const durationMs = Date.now() - startedAt;
		const settled = await input.quota.settle(reservation.reservation, true);
		await safeAppendTeacherCall({
			at: startedAt,
			sessionId: input.sessionId,
			...(input.taskId ? { taskId: input.taskId } : {}),
			teacherId: teacher.id,
			model: teacher.model,
			brief,
			ok: true,
			output,
			imageCount,
			durationMs,
			...(usage ? { usage } : {}),
			...(warnings.length ? { warnings } : {}),
		});
		return {
			teacher,
			output,
			warnings,
			imageCount,
			...(usage ? { usage } : {}),
			durationMs,
			remaining: settled.remaining,
			limit: settled.limit,
			turn: settled.turn,
		};
	} catch (error) {
		const durationMs = Date.now() - startedAt;
		let settled: TeacherQuotaSnapshot;
		try {
			settled = await input.quota.settle(reservation.reservation, false);
		} catch {
			settled = { limit: reservation.limit, used: reservation.used, remaining: reservation.remaining, turn: reservation.turn };
		}
		const message = error instanceof Error ? error.message : String(error);
		await safeAppendTeacherCall({
			at: startedAt,
			sessionId: input.sessionId,
			...(input.taskId ? { taskId: input.taskId } : {}),
			teacherId: teacher.id,
			model: teacher.model,
			brief,
			ok: false,
			error: message,
			imageCount,
			durationMs,
		});
		if (error instanceof TeacherError) throw error;
		throw new TeacherError(
			`老师调用失败：${message}（本轮剩余 ${settled.remaining}/${settled.limit}）`,
			502,
		);
	}
}

/** teacher_list 的数据面：只列启用的老师，附视觉支持与预计注入 token。 */
export async function listEnabledTeachersForTool(): Promise<{
	perTurnLimit: number;
	teachers: Array<{
		id: string;
		name: string;
		description: string;
		model: string;
		supportsImages: boolean;
		skillCount: number;
		estimatedInjectedTokens: number;
		modelWarning?: string;
		skillWarnings?: string[];
	}>;
	warnings: string[];
}> {
	const state = await readTeacherConfig();
	const teachers = [];
	const warnings: string[] = [];
	for (const teacher of state.teachers) {
		if (!teacher.enabled) continue;
		const view = await buildTeacherView(teacher);
		teachers.push({
			id: view.id,
			name: view.name,
			description: view.description,
			model: view.model,
			supportsImages: view.supportsImages,
			skillCount: view.skillCount,
			estimatedInjectedTokens: view.estimatedInjectedTokens,
			...(view.modelWarning ? { modelWarning: view.modelWarning } : {}),
			...(view.skillWarnings.length ? { skillWarnings: view.skillWarnings } : {}),
		});
		if (view.modelWarning) warnings.push(`${view.id}: ${view.modelWarning}`);
		for (const warning of view.skillWarnings) warnings.push(`${view.id}: ${warning}`);
	}
	return { perTurnLimit: state.perTurnLimit, teachers, warnings };
}
