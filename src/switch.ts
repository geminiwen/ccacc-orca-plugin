// The account switch: note the open terminal Claude sessions, run `ccacc use <name> --close-claude`
// (with `--allow-handoff`, ccacc moves the outgoing account's sessions to the new one), then reopen
// each noted session by its own id and close the old pane it left.
// Every outside effect goes through `SwitchDeps`, so tests drive it with fakes.
import { createReadStream } from 'node:fs'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Account, OpenedSession, SessionNote, SwitchResult } from './protocol.ts'
import { acquireLock } from './lock.ts'
import { failureText, stripAnsi, type Runner } from './run.ts'

export interface HostCaller {
  call(method: string, params?: unknown): Promise<unknown>
}

export interface SwitchDeps {
  host: HostCaller
  run: Runner
  ccaccPath: string
  orcaPath: string
  /** The Claude folder ccacc acts on: ~/.claude. */
  claudeDir: string
  /** The cross-process switch lock (see lock.ts). */
  lockPath: string
  progress(step: string): void
  log(message: string): void
}

export interface ListedAccounts {
  active: string | null
  accounts: Account[]
}

const CCACC_LIST_TIMEOUT_MS = 30_000
const ORCA_TIMEOUT_MS = 90_000

// ---------------------------------------------------------------------------------------------
// ccacc

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** Parses `ccacc list --json`; throws with a readable message on anything else. */
export function parseAccountList(stdout: string): ListedAccounts {
  let value: unknown
  try {
    value = JSON.parse(stdout)
  } catch {
    throw new Error('ccacc list --json 的输出不是 JSON（ccacc 版本太旧？）')
  }
  if (typeof value !== 'object' || value === null || !Array.isArray((value as { accounts?: unknown }).accounts)) {
    throw new Error('ccacc list --json 的输出里没有 accounts 列表')
  }
  const raw = value as { active?: unknown; accounts: unknown[] }
  const active = stringOrNull(raw.active)
  const accounts: Account[] = []
  for (const item of raw.accounts) {
    if (typeof item !== 'object' || item === null) continue
    const row = item as Record<string, unknown>
    const name = stringOrNull(row.name)
    if (!name) continue
    accounts.push({
      name,
      email: stringOrNull(row.email),
      plan: stringOrNull(row.plan),
      weeklyResetAt: numberOrNull(row.weeklyResetAt),
      loginExpiresAt: numberOrNull(row.loginExpiresAt),
      active: row.active === true || (active !== null && name === active)
    })
  }
  return { active: active ?? accounts.find((a) => a.active)?.name ?? null, accounts }
}

export async function listAccounts(run: Runner, ccaccPath: string): Promise<ListedAccounts> {
  const result = await run(ccaccPath, ['list', '--json'], { timeoutMs: CCACC_LIST_TIMEOUT_MS })
  if (result.failure || result.code !== 0) {
    throw new Error(`ccacc list 失败：${failureText(result)}`)
  }
  return parseAccountList(stripAnsi(result.stdout))
}

/**
 * Whether this ccacc has `use --allow-handoff`, read from its help text: two builds can carry the
 * same version number with and without it.
 */
export async function supportsHandoff(run: Runner, ccaccPath: string): Promise<boolean> {
  const result = await run(ccaccPath, ['help'], { timeoutMs: CCACC_LIST_TIMEOUT_MS })
  return stripAnsi(result.stdout).includes('--allow-handoff')
}

// ---------------------------------------------------------------------------------------------
// The open terminal sessions

interface WorkspaceRow {
  id: string
  name: string
  path: string
  hostId: string | null
  project?: string | null
}

interface AgentRow {
  terminalId: string | null
  title: string | null
  agent: string | null
  sessionId?: string | null
}

/** A Claude session running in an Orca terminal on this Mac, noted before the switch. */
export interface OpenSession {
  /** Null while the session has no conversation yet. */
  sessionId: string | null
  title: string
  terminalId: string
  workspaceId: string
  workspaceName: string
  workspacePath: string
  project: string | null
}

/** The orca CLI's `--worktree` selector for a plugin workspace id (as Orca's own plugin host maps it). */
export function worktreeSelector(workspaceId: string): string {
  return workspaceId.startsWith('identity:') || workspaceId.startsWith('folder:') ? workspaceId : `id:${workspaceId}`
}

/** Orca caps `agents.list` at this many rows; a full answer may have left some out. */
export const AGENTS_LIST_CAP = 50

/** Thrown when the switch must not go ahead; the message says why. */
export class RefusedError extends Error {}

/**
 * The Claude sessions running in Orca terminals on this Mac. A row without a terminal is an Orca chat
 * or a sleeping pane: neither has a terminal to reopen, and both resume by themselves, by the same
 * session id, when they are next used. Throws RefusedError when the list may be incomplete, because a
 * session missing from it would be closed and not reopened.
 */
export async function listOpenSessions(host: HostCaller): Promise<OpenSession[]> {
  const listed = (await host.call('workspace.list', {})) as { workspaces: WorkspaceRow[]; truncated?: boolean }
  if (listed.truncated) {
    throw new RefusedError('Orca 的工作区列表被截断了，没法确认所有 Claude 终端都能重新打开，所以没有切换')
  }
  const problems: string[] = []
  const sessions: OpenSession[] = []
  const seen = new Set<string>()
  for (const workspace of listed.workspaces) {
    // ccacc acts on this Mac only; sessions on SSH or paired hosts are not touched.
    if (workspace.hostId !== null && workspace.hostId !== 'local') continue
    let agents: AgentRow[]
    try {
      agents = ((await host.call('agents.list', { workspaceId: workspace.id })) as { agents: AgentRow[] }).agents
    } catch (error) {
      problems.push(`${workspace.name}：读不到它的 agent 列表（${(error as Error).message}）`)
      continue
    }
    if (agents.length >= AGENTS_LIST_CAP) {
      problems.push(`${workspace.name}：agent 数量达到 Orca 的上限 ${AGENTS_LIST_CAP}，可能有会话没列出来`)
    }
    for (const agent of agents) {
      if (agent.agent !== 'claude' || !agent.terminalId) continue
      const key = agent.sessionId || agent.terminalId
      if (seen.has(key)) continue
      seen.add(key)
      sessions.push({
        sessionId: agent.sessionId || null,
        title: agent.title?.trim() || 'Claude',
        terminalId: agent.terminalId,
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        workspacePath: workspace.path,
        project: workspace.project?.trim() || null
      })
    }
  }
  if (problems.length > 0) {
    throw new RefusedError(`没法确认所有 Claude 终端都能重新打开，所以没有切换：\n${problems.join('\n')}`)
  }
  return sessions
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Every `projects/*\/<sessionId>.jsonl`. */
export async function findTranscripts(claudeDir: string, sessionId: string): Promise<string[]> {
  const projects = join(claudeDir, 'projects')
  let folders: string[]
  try {
    folders = await readdir(projects)
  } catch {
    return []
  }
  const found: string[] = []
  for (const folder of folders) {
    const candidate = join(projects, folder, `${sessionId}.jsonl`)
    try {
      if ((await stat(candidate)).isFile()) found.push(candidate)
    } catch {
      // not in this project
    }
  }
  return found
}

/**
 * The folder a session was started in: the first `cwd` in its transcript. Claude Code files a
 * session under that folder and `claude --resume` only finds it from there.
 */
export async function startFolder(transcript: string): Promise<string | null> {
  const input = createReadStream(transcript, 'utf8')
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!line.includes('"cwd"')) continue
      try {
        const cwd = (JSON.parse(line) as { cwd?: unknown } | null)?.cwd
        if (typeof cwd === 'string' && cwd) return cwd
      } catch {
        // a torn line
      }
    }
  } catch {
    // unreadable: treated as started in the workspace folder
  } finally {
    input.destroy()
  }
  return null
}

const READ_BYTES = 256 * 1024

/** The top-level `entrypoint` of a transcript line; null when it has none or the line is torn. */
function entrypointOf(line: string): string | null {
  if (!line.includes('"entrypoint"')) return null
  try {
    const value = (JSON.parse(line) as { entrypoint?: unknown } | null)?.entrypoint
    return typeof value === 'string' ? value : null
  } catch {
    return null
  }
}

/**
 * Whether the session was last used in an Orca chat. Orca starts its Claude chats with
 * CLAUDE_CODE_ENTRYPOINT=orca, which Claude Code writes in its transcript lines; a terminal writes
 * `cli`. The newest line that has one decides, read from the end of the file. A chat's row can still
 * name the terminal the session ran in before.
 */
export async function lastUsedInChat(transcript: string): Promise<boolean> {
  try {
    const file = await open(transcript, 'r')
    try {
      // The pieces read so far of the line that starts before `position`.
      let pieces: Buffer[] = []
      let position = (await file.stat()).size
      while (position > 0) {
        const length = Math.min(position, READ_BYTES)
        position -= length
        const { buffer } = await file.read(Buffer.alloc(length), 0, length, position)
        let end = length
        for (let newline = buffer.lastIndexOf(10); newline >= 0; newline = end > 0 ? buffer.lastIndexOf(10, end - 1) : -1) {
          const found = entrypointOf(Buffer.concat([buffer.subarray(newline + 1, end), ...pieces]).toString('utf8'))
          if (found !== null) return found === 'orca'
          pieces = []
          end = newline
        }
        pieces.unshift(buffer.subarray(0, end))
      }
      return entrypointOf(Buffer.concat(pieces).toString('utf8')) === 'orca'
    } finally {
      await file.close()
    }
  } catch {
    return false
  }
}

async function isFolder(path: string): Promise<boolean> {
  return stat(path).then(
    (found) => found.isDirectory(),
    () => false
  )
}

async function sameFolder(a: string, b: string): Promise<boolean> {
  const real = (path: string) => realpath(path).catch(() => path.replace(/\/+$/, ''))
  return (await real(a)) === (await real(b))
}

/** The command that resumes a session by hand, from any folder when `folder` is given. */
export function resumeCommand(sessionId: string, folder: string | null = null): string {
  const resume = `claude --resume ${sessionId}`
  return folder ? `cd '${folder.replace(/'/g, `'\\''`)}' && ${resume}` : resume
}

// ---------------------------------------------------------------------------------------------
// Notes for the person

/** `event` is what happened in a few words (「没有重新打开」); the heading is made by withHeadings. */
function sessionNote(session: OpenSession, event: string, reason: string, todo: string, command?: string): SessionNote {
  return {
    title: session.title,
    workspace: session.workspaceName,
    project: session.project,
    reason,
    todo,
    event,
    ...(session.sessionId ? { id: session.sessionId.slice(0, 8) } : {}),
    ...(command ? { command } : {})
  }
}

/**
 * Each note's heading: 「<项目> 的 <工作区> 工作区里，有一个 Claude 终端没有重新打开」. The tab title is
 * added only when more than one note names the same workspace, to tell them apart.
 */
export function withHeadings(notes: readonly SessionNote[]): SessionNote[] {
  const where = (note: SessionNote) => `${note.project ? `${note.project} 的 ` : ''}${note.workspace} 工作区里，`
  const count = new Map<string, number>()
  for (const note of notes) count.set(where(note), (count.get(where(note)) ?? 0) + 1)
  return notes.map((note) => {
    const which = (count.get(where(note)) ?? 0) > 1 ? `「${note.title}」` : ''
    return { ...note, heading: `${where(note)}有一个 Claude 终端${which}${note.event}` }
  })
}

// ---------------------------------------------------------------------------------------------
// The orca CLI

interface CliAnswer {
  ok?: boolean
  result?: {
    accounts?: unknown[]
    activeAccountId?: string | null
    activeAccountIdsByRuntime?: { host?: string | null }
  }
  error?: { code?: string; message?: string }
}

/**
 * Refuses unless Orca starts Claude under the system default login (~/.claude), the one ccacc
 * swaps. With an Orca-managed Claude account selected, new sessions would run under that account
 * instead, and the switch would not do what the person expects. The host's active account is
 * `activeAccountIdsByRuntime.host ?? activeAccountId`, null meaning System default (orca
 * src/cli/accounts/account-list-format.ts:41, src/main/claude/structured/launch/claude-launch-account.ts:34-46).
 */
export async function checkOrcaClaudeAccount(deps: Pick<SwitchDeps, 'run' | 'orcaPath'>): Promise<void> {
  const answer = await runOrca(deps, ['account', 'list', '--agent', 'claude'])
  if (!answer.ok) {
    throw new RefusedError(`查不到 Orca 给 Claude 用的是哪个账号（${answer.reason}），所以没有切换`)
  }
  const result = answer.answer.result
  if (!result || !('activeAccountId' in result)) {
    throw new RefusedError('查不到 Orca 给 Claude 用的是哪个账号（orca account list 的输出看不懂），所以没有切换')
  }
  const host = result.activeAccountIdsByRuntime?.host ?? result.activeAccountId ?? null
  if (host !== null) {
    throw new RefusedError(
      'Orca 现在用它自己管理的 Claude 账号启动会话，而不是这台 Mac 的默认登录（~/.claude）。ccacc 只切换默认登录，新会话不会用上切换后的账号。请先在 Orca 设置 → AI Provider Accounts 里把 Claude 改回 System default，再切换。'
    )
  }
}

function parseCli(stdout: string): CliAnswer | null {
  try {
    const value = JSON.parse(stdout) as unknown
    return typeof value === 'object' && value !== null ? (value as CliAnswer) : null
  } catch {
    return null
  }
}

export async function runOrca(deps: Pick<SwitchDeps, 'run' | 'orcaPath'>, args: string[]): Promise<{ ok: true; answer: CliAnswer } | { ok: false; reason: string }> {
  const result = await deps.run(deps.orcaPath, [...args, '--json'], { timeoutMs: ORCA_TIMEOUT_MS })
  const answer = parseCli(result.stdout)
  if (result.code === 0 && answer?.ok !== false) return { ok: true, answer: answer ?? {} }
  return { ok: false, reason: answer?.error?.message?.slice(0, 400) || failureText(result) }
}

// ---------------------------------------------------------------------------------------------
// The switch

/** The message for a switch refused because another one holds the lock. */
export function lockHeldMessage(holder: { pids: number[]; account: string }): string {
  const who = holder.account ? `切换到 ${holder.account} 的` : '另一个'
  const pids = holder.pids.length > 0 ? `（进程 ${holder.pids.join('、')}）` : ''
  return `${who}切换还在进行${pids}，等它结束后再试`
}

/**
 * Switches to `target` while holding the cross-process lock; refuses when another switch holds it.
 * With `handoff`, ccacc moves the outgoing account's sessions to `target` and every open terminal
 * session is reopened there; without it (the default) the switch only runs `ccacc use`.
 */
export async function performSwitch(deps: SwitchDeps, target: string, options: { handoff?: boolean } = {}): Promise<SwitchResult> {
  const taken = await acquireLock(deps.lockPath, target)
  if (!taken.ok) {
    return { ok: false, account: target, error: lockHeldMessage(taken.holder), opened: 0, failures: [], leftOpen: [], finishedAt: Date.now() }
  }
  try {
    return await switchLocked(deps, target, options.handoff === true, (pid) => taken.lock.addPid(pid))
  } finally {
    await taken.lock.release()
  }
}

async function switchLocked(
  deps: SwitchDeps,
  target: string,
  handoff: boolean,
  holdFor: (pid: number) => Promise<void>
): Promise<SwitchResult> {
  const done = (fields: Partial<SwitchResult>): SwitchResult => ({
    ok: false,
    account: target,
    inherited: handoff,
    opened: 0,
    failures: [],
    leftOpen: [],
    finishedAt: Date.now(),
    ...fields
  })

  let sessions: OpenSession[] = []
  let previous: string | null = null
  try {
    deps.progress('读取账号')
    const listed = await listAccounts(deps.run, deps.ccaccPath)
    if (!listed.accounts.some((account) => account.name === target)) throw new RefusedError(`ccacc 里没有名为 ${target} 的账号`)
    if (listed.active === target) throw new RefusedError(`${target} 已经是当前账号`)
    previous = listed.active
    // Orca must start Claude under the login ccacc swaps.
    await checkOrcaClaudeAccount(deps)
    if (handoff) {
      // Last before the kill, so as few sessions as possible can open unseen.
      deps.progress('记录正在打开的 Claude 终端')
      sessions = await listOpenSessions(deps.host)
    }
  } catch (error) {
    return done({ error: (error as Error).message })
  }
  deps.progress(`切换到 ${target}（会关闭本机所有 Claude 进程）`)
  const answer = await deps.run(deps.ccaccPath, ['use', target, '--close-claude', ...(handoff ? ['--allow-handoff'] : [])], {
    // Never stopped: it kills Claude and moves files. The lock is held until ccacc ends by itself.
    timeoutMs: null,
    // A worker restart leaves ccacc running: its pid keeps the lock held until it ends.
    onSpawn: (pid) => void holdFor(pid).catch(() => {})
  })
  if (answer.failure || answer.code !== 0) {
    const reason = failureText(answer)
    // ccacc says "account unchanged" when it stopped before touching anything.
    const unsure = reason.includes('account unchanged')
      ? ''
      : '\nClaude 可能已经被关掉了。请先运行 ccacc list 确认当前是哪个账号；被关掉的会话，可以在原来的工作区里运行 claude --resume 接着用。'
    return done({ error: `ccacc use 失败：${reason}${unsure}` })
  }
  deps.log(`switched to ${target}${handoff ? ` with its sessions; ${sessions.length} terminal(s) to reopen` : ''}`)
  if (!handoff) return done({ ok: true })

  const failures: SessionNote[] = []
  const leftOpen: SessionNote[] = []
  const openedSessions: OpenedSession[] = []
  for (const session of sessions) {
    // Looked up only now: a conversation can be first written while ccacc runs.
    const { sessionId } = session
    const record = sessionId && SESSION_ID.test(sessionId) ? await findRecord(deps.claudeDir, sessionId, previous) : null
    // An Orca chat carries on by itself with its next message.
    if (record && (await lastUsedInChat(record.transcript))) continue
    deps.progress(`重新打开会话：${session.title}`)
    const failed = await reopen(deps, session, record)
    if (failed) {
      failures.push(failed)
      continue
    }
    openedSessions.push({ title: session.title, workspace: session.workspaceName, id: session.sessionId!.slice(0, 8) })
    const stuck = await closeOldPane(deps, session)
    if (stuck) leftOpen.push(stuck)
  }
  return done({ ok: true, opened: openedSessions.length, openedSessions, failures: withHeadings(failures), leftOpen: withHeadings(leftOpen) })
}

/** Where a session's transcript is after the switch. */
interface SessionRecord {
  transcript: string
  /** Under the new account; false when ccacc left it in the old account's folder. */
  moved: boolean
}

async function findRecord(claudeDir: string, sessionId: string, previous: string | null): Promise<SessionRecord | null> {
  const [moved] = await findTranscripts(claudeDir, sessionId)
  if (moved) return { transcript: moved, moved: true }
  const [kept] = previous ? await findTranscripts(join(claudeDir, 'accounts', previous), sessionId) : []
  return kept ? { transcript: kept, moved: false } : null
}

/** Reopens one session in a new terminal of its workspace; a note says why when it could not. */
async function reopen(deps: SwitchDeps, session: OpenSession, record: SessionRecord | null): Promise<SessionNote | null> {
  const event = '没有重新打开'
  const { sessionId } = session
  if (!sessionId || !record) {
    return sessionNote(session, event, '它还没有对话记录，没有内容可以接上。', '如果还要用，在这个工作区新开一个 Claude 就行。')
  }
  const folder = await startFolder(record.transcript)
  // Set when the session was started in another folder than the workspace's.
  const elsewhere = folder && !(await sameFolder(folder, session.workspacePath)) ? folder : null
  const command = resumeCommand(sessionId, elsewhere)
  if (!record.moved) {
    return sessionNote(
      session,
      event,
      'ccacc 没有把它的记录移到新账号，记录还留在原来的账号里。',
      '如果还要接着用它，切换回原来的账号，再在这个工作区的终端里运行下面的命令。',
      command
    )
  }
  if (elsewhere && !(await isFolder(elsewhere))) {
    return sessionNote(
      session,
      event,
      `它开始时所在的文件夹 ${elsewhere} 已经不在了，Claude 只能从那里接上这段对话。`,
      '如果还要接着用它，先把这个文件夹恢复到原来的位置，再运行下面的命令。',
      command
    )
  }
  const byHand = '如果还要接着用它，在这个工作区的终端里运行下面的命令。'
  if (elsewhere) {
    // agent.resume starts Claude in the workspace folder, where this session would not be found.
    const answer = await runOrca(deps, ['terminal', 'create', '--worktree', worktreeSelector(session.workspaceId), '--command', command])
    return answer.ok ? null : sessionNote(session, event, `Orca 没能给它开新的终端（${answer.reason}）。`, byHand, command)
  }
  try {
    const answer = (await deps.host.call('agent.resume', { workspaceId: session.workspaceId, agent: 'claude', sessionId })) as { started?: boolean }
    if (answer.started !== false) return null
    return sessionNote(session, event, 'Orca 说已经有一个终端在运行这段对话，所以没有再开新的。', '看一下那个终端里的 Claude 还在不在；不在的话，运行下面的命令。', command)
  } catch (error) {
    return sessionNote(session, event, `Orca 没能重新打开它（${(error as Error).message}）。`, byHand, command)
  }
}

/**
 * Closes the pane a reopened session left, only when it ended with Claude (Orca ran Claude in it with
 * exec). A pane still running something (the shell the person started Claude from) is theirs: neither
 * closed nor reported.
 */
async function closeOldPane(deps: SwitchDeps, session: OpenSession): Promise<SessionNote | null> {
  const ended = paneEnded(await paneMark(deps, session.terminalId))
  if (!ended.ok) {
    deps.log(`old terminal ${session.terminalId} of ${session.sessionId} left as it is: ${ended.reason}`)
    return null
  }
  const closed = await runOrca(deps, ['terminal', 'close', '--terminal', session.terminalId])
  return closed.ok ? null : sessionNote(session, '没关掉', `新终端已经开好了，但旧终端没能关掉（${closed.reason}）。`, '把旧的那个终端关掉。')
}

/** How a terminal looks now: `orca terminal show`. */
export interface PaneMark {
  connected: boolean
}

async function paneMark(deps: SwitchDeps, handle: string): Promise<PaneMark | null> {
  const answer = await runOrca(deps, ['terminal', 'show', '--terminal', handle])
  if (!answer.ok) return null
  const result = answer.answer.result as { terminal?: Record<string, unknown> } & Record<string, unknown>
  const row = (result?.terminal ?? result) as Record<string, unknown> | undefined
  if (!row || typeof row !== 'object' || typeof row.connected !== 'boolean') return null
  return { connected: row.connected }
}

/**
 * Whether an old running pane ended with Claude: Orca says nothing runs in it any more. A pane still
 * running something (a shell Claude was started from), or one Orca cannot answer for, is not the
 * plugin's to close.
 */
export function paneEnded(now: PaneMark | null): { ok: true } | { ok: false; reason: string } {
  if (!now) return { ok: false, reason: 'its state cannot be read' }
  if (now.connected) return { ok: false, reason: 'something still runs in it' }
  return { ok: true }
}

/** One line for the notification. */
export function summarize(result: SwitchResult): string {
  if (!result.ok) return result.error ?? '切换失败'
  if (result.inherited === false) return `已切换到 ${result.account}，会话记录没有移过去`
  const todo = result.failures.length + result.leftOpen.length
  return [
    `已切换到 ${result.account}`,
    `重新打开了 ${result.opened} 个终端会话`,
    ...(todo > 0 ? [`有 ${todo} 个会话要你处理，详情见面板`] : [])
  ].join('，')
}
