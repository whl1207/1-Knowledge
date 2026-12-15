/**
 * projectionProtocol.ts — 轻量 Host/Client 投影协议（纯函数，可自测）。
 *
 * 目标：客户端只接收“自上次版本以来变化的 unit”，而不是每 500ms 重传整份步骤。
 * 对齐 DSH session projection 的 asOfSeq + changed values 思路，但不绑定 Electron。
 */

export interface ProjectionUnit {
  id: string
  /** Host 侧单调递增版本，用于增量过滤；不进入聊天存档 */
  _rev?: number
  [key: string]: any
}

export interface ProjectionSnapshot {
  asOfSeq: number
  status?: string
  units?: ProjectionUnit[]
  plan?: string | null
  todos?: any[]
  goal?: any
}

export interface ProjectionDelta {
  asOfSeq: number
  status?: string
  /** 仅包含发生变化的 unit；没有变化时为空 */
  changed: ProjectionUnit[]
  /** 被移除的 unit id */
  removed: string[]
  plan?: string | null
  hasPlan?: boolean
  todos?: any[]
  hasTodos?: boolean
  goal?: any
  hasGoal?: boolean
}

export function projectionUnitEquals(a: ProjectionUnit | undefined, b: ProjectionUnit | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const aKey = Object.keys(a).filter((k) => k !== '_rev')
  const bKey = Object.keys(b).filter((k) => k !== '_rev')
  if (aKey.length !== bKey.length) return false
  for (const k of aKey) {
    if (k === 'result' || k === 'args') {
      if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) return false
    } else if (a[k] !== b[k]) {
      // objects (例如 error / preview) 按稳定 JSON 比较
      if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) return false
    }
  }
  return true
}

/**
 * 对比前后快照，生成可直接发给 Client 的增量。
 * 空 units 表示“没有变化”，与“所有 unit 被清空”通过 removed 区分。
 */
export function computeProjectionDelta(previous: ProjectionSnapshot, next: ProjectionSnapshot): ProjectionDelta {
  const prevUnits = Array.isArray(previous.units) ? previous.units : []
  const nextUnits = Array.isArray(next.units) ? next.units : []
  const prevById = new Map(prevUnits.map((u) => [String(u.id), u]))
  const nextById = new Map(nextUnits.map((u) => [String(u.id), u]))
  const changed: ProjectionUnit[] = []
  for (const unit of nextUnits) {
    const old = prevById.get(String(unit.id))
    if (!old || !projectionUnitEquals(old, unit)) changed.push(unit)
  }
  const removed = prevUnits.filter((u) => !nextById.has(String(u.id))).map((u) => String(u.id))
  const delta: ProjectionDelta = {
    asOfSeq: Number(next.asOfSeq) || 0,
    changed,
    removed,
    ...(next.status !== undefined ? { status: next.status } : {}),
  }
  if (next.plan !== undefined || previous.plan !== undefined) {
    delta.hasPlan = true
    delta.plan = next.plan ?? null
  }
  if (next.todos !== undefined || previous.todos !== undefined) {
    delta.hasTodos = true
    delta.todos = Array.isArray(next.todos) ? next.todos : []
  }
  if (next.goal !== undefined || previous.goal !== undefined) {
    delta.hasGoal = true
    delta.goal = next.goal ?? null
  }
  return delta
}

/** 合并增量快照；未变化的 unit 保持原对象引用，避免 Vue 全量重渲染。 */
export function applyProjectionDelta(previous: ProjectionSnapshot, delta: ProjectionDelta): ProjectionSnapshot {
  const prevUnits = Array.isArray(previous.units) ? previous.units : []
  const removed = new Set(delta.removed || [])
  const changedById = new Map((delta.changed || []).map((u) => [String(u.id), u]))
  const units: ProjectionUnit[] = []
  for (const unit of prevUnits) {
    const id = String(unit.id)
    if (removed.has(id)) continue
    const change = changedById.get(id)
    units.push(change ? { ...unit, ...change } : unit)
    changedById.delete(id)
  }
  for (const change of changedById.values()) units.push(change)
  return {
    ...previous,
    asOfSeq: Math.max(Number(previous.asOfSeq) || 0, Number(delta.asOfSeq) || 0),
    ...(delta.status !== undefined ? { status: delta.status } : {}),
    units,
    ...(delta.hasPlan ? { plan: delta.plan ?? null } : {}),
    ...(delta.hasTodos ? { todos: delta.todos || [] } : {}),
    ...(delta.hasGoal ? { goal: delta.goal ?? null } : {}),
  }
}

/** 当前被打开的会话列表 / 运行状态表（轻量，不依赖聊天正文）。 */
export function buildStatusTable(entries: Array<{ id: string; status?: string; updatedAt?: number; title?: string }>): Record<string, { status: string; updatedAt: number; title?: string }> {
  const table: Record<string, { status: string; updatedAt: number; title?: string }> = {}
  for (const entry of entries || []) {
    if (!entry || !entry.id) continue
    table[String(entry.id)] = {
      status: String(entry.status || 'idle'),
      updatedAt: Number(entry.updatedAt) || 0,
      ...(entry.title ? { title: String(entry.title) } : {}),
    }
  }
  return table
}

/** 客户端增量应用：按 revision 拒绝重复/乱序快照。 */
export function shouldApplyDelta(previousRevision: number, deltaRevision: number): boolean {
  return Number(deltaRevision) > Number(previousRevision)
}
