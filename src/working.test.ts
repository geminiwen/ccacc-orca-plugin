import { assert, test } from 'orca/testing'
import { isBotHome, listWorkingAgents } from './working.ts'

const HOME = '/Users/someone'

test('a bot home is a folder workspace directly under ~/.orca/bots', () => {
  const folder = { id: 'folder:1', name: 'CG 温', hostId: null, kind: 'folder' }
  assert.equal(isBotHome({ ...folder, path: '/Users/someone/.orca/bots/cg' }, HOME), true)
  assert.equal(isBotHome({ ...folder, path: '/Users/someone/.orca/bots/cg/sub' }, HOME), false)
  assert.equal(isBotHome({ ...folder, path: '/Users/someone/Code/cg' }, HOME), false)
  assert.equal(isBotHome({ ...folder, kind: 'worktree', path: '/Users/someone/.orca/bots/cg' }, HOME), false)
  assert.equal(isBotHome({ id: 'folder:1', name: 'x', hostId: null }, HOME), false)
})

test("a bot's working Claude chat is listed as a bot, with no made-up title", async () => {
  const host = {
    async call(method: string, params?: unknown) {
      if (method === 'workspace.list') {
        return {
          workspaces: [
            { id: 'folder:589053c1', kind: 'folder', name: 'CG 温', project: null, path: '/Users/someone/.orca/bots/cg', hostId: null },
            { id: 'repo1::/w', kind: 'worktree', name: 'main', project: 'app', path: '/w', hostId: 'local' }
          ],
          truncated: false
        }
      }
      const id = (params as { workspaceId: string }).workspaceId
      const row = { terminalId: null, title: null, agent: 'claude', state: 'working' }
      return { agents: id === 'folder:589053c1' ? [row, { ...row, agent: 'antigravity' }] : [row] }
    }
  }
  const { agents, unchecked } = await listWorkingAgents(host, HOME)
  assert.deepEqual(unchecked, [])
  assert.deepEqual(agents, [
    { title: '', bot: true, project: null, workspace: 'CG 温', workspaceId: 'folder:589053c1', terminalId: null, state: 'working' },
    { title: 'Claude', bot: false, project: 'app', workspace: 'main', workspaceId: 'repo1::/w', terminalId: null, state: 'working' }
  ])
})

/** A host with one local worktree whose agents and session history are given. */
function historyHost(agents: object[], history: (() => unknown) | null) {
  const calls: string[] = []
  return {
    calls,
    async call(method: string) {
      calls.push(method)
      if (method === 'workspace.list') {
        return { workspaces: [{ id: 'repo1::/w', kind: 'worktree', name: 'skimmer', project: 'ext', path: '/w', hostId: 'local' }], truncated: false }
      }
      if (method === 'agents.list') return { agents }
      if (method === 'agent.listSessions' && history) return history()
      throw new Error(`unexpected ${method}`)
    }
  }
}

const chat = { terminalId: null, title: null, agent: 'claude', state: 'working' }

test("a chat tab's title comes from session history, read once per session", async () => {
  const host = historyHost([{ ...chat, sessionId: 'sess-history-1' }], () => ({
    sessions: [
      { sessionId: 'other', title: 'Not this one' },
      { sessionId: 'sess-history-1', title: '  任务：实现网页录屏第二版的插件部分  ' }
    ],
    truncated: false
  }))
  const first = await listWorkingAgents(host, HOME)
  assert.equal(first.agents[0].title, '任务：实现网页录屏第二版的插件部分')
  const second = await listWorkingAgents(host, HOME)
  assert.equal(second.agents[0].title, '任务：实现网页录屏第二版的插件部分')
  assert.equal(host.calls.filter((m) => m === 'agent.listSessions').length, 1)
})

test('a terminal title is kept and history is not read for it', async () => {
  const host = historyHost([{ ...chat, title: 'Fix login', sessionId: 'sess-history-2' }], () => ({ sessions: [], truncated: false }))
  const { agents } = await listWorkingAgents(host, HOME)
  assert.equal(agents[0].title, 'Fix login')
  assert.ok(!host.calls.includes('agent.listSessions'))
})

test('no history, or a session it does not list, falls back to "Claude"', async () => {
  const failing = historyHost([{ ...chat, sessionId: 'sess-history-3' }], () => {
    throw new Error('capability history:read was not granted')
  })
  assert.equal((await listWorkingAgents(failing, HOME)).agents[0].title, 'Claude')
  const missing = historyHost([{ ...chat, sessionId: 'sess-history-4' }], () => ({ sessions: [], truncated: false }))
  assert.equal((await listWorkingAgents(missing, HOME)).agents[0].title, 'Claude')
  // Looked up again next time: the session may reach the history later.
  await listWorkingAgents(missing, HOME)
  assert.equal(missing.calls.filter((m) => m === 'agent.listSessions').length, 2)
})
