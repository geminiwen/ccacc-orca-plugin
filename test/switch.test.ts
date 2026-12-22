import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { runProcess, type RunResult, type Runner } from '../src/run.ts'
import { pidAlive } from '../src/lock.ts'
import { lastUsedInChat, parseAccountList, performSwitch, resumeCommand, summarize, supportsHandoff, withHeadings, type SwitchDeps } from '../src/switch.ts'
import { AGENTS, CHAT, LIST_JSON, makeClaudeDir, MISSING, RUNNING, transcript, WORKSPACES } from './support.ts'

const SYSTEM_ACCOUNT = '{"ok":true,"result":{"accounts":[],"activeAccountId":null,"activeAccountIdsByRuntime":{"host":null,"wsl":{}}}}'

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })
const refused = (message: string): RunResult => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'x', message } }), stderr: '' })

interface HarnessOptions {
  useResult?: RunResult
  /** Runs while `ccacc use` does, for what the switch does to files. */
  onUse?: (claudeDir: string) => void
  accountAnswer?: RunResult
  workspaces?: unknown
  agents?: Record<string, unknown>
  /** What `agent.resume` answers; an Error is thrown. */
  resume?: (sessionId: string) => unknown
  createResult?: RunResult
  closeResult?: RunResult
  /** What `orca terminal show` answers; null: an error. */
  paneShow?: Record<string, unknown> | null
}

function harness(options: HarnessOptions = {}) {
  const env = makeClaudeDir()
  const events: string[] = []
  const logs: string[] = []
  const run: Runner = async (command, args) => {
    const line = `${command} ${args.join(' ')}`
    // A read, not an event.
    if (line.startsWith('orca terminal show')) {
      const row = options.paneShow === undefined ? { connected: false } : options.paneShow
      return row ? ok(JSON.stringify({ ok: true, result: { terminal: row } })) : refused('no terminal')
    }
    events.push(line.replace(/ --json$/, ''))
    if (line.startsWith('ccacc list')) return ok(JSON.stringify(LIST_JSON))
    if (line.startsWith('orca account')) return options.accountAnswer ?? ok(SYSTEM_ACCOUNT)
    if (line.startsWith('ccacc use')) {
      options.onUse?.(env.claudeDir)
      return options.useResult ?? ok()
    }
    if (line.startsWith('orca terminal create')) return options.createResult ?? ok('{"ok":true}')
    if (line.startsWith('orca terminal close')) return options.closeResult ?? ok('{"ok":true}')
    throw new Error(`unexpected ${line}`)
  }
  const deps: SwitchDeps = {
    host: {
      async call(method, params) {
        const { workspaceId, sessionId } = (params ?? {}) as { workspaceId: string; sessionId: string }
        if (method === 'workspace.list') {
          events.push(method)
          return options.workspaces ?? WORKSPACES
        }
        const answer =
          method === 'agents.list'
            ? (options.agents ?? AGENTS)[workspaceId]
            : method === 'agent.resume'
              ? (options.resume?.(sessionId) ?? { terminalId: 'term_new', started: true })
              : new Error(`unexpected host call ${method}`)
        events.push(method === 'agent.resume' ? `agent.resume ${workspaceId} ${sessionId}` : `${method} ${workspaceId}`)
        if (answer instanceof Error) throw answer
        return answer
      }
    },
    run,
    ccaccPath: 'ccacc',
    orcaPath: 'orca',
    claudeDir: env.claudeDir,
    lockPath: join(env.root, 'switch.lock'),
    progress: () => {},
    log: (line) => logs.push(line)
  }
  return { env, events, logs, deps }
}

/** The fixture with these Claude rows in wt-one and nothing in wt-two. */
const rows = (...agents: { terminalId: string | null; title: string; sessionId: string | null }[]) => ({
  'repo1::/fake/wt-one': { agents: agents.map((a) => ({ agent: 'claude', state: 'done', stateStartedAt: 1, ...a })) },
  'identity:fake-two': { agents: [] }
})

test('with handoff: notes the open terminals, switches, resumes each by its own id, closes the old pane', async () => {
  const { events, deps } = harness()
  const result = await performSwitch(deps, 'home', { handoff: true })
  assert.deepEqual(events, [
    'ccacc list',
    'orca account list --agent claude',
    // The SSH workspace is never asked.
    'workspace.list',
    'agents.list repo1::/fake/wt-one',
    'agents.list identity:fake-two',
    'ccacc use home --close-claude --allow-handoff',
    // Only the running terminal: the sleeping pane and the chats have none to reopen.
    `agent.resume repo1::/fake/wt-one ${RUNNING}`,
    'orca terminal close --terminal term_running'
  ])
  assert.equal(result.ok, true)
  assert.equal(result.inherited, true)
  assert.equal(result.opened, 1)
  assert.deepEqual(result.openedSessions, [{ title: 'Fix login', workspace: 'wt-one', id: RUNNING.slice(0, 8) }])
  assert.deepEqual([result.failures, result.leftOpen], [[], []])
})

test('without handoff (the default) only ccacc use runs, without the flag', async () => {
  const { events, deps } = harness()
  const result = await performSwitch(deps, 'home')
  assert.equal(result.ok, true)
  assert.equal(result.inherited, false)
  assert.deepEqual(events, ['ccacc list', 'orca account list --agent claude', 'ccacc use home --close-claude'])
  assert.equal(summarize(result), '已切换到 home，会话记录没有移过去')
})

test('a failed ccacc use reopens and closes nothing; the advice depends on whether anything was touched', async () => {
  const cases: [string, RegExp][] = [
    ['\u001b[31mError: cannot hand over; account unchanged\u001b[0m\n', /^ccacc use 失败：Error: cannot hand over; account unchanged$/],
    ['boom\n', /^ccacc use 失败：boom\nClaude 可能已经被关掉了。请先运行 ccacc list/]
  ]
  for (const [stderr, error] of cases) {
    const { events, deps } = harness({ useResult: { code: 2, stdout: '', stderr } })
    const result = await performSwitch(deps, 'home', { handoff: true })
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', error)
    assert.match(events.at(-1)!, /^ccacc use/)
  }
})

test('a session with no conversation yet, or with no id, is reported and not resumed', async () => {
  const { events, deps } = harness({
    agents: rows({ terminalId: 't1', title: 'Fresh', sessionId: MISSING }, { terminalId: 't2', title: 'Fresher', sessionId: null })
  })
  const result = await performSwitch(deps, 'home', { handoff: true })
  assert.equal(result.ok, true)
  assert.equal(result.opened, 0)
  assert.deepEqual(
    result.failures.map((n) => [n.heading, n.reason, n.command]),
    ['Fresh', 'Fresher'].map((title) => [
      `ccacc 的 wt-one 工作区里，有一个 Claude 终端「${title}」没有重新打开`,
      '它还没有对话记录，没有内容可以接上。',
      undefined
    ])
  )
  assert.match(events.at(-1)!, /^ccacc use/)
})

test('a session ccacc did not move is reported with its command, not resumed, and its pane is kept', async () => {
  const { events, deps } = harness({
    onUse: (claudeDir) => {
      const kept = join(claudeDir, 'accounts', 'work', 'projects', '-fake-wt-one')
      mkdirSync(kept, { recursive: true })
      renameSync(join(claudeDir, 'projects', '-fake-wt-one', `${RUNNING}.jsonl`), join(kept, `${RUNNING}.jsonl`))
    }
  })
  const result = await performSwitch(deps, 'home', { handoff: true })
  assert.equal(result.opened, 0)
  assert.match(result.failures[0]!.reason, /没有把它的记录移到新账号/)
  assert.match(result.failures[0]!.todo ?? '', /切换回原来的账号/)
  assert.equal(result.failures[0]!.command, `claude --resume ${RUNNING}`)
  assert.match(events.at(-1)!, /^ccacc use/)
})

test('a resume Orca refuses, or answers with an existing terminal, gives the command and keeps the old pane', async () => {
  const cases: [unknown, RegExp][] = [
    [new Error('no room'), /Orca 没能重新打开它（no room）/],
    [{ terminalId: 'term_running', started: false }, /已经有一个终端在运行这段对话/]
  ]
  for (const [answer, reason] of cases) {
    const { events, deps } = harness({ resume: () => answer })
    const result = await performSwitch(deps, 'home', { handoff: true })
    assert.equal(result.ok, true)
    assert.equal(result.opened, 0)
    assert.match(result.failures[0]!.reason, reason)
    assert.equal(result.failures[0]!.command, `claude --resume ${RUNNING}`)
    assert.ok(!events.some((e) => e.startsWith('orca terminal close')))
    assert.equal(summarize(result), '已切换到 home，重新打开了 0 个终端会话，有 1 个会话要你处理，详情见面板')
  }
})

test('a session started in another folder is resumed from that folder', async () => {
  for (const createResult of [undefined, refused('no room')]) {
    const { env, events, deps } = harness({ createResult })
    const folder = join(env.root, "it's here")
    mkdirSync(folder)
    writeFileSync(join(env.claudeDir, 'projects', '-fake-wt-one', `${RUNNING}.jsonl`), transcript(RUNNING, 'cli', folder))
    const result = await performSwitch(deps, 'home', { handoff: true })
    const command = resumeCommand(RUNNING, folder)
    assert.equal(command, `cd '${env.root}/it'\\''s here' && claude --resume ${RUNNING}`)
    assert.ok(events.includes(`orca terminal create --worktree id:repo1::/fake/wt-one --command ${command}`))
    assert.ok(!events.some((e) => e.startsWith('agent.resume')))
    assert.equal(result.opened, createResult ? 0 : 1)
    assert.equal(result.failures[0]?.command, createResult ? command : undefined)
  }
})

test('a session whose start folder is gone is reported: no terminal opened, old pane kept', async () => {
  const { env, events, deps } = harness()
  const folder = join(env.root, 'gone')
  writeFileSync(join(env.claudeDir, 'projects', '-fake-wt-one', `${RUNNING}.jsonl`), transcript(RUNNING, 'cli', folder))
  const result = await performSwitch(deps, 'home', { handoff: true })
  assert.equal(result.opened, 0)
  assert.equal(result.failures.length, 1)
  assert.ok(result.failures[0]!.reason.includes(`${folder} 已经不在了`))
  assert.match(events.at(-1)!, /^ccacc use/)
})

test('a conversation first written while ccacc runs is resumed, or reported as not moved', async () => {
  const cases: [string[], number, RegExp | null][] = [
    [['projects'], 1, null],
    [['accounts', 'work', 'projects'], 0, /没有把它的记录移到新账号/]
  ]
  for (const [where, opened, reason] of cases) {
    const { deps } = harness({
      agents: rows({ terminalId: 't1', title: 'Fresh', sessionId: MISSING }),
      onUse: (claudeDir) => {
        const folder = join(claudeDir, ...where, '-fake-wt-one')
        mkdirSync(folder, { recursive: true })
        writeFileSync(join(folder, `${MISSING}.jsonl`), transcript(MISSING, 'cli', '/fake/wt-one'))
      }
    })
    const result = await performSwitch(deps, 'home', { handoff: true })
    assert.equal(result.opened, opened)
    if (reason) assert.match(result.failures[0]!.reason, reason)
    else assert.deepEqual(result.failures, [])
  }
})

test('chat or terminal: the newest complete line with a top-level entrypoint decides', async () => {
  const { env } = harness()
  const path = join(env.root, 'entrypoints.jsonl')
  const line = (entrypoint: string, extra: object = {}) => JSON.stringify({ entrypoint, ...extra })
  const big = 'x'.repeat(300_000)
  const cases: [string, string[], boolean][] = [
    ['a last line longer than one read', [line('cli'), line('orca', { text: big })], true],
    ['newer lines without one', [line('orca'), JSON.stringify({ text: big }), JSON.stringify({ text: '长'.repeat(200_000) })], true],
    ['one nested in a tool result', [line('cli', { toolUseResult: { entrypoint: 'orca' } })], false],
    ['one nested in a newer line without its own', [line('orca'), JSON.stringify({ toolUseResult: { entrypoint: 'cli' } })], true],
    ['a torn last line', [line('cli'), '{"entrypoint":"orca","text":"cut'], false],
    ['back in a terminal', [line('orca'), line('cli')], false],
    ['none at all', ['{"type":"summary"}'], false]
  ]
  for (const [name, lines, chat] of cases) {
    for (const end of ['', '\n']) {
      writeFileSync(path, lines.join('\n') + end)
      assert.equal(await lastUsedInChat(path), chat, name)
    }
  }
})

test('an Orca chat whose row still names a terminal is left alone', async () => {
  const { events, deps } = harness({ agents: rows({ terminalId: 'term_old', title: 'Chat', sessionId: CHAT }) })
  const result = await performSwitch(deps, 'home', { handoff: true })
  assert.deepEqual([result.opened, result.failures, result.leftOpen], [0, [], []])
  assert.match(events.at(-1)!, /^ccacc use/)
})

test('an old pane that still runs something, or that Orca cannot answer for, is neither closed nor reported', async () => {
  for (const paneShow of [{ connected: true }, {}, null]) {
    const { events, logs, deps } = harness({ paneShow })
    const result = await performSwitch(deps, 'home', { handoff: true })
    assert.equal(result.opened, 1)
    assert.ok(!events.some((e) => e.startsWith('orca terminal close')), JSON.stringify(paneShow))
    assert.deepEqual(result.leftOpen, [])
    assert.ok(logs.some((line) => line.startsWith('old terminal term_running')))
  }
})

test('an old pane Orca refuses to close is left for the person', async () => {
  const { deps } = harness({ closeResult: refused('busy') })
  const result = await performSwitch(deps, 'home', { handoff: true })
  assert.equal(result.opened, 1)
  assert.equal(result.leftOpen[0]!.heading, 'ccacc 的 wt-one 工作区里，有一个 Claude 终端没关掉')
  assert.match(result.leftOpen[0]!.reason, /旧终端没能关掉（busy）/)
})

test('refuses when a session list may be incomplete, naming the workspace', async () => {
  const fifty = { agents: Array.from({ length: 50 }, (_, i) => ({ terminalId: `t${i}`, title: 'x', agent: 'codex', sessionId: null })) }
  const cases: [HarnessOptions, RegExp][] = [
    [{ workspaces: { ...WORKSPACES, truncated: true } }, /工作区列表被截断/],
    [{ agents: { ...AGENTS, 'identity:fake-two': new Error('host gone') } }, /wt-two：读不到它的 agent 列表（host gone）/],
    [{ agents: { ...AGENTS, 'identity:fake-two': fifty } }, /wt-two：agent 数量达到 Orca 的上限 50/]
  ]
  for (const [options, error] of cases) {
    const h = harness(options)
    const result = await performSwitch(h.deps, 'home', { handoff: true })
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', error)
    assert.ok(!h.events.some((e) => e.startsWith('ccacc use')))
  }
})

test('switching to the active account or an unknown one does nothing', async () => {
  for (const target of ['work', 'nobody']) {
    const { events, deps } = harness()
    assert.equal((await performSwitch(deps, target, { handoff: true })).ok, false)
    assert.deepEqual(events, ['ccacc list'])
  }
})

test('handoff support is read from ccacc help', async () => {
  const help = (stdout: string): Runner => async (_command, args) => (args[0] === 'help' ? ok(stdout) : refused('no'))
  assert.equal(await supportsHandoff(help('  use <name> \u001b[1m--allow-handoff\u001b[0m'), 'ccacc'), true)
  assert.equal(await supportsHandoff(help('  use <name> --close-claude'), 'ccacc'), false)
})

test('headings name the terminal by project and workspace, with the tab title only to tell several apart', () => {
  const note = (title: string, workspace: string, project: string | null) => ({ title, workspace, project, reason: 'r', event: '没有重新打开' })
  assert.deepEqual(
    withHeadings([note('A', 'master', 'svc'), note('B', 'master', 'svc'), note('C', 'dev', null)]).map((n) => n.heading),
    [
      'svc 的 master 工作区里，有一个 Claude 终端「A」没有重新打开',
      'svc 的 master 工作区里，有一个 Claude 终端「B」没有重新打开',
      'dev 工作区里，有一个 Claude 终端没有重新打开'
    ]
  )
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
    const result = await performSwitch(h.deps, 'home', { handoff: true })
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', error)
    assert.ok(!h.events.includes('workspace.list'))
    assert.ok(!h.events.some((e) => e.startsWith('ccacc use')))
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
