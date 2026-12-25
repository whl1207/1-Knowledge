/**
 * sandbox-policy.ts — 统一的每次调用沙箱策略解析与真实 enforcement 报告
 *
 * 决策层只回答「本次调用被允许改哪些文件效果」；事实层由具体执行后端报告它到底强制了什么。
 * 目前尚未接 OS 级后端，因此报告必须如实写 app-path-policy / python-interpreter-guard /
 * direct-shell / unrestricted，不能把配置意图写成 full。
 */

import fs from 'node:fs'
import path from 'node:path'
import {
  normalizeSandboxMode,
  toLegacySandboxMode,
  type ApprovalPolicy,
  type LegacySandboxMode,
  type SandboxMode,
  type SandboxModeInput,
} from '@/shared/permissionPolicy'

export type { SandboxMode, SandboxModeInput, ApprovalPolicy }

export type EnforcementLevel = 'full' | 'partial' | 'none'
export type GovernedEffect = 'file-tool-write' | 'command-exec' | 'python-exec'
export type PolicySource = 'explicit' | 'execution-grant' | 'session' | 'deployment-default'

export interface ExecutionGrant {
  tool: string
  requestId?: string
  expires?: string
}

export interface SandboxPolicy {
  /** 唯一 canonical 模式（旧 safe/workspace/trusted 已在入口归一化） */
  mode: SandboxMode
  /** 兼容旧 python-service / 旧门控的别名，仅边界转换 */
  legacyMode: LegacySandboxMode
  workspaceRoot: string | null
  /** workspace-write 下实际可写的物理目录（工作区 + 额外授权根） */
  writableRoots: string[]
  source: PolicySource
  grant?: ExecutionGrant
}

export interface EnforcementReport {
  requestedMode: SandboxMode
  effectiveMode: SandboxMode
  backend: string
  backendAvailable: boolean
  enforcement: EnforcementLevel
  /** 本报告实际覆盖的调用范围：this-call / file-tools / python-runtime */
  scope: 'this-call' | 'file-tools' | 'python-runtime'
  governedEffects: GovernedEffect[]
  writableRoots: string[]
  limitations: string[]
  source: PolicySource
  reason?: string
}

/**
 * 解析一次调用策略。未知/缺省一律 fail-closed 到 read-only。
 * 顺序由调用方完成（显式/执行令牌/会话/部署默认），这里只接受已选出的原始值并归一化。
 */
export function resolvePolicy(
  scope: unknown,
  opts?: {
    workspaceRoot?: string | null
    additionalWritableRoots?: string[]
    source?: PolicySource
    grant?: ExecutionGrant
  },
): SandboxPolicy {
  const mode = normalizeSandboxMode(scope as SandboxModeInput, 'read-only')
  const root = opts?.workspaceRoot && String(opts.workspaceRoot).trim()
    ? path.resolve(String(opts.workspaceRoot))
    : null
  const extra = mode === 'workspace-write'
    ? (opts?.additionalWritableRoots || []).filter((x) => typeof x === 'string' && x.trim()).map((x) => path.resolve(x))
    : []
  return {
    mode,
    legacyMode: toLegacySandboxMode(mode),
    workspaceRoot: root,
    writableRoots: mode === 'workspace-write' && root ? [...new Set([root, ...extra])] : [],
    source: opts?.source || (opts?.grant ? 'execution-grant' : 'session'),
    ...(opts?.grant ? { grant: opts.grant } : {}),
  }
}

/** shell 是最高危执行面：只有 danger-full-access 可直接放行（其它需要一次性审批）。 */
export function isShellAllowed(policy: SandboxPolicy): boolean {
  return policy.mode === 'danger-full-access'
}

function canonicalPathForCheck(input: string): string {
  const abs = path.resolve(input)
  try { return fs.realpathSync.native(abs) } catch { /* 目标可能尚不存在 */ }
  // 对创建文件：向上找到最近的已存在祖先做 realpath，再接回剩余路径，防 symlink/junction 逃逸。
  let cur = abs
  const tail: string[] = []
  for (;;) {
    const parent = path.dirname(cur)
    if (parent === cur) break
    tail.unshift(path.basename(cur))
    cur = parent
    try {
      const real = fs.realpathSync.native(cur)
      return path.join(real, ...tail)
    } catch { /* 继续向上 */ }
  }
  return abs
}

function inside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel))
}

/** 判断目标是否在策略允许写的目录内（做 realpath 归一化，Windows 大小写不敏感交给 path.relative）。 */
export function checkWritablePath(policy: SandboxPolicy, target: string): { ok: boolean; target: string; root?: string; reason?: string } {
  const abs = canonicalPathForCheck(target)
  if (policy.mode === 'danger-full-access') return { ok: true, target: abs }
  if (policy.mode === 'read-only') return { ok: false, target: abs, reason: '当前权限为只读（read-only）' }
  if (!policy.writableRoots.length) {
    return { ok: false, target: abs, reason: '当前权限为工作区写入，但此会话未选择工作区：请先选择工作区，或在输入区切换为完全访问' }
  }
  for (const root of policy.writableRoots) {
    const realRoot = canonicalPathForCheck(root)
    if (inside(realRoot, abs)) return { ok: true, target: abs, root }
  }
  return { ok: false, target: abs, reason: `目标不在可写工作区内：${abs}（可写根：${policy.writableRoots.join('；')}）` }
}

/** 统一构造报告：enforcement 只能由后端事实传入，禁止再从 mode 猜 full。 */
export function makeEnforcementReport(
  policy: SandboxPolicy,
  facts: Pick<EnforcementReport, 'backend' | 'enforcement' | 'scope' | 'governedEffects' | 'limitations'> & { backendAvailable?: boolean; reason?: string },
): EnforcementReport {
  return {
    requestedMode: policy.mode,
    effectiveMode: policy.mode,
    backend: facts.backend,
    backendAvailable: facts.backendAvailable !== false,
    enforcement: facts.enforcement,
    scope: facts.scope,
    governedEffects: [...facts.governedEffects],
    writableRoots: [...policy.writableRoots],
    limitations: [...facts.limitations],
    source: policy.source,
    ...(facts.reason ? { reason: facts.reason } : {}),
  }
}

/** 内置文件工具：由工具代码本身在写盘前做路径围栏；只对这一个文件调用负责，不是 OS 级隔离。 */
export function fileToolEnforcementReport(policy: SandboxPolicy): EnforcementReport {
  if (policy.mode === 'danger-full-access') {
    return makeEnforcementReport(policy, {
      backend: 'unrestricted', enforcement: 'none', scope: 'this-call', governedEffects: ['file-tool-write'],
      limitations: ['当前为完全访问：内置文件工具不做路径限制，也不提供 OS 级隔离'],
    })
  }
  return makeEnforcementReport(policy, {
    backend: 'app-path-policy', enforcement: 'partial', scope: 'this-call', governedEffects: ['file-tool-write'],
    limitations: ['由 AI-KM 内置文件工具在写盘前拒绝越界路径，仅覆盖本次工具调用', '不是操作系统沙箱：不约束 shell / Python / MCP 本地进程 / 插件自行读写'],
  })
}

/** 当前 shell 真实后端：没有 OS 包装时直接运行，必须诚实报告 none。 */
export function shellEnforcementReport(policy: SandboxPolicy): EnforcementReport {
  return makeEnforcementReport(policy, {
    backend: 'direct-shell', enforcement: 'none', scope: 'this-call', governedEffects: ['command-exec'],
    limitations: ['当前尚未接入 OS 级 shell 沙箱：命令以 AI-KM 进程权限直接运行', policy.mode === 'danger-full-access' ? '完全访问模式不做文件/命令限制' : '非完全访问模式默认拒绝直接执行，仅在一次性审批后放行'],
  })
}

/** PTC 程序容器：node:vm 不是安全边界；程序内每个 tools.* 调用各自返回其执行面报告。 */
export function ptcEnforcementReport(policy: SandboxPolicy): EnforcementReport {
  return makeEnforcementReport(policy, {
    backend: 'ptc-node-vm', enforcement: 'none', scope: 'this-call', governedEffects: ['command-exec'],
    limitations: [
      'run_code 的 node:vm 只用于执行编排，不是安全沙箱；文件/命令效果由本次程序内各 tools.* 子调用的策略分别约束',
      policy.mode === 'danger-full-access'
        ? (policy.source === 'execution-grant' ? '本次程序持有一次性执行级授权：仅本次程序及其嵌套工具调用沿用，结束后失效' : '当前为完全访问：嵌套工具不做额外限制')
        : '未获批提权时，write_file/shell 等嵌套工具仍按当前会话权限策略逐次拒绝或询问',
    ],
  })
}

/** Python 现有解释器级校验/钩子的真实定位：最多 partial，且明确不是内核强制隔离。 */
export function pythonEnforcementReport(policy: SandboxPolicy): EnforcementReport {
  if (policy.mode === 'danger-full-access') {
    return makeEnforcementReport(policy, {
      backend: 'python-direct', enforcement: 'none', scope: 'python-runtime', governedEffects: ['python-exec', 'file-tool-write'],
      limitations: ['完全访问模式不启用 Python 沙箱钩子，也不是 OS 级隔离'],
    })
  }
  return makeEnforcementReport(policy, {
    backend: 'python-interpreter-guard', enforcement: 'partial', scope: 'python-runtime', governedEffects: ['python-exec'],
    limitations: [
      '仅静态代码校验与 Python 解释器层 sitecustomize 钩子，不是内核/系统级隔离，可被原生扩展、子进程或绕过钩子的调用逃逸',
      '不约束 shell / MCP 本地进程 / 插件自行读写',
      policy.mode === 'read-only' ? '只读模式下按现有 Python 校验规则限制写入/网络' : '工作区模式下允许代码访问网络与工作区写入，由解释器钩子尽力限制',
    ],
  })
}
