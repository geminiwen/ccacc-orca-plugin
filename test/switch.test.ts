import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { runProcess, type RunResult, type Runner } from '../src/run.ts'
import { pidAlive } from '../src/lock.ts'
import { handoffPrompt, parseAccountList, performSwitch, type SwitchDeps } from '../src/switch.ts'
import {
  AGENTS,
  BACKUP_EMAIL,
  CHAT,
  LIST_JSON,
  makeClaudeDir,
  MISSING,
  OLD_ACCOUNT,
  OLD_DISPLAY,
  OLD_EMAIL,
  OLD_NAME,
  OLD_ORG,
  OLD_ORG_NAME,
  RUNNING,
  SLEEPING,
  WORKSPACES
} from './support.ts'

const SYSTEM_ACCOUNT = '{"ok":true,"result":{"accounts":[],"activeAccountId":null,"activeAccountIdsByRuntime":{"host":null,"wsl":{}}}}'
const DELIVERED = '{"ok":true,"result":{"outcome":{"kind":"terminal","handle":"term_new"},"prompt":{"outcome":"handed-to-terminal"}}}'

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })

interface HarnessOptions {
  useResult?: RunResult
  launchFails?: string
  /** A session id whose launch answers without a delivered prompt. */
  promptLost?: string
  accountAnswer?: RunResult
  listJson?: unknown
  workspaces?: unknown
  /** A fixed table, or one per call (1-based count of agents.list calls). */
  agents?: Record<string, unknown> | ((call: number) => Record<string, unknown>)
}

function harness(options: HarnessOptions = {}) {
  const env = makeClaudeDir()
  const events: string[] = []
  const launches: string[][] = []
  let agentsCalls = 0
  const run: Runner = async (command, args) => {
    if (command === 'ccacc' && args[0] === 'list') {
      events.push('ccacc list')
      return ok(JSON.stringify(options.listJson ?? LIST_JSON))
    }
    if (command === 'orca' && args[0] === 'account') {
      events.push('orca account list')
      return options.accountAnswer ?? ok(SYSTEM_ACCOUNT)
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
      if (options.promptLost && args.some((arg) => arg.includes(options.promptLost!))) {
        return ok('{"ok":true,"result":{"outcome":{"kind":"terminal","handle":"term_new"},"prompt":{"outcome":"not-delivered"}}}')
      }
      return ok(DELIVERED)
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
          return options.workspaces ?? WORKSPACES
        }
        if (method === 'agents.list') {
          const id = (params as { workspaceId: string }).workspaceId
          events.push(`agents.list ${id}`)
          agentsCalls++
          const table = typeof options.agents === 'function' ? options.agents(agentsCalls) : (options.agents ?? AGENTS)
          const answer = table[id]
          if (answer instanceof Error) throw answer
          return answer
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
    lockPath: join(env.root, 'switch.lock'),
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
    'orca account list',
    'workspace.list',
    'agents.list repo1::/fake/wt-one',
    'agents.list identity:fake-two',
    // the SSH workspace is never asked; MISSING (no transcript) gets one more try...
    'workspace.list',
    'agents.list repo1::/fake/wt-one',
    'agents.list identity:fake-two',
    // ...and the next check finds nothing new
    'workspace.list',
    'agents.list repo1::/fake/wt-one',
    'agents.list identity:fake-two',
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
      ['Old plan', '旧的休眠终端：会话记录已随旧账号移走，唤醒后接不上原来的对话，请直接关闭'],
      ['Chat about docs', '旧的聊天标签页']
    ]
  )
  assert.ok(!existsSync(join(env.handoffDir, `${MISSING}.md`)))
})

test('without inheriting, only ccacc use runs: no snapshot, no handoff, no launch, no pane closed', async () => {
  const { env, events, launches, deps } = harness()
  const result = await performSwitch(deps, 'home', { inherit: false })
  assert.equal(result.ok, true)
  assert.equal(result.inherited, false)
  assert.equal(result.opened, 0)
  assert.deepEqual(events, ['ccacc list', 'orca account list', 'ccacc use home --close-claude [handoffs: 0]'])
  assert.deepEqual(launches, [])
  assert.deepEqual(result.failures, [])
  assert.deepEqual(result.leftOpen, [])
  assert.ok(!existsSync(env.handoffDir))
})

test('without inheriting, an unknown login is no reason to refuse: nothing is written to scrub', async () => {
  const { env, events, deps } = harness()
  writeFileSync(env.claudeJson, JSON.stringify({}))
  const result = await performSwitch(deps, 'home', { inherit: false })
  assert.equal(result.ok, true)
  assert.ok(events.includes('ccacc use home --close-claude [handoffs: 0]'))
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
    const secrets = [
      OLD_EMAIL,
      encodeURIComponent(OLD_EMAIL),
      OLD_ACCOUNT,
      OLD_ACCOUNT.replace(/-/g, ''),
      OLD_ORG,
      id
    ]
    for (const secret of secrets) assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), `${secret} leaked`)
    for (const placeholder of ['[old-account-email]', '[old-session-id]', '[old-account-id]']) {
      assert.ok(text.includes(placeholder), `${placeholder} missing`)
    }
    // Names are left alone (they collide with ordinary words and code).
    for (const name of [OLD_NAME, OLD_DISPLAY, OLD_ORG_NAME]) assert.ok(text.includes(name), `${name} was scrubbed`)
    assert.ok(!text.includes('[old-account-name]') && !text.includes('[old-org-name]'))
  }
})

test('a failed ccacc use opens and closes nothing and reports stderr without colour codes', async () => {
  const { events, launches, deps } = harness({ useResult: { code: 2, stdout: '', stderr: '\u001b[31mccacc: no such account\u001b[0m\n' } })
  const result = await performSwitch(deps, 'home')
  assert.equal(result.ok, false)
  assert.equal(result.error, 'ccacc use 失败：ccacc: no such account')
  assert.equal(launches.length, 0)
  assert.ok(!events.some((e) => e.startsWith('orca agent') || e.startsWith('orca terminal')))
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

/** A refused switch: ccacc never ran its `use`, no handoff was written, nothing was launched. */
function assertRefused(events: readonly string[], env: { handoffDir: string }) {
  assert.ok(!events.some((e) => e.startsWith('ccacc use')), 'ccacc use ran')
  assert.ok(!events.some((e) => e.startsWith('orca agent') || e.startsWith('orca terminal')), 'orca acted')
  assert.ok(!existsSync(env.handoffDir), 'handoff written')
}

test('refuses before anything unless the email, account id and org id of the login are known', async () => {
  const other = {
    oauthAccount: {
      emailAddress: 'someone.else@example.test',
      accountUuid: 'cccccccc-0000-4000-8000-0000000000cc',
      organizationUuid: 'dddddddd-0000-4000-8000-0000000000dd'
    }
  }
  const cases: [Record<string, unknown>, Record<string, unknown> | null, RegExp][] = [
    // email only, no backup
    [{ oauthAccount: { emailAddress: OLD_EMAIL } }, null, /读不到当前登录账号的账号 ID（accountUuid）、组织 ID（organizationUuid）（/],
    // email and account id, no org id anywhere
    [{ oauthAccount: { emailAddress: OLD_EMAIL, accountUuid: OLD_ACCOUNT } }, { oauthAccount: { emailAddress: OLD_EMAIL } }, /读不到当前登录账号的组织 ID/],
    // account and org ids but no email: the backup cannot be matched, so it is not used
    [{ oauthAccount: { accountUuid: OLD_ACCOUNT, organizationUuid: OLD_ORG } }, { oauthAccount: { emailAddress: OLD_EMAIL } }, /读不到当前登录账号的邮箱（/],
    // a backup of another login is never mixed in
    [{ oauthAccount: { emailAddress: OLD_EMAIL } }, other, /账号 ID（accountUuid）、组织 ID（organizationUuid）.*ccacc 的备份属于另一个邮箱，没有拿来补/],
    // names do not count
    [{ oauthAccount: { displayName: 'someone' } }, { oauthAccount: { fullName: 'Someone Else' } }, /读不到当前登录账号的邮箱、账号 ID（accountUuid）、组织 ID（organizationUuid）/]
  ]
  for (const [live, backup, error] of cases) {
    const h = harness()
    writeFileSync(h.env.claudeJson, JSON.stringify(live))
    if (backup) writeFileSync(join(h.env.claudeDir, 'accounts', 'work.json'), JSON.stringify(backup))
    else rmSync(join(h.env.claudeDir, 'accounts'), { recursive: true })
    const result = await performSwitch(h.deps, 'home')
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', error)
    // ccacc's own list email does not count as identity either.
    assert.deepEqual(h.events, ['ccacc list'])
    assertRefused(h.events, h.env)
  }
})

test('the backup fills fields the live login lacks when its email matches, ignoring case', async () => {
  const h = harness()
  writeFileSync(h.env.claudeJson, JSON.stringify({ oauthAccount: { emailAddress: OLD_EMAIL } }))
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, true)
  const text = readFileSync(join(h.env.handoffDir, `${RUNNING}.md`), 'utf8')
  for (const secret of [OLD_EMAIL, OLD_ACCOUNT, OLD_ACCOUNT.replace(/-/g, ''), OLD_ORG]) assert.ok(!text.includes(secret), `${secret} leaked`)
  // Another login's email in the conversation is not the old account's: it stays.
  assert.ok(text.includes(BACKUP_EMAIL))
})

test('the live login wins over the backup', async () => {
  const { oldIdentity } = await import('../src/switch.ts')
  const h = harness()
  const backup = join(h.env.claudeDir, 'accounts', 'work.json')
  writeFileSync(
    backup,
    JSON.stringify({
      oauthAccount: { emailAddress: OLD_EMAIL, accountUuid: 'eeeeeeee-0000-4000-8000-0000000000ee', organizationUuid: 'ffffffff-0000-4000-8000-0000000000ff' }
    })
  )
  const login = await oldIdentity(h.env.claudeJson, backup)
  assert.deepEqual(login.identity, { emails: [OLD_EMAIL], accountIds: [OLD_ACCOUNT], orgIds: [OLD_ORG] })
  assert.deepEqual(login.missing, [])
})

test('a session opened after the first snapshot gets a handoff before the kill', async () => {
  const late = { terminalId: 'term_late', title: 'Late one', agent: 'claude', state: 'working', stateStartedAt: 2, sessionId: CHAT }
  const withoutChat = {
    ...AGENTS,
    'identity:fake-two': { agents: [] }
  }
  const withChat = { ...AGENTS, 'identity:fake-two': { agents: [late] } }
  // Calls 1-2 are the first snapshot (two local workspaces); the chat appears from call 3 on.
  const h = harness({ agents: (call) => (call <= 2 ? withoutChat : withChat) })
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, true)
  assert.equal(h.events.filter((e) => e === 'workspace.list').length, 3)
  assert.ok(h.events.includes('ccacc use home --close-claude [handoffs: 3]'))
  assert.ok(existsSync(join(h.env.handoffDir, `${CHAT}.md`)))
  assert.ok(h.events.includes('orca terminal close term_late'))
})

test('refuses when new sessions keep appearing', async () => {
  let n = 0
  const h = harness({
    agents: (call) => {
      if (call % 2 === 1) n++
      return {
        ...AGENTS,
        'identity:fake-two': {
          agents: [{ terminalId: 't', title: 'x', agent: 'claude', state: 'working', stateStartedAt: 1, sessionId: `7000000${n}-0000-4000-8000-000000000000` }]
        }
      }
    }
  })
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /一直有新的 Claude 会话打开/)
  assert.equal(h.events.filter((e) => e === 'workspace.list').length, 4)
  assert.ok(!h.events.some((e) => e.startsWith('ccacc use')))
})

test('a second switch is refused while another process holds the lock, and a stale lock is cleared', async () => {
  const { spawn } = await import('node:child_process')
  const h = harness()
  const lockPath = join(h.env.root, 'switch.lock')
  const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' })
  try {
    writeFileSync(lockPath, JSON.stringify({ pids: [999999, sleeper.pid], account: 'home', startedAt: 1 }))
    const refused = await performSwitch(h.deps, 'home')
    assert.equal(refused.ok, false)
    assert.match(refused.error ?? '', new RegExp(`切换到 home 的切换还在进行（进程 999999、${sleeper.pid}）`))
    assert.deepEqual(h.events, [])
  } finally {
    sleeper.kill('SIGKILL')
    await new Promise((resolve) => sleeper.once('exit', resolve))
  }
  // Every pid in it is dead now: the lock is stale and the switch goes ahead, then releases it.
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, true)
  assert.ok(!existsSync(lockPath))
})

test('the lock records the ccacc child pid while it runs', async () => {
  const h = harness()
  const lockPath = join(h.env.root, 'switch.lock')
  let seen: { pids: number[] } | null = null
  const run = h.deps.run
  h.deps.run = async (command, args, options) => {
    if (command === 'ccacc' && args[0] === 'use') {
      options?.onSpawn?.(424242)
      await new Promise((resolve) => setTimeout(resolve, 20))
      seen = JSON.parse(readFileSync(lockPath, 'utf8'))
    }
    return run(command, args, options)
  }
  await performSwitch(h.deps, 'home')
  assert.deepEqual(seen!.pids, [process.pid, 424242])
})

test('refuses when Orca routes Claude to a managed account, or the account cannot be read', async () => {
  const cases: [RunResult, RegExp][] = [
    [ok('{"ok":true,"result":{"accounts":[{"id":"acct1"}],"activeAccountId":"acct1","activeAccountIdsByRuntime":{"host":"acct1","wsl":{}}}}'), /Orca 现在用它自己管理的 Claude 账号/],
    [ok('{"ok":true,"result":{"accounts":[{"id":"acct1"}],"activeAccountId":"acct1"}}'), /Orca 现在用它自己管理的 Claude 账号/],
    [{ code: 1, stdout: '', stderr: 'boom' }, /查不到 Orca 给 Claude 用的是哪个账号（boom）/],
    [ok('{"ok":true,"result":{}}'), /查不到 Orca 给 Claude 用的是哪个账号/],
    [ok('not json'), /查不到 Orca 给 Claude 用的是哪个账号/]
  ]
  for (const [answer, error] of cases) {
    const h = harness({ accountAnswer: answer })
    const result = await performSwitch(h.deps, 'home')
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', error)
    assert.ok(!h.events.includes('workspace.list'))
    assertRefused(h.events, h.env)
  }
})

test('refuses when a session list may be incomplete, naming the workspace', async () => {
  const fifty = { agents: Array.from({ length: 50 }, (_, i) => ({ terminalId: `t${i}`, title: 'x', agent: 'codex', state: 'done', stateStartedAt: 1, sessionId: null })) }
  const cases: [HarnessOptions, RegExp][] = [
    [{ workspaces: { ...WORKSPACES, truncated: true } }, /工作区列表被截断/],
    [{ agents: { ...AGENTS, 'identity:fake-two': new Error('host gone') } }, /wt-two：读不到它的 agent 列表（host gone）/],
    [{ agents: { ...AGENTS, 'identity:fake-two': fifty } }, /wt-two：agent 数量达到 Orca 的上限 50/],
    [
      {
        agents: {
          ...AGENTS,
          'identity:fake-two': { agents: [{ terminalId: 'term_x', title: 'No session yet', agent: 'claude', state: 'working', stateStartedAt: 1, sessionId: null }] }
        }
      },
      /wt-two：Claude 会话「No session yet」还没有会话 ID/
    ]
  ]
  for (const [options, error] of cases) {
    const h = harness(options)
    const result = await performSwitch(h.deps, 'home')
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', error)
    assertRefused(h.events, h.env)
  }
})

test('a stopped Claude session without a session id does not hold the switch back', async () => {
  const agents = {
    ...AGENTS,
    'identity:fake-two': {
      agents: [
        ...(AGENTS['identity:fake-two'] as { agents: object[] }).agents,
        { terminalId: null, title: null, agent: 'claude', state: 'done', stateStartedAt: 1, sessionId: null },
        { terminalId: null, title: null, agent: 'claude', state: 'waiting', stateStartedAt: 1, sessionId: null }
      ]
    }
  }
  const { events, deps } = harness({ agents })
  const result = await performSwitch(deps, 'home')
  assert.equal(result.ok, true)
  assert.equal(result.opened, 3)
  assert.ok(events.includes('ccacc use home --close-claude [handoffs: 3]'))
})

test('a launch whose prompt was not delivered is a failure and keeps the old pane', async () => {
  const h = harness({ promptLost: RUNNING })
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, true)
  assert.equal(result.opened, 2)
  assert.ok(!h.events.includes('orca terminal close term_running'))
  const failure = result.failures.find((f) => f.title === 'Fix login')
  assert.ok(failure && failure.reason.includes('交接提示没有送到（not-delivered）'))
  assert.ok(result.leftOpen.some((n) => n.title === 'Fix login'))
})

test('the surface follows the last entrypoint in the transcript', async () => {
  const { transcriptEntrypoint } = await import('../src/switch.ts')
  assert.equal(transcriptEntrypoint('{"entrypoint":"orca"}\n{"entrypoint":"cli"}'), 'cli')
  assert.equal(transcriptEntrypoint('{"entrypoint":"cli"}\n{"x":1}\n{"entrypoint":"orca"}'), 'orca')
  assert.equal(transcriptEntrypoint('{"x":1}'), null)
})

test('ccacc use is never stopped: the switch waits for it and holds the lock until it exits', async () => {
  const h = harness()
  const lockPath = join(h.env.root, 'switch.lock')
  const slow = join(h.env.root, 'slow-ccacc')
  writeFileSync(slow, '#!/bin/bash\nsleep 1.5\nexit 0\n')
  chmodSync(slow, 0o755)
  let useOptions: Parameters<Runner>[2]
  let ccaccPid = 0
  let lockWhileRunning: { pids: number[] } | null = null
  const run = h.deps.run
  h.deps.run = async (command, args, options) => {
    if (command !== 'ccacc' || args[0] !== 'use') return run(command, args, options)
    useOptions = options
    h.events.push(`ccacc use ${args[1]}`)
    const pending = runProcess(slow, [], {
      ...options,
      onSpawn: (pid) => {
        ccaccPid = pid
        options?.onSpawn?.(pid)
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 600))
    lockWhileRunning = JSON.parse(readFileSync(lockPath, 'utf8'))
    return pending
  }
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, true)
  assert.equal(useOptions?.timeoutMs, null)
  assert.ok(lockWhileRunning!.pids.includes(ccaccPid))
  assert.equal(pidAlive(ccaccPid), false)
  assert.ok(!existsSync(lockPath))
})

test('read-only commands keep a timeout', async () => {
  const h = harness()
  const timeouts: string[] = []
  const run = h.deps.run
  h.deps.run = async (command, args, options) => {
    timeouts.push(`${command} ${args[0]} ${args[1] ?? ''}`.trim() + ` ${options?.timeoutMs === null ? 'none' : typeof options?.timeoutMs}`)
    return run(command, args, options)
  }
  await performSwitch(h.deps, 'home')
  assert.ok(timeouts.includes('ccacc list --json number'))
  assert.ok(timeouts.includes('ccacc use home none'))
  for (const entry of timeouts.filter((e) => e.startsWith('orca'))) assert.match(entry, / number$/)
})

test('a session gone by the final check is not relaunched', async () => {
  const gone = { ...AGENTS, 'identity:fake-two': { agents: [] } }
  // The first listing (calls 1-2) has the chat; the final check (calls 3-4) does not.
  const h = harness({ agents: (call) => (call <= 2 ? AGENTS : gone) })
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, true)
  assert.equal(result.opened, 2)
  assert.ok(!h.events.includes('orca agent launch chat'))
})

/** The agents table with only some of the fixture's Claude sessions listed. */
function only(ids: string[]): Record<string, unknown> {
  const pick = (key: string) => ({
    agents: ((AGENTS[key] as { agents: { sessionId: string; agent: string }[] }).agents).filter(
      (agent) => agent.agent !== 'claude' || ids.includes(agent.sessionId)
    )
  })
  return { ...AGENTS, 'repo1::/fake/wt-one': pick('repo1::/fake/wt-one'), 'identity:fake-two': pick('identity:fake-two') }
}

test('a session seen before its transcript existed is handed over once the transcript appears', async () => {
  // Listings (two agents.list calls each): [A] with no transcript yet, [B], then [A, B] from then on.
  const env0 = harness()
  const chatTranscript = join(env0.env.claudeDir, 'projects', '-fake-wt-two', `${CHAT}.jsonl`)
  const saved = readFileSync(chatTranscript, 'utf8')
  rmSync(chatTranscript)
  const h = env0
  h.deps.host = harness({
    agents: (call) => {
      if (call === 3) writeFileSync(chatTranscript, saved)
      if (call <= 2) return only([CHAT])
      if (call <= 4) return only([RUNNING])
      return only([CHAT, RUNNING])
    }
  }).deps.host
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, true)
  assert.ok(existsSync(join(h.env.handoffDir, `${CHAT}.md`)))
  assert.equal(result.opened, 2)
  assert.deepEqual(result.failures, [])
})

test('a final session whose transcript never appears is reported, not dropped', async () => {
  // [A] with no transcript, [B], [A, B]: A is in the final list but has no handoff.
  const h = harness({ agents: (call) => (call <= 2 ? only([MISSING]) : call <= 4 ? only([RUNNING]) : only([MISSING, RUNNING])) })
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, true)
  assert.equal(result.opened, 1)
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0]!.reason, /找不到会话记录文件/)
  assert.equal(result.failures[0]!.title, 'Lost one')
})

test('a session that moved to another terminal before the kill is launched from the final listing and its pane is not closed', async () => {
  const row = (sessionId: string, terminalId: string | null, title: string) => ({
    terminalId,
    title,
    agent: 'claude',
    state: 'working',
    stateStartedAt: 1,
    sessionId
  })
  const table = (one: unknown[], two: unknown[]) => ({
    ...AGENTS,
    'repo1::/fake/wt-one': { agents: one },
    'identity:fake-two': { agents: two }
  })
  // Listings (two agents.list calls each): [A@term_1], [B@term_2], then [B@term_2, A@term_new].
  const A = RUNNING
  const B = SLEEPING
  const h = harness({
    agents: (call) =>
      call <= 2
        ? table([row(A, 'term_1', 'A')], [])
        : call <= 4
          ? table([row(B, 'term_2', 'B')], [])
          : table([row(B, 'term_2', 'B')], [row(A, 'term_new', 'A moved')])
  })
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, true)
  assert.equal(result.opened, 2)
  const closes = h.events.filter((e) => e.startsWith('orca terminal close'))
  assert.deepEqual(closes, ['orca terminal close term_2'])
  const moved = result.leftOpen.find((note) => note.title === 'A moved')
  assert.ok(moved, JSON.stringify(result.leftOpen))
  assert.match(moved.reason, /换了终端/)
  // Launched in the workspace the final listing shows it in.
  assert.ok(h.launches.some((args) => args.includes('identity:fake-two') && args.includes(handoffPrompt(join(h.env.handoffDir, `${A}.md`)))))
})

test('a session that woke up in a terminal before the kill does not get that terminal closed', async () => {
  const sleeping = { terminalId: null, title: 'Was asleep', agent: 'claude', state: 'done', stateStartedAt: 1, sessionId: RUNNING }
  const awake = { ...sleeping, terminalId: 'term_woke' }
  const table = (agent: unknown) => ({ ...AGENTS, 'repo1::/fake/wt-one': { agents: [agent] }, 'identity:fake-two': { agents: [] } })
  // RUNNING's transcript says cli, so asleep it is a sleeping pane and awake a running one.
  const h = harness({ agents: (call) => (call <= 2 ? table(sleeping) : table(awake)) })
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, true)
  assert.ok(!h.events.some((e) => e.startsWith('orca terminal close')))
  assert.match(result.leftOpen.find((note) => note.title === 'Was asleep')?.reason ?? '', /换了终端/)
})
