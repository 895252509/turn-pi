/**
 * 回归检查：技能的生效来源只能是 CARD.skills。
 *
 *   node scripts/check-skills.mjs
 *
 * 为什么需要它：v1 的 `skills.json.selection.refs` 是"所有会话装什么"的全局侧信道，
 * 于是页面上写着 `skills: []` 的岗位照样能看到全局那份技能 —— 选择和运行时分叉。
 * 这条侧信道已经拆掉，但它是**数据里**的旧字段，随时可能被人当成真相再接回去。
 *
 * 断言：
 *   1. 组合只认传进来的 refs：库里旧 refs 不再影响任何装配；
 *   2. 会话与预览两条装配路径都从卡取 refs（静态扫描，防"忘了传参数"）；
 *   3. 快照不再暴露 composition，`/api/skills/select` 路由与前端 `select` 已删除；
 *   4. 删除技能按"哪个岗位钉着它"判 409，不再按旧 refs 判。
 *
 * 全程只读临时目录（PI_RUNTIME_DIR），不碰仓库与线上 runtime/。
 * 退出码：任何不一致 → 1。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

// 技能库路径在 import 时定死，必须先摆好隔离目录，否则检查会读写真实 runtime/。
const sandbox = await mkdtemp(join(tmpdir(), 'turn-pi-skills-check-'));
process.env.PI_RUNTIME_DIR = sandbox;
process.env.PI_SKILLS_FILE = join(sandbox, 'skills.json');
process.env.PI_SKILL_STORE = join(sandbox, 'skillstore');
process.env.PI_AGENT_DIR = join(sandbox, 'agents');
process.env.PI_SESSION_DIR = join(sandbox, 'sessions');

const skillDir = join(sandbox, 'skillstore', 'market', 'legacy-skill', 'abc123');
await mkdir(skillDir, { recursive: true });
await writeFile(
	join(skillDir, 'SKILL.md'),
	['---', 'name: legacy-skill', 'description: 只在旧全局组合里出现过的技能', '---', '', '正文', ''].join('\n'),
	'utf8',
);
// 旧索引：全局组合钉着 legacy-skill，这正是那个 bug 的形状。
await writeFile(
	join(sandbox, 'skills.json'),
	JSON.stringify({
		version: 1,
		updatedAt: Date.now(),
		entries: [
			{
				name: 'legacy-skill',
				source: { kind: 'market', id: 'https://example.invalid/x.git', url: 'https://example.invalid/x.git' },
				treeHash: 'abcdef1234567890',
				dir: skillDir,
				trust: 'audited',
				hasScripts: false,
				specFields: { description: '只在旧全局组合里出现过的技能' },
				installedAt: Date.now(),
				installedBy: 'owner',
				bytes: 100,
			},
		],
		selection: {
			mode: 'only',
			refs: ['legacy-skill@sha256:abcdef1234567890'],
			policy: { onConflict: 'template-order', maxSkills: 30, unreviewed: 'manual-only' },
			updatedAt: Date.now(),
			updatedBy: 'owner',
		},
	}, null, 2),
	'utf8',
);

const failures = [];
const checks = [];
function ok(name, condition, detail) {
	if (condition) checks.push(name);
	else failures.push(detail ? `${name} —— ${detail}` : name);
}

const skills = await import(join(root, 'server/skills.ts'));
const source = async (rel) => readFile(join(root, rel), 'utf8');

// ── 1. 组合只认传入的 refs ────────────────────────────────────────────────
const none = await skills.loadSkillComposition([]);
ok('卡没钉技能 = 一个都不装（旧全局 refs 不再生效）', none.paths.length === 0, none.paths.join(','));
ok('卡没钉技能 = 空信任映射', none.entries.length === 0, JSON.stringify(none.entries.map((e) => e.name)));

const pinned = await skills.loadSkillComposition(['legacy-skill']);
ok('卡钉住 = 装上了', pinned.paths.length === 1 && pinned.paths[0] === skillDir, pinned.paths.join(','));
ok('卡钉住 = audited 时进 prompt', pinned.entries[0]?.inPrompt === true, JSON.stringify(pinned.entries[0]?.inPrompt));

const treePinned = await skills.loadSkillComposition(['legacy-skill@sha256:abcdef1234567890']);
ok('带 treeHash 的引用能装配（hash 语义 = store 的 treeHash）', treePinned.paths.length === 1, treePinned.paths.join(','));
const wrongHash = await skills.loadSkillComposition(['legacy-skill@sha256:0000000000000000']);
ok('hash 对不上 = 不装配（不静默换成别的版本）', wrongHash.paths.length === 0 && wrongHash.composition.conflicts.some((c) => c.reason === 'missing'), JSON.stringify(wrongHash.composition.conflicts));

const unknown = await skills.loadSkillComposition(['does-not-exist']);
ok('卡钉了不存在的技能 = 空组合 + 冲突记录', unknown.paths.length === 0 && unknown.composition.conflicts.some((c) => c.reason === 'missing'), JSON.stringify(unknown.composition.conflicts));

// ── 2. 两条装配路径都从卡取 refs（静态扫描） ──────────────────────────────
for (const [file, expected] of [
	['server/chat.ts', 'this.card?.skills'],
	['server/agents.ts', 'skills'],
]) {
	const text = await source(file);
	const calls = [...text.matchAll(/loadSkillComposition\(([^)]*)\)/g)].map((match) => match[1].trim());
	ok(`${file}: 每处 loadSkillComposition 都显式传 refs`, calls.length > 0 && calls.every((arg) => arg.includes(expected)), JSON.stringify(calls));
}

// ── 2b. 只有一条投递通道：不再有"全文注入一条消息" ─────────────────────────
const chatSrc = await source('server/chat.ts');
ok('chat.ts 不再注入 template-skills 消息', !chatSrc.includes('template-skills'));
ok('chat.ts 不再有文章注入工具函数', !/skillInjectionText|skillContextText|agentSkillBlocks/.test(chatSrc));
ok('chat.ts 的上下文视图把 skills 记成 0 token', /contextChars\(built\.system, built\.tools, '', built\.messages\)/.test(chatSrc));
const blocksSrc = await source('server/skill-blocks.ts');
ok('skill-blocks 只剩展示层（读正文的通道已删）', !/blocksForPinned|createHash/.test(blocksSrc));

const skillsSrc = await source('server/skills.ts');
const stripComments = (text) =>
	text
		.split('\n')
		.filter((line) => !/^\s*(\*|\/\*|\/\/)/.test(line))
		.join('\n');
const sessionComposer = stripComments(
	skillsSrc.slice(
		skillsSrc.indexOf('export async function loadSkillComposition'),
		skillsSrc.indexOf('export function trustForSkillPath'),
	),
);
ok(
	'loadSkillComposition: 只认传入的 refs',
	sessionComposer.length > 0 && !/selection\.refs/.test(sessionComposer),
	'装配函数读到了库里的 selection.refs',
);
const snapshotIface = skillsSrc.slice(
	skillsSrc.indexOf('export interface SkillSnapshot'),
	skillsSrc.indexOf('export class SkillError'),
);
ok('SkillSnapshot 不再暴露 composition', snapshotIface.length > 0 && !/composition:/.test(snapshotIface), snapshotIface);

// ── 3. 全局组合的入口已删除 ───────────────────────────────────────────────
const indexSrc = await source('server/index.ts');
ok('/api/skills/select 路由已删除', !indexSrc.includes("'/api/skills/select'"));
ok('安装不再自动"激活"进全局组合', !/body\.activate\s*===/.test(indexSrc));
const webSkills = await source('web/src/lib/skills.ts');
ok('前端 store 不再有 select()', !/\bselect:\s*async/.test(webSkills));
ok('前端快照类型不再声明 composition', !/^\s*composition:\s*{/m.test(webSkills));
const webMarket = await source('web/src/lib/skillMarket.ts');
ok('市场安装不再发 activate', !/activate:\s*true/.test(webMarket));

// ── 4. 删除守卫按"哪个岗位钉着"判 ────────────────────────────────────────
ok(
	'删除技能前按 CARD 引用判 409',
	/pinnedSkillCards/.test(skillsSrc) && /还有岗位钉着这个技能/.test(skillsSrc),
);
await mkdir(join(sandbox, 'agents'), { recursive: true });

// ── 5. 旧全局组合的迁移 ────────────────────────────────────────────────
// refs 曾经对所有会话生效：其中默认会话（环境卡）本来就该继续拿到，所以迁而不直接删。
const migrated = await skills.migrateLegacySelectionRefs();
ok('迁移：旧 refs 搬进 environment 卡', migrated.moved.includes('legacy-skill@sha256:abcdef1234567890'), JSON.stringify(migrated.moved));
ok('迁移：旧 refs 清空', migrated.cleared === true);
const afterMigration = JSON.parse(await readFile(join(sandbox, 'skills.json'), 'utf8'));
ok('迁移后索引里不再有 refs', (afterMigration.selection?.refs ?? []).length === 0, JSON.stringify(afterMigration.selection?.refs));
const envCard = await readFile(join(sandbox, 'agents', 'environment', 'CARD.md'), 'utf8');
ok('迁移后环境卡捡到这些技能', /^skills: .*legacy-skill/m.test(envCard), envCard.slice(0, 400));
const again = await skills.migrateLegacySelectionRefs();
ok('迁移可重入（第二次什么都不做）', again.moved.length === 0 && again.cleared === false, JSON.stringify(again));

await rm(sandbox, { recursive: true, force: true });

if (failures.length) {
	process.stderr.write(`\n${failures.length} 个问题：\n`);
	for (const failure of failures) process.stderr.write(`  - ${failure}\n`);
	process.exit(1);
}
process.stdout.write(`${checks.length} 项通过：技能只从 CARD.skills 生效\n`);
