// Claude agents that are mid-turn: a switch would interrupt them, so the panel asks first.
import type { WorkingAgent, WorkingList } from './protocol.ts'

type Host = { call(method: string, params?: unknown): Promise<unknown> }

interface WorkspaceRow {
  id: string
  name: string
  project?: string | null
  hostId: string | null
}

interface AgentRow {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: string
}

/** What `unchecked` names when not even the workspace list could be read. */
export const ALL_WORKSPACES = '所有工作区（读不到工作区列表）'

/**
 * Every Claude agent in a local workspace whose state is `working` or `blocked`. `waiting` and
 * `done` sit between turns and are left out. SSH and paired-host workspaces are skipped (the switch
 * leaves them alone). A read that fails is not taken as "nobody works": the workspace is named in
 * `unchecked` (or ALL_WORKSPACES when the workspace list itself fails), and never throws.
 */
export async function listWorkingAgents(host: Host): Promise<WorkingList> {
  let listed: { workspaces: WorkspaceRow[]; truncated?: boolean }
  try {
    listed = (await host.call('workspace.list', {})) as { workspaces: WorkspaceRow[]; truncated?: boolean }
  } catch {
    return { agents: [], unchecked: [ALL_WORKSPACES] }
  }
  const found: WorkingAgent[] = []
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
    for (const agent of agents) {
      if (agent.agent !== 'claude' || (agent.state !== 'working' && agent.state !== 'blocked')) continue
      found.push({
        title: agent.title?.trim() || 'Claude',
        project: workspace.project?.trim() || null,
        workspace: workspace.name,
        workspaceId: workspace.id,
        terminalId: agent.terminalId || null,
        state: agent.state
      })
    }
  }
  return { agents: found, unchecked }
}
