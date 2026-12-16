import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { RunResult, Runner } from '../src/run.ts'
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
  agents?: Record<string, unknown>
}

function harness(options: HarnessOptions = {}) {
  const env = makeClaudeDir()
  const events: string[] = []
  const launches: string[][] = []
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
          const answer = (options.agents ?? AGENTS)[id]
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
      ['Old plan', '旧的休眠终端：会话记录已随旧账号移走，唤醒后接不上原来的对话，请直接关闭'],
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
    const secrets = [
      OLD_EMAIL,
      encodeURIComponent(OLD_EMAIL),
      BACKUP_EMAIL,
      OLD_ACCOUNT,
      OLD_ACCOUNT.replace(/-/g, ''),
      OLD_ORG,
      OLD_NAME,
      OLD_DISPLAY,
      OLD_ORG_NAME,
      id
    ]
    for (const secret of secrets) assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), `${secret} leaked`)
    for (const placeholder of ['[old-account-email]', '[old-session-id]', '[old-account-id]', '[old-account-name]', '[old-org-name]']) {
      assert.ok(text.includes(placeholder), `${placeholder} missing`)
    }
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

test('refuses before anything when the old login cannot be identified', async () => {
  const h = harness({
    listJson: { ...LIST_JSON, accounts: LIST_JSON.accounts.map((a) => ({ ...a, email: null })) }
  })
  writeFileSync(h.env.claudeJson, JSON.stringify({ oauthAccount: { displayName: 'someone' } }))
  rmSync(join(h.env.claudeDir, 'accounts'), { recursive: true })
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /读不到当前登录账号的邮箱或账号 ID/)
  assert.deepEqual(h.events, ['ccacc list'])
  assertRefused(h.events, h.env)
})

test('the ccacc backup alone is enough to identify the old login', async () => {
  const h = harness({ listJson: { ...LIST_JSON, accounts: LIST_JSON.accounts.map((a) => ({ ...a, email: null })) } })
  writeFileSync(h.env.claudeJson, '{}')
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, true)
  const text = readFileSync(join(h.env.handoffDir, `${RUNNING}.md`), 'utf8')
  assert.ok(!text.includes(BACKUP_EMAIL))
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
