// The account switcher panel. No build step: Orca strips the types and compiles the JSX.
import {
  atom,
  Box,
  Button,
  Callout,
  Collapsible,
  Checkbox,
  EmptyState,
  IconButton,
  KeyValue,
  on,
  plugin,
  read,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import { chatGroup, type Account, type ChatNote, type ListAnswer, type SessionNote, type SwitchResult, type WorkingAgent, type WorkingList } from './protocol.ts'

type ListState = { status: 'loading' } | ListAnswer

const list = atom<ListState>({ status: 'loading' })
const selected = atom<string | null>(null)
const busy = atom(false)
const step = atom<string | null>(null)
const result = atom<SwitchResult | null>(null)
const startError = atom<string | null>(null)
/** Claude agents mid-turn, and workspaces that could not be checked, as the worker last listed them. */
const working = atom<WorkingList>({ agents: [], unchecked: [] })
/**
 * The account whose switch the worker refused because agents were working (or unknown): pressing
 * again for that same account goes ahead. Cleared when the selection or the list changes.
 */
const confirmedFor = atom<string | null>(null)
const focusError = atom<string | null>(null)
const clearError = atom<string | null>(null)
/** Whether the switch hands each open Claude session over to a new one (the handoff files). */
const inherit = atom(true)

export function optionLabel(account: Account): string {
  return `${account.active ? '● ' : ''}${account.name} · ${account.plan ?? '未知套餐'}${account.active ? ' (当前)' : ''}`
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** "约 23 小时后" / "约 3 天 5 小时后" / "约 40 分钟后"; past times are "已过"。 */
export function untilText(seconds: number, nowMs: number = Date.now()): string {
  const minutes = Math.floor((seconds * 1000 - nowMs) / 60_000)
  if (minutes < 0) return '已过'
  if (minutes < 60) return `约 ${minutes} 分钟后`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `约 ${hours} 小时后`
  const days = Math.floor(hours / 24)
  const rest = hours % 24
  return rest > 0 && days < 7 ? `约 ${days} 天 ${rest} 小时后` : `约 ${days} 天后`
}

/** "12月18日 15:00（约 23 小时后）" in this Mac's timezone; "未知" when null. */
export function whenText(seconds: number | null, nowMs: number = Date.now()): string {
  if (seconds === null) return '未知'
  const date = new Date(seconds * 1000)
  const at = `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`
  return `${at}（${untilText(seconds, nowMs)}）`
}

/** Login expiry tone: red once expired, amber within 7 days. */
export function expiryTone(seconds: number | null, nowMs: number = Date.now()): 'danger' | 'warning' | undefined {
  if (seconds === null) return undefined
  const left = seconds * 1000 - nowMs
  if (left <= 0) return 'danger'
  return left < 7 * 86_400_000 ? 'warning' : undefined
}

function accounts(): Account[] {
  const state = read(list)
  return 'ok' in state && state.ok ? state.accounts : []
}

/** Keeps the selection when it still exists, else picks the first account that is not active. */
function pickSelection(answer: ListAnswer, current: string | null): string | null {
  if (!answer.ok) return current
  if (current && answer.accounts.some((a) => a.name === current)) return current
  return answer.accounts.find((a) => !a.active)?.name ?? answer.accounts[0]?.name ?? null
}

/**
 * Asks the worker whether a switch runs. It is the only judge: a worker that restarted mid-switch
 * reports the switch as interrupted, so the panel never stays busy for a switch nobody runs.
 */
async function loadState(): Promise<void> {
  try {
    const state = await plugin.request('ccacc.state')
    set(busy, state.running)
    set(step, state.running ? state.step : null)
    if (!state.running && state.result && read(result)?.finishedAt !== state.result.finishedAt) {
      set(result, state.result)
    }
  } catch {
    // The worker could not answer: leave what the panel shows.
  }
}

let workingLoad: Promise<void> | null = null
let workingAgain = false

/** Asks the worker for the working agents; calls that arrive while one runs fold into one more. */
function loadWorking(): Promise<void> {
  if (workingLoad) {
    workingAgain = true
    return workingLoad
  }
  workingLoad = (async () => {
    do {
      workingAgain = false
      try {
        const answer = await plugin.request('ccacc.working')
        set(working, answer)
      } catch {
        // The worker could not answer: leave what the panel shows.
      }
    } while (workingAgain)
    workingLoad = null
  })()
  return workingLoad
}

async function focusAgent(agent: WorkingAgent): Promise<void> {
  set(focusError, null)
  try {
    const answer = await plugin.request('ccacc.focus', { workspaceId: agent.workspaceId, terminalId: agent.terminalId })
    if (!answer.ok) set(focusError, answer.reason)
  } catch (error) {
    set(focusError, `没能打开它：${(error as Error).message}`)
  }
}

function hasWorking(list: WorkingList): boolean {
  return list.agents.length > 0 || list.unchecked.length > 0
}

function select(name: string): void {
  set(selected, name)
  set(confirmedFor, null)
}

async function refresh(): Promise<void> {
  set(confirmedFor, null)
  void loadWorking()
  set(list, { status: 'loading' })
  try {
    const answer = await plugin.request('ccacc.list')
    set(list, answer)
    set(busy, answer.busy)
    if (!answer.busy) set(step, null)
    set(selected, pickSelection(answer, read(selected)))
  } catch (error) {
    set(list, { ok: false, error: `读取账号失败：${(error as Error).message}`, busy: read(busy) })
  }
  await loadState()
}

/** Hides the last switch's outcome and asks the worker to forget it, so a reopened panel does not bring it back. */
async function clearResult(): Promise<void> {
  const shown = read(result)
  set(result, null)
  set(clearError, null)
  try {
    const answer = await plugin.request('ccacc.clear')
    if (answer.ok) return
    set(clearError, answer.reason)
  } catch (error) {
    set(clearError, `没能清除：${(error as Error).message}`)
  }
  // The worker still has it: show it again rather than let it come back on the next reload.
  if (read(result) === null) set(result, shown)
}

async function confirmSwitch(): Promise<void> {
  const name = read(selected)
  if (!name || read(busy)) return
  // Only for the account the person was warned about, and only while the warning still shows.
  const force = read(confirmedFor) === name && hasWorking(read(working))
  set(startError, null)
  set(clearError, null)
  set(result, null)
  set(busy, true)
  set(step, '准备切换')
  try {
    const answer = await plugin.request('ccacc.switch', { name, inherit: read(inherit), ...(force ? { force: true } : {}) })
    if (answer.started) {
      set(confirmedFor, null)
    } else if (answer.working && hasWorking(answer.working)) {
      set(busy, false)
      set(step, null)
      set(working, answer.working)
      set(confirmedFor, name)
    } else {
      set(busy, false)
      set(step, null)
      set(startError, answer.reason)
    }
  } catch (error) {
    set(busy, false)
    set(step, null)
    set(startError, `没能开始切换：${(error as Error).message}`)
  }
}

export function setup(ctx: PanelContext): void {
  // A confirmation is only good for the panel the person saw it in.
  set(confirmedFor, null)
  set(focusError, null)
  ctx.subscriptions.push(
    plugin.on('ccacc.switch.progress', ({ step: now }) => {
      set(busy, true)
      set(step, now)
    }),
    plugin.on('ccacc.switch.finished', (finished) => {
      set(busy, false)
      set(step, null)
      set(result, finished)
      void refresh()
    }),
    on('agent.status.changed', () => {
      void loadWorking()
    })
  )
  void refresh()
}

/** "Fix login（wt-one，10000000）": the session's title, workspace and the start of its id. */
export function noteHeading(note: SessionNote): string {
  const where = [note.workspace, note.id].filter((part) => part).join('，')
  return where ? `${note.title}（${where}）` : note.title
}

/** Each session: which one, what happened, what to do. */
function NoteList({ notes }: { notes: SessionNote[] }) {
  return (
    <Stack gap="sm">
      {notes.map((note) => (
        <Stack gap="xs">
          <Text size="xs" weight="medium">{`· ${note.heading ?? noteHeading(note)}`}</Text>
          <Text size="xs">{note.heading ? `原因：${note.reason}` : note.reason}</Text>
          {note.todo ? <Text size="xs">{`你要做的：${note.todo}`}</Text> : null}
        </Stack>
      ))}
    </Stack>
  )
}

/**
 * One sentence on why a chat's handoff did not go out, for a Collapsible's description: the first
 * sentence of its note, without the leading 「没发出去：」.
 */
export function chatReason(what: string): string {
  const first = what.replace(/^没发出去：/, '')
  const end = first.indexOf('。')
  return end >= 0 ? first.slice(0, end + 1) : first
}

/** What follows the first sentence of a chat's note (what it means for the chat), if anything. */
function chatAfterReason(what: string): string {
  const end = what.indexOf('。')
  return end >= 0 ? what.slice(end + 1).trim() : ''
}

/**
 * Each chat whose handoff did not go out: one folded section per chat, named by the chat, with the
 * reason underneath; opened, what to do and the text to send.
 */
function NotSentList({ chats }: { chats: ChatNote[] }) {
  return (
    <Stack gap="xs">
      {chats.map((chat) => (
        <Collapsible title={chat.label} description={chatReason(chat.what)} defaultOpen={false}>
          <Stack gap="xs">
            {chatAfterReason(chat.what) ? <Text size="xs">{chatAfterReason(chat.what)}</Text> : null}
            <Text size="xs">{`你要做的：${chat.todo}`}</Text>
            {chat.prompt ? (
              <Box border radius="sm" padding="sm" background="card">
                <Text size="xs">{chat.prompt}</Text>
              </Box>
            ) : null}
          </Stack>
        </Collapsible>
      ))}
    </Stack>
  )
}


/** At most `max` characters, the cut marked with "…". */
export function clip(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text
}

/**
 * One working agent as labelled rows: 项目 / 工作区 / 任务, or Bot / 任务 for a bot's chat, plus
 * 状态 when it waits for approval.
 */
export function agentItems(agent: WorkingAgent): { label: string; value: string; tone?: 'warning' }[] {
  const where = agent.bot
    ? [{ label: 'Bot', value: clip(agent.workspace, 24) }]
    : [
        { label: '项目', value: agent.project ?? '—' },
        { label: '工作区', value: clip(agent.workspace, 24) }
      ]
  return [
    ...where,
    ...(agent.title ? [{ label: '任务', value: agent.title }] : []),
    ...(agent.state === 'blocked' ? [{ label: '状态', value: '等待确认', tone: 'warning' as const }] : [])
  ]
}

function WorkingView({ list, asking, error }: { list: WorkingList; asking: boolean; error: string | null }) {
  const { agents, unchecked } = list
  const title = agents.length > 0 ? `有 ${agents.length} 个 Claude 正在工作` : '没法确认有没有 Claude 正在工作'
  return (
    <Callout tone="warning" title={title}>
      <Stack gap="xs">
        {asking ? <Text size="sm">切换会打断它们。确定要切换，再按一次「仍然切换」。</Text> : null}
        {unchecked.length > 0 ? <Text size="xs">{`读不到这些工作区的 agent 列表：${unchecked.join('、')}`}</Text> : null}
        {agents.length > 0 ? (
          <Collapsible title={`看看是哪些（${agents.length}）`} defaultOpen={false}>
            <Stack gap="xs">
              {agents.map((agent) => (
                <Box border radius="md" padding="sm" background="card">
                  <Stack gap="xs">
                    <KeyValue items={agentItems(agent)} />
                    <Row justify="end">
                      <Button size="xs" variant="outline" onPress={() => focusAgent(agent)}>
                        查看
                      </Button>
                    </Row>
                  </Stack>
                </Box>
              ))}
            </Stack>
          </Collapsible>
        ) : null}
        {error ? (
          <Text size="xs" tone="danger">
            {error}
          </Text>
        ) : null}
      </Stack>
    </Callout>
  )
}

function ResultView({ value }: { value: SwitchResult }) {
  if (!value.ok) {
    return (
      <Callout tone="danger" title="切换失败">
        <Text size="sm">{value.error ?? '未知错误'}</Text>
      </Callout>
    )
  }
  if (value.inherited === false) {
    return (
      <Callout tone="success" title={`已切换到 ${value.account}`}>
        <Text size="sm">这次没有交接：没有整理交接文件，没有动任何聊天，也没有打开新会话。原来的 Claude 进程都已关闭。</Text>
      </Callout>
    )
  }
  const chats = value.chats ?? []
  const sent = chats.filter((chat) => chatGroup(chat) === 'sent')
  const notSent = chats.filter((chat) => chatGroup(chat) === 'not-sent')
  const opened = value.openedSessions ?? []
  return (
    <Callout tone="success" title={`已切换到 ${value.account}`}>
      <Stack gap="sm">
        <Text size="sm">{resultSummary(value)}</Text>
        {value.failures.length > 0 ? (
          <Stack gap="xs">
            <Text size="sm" weight="medium">{`没接上的会话（${value.failures.length}）`}</Text>
            <NoteList notes={value.failures} />
          </Stack>
        ) : null}
        {value.leftOpen.length > 0 ? (
          <Stack gap="xs">
            <Text size="sm" weight="medium">{`需要你处理的会话（${value.leftOpen.length}）`}</Text>
            <NoteList notes={value.leftOpen} />
          </Stack>
        ) : null}
        {notSent.length > 0 ? (
          <Stack gap="xs">
            <Text size="sm" weight="medium">{`没发出去的聊天（${notSent.length}）`}</Text>
            <NotSentList chats={notSent} />
          </Stack>
        ) : null}
        {sent.length > 0 ? (
          <Collapsible title={`已发交接的聊天（${sent.length}）`} defaultOpen={false}>
            <Stack gap="xs">
              {sent.map((chat) => (
                <Text size="xs">{`· ${chat.label}`}</Text>
              ))}
            </Stack>
          </Collapsible>
        ) : null}
        {opened.length > 0 ? (
          <Collapsible title={`新开的终端会话（${opened.length}）`} defaultOpen={false}>
            <Stack gap="xs">
              {opened.map((session) => (
                <Text size="xs">{`· ${session.title || 'Claude'}（${session.workspace}，${session.id}）`}</Text>
              ))}
            </Stack>
          </Collapsible>
        ) : null}
      </Stack>
    </Callout>
  )
}

/** The one line at the top of a finished switch: account, chats sent and not sent, new sessions. */
export function resultSummary(value: SwitchResult): string {
  const chats = value.chats ?? []
  const sent = chats.filter((chat) => chatGroup(chat) === 'sent').length
  const notSent = chats.length - sent
  const parts: string[] = []
  if (sent > 0 && notSent > 0) parts.push(`${sent} 个聊天已发交接，${notSent} 个没发出去`)
  else if (sent > 0) parts.push(`${sent} 个聊天已发交接`)
  else if (notSent > 0) parts.push(`${notSent} 个聊天没发出去`)
  if (value.opened > 0) parts.push(`新开了 ${value.opened} 个终端会话`)
  const todo = value.failures.length + value.leftOpen.length
  if (todo > 0) parts.push(`${todo} 个会话要你处理`)
  return `已切换到 ${value.account}。${parts.length > 0 ? `${parts.join('，')}。` : ''}`
}

function Details({ account }: { account: Account }) {
  return (
    <Box border radius="md" padding="md" background="card">
      <KeyValue
        items={[
          { label: '账号名称', value: account.active ? `${account.name}（当前）` : account.name },
          { label: '套餐', value: account.plan ?? '未知' },
          { label: '邮箱', value: account.email ?? '未知' },
          { label: '周额度重置', value: whenText(account.weeklyResetAt) },
          {
            label: '登录过期',
            value: account.loginExpiresAt !== null && account.loginExpiresAt * 1000 <= Date.now() ? '已过期' : whenText(account.loginExpiresAt),
            ...(expiryTone(account.loginExpiresAt) ? { tone: expiryTone(account.loginExpiresAt) } : {})
          }
        ]}
      />
    </Box>
  )
}

export default function Panel() {
  const state = read(list)
  const isBusy = read(busy)
  const name = read(selected)
  const all = accounts()
  const chosen = all.find((a) => a.name === name) ?? null
  const finished = read(result)
  const failedStart = read(startError)
  const workingNow = read(working)
  const asking = name !== null && read(confirmedFor) === name && hasWorking(workingNow)

  if ('status' in state) {
    return <Spinner label="正在读取 ccacc 账号" />
  }
  if (!state.ok) {
    return (
      <Stack gap="md">
        <Callout tone="danger" title={state.missing ? '没有安装 ccacc' : '读不到 ccacc 账号'}>
          <Text size="sm">{state.error}</Text>
        </Callout>
        <Button icon="refresh" variant="outline" onPress={refresh}>
          重试
        </Button>
      </Stack>
    )
  }
  if (all.length === 0) {
    return (
      <Stack gap="md">
        <EmptyState icon="agent" title="ccacc 里还没有保存的账号" description="先在终端里用 ccacc save 保存一个账号。" />
        <Button icon="refresh" variant="outline" onPress={refresh}>
          刷新
        </Button>
      </Stack>
    )
  }

  const switchDisabled = isBusy || !chosen || chosen.active
  return (
    <Stack gap="md">
      <Row gap="sm" align="center">
        <Box grow>
          <Select
            label="账号"
            labelHidden
            value={name ?? undefined}
            options={all.map((account) => ({ value: account.name, label: optionLabel(account) }))}
            disabled={isBusy}
            onChange={select}
          />
        </Box>
        <IconButton icon="refresh" label="刷新账号列表" variant="ghost" onPress={refresh} />
        {/* Kept whole: the account picker gives up the width instead. */}
        <Box shrink={false}>
          <Checkbox label="允许交接" checked={read(inherit)} disabled={isBusy} onChange={(checked) => set(inherit, checked)} />
        </Box>
        <Button variant="solid" tone="accent" disabled={switchDisabled} onPress={confirmSwitch}>
          {asking ? '仍然切换' : '确认切换'}
        </Button>
      </Row>
      {hasWorking(workingNow) && !isBusy ? <WorkingView list={workingNow} asking={asking} error={read(focusError)} /> : null}
      {chosen ? <Details account={chosen} /> : null}
      {isBusy ? <Spinner label={read(step) ?? '正在切换'} /> : null}
      {failedStart ? (
        <Callout tone="danger" title="没有开始切换">
          <Text size="sm">{failedStart}</Text>
        </Callout>
      ) : null}
      {finished && !isBusy ? (
        <Stack gap="xs">
          <ResultView value={finished} />
          <Row justify="end">
            <Button size="xs" variant="ghost" icon="close" onPress={clearResult}>
              清除这条结果
            </Button>
          </Row>
        </Stack>
      ) : null}
      {read(clearError) && !isBusy ? (
        <Callout tone="danger" title="没能清除">
          <Text size="sm">{read(clearError)!}</Text>
        </Callout>
      ) : null}
    </Stack>
  )
}
