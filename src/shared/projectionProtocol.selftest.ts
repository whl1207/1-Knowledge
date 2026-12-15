/**
 * projectionProtocol.selftest.ts — Host/Client 投影协议回归
 * 用法：node scripts/run-selftests.mjs projectionProtocol
 */
import {
  applyProjectionDelta,
  buildStatusTable,
  computeProjectionDelta,
  projectionUnitEquals,
  shouldApplyDelta,
  type ProjectionSnapshot,
} from './projectionProtocol'

export interface ProjectionProtocolCase { name: string; ok: boolean; detail?: string }

export function runProjectionProtocolSelfTest(): ProjectionProtocolCase[] {
  const cases: ProjectionProtocolCase[] = []
  const add = (name: string, ok: boolean, detail = '') => cases.push({ name, ok, detail })

  const a = { id: 'call-a', stepType: 'tool', status: 'running', result: 'x', _rev: 1 }
  const b = { id: 'call-b', stepType: 'tool', status: 'success', result: 'y', _rev: 2 }
  const prev: ProjectionSnapshot = { asOfSeq: 10, status: 'running', units: [a, b], plan: 'P1', todos: [{ id: 't1' }] }
  const unchanged: ProjectionSnapshot = { asOfSeq: 11, status: 'running', units: [{ ...a }, { ...b }], plan: 'P1', todos: [{ id: 't1' }] }

  const d0 = computeProjectionDelta(prev, unchanged)
  add('相同 unit 不产生 changed', d0.changed.length === 0 && d0.removed.length === 0, JSON.stringify(d0.changed))
  add('asOfSeq 推进', d0.asOfSeq === 11)

  const next: ProjectionSnapshot = {
    asOfSeq: 12,
    status: 'completed',
    units: [{ ...a, status: 'success', result: 'done', _rev: 3 }, b],
    plan: 'P1',
    todos: [{ id: 't1' }],
  }
  const d1 = computeProjectionDelta(prev, next)
  add('只发送变化的 unit', d1.changed.length === 1 && d1.changed[0].id === 'call-a')
  add('状态变化随增量下发', d1.status === 'completed')

  const merged = applyProjectionDelta(prev, d1)
  add('未变化 unit 保持引用', merged.units?.find((u) => u.id === 'call-b') === b)
  add('变化 unit 应用新值', merged.units?.find((u) => u.id === 'call-a')?.status === 'success')
  add('合并后状态更新', merged.status === 'completed')

  const removed = { ...prev, units: [b] }
  const d2 = computeProjectionDelta(prev, removed)
  add('删除 unit 进入 removed', d2.removed.includes('call-a'))
  add('apply 后移除', applyProjectionDelta(prev, d2).units?.length === 1)

  add('unit 相等判断忽略 _rev', projectionUnitEquals({ id: 'x', v: 1, _rev: 1 }, { id: 'x', v: 1, _rev: 9 }))
  add('unit 字段变化被识别', !projectionUnitEquals({ id: 'x', v: 1 }, { id: 'x', v: 2 }))

  const table = buildStatusTable([
    { id: 's1', status: 'running', updatedAt: 10, title: 'A' },
    { id: 's2', status: 'completed', updatedAt: 11 },
  ])
  add('状态表只保留轻量字段', table.s1?.status === 'running' && !!table.s2 && !('units' in (table.s1 as any)))

  add('旧 revision 不重复应用', !shouldApplyDelta(5, 5) && shouldApplyDelta(5, 6))

  return cases
}
