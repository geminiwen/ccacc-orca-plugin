// The real worker over a mock host, running fake ccacc and orca scripts as child processes.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import * as main from '../src/worker.ts'
import { STATE_KEY } from '../src/worker.ts'
import { AGENTS, makeClaudeDir, makeFakeClis, WORKSPACES } from './support.ts'

function setup() {
  const env = makeClaudeDir()
  const clis = makeFakeClis(env.root)
  process.env.CLAUDE_CONFIG_DIR = env.claudeDir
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
  await worker.deactivate()
})

test('switch: runs ccacc use, opens new sessions with the orca CLI, closes the running pane, notifies', async () => {
  const { clis, host } = setup()
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('ccacc.switch', { name: 'home' }), { started: true })
  const result = await finished(worker)
  assert.equal(result.ok, true)
  assert.equal(result.opened, 3)

  const calls = readFileSync(clis.log, 'utf8').trim().split('\n')
  assert.equal(calls[0], 'ccacc list --json')
  assert.equal(calls[1], 'orca account list --agent claude --json')
  assert.equal(calls[2], 'ccacc use home --close-claude')
  assert.equal(calls.filter((c) => c.startsWith('orca agent launch --agent claude')).length, 3)
  assert.equal(calls[calls.length - 1], 'orca terminal close --terminal term_running --json')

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
  await worker.request('ccacc.switch', { name: 'home' })
  const result = await finished(worker)
  assert.equal(result.ok, false)
  assert.equal(result.error, 'ccacc use 失败：ccacc: no such account')
  const calls = readFileSync(clis.log, 'utf8')
  assert.ok(!calls.includes('orca agent') && !calls.includes('orca terminal'))
  const notes = host.callsOf('notifications.show') as { title: string }[]
  assert.equal(notes[0]!.title, 'Claude 账号切换失败')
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
  await worker.request('ccacc.switch', { name: 'home' })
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
    const answer = await worker.request('ccacc.switch', { name: 'home' })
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
