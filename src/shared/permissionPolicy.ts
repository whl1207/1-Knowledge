/**
 * permissionPolicy.ts — 会话权限预设（渲染层与主进程共用的纯逻辑）
 *
 * 对齐 DSH 的 permission-presets：一个选择器同时决定「文件效果沙箱模式」和「审批策略」，
 * 两者仍各自保存/执行；不在预设表内的组合显示为 custom（只读派生，不能直接选）。
 * 旧的 safe/workspace/trusted 只作为兼容别名，进入策略解析时统一归一化。
 */

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type LegacySandboxMode = 'safe' | 'workspace' | 'trusted'
export type SandboxModeInput = SandboxMode | LegacySandboxMode | string | null | undefined
export type ApprovalPolicy = 'ask' | 'never'
export type PermissionPresetId = SandboxMode | 'custom'

export interface PermissionSelection {
  preset: PermissionPresetId
  sandboxMode: SandboxMode
  approvalPolicy: ApprovalPolicy
}

export interface PermissionPresetSpec {
  id: SandboxMode
  sandbox: SandboxMode
  approval: ApprovalPolicy
  labelZh: string
  labelEn: string
  descriptionZh: string
  descriptionEn: string
  icon: string
}

/** 默认提供三档；与 DSH 一样，每个预设只是把 sandbox + approval 两个 knob 捆在一起。 */
export const PERMISSION_PRESETS: readonly PermissionPresetSpec[] = [
  {
    id: 'read-only', sandbox: 'read-only', approval: 'ask',
    labelZh: '只读', labelEn: 'Read only', icon: 'fa-eye',
    descriptionZh: '不改文件、不执行命令；需要更宽权限的操作必须逐次向用户申请。',
    descriptionEn: 'No file changes or commands; wider retries require approval.',
  },
  {
    id: 'workspace-write', sandbox: 'workspace-write', approval: 'ask',
    labelZh: '工作区写入', labelEn: 'Workspace write', icon: 'fa-pencil-square-o',
    descriptionZh: '可在当前工作区内读写与运行受限代码；越界或提权操作需要逐次确认。',
    descriptionEn: 'Write inside the workspace and permitted temp areas; wider retries require approval.',
  },
  {
    id: 'danger-full-access', sandbox: 'danger-full-access', approval: 'never',
    labelZh: '完全访问', labelEn: 'Full access', icon: 'fa-unlock',
    descriptionZh: '不限制文件与命令，且自动拒绝需要审批的操作（无人值守语义）；请只在可信任务中使用。',
    descriptionEn: 'Full access without approval prompts; use only for trusted tasks.',
  },
] as const

export function normalizeSandboxMode(value: SandboxModeInput, fallback: SandboxMode = 'read-only'): SandboxMode {
  switch (String(value || '')) {
    case 'read-only':
    case 'safe':
      return 'read-only'
    case 'workspace-write':
    case 'workspace':
      return 'workspace-write'
    case 'danger-full-access':
    case 'trusted':
      return 'danger-full-access'
    default:
      return fallback
  }
}

/** 旧 python-service / 旧工具门控仍吃 safe/workspace/trusted；只在边界转换。 */
export function toLegacySandboxMode(value: SandboxModeInput): LegacySandboxMode {
  const mode = normalizeSandboxMode(value)
  return mode === 'read-only' ? 'safe' : mode === 'workspace-write' ? 'workspace' : 'trusted'
}

export function presetOf(sandbox: SandboxModeInput, approval: ApprovalPolicy | string | undefined): PermissionPresetId {
  const mode = normalizeSandboxMode(sandbox)
  const policy: ApprovalPolicy = approval === 'never' ? 'never' : 'ask'
  const hit = PERMISSION_PRESETS.find((p) => p.sandbox === mode && p.approval === policy)
  return hit ? hit.id : 'custom'
}

export function selectionOfPreset(id: string | undefined): PermissionSelection | null {
  const hit = PERMISSION_PRESETS.find((p) => p.id === id)
  return hit ? { preset: hit.id, sandboxMode: hit.sandbox, approvalPolicy: hit.approval } : null
}

/** 由全局旧三档生成默认预设：safe→只读、workspace→工作区写入、trusted→完全访问。 */
export function defaultSelectionFromGlobal(globalSandbox?: SandboxModeInput): PermissionSelection {
  const mode = normalizeSandboxMode(globalSandbox, 'workspace-write')
  const preset = mode === 'danger-full-access' ? 'danger-full-access' : mode
  return selectionOfPreset(preset) || { preset: 'workspace-write', sandboxMode: 'workspace-write', approvalPolicy: 'ask' }
}

/**
 * 一个聊天的生效权限：
 * 1. 聊天自己的选择（permissionPreset / sandboxMode / approvalPolicy）优先，切全局不影响旧聊天；
 * 2. 旧聊天没有快照 → 从部署全局值派生一个默认（调用方可在首次使用时写回聊天完成 pin）；
 * 3. 手工/旧存档只给了其中一个 knob → 保留该值，另一个用默认，匹配不到预设即 custom。
 */
export function resolveChatPermission(config: any, globalSandbox?: SandboxModeInput): PermissionSelection {
  const cfg = config && typeof config === 'object' ? config : {}
  const fromPreset = selectionOfPreset(String(cfg.permissionPreset || ''))
  if (fromPreset && !cfg.sandboxMode && !cfg.approvalPolicy) return fromPreset
  const def = defaultSelectionFromGlobal(globalSandbox)
  const sandboxMode = normalizeSandboxMode(cfg.sandboxMode ?? fromPreset?.sandboxMode ?? def.sandboxMode, def.sandboxMode)
  const approvalPolicy: ApprovalPolicy = (cfg.approvalPolicy ?? fromPreset?.approvalPolicy ?? def.approvalPolicy) === 'never' ? 'never' : 'ask'
  return { preset: presetOf(sandboxMode, approvalPolicy), sandboxMode, approvalPolicy }
}

/** 把权限选择写进聊天配置（纯函数，返回新对象）。 */
export function applySelectionToConfig(config: any, selection: PermissionSelection): any {
  return {
    ...(config && typeof config === 'object' ? config : {}),
    permissionPreset: selection.preset,
    sandboxMode: selection.sandboxMode,
    approvalPolicy: selection.approvalPolicy,
  }
}

export function presetMeta(id: PermissionPresetId): { labelZh: string; labelEn: string; icon: string; descriptionZh: string; descriptionEn: string } {
  const hit = PERMISSION_PRESETS.find((p) => p.id === id)
  if (hit) return hit
  return {
    labelZh: '自定义权限', labelEn: 'Custom', icon: 'fa-sliders',
    descriptionZh: '当前权限组合不在预设表中，可切换到任一预设。',
    descriptionEn: 'This sandbox/approval combination is not a named preset; pick a preset to switch.',
  }
}
