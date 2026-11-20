/**
 * 兼容 barrel：决策存储已迁到 `hub/decisions.ts`。
 *
 * 保留这个文件是为了让 `scripts/check-hub-decisions.mjs` 与任何外部 import 一行不改；
 * 新代码请直接 import `./hub/decisions.ts`。
 */
export * from './hub/decisions.ts';
