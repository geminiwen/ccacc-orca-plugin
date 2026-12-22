// `orca plugin check` renders the panel once per scenario. Every scenario stubs the worker's
// requests, so check never runs the real ccacc.
import { defineCheck } from 'orca/testing'

const accounts = [
  { name: 'work', email: 'old@example.test', plan: 'Max', weeklyResetAt: 1797000000, loginExpiresAt: 1798000000, active: true },
  { name: 'home', email: 'new@example.test', plan: 'Pro', weeklyResetAt: 1797100000, loginExpiresAt: 1799000000, active: false }
]
const nobody = { agents: [], unchecked: [] }
const idle = { running: false, account: null, startedAt: null, step: null, result: null }
const working = {
  agents: [
    { title: 'Fix login', bot: false, project: 'ccacc', workspace: 'wt-one', workspaceId: 'repo1::/fake/wt-one', terminalId: 'term_running', state: 'working' },
    { title: '', bot: true, project: null, workspace: 'CG 温', workspaceId: 'folder:589053c1', terminalId: null, state: 'working' },
    { title: 'Docs chat', bot: false, project: null, workspace: 'wt-two-with-a-really-long-worktree-name', workspaceId: 'identity:fake-two', terminalId: null, state: 'blocked' }
  ],
  unchecked: ['wt-three']
}
const running = { running: true, account: 'home', startedAt: 1, step: '重新打开会话：Fix login', result: null }

export default defineCheck({
  accounts: {
    requests: { 'ccacc.list': { ok: true, active: 'work', accounts, busy: false, handoff: true }, 'ccacc.state': idle, 'ccacc.working': nobody }
  },
  working: {
    requests: { 'ccacc.list': { ok: true, active: 'work', accounts, busy: false, handoff: true }, 'ccacc.state': idle, 'ccacc.working': working }
  },
  missing: {
    requests: {
      'ccacc.list': {
        ok: false,
        missing: true,
        error: '在 ~/.local/bin/ccacc 没有找到 ccacc。请先安装 ccacc 1.3.3 或更新版本（https://github.com/geminiwen/ccacc），装在别处的话在插件设置里改「ccacc 路径」。',
        busy: false
      },
      'ccacc.state': idle,
      'ccacc.working': nobody
    }
  },
  busy: {
    requests: { 'ccacc.list': { ok: true, active: 'work', accounts, busy: true, handoff: true }, 'ccacc.state': running, 'ccacc.working': nobody }
  },
  empty: {
    requests: { 'ccacc.list': { ok: true, active: null, accounts: [], busy: false, handoff: true }, 'ccacc.state': idle, 'ccacc.working': nobody }
  },
  error: {
    requests: {
      'ccacc.list': { ok: false, error: 'ccacc list --json 的输出不是 JSON（ccacc 版本太旧？）', busy: false },
      'ccacc.state': idle,
      'ccacc.working': nobody
    }
  },
  'old-ccacc': {
    requests: { 'ccacc.list': { ok: true, active: 'work', accounts, busy: false, handoff: false }, 'ccacc.state': idle, 'ccacc.working': nobody }
  },
  switched: {
    requests: {
      'ccacc.working': nobody,
      'ccacc.list': { ok: true, active: 'home', accounts: accounts.map((a) => ({ ...a, active: a.name === 'home' })), busy: false, handoff: true },
      'ccacc.state': {
        running: false,
        account: 'home',
        startedAt: 1,
        step: null,
        result: {
          ok: true,
          account: 'home',
          inherited: true,
          opened: 2,
          openedSessions: [
            { title: 'Fix login', workspace: 'wt-one', id: '10000000' },
            { title: 'Old plan', workspace: 'wt-one', id: '20000000' }
          ],
          failures: [
            {
              title: 'Lost one',
              workspace: 'master',
              project: 'autory-service',
              id: '40000000',
              heading: 'autory-service 的 master 工作区里，有一个 Claude 终端没有重新打开',
              reason: 'ccacc 没有把它的记录移到新账号，记录还留在原来的账号里。',
              todo: '如果还要接着用它，切换回原来的账号，再在这个工作区的终端里运行下面的命令。',
              command: 'claude --resume 40000000-0000-4000-8000-000000000004'
            }
          ],
          leftOpen: [],
          finishedAt: 1
        }
      }
    }
  }
})
