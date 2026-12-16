import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'
import type { ListAnswer, SwitchResult, SwitchState } from './protocol.ts'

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
  failures: [{ title: 'Lost one', workspace: 'wt-two', reason: '找不到会话记录文件' }],
  leftOpen: [{ title: 'Chat about docs', workspace: 'wt-two', reason: '旧的聊天标签页' }],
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
      ...extra
    }
  })
}

const switchButton = { role: 'button', text: '确认切换' } as const

/** The account details KeyValue as { label: value }. */
function detailsOf(p: TestPanel): Record<string, unknown> {
  const items = (p.find({ type: 'KeyValue' })?.props.items ?? []) as { label: string; value: unknown }[]
  return Object.fromEntries(items.map((item) => [item.label, item.value]))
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
    ['work · Max (当前)', 'home · 未知套餐']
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
  assert.ok(panel.find({ text: /Lost one（wt-two）：找不到会话记录文件/ }))
  assert.ok(panel.find({ text: /Chat about docs（wt-two）：旧的聊天标签页/ }))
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
