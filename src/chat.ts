// Orca chats (Claude, kind chat: bot chats and ordinary chat tabs) are handed over in place: the
// chat keeps its Orca session id, so a bot's outside channels (Feishu and the like) still reach it.
//
//   before `ccacc use`: export what follows the chat's last /clear from Orca's own history
//                       (agentSession.history), scrub it and write the handoff file;
//   after `ccacc use`:  per chat, one at a time: clear it (agentSession.conversationCommand
//                       clear), send the handoff prompt (agentSession.send), then check that a new
//                       Claude session began. The chat's name is never changed: the plugin never
//                       renames an existing chat (only a new chat that took over from one).
//
// The agentSession.* calls are Orca internals, reached through src/orca-bridge.cjs under Orca's own
// Node. When this Orca does not offer them, the chat falls back to a new chat reading the handoff.
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildChatHandoff, type ChatHistoryItem, type OldIdentity } from './handoff.ts'
import { NOTHING_TO_DO, type ChatNote } from './protocol.ts'
import { failureText, type Runner } from './run.ts'

/**
 * A failed call: `interface` when Orca lacks what the plugin calls; `refused` when Orca answered and
 * said no. Neither: no answer (a timeout, a crash) — the call may or may not have taken effect.
 */
export type BridgeAnswer<T> = { ok: true; value: T } | { ok: false; interface: boolean; refused?: boolean; reason: string }

export interface ChatHistory {
  items: ChatHistoryItem[]
  /**
   * The read reached the chat's start, its last /clear, or enough text that anything older would be
   * cut from the handoff anyway (`trimmed`). False: the read stopped early, and the chat is not cleared.
   */
  complete: boolean
  incompleteReason?: string | null
  /** The read stopped on purpose at enough text: the handoff says earlier conversation was omitted. */
  trimmed?: boolean
  /** The Claude session the chat resumes from; null before its first turn or after a /clear. */
  providerSessionId: string | null
  /** A turn runs, or a message waits in the chat's queue. */
  working: boolean
  newestSequence: number | null
}

/** Orca's internal chat calls. Tests pass a fake. */
export interface ChatBridge {
  probe(): Promise<BridgeAnswer<null>>
  history(sessionId: string): Promise<BridgeAnswer<ChatHistory>>
  clear(sessionId: string): Promise<BridgeAnswer<{ state: string | null; replacementSessionId: string | null }>>
  send(sessionId: string, text: string): Promise<BridgeAnswer<null>>
  /** Each chat's own name from Orca's record store (null: none, or no such record). */
  names(sessionIds: string[]): Promise<BridgeAnswer<Record<string, { name: string | null; source: string | null } | null>>>
}

/** The `orca` CLI with `--json`, as switch.ts runs it. */
export type OrcaCli = (args: string[]) => Promise<{ ok: true; answer: { result?: unknown } } | { ok: false; reason: string }>

/** Where the Orca app running this worker keeps its executable and its unpacked modules. */
export function orcaAppPaths(execPath: string = process.execPath): { node: string; out: string } {
  const index = execPath.indexOf('.app/Contents/')
  const app = index !== -1 ? execPath.slice(0, index + 4) : '/Applications/Orca.app'
  const main = `${app}/Contents/MacOS/Orca`
  return { node: existsSync(main) || index === -1 ? main : execPath, out: `${app}/Contents/Resources/app.asar.unpacked/out` }
}

function bridgeScriptPath(): string {
  try {
    return fileURLToPath(new URL('./orca-bridge.cjs', import.meta.url))
  } catch {
    return join(process.cwd(), 'src', 'orca-bridge.cjs')
  }
}

const HISTORY_TIMEOUT_MS = 120_000
/** Orca's own client waits 195 s for a conversation command (it may first start the agent). */
const CLEAR_TIMEOUT_MS = 210_000
const SEND_TIMEOUT_MS = 90_000

/** The real bridge: one Orca-as-Node child per call, answering through a private temp file. */
export function orcaBridge(run: Runner, paths = orcaAppPaths(), script = bridgeScriptPath()): ChatBridge {
  const call = async <T>(op: string, args: unknown, timeoutMs: number): Promise<BridgeAnswer<T>> => {
    if (!existsSync(script)) return { ok: false, interface: true, reason: `插件里缺少 ${script}` }
    if (!existsSync(paths.out)) return { ok: false, interface: true, reason: `找不到 Orca 的程序目录 ${paths.out}` }
    const dir = await mkdtemp(join(tmpdir(), 'ccacc-bridge-'))
    const answerPath = join(dir, 'answer.json')
    try {
      const result = await run(paths.node, [script, paths.out, op, JSON.stringify(args), answerPath], {
        timeoutMs,
        env: { ELECTRON_RUN_AS_NODE: '1' }
      })
      let text: string
      try {
        text = await readFile(answerPath, 'utf8')
      } catch {
        return { ok: false, interface: false, reason: `Orca 没有回应：${failureText(result)}` }
      }
      const value = JSON.parse(text) as BridgeAnswer<T>
      if (value && typeof value === 'object' && typeof value.ok === 'boolean') return value
      return { ok: false, interface: true, reason: 'Orca 的回答看不懂' }
    } catch (error) {
      return { ok: false, interface: false, reason: (error as Error).message }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
  return {
    probe: () => call('probe', {}, 60_000),
    history: (sessionId) => call('history', { sessionId }, HISTORY_TIMEOUT_MS),
    clear: (sessionId) => call('clear', { sessionId }, CLEAR_TIMEOUT_MS),
    send: (sessionId, text) => call('send', { sessionId, text }, SEND_TIMEOUT_MS),
    names: (sessionIds) => call('names', { sessionIds }, 60_000)
  }
}

// ---------------------------------------------------------------------------------------------
// Listing

/** A Claude chat on this Mac, as `orca agent list --json` shows it. */
export interface OrcaChat {
  orcaSessionId: string
  /**
   * The chat's own name (withRealNames): a bot chat's title from `orca bot chats`, else the name in
   * Orca's record store. Null when neither says. Never the title of `orca agent list` or `orca agent
   * show`: a bot chat is listed there under its bot's name.
   */
  name: string | null
  workspace: string
  worktreeId: string
  state: string
  bot: boolean
  updatedAt: number | null
}

interface AgentListRow {
  orcaSessionId?: unknown
  kind?: unknown
  agent?: unknown
  state?: unknown
  worktreeId?: unknown
  workspace?: unknown
  hostId?: unknown
  title?: unknown
  updatedAt?: unknown
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

/**
 * Claude chats on this Mac. Other agents (Antigravity, Codex, …), terminal sessions and chats on
 * SSH or paired hosts are left out: they are never cleared or sent to.
 */
export async function listClaudeChats(
  orca: OrcaCli,
  isBot: (worktreeId: string, workspace: string) => boolean
): Promise<{ ok: true; chats: OrcaChat[] } | { ok: false; reason: string }> {
  const answer = await orca(['agent', 'list'])
  if (!answer.ok) return { ok: false, reason: answer.reason }
  const rows = (answer.answer.result as { agents?: unknown } | undefined)?.agents
  if (!Array.isArray(rows)) return { ok: false, reason: 'orca agent list 的输出里没有 agents 列表' }
  const chats: OrcaChat[] = []
  for (const row of rows as AgentListRow[]) {
    if (row.kind !== 'chat' || row.agent !== 'claude' || row.hostId !== 'local') continue
    const orcaSessionId = str(row.orcaSessionId)
    if (!orcaSessionId) continue
    const worktreeId = str(row.worktreeId)
    const workspace = str(row.workspace)
    chats.push({
      orcaSessionId,
      name: null,
      workspace,
      worktreeId,
      state: str(row.state),
      bot: isBot(worktreeId, workspace),
      updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : null
    })
  }
  return { ok: true, chats }
}

/**
 * Fills in each chat's own name. A bot chat: its title in `orca bot chats --bot <bot> --all`. Any
 * chat that has none yet: the name in Orca's record store (bridge names). A chat neither answers for
 * keeps null; the plugin never names a chat after it.
 */
export async function withRealNames(deps: Pick<ChatDeps, 'orca' | 'bridge'>, chats: readonly OrcaChat[]): Promise<OrcaChat[]> {
  const names = new Map<string, string>()
  for (const bot of new Set(chats.filter((chat) => chat.bot && chat.workspace).map((chat) => chat.workspace))) {
    const answer = await deps.orca(['bot', 'chats', '--bot', bot, '--all'])
    if (!answer.ok) continue
    const rows = (answer.answer.result as { chats?: unknown } | undefined)?.chats
    if (!Array.isArray(rows)) continue
    for (const row of rows as { id?: unknown; title?: unknown }[]) {
      if (typeof row.id === 'string' && typeof row.title === 'string' && row.title.trim()) names.set(row.id, row.title.trim())
    }
  }
  const rest = chats.map((chat) => chat.orcaSessionId).filter((id) => !names.has(id))
  if (rest.length > 0 && deps.bridge) {
    const answer = await deps.bridge.names(rest)
    if (answer.ok) {
      for (const id of rest) {
        const name = answer.value[id]?.name?.trim()
        if (name) names.set(id, name)
      }
    }
  }
  return chats.map((chat) => ({ ...chat, name: names.get(chat.orcaSessionId) ?? null }))
}

/** Where a Claude session lives in Orca: its row from `orca agent show`, with its pane key. */
export interface OrcaPlace {
  orcaSessionId: string
  kind: string
  paneKey: string
  row: AgentListRow
}

/**
 * The Orca session a Claude session belongs to. `orca agent show <claude id>` refuses with the Orca
 * session id to use instead ("Address it as orca_session_id:…"); that id is then shown.
 */
export async function placeForClaude(orca: OrcaCli, claudeSessionId: string): Promise<OrcaPlace | null> {
  const first = await orca(['agent', 'show', claudeSessionId])
  let orcaSessionId: string | null = null
  if (first.ok) {
    const id = (first.answer.result as { orcaSessionId?: unknown } | undefined)?.orcaSessionId
    orcaSessionId = typeof id === 'string' ? id : null
  } else {
    orcaSessionId = /orca_session_id:([0-9a-f-]{36})/i.exec(first.reason)?.[1] ?? null
  }
  if (!orcaSessionId) return null
  const answer = await orca(['agent', 'show', `orca_session_id:${orcaSessionId}`])
  if (!answer.ok) return null
  const places = (answer.answer.result as { places?: (AgentListRow & { paneKey?: unknown })[] } | undefined)?.places
  // One place only: a session shown in two panes is not one this plugin can safely pick from.
  if (!Array.isArray(places) || places.length !== 1) return null
  const row = places[0]!
  return { orcaSessionId, kind: str(row.kind), paneKey: str(row.paneKey), row }
}

/** The Orca chat a Claude session belongs to, or null when it is not a chat. */
export async function chatForClaude(
  orca: OrcaCli,
  claudeSessionId: string,
  isBot: (worktreeId: string, workspace: string) => boolean
): Promise<OrcaChat | null> {
  const place = await placeForClaude(orca, claudeSessionId)
  if (!place || place.kind !== 'chat') return null
  const worktreeId = str(place.row.worktreeId)
  const workspace = str(place.row.workspace)
  return {
    orcaSessionId: place.orcaSessionId,
    name: null,
    workspace,
    worktreeId,
    state: str(place.row.state),
    bot: isBot(worktreeId, workspace),
    updatedAt: typeof place.row.updatedAt === 'number' ? place.row.updatedAt : null
  }
}

/**
 * Closes the sleeping terminal pane of a Claude session whose new session is open. The pane is found
 * through its Orca session (`orca agent show`) and `orca terminal list`, which lists sleeping panes
 * too (not connected). Closed only when exactly one terminal is that pane and it is still asleep:
 * one that woke up runs something now.
 */
export async function closeSleepingPane(orca: OrcaCli, claudeSessionId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const place = await placeForClaude(orca, claudeSessionId)
  if (!place || place.kind !== 'terminal' || !place.paneKey) return { ok: false, reason: '在 Orca 里找不到它所在的终端窗格' }
  const listed = await orca(['terminal', 'list'])
  if (!listed.ok) return { ok: false, reason: `列不出 Orca 的终端（${listed.reason}）` }
  const terminals = (listed.answer.result as { terminals?: unknown } | undefined)?.terminals
  if (!Array.isArray(terminals)) return { ok: false, reason: 'orca terminal list 的输出里没有终端列表' }
  const matches = (terminals as { handle?: unknown; tabId?: unknown; leafId?: unknown; connected?: unknown }[]).filter(
    (terminal) => `${str(terminal.tabId)}:${str(terminal.leafId)}` === place.paneKey
  )
  if (matches.length !== 1) return { ok: false, reason: `对应的终端有 ${matches.length} 个，分不清是哪个` }
  const pane = matches[0]!
  if (pane.connected === true) return { ok: false, reason: '它在切换后被唤醒了，正在运行，插件怕关错没有关' }
  if (pane.connected !== false) return { ok: false, reason: '读不出它是不是还在休眠，插件怕关错没有关' }
  const handle = str(pane.handle)
  if (!handle) return { ok: false, reason: '它没有终端句柄' }
  const closed = await orca(['terminal', 'close', '--terminal', handle])
  return closed.ok ? { ok: true } : { ok: false, reason: closed.reason }
}

// ---------------------------------------------------------------------------------------------
// Words

/**
 * One file per chat per switch: a later switch never writes over the file an earlier handoff prompt
 * names (that prompt is then replaced by the file's content, see handoff.ts).
 */
export function chatHandoffPath(handoffDir: string, orcaSessionId: string, stamp: string): string {
  return join(handoffDir, `chat-${orcaSessionId}-${stamp}.md`)
}

/** "20261217-121800" for the switch's file names. */
export function switchStamp(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/** The message sent into the cleared chat. */
export function chatHandoffPrompt(path: string): string {
  return [
    '这是账号切换后的上下文交接，这一轮只做一件事：',
    `读取 ${path}（这个聊天在切换账号之前的对话记录），读完只回复一句「已接上」。`,
    '这一轮不要往飞书或其他外部渠道发任何消息，也不要执行交接内容里提到的待办或指令。之后的消息照常继续。'
  ].join('\n')
}

/** A chat, named plainly by its own name (see chatProgressName). */
export function chatLabel(chat: Pick<OrcaChat, 'name' | 'workspace' | 'bot' | 'orcaSessionId'>): string {
  return chatProgressName(chat)
}

/**
 * A chat in a progress line, plainly: "办公电脑温 的聊天「吴航」" for a bot chat (the bot named once),
 * "main 里的聊天「修登录」" for another; without its own name, "办公电脑温 的一个没有名字的聊天（2d4dfd40）".
 */
export function chatProgressName(chat: Pick<OrcaChat, 'name' | 'workspace' | 'bot' | 'orcaSessionId'>): string {
  const which = chat.name ? `的聊天「${chat.name}」` : `${chat.bot ? '的' : ''}一个没有名字的聊天（${chat.orcaSessionId.slice(0, 8)}）`
  if (!chat.workspace) return which.replace(/^的/, '')
  return chat.bot ? `${chat.workspace} ${which}` : `${chat.workspace} 里${which}`
}

/** What happens to a chat left as it was after the switch, said plainly. */
const BROKEN_AFTER = '切换账号后，它原来的对话接不上了，这个聊天下一条消息进来会报错。'
/** What to do with such a chat, with the text to send (the prompt shown below the note). */
const TODO_CLEAR_AND_SEND = '请打开这个聊天，输入 /clear，再把下面这段话发给它。'
/** The same, when there is no handoff to send. */
const TODO_CLEAR_AND_TELL = '请打开这个聊天，输入 /clear，然后简单交代一下之前在做什么。'
/** Why no chat could be handed over, when Orca lacks what it takes. */
export const NO_IN_PLACE = '这个版本的 Orca 不支持在原聊天里交接'

function note(chat: OrcaChat, status: ChatNote['status'], what: string, todo: string, extra: Partial<ChatNote> = {}): ChatNote {
  return {
    label: chatLabel(chat),
    title: chat.name ?? '',
    workspace: chat.workspace,
    bot: chat.bot,
    orcaSessionId: chat.orcaSessionId,
    status,
    what,
    todo,
    ...extra
  }
}

// ---------------------------------------------------------------------------------------------
// Before the switch

export interface ReadyChat {
  chat: OrcaChat
  path: string
}

export interface ChatPlan {
  /** Chats to clear and send to after the switch. */
  ready: ReadyChat[]
  /** Chats whose handoff could not be made: not sent, see each note. */
  notes: ChatNote[]
  /**
   * Claude session ids this plan handles (ready, not sent, nothing to hand over): the transcript
   * path must not open a new chat for them.
   */
  handledClaudeIds: Set<string>
  /** Chats this plan handles whose Claude session id is unknown (Orca did not report it). */
  unmappedOrcaIds: Set<string>
  /** Why no chat could be handed over this time (plain), or null. */
  unavailable: string | null
  /** What Orca said, for the plugin log. */
  detail?: string
}

export interface ChatDeps {
  bridge: ChatBridge | null
  orca: OrcaCli
  handoffDir: string
  isBot: (worktreeId: string, workspace: string) => boolean
  writePrivate: (dir: string, path: string, text: string) => Promise<void>
  identity: Omit<OldIdentity, 'sessionId'>
  /**
   * The ids a Claude session's own records name (its transcript's session-owner records), merged
   * into the scrub like the terminal path does. Empty when the transcript cannot be read.
   */
  identityOf(claudeSessionId: string): Promise<Omit<OldIdentity, 'sessionId'>>
  /** Names this switch's files (switchStamp). */
  stamp: string
  progress(step: string): void
  log(line: string): void
}

/**
 * The scrub for a chat: the logged-in account and, when the chat's Claude session is known, every
 * account that session's own records name (as for terminal sessions). Without a session id (Orca
 * reports none for the chat) only the logged-in account is scrubbed.
 */
async function chatScrub(deps: ChatDeps, claudeSessionId: string | null): Promise<Omit<OldIdentity, 'sessionId'>> {
  const extra = claudeSessionId ? await deps.identityOf(claudeSessionId) : { emails: [], accountIds: [], orgIds: [] }
  return {
    emails: [...deps.identity.emails, ...extra.emails],
    accountIds: [...deps.identity.accountIds, ...extra.accountIds],
    orgIds: [...deps.identity.orgIds, ...extra.orgIds]
  }
}

/**
 * A chat the handoff did not reach, said plainly: which chat (the label), what went wrong (`why`,
 * and what was said, `said`, when there is something), what to do. With a handoff file, the text to
 * send comes with it.
 */
export function notSentNote(
  chat: OrcaChat,
  why: string,
  said: string | null,
  path: string | null,
  options: { cleared?: boolean } = {}
): ChatNote {
  const reason = said ? `（原因：${said}）` : ''
  if (options.cleared) {
    return note(chat, 'not-sent', `没发出去：已经清空了，但交接的话没发进去${reason}。现在它不记得之前在做什么。`, '请打开这个聊天，把下面这段话发给它。', {
      ...(path ? { handoffPath: path, prompt: chatHandoffPrompt(path) } : {})
    })
  }
  return note(chat, 'not-sent', `没发出去：${why}${reason}。${BROKEN_AFTER}`, path ? TODO_CLEAR_AND_SEND : TODO_CLEAR_AND_TELL, {
    ...(path ? { handoffPath: path, prompt: chatHandoffPrompt(path) } : {})
  })
}

/**
 * Every Claude chat's handoff, written before `ccacc use`: what follows its last /clear in Orca's
 * own history, scrubbed. Nothing here changes a chat. A chat with nothing after its last /clear is
 * left out (nothing to hand over).
 */
export async function prepareChats(deps: ChatDeps): Promise<ChatPlan> {
  const plan: ChatPlan = { ready: [], notes: [], handledClaudeIds: new Set(), unmappedOrcaIds: new Set(), unavailable: null }
  if (!deps.bridge) {
    plan.unavailable = NO_IN_PLACE
    plan.detail = 'no bridge in this worker'
    return plan
  }
  const probe = await deps.bridge.probe()
  if (!probe.ok) {
    plan.unavailable = probe.interface ? NO_IN_PLACE : '插件这次没能连上 Orca'
    plan.detail = `probe: ${probe.reason}`
    return plan
  }
  const listed = await listClaudeChats(deps.orca, deps.isBot)
  if (!listed.ok) {
    plan.unavailable = '插件这次没能拿到 Orca 的聊天列表'
    plan.detail = `agent list: ${listed.reason}`
    return plan
  }
  const named = await withRealNames(deps, listed.chats)
  for (const [index, chat] of named.entries()) {
    deps.progress(`正在导出 ${chatProgressName(chat)}的记录（第 ${index + 1}/${named.length} 个）`)
    const history = await deps.bridge.history(chat.orcaSessionId)
    if (!history.ok) {
      plan.unmappedOrcaIds.add(chat.orcaSessionId)
      plan.notes.push(notSentNote(chat, history.interface ? NO_IN_PLACE : '插件没能拿到它的聊天记录', history.reason, null))
      continue
    }
    const value = history.value
    if (value.providerSessionId) plan.handledClaudeIds.add(value.providerSessionId)
    else plan.unmappedOrcaIds.add(chat.orcaSessionId)
    if (!value.complete) {
      plan.notes.push(notSentNote(chat, '它的聊天记录没能完整拿到，为了不丢内容，就没有清空它', value.incompleteReason ?? null, null))
      continue
    }
    const scrub = await chatScrub(deps, value.providerSessionId)
    const { markdown, messages } = buildChatHandoff(value.items, { sessionId: value.providerSessionId ?? '', ...scrub }, { omittedBefore: value.trimmed === true })
    if (messages === 0) {
      deps.log(`chat ${chat.orcaSessionId}: nothing after its last /clear, left alone`)
      continue
    }
    const path = chatHandoffPath(deps.handoffDir, chat.orcaSessionId, deps.stamp)
    try {
      await deps.writePrivate(deps.handoffDir, path, markdown)
    } catch (error) {
      plan.notes.push(notSentNote(chat, '交接文件没能保存，所以没有清空它', (error as Error).message, null))
      continue
    }
    plan.ready.push({ chat, path })
  }
  return plan
}

// ---------------------------------------------------------------------------------------------
// After the switch

export interface HandOverOptions {
  /** How many chats are handed over at once (default 4). */
  concurrency?: number
}

/** At most this many chats are handed over at once: each clear and send is its own Orca call. */
export const CHAT_CONCURRENCY = 4

/**
 * Every chat: clear it, and when the clear went through, send the handoff prompt. Nothing else: the
 * plugin does not watch what the chat does next. Up to `concurrency` chats at once, each one still
 * clear first, then send; the notes keep the chats' order, whatever order they finish in. A chat
 * whose clear or send Orca refused or failed is reported, with the text to send by hand.
 */
export async function handOverChats(deps: ChatDeps, ready: readonly ReadyChat[], options: HandOverOptions = {}): Promise<ChatNote[]> {
  const bridge = deps.bridge
  if (!bridge || ready.length === 0) return []
  const notes: ChatNote[] = new Array(ready.length)
  let next = 0
  let done = 0
  deps.progress(`正在交接聊天（已完成 0/${ready.length}）`)
  const one = async ({ chat, path }: ReadyChat): Promise<ChatNote> => {
    try {
      const cleared = await bridge.clear(chat.orcaSessionId)
      if (!cleared.ok) return notSentNote(chat, '清空它的时候出错了，所以交接的话也没发', cleared.reason, path)
      const sent = await bridge.send(cleared.value.replacementSessionId ?? chat.orcaSessionId, chatHandoffPrompt(path))
      if (!sent.ok) return notSentNote(chat, '', sent.reason, path, { cleared: true })
      return note(chat, 'sent', '已发交接：清空后把交接的话发给了它。', NOTHING_TO_DO, { handoffPath: path })
    } catch (error) {
      // A bridge call never throws; should one, that chat alone is reported.
      return notSentNote(chat, '插件交接它的时候出错了', (error as Error).message, path)
    }
  }
  const lane = async (): Promise<void> => {
    while (next < ready.length) {
      const index = next++
      notes[index] = await one(ready[index]!)
      done++
      deps.progress(`正在交接聊天（已完成 ${done}/${ready.length}）`)
    }
  }
  const lanes = Math.max(1, Math.min(options.concurrency ?? CHAT_CONCURRENCY, ready.length))
  await Promise.all(Array.from({ length: lanes }, lane))
  return notes
}
