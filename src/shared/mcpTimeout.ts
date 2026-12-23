/**
 * mcpTimeout.ts — MCP 单次调用超时的统一口径（主进程 / 渲染进程共用）
 *
 * 一次 MCP 工具调用有两层等待上限：
 *  1. MCP SDK 按服务配置 `timeoutMs` 等待（未配置 = 60 秒），到点后返回可读错误；
 *  2. 外层执行器（Agent 的 mcp_call / 工作流的 mcpManager）的保护性等待。
 *
 * 外层只是兜底，必须比服务配置略大：先让第 1 层正常报错，外层不能抢先把
 * 配置好的长时间调用砍掉。以前 mcp_call 写死 120 秒、工作流写死 120 秒且引用
 * 服务时还丢了 timeoutMs，导致服务页把超时调到 3600 秒也不生效。
 */

/** 服务未配置 timeoutMs 时，MCP 单次调用的默认等待上限 */
export const MCP_DEFAULT_CALL_TIMEOUT_MS = 60_000

/** 外层保护性等待给 MCP SDK 留的收尾余量（让 SDK 先报出可操作的超时错误） */
export const MCP_CALL_TIMEOUT_GRACE_MS = 5_000

/** 单次调用上限：与 JS setTimeout 的安全范围相比留足余量，正常场景可配到 24 小时 */
export const MCP_MAX_CALL_TIMEOUT_MS = 24 * 60 * 60 * 1000

/** 归一化服务配置的 timeoutMs（毫秒）：空/非法 → 默认 60 秒；过大 → 24 小时；最小 1 毫秒 */
export function normalizeMcpCallTimeoutMs(value: unknown): number {
  if (value === null || value === undefined || value === '') return MCP_DEFAULT_CALL_TIMEOUT_MS
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return MCP_DEFAULT_CALL_TIMEOUT_MS
  return Math.min(MCP_MAX_CALL_TIMEOUT_MS, Math.max(1, Math.round(n)))
}

/**
 * 外层保护性等待 = 服务超时 + 收尾余量。
 * 传入的不是数字（例如空）时按默认 60 秒 + 余量。
 */
export function mcpGuardTimeoutMs(value: unknown): number {
  return normalizeMcpCallTimeoutMs(value) + MCP_CALL_TIMEOUT_GRACE_MS
}

/**
 * 多个候选配置中取最大的 timeoutMs 作为外层保护上限。
 * mcp_call 可能省略 serverId / 由运行时按名称匹配服务；上游用候选最大值，
 * 具体服务仍由 mcpService 按它自己的 timeoutMs 执行更严格的超时。
 * 字符串（JSON 配置）和非对象项被忽略。
 */
export function maxMcpGuardTimeoutMs(configs: readonly unknown[]): number {
  let timeout = MCP_DEFAULT_CALL_TIMEOUT_MS
  for (const cfg of configs) {
    if (!cfg || typeof cfg !== 'object') continue
    const raw = (cfg as { timeoutMs?: unknown }).timeoutMs
    if (raw === null || raw === undefined || raw === '') continue
    const n = Number(raw)
    if (!Number.isFinite(n) || n <= 0) continue
    timeout = Math.max(timeout, Math.min(MCP_MAX_CALL_TIMEOUT_MS, Math.round(n)))
  }
  return timeout + MCP_CALL_TIMEOUT_GRACE_MS
}
