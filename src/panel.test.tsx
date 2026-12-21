import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'
import type { ListAnswer, SwitchResult, SwitchState, WorkingAgent } from './protocol.ts'

const LIST: ListAnswer = {
  ok: true,
  active: 'work',
  busy: false,
  accounts: [
    { name: 'work', email: 'old@example.test', plan: 'Max', weeklyResetAt: 1797000000, loginExpiresAt: 1798000000, active: true },
    { name: 'home', email: 'new@example.test', plan: null, weeklyResetAt: 1797100000, loginExpiresAt: null, active: false }
  ]
}

const DONE: SwitchResult = {
  ok: true,
  account: 'home',
  opened: 2,
  openedSessions: [
    { title: 'Fix login', workspace: 'wt-one', id: '10000000' },
    { title: 'Old plan', workspace: 'wt-one', id: '20000000' }
  ],
  failures: [
    {
      title: 'Lost one',
      workspace: 'master',
      project: 'autory-service',
      heading: 'autory-service 的 master 工作区里，有一个 Claude 终端没有交接',
      reason: '插件没找到它之前的对话记录，所以没法整理交接内容。',
      todo: '如果还要接着用它，打开这个终端，跟 Claude 简单说一下之前在做什么；不用的话就不用管。',
      id: '40000000'
    }
  ],
  // A result saved before 0.1.4 has no heading: shown by title, workspace and id.
  leftOpen: [{ title: 'Old plan', workspace: 'wt-one', reason: '插件没关掉原来那个休眠的终端', todo: '直接关掉它，不要唤醒。', id: '20000000' }],
  chats: [
    {
      label: '开发温 的聊天「Home」',
      title: 'Home',
      workspace: '开发温',
      bot: true,
      orcaSessionId: '73b2ffd8-0000-4000-8000-000000000000',
      status: 'sent',
      what: '已发交接：清空后把交接的话发给了它。',
      todo: '不用处理。'
    },
    {
      label: 'main 里的聊天「修登录」',
      title: '修登录',
      workspace: 'main',
      bot: false,
      orcaSessionId: 'b85511d9-0000-4000-8000-000000000000',
      status: 'not-sent',
      what: '没发出去：已经清空了，但交接的话没发进去（原因：refused）。现在它不记得之前在做什么。',
      todo: '请打开这个聊天，把下面这段话发给它。',
      handoffPath: '/tmp/ccacc-handoff/chat-b85511d9.md',
      prompt: '这个聊天之前的工作记录在 /tmp/ccacc-handoff/chat-b85511d9.md，请读一下，读完只回复「已接上」。'
    },
    {
      label: 'main 里的聊天「查日志」',
      title: '查日志',
      workspace: 'main',
      bot: false,
      orcaSessionId: 'd0000000-0000-4000-8000-000000000000',
      status: 'sent',
      what: '已发交接：清空后把交接的话发给了它。',
      todo: '不用处理。'
    }
  ],
  finishedAt: 1
}

const IDLE: SwitchState = { running: false, account: null, startedAt: null, step: null, result: null }

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

function host(list: ListAnswer | (() => ListAnswer), extra: Record<string, unknown> = {}) {
  return mockHost({
    requests: {
      'ccacc.list': typeof list === 'function' ? list : () => list,
      'ccacc.state': () => IDLE,
      'ccacc.switch': () => ({ started: true }),
      'ccacc.working': () => ({ agents: [], unchecked: [] }),
      'ccacc.focus': () => ({ ok: true }),
      ...extra
    }
  })
}

const switchButton = { role: 'button', text: '确认切换' } as const

/** The titles of the Callouts drawn now. */
function callouts(p: TestPanel): string[] {
  return p.findAll({ type: 'Callout' }).map((c) => String(c.props.title))
}

/** The account details KeyValue as { label: value }. */
function detailsOf(p: TestPanel): Record<string, unknown> {
  return keyValues(p).find((rows) => '账号名称' in rows) ?? {}
}

/** Every KeyValue on the panel as { label: value }. */
/** The working agents sit in a Collapsible, folded by default: open it to see their cards. */
async function openWorking(p: TestPanel): Promise<void> {
  await p.toggle({ type: 'Collapsible', label: /看看是哪些/ })
}

function keyValues(p: TestPanel): Record<string, unknown>[] {
  return p.findAll({ type: 'KeyValue' }).map((kv) => {
    const items = (kv.props.items ?? []) as { label: string; value: unknown }[]
    return Object.fromEntries(items.map((item) => [item.label, item.value]))
  })
}

test('time and expiry formatting', () => {
  const now = Date.UTC(2026, 11, 17, 0, 0, 0)
  const s = now / 1000
  assert.equal(panelModule.untilText(s + 40 * 60, now), '约 40 分钟后')
  assert.equal(panelModule.untilText(s + 23 * 3600 + 59 * 60, now), '约 23 小时后')
  assert.equal(panelModule.untilText(s + 3 * 86400 + 5 * 3600, now), '约 3 天 5 小时后')
  assert.equal(panelModule.untilText(s + 26 * 86400 + 5 * 3600, now), '约 26 天后')
  assert.equal(panelModule.untilText(s - 60, now), '已过')
  assert.equal(panelModule.whenText(null, now), '未知')
  assert.equal(panelModule.expiryTone(s - 1, now), 'danger')
  assert.equal(panelModule.expiryTone(s + 3 * 86400, now), 'warning')
  assert.equal(panelModule.expiryTone(s + 30 * 86400, now), undefined)
})

test('lists accounts as "name · plan" with the active one marked, and picks a non-active one', async () => {
  panel = await mount(panelModule, { host: host(LIST) })
  const select = panel.find({ label: '账号' })
  assert.ok(select)
  const options = select.props.options as { value: string; label: string }[]
  assert.deepEqual(
    options.map((o) => o.label),
    ['● work · Max (当前)', 'home · 未知套餐']
  )
  assert.equal(panel.valueOf({ label: '账号' }), 'home')
  const details = detailsOf(panel)
  assert.equal(details['账号名称'], 'home')
  assert.equal(details['套餐'], '未知')
  assert.equal(details['邮箱'], 'new@example.test')
  assert.equal(details['登录过期'], '未知')
  assert.match(String(details['周额度重置']), /^\d+月\d+日 \d\d:\d\d（/)
  assert.equal(panel.find({ text: /关闭这台 Mac/ }), null)
  assert.equal(panel.find(switchButton)?.props.tone, 'accent')
  assert.equal(panel.find(switchButton)?.disabled, false)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('the button is disabled when the active account is selected', async () => {
  panel = await mount(panelModule, { host: host(LIST) })
  await panel.select({ label: '账号' }, 'work')
  assert.equal(panel.find(switchButton)?.disabled, true)
  const details = detailsOf(panel)
  assert.equal(details['账号名称'], 'work（当前）')
  assert.equal(details['邮箱'], 'old@example.test')
})

test('busy while switching, then shows the result', async () => {
  const h = host(LIST)
  panel = await mount(panelModule, { host: h })
  await panel.press(switchButton)
  assert.equal(panel.find(switchButton)?.disabled, true)
  assert.equal(panel.find({ label: '账号' })?.disabled, true)
  await panel.post('ccacc.switch.progress', { step: '打开新会话：Fix login' })
  assert.ok(panel.find({ label: '打开新会话：Fix login' }))

  await panel.post('ccacc.switch.finished', DONE)
  assert.ok(panel.find({ text: /已切换到 home/ }))
  // One line on top; chats and new sessions in folded sections.
  assert.ok(panel.find({ text: '已切换到 home。2 个聊天已发交接，1 个没发出去，新开了 2 个终端会话，2 个会话要你处理。' }))
  // Each line says which session, what happened and what to do.
  assert.ok(panel.find({ text: '· autory-service 的 master 工作区里，有一个 Claude 终端没有交接' }))
  assert.ok(panel.find({ text: '原因：插件没找到它之前的对话记录，所以没法整理交接内容。' }))
  assert.ok(panel.find({ text: '你要做的：如果还要接着用它，打开这个终端，跟 Claude 简单说一下之前在做什么；不用的话就不用管。' }))
  assert.ok(!panel.find({ text: /40000000/ }))
  assert.ok(panel.find({ text: /需要你处理的会话（1）/ }))
  assert.ok(panel.find({ text: /Old plan（wt-one，20000000）/ }))
  assert.ok(panel.find({ text: '你要做的：直接关掉它，不要唤醒。' }))
  assert.ok(panel.find({ text: /没发出去的聊天（1）/ }))
  const folds = panel.findAll({ type: 'Collapsible' })
  assert.deepEqual(
    folds.map((c) => [c.props.title, c.props.description ?? null]),
    [
      ['main 里的聊天「修登录」', '已经清空了，但交接的话没发进去（原因：refused）。'],
      ['已发交接的聊天（2）', null],
      ['新开的终端会话（2）', null]
    ]
  )
  // Folded by default: none of them opens on its own.
  for (const fold of folds) assert.ok(fold.props.defaultOpen !== true && fold.props.open !== true, String(fold.props.title))
  // Inside the chat's section: what it means, what to do, and the text to send.
  const [notSent, sentFold, openedFold] = folds
  const inside = (fold: typeof notSent) => JSON.stringify(fold)
  assert.match(inside(notSent!), /你要做的：请打开这个聊天，把下面这段话发给它。/)
  assert.match(inside(notSent!), /这个聊天之前的工作记录在/)
  assert.match(inside(sentFold!), /· 开发温 的聊天「Home」/)
  assert.match(inside(sentFold!), /· main 里的聊天「查日志」/)
  assert.match(inside(openedFold!), /· Fix login（wt-one，10000000）/)
  for (const gone of [/需要你确认/, /另开了新聊天/, /没有动的聊天/, /已在原聊天里接上/]) assert.ok(!panel.find({ text: gone }))
  assert.ok(!panel.find({ text: /手动关闭的旧标签页/ }))
  assert.equal(panel.find(switchButton)?.disabled, false)
})

test('a panel opened during a running switch shows it as busy', async () => {
  panel = await mount(panelModule, {
    host: host(
      { ...LIST, busy: true },
      { 'ccacc.state': () => ({ running: true, account: 'home', startedAt: 1, step: '切换到 home', result: null }) }
    )
  })
  assert.equal(panel.find(switchButton)?.disabled, true)
  assert.ok(panel.find({ label: '切换到 home' }))
})

test('the panel is not left busy when the worker died mid-switch', async () => {
  let state: SwitchState = { running: true, account: 'home', startedAt: 1, step: '切换到 home', result: null }
  panel = await mount(panelModule, { host: host(() => ({ ...LIST, busy: state.running }), { 'ccacc.state': () => state }) })
  assert.equal(panel.find(switchButton)?.disabled, true)
  // The worker restarted: it now reports the switch as interrupted. Refresh stays pressable while
  // busy, so the panel recovers without being reopened.
  state = {
    running: false,
    account: 'home',
    startedAt: 1,
    step: null,
    result: { ...DONE, ok: false, error: '上一次切换没有正常结束', opened: 0, failures: [], leftOpen: [], finishedAt: 2 }
  }
  await panel.press({ label: '刷新账号列表' })
  assert.equal(panel.find(switchButton)?.disabled, false)
  assert.ok(panel.find({ text: /上一次切换没有正常结束/ }))
})

test('the last result can be cleared, and stays cleared after a refresh', async () => {
  let state: SwitchState = { running: false, account: 'home', startedAt: 1, step: null, result: DONE }
  let cleared = 0
  panel = await mount(panelModule, {
    host: host(LIST, {
      'ccacc.state': () => state,
      'ccacc.clear': () => {
        cleared++
        state = { ...state, result: null }
        return { ok: true }
      }
    })
  })
  assert.ok(panel.find({ text: /已切换到 home/ }))
  await panel.press({ role: 'button', text: '清除这条结果' })
  assert.equal(cleared, 1)
  assert.equal(panel.find({ text: /已切换到 home/ }), null)
  await panel.press({ label: '刷新账号列表' })
  assert.equal(panel.find({ text: /已切换到 home/ }), null)
})

test('a refused clear keeps the result and says why', async () => {
  panel = await mount(panelModule, {
    host: host(LIST, {
      'ccacc.state': () => ({ running: false, account: 'home', startedAt: 1, step: null, result: DONE }),
      'ccacc.clear': () => ({ ok: false, reason: '切换还在进行，结束后才能清除' })
    })
  })
  await panel.press({ role: 'button', text: '清除这条结果' })
  assert.ok(panel.find({ text: /已切换到 home/ }))
  assert.ok(panel.find({ text: /切换还在进行，结束后才能清除/ }))
})

test('a refused start is shown and the button comes back', async () => {
  panel = await mount(panelModule, {
    host: host(LIST, { 'ccacc.switch': () => ({ started: false, reason: '已经有一次切换在进行' }) })
  })
  await panel.press(switchButton)
  assert.ok(panel.find({ text: /已经有一次切换在进行/ }))
  assert.equal(panel.find(switchButton)?.disabled, false)
})

test('a failed switch shows the ccacc error', async () => {
  panel = await mount(panelModule, { host: host(LIST) })
  await panel.post('ccacc.switch.finished', { ...DONE, ok: false, error: 'ccacc use 失败：boom', opened: 0 })
  assert.ok(panel.find({ text: /切换失败/ }))
  assert.ok(panel.find({ text: /ccacc use 失败：boom/ }))
})

test('empty and error states', async () => {
  panel = await mount(panelModule, { host: host({ ok: true, active: null, accounts: [], busy: false }) })
  assert.ok(panel.find({ label: 'ccacc 里还没有保存的账号' }))
  await panel.unmount()

  let calls = 0
  panel = await mount(panelModule, {
    host: host(() => (++calls === 1 ? { ok: false, error: 'ccacc list 失败：not found', busy: false } : LIST))
  })
  assert.ok(panel.find({ text: /ccacc list 失败：not found/ }))
  await panel.press({ role: 'button', text: '重试' })
  assert.ok(panel.find(switchButton))
})

const PANE: WorkingAgent = { title: 'Fix login', bot: false, project: 'ccacc', workspace: 'wt-one', workspaceId: 'repo1::/fake/wt-one', terminalId: 'term_running', state: 'working' }
const CHAT: WorkingAgent = { title: 'Docs chat', bot: false, project: null, workspace: 'wt-two-with-a-really-long-worktree-name', workspaceId: 'identity:fake-two', terminalId: null, state: 'blocked' }

test('lists the Claude agents that are working, each with a 查看 button', async () => {
  panel = await mount(panelModule, { host: host(LIST, { 'ccacc.working': () => ({ agents: [PANE, CHAT], unchecked: [] }) }) })
  assert.ok(callouts(panel).includes('有 2 个 Claude 正在工作'))
  // Folded by default: only the count shows until it is opened.
  const fold = panel.find({ type: 'Collapsible' })
  assert.equal(fold?.props.title, '看看是哪些（2）')
  assert.ok(fold?.props.defaultOpen !== true)
  assert.equal(panel.findAll({ role: 'button', text: '查看' }).length, 0)
  await openWorking(panel)
  const rows = keyValues(panel).filter((kv) => '任务' in kv)
  assert.deepEqual(rows, [
    { 项目: 'ccacc', 工作区: 'wt-one', 任务: 'Fix login' },
    { 项目: '—', 工作区: 'wt-two-with-a-really-lo…', 任务: 'Docs chat', 状态: '等待确认' }
  ])
  assert.equal(panel.findAll({ role: 'button', text: '查看' }).length, 2)
  // Only shown before the first press.
  assert.equal(panel.find({ text: /再按一次/ }), null)
  assert.ok(panel.find(switchButton))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('a bot at work is a Bot card, with its task only when the chat has a title', async () => {
  const bot: WorkingAgent = { title: '', bot: true, project: null, workspace: 'CG 温', workspaceId: 'folder:589053c1', terminalId: null, state: 'working' }
  const asked: WorkingAgent = { ...bot, title: '整理周报', state: 'blocked' }
  panel = await mount(panelModule, { host: host(LIST, { 'ccacc.working': () => ({ agents: [bot, asked], unchecked: [] }) }) })
  assert.ok(callouts(panel).includes('有 2 个 Claude 正在工作'))
  await openWorking(panel)
  assert.deepEqual(
    keyValues(panel).filter((kv) => 'Bot' in kv),
    [{ Bot: 'CG 温' }, { Bot: 'CG 温', 任务: '整理周报', 状态: '等待确认' }]
  )
})

test('no list when no Claude is working', async () => {
  panel = await mount(panelModule, { host: host(LIST) })
  assert.ok(!callouts(panel).some((t) => /Claude 正在工作/.test(t)))
})

test('查看 focuses a pane by terminal and a chat by opening its workspace', async () => {
  const focused: unknown[] = []
  panel = await mount(panelModule, {
    host: host(LIST, {
      'ccacc.working': () => ({ agents: [PANE, CHAT], unchecked: [] }),
      'ccacc.focus': (input: unknown) => {
        focused.push(input)
        return { ok: true }
      }
    })
  })
  await openWorking(panel)
  const buttons = panel.findAll({ role: 'button', text: '查看' })
  await panel.press(buttons[0]!)
  await panel.press(buttons[1]!)
  assert.deepEqual(focused, [
    { workspaceId: PANE.workspaceId, terminalId: 'term_running' },
    { workspaceId: CHAT.workspaceId, terminalId: null }
  ])
})

test('a failed 查看 is shown under the list', async () => {
  panel = await mount(panelModule, {
    host: host(LIST, {
      'ccacc.working': () => ({ agents: [PANE], unchecked: [] }),
      'ccacc.focus': () => ({ ok: false, reason: '没能打开它：gone' })
    })
  })
  await openWorking(panel)
  await panel.press({ role: 'button', text: '查看' })
  assert.ok(panel.find({ text: '没能打开它：gone' }))
})

test('允许交接 starts checked; unchecked, the switch asks for no handoff and says so when done', async () => {
  const switches: unknown[] = []
  panel = await mount(panelModule, {
    host: host(LIST, {
      'ccacc.switch': (input: unknown) => {
        switches.push(input)
        return { started: true }
      }
    })
  })
  const box = { type: 'Checkbox', label: '允许交接' } as const
  assert.equal(panel.find(box)?.props.checked, true)
  await panel.toggle(box)
  assert.equal(panel.find(box)?.props.checked, false)
  await panel.press(switchButton)
  assert.deepEqual(switches, [{ name: 'home', inherit: false }])
  await panel.post('ccacc.switch.finished', { ...DONE, inherited: false, opened: 0, failures: [], leftOpen: [] })
  assert.ok(callouts(panel).includes('已切换到 home'))
  assert.ok(panel.find({ text: /这次没有交接/ }))
  assert.equal(panel.find({ text: /打开了/ }), null)
})

test('confirm: with agents working, the first press only asks; 仍然切换 switches', async () => {
  const switches: unknown[] = []
  panel = await mount(panelModule, {
    host: host(LIST, {
      'ccacc.working': () => ({ agents: [], unchecked: [] }),
      'ccacc.switch': (input: { name: string; force?: boolean }) => {
        switches.push(input)
        return input.force ? { started: true } : { started: false, reason: '有 1 个 Claude 正在工作，切换会打断它们', working: { agents: [PANE], unchecked: [] } }
      }
    })
  })
  await panel.press(switchButton)
  assert.deepEqual(switches, [{ name: 'home', inherit: true }])
  assert.ok(callouts(panel).includes('有 1 个 Claude 正在工作'))
  await openWorking(panel)
  assert.ok(keyValues(panel).some((kv) => kv['任务'] === 'Fix login'))
  assert.ok(panel.find({ text: /再按一次「仍然切换」/ }))
  const again = panel.find({ role: 'button', text: '仍然切换' })
  assert.ok(again)
  assert.equal(again.props.tone, 'accent')
  assert.equal(again.props.variant, 'solid')
  assert.equal(again.disabled, false)
  assert.ok(!callouts(panel).includes('没有开始切换'))

  await panel.press({ role: 'button', text: '仍然切换' })
  assert.deepEqual(switches, [{ name: 'home', inherit: true }, { name: 'home', inherit: true, force: true }])
  assert.equal(panel.find(switchButton)?.disabled, true)
})

test('confirm: with no agent working, one press switches', async () => {
  const switches: unknown[] = []
  panel = await mount(panelModule, {
    host: host(LIST, {
      'ccacc.switch': (input: unknown) => {
        switches.push(input)
        return { started: true }
      }
    })
  })
  await panel.press(switchButton)
  assert.deepEqual(switches, [{ name: 'home', inherit: true }])
  assert.equal(panel.find(switchButton)?.disabled, true)
  assert.ok(!callouts(panel).some((t) => /Claude 正在工作/.test(t)))
})

test('the list follows agent.status.changed', async () => {
  let agents: WorkingAgent[] = []
  panel = await mount(panelModule, { host: host(LIST, { 'ccacc.working': () => ({ agents, unchecked: [] }) }) })
  assert.ok(!callouts(panel).some((t) => /Claude 正在工作/.test(t)))
  agents = [PANE]
  await panel.emit('agent.status.changed', {
    workspaceId: 'repo1::/fake/wt-one',
    paneKey: 'pane-1',
    terminalId: 'term_running',
    state: 'working',
    receivedAt: 1
  })
  await panel.settled()
  assert.ok(callouts(panel).includes('有 1 个 Claude 正在工作'))
  agents = []
  await panel.emit('agent.status.changed', {
    workspaceId: 'repo1::/fake/wt-one',
    paneKey: 'pane-1',
    terminalId: 'term_running',
    state: 'done',
    receivedAt: 2
  })
  await panel.settled()
  assert.ok(!callouts(panel).some((t) => /Claude 正在工作/.test(t)))
})

test('the refresh button reloads the working list', async () => {
  let agents: WorkingAgent[] = []
  panel = await mount(panelModule, { host: host(LIST, { 'ccacc.working': () => ({ agents, unchecked: [] }) }) })
  agents = [CHAT]
  await panel.press({ label: '刷新账号列表' })
  await panel.settled()
  await openWorking(panel)
  assert.ok(keyValues(panel).some((kv) => kv['任务'] === 'Docs chat' && kv['状态'] === '等待确认'))
})

test('a missing ccacc says it is not installed', async () => {
  panel = await mount(panelModule, {
    host: host({ ok: false, missing: true, error: '在 ~/.local/bin/ccacc 没有找到 ccacc。请先安装 ccacc', busy: false })
  })
  assert.ok(callouts(panel).includes('没有安装 ccacc'))
  assert.ok(panel.find({ text: /请先安装 ccacc/ }))
  assert.ok(panel.find({ role: 'button', text: '重试' }))
})

/** A worker that refuses an unforced switch while PANE works, recording every request. */
function refusingHost(switches: unknown[]) {
  return host(LIST, {
    'ccacc.switch': (input: { name: string; force?: boolean }) => {
      switches.push(input)
      return input.force ? { started: true } : { started: false, reason: '有 1 个 Claude 正在工作', working: { agents: [PANE], unchecked: [] } }
    }
  })
}

const MULTI: ListAnswer = {
  ...LIST,
  accounts: [...(LIST.ok ? LIST.accounts : []), { name: 'other', email: null, plan: 'Pro', weeklyResetAt: null, loginExpiresAt: null, active: false }]
}

test('confirm: choosing another account drops the pending confirmation; force only for the warned account', async () => {
  const switches: unknown[] = []
  const switchHandler = (input: { name: string; force?: boolean }) => {
    switches.push(input)
    return input.force ? { started: true } : { started: false, reason: '有 1 个 Claude 正在工作', working: { agents: [PANE], unchecked: [] } }
  }
  panel = await mount(panelModule, { host: host(MULTI, { 'ccacc.switch': switchHandler }) })
  await panel.press(switchButton)
  assert.ok(panel.find({ role: 'button', text: '仍然切换' }))
  await panel.select({ label: '账号' }, 'other')
  assert.equal(panel.find({ role: 'button', text: '仍然切换' }), null)
  assert.ok(panel.find(switchButton))
  await panel.press(switchButton)
  // Back to home: still asks again, because other's warning is not home's.
  await panel.select({ label: '账号' }, 'home')
  assert.ok(panel.find(switchButton))
  await panel.press(switchButton)
  await panel.press({ role: 'button', text: '仍然切换' })
  assert.deepEqual(switches, [{ name: 'home', inherit: true }, { name: 'other', inherit: true }, { name: 'home', inherit: true }, { name: 'home', inherit: true, force: true }])
})

test('confirm: refreshing the list drops the pending confirmation', async () => {
  const switches: unknown[] = []
  panel = await mount(panelModule, { host: refusingHost(switches) })
  await panel.press(switchButton)
  assert.ok(panel.find({ role: 'button', text: '仍然切换' }))
  await panel.press({ label: '刷新账号列表' })
  assert.equal(panel.find({ role: 'button', text: '仍然切换' }), null)
  await panel.press(switchButton)
  assert.deepEqual(switches, [{ name: 'home', inherit: true }, { name: 'home', inherit: true }])
})

test('workspaces that could not be checked are named, and need the second press', async () => {
  const switches: unknown[] = []
  panel = await mount(panelModule, {
    host: host(LIST, {
      'ccacc.switch': (input: { name: string; force?: boolean }) => {
        switches.push(input)
        return input.force
          ? { started: true }
          : { started: false, reason: '读不到这些工作区的 agent 列表：wt-two', working: { agents: [], unchecked: ['wt-two'] } }
      }
    })
  })
  await panel.press(switchButton)
  assert.ok(callouts(panel).includes('没法确认有没有 Claude 正在工作'))
  assert.ok(panel.find({ text: '读不到这些工作区的 agent 列表：wt-two' }))
  await panel.press({ role: 'button', text: '仍然切换' })
  assert.deepEqual(switches, [{ name: 'home', inherit: true }, { name: 'home', inherit: true, force: true }])
})
