/**
 * Turn Pi 自己的版本号：唯一真相是**真正在跑的那份代码**的仓库根 `package.json`。
 *
 * 为什么单独一个文件：`/api/health` 的 `appVersion`（`server/index.ts`）和 MCP 客户端
 * 对外报的 client 版本（`server/mcp.ts`）以前各存一份，发版改一处、另一处永远停在旧值
 * （清单 #20）。放这里之后两边 import 同一个常量。
 *
 * 为什么根不能直接 `REPO_ROOT`：容器里 compose 只挂 `server/`，`/app/package.json` 是镜像里
 * 烘死的副本（同名 `turn-pi`、版本停在构建时刻）。根由 `server/repo-root.ts` 按顺序解析
 * （env → mountinfo 反推的物理来源 → REPO_ROOT → cwd），与代码身份共用同一份顺序。
 * 读不到就是 `null`（未知），不猜、不回落成 `"unknown"` / `"0.0.0"` / 空串。
 */

import { resolveRepoRoot, type RepoRootResolution } from './repo-root.ts';

/**
 * 读一次版本与「从哪个根读的」。
 * 全失败时 `version` / `root` 都是 `null`，`error` 里列出试过的根（`/api/health` 直接报出去）。
 * 传数组 = 按该顺序试（回归与单根场景用）；不传 = 用 `repo-root.ts` 的默认候选链。
 */
export function readAppVersionInfo(roots?: string[]): RepoRootResolution {
	return resolveRepoRoot(roots);
}

/** 只取版本号（兼容旧口径）；文件缺失 / 坏掉 / 没有 version / 包名不是 turn-pi → `null`。 */
export function readAppVersion(roots?: string[]): string | null {
	return readAppVersionInfo(roots).version;
}

/** 进程启动时读一次：`/api/health` 与 MCP 客户端名字共用同一次读取。 */
export const APP_VERSION_INFO = readAppVersionInfo();
export const APP_VERSION = APP_VERSION_INFO.version;
/** 版本号是从哪个仓库根读的（`null` = 没读到）；health 里报出去，排查时不用猜。 */
export const APP_VERSION_ROOT = APP_VERSION_INFO.root;
