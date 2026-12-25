/** 渲染层访问主进程 Computer Use 状态/管理接口。 */
import { aikmIpc, aikmIpcAvailable } from '@/lib/aikmIpc'

export interface CuaGrant { appId: string; appName: string; decision: 'allow' | 'deny'; scope: 'session' | 'always'; at: number }
export interface CuaRecent { at: number; method: string; appId?: string; appName?: string; windowId?: string; ok: boolean; detail?: string }
export interface CuaState {
  available: boolean
  rootId: string
  capabilities: any
  error?: string
  paused: boolean
  /** DSH-style preference: model may request system input (does not grant it directly). */
  systemInputAllowed: boolean
  /** Whether the live session has already approved real system input. */
  systemInputApproved: boolean
  grants: CuaGrant[]
  activeApps: Array<{ appId: string; appName: string; lastAt: number; running: boolean }>
  recent: CuaRecent[]
}

async function call(method: string, payload?: any): Promise<any> {
  if (!aikmIpcAvailable()) throw new Error('IPC 不可用（请在 Electron 中运行）')
  const res: any = await aikmIpc.invoke(method, payload)
  if (res && typeof res === 'object' && 'ok' in res) {
    if (!res.ok) throw new Error(String(res?.error?.message || method))
    return res.data
  }
  return res
}

export const emptyCuaState = (rootId = ''): CuaState => ({ available: false, rootId, capabilities: null, paused: false, systemInputAllowed: true, systemInputApproved: false, grants: [], activeApps: [], recent: [] })
export const getCuaState = (rootId: string) => call('cua:state', { rootId }) as Promise<CuaState>
export const revokeCuaApp = (rootId: string, appId: string) => call('cua:revokeApp', { rootId, appId }) as Promise<CuaState>
export const setCuaSystemInput = (allowed: boolean) => call('cua:setSystemInput', { allowed }) as Promise<{ systemInputAllowed: boolean }>
export const setCuaPaused = (rootId: string, paused: boolean) => call(paused ? 'cua:pause' : 'cua:resume', { rootId })
