// The account switcher panel. No build step: Orca strips the types and compiles the JSX.
import {
  atom,
  Box,
  Button,
  Callout,
  EmptyState,
  IconButton,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type { Account, ListAnswer, SessionNote, SwitchResult } from './protocol.ts'

type ListState = { status: 'loading' } | ListAnswer

const list = atom<ListState>({ status: 'loading' })
const selected = atom<string | null>(null)
const busy = atom(false)
const step = atom<string | null>(null)
const result = atom<SwitchResult | null>(null)
const startError = atom<string | null>(null)

export function optionLabel(account: Account): string {
  return `${account.name} · ${account.plan ?? '未知套餐'}${account.active ? ' (当前)' : ''}`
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

async function refresh(): Promise<void> {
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

async function confirmSwitch(): Promise<void> {
  const name = read(selected)
  if (!name || read(busy)) return
  set(startError, null)
  set(result, null)
  set(busy, true)
  set(step, '准备切换')
  try {
    const answer = await plugin.request('ccacc.switch', { name })
    if (!answer.started) {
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
    })
  )
  void refresh()
}

function NoteList({ notes }: { notes: SessionNote[] }) {
  return (
    <Stack gap="xs">
      {notes.map((note) => (
        <Text size="xs">
          {`· ${note.title}（${note.workspace}）：${note.reason}`}
        </Text>
      ))}
    </Stack>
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
  return (
    <Callout tone="success" title={`已切换到 ${value.account}`}>
      <Stack gap="sm">
        <Text size="sm">{`打开了 ${value.opened} 个新会话。`}</Text>
        {value.failures.length > 0 ? (
          <Stack gap="xs">
            <Text size="sm" weight="medium">{`没接上的会话（${value.failures.length}）`}</Text>
            <NoteList notes={value.failures} />
          </Stack>
        ) : null}
        {value.leftOpen.length > 0 ? (
          <Stack gap="xs">
            <Text size="sm" weight="medium">{`请手动关闭的旧标签页（${value.leftOpen.length}）`}</Text>
            <NoteList notes={value.leftOpen} />
          </Stack>
        ) : null}
      </Stack>
    </Callout>
  )
}

function Details({ account }: { account: Account }) {
  return (
    <Stack gap="xs">
      <Text size="sm">{`邮箱：${account.email ?? '未知'}`}</Text>
      <Text size="sm">
        周额度重置：
        {account.weeklyResetAt !== null ? <RelativeTime at={account.weeklyResetAt * 1000} /> : '未知'}
      </Text>
      <Text size="sm">
        登录过期：
        {account.loginExpiresAt !== null ? <RelativeTime at={account.loginExpiresAt * 1000} /> : '未知'}
      </Text>
    </Stack>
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

  if ('status' in state) {
    return <Spinner label="正在读取 ccacc 账号" />
  }
  if (!state.ok) {
    return (
      <Stack gap="md">
        <Callout tone="danger" title="读不到 ccacc 账号">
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
      <Row gap="xs" align="end">
        <Box grow>
          <Select
            label="账号"
            labelHidden
            value={name ?? undefined}
            options={all.map((account) => ({ value: account.name, label: optionLabel(account) }))}
            disabled={isBusy}
            onChange={(value) => set(selected, value)}
          />
        </Box>
        <Button tone="danger" disabled={switchDisabled} onPress={confirmSwitch}>
          确认切换
        </Button>
        <IconButton icon="refresh" label="刷新账号列表" variant="ghost" onPress={refresh} />
      </Row>
      {chosen ? <Details account={chosen} /> : null}
      <Text size="xs" tone="warning">
        切换会关闭这台 Mac 上所有正在运行的 Claude 进程，包括 Orca 之外的。
      </Text>
      {isBusy ? <Spinner label={read(step) ?? '正在切换'} /> : null}
      {failedStart ? (
        <Callout tone="danger" title="没有开始切换">
          <Text size="sm">{failedStart}</Text>
        </Callout>
      ) : null}
      {finished && !isBusy ? <ResultView value={finished} /> : null}
    </Stack>
  )
}
