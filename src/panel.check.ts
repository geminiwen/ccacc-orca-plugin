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
const running = { running: true, account: 'home', startedAt: 1, step: '整理 3 个会话的交接文件', result: null }

export default defineCheck({
  accounts: {
    requests: { 'ccacc.list': { ok: true, active: 'work', accounts, busy: false }, 'ccacc.state': idle, 'ccacc.working': nobody }
  },
  working: {
    requests: { 'ccacc.list': { ok: true, active: 'work', accounts, busy: false }, 'ccacc.state': idle, 'ccacc.working': working }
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
    requests: { 'ccacc.list': { ok: true, active: 'work', accounts, busy: true }, 'ccacc.state': running, 'ccacc.working': nobody }
  },
  empty: {
    requests: { 'ccacc.list': { ok: true, active: null, accounts: [], busy: false }, 'ccacc.state': idle, 'ccacc.working': nobody }
  },
  error: {
    requests: {
      'ccacc.list': { ok: false, error: 'ccacc list --json 的输出不是 JSON（ccacc 版本太旧？）', busy: false },
      'ccacc.state': idle,
      'ccacc.working': nobody
    }
  },
  switched: {
    requests: {
      'ccacc.working': nobody,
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
            heading: 'autory-service 的 master 工作区里，有一个 Claude 终端没有交接',
            reason: '插件没找到它之前的对话记录，所以没法整理交接内容。',
            todo: '如果还要接着用它，打开这个终端，跟 Claude 简单说一下之前在做什么；不用的话就不用管。'
          }
        ],
        leftOpen: [],
        chats: [
          {
            label: '办公电脑温 的聊天「吴航」',
            title: '吴航',
            workspace: '办公电脑温',
            bot: true,
            orcaSessionId: 'a0000000-0000-4000-8000-000000000000',
            status: 'sent',
            what: '已发交接：清空后把交接的话发给了它。',
            todo: '不用处理。'
          },
          {
            label: 'main 里的聊天「产品讨论」',
            title: '产品讨论',
            workspace: 'main',
            bot: false,
            orcaSessionId: 'a0000001-0000-4000-8000-000000000000',
            status: 'sent',
            what: '已发交接：清空后把交接的话发给了它。',
            todo: '不用处理。'
          },
          {
            label: '办公电脑温 的聊天「周报」',
            title: '周报',
            workspace: '办公电脑温',
            bot: true,
            orcaSessionId: 'a0000002-0000-4000-8000-000000000000',
            status: 'sent',
            what: '已发交接：清空后把交接的话发给了它。',
            todo: '不用处理。'
          },
          {
            label: 'main 里的聊天「客服群」',
            title: '客服群',
            workspace: 'main',
            bot: false,
            orcaSessionId: 'a0000003-0000-4000-8000-000000000000',
            status: 'sent',
            what: '已发交接：清空后把交接的话发给了它。',
            todo: '不用处理。'
          },
          {
            label: '办公电脑温 的聊天「Home」',
            title: 'Home',
            workspace: '办公电脑温',
            bot: true,
            orcaSessionId: 'a0000004-0000-4000-8000-000000000000',
            status: 'sent',
            what: '已发交接：清空后把交接的话发给了它。',
            todo: '不用处理。'
          },
          {
            label: 'main 里的聊天「修复登录」',
            title: '修复登录',
            workspace: 'main',
            bot: false,
            orcaSessionId: 'a0000005-0000-4000-8000-000000000000',
            status: 'sent',
            what: '已发交接：清空后把交接的话发给了它。',
            todo: '不用处理。'
          },
          {
            label: '办公电脑温 的聊天「查日志」',
            title: '查日志',
            workspace: '办公电脑温',
            bot: true,
            orcaSessionId: 'a0000006-0000-4000-8000-000000000000',
            status: 'sent',
            what: '已发交接：清空后把交接的话发给了它。',
            todo: '不用处理。'
          },
          {
            label: 'main 里的聊天「发版」',
            title: '发版',
            workspace: 'main',
            bot: false,
            orcaSessionId: 'a0000007-0000-4000-8000-000000000000',
            status: 'sent',
            what: '已发交接：清空后把交接的话发给了它。',
            todo: '不用处理。'
          },
          {
            label: '办公电脑温 的聊天「设计评审」',
            title: '设计评审',
            workspace: '办公电脑温',
            bot: true,
            orcaSessionId: 'a0000008-0000-4000-8000-000000000000',
            status: 'sent',
            what: '已发交接：清空后把交接的话发给了它。',
            todo: '不用处理。'
          },
          {
            label: 'main 里的聊天「数据看板」',
            title: '数据看板',
            workspace: 'main',
            bot: false,
            orcaSessionId: 'a0000009-0000-4000-8000-000000000000',
            status: 'sent',
            what: '已发交接：清空后把交接的话发给了它。',
            todo: '不用处理。'
          },
          {
            label: '办公电脑温 的聊天「招聘」',
            title: '招聘',
            workspace: '办公电脑温',
            bot: true,
            orcaSessionId: 'a0000010-0000-4000-8000-000000000000',
            status: 'sent',
            what: '已发交接：清空后把交接的话发给了它。',
            todo: '不用处理。'
          },
          {
            label: 'main 里的聊天「值班」',
            title: '值班',
            workspace: 'main',
            bot: false,
            orcaSessionId: 'a0000011-0000-4000-8000-000000000000',
            status: 'sent',
            what: '已发交接：清空后把交接的话发给了它。',
            todo: '不用处理。'
          },
          {
            label: '办公电脑温 的聊天「Home」',
            title: 'Home',
            workspace: '办公电脑温',
            bot: true,
            orcaSessionId: 'a0000012-0000-4000-8000-000000000000',
            status: 'sent',
            what: '已发交接：清空后把交接的话发给了它。',
            todo: '不用处理。'
          },
          {
            label: 'main 里的聊天「读论文」',
            title: '读论文',
            workspace: 'main',
            bot: false,
            orcaSessionId: 'a0000013-0000-4000-8000-000000000000',
            status: 'sent',
            what: '已发交接：清空后把交接的话发给了它。',
            todo: '不用处理。'
          },
          {
            label: '股票温 的聊天「盘后复盘」',
            title: '盘后复盘',
            workspace: '股票温',
            bot: true,
            orcaSessionId: 'b2000000-0000-4000-8000-000000000000',
            status: 'not-sent',
            what: '没发出去：清空它的时候出错了，所以交接的话也没发（原因：agent busy）。切换账号后，它原来的对话接不上了，这个聊天下一条消息进来会报错。',
            todo: '请打开这个聊天，输入 /clear，再把下面这段话发给它。',
            handoffPath: '/tmp/ccacc-handoff/chat-b2000000.md',
            prompt: '这是账号切换后的上下文交接，这一轮只做一件事：\n读取 /tmp/ccacc-handoff/chat-b2000000.md（这个聊天在切换账号之前的对话记录），读完只回复一句「已接上」。'
          },
          {
            label: '开发温 的聊天「Home」',
            title: 'Home',
            workspace: '开发温',
            bot: true,
            orcaSessionId: '73b2ffd8-0000-4000-8000-000000000000',
            status: 'sent',
            what: '已发交接：清空后把交接的话发给了它。',
            todo: '不用处理。'
          },
          {
            label: 'main 里的聊天「修登录」',
            title: '修登录',
            workspace: 'main',
            bot: false,
            orcaSessionId: 'b85511d9-0000-4000-8000-000000000000',
            status: 'not-sent',
            what: '没发出去：已经清空了，但交接的话没发进去（原因：agent_send_unverified_lineage）。现在它不记得之前在做什么。',
            todo: '请打开这个聊天，把下面这段话发给它。',
            handoffPath: '/tmp/ccacc-handoff/chat-b85511d9.md',
            prompt: '这是账号切换后的上下文交接，这一轮只做一件事：\n读取 /tmp/ccacc-handoff/chat-b85511d9.md（这个聊天在切换账号之前的对话记录），读完只回复一句「已接上」。'
          }
        ],
        finishedAt: 1
        }
      }
    }
  }
})
