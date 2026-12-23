/**
 * mcpTimeout.selftest.ts — MCP 超时口径 + ToolRegistry 动态超时自测
 *
 * 回归点：mcp_call 以前写死 120 秒；服务配置的 timeoutMs（如 PostgreSQL 长查询
 * 设为 3600 秒）必须能传到外层保护等待，并且外层 > 服务超时（给 SDK 留收尾余量）。
 */

import {
  MCP_DEFAULT_CALL_TIMEOUT_MS,
  MCP_CALL_TIMEOUT_GRACE_MS,
  MCP_MAX_CALL_TIMEOUT_MS,
  normalizeMcpCallTimeoutMs,
  mcpGuardTimeoutMs,
  maxMcpGuardTimeoutMs,
} from './mcpTimeout'
import { ToolRegistry } from './toolRegistry'

export interface McpTimeoutCase {
  name: string
  ok: boolean
  detail?: string
}

export async function runMcpTimeoutSelfTest(): Promise<McpTimeoutCase[]> {
  const cases: McpTimeoutCase[] = []
  const add = (name: string, ok: boolean, detail?: string) => cases.push({ name, ok, ...(detail ? { detail } : {}) })

  // 1. 服务超时归一化：空/非法 → 60 秒；3600 秒原样保留；有上界
  add('空值 → 默认 60 秒', normalizeMcpCallTimeoutMs(undefined) === 60_000)
  add('空串/0/负数/NaN → 默认 60 秒',
    normalizeMcpCallTimeoutMs('') === 60_000
    && normalizeMcpCallTimeoutMs(0) === 60_000
    && normalizeMcpCallTimeoutMs(-1) === 60_000
    && normalizeMcpCallTimeoutMs('abc') === 60_000)
  add('3600 秒（3600000 毫秒）不再被 120 秒截断', normalizeMcpCallTimeoutMs(3_600_000) === 3_600_000)
  add('字符串数字可解析', normalizeMcpCallTimeoutMs('3600000') === 3_600_000)
  add('过大的值收敛到 24 小时', normalizeMcpCallTimeoutMs(999_999_999) === MCP_MAX_CALL_TIMEOUT_MS)
  add('小于 1ms 的正数至少 1ms', normalizeMcpCallTimeoutMs(0.4) === 1)

  // 2. 外层保护超时 = 服务超时 + 余量
  add('默认外层 65 秒', mcpGuardTimeoutMs(undefined) === MCP_DEFAULT_CALL_TIMEOUT_MS + MCP_CALL_TIMEOUT_GRACE_MS)
  add('3600 秒服务 → 外层 3605 秒', mcpGuardTimeoutMs(3_600_000) === 3_605_000)
  add('候选配置取最大超时（mcp_call 可能不显式带 serverId）',
    maxMcpGuardTimeoutMs([{ timeoutMs: 3_600_000 }, { timeoutMs: 60_000 }, null]) === 3_605_000)
  add('没有候选配置 → 默认 65 秒', maxMcpGuardTimeoutMs([]) === 65_000)

  // 3. ToolRegistry 真正按 getTimeoutMs 计算（而不是继续套静态 timeoutMs）
  {
    const reg = new ToolRegistry()
    let dynamicCalled = false
    reg.register({
      name: 'mcp_timeout_probe' as any,
      description: 'probe',
      timeoutMs: 15,
      getTimeoutMs: () => {
        dynamicCalled = true
        return 120
      },
      handler: async () => {
        await new Promise((resolve) => setTimeout(resolve, 40))
        return { ok: true, value: 'ok' }
      },
    })
    const r = await reg.execute('mcp_timeout_probe', {}, {})
    add('动态超时覆盖静态 timeoutMs 且长于静态值时调用成功', dynamicCalled && r.ok === true, r.error)
  }
  {
    const reg = new ToolRegistry()
    reg.register({
      name: 'mcp_timeout_probe_kill' as any,
      description: 'probe',
      getTimeoutMs: () => 20,
      handler: () => new Promise(() => { /* 永不结束，模拟卡住的下游 */ }),
    })
    const r = await reg.execute('mcp_timeout_probe_kill', {}, {})
    add('动态短超时仍会以 TOOL_TIMEOUT 收口', r.ok === false && r.code === 'TOOL_TIMEOUT' && /20ms/.test(r.error || ''), r.error)
  }

  return cases
}
