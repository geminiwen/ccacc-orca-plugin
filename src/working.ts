// Claude agents that are mid-turn: a switch would interrupt them, so the panel asks first.
import type { WorkingAgent } from './protocol.ts'

type Host = { call(method: string, params?: unknown): Promise<unknown> }

interface WorkspaceRow {
  id: string
  name: string
  hostId: string | null
}

interface AgentRow {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: string
}

/**
 * Every Claude agent in a local workspace whose state is `working` or `blocked`. `waiting` and
 * `done` sit between turns and are left out. SSH and paired-host workspaces are skipped (the switch
 * leaves them alone), and so is a workspace whose agent list cannot be read. Throws when the
 * workspace list itself cannot be read.
 */
export async function listWorkingAgents(host: Host): Promise<WorkingAgent[]> {
  const listed = (await host.call('workspace.list', {})) as { workspaces: WorkspaceRow[] }
  const found: WorkingAgent[] = []
  for (const workspace of listed.workspaces) {
    if (workspace.hostId !== null && workspace.hostId !== 'local') continue
    let agents: AgentRow[]
    try {
      agents = ((await host.call('agents.list', { workspaceId: workspace.id })) as { agents: AgentRow[] }).agents
    } catch {
      continue
    }
    for (const agent of agents) {
      if (agent.agent !== 'claude' || (agent.state !== 'working' && agent.state !== 'blocked')) continue
      found.push({
        title: agent.title?.trim() || 'Claude',
        workspace: workspace.name,
        workspaceId: workspace.id,
        terminalId: agent.terminalId || null,
        state: agent.state
      })
    }
  }
  return found
}
