// The account switch: snapshot Orca's Claude sessions, write a sanitized handoff for each, run
// `ccacc use <name> --close-claude`, then open a new session per handoff and close old running panes.
// Every outside effect goes through `SwitchDeps`, so tests drive it with fakes.
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildHandoff, type OldIdentity } from './handoff.ts'
import type { Account, SessionNote, SwitchResult } from './protocol.ts'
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
}

/** Where a snapshotted session lives in Orca. */
export type Surface = 'running-pane' | 'sleeping-pane' | 'chat'

export interface SnapshotSession {
  sessionId: string
  title: string
  workspaceId: string
  workspaceName: string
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
  name: string
  path: string
  hostId: string | null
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
  return workspaceId.startsWith('identity:') ? workspaceId : `id:${workspaceId}`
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
 * without a session id (a stopped one without an id is left out: closing it loses nothing). Sessions whose transcript is missing land in `skipped` and are reported.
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
        problems.push(`${workspace.name}：Claude 会话「${agent.title?.trim() || 'Claude'}」还没有会话 ID`)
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
      if (!SESSION_ID.test(sessionId)) {
        skipped.push({ sessionId, note: { title, workspace: workspace.name, reason: '会话 ID 格式不认识' } })
        continue
      }
      const transcripts = await findTranscripts(claudeDir, sessionId)
      if (transcripts.length !== 1) {
        skipped.push({
          sessionId,
          note: {
            title,
            workspace: workspace.name,
            reason: transcripts.length === 0 ? '找不到会话记录文件' : `找到 ${transcripts.length} 个同名会话记录文件`
          }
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
    outcome?: { kind?: string; handle?: string }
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

async function runOrca(deps: SwitchDeps, args: string[]): Promise<{ ok: true; answer: CliAnswer } | { ok: false; reason: string }> {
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
    failures,
    leftOpen,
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
  const lastSkipped = new Map<string, SessionNote>()
  const build = async (from: LocalAgents) => {
    const result = await buildSessions(from, deps.claudeDir)
    for (const session of result.sessions) {
      knownSessions.set(session.sessionId, session)
      lastSkipped.delete(session.sessionId)
    }
    for (const entry of result.skipped) lastSkipped.set(entry.sessionId, entry.note)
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
        writeFailures.set(session.sessionId, {
          title: session.title,
          workspace: session.workspaceName,
          reason: `写交接文件失败：${(error as Error).message}`
        })
      }
    }
  }

  deps.progress('记录正在打开的 Claude 会话')
  let listing: LocalAgents
  let built: Awaited<ReturnType<typeof buildSessions>>
  try {
    listing = await listLocalAgents(deps)
    built = await build(listing)
  } catch (error) {
    return refusedSnapshot(error)
  }
  await writeHandoffs(built.sessions)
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
  // reported. A session the final check no longer lists is neither.
  const finalIds = listing.claudeIds
  const ready: { session: SnapshotSession; path: string }[] = []
  // Every listed session with a transcript, handed over or not: their old panes are settled in step 5.
  // Terminal, surface and workspace come from the final listing, not from the round that found it.
  const finalById = new Map<string, SnapshotSession>()
  for (const id of finalIds) {
    const known = knownSessions.get(id)
    const session = known ? sessionInListing(listing, known) : null
    if (session) finalById.set(id, session)
  }
  const finalSessions = [...finalById.values()]
  for (const id of finalIds) {
    const session = finalById.get(id) ?? knownSessions.get(id)
    const path = written.get(id)
    if (session && path) {
      ready.push({ session, path })
      continue
    }
    failures.push(
      writeFailures.get(id) ??
        lastSkipped.get(id) ?? { title: session?.title ?? 'Claude', workspace: session?.workspaceName ?? '', reason: '没写出交接文件' }
    )
  }

  // 3. The switch itself.
  const failed = await use()
  if (failed) return done({ error: failed })
  deps.log(`switched to ${target}; ${ready.length} handoff(s) to open`)

  // 4. A new session per handoff, on the surface the old one used.
  let opened = 0
  const launched: SnapshotSession[] = []
  for (const { session, path } of ready) {
    deps.progress(`打开新会话：${session.title}`)
    const surface = session.surface === 'chat' ? 'chat' : 'terminal'
    const answer = await runOrca(deps, [
      'agent',
      'launch',
      '--agent',
      'claude',
      '--worktree',
      session.worktreeSelector,
      '--surface',
      surface,
      '--prompt',
      handoffPrompt(path)
    ])
    if (!answer.ok) {
      failures.push({ title: session.title, workspace: session.workspaceName, reason: `新会话没有打开：${answer.reason}` })
      continue
    }
    const promptOutcome = answer.answer.result?.prompt?.outcome
    if (!promptOutcome || !DELIVERED_PROMPT.has(promptOutcome)) {
      failures.push({
        title: session.title,
        workspace: session.workspaceName,
        reason: `新会话打开了，但交接提示没有送到（${promptOutcome ?? '没有结果'}），请在新会话里手动发：${handoffPrompt(path)}`
      })
      continue
    }
    opened++
    launched.push(session)
    const kind = answer.answer.result?.outcome?.kind
    if (surface === 'chat' && kind && kind !== 'chat') {
      deps.log(`chat launch for ${session.sessionId} fell back to ${kind}`)
    }
  }

  // 5. Close the old running panes whose work moved on; leave sleeping panes and chats alone.
  for (const session of finalSessions) {
    const note = { title: session.title, workspace: session.workspaceName }
    // Every final session carries terminalAtHandoff; null there (a sleeping pane then) counts too.
    const moved = session.terminalAtHandoff !== undefined && session.terminalAtHandoff !== session.terminalId
    if (session.surface === 'running-pane' && moved) {
      // Its old handle may run something else by now, and the new one was never checked.
      leftOpen.push({ ...note, reason: '切换前这个会话换了终端，为免关错没有关它，请确认后手动关闭' })
    } else if (session.surface === 'running-pane' && session.terminalId && launched.includes(session)) {
      const closed = await runOrca(deps, ['terminal', 'close', '--terminal', session.terminalId])
      if (!closed.ok) leftOpen.push({ ...note, reason: `旧终端没关掉：${closed.reason}` })
    } else if (session.surface === 'chat') {
      leftOpen.push({ ...note, reason: '旧的聊天标签页' })
    } else if (session.surface === 'sleeping-pane') {
      leftOpen.push({
        ...note,
        reason: '旧的休眠终端：会话记录已随旧账号移走，唤醒后接不上原来的对话，请直接关闭'
      })
    } else {
      leftOpen.push({ ...note, reason: '旧终端（新会话没接上，所以保留）' })
    }
  }

  return done({ ok: true, opened })
}

/** One line for the notification. */
export function summarize(result: SwitchResult): string {
  if (!result.ok) return result.error ?? '切换失败'
  if (result.inherited === false) return `已切换到 ${result.account}，没有继承上下文`
  const parts = [`已切换到 ${result.account}`, `打开了 ${result.opened} 个新会话`]
  if (result.failures.length > 0) parts.push(`${result.failures.length} 个没接上`)
  if (result.leftOpen.length > 0) parts.push(`${result.leftOpen.length} 个旧标签页待手动关闭`)
  return parts.join('，')
}
