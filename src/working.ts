// Claude agents that are mid-turn: a switch would interrupt them, so the panel asks first.
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { WorkingAgent, WorkingList } from './protocol.ts'

type Host = { call(method: string, params?: unknown): Promise<unknown> }

interface WorkspaceRow {
  id: string
  kind?: string
  name: string
  project?: string | null
  path?: string
  hostId: string | null
}

interface AgentRow {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: string
  sessionId?: string | null
}

interface SessionRow {
  sessionId: string
  title: string
}

/** History titles by session id: a session keeps its title, so each is read once. */
const historyTitles = new Map<string, string>()

/**
 * Titles from Orca's Agent Session History (`agent.listSessions`, capability `history:read`) for the
 * sessions in `wanted`, read once per workspace that has one. A chat tab has no terminal, so
 * `agents.list` gives it no title; its history title is the start of its first message. A failed
 * read only leaves the title out.
 */
async function titlesFromHistory(host: Host, wanted: Map<string, Set<string>>): Promise<Map<string, string>> {
  for (const [workspaceId, sessions] of wanted) {
    if ([...sessions].every((id) => historyTitles.has(id))) continue
    try {
      const answer = (await host.call('agent.listSessions', { workspaceId, limit: 200 })) as { sessions: SessionRow[] }
      if (historyTitles.size > 1000) historyTitles.clear()
      for (const row of answer.sessions ?? []) {
        const title = typeof row.title === 'string' ? row.title.trim() : ''
        if (sessions.has(row.sessionId) && title) historyTitles.set(row.sessionId, title)
      }
    } catch {
      // No history (older Orca, no access): the agent keeps its fallback title.
    }
  }
  return historyTitles
}

/** What `unchecked` names when not even the workspace list could be read. */
export const ALL_WORKSPACES = '所有工作区（读不到工作区列表）'

/**
 * Whether a workspace is an Orca bot's home: a folder workspace directly under `~/.orca/bots`,
 * where Orca keeps every bot's folder (orca src/main/bots/bot-home.ts). Its name is the bot's name.
 */
export function isBotHome(workspace: WorkspaceRow, home: string): boolean {
  return workspace.kind === 'folder' && typeof workspace.path === 'string' && dirname(workspace.path) === join(home, '.orca', 'bots')
}

/**
 * Every Claude agent in a local workspace whose state is `working` or `blocked`. `waiting` and
 * `done` sit between turns and are left out. SSH and paired-host workspaces are skipped (the switch
 * leaves them alone). A read that fails is not taken as "nobody works": the workspace is named in
 * `unchecked` (or ALL_WORKSPACES when the workspace list itself fails), and never throws.
 */
export async function listWorkingAgents(host: Host, home: string = homedir()): Promise<WorkingList> {
  let listed: { workspaces: WorkspaceRow[]; truncated?: boolean }
  try {
    listed = (await host.call('workspace.list', {})) as { workspaces: WorkspaceRow[]; truncated?: boolean }
  } catch {
    return { agents: [], unchecked: [ALL_WORKSPACES] }
  }
  const found: (WorkingAgent & { sessionId: string | null })[] = []
  const unchecked: string[] = listed.truncated ? ['工作区列表被截断，后面的工作区没查到'] : []
  for (const workspace of listed.workspaces) {
    if (workspace.hostId !== null && workspace.hostId !== 'local') continue
    let agents: AgentRow[]
    try {
      agents = ((await host.call('agents.list', { workspaceId: workspace.id })) as { agents: AgentRow[] }).agents
      if (!Array.isArray(agents)) throw new Error('no agent list')
    } catch {
      unchecked.push(workspace.name)
      continue
    }
    const bot = isBotHome(workspace, home)
    for (const agent of agents) {
      if (agent.agent !== 'claude' || (agent.state !== 'working' && agent.state !== 'blocked')) continue
      found.push({
        title: agent.title?.trim() || '',
        bot,
        project: workspace.project?.trim() || null,
        workspace: workspace.name,
        workspaceId: workspace.id,
        terminalId: agent.terminalId || null,
        state: agent.state,
        sessionId: agent.sessionId || null
      })
    }
  }
  const wanted = new Map<string, Set<string>>()
  for (const agent of found) {
    if (agent.title || !agent.sessionId) continue
    const sessions = wanted.get(agent.workspaceId) ?? new Set<string>()
    wanted.set(agent.workspaceId, sessions.add(agent.sessionId))
  }
  const titles = wanted.size > 0 ? await titlesFromHistory(host, wanted) : historyTitles
  return {
    agents: found.map(({ sessionId, ...agent }) => ({
      ...agent,
      // Still untitled: a bot's card names the bot instead, anything else reads "Claude".
      title: agent.title || (sessionId ? titles.get(sessionId) : undefined) || (agent.bot ? '' : 'Claude')
    })),
    unchecked
  }
}
