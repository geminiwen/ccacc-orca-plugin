import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { runProcess, type RunResult, type Runner } from '../src/run.ts'
import { pidAlive } from '../src/lock.ts'
import { handoffPrompt, parseAccountList, performSwitch, summarize, withHeadings, type SwitchDeps } from '../src/switch.ts'
import { chatHandoffPath, chatHandoffPrompt, type ChatBridge } from '../src/chat.ts'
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

/** An Orca chat the fake Orca knows: what `orca agent list` shows and what its history holds. */
export interface FakeChat {
  orcaSessionId: string
  /** The Claude session it resumes from (history's providerSession), null when it has none. */
  claudeId: string | null
  title: string
  workspace: string
  worktreeId: string
  state?: string
  agent?: string
  hostId?: string
  items: { sequence: number; body: unknown }[]
  working?: boolean
  /**
   * Its own name in Orca's record store (bridge names); default its title. `title` is what `orca
   * agent list` shows, which for a bot chat is the bot's name.
   */
  name?: string | null
  /** A bot chat: its bot (= workspace) lists it in `orca bot chats` under this title. */
  botTitle?: string
}

/** A terminal pane the fake Orca knows, for a Claude session: what `orca terminal list` shows. */
export interface FakePane {
  claudeId: string
  orcaSessionId: string
  tabId: string
  leafId: string
  handle: string
  connected: boolean
}

/** By default SLEEPING sleeps in a pane Orca still lists. */
export const SLEEPING_PANE: FakePane = {
  claudeId: SLEEPING,
  orcaSessionId: 'a0000000-0000-4000-8000-0000000000a2',
  tabId: 'tab-sleep',
  leafId: 'leaf-sleep',
  handle: 'term_sleeping',
  connected: false
}

interface HarnessOptions {
  panes?: FakePane[]
  /** Orca chats; with them the fake bridge answers (unless `bridge` says otherwise). */
  chats?: FakeChat[]
  /** Replace the fake bridge's calls; `null` means no bridge at all. */
  bridge?: Partial<ChatBridge> | null
  useResult?: RunResult
  launchFails?: string
  /** A session id whose launch answers without a delivered prompt. */
  promptLost?: string
  accountAnswer?: RunResult
  listJson?: unknown
  workspaces?: unknown
  /** A fixed table, or one per call (1-based count of agents.list calls). */
  agents?: Record<string, unknown> | ((call: number) => Record<string, unknown>)
  /** What `orca terminal show` answers for a handle, per call (1-based); null: an error. */
  paneShow?: (handle: string, call: number) => Record<string, unknown> | null
}

/** An old running pane Orca ran Claude in with exec: it ended with Claude. */
const ENDED_PANE = { connected: false, incarnationId: 'inc-1', lastOutputAt: 1 }

function harness(options: HarnessOptions = {}) {
  const env = makeClaudeDir()
  const events: string[] = []
  const launches: string[][] = []
  let agentsCalls = 0
  const paneShows = new Map<string, number>()
  /** Every Orca session `orca chat rename` was called on. */
  const renamed: string[] = []
  const chats = options.chats ?? []
  const panes = options.panes ?? [{ ...SLEEPING_PANE }]
  const byOrca = (id: string) => chats.find((chat) => chat.orcaSessionId === id)
  const place = (chat: FakeChat) => ({
    orcaSessionId: chat.orcaSessionId,
    kind: 'chat',
    agent: chat.agent ?? 'claude',
    state: chat.state ?? 'done',
    worktreeId: chat.worktreeId,
    workspace: chat.workspace,
    hostId: chat.hostId ?? 'local',
    title: chat.title,
    updatedAt: 1
  })
  const fakeBridge: ChatBridge = {
    async probe() {
      events.push('bridge probe')
      return { ok: true, value: null }
    },
    async history(sessionId) {
      events.push(`bridge history ${sessionId.slice(0, 8)}`)
      const chat = byOrca(sessionId)
      if (!chat) return { ok: false, interface: false, reason: 'agent_session_identity_required' }
      const newest = chat.items.length > 0 ? Math.max(...chat.items.map((i) => i.sequence)) : null
      return { ok: true, value: { items: chat.items, complete: true, providerSessionId: chat.claudeId, working: chat.working === true, newestSequence: newest } }
    },
    async clear(sessionId) {
      events.push(`bridge clear ${sessionId.slice(0, 8)}`)
      const chat = byOrca(sessionId)!
      const last = Math.max(0, ...chat.items.map((i) => i.sequence))
      chat.items.push({ sequence: last + 1, body: { kind: 'status', text: 'Context cleared', presentation: 'context-cleared' } })
      chat.claudeId = null
      return { ok: true, value: { state: 'completed', replacementSessionId: null } }
    },
    async send(sessionId, text) {
      events.push(`bridge send ${sessionId.slice(0, 8)}`)
      const chat = byOrca(sessionId)!
      chat.items.push({ sequence: 1000 + chat.items.length, body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text }] } })
      chat.claudeId = '99999999-0000-4000-8000-000000000099'
      return { ok: true, value: null }
    },
    async names(sessionIds) {
      const value: Record<string, { name: string | null; source: string | null } | null> = {}
      for (const id of sessionIds) {
        const chat = byOrca(id)
        value[id] = chat ? { name: chat.name === undefined ? chat.title : chat.name, source: null } : null
      }
      return { ok: true, value }
    }
  }
  const bridge = options.bridge === null ? null : { ...fakeBridge, ...options.bridge }
  const run: Runner = async (command, args) => {
    if (command === 'orca' && args[0] === 'agent' && args[1] === 'list') {
      events.push('orca agent list')
      return ok(JSON.stringify({ ok: true, result: { agents: chats.map(place), truncated: false } }))
    }
    if (command === 'orca' && args[0] === 'terminal' && args[1] === 'list') {
      events.push('orca terminal list')
      return ok(JSON.stringify({ ok: true, result: { terminals: panes.map((p) => ({ handle: p.handle, tabId: p.tabId, leafId: p.leafId, connected: p.connected })) } }))
    }
    if (command === 'orca' && args[0] === 'agent' && args[1] === 'show') {
      const ref = args[2]!
      events.push(`orca agent show ${ref.replace('orca_session_id:', 'orca:').slice(0, 12)}`)
      const pane = panes.find((p) => p.claudeId === ref || `orca_session_id:${p.orcaSessionId}` === ref)
      if (pane) {
        return ref.startsWith('orca_session_id:')
          ? ok(JSON.stringify({ ok: true, result: { places: [{ orcaSessionId: pane.orcaSessionId, kind: 'terminal', paneKey: `${pane.tabId}:${pane.leafId}`, title: 'x', workspace: 'w', worktreeId: 'w', hostId: 'local' }] } }))
          : { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'agent_provider_id', message: `Address it as orca_session_id:${pane.orcaSessionId}.` } }), stderr: '' }
      }
      if (ref.startsWith('orca_session_id:')) {
        const chat = byOrca(ref.slice('orca_session_id:'.length))
        return chat
          ? ok(JSON.stringify({ ok: true, result: { orcaSessionId: chat.orcaSessionId, kind: 'chat', places: [place(chat)] } }))
          : { code: 1, stdout: '{"ok":false,"error":{"code":"not_found","message":"no such agent"}}', stderr: '' }
      }
      const chat = chats.find((c) => c.claudeId === ref)
      const message = chat
        ? `${ref} is the agent's own conversation id, not its Orca session ID. Address it as orca_session_id:${chat.orcaSessionId}.`
        : 'no such agent'
      return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: chat ? 'agent_provider_id' : 'not_found', message } }), stderr: '' }
    }
    if (command === 'orca' && args[0] === 'bot' && args[1] === 'chats') {
      const bot = args[args.indexOf('--bot') + 1]!
      events.push(`orca bot chats ${bot}`)
      const rows = chats.filter((chat) => chat.botTitle !== undefined && chat.workspace === bot).map((chat) => ({ id: chat.orcaSessionId, title: chat.botTitle }))
      return ok(JSON.stringify({ ok: true, result: { bot: { name: bot }, chats: rows } }))
    }
    if (command === 'orca' && args[0] === 'chat' && args[1] === 'rename') {
      const id = args[args.indexOf('--session') + 1]!
      const name = args[args.indexOf('--name') + 1]!
      events.push(`orca chat rename ${id.slice(0, 8)} ${name}`)
      renamed.push(id)
      const chat = byOrca(id)
      if (!chat) return { code: 1, stdout: '{"ok":false,"error":{"code":"x","message":"no chat"}}', stderr: '' }
      chat.title = name
      chat.name = name
      return ok(JSON.stringify({ ok: true, result: { name, applied: true } }))
    }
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
      if (args[args.indexOf('--surface') + 1] === 'chat') {
        // A new chat: Orca names it from its first message until someone renames it.
        const id = `${String(chats.length + 1).padStart(8, '0')}-1111-4000-8000-000000000000`
        chats.push({ orcaSessionId: id, claudeId: null, title: 'Read /tmp/…', workspace: 'w', worktreeId: 'w', items: [] })
        return ok(JSON.stringify({ ok: true, result: { outcome: { kind: 'structured', sessionId: id, handle: 'h' }, prompt: { outcome: 'journaled' } } }))
      }
      return ok(DELIVERED)
    }
    if (command === 'orca' && args[0] === 'terminal' && args[1] === 'show') {
      // Not an event: a read, asked twice per running pane.
      const handle = args[3]!
      const call = (paneShows.get(handle) ?? 0) + 1
      paneShows.set(handle, call)
      const row = options.paneShow ? options.paneShow(handle, call) : ENDED_PANE
      return row ? ok(JSON.stringify({ ok: true, result: { terminal: { handle, ...row } } })) : { code: 1, stdout: '{"ok":false,"error":{"code":"x","message":"no terminal"}}', stderr: '' }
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
    log: () => {},
    chats: options.chats || options.bridge ? bridge : null,
    stamp: '20261217-000000',
  }
  const originals = new Set(chats.map((chat) => chat.orcaSessionId))
  /** Chats that existed before the switch and got `orca chat rename`: must always be empty. */
  const renamedOriginals = () => renamed.filter((id) => originals.has(id))
  return { env, events, launches, deps, chats, renamed, renamedOriginals }
}

test('snapshot, then handoff files, then ccacc, then launches, then closing the running pane', async () => {
  const { env, events, launches, deps } = harness()
  const result = await performSwitch(deps, 'home')

  assert.equal(result.ok, true)
  assert.equal(result.opened, 2)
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
    // No Orca internals: which Orca chat each chat (or unknown) session is, asked after the kill.
    'orca agent show 30000000-000',
    'orca agent show 40000000-000',
    'orca agent launch terminal',
    'orca agent launch terminal',
    'orca terminal close term_running',
    // The sleeping pane is closed too, found through its Orca session and the terminal list.
    'orca agent show 20000000-000',
    'orca agent show orca:a000000',
    'orca terminal list',
    'orca terminal close term_sleeping'
  ])

  // Each launch: the same worktree, the surface the old session used, the handoff prompt.
  const bySession = new Map(launches.map((args) => [args[args.indexOf('--prompt') + 1], args]))
  const promptFor = (id: string) => handoffPrompt(join(env.handoffDir, `${id}.md`))
  assert.deepEqual(bySession.get(promptFor(RUNNING)), [
    'agent', 'launch', '--agent', 'claude', '--worktree', 'id:repo1::/fake/wt-one', '--surface', 'terminal', '--prompt', promptFor(RUNNING), '--json'
  ])
  assert.deepEqual(bySession.get(promptFor(SLEEPING))?.slice(4, 8), ['--worktree', 'id:repo1::/fake/wt-one', '--surface', 'terminal'])
  // The result lists the new terminal sessions by the session each took over.
  assert.deepEqual(result.openedSessions?.map((o) => o.id).sort(), [RUNNING.slice(0, 8), SLEEPING.slice(0, 8)].sort())
  // A chat never gets a new chat.
  assert.ok(launches.every((args) => args[args.indexOf('--surface') + 1] === 'terminal'))

  // The session without a transcript (an old tab whose records are elsewhere) is not listed at all.
  assert.deepEqual(
    result.failures.map((n) => [n.title, n.workspace, n.id]),
    [['Chat about docs', 'wt-two', CHAT.slice(0, 8)]]
  )
  // No Orca internals here: the chat is not handed over, and says so plainly with the text to send.
  assert.equal(result.failures[0]!.heading, 'wt-two 工作区里，有一个 Claude 聊天没发交接')
  assert.match(result.failures[0]!.reason, /^这个版本的 Orca 不支持在原聊天里交接/)
  assert.match(result.failures[0]!.todo ?? '', /^打开这个聊天，输入 \/clear，再把这段话发给它：这个聊天之前的工作记录在 /)
  assert.deepEqual(result.leftOpen, [])
  assert.equal(result.chatFallback, undefined)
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
    assert.ok(text.startsWith('# Earlier work in'))
    const secrets = [
      OLD_EMAIL,
      encodeURIComponent(OLD_EMAIL),
      OLD_ACCOUNT,
      OLD_ACCOUNT.replace(/-/g, ''),
      OLD_ORG,
      id
    ]
    for (const secret of secrets) assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), `${secret} leaked`)
    for (const placeholder of ['[redacted-email]', '[redacted-session-id]', '[redacted-account-id]']) {
      assert.ok(text.includes(placeholder), `${placeholder} missing`)
    }
    // Names are left alone (they collide with ordinary words and code).
    for (const name of [OLD_NAME, OLD_DISPLAY, OLD_ORG_NAME]) assert.ok(text.includes(name), `${name} was scrubbed`)
    assert.ok(!text.includes('[redacted-name]') && !text.includes('[redacted-org-name]'))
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
  assert.equal(result.opened, 1)
  assert.ok(!events.includes('orca terminal close term_running'))
  const failure = result.failures.find((f) => f.title === 'Fix login')!
  assert.equal(failure.heading, 'ccacc 的 wt-one 工作区里，有一个 Claude 终端没接上')
  assert.match(failure.reason, /插件没能给它开新的 Claude 终端（.*launch refused.*）。旧终端还留着。/)
  assert.match(failure.todo ?? '', /^如果还要接着用它，自己开一个新的 Claude 终端，把这段话发给它：\/.+\.md holds notes from an earlier session/)
  // Said once, among the failures.
  assert.ok(!result.leftOpen.some((n) => n.title === 'Fix login'))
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
      /wt-two：「No session yet」这个会话还没开始对话，插件没法给它做交接/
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
  assert.equal(result.opened, 2)
  assert.ok(events.includes('ccacc use home --close-claude [handoffs: 3]'))
})

test('a launch whose prompt was not delivered is a failure and keeps the old pane', async () => {
  const h = harness({ promptLost: RUNNING })
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, true)
  assert.equal(result.opened, 1)
  assert.ok(!h.events.includes('orca terminal close term_running'))
  const failure = result.failures.find((f) => f.title === 'Fix login')
  assert.ok(failure && failure.reason.includes('交接提示没送进去（not-delivered）'))
  assert.match(failure.todo ?? '', /^打开新开的那个 Claude 终端，把这段话发给它：/)
  assert.ok(!result.leftOpen.some((n) => n.title === 'Fix login'))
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
  assert.equal(result.opened, 1)
  // The chat's handoff is there to send by hand (no Orca internals here, and no new chat).
  assert.deepEqual(result.failures.map((f) => f.title), ['Chat about docs'])
  assert.ok(result.failures[0]!.todo?.includes(chatHandoffPrompt(join(h.env.handoffDir, `${CHAT}.md`))))
})

test('a Claude tab with no transcript and a sleeping pane left open appear in no list of the result, nor in the notification', async () => {
  // MISSING (Lost one) has no transcript; the sleeping pane cannot be found, so it stays open.
  const h = harness({ panes: [] })
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, true)
  const named = JSON.stringify([result.failures, result.leftOpen, result.chats ?? [], result.openedSessions ?? []])
  assert.doesNotMatch(named, /Lost one|40000000/)
  // Only the chat (no Orca internals here) is left for the person; the notification counts just it.
  assert.deepEqual([...result.failures, ...result.leftOpen].map((n) => n.title), ['Chat about docs'])
  assert.match(summarize(result), /有 1 个会话要你处理/)
})

test('a session whose transcript never appears is left out of the result, with one log line', async () => {
  // [A] with no transcript, [B], [A, B]: A is in the final list but has no transcript.
  const h = harness({ agents: (call) => (call <= 2 ? only([MISSING]) : call <= 4 ? only([RUNNING]) : only([MISSING, RUNNING])) })
  const logs: string[] = []
  h.deps.log = (line) => logs.push(line)
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, true)
  assert.equal(result.opened, 1)
  assert.deepEqual(result.failures, [])
  assert.deepEqual(result.leftOpen, [])
  assert.equal(logs.filter((line) => line.includes(MISSING)).length, 1)
  assert.doesNotMatch(summarize(result), /要你处理/)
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
  assert.match(moved.reason, /换到了另一个终端/)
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
  assert.match(result.leftOpen.find((note) => note.title === 'Was asleep')?.reason ?? '', /换到了另一个终端/)
})

// ---------------------------------------------------------------------------------------------
// Orca chats: cleared, then sent the handoff prompt; nothing else

const ORCA_CHAT = 'c0000000-0000-4000-8000-0000000000c1'
const BOT_CHAT = 'b0000000-0000-4000-8000-0000000000b1'
const BOT_CLAUDE = '80000000-0000-4000-8000-000000000008'

const say = (sequence: number, role: string, text: string) => ({ sequence, body: { kind: 'message', role, blocks: [{ type: 'text', text }] } })
const cleared = (sequence: number) => ({ sequence, body: { kind: 'status', text: 'Context cleared', presentation: 'context-cleared' } })

/** The fixture's chat session (CHAT, in wt-two) as Orca knows it, with a /clear in its past. */
function docsChat(overrides: Partial<FakeChat> = {}): FakeChat {
  return {
    orcaSessionId: ORCA_CHAT,
    claudeId: CHAT,
    title: 'Chat about docs',
    workspace: 'wt-two',
    worktreeId: 'identity:fake-two',
    items: [
      say(1, 'user', 'dropped before the clear'),
      say(2, 'assistant', 'also dropped'),
      cleared(3),
      say(4, 'user', `kept question for ${OLD_EMAIL}`),
      say(5, 'reasoning', 'private reasoning'),
      { sequence: 6, body: { kind: 'tool-call', name: 'Bash', input: { command: 'ls' }, output: { head: `files of ${OLD_ACCOUNT}` }, state: 'completed' } },
      say(7, 'assistant', 'kept answer'),
      { sequence: 8, body: { kind: 'status', text: 'automation finished', presentation: 'automation-result' } }
    ],
    ...overrides
  }
}

const STAMP = '20261217-000000'
const chatPath = (h: { env: { handoffDir: string } }, id = ORCA_CHAT) => chatHandoffPath(h.env.handoffDir, id, STAMP)

test('the chat handoff holds only what follows the last /clear, scrubbed, in a private file', async () => {
  const items = [...docsChat().items, cleared(9), say(10, 'user', 'after the second clear'), say(11, 'assistant', `reply ${CHAT}`)]
  const h = harness({ chats: [docsChat({ items })] })
  await performSwitch(h.deps, 'home')
  const text = readFileSync(chatPath(h), 'utf8')
  assert.equal(statSync(chatPath(h)).mode & 0o777, 0o600)
  assert.ok(text.startsWith('# Earlier work in'))
  assert.match(text, /after the second clear/)
  for (const gone of ['dropped before the clear', 'also dropped', 'kept question', 'kept answer', 'private reasoning', 'automation finished']) {
    assert.ok(!text.includes(gone), `${gone} leaked into the handoff`)
  }
  assert.ok(!text.includes(CHAT) && text.includes('[redacted-session-id]'))
})

test('tool calls and the old account ids: scrubbed in the chat handoff', async () => {
  const h = harness({ chats: [docsChat()] })
  await performSwitch(h.deps, 'home')
  const text = readFileSync(chatPath(h), 'utf8')
  assert.match(text, /\*\*Tool call\*\* `Bash`/)
  for (const secret of [OLD_EMAIL, OLD_ACCOUNT]) assert.ok(!text.includes(secret), `${secret} leaked`)
  assert.ok(text.includes('[redacted-email]') && text.includes('[redacted-account-id]'))
})

test('chats of other agents and of other hosts are never touched', async () => {
  const codex = docsChat({ orcaSessionId: 'd0000000-0000-4000-8000-0000000000d1', agent: 'codex', claudeId: null })
  const remote = docsChat({ orcaSessionId: 'e0000000-0000-4000-8000-0000000000e1', hostId: 'ssh:box', claudeId: null })
  const h = harness({ chats: [codex, remote] })
  await performSwitch(h.deps, 'home')
  assert.ok(!h.events.some((e) => /bridge (history|clear|send) [de]0000000/.test(e)))
  assert.ok(!h.events.some((e) => e.startsWith('orca chat rename')))
})

test('without inheriting, chats are not read, cleared or sent to', async () => {
  const h = harness({ chats: [docsChat()] })
  const result = await performSwitch(h.deps, 'home', { inherit: false })
  assert.equal(result.ok, true)
  assert.deepEqual(h.events, ['ccacc list', 'orca account list', 'ccacc use home --close-claude [handoffs: 0]'])
  assert.equal(result.chats, undefined)
})

test('a failed ccacc use clears and sends nothing', async () => {
  const h = harness({ chats: [docsChat()], useResult: { code: 2, stdout: '', stderr: 'boom' } })
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, false)
  assert.ok(!h.events.some((e) => e.startsWith('bridge clear') || e.startsWith('bridge send') || e.startsWith('orca chat rename')))
})

test('a sleeping pane the plugin cannot safely close is left as it is and not listed, only logged', async () => {
  const cases: [FakePane[], RegExp][] = [
    [[{ ...SLEEPING_PANE, connected: true }], /被唤醒了/],
    [[SLEEPING_PANE, { ...SLEEPING_PANE, handle: 'term_twin' }], /对应的终端有 2 个/],
    [[], /找不到它所在的终端窗格/]
  ]
  for (const [panes, reason] of cases) {
    const h = harness({ panes })
    const logs: string[] = []
    h.deps.log = (line) => logs.push(line)
    const result = await performSwitch(h.deps, 'home')
    assert.ok(!h.events.includes('orca terminal close term_sleeping'))
    assert.ok(![...result.failures, ...result.leftOpen].some((n) => n.title === 'Old plan'))
    assert.ok(logs.some((line) => line.startsWith(`sleeping pane of ${SLEEPING} left open`) && reason.test(line)), logs.join('\n'))
  }
})

test('session notes name the terminal by project and workspace, with the tab title only to tell several apart', async () => {
  const one = withHeadings([
    { title: 'Fix login', workspace: 'master', project: 'autory-service', reason: 'r', todo: 't', id: 'c4d43ab3', noun: 'Claude 终端', event: '没有交接' }
  ])
  assert.equal(one[0]!.heading, 'autory-service 的 master 工作区里，有一个 Claude 终端没有交接')
  const two = withHeadings([
    { title: 'Fix login', workspace: 'master', project: 'autory-service', reason: 'r', todo: 't', id: 'c4d43ab3', noun: 'Claude 终端', event: '没有交接' },
    { title: 'Write docs', workspace: 'master', project: 'autory-service', reason: 'r', todo: 't', id: 'd0000000', noun: 'Claude 终端', event: '没有交接' },
    { title: 'Other', workspace: 'dev', project: null, reason: 'r', todo: 't', id: 'e0000000', noun: 'Claude 终端', event: '没有交接' }
  ])
  assert.deepEqual(two.map((n) => n.heading), [
    'autory-service 的 master 工作区里，有一个 Claude 终端「Fix login」没有交接',
    'autory-service 的 master 工作区里，有一个 Claude 终端「Write docs」没有交接',
    'dev 工作区里，有一个 Claude 终端没有交接'
  ])
  for (const note of two) assert.ok(!note.heading!.includes(note.id!))
})

test('every 你要做的 is an instruction to follow; why and what it means are in the reason', async () => {
  const scenarios: HarnessOptions[] = [
    {},
    { launchFails: RUNNING },
    { promptLost: RUNNING },
    { panes: [] },
    { panes: [{ ...SLEEPING_PANE, connected: true }] },
    { paneShow: () => ENDED_PANE, chats: [docsChat()], bridge: { probe: async () => ({ ok: false, interface: true, reason: 'x' }) } }
  ]
  let seen = 0
  for (const options of scenarios) {
    const h = harness(options)
    h.deps.run = ((run) => async (command, args, opts) =>
      command === 'orca' && args[0] === 'terminal' && args[1] === 'close' && args[3] === 'term_running' ? { code: 1, stdout: '{"ok":false,"error":{"code":"x","message":"busy"}}', stderr: '' } : run(command, args, opts))(h.deps.run)
    const result = await performSwitch(h.deps, 'home')
    for (const note of [...result.failures, ...result.leftOpen]) {
      seen++
      assert.match(note.todo ?? '', /^(如果还要接着用它|打开|看一眼|把|直接关掉)/, note.todo)
      // The instruction itself, without the text to send that may follow it.
      const instruction = (note.todo ?? '').split(/：(这个聊天之前的工作记录在|\/)/)[0]!
      for (const consequence of ['接不上', '切换后', '会报错', '保留着', '可以手动']) assert.ok(!instruction.includes(consequence), note.todo)
      assert.ok(note.heading && /工作区里，有一个/.test(note.heading), note.heading)
      assert.ok(!note.heading.includes(note.id ?? '--'), note.heading)
      assert.ok(note.reason.length > 0)
    }
  }
  assert.ok(seen >= 8, String(seen))
})

test('P1-3 items sharing one sequence are all handed over, in Orca order', async () => {
  const group = (index: number, text: string) => ({ itemId: `g${index}`, sequence: 4, order: index, body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text }] } })
  const h = harness({ chats: [docsChat({ items: [cleared(1), say(2, 'user', 'q'), group(1, 'reply one'), group(2, 'reply two'), group(3, 'reply three')] })] })
  await performSwitch(h.deps, 'home')
  const text = readFileSync(chatPath(h), 'utf8')
  // Only the newest two replies are kept, so the order decides which: one shares a sequence with them.
  assert.ok(!text.includes('reply one'), text)
  const at = ['reply two', 'reply three'].map((t) => text.indexOf(t))
  assert.ok(at.every((i) => i > 0), text)
  assert.deepEqual([...at].sort((a, b) => a - b), at)
})

test('an old terminal that still runs something (the shell Claude was started from) is left alone: not closed, not reported', async () => {
  const rows: (Record<string, unknown> | null)[] = [
    { connected: true, incarnationId: 'inc-1', lastOutputAt: Date.now() },
    { connected: true, incarnationId: 'inc-1', lastOutputAt: 1 },
    { connected: true },
    // Orca cannot answer for it: not the plugin's to close either.
    null,
    { incarnationId: 'inc-1', lastOutputAt: 1 }
  ]
  for (const row of rows) {
    const logs: string[] = []
    const h = harness({ paneShow: () => row })
    const log = h.deps.log
    h.deps.log = (line) => {
      logs.push(line)
      log(line)
    }
    const result = await performSwitch(h.deps, 'home')
    assert.equal(result.ok, true)
    assert.equal(result.opened, 2)
    assert.ok(!h.events.includes('orca terminal close term_running'), JSON.stringify(row))
    assert.equal(result.leftOpen.find((n) => n.title === 'Fix login'), undefined, 'nothing for the person to do')
    assert.ok(!result.failures.some((n) => n.title === 'Fix login'))
    assert.ok(logs.some((line) => line.startsWith('old terminal term_running')), 'one line in the plugin log')
  }
  // A pane that ended with Claude (Orca ran it with exec) is closed, whatever it printed last.
  for (const row of [ENDED_PANE, { connected: false, lastOutputAt: Date.now() + 60_000 }]) {
    const h = harness({ paneShow: () => row })
    await performSwitch(h.deps, 'home')
    assert.ok(h.events.includes('orca terminal close term_running'), JSON.stringify(row))
  }
})

test('P2-1 a sleeping pane whose connected state is unknown is not closed', async () => {
  const h = harness({ panes: [{ ...SLEEPING_PANE, connected: undefined as unknown as boolean }] })
  const result = await performSwitch(h.deps, 'home')
  assert.ok(!h.events.includes('orca terminal close term_sleeping'))
  assert.ok(!result.leftOpen.some((n) => n.title === 'Old plan'))
})

test('P2-2 the chat scrub covers the accounts its Claude session records, like the terminal path', async () => {
  const h = harness({ chats: [docsChat()] })
  const other = { email: 'earlier.owner@example.test', account: 'dddddddd-0000-4000-8000-0000000000dd', org: 'eeeeeeee-0000-4000-8000-0000000000ee' }
  const file = join(h.env.claudeDir, 'projects', '-fake-wt-two', `${CHAT}.jsonl`)
  writeFileSync(
    file,
    `${readFileSync(file, 'utf8')}\n${JSON.stringify({ type: 'session-owner', sessionId: CHAT, accountUuid: other.account, organizationUuid: other.org, emailAddress: other.email })}`
  )
  h.chats[0]!.items = [cleared(1), say(2, 'user', `ask ${other.email} about ${other.account} in ${other.org}`)]
  await performSwitch(h.deps, 'home')
  const text = readFileSync(chatPath(h), 'utf8')
  for (const value of Object.values(other)) assert.ok(!text.includes(value), `${value} left in ${text}`)
})

test('R3 P3 a handoff file only says what it is: the prompt says what to do', async () => {
  const h = harness({ chats: [docsChat()] })
  await performSwitch(h.deps, 'home')
  const chatText = readFileSync(chatPath(h), 'utf8')
  assert.match(chatText, /^# Earlier work in this chat\n\nNotes from an earlier Claude Code session in this chat/)
  assert.doesNotMatch(chatText, /continue|pick the work up/)
  const terminalText = readFileSync(join(h.env.handoffDir, `${RUNNING}.md`), 'utf8')
  assert.match(terminalText, /^# Earlier work in this worktree\n/)
  assert.doesNotMatch(terminalText, /continue|pick the work up/)
})

test('R2 a chat handed over before has that handoff left out, with a note; no file is read', async () => {
  const h = harness({ chats: [docsChat()] })
  const gone = chatHandoffPath(h.env.handoffDir, ORCA_CHAT, '20261201-000000')
  h.chats[0]!.items = [
    cleared(1),
    say(2, 'user', chatHandoffPrompt(gone)),
    { sequence: 3, body: { kind: 'tool-call', name: 'Read', input: { file_path: gone }, output: { head: 'READ_CONTENT of the earlier file' } } },
    say(4, 'assistant', '已接上，刚确认了新的故障原因'),
    say(5, 'user', 'later work')
  ]
  const result = await performSwitch(h.deps, 'home')
  const text = readFileSync(chatPath(h), 'utf8')
  assert.ok(!text.includes(chatHandoffPrompt(gone)) && !text.includes(gone), 'the earlier prompt is left out')
  assert.doesNotMatch(text, /READ_CONTENT of the earlier file/)
  assert.match(text, /carried over from an earlier session/)
  // A reply with more than 已接上 is ordinary work.
  assert.match(text, /已接上，刚确认了新的故障原因/)
  assert.match(text, /later work/)
  assert.equal(result.chats![0]!.status, 'sent', 'a missing earlier file is no failure')
})

test('progress lines name chats plainly by their own names, with a count', async () => {
  const unnamed = docsChat({ orcaSessionId: '2d4dfd40-0000-4000-8000-000000000000', claudeId: null, title: BOT, workspace: BOT, worktreeId: 'folder:bot1', name: null })
  const h = botHarness({
    chats: [
      docsChat({ title: BOT, workspace: BOT, worktreeId: 'folder:bot1', botTitle: '吴航', name: null }),
      unnamed,
      docsChat({ orcaSessionId: 'c2000000-0000-4000-8000-000000000000', claudeId: null, name: '修登录' })
    ]
  })
  const steps: string[] = []
  h.deps.progress = (step) => steps.push(step)
  await performSwitch(h.deps, 'home')
  const chatSteps = steps.filter((step) => step.startsWith('正在导出') || step.startsWith('正在交接'))
  assert.ok(chatSteps.includes(`正在导出 ${BOT} 的聊天「吴航」的记录（第 1/3 个）`), JSON.stringify(chatSteps))
  assert.ok(chatSteps.includes(`正在导出 ${BOT} 的一个没有名字的聊天（2d4dfd40）的记录（第 2/3 个）`))
  assert.ok(chatSteps.includes('正在导出 wt-two 里的聊天「修登录」的记录（第 3/3 个）'))
  // Handing over runs several chats at once: the count of finished ones, no names.
  assert.deepEqual(chatSteps.filter((step) => step.startsWith('正在交接')), ['正在交接聊天（已完成 0/3）', '正在交接聊天（已完成 1/3）', '正在交接聊天（已完成 2/3）', '正在交接聊天（已完成 3/3）'])
  // The bot's name never stands in for a chat's name.
  assert.ok(!chatSteps.some((step) => step.includes(`聊天「${BOT}」`)))
})

test('a chat is handed over in place: cleared, then sent the prompt; nothing checked, renamed or closed', async () => {
  const h = harness({ chats: [docsChat()] })
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, true)
  const use = h.events.findIndex((e) => e.startsWith('ccacc use'))
  // Exported before the switch, and the file is there when ccacc runs.
  assert.ok(h.events.indexOf('bridge history c0000000') < use)
  assert.equal(h.events[use], 'ccacc use home --close-claude [handoffs: 3]')
  // Terminals as before; the chat gets no new chat.
  assert.deepEqual(
    h.events.filter((e) => e.startsWith('orca agent launch') || e.startsWith('orca terminal')),
    ['orca agent launch terminal', 'orca agent launch terminal', 'orca terminal close term_running', 'orca terminal list', 'orca terminal close term_sleeping']
  )
  // After the switch: clear, send. No read before or after, no rename, no close.
  const after = h.events.slice(use).filter((e) => e.startsWith('bridge') || e.startsWith('orca chat') || e.startsWith('orca agent show orca:c'))
  assert.deepEqual(after, ['bridge clear c0000000', 'bridge send c0000000'])
  assert.deepEqual(h.renamed, [])
  const sent = h.chats[0]!.items.at(-1)!.body as { blocks: { text: string }[] }
  assert.equal(sent.blocks[0]!.text, chatHandoffPrompt(chatPath(h)))
  assert.match(sent.blocks[0]!.text, /只回复「已接上」/)
  assert.match(sent.blocks[0]!.text, /不要往飞书或其他外部渠道发消息/)

  assert.equal(result.chats?.length, 1)
  const note = result.chats![0]!
  assert.equal(note.status, 'sent')
  assert.equal(note.todo, '不用处理。')
  assert.equal(note.label, 'wt-two 里的聊天「Chat about docs」')
  // The session without a transcript is the one thing left for the person.
  assert.equal(summarize(result), '已切换到 home，新开了 2 个会话，1 个聊天已发交接')
  assert.deepEqual(result.leftOpen, [])
  assert.ok(!existsSync(join(h.env.handoffDir, `${CHAT}.md`)), 'no transcript handoff for an in-place chat')
})

test('a clear that fails is not followed by a send, and is listed as not sent, with what Orca said and what to do', async () => {
  const answers = [
    { ok: false as const, interface: false, refused: true, reason: 'agent_send_unverified_lineage' },
    { ok: false as const, interface: false, reason: 'timed out' },
    { ok: false as const, interface: true, reason: 'method_not_found' }
  ]
  for (const answer of answers) {
    let clears = 0
    const h = harness({ chats: [docsChat()], bridge: { clear: async () => (clears++, answer) } })
    const result = await performSwitch(h.deps, 'home')
    assert.equal(clears, 1)
    assert.ok(!h.events.some((e) => e.startsWith('bridge send')))
    assert.ok(!h.launches.some((args) => args.includes('chat')), 'never a new chat')
    const note = result.chats![0]!
    assert.equal(note.status, 'not-sent')
    assert.equal(note.what, `没发出去：清空它的时候出错了，所以交接的话也没发（原因：${answer.reason}）。切换账号后，它原来的对话接不上了，这个聊天下一条消息进来会报错。`)
    assert.equal(note.todo, '请打开这个聊天，输入 /clear，再把下面这段话发给它。')
    assert.equal(note.prompt, chatHandoffPrompt(chatPath(h)))
    assert.equal(summarize(result), '已切换到 home，新开了 2 个会话，1 个聊天没发出去，详情见面板')
  }
})

test('a send that fails after the clear is listed as not sent, with the text to send by hand', async () => {
  for (const answer of [
    { ok: false as const, interface: false, refused: true, reason: 'bot-group session refused' },
    { ok: false as const, interface: false, reason: 'timed out' }
  ]) {
    let sends = 0
    const h = harness({ chats: [docsChat()], bridge: { send: async () => (sends++, answer) } })
    const result = await performSwitch(h.deps, 'home')
    assert.ok(h.events.includes('bridge clear c0000000'))
    assert.equal(sends, 1)
    const note = result.chats![0]!
    assert.equal(note.status, 'not-sent')
    assert.equal(note.what, `没发出去：已经清空了，但交接的话没发进去（原因：${answer.reason}）。现在它不记得之前在做什么。`)
    assert.equal(note.todo, '请打开这个聊天，把下面这段话发给它。')
    assert.equal(note.handoffPath, chatPath(h))
    assert.equal(note.prompt, chatHandoffPrompt(chatPath(h)))
  }
})

test('a clear answered with a replacement chat gets the prompt there', async () => {
  const h = harness({ chats: [docsChat()] })
  const sentTo: string[] = []
  h.deps.chats = {
    ...h.deps.chats!,
    clear: async () => ({ ok: true, value: { state: 'queued', replacementSessionId: 'f1000000-0000-4000-8000-000000000000' } }),
    send: async (id) => (sentTo.push(id), { ok: true, value: null })
  }
  const result = await performSwitch(h.deps, 'home')
  assert.deepEqual(sentTo, ['f1000000-0000-4000-8000-000000000000'])
  assert.equal(result.chats![0]!.status, 'sent')
})

test('nothing after the last /clear: no handoff, no clear, no send, nothing to report', async () => {
  const h = harness({ chats: [docsChat({ items: [say(1, 'user', 'old'), cleared(2)], claudeId: CHAT })] })
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.ok, true)
  assert.ok(!h.events.some((e) => e.startsWith('bridge clear') || e.startsWith('bridge send')))
  assert.ok(!h.launches.some((args) => args.includes('chat')))
  assert.ok(!existsSync(chatPath(h)))
  assert.deepEqual(result.chats, [])
})

test('a chat whose handoff cannot be made before the switch is never cleared: not sent, said plainly', async () => {
  const cases: [HarnessOptions, (h: ReturnType<typeof harness>) => void, RegExp][] = [
    [{ bridge: { history: async () => ({ ok: false, interface: false, reason: 'journal locked' }) } }, () => {}, /^没发出去：插件没能拿到它的聊天记录（原因：journal locked）。/],
    [
      { bridge: { history: async () => ({ ok: true, value: { items: docsChat().items, complete: false, incompleteReason: 'no cursor', providerSessionId: CHAT, working: false, newestSequence: 8 } }) } },
      () => {},
      /^没发出去：它的聊天记录没能完整拿到，为了不丢内容，就没有清空它（原因：no cursor）。/
    ],
    [{}, (h) => mkdirSync(chatPath(h), { recursive: true }), /^没发出去：交接文件没能保存，所以没有清空它（原因：/]
  ]
  for (const [options, setUp, what] of cases) {
    const h = harness({ chats: [docsChat()], ...options })
    setUp(h)
    const result = await performSwitch(h.deps, 'home')
    assert.ok(!h.events.some((e) => e.startsWith('bridge clear') || e.startsWith('bridge send')))
    assert.ok(!h.launches.some((args) => args.includes('chat')))
    const notes = result.chats!.filter((c) => c.orcaSessionId === ORCA_CHAT)
    assert.equal(notes.length, 1)
    assert.equal(notes[0]!.status, 'not-sent')
    assert.match(notes[0]!.what, what)
    assert.equal(notes[0]!.todo, '请打开这个聊天，输入 /clear，然后简单交代一下之前在做什么。')
    // Reported once: not again as a failed session.
    assert.ok(!result.failures.some((n) => n.title === 'Chat about docs'))
  }
})

test('without Orca internals no chat is handed over or replaced: each is listed as not sent, with its handoff', async () => {
  for (const bridge of [null, { probe: async () => ({ ok: false as const, interface: true, reason: 'missing module' }) }, { probe: async () => ({ ok: false as const, interface: false, reason: 'timed out' }) }]) {
    const h = harness({ chats: [docsChat()], bridge })
    if (bridge === null) h.deps.chats = null
    const result = await performSwitch(h.deps, 'home')
    assert.equal(result.ok, true)
    assert.ok(!h.launches.some((args) => args.includes('chat')), 'no new chat')
    assert.ok(!h.events.some((e) => e.startsWith('bridge clear') || e.startsWith('bridge send') || e.startsWith('orca chat rename')))
    const note = result.chats!.find((c) => c.orcaSessionId === ORCA_CHAT)!
    assert.equal(note.status, 'not-sent')
    assert.match(note.what, /^没发出去：(这个版本的 Orca 不支持在原聊天里交接|插件这次没能连上 Orca)，所以没有清空它。/)
    // Its own name comes from Orca's records through the bridge; with no bridge at all it has none.
    assert.equal(note.label, bridge === null ? 'wt-two 里一个没有名字的聊天（c0000000）' : 'wt-two 里的聊天「Chat about docs」')
    assert.equal(note.prompt, chatHandoffPrompt(join(h.env.handoffDir, `${CHAT}.md`)))
    assert.equal(result.chatFallback, undefined)
  }
})

test('no path renames or closes any chat', async () => {
  const scenarios: HarnessOptions[] = [
    {},
    { bridge: { clear: async () => ({ ok: false, interface: false, refused: true, reason: 'no' }) } },
    { bridge: { clear: async () => ({ ok: false, interface: true, reason: 'method_not_found' }) } },
    { bridge: { send: async () => ({ ok: false, interface: false, refused: true, reason: 'no' }) } },
    { bridge: { probe: async () => ({ ok: false, interface: true, reason: 'missing module' }) } },
    { bridge: { history: async () => ({ ok: false, interface: true, reason: 'missing' }) } },
    { chats: [docsChat({ title: BOT, workspace: BOT, worktreeId: 'folder:bot1', botTitle: BOT_CHAT_TITLE, name: null, state: 'working' })] }
  ]
  for (const options of scenarios) {
    for (const h of [harness({ chats: [docsChat()], ...options }), botHarness(options)]) {
      await performSwitch(h.deps, 'home')
      assert.deepEqual(h.renamed, [], JSON.stringify(Object.keys(options.bridge ?? {})))
      assert.ok(!h.events.some((e) => e.startsWith('orca chat') || e.startsWith('bridge close')))
      assert.ok(!h.launches.some((args) => args.includes('chat')))
    }
  }
})

const manyChats = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    docsChat({ orcaSessionId: `${String(i + 1).padStart(2, '0')}000000-0000-4000-8000-000000000000`, claudeId: null, title: `Chat ${i + 1}`, name: `聊天${i + 1}` })
  )

/** A bridge whose clear and send finish after a delay picked per chat, counting calls in flight. */
function slowBridge(h: ReturnType<typeof harness>, delayOf: (id: string) => number, failClear: (id: string) => boolean = () => false) {
  const base = h.deps.chats!
  const stats = { inFlight: 0, most: 0, order: [] as string[] }
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  const track = async <T,>(work: () => Promise<T>): Promise<T> => {
    stats.inFlight++
    stats.most = Math.max(stats.most, stats.inFlight)
    try {
      return await work()
    } finally {
      stats.inFlight--
    }
  }
  h.deps.chats = {
    ...base,
    clear: (id) =>
      track(async () => {
        await wait(delayOf(id))
        stats.order.push(`clear ${id.slice(0, 2)}`)
        if (failClear(id)) return { ok: false, interface: false, refused: true, reason: 'agent busy' }
        return base.clear(id)
      }),
    send: (id, text) =>
      track(async () => {
        await wait(delayOf(id))
        stats.order.push(`send ${id.slice(0, 2)}`)
        return base.send(id, text)
      })
  }
  return stats
}

test('chats are handed over at most 4 at once, each cleared before it is sent, with no pause between them', async () => {
  const h = harness({ chats: manyChats(10) })
  const stats = slowBridge(h, (id) => 5 + (Number(id.slice(0, 2)) % 3) * 7)
  const steps: string[] = []
  h.deps.progress = (step) => steps.push(step)
  const result = await performSwitch(h.deps, 'home')
  assert.equal(stats.most, 4, 'never more than 4 chats at once')
  assert.deepEqual(result.chats!.map((c) => c.status), Array(10).fill('sent'))
  // Within a chat: clear, then send.
  for (let i = 1; i <= 10; i++) {
    const id = String(i).padStart(2, '0')
    assert.ok(stats.order.indexOf(`clear ${id}`) < stats.order.indexOf(`send ${id}`), id)
  }
  // Progress counts finished chats, without names.
  const handing = steps.filter((s) => s.startsWith('正在交接'))
  assert.deepEqual(handing, Array.from({ length: 11 }, (_, i) => `正在交接聊天（已完成 ${i}/10）`))
})

test('one chat whose clear fails does not hold up or change the others; results keep the chats’ order', async () => {
  const h = harness({ chats: manyChats(6) })
  // Later chats finish first; chat 03 fails its clear.
  const stats = slowBridge(h, (id) => 40 - Number(id.slice(0, 2)) * 5, (id) => id.startsWith('03'))
  const result = await performSwitch(h.deps, 'home')
  assert.ok(stats.order.indexOf('send 04') < stats.order.indexOf('send 01'), 'they finished out of order')
  assert.deepEqual(
    result.chats!.map((c) => [c.title, c.status]),
    [['聊天1', 'sent'], ['聊天2', 'sent'], ['聊天3', 'not-sent'], ['聊天4', 'sent'], ['聊天5', 'sent'], ['聊天6', 'sent']]
  )
  assert.ok(!stats.order.includes('send 03'), 'no send after a failed clear')
  assert.match(result.chats![2]!.what, /清空它的时候出错了.*agent busy/)
})

test('result text says which chat, what happened and what to do, in plain words', async () => {
  const internal = ['固定名字', '核对', '读不到', '退回', 'owner', '内部接口', '会话 ID', 'Claude 会话', 'providerSession', '改名', '已随旧账号移走']
  const scenarios: HarnessOptions[] = [
    {},
    { bridge: { clear: async () => ({ ok: false, interface: false, refused: true, reason: 'x' }) } },
    { bridge: { send: async () => ({ ok: false, interface: false, reason: 'x' }) } },
    { bridge: { probe: async () => ({ ok: false, interface: true, reason: 'x' }) } },
    { bridge: { probe: async () => ({ ok: false, interface: false, reason: 'x' }) } },
    { bridge: { history: async () => ({ ok: false, interface: false, reason: 'x' }) } },
    { bridge: { history: async () => ({ ok: true, value: { items: docsChat().items, complete: false, providerSessionId: CHAT, working: false, newestSequence: 8 } }) } }
  ]
  let seen = 0
  for (const options of scenarios) {
    for (const h of [harness({ chats: [docsChat()], ...options }), botHarness(options), harness(options)]) {
      const result = await performSwitch(h.deps, 'home')
      const texts = [
        summarize(result),
        ...(result.chats ?? []).flatMap((c) => [c.label, c.what, c.todo]),
        ...[...result.failures, ...result.leftOpen].flatMap((n) => [n.reason, n.todo ?? ''])
      ]
      for (const text of texts) for (const word of internal) assert.ok(!text.includes(word), `「${word}」 in 「${text}」`)
      for (const chat of result.chats ?? []) {
        seen++
        // Which chat: its own name (the bot's never stands in for it).
        assert.match(chat.label, /^(wt-two 里|办公电脑温 )的聊天「(Chat about docs|飞书群：产品讨论)」$/)
        assert.ok(chat.todo.length > 0)
        if (chat.status === 'not-sent') assert.match(chat.todo, /^请打开这个聊天/)
      }
    }
  }
  assert.ok(seen >= 14)
})

test('the notification counts chats as sent or not sent', () => {
  const chat = (status: string, todo = '不用处理。') => ({ label: 'x', title: 'x', workspace: 'w', bot: false, orcaSessionId: 'o', status, what: 'w', todo }) as never
  const base = { ok: true, account: 'home', opened: 2, failures: [], leftOpen: [], finishedAt: 1 } as const
  assert.equal(summarize({ ...base, chats: [chat('sent'), chat('sent'), chat('not-sent', '请打开这个聊天')] } as never), '已切换到 home，新开了 2 个会话，2 个聊天已发交接，1 个聊天没发出去，详情见面板')
  assert.equal(summarize({ ...base, chats: [chat('sent')] } as never), '已切换到 home，新开了 2 个会话，1 个聊天已发交接')
  // A result saved by an earlier version still counts by what it asks of the person.
  assert.equal(summarize({ ...base, chats: [chat('handed'), chat('failed', '请在这个聊天里先输入 /clear')] } as never), '已切换到 home，新开了 2 个会话，1 个聊天已发交接，1 个聊天没发出去，详情见面板')
})

// ---------------------------------------------------------------------------------------------
// A bot chat is listed under its bot's name: chats are named by their own names (orca bot chats,
// or Orca's record store), and never renamed.

const BOT = '办公电脑温'
const BOT_WORKSPACE = { id: 'folder:bot1', kind: 'folder', name: BOT, path: `/fakehome/.orca/bots/${BOT}`, hostId: 'local' }
const BOT_CHAT_TITLE = '飞书群：产品讨论'

function botHarness(options: HarnessOptions = {}) {
  const h = harness({
    workspaces: { ...WORKSPACES, workspaces: [...WORKSPACES.workspaces, BOT_WORKSPACE] },
    agents: { ...AGENTS, 'folder:bot1': { agents: [] } },
    // `orca agent list` shows the bot's name as the title; its own name is in `orca bot chats`.
    chats: [docsChat({ title: BOT, workspace: BOT, worktreeId: 'folder:bot1', botTitle: BOT_CHAT_TITLE, name: null })],
    ...options
  })
  h.deps.home = '/fakehome'
  return h
}

test('a bot chat listed under its bot name is handed over without any rename, and shown by its own name', async () => {
  const h = botHarness()
  const result = await performSwitch(h.deps, 'home')
  assert.ok(h.events.includes('bridge send c0000000'))
  assert.deepEqual(h.renamed, [])
  assert.ok(h.events.includes(`orca bot chats ${BOT}`))
  const note = result.chats![0]!
  assert.equal(note.status, 'sent')
  assert.equal(note.bot, true)
  assert.equal(note.title, BOT_CHAT_TITLE)
  assert.equal(note.label, `${BOT} 的聊天「${BOT_CHAT_TITLE}」`)
})

test('a chat with no name of its own is shown as one without a name, never by the listing title', async () => {
  const h = harness({ chats: [docsChat({ name: null })], bridge: { send: async () => ({ ok: false, interface: false, reason: 'x' }) } })
  const result = await performSwitch(h.deps, 'home')
  assert.equal(result.chats![0]!.label, 'wt-two 里一个没有名字的聊天（c0000000）')
  const b = botHarness({ chats: [docsChat({ title: BOT, workspace: BOT, worktreeId: 'folder:bot1', name: null })] })
  const botResult = await performSwitch(b.deps, 'home')
  assert.equal(botResult.chats![0]!.label, `${BOT} 的一个没有名字的聊天（c0000000）`)
})
