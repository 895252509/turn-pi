/**
 * Turn Pi 自己的版本号：唯一真相是仓库根的 `package.json`。
 *
 * 为什么单独一个文件：`/api/health` 的 `appVersion`（`server/index.ts`）和 MCP 客户端
 * 对外报的 client 版本（`server/mcp.ts`）以前各存一份，发版改一处、另一处永远停在旧值
 * （清单 #20）。放这里之后两边 import 同一个常量，读不到就是 `null`（未知），不猜。
 */

import { readFileSync } from 'node:fs';
import { PACKAGE_JSON } from './paths.ts';

/** 直接读 `package.json` 的 `version`；文件缺失 / 坏掉 / 没有 version → `null`。 */
export function readAppVersion(): string | null {
	try {
		const raw = readFileSync(PACKAGE_JSON, 'utf8');
		const version = (JSON.parse(raw) as { version?: unknown }).version;
		return typeof version === 'string' && version ? version : null;
	} catch {
		return null;
	}
}

/** 进程启动时读一次：`/api/health` 与 MCP 客户端名字共用同一次读取。 */
export const APP_VERSION = readAppVersion();
