// The real worker over a mock host, running fake ccacc and orca scripts as child processes.
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import * as main from '../src/worker.ts'
import { commandExists } from '../src/worker.ts'
import { STATE_KEY } from '../src/worker.ts'
import { AGENTS, makeClaudeDir, makeFakeClis, WORKSPACES } from './support.ts'

function setup() {
  const env = makeClaudeDir()
  const clis = makeFakeClis(env.root)
  process.env.CLAUDE_CONFIG_DIR = env.claudeDir
  // No real Orca app: the chat bridge finds no internals and chats get new chats, as before 0.1.3.
  process.env.CCACC_ORCA_EXEC = join(env.root, 'NoOrca.app', 'Contents', 'MacOS', 'NoOrca')
  const host = mockHost({
    settings: { ccaccPath: clis.ccacc, orcaPath: clis.orca, handoffDir: env.handoffDir },
    results: {
      'workspace.list': () => WORKSPACES,
      'agents.list': (params: { workspaceId: string }) => AGENTS[params.workspaceId]
    }
  })
  return { env, clis, host }
}

/** The switch runs after the request answers; wait for its finished post. */
async function finished(worker: TestWorker): Promise<Record<string, unknown>> {
  for (let i = 0; i < 200; i++) {
    const post = worker.posts.find((p) => p.event === 'ccacc.switch.finished')
    if (post) return post.payload as Record<string, unknown>
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('the switch never finished')
}

test('lists ccacc accounts through the configured path', async () => {
  const { host } = setup()
  const worker = await mountWorker(main, { host })
  const answer = await worker.request('ccacc.list')
  assert.equal(answer.ok, true)
  if (answer.ok) {
    assert.equal(answer.active, 'work')
    assert.deepEqual(
      answer.accounts.map((a) => [a.name, a.plan, a.active]),
      [
        ['work', 'Max', true],
        ['home', 'Pro', false]
      ]
    )
  }
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('a missing ccacc is an error answer, not a throw', async () => {
  const host = mockHost({ settings: { ccaccPath: '/nonexistent/ccacc' } })
  const worker = await mountWorker(main, { host })
  const answer = await worker.request('ccacc.list')
  assert.equal(answer.ok, false)
  if (!answer.ok) {
    assert.equal(answer.missing, true)
    assert.match(answer.error, /没有找到 ccacc。请先安装 ccacc/)
  }
  await worker.deactivate()
})

const WORKING = {
  ...AGENTS,
  'identity:fake-two': {
    agents: [
      { terminalId: null, title: 'Chat about docs', agent: 'claude', state: 'blocked', stateStartedAt: 1, sessionId: '30000000-0000-4000-8000-000000000003' },
      { terminalId: null, title: 'Lost one', agent: 'claude', state: 'waiting', stateStartedAt: 1, sessionId: '40000000-0000-4000-8000-000000000004' }
    ]
  }
}

function workingHost() {
  const { host, clis } = setup()
  const working = mockHost({
    settings: host.data().settings as Record<string, string>,
    results: {
      'workspace.list': () => WORKSPACES,
      'agents.list': (params: { workspaceId: string }) => WORKING[params.workspaceId as keyof typeof WORKING],
      'terminal.focus': () => ({ focused: true }),
      'workspace.open': () => ({ opened: true })
    }
  })
  return { host: working, clis }
}

test('lists local Claude agents that are working or blocked, not codex, waiting, done or remote ones', async () => {
  const worker = await mountWorker(main, { host: workingHost().host })
  const { agents, unchecked } = await worker.request('ccacc.working')
  assert.deepEqual(unchecked, [])
  assert.deepEqual(agents, [
    { title: 'Fix login', bot: false, project: 'ccacc', workspace: 'wt-one', workspaceId: 'repo1::/fake/wt-one', terminalId: 'term_running', state: 'working' },
    { title: 'Chat about docs', bot: false, project: null, workspace: 'wt-two', workspaceId: 'identity:fake-two', terminalId: null, state: 'blocked' }
  ])
  await worker.deactivate()
})

test('focus: a pane by terminal.focus, a chat by workspace.open', async () => {
  const { host } = workingHost()
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('ccacc.focus', { workspaceId: 'repo1::/fake/wt-one', terminalId: 'term_running' }), { ok: true })
  assert.deepEqual(await worker.request('ccacc.focus', { workspaceId: 'identity:fake-two', terminalId: null }), { ok: true })
  assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'term_running' }])
  assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'identity:fake-two' }])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('switch: refuses while Claude agents work, unless forced', async () => {
  const { host, clis } = workingHost()
  const worker = await mountWorker(main, { host })
  const refused = await worker.request('ccacc.switch', { name: 'home' })
  assert.equal(refused.started, false)
  if (!refused.started) {
    assert.match(refused.reason, /有 2 个 Claude 正在工作/)
    assert.deepEqual(
      refused.working?.agents.map((a) => a.title),
      ['Fix login', 'Chat about docs']
    )
  }
  // Nothing ran: no ccacc use, and the state is idle.
  assert.equal((await worker.request('ccacc.state')).running, false)
  assert.deepEqual(worker.posts, [])
  assert.ok(!existsSync(clis.log) || !readFileSync(clis.log, 'utf8').includes('ccacc use'))
  await worker.deactivate()
})

test('switch: runs ccacc use, opens new sessions with the orca CLI, closes the running pane, notifies', async () => {
  const { clis, host } = setup()
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('ccacc.switch', { name: 'home', force: true }), { started: true })
  const result = await finished(worker)
  assert.equal(result.ok, true)
  // Two terminals; the chat gets no new chat (no Orca internals here), it is listed instead.
  assert.equal(result.opened, 2)

  const calls = readFileSync(clis.log, 'utf8').trim().split('\n')
  assert.equal(calls[0], 'ccacc list --json')
  assert.equal(calls[1], 'orca account list --agent claude --json')
  assert.equal(calls[2], 'ccacc use home --close-claude')
  assert.equal(calls.filter((c) => c.startsWith('orca agent launch --agent claude')).length, 2)
  assert.ok(calls.includes('orca terminal close --terminal term_running --json'))

  const notes = host.callsOf('notifications.show') as { title: string; body: string }[]
  assert.equal(notes.length, 1)
  assert.equal(notes[0]!.title, 'Claude 账号已切换')
  assert.ok(worker.posts.some((p) => p.event === 'ccacc.switch.progress'))
  const state = await worker.request('ccacc.state')
  assert.equal(state.running, false)
  assert.deepEqual(state.result, result)
  assert.equal((host.data().storage[STATE_KEY] as { running: boolean }).running, false)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('switch: a failing ccacc use launches nothing and reports the error', async () => {
  const { clis, host } = setup()
  writeFileSync(join(clis.log, '..', 'fail-use'), '')
  const worker = await mountWorker(main, { host })
  await worker.request('ccacc.switch', { name: 'home', force: true })
  const result = await finished(worker)
  assert.equal(result.ok, false)
  assert.equal(result.error, 'ccacc use 失败：ccacc: no such account')
  const calls = readFileSync(clis.log, 'utf8')
  assert.ok(!calls.includes('orca agent') && !calls.includes('orca terminal'))
  const notes = host.callsOf('notifications.show') as { title: string }[]
  assert.equal(notes[0]!.title, 'Claude 账号切换失败')
  await worker.deactivate()
})

test('clear forgets the last result, and is refused while a switch runs', async () => {
  const { host } = setup()
  const worker = await mountWorker(main, { host })
  await worker.request('ccacc.switch', { name: 'home', force: true })
  assert.deepEqual(await worker.request('ccacc.clear'), { ok: false, reason: '切换还在进行，结束后才能清除' })
  await finished(worker)
  assert.ok((await worker.request('ccacc.state')).result)
  assert.deepEqual(await worker.request('ccacc.clear'), { ok: true })
  const state = await worker.request('ccacc.state')
  assert.equal(state.running, false)
  assert.equal(state.result, null)
  assert.equal((host.data().storage[STATE_KEY] as { result: unknown }).result, null)
  await worker.deactivate()
})

test('a switch cut short by a worker restart is reported as interrupted, never as running', async () => {
  const { host } = setup()
  // What the previous worker stored when it started, before it died.
  const seeded = mockHost({
    storage: { [STATE_KEY]: { running: true, account: 'home', startedAt: Date.now() - 1000, result: null } },
    settings: host.data().settings as Record<string, string>
  })
  const worker = await mountWorker(main, { host: seeded })
  const state = await worker.request('ccacc.state')
  assert.equal(state.running, false)
  assert.equal(state.result?.ok, false)
  assert.match(state.result?.error ?? '', /上一次切换没有正常结束/)
  const list = await worker.request('ccacc.list')
  assert.equal(list.busy, false)
  // The record is settled, and a new switch may start.
  assert.equal((seeded.data().storage[STATE_KEY] as { running: boolean }).running, false)
  assert.deepEqual(await worker.request('ccacc.state'), state)
  await worker.deactivate()
})

test('while a switch runs, state says running', async () => {
  const { host } = setup()
  const worker = await mountWorker(main, { host })
  await worker.request('ccacc.switch', { name: 'home', force: true })
  const during = await worker.request('ccacc.state')
  assert.equal(during.running, true)
  assert.equal(during.account, 'home')
  assert.deepEqual(await worker.request('ccacc.switch', { name: 'home' }), { started: false, reason: '已经有一次切换在进行' })
  await finished(worker)
  assert.equal((await worker.request('ccacc.state')).running, false)
  await worker.deactivate()
})

test('a switch held by another (restarted-away) process shows as running and blocks a new one', async () => {
  const { spawn } = await import('node:child_process')
  const { env, host } = setup()
  const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' })
  try {
    // The previous worker died; its ccacc child (here: sleeper) still runs and holds the lock.
    writeFileSync(`${env.handoffDir}.lock`, JSON.stringify({ pids: [999999, sleeper.pid], account: 'home', startedAt: 5 }))
    const seeded = mockHost({
      storage: { [STATE_KEY]: { running: true, account: 'home', startedAt: 5, result: null } },
      settings: host.data().settings as Record<string, string>
    })
    const worker = await mountWorker(main, { host: seeded })
    const state = await worker.request('ccacc.state')
    assert.equal(state.running, true)
    assert.equal(state.account, 'home')
    assert.equal((await worker.request('ccacc.list')).busy, true)
    const answer = await worker.request('ccacc.switch', { name: 'home', force: true })
    assert.equal(answer.started, false)
    if (!answer.started) assert.match(answer.reason, /切换到 home 的切换还在进行/)
    sleeper.kill('SIGKILL')
    await new Promise((resolve) => sleeper.once('exit', resolve))
    // Its process is gone: the stored switch is now reported as interrupted.
    const after = await worker.request('ccacc.state')
    assert.equal(after.running, false)
    assert.match(after.result?.error ?? '', /上一次切换没有正常结束/)
    await worker.deactivate()
  } finally {
    sleeper.kill('SIGKILL')
  }
})

test('switch: an agent list that fails to read counts as unknown, not idle', async () => {
  const { host: base, clis } = workingHost()
  let calls = 0
  const host = mockHost({
    settings: base.data().settings as Record<string, string>,
    results: {
      'workspace.list': () => WORKSPACES,
      // The first read times out; every later one would show a working agent.
      'agents.list': (params: { workspaceId: string }) => {
        if (params.workspaceId === 'repo1::/fake/wt-one' && ++calls === 1) throw new Error('timeout')
        return WORKING[params.workspaceId as keyof typeof WORKING]
      }
    }
  })
  const worker = await mountWorker(main, { host })
  const refused = await worker.request('ccacc.switch', { name: 'home' })
  assert.equal(refused.started, false)
  if (!refused.started) {
    assert.deepEqual(refused.working?.unchecked, ['wt-one'])
    assert.match(refused.reason, /读不到这些工作区的 agent 列表：wt-one/)
  }
  assert.ok(!existsSync(clis.log) || !readFileSync(clis.log, 'utf8').includes('ccacc use'))
  await worker.deactivate()
})

test('switch: an unreadable workspace list also refuses without force', async () => {
  const { host: base } = workingHost()
  const host = mockHost({
    settings: base.data().settings as Record<string, string>,
    results: {
      'workspace.list': () => {
        throw new Error('boom')
      }
    }
  })
  const worker = await mountWorker(main, { host })
  const refused = await worker.request('ccacc.switch', { name: 'home' })
  assert.equal(refused.started, false)
  if (!refused.started) assert.equal(refused.working?.unchecked.length, 1)
  await worker.deactivate()
})

test('focus: a terminal that is gone falls back to opening its workspace', async () => {
  const { host: base } = workingHost()
  const host = mockHost({
    settings: base.data().settings as Record<string, string>,
    results: {
      'terminal.focus': () => {
        throw new Error('no live terminal has this id')
      },
      'workspace.open': () => ({ opened: true })
    }
  })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('ccacc.focus', { workspaceId: 'folder:bot', terminalId: 'term_gone' }), { ok: true })
  assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'folder:bot' }])
  await worker.deactivate()
})

test('focus: focused:false from Orca is reported as not ok', async () => {
  const { host: base } = workingHost()
  const host = mockHost({
    settings: base.data().settings as Record<string, string>,
    results: { 'terminal.focus': () => ({ focused: false }) }
  })
  const worker = await mountWorker(main, { host })
  const answer = await worker.request('ccacc.focus', { workspaceId: 'repo1::/fake/wt-one', terminalId: 'term_running' })
  assert.equal(answer.ok, false)
  if (!answer.ok) assert.match(answer.reason, /没能跳到它的终端/)
  await worker.deactivate()
})

test('a bare ccacc command name is found on the runner PATH', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccacc-path-test-'))
  writeFileSync(join(dir, 'ccacc'), '#!/bin/sh\n')
  chmodSync(join(dir, 'ccacc'), 0o755)
  writeFileSync(join(dir, 'not-exec'), '')
  assert.equal(commandExists('ccacc', `/nonexistent:${dir}`), true)
  assert.equal(commandExists('not-exec', dir), false)
  assert.equal(commandExists('ccacc', '/nonexistent'), false)
  assert.equal(commandExists(join(dir, 'ccacc')), true)
  assert.equal(commandExists('/nonexistent/ccacc'), false)
})
