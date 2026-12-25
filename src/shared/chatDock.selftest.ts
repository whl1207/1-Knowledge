/**
 * chatDock.selftest.ts — 主页右侧栏（dock）纯逻辑自测（不依赖 Vue / DOM）
 *
 * 覆盖：默认状态（**空面板**，与新标签页一致）、存档归一化（脏数据 / 旧存档 / 未知类型 /
 * 重复 id / 空标签保持空）、宽度夹取、加标签 / 关标签后当前标签的落点、标签命名、
 * 以及「值没变就返回原对象」（Vue 里可以据此避免无意义的重渲染与落盘）。
 *
 * 用法（开发期）：
 *   import { runChatDockSelfTest } from '@/shared/chatDock.selftest'
 *   console.table(runChatDockSelfTest())
 * 或命令行：`node scripts/run-selftests.mjs chatDock`
 */

import {
  DOCK_DEFAULT_WIDTH,
  DOCK_MAX_ROOM_RATIO,
  DOCK_MAX_WIDTH,
  DOCK_MAX_WIDTH_ABS,
  DOCK_MIN_CHAT_WIDTH,
  DOCK_MIN_WIDTH,
  DOCK_TAB_KINDS,
  activateDockTab,
  activeDockTab,
  addDockPlaceholder,
  addDockTab,
  clampDockWidth,
  clampDockWidthInRoom,
  closeDockTab,
  configureDockTab,
  createDockTab,
  defaultDockState,
  dockFileNameOf,
  dockTabTitle,
  isDockTabKind,
  normalizeDockState,
  openBranchDockTab,
  openFileDockTab,
  setDockOpen,
  setDockTabView,
  setDockWidth,
  type ChatDockState,
} from './chatDock'

export interface ChatDockCase {
  name: string
  ok: boolean
  detail?: string
}

/** 造一个「三个标签都在」的状态（多数用例的基准） */
function threeTabs(seed = 1000): ChatDockState {
  const s = defaultDockState()
  const files = createDockTab('files', [], seed)
  const terminal = createDockTab('terminal', [files], seed + 1)
  const browser = createDockTab('browser', [files, terminal], seed + 2)
  return { open: true, width: DOCK_DEFAULT_WIDTH, tabs: [files, terminal, browser], activeTabId: files.id }
}

export function runChatDockSelfTest(): ChatDockCase[] {
  const cases: ChatDockCase[] = []
  const add = (name: string, ok: boolean, detail = '') => cases.push({ name, ok, detail })

  // 1. 宽度夹取
  add('宽度：NaN → 默认值', clampDockWidth('abc') === DOCK_DEFAULT_WIDTH)
  add('宽度：undefined → 默认值', clampDockWidth(undefined) === DOCK_DEFAULT_WIDTH)
  add('宽度：过小 → 下限', clampDockWidth(10) === DOCK_MIN_WIDTH)
  add('宽度：过大 → 硬上限', clampDockWidth(99999) === DOCK_MAX_WIDTH_ABS)
  add('宽度：合法值四舍五入保留', clampDockWidth(411.6) === 412, String(clampDockWidth(411.6)))
  add('宽度：字符串数字可用', clampDockWidth('520') === 520)

  // 1b. 按「聊天区 + 右侧栏可用总宽」夹取：拖动到最左也不能把聊天区挤没 / 撑出容器
  add('房间夹取：普通窗口按 72% 比例放行（1400 → 1008）', clampDockWidthInRoom(2000, 1400) === Math.floor(1400 * DOCK_MAX_ROOM_RATIO), String(clampDockWidthInRoom(2000, 1400)))
  add('房间夹取：大窗口可以超过 900', clampDockWidthInRoom(2000, 2200) > DOCK_MAX_WIDTH, String(clampDockWidthInRoom(2000, 2200)))
  add('房间夹取：大窗口按 72% 比例放行', clampDockWidthInRoom(99999, 2340) === Math.floor(2340 * DOCK_MAX_ROOM_RATIO), String(clampDockWidthInRoom(99999, 2340)))
  add('房间夹取：超宽窗口仍受硬上限约束', clampDockWidthInRoom(99999, 6000) === DOCK_MAX_WIDTH_ABS, String(clampDockWidthInRoom(99999, 6000)))
  add('房间夹取：按房间里给聊天区留 ' + DOCK_MIN_CHAT_WIDTH + 'px', clampDockWidthInRoom(900, 1000) === 1000 - DOCK_MIN_CHAT_WIDTH, String(clampDockWidthInRoom(900, 1000)))
  add('房间夹取：默认宽度在普通窗口里不超上限', clampDockWidthInRoom(DOCK_DEFAULT_WIDTH, 679) === 679 - DOCK_MIN_CHAT_WIDTH, String(clampDockWidthInRoom(DOCK_DEFAULT_WIDTH, 679)))
  add('房间夹取：房间极小仍保底右侧栏最小宽度', clampDockWidthInRoom(900, 400) === DOCK_MIN_WIDTH, String(clampDockWidthInRoom(900, 400)))
  add('房间夹取：roomWidth 非法时只做固定夹取', clampDockWidthInRoom(500, 0) === 500)
  add('房间夹取：目标值非法时落回默认值', clampDockWidthInRoom('x', 800) === DOCK_DEFAULT_WIDTH)

  // 2. 定时任务标签：单例，存档类型合法
  {
    const first = addDockTab(defaultDockState(), 'schedules', 9401)
    const schedulesTab = first.tabs.find((t) => t.kind === 'schedules')
    const second = addDockTab(first, 'schedules', 9402)
    add('定时任务：是唯一标签，重复添加只切到已有标签', !!schedulesTab && first.tabs.filter((t) => t.kind === 'schedules').length === 1
      && second.tabs.length === first.tabs.length && second.activeTabId === schedulesTab?.id)
    add('定时任务：存档归一化认可 kind', isDockTabKind('schedules'))
  }

  {
    const s = defaultDockState()
    add('默认：收起状态', s.open === false)
    add('默认：宽度为默认值', s.width === DOCK_DEFAULT_WIDTH)
    add('默认：没有任何标签（空面板）', s.tabs.length === 0, `tabs=${s.tabs.length}`)
    add('默认：没有当前标签', s.activeTabId === undefined, String(s.activeTabId))
    add('默认：activeDockTab 为空', activeDockTab(s) === undefined)
  }

  // 3. 标签 id 冲突时自动加序号
  {
    const first = createDockTab('terminal', [], 500)
    const second = createDockTab('terminal', [first], 500)
    const third = createDockTab('terminal', [first, second], 500)
    add('id：同种子重复时自动加序号', second.id === `${first.id}-2` && third.id === `${first.id}-3`, `${first.id} / ${second.id} / ${third.id}`)
    add('id：类型前缀正确', first.id.startsWith('terminal-'))
  }

  // 4. 归一化：旧存档 / 脏数据
  {
    add('归一化：undefined → 默认（旧存档没有 dock 字段）', normalizeDockState(undefined).tabs.length === 0)
    add('归一化：字符串 → 默认', normalizeDockState('nope').tabs.length === 0)
    add('归一化：null → 默认', normalizeDockState(null).tabs.length === 0)

    const dirty = normalizeDockState({
      open: 'yes',
      width: 5,
      activeTabId: '不存在的标签',
      tabs: [
        { id: 'a', kind: 'files' },
        { id: 'b', kind: '未知类型' },
        { id: 'a', kind: 'terminal' },
        { id: '', kind: 'terminal' },
        null,
        { id: 'c', kind: 'browser', title: '  我的网页  ' },
      ],
    })
    add('归一化：open 只认 true', dirty.open === false)
    add('归一化：宽度被夹到下限', dirty.width === DOCK_MIN_WIDTH, String(dirty.width))
    add('归一化：丢掉未知类型 / 重复 id / 空 id', dirty.tabs.map((t) => t.id).join(',') === 'a,c', dirty.tabs.map((t) => t.id).join(','))
    add('归一化：当前标签失效 → 回落第一个', dirty.activeTabId === 'a')
    add('归一化：自定义标题去空白', dirty.tabs[1].title === '我的网页', dirty.tabs[1].title)

    const empty = normalizeDockState({ tabs: [] })
    add('归一化：没有标签就保持空（不再兜底文件面板）', empty.tabs.length === 0 && empty.activeTabId === undefined)

    const openTrue = normalizeDockState({ open: true, tabs: [{ id: 'x', kind: 'terminal' }] })
    add('归一化：open=true 保留，单标签生效', openTrue.open === true && openTrue.activeTabId === 'x')

    // 旧版本会预置 文件/终端/浏览器 三标签：现在默认空面板，老存档要清掉这层预置
    const seeded = normalizeDockState({
      open: true,
      activeTabId: 'files-1',
      tabs: [
        { id: 'files-1', kind: 'files' },
        { id: 'terminal-2', kind: 'terminal' },
        { id: 'browser-3', kind: 'browser' },
      ],
    })
    add('归一化：清掉旧版自动预置的三标签', seeded.tabs.length === 0 && seeded.activeTabId === undefined)

    const userMade = normalizeDockState({
      open: true,
      activeTabId: 't1',
      tabs: [
        { id: 't1', kind: 'files', title: '我的文件' },
        { id: 't2', kind: 'terminal' },
        { id: 't3', kind: 'browser' },
      ],
    })
    add('归一化：带自定义名的三标签不会被误清', userMade.tabs.length === 3 && userMade.activeTabId === 't1')
  }

  // 5. 加标签：追加 + 切过去 + 自动展开
  {
    const s0 = defaultDockState()
    const s1 = addDockTab(s0, 'terminal', 3000)
    add('加标签：空面板 → 1 个标签', s1.tabs.length === 1)
    add('加标签：自动切到新标签', activeDockTab(s1)?.kind === 'terminal')
    add('加标签：自动展开右侧栏', s1.open === true)
    add('加标签：不原地修改原状态', s0.tabs.length === 0)
    const s2 = addDockTab(s1, 'files', 3001)
    add('加标签：同名类型可多个且各占一个 id', s2.tabs.length === 2 && s2.tabs[0].id !== s2.tabs[1].id)
  }

  // 6. 关标签：当前标签的落点
  {
    const base = threeTabs()
    const [t1, t2, t3] = base.tabs.map((t) => t.id)
    const closeOther = closeDockTab(base, t2)
    add('关标签：关掉非当前标签，当前不变', closeOther.activeTabId === t1 && closeOther.tabs.length === 2)

    const activeMiddle = closeDockTab({ ...base, activeTabId: t2 }, t2)
    add('关标签：关当前 → 切到右邻', activeMiddle.activeTabId === t3, String(activeMiddle.activeTabId))

    const activeLast = closeDockTab({ ...base, activeTabId: t3 }, t3)
    add('关标签：关最后一个 → 切到左邻', activeLast.activeTabId === t2, String(activeLast.activeTabId))

    const closeAll = closeDockTab(closeDockTab(closeDockTab(base, t1), t2), t3)
    add('关标签：关光后是空面板', closeAll.tabs.length === 0 && closeAll.activeTabId === undefined)

    add('关标签：未知 id 原样返回（同一对象）', closeDockTab(base, '不存在') === base)
  }

  // 7. 切标签
  {
    const base = threeTabs(4000)
    const other = base.tabs[2].id
    add('切标签：切到指定标签', activateDockTab(base, other).activeTabId === other)
    add('切标签：已在目标上返回原对象', activateDockTab(base, base.activeTabId!) === base)
    add('切标签：无效 id 返回原对象', activateDockTab(base, '不存在') === base)
    add('切标签：activeDockTab 与 activeTabId 一致', activeDockTab(base)?.id === base.activeTabId)
  }

  // 8. 开关与宽度：值没变就返回原对象（避免无意义的重渲染 / 落盘）
  {
    const base = defaultDockState()
    add('开关：同值返回原对象', setDockOpen(base, false) === base)
    add('开关：改变返回新对象', setDockOpen(base, true) !== base && setDockOpen(base, true).open === true)
    add('宽度：同值返回原对象', setDockWidth(base, base.width) === base)
    add('宽度：改变返回新对象且被夹取', setDockWidth(base, 10).width === DOCK_MIN_WIDTH)
  }

  // 9. 标签命名：单标签用类型名，同类型多个带序号，自定义名优先
  {
    const s = threeTabs(6000)
    add('命名：单个工作区标签 = 工作区', dockTabTitle(s.tabs[0], s.tabs, true) === '工作区')
    add('命名：英文界面 = Workspace', dockTabTitle(s.tabs[0], s.tabs, false) === 'Workspace')
    const two = addDockTab(s, 'terminal', 7000)
    const terminals = two.tabs.filter((t) => t.kind === 'terminal')
    add('命名：两个终端带序号', dockTabTitle(terminals[1], two.tabs, true) === '终端 2', dockTabTitle(terminals[1], two.tabs, true))
    const custom: ChatDockState = { ...s, tabs: [{ id: 'c', kind: 'browser', title: '预览' }], activeTabId: 'c' }
    add('命名：自定义名优先', dockTabTitle(custom.tabs[0], custom.tabs, true) === '预览')
  }

  // 10. 文件标签（home 右侧栏点击文件树里的文件后生成）
  {
    add('文件名：取路径最后一段', dockFileNameOf('D:\\notes\\a.md') === 'a.md' && dockFileNameOf('/home/u/b.txt') === 'b.txt')

    const s0 = defaultDockState()
    const s1 = openFileDockTab(s0, 'D:\\notes\\a.md', 'read', 8000)
    add('文件标签：新建并自动展开 / 切过去', s1.open === true && s1.tabs.length === 1 && s1.tabs[0].kind === 'file')
    add('文件标签：保存路径与视图', s1.tabs[0].path === 'D:\\notes\\a.md' && s1.tabs[0].view === 'read')
    add('文件标签：标题 = 文件名', dockTabTitle(s1.tabs[0], s1.tabs, true) === 'a.md')
    add('文件标签：不原地修改原状态', s0.tabs.length === 0)

    // 同一文件再次打开：复用标签并更新视图，不新增
    const s2 = openFileDockTab(s1, 'D:\\notes\\a.md', 'edit', 8001)
    add('文件标签：同路径复用（不重复开）', s2.tabs.length === 1 && s2.tabs[0].view === 'edit', JSON.stringify(s2.tabs))

    // 不同文件：追加
    const s3 = openFileDockTab(s2, 'D:\\notes\\b.md', undefined, 8002)
    add('文件标签：不同路径追加标签', s3.tabs.length === 2 && s3.activeTabId === s3.tabs[1].id)
    add('文件标签：空路径不新增', openFileDockTab(s3, '   ').tabs.length === 2)

    // 切视图写回
    const s4 = setDockTabView(s3, s3.tabs[1].id, 'mindmap')
    add('文件标签：切换视图写回标签', s4.tabs[1].view === 'mindmap', String(s4.tabs[1].view))
    add('文件标签：同视图返回原对象', setDockTabView(s4, s4.tabs[1].id, 'mindmap') === s4)

    // 归一化：file 标签必须有路径，同路径去重
    const dirtyFile = normalizeDockState({
      open: true,
      tabs: [
        { id: 'f1', kind: 'file', path: 'D:\\a.md', view: 'read' },
        { id: 'f2', kind: 'file', path: 'D:\\a.md', view: 'edit' },
        { id: 'f3', kind: 'file' },
        { id: 't1', kind: 'terminal' },
      ],
    })
    add('文件标签：归一化丢掉无路径 / 同路径重复', dirtyFile.tabs.map((t) => t.id).join(',') === 'f1,t1', dirtyFile.tabs.map((t) => t.id).join(','))
    add('文件标签：归一化保留路径与视图', dirtyFile.tabs[0].path === 'D:\\a.md' && dirtyFile.tabs[0].view === 'read')

    // 关掉文件标签后回落到相邻标签
    const closed = closeDockTab({ ...s3, activeTabId: s3.tabs[1].id }, s3.tabs[1].id)
    add('文件标签：关掉当前文件标签 → 落到左邻', closed.tabs.length === 1 && closed.activeTabId === closed.tabs[0].id)
  }

  // 11. 新标签页：+ 先加空白页，再在页内选类型（不弹菜单）
  {
    const s0 = defaultDockState()
    const s1 = addDockPlaceholder(s0, 9000)
    add('新标签页：+ 加一张空白页并切过去', s1.tabs.length === 1 && s1.tabs[0].kind === 'new' && s1.activeTabId === s1.tabs[0].id)
    add('新标签页：自动展开右侧栏', s1.open === true)
    add('新标签页：标题 = 新标签页', dockTabTitle(s1.tabs[0], s1.tabs, true) === '新标签页')
    add('新标签页：不原地修改原状态', s0.tabs.length === 0)

    const s2 = configureDockTab(s1, s1.tabs[0].id, 'terminal')
    add('新标签页：选定类型 → 原地转换', s2.tabs.length === 1 && s2.tabs[0].kind === 'terminal' && s2.tabs[0].id === s1.tabs[0].id)
    add('新标签页：转换后仍是当前标签', s2.activeTabId === s1.tabs[0].id)
    add('新标签页：不能转成 new / file', configureDockTab(s2, s2.tabs[0].id, 'new') === s2 && configureDockTab(s2, s2.tabs[0].id, 'file') === s2)

    // 分支标签只有一份：空白页选「分支」且已有分支标签时，丢掉空白页并切到已有的
    const b1 = openBranchDockTab(s2, 9001)
    add('分支标签：打开时自动展开并切过去', b1.open === true && activeDockTab(b1)?.kind === 'branch')
    const b2 = openBranchDockTab(b1, 9002)
    add('分支标签：重复打开复用（不新增）', b2.tabs.length === b1.tabs.length && b2.activeTabId === b1.activeTabId)
    add('分支标签：addDockTab 也复用唯一分支', addDockTab(b1, 'branch', 9004).tabs.length === b1.tabs.length)

    const withBlank = addDockPlaceholder(b2, 9003)
    const merged = configureDockTab(withBlank, withBlank.tabs[withBlank.tabs.length - 1].id, 'branch')
    add('分支标签：空白页选分支 → 复用已有，空白页消失', merged.tabs.length === b2.tabs.length && activeDockTab(merged)?.kind === 'branch')

    const branchKinds = DOCK_TAB_KINDS.join(',')
    add('类型：新标签页可选类型包含分支、待办、计划、轨迹、后台任务、知识召回、子智能体、电脑操作与定时任务', branchKinds === 'files,terminal,browser,branch,todos,plan,trajectory,jobs,recall,subagents,cua,schedules', branchKinds)
  add('子智能体：是单例标签，重复添加只切到已有标签', (() => {
    const first = addDockTab(defaultDockState(), 'subagents', 9301)
    const second = addDockTab(first, 'subagents', 9302)
    return first.tabs.filter((t) => t.kind === 'subagents').length === 1
      && second.tabs.length === first.tabs.length
      && second.activeTabId === first.tabs.find((t) => t.kind === 'subagents')?.id
  })())

    // 待办清单 / 计划也是单例：重复添加只切到已有的那个
    const withTodos = addDockTab(b2, 'todos', 9101)
    const todosTab = withTodos.tabs.find((t) => t.kind === 'todos')
    const withTodosAgain = addDockTab(withTodos, 'todos', 9102)
    add('待办清单：首次添加一个标签', withTodos.tabs.filter((t) => t.kind === 'todos').length === 1 && !!todosTab)
    add('待办清单：重复添加复用并切过去', withTodosAgain.tabs.length === withTodos.tabs.length && withTodosAgain.activeTabId === todosTab?.id)
    const withPlan = addDockTab(withTodos, 'plan', 9201)
    add('计划：可独立添加', withPlan.tabs.some((t) => t.kind === 'plan'))
  }

  // 12. 分支 / 新标签页的存档归一化
  {
    const state = normalizeDockState({
      open: true,
      activeTabId: 'b2',
      tabs: [
        { id: 'n1', kind: 'new' },
        { id: 'b1', kind: 'branch' },
        { id: 'b2', kind: 'branch' },
      ],
    })
    add('归一化：保留空白新标签页', state.tabs.some((t) => t.kind === 'new'))
    add('归一化：分支标签去重（只留第一个）', state.tabs.filter((t) => t.kind === 'branch').length === 1, JSON.stringify(state.tabs))
    add('归一化：重复分支导致 activeTabId 失效 → 回落第一个', state.activeTabId === 'n1', String(state.activeTabId))
  }

  return cases
}

/** 打印自测结果并返回是否全通过 */
export function logChatDockSelfTest(): boolean {
  const cases = runChatDockSelfTest()
  const failed = cases.filter((c) => !c.ok)
  // eslint-disable-next-line no-console
  console.table(cases.map((c) => ({ 用例: c.name, 结果: c.ok ? '通过' : '失败', 备注: c.detail ?? '' })))
  // eslint-disable-next-line no-console
  console.log(`[chatDock] ${cases.length - failed.length}/${cases.length} 通过`)
  return failed.length === 0
}
