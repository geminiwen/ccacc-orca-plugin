// `orca plugin check` renders the panel once per scenario. Every scenario stubs the worker's
// requests, so check never runs the real ccacc.
import { defineCheck } from 'orca/testing'

const accounts = [
  { name: 'work', email: 'old@example.test', plan: 'Max', weeklyResetAt: 1797000000, loginExpiresAt: 1798000000, active: true },
  { name: 'home', email: 'new@example.test', plan: 'Pro', weeklyResetAt: 1797100000, loginExpiresAt: 1799000000, active: false }
]
const idle = { running: false, account: null, startedAt: null, step: null, result: null }
const running = { running: true, account: 'home', startedAt: 1, step: '整理 3 个会话的交接文件', result: null }

export default defineCheck({
  accounts: {
    requests: { 'ccacc.list': { ok: true, active: 'work', accounts, busy: false }, 'ccacc.state': idle }
  },
  busy: {
    requests: { 'ccacc.list': { ok: true, active: 'work', accounts, busy: true }, 'ccacc.state': running }
  },
  empty: {
    requests: { 'ccacc.list': { ok: true, active: null, accounts: [], busy: false }, 'ccacc.state': idle }
  },
  error: {
    requests: {
      'ccacc.list': { ok: false, error: 'ccacc list --json 的输出不是 JSON（ccacc 版本太旧？）', busy: false },
      'ccacc.state': idle
    }
  },
  switched: {
    requests: {
      'ccacc.list': { ok: true, active: 'home', accounts: accounts.map((a) => ({ ...a, active: a.name === 'home' })), busy: false },
      'ccacc.state': {
        running: false,
        account: 'home',
        startedAt: 1,
        step: null,
        result: {
        ok: true,
        account: 'home',
        opened: 2,
        failures: [{ title: 'Lost one', workspace: 'wt-two', reason: '找不到会话记录文件' }],
        leftOpen: [{ title: 'Chat about docs', workspace: 'wt-two', reason: '旧的聊天标签页' }],
        finishedAt: 1
        }
      }
    }
  }
})
