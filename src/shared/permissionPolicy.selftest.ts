import {
  PERMISSION_PRESETS,
  applySelectionToConfig,
  defaultSelectionFromGlobal,
  normalizeSandboxMode,
  presetOf,
  resolveChatPermission,
  selectionOfPreset,
  toLegacySandboxMode,
} from './permissionPolicy'

export interface PermissionPolicyCase { name: string; ok: boolean; detail?: string }

export async function runPermissionPolicySelfTest(): Promise<PermissionPolicyCase[]> {
  const out: PermissionPolicyCase[] = []
  const add = (name: string, ok: boolean, detail = '') => out.push({ name, ok, ...(detail ? { detail } : {}) })
  add('三档预设各自捆绑 sandbox + approval', PERMISSION_PRESETS.length === 3
    && selectionOfPreset('read-only')?.approvalPolicy === 'ask'
    && selectionOfPreset('workspace-write')?.sandboxMode === 'workspace-write' && selectionOfPreset('workspace-write')?.approvalPolicy === 'ask'
    && selectionOfPreset('danger-full-access')?.approvalPolicy === 'never')
  add('旧三态别名归一化', normalizeSandboxMode('safe') === 'read-only'
    && normalizeSandboxMode('workspace') === 'workspace-write'
    && normalizeSandboxMode('trusted') === 'danger-full-access'
    && normalizeSandboxMode('garbage') === 'read-only')
  add('旧三态边界转换保持兼容', toLegacySandboxMode('read-only') === 'safe'
    && toLegacySandboxMode('workspace-write') === 'workspace'
    && toLegacySandboxMode('danger-full-access') === 'trusted')
  add('全局 safe/workspace/trusted 推导默认预设', defaultSelectionFromGlobal('safe').preset === 'read-only'
    && defaultSelectionFromGlobal('workspace').preset === 'workspace-write'
    && defaultSelectionFromGlobal('trusted').preset === 'danger-full-access')
  add('不在预设表的组合显示 custom 且不被当成可选预设', presetOf('read-only', 'never') === 'custom'
    && presetOf('workspace-write', 'never') === 'custom'
    && selectionOfPreset('custom') === null)
  add('聊天自己的 pin 优先于全局默认', resolveChatPermission({ permissionPreset: 'danger-full-access', sandboxMode: 'danger-full-access', approvalPolicy: 'never' }, 'safe').preset === 'danger-full-access')
  add('旧聊天无快照时从全局派生', resolveChatPermission({}, 'trusted').preset === 'danger-full-access')
  add('只改一个 knob 时可得到 custom 生效值', (() => {
    const r = resolveChatPermission({ sandboxMode: 'read-only', approvalPolicy: 'never' }, 'workspace')
    return r.preset === 'custom' && r.sandboxMode === 'read-only' && r.approvalPolicy === 'never'
  })())
  const saved = applySelectionToConfig({ llmType: 'ollama', model: 'm' }, selectionOfPreset('workspace-write')!)
  add('选择预设写回聊天配置且保留其它配置', saved.llmType === 'ollama' && saved.model === 'm'
    && saved.permissionPreset === 'workspace-write' && saved.sandboxMode === 'workspace-write' && saved.approvalPolicy === 'ask')
  return out
}
