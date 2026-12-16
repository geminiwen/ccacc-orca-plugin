// The real worker over a mock host, running fake ccacc and orca scripts as child processes.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import * as main from '../src/worker.ts'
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
  assert.equal(calls[1], 'ccacc use home --close-claude')
  assert.equal(calls.filter((c) => c.startsWith('orca agent launch --agent claude')).length, 3)
  assert.equal(calls[calls.length - 1], 'orca terminal close --terminal term_running --json')

  const notes = host.callsOf('notifications.show') as { title: string; body: string }[]
  assert.equal(notes.length, 1)
  assert.equal(notes[0]!.title, 'Claude 账号已切换')
  assert.ok(worker.posts.some((p) => p.event === 'ccacc.switch.progress'))
  assert.deepEqual(await worker.request('ccacc.lastResult'), result)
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
  assert.ok(!calls.includes('orca '))
  const notes = host.callsOf('notifications.show') as { title: string }[]
  assert.equal(notes[0]!.title, 'Claude 账号切换失败')
  await worker.deactivate()
})
