/**
 * 把「允许 MCP」的 Agent 预设同步给主进程。
 *
 * MCP 服务在主进程，读不到渲染层 store；这里只同步 MCP 需要的最终快照
 * （systemPrompt / tools / maxSteps / provider / model），不同步 API Key 或工作区数据。
 */
import { onBeforeUnmount, onMounted, watch } from 'vue'
import { usestore } from '@/store'
import { aikmDsh } from '@/lib/aikmIpc'
import { toolsFromCapabilities } from '@/lib/agent/capabilities'
import { assembleAgentSystemPrompt } from '@/lib/agent/promptContext'
import { getSkillManager } from '@/services/agentSkills'
import { isBuiltinAgentPreset } from '@/shared/builtinAgentPresets'

export interface AgentMcpPresetSnapshot {
  id: string
  name: string
  description?: string
  systemPrompt: string
  tools: string[]
  maxSteps: number
  provider: string
  model: string
  baseUrl?: string
  sourceId?: number
  reasoningEffort?: string
  builtin?: boolean
}

export interface AgentMcpWorkspaceSnapshot {
  id: string
  name: string
  path: string
}

function buildSnapshots(): AgentMcpPresetSnapshot[] {
  const store: any = usestore()
  const skills = getSkillManager(store).getSkills().map((s: any) => ({
    name: String(s.name || ''),
    path: String(s.path || ''),
    description: String(s.description || ''),
  }))
  const out: AgentMcpPresetSnapshot[] = []
  for (const p of Array.isArray(store.agentPresets) ? store.agentPresets : []) {
    if (!p || p.mcpEnabled !== true) continue
    const tools = toolsFromCapabilities(p.capabilities || {})
    const assembled = assembleAgentSystemPrompt({
      store,
      preset: p,
      tools,
      enabledSkills: skills,
      disabledSkills: store.disabledSkills || [],
      model: p.model || undefined,
      provider: p.llmType || undefined,
      workspace: undefined,
    })
    const provider = String(p.llmType || store.AIconfig?.llm?.type || '')
    const sourceConfig: any = provider ? (store.AIconfig?.llm as any)?.[provider] : null
    const sourceId = provider === 'custom' ? Number(sourceConfig?.id) : undefined
    // 预设 JSON 里没有独立的思考强度字段时跟随全局设置；旧快照里残留的 none
    // 不能盖住用户后来在“模型”页调高的强度。
    const reasoningEffort = String(
      (p.reasoningEffort && p.reasoningEffort !== 'none' ? p.reasoningEffort : '')
      || store.AIconfig?.llm?.think
      || 'none',
    )
    out.push({
      id: String(p.id),
      name: String(p.name || p.id),
      description: Array.isArray(p.tags) && p.tags.length ? p.tags.join(' · ') : undefined,
      systemPrompt: assembled.systemPrompt,
      tools,
      // 与普通预设一致：预设未配置时回退「普通模式」的循环轮数；0 = 无上限。
      maxSteps: Math.max(0, Number(p.maxSteps ?? store.generalAgentMaxSteps) || 0),
      provider,
      model: String(p.model || sourceConfig?.model || ''),
      baseUrl: String(sourceConfig?.base_url || sourceConfig?.api_url || sourceConfig?.model_url || '') || undefined,
      sourceId: Number.isFinite(sourceId) && Number(sourceId) > 0 ? Number(sourceId) : undefined,
      reasoningEffort: ['none', 'low', 'high', 'max'].includes(
        reasoningEffort === 'medium' ? 'high' : (reasoningEffort === 'xhigh' ? 'max' : reasoningEffort),
      )
        ? (reasoningEffort === 'medium' ? 'high' : (reasoningEffort === 'xhigh' ? 'max' : reasoningEffort))
        : 'none',
      builtin: isBuiltinAgentPreset(p),
    })
  }
  return out
}

function buildWorkspaces(): AgentMcpWorkspaceSnapshot[] {
  const store: any = usestore()
  const paths = [
    ...(Array.isArray(store.roots) ? store.roots : []),
    ...(store.root ? [store.root] : []),
  ].map((p) => String(p || '').trim()).filter(Boolean)
  const seen = new Set<string>()
  return paths.filter((p) => { if (seen.has(p)) return false; seen.add(p); return true })
    .map((p) => ({
      id: p,
      name: p.split(/[\\/]/).filter(Boolean).pop() || p,
      path: p,
    }))
}

export async function syncAgentMcpPresets(options?: { allowEmpty?: boolean }): Promise<void> {
  const api: any = aikmDsh?.agentPresets
  if (!api?.sync) return
  const store: any = usestore()
  const presets = buildSnapshots()
  const workspaces = buildWorkspaces()
  const settings = {
    // 与普通 Agent 共用「设置 → 通用 → 其他 → 安全策略」；
    // MCP 默认仍 fail-closed，只有这里同步到 trusted 才放开 shell。
    sandboxMode: store.pythonSandbox || (store.TrustedPython ? 'trusted' : 'workspace'),
    generalMaxSteps: Math.max(0, Number(store.generalAgentMaxSteps) || 0),
  }
  // 启动早期 store 可能还没加载完：完全空（既没有允许 MCP 的预设，也没有工作区）
  // 时不要清掉主进程上一次的有效快照；用户明确关闭最后一个预设时由设置页传 allowEmpty=true。
  if (!presets.length && !workspaces.length && settings.sandboxMode === 'workspace' && options?.allowEmpty !== true) return
  try {
    await api.sync({ presets, workspaces, settings })
  } catch (e) {
    console.warn('[agent-mcp] 同步预设失败:', e)
  }
}

export function useAgentPresetMcpSync(options?: { allowEmpty?: boolean }): void {
  let timer: ReturnType<typeof setTimeout> | null = null
  const schedule = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => { timer = null; void syncAgentMcpPresets({ allowEmpty: options?.allowEmpty === true }) }, 400)
  }
  watch(
    () => [
      usestore().agentPresets,
      usestore().pythonSandbox,
      usestore().TrustedPython,
      usestore().generalAgentMaxSteps,
      usestore().AIconfig?.llm?.think,
    ],
    schedule,
    { deep: true },
  )
  onMounted(schedule)
  onBeforeUnmount(() => {
    if (timer) clearTimeout(timer)
    timer = null
  })
}
