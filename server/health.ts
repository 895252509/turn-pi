/**
 * `/api/health` 的响应体：唯一计算点（清单 #18）。
 *
 * 为什么单独一层：路由里就地拼一个对象，测试就只能靠「起一个服务 + curl」，
 * 而「health 里到底有没有能证明新代码在跑的字段」恰恰是该被回归守住的。
 *
 * 字段分两半：
 *  - 探活用的旧字段（`ok` / `port` / `appVersion` / `piVersion` / `workspaces` / `worktrees`）一个不动；
 *  - 清单 #18 补的那一半：`startedAt` + `pid`（判「进程换过没有」）、`code`（判「跑的是哪份代码」）。
 *    合并了 + health 200 不再足以冒充「新代码在跑」：commit 对不上、或 `startedAt` 早于合并时刻，
 *    就说明进程还是旧的（K10 的现场表现就是这样）。
 *
 * 版本号补的两项：`appVersionRoot`（从哪个仓库根读的）/ `appVersionError`（读不到时列出试过的根）。
 * 容器里 `REPO_ROOT` 可能是镜像烘死的副本，只报版本号不报来源就等于不报——「0.2.0 从哪来的」
 * 正是这次要能直接回答的问题。
 */
import { APP_VERSION_INFO } from './app-version.ts';
import { CODE_IDENTITY, PROCESS_PID, STARTED_AT, type CodeIdentity } from './app-identity.ts';

/** 端口 / 版本这些由调用方给（它们不是身份的一部分），身份三项默认取本进程的启动时读数。 */
export interface HealthInput {
	port: number;
	appVersion: string | null;
	piVersion: string | null;
	workspaces: number;
	worktrees: number;
	/** 测试可覆盖；缺省 = 本进程的真实启动时刻。 */
	startedAt?: number;
	pid?: number;
	code?: CodeIdentity;
	/** 版本号是从哪个仓库根读的；缺省 = 本进程启动时的解析结果。 */
	appVersionRoot?: string | null;
	/** 版本读不到时的原因；缺省 = 本进程启动时的解析结果。 */
	appVersionError?: string;
}

export interface HealthPayload {
	ok: true;
	port: number;
	/** 版本号；读不到就是 `null`（不猜、不回落成 'unknown'）。 */
	appVersion: string | null;
	/** 版本号是从哪个仓库根读的；读不到就是 `null`。 */
	appVersionRoot: string | null;
	/** 版本读不到时给出原因（含试过的根）；读到了就不出现。 */
	appVersionError?: string;
	piVersion: string | null;
	workspaces: number;
	worktrees: number;
	/** 进程启动的墙钟时刻（毫秒）。 */
	startedAt: number;
	/** 本进程 pid：与 `ps -o lstart -p <pid>` 对账用。 */
	pid: number;
	/** 启动时读到的代码身份；读不到时 `commit` 是 `null` 且带 `error`（不猜）。 */
	code: CodeIdentity;
}

export function healthPayload(input: HealthInput): HealthPayload {
	const appVersionRoot = input.appVersionRoot === undefined ? APP_VERSION_INFO.root : input.appVersionRoot;
	const appVersionError = input.appVersionError ?? APP_VERSION_INFO.error;
	return {
		ok: true,
		port: input.port,
		appVersion: input.appVersion,
		appVersionRoot,
		// 读到了就不带 error（与 `code.error` 同一条口径：没测到才开口）。
		...(input.appVersion === null && appVersionError ? { appVersionError } : {}),
		piVersion: input.piVersion,
		workspaces: input.workspaces,
		worktrees: input.worktrees,
		startedAt: input.startedAt ?? STARTED_AT,
		pid: input.pid ?? PROCESS_PID,
		code: input.code ?? CODE_IDENTITY,
	};
}
