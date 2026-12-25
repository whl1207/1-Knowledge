/**
 * approval-service.ts — 一次性审批接缝（对齐 DSH ctx.approval）
 *
 * 与具体 UI 解耦：ask 通过现有 ask_user 通道让用户裁决；never 在分发前直接拒绝；
 * 无应答者 / 无 agent / 用户取消 / 审计写入失败都 fail-closed。每次请求只放行当前动作，
 * 请求与结果写入 userData/approval-audit.jsonl，便于审计而不把审批 UI 塞进模型上下文。
 */

import { app } from 'electron'
import { promises as fsp } from 'node:fs'
import { join } from 'node:path'
import { requestQuestions } from './agent-loop'

export type ApprovalPolicy = 'ask' | 'never'
export type ApprovalOutcome = 'allowed' | 'rejected' | 'cancelled' | 'unavailable'

export interface ApprovalRequest {
  agentId?: string
  tool: string
  reason: string
  title?: string
  question?: string
  policy?: ApprovalPolicy
  signal?: AbortSignal
}

export interface ApprovalResult {
  outcome: ApprovalOutcome
  requestId: string
  message?: string
}

let defaultPolicy: ApprovalPolicy = 'ask'
const agentPolicies = new Map<string, ApprovalPolicy>()
let auditFileOverride: string | null = null

function auditFile(): string {
  return auditFileOverride || join(app.getPath('userData'), 'approval-audit.jsonl')
}

export function configureApprovalAudit(file: string | null): void {
  auditFileOverride = file
}

export function setDefaultApprovalPolicy(policy: ApprovalPolicy): void {
  defaultPolicy = policy === 'never' ? 'never' : 'ask'
}

/** 会话级策略（内存覆盖；调用方可在设置页接入持久化）。传 null 清除覆盖。 */
export function setApprovalPolicy(agentId: string, policy: ApprovalPolicy | null): void {
  const id = String(agentId || '').trim()
  if (!id) return
  if (policy === null) agentPolicies.delete(id)
  else agentPolicies.set(id, policy === 'never' ? 'never' : 'ask')
}

export function getApprovalPolicy(agentId?: string): ApprovalPolicy {
  const id = String(agentId || '').trim()
  return (id && agentPolicies.get(id)) || defaultPolicy
}

async function appendAudit(event: Record<string, any>): Promise<void> {
  await fsp.appendFile(auditFile(), JSON.stringify(event) + '\n', 'utf8')
}

/**
 * 请求一次审批。只有 outcome === 'allowed' 才能执行；调用方不得把异常/超时当允许。
 * 审计写入失败时不执行：先写 asked 再分发，写 decided 失败时返回 unavailable。
 */
export async function requestApproval(req: ApprovalRequest): Promise<ApprovalResult> {
  const requestId = `apr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const agentId = String(req.agentId || '').trim()
  const policy = req.policy || getApprovalPolicy(agentId)
  const base = {
    requestId,
    agentId: agentId || undefined,
    tool: String(req.tool || ''),
    reason: String(req.reason || '').slice(0, 2000),
    policy,
  }
  try {
    await appendAudit({ ...base, type: 'approval/asked', at: new Date().toISOString() })
  } catch (e: any) {
    return { outcome: 'unavailable', requestId, message: `审批审计不可用：${e?.message || e}` }
  }

  const finish = async (outcome: ApprovalOutcome, extra: Record<string, any> = {}): Promise<ApprovalResult> => {
    try {
      await appendAudit({ ...base, type: 'approval/decided', outcome, at: new Date().toISOString(), ...extra })
    } catch (e: any) {
      return { outcome: 'unavailable', requestId, message: `审批结果审计写入失败：${e?.message || e}` }
    }
    return { outcome, requestId, ...(extra.message ? { message: String(extra.message) } : {}) }
  }

  if (req.signal?.aborted) return finish('cancelled', { message: '请求已取消' })
  if (policy === 'never') {
    return finish('rejected', { reasonCode: 'policy_never', message: '当前会话策略为 never：需要审批的操作一律拒绝' })
  }
  if (!agentId) {
    return finish('unavailable', { reasonCode: 'no_agent', message: '没有可询问的会话，fail-closed' })
  }

  const title = req.title || '需要确认的操作'
  const question = req.question || `智能体请求执行敏感操作：${req.tool}\n\n理由：${String(req.reason || '').slice(0, 600)}\n\n是否允许本次执行？（只放行这一次）`
  try {
    const answers = await requestQuestions(agentId, [{
      id: requestId,
      header: title,
      question,
      options: [
        { label: '允许执行', description: '仅本次请求，执行后策略不变' },
        { label: '拒绝', description: '本次不执行' },
      ],
    }])
    const allowed = Array.isArray(answers) && Array.isArray(answers[0]?.selected) && answers[0].selected.includes('允许执行')
    if (allowed) return finish('allowed')
    const cancelled = !Array.isArray(answers) || answers.length === 0
    return finish(cancelled ? 'cancelled' : 'rejected', { message: cancelled ? '用户未作决定' : '用户拒绝了本次操作' })
  } catch (e: any) {
    return finish('unavailable', { reasonCode: 'answerer_failed', message: `审批通道不可用：${e?.message || e}` })
  }
}
