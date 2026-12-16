// The account switch: snapshot Orca's Claude sessions, write a sanitized handoff for each, run
// `ccacc use <name> --close-claude`, then open a new session per handoff and close old running panes.
// Every outside effect goes through `SwitchDeps`, so tests drive it with fakes.
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildHandoff, type OldIdentity } from './handoff.ts'
import type { Account, SessionNote, SwitchResult } from './protocol.ts'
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
}

export interface ListedAccounts {
  active: string | null
  accounts: Account[]
}

const CCACC_LIST_TIMEOUT_MS = 30_000
const CCACC_USE_TIMEOUT_MS = 5 * 60_000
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
 * The `entrypoint` Claude Code stamped on the transcript. Orca starts its native chats with
 * CLAUDE_CODE_ENTRYPOINT=orca (orca src/shared/agent-launch/startup/claude-chat-entrypoint.ts);
 * a terminal pane runs the plain CLI (`cli`).
 */
export function transcriptEntrypoint(text: string): string | null {
  for (const line of text.split('\n', 400)) {
    const match = /"entrypoint"\s*:\s*"([^"]+)"/.exec(line)
    if (match) return match[1]!
  }
  return null
}

export function classify(terminalId: string | null, entrypoint: string | null): Surface {
  if (terminalId) return 'running-pane'
  return entrypoint === 'orca' ? 'chat' : 'sleeping-pane'
}

/** Orca's Claude sessions on this machine, with their transcripts. Sessions that cannot be handed over land in `skipped`. */
export async function snapshotSessions(
  deps: Pick<SwitchDeps, 'host' | 'claudeDir'>
): Promise<{ sessions: SnapshotSession[]; skipped: SessionNote[] }> {
  const listed = (await deps.host.call('workspace.list', {})) as { workspaces: WorkspaceRow[] }
  const sessions: SnapshotSession[] = []
  const skipped: SessionNote[] = []
  const seen = new Set<string>()
  for (const workspace of listed.workspaces) {
    // ccacc acts on this Mac only; sessions on SSH or paired hosts are not touched.
    if (workspace.hostId !== null && workspace.hostId !== 'local') continue
    let agents: AgentRow[]
    try {
      agents = ((await deps.host.call('agents.list', { workspaceId: workspace.id })) as { agents: AgentRow[] }).agents
    } catch {
      continue
    }
    // Live panes first, so a session shown twice keeps its running pane.
    const ordered = [...agents].sort((a, b) => Number(Boolean(b.terminalId)) - Number(Boolean(a.terminalId)))
    for (const agent of ordered) {
      if (agent.agent !== 'claude' || !agent.sessionId) continue
      const sessionId = agent.sessionId
      if (seen.has(sessionId)) continue
      seen.add(sessionId)
      const title = agent.title?.trim() || 'Claude'
      if (!SESSION_ID.test(sessionId)) {
        skipped.push({ title, workspace: workspace.name, reason: '会话 ID 格式不认识' })
        continue
      }
      const transcripts = await findTranscripts(deps.claudeDir, sessionId)
      if (transcripts.length !== 1) {
        skipped.push({
          title,
          workspace: workspace.name,
          reason: transcripts.length === 0 ? '找不到会话记录文件' : `找到 ${transcripts.length} 个同名会话记录文件`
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
        transcriptPath: transcripts[0]!
      })
    }
  }
  return { sessions, skipped }
}

// ---------------------------------------------------------------------------------------------
// Identity and handoff files

/** The active login's ids from `.claude.json` `oauthAccount`. Missing or unreadable: none. */
export async function readOauthAccount(claudeJsonPath: string): Promise<{ email?: string; accountId?: string; orgId?: string }> {
  try {
    const value = JSON.parse(await readFile(claudeJsonPath, 'utf8')) as { oauthAccount?: Record<string, unknown> }
    const oauth = value.oauthAccount ?? {}
    return {
      ...(typeof oauth.emailAddress === 'string' ? { email: oauth.emailAddress } : {}),
      ...(typeof oauth.accountUuid === 'string' ? { accountId: oauth.accountUuid } : {}),
      ...(typeof oauth.organizationUuid === 'string' ? { orgId: oauth.organizationUuid } : {})
    }
  } catch {
    return {}
  }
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
  result?: { outcome?: { kind?: string; handle?: string } }
  error?: { code?: string; message?: string }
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

export async function performSwitch(deps: SwitchDeps, target: string): Promise<SwitchResult> {
  const failures: SessionNote[] = []
  const leftOpen: SessionNote[] = []
  const done = (fields: Partial<SwitchResult>): SwitchResult => ({
    ok: false,
    account: target,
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
  const oauth = await readOauthAccount(deps.claudeJsonPath)
  const activeEmail = listed.accounts.find((account) => account.name === listed.active)?.email ?? null
  const identityBase = {
    emails: [oauth.email, activeEmail].filter((v): v is string => Boolean(v)),
    accountIds: oauth.accountId ? [oauth.accountId] : [],
    orgIds: oauth.orgId ? [oauth.orgId] : []
  }

  // 1. Snapshot, before the kill: Orca stops listing the sessions once their processes end.
  deps.progress('记录正在打开的 Claude 会话')
  let snapshot: Awaited<ReturnType<typeof snapshotSessions>>
  try {
    snapshot = await snapshotSessions(deps)
  } catch (error) {
    return done({ error: `读取 Orca 里的会话失败：${(error as Error).message}` })
  }
  failures.push(...snapshot.skipped)

  // 2. Handoff files, before the switch moves the old account's history away.
  deps.progress(`整理 ${snapshot.sessions.length} 个会话的交接文件`)
  const ready: { session: SnapshotSession; path: string }[] = []
  for (const session of snapshot.sessions) {
    const path = handoffPath(deps.handoffDir, session.sessionId)
    try {
      const text = await readFile(session.transcriptPath, 'utf8')
      const identity: OldIdentity = { sessionId: session.sessionId, ...identityBase }
      const { markdown } = buildHandoff(text, identity)
      await writePrivate(deps.handoffDir, path, markdown)
      ready.push({ session, path })
    } catch (error) {
      failures.push({ title: session.title, workspace: session.workspaceName, reason: `写交接文件失败：${(error as Error).message}` })
    }
  }

  // 3. The switch itself. Never aborted midway: it kills Claude and moves files.
  deps.progress(`切换到 ${target}（会关闭本机所有 Claude 进程）`)
  const use = await deps.run(deps.ccaccPath, ['use', target, '--close-claude'], { timeoutMs: CCACC_USE_TIMEOUT_MS })
  if (use.failure || use.code !== 0) {
    return done({ error: `ccacc use 失败：${failureText(use)}` })
  }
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
    opened++
    launched.push(session)
    const kind = answer.answer.result?.outcome?.kind
    if (surface === 'chat' && kind && kind !== 'chat') {
      deps.log(`chat launch for ${session.sessionId} fell back to ${kind}`)
    }
  }

  // 5. Close the old running panes whose work moved on; leave sleeping panes and chats alone.
  for (const session of snapshot.sessions) {
    const note = { title: session.title, workspace: session.workspaceName }
    if (session.surface === 'running-pane' && session.terminalId && launched.includes(session)) {
      const closed = await runOrca(deps, ['terminal', 'close', '--terminal', session.terminalId])
      if (!closed.ok) leftOpen.push({ ...note, reason: `旧终端没关掉：${closed.reason}` })
    } else if (session.surface === 'chat') {
      leftOpen.push({ ...note, reason: '旧的聊天标签页' })
    } else if (session.surface === 'sleeping-pane') {
      leftOpen.push({ ...note, reason: '旧的休眠终端' })
    } else {
      leftOpen.push({ ...note, reason: '旧终端（新会话没打开，所以保留）' })
    }
  }

  return done({ ok: true, opened })
}

/** One line for the notification. */
export function summarize(result: SwitchResult): string {
  if (!result.ok) return result.error ?? '切换失败'
  const parts = [`已切换到 ${result.account}`, `打开了 ${result.opened} 个新会话`]
  if (result.failures.length > 0) parts.push(`${result.failures.length} 个没接上`)
  if (result.leftOpen.length > 0) parts.push(`${result.leftOpen.length} 个旧标签页待手动关闭`)
  return parts.join('，')
}
