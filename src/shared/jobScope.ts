/**
 * jobScope.ts — 后台任务与当前聊天的归属判断（主进程 / 渲染进程共用纯逻辑）
 *
 * 背景：job-registry 是全应用单例，任务可能来自多个聊天。主页右侧栏 / 顶栏
 * 若不过滤，A 会话的后台命令会跳进 B 会话的面板；job/start 广播还会把 B 的
 * 面板自动弹开。
 *
 * 归属口径（任一命中即属于该聊天）：
 *  1. `job.chatId === scope.chatId`：工具执行时从 ToolExecutionContext.chatId 写入的
 *     精确聊天 id（含父 Agent 启动的后台子代理 job）；
 *  2. `job.owner` 在 `scope.ownerIds` 中：兼容旧任务没有 chatId、以及 owner 使用
 *     agent id（= chat.agentSessionId）的 shell/subagent 任务；
 *  3. `ownerIds` 还可以由调用方显式放入 swarm 等跨 agent 的归属键（例如当前集群
 *     会话正在使用 `owner='swarm'`）。
 * 不使用“id 模糊包含”、标题、时间或当前活跃任务等启发式：宁可少显示，不串会话。
 */

export interface ScopedJobLike {
  owner?: unknown
  chatId?: unknown
}

export interface ChatJobScope {
  chatId?: unknown
  ownerIds?: readonly unknown[]
}

/** 一条后台任务是否属于该聊天 */
export function jobMatchesChat(job: ScopedJobLike | null | undefined, scope: ChatJobScope | null | undefined): boolean {
  if (!job || !scope) return false
  const cid = String(scope.chatId || '')
  const jobChatId = String(job.chatId || '')
  if (cid && jobChatId && jobChatId === cid) return true
  const owner = String(job.owner || '')
  if (!owner) return false
  return (scope.ownerIds || []).some((id) => String(id || '') === owner)
}

/** 只保留属于该聊天的任务（保持原数组顺序；返回新数组，不改入参） */
export function filterJobsForChat<T extends ScopedJobLike>(jobs: readonly T[] | null | undefined, scope: ChatJobScope | null | undefined): T[] {
  return (Array.isArray(jobs) ? jobs : []).filter((job) => jobMatchesChat(job, scope))
}

/**
 * 从当前聊天推导可用的 owner 归属键：
 *  - chat.agentSessionId：本会话启动的 agent，其 shell/subagent job.owner 即此 id；
 *  - 显式 extraOwner（例如集群任务正在跑时传 `swarm`）。
 */
export function chatJobOwnerIds(chat: { agentSessionId?: unknown } | null | undefined, extraOwners: readonly unknown[] = []): string[] {
  const out: string[] = []
  const add = (value: unknown) => {
    const s = String(value || '')
    if (s && !out.includes(s)) out.push(s)
  }
  add(chat?.agentSessionId)
  for (const id of extraOwners) add(id)
  return out
}
