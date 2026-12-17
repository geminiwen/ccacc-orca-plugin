// The account switch: snapshot Orca's Claude sessions, write a sanitized handoff for each, run
// `ccacc use <name> --close-claude`, then open a new session per handoff and close old running panes.
// Every outside effect goes through `SwitchDeps`, so tests drive it with fakes.
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { buildHandoff, identifiersInTranscript, parseTranscript, type OldIdentity } from './handoff.ts'
import { chatGroup, NOTHING_TO_DO, type Account, type ChatNote, type OpenedSession, type SessionNote, type SwitchResult } from './protocol.ts'

export { NOTHING_TO_DO }
import { chatForClaude, chatHandoffPrompt, withRealNames, closeSleepingPane, handOverChats, notSentNote, prepareChats, switchStamp, type ChatBridge, type ChatDeps, type OrcaChat } from './chat.ts'
import { isBotHome } from './working.ts'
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
  handoffDir: string
  /** Claude Code's config folder: `projects/` and (beside it, or inside with CLAUDE_CONFIG_DIR) `.claude.json`. */
  claudeDir: string
  claudeJsonPath: string
  /** The cross-process switch lock (see lock.ts). */
  lockPath: string
  progress(step: string): void
  log(message: string): void
  /** Orca's internal chat calls (see chat.ts); null or missing: no chat is handed over, each is reported. */
  chats?: ChatBridge | null
  /** How many chats are handed over at once (default 4). */
  chatConcurrency?: number
  /** Names this switch's chat handoff files (default: now, see switchStamp). */
  stamp?: string
  /** The home folder bots live under (~/.orca/bots); default the real one. */
  home?: string
}

/** Which session a note is about: where it is and what it is. */
interface NoteSource {
  title: string
  workspaceName: string
  project?: string | null
  sessionId: string
  terminalId?: string | null
  surface?: Surface | null
}

/** What a session is, said plainly: a terminal, a chat, or (unknown) either. */
function sessionNoun(session: NoteSource): string {
  if (session.surface === 'chat') return 'Claude 聊天'
  if (session.terminalId || session.surface === 'running-pane' || session.surface === 'sleeping-pane') return 'Claude 终端'
  return 'Claude 终端或聊天'
}

/** 「终端」, 「聊天」 or 「终端或聊天」, for what to do. */
const shortNoun = (session: NoteSource): string => sessionNoun(session).replace(/^Claude /, '')

/**
 * A note for one session: `event` is what happened in a few words (「没有交接」), `reason` why and
 * what it means, `todo` what to do, as an instruction. The heading is made when the switch ends
 * (withHeadings), once it is known whether other notes share the workspace.
 */
function sessionNote(session: NoteSource, event: string, reason: string, todo: string): SessionNote {
  return {
    title: session.title,
    workspace: session.workspaceName,
    project: session.project ?? null,
    reason,
    todo,
    id: session.sessionId.slice(0, 8),
    noun: sessionNoun(session),
    event
  }
}

/** An old pane left open after its new terminal opened. */
function oldPaneNote(session: NoteSource, noun: string, reason: string, todo: string): SessionNote {
  return { ...sessionNote(session, '没关掉', reason, todo), noun }
}

/** If the person still wants it: tell Claude what it was doing. */
const TELL_CLAUDE = (session: NoteSource): string =>
  `如果还要接着用它，打开这个${shortNoun(session)}，跟 Claude 简单说一下之前在做什么；不用的话就不用管。`

/**
 * Each note's heading: 「<项目> 的 <工作区> 工作区里，有一个 Claude 终端没有交接」. The tab title
 * is added only when more than one note names the same workspace, to tell them apart.
 */
export function withHeadings(notes: readonly SessionNote[]): SessionNote[] {
  const where = (note: SessionNote) => (note.workspace ? `${note.project ? `${note.project} 的 ` : ''}${note.workspace} 工作区里，` : '')
  const count = new Map<string, number>()
  for (const note of notes) count.set(where(note), (count.get(where(note)) ?? 0) + 1)
  return notes.map((note) => {
    if (!note.event) return note
    const which = (count.get(where(note)) ?? 0) > 1 && note.title ? `「${note.title}」` : ''
    const noun = note.noun ?? 'Claude 终端'
    return { ...note, heading: `${where(note)}有一个${/^[A-Za-z]/.test(noun) ? ' ' : ''}${noun}${which}${note.event}` }
  })
}

/** Where a snapshotted session lives in Orca. */
export type Surface = 'running-pane' | 'sleeping-pane' | 'chat'

export interface SnapshotSession {
  sessionId: string
  title: string
  workspaceId: string
  workspaceName: string
  /** The Orca project the workspace belongs to (workspace.list), when it has one. */
  project?: string | null
  /** The `--worktree` selector the orca CLI takes for this workspace. */
  worktreeSelector: string
  terminalId: string | null
  surface: Surface
  transcriptPath: string
  /** The transcript's last top-level entrypoint, when it could be read. */
  entrypoint: string | null
  /**
   * The terminal the session was in when its transcript was found. A pane is closed only if the
   * final listing still shows the session there: a handle it has left may run something else now.
   */
  terminalAtHandoff?: string | null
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

// ---------------------------------------------------------------------------------------------
// Snapshot

interface WorkspaceRow {
  id: string
  kind?: string
  name: string
  path: string
  hostId: string | null
  project?: string | null
}

interface AgentRow {
  terminalId: string | null
  title: string | null
  agent: string | null
  state?: string
  sessionId?: string | null
}

/** The orca CLI's `--worktree` selector for a plugin workspace id (as Orca's own plugin host maps it). */
export function worktreeSelector(workspaceId: string): string {
  return workspaceId.startsWith('identity:') || workspaceId.startsWith('folder:') ? workspaceId : `id:${workspaceId}`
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
 * The most recent `entrypoint` Claude Code stamped on the transcript. Orca starts its native chats
 * with CLAUDE_CODE_ENTRYPOINT=orca (orca src/shared/agent-launch/startup/claude-chat-entrypoint.ts);
 * a terminal pane runs the plain CLI (`cli`). The last one wins: a session resumed on another
 * surface records the new entrypoint from then on.
 */
export function transcriptEntrypoint(text: string): string | null {
  let last: string | null = null
  for (const line of text.split('\n')) {
    // Only a record's own top-level field: a tool input or result can quote an "entrypoint" too.
    if (!line.includes('"entrypoint"')) continue
    try {
      const record = JSON.parse(line) as unknown
      if (typeof record === 'object' && record !== null && !Array.isArray(record)) {
        const value = (record as { entrypoint?: unknown }).entrypoint
        if (typeof value === 'string' && value) last = value
      }
    } catch {
      // a torn line
    }
  }
  return last
}

export function classify(terminalId: string | null, entrypoint: string | null): Surface {
  if (terminalId) return 'running-pane'
  return entrypoint === 'orca' ? 'chat' : 'sleeping-pane'
}

/** Orca caps `agents.list` at this many rows; a full answer may have left some out. */
export const AGENTS_LIST_CAP = 50

/** Thrown when the switch must not go ahead; the message says why. */
export class RefusedError extends Error {}

/**
 * Orca's Claude sessions on this machine, with their transcripts. Refuses (throws RefusedError)
 * whenever the list may be incomplete, because a session it cannot see would be killed without a
 * handoff: a truncated workspace list, a failed or full `agents.list`, or a Claude row mid-turn
 * without a session id (a stopped one without an id is left out: closing it loses nothing). Sessions whose transcript is missing land in `skipped`, left out of the result.
 */
export interface LocalAgents {
  rows: { workspace: WorkspaceRow; agents: AgentRow[] }[]
  /** Every Claude session id Orca lists, in any local workspace. */
  claudeIds: Set<string>
}

/**
 * Orca's agent rows in every local workspace, without reading any transcript: the light check run
 * right before the kill. Throws RefusedError when the list may be incomplete.
 */
export async function listLocalAgents(deps: Pick<SwitchDeps, 'host'>): Promise<LocalAgents> {
  const listed = (await deps.host.call('workspace.list', {})) as { workspaces: WorkspaceRow[]; truncated?: boolean }
  if (listed.truncated) {
    throw new RefusedError('Orca 的工作区列表被截断了，没法确认所有 Claude 会话都能接上，所以没有切换')
  }
  const problems: string[] = []
  const rowsByWorkspace: { workspace: WorkspaceRow; agents: AgentRow[] }[] = []
  for (const workspace of listed.workspaces) {
    // ccacc acts on this Mac only; sessions on SSH or paired hosts are not touched.
    if (workspace.hostId !== null && workspace.hostId !== 'local') continue
    let agents: AgentRow[]
    try {
      agents = ((await deps.host.call('agents.list', { workspaceId: workspace.id })) as { agents: AgentRow[] }).agents
    } catch (error) {
      problems.push(`${workspace.name}：读不到它的 agent 列表（${(error as Error).message}）`)
      continue
    }
    if (agents.length >= AGENTS_LIST_CAP) {
      problems.push(`${workspace.name}：agent 数量达到 Orca 的上限 ${AGENTS_LIST_CAP}，可能有会话没列出来`)
    }
    for (const agent of agents) {
      // A stopped session without an id has nothing running to lose: the kill only ends an idle
      // process, so it is left out. One mid-turn may be a session just starting: refuse.
      const busy = agent.state === 'working' || agent.state === 'blocked'
      if (agent.agent === 'claude' && !agent.sessionId && busy) {
        problems.push(`${workspace.name}：「${agent.title?.trim() || 'Claude'}」这个会话还没开始对话，插件没法给它做交接`)
      }
    }
    rowsByWorkspace.push({ workspace, agents })
  }
  if (problems.length > 0) {
    throw new RefusedError(`有 Claude 会话没法交接，切换会直接关掉它们，所以没有切换：\n${problems.join('\n')}`)
  }
  const claudeIds = new Set<string>()
  for (const { agents } of rowsByWorkspace) {
    for (const agent of agents) if (agent.agent === 'claude' && agent.sessionId) claudeIds.add(agent.sessionId)
  }
  return { rows: rowsByWorkspace, claudeIds }
}

/**
 * A session as the final listing shows it: its terminal, surface and workspace come from that
 * listing's rows (a live pane first, like buildSessions); its transcript from the earlier build.
 */
export function sessionInListing(listing: LocalAgents, known: SnapshotSession): SnapshotSession | null {
  for (const live of [true, false]) {
    for (const { workspace, agents } of listing.rows) {
      for (const agent of agents) {
        if (agent.agent !== 'claude' || agent.sessionId !== known.sessionId || Boolean(agent.terminalId) !== live) continue
        return {
          ...known,
          title: agent.title?.trim() || 'Claude',
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          project: workspace.project?.trim() || null,
          worktreeSelector: worktreeSelector(workspace.id),
          terminalId: agent.terminalId,
          surface: classify(agent.terminalId, known.entrypoint),
          terminalAtHandoff: known.terminalId
        }
      }
    }
  }
  return null
}

/** A listed session that cannot be handed over, and why. */
export interface SkippedSession {
  sessionId: string
  note: SessionNote
  /**
   * No transcript at all (typically a tab asleep for weeks, its records under another account):
   * left out of the result, one line in the plugin log.
   */
  quiet?: boolean
}

/** The sessions of a listing, each with its transcript; sessions that cannot be handed over land in `skipped`. */
export async function buildSessions(
  listing: LocalAgents,
  claudeDir: string
): Promise<{ sessions: SnapshotSession[]; skipped: SkippedSession[] }> {
  const rowsByWorkspace = listing.rows
  const sessions: SnapshotSession[] = []
  const skipped: SkippedSession[] = []
  const seen = new Set<string>()
  for (const { workspace, agents } of rowsByWorkspace) {
    // Live panes first, so a session shown twice keeps its running pane.
    const ordered = [...agents].sort((a, b) => Number(Boolean(b.terminalId)) - Number(Boolean(a.terminalId)))
    for (const agent of ordered) {
      if (agent.agent !== 'claude' || !agent.sessionId) continue
      const sessionId = agent.sessionId
      if (seen.has(sessionId)) continue
      seen.add(sessionId)
      const title = agent.title?.trim() || 'Claude'
      const source: NoteSource = { title, workspaceName: workspace.name, project: workspace.project?.trim() || null, sessionId, terminalId: agent.terminalId }
      if (!SESSION_ID.test(sessionId)) {
        skipped.push({ sessionId, note: sessionNote(source, '没有交接', '插件认不出这是哪一段对话，所以没法整理交接内容。', TELL_CLAUDE(source)) })
        continue
      }
      const transcripts = await findTranscripts(claudeDir, sessionId)
      if (transcripts.length === 0) {
        skipped.push({ sessionId, quiet: true, note: sessionNote(source, '没有交接', '没有对话记录', '') })
        continue
      }
      if (transcripts.length !== 1) {
        skipped.push({
          sessionId,
          note: sessionNote(
            source,
            '没有交接',
            `插件找到了 ${transcripts.length} 份它的对话记录，分不清该用哪一份，所以没法整理交接内容。`,
            TELL_CLAUDE(source)
          )
        })
        continue
      }
      let entrypoint: string | null = null
      try {
        entrypoint = transcriptEntrypoint(await readFile(transcripts[0]!, 'utf8'))
      } catch {
        // read again (and reported) when the handoff is written
      }
      sessions.push({
        sessionId,
        title,
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        project: workspace.project?.trim() || null,
        worktreeSelector: worktreeSelector(workspace.id),
        terminalId: agent.terminalId,
        surface: classify(agent.terminalId, entrypoint),
        transcriptPath: transcripts[0]!,
        entrypoint
      })
    }
  }
  return { sessions, skipped }
}

/** Both steps at once: list, then find each session's transcript. */
export async function snapshotSessions(
  deps: Pick<SwitchDeps, 'host' | 'claudeDir'>
): Promise<{ sessions: SnapshotSession[]; skipped: SkippedSession[] }> {
  return buildSessions(await listLocalAgents(deps), deps.claudeDir)
}

// ---------------------------------------------------------------------------------------------
// Identity and handoff files

/** What a login's `oauthAccount` says about which account it is. Names are not identity here. */
export interface LoginIdentity {
  emails: string[]
  accountIds: string[]
  orgIds: string[]
}

function emptyIdentity(): LoginIdentity {
  return { emails: [], accountIds: [], orgIds: [] }
}

/** `oauthAccount` of a Claude config file (`.claude.json`, or ccacc's backup of it). Missing or unreadable: none. */
export async function readOauthAccount(path: string): Promise<LoginIdentity> {
  const identity = emptyIdentity()
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as { oauthAccount?: Record<string, unknown> }
    const oauth = value.oauthAccount ?? {}
    const take = (key: string, into: string[]): void => {
      const v = oauth[key]
      if (typeof v === 'string' && v.trim()) into.push(v.trim())
    }
    take('emailAddress', identity.emails)
    take('accountUuid', identity.accountIds)
    take('organizationUuid', identity.orgIds)
  } catch {
    // no file or not JSON
  }
  return identity
}

/** The logged-in account, and why a field could not be filled. */
export interface OldLogin {
  identity: LoginIdentity
  /** Which of email / account id / org id is still unknown. */
  missing: string[]
  /** The backup was ignored because it belongs to another email. */
  backupMismatch: boolean
}

/**
 * The logged-in account. The live `.claude.json` is the source; ccacc's backup of the active
 * account only fills fields the live login lacks, and only when its email is the live email
 * (ignoring case). A backup of another login is never mixed in.
 */
export async function oldIdentity(claudeJsonPath: string, backupPath: string | null): Promise<OldLogin> {
  const live = await readOauthAccount(claudeJsonPath)
  const backup = backupPath ? await readOauthAccount(backupPath) : emptyIdentity()
  const liveEmail = live.emails[0]
  const backupEmail = backup.emails[0]
  const sameLogin = Boolean(liveEmail && backupEmail && liveEmail.toLowerCase() === backupEmail.toLowerCase())
  const pick = (own: string[], other: string[]) => (own.length > 0 ? own.slice(0, 1) : sameLogin ? other.slice(0, 1) : [])
  const identity: LoginIdentity = {
    emails: liveEmail ? [liveEmail] : [],
    accountIds: pick(live.accountIds, backup.accountIds),
    orgIds: pick(live.orgIds, backup.orgIds)
  }
  const missing = [
    identity.emails.length === 0 ? '邮箱' : null,
    identity.accountIds.length === 0 ? '账号 ID（accountUuid）' : null,
    identity.orgIds.length === 0 ? '组织 ID（organizationUuid）' : null
  ].filter((v): v is string => v !== null)
  return { identity, missing, backupMismatch: Boolean(liveEmail && backupEmail && !sameLogin) }
}

export function handoffPath(handoffDir: string, sessionId: string): string {
  return join(handoffDir, `${sessionId}.md`)
}

export function handoffPrompt(path: string): string {
  return `Read ${path} — it is the previous context of the work in this worktree — then continue from where it left off.`
}

async function writePrivate(dir: string, path: string, text: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
  await writeFile(path, text, { mode: 0o600 })
  await chmod(path, 0o600)
}

// ---------------------------------------------------------------------------------------------
// Launch and close through the orca CLI

interface CliAnswer {
  ok?: boolean
  result?: {
    /** A chat launch answers kind `structured` with the new chat's Orca session id. */
    outcome?: { kind?: string; handle?: string; sessionId?: string }
    prompt?: { outcome?: string }
    accounts?: unknown[]
    activeAccountId?: string | null
    activeAccountIdsByRuntime?: { host?: string | null }
  }
  error?: { code?: string; message?: string }
}

/**
 * Prompt outcomes that mean the new session got the handoff prompt: a chat journaled it, or a
 * terminal had it handed over (orca src/shared/agent-launch/contracts/agent-launch-intent.ts:98,
 * src/main/agent-launch/agent-launch-prompt-delivery.ts:96-108).
 */
const DELIVERED_PROMPT = new Set(['journaled', 'handed-to-terminal'])

/**
 * Refuses unless Orca starts Claude under the system default login (~/.claude), the one ccacc
 * swaps. With an Orca-managed Claude account selected, new sessions would run under that account
 * instead, and the switch would not do what the person expects. The host's active account is
 * `activeAccountIdsByRuntime.host ?? activeAccountId`, null meaning System default (orca
 * src/cli/accounts/account-list-format.ts:41, src/main/claude/structured/launch/claude-launch-account.ts:34-46).
 */
export async function checkOrcaClaudeAccount(deps: SwitchDeps): Promise<void> {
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

/** Runs one switch while holding the cross-process lock; refuses when another switch holds it. */
/**
 * Switches to `target`. With `inherit` (the default) every open Claude session is handed over to a
 * new one under the new account; without it the switch only runs `ccacc use`: no handoff files, no
 * new sessions, and old panes and chats are left as they are.
 */
export async function performSwitch(deps: SwitchDeps, target: string, options: { inherit?: boolean } = {}): Promise<SwitchResult> {
  const taken = await acquireLock(deps.lockPath, target)
  if (!taken.ok) {
    return { ok: false, account: target, error: lockHeldMessage(taken.holder), opened: 0, failures: [], leftOpen: [], finishedAt: Date.now() }
  }
  try {
    return await switchLocked(deps, target, options.inherit !== false, (pid) => taken.lock.addPid(pid))
  } finally {
    await taken.lock.release()
  }
}

/** Snapshots taken before the kill: the first, plus up to this many re-checks for new sessions. */
export const MAX_RESNAPSHOTS = 3

async function switchLocked(
  deps: SwitchDeps,
  target: string,
  inherit: boolean,
  holdFor: (pid: number) => Promise<void>
): Promise<SwitchResult> {
  const failures: SessionNote[] = []
  const leftOpen: SessionNote[] = []
  const done = (fields: Partial<SwitchResult>): SwitchResult => ({
    ok: false,
    account: target,
    inherited: inherit,
    opened: 0,
    failures: withHeadings(failures),
    leftOpen: withHeadings(leftOpen),
    finishedAt: Date.now(),
    ...fields
  })

  // 0. Who is logged in now: the ids to scrub from every handoff.
  deps.progress('读取账号')
  let listed: ListedAccounts
  try {
    listed = await listAccounts(deps.run, deps.ccaccPath)
  } catch (error) {
    return done({ error: (error as Error).message })
  }
  if (!listed.accounts.some((account) => account.name === target)) {
    return done({ error: `ccacc 里没有名为 ${target} 的账号` })
  }
  if (listed.active === target) {
    return done({ error: `${target} 已经是当前账号` })
  }
  // The switch itself. Never aborted midway: it kills Claude and moves files.
  const use = async (): Promise<string | null> => {
    deps.progress(`切换到 ${target}（会关闭本机所有 Claude 进程）`)
    const answer = await deps.run(deps.ccaccPath, ['use', target, '--close-claude'], {
      // Never stopped: ccacc runs to its own end, however long, and the lock is held until then.
      timeoutMs: null,
      // A worker restart leaves ccacc running: its pid keeps the lock held until it ends.
      onSpawn: (pid) => void holdFor(pid).catch(() => {})
    })
    return answer.failure || answer.code !== 0 ? `ccacc use 失败：${failureText(answer)}` : null
  }
  if (!inherit) {
    // Nothing is carried over, so there is no handoff to scrub and no session to snapshot.
    try {
      await checkOrcaClaudeAccount(deps)
    } catch (error) {
      return done({ error: (error as Error).message })
    }
    const failed = await use()
    if (failed) return done({ error: failed })
    deps.log(`switched to ${target} without carrying context over`)
    return done({ ok: true })
  }
  const backup =
    listed.active && /^[^/\\]+$/.test(listed.active) && listed.active !== '.' && listed.active !== '..'
      ? join(deps.claudeDir, 'accounts', `${listed.active}.json`)
      : null
  const login = await oldIdentity(deps.claudeJsonPath, backup)
  // Never write a handoff without knowing what to scrub from it: the email, account id and org id
  // of the logged-in account must all be known. Session-owner records add more ids per transcript.
  if (login.missing.length > 0) {
    const note = login.backupMismatch ? '；ccacc 的备份属于另一个邮箱，没有拿来补' : ''
    return done({
      error: `读不到当前登录账号的${login.missing.join('、')}（看了 ~/.claude.json 和 ccacc 的备份 ~/.claude/accounts/${listed.active ?? '?'}.json${note}），没法保证交接文件不带旧账号信息，所以没有切换`
    })
  }
  const identityBase = login.identity

  // Orca must start Claude under the login ccacc swaps.
  try {
    await checkOrcaClaudeAccount(deps)
  } catch (error) {
    return done({ error: (error as Error).message })
  }

  // 1–2. Snapshot and handoff files, before the kill: Orca stops listing the sessions once their
  // processes end, and the switch moves the old account's history away. A session opened while this
  // runs would be killed without a handoff, so snapshot again until nothing new appears.
  const refusedSnapshot = (error: unknown): SwitchResult =>
    error instanceof RefusedError
      ? done({ error: error.message })
      : done({ error: `读取 Orca 里的会话失败，所以没有切换：${(error as Error).message}` })
  const written = new Map<string, string>()
  const writeFailures = new Map<string, SessionNote>()
  // What every build so far found per session id; later builds win.
  const knownSessions = new Map<string, SnapshotSession>()
  const lastSkipped = new Map<string, SkippedSession>()
  const build = async (from: LocalAgents) => {
    const result = await buildSessions(from, deps.claudeDir)
    for (const session of result.sessions) {
      knownSessions.set(session.sessionId, session)
      lastSkipped.delete(session.sessionId)
    }
    for (const entry of result.skipped) lastSkipped.set(entry.sessionId, entry)
    return result
  }
  const writeHandoffs = async (sessions: readonly SnapshotSession[]): Promise<void> => {
    deps.progress(`整理 ${sessions.length} 个会话的交接文件`)
    for (const session of sessions) {
      const path = handoffPath(deps.handoffDir, session.sessionId)
      try {
        const text = await readFile(session.transcriptPath, 'utf8')
        const identity: OldIdentity = { sessionId: session.sessionId, ...identityBase }
        const { markdown } = buildHandoff(text, identity)
        await writePrivate(deps.handoffDir, path, markdown)
        written.set(session.sessionId, path)
        writeFailures.delete(session.sessionId)
      } catch (error) {
        writeFailures.set(
          session.sessionId,
          sessionNote(session, '没有交接', `交接文件没能保存（${(error as Error).message}），所以没有给它开新终端。`, TELL_CLAUDE(session))
        )
      }
    }
  }

  deps.progress('记录正在打开的 Claude 会话')
  let listing: LocalAgents
  let built: Awaited<ReturnType<typeof buildSessions>>
  try {
    listing = await listLocalAgents(deps)
  } catch (error) {
    return refusedSnapshot(error)
  }

  // Orca chats are handed over in place (chat.ts): export each one's history now, before the
  // switch moves anything. Nothing about a chat changes yet. Their Claude sessions are taken out of
  // the transcript path below, so no new chat is opened for them.
  const home = deps.home ?? homedir()
  const workspaces = listing.rows.map((row) => row.workspace)
  const isBot = (worktreeId: string): boolean =>
    workspaces.some((w) => (w.id === worktreeId || `id:${w.id}` === worktreeId) && isBotHome(w, home))
  const orcaCli = (args: string[]) => runOrca(deps, args)
  const chatDeps: ChatDeps = {
    bridge: deps.chats ?? null,
    orca: orcaCli,
    handoffDir: deps.handoffDir,
    isBot,
    writePrivate,
    identity: identityBase,
    identityOf: async (claudeSessionId) => {
      // The same records the terminal path merges: the transcript's session-owner lines.
      const paths = SESSION_ID.test(claudeSessionId) ? await findTranscripts(deps.claudeDir, claudeSessionId) : []
      if (paths.length !== 1) return { emails: [], accountIds: [], orgIds: [] }
      try {
        return identifiersInTranscript(parseTranscript(await readFile(paths[0]!, 'utf8')))
      } catch {
        return { emails: [], accountIds: [], orgIds: [] }
      }
    },
    stamp: deps.stamp ?? switchStamp(),
    progress: deps.progress,
    log: deps.log
  }
  const plan = await prepareChats(chatDeps)
  const IN_PLACE = '(in place)'
  for (const id of plan.handledClaudeIds) written.set(id, IN_PLACE)
  if (plan.unavailable) deps.log(`chats not handed over this time: ${plan.unavailable} (${plan.detail ?? ''})`)

  try {
    built = await build(listing)
  } catch (error) {
    return refusedSnapshot(error)
  }
  await writeHandoffs(built.sessions.filter((session) => !plan.handledClaudeIds.has(session.sessionId)))
  // Then the light check: ids only, no transcript reading or rewriting, so the gap between the last
  // check and the kill is as short as it can be. Every id it lists must have a written handoff: an
  // id without one (new, or whose transcript was missing or unwritable before) gets one more try,
  // and the check runs again. An id that fails that try too is reported, not retried. The last
  // check and the kill are still not atomic: a session opened in that gap is closed without a handoff.
  const gaveUp = new Set<string>()
  let settled = false
  for (let check = 0; check < MAX_RESNAPSHOTS; check++) {
    deps.progress('再确认一次有没有新开的 Claude 会话')
    try {
      listing = await listLocalAgents(deps)
    } catch (error) {
      return refusedSnapshot(error)
    }
    const pending = [...listing.claudeIds].filter((id) => !written.has(id) && !gaveUp.has(id))
    if (pending.length === 0) {
      settled = true
      break
    }
    try {
      built = await build(listing)
    } catch (error) {
      return refusedSnapshot(error)
    }
    await writeHandoffs(built.sessions.filter((session) => pending.includes(session.sessionId)))
    for (const id of pending) if (!written.has(id)) gaveUp.add(id)
  }
  if (!settled) {
    return done({
      error: `切换前反复检查，一直有新的 Claude 会话打开（检查了 ${MAX_RESNAPSHOTS + 1} 次），所以没有切换。请等会话都开好后再试。`
    })
  }
  // Reconcile with the final list: what it names and has a handoff is opened again, the rest is
  // reported. A session the final check no longer lists is neither. Chats handed over in place are
  // left to step 6.
  const finalIds = [...listing.claudeIds].filter((id) => !plan.handledClaudeIds.has(id))
  const ready: { session: SnapshotSession; path: string }[] = []
  // Every listed session with a transcript, handed over or not: their old panes are settled in step 5.
  // Terminal, surface and workspace come from the final listing, not from the round that found it.
  const finalById = new Map<string, SnapshotSession>()
  for (const id of finalIds) {
    const known = knownSessions.get(id)
    const session = known ? sessionInListing(listing, known) : null
    if (session) finalById.set(id, session)
  }
  let finalSessions = [...finalById.values()]
  // Which note belongs to which session id, so a chat found later to be reported already drops it.
  const failureIds = new Map<SessionNote, string>()
  for (const id of finalIds) {
    const session = finalById.get(id) ?? knownSessions.get(id)
    const path = written.get(id)
    if (session && path) {
      ready.push({ session, path })
      continue
    }
    const skippedNow = lastSkipped.get(id)
    if (!writeFailures.has(id) && skippedNow?.quiet) {
      // Nothing to hand over: not listed anywhere, only logged.
      deps.log(`session ${id} (${skippedNow.note.workspace}) has no transcript: not handed over, not listed`)
      continue
    }
    const failure =
      writeFailures.get(id) ??
      skippedNow?.note ??
      sessionNote(
        session ?? { title: 'Claude', workspaceName: '', sessionId: id },
        '没有交接',
        '插件没能给它整理出交接内容，所以没有给它开新终端。',
        TELL_CLAUDE(session ?? { title: 'Claude', workspaceName: '', sessionId: id })
      )
    failures.push(failure)
    failureIds.set(failure, id)
  }
  const chatNotes: ChatNote[] = [...plan.notes]
  // Why a chat the plan did not take was not handed over, said plainly.
  const notTakenReason = plan.unavailable ?? '插件开始交接时它还不在 Orca 的聊天列表里'

  // 3. The switch itself.
  const failed = await use()
  if (failed) return done({ error: failed })
  deps.log(`switched to ${target}; ${ready.length} handoff(s) to open, ${plan.ready.length} chat(s) to hand over in place`)

  // After the kill: read-only questions to Orca, kept out of the gap between the last check and the kill.
  // A chat the plan did not take is never given a new chat: it is reported with its handoff to send
  // by hand. Which Orca chat it is, so the result can name it, is asked only when there is one.
  const chatOf = new Map<string, OrcaChat>()
  const alreadyReported = new Set<string>()
  if (plan.unmappedOrcaIds.size > 0 || ready.some(({ session }) => session.surface === 'chat') || plan.unavailable !== null) {
    deps.progress('查找这些聊天在 Orca 里是哪个')
    for (const id of finalIds) {
      const session = finalById.get(id) ?? knownSessions.get(id)
      if (session && session.surface !== 'chat') continue
      const chat = await chatForClaude(orcaCli, id, isBot)
      if (!chat) continue
      // Already reported when its handoff was made (or could not be).
      if (plan.unmappedOrcaIds.has(chat.orcaSessionId)) alreadyReported.add(id)
      else chatOf.set(id, chat)
    }
    const named = await withRealNames(chatDeps, [...chatOf.values()])
    for (const [id, chat] of chatOf) chatOf.set(id, named.find((c) => c.orcaSessionId === chat.orcaSessionId) ?? chat)
  }
  for (let i = ready.length - 1; i >= 0; i--) {
    const { session, path } = ready[i]!
    const chat = chatOf.get(session.sessionId)
    if (session.surface !== 'chat' && !chat && !alreadyReported.has(session.sessionId)) continue
    ready.splice(i, 1)
    if (alreadyReported.has(session.sessionId)) continue
    alreadyReported.add(session.sessionId)
    if (chat) {
      chatNotes.push(notSentNote(chat, `${notTakenReason}，所以没有清空它`, null, path))
    } else {
      failures.push(
        sessionNote(
          { ...session, surface: 'chat' },
          '没发交接',
          `${notTakenReason}，插件也没在 Orca 里找到这个聊天，所以没有清空它。切换账号后，它原来的对话接不上了，这个聊天下一条消息进来会报错。`,
          `打开这个聊天，输入 /clear，再把这段话发给它：${chatHandoffPrompt(path)}`
        )
      )
    }
  }
  if (alreadyReported.size > 0) {
    finalSessions = finalSessions.filter((session) => !alreadyReported.has(session.sessionId))
    for (let i = failures.length - 1; i >= 0; i--) if (alreadyReported.has(failureIds.get(failures[i]!) ?? '')) failures.splice(i, 1)
  }

  const launch = async (worktree: string, prompt: string): Promise<{ ok: true } | { ok: false; reason: string; opened: boolean }> => {
    const answer = await runOrca(deps, ['agent', 'launch', '--agent', 'claude', '--worktree', worktree, '--surface', 'terminal', '--prompt', prompt])
    if (!answer.ok) return { ok: false, reason: answer.reason, opened: false }
    const promptOutcome = answer.answer.result?.prompt?.outcome
    if (!promptOutcome || !DELIVERED_PROMPT.has(promptOutcome)) {
      return { ok: false, reason: promptOutcome ?? '没有结果', opened: true }
    }
    return { ok: true }
  }

  // 4. A new session per handoff, on the surface the old one used.
  let opened = 0
  const launched: SnapshotSession[] = []
  const openedSessions: OpenedSession[] = []
  for (const { session, path } of ready) {
    deps.progress(`打开新会话：${session.title}`)
    const firstPrompt = handoffPrompt(path)
    const answer = await launch(session.worktreeSelector, firstPrompt)
    if (!answer.ok) {
      failures.push(
        answer.opened
          ? sessionNote(
              session,
              '没接上',
              `插件在同一个工作区开了一个新的 Claude 终端，但交接提示没送进去（${answer.reason}）。旧终端还留着。`,
              `打开新开的那个 Claude 终端，把这段话发给它：${firstPrompt}`
            )
          : sessionNote(
              session,
              '没接上',
              `插件没能给它开新的 Claude 终端（${answer.reason}）。旧终端还留着。`,
              `如果还要接着用它，自己开一个新的 Claude 终端，把这段话发给它：${firstPrompt}`
            )
      )
      continue
    }
    opened++
    launched.push(session)
    openedSessions.push({ title: session.title, workspace: session.workspaceName, id: session.sessionId.slice(0, 8) })
  }

  // 5. Close the old panes whose work moved on: running ones, and sleeping ones (their transcript
  // moved with the old account, so they could never resume). Only what the plugin cannot settle
  // safely is left for the person, with what happened and what to do.
  for (const session of finalSessions) {
    // Every final session carries terminalAtHandoff; null there (a sleeping pane then) counts too.
    const moved = session.terminalAtHandoff !== undefined && session.terminalAtHandoff !== session.terminalId
    const wasLaunched = launched.includes(session)
    // A session whose new one did not open is already among the failures; its old pane stays.
    if (!wasLaunched) continue
    if (session.surface === 'running-pane' && moved) {
      // Its old handle may run something else by now, and the new one was never checked.
      leftOpen.push(
        oldPaneNote(
          session,
          '旧的 Claude 终端',
          '新终端已经开好了。但切换前它换到了另一个终端，插件怕关错，就没有关原来那个。',
          '看一眼那个旧终端里跑的是什么，确实是这段旧对话的话，把它关掉。'
        )
      )
    } else if (session.surface === 'running-pane' && session.terminalId) {
      // Closed only when it ended with Claude (Orca ran Claude in it with exec). A pane still running
      // something (the shell the person started Claude from) is theirs: not closed, not reported.
      const ended = paneEnded(await paneMark(deps, session.terminalId))
      if (!ended.ok) {
        deps.log(`old terminal ${session.terminalId} of ${session.sessionId} left as it is: ${ended.reason}`)
        continue
      }
      const closed = await runOrca(deps, ['terminal', 'close', '--terminal', session.terminalId])
      if (!closed.ok) {
        leftOpen.push(oldPaneNote(session, '旧的 Claude 终端', `新终端已经开好了，但旧终端没能关掉（${closed.reason}）。`, '把这个旧终端关掉。'))
      }
    } else if (session.surface === 'sleeping-pane') {
      // A sleeping pane left open is not listed: only logged.
      const closed = await closeSleepingPane(orcaCli, session.sessionId)
      if (!closed.ok) deps.log(`sleeping pane of ${session.sessionId} left open: ${closed.reason}`)
    }
  }

  // 6. Orca chats in place: clear, then send the handoff prompt, one after another.
  chatNotes.push(...(await handOverChats(chatDeps, plan.ready, { concurrency: deps.chatConcurrency })))
  for (const chat of chatNotes) if (chat.detail) deps.log(`chat ${chat.orcaSessionId} ${chat.status}: ${chat.detail}`)

  return done({ ok: true, opened, openedSessions, chats: chatNotes })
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
  if (result.inherited === false) return `已切换到 ${result.account}，没有继承上下文`
  const groups = (result.chats ?? []).map(chatGroup)
  const sent = groups.filter((g) => g === 'sent').length
  const notSent = groups.length - sent
  const parts = [`已切换到 ${result.account}`, `新开了 ${result.opened} 个会话`]
  if (sent > 0) parts.push(`${sent} 个聊天已发交接`)
  if (notSent > 0) parts.push(`${notSent} 个聊天没发出去`)
  const todo = result.failures.length + result.leftOpen.length
  if (todo > 0) parts.push(`有 ${todo} 个会话要你处理`)
  return `${parts.join('，')}${notSent + todo > 0 ? '，详情见面板' : ''}`
}
