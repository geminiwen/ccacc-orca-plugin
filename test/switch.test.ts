import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { RunResult, Runner } from '../src/run.ts'
import { handoffPrompt, parseAccountList, performSwitch, type SwitchDeps } from '../src/switch.ts'
import { AGENTS, CHAT, LIST_JSON, makeClaudeDir, MISSING, OLD_ACCOUNT, OLD_EMAIL, OLD_ORG, RUNNING, SLEEPING, WORKSPACES } from './support.ts'

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })

function harness(options: { useResult?: RunResult; launchFails?: string } = {}) {
  const env = makeClaudeDir()
  const events: string[] = []
  const launches: string[][] = []
  const run: Runner = async (command, args) => {
    if (command === 'ccacc' && args[0] === 'list') {
      events.push('ccacc list')
      return ok(JSON.stringify(LIST_JSON))
    }
    if (command === 'ccacc' && args[0] === 'use') {
      // The handoff files must already exist when the switch runs.
      const written = existsSync(env.handoffDir) ? readdirSync(env.handoffDir).sort() : []
      events.push(`ccacc ${args.join(' ')} [handoffs: ${written.length}]`)
      return options.useResult ?? ok()
    }
    if (command === 'orca' && args[0] === 'agent') {
      launches.push([...args])
      events.push(`orca agent launch ${args[args.indexOf('--surface') + 1]}`)
      if (options.launchFails && args.some((arg) => arg.includes(options.launchFails!))) {
        return { code: 1, stdout: '{"ok":false,"error":{"code":"x","message":"launch refused"}}', stderr: '' }
      }
      return ok('{"ok":true,"result":{"outcome":{"kind":"terminal","handle":"term_new"}}}')
    }
    if (command === 'orca' && args[0] === 'terminal') {
      events.push(`orca terminal close ${args[3]}`)
      return ok('{"ok":true}')
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`)
  }
  const deps: SwitchDeps = {
    host: {
      async call(method, params) {
        if (method === 'workspace.list') {
          events.push('workspace.list')
          return WORKSPACES
        }
        if (method === 'agents.list') {
          const id = (params as { workspaceId: string }).workspaceId
          events.push(`agents.list ${id}`)
          return AGENTS[id]
        }
        throw new Error(`unexpected host call ${method}`)
      }
    },
    run,
    ccaccPath: 'ccacc',
    orcaPath: 'orca',
    handoffDir: env.handoffDir,
    claudeDir: env.claudeDir,
    claudeJsonPath: env.claudeJson,
    progress: () => {},
    log: () => {}
  }
  return { env, events, launches, deps }
}

test('snapshot, then handoff files, then ccacc, then launches, then closing the running pane', async () => {
  const { env, events, launches, deps } = harness()
  const result = await performSwitch(deps, 'home')

  assert.equal(result.ok, true)
  assert.equal(result.opened, 3)
  assert.deepEqual(events, [
    'ccacc list',
    'workspace.list',
    'agents.list repo1::/fake/wt-one',
    'agents.list identity:fake-two',
    // the SSH workspace is never asked
    'ccacc use home --close-claude [handoffs: 3]',
    'orca agent launch terminal',
    'orca agent launch terminal',
    'orca agent launch chat',
    'orca terminal close term_running'
  ])

  // Each launch: the same worktree, the surface the old session used, the handoff prompt.
  const bySession = new Map(launches.map((args) => [args[args.indexOf('--prompt') + 1], args]))
  const promptFor = (id: string) => handoffPrompt(join(env.handoffDir, `${id}.md`))
  assert.deepEqual(bySession.get(promptFor(RUNNING)), [
    'agent', 'launch', '--agent', 'claude', '--worktree', 'id:repo1::/fake/wt-one', '--surface', 'terminal', '--prompt', promptFor(RUNNING), '--json'
  ])
  assert.deepEqual(bySession.get(promptFor(SLEEPING))?.slice(4, 8), ['--worktree', 'id:repo1::/fake/wt-one', '--surface', 'terminal'])
  assert.deepEqual(bySession.get(promptFor(CHAT))?.slice(4, 8), ['--worktree', 'identity:fake-two', '--surface', 'chat'])

  // The session without a transcript is reported, and old chats and sleeping panes are left.
  assert.deepEqual(result.failures, [{ title: 'Lost one', workspace: 'wt-two', reason: '找不到会话记录文件' }])
  assert.deepEqual(
    result.leftOpen.map((n) => [n.title, n.reason]),
    [
      ['Old plan', '旧的休眠终端'],
      ['Chat about docs', '旧的聊天标签页']
    ]
  )
  assert.ok(!existsSync(join(env.handoffDir, `${MISSING}.md`)))
})

test('handoff files are private and carry none of the old identifiers', async () => {
  const { env, deps } = harness()
  await performSwitch(deps, 'home')
  assert.equal(statSync(env.handoffDir).mode & 0o777, 0o700)
  for (const id of [RUNNING, SLEEPING, CHAT]) {
    const path = join(env.handoffDir, `${id}.md`)
    assert.equal(statSync(path).mode & 0o777, 0o600)
    const text = readFileSync(path, 'utf8')
    assert.ok(text.startsWith('# previous context'))
    for (const secret of [OLD_EMAIL, OLD_ACCOUNT, OLD_ORG, id]) assert.ok(!text.includes(secret), `${secret} leaked`)
    assert.ok(text.includes('[old-account-email]') && text.includes('[old-session-id]') && text.includes('[old-account-id]'))
  }
})

test('a failed ccacc use opens and closes nothing and reports stderr without colour codes', async () => {
  const { events, launches, deps } = harness({ useResult: { code: 2, stdout: '', stderr: '\u001b[31mccacc: no such account\u001b[0m\n' } })
  const result = await performSwitch(deps, 'home')
  assert.equal(result.ok, false)
  assert.equal(result.error, 'ccacc use 失败：ccacc: no such account')
  assert.equal(launches.length, 0)
  assert.ok(!events.some((e) => e.startsWith('orca')))
})

test('a failed launch is listed and its old running pane is kept', async () => {
  const { events, deps } = harness({ launchFails: RUNNING })
  const result = await performSwitch(deps, 'home')
  assert.equal(result.ok, true)
  assert.equal(result.opened, 2)
  assert.ok(!events.includes('orca terminal close term_running'))
  assert.ok(result.failures.some((f) => f.title === 'Fix login' && f.reason.includes('launch refused')))
  assert.ok(result.leftOpen.some((n) => n.title === 'Fix login'))
})

test('switching to the active account or an unknown one does nothing', async () => {
  for (const target of ['work', 'nobody']) {
    const { events, deps } = harness()
    const result = await performSwitch(deps, target)
    assert.equal(result.ok, false)
    assert.deepEqual(events, ['ccacc list'])
  }
})

test('parseAccountList keeps nulls and marks the active account', () => {
  const listed = parseAccountList(JSON.stringify(LIST_JSON))
  assert.equal(listed.active, 'work')
  assert.deepEqual(listed.accounts[1], {
    name: 'home',
    email: 'new.owner@example.test',
    plan: 'Pro',
    weeklyResetAt: null,
    loginExpiresAt: null,
    active: false
  })
  assert.throws(() => parseAccountList('Accounts:\n  work'), /不是 JSON/)
})
